/**
 * Suite circuit breaker and recovery-continuation decision model
 * (Issue #149, parent #143, upstream program ae-a8n#337 US-A5).
 *
 * One After Effects anomaly during a test must not stop unrelated later
 * tests, but an environment that keeps breaking must be left within a
 * bounded time. This module is the pure decision surface for that policy:
 * it consumes already-collected facts and returns `continue` / `blocked` /
 * `abort` with a machine-readable reason. It opens no sessions, runs no
 * recovery and reads no GUI — wiring into runner/fixture/context-guard/
 * report is Issue #150, fault-injection coverage is #151.
 *
 * Honesty rules baked into the contract:
 *
 *   - `blocked` is a first-class verdict. When evidence cannot prove a
 *     judgement, the answer is `blocked`, never a guessed `continue`.
 *   - An ordinary assertion failure is NOT environment damage: it resets
 *     the consecutive counter through `noteCleanTestCompletion` and never
 *     consumes recovery budget.
 *   - Suite-lifetime budgets (total recoveries, total recovery time) are
 *     never reset by a clean test; only the consecutive counter is.
 */

import type { AeTestConfig } from "./config.js";

/**
 * The fault vocabulary mirrors ae-a8n's anomaly classification (#342). The
 * raw classifier is not part of ae-a8n's public exports in 0.7.0, so this
 * union is the consumer-side contract: #150 derives it from supervision
 * reports, error diagnostics and trace evidence. Keep the members aligned
 * with upstream; do not add ae-test-local kinds.
 */
export type EnvironmentFault =
  | "known-safe-modal"
  | "expected-modal"
  | "human-required-modal"
  | "unpressable-dialog"
  | "unknown-modal"
  | "process-gone"
  | "host-unresponsive"
  | "comms-lost"
  | "host-busy"
  | "cep-anomaly"
  | "unknown";

/**
 * The facts the decision table reads. Every field is a proven fact, never
 * an inference: a consumer that cannot prove a field must pass `false` (or
 * `evidenceComplete: false` when the judgement itself lacks evidence).
 */
export type EnvironmentDamageFacts = {
  /** The damage is proven to originate from this run's environment/test. */
  readonly attributed: boolean;
  /**
   * The damaged scope can be isolated — a fresh session/fixture leaves
   * later tests unaffected.
   */
  readonly isolatable: boolean;
  /**
   * Recovery holds the authorization it needs: consent/permission is
   * already granted or the operation does not require it.
   */
  readonly authorized: boolean;
  /**
   * A deterministic retry is meaningful: the failed request's outcome is
   * not in a state where resending is forbidden (ae-a8n UNKNOWN semantics).
   */
  readonly retryMeaningful: boolean;
  /** The test fixture can be restored to a clean state. */
  readonly fixtureRestorable: boolean;
  /** A human must decide or act before automation may proceed. */
  readonly needsHuman: boolean;
  /**
   * The evidence needed for this judgement is complete. `false` yields
   * `blocked`/`evidence-unavailable` before any other rule is read.
   */
  readonly evidenceComplete: boolean;
};

export type ContinuationVerdict = "continue" | "blocked" | "abort";

export type ContinuationReasonCode =
  /** Within all budgets and no fatal fact: recovery may proceed. */
  | "within-limits"
  /** The damage cannot be proven to belong to this run's environment. */
  | "unattributed-damage"
  /** The damaged scope cannot be isolated from later tests. */
  | "unisolatable-damage"
  /** Recovery lacks required consent/permission. */
  | "authorization-missing"
  /** Resending/retrying the same operation is provably meaningless. */
  | "retry-pointless"
  /** The fixture cannot be restored, so later tests would inherit damage. */
  | "fixture-unrecoverable"
  /** A human decision or action is required first. */
  | "needs-human"
  /** The judgement lacks sufficient evidence; nothing was guessed. */
  | "evidence-unavailable"
  /** Consecutive environment damage reached the suite limit. */
  | "consecutive-damage-limit"
  /** Total recovery attempts reached the suite limit. */
  | "total-recovery-limit"
  /** The suite recovery-time budget is exhausted. */
  | "recovery-time-budget-exhausted"
  /** The tightest remaining scope deadline cannot fit another recovery. */
  | "deadline-exceeded";

