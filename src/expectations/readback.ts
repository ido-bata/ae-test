/**
 * Independent readback for `project.createComp` (issue #183).
 *
 * The helper performs the real operation once, then judges it against
 * target state acquired through the run's `IndependentReadbackSource` —
 * a channel that does not share the operation's send path. The verdict is
 * delivery evidence: it confirms, refutes, or leaves unproven whether the
 * intended mutation reached the host. It never resends the operation and
 * never upgrades the operation's own result — a timed-out call stays a
 * timed-out call even when the readback proves the comp landed.
 */

import type {
  AfterEffects,
  CompInfo,
  CreateCompOptions,
  Project,
  TraceEvent,
} from "@ido-bata/ae-a8n";

import { TestContextRevokedError } from "../fixture.js";
import type {
  CompCreationVerdict,
  CreateCompReadback,
  IndependentReadbackSource,
  ReadbackContext,
  ReadbackRecord,
  ReadbackSnapshot,
} from "../types.js";

export type ReadbackDeps = {
  readonly session: AfterEffects;
  readonly source: IndependentReadbackSource | undefined;
  readonly isRevoked: () => boolean;
  readonly record: (record: ReadbackRecord) => void;
};

export function createReadbackContext(deps: ReadbackDeps): ReadbackContext {
  return {
    createComp: (project, options) => createCompWithReadback(deps, project, options),
  };
}

async function createCompWithReadback(
  deps: ReadbackDeps,
  project: Project,
  options: CreateCompOptions,
): Promise<CreateCompReadback> {
  if (deps.isRevoked()) {
    throw new TestContextRevokedError();
  }
  const session = deps.session;
  // Trace position before the call: the operation's own event is the only
  // row this helper correlates against — later ops belong to other work.
  const mark = session.traceEvents.length;
  const before = await acquire(deps.source);

  let operation: CreateCompReadback["operation"];
  try {
    const comp = await project.createComp(options);
    operation = { status: "ok", comp };
  } catch (error) {
    operation = {
      status: "error",
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const after = await acquire(deps.source);
  const verdict = judge({
    source: deps.source,
    session,
    mark,
    options,
    before,
    after,
  });

  // Evidence is runner bookkeeping, not test work: it is recorded even when
  // the context was revoked while the operation was in flight.
  deps.record({
    verdict,
    source: deps.source?.kind ?? null,
    expected: options,
    operation:
      operation.status === "ok"
        ? { status: "ok" }
        : { status: "error", name: operation.name, message: operation.message },
  });

  return { operation, verdict };
}

/** A source that cannot answer is unavailable evidence, never an exception. */
async function acquire(
  source: IndependentReadbackSource | undefined,
): Promise<ReadbackSnapshot | undefined> {
  if (source === undefined) {
    return undefined;
  }
  try {
    return await source.snapshot();
  } catch {
    return undefined;
  }
}

/**
 * The last `project.createComp` trace row at or after `mark` naming the
 * target comp. Driver rows carry the bridge request id and the session
 * epoch; a row without them cannot bind the operation to a generation.
 */
function findOperationEvent(
  events: readonly TraceEvent[],
  mark: number,
  name: string,
): TraceEvent | undefined {
  for (let index = events.length - 1; index >= mark; index -= 1) {
    const event = events[index];
    if (
      event !== undefined &&
      event.op === "project.createComp" &&
      event.args?.["name"] === name
    ) {
      return event;
    }
  }
  return undefined;
}

function judge(input: {
  readonly source: IndependentReadbackSource | undefined;
  readonly session: AfterEffects;
  readonly mark: number;
  readonly options: CreateCompOptions;
  readonly before: ReadbackSnapshot | undefined;
  readonly after: ReadbackSnapshot | undefined;
}): CompCreationVerdict {
  const { source, session, mark, options, before, after } = input;
  const opEvent = findOperationEvent(session.traceEvents, mark, options.name);
  const operation =
    opEvent === undefined
      ? ("untraced" as const)
      : opEvent.status === "ok"
        ? ("ok" as const)
        : ("error" as const);
  const matchedAfter =
    after === undefined
      ? []
      : after.comps.filter((comp) => comp.name === options.name);
  const base = {
    operation,
    requestId: opEvent?.requestId ?? null,
    epoch: null as string | null,
    beforeCount: before?.comps.length ?? 0,
    afterCount: after?.comps.length ?? 0,
    matched: matchedAfter.length,
    duplicates: Math.max(0, matchedAfter.length - 1),
  };
  const unproven = (reason: string): CompCreationVerdict => ({
    verdict: "unproven",
    reason,
    ...base,
  });
  const refuted = (reason: string): CompCreationVerdict => ({
    verdict: "refuted",
    reason,
    ...base,
  });
  const confirmed = (reason: string, epoch: string): CompCreationVerdict => ({
    verdict: "confirmed",
    reason,
    ...base,
    epoch,
  });

  if (source === undefined || before === undefined || after === undefined) {
    return unproven("independent-source-unavailable");
  }
  if (before.epoch === null || after.epoch === null) {
    return unproven("generation-unverifiable");
  }
  if (before.epoch !== after.epoch) {
    return unproven("generation-changed");
  }
  if (opEvent === undefined) {
    return unproven("operation-untraced");
  }
  const epoch = after.epoch;
  if (opEvent.epoch !== epoch) {
    // A missing op-event epoch is as unverifiable as a mismatched one: the
    // operation cannot be tied to the generation the snapshots describe.
    return unproven("generation-unverifiable");
  }

  // A same-named comp already present means the observed comp cannot be
  // this operation's product — AE refuses duplicate project-item names,
  // so a preexisting target also means the operation itself was refused.
  if (before.comps.some((comp) => comp.name === options.name)) {
    return refuted("target-preexists");
  }
  if (matchedAfter.length === 0) {
    return refuted("comp-absent");
  }
  if (matchedAfter.length > 1) {
    return unproven("duplicates");
  }
  const observed = matchedAfter[0] as CompInfo;
  const propertiesMatch =
    observed.width === options.width &&
    observed.height === options.height &&
    observed.duration === options.duration &&
    observed.frameRate === options.frameRate;
  if (!propertiesMatch) {
    return refuted("property-mismatch");
  }
  return confirmed("comp-created", epoch);
}
