/**
 * Evidence integration (ae-test #157, upstream ae-a8n#346 `specs/gui-evidence`).
 *
 * `context.evidence` is the consumer side of the `ae-a8n.gui-evidence/v1`
 * index: the runner echoes this test's identity onto the document
 * (`setConsumerRefs` — ae-a8n never invents consumer ids), specs can
 * start/stop bounded recordings and read the index back, and artifacts
 * collected into the report keep the upstream channel split —
 * `render-*` is the only kind that may stand in for render correctness.
 *
 * Honesty rules carried from the upstream contract:
 *
 *   - `document()` returning `null` is a normal first-run state, not an
 *     error; `artifacts()`/`join()` answer empty/null the same way.
 *   - A `ConsumerArtifact` whose `kind` is not `"render"` is Channel-S
 *     (screen) or bookkeeping evidence — `requireRenderEvidence` refuses
 *     it by name rather than letting a screenshot pass as a render.
 *   - Recording stop results and join verdicts are evidence, never
 *     silently upgraded: an unproven same-run join stays unproven.
 */
import type {
  AfterEffects,
  CaptureScope,
  ConsumerArtifact,
  EvidenceArtifact,
  EvidenceConsumerRefs,
  EvidenceKind,
  GuiEvidenceIndexDocument,
  OperationEvidenceJoin,
  RecordStartOptions,
  RecordingSession,
  RecordingStopResult,
} from "@ido-bata/ae-a8n";
import { AssertionError } from "../expectations/expect.js";

/** Thrown when the session cannot serve the evidence surface at all. */
export class EvidenceError extends Error {
  readonly code: "unavailable" | "unsupported";
  constructor(code: EvidenceError["code"], message: string) {
    super(message);
    this.name = "EvidenceError";
    this.code = code;
  }
}

/**
 * The evidence channel an index artifact belongs to. `"render"` is
 * Channel R (AE-produced frames); `"screen"` is Channel S (OS captures);
 * `"trace"`/`"index"` are bookkeeping; `"other"` covers kinds added
 * upstream later — never silently treated as render evidence.
 */
export type EvidenceChannel = "render" | "screen" | "trace" | "index" | "other";

const CHANNEL_OF_KIND: Readonly<Record<EvidenceKind, EvidenceChannel>> = {
  "render-frame": "render",
  "render-sequence": "render",
  "screen-still": "screen",
  "screen-recording": "screen",
  trace: "trace",
  index: "index",
};

function evidenceApi(ae: AfterEffects) {
  const api = (ae as { evidence?: AfterEffects["evidence"] }).evidence;
  if (api === undefined) {
    throw new EvidenceError(
      "unsupported",
      "this session's AfterEffects handle exposes no evidence surface " +
        "(ae.evidence) — the running ae-a8n build predates the gui-evidence contract",
    );
  }
  return api;
}

function recordApi(ae: AfterEffects) {
  const api = (ae as { record?: AfterEffects["record"] }).record;
  if (api === undefined) {
    throw new EvidenceError(
      "unsupported",
      "this session's AfterEffects handle exposes no recording surface " +
        "(ae.record) — the running ae-a8n build predates the gui-evidence contract",
    );
  }
  return api;
}

/**
 * One test's view of the session evidence index. Every read goes to the
 * live document; every mutation is the upstream bounded, gated path —
 * this handle adds identity echo, channel classification and the
 * render-evidence guard, nothing else.
 */
export class EvidenceContext {
  readonly #ae: AfterEffects;
  /** Segment ids this test started and has not stopped yet. */
  readonly #activeSegments = new Set<string>();

  constructor(ae: AfterEffects) {
    this.#ae = ae;
  }

  /** Echo this test's consumer identity onto the index (spec §5.3 r5). */
  setConsumerRefs(refs: EvidenceConsumerRefs): { readonly error?: string } {
    return evidenceApi(this.#ae).setConsumerRefs(refs);
  }

  /** The current `ae-a8n.gui-evidence/v1` document, or null when absent. */
  document(): GuiEvidenceIndexDocument | null {
    return evidenceApi(this.#ae).document();
  }

  /** The stored `consumerRefs` block, or null when never supplied. */
  consumerRefs(): EvidenceConsumerRefs | null {
    return evidenceApi(this.#ae).consumerRefs();
  }

  /** Index artifacts projected to the ae-test artifact shape. */
  artifacts(): readonly ConsumerArtifact[] {
    return evidenceApi(this.#ae).consumerArtifacts();
  }

  /**
   * The same-run join for one operation `requestId` — which Channel-S
   * and Channel-R evidence the index binds and whether the join is
   * proven. `null` when no index exists yet.
   */
  join(requestId: string): OperationEvidenceJoin | null {
    return evidenceApi(this.#ae).joinOperation(requestId);
  }

  /** The evidence channel of one index artifact id, or null if unknown. */
  channelOf(artifactId: string): EvidenceChannel | null {
    const artifact = this.#findArtifact(artifactId);
    return artifact === null ? null : CHANNEL_OF_KIND[artifact.kind];
  }

  /**
   * Refuse anything that is not Channel-R render evidence. A screen
   * still, a recording or the index itself is real evidence — just not
   * proof that a render is correct (spec §4 channel separation).
   */
  requireRenderEvidence(artifact: ConsumerArtifact): void {
    if (artifact.kind === "render") {
      return;
    }
    const channel = this.channelOf(artifact.name) ?? "other";
    throw new AssertionError(
      `artifact "${artifact.name}" is ${channel} evidence (consumer kind ` +
        `"${artifact.kind}"), not render evidence — a screen capture or ` +
        `recording cannot prove render correctness`,
    );
  }

  /**
   * Start a bounded recording segment (spec §5.4). The segment is
   * tracked so a spec that forgets `stopRecording` still gets finalized
   * evidence — `stopActiveRecordings` runs during teardown.
   */
  async startRecording(
    scope: CaptureScope,
    options?: RecordStartOptions,
  ): Promise<RecordingSession> {
    const session = await recordApi(this.#ae).start(scope, options);
    this.#activeSegments.add(session.id);
    return session;
  }

  /** Finalize one segment. Stopping an unknown/already-stopped id is the upstream error. */
  async stopRecording(id: string): Promise<RecordingStopResult> {
    const result = await recordApi(this.#ae).stop(id);
    this.#activeSegments.delete(id);
    return result;
  }

  /** Segment ids currently recording under this test. */
  activeRecordings(): readonly string[] {
    return [...this.#activeSegments];
  }

  /**
   * Stop every segment this test left open. Called by the runner during
   * teardown, before artifact collection, so a forgotten `stopRecording`
   * still lands its segment in the index. Each stop is bounded and
   * best-effort — a stop failure is reported, never allowed to mask the
   * test's own result or skip teardown.
   */
  async stopActiveRecordings(timeoutMs = 15_000): Promise<readonly { id: string; error?: string }[]> {
    const outcomes: { id: string; error?: string }[] = [];
    for (const id of [...this.#activeSegments]) {
      try {
        let timer: NodeJS.Timeout | undefined;
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`stop exceeded ${timeoutMs}ms`)), timeoutMs);
        });
        try {
          await Promise.race([this.stopRecording(id), expired]);
          outcomes.push({ id });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } catch (error) {
        this.#activeSegments.delete(id);
        outcomes.push({
          id,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
      }
    }
    return outcomes;
  }

  #findArtifact(id: string): EvidenceArtifact | null {
    const doc = this.document();
    return doc?.artifacts.find((artifact) => artifact.id === id) ?? null;
  }
}
