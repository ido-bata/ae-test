/**
 * Evidence integration contract tests (#157): consumer-ref echo,
 * channel classification, the render-evidence guard, and recording
 * lifecycle — all against structural stubs of the ae-a8n evidence and
 * recording surfaces. Real-host evidence is a separate lane.
 */

import type {
  AfterEffects,
  ConsumerArtifact,
  GuiEvidenceIndexDocument,
  OperationEvidenceJoin,
  RecordingSession,
  RecordingStopResult,
} from "@ido-bata/ae-a8n";
import { describe, expect, it } from "vitest";

import { AssertionError, EvidenceContext, EvidenceError } from "../../dist/index.js";
import type { CaptureScope } from "@ido-bata/ae-a8n";

const SESSION_SCOPE: CaptureScope = { kind: "session", sessionKind: "isolated" };

type StubEvidence = {
  document(): GuiEvidenceIndexDocument | null;
  consumerRefs(): { testId?: string; runId?: string; suite?: string } | null;
  setConsumerRefs(refs: {
    testId?: string;
    runId?: string;
    suite?: string;
  }): { error?: string };
  consumerArtifacts(): readonly ConsumerArtifact[];
  joinOperation(requestId: string): OperationEvidenceJoin | null;
};

type StubRecord = {
  start(
    scope: unknown,
    options?: unknown,
  ): Promise<RecordingSession>;
  stop(id: string): Promise<RecordingStopResult>;
  active(): readonly string[];
};

function stubAe(overrides?: {
  evidence?: Partial<StubEvidence> | null;
  record?: Partial<StubRecord> | null;
}): AfterEffects {
  const evidence: StubEvidence = {
    document: () => null,
    consumerRefs: () => null,
    setConsumerRefs: () => ({}),
    consumerArtifacts: () => [],
    joinOperation: () => null,
    ...(overrides?.evidence ?? {}),
  };
  const record: StubRecord = {
    start: () => Promise.resolve({ id: "seg-001", t0EpochMs: 0, t0MonoMs: null, scope: SESSION_SCOPE }),
    stop: (id) => Promise.resolve({ segment: {} as never, evidenceId: id }),
    active: () => [],
    ...(overrides?.record ?? {}),
  };
  return {
    evidence: overrides?.evidence === null ? undefined : evidence,
    record: overrides?.record === null ? undefined : record,
  } as unknown as AfterEffects;
}

const INDEX_DOC = {
  schema: "ae-a8n.gui-evidence/v1",
  session: {},
  segments: [],
  artifacts: [
    { id: "still-1", kind: "screen-still", role: "original", path: "stills/1.png" },
    { id: "frame-1", kind: "render-frame", role: "original", path: "renders/1.png" },
    { id: "trace-1", kind: "trace", role: "original", path: "trace.jsonl" },
    { id: "idx", kind: "index", role: "original", path: "evidence-index.json" },
  ],
  operations: [],
} as unknown as GuiEvidenceIndexDocument;