export type EnvironmentDamageInput = {
  readonly fault: EnvironmentFault;
  readonly facts: EnvironmentDamageFacts;
  /**
   * The tightest remaining deadline across the operation/session/test
   * scopes involved, in milliseconds, when the caller can compute it.
   * #150 derives it from ae-a8n deadlines; absent means "not evaluated".
   */
  readonly remainingDeadlineMs?: number;
};

/** Suite-lifetime budget counters, for report recording (#150). */
export type BudgetSnapshot = {
  readonly consecutiveEnvironmentDamage: number;
  readonly totalRecoveries: number;
  readonly totalRecoveryMs: number;
  readonly limits: CircuitBreakerLimits;
};

export type ContinuationDecision = {
  readonly verdict: ContinuationVerdict;
  readonly reason: ContinuationReasonCode;
  /** Human-readable explanation; the contract fields are verdict/reason. */
  readonly detail: string;
  readonly fault: EnvironmentFault;
  /** Budget state after this event was accounted. */
  readonly budget: BudgetSnapshot;
};

/**
 * Suite-level limits. Defaults are initial candidates pending the #151
 * fault-injection measurements; see docs/circuit-breaker.md.
 */
export type CircuitBreakerLimits = {
  /**
   * Consecutive environment-damage events tolerated WITH continuation.
   * The event that reaches this count aborts the suite — with the default
   * of 3, at most 2 consecutive recoveries run before the breaker opens.
   */
  readonly maxConsecutiveEnvironmentDamage: number;
  /** Total recovery attempts allowed per suite run. */
  readonly maxTotalRecoveries: number;
  /** Total wall-clock time allowed across all recovery attempts. */
  readonly totalRecoveryTimeBudgetMs: number;
  /**
   * Minimum residual deadline (ms) the tightest operation/session/test
   * scope must still have for another recovery to be justified.
   */
  readonly minRemainingDeadlineMs: number;
};

