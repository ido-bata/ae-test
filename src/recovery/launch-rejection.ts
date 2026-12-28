/**
 * Classification of an `AfterEffects.launch` rejection by what it proves
 * about the host process (issue #192).
 *
 * A rejected launch falls into exactly one of two classes:
 *
 * - **Not started**: the rejection proves no host process exists — option
 *   validation, transport or admission refusals raised before any spawn,
 *   and driver rejections the transport's `pendingLaunch()` answered null
 *   for. Releasing the route claim is safe: the next launch re-proves
 *   ownership itself (the #150 recovery contract).
 * - **Started or unknown**: the rejection cannot prove the host does not
 *   exist — a spawned record the driver kept (`HostLeftRunningError`), a
 *   quarantined blocking window, a deadline that cut the wait while
 *   `transport.launch()` could still be in flight, or a dispatch whose
 *   outcome was never resolved. The claim must stay held so the route
 *   keeps refusing admission until permitted management reconciles it.
 *
 * The check walks the `cause` chain because the public API wraps driver
 * errors in `AfterEffectsError` while preserving the original as `cause`.
 * Diagnostic codes are matched alongside `instanceof` so a duplicate
 * module instance or a newer ae-a8n exporting a class this build does not
 * know still classifies correctly.
 */

import {
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  ScriptNotSentError,
  TimeoutError,
} from "@ido-bata/ae-a8n";

/** Diagnostic codes that mark a started-or-unknown launch outcome. */
const HOLD_CODES: ReadonlySet<string> = new Set([
  "A8N-AE-005", // HostLeftRunningError: a spawned record exists
  "A8N-SEC-001", // HostQuarantinedError: a blocking window holds the host
  "A8N-UNK-001", // UnknownScopeHoldError: an earlier outcome is unresolved
]);

const MAX_CAUSE_DEPTH = 16;

/**
 * Whether a launch rejection leaves open the possibility that a host
 * process exists. `true` means the route claim must be kept — new
 * admissions stay refused until reconciliation — never released.
 */
export function launchRejectionMayHaveStartedHost(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (
      current instanceof HostLeftRunningError ||
      current instanceof HostQuarantinedError ||
      current instanceof TimeoutError ||
      current instanceof ScriptNotSentError ||
      // A readiness-classified unavailability means the host was present
      // but never proved scriptable; the driver only lets it propagate
      // raw when the transport reported no pending launch, which is
      // exactly the case this hold exists for. The plain
      // "host script not found"-style refusal carries no readiness and
      // stays releasable — nothing was ever spawned.
      (current instanceof HostUnavailableError && current.readiness !== undefined)
    ) {
      return true;
    }
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && HOLD_CODES.has(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
