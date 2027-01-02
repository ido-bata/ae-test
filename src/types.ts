/**
 * Types the test author sees.
 *
 * `TestContext` is deliberately shaped like a Playwright fixture object: one
 * argument, destructured at the call site, no global state to import.
 */

import type {
  AfterEffects,
  Comp,
  CompInfo,
  CreateCompOptions,
  Project,
  RenderedFrame,
  TraceEvent,
} from "@ido-bata/ae-a8n";

import type { BudgetSnapshot, ContinuationDecision } from "./circuit-breaker.js";
import type { AsyncExpectation, Expectation, RenderedFrameExpectation } from "./expectations/expect.js";
import type { PanelExpectation, PanelExpectationTarget } from "./expectations/panel-expect.js";
import type { InputExpectation, InputExpectationTarget } from "./expectations/input-expect.js";
import type { EvidenceContext } from "./reporting/evidence.js";
import type { TimelineExpectation, TimelineExpectationTarget } from "./expectations/timeline-expect.js";
import type { WorkspaceExpectation, WorkspaceExpectationTarget } from "./expectations/workspace-expect.js";

/**
 * Transport kinds ae-a8n reports through the capability handshake. Only the
 * built-in script transport is a real After Effects process; the in-process
 * fake is fake evidence. Single source for the literals every consumer
 * compares against — a rename upstream must fail here, not drift silently.
 */
export const REAL_TRANSPORT_KIND = "script-invocation";
export const FAKE_TRANSPORT_KIND = "fake-in-process";

/**
 * "blocked": the test was not run, because an earlier test left After
 * Effects in a state nobody can vouch for, or the run was interrupted
 * first. Not a pass, and not a failure of this test's own code.
 * "interrupted": the run was interrupted (SIGINT/SIGTERM or an aborted
 * signal) while this test was in flight; it is neither a pass nor the
 * test's own failure.
 */
export type TestStatus =
  | "passed"
  | "failed"
  | "timed-out"
  | "interrupted"
  | "skipped"
  | "blocked";

/**
 * What a conformance test claims to prove. `pass` is the ordinary case; the
 * others let a spec prove a refusal or an unsupported path without the run
 * reporting it as an ordinary pass.
 */
export type ConformanceExpectation = "pass" | "unsupported" | "refused" | "unknown";

/** How the session was torn down, separately from how the test body went. */
export type CleanupOutcome =
  | { readonly status: "ok"; readonly quit: boolean }
  | { readonly status: "failed"; readonly name: string; readonly message: string };

/**
 * What the runner can prove about an interrupted or deadline-bound execution.
 * `delivery` is the certainty of the interrupted operation reaching its
 * target; `state` is whether the runner recovered ownership before reporting;
 * `reentry` is whether a later test in the same run may launch.
 */
export type FailureRecovery = {
  readonly delivery: "not-sent" | "unknown" | "confirmed";
  readonly state: "recovered" | "unrecovered" | "not-required";
  readonly reentry: "blocked" | "permitted";
  /**
   * `true` when recovery is still running under the run's deferred tracker
   * after this result was returned (issue #189): `state` is the value at
   * return time, and the final outcome lands in the test's `recovery.json`.
   */
  readonly pending?: boolean;
};

export type Artifact = {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  /** How the artifact ended up in the results directory. */
  readonly kind: "render" | "trace" | "attachment" | "diff" | "readback";
};

export type TestInfo = {
  readonly id: string;
  readonly title: string;
  /** File the test was declared in, relative to the project root. */
  readonly file: string;
  /** Per-test output directory. Everything a test produces lands here. */
  readonly outputDir: string;
};

export type Fixture = {
  /** Absolute path to a project fixture, by name. */
  project(name: string): string;
  /** Directory holding project fixtures. */
  readonly projectsDir: string;
  /** Write a file into this test's output directory and get an artifact back. */
  attach(name: string, contents: string | Uint8Array): Promise<Artifact>;
};

/**
 * Target state an `IndependentReadbackSource` acquired on its own. `epoch`
 * is the generation the observation belongs to; `null` means the source
 * cannot say, which can never produce a "confirmed" verdict — a snapshot
 * that cannot be tied to the operation's generation might be stale.
 * `comps` is ae-a8n's `CompInfo` shape: the fields a `project.createComp`
 * reconciliation needs, acquired without the operation's send path.
 */