export const DEFAULT_CIRCUIT_BREAKER_LIMITS: CircuitBreakerLimits = {
  maxConsecutiveEnvironmentDamage: 3,
  maxTotalRecoveries: 8,
  totalRecoveryTimeBudgetMs: 900_000,
  minRemainingDeadlineMs: 60_000,
};

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, received ${value}`);
  }
}

function assertLimits(limits: CircuitBreakerLimits): CircuitBreakerLimits {
  assertPositiveInteger(limits.maxConsecutiveEnvironmentDamage, "maxConsecutiveEnvironmentDamage");
  assertPositiveInteger(limits.maxTotalRecoveries, "maxTotalRecoveries");
  if (!Number.isFinite(limits.totalRecoveryTimeBudgetMs) || limits.totalRecoveryTimeBudgetMs <= 0) {
    throw new RangeError(
      `totalRecoveryTimeBudgetMs must be a positive number, received ${limits.totalRecoveryTimeBudgetMs}`,
    );
  }
  if (!Number.isFinite(limits.minRemainingDeadlineMs) || limits.minRemainingDeadlineMs < 0) {
    throw new RangeError(
      `minRemainingDeadlineMs must be a non-negative number, received ${limits.minRemainingDeadlineMs}`,
    );
  }
  return limits;
}

/**
 * Conservative default facts per fault class. These are starting points,
 * not evidence: #150 overrides individual fields with facts proven from
 * supervision reports, error diagnostics and trace data. Where upstream
 * cannot prove a fact, the default is the safe (`false`) answer.
 */
export function defaultFactsForFault(fault: EnvironmentFault): EnvironmentDamageFacts {
  switch (fault) {
    case "known-safe-modal":
    case "expected-modal":
      // Measured/registered windows automation may resolve; the damage is
      // attributed, scoped to the session, and retry is meaningful.
      return {
        attributed: true,
        isolatable: true,
        authorized: true,
        retryMeaningful: true,
        fixtureRestorable: true,
        needsHuman: false,
        evidenceComplete: true,
      };
    case "human-required-modal":
    case "unpressable-dialog":
      // Measured classes that belong to a human decision; never pressed.
      return {
        attributed: true,
        isolatable: true,
        authorized: true,
        retryMeaningful: true,
        fixtureRestorable: true,
        needsHuman: true,
        evidenceComplete: true,
      };
    case "unknown-modal":
      // An unmeasured blocking window is quarantined upstream: attribution
      // cannot be proven, so the suite-level answer is abort — and a human
      // is needed to classify what is actually on screen.
      return {
        attributed: false,
        isolatable: true,
        authorized: false,
        retryMeaningful: false,
        fixtureRestorable: false,
        needsHuman: true,
        evidenceComplete: true,
      };
    case "process-gone":
    case "host-unresponsive":
    case "comms-lost":
    case "host-busy":
      // Host-level states the transport proved; a fresh session rebuilds
      // the environment. Authorization is assumed until #150 proves the
      // rebuild path needs a grant it does not have.
      return {
        attributed: true,
        isolatable: true,
        authorized: true,
        retryMeaningful: true,
        fixtureRestorable: true,
        needsHuman: false,
        evidenceComplete: true,
      };
    case "cep-anomaly":
      // Reported from diagnostics evidence, never guessed: treat as
      // attributed environment damage that a recovery attempt may clear.
      return {
        attributed: true,
        isolatable: true,
        authorized: true,
        retryMeaningful: true,
        fixtureRestorable: true,
        needsHuman: false,
        evidenceComplete: true,
      };
    case "unknown":
      // The honest remainder: nothing can be proven, so nothing is guessed.
      return {
        attributed: false,
        isolatable: false,
        authorized: false,
        retryMeaningful: false,
        fixtureRestorable: false,
        needsHuman: false,
        evidenceComplete: false,
      };
  }
}

export type SuiteCircuitBreaker = {
  /**
   * Records a completed test that caused NO environment damage — a pass
   * or an ordinary assertion failure. Resets the consecutive counter;
   * suite-lifetime budgets are untouched.
   */
  noteCleanTestCompletion(): void;
  /**
   * Records an environment-damage event and returns the continuation
   * decision. The consecutive counter always advances (the damage
   * happened); total recoveries advance only on `continue`, because that
   * verdict commits the suite to one recovery attempt.
   */
  assessEnvironmentDamage(input: EnvironmentDamageInput): ContinuationDecision;
  /**
   * Accounts elapsed wall-clock time for a recovery attempt that ran
   * after a `continue` verdict. Returns the updated budget snapshot.
   */
  recordRecovery(durationMs: number): BudgetSnapshot;
  /** Current budget counters, for report recording. */
  snapshot(): BudgetSnapshot;
};

/**
 * Merges `config.circuitBreaker` over the defaults. Config-file values are
 * already validated by loadConfigFile; programmatic callers get the same
 * RangeError checks as createSuiteCircuitBreaker.
 */
export function circuitBreakerLimitsFromConfig(
  config?: AeTestConfig,
): CircuitBreakerLimits {
  return assertLimits({
    ...DEFAULT_CIRCUIT_BREAKER_LIMITS,
    ...config?.circuitBreaker,
  });
}

/**
 * Creates the suite-level circuit breaker. `limits` overrides
 * DEFAULT_CIRCUIT_BREAKER_LIMITS per field; invalid values throw
 * RangeError — a misconfigured breaker fails loudly at setup, never
 * silently mid-suite.
 */
export function createSuiteCircuitBreaker(
  limits?: Partial<CircuitBreakerLimits>,
): SuiteCircuitBreaker {
  const resolved = assertLimits({ ...DEFAULT_CIRCUIT_BREAKER_LIMITS, ...limits });
  let consecutiveEnvironmentDamage = 0;
  let totalRecoveries = 0;
  let totalRecoveryMs = 0;

  const snapshot = (): BudgetSnapshot => ({
    consecutiveEnvironmentDamage,
    totalRecoveries,
    totalRecoveryMs,
    limits: resolved,
  });

  const decide = (
    verdict: ContinuationVerdict,
    reason: ContinuationReasonCode,
    detail: string,
    fault: EnvironmentFault,
  ): ContinuationDecision => ({
    verdict,
    reason,
    detail,
    fault,
    budget: snapshot(),
  });

  return {
    noteCleanTestCompletion() {
      consecutiveEnvironmentDamage = 0;
    },

    assessEnvironmentDamage(input) {
      consecutiveEnvironmentDamage += 1;
      const { facts } = input;

      // Evidence gate first: no proven facts, no judgement.
      if (!facts.evidenceComplete) {
        return decide(
          "blocked",
          "evidence-unavailable",
          `environment damage (${input.fault}) cannot be judged: the evidence needed for the continuation decision is incomplete`,
          input.fault,
        );
      }

      // Fatal facts, fixed priority order — each maps to a 即離脱 row of
      // the decision table. Order is the documentation of precedence.
      if (!facts.attributed) {
        return decide(
          "abort",
          "unattributed-damage",
          `environment damage (${input.fault}) cannot be attributed to this run's environment; continuing risks contaminating unrelated tests`,
          input.fault,
        );
      }
      if (!facts.isolatable) {
        return decide(
          "abort",
          "unisolatable-damage",
          `environment damage (${input.fault}) cannot be isolated; later tests would inherit the damaged state`,
          input.fault,
        );
      }
      if (!facts.authorized) {
        return decide(
          "abort",
          "authorization-missing",
          `environment damage (${input.fault}) needs authorization the suite does not hold; automation must not proceed`,
          input.fault,
        );
      }
      if (!facts.retryMeaningful) {
        return decide(
          "abort",
          "retry-pointless",
          `environment damage (${input.fault}) leaves the failed request in a state where a deterministic retry is meaningless`,
          input.fault,
        );
      }
      if (!facts.fixtureRestorable) {
        return decide(
          "abort",
          "fixture-unrecoverable",
          `environment damage (${input.fault}) cannot be undone by fixture restore; later tests would inherit the damage`,
          input.fault,
        );
      }
      if (facts.needsHuman) {
        return decide(
          "blocked",
          "needs-human",
          `environment damage (${input.fault}) requires a human decision or action before automation may proceed`,
          input.fault,
        );
      }

      // Budget gates, fixed priority order.
      if (consecutiveEnvironmentDamage >= resolved.maxConsecutiveEnvironmentDamage) {
        return decide(
          "abort",
          "consecutive-damage-limit",
          `${consecutiveEnvironmentDamage} consecutive environment-damage events reached the suite limit of ${resolved.maxConsecutiveEnvironmentDamage}`,
          input.fault,
        );
      }
      if (totalRecoveries >= resolved.maxTotalRecoveries) {
        return decide(
          "abort",
          "total-recovery-limit",
          `${totalRecoveries} recovery attempts reached the suite limit of ${resolved.maxTotalRecoveries}`,
          input.fault,
        );
      }
      if (totalRecoveryMs >= resolved.totalRecoveryTimeBudgetMs) {
        return decide(
          "abort",
          "recovery-time-budget-exhausted",
          `recovery consumed ${totalRecoveryMs}ms of the ${resolved.totalRecoveryTimeBudgetMs}ms suite budget`,
          input.fault,
        );
      }
      if (
        input.remainingDeadlineMs !== undefined &&
        input.remainingDeadlineMs < resolved.minRemainingDeadlineMs
      ) {
        return decide(
          "abort",
          "deadline-exceeded",
          `tightest remaining scope deadline ${input.remainingDeadlineMs}ms is below the ${resolved.minRemainingDeadlineMs}ms required for another recovery`,
          input.fault,
        );
      }

      // Within all limits: this verdict commits the suite to one recovery
      // attempt, so the attempt is accounted now; its duration is added
      // afterwards via recordRecovery.
      totalRecoveries += 1;
      return decide(
        "continue",
        "within-limits",
        `environment damage (${input.fault}) is recoverable within suite budgets; recovery attempt ${totalRecoveries}/${resolved.maxTotalRecoveries} committed`,
        input.fault,
      );
    },

    recordRecovery(durationMs) {
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        throw new RangeError(`durationMs must be a non-negative number, received ${durationMs}`);
      }
      totalRecoveryMs += durationMs;
      return snapshot();
    },

    snapshot,
  };
}
