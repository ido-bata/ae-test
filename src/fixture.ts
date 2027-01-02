/**
 * Per-test fixture: a session, an output directory, and project access.
 *
 * The session is opened before the test body and closed after it, including
 * when the test throws or times out. A leaked After Effects process is the
 * single most expensive failure mode in this framework, so the teardown path
 * is the part that gets the care.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { AfterEffects, type HostTransport, type LaunchOptions } from "@ido-bata/ae-a8n";

import {
  RECEIVER_TRANSPORT_KIND,
  RouteAdmissionError,
  RouteGate,
  ROUTE_RUNNER_FAKE_HOST,
  ROUTE_RUNNER_REAL_HOST,
  ROUTE_RUNNER_RECEIVER,
  ROUTE_RUNNER_RECEIVER_OWNED,
  type ReceiverClosureVerdict,
} from "./admission/route-gate.js";
import {
  acquireRouteClaim,
  annotateRouteClaim,
  EXTERNAL_ADMISSION,
  heldClaimOwnedGenerationGone,
  releaseActivePendingRecovery,
  releasePendingRecovery,
  settlePendingRecovery as settleClaimOutcome,
  type ClaimOwnedEvidence,
  type PendingRecoveryClaimId,
} from "./recovery/pending.js";
import { monotonicNowMs } from "./recovery/clock.js";
import {
  launchRejectionMayHaveStartedHost,
  type LaunchRejectionEvidence,
} from "./recovery/launch-rejection.js";
import {
  FAKE_TRANSPORT_KIND,
  REAL_TRANSPORT_KIND,
  type Artifact,
  type CleanupOutcome,
  type CompCreationVerdict,
  type Fixture,
  type FixtureDigest,
  type ReadbackRecord,
  type SessionFacts,
  type TestInfo,
} from "./types.js";

/**
 * After Effects was running before this run started it, or its owner is unclear.
 *
 * The two cases are kept apart in `kind`: "attached" means a host was already
 * running and was left untouched, "unknown" means this run could neither claim
 * nor rule out the host it found. An operator acts differently on each, so the
 * distinction travels in the error and into `report.json`, not only the text.
 */
export class HostNotOwnedError extends Error {
  readonly kind: "attached" | "unknown";
  readonly evidence: string;
  /**
   * What the refusal-time `close()` reported, when it answered. On "unknown"
   * ownership the host may be one this run just started, so whether it actually
   * quit is the difference between a clean refusal and a leftover process.
   */
  readonly quit: boolean | undefined;
  readonly quitReason: string | undefined;
  /** Set when the refusal-time `close()` itself threw, so no result exists. */
  readonly closeError: string | undefined;

  constructor(
    kind: "attached" | "unknown",
    evidence: string,
    close?: { readonly quit?: boolean; readonly reason?: string; readonly error?: string },
  ) {
    const tail =
      kind === "attached"
        ? "It was left untouched. Quit it and run again."
        : close?.error !== undefined
          ? `ae-test could not prove the After Effects it found is its own, and the attempt to close the session failed (${close.error}). An After Effects may still be running (possibly the one this run just started): check for a leftover process before running again.`
          : close?.quit === false
            ? "ae-test could not prove the After Effects it found is its own, so it asked the session to close — but the host reports it was not quit. An After Effects may still be running (possibly the one this run just started): check for a leftover process before running again."
            : "ae-test could not prove the After Effects it found is its own, so it asked the session to close. If an After Effects is still running afterwards, it may be a leftover this run started — quit it and run again.";
    super(
      `After Effects is ${kind === "attached" ? "already running" : "of unknown ownership"} (${evidence}); ` +
        `ae-test only runs against an After Effects it starts. ${tail}`,
    );
    this.name = "HostNotOwnedError";
    this.kind = kind;
    this.evidence = evidence;
    this.quit = close?.quit;
    this.quitReason = close?.reason;
    this.closeError = close?.error;
  }
}

/**
 * The test's context handles were revoked: the runner reached the test's
 * terminal state (settled, timed out, failed, or interrupted) and tore the
 * session down. A body that outlived its budget cannot be cancelled — this
 * error is how its remaining calls are refused instead of reaching a closed
 * session, an unlisted artifact write, or a shared baseline.
 */
export class TestContextRevokedError extends Error {
  constructor() {
    super(
      "the test's context was revoked when the test reached its terminal state; " +
        "its After Effects session, fixture and snapshot handles no longer accept work",
    );
    this.name = "TestContextRevokedError";
  }
}

export type FixtureOptions = {
  /** Root for per-test output. Each test gets a subdirectory. */
  readonly resultsDir: string;
  /** Directory holding `.aep` project fixtures. */
  readonly projectsDir?: string;
  /** Per-test After Effects budget. */
  readonly timeoutMs?: number;
  /**
   * Transport handed to every session. Supplying the fake host is how a suite
   * runs without After Effects installed; leaving it undefined uses the real
   * installation discovered on this machine.
   */
  readonly transport?: HostTransport;
  /**
   * Host script built by `ae-a8n extension build`, declaring this project's
   * static extension methods. Forwarded to `AfterEffects.launch` unchanged:
   * the fixture never reads or rewrites it.
   */
  readonly hostScript?: string;
  /** Explicit After Effects installation; forwarded unchanged. */
  readonly installDir?: string;
  /**
   * Environment variables set inside the After Effects process before anything
   * else runs. Forwarded unchanged; applied only to a host this session owns.
   */
  readonly hostEnv?: Readonly<Record<string, string>>;
  /**
   * Session authorization grant forwarded to `AfterEffects.launch`
   * unchanged. Matters on attached routes (the in-AE receiver): an owned
   * session needs no grant, while operating an attached target's
   * privileged classes — extension methods, hostEnv, menu commands —
   * requires the caller's recorded consent (ae-a8n #145).
   */
  readonly authorization?: LaunchOptions["authorization"];
  /**
   * Debug-route gate shared by the whole run. Defaults to a per-fixture gate
   * over the shipped `.config/debug-routes.json`; the runner passes one gate so a
   * residual closure quarantines every later session in the run.
   */
  readonly routeGate?: RouteGate;
  /**
   * Cross-run route-ownership exclusion (issues #189/#192). Every
   * `session()` acquires a claim on the route BEFORE launch and holds it
   * until the run's need for recovery is determined — released on clean
   * reconciliation, kept through deferred recovery, never erased by
   * failure. The managed fake's verified grant is the only delegation,
   * carried through `runSuite`'s internal channel; it is not a public
   * run option, so a normal run cannot declare its way past the claim.
   * Read via an internal cast — `FixtureOptions` stays the public shape.
   */
  readonly pendingRecoveryDelegation?: never;
};

