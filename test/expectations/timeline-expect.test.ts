/**
 * Timeline assertion contract tests (#156): verdict comparison with
 * refusal detail, tolerance gating on scrub/navigate records, and the
 * selection readback guard. Structural stubs — real timeline drags are
 * the real-host lane.
 */

import type {
  NavigateKeyframeResult,
  ScrubResult,
  SelectRowResult,
  TimelineOpRecord,
} from "@ido-bata/ae-a8n";
import { describe, expect, it } from "vitest";

import { AssertionError, TimelineExpectation } from "../../dist/index.js";
import type { TimelineExpectationTarget } from "../../dist/index.js";

const stub: TimelineExpectationTarget = {
  scrub: () => Promise.reject(new Error("unused")),
  selectRow: () => Promise.reject(new Error("unused")),
  navigateToKeyframe: () => Promise.reject(new Error("unused")),
  rows: () => Promise.resolve([]),
};

function op(overrides?: Partial<TimelineOpRecord>): TimelineOpRecord {
  return {
    operationId: "op-1",
    operation: "timeline.scrub",
    operationClass: "mutate-gui",
    target: {} as TimelineOpRecord["target"],
    channel: "gui-act+dom-readback",
    aimedAt: { paneAxPath: "/AXWindow[1]/AXGroup[2]", rowAxPath: null, points: [] },
    verdict: "performed",
    refusal: null,
    observedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function scrub(overrides?: Partial<ScrubResult>): ScrubResult {
  return {
    ...op(),
    requestedFrame: 30,
    observedFrame: 30,
    toleranceFrames: 1,
    withinTolerance: true,
    ...overrides,
  };
}

function selectRow(overrides?: Partial<SelectRowResult>): SelectRowResult {
  return {
    ...op({ operation: "timeline.select-row" }),
    row: { text: "Layer 1", ordinal: 0, axPath: "/row[1]" },
    observedSelected: true,
    ...overrides,
  };
}

function navigate(overrides?: Partial<NavigateKeyframeResult>): NavigateKeyframeResult {
  return {
    ...op({ operation: "timeline.navigate-keyframe" }),
    key: { index: 0, time: 0.5 },
    expectedFrame: 15,
    observedFrame: 15,
    toleranceFrames: 1,
    withinTolerance: true,
    ...overrides,
  };
}

describe("TimelineExpectation", () => {
  const exp = new TimelineExpectation(stub);

  it("passes matching verdicts and rejects mismatches with detail", () => {
    exp.toHaveVerdict(op(), "performed");
    const refused = op({
      verdict: "refused",
      refusal: { code: "refused", reason: "mutate-gui gate pending" },
    });
    expect(() => exp.toHaveVerdict(refused, "performed")).toThrow(AssertionError);
    expect(() => exp.toHaveVerdict(refused, "performed")).toThrow(/mutate-gui gate pending/);
    exp.toHaveVerdict(refused, "refused");
  });

  it("requires performed + withinTolerance for scrub and navigate", () => {
    exp.toBeWithinTolerance(scrub());
    exp.toBeWithinTolerance(navigate());
    expect(() => exp.toBeWithinTolerance(scrub({ observedFrame: 33, withinTolerance: false }))).toThrow(
      /did not land within tolerance/,
    );
    expect(() => exp.toBeWithinTolerance(scrub({ observedFrame: null, withinTolerance: null }))).toThrow(
      AssertionError,
    );
    expect(() =>
      exp.toBeWithinTolerance(navigate({ verdict: "indeterminate", withinTolerance: null })),
    ).toThrow(/verdict is "indeterminate"/);
  });

  it("requires a confirmed selection readback for row clicks", () => {
    exp.toHaveSelected(selectRow());
    expect(() => exp.toHaveSelected(selectRow({ observedSelected: false }))).toThrow(
      /selection was not confirmed/,
    );
    expect(() => exp.toHaveSelected(selectRow({ observedSelected: null }))).toThrow(
      AssertionError,
    );
  });
});