export type ReadbackSnapshot = {
  readonly epoch: string | null;
  readonly comps: readonly CompInfo[];
};

/**
 * A source of host target state that does not share the operation's send
 * path. Re-reading through the same bridge (`transport.invoke` → host
 * script → result file) is not independent evidence; a source that only
 * echoes what the operation itself reported proves nothing. When no source
 * is configured the verdict is "unproven", never "confirmed".
 */
export type IndependentReadbackSource = {
  /** Stable identifier recorded with every verdict. */
  readonly kind: string;
  /**
   * Acquire the current target state, or `undefined` when it cannot be
   * acquired right now. A throwing source is treated as unavailable.
   */
  snapshot(): Promise<ReadbackSnapshot | undefined>;
};

/**
 * Builds the run's readback source once the session exists. A factory is
 * how a source reaches the host it must observe independently of the
 * operation's send path — e.g. closing over the injected transport's own
 * application model rather than `session.call`.
 */
export type ReadbackSourceFactory = (session: AfterEffects) => IndependentReadbackSource;

/**
 * The runner's judgment of one `project.createComp` against independent
 * before/after observations. `verdict` is the delivery certainty of the
 * mutation itself — it never upgrades the operation's own result: an
 * operation that timed out stays timed-out (UNKNOWN) even when the
 * readback proves the comp landed, and nothing is ever re-sent.
 *
 * - `confirmed`: exactly one comp with the expected name and properties
 *   exists after the operation, did not exist before, and every snapshot
 *   and the operation trace event share one generation.
 * - `refuted`: the independent state proves the intended mutation is not
 *   there — the comp is absent, its properties differ, or a same-named
 *   comp already existed (the observed comp cannot be this operation's).
 * - `unproven`: the evidence needed for either answer is missing or
 *   ambiguous — no source, no snapshot, an unverifiable or changed
 *   generation, an untraced operation, or duplicate same-named comps.
 */
export type CompCreationVerdict = {
  readonly verdict: "confirmed" | "refuted" | "unproven";
  /** Stable machine-readable reason, e.g. `comp-created`, `duplicates`. */
  readonly reason: string;
  /** What the operation itself reported: ok, error, or untraced. */
  readonly operation: "ok" | "error" | "untraced";
  /** Bridge request id of the traced operation, when one was recorded. */
  readonly requestId: string | null;
  /** Generation the verdict was judged in, when it could be established. */
  readonly epoch: string | null;
  readonly beforeCount: number;
  readonly afterCount: number;
  /** Comps named as the target after the operation. */
  readonly matched: number;
  /** Same-named comps beyond the first — ambiguity, never success. */
  readonly duplicates: number;
};

/** What `readback.createComp` returns: the operation's outcome, verbatim. */
export type CreateCompReadback = {
  readonly operation:
    | { readonly status: "ok"; readonly comp: Comp }
    | {
        readonly status: "error";
        readonly name: string;
        readonly message: string;
      };
  readonly verdict: CompCreationVerdict;
};

/**
 * The evidence payload written as a `readback` artifact: the verdict plus
 * what it was judged against — the configured source, the requested
 * options, and the operation's own outcome (a timeout stays a timeout;
 * the verdict never rewrites it).
 */
export type ReadbackRecord = {
  readonly verdict: CompCreationVerdict;
  /** `IndependentReadbackSource.kind`, or null when none was configured. */
  readonly source: string | null;
  readonly expected: CreateCompOptions;
  readonly operation:
    | { readonly status: "ok" }
    | { readonly status: "error"; readonly name: string; readonly message: string };
};

/**
 * Independent readback helpers bound to this test's session. Every call
 * acquires target state through the run's configured
 * `IndependentReadbackSource` — never through the operation's own send
 * path — and records the verdict as a `readback` artifact.
 */
export type ReadbackContext = {
  /**
   * `project.createComp` with independent verification: snapshots the
   * target before and after the real call, correlates the operation's
   * trace event (request id, epoch), and judges the before/after diff.
   * The operation's own outcome is returned verbatim — a timeout stays a
   * timeout — and the verdict is evidence about delivery, not a resend.
   */
  createComp(project: Project, options: CreateCompOptions): Promise<CreateCompReadback>;
};

