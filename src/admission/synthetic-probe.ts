import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import { runSuite } from "../runner.js";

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
  acquire(job: string, request: SyntheticProbeRequest, startedMs?: number): Grant | Promise<Grant>;
  inherit(grant: Grant): Grant | Promise<Grant>;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const fields = ["schema", "operation", "job", "target", "resource", "runner", "candidate", "tMs", "dMs"] as const;
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function before<T>(deadline: number, start: () => Promise<T> | T): Promise<T> {
  const left = deadline - now();
  const expired = new Error("Deadline exceeded; delivery unknown, cleanup unverified; do not resend");
  if (!Number.isFinite(left) || left < 1) throw expired;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired), Math.floor(left));
  });
  try {
    const result = await Promise.race([start(), limit]);
    if (now() >= deadline) throw expired;
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function validate(plan: SyntheticProbeRequest) {
  if (plan?.schema !== "ae-a8n.synthetic-probe/v1" || plan.operation !== "fake.version" ||
      Object.keys(plan).length !== fields.length || !fields.every(key => Object.hasOwn(plan, key)) ||
      ![plan.target, plan.resource, plan.job].every(value => typeof value === "string" && value.trim()) ||
      typeof plan.candidate !== "string" || !digest.test(plan.candidate) || !Number.isSafeInteger(plan.tMs) || plan.tMs <= 0 ||
      !Number.isSafeInteger(plan.dMs) || plan.dMs < plan.tMs || plan.dMs > 60000) {
    throw new Error("Invalid synthetic scope");
  }
  const hash = createHash("sha256");
  for (const file of ["../runner.js", "./synthetic-probe.js", "../fixture.js", "../../package.json"]) {
    hash.update(createHash("sha256").update(readFileSync(new URL(file, import.meta.url))).digest());
  }
  if (plan.runner !== hash.digest("hex")) throw new Error("Unexpected installed runner");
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
  const request = Object.freeze(structuredClone(message.plan) as SyntheticProbeRequest);
  if (request?.schema !== "ae-a8n.synthetic-probe/v1" || request.operation !== "fake.version") {
    throw new Error("Unsupported worker probe");
  }
  if (!("startedMs" in message) || typeof message.startedMs !== "number" ||
      !Number.isFinite(message.startedMs) || message.startedMs <= 0) throw new Error("Missing worker deadline");
  const elapsed = Number(process.hrtime.bigint()) / 1e6 - message.startedMs;
  if (elapsed < 0 || elapsed >= request.tMs) throw new Error("Expired worker probe");
  validate(request);
  const { id, startedMs } = message;
  if (!uuid.test(id)) throw new Error("Invalid request id");
  const parent = await before(startedMs + request.tMs, () => authority.acquire(request.job, request, startedMs));
  if (parent.startedMs !== startedMs) throw new Error("Reset worker deadline");
  const result = await runSyntheticProbe(request, resultsDir, authority, parent);
  const correlation = createHash("sha256").update(JSON.stringify([id, startedMs, result.generation, result.reportSha256])).digest("hex");
  return { id, startedMs, correlation, ...result };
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
  const plan = Object.freeze(structuredClone(request));
  validate(plan);
  const entered = now();
  const original = Object.freeze(structuredClone(parent ?? await before(entered + plan.tMs, () => authority.acquire(plan.job, plan))));
  if (!Number.isFinite(original.startedMs) || original.startedMs <= 0 || original.startedMs > now() ||
      fields.some(key => original[key] !== plan[key])) throw new Error("Invalid parent grant");
  const base = Math.min(original.startedMs, entered);
  const grant = Object.freeze(structuredClone(await before(base + plan.tMs, () => authority.inherit(structuredClone(original)))));
  if (grant.generation !== original.generation || grant.nonce !== original.nonce ||
      grant.startedMs !== original.startedMs || !uuid.test(grant.generation) || !uuid.test(grant.nonce)) {
    throw new Error("Foreign synthetic handoff");
  }
  for (const key of fields) {
    if (plan[key] !== grant[key]) throw new Error("Foreign synthetic probe");
  }
  const remaining = () => {
    const elapsed = now() - base;
    if (elapsed < 0 || grant.tMs - elapsed < 1) throw new Error("Expired synthetic grant");
    return Math.floor(grant.tMs - elapsed);
  };
  const outputDir = join(resultsDir, grant.generation);
  remaining();
  mkdirSync(resultsDir, { recursive: true });
  mkdirSync(outputDir);
  let version: string | undefined;
  const summary = await before(base + plan.dMs, () => runSuite({
    files: [], resultsDir: outputDir, transport: new FakeAfterEffectsTransport(),
    timeoutMs: remaining(), signal: AbortSignal.timeout(remaining()),
    teardownTimeoutMs: Math.max(1, Math.floor(base + plan.dMs - now())),
  }, {
    id: grant.generation, title: "synthetic probe", file: grant.operation,
    capabilities: [], skip: false, timeoutMs: undefined,
    fn: async ({ ae }) => {
      remaining();
      version = await ae.version();
      remaining();
    },
  })).catch((error: unknown) => {
    if (version) throw new Error("Operation confirmed; cleanup unverified; reentry blocked", { cause: error });
    throw error;
  });
  const result = summary.results[0];
  if (version && (result?.cleanup?.status !== "ok" || !result.cleanup.quit)) {
    throw new Error("Operation confirmed; cleanup failed; reentry blocked");
  }
  if (!version || result?.status !== "passed") {
    throw new Error("Synthetic outcome unverified; do not resend");
  }
  const reportSha256 = createHash("sha256").update(readFileSync(summary.reportPath)).digest("hex");
  if (now() >= base + plan.dMs) throw new Error("Operation confirmed; cleanup deadline exceeded; reentry blocked");
  return {
    ...plan, generation: grant.generation, version, reportSha256,
    delivery: "confirmed", closure: "unverified", reentry: "blocked", outputDir,
  } as const;
}
