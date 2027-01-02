/**
 * Cross-run route-ownership claims (issues #189, #192).
 *
 * A run must not launch on a route another generation still owns — whether
 * that owner is mid-test, mid-recovery, crashed, or unverifiable. Ownership
 * is therefore claimed BEFORE launch, inside `fixture.session()`, and held
 * until the run's need for recovery is determined: released when the test
 * reconciles cleanly, kept (with an outcome) when deferred recovery
 * finishes, and never erased by failure, abnormal exit, or a later write
 * error. A claim that survives its owner is exactly the hold the next run
 * must refuse on.
 *
 * Each claim is its own file under `<markerDir>/<routeId>/<claimId>.json`,
 * so concurrent generations never overwrite each other. Acquisition is
 * check-then-write on the shared store: the claimant writes its own file
 * first, then scans every other entry — any held or unverifiable claim
 * makes the newcomer withdraw and refuse. Two simultaneous claimants can
 * therefore never both proceed: the later scanner always sees the earlier
 * file, and a mutual scan makes both withdraw (fail-closed).
 *
 * Every present claim file holds the route — there is no "recovered"
 * record shape, because a recovered settle deletes its file. A file that
 * claims `outcome: "recovered"`, misses required ownership fields, carries
 * an unknown schema, or names a different route is forged or corrupt and
 * refuses admission rather than granting it. The pre-#192 single-file
 * layout (`<routeId>.json`, schema v1) is still honoured the same way.
 *
 * Deadlines on a claim are absolute `process.hrtime` monotonic values —
 * the clock every ae-test process shares — so they stay comparable across
 * processes. `AE_TEST_PENDING_DIR` overrides the store directory for
 * fixture/test isolation only; it is honoured under vitest alone, so a
 * normal run cannot split a target's exclusion by pointing the store
 * elsewhere (issue #192).
 */

import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { monotonicNowMs } from "./clock.js";

const DEFAULT_MARKER_DIR = join(tmpdir(), "ae-test-deferred-recovery");

/**
 * Marker directory. `AE_TEST_PENDING_DIR` exists for fixture isolation —
 * parallel test files share routes, so each needs its own store. It is
 * honoured only under vitest (`VITEST` env), which spawned CLIs inherit;
 * a production run always uses the shared default, so the env cannot be
 * used to give one target two exclusions (issue #192).
 */
function markerDir(): string {
  return process.env.VITEST && process.env.AE_TEST_PENDING_DIR !== undefined
    ? process.env.AE_TEST_PENDING_DIR
    : DEFAULT_MARKER_DIR;
}

/**
 * Ownership fields every claim carries. The deadline fields are written
 * when the run has them (deferred recovery always does); an active-run
 * claim on a deadline-free run simply omits them — admission does not
 * depend on them either way.
 */
export type PendingRecoveryClaim = {
  readonly routeId: string;
  readonly testId: string;
  readonly pid: number;
  readonly outputDir: string;
  readonly callerDeadlineMs?: number;
  readonly stopDeadlineMs?: number;
  readonly recoveryDeadlineMs?: number;
};

/**
 * Identity of one claimed marker generation. Release and settle operate
 * on this handle only — a different generation's marker on the same
 * route is never touched (issue #192).
 */
export type PendingRecoveryClaimId = {
  readonly routeId: string;
  readonly claimId: string;
};

type MarkerPhase = "run" | "recovery";

/**
 * Owned-generation evidence a claim carries for verified re-admission
 * (issue #216). Written by the owning run once launch proves the owned
 * processes — never by hand — so a later generation can decide, from the
 * record alone, whether the owning After Effects generation and every
 * process it spawned are provably gone. `ownedPids` lists every pid the
 * transport reported owning (the dedicated AE and its watchdog);
 * `ownedProcess` keeps the full identity for evidence. A claim without
 * this evidence can never be auto-reconciled: re-admission stays the
 * documented operator act.
 */
export type ClaimOwnedEvidence = {
  readonly ownedPids: readonly number[];
  readonly ownedProcess?: {
    readonly pid: number;
    readonly startedAt: number;
    readonly identity?: string | undefined;
    readonly executable: string;
    readonly jobName?: string | undefined;
    readonly jobBirthFileTime?: string | undefined;
  } | null;
  readonly watchdogPid?: number | null;
  readonly boundInstance?: string | null;
  readonly pluginVersion?: string | null;
  readonly pluginBuildSha256?: string | null;
  readonly recordedAtMs: number;
};

