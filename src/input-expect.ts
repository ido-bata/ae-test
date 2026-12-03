/**
 * Input assertions (ae-test #154, upstream ae-a8n#344 `specs/ime-input`).
 *
 * `expectInput(input)` wraps the `ae.input(locator)` handle: observe-class
 * queries pass through (`identify`, `imeMode`, `compositionObserve`,
 * `clipboardRead`), and the mutation audit records get verdict assertions
 * that keep the upstream evidence channels honest:
 *
 *   - `toHaveVerdict(record, verdict)` compares the audit `verdict`
 *     (`performed`/`refused`/`indeterminate`/`failed`) and reports the
 *     refusal code/reason on mismatch — a gated refusal is evidence, not
 *     a silent pass and not a thrown platform error.
 *   - `toHaveOsImeEvidence(record)` requires `tier1b.verdict === "observed"`
 *     — the OS-IME end-to-end verdict upstream keeps strictly separate
 *     from Tier-1a CEP/DOM composition. DOM value assignment or a CDP
 *     readback can never satisfy it.
 *
 * Verification level: `automated test` — these assertions judge the
 * audit/composition records ae-a8n produces; real OS IME delivery is the
 * real-host lane, not claimed here.
 */
import type {
  ClipboardSnapshot,
  CompositionObserveReport,
  ImeModeSnapshot,
  InputAuditRecord,
  InputVerdict,
  PanelTarget,
} from "@ido-bata/ae-a8n";

import { AssertionError } from "./expect.js";

/** The observe-class surface of `ae.input(locator)` the assertions need. */
export type InputExpectationTarget = {
  identify(): Promise<PanelTarget>;
  imeModeQuery(): Promise<ImeModeSnapshot>;
  compositionObserve(options?: {
    surface?: string;
    fixtureReport?: string | (() => string | Promise<string>);
  }): Promise<CompositionObserveReport>;
  clipboardRead(): Promise<ClipboardSnapshot>;
};

export class InputExpectation {
  readonly #input: InputExpectationTarget;

  constructor(input: InputExpectationTarget) {
    this.#input = input;
  }

  /** Resolve the input surface against the live screen (observe-class). */
  identify(): Promise<PanelTarget> {
    return this.#input.identify();
  }

  /** Read the current OS IME/input-source mode (observe-class). */
  imeMode(): Promise<ImeModeSnapshot> {
    return this.#input.imeModeQuery();
  }

  /**
   * Ingest the fixture composition self-report (Tier-1a channel) and
   * return per-surface coverage plus the honest per-channel status
   * table. A surface with no composition events reports `unverified`,
   * never a guessed pass.
   */
  compositionObserve(options?: {
    surface?: string;
    fixtureReport?: string | (() => string | Promise<string>);
  }): Promise<CompositionObserveReport> {
    return this.#input.compositionObserve(options);
  }

  /** Snapshot the clipboard as flavors + digest — never the payload. */
  clipboard(): Promise<ClipboardSnapshot> {
    return this.#input.clipboardRead();
  }

  /**
   * Assert the audit record's verdict. A refusal/indeterminate/failed
   * verdict fails the test with the upstream reason attached — gated
   * mutations are expected to refuse today, and that refusal is the
   * evidence the spec asked for only when the spec expects it.
   */
  toHaveVerdict(record: InputAuditRecord, verdict: InputVerdict): void {
    if (record.verdict === verdict) {
      return;
    }
    const detail =
      record.refusal === null
        ? `operation ${record.operation} on scope ${record.scope}`
        : `refused ${record.refusal.code}: ${record.refusal.reason}`;
    throw new AssertionError(
      `input operation verdict is "${record.verdict}", expected "${verdict}" ` +
        `(${detail}; observedAt ${record.observedAt})`,
    );
  }

  /**
   * Assert the record carries observed OS-IME end-to-end evidence
   * (Tier-1b). This is the assertion that makes "typed through the real
   * IME path" different from "a value appeared": Tier-1a composition and
   * DOM/CDP value assignment both report `tier1b` unverified or absent,
   * so they cannot pass here.
   */
  toHaveOsImeEvidence(record: InputAuditRecord): void {
    const tier1b = record.tier1b;
    if (tier1b?.verdict === "observed") {
      return;
    }
    throw new AssertionError(
      `input operation "${record.operation}" has no observed OS-IME ` +
        `evidence (tier1b verdict: ${tier1b?.verdict ?? "absent"}` +
        `${tier1b?.detail === null || tier1b?.detail === undefined ? "" : ` — ${tier1b.detail}`}) — ` +
        `DOM/CDP value assignment and unverified delivery cannot satisfy this assertion`,
    );
  }
}
