/**
 * Cross-run pending-recovery markers (issues #189, #192).
 *
 * A deferred recovery keeps owning a route's session after `run()` has
 * returned. Until its outcome is recorded, another run — in this process or
 * a separate CLI invocation — must not launch on the same route: the
 * previous generation's ownership is unreconciled, and "zero starts until
 * reconciled" is the only safe answer.
 *
 * Each recovery generation claims its own marker file under
 * `<markerDir>/<routeId>/<claimId>.json`, so two generations recovering the
 * same route never overwrite each other: a `recovered` settle removes only
 * its own claim, and admission stays refused while ANY claim on the route
 * is in flight, unreconciled, or unreadable. The pre-#192 layout stored one
 * file per route; that legacy path is still read so a stale marker keeps
 * refusing admission.
 *
 * Deadlines are absolute values on the same monotonic clock
 * (`process.hrtime.bigint()`) every ae-test process shares, so a marker
 * written by one process is decidable by another. The store fails closed:
 * an unreadable directory, marker, or record refuses admission rather than
 * silently permitting a launch. An operator reconciles by verifying closure
 * and deleting the route's marker directory (or the legacy file); the
 * refusal message names it.
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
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
 * Marker directory. `AE_TEST_PENDING_DIR` overrides it so tests (and
 * operators isolating a run) can keep markers out of the shared default —
 * a spawned CLI inherits the variable, so parent and child still agree.
 */
function markerDir(): string {
  return process.env.AE_TEST_PENDING_DIR ?? DEFAULT_MARKER_DIR;
}

export type PendingRecoveryClaim = {
  readonly routeId: string;
  readonly testId: string;
  readonly pid: number;
  readonly outputDir: string;
  readonly callerDeadlineMs: number;
  readonly stopDeadlineMs: number;
  readonly recoveryDeadlineMs: number;
};

/**
 * Identity of one claimed marker generation. `settlePendingRecovery`
 * releases only this claim — a different generation's marker on the same
 * route is never touched (issue #192).
 */
export type PendingRecoveryClaimId = {
  readonly routeId: string;
  readonly claimId: string;
};