/**
 * @internal The delegation capability `runSuite` threads to the fixture
 * after the managed fake's grant is verified. Not exported from the
 * package entrypoint and not part of `FixtureOptions` — the public shape
 * keeps the field `never`, so only the runner's internal channel can set
 * it (issue #192).
 */
export type DelegatedFixtureOptions = Omit<
  FixtureOptions,
  "pendingRecoveryDelegation"
> & {
  readonly pendingRecoveryDelegation?: typeof EXTERNAL_ADMISSION;
};

/**
 * Picks the qualified route for an in-AE receiver transport from the
 * ownership contract it declares (ae-test #207). The transport must say
 * which contract it was configured for BEFORE launch — `ownership()`
 * only reports the spawned process afterwards, so it cannot choose the
 * route. An undeclared or unknown mode gets no route: there is no
 * implicit fallback to the attached route.
 */
function receiverRouteFor(
  transport: HostTransport,
): { readonly routeId?: string; readonly refusal?: string } {
  const probe = transport as unknown as { ownershipMode?: () => unknown };
  if (typeof probe.ownershipMode !== "function") {
    return {
      refusal:
        "the in-AE receiver transport does not declare ownershipMode(); " +
        "an ae-a8n build that cannot say whether it is attached or owned " +
        "has no qualified route",
    };
  }
  let mode: unknown;
  try {
    mode = probe.ownershipMode();
  } catch {
    return { refusal: "the receiver transport's ownershipMode() probe threw" };
  }
  if (mode === "owned") {
    return { routeId: ROUTE_RUNNER_RECEIVER_OWNED };
  }
  if (mode === "attached") {
    return { routeId: ROUTE_RUNNER_RECEIVER };
  }
  return {
    refusal:
      `the receiver transport declared an unknown ownership mode ` +
      `${JSON.stringify(mode)}`,
  };
}

export class TestFixture {
  readonly #options: DelegatedFixtureOptions;
  readonly #info: TestInfo;
  #session: AfterEffects | undefined;
  readonly #attachments: Artifact[] = [];
  /** Independent-readback verdicts this test produced, in order (#183). */
  readonly #readbacks: CompCreationVerdict[] = [];
  #readbackSeq = 0;
  /** Every project fixture this test resolved, in the order it first did. */
  readonly #fixtures: FixtureDigest[] = [];
  /**
   * Set when the runner ends this test's context. Work the body left running
   * keeps its references, but every handle it was given refuses new use —
   * see `revoke`.
   */
  #revoked = false;
  readonly #routeGate: RouteGate;
  readonly #routeId: string;
  /**
   * Set when the injected receiver transport cannot declare which
   * ownership contract it was configured for (ae-test #207). An
   * undeclared mode can never be matched to a qualified route — there
   * is no implicit fallback to the attached route — so `session()`
   * refuses before launch instead of guessing.
   */
  readonly #receiverOwnershipRefusal: string | undefined;
  #pendingClaim: PendingRecoveryClaimId | undefined;
  /**
   * Set when a launch rejected with the host started or unproven (issue
   * #192): the route stays refused for this fixture's lifetime even after
   * the claim is settled, because nothing has reconciled what may be
   * running. Cleared never — reconciliation is an operator act on the
   * marker store, not a fixture retry.
   */
  #launchUnreconciled = false;

  constructor(info: TestInfo, options: DelegatedFixtureOptions) {
    this.#info = info;
    this.#options = options;
    this.#routeGate = options.routeGate ?? RouteGate.bundled();
    const receiverRoute =
      options.transport !== undefined &&
      options.transport.kind === RECEIVER_TRANSPORT_KIND
        ? receiverRouteFor(options.transport)
        : undefined;
    this.#routeId =
      options.transport === undefined
        ? ROUTE_RUNNER_REAL_HOST
        : options.transport.kind === FAKE_TRANSPORT_KIND
          ? ROUTE_RUNNER_FAKE_HOST
          : (receiverRoute?.routeId ?? `transport:${options.transport.kind}`);
    this.#receiverOwnershipRefusal = receiverRoute?.refusal;
    mkdirSync(info.outputDir, { recursive: true });
  }

  get testInfo(): TestInfo {
    return this.#info;
  }

  /**
   * Whether this test's context handles currently refuse work. The runner
   * revokes them the moment it stops attributing work to the test — when the
   * body settles, and when its budget or the run's abort cuts the wait short.
   */
  get revoked(): boolean {
    return this.#revoked;
  }

  /**
   * Ends this test's context. Idempotent; safe to call on every exit path.
   *
   * Revocation cannot cancel what the body already dispatched — an in-flight
   * operation still races teardown inside ae-a8n — it only guarantees that no
   * *new* operation, attachment, or snapshot write leaves through the handles
   * the test was given. Detached asynchronous work the body spawned is outside
   * this guarantee entirely: JavaScript offers no way to take it back.
   */
  revoke(): void {
    this.#revoked = true;
  }

