/**
 * Pending-recovery marker store (issues #189/#192).
 *
 * The store is the cross-process half of "zero launches until the previous
 * generation's recovery is reconciled". These tests pin the per-generation
 * contract: concurrent claims on one route never release each other, settle
 * order cannot matter, and every unreadable or unreachable state fails
 * closed.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { monotonicNowMs } from "../../src/recovery/clock.js";
import {
  claimPendingRecovery,
  pendingRecoveryReason,
  settlePendingRecovery,
  type PendingRecoveryClaim,
} from "../../src/recovery/pending.js";

let markerDir: string;
let savedDir: string | undefined;

beforeEach(() => {
  savedDir = process.env.AE_TEST_PENDING_DIR;
  markerDir = mkdtempSync(join(tmpdir(), "ae-test-pending-unit-"));
  process.env.AE_TEST_PENDING_DIR = markerDir;
});

afterEach(() => {
  if (savedDir === undefined) {
    delete process.env.AE_TEST_PENDING_DIR;
  } else {
    process.env.AE_TEST_PENDING_DIR = savedDir;
  }
  rmSync(markerDir, { recursive: true, force: true });
});

function claim(routeId: string, overrides: Partial<PendingRecoveryClaim> = {}) {
  return claimPendingRecovery({
    routeId,
    testId: `test-${routeId}`,
    pid: process.pid,
    outputDir: join(markerDir, "out"),
    callerDeadlineMs: monotonicNowMs() + 1000,
    stopDeadlineMs: monotonicNowMs() + 2000,
    recoveryDeadlineMs: monotonicNowMs() + 5000,
    ...overrides,
  });
}

describe("per-generation claims", () => {
  it("keeps refusing while any claim on the route is unreconciled", () => {
    const a = claim("route-a");
    const b = claim("route-a");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a?.claimId).not.toBe(b?.claimId);
    expect(pendingRecoveryReason("route-a")).toBeDefined();

    settlePendingRecovery(a, "recovered");
    // Generation A recovered; generation B still holds the route.
    expect(pendingRecoveryReason("route-a")).toBeDefined();

    settlePendingRecovery(b, "recovered");
    expect(pendingRecoveryReason("route-a")).toBeUndefined();
  });

  it("is immune to settle order reversal", () => {
    const a = claim("route-b");
    const b = claim("route-b");

    settlePendingRecovery(b, "recovered");
    expect(pendingRecoveryReason("route-b")).toBeDefined();

    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-b")).toBeUndefined();
  });

  it("keeps refusing after an unreconciled outcome even when another claim recovers", () => {
    const a = claim("route-c");
    const b = claim("route-c");

    settlePendingRecovery(a, "quarantined");
    settlePendingRecovery(b, "recovered");
    const reason = pendingRecoveryReason("route-c");
    expect(reason).toContain("unreconciled");
    expect(reason).toContain("quarantined");
  });

  it("never lets a mismatched claim id release another generation", () => {
    const a = claim("route-d");
    settlePendingRecovery({ routeId: "route-d", claimId: "not-a-real-claim" }, "recovered");
    expect(pendingRecoveryReason("route-d")).toBeDefined();
    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-d")).toBeUndefined();
  });

  it("does not touch unrelated routes", () => {
    const a = claim("route-e");
    expect(pendingRecoveryReason("route-f")).toBeUndefined();
    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-e")).toBeUndefined();
  });
});

describe("fail-closed admission", () => {
  it("refuses a claim whose recovery deadline passed without an outcome", () => {
    claim("route-g", { recoveryDeadlineMs: monotonicNowMs() - 1 });
    const reason = pendingRecoveryReason("route-g");
    expect(reason).toContain("passed its recovery deadline");
  });

  it("refuses an unreadable marker file", () => {
    const a = claim("route-h");
    expect(a).toBeDefined();
    const file = join(markerDir, "route-h", `${a!.claimId}.json`);
    writeFileSync(file, "not json{{{", "utf-8");
    expect(pendingRecoveryReason("route-h")).toContain("unreadable");
  });

  it("refuses a marker record belonging to a different route", () => {
    const dir = join(markerDir, "route-i");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "foreign.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-other",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        callerDeadlineMs: 0,
        stopDeadlineMs: 0,
        recoveryDeadlineMs: monotonicNowMs() + 99999,
        claimId: "foreign",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-i")).toContain("foreign");
  });

  it("still honours the pre-#192 single-file layout", () => {
    const legacy = join(markerDir, "route-j.json");
    writeFileSync(
      legacy,
      JSON.stringify({
        schema: "ae-test.pending-recovery/v1",
        routeId: "route-j",
        testId: "legacy",
        pid: 1,
        outputDir: "/tmp/x",
        callerDeadlineMs: 0,
        stopDeadlineMs: 0,
        recoveryDeadlineMs: monotonicNowMs() + 99999,
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-j")).toContain("in flight");
  });

  it("fails closed when the marker store is unreachable", () => {
    // A file where the marker directory should be: readdir throws.
    const blocker = join(markerDir, "blocker");
    writeFileSync(blocker, "x", "utf-8");
    process.env.AE_TEST_PENDING_DIR = blocker;
    expect(pendingRecoveryReason("route-k")).toContain("unreachable");
    expect(claim("route-k")).toBeUndefined();
    // settle on an unclaimed generation is a no-op, not a throw.
    expect(() => settlePendingRecovery(undefined, "recovered")).not.toThrow();
  });

  it("treats a recovered legacy marker as released", () => {
    const legacy = join(markerDir, "route-l.json");
    writeFileSync(
      legacy,
      JSON.stringify({
        schema: "ae-test.pending-recovery/v1",
        routeId: "route-l",
        testId: "legacy",
        pid: 1,
        outputDir: "/tmp/x",
        callerDeadlineMs: 0,
        stopDeadlineMs: 0,
        recoveryDeadlineMs: monotonicNowMs() + 99999,
        outcome: "recovered",
        finishedAtMs: monotonicNowMs(),
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-l")).toBeUndefined();
    expect(existsSync(legacy)).toBe(true);
  });

  it("refuses admission when the store reads but cannot accept a claim", () => {
    // Readable directory, unwritable: a deferred recovery could not leave
    // a cross-process hold, so the run must be refused before launch.
    chmodSync(markerDir, 0o555);
    try {
      const reason = pendingRecoveryReason("route-m");
      expect(reason).toContain("not writable");
    } finally {
      chmodSync(markerDir, 0o755);
    }
    // Once writable again, admission succeeds — the probe leaves nothing.
    expect(pendingRecoveryReason("route-m")).toBeUndefined();
  });

  it("refuses markers whose schema is not the valid claim shape", () => {
    const dir = join(markerDir, "route-n");
    mkdirSync(dir, { recursive: true });
    const base = {
      routeId: "route-n",
      testId: "t",
      pid: 1,
      outputDir: "/tmp/x",
      callerDeadlineMs: 0,
      stopDeadlineMs: 0,
      recoveryDeadlineMs: monotonicNowMs() + 99999,
    };
    for (const [name, schema] of [
      ["v3.json", "ae-test.pending-recovery/v3"],
      ["bogus.json", "not-a-schema"],
      ["v1.json", "ae-test.pending-recovery/v1"],
    ] as const) {
      // claimId matches the filename so only the schema is invalid.
      writeFileSync(
        join(dir, name),
        JSON.stringify({ ...base, schema, claimId: name.slice(0, -5) }),
        "utf-8",
      );
      expect(pendingRecoveryReason("route-n")).toContain("corrupt");
      rmSync(join(dir, name));
    }
  });

  it("refuses a claim record whose claimId does not match its filename", () => {
    const dir = join(markerDir, "route-o");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "filename-claim.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-o",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        callerDeadlineMs: 0,
        stopDeadlineMs: 0,
        recoveryDeadlineMs: monotonicNowMs() + 99999,
        claimId: "different-claim",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-o")).toContain("corrupt");
  });

  it("refuses a v2 claim record placed at the legacy path", () => {
    writeFileSync(
      join(markerDir, "route-p.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-p",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        callerDeadlineMs: 0,
        stopDeadlineMs: 0,
        recoveryDeadlineMs: monotonicNowMs() + 99999,
        claimId: "abc",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-p")).toContain("corrupt");
  });
});
