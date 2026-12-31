/**
 * A run's result covers the whole test, teardown included, and never runs a
 * test against an After Effects nobody can vouch for.
 *
 * On a real host (AE 26.5x89, 2026-10-15) a session's app.quit timed out,
 * teardown swallowed the error, the test was reported as passed, and the next
 * test launched into the stuck AE and failed after 180 s for a reason that was
 * not its own.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { HostOwnership } from "@ido-bata/ae-a8n";
import { FakeAfterEffectsTransport } from "@ido-bata/ae-a8n/testing";

import { exitCodeFor, formatRun, HostNotOwnedError, run } from "../../dist/index.js";

let resultsDir: string;
let specsDir: string;
let projectDir: string;
let pendingDir: string;
let savedPendingDir: string | undefined;

beforeEach(() => {
  resultsDir = mkdtempSync(join(tmpdir(), "ae-test-cleanup-"));
  specsDir = mkdtempSync(join(tmpdir(), "ae-test-specs-"));
  projectDir = mkdtempSync(join(tmpdir(), "ae-test-projects-"));
  // A teardown or launch failure leaves this test's route claim
  // unreconciled on purpose (issue #192); each test gets its own marker
  // store so that hold cannot refuse the next test's admission.
  pendingDir = mkdtempSync(join(tmpdir(), "ae-test-pending-"));
  savedPendingDir = process.env.AE_TEST_PENDING_DIR;
  process.env.AE_TEST_PENDING_DIR = pendingDir;
  writeFileSync(join(projectDir, "fixture.aep"), "placeholder");
  (globalThis as { __bodies?: string[] }).__bodies = [];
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

/** Three tests; each records that its body ran. The second can be made to throw. */
function spec(secondThrows = false): string {
  const path = join(specsDir, "three.spec.ts");
  const body = (name: string, fails = false) => `
test(${JSON.stringify(name)}, async ({ ae }) => {
  globalThis.__bodies.push(${JSON.stringify(name)});
  await ae.version();
  ${fails ? 'throw new Error("body failed");' : ""}
});`;
  writeFileSync(
    path,
    `import { test } from "${pathToFileURL(resolve(import.meta.dirname, "..", "..", "dist", "index.js")).href}";\n` +
      body("first") +
      body("second", secondThrows) +
      body("third"),
    "utf-8",
  );
  return path;
}

const bodies = () => (globalThis as { __bodies?: string[] }).__bodies ?? [];

/** Quits fine until `failOnClose` is set, then AE "does not exit". */
class QuitFailsTransport extends FakeAfterEffectsTransport {
  failOnClose = false;
  override close(): Promise<void> {
    if (this.failOnClose) {
      return Promise.reject(new Error("After Effects did not exit within 60000 ms of app.quit"));
    }
    return super.close();
  }
}

/** Owned at launch; no longer identifiable once a test body has run. */
class OwnershipLostTransport extends FakeAfterEffectsTransport {
  override ownership(): HostOwnership {
    return bodies().length === 0
      ? { kind: "owned", evidence: "fake" }
      : { kind: "unknown", evidence: "pid 42 this session started is gone" };
  }
}

describe("a teardown that fails", () => {
  it("fails a test whose body passed, and blocks the tests after it", async () => {
    const transport = new QuitFailsTransport();
    transport.failOnClose = true;
    const summary = await run({ files: [spec()], resultsDir, projectsDir: projectDir, transport });

    const [first, second, third] = summary.results;
    expect(first).toMatchObject({
      status: "failed",
      cleanup: { status: "failed" },
      failure: { name: "CleanupError", phase: "cleanup" },
    });
    expect(first?.failure?.message).toMatch(/test body passed, but teardown failed.*did not exit/);
    for (const later of [second, third]) {
      expect(later).toMatchObject({ status: "blocked" });
      expect(later?.blockedReason).toMatch(/"first" did not clean up/);
    }
    // Not run at all — not run and failed.
    expect(bodies()).toEqual(["first"]);
    expect(exitCodeFor(summary)).toBe(1);
    expect(formatRun(summary)).toMatch(/0 passed, 1 failed, 0 timed out, 0 interrupted, 0 skipped, 2 blocked/);
  });

  it("keeps the body's failure as the reason, and records the teardown failure too", async () => {
    const transport = new QuitFailsTransport();
    const summary = await run({
      files: [spec(true)],
      resultsDir,
      projectsDir: projectDir,
      transport,
      onResult: (result) => {
        // The first test closes cleanly; the second's teardown will fail.
        if (result.title === "first") transport.failOnClose = true;
      },
    });

    const second = summary.results[1];
    expect(second).toMatchObject({
      status: "failed",
      failure: { message: "body failed", phase: "body" },
      cleanup: { status: "failed" },
    });
    expect(formatRun(summary)).toMatch(/teardown also failed: .*After Effects did not exit/);
    expect(summary.results[2]).toMatchObject({ status: "blocked" });
  });

  it("counts an AE left running as a failed teardown", async () => {
    const summary = await run({
      files: [spec()],
      resultsDir,
      projectsDir: projectDir,
      transport: new OwnershipLostTransport(),
    });
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      cleanup: { status: "failed", name: "HostLeftRunning" },
    });
    expect(summary.results[1]).toMatchObject({ status: "blocked" });
  });
});

