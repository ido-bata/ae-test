/**
 * `@ido-bata/ae-test` — Playwright-like automated testing for After Effects.
 *
 * ```ts
 * import { test } from "@ido-bata/ae-test";
 *
 * test("plugin renders correctly", async ({ ae, fixture, expectFrame }) => {
 *   const project = await ae.openProject(fixture.project("fixture.aep"));
 *   const comp = await project.comp("Main");
 *   const layer = await comp.layer("Solid 1");
 *   // Match names, not display names: display names are localised.
 *   const effect = await layer.effects.apply("ADBE Gaussian Blur 2");
 *   await effect.parameter("ADBE Gaussian Blur 2-0001").set(50);
 *
 *   const frame = await comp.renderFrame(0);
 *   await expectFrame(frame).toMatchSnapshot("main-frame-0");
 * });
 * ```
 *
 * After Effects operations come from `ae-a8n`. This package re-implements none
 * of them; it provides the test experience around them.
 */

export { test, skip, registeredTests, clearRegistry, setDeclaringFile, DEFAULT_TIMEOUT_MS } from "./registry.js";
export type { TestOptions } from "./registry.js";

export {
  AsyncExpectation,
  AssertionError,
  expect,
  expectFrame,
  toMatchObject,
} from "./expectations/expect.js";
export { SnapshotStore } from "./reporting/snapshot.js";
export type { SnapshotStoreOptions } from "./reporting/snapshot.js";
export { PanelExpectation } from "./expectations/panel-expect.js";
export { InputExpectation } from "./expectations/input-expect.js";
export type { InputExpectationTarget } from "./expectations/input-expect.js";
export { TimelineExpectation } from "./expectations/timeline-expect.js";
export type { TimelineExpectationTarget } from "./expectations/timeline-expect.js";
export type {
  PanelCaptureProvenance,
  PanelExpectationOptions,
  PanelExpectationTarget,
} from "./expectations/panel-expect.js";
export { EvidenceContext, EvidenceError } from "./reporting/evidence.js";
export { WorkspaceExpectation } from "./expectations/workspace-expect.js";
export type { WorkspaceExpectationTarget } from "./expectations/workspace-expect.js";
export type { EvidenceChannel } from "./reporting/evidence.js";
export type { ImageComparisonOptions, ImageDifference } from "./reporting/image.js";

export {
  buildConformanceReport,
  envBlockReason,
  evaluateCompatibility,
  hostProvenance,
  loadCapabilityCatalog,
  writeConformanceReport,
  ConformanceError,
  CAPABILITY_CATALOG_SCHEMA,
  CONFORMANCE_RECORD_VERSION,
  CONFORMANCE_REPORT_SCHEMA,
} from "./capability/conformance.js";
export type {
  CapabilityCatalogIndex,
  CompatibilityEnv,
  CompatibilityVerdict,
  ConformanceArtifactHash,
  ConformanceBinaryHash,
  ConformanceCatalogSummary,
  ConformanceClassification,
  ConformanceDiagnostic,
  ConformanceDiagnosticCode,
  ConformanceHost,
  ConformanceMatrixCell,
  ConformanceRecord,
  ConformanceReport,
  ConformanceResult,
  ConformanceRunOptions,
  ConformanceVerification,
  HostProvenance,
} from "./capability/conformance.js";

export {
  CONFIG_FILE_NAME,
  DEFAULT_SPEC_PATTERNS,
  ConfigError,
  discoverSpecs,
  findConfigFile,
  loadConfigFile,
} from "./config.js";
export type { AeTestCircuitBreakerConfig, AeTestConfig, AeTestHost, LoadedConfig } from "./config.js";

export {
  DEFAULT_CIRCUIT_BREAKER_LIMITS,
  circuitBreakerLimitsFromConfig,
  createSuiteCircuitBreaker,
  defaultFactsForFault,
} from "./circuit-breaker.js";
export type {
  BudgetSnapshot,
  CircuitBreakerLimits,
  ContinuationDecision,
  ContinuationReasonCode,
  ContinuationVerdict,
  EnvDamageFacts,
  EnvDamageInput,
  EnvFault,
  SuiteCircuitBreaker,
} from "./circuit-breaker.js";

export { HostNotOwnedError, TestContextRevokedError, TestFixture } from "./fixture.js";
export { handleWorkerProbe, runSyntheticProbe, type ProbeAuthority, type SyntheticProbeRequest } from "./admission/synthetic-probe.js";
export type { FixtureOptions } from "./fixture.js";

export {
  run,
  loadTestFiles,
  countByStatus,
  hasFailures,
  monotonicNowMs,
  DEFAULT_RESULTS_DIR,
  DEFAULT_BASELINE_DIR,
} from "./runner.js";
export type { RunDeadline, RunOptions } from "./runner.js";

export {
  formatRun,
  formatResultLine,
  formatFailure,
  formatSummary,
  exitCodeFor,
} from "./reporting/report.js";

export { FAKE_TRANSPORT_KIND, REAL_TRANSPORT_KIND } from "./types.js";

export {
  RECEIVER_TRANSPORT_KIND,
  RouteAdmissionError,
  RouteGate,
  ROUTE_EXAMPLE_REAL_HOST,
  ROUTE_RUNNER_FAKE_HOST,
  ROUTE_RUNNER_REAL_HOST,
  ROUTE_RUNNER_RECEIVER,
  ROUTE_RUNNER_RECEIVER_OWNED,
} from "./admission/route-gate.js";
export type { ReceiverClosureVerdict, RouteResidual } from "./admission/route-gate.js";
export { admitRoute, loadRouteRecord, parseRouteRecord } from "./admission/routes.js";
export type { ExecutionRoute, RouteAdmission, RouteQualification, RouteRecord } from "./admission/routes.js";

export type {
  Artifact,
  CompCreationVerdict,
  ConformanceExpectation,
  CreateCompReadback,
  FailureRecovery,
  Fixture,
  FixtureDigest,
  IndependentReadbackSource,
  ReadbackContext,
  ReadbackRecord,
  ReadbackSnapshot,
  ReadbackSourceFactory,
  RenderedFrame,
  RunSummary,
  SessionFacts,
  TestContext,
  TestDeclaration,
  TestFailure,
  TestFn,
  TestInfo,
  TestResult,
  TestStatus,
} from "./types.js";

export { AE_TEST_VERSION } from "./version.js";
