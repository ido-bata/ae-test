/**
 * Timeline/editing assertions (ae-test #156, upstream ae-a8n#345
 * `specs/workspace-editing` slice W2).
 *
 * `expectTimeline(timeline)` wraps the `ae.timeline(locator)` handle.
 * Every op is a gated mutate-gui act whose result is a `TimelineOpRecord`
 * envelope — verdict, refusal, aimed-at geometry and the oracle channel
 * (`"gui-act+dom-readback"`, recorded never blended). The assertions here
 * judge those records:
 *
 *   - `toHaveVerdict(result, verdict)` — same contract as the input
 *     assertions: a refused/indeterminate verdict fails with the upstream
 *     reason; `indeterminate` (bounded wait expired) is never retried.
 *   - `toBeWithinTolerance(result)` — scrub/keyframe navigation passed
 *     only when the DOM readback (`comp.time`) landed inside the recorded
 *     tolerance; the message carries requested vs observed frames.
 *   - `toHaveSelected(result)` — row click passed only when the verify
 *     readback (`LayerInfo.selected` / property `selected`) read true.
 *
 * DOM-side setup (keyframe creation, selection presets) stays setup: it
 * produces no `TimelineOpRecord`, so it can never be cited as GUI-act
 * evidence — the channel field on every result is the separation.
 *
 * Verification level: `automated test` — record-level assertions; real
 * timeline drags are the real-host lane.
 */
import type {
  DockedPaneRow,
  NavigateKeyframeRequest,
  NavigateKeyframeResult,
  ScrubRequest,
  ScrubResult,
  SelectRowRequest,
  SelectRowResult,
  TimelineOpRecord,
  TimelineVerdict,
} from "@ido-bata/ae-a8n";

import { AssertionError } from "./expect.js";

/** The `ae.timeline(locator)` surface the assertions need. */
export type TimelineExpectationTarget = {
  scrub(request: ScrubRequest): Promise<ScrubResult>;
  selectRow(request: SelectRowRequest): Promise<SelectRowResult>;
  navigateToKeyframe(request: NavigateKeyframeRequest): Promise<NavigateKeyframeResult>;
  rows(): Promise<readonly DockedPaneRow[]>;
};

export class TimelineExpectation {
  readonly #timeline: TimelineExpectationTarget;

  constructor(timeline: TimelineExpectationTarget) {
    this.#timeline = timeline;
  }

  /** Scrub the timeline ruler to a comp-frame position (gated mutate-gui). */
  scrub(request: ScrubRequest): Promise<ScrubResult> {
    return this.#timeline.scrub(request);
  }

  /** Click a layer/property row with a DOM readback verify (gated). */
  selectRow(request: SelectRowRequest): Promise<SelectRowResult> {
    return this.#timeline.selectRow(request);
  }

  /** Navigate to a keyframe by diamond click or navigator (gated). */
  navigateToKeyframe(request: NavigateKeyframeRequest): Promise<NavigateKeyframeResult> {
    return this.#timeline.navigateToKeyframe(request);
  }

  /** Visible row identities for building row locators (observe-class). */
  rows(): Promise<readonly DockedPaneRow[]> {
    return this.#timeline.rows();
  }

  /**
   * Assert the operation record's verdict. `indeterminate` means the
   * bounded postcondition wait expired — the honest "unknown", reported
   * with the refusal/aimed-at detail, never retried blindly.
   */
  toHaveVerdict(record: TimelineOpRecord, verdict: TimelineVerdict): void {
    if (record.verdict === verdict) {
      return;
    }
    const detail =
      record.refusal === null
        ? `aimed at ${record.aimedAt.paneAxPath}`
        : `refused ${record.refusal.code}: ${record.refusal.reason}`;
    throw new AssertionError(
      `timeline ${record.operation} verdict is "${record.verdict}", ` +
        `expected "${verdict}" (${detail}; observedAt ${record.observedAt})`,
    );
  }

  /**
   * Assert a scrub or keyframe navigation landed inside tolerance —
   * requires `verdict === "performed"` AND `withinTolerance === true`,
   * so an unverified readback can never pass as a landed scrub.
   */
  toBeWithinTolerance(record: ScrubResult | NavigateKeyframeResult): void {
    if (record.verdict !== "performed") {
      this.toHaveVerdict(record, "performed");
    }
    if (record.withinTolerance === true) {
      return;
    }
    throw new AssertionError(
      `timeline ${record.operation} did not land within tolerance ` +
        `(requested frame ${"requestedFrame" in record ? record.requestedFrame : record.expectedFrame}, ` +
        `observed ${record.observedFrame ?? "none"}, ` +
        `tolerance ${record.toleranceFrames} frames, ` +
        `withinTolerance ${record.withinTolerance ?? "unread"})`,
    );
  }

  /**
   * Assert a row selection readback confirmed the intended layer or
   * property is selected. `observedSelected === null` (readback never
   * answered) fails — an unread selection is not a selected row.
   */
  toHaveSelected(record: SelectRowResult): void {
    if (record.verdict !== "performed") {
      this.toHaveVerdict(record, "performed");
    }
    if (record.observedSelected === true) {
      return;
    }
    throw new AssertionError(
      `timeline row "${record.row.text}" selection was not confirmed ` +
        `(observedSelected ${record.observedSelected ?? "unread"})`,
    );
  }
}
