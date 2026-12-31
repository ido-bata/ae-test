/**
 * Fault-injection suite for recovery continuation (Issue #151, parent
 * #143). Every fault runs against the in-repo fake AE host — no real
 * After Effects — and each case verifies the continuation verdict, the
 * resulting statuses/exit code, and what report.json actually recorded.
 *
 * The contract under test: recoverable anomalies continue, a breaking
 * environment leaves within bounded time with a reason, and nothing —
 * failure, missing evidence, unsupported paths — is converted into a
 * pass.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";

import { exitCodeFor, run } from "../../dist/index.js";
import type { RunSummary } from "../../dist/index.js";

let resultsDir: string;
let specsDir: string;
let projectDir: string;
let pendingDir: string;
let savedPendingDir: string | undefined;
let specCounter: number;

beforeEach(() => {
  resultsDir = mkdtempSync(join(tmpdir(), "ae-test-fault-"));
  specsDir = mkdtempSync(join(tmpdir(), "ae-test-fault-specs-"));
  projectDir = mkdtempSync(join(tmpdir(), "ae-test-fault-projects-"));
  // Fault injections leave route claims unreconciled on purpose
  // (issue #192); each test gets its own marker store so one case's
  // hold cannot refuse the next case's admission.
  pendingDir = mkdtempSync(join(tmpdir(), "ae-test-pending-"));
  savedPendingDir = process.env.AE_TEST_PENDING_DIR;
  process.env.AE_TEST_PENDING_DIR = pendingDir;
  writeFileSync(join(projectDir, "fixture.aep"), "placeholder");
  (globalThis as { __bodies?: string[] }).__bodies = [];
  specCounter = 0;
});

afterEach(() => {
  if (savedPendingDir === undefined) {
    delete process.env.AE_TEST_PENDING_DIR;
  } else {
    process.env.AE_TEST_PENDING_DIR = savedPendingDir;
  }
  for (const dir of [resultsDir, specsDir, projectDir, pendingDir]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DIST_URL = pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href;

/**
 * A spec of `count` tests named t1..tN. Each body records its name and
 * runs `await ae.version()` unless `bodies[i]` supplies a replacement
 * statement (still inside the test body, `ae` in scope).
 */
function spec(bodies: readonly (string | undefined)[] = []): string {
  const count = Math.max(bodies.length, 3);
  const path = join(specsDir, `fault-${specCounter++}.spec.ts`);
  const tests = Array.from({ length: count }, (_, i) => {
    const name = `t${i + 1}`;
    const extra = bodies[i] ?? "await ae.version();";
    return `test(${JSON.stringify(name)}, async ({ ae }) => {\n` +
      `  globalThis.__bodies.push(${JSON.stringify(name)});\n` +
      `  ${extra}\n` +
      `});`;
  }).join("\n");
  writeFileSync(
    path,
    `import { test, expect } from ${JSON.stringify(DIST_URL)};\n${tests}\n`,
    "utf-8",
  );
  return path;
}

const bodies = () => (globalThis as { __bodies?: string[] }).__bodies ?? [];

function readReport(): RunSummary {
  return JSON.parse(readFileSync(join(resultsDir, "report.json"), "utf-8")) as RunSummary;
}

function statuses(summary: RunSummary): string[] {
  return summary.results.map((result) => result.status);
}

/** Fail transport.launch() for the 1-based launch ordinals in `failOn`. */
function failLaunches(
  transport: FakeAfterEffectsTransport,
  failOn: (launchNumber: number) => boolean,
  error = new Error("spawn failed"),
): void {
  let launches = 0;
  const base = transport.launch.bind(transport);
  transport.launch = () => {
    launches += 1;
    return failOn(launches) ? Promise.reject(error) : base();
  };
}

/**
 * Arm a one-shot invoke failure: the next host-script invocation after a
 * spec body sets `globalThis.__failInvoke` rejects, deterministically —
 * no dependence on how many probes a launch happens to run first.
 */
