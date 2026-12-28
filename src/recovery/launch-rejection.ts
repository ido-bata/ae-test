/**
 * Classification of an `AfterEffects.launch` rejection by what it proves
 * about the host process (issue #192).
 *
 * The default is HOLD. A route claim is released only when the rejection
 * carries positive proof that no host process exists:
 *
 * - the rejection is a `TypeError` — ae-a8n's argument-validation signal,
 *   raised while normalizing launch options before anything is spawned;
 * - an `AfterEffectsNotInstalledError` — the install target itself is
 *   absent, so no spawn is possible;
 * - a `HostUnavailableError` without `readiness` — the pre-spawn refusal
 *   (host script missing and friends); the readiness-classified variant
 *   means a host was present and stays held;
 * - an `AfterEffectsError` on `session.launch` whose message carries
 *   ae-a8n's "nothing was started" contract — the convention every
 *   pre-spawn refusal in `api/launch.ts` (0.7.0 and the 0.8.0 candidate)
 *   uses to say so;
 * - the transport's own `pendingLaunch()` answered `null` after the
 *   rejection — the transport attests it kept no spawn record; or
 * - the transport is `fake-in-process`, whose "host" is an in-process
 *   object and can never leave a real After Effects behind.
 *
 * Everything else — unknown error shapes, unreadable (`null`/`undefined`/
 * primitive) rejections, cause chains that cannot be fully walked,
 * contradictory evidence (a not-started claim beside a pending-launch
 * record), and transports that cannot say — holds the claim so the route
 * keeps refusing admission until permitted management reconciles it.
 *
 * Hold-class errors (`HostLeftRunningError`, `HostQuarantinedError`,
 * `TimeoutError`, `ScriptNotSentError`, readiness-classified
 * `HostUnavailableError`, `A8N-UNK-001`) are held unconditionally: they
 * assert a host may exist, and no not-started evidence may override
 * that. Diagnostic codes are matched alongside `instanceof` so a
 * duplicate module instance or a newer ae-a8n exporting a class this
 * build does not know still classifies correctly.
 */

import {
  AfterEffectsError,
  AfterEffectsNotInstalledError,
  HostLeftRunningError,
  HostQuarantinedError,
  HostUnavailableError,
  ScriptNotSentError,
  TimeoutError,
} from "@ido-bata/ae-a8n";
import { FAKE_TRANSPORT_KIND } from "../types.js";

/** Diagnostic codes that mark a started-or-unknown launch outcome. */
const HOLD_CODES: ReadonlySet<string> = new Set([
  "A8N-AE-005", // HostLeftRunningError: a spawned record exists
  "A8N-SEC-001", // HostQuarantinedError: a blocking window holds the host
  "A8N-UNK-001", // UnknownScopeHoldError: an earlier outcome is unresolved
]);

/** ae-a8n's pre-spawn refusal convention (`api/launch.ts`). */
const NOT_STARTED_MESSAGE = /nothing was started/i;

const MAX_CAUSE_DEPTH = 16;

/** Evidence the caller collected after the rejection settled. */
export type LaunchRejectionEvidence = {
  /**
   * `transport.pendingLaunch()` observed after the rejection:
   * `null` = the transport attests no spawn record, a record = a host
   * may exist, `undefined` = no transport or the call failed — which
   * proves nothing either way.
   */
  readonly pendingLaunch?: unknown;
  /** The transport kind; `fake-in-process` cannot leave a real host. */
  readonly transportKind?: string | null;
};

const isRecord = (value: unknown): boolean =>
  typeof value === "object" && value !== null;

function nameOf(node: unknown): string | undefined {
  return isRecord(node) && typeof (node as { name?: unknown }).name === "string"
    ? (node as { name: string }).name
    : undefined;
}

/** Errors that assert a host may exist — held unconditionally. */
function isHoldClass(node: unknown): boolean {
  return (
    node instanceof HostLeftRunningError ||
    node instanceof HostQuarantinedError ||
    node instanceof TimeoutError ||
    node instanceof ScriptNotSentError ||
    // Readiness-classified unavailability means the host was present;
    // the plain refusal carries no readiness and stays releasable.
    (node instanceof HostUnavailableError && node.readiness !== undefined) ||
    (typeof (node as { code?: unknown } | null)?.code === "string" &&
      HOLD_CODES.has((node as { code: string }).code))
  );
}

/** Positive proof that this node alone establishes no host exists. */
function provesNotStarted(node: unknown, isTopLevel: boolean): boolean {
  // TypeError is ae-a8n's argument-validation signal, raised while
  // normalizing launch options before any spawn. Only trusted at the
  // top level: a TypeError buried in a cause chain is just an unknown.
  if (isTopLevel && node instanceof TypeError) {
    return true;
  }
  if (
    node instanceof AfterEffectsNotInstalledError ||
    nameOf(node) === "AfterEffectsNotInstalledError"
  ) {
    return true;
  }
  if (node instanceof HostUnavailableError && node.readiness === undefined) {
    return true;
  }
  if (
    node instanceof AfterEffectsError &&
    node.op === "session.launch" &&
    NOT_STARTED_MESSAGE.test(node.message)
  ) {
    return true;
  }
  return false;
}

function walkChain(
  error: unknown,
  visit: (node: unknown, isTopLevel: boolean) => boolean,
): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (visit(current, depth === 0)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether a launch rejection leaves open the possibility that a host
 * process exists. `true` means the route claim must be kept — new
 * admissions stay refused until reconciliation — never released.
 *
 * `evidence.pendingLaunch` is the transport's own answer after the
 * rejection; `evidence.transportKind` lets the in-process fake release
 * what can never have become a real host. Both are optional: without
 * them only the error's own proof counts, and the default is hold.
 */
export function launchRejectionMayHaveStartedHost(
  error: unknown,
  evidence: LaunchRejectionEvidence = {},
): boolean {
  // An unreadable rejection proves nothing.
  if (!isRecord(error) && typeof error !== "function") {
    return true;
  }
  // Hold-class errors assert a host may exist; no not-started evidence
  // may override that, including a contradictory pendingLaunch() === null.
  if (walkChain(error, (node) => isHoldClass(node))) {
    return true;
  }
  // A pending-launch record is the transport attesting a spawn may have
  // happened — it contradicts every not-started claim below.
  if (isRecord(evidence.pendingLaunch)) {
    return true;
  }
  if (walkChain(error, (node, isTopLevel) => provesNotStarted(node, isTopLevel))) {
    return false;
  }
  // The transport itself attests it kept no spawn record.
  if (evidence.pendingLaunch === null) {
    return false;
  }
  // The in-process fake cannot leave a real After Effects behind.
  if (evidence.transportKind === FAKE_TRANSPORT_KIND) {
    return false;
  }
  return true;
}
