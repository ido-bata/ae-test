/**
 * Classification of an `AfterEffects.launch` rejection by what it proves
 * about the host process (issue #192, re-audit).
 *
 * The default is HOLD. A route claim is released only by positive proof
 * that no host process exists:
 *
 * - an `AfterEffectsNotInstalledError` in the cause chain — install
 *   resolution precedes every transport and spawn, so this typed error
 *   asserts no host contact ever happened;
 * - the transport kind `fake-in-process` — its "host" is an in-process
 *   object and can never leave a real After Effects behind.
 *
 * Everything else holds, including evidence that merely looks helpful:
 *
 * - `pendingLaunch() === null` proves NOTHING — the transport contract
 *   returns null both when it started nothing and when ownership was
 *   proven, so null is silence, not attestation;
 * - a top-level `TypeError` is ae-a8n's argument-validation signal but
 *   also any other code's — the name alone cannot fix the stage;
 * - `HostUnavailableError` without `readiness` covers both the
 *   pre-spawn "host script not found" and post-connect channel
 *   refusals — the type cannot separate them, so it holds;
 * - an `AfterEffectsError` whose message says "nothing was started" is
 *   emitted both before spawn AND after a dispatcher session bound
 *   without a verified extension set — the wording cannot fix the
 *   stage, so it holds;
 * - exception `name` strings are not identity — only `instanceof`
 *   counts for release (a duplicate module instance fails closed);
 * - a cause chain that is cyclic or deeper than the walk bound cannot
 *   be fully audited, so no proof found inside it may release.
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

const MAX_CAUSE_DEPTH = 16;

/** Evidence the caller collected after the rejection settled. */
export type LaunchRejectionEvidence = {
  /**
   * `transport.pendingLaunch()` observed after the rejection:
   * a record = a host may exist (holds), `null` = the transport
   * started nothing OR proved ownership — ambiguous, proves nothing;
   * `undefined` = no transport or the call failed — proves nothing.
   */
  readonly pendingLaunch?: unknown;
  /** The transport kind; `fake-in-process` cannot leave a real host. */
  readonly transportKind?: string | null;
};

const isRecord = (value: unknown): boolean =>
  typeof value === "object" && value !== null;

/** Errors that assert a host may exist — held unconditionally. */
function isHoldClass(node: unknown): boolean {
  return (
    node instanceof HostLeftRunningError ||
    node instanceof HostQuarantinedError ||
    node instanceof TimeoutError ||
    node instanceof ScriptNotSentError ||
    // Readiness-classified unavailability means the host was present;
    // every other HostUnavailableError is ambiguous (pre-spawn missing
    // host script vs post-connect channel refusal) and holds by default.
    (node instanceof HostUnavailableError && node.readiness !== undefined) ||
    (typeof (node as { code?: unknown } | null)?.code === "string" &&
      HOLD_CODES.has((node as { code: string }).code))
  );
}

type CauseChain = {
  /** Nodes visited, top-level first. */
  readonly nodes: unknown[];
  /**
   * False when the walk hit the depth bound or a cycle: the chain could
   * not be fully audited, so evidence found inside it cannot release.
   */
  readonly complete: boolean;
};

function collectChain(error: unknown): CauseChain {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === undefined || current === null) {
      return { nodes, complete: true };
    }
    if (seen.has(current)) {
      return { nodes, complete: false };
    }
    seen.add(current);
    nodes.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  // The bound was reached; complete only if the chain happened to end
  // exactly there — a live `cause` beyond it was never audited.
  return {
    nodes,
    complete: current === undefined || current === null,
  };
}

/**
 * Whether a launch rejection leaves open the possibility that a host
 * process exists. `true` means the route claim must be kept — new
 * admissions stay refused until reconciliation — never released.
 *
 * `evidence.pendingLaunch` is the transport's own answer after the
 * rejection; only a record holds — `null` is ambiguous by contract.
 * `evidence.transportKind` lets the in-process fake release what can
 * never have become a real host. Both are optional: without them only
 * the error's own proof counts, and the default is hold.
 */
export function launchRejectionMayHaveStartedHost(
  error: unknown,
  evidence: LaunchRejectionEvidence = {},
): boolean {
  // An unreadable rejection proves nothing.
  if (!isRecord(error) && typeof error !== "function") {
    return true;
  }
  // A pending-launch record is the transport attesting a spawn may have
  // happened — it contradicts every not-started claim.
  if (isRecord(evidence.pendingLaunch)) {
    return true;
  }
  const chain = collectChain(error);
  // An unauditable chain can hide hold-class evidence: nothing found
  // inside it — weak or strong — may release the claim.
  if (!chain.complete) {
    return true;
  }
  // Hold-class errors assert a host may exist; no not-started evidence
  // may override that.
  if (chain.nodes.some(isHoldClass)) {
    return true;
  }
  // Positive proofs only. AfterEffectsNotInstalledError is thrown by
  // install resolution before any transport or spawn exists; instanceof
  // (never the name string) is required so a foreign lookalike fails
  // closed.
  if (chain.nodes.some((node) => node instanceof AfterEffectsNotInstalledError)) {
    return false;
  }
  // The in-process fake cannot leave a real After Effects behind.
  if (evidence.transportKind === FAKE_TRANSPORT_KIND) {
    return false;
  }
  return true;
}
