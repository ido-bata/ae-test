/**
 * Types the test author sees.
 *
 * `TestContext` is deliberately shaped like a Playwright fixture object: one
 * argument, destructured at the call site, no global state to import.
 */

import type { AfterEffects, RenderedFrame, TraceEvent } from "@ido-bata/ae-a8n";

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
};

export type Artifact = {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  /** How the artifact ended up in the results directory. */
  readonly kind: "render" | "trace" | "attachment" | "diff";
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
   * Suite circuit-breaker budget state at the end of the run (Issue #149):
   * consecutive damage, total recoveries, recovery time and the limits in
   * force. Present on every run — a clean suite reports zeroes, which is
   * itself the evidence that no recovery budget was consumed.
   */
  readonly circuitBreaker?: BudgetSnapshot;
};

export type { RenderedFrame, TraceEvent };
