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

  constructor(record: RouteRecord, platform: NodeJS.Platform = process.platform) {
    this.#record = record;
    this.#platform = platform;
  }

  /** The gate over the shipped `debug-routes.json` record. */
  static bundled(): RouteGate {
    const recordPath = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "debug-routes.json",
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

  /** Operator reconciliation after the residual population is resolved. */
  reconcile(): void {
    this.#quarantineReason = undefined;
  }
}
