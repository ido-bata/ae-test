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
/** ae-a8n's in-AE receiver transport (`transport.kind === "in-ae-receiver"`). */
export const RECEIVER_TRANSPORT_KIND = "in-ae-receiver";
export const ROUTE_RUNNER_RECEIVER = `transport:${RECEIVER_TRANSPORT_KIND}`;
/**
 * The same transport configured `ownedInstance`: it spawns and owns a
 * dedicated After Effects (Job Object on Windows, `open -n` on macOS), so
 * its closure contract is qualified separately from the attached route —
 * an owned B2 proof never qualifies the attached route and vice versa
 * (ae-test #207).
 */
export const ROUTE_RUNNER_RECEIVER_OWNED = `${ROUTE_RUNNER_RECEIVER}-owned`;

const RECEIVER_ROUTES: ReadonlySet<string> = new Set([
  ROUTE_RUNNER_RECEIVER,
  ROUTE_RUNNER_RECEIVER_OWNED,
]);

export type RouteResidual = "zero" | "present" | "unknown" | "not-applicable";

/**
 * Upstream recovery verdict for transports that own no OS process but can
 * leave work unrecovered inside the host (issue #207). The fixture builds
 * this from the live transport BEFORE close — `disconnect()` clears the
 * quarantine and bound-instance state the verdict is read from — so the
 * record describes the execution target the session actually bound to,
 * not a later transport's opinion.
 *
 * - `instance`: the receiver instance `boundInstance()` reported; `null`
 *   means the session never bound, so no verdict can be tied to a target.
 * - `quarantine`: the transport's own unrecovered-job record, or `null`.
 * - `requalified`: the result of the bounded `requalify()` attempt made
 *   during teardown; `null` when no quarantine existed to resolve.
 * - `closure`: the transport's durable closure verdict read AFTER close
 *   (`transport.closureVerdict()`, ae-a8n #740). `"clean"` is the only
 *   zero; `"in-flight"`, `"quarantined"` and `"unresolved"` are all
 *   "unknown" — an in-flight job is exactly the false-zero this field
 *   exists to kill. Absent on ae-a8n builds that predate the API, in
 *   which case the legacy `quarantine`-only reading applies.
 * - `ownedPids`: the OS processes the transport reported owning BEFORE
 *   close (`ownedProcess()`/`ownedWatchdog()`, ae-a8n #742/#748), or
 *   absent when the transport predates those APIs. A clean ledger says
 *   nothing about these: the owned AE process, its watchdog, and any
 *   helper must independently verify gone (#730/#207).
 * - `ownedResidual`: the post-close liveness check of `ownedPids` —
 *   `"gone"` only when every pid is proven dead; `"present"` or
 *   `"unknown"` keeps the claim refused.
 */
export type ReceiverClosureVerdict = {
  readonly transportKind: string;
  readonly instance: string | null;
  readonly quarantine: { readonly id: string; readonly reason: string } | null;
  readonly requalified: boolean | null;
  readonly closure?: string;
  readonly ownedPids?: readonly number[];
  readonly ownedResidual?: "gone" | "present" | "unknown";
};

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
  readonly #arch: string;
  #quarantineReason: string | undefined;
  #reconcileEvidence: string | undefined;

  constructor(
    record: RouteRecord,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
  ) {
    this.#record = record;
    this.#platform = platform;
    this.#arch = arch;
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
    const admission = admitRoute(this.#record, this.#platform, routeId, this.#arch);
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
   *
   * On the in-AE receiver route `quit` carries no information (the
   * transport never quits a host it does not own); `recovery` — the
   * upstream verdict captured before close — decides instead.
   */
  closureResidual(
    routeId: string,
    quit: boolean | undefined,
    recovery?: ReceiverClosureVerdict,
  ): RouteResidual {
    if (RECEIVER_ROUTES.has(routeId)) {
      // The owned route DOES own a process: `quit: false` is the session
      // reporting its owned host still runs — "present", not a verdict
      // input. The attached route never quits a host it does not own, so
      // `quit` carries no information there.
      if (routeId === ROUTE_RUNNER_RECEIVER_OWNED && quit === false) {
        return "present";
      }
      return this.#receiverResidual(recovery);
    }
    if (quit === false) {
      return "present";
    }
    if (quit !== true) {
      return "unknown";
    }
    return OS_PROCESS_FREE_ROUTES.has(routeId) ? "not-applicable" : "unknown";
  }

  /**
   * The in-AE receiver never quits a host it does not own, so `quit` is
   * meaningless on this route: closure is proven only by the upstream
   * verdict tied to the bound receiver instance (issue #207). A missing,
   * mistargeted, quarantined-and-unrequalified, or unconfirmed verdict is
   * "unknown" — the claim stays refused exactly like an unverifiable
   * real-host closure.
   */
  #receiverResidual(verdict: ReceiverClosureVerdict | undefined): RouteResidual {
    if (verdict === undefined) {
      return "unknown";
    }
    if (verdict.transportKind !== RECEIVER_TRANSPORT_KIND || verdict.instance === null) {
      return "unknown";
    }
    // Owned-route OS resources (#730/#207): a clean ledger verdict says
    // nothing about the spawned AE process or its watchdog. When the
    // transport reported owned pids, every one must verify dead after
    // close — "present" or "unknown" keeps the claim refused.
    if (
      verdict.ownedPids !== undefined &&
      verdict.ownedPids.length > 0 &&
      verdict.ownedResidual !== "gone"
    ) {
      return "unknown";
    }
    // Durable post-close evidence (ae-a8n #740) outranks the pre-close
    // quarantine snapshot: `quarantine() === null` alone proved nothing
    // about a job still in flight inside AE — the false-zero this
    // verdict exists to kill.
    if (verdict.closure !== undefined) {
      return verdict.closure === "clean" ? "zero" : "unknown";
    }
    if (verdict.quarantine === null) {
      return "zero";
    }
    return verdict.requalified === true ? "zero" : "unknown";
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
