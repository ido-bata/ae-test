/**
 * Route-ownership claim store (issues #189/#192).
 *
 * The store is the cross-process half of "a route is owned from acquisition
 * to the determined end of recovery". These tests pin the contract:
 * acquisition happens before launch and refuses on any held or
 * unverifiable claim, release and settle touch only their own generation,
 * a claim that survives its owner keeps refusing, and every unreadable,
 * forged, or unreachable state fails closed.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { monotonicNowMs } from "../../src/recovery/clock.js";
import {
  acquireRouteClaim,
  annotateRouteClaim,
  claimPendingRecovery,
  heldClaimOwnedGenerationGone,
  markClaimRecovery,
  pendingRecoveryReason,
  pidProvenGone,
  releaseActivePendingRecovery,
  releasePendingRecovery,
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
  vi.unstubAllEnvs();
  if (savedDir === undefined) {
    delete process.env.AE_TEST_PENDING_DIR;
  } else {
    process.env.AE_TEST_PENDING_DIR = savedDir;
  }
  rmSync(markerDir, { recursive: true, force: true });
});

function claimInput(routeId: string, overrides: Partial<PendingRecoveryClaim> = {}) {
  return {
    routeId,
    testId: `test-${routeId}`,
    pid: process.pid,
    outputDir: join(markerDir, "out"),
    ...overrides,
  } satisfies PendingRecoveryClaim;
}

/** A held claim written directly — the fallback path deferred recovery uses. */
function claim(routeId: string, overrides: Partial<PendingRecoveryClaim> = {}) {
  return claimPendingRecovery({
    ...claimInput(routeId, overrides),
    callerDeadlineMs: monotonicNowMs() + 1000,
    stopDeadlineMs: monotonicNowMs() + 2000,
    recoveryDeadlineMs: monotonicNowMs() + 5000,
  });
}

function acquire(routeId: string) {
  return acquireRouteClaim(claimInput(routeId));
}

