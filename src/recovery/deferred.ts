/**
 * Recovery that outlives the caller's deadline (issue #189).
 *
 * A caller deadline stops the runner *waiting*; it cannot cancel what it was
 * waiting for — an in-flight launch, a test body that ignores its budget, or
 * a teardown already running. This module owns that leftover work after
 * `run()` has returned the typed result: the same run generation keeps the
 * original owner, settles or bounds each remaining step on the run's own
 * monotonic deadlines, and writes `recovery.json` into the test's output
 * directory so the returned report is never rewritten.
 *
 * The record separates the caller's receipt from recovery on one clock:
 * `deadlines` carries the absolute monotonic bounds and every `events` entry
 * is stamped with `monotonicNowMs()` at the moment it happened, so a reader
 * can tell when the user got their result, when the stop drain ended, and
 * when ownership was recovered or quarantined.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AfterEffects } from "@ido-bata/ae-a8n";

import { monotonicNowMs } from "./clock.js";
import type { RunDeadline } from "../runner.js";
import type { TestFixture } from "../fixture.js";
import type { CleanupOutcome } from "../types.js";

const RECOVERY_SCHEMA = "ae-test.recovery/v1";

export type DeferredRecoveryWork = {
  /** Test id, for the record. */
  readonly testId: string;
  /** Per-test output directory; `recovery.json` lands here. */
  readonly outputDir: string;
  /** The test's fixture: the only owner that can settle launch and teardown. */
  readonly fixture: TestFixture;
  /** The run's absolute monotonic bounds, inherited unchanged. */
  readonly deadline: RunDeadline;
  /**
   * The in-flight `fixture.session()` launch, when the caller deadline cut
   * the wait for it. Never re-sent; only awaited for settlement.
   */
  readonly launch?: Promise<AfterEffects> | undefined;
  /**
   * The test body promise, when it had not settled at the caller deadline.
   * Only awaited for settlement evidence — the body is never re-run.
   */
  readonly body?: Promise<unknown> | undefined;
  /**
   * A teardown already started inline whose wait the caller deadline cut.
   * Reused rather than restarted: there is exactly one close per session.
   */
  readonly teardown?: Promise<CleanupOutcome | undefined> | undefined;
  /** Monotonic time the typed result was returned to the caller. */
  readonly returnedAtMs: number;
};

type RecoveryEvent = {
  readonly atMs: number;
  readonly kind: string;
  readonly detail?: string;
};

type RecoveryOutcome = "recovered" | "unrecovered" | "quarantined";

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Resolves `{ settled: true }` when `promise` settles inside `ms`, or
 * `{ settled: false }` when the bound expires first. The promise itself is
 * never cancelled — losing the race only stops the wait.
 */