type MarkerRecord = PendingRecoveryClaim & {
  readonly schema: "ae-test.pending-recovery/v1" | "ae-test.pending-recovery/v2";
  readonly claimId?: string;
  outcome?: "recovered" | "unrecovered" | "quarantined";
  finishedAtMs?: number;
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
 * Capability token for delegating pending-recovery admission to an
 * external mechanism (issue #192). Only code that actually completed an
 * external admission — today the managed fake's verified grant — may hold
 * it; a normal `run()` or direct fixture cannot mint the symbol, so
 * self-declaration cannot bypass the marker check.
 */
export const EXTERNAL_ADMISSION: unique symbol = Symbol(
  "ae-test.external-admission",
);

/**
 * Registers one recovery generation as owning `routeId`. Called when the
 * tracker starts; best-effort — a marker that cannot be written must not
 * break the recovery it describes, so a failed claim returns undefined
 * (the tracker records `pending-marker-unavailable`, and the per-run
 * route gate still enforces quarantine inside the run).
 */
export function claimPendingRecovery(
  claim: PendingRecoveryClaim,
): PendingRecoveryClaimId | undefined {
  const claimId = newClaimId();
  try {
    writeMarkerFile(join(routeDir(claim.routeId), `${claimId}.json`), {
      schema: "ae-test.pending-recovery/v2",
      ...claim,
      claimId,
    });
    return { routeId: claim.routeId, claimId };
  } catch {
    return undefined;
  }
}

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
 * The only record shape valid inside a route's claim directory: schema v2,
 * this route, and a claimId equal to the marker's own filename. Anything
 * else — unknown schema, missing/mismatched claimId, foreign route — is
 * corrupt or forged and must refuse admission (issue #192).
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
    record.claimId === claimId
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
    record.routeId === routeId
  );
}

/**
 * Proves the marker store can accept a future claim ON THIS ROUTE: the
 * route's claim directory can be created and a probe file written and
 * removed inside it — the same path `claimPendingRecovery` uses.
 * Admission requires this: a store that reads but cannot write would
 * leave a deferred recovery with no cross-process hold, so the run is
 * refused before launch rather than after (issue #192). The probe name
 * carries no `.json` suffix, so the claim scanner never sees it.
 */
function storeWritableReason(routeId: string): string | undefined {
  try {
    const dir = routeDir(routeId);
    mkdirSync(dir, { recursive: true });
    const probe = join(
      dir,
      `.probe-${process.pid.toString(36)}-${randomBytes(4).toString("hex")}`,
    );
    writeFileSync(probe, "", "utf-8");
    rmSync(probe, { force: true });
    return undefined;
  } catch {
    return (
      `deferred-recovery marker store is not writable for route ` +
      `"${routeId}"; a deferred recovery could not establish ` +
      `cross-process exclusion — verify closure and restore the store ` +
      `before re-admission`
    );
  }
}

/**
 * Records the recovery's terminal outcome for THIS claim only. `recovered`
 * releases the route for this generation (ownership proven); anything
 * else leaves the claim refusing admission. A settle whose file no longer
 * matches its claim id — replaced, removed, or never written — changes
 * nothing: generation mismatches never release another claim.
 */
export function settlePendingRecovery(
  claim: PendingRecoveryClaimId | undefined,
  outcome: "recovered" | "unrecovered" | "quarantined",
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

function describeRecord(record: MarkerRecord, path: string): string | undefined {
  if (record.outcome === "recovered") {
    return undefined;
  }
  if (record.outcome !== undefined) {
    return (
      `route has an unreconciled deferred recovery ` +
      `(outcome=${record.outcome}, test=${record.testId}, finishedAtMs=${record.finishedAtMs}); ` +
      `verify closure and remove ${path} before re-admission`
    );
  }
  if (monotonicNowMs() < record.recoveryDeadlineMs) {
    return (
      `route is held by a deferred recovery still in flight ` +
      `(test=${record.testId}, pid=${record.pid}, recoveryDeadlineMs=${record.recoveryDeadlineMs}); ` +
      `reentry is refused until it records an outcome`
    );
  }
  return (
    `route has a deferred recovery that passed its recovery ` +
    `deadline without an outcome (test=${record.testId}, pid=${record.pid}); ` +
    `verify closure and remove ${path} before re-admission`
  );
}

function storeReason(routeId: string): string {
  return (
    `deferred-recovery marker store for route "${routeId}" is unreachable ` +
    `or unreadable; shared exclusion cannot be proven — verify closure ` +
    `and restore the store before re-admission`
  );
}

/**
 * The refusal reason for launching on `routeId`, or undefined when no
 * unreconciled deferred recovery holds it. Fail-closed: an unreachable
 * marker store, an unreadable marker, or a record that does not match its
 * route all refuse admission. Any single blocking claim is enough — one
 * generation's `recovered` never releases another's.
 */
export function pendingRecoveryReason(routeId: string): string | undefined {
  try {
    const dir = routeDir(routeId);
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
      const path = join(dir, name);
      const record = readMarkerRecord(path);
      const claimId = name.slice(0, -".json".length);
      if (!validClaimRecord(record, routeId, claimId)) {
        return (
          `route "${routeId}": deferred-recovery marker is unreadable, ` +
          `corrupt, or foreign (${path}); verify closure and remove it ` +
          `before re-admission`
        );
      }
      const reason = describeRecord(record, path);
      if (reason !== undefined) {
        return `route "${routeId}": ${reason}`;
      }
    }
    // Legacy single-file layout (pre-#192): still honoured so a stale
    // marker keeps refusing admission. Only the v1 shape is valid here —
    // a v2 claim record at this path is corrupt.
    const legacy = legacyMarkerPath(routeId);
    if (existsSync(legacy)) {
      const record = readMarkerRecord(legacy);
      if (!validLegacyRecord(record, routeId)) {
        return (
          `route "${routeId}": deferred-recovery marker is unreadable, ` +
          `corrupt, or foreign (${legacy}); verify closure and remove it ` +
          `before re-admission`
        );
      }
      const reason = describeRecord(record, legacy);
      if (reason !== undefined) {
        return `route "${routeId}": ${reason}`;
      }
    }
    // No unreconciled claim — but admission also requires that a future
    // deferred recovery CAN write its claim. A store that reads yet
    // cannot write would leave the next recovery without cross-process
    // exclusion, so refuse before launch (issue #192).
    return storeWritableReason(routeId);
  } catch {
    return storeReason(routeId);
  }
}
