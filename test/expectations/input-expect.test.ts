/**
 * Input assertion contract tests (#154): observe passthrough, verdict
 * comparison with refusal detail, and the OS-IME-evidence guard that
 * DOM/CDP value assignment cannot satisfy. Structural stubs only —
 * real OS IME delivery is the real-host lane.
 */

import type {
  ClipboardSnapshot,
  CompositionObserveReport,
  ImeModeSnapshot,
  InputAuditRecord,
  PanelTarget,
} from "@ido-bata/ae-a8n";
import { describe, expect, it } from "vitest";

import { AssertionError, InputExpectation } from "../../dist/index.js";
import type { InputExpectationTarget } from "../../dist/index.js";

const TARGET = { pid: 1 } as unknown as PanelTarget;

function stubInput(overrides?: Partial<InputExpectationTarget>): InputExpectationTarget {
  return {
    identify: () => Promise.resolve(TARGET),
    imeModeQuery: () => Promise.resolve({ mode: "com.apple.inputmethod.Kotoeri.RomajiTyping" } satisfies ImeModeSnapshot),
    compositionObserve: () =>
      Promise.resolve({ surface: null, coverage: [], channels: [], tier1a: null, ingestRejections: [], observedAt: "t" } satisfies CompositionObserveReport),
    clipboardRead: () => Promise.resolve({ flavors: ["public.utf8-plain-text"], sha256: "x", bytes: 3 } satisfies ClipboardSnapshot),
    ...overrides,
  };
}

function audit(overrides?: Partial<InputAuditRecord>): InputAuditRecord {
  return {
    operationId: "op-1",
    target: TARGET,
    operation: "type-sequential",
    operationClass: "session-stream",
    scope: "target",
    authorization: null,
    focus: {} as InputAuditRecord["focus"],
    steps: [],
    tier1a: null,
    tier1b: { verdict: "unverified", detail: null },
    valueReadback: null,
    cleanup: {} as InputAuditRecord["cleanup"],
    verdict: "performed",
    refusal: null,
    observedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as InputAuditRecord;
}

describe("InputExpectation", () => {
  it("passes observe-class queries through to the input handle", async () => {
    const exp = new InputExpectation(stubInput());
    expect(await exp.identify()).toBe(TARGET);
    expect((await exp.imeMode()).mode).toContain("Kotoeri");
    expect((await exp.compositionObserve()).tier1a).toBeNull();
    expect((await exp.clipboard()).flavors).toHaveLength(1);
  });

  it("accepts a matching verdict and rejects a mismatch with refusal detail", () => {
    const exp = new InputExpectation(stubInput());
    exp.toHaveVerdict(audit({ verdict: "performed" }), "performed");
    const refused = audit({
      verdict: "refused",
      refusal: { code: "refused", reason: "mutate-gui gate pending A-SAFETY audit" },
    });
    expect(() => exp.toHaveVerdict(refused, "performed")).toThrow(AssertionError);
    expect(() => exp.toHaveVerdict(refused, "performed")).toThrow(/refused/);
    exp.toHaveVerdict(refused, "refused");
  });

  it("requires tier1b observed for OS-IME evidence — DOM/CDP paths cannot pass", () => {
    const exp = new InputExpectation(stubInput());
    exp.toHaveOsImeEvidence(audit({ tier1b: { verdict: "observed", detail: null } }));
    for (const tier1b of [
      { verdict: "unverified", detail: null },
      { verdict: "failed", detail: "no OS IME events" },
      null,
    ] as const) {
      expect(() => exp.toHaveOsImeEvidence(audit({ tier1b }))).toThrow(
        AssertionError,
      );
    }
  });
});