export type TestContext = {
  /** A live After Effects session, launched and torn down per test. */
  readonly ae: AfterEffects;
  readonly fixture: Fixture;
  readonly testInfo: TestInfo;
  /**
   * Frame assertions, bound to this test's snapshot namespace. Passed in
   * rather than imported so a test file has no ambient state to configure.
   */
  expectFrame(frame: RenderedFrame): RenderedFrameExpectation;
  /**
   * Panel assertions, bound to this test's GUI snapshot namespace
   * (`<envKey>/gui/`, separate from render baselines). Pass the handle
   * from `ae.panel(locator)`; capture provenance is recorded as
   * attachments so a compared screenshot is always inspectable.
   */
  expectPanel(panel: PanelExpectationTarget): PanelExpectation;
  /**
   * Input assertions (#154): pass the handle from `ae.input(locator)`.
   * Observe-class queries pass through; audit records get verdict and
   * OS-IME-evidence assertions that keep DOM/CDP value assignment from
   * passing as real input.
   */
  expectInput(input: InputExpectationTarget): InputExpectation;
  /**
   * Evidence-index integration (#157): the consumer side of the
   * `ae-a8n.gui-evidence/v1` document — consumer-ref echo, recording
   * lifecycle, same-run joins and the render-evidence channel guard.
   */
  readonly evidence: EvidenceContext;
  /**
   * Workspace assertions (#155): pass the handle from
   * `ae.workspace()`. Observe-class reads pass through; switch/arrange/
   * restore proofs are asserted on the recorded evidence — menu
   * checkmark, panel frames, read-only XML — never on XML mutation.
   */
  expectWorkspace(workspace: WorkspaceExpectationTarget): WorkspaceExpectation;
  /**
   * Timeline/editing assertions (#156): pass the handle from
   * `ae.timeline(locator)`. Ops are gated mutate-gui acts returning
   * `TimelineOpRecord`s; verdict/tolerance/selection assertions judge
   * the recorded oracle, never a DOM-side shortcut.
   */
  expectTimeline(timeline: TimelineExpectationTarget): TimelineExpectation;
  /**
   * Independent readback (#183): verifies a mutation against target state
   * acquired outside the operation's send path. The operation's own
   * outcome is preserved verbatim; the verdict is delivery evidence.
   */
  readonly readback: ReadbackContext;
  /**
   * Assertions, provided per test like every other fixture. Taking it from the
   * context rather than importing it keeps a spec free of module-level state,
   * which is what lets two runs in one process stay independent.
   */
  expect<T>(actual: Promise<T>): AsyncExpectation<T>;
  expect<T>(actual: T): Expectation<T>;
};

export type TestFn = (context: TestContext) => Promise<void>;

export type TestDeclaration = {
  readonly id: string;
  readonly title: string;
  readonly file: string;
  readonly fn: TestFn;
  /** Undefined means "use the run's budget"; the runner resolves it. */
  readonly timeoutMs: number | undefined;
  /** Resolved lazily so `test.skip` and focus filters work. */
  readonly skip: boolean;
  /** Capability IDs this test is evidence for, in ae-devtools catalog grammar. */
  readonly capabilities: readonly string[];
  /** Conformance claim this test is allowed to make. */
  readonly conformance?: ConformanceExpectation;
};

export type TestResultExtras = {
  /** Teardown outcome; absent when no session was opened. */
  readonly cleanup?: CleanupOutcome;
  /** Why a "blocked" test was not run. */
  readonly blockedReason?: string;
  /**
   * The suite circuit breaker's continuation decision, recorded independently
   * of the test's own result: on the result whose environment damage triggered
   * the assessment, and on every test blocked by the halt that decision (or
   * an earlier one) caused. Absent on ordinary results.
   */
  readonly continuation?: ContinuationDecision;
  /**
   * Per-phase wall times on the monotonic clock (issue #201): session
   * launch, the bounded body wait, the post-timeout settle drain, and the
   * teardown wait. Each is absent when its phase never ran; `durationMs`
   * on the result remains the whole-test total.
   */
  readonly timing?: {
    readonly launchMs?: number;
    readonly bodyMs?: number;
    /** Same-machine monotonic marks, not durations or wall-clock timestamps. */
    readonly bodySettledAtMs?: number;
    readonly reclaimedAtMs?: number;
    readonly drainMs?: number;
    readonly teardownMs?: number;
  };
};

/** A project fixture this test resolved, and the bytes it had when it did. */
export type FixtureDigest = {
  readonly name: string;
  readonly path: string;
  /** SHA-256 of the file, or null when it could not be read. */
  readonly sha256: string | null;
};