describe("EvidenceContext", () => {
  it("echoes consumer refs through ae.evidence.setConsumerRefs", () => {
    const calls: unknown[] = [];
    const ctx = new EvidenceContext(
      stubAe({
        evidence: {
          setConsumerRefs: (refs) => {
            calls.push(refs);
            return {};
          },
        },
      }),
    );
    ctx.setConsumerRefs({ testId: "spec#1", runId: "run-1", suite: "ae-test" });
    expect(calls).toEqual([{ testId: "spec#1", runId: "run-1", suite: "ae-test" }]);
  });

  it("reads document, refs, artifacts and joins through the live index", () => {
    const join = { requestId: "req-1", sameRun: { verified: false, checks: [] } } as unknown as OperationEvidenceJoin;
    const ctx = new EvidenceContext(
      stubAe({
        evidence: {
          document: () => INDEX_DOC,
          consumerRefs: () => ({ testId: "spec#1" }),
          consumerArtifacts: () => [
            { name: "still-1", path: "stills/1.png", bytes: 10, kind: "attachment" },
            { name: "frame-1", path: "renders/1.png", bytes: 20, kind: "render" },
          ],
          joinOperation: (requestId) => (requestId === "req-1" ? join : null),
        },
      }),
    );
    expect(ctx.document()).toBe(INDEX_DOC);
    expect(ctx.consumerRefs()).toEqual({ testId: "spec#1" });
    expect(ctx.artifacts()).toHaveLength(2);
    expect(ctx.join("req-1")).toBe(join);
    expect(ctx.join("req-unknown")).toBeNull();
  });

  it("classifies index artifacts into evidence channels", () => {
    const ctx = new EvidenceContext(stubAe({ evidence: { document: () => INDEX_DOC } }));
    expect(ctx.channelOf("still-1")).toBe("screen");
    expect(ctx.channelOf("frame-1")).toBe("render");
    expect(ctx.channelOf("trace-1")).toBe("trace");
    expect(ctx.channelOf("idx")).toBe("index");
    expect(ctx.channelOf("missing")).toBeNull();
  });

  it("lets render-kind artifacts pass the render-evidence guard", () => {
    const ctx = new EvidenceContext(stubAe({ evidence: { document: () => INDEX_DOC } }));
    expect(() =>
      ctx.requireRenderEvidence({ name: "frame-1", path: "renders/1.png", bytes: 20, kind: "render" }),
    ).not.toThrow();
  });

  it("refuses screen/trace/attachment artifacts as render evidence, naming the channel", () => {
    const ctx = new EvidenceContext(stubAe({ evidence: { document: () => INDEX_DOC } }));
    for (const [name, kind] of [
      ["still-1", "attachment"],
      ["trace-1", "trace"],
      ["unknown-9", "attachment"],
    ] as const) {
      try {
        ctx.requireRenderEvidence({ name, path: `${name}.png`, bytes: 1, kind });
        expect.unreachable(`expected refusal for ${name}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AssertionError);
        expect((error as Error).message).toContain(name);
      }
    }
  });

  it("tracks started segments and stops leftovers during finalize", async () => {
    const stopped: string[] = [];
    let next = 0;
    const ctx = new EvidenceContext(
      stubAe({
        record: {
          start: () => {
            next += 1;
            return Promise.resolve({
              id: `seg-00${next}`,
              t0EpochMs: 0,
              t0MonoMs: null,
              scope: SESSION_SCOPE,
            });
          },
          stop: (id) => {
            stopped.push(id);
            return Promise.resolve({ segment: {} as never, evidenceId: id });
          },
        },
      }),
    );
    const first = await ctx.startRecording(SESSION_SCOPE);
    await ctx.startRecording(SESSION_SCOPE);
    expect(ctx.activeRecordings()).toEqual([first.id, "seg-002"]);
    await ctx.stopRecording(first.id);
    expect(ctx.activeRecordings()).toEqual(["seg-002"]);
    const outcomes = await ctx.stopActiveRecordings();
    expect(outcomes).toEqual([{ id: "seg-002" }]);
    expect(stopped).toEqual([first.id, "seg-002"]);
    expect(ctx.activeRecordings()).toEqual([]);
  });

  it("reports a failed leftover stop without throwing", async () => {
    const ctx = new EvidenceContext(
      stubAe({
        record: {
          start: () => Promise.resolve({ id: "seg-009", t0EpochMs: 0, t0MonoMs: null, scope: SESSION_SCOPE }),
          stop: () => Promise.reject(new Error("recorder gone")),
        },
      }),
    );
    await ctx.startRecording(SESSION_SCOPE);
    const outcomes = await ctx.stopActiveRecordings();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.id).toBe("seg-009");
    expect(outcomes[0]?.error).toContain("recorder gone");
    expect(ctx.activeRecordings()).toEqual([]);
  });

  it("throws EvidenceError unsupported when the host lacks the surfaces", async () => {
    const bare = stubAe({ evidence: null, record: null });
    const ctx = new EvidenceContext(bare);
    expect(() => ctx.document()).toThrow(EvidenceError);
    expect(() => ctx.artifacts()).toThrow(EvidenceError);
    expect(() => ctx.channelOf("x")).toThrow(EvidenceError);
    await expect(ctx.startRecording(SESSION_SCOPE)).rejects.toThrow(EvidenceError);
  });
});
