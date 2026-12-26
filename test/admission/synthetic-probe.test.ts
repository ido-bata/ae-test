import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { handleWorkerProbe, runSyntheticProbe, type SyntheticProbeRequest } from "../../dist/index.js";

const request: SyntheticProbeRequest = {
  schema: "ae-a8n.synthetic-probe/v1", operation: "fake.version", target: "fixture",
  resource: "fixed", candidate: "a".repeat(64), runner: "b".repeat(64), tMs: 8000, dMs: 10000, job: "job",
};

it("does not create a session directory for a missing, interrupted or stale handoff", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const message = { id: randomUUID(), plan: request, startedMs: Number(process.hrtime.bigint()) / 1e6 };
  await expect(runSyntheticProbe(request, root)).rejects.toThrow(/disconnected/);
  await expect(handleWorkerProbe(message, root)).rejects.toThrow(/authority/);
  const grant = { ...request, generation: randomUUID(), nonce: randomUUID(),
    startedMs: message.startedMs };
  const acquire = () => grant;
  await expect(handleWorkerProbe({ ...message, startedMs: message.startedMs - 9000 }, root,
    { acquire, inherit: () => grant })).rejects.toThrow(/Expired/);
  await expect(handleWorkerProbe({ ...message, startedMs: message.startedMs - 1 }, root,
    { acquire, inherit: () => grant })).rejects.toThrow(/Reset/);
  await expect(handleWorkerProbe(message, root, {
    acquire, inherit: () => { throw new Error("lost"); },
  })).rejects.toThrow(/lost/);
  expect(existsSync(root)).toBe(false);
});
