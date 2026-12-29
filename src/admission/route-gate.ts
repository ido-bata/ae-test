/**
 * Route admission gate for session launches (issue #173). One gate is shared
 * by every fixture in a run so that a residual or unverifiable closure on
 * one session quarantines the whole run: an unknown outcome never
 * self-heals, and re-admission takes an explicit operator reconcile.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  admitRoute,
  loadRouteRecord,
  type RouteRecord,
} from "./routes.js";

/** Fake host: ae-a8n's in-process transport; no OS process is spawned. */
export const ROUTE_RUNNER_FAKE_HOST = "runner-fake-host";
/** Real host: `AfterEffects.launch` against an installed After Effects. */
export const ROUTE_RUNNER_REAL_HOST = "runner-real-host";
/** Consumer example that drives the real host, including GUI activation. */
export const ROUTE_EXAMPLE_REAL_HOST = "example-real-host-consumer";

export type RouteResidual = "zero" | "present" | "unknown" | "not-applicable";

/**
 * Routes that own no OS process: closure has no population to verify.
 * Every other admitted route launches a real host, where `quit: true`
 * is the session's own report — not an independent membership/port/
 * window/lease check — and therefore cannot be recorded as "zero".
 */
const OS_PROCESS_FREE_ROUTES: ReadonlySet<string> = new Set([
  ROUTE_RUNNER_FAKE_HOST,
]);

export class RouteAdmissionError extends Error {
  readonly routeId: string;
  readonly reason: string;

  constructor(routeId: string, reason: string) {
    super(`debug route "${routeId}" refused before launch: ${reason}`);
    this.name = "RouteAdmissionError";
    this.routeId = routeId;
    this.reason = reason;
  }
}

export class RouteGate {
  readonly #record: RouteRecord;
  readonly #platform: NodeJS.Platform;
  #quarantineReason: string | undefined;
  #reconcileEvidence: string | undefined;

  constructor(record: RouteRecord, platform: NodeJS.Platform = process.platform) {
    this.#record = record;
    this.#platform = platform;
  }

  /** The gate over the shipped `.config/debug-routes.json` record. */
  static bundled(): RouteGate {
    const recordPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      ".config", "debug-routes.json",
    );
    return new RouteGate(loadRouteRecord(recordPath));
  }

  get quarantined(): string | undefined {
    return this.#quarantineReason;
  }

  /**
   * Throws RouteAdmissionError unless `routeId` is qualified on this
   * platform and the gate is not quarantined.
   */
  admit(routeId: string): void {
    if (this.#quarantineReason !== undefined) {
      throw new RouteAdmissionError(
        routeId,
        `run is quarantined: ${this.#quarantineReason}; reconcile before re-admission`,
      );
    }
    const admission = admitRoute(this.#record, this.#platform, routeId);
    if (!admission.admit) {
      throw new RouteAdmissionError(routeId, admission.reason);
    }
    if ((process.platform === "darwin" || this.#platform === "darwin") &&
        (routeId === ROUTE_RUNNER_REAL_HOST || routeId === ROUTE_EXAMPLE_REAL_HOST)) {
      throw new RouteAdmissionError(routeId, "no launch-bound local Mac executor; route metadata cannot enforce T/D");
    }
  }

  /**
   * Classifies a session-close report into the closure residual the gate
   * records. `quit` is the session's own report:
   *
   * - `false` — the host reports it was not quit: "present".
   * - `true` on a route that owns no OS process — nothing exists to
   *   verify: "not-applicable".
   * - `true` on a route that launched a real host — self-report only.
   *   Without an independent owned-membership/port/window/lease check
   *   this cannot be "zero"; it is "unknown" and quarantines the run
   *   until an operator reconciles with actual closure evidence.
   * - `undefined` (close threw) — "unknown".
   */
  closureResidual(routeId: string, quit: boolean | undefined): RouteResidual {
    if (quit === false) {
      return "present";
    }
    if (quit !== true) {
      return "unknown";
    }
    return OS_PROCESS_FREE_ROUTES.has(routeId) ? "not-applicable" : "unknown";
  }

  /**
   * Records the post-launch closure outcome for `routeId`. "present" and
   * "unknown" residuals quarantine the gate; "zero" and "not-applicable"
   * do not.
   */
  recordClosure(routeId: string, residual: RouteResidual): void {
    if (residual === "present" || residual === "unknown") {
      this.#quarantineReason =
        `route "${routeId}" closed with residual=${residual} ` +
        "(owned population not proven zero)";
    }
  }

  /** The closure evidence the last reconcile was conditioned on, if any. */
  get reconcileEvidence(): string | undefined {
    return this.#reconcileEvidence;
  }

  /**
   * Operator reconciliation after the residual population is resolved.
   * `evidence` must state the actual closure proof — an independent
   * owned-membership/port/window/lease check, a watchdog verdict, or
   * equivalent — not merely that someone looked. A reconcile without
   * evidence is refused: quarantine never lifts silently.
   */
  reconcile(evidence: string): void {
    if (evidence.trim() === "") {
      throw new Error("reconcile requires closure evidence, not a bare assertion");
    }
    this.#reconcileEvidence = evidence;
    this.#quarantineReason = undefined;
  }
}