async function settleWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<{ settled: boolean; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<{ settled: false }>((resolvePromise) => {
    timer = setTimeout(() => resolvePromise({ settled: false }), Math.max(ms, 0));
  });
  const settled = promise.then(
    () => ({ settled: true as const }),
    (error: unknown) => ({ settled: true as const, error }),
  );
  try {
    return await Promise.race([settled, expired]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    // A promise that loses the race may still reject later; keep a handler
    // attached so it can never surface as unhandled.
    void settled.catch(() => {});
  }
}

/**
 * Runs the deferred recovery to its bound and records the outcome. Called
 * without awaiting: the returned promise is only for tests and diagnostics.
 * Every wait is capped by the run's recovery deadline, so the record is
 * always written — a recovery that cannot finish is "quarantined", never
 * silently dropped.
 */
export function trackDeferredRecovery(work: DeferredRecoveryWork): Promise<void> {
  return (async () => {
    const events: RecoveryEvent[] = [];
    const mark = (kind: string, detail?: string): void => {
      events.push({
        atMs: monotonicNowMs(),
        kind,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    const remainingMs = (): number => work.deadline.recoveryDeadlineMs - monotonicNowMs();
    let outcome: RecoveryOutcome = "recovered";
    let cleanup: CleanupOutcome | undefined;
    let detail: string | undefined;

    // 1. Launch settlement, bounded by the recovery deadline. A launch that
    //    resolves here lands in the fixture and reaches teardown below; one
    //    still pending at the deadline is quarantined, never abandoned.
    if (work.launch !== undefined) {
      const left = remainingMs();
      if (left <= 0) {
        mark("launch-unresolved", "recovery deadline already expired");
        work.fixture.markLaunchUnresolved();
        outcome = "quarantined";
      } else {
        const settled = await settleWithin(work.launch, left);
        if (!settled.settled) {
          mark("launch-unresolved", `still pending ${Math.round(left)}ms after the caller deadline`);
          work.fixture.markLaunchUnresolved();
          outcome = "quarantined";
        } else if (settled.error !== undefined) {
          mark("launch-failed", describeError(settled.error));
          detail = `launch rejected after the caller deadline: ${describeError(settled.error)}`;
        } else {
          mark("launch-settled");
        }
      }
    }

    // 2. Body settlement evidence, bounded by the stop deadline. The body
    //    is never re-run; a body still pending at the stop deadline is
    //    recorded, and teardown proceeds regardless — closing the session
    //    is what stops its operations, not waiting longer.
    if (work.body !== undefined && outcome !== "quarantined") {
      const left = work.deadline.stopDeadlineMs - monotonicNowMs();
      if (left > 0) {
        const settled = await settleWithin(work.body, left);
        mark(settled.settled ? "body-settled" : "body-still-running");
        if (!settled.settled) {
          detail =
            detail === undefined
              ? "test body had not settled by the stop deadline"
              : `${detail}; test body had not settled by the stop deadline`;
        }
      } else {
        mark("body-still-running", "stop deadline already expired");
      }
    }

    // 3. Teardown, bounded by whatever remains of the recovery deadline.
    //    An in-flight teardown is awaited, never restarted; then a final
    //    sweep closes any session that landed after the inline teardown ran
    //    (a deferred launch resolving late). The sweep is a no-op once a
    //    session was closed — fixture.teardown() clears its handle first.
    if (outcome !== "quarantined") {
      const teardownTimeout = (): CleanupOutcome => ({
        status: "failed",
        name: "TeardownTimeoutError",
        message: "session teardown did not complete within the recovery deadline",
      });
      if (work.teardown !== undefined) {
        const left = remainingMs();
        if (left <= 0) {
          mark("teardown-skipped", "recovery deadline already expired");
          cleanup = teardownTimeout();
          outcome = "unrecovered";
        } else {
          const settled = await settleWithin(work.teardown, left);
          if (!settled.settled) {
            mark("teardown-timeout");
            cleanup = teardownTimeout();
            outcome = "unrecovered";
          } else {
            mark("teardown");
            cleanup = await work.teardown;
            if (cleanup?.status === "failed") {
              outcome = "unrecovered";
              detail =
                detail === undefined
                  ? `teardown failed: ${cleanup.name}: ${cleanup.message}`
                  : `${detail}; teardown failed: ${cleanup.name}: ${cleanup.message}`;
            }
          }
        }
      }
      const left = remainingMs();
      if (left > 0) {
        const sweep = work.fixture.teardown();
        const settled = await settleWithin(sweep, left);
        if (!settled.settled) {
          mark("teardown-timeout", "final sweep did not settle");
          cleanup ??= teardownTimeout();
          outcome = "unrecovered";
        } else {
          const swept = await sweep;
          if (swept !== undefined) {
            mark("teardown", "final sweep");
            cleanup ??= swept;
            if (swept.status === "failed") {
              outcome = "unrecovered";
              detail =
                detail === undefined
                  ? `teardown failed: ${swept.name}: ${swept.message}`
                  : `${detail}; teardown failed: ${swept.name}: ${swept.message}`;
            }
          } else if (work.teardown === undefined) {
            mark("teardown", "no session to close");
          }
        }
      } else if (work.teardown === undefined) {
        mark("teardown-skipped", "recovery deadline already expired");
        cleanup ??= teardownTimeout();
        outcome = "unrecovered";
      }
    }

    const record = {
      schema: RECOVERY_SCHEMA,
      testId: work.testId,
      deadlines: {
        callerDeadlineMs: work.deadline.callerDeadlineMs,
        stopDeadlineMs: work.deadline.stopDeadlineMs,
        recoveryDeadlineMs: work.deadline.recoveryDeadlineMs,
      },
      returnedAtMs: work.returnedAtMs,
      finishedAtMs: monotonicNowMs(),
      outcome,
      ...(cleanup === undefined ? {} : { cleanup }),
      ...(detail === undefined ? {} : { detail }),
      events,
    };
    try {
      writeFileSync(join(work.outputDir, "recovery.json"), `${JSON.stringify(record, null, 2)}\n`, "utf-8");
    } catch {
      // The record is evidence, not a gate: a results directory that cannot
      // take it must not crash the recovery that already ran.
    }
  })();
}
