/**
 * Runner lifecycle safety: what happens after a test outlives its budget,
 * when teardown cannot answer, when the run is interrupted, and when a spec
 * file cannot even be imported.
 *
 * These are fault-injection cases against ae-a8n's fake transport — the
 * invariants they pin (bounded waits, no re-sent operations, evidence on
 * disk) are exactly the ones a real After Effects hang would exercise.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";
import { AfterEffectsNotInstalledError } from "@ido-bata/ae-a8n";
import type { HostTransport } from "@ido-bata/ae-a8n";

import {
  exitCodeFor,
  formatRun,
  monotonicNowMs,
  RouteGate,
  run,
} from "../../dist/index.js";
import type {
  RouteRecord,
  RunDeadline,
  RunOptions,
  RunSummary,
} from "../../dist/index.js";

type ReportSnapshot = Pick<RunSummary, "results" | "partial">;

function readReport(): ReportSnapshot {
  return JSON.parse(readFileSync(join(resultsDir, "report.json"), "utf-8")) as ReportSnapshot;
}

let resultsDir: string;
let specsDir: string;
let projectDir: string;
let pendingDir: string;
let extraDirs: string[] = [];
let savedPendingDir: string | undefined;

beforeEach(() => {
  resultsDir = mkdtempSync(join(tmpdir(), "ae-test-lifecycle-"));
  specsDir = mkdtempSync(join(tmpdir(), "ae-test-specs-"));
  projectDir = mkdtempSync(join(tmpdir(), "ae-test-projects-"));
  pendingDir = join(specsDir, "pending");
  mkdirSync(pendingDir);
  savedPendingDir = process.env.AE_TEST_PENDING_DIR;
  process.env.AE_TEST_PENDING_DIR = pendingDir;
  extraDirs = [];
  writeFileSync(join(projectDir, "fixture.aep"), "placeholder");
  for (const key of [
    "__gate",
    "__entered",
    "__gate2",
    "__gate3",
    "__body2started",
    "__late",
    "__late2",
    "__late3",
    "__heldLate",
    "__release3",
    "__zombie3",
  ]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
});

afterEach(() => {
  if (savedPendingDir === undefined) {
    delete process.env.AE_TEST_PENDING_DIR;
  } else {
    process.env.AE_TEST_PENDING_DIR = savedPendingDir;
  }
  for (const dir of [resultsDir, specsDir, projectDir, ...extraDirs]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSpec(name: string, body: string): string {
  const path = join(specsDir, name);
  writeFileSync(
    path,
    `import { test, expect } from "${pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href}";\n${body}`,
    "utf-8",
  );
  return path;
}

function options(file: string | readonly string[], overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    files: typeof file === "string" ? [file] : file,
    resultsDir,
    projectsDir: projectDir,
    transport: new FakeAfterEffectsTransport(),
    timeoutMs: 5_000,
    ...overrides,
  };
}

/** session.close() never answers — the teardown-hang fault. */
class HungCloseTransport extends FakeAfterEffectsTransport {
  override close(): Promise<void> {
    return new Promise<void>(() => {});
  }
}

/** session launch answers only after `delayMs`. */
class SlowLaunchTransport extends FakeAfterEffectsTransport {
  launches = 0;
  constructor(private readonly delayMs: number) {
    super();
  }
  override async launch(): Promise<void> {
    this.launches += 1;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, this.delayMs));
    await super.launch();
  }
}

// `returnedAtMs` is stamped inside run() after the final report write, so
// a loaded scheduler can push the stamp past the nominal caller deadline
// by the housekeeping tail (observed ~120ms under full-suite parallel
// load on Windows). The contract under test is a bounded return inside
// the deadline — not zero-tail housekeeping — so receipt assertions
// carry a slack kept below the tightest caller→stop gap (200ms) used by
// these budgets (issue #189).
const RECEIPT_DEADLINE_SLACK_MS = 150;

function deadlineIn(callerMs: number, stopMs: number, recoveryMs: number): RunDeadline {
  const now = monotonicNowMs();
  return {
    callerDeadlineMs: now + callerMs,
    stopDeadlineMs: now + stopMs,
    recoveryDeadlineMs: now + recoveryMs,
  };
}

type RecoveryRecord = {
  outcome?: string;
  returnedAtMs?: number | null;
  finishedAtMs?: number;
  deadlines?: {
    callerDeadlineMs?: number;
    stopDeadlineMs?: number;
    recoveryDeadlineMs?: number;
  };
  events?: { atMs: number; kind: string; detail?: string }[];
};

function recoveryFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...recoveryFiles(path));
    } else if (entry.name === "recovery.json") {
      found.push(path);
    }
  }
  return found;
}

/**
 * The deferred-recovery tracker writes `recovery.json` after `run()` has
 * already returned (issue #189): poll for it instead of expecting the
 * report itself to change.
 */
async function awaitRecoveryRecord(
  timeoutMs = 10_000,
  until?: (record: RecoveryRecord) => boolean,
): Promise<RecoveryRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const files = recoveryFiles(resultsDir);
    if (files.length > 0) {
      const record = JSON.parse(
        readFileSync(files[0] as string, "utf-8"),
      ) as RecoveryRecord;
      if (until === undefined || until(record)) {
        return record;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error("recovery.json was not written");
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}

/** session launch never answers; the runner must bound the wait itself. */
class NeverLaunchTransport extends FakeAfterEffectsTransport {
  launches = 0;
  override launch(): Promise<void> {
    this.launches += 1;
    return new Promise<void>(() => {});
  }
}

/** Counts launches while behaving like the normal fake host. */
class CountingLaunchTransport extends FakeAfterEffectsTransport {
  launches = 0;
  override launch(): Promise<void> {
    this.launches += 1;
    return super.launch();
  }
}

/** session launch answers only when the test releases it. */
class GatedLaunchTransport extends FakeAfterEffectsTransport {
  launches = 0;
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolvePromise) => {
    this.#release = resolvePromise;
  });
  override async launch(): Promise<void> {
    this.launches += 1;
    await this.#gate;
    await super.launch();
  }
  release(): void {
    this.#release?.();
  }
}