  #assertActive(): void {
    if (this.#revoked) {
      throw new TestContextRevokedError();
    }
  }

  get fixture(): Fixture {
    return {
      project: (name) => this.project(name),
      projectsDir: this.#options.projectsDir ?? resolve(process.cwd(), "fixtures"),
      attach: (name, contents) => this.attach(name, contents),
    };
  }

  /**
   * Launches the session, or returns the one already open for this test.
   *
   * Refuses to run against an After Effects this run did not start: a test
   * opens projects and edits them, and an already-running AE may be someone's
   * working session. The session is ended without touching that AE. The one
   * exception is the in-AE receiver route, whose designed ownership kind is
   * "attached" — it binds to a running AE through a per-session channel and
   * never owns or quits the process (issue #207).
   */
  async session(): Promise<AfterEffects> {
    if (this.#session === undefined) {
      // Debug-route admission (issue #173): the route is decided by the
      // transport before anything launches. An unqualified, unknown or
      // unlisted route — including any transport kind this runner does not
      // recognize — is refused here, distinct from a test failure.
      // A receiver transport that cannot declare its ownership contract
      // has no qualified route at all — refuse before admission or
      // launch rather than guessing attached (ae-test #207).
      if (this.#receiverOwnershipRefusal !== undefined) {
        throw new RouteAdmissionError(
          this.#routeId,
          this.#receiverOwnershipRefusal,
        );
      }
      this.#routeGate.admit(this.#routeId);
      if (this.#launchUnreconciled) {
        throw new RouteAdmissionError(
          this.#routeId,
          "a previous launch ended with the host started or unproven; " +
            "the route stays refused until the pending-recovery marker is reconciled",
        );
      }
      // Cross-run ownership is claimed BEFORE launch and held until the
      // run's need for recovery is determined: released on clean
      // reconciliation, kept through deferred recovery, never erased by
      // failure or abnormal exit (issue #192). Only a caller holding the
      // EXTERNAL_ADMISSION capability — minted after an external
      // admission actually completed and carried through runSuite's
      // internal channel — skips the claim; everyone else fails closed
      // when the store cannot accept or verify ownership.
      if (
        this.#options.pendingRecoveryDelegation !== EXTERNAL_ADMISSION &&
        this.#pendingClaim === undefined
      ) {
        const acquired = acquireRouteClaim(
          {
            routeId: this.#routeId,
            testId: this.#info.id,
            pid: process.pid,
            outputDir: this.#info.outputDir,
          },
          // Verified re-admission (issue #216): only the owned receiver
          // route supplies this — it is the one route whose claims carry
          // owned-process evidence a later generation can re-verify.
          // Every other route keeps the documented operator reconcile.
          this.#routeId === ROUTE_RUNNER_RECEIVER_OWNED
            ? {
                reconcileHeld: (held) =>
                  heldClaimOwnedGenerationGone(held.record),
              }
            : {},
        );
        if ("reason" in acquired) {
          throw new RouteAdmissionError(this.#routeId, acquired.reason);
        }
        this.#pendingClaim = acquired.claim;
      }
      // A launch that rejects PROVABLY before any host exists releases
      // this generation's claim: there is nothing to recover, and the
      // next launch re-proves ownership itself — the same recovery
      // contract the runner's circuit breaker already relies on
      // (issue #150). A rejection that leaves the host started or
      // unproven keeps the hold AND bars this fixture from launching
      // again: an AE may exist that nobody has reconciled (issue #192).
      // A launch that RESOLVES and then fails (foreign-host refusal,
      // teardown failure) keeps the hold the same way.
      let session: AfterEffects;
      try {
        session = await AfterEffects.launch({
          sessionRoot: this.#info.outputDir,
          ...(this.#options.transport === undefined
            ? {}
            : { transport: this.#options.transport }),
          ...(this.#options.hostScript === undefined
            ? {}
            : { hostScript: this.#options.hostScript }),
          ...(this.#options.installDir === undefined
            ? {}
            : { installDir: this.#options.installDir }),
          ...(this.#options.hostEnv === undefined
            ? {}
            : { hostEnv: this.#options.hostEnv }),
          ...(this.#options.authorization === undefined
            ? {}
            : { authorization: this.#options.authorization }),
          ...(this.#options.timeoutMs === undefined
            ? {}
            : { timeoutMs: this.#options.timeoutMs }),
        });
      } catch (error) {
        if (
          launchRejectionMayHaveStartedHost(error, this.launchRejectionEvidence())
        ) {
          this.#launchUnreconciled = true;
        } else {
          this.releasePendingRecovery();
        }
        throw error;
      }
      const ownership = session.ownership();
      // The in-AE receiver route never owns a process: "attached" is its
      // designed ownership kind (the route record declares it), and
      // teardown proves closure through the transport verdict instead of
      // `quit`. "unknown" still refuses — unproven ownership is never
      // admitted on any route (issue #207).
      const receiverAttached =
        this.#routeId === ROUTE_RUNNER_RECEIVER && ownership.kind === "attached";
      if (ownership.kind !== "owned" && !receiverAttached) {
        // close() only quits a host the session owns, so on "unknown" the AE
        // may still be running afterwards — capture what it reported so the
        // refusal can say whether a leftover is likely.
        let close: { quit?: boolean; reason?: string; error?: string } | undefined;
        try {
          const result = await session.close();
          close = {
            quit: result.quit,
            ...(result.reason === undefined ? {} : { reason: result.reason }),
          };
        } catch (error) {
          close = { error: error instanceof Error ? error.message : String(error) };
        }
        throw new HostNotOwnedError(ownership.kind, ownership.evidence, close);
      }
      this.#session = session;
      this.#annotateOwnedClaimEvidence();
    }
    return this.#session;
  }

  /**
   * Records the owned processes this session proved onto its route claim
   * (issue #216). Only the owned receiver route qualifies: its transport
   * reports the dedicated After Effects pid and its watchdog, and a later
   * generation can re-verify them dead through `pidProvenGone` — the same
   * OS probe teardown's owned-residual check uses. Without this evidence
   * a claim that outlives its owner can never be auto-reconciled and
   * stays the documented operator hold. Best-effort: a probe that cannot
   * answer simply records less, never blocks the launch.
   */
  #annotateOwnedClaimEvidence(): void {
    if (this.#routeId !== ROUTE_RUNNER_RECEIVER_OWNED || this.#pendingClaim === undefined) {
      return;
    }
    const transport = this.#options.transport;
    if (transport === undefined || transport.kind !== RECEIVER_TRANSPORT_KIND) {
      return;
    }
    const probe = transport as unknown as {
      ownedProcess?: () => {
        readonly pid?: unknown;
        readonly startedAt?: unknown;
        readonly identity?: unknown;
        readonly executable?: unknown;
        readonly jobName?: unknown;
        readonly jobBirthFileTime?: unknown;
      } | null;
      ownedWatchdog?: () => { readonly pid?: unknown } | null;
      boundInstance?: () => unknown;
      attestation?: () => {
        readonly receiverPlugin?: {
          readonly pluginVersion?: unknown;
          readonly buildSha256?: unknown;
        } | null;
      };
    };
    const owned = safeProbe(() => probe.ownedProcess?.());
    const watchdog = safeProbe(() => probe.ownedWatchdog?.());
    const ownedPid = pidOf(owned?.pid);
    const watchdogPid = pidOf(watchdog?.pid);
    const ownedPids = [...new Set([ownedPid, watchdogPid].filter((p): p is number => p !== null))];
    if (ownedPids.length === 0) {
      return;
    }
    const bound = safeProbe(() => probe.boundInstance?.());
    const plugin = safeProbe(() => probe.attestation?.()?.receiverPlugin ?? null);
    const evidence: ClaimOwnedEvidence = {
      ownedPids,
      ownedProcess:
        owned === null || owned === undefined || ownedPid === null
          ? null
          : {
              pid: ownedPid,
              startedAt: typeof owned.startedAt === "number" ? owned.startedAt : 0,
              ...(typeof owned.identity === "string" ? { identity: owned.identity } : {}),
              executable: typeof owned.executable === "string" ? owned.executable : "",
              ...(typeof owned.jobName === "string" ? { jobName: owned.jobName } : {}),
              ...(typeof owned.jobBirthFileTime === "string"
                ? { jobBirthFileTime: owned.jobBirthFileTime }
                : {}),
            },
      watchdogPid,
      boundInstance: typeof bound === "string" && bound.length > 0 ? bound : null,
      pluginVersion: typeof plugin?.pluginVersion === "string" ? plugin.pluginVersion : null,
      pluginBuildSha256:
        typeof plugin?.buildSha256 === "string" ? plugin.buildSha256 : null,
      recordedAtMs: monotonicNowMs(),
    };
    annotateRouteClaim(this.#pendingClaim, evidence);
  }

  /**
   * Evidence for classifying a launch rejection (issue #192): the
   * injected transport's own `pendingLaunch()` answer and its kind,
   * observed after the rejection settled. Internal to recovery — the
   * deferred tracker reads the same evidence so both paths apply one
   * judgement. Absent transport or a failed probe yields `undefined`,
   * which proves nothing and keeps the claim.
   */
  launchRejectionEvidence(): LaunchRejectionEvidence {
    const transport = this.#options.transport;
    let pendingLaunch: unknown;
    if (transport?.pendingLaunch !== undefined) {
      try {
        pendingLaunch = transport.pendingLaunch();
      } catch {
        pendingLaunch = undefined;
      }
    }
    return {
      pendingLaunch,
      transportKind: transport?.kind ?? "script-invocation",
    };
  }

  /**
   * The route-ownership claim this fixture holds, if `session()` acquired
   * one. The runner reads it to hand the claim to deferred recovery, or
   * to release it once the run's need for recovery is determined.
   */
  get pendingRecoveryClaim(): PendingRecoveryClaimId | undefined {
    return this.#pendingClaim;
  }

  /**
   * Releases THIS fixture's claim — called only when the run verified
   * nothing remains to recover. Never touches another generation's
   * marker; failure to remove leaves the hold in place (fail-closed).
   */
  releasePendingRecovery(): void {
    releasePendingRecovery(this.#pendingClaim);
    this.#pendingClaim = undefined;
  }

  /**
   * Records this generation's terminal claim outcome without releasing
   * the route — `unreconciled`/`quarantined` keep the marker refusing
   * admission until an operator verifies closure and removes it. Used
   * when the run ends with the recovery need determined but unmet
   * (issue #192).
   */
  settlePendingRecovery(
    outcome: "unreconciled" | "quarantined",
  ): void {
    settleClaimOutcome(this.#pendingClaim, outcome);
    this.#pendingClaim = undefined;
  }

  /**
   * The session `session()` resolved, even when the run was interrupted
   * while the launch was in flight and the runner never received the
   * handle. `undefined` until launch resolves and again after `teardown()`.
   * The runner reads this so an interrupted launch still reports the
   * session that actually ran — facts and artifacts are evidence about
   * what happened, not about which variable held the handle.
   */
  launchedSession(): AfterEffects | undefined {
    return this.#session;
  }

  /** The debug route this fixture's sessions launch on. */
  get routeId(): string {
    return this.#routeId;
  }

  /**
   * Marks this fixture's route quarantined when a launch outlived the
   * recovery deadline: the outcome is unknown, so the run must not admit
   * another launch on the same gate.
   */
  markLaunchUnresolved(): void {
    this.#routeGate.recordClosure(this.#routeId, "unknown");
  }

  /**
   * Attempts to close the session even after a failure.
   *
   * Only the in-process fake route discards edits. A real session refuses
   * unsaved changes, and a quit acknowledgement does not prove closure.
   * A failure is returned rather than thrown: it must not replace the reason a
   * test failed, and it must not be lost when the test passed either — an AE
   * that did not quit is the next test's problem.
   */
  async teardown(timeoutMs?: number): Promise<CleanupOutcome | undefined> {
    const session = this.#session;
    this.#session = undefined;
    if (session === undefined) {
      return undefined;
    }
    let residual: "zero" | "present" | "unknown" | "not-applicable" = "unknown";
    try {
      // Receiver-route closure is proven by the upstream verdict, not by
      // `quit` (issue #207): capture quarantine/binding state BEFORE
      // close, because disconnect() clears it, and give a quarantined
      // transport a bounded requalify attempt inside this teardown's
      // budget. This runs on the deferred-recovery path too — both call
      // sites share fixture.teardown().
      const recovery = await this.#receiverRecoveryVerdict(timeoutMs);
      const closeOptions = {
        unsavedChanges: this.#routeId === ROUTE_RUNNER_FAKE_HOST ? "discard" : "refuse",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      } as const;
      const result = await session.close(closeOptions);
      // `quit: true` is the session's own report. Only the gate knows
      // whether this route owns an OS process whose closure still needs
      // independent verification — see RouteGate.closureResidual.
      // The receiver verdict gains the transport's durable post-close
      // closure read (ae-a8n #740): an in-flight or unresolved job is
      // "unknown", never the false-zero `quarantine() === null` gave.
      const closure = this.#receiverClosureKind();
      const ownedResidual = await this.#receiverOwnedResidual(
        recovery,
        timeoutMs,
      );
      const verdict =
        recovery === undefined
          ? undefined
          : {
              ...recovery,
              ...(closure === undefined ? {} : { closure }),
              ...(recovery.ownedPids === undefined
                ? {}
                : { ownedResidual }),
            };
      residual = this.#routeGate.closureResidual(this.#routeId, result.quit, verdict);
      // The receiver route attaches to a host it does not own, so
      // `quit: false` is the expected report there — the verdict, not
      // the quit flag, decides closure (issue #207).
      if (!result.quit && this.#routeId !== ROUTE_RUNNER_RECEIVER) {
        return {
          status: "failed",
          name: "HostLeftRunning",
          message: `After Effects was not quit: ${result.reason ?? "no reason given"}`,
        };
      }
      if (residual === "unknown" || residual === "present") {
        return {
          status: "failed",
          name: "ClosureUnverified",
          message: `quit acknowledged but independent closure is ${residual}; route held`,
        };
      }
      // Verified closure is the run's recovery need determined absent:
      // release this generation's claim whether the caller is the
      // runner or a direct fixture user — but only while the claim is
      // still an active-run hold. A claim already handed to deferred
      // recovery belongs to the tracker's terminal decision (issue
      // #192).
      releaseActivePendingRecovery(this.#pendingClaim);
      this.#pendingClaim = undefined;
      return { status: "ok", quit: true };
    } catch (error) {
      residual = "unknown";
      return {
        status: "failed",
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      // Residual or unverifiable closure quarantines the run's gate: an
      // unknown outcome never self-heals into re-admission.
      this.#routeGate.recordClosure(this.#routeId, residual);
    }
  }

  /**
   * Builds the upstream recovery verdict for the in-AE receiver route
   * (issue #207), or `undefined` for every other transport. Duck-typed on
   * purpose: the pinned ae-a8n may predate the receiver transport, and a
   * transport that cannot expose quarantine/binding/requalify state
   * produces no verdict — closure then stays "unknown" and fail-closed.
   *
   * A quarantined transport gets one bounded `requalify()` attempt inside
   * the teardown budget: proven recovery (late result, terminal record,
   * or receiver-generation loss) is what lets closure reach "zero".
   * Anything else — refusal, timeout, a thrown probe — leaves the
   * quarantine visible to the gate as "unknown".
   */
  async #receiverRecoveryVerdict(
    timeoutMs: number | undefined,
  ): Promise<ReceiverClosureVerdict | undefined> {
    const transport = this.#options.transport;
    if (transport === undefined || transport.kind !== RECEIVER_TRANSPORT_KIND) {
      return undefined;
    }
    const probe = transport as unknown as {
      quarantine?: () => { readonly id: string; readonly reason: string } | null;
      requalify?: (timeoutMs?: number) => Promise<boolean>;
      boundInstance?: () => string | null;
      ownedProcess?: () => { readonly pid?: unknown } | null;
      ownedWatchdog?: () => { readonly pid?: unknown } | null;
    };
    if (
      typeof probe.quarantine !== "function" ||
      typeof probe.requalify !== "function" ||
      typeof probe.boundInstance !== "function"
    ) {
      return undefined;
    }
    // Owned-route OS resources (#730/#207): capture the pids the
    // transport claims to own BEFORE close — after disconnect the
    // transport clears them, so this is the only chance to name them.
    // Absent APIs (ae-a8n predating #742/#748) yield no field and the
    // gate applies its legacy reading.
    let ownedPids: number[] | undefined;
    if (
      typeof probe.ownedProcess === "function" ||
      typeof probe.ownedWatchdog === "function"
    ) {
      const pids = new Set<number>();
      try {
        const owned = probe.ownedProcess?.();
        const watchdog = probe.ownedWatchdog?.();
        for (const pid of [owned?.pid, watchdog?.pid]) {
          if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
            pids.add(pid);
          }
        }
      } catch {
        // A throwing probe is "unknown", handled below via ownedPids.
      }
      ownedPids = [...pids];
    }
    try {
      const quarantine = probe.quarantine();
      let requalified: boolean | null = null;
      if (quarantine !== null) {
        const budget = Math.min(timeoutMs ?? 30_000, 30_000);
        requalified = await probe.requalify(budget).then(
          (value) => value,
          () => false,
        );
      }
      return {
        transportKind: RECEIVER_TRANSPORT_KIND,
        instance: probe.boundInstance(),
        quarantine,
        requalified,
        ...(ownedPids === undefined ? {} : { ownedPids }),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Post-close liveness check for the owned pids the verdict captured
   * (#730/#207): a clean ledger says nothing about the spawned AE
   * process or its watchdog. Every pid must be proven dead — the OS
   * `kill(pid, 0)` probe, not the transport's own report. The watchdog
   * exits on its own schedule after close, so the check gets a bounded
   * poll inside the teardown budget. Any pid still alive is "present";
   * a probe that cannot answer is "unknown".
   */
  async #receiverOwnedResidual(
    verdict: ReceiverClosureVerdict | undefined,
    timeoutMs: number | undefined,
  ): Promise<"gone" | "present" | "unknown"> {
    const pids = verdict?.ownedPids;
    if (pids === undefined || pids.length === 0) return "gone";
    // The watchdog only exits after it observes the owned AE gone on its
    // own poll cycle, so the bound must outlast a graceful AE shutdown
    // plus one watchdog period — 5s proved marginal on uuu-win (a
    // just-finished wedged job slowed the quit past it). The loop still
    // returns early the moment every pid verifies dead.
    const deadline = Date.now() + Math.min(timeoutMs ?? 30_000, 30_000);
    const alive = new Set(pids);
    while (alive.size > 0) {
      for (const pid of [...alive]) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            alive.delete(pid);
          } else {
            return "unknown";
          }
        }
      }
      if (alive.size === 0 || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return alive.size === 0 ? "gone" : "present";
  }

  /**
   * The transport's durable post-close closure verdict (ae-a8n #740),
   * read after `session.close()` so it reflects the ledger, not the
   * pre-close snapshot. `undefined` only when the transport predates
   * the API — the gate then falls back to the legacy quarantine read.
   * A present-but-unreadable verdict reports `"unreadable"`, which the
   * gate treats as "unknown" rather than silently falling back.
   */
  #receiverClosureKind(): string | undefined {
    const transport = this.#options.transport;
    if (transport === undefined || transport.kind !== RECEIVER_TRANSPORT_KIND) {
      return undefined;
    }
    const probe = transport as unknown as {
      closureVerdict?: () => { readonly kind?: unknown };
    };
    if (typeof probe.closureVerdict !== "function") {
      return undefined;
    }
    try {
      const verdict = probe.closureVerdict();
      return typeof verdict?.kind === "string" ? verdict.kind : "unreadable";
    } catch {
      return "unreadable";
    }
  }

  /**
   * What this test ran against, for `report.json`.
   *
   * Every read is guarded: a fact that cannot be measured is `null` (or an
   * empty list), never an exception that would replace the test's own result.
   * `uid` is this process's, so inside an isolated session it names the
   * session's account; `asid` is read from that account's GUI domain.
   */
  sessionFacts(session: AfterEffects | undefined): SessionFacts {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    let ae: SessionFacts["ae"] = null;
    if (session !== undefined) {
      try {
        const info = session.info();
        ae = { version: info.version, ...(info.build === undefined ? {} : { build: info.build }) };
      } catch {
        ae = null;
      }
    }
    const receiver = this.#receiverFacts(session);
    return {
      launched: session !== undefined,
      uid,
      asid: readAuditSessionId(uid),
      ae,
      extensions: declaredExtensions(session),
      fixtures: [...this.#fixtures],
      transport: this.#transportKind(),
      ...(receiver === undefined ? {} : { receiver }),
    };
  }

  /**
   * Receiver-route provenance facts for `report.json` and conformance
   * (ae-test #216). Read while the session is still bound — `boundInstance`
   * and the quarantine state are cleared by `disconnect()`, so this is the
   * only point the target generation can be named. Every probe is guarded:
   * a transport that cannot answer records nulls, and `provenance` stays
   * "unknown" — the self-declared `kind` string alone never promotes.
   */
  #receiverFacts(
    session: AfterEffects | undefined,
  ): SessionFacts["receiver"] {
    const transport = this.#options.transport;
    if (
      session === undefined ||
      transport === undefined ||
      transport.kind !== RECEIVER_TRANSPORT_KIND
    ) {
      return undefined;
    }
    const probe = transport as unknown as {
      ownershipMode?: () => unknown;
      boundInstance?: () => unknown;
      attestation?: () => {
        readonly platform?: { readonly os?: unknown; readonly arch?: unknown } | null;
        readonly executionMode?: unknown;
        readonly sessionUid?: unknown;
        readonly receiverPlugin?: {
          readonly pluginVersion?: unknown;
          readonly buildSha256?: unknown;
        } | null;
      };
      ownedProcess?: () => { readonly pid?: unknown } | null;
      ownedWatchdog?: () => { readonly pid?: unknown } | null;
    };
    const ownershipMode = safeProbe(() => probe.ownershipMode?.());
    const mode =
      ownershipMode === "attached" || ownershipMode === "owned"
        ? ownershipMode
        : null;
    const bound = safeProbe(() => probe.boundInstance?.());
    const targetInstance =
      typeof bound === "string" && bound.length > 0 ? bound : null;
    const attestation = safeProbe(() => probe.attestation?.()) ?? {};
    const attestedPlatform = attestation.platform ?? null;
    const platform =
      typeof attestedPlatform?.os === "string" &&
      typeof attestedPlatform?.arch === "string"
        ? { os: attestedPlatform.os, arch: attestedPlatform.arch }
        : null;
    const plugin = attestation.receiverPlugin ?? null;
    const pluginVersion =
      typeof plugin?.pluginVersion === "string" && plugin.pluginVersion.length > 0
        ? plugin.pluginVersion
        : null;
    const pluginBuildSha256 =
      typeof plugin?.buildSha256 === "string" &&
      SHA256_RE.test(plugin.buildSha256)
        ? plugin.buildSha256
        : null;
    const owned = safeProbe(() => probe.ownedProcess?.());
    const watchdog = safeProbe(() => probe.ownedWatchdog?.());
    const ownedPid = pidOf(owned?.pid);
    const watchdogPid = pidOf(watchdog?.pid);
    const executionMode =
      typeof attestation.executionMode === "string"
        ? attestation.executionMode
        : null;
    const sessionUid =
      typeof attestation.sessionUid === "number" ? attestation.sessionUid : null;
    const { provenance, detail } = judgeReceiverProvenance({
      routeId: this.#routeId,
      ownershipMode: mode,
      targetInstance,
      platform,
      pluginVersion,
      pluginBuildSha256,
      ownedPid,
      executionMode,
    });
    return {
      provenance,
      provenanceDetail: detail,
      ownershipMode: mode,
      targetInstance,
      platform,
      pluginVersion,
      pluginBuildSha256,
      ownedPid: mode === "owned" ? ownedPid : null,
      watchdogPid: mode === "owned" ? watchdogPid : null,
      executionMode,
      sessionUid,
    };
  }

  /**
   * The kind of transport the session ran on. No injected transport means
   * ae-a8n's built-in script transport — the real After Effects process —
   * so the implied kind is "script-invocation". An injected transport
   * reports its own `kind`; one that cannot say records null, which is
   * unproven, never real.
   */
  #transportKind(): string | null {
    const injected = this.#options.transport;
    if (injected === undefined) {
      return REAL_TRANSPORT_KIND;
    }
    return typeof injected.kind === "string" && injected.kind.length > 0
      ? injected.kind
      : null;
  }

  /**
   * Resolves a project fixture by name and asserts it exists.
   *
   * A missing fixture is a setup error, not a test failure — surfacing it as
   * "composition not found" would send the reader after the wrong problem.
   * The bytes are hashed here, once, so the run records exactly what the test
   * opened even if the file changes afterwards.
   */
  project(name: string): string {
    this.#assertActive();
    const dir = this.#options.projectsDir ?? resolve(process.cwd(), "fixtures");
    const path = resolve(dir, name);
    try {
      statSync(path);
    } catch {
      throw new Error(
        `project fixture not found: ${path}\n` +
          `Available in ${dir}: ${listOrNone(readdirSync(dir))}`,
      );
    }
    this.#recordFixture(name, path);
    return path;
  }

  #recordFixture(name: string, path: string): void {
    if (this.#fixtures.some((fixture) => fixture.path === path)) {
      return;
    }
    let sha256: string | null = null;
    try {
      sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    } catch {
      // Named in the report as unreadable rather than dropped: the test still
      // used the path, and a digest nobody could take is worth recording.
    }
    this.#fixtures.push({ name, path, sha256 });
  }

  attach(name: string, contents: string | Uint8Array): Promise<Artifact> {
    this.#assertActive();
    const path = join(this.#info.outputDir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    const artifact: Artifact = {
      name,
      path,
      bytes: statSync(path).size,
      kind: "attachment",
    };
    this.#attachments.push(artifact);
    return Promise.resolve(artifact);
  }

  /**
   * Persists one independent-readback verdict as a `readback` artifact and
   * keeps it for the test result. Runner bookkeeping, not test work: it
   * does not assert the context is live, because a verdict computed while
   * the body was still running is exactly the evidence a timed-out test
   * needs afterwards.
   */
  recordReadback(record: ReadbackRecord): void {
    const name = `readbacks/readback-${String(++this.#readbackSeq).padStart(3, "0")}.json`;
    const path = join(this.#info.outputDir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    const artifact: Artifact = {
      name,
      path,
      bytes: statSync(path).size,
      kind: "readback",
    };
    this.#attachments.push(artifact);
    this.#readbacks.push(record.verdict);
  }

  /** Verdicts recorded so far, in the order the operations completed. */
  readbackVerdicts(): readonly CompCreationVerdict[] {
    return this.#readbacks;
  }

  /**
   * Collects everything a test produced into the results directory: the
   * ae-a8n trace plus every rendered frame.
   */
  collectArtifacts(session: AfterEffects | undefined): Artifact[] {
    const artifacts: Artifact[] = [...this.#attachments];

    const traceSource = join(this.#info.outputDir, "trace.jsonl");
    try {
      const bytes = statSync(traceSource).size;
      artifacts.push({ name: "trace.jsonl", path: traceSource, bytes, kind: "trace" });
    } catch {
      // No session ran; nothing to collect.
    }

    if (session !== undefined) {
      for (const frame of collectRenders(session.artifactsDir, this.#info.outputDir)) {
        artifacts.push(frame);
      }
      for (const capture of collectPanelCaptures(session.artifactsDir, this.#info.outputDir)) {
        artifacts.push(capture);
      }
      // Evidence-index artifacts (#157): screen stills, recordings and
      // render refs the index already accounts for, projected with their
      // consumer kind so Channel S can never be mistaken for a render.
      // Paths already collected (render outputs, panel captures) are
      // skipped — the index references the same files, it does not copy.
      const seen = new Set(artifacts.map((artifact) => resolve(artifact.path)));
      // Hosts without the evidence surface (older ae-a8n, fakes) have no
      // index to project — absence is honest, not an error.
      const evidenceApi = (
        session as { evidence?: { consumerArtifacts(): readonly {
          name: string; path: string; bytes: number | null;
          kind: Artifact["kind"]; absolutePath?: string;
        }[] } }
      ).evidence;
      for (const entry of evidenceApi?.consumerArtifacts() ?? []) {
        if (entry.absolutePath === undefined) {
          continue;
        }
        const absolute = resolve(entry.absolutePath);
        if (seen.has(absolute)) {
          continue;
        }
        seen.add(absolute);
        let bytes = 0;
        try {
          bytes = statSync(absolute).size;
        } catch {
          continue; // recorded but unreadable — the index still cites it
        }
        artifacts.push({
          name: `evidence/${entry.name}`,
          path: absolute,
          bytes,
          kind: entry.kind,
        });
      }
    }
    return artifacts;
  }
}

function listOrNone(entries: readonly string[]): string {
  return entries.length === 0 ? "(none)" : entries.join(", ");
}

/** A transport probe that must never throw into the caller; null on failure. */
function safeProbe<T>(probe: () => T): T | null {
  try {
    return probe();
  } catch {
    return null;
  }
}

/** A positive integer pid from an untyped probe answer, or null. */
function pidOf(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

type ReceiverProvenanceInput = {
  readonly routeId: string;
  readonly ownershipMode: "attached" | "owned" | null;
  readonly targetInstance: string | null;
  readonly platform: { readonly os: string; readonly arch: string } | null;
  readonly pluginVersion: string | null;
  readonly pluginBuildSha256: string | null;
  readonly ownedPid: number | null;
  readonly executionMode: string | null;
};

/**
 * The provenance verdict for an in-AE receiver session (ae-test #216).
 * "real" requires the transport's own attestation to be complete and
 * consistent — a declared ownership mode matching the qualified route, a
 * bound receiver instance, a host platform that is this machine, a
 * plug-in build identity in the manifest-bound digest format, local
 * execution mode, and an owned pid on the owned route. The transport's
 * self-declared `kind` string contributes nothing: a forged or
 * unattested receiver records "unknown" with the first failed check as
 * the detail, and conformance never promotes it.
 */
function judgeReceiverProvenance(input: ReceiverProvenanceInput): {
  readonly provenance: "real" | "unknown";
  readonly detail: string | null;
} {
  const unknown = (detail: string) => ({ provenance: "unknown" as const, detail });
  if (input.ownershipMode === null) {
    return unknown("the receiver transport did not declare an ownership mode");
  }
  if (
    (input.routeId === ROUTE_RUNNER_RECEIVER_OWNED && input.ownershipMode !== "owned") ||
    (input.routeId === ROUTE_RUNNER_RECEIVER && input.ownershipMode !== "attached")
  ) {
    return unknown(
      `ownership mode "${input.ownershipMode}" does not match route "${input.routeId}"`,
    );
  }
  if (input.targetInstance === null) {
    return unknown("no receiver instance was bound");
  }
  if (
    input.platform === null ||
    input.platform.os !== process.platform ||
    input.platform.arch !== process.arch
  ) {
    return unknown("the attested host platform does not match this machine");
  }
  if (input.pluginVersion === null) {
    return unknown("the plug-in did not report a version");
  }
  if (input.pluginBuildSha256 === null) {
    return unknown("the plug-in did not attest an executable digest");
  }
  if (input.executionMode !== "local") {
    return unknown("the transport did not attest local execution");
  }
  if (input.routeId === ROUTE_RUNNER_RECEIVER_OWNED && input.ownedPid === null) {
    return unknown("the owned route attested no owned process");
  }
  return { provenance: "real", detail: null };
}

/**
 * The audit session id of the GUI session that owns `uid`, or null.
 *
 * `launchctl print gui/<uid>` is the only unprivileged source on macOS; the
 * call is read-only and given a short budget, because this fact is recorded,
 * not fought for. Anywhere else — or for an account with no GUI session — the
 * answer is null, which is what the field documents.
 */
function readAuditSessionId(uid: number | null): number | null {
  if (process.platform !== "darwin" || uid === null) {
    return null;
  }
  try {
    const output = execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const match = /^\s*asid = (\d+)\s*$/m.exec(output);
    return match?.[1] === undefined ? null : Number(match[1]);
  } catch {
    return null;
  }
}

/** Static host methods the session's host script declared; [] when it has none. */
function declaredExtensions(session: AfterEffects | undefined): readonly string[] {
  if (session === undefined) {
    return [];
  }
  try {
    return session.extensionMethods();
  } catch {
    return [];
  }
}

/**
 * Renders are already written under the test's output directory by ae-a8n, so
 * this finds them rather than copying them — one copy, no divergence.
 */
function collectRenders(root: string, base: string): Artifact[] {
  const found: Artifact[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        // `panels/` holds GUI captures (`ae.panel().capture()`), not AE
        // renders — a different evidence channel that must not be
        // reported under the "render" kind (#152).
        if (dir === root && entry.name === "panels") {
          continue;
        }
        walk(path);
      } else if (entry.name.toLowerCase().endsWith(".png")) {
        try {
          found.push({
            name: relativeArtifactName(path, base),
            path,
            bytes: statSync(path).size,
            kind: "render",
          });
        } catch {
          // The file vanished between listing and stat — skip it rather
          // than failing the whole collection (and the teardown after it).
        }
      }
    }
  };
  walk(root);
  return found;
}

function relativeArtifactName(path: string, base: string): string {
  return path.startsWith(base) ? path.slice(base.length + 1) : basename(path);
}

/**
 * GUI captures (`ae.panel().capture()`) land under `<artifactsDir>/panels/`
 * — a different evidence channel from renders, reported as attachments so
 * the report never labels a screenshot an AE render (#152).
 */
function collectPanelCaptures(root: string, base: string): Artifact[] {
  const panelsDir = join(root, "panels");
  const found: Artifact[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.name.toLowerCase().endsWith(".png")) {
        try {
          found.push({
            name: relativeArtifactName(path, base),
            path,
            bytes: statSync(path).size,
            kind: "attachment",
          });
        } catch {
          // Same vanish-between-list-and-stat tolerance as collectRenders.
        }
      }
    }
  };
  walk(panelsDir);
  return found;
}
