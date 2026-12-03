/**
 * Suite circuit breaker decision model (Issue #149).
 *
 * The contract under test: every fault classification maps through the
 * decision table to continue / blocked / abort, the five fatal fact rows
 * abort immediately, ordinary assertion failures never count as
 * environment damage, and every suite budget trips at its boundary.
 * All cases run against the pure module — no host, no fixtures.
 */

import { describe, expect, it } from "vitest";

import {
  DEFAULT_CIRCUIT_BREAKER_LIMITS,
  circuitBreakerLimitsFromConfig,
  createSuiteCircuitBreaker,
  defaultFactsForFault,
} from "../dist/index.js";
import type {
  CircuitBreakerLimits,
  EnvironmentDamageFacts,
  EnvironmentDamageInput,
  EnvironmentFault,
} from "../dist/index.js";

const LIMITS: CircuitBreakerLimits = {
  maxConsecutiveEnvironmentDamage: 3,
  maxTotalRecoveries: 4,
  totalRecoveryTimeBudgetMs: 1_000,
  minRemainingDeadlineMs: 100,
};

/** All facts proven safe: the baseline a `continue` verdict needs. */
function safeFacts(overrides: Partial<EnvironmentDamageFacts> = {}): EnvironmentDamageFacts {
  return {
    attributed: true,
    isolatable: true,
    authorized: true,
    retryMeaningful: true,
    fixtureRestorable: true,
    needsHuman: false,
    evidenceComplete: true,
    ...overrides,
  };
}

function damage(
  fault: EnvironmentFault = "process-gone",
  facts: EnvironmentDamageFacts = safeFacts(),
  remainingDeadlineMs?: number,
): EnvironmentDamageInput {
  return { fault, facts, ...(remainingDeadlineMs === undefined ? {} : { remainingDeadlineMs }) };
}

describe("decision table", () => {
  it("continues within limits and accounts one recovery attempt", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const decision = breaker.assessEnvironmentDamage(damage());
    expect(decision.verdict).toBe("continue");
    expect(decision.reason).toBe("within-limits");
    expect(decision.budget.totalRecoveries).toBe(1);
    expect(decision.budget.consecutiveEnvironmentDamage).toBe(1);
  });

  it.each<[keyof EnvironmentDamageFacts, string]>([
    ["attributed", "unattributed-damage"],
    ["isolatable", "unisolatable-damage"],
    ["authorized", "authorization-missing"],
    ["retryMeaningful", "retry-pointless"],
    ["fixtureRestorable", "fixture-unrecoverable"],
  ])("aborts immediately when %s is false (%s)", (field, reason) => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const decision = breaker.assessEnvironmentDamage(
      damage("process-gone", safeFacts({ [field]: false })),
    );
    expect(decision.verdict).toBe("abort");
    expect(decision.reason).toBe(reason);
    // A fatal abort commits no recovery attempt.
    expect(decision.budget.totalRecoveries).toBe(0);
  });

  it("blocks when a human must act, after fatal facts pass", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const decision = breaker.assessEnvironmentDamage(
      damage("human-required-modal", safeFacts({ needsHuman: true })),
    );
    expect(decision.verdict).toBe("blocked");
    expect(decision.reason).toBe("needs-human");
    expect(decision.budget.totalRecoveries).toBe(0);
  });

  it("blocks on incomplete evidence before reading any other fact", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    // Every fatal fact is also false — evidence must still win.
    const decision = breaker.assessEnvironmentDamage(
      damage("unknown", safeFacts({ evidenceComplete: false })),
    );
    expect(decision.verdict).toBe("blocked");
    expect(decision.reason).toBe("evidence-unavailable");
  });

  it("gives fatal facts priority over the human gate", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const decision = breaker.assessEnvironmentDamage(
      damage("unknown-modal", safeFacts({ attributed: false, needsHuman: true })),
    );
    expect(decision.verdict).toBe("abort");
    expect(decision.reason).toBe("unattributed-damage");
  });
});