describe("a session that cannot start", () => {
  it("retries within the circuit-breaker budget, then blocks the rest", async () => {
    const transport = new FakeAfterEffectsTransport();
    transport.invoke = () => Promise.reject(new Error("osascript exited with code 1: -609"));
    const summary = await run({
      files: [spec()],
      resultsDir,
      projectsDir: projectDir,
      transport,
      circuitBreaker: { maxConsecutiveEnvDamage: 2 },
    });

    // A failed launch leaves no session behind, so the next test's fresh
    // launch is the bounded recovery attempt: the first damage continues,
    // the second reaches the consecutive limit and the third test is
    // blocked with the structured reason — not run, not failed.
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      failure: { phase: "launch" },
      continuation: { verdict: "continue", reason: "within-limits" },
    });
    expect(summary.results[1]).toMatchObject({
      status: "failed",
      failure: { phase: "launch" },
      continuation: { verdict: "abort", reason: "consecutive-damage-limit" },
    });
    expect(summary.results[2]).toMatchObject({ status: "blocked" });
    expect(summary.results[2]?.blockedReason).toMatch(/could not start a session.*consecutive-damage-limit/);
    expect(summary.results[2]?.continuation?.reason).toBe("consecutive-damage-limit");
    expect(bodies()).toEqual([]);
    expect(summary.circuitBreaker?.consecutiveEnvDamage).toBe(2);
    expect(summary.circuitBreaker?.totalRecoveries).toBe(1);
  });

  it("lets a later test run when its fresh session launches cleanly", async () => {
    // Issue #150 AC: test A's anomaly is preserved while test B runs
    // normally — the fresh fixture/transport is itself the recovery.
    const transport = new FakeAfterEffectsTransport();
    let launches = 0;
    const base = transport.launch.bind(transport);
    transport.launch = () => {
      launches += 1;
      return launches === 1 ? Promise.reject(new Error("spawn failed")) : base();
    };
    const summary = await run({ files: [spec()], resultsDir, projectsDir: projectDir, transport });

    expect(summary.results.map((result) => result.status)).toEqual([
      "failed",
      "passed",
      "passed",
    ]);
    expect(summary.results[0]?.failure?.phase).toBe("launch");
    expect(summary.results[0]?.continuation?.verdict).toBe("continue");
    // The recovery was one committed attempt, timed until the next launch.
    expect(summary.circuitBreaker?.totalRecoveries).toBe(1);
    expect(summary.circuitBreaker?.totalRecoveryMs).toBeGreaterThanOrEqual(0);
    // The clean tests after the recovery reset the consecutive counter.
    expect(summary.circuitBreaker?.consecutiveEnvDamage).toBe(0);
    expect(bodies()).toEqual(["second", "third"]);
  });
});

describe("an After Effects this run did not start", () => {
  it.each(["attached", "unknown"] as const)("is left alone (%s), and nothing runs against it", async (kind) => {
    const transport = new FakeAfterEffectsTransport();
    transport.ownershipKind = kind;
    const summary = await run({ files: [spec()], resultsDir, projectsDir: projectDir, transport });

    const failure = summary.results[0]?.failure;
    expect(summary.results[0]).toMatchObject({
      status: "failed",
      failure: {
        name: "HostNotOwnedError",
        phase: "launch",
        // Structured, not just text: a report reader must be able to tell
        // "someone else's AE was running" from "nobody can say whose".
        ownership: { kind, evidence: "fake transport" },
      },
    });
    // The refusal asked the session to close and recorded what it answered:
    // a non-owned host is never quit, so `quit: false` travels into the
    // report — on "unknown" that is the difference between a clean refusal
    // and a leftover After Effects.
    expect(failure?.ownership?.quit).toBe(false);
    // The driver declines to quit a host it does not own; that reason is
    // evidence too, not noise.
    expect(failure?.ownership?.quitReason).toContain("not quitting");
    expect(failure?.message).toContain(
      kind === "attached" ? "left untouched" : "may still be running",
    );
    expect(summary.results.slice(1).map((result) => result.status)).toEqual(["blocked", "blocked"]);
    expect(bodies()).toEqual([]);
    expect(transport.app.quitCount).toBe(0);
  });
});

describe("a clean run", () => {
  it("records a successful teardown for every test", async () => {
    const summary = await run({
      files: [spec()],
      resultsDir,
      projectsDir: projectDir,
      transport: new FakeAfterEffectsTransport(),
    });
    expect(summary.results.map((result) => [result.status, result.cleanup])).toEqual([
      ["passed", { status: "ok", quit: true }],
      ["passed", { status: "ok", quit: true }],
      ["passed", { status: "ok", quit: true }],
    ]);
    expect(exitCodeFor(summary)).toBe(0);
  });
});

describe("HostNotOwnedError wording", () => {
  it("says an attached host was left untouched", () => {
    const error = new HostNotOwnedError("attached", "pid 42 answered first");
    expect(error.message).toContain("left untouched");
    expect(error.quit).toBeUndefined();
    expect(error.closeError).toBeUndefined();
  });

  it("warns about a possible leftover when the close reports no quit", () => {
    const error = new HostNotOwnedError("unknown", "no marker", {
      quit: false,
      reason: "not quitting a host this session does not own",
    });
    expect(error.message).toContain("may still be running");
    expect(error.quit).toBe(false);
    expect(error.quitReason).toContain("not quitting");
  });

  it("does not claim the close was asked when the close itself failed", () => {
    const error = new HostNotOwnedError("unknown", "no marker", {
      error: "transport gone",
    });
    expect(error.message).toContain("close the session failed");
    expect(error.message).not.toContain("asked the session to close");
    expect(error.closeError).toBe("transport gone");
    expect(error.quit).toBeUndefined();
  });
});