describe("a teardown that never answers", () => {
  it("is bounded, reported, and blocks the rest instead of stalling the run", async () => {
    const file = writeSpec(
      "three.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); });
test("second", async ({ ae }) => { await ae.version(); });
test("third", async ({ ae }) => { await ae.version(); });
`,
    );

    const began = Date.now();
    const summary = await run(
      options(file, {
        transport: new HungCloseTransport(),
        teardownTimeoutMs: 120,
      }),
    );

    // The run finished in bounded time — it did not wait on the hung close.
    expect(Date.now() - began).toBeLessThan(10_000);
    const [first, second, third] = summary.results;
    expect(first).toMatchObject({
      status: "failed",
      cleanup: { status: "failed", name: "TeardownTimeoutError" },
      failure: { name: "CleanupError", phase: "cleanup" },
    });
    expect(first?.cleanup?.status === "failed" && first.cleanup.message).toMatch(
      /did not complete within 120ms/,
    );
    for (const later of [second, third]) {
      expect(later).toMatchObject({ status: "blocked" });
      expect(later?.blockedReason).toMatch(/"first" did not clean up/);
    }
    expect(exitCodeFor(summary)).toBe(1);
    // The report exists and names the timeout — evidence survived.
    const cleanup = readReport().results[0]?.cleanup;
    expect(cleanup?.status === "failed" ? cleanup.name : undefined).toBe("TeardownTimeoutError");
  });
});

describe("a body that outlives its budget", () => {
  it("records bodyStillRunning when the body never settles", async () => {
    const file = writeSpec(
      "slow.spec.ts",
      `
test("never finishes", async () => { await globalThis.__gate; });
`,
    );
    // The gate resolves only after the run is over, so the body is still
    // pending when the drain budget expires.
    let release!: () => void;
    (globalThis as { __gate?: Promise<void> }).__gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });

    const summary = await run(
      options(file, { drainTimeoutMs: 120, timeoutMs: 100 }),
    );

    expect(summary.results[0]).toMatchObject({
      status: "timed-out",
      failure: { name: "TestTimeoutError", bodyStillRunning: true },
    });
    // Teardown still ran and the session was closed.
    expect(summary.results[0]?.cleanup).toEqual({ status: "ok", quit: true });
    release();
  });

  it("does not flag a body that settles inside the drain window", async () => {
    const file = writeSpec(
      "drains.spec.ts",
      `
test("finishes just late", async () => {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
});
`,
    );

    const summary = await run(
      options(file, { drainTimeoutMs: 2_000, timeoutMs: 50 }),
    );

    expect(summary.results[0]?.status).toBe("timed-out");
    expect(summary.results[0]?.failure?.bodyStillRunning).toBeUndefined();
  });
});

describe("an interrupted run", () => {
  it("interrupts the in-flight test, blocks the rest, and still writes the report", async () => {
    const file = writeSpec(
      "three.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); globalThis.__entered = (globalThis.__entered ?? 0) + 1; await globalThis.__gate; });
test("second", async ({ ae }) => { await ae.version(); });
test("third", async ({ ae }) => { await ae.version(); });
`,
    );
    let release!: () => void;
    (globalThis as { __gate?: Promise<void> }).__gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });

    const controller = new AbortController();
    const pending = run(
      options(file, {
        signal: controller.signal,
        drainTimeoutMs: 120,
        timeoutMs: 30_000,
      }),
    );
    (globalThis as { __entered?: number }).__entered = 0;
    // Wait until the first test is parked at the gate — a fixed sleep
    // races spec transform and fixture launch under parallel load.
    const enteredDeadline = monotonicNowMs() + 30_000;
    while (((globalThis as { __entered?: number }).__entered ?? 0) < 1) {
      if (monotonicNowMs() > enteredDeadline) {
        controller.abort();
        await pending;
        throw new Error("first test never reached its body");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    controller.abort();
    const summary = await pending;

    const [first, second, third] = summary.results;
    expect(first).toMatchObject({
      status: "interrupted",
      failure: { name: "RunInterruptedError", phase: "body" },
    });
    expect(first?.cleanup).toEqual({ status: "ok", quit: true });
    for (const later of [second, third]) {
      expect(later).toMatchObject({ status: "blocked" });
      expect(later?.blockedReason).toMatch(/interrupted/);
    }
    expect(exitCodeFor(summary)).toBe(1);
    expect(formatRun(summary)).toMatch(/1 interrupted/);
    const report = readReport();
    expect(report.partial).toBeUndefined();
    expect(report.results.map((r) => r.status)).toEqual([
      "interrupted",
      "blocked",
      "blocked",
    ]);
    release();
  });

  it("interrupts a launch in flight without orphaning the session", async () => {
    const file = writeSpec(
      "launch.spec.ts",
      `
test("waits for a session", async ({ ae }) => { await ae.version(); });
`,
    );
    const transport = new SlowLaunchTransport(400);
    const controller = new AbortController();
    const pending = run(
      options(file, { transport, signal: controller.signal, timeoutMs: 30_000 }),
    );
    // Interrupt only once the launch is actually in flight.
    for (let i = 0; i < 500 && transport.launches === 0; i += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(transport.launches).toBe(1);
    controller.abort();
    const summary = await pending;

    expect(summary.results[0]).toMatchObject({
      status: "interrupted",
      failure: { name: "RunInterruptedError" },
    });
    // The launch that was already in flight completed and was torn down —
    // no After Effects is left running for nobody.
    expect(summary.results[0]?.cleanup).toEqual({ status: "ok", quit: true });
    expect(transport.closed).toBe(true);
    // The session did launch: the report must say so, or the evidence
    // claims a run that never touched a host.
    expect(summary.results[0]?.session?.launched).toBe(true);
  });
});

describe("a launch that outlives the run deadline", () => {
  it("still passes a normal test inside the deadline", async () => {
    const file = writeSpec(
      "normal-deadline.spec.ts",
      `test("passes", async ({ ae }) => { await ae.version(); });\n`,
    );
    const summary = await run(
      options(file, {
        deadline: deadlineIn(5_000, 5_100, 5_200),
        timeoutMs: 1_000,
      }),
    );
    expect(summary.results[0]).toMatchObject({ status: "passed" });
    expect(summary.results[0]?.failure?.recovery).toBeUndefined();
  });

  it("returns a typed pending failure at the caller deadline, then quarantines in recovery", async () => {
    const file = writeSpec(
      "unresolved-launch.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); });
test("second", async ({ ae }) => { await ae.version(); });
`,
    );
    const transport = new NeverLaunchTransport();
    const deadline = deadlineIn(2_000, 2_200, 3_500);
    const summary = await run(
      options(file, {
        transport,
        // Deadlines are absolute from before run(), so they must also cover
        // spec loading before the launch is even attempted.
        deadline,
        teardownTimeoutMs: 50,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    const returnedAtMs = monotonicNowMs();

    // The caller gets its typed result inside its own deadline — before the
    // recovery deadline, not after waiting for launch settlement (issue
    // #189). The launch itself is still in flight and stays owned.
    expect(returnedAtMs).toBeLessThanOrEqual(
      deadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    expect(transport.launches).toBe(1);
    expect(transport.closed).toBe(false);
    expect(summary.results[0]).toMatchObject({
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "launch",
        recovery: {
          delivery: "unknown",
          state: "unrecovered",
          reentry: "blocked",
          pending: true,
        },
      },
    });
    expect(summary.results[1]).toMatchObject({ status: "blocked" });
    expect(exitCodeFor(summary)).toBe(1);

    // The returned report is final: the same run generation keeps the
    // launch until the recovery deadline, then quarantines it — the
    // outcome lands in recovery.json, never by rewriting report.json.
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("quarantined");
    expect(record.events?.map((event) => event.kind)).toContain("launch-unresolved");
    expect(record.deadlines?.recoveryDeadlineMs).toBeGreaterThan(
      record.deadlines?.callerDeadlineMs ?? 0,
    );
    expect(transport.closed).toBe(false);
  });

  it("returns at the caller deadline and recovers a launch that settles inside recovery", async () => {
    const file = writeSpec(
      "delayed-launch.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); });
test("second", async ({ ae }) => { await ae.version(); });
`,
    );
    const transport = new GatedLaunchTransport();
    const deadline = deadlineIn(2_000, 2_200, 4_500);
    // Stamp the receipt inside the promise chain: the test below sleeps
    // past the caller deadline before releasing the launch, so measuring
    // after `await` would record the test's own wake-up, not run()'s return.
    const observed = run(
      options(file, {
        transport,
        deadline,
        teardownTimeoutMs: 200,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    ).then((summary) => ({ summary, returnedAtMs: monotonicNowMs() }));
    // Wait for the launch to be in flight, then release it only after the
    // caller deadline has passed but inside the recovery deadline.
    for (let i = 0; i < 500 && transport.launches === 0; i += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(transport.launches).toBe(1);
    const releaseAt = deadline.callerDeadlineMs + 50 - monotonicNowMs();
    if (releaseAt > 0) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, releaseAt));
    }
    transport.release();
    const { summary, returnedAtMs } = await observed;

    // run() did not wait for the late settlement: the typed result returned
    // inside the caller deadline — the recovery deadline is a separate,
    // later bound the tracker alone may use (issue #189).
    expect(returnedAtMs).toBeLessThanOrEqual(
      deadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    expect(summary.results[0]).toMatchObject({
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "launch",
        recovery: {
          delivery: "unknown",
          state: "unrecovered",
          reentry: "blocked",
          pending: true,
        },
      },
    });
    expect(summary.results[1]).toMatchObject({ status: "blocked" });

    // The deferred tracker settled the launch, tore the session down, and
    // recorded the outcome — on the same monotonic clock, after the return.
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("recovered");
    expect(record.returnedAtMs).toBeLessThanOrEqual(record.events?.[0]?.atMs ?? 0);
    expect(record.events?.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["launch-settled", "teardown"]),
    );
    expect(transport.launches).toBe(1);
    expect(transport.closed).toBe(true);
  });

  it("launches nothing when the caller deadline already expired", async () => {
    const file = writeSpec(
      "expired-deadline.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); });
test("second", async ({ ae }) => { await ae.version(); });
`,
    );
    const transport = new NeverLaunchTransport();
    const now = monotonicNowMs();
    const summary = await run(
      options(file, {
        transport,
        deadline: {
          callerDeadlineMs: now - 10,
          stopDeadlineMs: now - 5,
          recoveryDeadlineMs: now,
        },
      }),
    );

    expect(transport.launches).toBe(0);
    expect(summary.results).toMatchObject([{
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "load",
        recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" },
      },
    }]);
  });

  it("keeps the original short budget honest: normal work passes, unresolved work returns pending inside the deadline", async () => {
    // The #189 acceptance budget — caller 1000 / stop 1200 / recovery
    // 2000 ms — must still leave real execution time. A fixed headroom
    // subtraction would refuse even a responsive spec before launch; the
    // reserve is proportional so three quarters of the budget always
    // remains for work and a quarter for the return path (issue #189).
    // On Windows, spec transform and fixture setup under full-suite
    // parallel load can spend several hundred ms before the first body
    // runs, so the same 1 : 1.2 : 2 shape is kept with doubled headroom;
    // POSIX keeps the literal #189 numbers.
    const budgetScale = process.platform === "win32" ? 2 : 1;
    const passFile = writeSpec(
      "short-budget-pass.spec.ts",
      `
test("ok", async () => {
  globalThis.__shortBodies = (globalThis.__shortBodies ?? 0) + 1;
});
`,
    );
    const passTransport = new CountingLaunchTransport();
    const passDeadline = deadlineIn(
      1_000 * budgetScale,
      1_200 * budgetScale,
      2_000 * budgetScale,
    );
    const passSummary = await run(
      options(passFile, { transport: passTransport, deadline: passDeadline }),
    );
    // `returnedAtMs` is stamped inside run() at the instant the typed
    // result becomes receivable — asserting on it measures the runner's
    // receipt, not this test's own scheduling delay.
    expect(passSummary.returnedAtMs).toBeDefined();
    expect(passTransport.launches).toBe(1);
    expect((globalThis as { __shortBodies?: number }).__shortBodies).toBe(1);
    expect(passSummary.results[0]?.status).toBe("passed");
    expect(passSummary.returnedAtMs).toBeLessThanOrEqual(
      passDeadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );

    // Same budget, unresolved launch: one launch attempt, zero body runs,
    // and the typed pending result is still received inside the caller
    // deadline — then the tracker quarantines at the recovery deadline.
    const hangFile = writeSpec(
      "short-budget-hang.spec.ts",
      `
test("hangs", async ({ ae }) => {
  globalThis.__shortBodies = (globalThis.__shortBodies ?? 0) + 1;
  await ae.version();
});
`,
    );
    (globalThis as { __shortBodies?: number }).__shortBodies = 0;
    const hangTransport = new NeverLaunchTransport();
    const hangDeadline = deadlineIn(
      1_000 * budgetScale,
      1_200 * budgetScale,
      2_000 * budgetScale,
    );
    const hangSummary = await run(
      options(hangFile, { transport: hangTransport, deadline: hangDeadline }),
    );
    expect(hangTransport.launches).toBe(1);
    expect((globalThis as { __shortBodies?: number }).__shortBodies).toBe(0);
    expect(hangSummary.returnedAtMs).toBeLessThanOrEqual(
      hangDeadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    expect(hangSummary.results[0]).toMatchObject({
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "launch",
        recovery: { pending: true, reentry: "blocked" },
      },
    });
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("quarantined");

    // Same budget shape with the caller deadline already spent: nothing
    // starts — distinguished from the pending case above.
    const expiredTransport = new CountingLaunchTransport();
    const expiredDir = mkdtempSync(join(tmpdir(), "ae-test-expired-"));
    extraDirs.push(expiredDir);
    const expiredStart = monotonicNowMs();
    const expiredSummary = await run(
      options(passFile, {
        transport: expiredTransport,
        resultsDir: expiredDir,
        deadline: {
          callerDeadlineMs: expiredStart - 5,
          stopDeadlineMs: expiredStart + 200,
          recoveryDeadlineMs: expiredStart + 1_000,
        },
      }),
    );
    expect(expiredTransport.launches).toBe(0);
    expect(expiredSummary.results).toMatchObject([{
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "load",
        recovery: { delivery: "not-sent", state: "not-required", reentry: "blocked" },
      },
    }]);
  });

  it("returns at the caller deadline and lets the tracker drain to the stop deadline", async () => {
    const file = writeSpec(
      "deadline-body.spec.ts",
      `
test("hangs", async () => { await globalThis.__gate3; });
`,
    );
    let release!: () => void;
    (globalThis as { __gate3?: Promise<void> }).__gate3 = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    const transport = new FakeAfterEffectsTransport();
    const deadline = deadlineIn(2_000, 3_000, 5_000);
    const summary = await run(
      options(file, {
        transport,
        deadline,
        timeoutMs: 30_000,
        drainTimeoutMs: 30_000,
        teardownTimeoutMs: 200,
      }),
    );
    const returnedAtMs = monotonicNowMs();

    // The caller deadline stops the wait — not the drain: run() returns
    // before the stop deadline while the body is still in flight, and the
    // deferred tracker owns the drain + teardown (issue #189).
    expect(returnedAtMs).toBeLessThanOrEqual(
      deadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    expect(summary.results[0]).toMatchObject({
      status: "timed-out",
      failure: {
        name: "RunDeadlineError",
        phase: "body",
        bodyStillRunning: true,
        recovery: {
          delivery: "unknown",
          state: "unrecovered",
          reentry: "blocked",
          pending: true,
        },
      },
    });

    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("recovered");
    expect(record.events?.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["body-still-running", "teardown"]),
    );
    expect(transport.closed).toBe(true);
    release();
  });

  it("records the actual receipt separately from the recovery finish", async () => {
    const file = writeSpec(
      "receipt.spec.ts",
      `
      test("first", async ({ ae }) => { await ae.version(); });
      `,
    );
    const transport = new NeverLaunchTransport();
    const deadline = deadlineIn(1_600, 1_900, 3_400);
    const summary = await run(
      options(file, {
        transport,
        deadline,
        teardownTimeoutMs: 50,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    const returnedAtMs = monotonicNowMs();

    // The caller's receipt precedes the recovery finish on the same clock,
    // and both sit inside their own bounds — never conflated (issue #189).
    expect(returnedAtMs).toBeLessThanOrEqual(
      deadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("quarantined");
    expect(record.returnedAtMs).not.toBeNull();
    expect(record.returnedAtMs as number).toBeLessThanOrEqual(
      deadline.callerDeadlineMs + RECEIPT_DEADLINE_SLACK_MS,
    );
    // The record quotes the suite's receipt stamp — the same instant the
    // caller's await resolved, not a tracker-side approximation.
    const receiptGapMs = returnedAtMs - (record.returnedAtMs as number);
    expect(receiptGapMs).toBeGreaterThanOrEqual(0);
    expect(receiptGapMs).toBeLessThan(1_000);
    expect(record.finishedAtMs as number).toBeGreaterThan(
      record.returnedAtMs as number,
    );
    expect(summary.deadline).toEqual(deadline);
    expect(summary.finishedAtMs).toBeLessThanOrEqual(returnedAtMs + 50);
  });

  it("refuses reentry while recovery is in flight, then admits after it recovers", async () => {
    const file = writeSpec(
      "reentry.spec.ts",
      `
      test("first", async ({ ae }) => { await ae.version(); });
      `,
    );
    const transport = new GatedLaunchTransport();
    const deadline = deadlineIn(2_000, 2_200, 4_500);
    const pending = run(
      options(file, {
        transport,
        deadline,
        teardownTimeoutMs: 200,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    for (let i = 0; i < 500 && transport.launches === 0; i += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(transport.launches).toBe(1);
    const summary = await pending;
    expect(summary.results[0]?.failure?.recovery?.pending).toBe(true);

    // While the tracker still owns the launch, a separate run on the same
    // route is refused before it can launch — in this process (issue #189).
    const blockedDir = mkdtempSync(join(tmpdir(), "ae-test-reentry-"));
    extraDirs.push(blockedDir);
    const blockedTransport = new GatedLaunchTransport();
    const blocked = await run(
      options(file, { transport: blockedTransport, resultsDir: blockedDir }),
    );
    expect(blockedTransport.launches).toBe(0);
    expect(blocked.results[0]?.failure?.name).toBe("RouteAdmissionError");
    expect(blocked.results[0]?.failure?.admission?.reason).toMatch(
      /unreconciled ownership/,
    );

    // The launch settles inside recovery; once the outcome is `recovered`
    // the route is released and the next run launches normally.
    transport.release();
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("recovered");
    const admittedDir = mkdtempSync(join(tmpdir(), "ae-test-readmit-"));
    extraDirs.push(admittedDir);
    const admitted = await run(
      options(file, { resultsDir: admittedDir }),
    );
    expect(admitted.results[0]?.status).toBe("passed");
  });

  it("keeps refusing reentry after an unreconciled outcome", async () => {
    const file = writeSpec(
      "quarantine-reentry.spec.ts",
      `
      test("first", async ({ ae }) => { await ae.version(); });
      `,
    );
    const transport = new NeverLaunchTransport();
    await run(
      options(file, {
        transport,
        deadline: deadlineIn(1_600, 2_200, 3_200),
        teardownTimeoutMs: 50,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    const record = await awaitRecoveryRecord(8_000);
    expect(record.outcome).toBe("quarantined");

    // The recovery already finished — the marker stays and keeps refusing
    // until an operator verifies closure and removes it.
    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-reentry-"));
    extraDirs.push(nextDir);
    const nextTransport = new GatedLaunchTransport();
    const next = await run(
      options(file, { transport: nextTransport, resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.admission?.reason).toMatch(
      /unreconciled ownership/,
    );
  });

  it("retains ownership and still tears down a launch that settles after the recovery deadline", async () => {
    const file = writeSpec(
      "late-settle.spec.ts",
      `
      test("first", async ({ ae }) => { await ae.version(); });
      `,
    );
    const transport = new GatedLaunchTransport();
    await run(
      options(file, {
        transport,
        deadline: deadlineIn(1_600, 2_400, 3_400),
        teardownTimeoutMs: 200,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    const record = await awaitRecoveryRecord(8_000);
    expect(record.outcome).toBe("quarantined");
    expect(record.events?.map((event) => event.kind)).toContain(
      "launch-unresolved",
    );
    expect(transport.closed).toBe(false);

    // The launch settles only now — after the recovery deadline. Ownership
    // was retained: the session is closed through the same fixture and the
    // record is amended rather than abandoned (issue #189).
    transport.release();
    const amended = await awaitRecoveryRecord(
      8_000,
      (candidate) =>
        candidate.events?.some((event) => event.kind === "teardown-late") ===
        true,
    );
    expect(amended.events?.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["launch-settled-late", "teardown-late"]),
    );
    expect(transport.closed).toBe(true);

    // The outcome stays quarantined: the late close does not silently
    // reconcile the route.
    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-reentry-"));
    extraDirs.push(nextDir);
    const nextTransport = new GatedLaunchTransport();
    const next = await run(
      options(file, { transport: nextTransport, resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.admission?.reason).toMatch(
      /unreconciled ownership/,
    );
  });

  it("holds the route from acquisition through recovery and refuses every interloper", async () => {
    // Ownership is claimed BEFORE launch and held until the run's need for
    // recovery is determined (issue #192): a second run is refused while
    // the first is merely in flight — exclusion does not wait for recovery
    // to start — and stays refused until the claim is released.
    const file = writeSpec(
      "owner.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    const transportA = new GatedLaunchTransport();
    const dirA = mkdtempSync(join(tmpdir(), "ae-test-owner-a-"));
    extraDirs.push(dirA);
    const deadlineA = deadlineIn(2_000, 2_400, 10_000);
    const runA = run(
      options(file, {
        transport: transportA,
        resultsDir: dirA,
        deadline: deadlineA,
        teardownTimeoutMs: 200,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    for (let i = 0; i < 500 && transportA.launches === 0; i += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(transportA.launches).toBe(1);

    const refuseRun = async (tag: string) => {
      const dir = mkdtempSync(join(tmpdir(), `ae-test-owner-${tag}-`));
      extraDirs.push(dir);
      const transport = new CountingLaunchTransport();
      const summary = await run(options(file, { transport, resultsDir: dir }));
      expect(transport.launches).toBe(0);
      expect(summary.results[0]?.failure?.name).toBe("RouteAdmissionError");
      expect(summary.results[0]?.failure?.admission?.reason).toMatch(
        /unreconciled ownership/,
      );
    };

    // Refused while A is still running — the claim predates any recovery.
    await refuseRun("active");

    // A's caller deadline passes: the typed pending result returns while
    // the tracker carries the same claim through recovery.
    const summaryA = await runA;
    expect(summaryA.results[0]?.failure?.recovery?.pending).toBe(true);
    await refuseRun("recovering");

    // The launch settles inside recovery; `recovered` deletes this
    // generation's claim and only then does the route admit a new run.
    transportA.release();
    const recordDeadline = Date.now() + 10_000;
    let record: RecoveryRecord | undefined;
    for (;;) {
      const files = recoveryFiles(dirA);
      if (files.length > 0) {
        const candidate = JSON.parse(
          readFileSync(files[0] as string, "utf-8"),
        ) as RecoveryRecord;
        if (candidate.outcome !== undefined) {
          record = candidate;
          break;
        }
      }
      if (Date.now() >= recordDeadline) {
        throw new Error("recovery.json was not written");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    expect(record.outcome).toBe("recovered");

    const markerDir = join(pendingDir, "runner-fake-host");
    expect(
      existsSync(markerDir)
        ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
        : [],
    ).toHaveLength(0);

    const admittedDir = mkdtempSync(join(tmpdir(), "ae-test-owner-admitted-"));
    extraDirs.push(admittedDir);
    const admitted = await run(options(file, { resultsDir: admittedDir }));
    expect(admitted.results[0]?.status).toBe("passed");
  });

  it("refuses a run that forges external admission while a claim is unreconciled", async () => {
    const file = writeSpec(
      "forge-admission.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    // Leave an unreconciled claim on the route.
    await run(
      options(file, {
        transport: new NeverLaunchTransport(),
        deadline: deadlineIn(1_600, 2_400, 3_400),
        teardownTimeoutMs: 50,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    const record = await awaitRecoveryRecord(8_000);
    expect(record.outcome).toBe("quarantined");

    // There is no public delegation argument at all: `run()` cannot
    // declare its way past the claim, and even an injected unknown option
    // changes nothing — the held claim still refuses (issue #192).
    const forgedDir = mkdtempSync(join(tmpdir(), "ae-test-forged-"));
    extraDirs.push(forgedDir);
    const forgedTransport = new CountingLaunchTransport();
    const forged = await run({
      ...options(file, { transport: forgedTransport, resultsDir: forgedDir }),
      pendingRecoveryDelegation: Symbol("forged"),
    } as RunOptions);
    expect(forgedTransport.launches).toBe(0);
    expect(forged.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });

  it("refuses before launch when the marker store cannot accept a claim", async () => {
    const file = writeSpec(
      "unwritable-store.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    // A marker root that is a regular file: a deferred recovery could
    // not leave a cross-process hold, so admission fails before any
    // launch (issue #192). chmod cannot express an unwritable directory
    // on Windows, and a file root is the same fail-closed shape.
    const blocker = join(pendingDir, "blocker");
    writeFileSync(blocker, "x", "utf-8");
    process.env.AE_TEST_PENDING_DIR = blocker;
    try {
      const transport = new CountingLaunchTransport();
      const summary = await run(options(file, { transport }));
      expect(transport.launches).toBe(0);
      expect(summary.results[0]?.failure?.name).toBe("RouteAdmissionError");
      expect(summary.results[0]?.failure?.admission?.reason).toMatch(
        /unwritable/,
      );
    } finally {
      process.env.AE_TEST_PENDING_DIR = pendingDir;
    }
    // Restored store: the same run admits and passes — normal control.
    const admittedDir = mkdtempSync(join(tmpdir(), "ae-test-store-ok-"));
    extraDirs.push(admittedDir);
    const admitted = await run(options(file, { resultsDir: admittedDir }));
    expect(admitted.results[0]?.status).toBe("passed");
  });
});

/**
 * Launch resolves and the transport keeps a pending-launch record, then
 * the readiness probe is refused: the driver reports HostLeftRunningError
 * — the public rejection cannot prove no host exists (issue #192).
 */
class ProbeDeniedTransport extends FakeAfterEffectsTransport {
  launches = 0;
  override async launch(): Promise<void> {
    this.launches += 1;
    await super.launch();
  }
  pendingLaunch() {
    return {
      pid: 424242,
      startedAt: Date.now() - 1_000,
      executable: "/fake/AfterFX",
      presentAtLastLookup: true,
      session: null,
    };
  }
  override invoke(): Promise<void> {
    return Promise.reject(new Error("script delivery failed (-1743)"));
  }
}

/** Launch answers only when released, then rejects with a pending record kept. */
class GatedRejectTransport extends FakeAfterEffectsTransport {
  launches = 0;
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolvePromise) => {
    this.#release = resolvePromise;
  });
  override async launch(): Promise<void> {
    this.launches += 1;
    await this.#gate;
    throw new Error("spawn failed after the gate opened");
  }
  pendingLaunch() {
    return {
      pid: 434343,
      startedAt: Date.now() - 1_000,
      executable: "/fake/AfterFX",
      presentAtLastLookup: true,
      session: null,
    };
  }
  release(): void {
    this.#release?.();
  }
}

describe("a launch that rejects with the host unproven", () => {
  it("keeps the route refused after a HostLeftRunningError rejection", async () => {
    const file = writeSpec(
      "left-running.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    const transport = new ProbeDeniedTransport();
    const summary = await run(options(file, { transport }));
    expect(transport.launches).toBe(1);
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    // The claim survives as unreconciled: the marker file stays and the
    // next run on the same route is refused before any launch (issue #192).
    const markerDir = join(pendingDir, "runner-fake-host");
    const markers = existsSync(markerDir)
      ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
      : [];
    expect(markers).toHaveLength(1);
    const marker = JSON.parse(
      readFileSync(join(markerDir, markers[0] as string), "utf-8"),
    ) as { outcome?: string };
    expect(marker.outcome).toBe("unreconciled");

    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-left-running-"));
    extraDirs.push(nextDir);
    const nextTransport = new CountingLaunchTransport();
    const next = await run(
      options(file, { transport: nextTransport, resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });

  it("releases the route after a provable not-started rejection", async () => {
    const file = writeSpec(
      "not-started.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    // transport.launch() rejects before anything exists and the transport
    // reports no pending launch — the #150 recovery contract: the next
    // launch re-proves ownership itself (issue #192 control).
    const transport = new FakeAfterEffectsTransport();
    transport.launch = () => Promise.reject(new Error("spawn failed"));
    const summary = await run(options(file, { transport }));
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    const markerDir = join(pendingDir, "runner-fake-host");
    expect(
      existsSync(markerDir)
        ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
        : [],
    ).toHaveLength(0);

    const admittedDir = mkdtempSync(join(tmpdir(), "ae-test-not-started-"));
    extraDirs.push(admittedDir);
    const admitted = await run(options(file, { resultsDir: admittedDir }));
    expect(admitted.results[0]?.status).toBe("passed");
  });

  it("settles unreconciled when a deferred launch rejects unproven", async () => {
    const file = writeSpec(
      "late-left-running.spec.ts",
      `test("first", async ({ ae }) => { await ae.version(); });`,
    );
    const transport = new GatedRejectTransport();
    const deadline = deadlineIn(800, 1_200, 4_000);
    const pending = run(
      options(file, {
        transport,
        deadline,
        teardownTimeoutMs: 50,
        drainTimeoutMs: 50,
        timeoutMs: 30_000,
      }),
    );
    for (let i = 0; i < 500 && transport.launches === 0; i += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(transport.launches).toBe(1);
    const summary = await pending;
    expect(summary.results[0]?.failure?.recovery?.pending).toBe(true);

    // The gated launch rejects inside the recovery window with the host
    // unproven: the tracker must not record "recovered" — that outcome
    // would release a route an After Effects may still hold (issue #192).
    transport.release();
    const record = await awaitRecoveryRecord();
    expect(record.outcome).toBe("unrecovered");
    expect(record.events?.map((event) => event.kind)).toContain("launch-failed");

    const markerDir = join(pendingDir, "runner-fake-host");
    const markers = existsSync(markerDir)
      ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
      : [];
    expect(markers).toHaveLength(1);

    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-late-left-"));
    extraDirs.push(nextDir);
    const nextTransport = new CountingLaunchTransport();
    const next = await run(
      options(file, { transport: nextTransport, resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });
});

/**
 * A transport that is not the in-process fake: `kind` decides the route,
 * and its `pendingLaunch()` — or the lack of one — is the only evidence
 * about whether a rejected launch left a host behind (issue #192). The
 * bundled route record does not list `transport:*` routes, so these
 * tests admit the route through an explicit gate record.
 */
class ScriptKindTransport implements HostTransport {
  readonly kind = "script-invocation";
  launches = 0;
  available(): Promise<boolean> {
    return Promise.resolve(true);
  }
  launch(): Promise<void> {
    this.launches += 1;
    return Promise.reject(new Error("spawn failed"));
  }
  invoke(): Promise<void> {
    return Promise.reject(new Error("must not be invoked"));
  }
  ownership() {
    return { kind: "unknown" as const, evidence: "test" };
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Same route, but the transport kept a pending-launch record. */
class ScriptKindRecordTransport extends ScriptKindTransport {
  pendingLaunch() {
    return {
      pid: 515151,
      startedAt: Date.now() - 1_000,
      executable: "/fake/AfterFX",
      presentAtLastLookup: true,
      session: null,
    };
  }
}

/** Same route, rejecting with the one typed pre-host-contact proof. */
class ScriptKindNotInstalledTransport extends ScriptKindTransport {
  override launch(): Promise<void> {
    this.launches += 1;
    return Promise.reject(
      new AfterEffectsNotInstalledError(["/nonexistent/AE.app"]),
    );
  }
}

function scriptKindOptions(
  file: string,
  transport: ScriptKindTransport,
  overrides: Partial<RunOptions> = {},
): RunOptions {
  const record: RouteRecord = {
    version: 1,
    routes: [
      {
        id: "transport:script-invocation",
        platform: "any",
        entrypoint: "test",
        containment: "test",
        deadline: "test",
        ownership: "test",
        evidence: "test",
        qualification: "qualified",
        hardTimeout: {
          osProcess: false,
          independentDeadline: false,
          nonEscapeContainment: false,
        },
      },
    ],
  };
  return options(file, {
    transport,
    routeGate: new RouteGate(record),
    ...overrides,
  });
}

describe("a launch rejection on a non-fake transport", () => {
  const specBody = `test("first", async ({ ae }) => { await ae.version(); });`;

  it("keeps the route refused when the rejection cannot prove no host exists", async () => {
    const file = writeSpec("realkind-unproven.spec.ts", specBody);
    const transport = new ScriptKindTransport();
    const summary = await run(scriptKindOptions(file, transport));
    expect(transport.launches).toBe(1);
    expect(summary.results[0]?.status).toBe("failed");
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    // The claim survives as unreconciled: the next run on the same route
    // is refused before any launch — the audit counterexample is closed.
    const markerDir = join(pendingDir, "transport-script-invocation");
    const markers = existsSync(markerDir)
      ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
      : [];
    expect(markers).toHaveLength(1);

    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-realkind-next-"));
    extraDirs.push(nextDir);
    const nextTransport = new ScriptKindTransport();
    const next = await run(
      scriptKindOptions(file, nextTransport, { resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });

  it("keeps the route refused when the transport reports a pending launch", async () => {
    const file = writeSpec("realkind-record.spec.ts", specBody);
    const transport = new ScriptKindRecordTransport();
    const summary = await run(scriptKindOptions(file, transport));
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-realkind-rec-"));
    extraDirs.push(nextDir);
    const nextTransport = new ScriptKindTransport();
    const next = await run(
      scriptKindOptions(file, nextTransport, { resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });

  it("keeps the route refused when pendingLaunch() answers null — null is not proof", async () => {
    const file = writeSpec("realkind-null.spec.ts", specBody);
    // pendingLaunch() === null means "started nothing" OR "ownership
    // proven" — the transport contract cannot tell them apart, so the
    // rejection holds the claim like any unproven outcome (issue #192
    // re-audit).
    class NullAttestingTransport extends ScriptKindTransport {
      pendingLaunch(): null {
        return null;
      }
    }
    const transport = new NullAttestingTransport();
    const summary = await run(scriptKindOptions(file, transport));
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    const markerDir = join(pendingDir, "transport-script-invocation");
    const markers = existsSync(markerDir)
      ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
      : [];
    expect(markers).toHaveLength(1);

    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-realkind-null-"));
    extraDirs.push(nextDir);
    const nextTransport = new ScriptKindTransport();
    const next = await run(
      scriptKindOptions(file, nextTransport, { resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(0);
    expect(next.results[0]?.failure?.name).toBe("RouteAdmissionError");
  });

  it("releases the route on a typed pre-host-contact rejection", async () => {
    const file = writeSpec("realkind-notinstalled.spec.ts", specBody);
    // AfterEffectsNotInstalledError is thrown by install resolution
    // before any transport or spawn exists — the one positive proof a
    // non-fake rejection can carry (issue #192 re-audit).
    const transport = new ScriptKindNotInstalledTransport();
    const summary = await run(scriptKindOptions(file, transport));
    expect(transport.launches).toBe(1);
    expect(summary.results[0]?.failure?.phase).toBe("launch");

    const markerDir = join(pendingDir, "transport-script-invocation");
    expect(
      existsSync(markerDir)
        ? readdirSync(markerDir).filter((name) => name.endsWith(".json"))
        : [],
    ).toHaveLength(0);

    // The #150 contract holds on a real-kind route too: the next launch
    // is admitted and re-proves ownership itself.
    const nextDir = mkdtempSync(join(tmpdir(), "ae-test-realkind-ok-"));
    extraDirs.push(nextDir);
    const nextTransport = new ScriptKindTransport();
    const next = await run(
      scriptKindOptions(file, nextTransport, { resultsDir: nextDir }),
    );
    expect(nextTransport.launches).toBe(1);
    expect(next.results[0]?.failure?.phase).toBe("launch");
  });
});

describe("a spec that fails to load", () => {
  it("is reported as its own failure while the rest of the suite still runs", async () => {
    const bad = writeSpec(
      "broken.spec.ts",
      `throw new Error("syntax is not the problem; this file just cannot load");\n`,
    );
    const good = writeSpec(
      "good.spec.ts",
      `test("still runs", async ({ ae }) => { await ae.version(); });\n`,
    );

    const summary = await run(options([bad, good]));

    expect(summary.results).toHaveLength(2);
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      failure: { phase: "load" },
    });
    expect(summary.results[0]?.failure?.message).toMatch(/cannot load/);
    expect(summary.results[1]).toMatchObject({ status: "passed" });
    expect(exitCodeFor(summary)).toBe(1);
  });
});

describe("a body that outlives its context", () => {
  it("has every handle revoked, writes nothing, and lets the next test run", async () => {
    // Same ordering contract as the held-methods spec below: the preamble
    // must park the body before the budget expires, and the probe must fire
    // after revocation but inside the drain window.
    const BODY_TIMEOUT_MS = 1_500;
    const LATE_CALL_DELAY_MS = BODY_TIMEOUT_MS + 400;
    const file = writeSpec(
      "zombie.spec.ts",
      `
import { existsSync } from "node:fs";
import { join } from "node:path";

test("times out with work left behind", async ({ ae, fixture, expectFrame, testInfo }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const comp = await project.comp("Main");
  const layer = await comp.layer("Solid 1");
  const effect = await layer.effects.apply("ADBE Fake Gaussian Blur");
  const parameter = effect.parameter("Amount");
  const expectation = expectFrame(await comp.renderFrame(0));
  const late = (globalThis.__late ??= {});
  // Handles derived before the timeout: a zombie holding any of these must
  // hit the same revoked boundary as the context entry points.
  late.project = project;
  late.comp = comp;
  late.parameter = parameter;
  late.expectation = expectation;
  setTimeout(() => {
    const attempt = (name, fn) => {
      try { fn(); late[name] = "no-throw"; }
      catch (error) { late[name] = error.name; }
    };
    attempt("ae", () => ae.version());
    attempt("attach", () => fixture.attach("late.txt", "late"));
    attempt("fixtureProject", () => fixture.project("fixture.aep"));
    attempt("project", () => late.project.comp("Main"));
    attempt("comp", () => late.comp.renderFrame(1));
    attempt("parameter", () => late.parameter.set(1));
    attempt("expectFrameCall", () => expectFrame({}));
    attempt("expectation", () => late.expectation.toMatchSnapshot("late"));
    attempt("expect", () => expect(1).toBe(1));
    late.attachPath = join(testInfo.outputDir, "late.txt");
  }, ${LATE_CALL_DELAY_MS});
  await new Promise(() => {});
});
test("the next test runs clean", async () => {
  const late = globalThis.__late;
  expect(late.ae).toBe("TestContextRevokedError");
  expect(late.attach).toBe("TestContextRevokedError");
  expect(late.fixtureProject).toBe("TestContextRevokedError");
  expect(late.project).toBe("TestContextRevokedError");
  expect(late.comp).toBe("TestContextRevokedError");
  expect(late.parameter).toBe("TestContextRevokedError");
  expect(late.expectFrameCall).toBe("TestContextRevokedError");
  expect(late.expectation).toBe("TestContextRevokedError");
  // expect is a pure assertion helper, not a handle on test state: it still works.
  expect(late.expect).toBe("no-throw");
  expect(existsSync(late.attachPath)).toBe(false);
});
`,
    );

    const summary = await run(
      options(file, { drainTimeoutMs: 1_500, timeoutMs: BODY_TIMEOUT_MS }),
    );

    const [first, second] = summary.results;
    expect(first).toMatchObject({
      status: "timed-out",
      failure: { name: "TestTimeoutError", bodyStillRunning: true },
      cleanup: { status: "ok", quit: true },
    });
    // Teardown succeeded, so the run moved on — and the zombie's late work
    // was refused instead of reaching the host or the results directory.
    expect(second).toMatchObject({ status: "passed" });
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("is already revoked while the runner drains a late-settling body", async () => {
    const file = writeSpec(
      "drain-zombie.spec.ts",
      `
test("settles during the drain", async ({ ae }) => {
  globalThis.__body2started = true;
  await globalThis.__gate2;
  try {
    await ae.version();
    globalThis.__late2 = "no-throw";
  } catch (error) {
    globalThis.__late2 = error.name;
  }
});
test("the next test observes the refusal", async () => {
  expect(globalThis.__late2).toBe("TestContextRevokedError");
});
`,
    );
    let release!: () => void;
    (globalThis as { __gate2?: Promise<void> }).__gate2 = new Promise<void>(
      (resolvePromise) => {
        release = resolvePromise;
      },
    );
    (globalThis as { __late2?: string | undefined }).__late2 = undefined;

    const controller = new AbortController();
    const pending = run(
      options(file, { drainTimeoutMs: 2_000, timeoutMs: 100, signal: controller.signal }),
    );
    // Anchor to body start, not run() start: launch jitter must not let
    // the release beat the body's own 100 ms budget. Once the body is
    // running, wait past that budget, then release inside the drain.
    const startedDeadline = Date.now() + 10_000;
    while (
      !(globalThis as { __body2started?: boolean }).__body2started
    ) {
      if (Date.now() >= startedDeadline) {
        throw new Error("spec body never started");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    release();
    const summary = await pending;
    controller.abort();

    const [first, second] = summary.results;
    expect(first).toMatchObject({ status: "timed-out" });
    // The body settled inside the drain, so it is not flagged as still
    // running — but its post-budget call was already refused.
    expect(first?.failure?.bodyStillRunning).toBeUndefined();
    expect(second).toMatchObject({ status: "passed" });
    expect((globalThis as { __late2?: string }).__late2).toBe("TestContextRevokedError");
  });

  it("refuses method references the body captured before the timeout", async () => {
    const baselineDir = mkdtempSync(join(tmpdir(), "ae-test-baselines-"));
    extraDirs.push(baselineDir);
    // The body must reach its never-settling park before the budget expires,
    // and the late-call probe must fire after revocation but inside the drain
    // window. Both orderings are wall-clock races on a loaded runner, so the
    // budget is sized far above the fake-host preamble and the probe delay is
    // derived from it rather than picked independently.
    const BODY_TIMEOUT_MS = 1_500;
    const LATE_CALL_DELAY_MS = BODY_TIMEOUT_MS + 400;
    const file = writeSpec(
      "held-methods.spec.ts",
      `
test("captures methods, then outlives its budget", async ({ ae, fixture, expectFrame }) => {
  const project = await ae.openProject(fixture.project("fixture.aep"));
  const comp = await project.comp("Main");
  const layer = await comp.layer("Solid 1");
  const effect = await layer.effects.apply("ADBE Fake Gaussian Blur");
  const parameter = effect.parameter("Amount");
  const expectation = expectFrame(await comp.renderFrame(0));
  // Held before the timeout: unbound method references, not proxy property
  // reads at call time. Calling one after revocation must not dispatch.
  const held = {
    version: ae.version,
    openProject: ae.openProject,
    renderFrame: comp.renderFrame,
    setParameter: parameter.set,
    matchSnapshot: expectation.toMatchSnapshot,
    projectPath: fixture.project("fixture.aep"),
  };
  // The same references still work while the context is live.
  await held.version();
  globalThis.__heldLate = {};
  setTimeout(() => {
    const late = globalThis.__heldLate;
    const attempt = (name, fn) => {
      try {
        const result = fn();
        if (result !== null && typeof result === "object" && typeof result.catch === "function") {
          result.catch(() => {});
        }
        late[name] = "no-throw";
      } catch (error) {
        late[name] = error.name;
      }
    };
    attempt("version", () => held.version());
    attempt("openProject", () => held.openProject(held.projectPath));
    attempt("renderFrame", () => held.renderFrame(9));
    attempt("setParameter", () => held.setParameter(1));
    attempt("matchSnapshot", () => held.matchSnapshot("held-baseline"));
  }, ${LATE_CALL_DELAY_MS});
  await new Promise(() => {});
});
test("the observer checks the refusals and the evidence", async () => {
  const late = globalThis.__heldLate;
  for (const name of ["version", "openProject", "renderFrame", "setParameter", "matchSnapshot"]) {
    expect(late[name]).toBe("TestContextRevokedError");
  }
});
`,
    );

    const summary = await run(
      options(file, {
        baselineDir,
        updateSnapshots: true,
        // The drain must still be open when the probe fires: it is scheduled
        // BODY_TIMEOUT_MS + 400 after the preamble parks the body, so the
        // drain window needs to comfortably outlast that delay.
        drainTimeoutMs: 1_500,
        timeoutMs: BODY_TIMEOUT_MS,
      }),
    );

    const [first, second] = summary.results;
    expect(first).toMatchObject({
      status: "timed-out",
      failure: { name: "TestTimeoutError", bodyStillRunning: true },
      cleanup: { status: "ok", quit: true },
    });
    expect(second).toMatchObject({ status: "passed" });

    // No post-revoke call reached the host: the trace holds exactly the
    // operations the live body dispatched — one project open, one render,
    // and no parameter write at all.
    const tracePath = join(
      resultsDir,
      first!.id.replace(/[^a-zA-Z0-9._-]+/g, "-"),
      "trace.jsonl",
    );
    const ops = readFileSync(tracePath, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => (JSON.parse(line) as { op: string }).op);
    expect(ops.filter((op) => op === "project.open")).toHaveLength(1);
    expect(ops.filter((op) => op === "comp.renderFrame")).toHaveLength(1);
    expect(ops.filter((op) => op === "effect.setParameter")).toHaveLength(0);

    // The held snapshot matcher wrote no baseline.
    const baselineFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else {
          baselineFiles.push(path);
        }
      }
    };
    try {
      walk(baselineDir);
    } catch {
      // No baseline directory at all is also a pass.
    }
    expect(baselineFiles.filter((path) => path.includes("held-baseline"))).toHaveLength(0);
  });

  it("revokes handles a passing body left behind in detached work", async () => {
    const file = writeSpec(
      "pass-zombie.spec.ts",
      `
test("passes and leaves a detached worker", async ({ ae, fixture }) => {
  const late = (globalThis.__late3 ??= {});
  let release;
  globalThis.__gate3 = new Promise((resolvePromise) => { release = resolvePromise; });
  globalThis.__zombie3 = (async () => {
    await globalThis.__gate3;
    try { await ae.version(); late.ae = "no-throw"; }
    catch (error) { late.ae = error.name; }
    try { await fixture.attach("zombie.txt", "zombie"); late.attach = "no-throw"; }
    catch (error) { late.attach = error.name; }
  })();
  globalThis.__release3 = release;
});
test("the observer releases and checks the zombie", async () => {
  globalThis.__release3();
  await globalThis.__zombie3;
  expect(globalThis.__late3.ae).toBe("TestContextRevokedError");
  expect(globalThis.__late3.attach).toBe("TestContextRevokedError");
});
`,
    );

    const summary = await run(options(file));

    expect(summary.results.map((result) => result.status)).toEqual(["passed", "passed"]);
    expect((globalThis as { __late3?: Record<string, string> }).__late3).toEqual({
      ae: "TestContextRevokedError",
      attach: "TestContextRevokedError",
    });
  });
});

describe("report.json during the run", () => {
  it("is on disk after every result, marked partial until the final write", async () => {
    const file = writeSpec(
      "two.spec.ts",
      `
test("first", async ({ ae }) => { await ae.version(); });
test("second", async ({ ae }) => { await ae.version(); });
`,
    );
    const snapshots: { partial: boolean | undefined; count: number }[] = [];
    await run(
      options(file, {
        onResult: () => {
          const report = readReport();
          snapshots.push({ partial: report.partial, count: report.results.length });
        },
      }),
    );

    // Each onResult observed a report that already contained its result,
    // and every intermediate snapshot was marked partial.
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({ partial: true, count: 1 });
    expect(snapshots[1]).toMatchObject({ partial: true, count: 2 });
    const final = readReport();
    expect(final.partial).toBeUndefined();
    expect(final.results).toHaveLength(2);
  });
});


const POSIX = process.platform !== "win32";
const CLI = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "dist",
  "cli.js",
);

/**
 * Runner death as a real process (issue #173): the built CLI runs against
 * the fake host while the test signals it. SIGTERM must take the bounded
 * interrupt path and finalize report.json; SIGKILL must leave the last
 * persisted snapshot marked `partial` with no fabricated result for the
 * in-flight test. No After Effects is involved.
 */
(POSIX ? describe : describe.skip)("runner death (real process)", () => {
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  function deathSpec(): string {
    return writeSpec(
      "death.spec.ts",
      `
test("quick", async ({ ae }) => { await ae.version(); expect(1).toBe(1); });
test("slow", async ({ ae }) => { await ae.version(); await new Promise((r) => setTimeout(r, 15000)); });
`,
    );
  }

  function spawnCli(spec: string): ChildProcess {
    const child = spawn(
      process.execPath,
      [
        CLI,
        "--fake-host",
        "--results-dir",
        resultsDir,
        "--projects-dir",
        projectDir,
        "--timeout",
        "30000",
        spec,
      ],
      { stdio: "ignore", env: { ...process.env, VITEST: "1", AE_TEST_PENDING_DIR: pendingDir } },
    );
    children.push(child);
    return child;
  }

  async function waitForResults(count: number): Promise<void> {
    const path = join(resultsDir, "report.json");
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (existsSync(path)) {
        try {
          const report = JSON.parse(readFileSync(path, "utf8")) as {
            results?: unknown[];
          };
          if ((report.results?.length ?? 0) >= count) {
            return;
          }
        } catch {
          // partial write; retry
        }
      }
      if (Date.now() > deadline) {
        throw new Error("waitForResults timed out");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
  }

  it("SIGTERM takes the bounded interrupt path and finalizes report.json", async () => {
    const child = spawnCli(deathSpec());
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolvePromise) => child.once("exit", (code, signal) => resolvePromise({ code, signal })),
    );
    // The first result is persisted while "slow" is in flight.
    await waitForResults(1);
    child.kill("SIGTERM");

    const { code, signal } = await exited;
    expect(signal).toBeNull();
    expect(code).toBe(130);

    const report = readReport() as RunSummary & { results: { title?: string; status?: string }[] };
    // The final write dropped `partial`: this report claims a finished run.
    expect(report.partial).toBeUndefined();
    const byTitle = new Map(report.results.map((r) => [r.title, r.status]));
    expect(byTitle.get("quick")).toBe("passed");
    // The in-flight test is interrupted, never silently passed.
    expect(byTitle.get("slow")).not.toBe("passed");
    expect(["interrupted", "timed-out", "blocked", "failed"]).toContain(
      byTitle.get("slow"),
    );
  }, 40_000);

  it("SIGKILL leaves a partial report with the evidence collected so far", async () => {
    const child = spawnCli(deathSpec());
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolvePromise) => child.once("exit", (code, signal) => resolvePromise({ code, signal })),
    );
    await waitForResults(1);
    child.kill("SIGKILL");

    const { signal } = await exited;
    expect(signal).toBe("SIGKILL");

    const report = readReport() as RunSummary & { results: { title?: string; status?: string }[] };
    // The last persisted snapshot is explicitly partial — it must never
    // be mistaken for a completed run.
    expect(report.partial).toBe(true);
    expect(report.results.find((r) => r.title === "quick")?.status).toBe("passed");
    // The in-flight test has no result at all: absence is the honest
    // record, not a fabricated pass or failure.
    expect(report.results.find((r) => r.title === "slow")).toBeUndefined();
  }, 40_000);
});

/**
 * The overall-run enforcer as a real process (issue #201): the built CLI is
 * bounded by `AE_TEST_OVERALL_TIMEOUT_MS` / `AE_TEST_OVERALL_KILL_GRACE_MS`
 * even for stalls the in-run deadlines cannot see — a synchronous block in
 * spec evaluation or a test body freezes the main thread's timers, and only
 * the worker-thread enforcer still fires. Parent loss takes the same
 * interrupt path through the ppid watcher. No After Effects is involved.
 */
(POSIX ? describe : describe.skip)("overall bound (real process)", () => {
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  function spawnCli(
    spec: string,
    env: Record<string, string> = {},
    stderr: "pipe" | number = "pipe",
    output = resultsDir,
  ): ChildProcess {
    const child = spawn(
      process.execPath,
      [
        CLI,
        "--fake-host",
        "--results-dir",
        output,
        "--projects-dir",
        projectDir,
        "--timeout",
        "30000",
        spec,
      ],
      {
        stdio: ["ignore", "pipe", stderr],
        env: { ...process.env, ...env, VITEST: "1", AE_TEST_PENDING_DIR: pendingDir },
      },
    );
    children.push(child);
    return child;
  }

  function exited(child: ChildProcess) {
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolvePromise, reject) => {
        child.once("exit", (code, signal) => resolvePromise({ code, signal }));
        child.once("error", reject);
      },
    );
  }

  async function exitedWithin(child: ChildProcess, boundMs: number) {
    let killedByTest = false;
    const fallback = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killedByTest = true;
        child.kill("SIGKILL");
      }
    }, boundMs);
    try {
      return { ...await exited(child), killedByTest };
    } finally {
      clearTimeout(fallback);
    }
  }

  it("interrupts a run that outlives the overall bound", async () => {
    const spec = writeSpec(
      "overall-async.spec.ts",
      `test("sleeps past every bound", async () => { await new Promise((r) => setTimeout(r, 60000)); });\n`,
    );
    const child = spawnCli(spec, {
      AE_TEST_OVERALL_TIMEOUT_MS: "1200",
      AE_TEST_OVERALL_KILL_GRACE_MS: "30000",
    });
    const began = Date.now();
    const { code, signal } = await exited(child);
    // The graceful tier fired: SIGINT reached a live loop, the run was
    // interrupted and finalized rather than killed outright.
    expect(signal).toBeNull();
    expect(code).toBe(130);
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(readReport().results[0]?.status).toBe("interrupted");
  }, 40_000);

  it("SIGKILLs a spec whose evaluation blocks the loop synchronously", async () => {
    const spec = writeSpec(
      "overall-sync.spec.ts",
      `while (true) {}\ntest("never registered", async () => {});\n`,
    );
    const child = spawnCli(spec, {
      AE_TEST_OVERALL_TIMEOUT_MS: "1200",
      AE_TEST_OVERALL_KILL_GRACE_MS: "800",
    });
    const began = monotonicNowMs();
    const outcome = await exitedWithin(child, 6_000);
    // SIGINT cannot be handled while the loop is blocked; the escalation
    // tier is what ends this process.
    expect(outcome).toEqual({ signal: "SIGKILL", code: null, killedByTest: false });
    expect(monotonicNowMs() - began).toBeLessThan(6_000);
  }, 40_000);

  it.each(["normal", "read-only", "blocked"] as const)("SIGKILLs a blocked test body with %s stderr", async (stderrMode) => {
    const bodyStarted = join(specsDir, "body-started");
    const writesStarted = join(specsDir, "writes-started");
    const writesFinished = join(specsDir, "writes-finished");
    const spec = writeSpec(
      "overall-body-sync.spec.ts",
      `import { writeFileSync, writeSync } from "node:fs";
test("finishes first", async () => {});
test("blocks forever", async () => {
  writeFileSync(${JSON.stringify(bodyStarted)}, "");
  ${stderrMode === "blocked" ? `const chunk = Buffer.alloc(4096);
  writeSync(2, chunk);
  writeFileSync(${JSON.stringify(writesStarted)}, "");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let written = 0; written < 4096;) {
    try {
      writeSync(2, chunk);
      written += 1;
    } catch (error) {
      if (error.code === "EINTR") continue;
      if (error.code !== "EAGAIN") throw error;
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  writeFileSync(${JSON.stringify(writesFinished)}, "");` : ""}
  while (true) {}
});`,
    );
    const stderrPath = join(specsDir, "stderr");
    let stderr: "pipe" | number = "pipe";
    if (stderrMode === "read-only") {
      writeFileSync(stderrPath, "");
      stderr = openSync(stderrPath, "r");
    } else if (stderrMode === "blocked") {
      execFileSync("mkfifo", [stderrPath], { timeout: 2_000 });
      // Keep a reader open without draining it, even when the FIFO is full.
      stderr = openSync(stderrPath, "r+");
    }
    const began = monotonicNowMs();
    const externalBoundMs = 6_000;
    let child: ChildProcess;
    let outcome: Awaited<ReturnType<typeof exitedWithin>>;
    try {
      child = spawnCli(spec, {
        AE_TEST_OVERALL_TIMEOUT_MS: "1200",
        AE_TEST_OVERALL_KILL_GRACE_MS: "800",
      }, stderr);
      outcome = await exitedWithin(child, externalBoundMs);
    } finally {
      if (stderr !== "pipe") {
        closeSync(stderr);
      }
    }
    expect(outcome, outcome.code === null ? undefined : JSON.stringify(readReport())).toEqual({
      signal: "SIGKILL",
      code: null,
      killedByTest: false,
    });
    expect(monotonicNowMs() - began).toBeLessThan(externalBoundMs);
    expect(existsSync(bodyStarted)).toBe(true);
    expect(existsSync(writesStarted)).toBe(stderrMode === "blocked");
    expect(existsSync(writesFinished)).toBe(false);
    expect(readReport()).toMatchObject({ partial: true, results: [{ status: "passed" }] });

    const claims = join(pendingDir, "runner-fake-host");
    const claimFiles = readdirSync(claims);
    expect(claimFiles).toHaveLength(1);
    const claimPath = join(claims, claimFiles[0]!);
    const claim = readFileSync(claimPath, "utf-8");
    expect(JSON.parse(claim)).toMatchObject({ phase: "run", pid: child.pid });

    const nextBody = join(specsDir, "next-body");
    const nextSpec = writeSpec("after-kill.spec.ts", `
import { writeFileSync } from "node:fs";
test("cannot acquire the retained claim", async () => { writeFileSync(${JSON.stringify(nextBody)}, ""); });`);
    const nextOutput = join(resultsDir, "next");
    const next = spawnCli(nextSpec, {
      AE_TEST_OVERALL_TIMEOUT_MS: "1200",
      AE_TEST_OVERALL_KILL_GRACE_MS: "800",
    }, "pipe", nextOutput);
    expect(await exitedWithin(next, externalBoundMs)).toEqual({ signal: null, code: 1, killedByTest: false });
    const nextReport = JSON.parse(readFileSync(join(nextOutput, "report.json"), "utf-8")) as ReportSnapshot;
    expect(nextReport.results).toMatchObject([{
      failure: { name: "RouteAdmissionError", phase: "launch" },
    }]);
    expect(existsSync(nextBody)).toBe(false);
    expect(readdirSync(claims)).toEqual(claimFiles);
    expect(readFileSync(claimPath, "utf-8")).toBe(claim);
  }, 40_000);

  it("exits normally without the enforcer firing", async () => {
    const spec = writeSpec(
      "overall-clean.spec.ts",
      `test("quick", async ({ ae }) => { await ae.version(); expect(1).toBe(1); });\n`,
    );
    const child = spawnCli(spec, {
      AE_TEST_OVERALL_TIMEOUT_MS: "60000",
      AE_TEST_OVERALL_KILL_GRACE_MS: "60000",
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    const { code, signal } = await exited(child);
    expect(signal).toBeNull();
    expect(code).toBe(0);
    expect(stderr).not.toContain("overall run bound");
  }, 40_000);

  it("stops when the parent process is gone", async () => {
    // An intermediate parent spawns the CLI, stays alive long enough for the
    // CLI to record its pid as the parent, then exits; the CLI is reparented
    // to init and the ppid watcher takes the interrupt path. (If the parent
    // exits before the CLI first reads process.ppid, the CLI starts already
    // parented to init and the watcher is disarmed by design.)
    const spec = writeSpec(
      "orphan.spec.ts",
      `test("sleeps", async () => { await new Promise((r) => setTimeout(r, 60000)); });\n`,
    );
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ${JSON.stringify([
          CLI,
          "--fake-host",
          "--results-dir",
          resultsDir,
          "--projects-dir",
          projectDir,
          "--timeout",
          "8000",
          spec,
        ])}, { stdio: "ignore" }).unref();
setTimeout(() => process.exit(0), 2000);`,
      ],
      { stdio: "ignore", env: { ...process.env, VITEST: "1", AE_TEST_PENDING_DIR: pendingDir } },
    );
    children.push(parent);
    const parentExit = new Promise<void>((resolvePromise) =>
      parent.once("exit", () => resolvePromise()),
    );
    await parentExit;
    // The grandchild is now orphaned; poll the report for its interrupted
    // result, which only the ppid watcher could have produced.
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (existsSync(join(resultsDir, "report.json"))) {
        try {
          if (readReport().results[0]?.status === "interrupted") {
            return;
          }
        } catch {
          // partial write; retry
        }
      }
      if (Date.now() > deadline) {
        throw new Error("orphaned CLI did not interrupt itself");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
  }, 40_000);
});
