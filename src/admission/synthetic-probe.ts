import { join } from "node:path";
import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import { TestFixture } from "../fixture.js";

export interface SyntheticProbeRequest {
  readonly schema: "ae-a8n.synthetic-probe/v1";
  readonly operation: "fake.version";
  readonly target: string;
  readonly resource: string;
  readonly candidate: string;
  readonly runner: string;
  readonly job: string;
  readonly tMs: number;
  readonly dMs: number;
}

interface Grant extends SyntheticProbeRequest {
  readonly generation: string;
  readonly nonce: string;
  readonly startedMs: number;
}

export interface ProbeAuthority {
  acquire(job: string, request: SyntheticProbeRequest, startedMs?: number): Grant;
  inherit(grant: Grant): Grant;
}

/** Bind to the worker's private IPC channel. A request cannot select the
 * output root or submit an observer verdict, lease release or parent grant. */
export async function handleWorkerProbe(
  message: unknown,
  resultsDir: string,
  authority?: ProbeAuthority,
) {
  if (!message || typeof message !== "object" || !("id" in message) ||
      typeof message.id !== "string" || !("plan" in message) || !authority) {
    throw new Error("Missing worker probe channel or authority");
  }
  const request = structuredClone(message.plan) as SyntheticProbeRequest;
  if (request?.schema !== "ae-a8n.synthetic-probe/v1" || request.operation !== "fake.version") {
    throw new Error("Unsupported worker probe");
  }
  if (!("startedMs" in message) || typeof message.startedMs !== "number" ||
      !Number.isFinite(message.startedMs) || message.startedMs <= 0) throw new Error("Missing worker deadline");
  const elapsed = Number(process.hrtime.bigint()) / 1e6 - message.startedMs;
  if (elapsed < 0 || elapsed >= request.tMs) throw new Error("Expired worker probe");
  const parent = authority.acquire(request.job, request, message.startedMs);
  if (parent.startedMs !== message.startedMs) throw new Error("Reset worker deadline");
  return { id: message.id, ...await runSyntheticProbe(request, resultsDir, authority, parent) };
}

/** No executable, transport, project, spec or user input can be supplied by the caller. */
export async function runSyntheticProbe(
  request: SyntheticProbeRequest,
  resultsDir: string,
  authority?: ProbeAuthority,
  parent?: Grant,
) {
  if (!authority || request.schema !== "ae-a8n.synthetic-probe/v1" || request.operation !== "fake.version") {
    throw new Error("Unsupported or disconnected synthetic probe");
  }
  const plan = structuredClone(request);
  const grant = authority.inherit(parent ?? authority.acquire(plan.job, plan));
  for (const key of Object.keys(plan) as (keyof SyntheticProbeRequest)[]) {
    if (plan[key] !== grant[key]) throw new Error("Foreign synthetic probe");
  }
  if (!/^[0-9a-f-]{36}$/.test(grant.generation) || !grant.nonce ||
      !Number.isFinite(grant.startedMs) || !Number.isSafeInteger(grant.tMs) ||
      !Number.isSafeInteger(grant.dMs) || grant.tMs <= 0 || grant.dMs < grant.tMs) {
    throw new Error("Invalid synthetic grant");
  }
  const remaining = () => {
    const elapsed = Number(process.hrtime.bigint()) / 1e6 - grant.startedMs;
    if (elapsed < 0 || elapsed >= grant.tMs) throw new Error("Expired synthetic grant");
    return Math.ceil(grant.tMs - elapsed);
  };
  const outputDir = join(resultsDir, grant.generation);
  const fixture = new TestFixture({
    id: grant.generation, outputDir, title: "synthetic probe", file: "fake.version",
  }, { resultsDir, transport: new FakeAfterEffectsTransport(), timeoutMs: remaining() });
  try {
    const session = await fixture.session();
    remaining();
    const version = await session.version();
    remaining();
    return {
      schema: grant.schema, operation: grant.operation, job: grant.job, generation: grant.generation,
      version, delivery: "confirmed", closure: "unverified", reentry: "blocked", outputDir,
    } as const;
  } finally {
    // Teardown is not the independent observation required for a new admission.
    await fixture.teardown();
  }
}
