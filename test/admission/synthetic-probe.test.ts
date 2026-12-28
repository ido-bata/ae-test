import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleWorkerProbe, run, runSyntheticProbe, TestFixture, type SyntheticProbeRequest } from "../../dist/index.js";

// A failed or stalled teardown leaves this test's route claim
// unreconciled on purpose (issue #192); each test gets its own marker
// store so that hold cannot refuse the next test's admission.
let savedPendingDir: string | undefined;
let pendingDir = "";

beforeEach(() => {
  pendingDir = mkdtempSync(join(tmpdir(), "ae-test-pending-"));
  savedPendingDir = process.env.AE_TEST_PENDING_DIR;
  process.env.AE_TEST_PENDING_DIR = pendingDir;
});

afterEach(() => {
  if (savedPendingDir === undefined) {
    delete process.env.AE_TEST_PENDING_DIR;
  } else {
    process.env.AE_TEST_PENDING_DIR = savedPendingDir;
  }
  rmSync(pendingDir, { recursive: true, force: true });
});

it("rejects a managed job without a target owner before importing any spec", async () => {
  const resultsDir = resolve(".tmp", "runs", randomUUID());
  await expect(run({ files: ["ae-test:managed-fake/v1", "foreign.mjs"], resultsDir }))
    .rejects.toThrow(/admission unavailable/);
  expect(existsSync(resultsDir)).toBe(false);
});

const runner = createHash("sha256");
for (const file of ["dist/runner.js", "dist/admission/synthetic-probe.js", "dist/fixture.js", "package.json"]) {
  runner.update(createHash("sha256").update(readFileSync(file)).digest());
}
const request: SyntheticProbeRequest = {
  schema: "ae-a8n.synthetic-probe/v1", operation: "fake.version", target: "fixture",
  resource: "fixed", candidate: "a".repeat(64), runner: runner.digest("hex"), tMs: 8000, dMs: 10000, job: "job",
};

it("does not create a session directory for a missing, interrupted or stale handoff", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const message = { id: randomUUID(), plan: request, startedMs: Number(process.hrtime.bigint()) / 1e6 };
  await expect(runSyntheticProbe(request, root)).rejects.toThrow(/disconnected/);
  await expect(handleWorkerProbe(message, root)).rejects.toThrow(/authority/);
  const grant = { ...request, generation: randomUUID(), nonce: randomUUID(),
    startedMs: message.startedMs };
  const acquire = () => grant;
  const unexpected = vi.fn(acquire);
  for (const key of Object.keys(request)) {
    const bad = { ...request };
    Reflect.deleteProperty(bad, key);
    await expect(runSyntheticProbe(bad, root, { acquire: unexpected, inherit: acquire })).rejects.toThrow();
  }
  expect(unexpected).not.toHaveBeenCalled();
  for (const change of [{ startedMs: grant.startedMs - 1 }, { nonce: randomUUID() }, { generation: randomUUID() }]) {
    await expect(handleWorkerProbe(message, root, {
      acquire, inherit: original => Object.assign(original, change),
    })).rejects.toThrow(/handoff/);
  }
  await expect(runSyntheticProbe({ ...request, runner: "b".repeat(64) }, root,
    { acquire, inherit: () => grant })).rejects.toThrow(/installed runner/);
  await expect(runSyntheticProbe(request, root,
    { acquire, inherit: () => ({ ...grant, nonce: randomUUID() }) })).rejects.toThrow(/handoff/);
  await expect(handleWorkerProbe({ ...message, startedMs: message.startedMs - 9000 }, root,
    { acquire, inherit: () => grant })).rejects.toThrow(/Expired/);
  await expect(handleWorkerProbe({ ...message, startedMs: message.startedMs - 1 }, root,
    { acquire, inherit: () => grant })).rejects.toThrow(/Reset/);
  await expect(handleWorkerProbe(message, root, {
    acquire, inherit: () => { throw new Error("lost"); },
  })).rejects.toThrow(/lost/);
  expect(existsSync(root)).toBe(false);
});

it.each(["failed", "stalled"])("never promotes %s teardown or retries the operation", async mode => {
  const root = resolve(".tmp", "runs", randomUUID());
  const plan = { ...request, tMs: 2000, dMs: 2200 };
  const grant = { ...plan, generation: randomUUID(), nonce: randomUUID(),
    startedMs: Number(process.hrtime.bigint()) / 1e6 };
  const teardown = vi.spyOn(TestFixture.prototype, "teardown");
  const close = teardown.getMockImplementation();
  const acquire = vi.fn(() => grant);
  try {
    teardown.mockImplementation(async function (this: TestFixture) {
      if (close) await close.call(this);
      if (mode === "stalled") return new Promise<never>(() => undefined);
      return { status: "failed", name: "SyntheticFailure", message: "lost" };
    });
    await expect(runSyntheticProbe(plan, root, { acquire, inherit: () => grant }))
      .rejects.toThrow(/Operation confirmed; cleanup (failed|unverified)/);
    expect(Number(process.hrtime.bigint()) / 1e6 - grant.startedMs).toBeLessThan(plan.dMs + 500);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(teardown).toHaveBeenCalledTimes(1);
  } finally {
    teardown.mockRestore();
  }
});

it("preserves the regular runner report and refuses to overwrite a generation", async () => {
  const root = resolve(".tmp", "runs", randomUUID());
  const grant = { ...request, generation: randomUUID(), nonce: randomUUID(),
    startedMs: Number(process.hrtime.bigint()) / 1e6 };
  const authority = { acquire: () => grant, inherit: () => grant };
  const result = await runSyntheticProbe(request, root, authority);
  const bytes = readFileSync(resolve(result.outputDir, "report.json"));
  expect(JSON.parse(bytes.toString())).toMatchObject({
    schema: "ae-test.report/v1", results: [{ id: grant.generation, status: "passed", cleanup: { quit: true } }],
  });
  expect(result.reportSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  await expect(runSyntheticProbe(request, root, authority)).rejects.toThrow(/EEXIST/);
});