export type MarkerRecord = PendingRecoveryClaim & {
  readonly schema: "ae-test.pending-recovery/v1" | "ae-test.pending-recovery/v2";
  readonly claimId?: string;
  readonly phase?: MarkerPhase;
  outcome?: "recovered" | "unreconciled" | "quarantined";
  finishedAtMs?: number;
  ownedEvidence?: ClaimOwnedEvidence;
};

/**
 * A held claim as the acquisition scan sees it: the validated record plus
 * the claim identity a reconcile must settle — exactly this generation,
 * never a neighbouring file (issue #192/#216).
 */
export type HeldClaimRecord = {
  readonly claim: PendingRecoveryClaimId;
  readonly record: MarkerRecord;
};

function safeRoute(routeId: string): string {
  return routeId.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function routeDir(routeId: string): string {
  return join(markerDir(), safeRoute(routeId));
}

/** Pre-#192 layout: one file per route. Still honoured when present. */
function legacyMarkerPath(routeId: string): string {
  return join(markerDir(), `${safeRoute(routeId)}.json`);
}

function claimFilePath(claim: PendingRecoveryClaimId): string {
  return join(routeDir(claim.routeId), `${claim.claimId}.json`);
}

function writeMarkerFile(path: string, record: MarkerRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  renameSync(tmp, path);
}

function newClaimId(): string {
  return `${process.pid.toString(36)}-${monotonicNowMs().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/**
 * Capability token for delegating route-ownership admission to an
 * external mechanism (issue #192). Only code that actually completed an
 * external admission — the managed fake's verified grant — receives it,
 * through `runSuite`'s internal channel; it is not a public run option,
 * so a normal run or fixture cannot declare its way past the claim check.
 */
export const EXTERNAL_ADMISSION: unique symbol = Symbol(
  "ae-test.external-admission",
);

function readMarkerRecord(path: string): MarkerRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(path, "utf-8")) as MarkerRecord;
    if (typeof record !== "object" || record === null || record.schema === undefined) {
      return undefined;
    }
    return record;
  } catch {
    return undefined;
  }
}

/**
 * The only record shape valid inside a route's claim directory: schema
 * v2, this route, a claimId equal to the marker's own filename, the
 * ownership fields every claim must carry, a known phase, and an outcome
 * that can actually exist — `recovered` is never written (that settle
 * deletes the file), so a record claiming it is forged. Anything else —
 * unknown schema, missing/mismatched claimId, foreign route, absent
 * ownership fields — is corrupt and must refuse admission (issue #192).
 */
function validClaimRecord(
  record: MarkerRecord | undefined,
  routeId: string,
  claimId: string,
): record is MarkerRecord {
  return (
    record !== undefined &&
    record.schema === "ae-test.pending-recovery/v2" &&
    record.routeId === routeId &&
    record.claimId === claimId &&
    typeof record.pid === "number" &&
    Number.isFinite(record.pid) &&
    typeof record.testId === "string" &&
    record.testId.length > 0 &&
    typeof record.outputDir === "string" &&
    record.outputDir.length > 0 &&
    (record.phase === undefined ||
      record.phase === "run" ||
      record.phase === "recovery") &&
    (record.outcome === undefined ||
      record.outcome === "unreconciled" ||
      record.outcome === "quarantined")
  );
}

/** The only record shape valid at the pre-#192 legacy file path: schema v1. */
function validLegacyRecord(
  record: MarkerRecord | undefined,
  routeId: string,
): record is MarkerRecord {
  return (
    record !== undefined &&
    record.schema === "ae-test.pending-recovery/v1" &&
    record.routeId === routeId &&
    record.outcome !== "recovered"
  );
}

function describeHeldRecord(record: MarkerRecord, path: string): string {
  const outcome =
    record.outcome === undefined ? "in-flight" : `outcome=${record.outcome}`;
  const phase = record.phase ?? "recovery";
  return (
    `route has unreconciled ownership ` +
    `(test=${record.testId}, pid=${record.pid}, phase=${phase}, ${outcome}); ` +
    `verify closure and remove ${path} before re-admission`
  );
}

function corruptReason(path: string, routeId: string): string {
  return (
    `route "${routeId}": deferred-recovery marker is unreadable, ` +
    `corrupt, forged, or foreign (${path}); verify closure and remove ` +
    `it before re-admission`
  );
}

function storeReason(routeId: string): string {
  return (
    `deferred-recovery marker store for route "${routeId}" is unreachable ` +
    `or unwritable; shared ownership cannot be proven — verify closure ` +
    `and restore the store before re-admission`
  );
}

/**
 * Scans the route's claim directory (and the legacy file) for any hold
 * other than `excludeClaimId`. Every present entry holds the route:
 * a valid claim describes its owner, anything else is corrupt. Returns
 * the refusal reason, or undefined when the route is free.
 *
 * `reconcileHeld` is the acquisition path's verified re-admission hook
 * (issue #216): for each valid held claim it may prove — from evidence
 * the record itself carries — that the owning generation is gone. A
 * proven claim is settled "recovered" through the same settle the
 * deferred tracker uses and the scan continues; an unproven, absent, or
 * throwing verdict keeps the hold exactly as before. Corrupt and legacy
 * records are never eligible: they cannot carry verifiable evidence.
 */
function scanRouteClaims(
  routeId: string,
  excludeClaimId: string | undefined,
  reconcileHeld?: (held: HeldClaimRecord) => boolean,
): string | undefined {
  const dir = routeDir(routeId);
  // Windows reports ENOENT (not ENOTDIR) when a path component is a
  // regular file, so an ENOENT from readdir below is only "no claims"
  // when the marker root itself is absent or a directory.
  try {
    if (!lstatSync(markerDir()).isDirectory()) {
      return storeReason(routeId);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return storeReason(routeId);
    }
  }
  // readdirSync, not existsSync: a missing directory is ENOENT (no
  // claims), while EACCES/ENOTDIR/permission denials must refuse —
  // existsSync reports those as "absent" and would fail open.
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      entries = [];
    } else {
      return storeReason(routeId);
    }
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const claimId = name.slice(0, -".json".length);
    if (claimId === excludeClaimId) {
      continue;
    }
    const path = join(dir, name);
    const record = readMarkerRecord(path);
    if (!validClaimRecord(record, routeId, claimId)) {
      return corruptReason(path, routeId);
    }
    const held: HeldClaimRecord = {
      claim: { routeId, claimId },
      record,
    };
    if (reconcileHeld !== undefined) {
      let proven = false;
      try {
        proven = reconcileHeld(held);
      } catch {
        proven = false;
      }
      if (proven) {
        // Verified re-admission (issue #216): the owning generation and
        // every process it owned are proven gone, so this generation's
        // claim settles "recovered" — the file is removed by the same
        // settle the deferred tracker uses, never by hand.
        settlePendingRecovery(held.claim, "recovered");
        continue;
      }
    }
    return describeHeldRecord(record, path);
  }
  // Legacy single-file layout (pre-#192): still honoured so a stale
  // marker keeps holding the route. Only the v1 shape is valid here —
  // anything else, including a forged `recovered` outcome, refuses.
  const legacy = legacyMarkerPath(routeId);
  let legacyRaw: string | undefined;
  try {
    legacyRaw = readFileSync(legacy, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return storeReason(routeId);
    }
  }
  if (legacyRaw !== undefined) {
    let record: MarkerRecord | undefined;
    try {
      const parsed = JSON.parse(legacyRaw) as MarkerRecord;
      record = typeof parsed === "object" && parsed !== null ? parsed : undefined;
    } catch {
      record = undefined;
    }
    if (!validLegacyRecord(record, routeId)) {
      return corruptReason(legacy, routeId);
    }
    return (
      `route "${routeId}": legacy deferred-recovery marker is present ` +
      `(${legacy}); verify closure and remove it before re-admission`
    );
  }
  return undefined;
}

export type AcquireClaimResult =
  | { readonly claim: PendingRecoveryClaimId }
  | { readonly reason: string };

export type AcquireClaimOptions = {
  /**
   * Verified re-admission hook (issue #216): called for each valid held
   * claim during the pre- and post-write scans. Return true only when
   * the record's own evidence proves the owning generation is gone —
   * the claim is then settled "recovered" and the scan continues.
   * Absent or false keeps the hold; a throwing verdict is treated as
   * false. Only the owned receiver route supplies this today: it is the
   * one route whose claims carry owned-process evidence a later
   * generation can re-verify. Every other route keeps the documented
   * operator reconcile.
   */
  readonly reconcileHeld?: (held: HeldClaimRecord) => boolean;
};

/**
 * Claims ownership of `routeId` BEFORE launch. The claimant writes its
 * own marker first, then scans for competing holds — a newcomer that
 * finds one withdraws its own file and refuses, so two simultaneous
 * acquisitions can never both succeed. Any store failure refuses:
 * admission without a writable claim would leave the run unable to hold
 * exclusion through recovery (issue #192).
 */
export function acquireRouteClaim(
  input: PendingRecoveryClaim,
  options?: AcquireClaimOptions,
): AcquireClaimResult {
  const routeId = input.routeId;
  const reconcileHeld = options?.reconcileHeld;
  // Cheap pre-scan: refuse early without writing when a hold is already
  // visible. The post-write scan below is what actually closes the race.
  const pre = scanRouteClaims(routeId, undefined, reconcileHeld);
  if (pre !== undefined) {
    return { reason: `route "${routeId}": ${pre}` };
  }
  const claimId = newClaimId();
  const claim: PendingRecoveryClaimId = { routeId, claimId };
  try {
    writeMarkerFile(claimFilePath(claim), {
      schema: "ae-test.pending-recovery/v2",
      phase: "run",
      ...input,
      claimId,
    });
  } catch {
    return { reason: storeReason(routeId) };
  }
  const post = scanRouteClaims(routeId, claimId, reconcileHeld);
  if (post !== undefined) {
    releasePendingRecovery(claim);
    return { reason: `route "${routeId}": ${post}` };
  }
  return { claim };
}

/**
 * The refusal reason for launching on `routeId`, or undefined when no
 * claim holds it — diagnostic surface used by tests; admission goes
 * through `acquireRouteClaim`, which additionally proves the store can
 * accept the claim it is about to write.
 */
export function pendingRecoveryReason(routeId: string): string | undefined {
  try {
    return scanRouteClaims(routeId, undefined);
  } catch {
    return storeReason(routeId);
  }
}

/**
 * Hands an active-run claim to deferred recovery: rewrites the same
 * claim file as `phase: "recovery"` with the run's deadlines, preserving
 * claimId so settle still releases exactly this generation. Best-effort
 * — a marker that cannot be rewritten must not break the recovery it
 * describes; the hold itself is already on disk.
 */
export function markClaimRecovery(
  claim: PendingRecoveryClaimId | undefined,
  deadlines: {
    readonly callerDeadlineMs: number;
    readonly stopDeadlineMs: number;
    readonly recoveryDeadlineMs: number;
  },
): void {
  if (claim === undefined) {
    return;
  }
  try {
    const path = claimFilePath(claim);
    const record = readMarkerRecord(path);
    if (record?.claimId !== claim.claimId || record.schema !== "ae-test.pending-recovery/v2") {
      return;
    }
    writeMarkerFile(path, {
      ...record,
      phase: "recovery",
      callerDeadlineMs: deadlines.callerDeadlineMs,
      stopDeadlineMs: deadlines.stopDeadlineMs,
      recoveryDeadlineMs: deadlines.recoveryDeadlineMs,
    });
  } catch {
    // Marker bookkeeping never fails the recovery it describes.
  }
}

/**
 * Releases THIS claim — the run reconciled with nothing left to recover.
 * Only the file bearing this claimId is removed; anything else on the
 * route is untouched.
 */
export function releasePendingRecovery(
  claim: PendingRecoveryClaimId | undefined,
): void {
  if (claim === undefined) {
    return;
  }
  try {
    const path = claimFilePath(claim);
    const record = readMarkerRecord(path);
    if (record?.claimId !== claim.claimId) {
      return;
    }
    rmSync(path, { force: true });
  } catch {
    // Marker bookkeeping never fails the run it describes.
  }
}

/**
 * Releases THIS claim only while it is still an active-run hold —
 * `phase: "run"` with no recorded outcome. Once deferred recovery owns
 * the claim (`phase: "recovery"`) or a terminal outcome is written, the
 * tracker alone decides its fate: a late teardown that verifies closure
 * must not silently free a route the tracker already quarantined
 * (issue #192).
 */
export function releaseActivePendingRecovery(
  claim: PendingRecoveryClaimId | undefined,
): void {
  if (claim === undefined) {
    return;
  }
  try {
    const path = claimFilePath(claim);
    const record = readMarkerRecord(path);
    if (
      record?.claimId !== claim.claimId ||
      record.phase !== "run" ||
      record.outcome !== undefined
    ) {
      return;
    }
    rmSync(path, { force: true });
  } catch {
    // Marker bookkeeping never fails the run it describes.
  }
}

/**
 * Fallback claim for a recovery that owns a route without a pre-launch
 * claim — today only the managed fake's delegated path, whose grant is
 * the admission and whose marker store may be unwritable. Best-effort:
 * a failed claim returns undefined and the tracker records
 * `pending-marker-unavailable`.
 */
export function claimPendingRecovery(
  claim: PendingRecoveryClaim,
): PendingRecoveryClaimId | undefined {
  const claimId = newClaimId();
  try {
    writeMarkerFile(join(routeDir(claim.routeId), `${claimId}.json`), {
      schema: "ae-test.pending-recovery/v2",
      phase: "recovery",
      ...claim,
      claimId,
    });
    return { routeId: claim.routeId, claimId };
  } catch {
    return undefined;
  }
}

/**
 * Records the recovery's terminal outcome for THIS claim only.
 * `recovered` releases the route for this generation (ownership proven);
 * anything else leaves the claim refusing admission. A settle whose file
 * no longer matches its claim id — replaced, removed, or never written —
 * changes nothing: generation mismatches never release another claim.
 */
export function settlePendingRecovery(
  claim: PendingRecoveryClaimId | undefined,
  outcome: "recovered" | "unreconciled" | "quarantined",
): void {
  if (claim === undefined) {
    return;
  }
  try {
    const path = claimFilePath(claim);
    const record = readMarkerRecord(path);
    if (record?.claimId !== claim.claimId) {
      return;
    }
    if (outcome === "recovered") {
      rmSync(path, { force: true });
      return;
    }
    writeMarkerFile(path, {
      ...record,
      outcome,
      finishedAtMs: monotonicNowMs(),
    });
  } catch {
    // Marker bookkeeping never fails the recovery it describes.
  }
}

/**
 * Records owned-generation evidence on THIS claim once launch has proven
 * the owned processes (issue #216). The rewrite preserves every existing
 * field — phase, deadlines, outcome — exactly like `markClaimRecovery`;
 * a record that no longer matches this claimId is left untouched, and a
 * store failure is swallowed because annotation must never break the
 * session it describes. Only the owned receiver route calls this: it is
 * the one route whose transport reports owned pids a later generation
 * can re-verify.
 */
export function annotateRouteClaim(
  claim: PendingRecoveryClaimId | undefined,
  evidence: ClaimOwnedEvidence,
): void {
  if (claim === undefined) {
    return;
  }
  try {
    const path = claimFilePath(claim);
    const record = readMarkerRecord(path);
    if (record?.claimId !== claim.claimId || record.schema !== "ae-test.pending-recovery/v2") {
      return;
    }
    writeMarkerFile(path, { ...record, ownedEvidence: evidence });
  } catch {
    // Marker bookkeeping never fails the run it describes.
  }
}

/**
 * OS liveness probe for claim verification: true only when `pid` is
 * provably gone — `kill(pid, 0)` answering ESRCH. A live process, an
 * EPERM-protected one, or an unanswerable probe all report false, so the
 * verdict can only ever err toward keeping the hold (fail-closed). Pid
 * reuse cannot fake "gone": a recycled pid answers alive and refuses.
 */
export function pidProvenGone(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Whether a held claim's recorded owned-generation evidence proves the
 * owning generation is gone (issue #216). All of the following must
 * hold:
 *
 * - the record carries `ownedEvidence` with a non-empty `ownedPids`
 *   list — written by the owning run at launch, never by hand;
 * - the claim owner's pid (`record.pid`, the ae-test process that held
 *   the route) is provably dead — a live owner may still be running its
 *   own deferred recovery, and a claim without a dead owner is exactly
 *   the "unreconciled, still owned" hold the store exists for;
 * - every recorded owned pid — the dedicated After Effects and its
 *   watchdog — is provably dead.
 *
 * `pidGone` is injectable for tests; the default is `pidProvenGone`.
 * Anything less — missing evidence, a live or unanswerable pid, a
 * non-receiver route that never writes evidence — returns false and the
 * claim keeps refusing admission.
 */
export function heldClaimOwnedGenerationGone(
  record: Pick<MarkerRecord, "pid" | "ownedEvidence">,
  pidGone: (pid: number) => boolean = pidProvenGone,
): boolean {
  const evidence = record.ownedEvidence;
  if (evidence === undefined || evidence.ownedPids.length === 0) {
    return false;
  }
  if (!pidGone(record.pid)) {
    return false;
  }
  return evidence.ownedPids.every(pidGone);
}
