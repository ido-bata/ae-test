/**
 * Cross-run pending-recovery markers (issue #189).
 *
 * A deferred recovery keeps owning a route's session after `run()` has
 * returned. Until its outcome is recorded, another run — in this process or
 * a separate CLI invocation — must not launch on the same route: the
 * previous generation's ownership is unreconciled, and "zero starts until
 * reconciled" is the only safe answer.
 *
 * The marker is a small JSON file under the OS temp dir, keyed by route id.
 * Its deadlines are absolute values on the same monotonic clock
 * (`process.hrtime.bigint()`) every ae-test process shares, so a marker
 * written by one process is decidable by another. A marker is removed when
 * recovery ends `recovered`; `unrecovered`/`quarantined` outcomes and
 * markers whose recovery deadline passed without an outcome both keep
 * refusing admission — fail-closed, like the route gate's quarantine. An
 * operator reconciles by verifying closure and deleting the marker file;
 * the refusal message names it.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

type MarkerRecord = PendingRecoveryClaim & {
  readonly schema: "ae-test.pending-recovery/v1";
  outcome?: "recovered" | "unrecovered" | "quarantined";
  finishedAtMs?: number;
};

function markerPath(routeId: string): string {
  const safe = routeId.replace(/[^a-zA-Z0-9._-]+/g, "-");
  return join(markerDir(), `${safe}.json`);
}

function writeMarker(record: MarkerRecord): void {
  mkdirSync(markerDir(), { recursive: true });
  const path = markerPath(record.routeId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  renameSync(tmp, path);
}

/**
 * Registers `routeId` as owned by an in-flight deferred recovery. Called
 * when the tracker starts; best-effort — a marker that cannot be written
 * must not break the recovery it describes, so write failures are swallowed
 * (the per-run route gate still enforces quarantine inside the run).
 */
export function claimPendingRecovery(claim: PendingRecoveryClaim): void {
  try {
    writeMarker({ schema: "ae-test.pending-recovery/v1", ...claim });
  } catch {
    // tmpdir unwritable: cross-process protection is absent, but the
    // in-run gate quarantine still applies.
  }
}

/**
 * Records the recovery's terminal outcome. `recovered` releases the route
 * (ownership proven); anything else leaves the marker refusing admission.
 */
export function settlePendingRecovery(
  routeId: string,
  outcome: "recovered" | "unrecovered" | "quarantined",
): void {
  const path = markerPath(routeId);
  try {
    if (outcome === "recovered") {
      rmSync(path, { force: true });
      return;
    }
    if (!existsSync(path)) {
      return;
    }
    const record = JSON.parse(readFileSync(path, "utf-8")) as MarkerRecord;
    writeMarker({ ...record, outcome, finishedAtMs: monotonicNowMs() });
  } catch {
    // Marker bookkeeping never fails the recovery it describes.
  }
}

/**
 * The refusal reason for launching on `routeId`, or undefined when no
 * unreconciled deferred recovery holds it. Fail-closed: an unreadable
 * marker is treated as unreconciled.
 */
export function pendingRecoveryReason(routeId: string): string | undefined {
  const path = markerPath(routeId);
  let markerExists: boolean;
  try {
    markerExists = existsSync(path);
  } catch {
    // The marker store itself is unreachable — a permission-restricted
    // process (e.g. `node --permission` managed runs) cannot see tmpdir.
    // Like an unwritable marker dir, cross-process protection is simply
    // absent here; the in-run route gate still applies.
    return undefined;
  }
  if (!markerExists) {
    return undefined;
  }
  let record: MarkerRecord;
  try {
    record = JSON.parse(readFileSync(path, "utf-8")) as MarkerRecord;
  } catch {
    return (
      `unreconciled deferred recovery marker for route "${routeId}" is unreadable ` +
      `(${path}); verify closure and remove it before re-admission`
    );
  }
  if (record.outcome === "recovered") {
    return undefined;
  }
  if (record.outcome !== undefined) {
    return (
      `route "${routeId}" has an unreconciled deferred recovery ` +
      `(outcome=${record.outcome}, test=${record.testId}, finishedAtMs=${record.finishedAtMs}); ` +
      `verify closure and remove ${path} before re-admission`
    );
  }
  if (monotonicNowMs() < record.recoveryDeadlineMs) {
    return (
      `route "${routeId}" is held by a deferred recovery still in flight ` +
      `(test=${record.testId}, pid=${record.pid}, recoveryDeadlineMs=${record.recoveryDeadlineMs}); ` +
      `reentry is refused until it records an outcome`
    );
  }
  return (
    `route "${routeId}" has a deferred recovery that passed its recovery ` +
    `deadline without an outcome (test=${record.testId}, pid=${record.pid}); ` +
    `verify closure and remove ${path} before re-admission`
  );
}