/**
 * What the test actually ran against, recorded per test.
 *
 * `uid` is the uid of the process that ran the test body — inside an isolated
 * session that is the session's own account, so the record says which account
 * saw these results. `asid` is the audit session id of that account's GUI
 * session (`launchctl print gui/<uid>`); null when it could not be read, which
 * is also the answer on any platform other than macOS.
 */
export type SessionFacts = {
  /**
   * Whether a host session actually started. Facts are recorded even when
   * the launch itself failed — `launched: false` with `ae: null` is the
   * honest shape, and consumers must not read fact presence as a session.
   */
  readonly launched: boolean;
  readonly uid: number | null;
  readonly asid: number | null;
  /** The host's own report about itself, from the launch probe. */
  readonly ae: { readonly version: string; readonly build?: string } | null;
  /** Static host methods this project's host script declared. */
  readonly extensions: readonly string[];
  readonly fixtures: readonly FixtureDigest[];
  /**
   * The kind of transport the session ran on: the injected transport's own
   * `kind` (`fake-in-process` is ae-a8n's fake host, `script-invocation` the
   * built-in real-AE transport), or "script-invocation" when no transport
   * was injected. Absent or null means provenance could not be proven —
   * never treat it as real.
   */
  readonly transport?: string | null;
  /**
   * In-AE receiver provenance facts (ae-test #216), captured while the
   * session was still bound — teardown clears the transport's
   * bound-instance state, so this is the only record of which receiver
   * generation and plug-in build the session actually talked to. Present
   * only on the `in-ae-receiver` route; every field is the transport's own
   * attestation or null when it cannot say. `provenance` is the fixture's
   * verdict — "real" only when the attestation is complete and
   * consistent; the transport's self-declared `kind` alone never
   * promotes. Absent means no receiver attestation was recorded, which
   * conformance treats as unproven, never real.
   */
  readonly receiver?: {
    readonly provenance: "real" | "unknown";
    /** Why provenance stayed unknown; null when `provenance` is "real". */
    readonly provenanceDetail: string | null;
    /** The ownership contract the transport declared pre-launch. */
    readonly ownershipMode: "attached" | "owned" | null;
    /** The receiver instance the session bound to (heartbeat `instance`). */
    readonly targetInstance: string | null;
    /** Host os/arch the transport attested, in process vocabulary. */
    readonly platform: {
      readonly os: string;
      readonly arch: string;
    } | null;
    /** The plug-in version its heartbeat reported. */
    readonly pluginVersion: string | null;
    /**
     * SHA-256 of the loaded plug-in executable the heartbeat self-computed
     * — the same digest the artifact manifest binds when
     * `pluginArtifact` was configured (ae-a8n #729).
     */
    readonly pluginBuildSha256: string | null;
    /** The dedicated After Effects pid on the owned route; null attached. */
    readonly ownedPid: number | null;
    /** The orphan-reclaim watchdog pid on the owned route, when armed. */
    readonly watchdogPid: number | null;
    readonly executionMode: string | null;
    readonly sessionUid: number | null;
  };
};

export type TestFailure = {
  readonly name: string;
  readonly message: string;
  /** Stack when one is available. */
  readonly stack?: string;
  /** Operations immediately before the failure, from the ae-a8n trace. */
  readonly lastOperations: readonly string[];
  /** Where it failed: loading the spec, starting the session, the test body, or teardown. */
  readonly phase?: "load" | "launch" | "body" | "cleanup";
  /**
   * Set when the test body had not settled by the time teardown began —
   * the runner waited a bounded drain first, and the body may still be
   * issuing operations against a session that is being closed. The
   * operations are never re-sent; this flag is the evidence that the
   * test's own code outlived its budget.
   */
  readonly bodyStillRunning?: boolean;
  /**
   * Set when the session was refused because this run did not start its host:
   * "attached" when an After Effects was already running, "unknown" when
   * ownership could not be decided. The distinction is the reader's, so it is
   * structured rather than left inside the message.
   */
  readonly ownership?: {
    readonly kind: "attached" | "unknown";
    readonly evidence: string;
    /**
     * What the refusal-time close reported, when it answered. On "unknown"
     * ownership `quit: false` means an After Effects may still be running.
     */
    readonly quit?: boolean;
    readonly quitReason?: string;
    /** Set when the refusal-time close itself threw; quit/quitReason are then absent. */
    readonly closeError?: string;
  };
  /**
   * Set when the launch was refused by debug-route admission (issue #173):
   * the route was unqualified, unknown, missing or the run was quarantined.
   * Nothing was launched — this is not a test failure and not a skip.
   */
  readonly admission?: {
    readonly route: string;
    readonly reason: string;
  };
  /**
   * Set when the run's caller deadline or abort signal cut the test short.
   * The stage is `phase`; this records delivery certainty, whether ownership
   * was recovered, and whether re-entry is allowed.
   */
  readonly recovery?: FailureRecovery;
};