describe("acquisition before launch", () => {
  it("acquires, holds, and releases a route for one generation", () => {
    const first = acquire("route-a");
    expect("claim" in first).toBe(true);
    if (!("claim" in first)) {
      return;
    }
    // While held — mid-run, before any recovery even starts — the route
    // refuses every other acquirer.
    expect(pendingRecoveryReason("route-a")).toBeDefined();
    const second = acquire("route-a");
    expect("reason" in second).toBe(true);

    releasePendingRecovery(first.claim);
    expect(pendingRecoveryReason("route-a")).toBeUndefined();
    const third = acquire("route-a");
    expect("claim" in third).toBe(true);
    if ("claim" in third) {
      releasePendingRecovery(third.claim);
    }
  });

  it("releases an active-run claim but never a recovery-owned or settled one", () => {
    // Verified teardown releases the claim only while it is still the
    // run's own hold: once deferred recovery owns it (phase recovery)
    // or a terminal outcome is written, the tracker's decision stands —
    // a late close must not free a quarantined route (issue #192).
    const deadlines = {
      callerDeadlineMs: monotonicNowMs() + 1000,
      stopDeadlineMs: monotonicNowMs() + 2000,
      recoveryDeadlineMs: monotonicNowMs() + 5000,
    };

    const active = acquire("route-active");
    if (!("claim" in active)) {
      throw new Error("acquire failed");
    }
    releaseActivePendingRecovery(active.claim);
    expect(pendingRecoveryReason("route-active")).toBeUndefined();

    const recovering = acquire("route-recovering");
    if (!("claim" in recovering)) {
      throw new Error("acquire failed");
    }
    markClaimRecovery(recovering.claim, deadlines);
    releaseActivePendingRecovery(recovering.claim);
    expect(pendingRecoveryReason("route-recovering")).toBeDefined();
    settlePendingRecovery(recovering.claim, "recovered");
    expect(pendingRecoveryReason("route-recovering")).toBeUndefined();

    const settled = acquire("route-settled");
    if (!("claim" in settled)) {
      throw new Error("acquire failed");
    }
    settlePendingRecovery(settled.claim, "unreconciled");
    releaseActivePendingRecovery(settled.claim);
    expect(pendingRecoveryReason("route-settled")).toBeDefined();
    releasePendingRecovery(settled.claim);
    expect(pendingRecoveryReason("route-settled")).toBeUndefined();
  });

  it("lets exactly one of two simultaneous acquisitions proceed", () => {
    const results = [acquire("route-b"), acquire("route-b")];
    const winners = results.filter((r) => "claim" in r);
    const losers = results.filter((r) => "reason" in r);
    // Mutual scans can make both withdraw — fail-closed either way, never
    // two holders.
    expect(winners.length + losers.length).toBe(2);
    expect(winners.length).toBeLessThanOrEqual(1);
    for (const winner of winners) {
      if ("claim" in winner) {
        releasePendingRecovery(winner.claim);
      }
    }
  });

  it("refuses on a held claim even when its owner recorded recovered elsewhere", () => {
    // The audit's forged record: a leftover file claiming `recovered` is
    // not a release — recovered settles delete their file, so a present
    // file with that outcome is forged and must refuse.
    const dir = join(markerDir, "route-forge");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "bogus.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-forge",
        claimId: "bogus",
        outcome: "recovered",
      }),
      "utf-8",
    );
    const result = acquire("route-forge");
    expect("reason" in result).toBe(true);
    if ("reason" in result) {
      expect(result.reason).toContain("corrupt");
    }
  });

  it("refuses a claim record missing ownership fields", () => {
    const dir = join(markerDir, "route-fields");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "thin.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-fields",
        claimId: "thin",
        pid: process.pid,
      }),
      "utf-8",
    );
    expect("reason" in acquire("route-fields")).toBe(true);
  });

  it("ignores AE_TEST_PENDING_DIR outside a test run", () => {
    // The env override exists for fixture isolation only; a real run must
    // not be able to split one target's exclusion across two stores. With
    // VITEST falsy the claim lands in the shared default store even when
    // the override points elsewhere.
    vi.stubEnv("VITEST", "");
    const elsewhere = mkdtempSync(join(tmpdir(), "ae-test-pending-other-"));
    process.env.AE_TEST_PENDING_DIR = elsewhere;
    const defaultRouteDir = join(tmpdir(), "ae-test-deferred-recovery", "route-scope");
    try {
      const result = acquire("route-scope");
      expect("claim" in result).toBe(true);
      if (!("claim" in result)) {
        return;
      }
      expect(existsSync(defaultRouteDir)).toBe(true);
      expect(existsSync(join(elsewhere, "route-scope"))).toBe(false);
      releasePendingRecovery(result.claim);
      rmSync(defaultRouteDir, { recursive: true, force: true });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("per-generation claims", () => {
  it("keeps refusing while any claim on the route is unreconciled", () => {
    const a = claim("route-c");
    const b = claim("route-c");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a?.claimId).not.toBe(b?.claimId);
    expect(pendingRecoveryReason("route-c")).toBeDefined();

    settlePendingRecovery(a, "recovered");
    // Generation A recovered; generation B still holds the route.
    expect(pendingRecoveryReason("route-c")).toBeDefined();

    settlePendingRecovery(b, "recovered");
    expect(pendingRecoveryReason("route-c")).toBeUndefined();
  });

  it("is immune to settle order reversal", () => {
    const a = claim("route-d");
    const b = claim("route-d");

    settlePendingRecovery(b, "recovered");
    expect(pendingRecoveryReason("route-d")).toBeDefined();

    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-d")).toBeUndefined();
  });

  it("keeps refusing after an unreconciled outcome even when another claim recovers", () => {
    const a = claim("route-e");
    const b = claim("route-e");

    settlePendingRecovery(a, "quarantined");
    settlePendingRecovery(b, "recovered");
    const reason = pendingRecoveryReason("route-e");
    expect(reason).toContain("unreconciled");
    expect(reason).toContain("quarantined");
  });

  it("never lets a mismatched claim id release another generation", () => {
    const a = claim("route-f");
    settlePendingRecovery({ routeId: "route-f", claimId: "not-a-real-claim" }, "recovered");
    expect(pendingRecoveryReason("route-f")).toBeDefined();
    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-f")).toBeUndefined();
  });

  it("does not touch unrelated routes", () => {
    const a = claim("route-g");
    expect(pendingRecoveryReason("route-h")).toBeUndefined();
    settlePendingRecovery(a, "recovered");
    expect(pendingRecoveryReason("route-g")).toBeUndefined();
  });
});

describe("fail-closed admission", () => {
  it("refuses a held claim whose owner never recorded an outcome", () => {
    // Crash or abnormal exit: the claim file survives its owner and the
    // route stays refused — there is no deadline by which a hold expires.
    claim("route-i", { recoveryDeadlineMs: monotonicNowMs() - 1 });
    expect(pendingRecoveryReason("route-i")).toBeDefined();
    expect("reason" in acquire("route-i")).toBe(true);
  });

  it("refuses an unreadable marker file", () => {
    const a = claim("route-j");
    expect(a).toBeDefined();
    const file = join(markerDir, "route-j", `${a!.claimId}.json`);
    writeFileSync(file, "not json{{{", "utf-8");
    expect(pendingRecoveryReason("route-j")).toContain("unreadable");
    expect("reason" in acquire("route-j")).toBe(true);
  });

  it("refuses a marker record belonging to a different route", () => {
    const dir = join(markerDir, "route-k");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "foreign.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-other",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        claimId: "foreign",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-k")).toContain("foreign");
    expect("reason" in acquire("route-k")).toBe(true);
  });

  it("still honours the pre-#192 single-file layout", () => {
    const legacy = join(markerDir, "route-l.json");
    writeFileSync(
      legacy,
      JSON.stringify({
        schema: "ae-test.pending-recovery/v1",
        routeId: "route-l",
        testId: "legacy",
        pid: 1,
        outputDir: "/tmp/x",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-l")).toContain("legacy");
    expect("reason" in acquire("route-l")).toBe(true);
  });

  it("refuses a legacy marker claiming a recovered outcome", () => {
    // Same forgery at the legacy path: `recovered` is never a stored
    // outcome, so the file is corrupt and holds the route.
    writeFileSync(
      join(markerDir, "route-l2.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v1",
        routeId: "route-l2",
        testId: "legacy",
        pid: 1,
        outputDir: "/tmp/x",
        outcome: "recovered",
        finishedAtMs: monotonicNowMs(),
      }),
      "utf-8",
    );
    expect("reason" in acquire("route-l2")).toBe(true);
  });

  it("fails closed when the marker store is unreachable", () => {
    // A file where the marker directory should be: readdir throws.
    const blocker = join(markerDir, "blocker");
    writeFileSync(blocker, "x", "utf-8");
    process.env.AE_TEST_PENDING_DIR = blocker;
    expect(pendingRecoveryReason("route-m")).toContain("unreachable");
    expect(claim("route-m")).toBeUndefined();
    const acquired = acquire("route-m");
    expect("reason" in acquired).toBe(true);
    // settle on an unclaimed generation is a no-op, not a throw.
    expect(() => settlePendingRecovery(undefined, "recovered")).not.toThrow();
  });

  it("refuses acquisition when the store cannot accept a claim", () => {
    // A regular file where the route's claim directory must be: the
    // store is readable but cannot accept a claim, so acquisition must
    // refuse — admission without ownership is no admission at all.
    // (chmod cannot express an unwritable directory on Windows.)
    const blocker = join(markerDir, "route-n");
    writeFileSync(blocker, "x", "utf-8");
    try {
      const acquired = acquire("route-n");
      expect("reason" in acquired).toBe(true);
      if ("reason" in acquired) {
        expect(acquired.reason).toContain("unwritable");
      }
    } finally {
      rmSync(blocker);
    }
    // With the blocker gone, acquisition succeeds — and leaves its own
    // claim behind, released explicitly.
    const acquired = acquire("route-n");
    expect("claim" in acquired).toBe(true);
    if ("claim" in acquired) {
      releasePendingRecovery(acquired.claim);
    }
  });

  it("refuses markers whose schema is not the valid claim shape", () => {
    const dir = join(markerDir, "route-o");
    mkdirSync(dir, { recursive: true });
    const base = {
      routeId: "route-o",
      testId: "t",
      pid: 1,
      outputDir: "/tmp/x",
      claimId: "",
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
      expect(pendingRecoveryReason("route-o")).toContain("corrupt");
      expect("reason" in acquire("route-o")).toBe(true);
      rmSync(join(dir, name));
    }
  });

  it("refuses a claim record whose claimId does not match its filename", () => {
    const dir = join(markerDir, "route-p");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "filename-claim.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-p",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        claimId: "different-claim",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-p")).toContain("corrupt");
    expect("reason" in acquire("route-p")).toBe(true);
  });

  it("refuses a v2 claim record placed at the legacy path", () => {
    writeFileSync(
      join(markerDir, "route-q.json"),
      JSON.stringify({
        schema: "ae-test.pending-recovery/v2",
        routeId: "route-q",
        testId: "t",
        pid: 1,
        outputDir: "/tmp/x",
        claimId: "abc",
      }),
      "utf-8",
    );
    expect(pendingRecoveryReason("route-q")).toContain("corrupt");
    expect("reason" in acquire("route-q")).toBe(true);
  });
});

/**
 * Verified re-admission of a proven-gone owned generation (issue #216).
 *
 * The owned receiver route annotates its claim at launch with the owned
 * pids it proved. When the owning ae-test process dies mid-recovery the
 * claim would hold the route forever under the operator-only contract —
 * these tests pin the evidence-gated path that lets a later generation
 * settle it "recovered" itself, and every fail-closed case that must
 * keep the hold.
 */
describe("verified re-admission (issue #216)", () => {
  /** A pid that is provably dead: a child that already exited. */
  function deadPid(): number {
    const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    if (child.pid === undefined) {
      throw new Error("spawnSync did not report a pid");
    }
    return child.pid;
  }

  function evidence(ownedPids: number[]) {
    return { ownedPids, recordedAtMs: monotonicNowMs() };
  }

  it("pidProvenGone reports only provably-dead pids", () => {
    expect(pidProvenGone(process.pid)).toBe(false);
    expect(pidProvenGone(0)).toBe(false);
    expect(pidProvenGone(-1)).toBe(false);
    expect(pidProvenGone(1.5)).toBe(false);
    expect(pidProvenGone(deadPid())).toBe(true);
  });

  it("heldClaimOwnedGenerationGone requires evidence, a dead owner, and dead owned pids", () => {
    const allGone = () => true;
    const full = evidence([111, 222]);
    // No evidence — a claim that predates #216 or never launched.
    expect(heldClaimOwnedGenerationGone({ pid: 1 }, allGone)).toBe(false);
    // Evidence with an empty pid list proves nothing.
    expect(
      heldClaimOwnedGenerationGone({ pid: 1, ownedEvidence: evidence([]) }, allGone),
    ).toBe(false);
    // A live owner may still be running its own deferred recovery.
    const ownerAlive = (pid: number) => pid !== 4242;
    expect(
      heldClaimOwnedGenerationGone({ pid: 4242, ownedEvidence: full }, ownerAlive),
    ).toBe(false);
    // Every owned pid dead and the owner dead: proven gone.
    expect(
      heldClaimOwnedGenerationGone({ pid: 1, ownedEvidence: full }, allGone),
    ).toBe(true);
    // One surviving owned pid keeps the hold.
    const ownedAlive = (pid: number) => pid !== 222;
    expect(
      heldClaimOwnedGenerationGone({ pid: 1, ownedEvidence: full }, ownedAlive),
    ).toBe(false);
  });

  it("annotateRouteClaim writes evidence onto its own claim only", () => {
    const first = acquireRouteClaim(claimInput("route-ann"));
    if (!("claim" in first)) {
      throw new Error("acquire failed");
    }
    const file = join(markerDir, "route-ann", `${first.claim.claimId}.json`);
    annotateRouteClaim(first.claim, evidence([999_999]));
    const record = JSON.parse(readFileSync(file, "utf-8")) as {
      ownedEvidence?: { ownedPids: number[] };
    };
    expect(record.ownedEvidence?.ownedPids).toEqual([999_999]);

    // A mismatched claim id and a released claim are both no-ops.
    annotateRouteClaim(
      { routeId: "route-ann", claimId: "not-this-claim" },
      evidence([1]),
    );
    releasePendingRecovery(first.claim);
    annotateRouteClaim(first.claim, evidence([2]));
    expect(pendingRecoveryReason("route-ann")).toBeUndefined();
  });

  it("settles a proven-gone held claim and admits the next generation", () => {
    // Generation A died holding the route: its owner pid is dead and its
    // claim carries owned-process evidence.
    const first = acquireRouteClaim(
      claimInput("route-gone", { pid: deadPid() }),
    );
    if (!("claim" in first)) {
      throw new Error("acquire failed");
    }
    annotateRouteClaim(first.claim, {
      ...evidence([999_999, 999_998]),
      boundInstance: "receiver-instance-1",
      recordedAtMs: monotonicNowMs(),
    });

    // Without the hook the evidence alone never self-releases: the
    // documented operator hold still refuses.
    const naive = acquireRouteClaim(claimInput("route-gone"));
    expect("reason" in naive).toBe(true);

    // With the owned-route hook the dead owner plus dead owned pids
    // prove the generation gone: the claim settles "recovered" through
    // the same settle deferred recovery uses and admission proceeds.
    const second = acquireRouteClaim(claimInput("route-gone"), {
      reconcileHeld: (held) => heldClaimOwnedGenerationGone(held.record),
    });
    expect("claim" in second).toBe(true);
    if ("claim" in second) {
      releasePendingRecovery(second.claim);
    }
    expect(pendingRecoveryReason("route-gone")).toBeUndefined();
  });

  it("keeps refusing while the claim owner is still alive", () => {
    // Same-process hold: the owner pid is this process, which can never
    // be proven dead — the verified path must refuse exactly like the
    // operator-only path.
    const first = acquireRouteClaim(claimInput("route-live-owner"));
    if (!("claim" in first)) {
      throw new Error("acquire failed");
    }
    annotateRouteClaim(first.claim, evidence([999_999]));
    const second = acquireRouteClaim(claimInput("route-live-owner"), {
      reconcileHeld: (held) => heldClaimOwnedGenerationGone(held.record),
    });
    expect("reason" in second).toBe(true);
    expect(pendingRecoveryReason("route-live-owner")).toBeDefined();
    releasePendingRecovery(first.claim);
  });

  it("keeps refusing when an owned pid survives or evidence is absent", () => {
    // Dead owner but no ownedEvidence: a claim that predates the
    // annotation can never auto-reconcile.
    const bare = acquireRouteClaim(
      claimInput("route-bare", { pid: deadPid() }),
    );
    if (!("claim" in bare)) {
      throw new Error("acquire failed");
    }
    const bareRetry = acquireRouteClaim(claimInput("route-bare"), {
      reconcileHeld: (held) => heldClaimOwnedGenerationGone(held.record),
    });
    expect("reason" in bareRetry).toBe(true);
    releasePendingRecovery(bare.claim);

    // Dead owner and evidence, but one owned pid still alive.
    const live = acquireRouteClaim(
      claimInput("route-live-pid", { pid: deadPid() }),
    );
    if (!("claim" in live)) {
      throw new Error("acquire failed");
    }
    annotateRouteClaim(live.claim, evidence([process.pid]));
    const liveRetry = acquireRouteClaim(claimInput("route-live-pid"), {
      reconcileHeld: (held) => heldClaimOwnedGenerationGone(held.record),
    });
    expect("reason" in liveRetry).toBe(true);
    expect(pendingRecoveryReason("route-live-pid")).toBeDefined();
    releasePendingRecovery(live.claim);
  });

  it("treats a throwing reconcile verdict as unproven", () => {
    const first = acquireRouteClaim(
      claimInput("route-throw", { pid: deadPid() }),
    );
    if (!("claim" in first)) {
      throw new Error("acquire failed");
    }
    annotateRouteClaim(first.claim, evidence([999_999]));
    const second = acquireRouteClaim(claimInput("route-throw"), {
      reconcileHeld: () => {
        throw new Error("probe failed");
      },
    });
    expect("reason" in second).toBe(true);
    expect(pendingRecoveryReason("route-throw")).toBeDefined();
    releasePendingRecovery(first.claim);
  });
});