function armInvokeFailure(
  transport: FakeAfterEffectsTransport,
  error: Error,
): void {
  const base = transport.invoke.bind(transport);
  transport.invoke = (entry: string) => {
    const flag = (globalThis as { __failInvoke?: string | undefined }).__failInvoke;
    if (flag !== undefined) {
      (globalThis as { __failInvoke?: string | undefined }).__failInvoke = undefined;
      return Promise.reject(error);
    }
    return base(entry);
  };
}

const ARM_INVOKE = 'globalThis.__failInvoke = "armed";';

/**
 * Crash the fake host: once a spec body sets `globalThis.__crashed`, every
 * host-script invocation rejects — the "host stopped answering" shape a
 * real crash produces. Session teardown still resolves (there is nothing
 * left to quit), so cleanliness is proven by close, not by the crash.
 */
function crashHost(transport: FakeAfterEffectsTransport): void {
  const base = transport.invoke.bind(transport);
  transport.invoke = (entry: string) =>
    (globalThis as { __crashed?: boolean }).__crashed === true
      ? Promise.reject(new Error("host is gone"))
      : base(entry);
}

describe("recoverable anomalies continue", () => {
  it("continues after a transient launch failure and records the recovery", async () => {
    const transport = new FakeAfterEffectsTransport();
    failLaunches(transport, (n) => n === 1);
    const summary = await run({ files: [spec()], resultsDir, projectsDir: projectDir, transport });

    expect(statuses(summary)).toEqual(["failed", "passed", "passed"]);
    expect(summary.results[0]?.continuation).toMatchObject({
      verdict: "continue",
      reason: "within-limits",
    });
    expect(summary.circuitBreaker).toMatchObject({
      consecutiveEnvDamage: 0, // reset by the clean tests after
      totalRecoveries: 1,
    });
    expect(summary.circuitBreaker?.totalRecoveryMs).toBeGreaterThanOrEqual(0);
    expect(exitCodeFor(summary)).toBe(1); // the failed test still fails the run
    expect(bodies()).toEqual(["t2", "t3"]);

    const report = readReport();
    expect(report.circuitBreaker?.totalRecoveries).toBe(1);
    expect(report.results[0]?.continuation?.verdict).toBe("continue");
  });

  it("does not count an ordinary assertion failure as environment damage", async () => {
    const summary = await run({
      files: [spec([undefined, "expect(1).toBe(2);", undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport: new FakeAfterEffectsTransport(),
    });

    expect(statuses(summary)).toEqual(["passed", "failed", "passed"]);
    expect(summary.results[1]?.failure?.name).toBe("AssertionError");
    expect(summary.circuitBreaker).toMatchObject({
      consecutiveEnvDamage: 0,
      totalRecoveries: 0,
      totalRecoveryMs: 0,
    });
    expect(summary.results.every((result) => result.continuation === undefined)).toBe(true);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("does not count a timed-out body as environment damage", async () => {
    const summary = await run({
      files: [spec([undefined, "await new Promise(() => {});", undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport: new FakeAfterEffectsTransport(),
      timeoutMs: 200,
      drainTimeoutMs: 50,
    });

    expect(statuses(summary)).toEqual(["passed", "timed-out", "passed"]);
    expect(summary.circuitBreaker).toMatchObject({
      consecutiveEnvDamage: 0,
      totalRecoveries: 0,
    });
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("does not count an unknown outcome as environment damage when teardown proves the host clean", async () => {
    const transport = new FakeAfterEffectsTransport();
    armInvokeFailure(transport, new Error("response lost"));
    const summary = await run({
      files: [spec([undefined, `${ARM_INVOKE} await ae.version();`, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport,
    });

    // t2's ae.version() invoke rejects — an UNKNOWN outcome upstream,
    // never resent. Teardown still closes the session, so the host is
    // provably clean for t3.
    expect(summary.results[1]?.status).toBe("failed");
    expect(summary.results[1]?.failure?.phase).toBe("body");
    expect(summary.circuitBreaker).toMatchObject({
      consecutiveEnvDamage: 0,
      totalRecoveries: 0,
    });
    expect(statuses(summary)).toEqual(["passed", "failed", "passed"]);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("does not count a modal-class body failure as environment damage", async () => {
    // An "expected modal" surfaces to the runner as an ordinary body
    // failure: classification and resolution belong to ae-a8n's
    // supervision/expected-modal contract upstream, not to this breaker.
    const transport = new FakeAfterEffectsTransport();
    armInvokeFailure(transport, new Error("modal blocked the response"));
    const summary = await run({
      files: [spec([undefined, `${ARM_INVOKE} await ae.version();`, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport,
    });

    expect(summary.results[1]?.failure?.phase).toBe("body");
    expect(summary.circuitBreaker?.totalRecoveries).toBe(0);
    expect(statuses(summary)).toEqual(["passed", "failed", "passed"]);
  });
});

describe("a breaking environment leaves within bounded time", () => {
  it("aborts when a crashed host also breaks teardown's proof of cleanliness", async () => {
    const transport = new FakeAfterEffectsTransport();
    crashHost(transport);
    // t2 crashes the host mid-body. session.close() itself needs the host,
    // so teardown cannot prove the environment clean — unisolatable
    // damage, abort on the first verdict, every later test blocked.
    const summary = await run({
      files: [
        spec([
          undefined,
          'globalThis.__crashed = true; await ae.version();',
          undefined,
          undefined,
          undefined,
          undefined,
        ]),
      ],
      resultsDir,
      projectsDir: projectDir,
      transport,
    });
    delete (globalThis as { __crashed?: boolean }).__crashed;

    expect(statuses(summary)).toEqual([
      "passed",
      "failed",
      "blocked",
      "blocked",
      "blocked",
      "blocked",
    ]);
    expect(summary.results[1]).toMatchObject({
      status: "failed",
      cleanup: { status: "failed" },
      continuation: { verdict: "abort", reason: "unisolatable-damage" },
    });
    expect(summary.results[2]?.blockedReason).toMatch(/did not clean up.*unisolatable-damage/);
    expect(summary.circuitBreaker?.consecutiveEnvDamage).toBe(1);
    expect(exitCodeFor(summary)).toBe(1);
  });
  it("stops after the consecutive-damage limit with a structured reason", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.invoke = () => Promise.reject(new Error("osascript exited with code 1"));
    const summary = await run({
      files: [spec([undefined, undefined, undefined, undefined, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport,
    });

    // Default limit is 3: damages 1-2 continue, damage 3 aborts, tests 4-5
    // are blocked — never run, never failed.
    expect(statuses(summary)).toEqual([
      "failed",
      "failed",
      "failed",
      "blocked",
      "blocked",
    ]);
    expect(summary.results.map((r) => r.continuation?.verdict)).toEqual([
      "continue",
      "continue",
      "abort",
      "abort",
      "abort",
    ]);
    expect(summary.results[3]?.blockedReason).toMatch(/consecutive-damage-limit/);
    expect(summary.results[3]?.continuation?.reason).toBe("consecutive-damage-limit");
    expect(bodies()).toEqual([]);
    expect(exitCodeFor(summary)).toBe(1);

    const report = readReport();
    expect(report.results).toHaveLength(5);
    expect(report.circuitBreaker?.consecutiveEnvDamage).toBe(3);
    expect(report.circuitBreaker?.totalRecoveries).toBe(2);
  });

  it("stops at the total-recovery limit even when clean tests reset the consecutive counter", async () => {
    const transport = new FakeAfterEffectsTransport();
    // Launches 1 and 3 fail; launch 2 (a clean test) succeeds in between.
    failLaunches(transport, (n) => n === 1 || n === 3);
    const summary = await run({
      files: [spec([undefined, undefined, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport,
      circuitBreaker: { maxTotalRecoveries: 1 },
    });

    expect(statuses(summary)).toEqual(["failed", "passed", "failed"]);
    // Damage 1 committed the only allowed recovery; damage 2 hits the
    // suite-lifetime total — the abort verdict lands on t3's own result.
    expect(summary.results[2]?.continuation?.reason).toBe("total-recovery-limit");
    expect(summary.circuitBreaker?.totalRecoveries).toBe(1);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("stops when the recovery-time budget is exhausted", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.invoke = () => Promise.reject(new Error("host gone"));
    // Each recovery attempt (the next launch) takes 50ms; the budget is 1ms.
    const base = transport.launch.bind(transport);
    transport.launch = () =>
      new Promise<void>((resolvePromise) =>
        setTimeout(() => {
          base().then(resolvePromise, resolvePromise);
        }, 50),
      );
    const summary = await run({
      files: [spec([undefined, undefined, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport,
      circuitBreaker: { totalRecoveryTimeBudgetMs: 1 },
    });

    // Damage 1 continues and its recovery (t2's launch) burns the budget;
    // damage 2 finds the budget exhausted and aborts.
    expect(summary.results[0]?.continuation?.verdict).toBe("continue");
    expect(summary.results[1]?.continuation?.reason).toBe("recovery-time-budget-exhausted");
    expect(statuses(summary)).toEqual(["failed", "failed", "blocked"]);
    expect(summary.results[2]?.blockedReason).toMatch(/recovery-time-budget-exhausted/);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("stops when teardown cannot prove the host clean", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.close = () => new Promise<void>(() => {});
    const summary = await run({
      files: [spec()],
      resultsDir,
      projectsDir: projectDir,
      transport,
      teardownTimeoutMs: 50,
    });

    expect(summary.results[0]).toMatchObject({
      status: "failed",
      cleanup: { status: "failed", name: "TeardownTimeoutError" },
      continuation: { verdict: "abort", reason: "unisolatable-damage" },
    });
    expect(statuses(summary).slice(1)).toEqual(["blocked", "blocked"]);
    expect(summary.results[1]?.blockedReason).toMatch(/did not clean up.*unisolatable-damage/);
    expect(exitCodeFor(summary)).toBe(1);
  });

  it("aborts immediately on a foreign or unproven host", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.ownershipKind = "attached";
    const summary = await run({ files: [spec()], resultsDir, projectsDir: projectDir, transport });

    expect(summary.results[0]?.failure?.ownership?.kind).toBe("attached");
    expect(summary.results[0]?.continuation).toMatchObject({
      verdict: "abort",
      reason: "unattributed-damage",
    });
    expect(statuses(summary).slice(1)).toEqual(["blocked", "blocked"]);
    expect(bodies()).toEqual([]);
    expect(transport.app.quitCount).toBe(0);
    expect(exitCodeFor(summary)).toBe(1);
  });
});

describe("interruption is not environment damage", () => {
  it("reports the in-flight test interrupted and blocks the rest without touching the breaker", async () => {
    const controller = new AbortController();
    const pending = run({
      files: [spec(["await new Promise(() => {});", undefined, undefined])],
      resultsDir,
      projectsDir: projectDir,
      transport: new FakeAfterEffectsTransport(),
      timeoutMs: 60_000,
      drainTimeoutMs: 100,
      signal: controller.signal,
    });
    // Abort only once the first body is actually in flight: a fixed
    // delay can fire during launch on a slow host and leave no running
    // test to interrupt.
    const startedDeadline = Date.now() + 10_000;
    while (!bodies().includes("t1")) {
      if (Date.now() >= startedDeadline) {
        throw new Error("first spec body never started");
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    controller.abort();
    const summary = await pending;

    expect(summary.results[0]?.status).toBe("interrupted");
    expect(statuses(summary).slice(1)).toEqual(["blocked", "blocked"]);
    expect(summary.results.every((r) => r.continuation === undefined)).toBe(true);
    expect(exitCodeFor(summary)).toBe(1);
  });
});