export type TestResult = {
  readonly id: string;
  readonly title: string;
  readonly file: string;
  readonly status: TestStatus;
  readonly durationMs: number;
  readonly failure?: TestFailure;
  readonly artifacts: readonly Artifact[];
  /** Absent when no session was opened. */
  readonly session?: SessionFacts;
  /** Capability IDs this result is evidence for. */
  readonly capabilities: readonly string[];
  /** Conformance claim this test was allowed to make. */
  readonly conformance?: ConformanceExpectation;
  /**
   * Independent readback verdicts this test produced (#183), in order.
   * Absent when the test ran no verified operation — or when no
   * `IndependentReadbackSource` was configured, in which case verdicts
   * are "unproven" rather than missing.
   */
  readonly readbacks?: readonly CompCreationVerdict[];
} & TestResultExtras;

export type RunSummary = {
  /** Schema version of this report shape; see docs/api.md. */
  readonly schema: "ae-test.report/v1";
  readonly results: readonly TestResult[];
  readonly durationMs: number;
  readonly resultsDir: string;
  readonly reportPath: string;
  /**
   * True on reports written before the run finished — the runner rewrites
   * `report.json` after every test so a crash still leaves evidence, and a
   * file carrying this flag is a partial record, not a final one.
   */
  readonly partial?: boolean;
  /** Present when the run was asked for conformance evidence. */
  readonly conformancePath?: string;
  /** `conformance.json`'s own ok flag, when conformance evidence was written. */
  readonly conformanceOk?: boolean;
  /** True when filters (or empty spec files) selected zero tests to run. */
  readonly noTestsSelected?: boolean;
  /**
   * The absolute monotonic deadlines the run was given, echoed back so a
   * reader (including a CLI parent on the same host — `process.hrtime` shares
   * one epoch across processes) can compare recorded times against them.
   * Absent when the run had no deadline.
   */
  readonly deadline?: RunDeadline;
  /**
   * Monotonic timestamp (`monotonicNowMs()`) taken when the run finished
   * composing its final summary — immediately before the last `report.json`
   * write. Deferred-recovery records quote the later receipt stamp as
   * `returnedAtMs`; this field is the run's own finish time.
   */
  readonly finishedAtMs?: number;
  /**
   * Monotonic timestamp (`monotonicNowMs()`) stamped on the returned summary
   * immediately before `run()` resolves — the instant the typed result
   * becomes receivable to the caller. Compare it against
   * `deadline.callerDeadlineMs` to verify receipt inside the caller's own
   * deadline; it precedes any caller-side scheduling delay.
   */
  readonly returnedAtMs?: number;
  /**
   * Suite circuit-breaker budget state at the end of the run (Issue #149):
   * consecutive damage, total recoveries, recovery time and the limits in
   * force. Present on every run — a clean suite reports zeroes, which is
   * itself the evidence that no recovery budget was consumed.
   */
  readonly circuitBreaker?: BudgetSnapshot;
};

/**
 * Absolute monotonic deadlines for one run, in milliseconds from an arbitrary
 * epoch (`process.hrtime.bigint()`). `timeoutMs` remains the per-test body
 * operation budget; this object bounds the caller-visible wait, the stop
 * drain, and ownership recovery without resetting an inherited budget.
 */
export type RunDeadline = {
  /** Stop normal launch/body waits at this absolute monotonic time. */
  readonly callerDeadlineMs: number;
  /** Latest time an interrupted or timed-out body may still settle. */
  readonly stopDeadlineMs: number;
  /** Latest time launch settlement, teardown, and reporting may take. */
  readonly recoveryDeadlineMs: number;
};

export type { RenderedFrame, TraceEvent };