describe("budgets", () => {
  it("aborts when consecutive environment damage reaches the limit", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
    expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
    const third = breaker.assessEnvironmentDamage(damage());
    expect(third.verdict).toBe("abort");
    expect(third.reason).toBe("consecutive-damage-limit");
  });

  it("resets the consecutive counter on a clean test but keeps suite budgets", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    breaker.assessEnvironmentDamage(damage());
    breaker.assessEnvironmentDamage(damage());
    breaker.noteCleanTestCompletion();
    expect(breaker.snapshot().consecutiveEnvironmentDamage).toBe(0);
    // Total recoveries are suite-lifetime: two attempts stay accounted.
    expect(breaker.snapshot().totalRecoveries).toBe(2);
    // Two more consecutive damages still fit under the limit of 3.
    expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
    expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
    expect(breaker.assessEnvironmentDamage(damage()).reason).toBe(
      "consecutive-damage-limit",
    );
  });

  it("does not advance the consecutive counter for clean completions", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    // Ordinary assertion failures arrive here as clean completions: they
    // must never look like environment damage.
    for (let i = 0; i < 10; i += 1) breaker.noteCleanTestCompletion();
    expect(breaker.snapshot().consecutiveEnvironmentDamage).toBe(0);
    expect(breaker.snapshot().totalRecoveries).toBe(0);
    expect(breaker.snapshot().totalRecoveryMs).toBe(0);
  });

  it("aborts when total recovery attempts reach the limit", () => {
    const breaker = createSuiteCircuitBreaker({ ...LIMITS, maxConsecutiveEnvironmentDamage: 100 });
    for (let i = 0; i < LIMITS.maxTotalRecoveries; i += 1) {
      expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
      breaker.noteCleanTestCompletion();
    }
    const decision = breaker.assessEnvironmentDamage(damage());
    expect(decision.verdict).toBe("abort");
    expect(decision.reason).toBe("total-recovery-limit");
  });

  it("aborts when the recovery-time budget is exhausted", () => {
    const breaker = createSuiteCircuitBreaker({
      ...LIMITS,
      maxConsecutiveEnvironmentDamage: 100,
      maxTotalRecoveries: 100,
    });
    breaker.assessEnvironmentDamage(damage());
    breaker.recordRecovery(LIMITS.totalRecoveryTimeBudgetMs);
    const decision = breaker.assessEnvironmentDamage(damage());
    expect(decision.verdict).toBe("abort");
    expect(decision.reason).toBe("recovery-time-budget-exhausted");
  });

  it("aborts when the tightest remaining deadline cannot fit a recovery", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const decision = breaker.assessEnvironmentDamage(damage("process-gone", safeFacts(), 50));
    expect(decision.verdict).toBe("abort");
    expect(decision.reason).toBe("deadline-exceeded");
    // Exactly at the minimum still continues.
    const ok = createSuiteCircuitBreaker(LIMITS).assessEnvironmentDamage(
      damage("process-gone", safeFacts(), LIMITS.minRemainingDeadlineMs),
    );
    expect(ok.verdict).toBe("continue");
  });

  it("does not evaluate the deadline when the caller cannot compute it", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    expect(breaker.assessEnvironmentDamage(damage()).verdict).toBe("continue");
  });
});

describe("limits and config boundary", () => {
  it("rejects invalid limits loudly at setup", () => {
    expect(() => createSuiteCircuitBreaker({ maxTotalRecoveries: 0 })).toThrow(RangeError);
    expect(() => createSuiteCircuitBreaker({ totalRecoveryTimeBudgetMs: -1 })).toThrow(RangeError);
    expect(() => createSuiteCircuitBreaker({ minRemainingDeadlineMs: -5 })).toThrow(RangeError);
    expect(() => createSuiteCircuitBreaker({ maxConsecutiveEnvironmentDamage: 1.5 })).toThrow(
      RangeError,
    );
  });

  it("rejects negative recovery durations", () => {
    const breaker = createSuiteCircuitBreaker(LIMITS);
    expect(() => breaker.recordRecovery(-1)).toThrow(RangeError);
    expect(() => breaker.recordRecovery(Number.NaN)).toThrow(RangeError);
  });

  it("merges config overrides over the defaults", () => {
    const limits = circuitBreakerLimitsFromConfig({
      circuitBreaker: { maxTotalRecoveries: 2, minRemainingDeadlineMs: 0 },
    });
    expect(limits.maxTotalRecoveries).toBe(2);
    expect(limits.minRemainingDeadlineMs).toBe(0);
    expect(limits.maxConsecutiveEnvironmentDamage).toBe(
      DEFAULT_CIRCUIT_BREAKER_LIMITS.maxConsecutiveEnvironmentDamage,
    );
    expect(limits.totalRecoveryTimeBudgetMs).toBe(
      DEFAULT_CIRCUIT_BREAKER_LIMITS.totalRecoveryTimeBudgetMs,
    );
    expect(circuitBreakerLimitsFromConfig().maxTotalRecoveries).toBe(
      DEFAULT_CIRCUIT_BREAKER_LIMITS.maxTotalRecoveries,
    );
  });
});

describe("defaultFactsForFault", () => {
  const FAULTS: readonly EnvironmentFault[] = [
    "known-safe-modal",
    "expected-modal",
    "human-required-modal",
    "unpressable-dialog",
    "unknown-modal",
    "process-gone",
    "host-unresponsive",
    "comms-lost",
    "host-busy",
    "cep-anomaly",
    "unknown",
  ];

  it("covers every fault class", () => {
    for (const fault of FAULTS) {
      expect(defaultFactsForFault(fault)).toBeDefined();
    }
  });

  it("never guesses: the unknown fault reports incomplete evidence", () => {
    expect(defaultFactsForFault("unknown").evidenceComplete).toBe(false);
  });

  it("routes human-owned dialogs to blocked and unmeasured windows to abort", () => {
    for (const fault of ["human-required-modal", "unpressable-dialog"] as const) {
      const breaker = createSuiteCircuitBreaker(LIMITS);
      const d = breaker.assessEnvironmentDamage(damage(fault, defaultFactsForFault(fault)));
      expect(d.verdict).toBe("blocked");
      expect(d.reason).toBe("needs-human");
    }
    const breaker = createSuiteCircuitBreaker(LIMITS);
    const d = breaker.assessEnvironmentDamage(damage("unknown-modal", defaultFactsForFault("unknown-modal")));
    expect(d.verdict).toBe("abort");
    expect(d.reason).toBe("unattributed-damage");
  });

  it("keeps recoverable host faults inside the continue path", () => {
    for (const fault of ["process-gone", "host-unresponsive", "comms-lost", "host-busy", "cep-anomaly", "known-safe-modal", "expected-modal"] as const) {
      const breaker = createSuiteCircuitBreaker(LIMITS);
      const d = breaker.assessEnvironmentDamage(damage(fault, defaultFactsForFault(fault)));
      expect(d.verdict).toBe("continue");
    }
  });
});
