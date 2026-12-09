/**
 * The missing front half: source -> sections -> chunks -> one event.
 *
 * Nothing emitted `scan/chunk.requested` before this module, so the dispatch
 * workflow had no producer. It has two jobs, and both are deliberately dull:
 *
 *  1. Turn a READY source into the layout's Section and Chunk rows. Every write
 *     is an upsert on `(sourceId, index)`, so a replay creates nothing twice.
 *  2. Emit **one** chunk event — the first unfinished chunk in index order.
 *     Completion advances to the next chunk; nothing is ever fanned out.
 *
 * One-at-a-time is not a performance choice. It matches "one media operation at
 * a time" and keeps a 10-minute section from becoming twelve parallel Modal
 * dispatches against a single-GPU budget.
 *
 * No Prisma, no env, no network: the store port below is implemented by
 * `server/producer-store.ts` and by the tests' in-memory store.
 */

import { buildLayout, sourceDurationProblem } from "./layout.ts";
import type { Layout } from "./layout.ts";

/** Matches Prisma's `SourceStatus`. Kept as strings so this module stays pure. */
export type SourceLifecycle =
  | "CREATED"
  | "PROBING"
  | "READY"
  | "SCANNING"
  | "PAUSED_QUOTA"
  | "PAUSED_APPROVAL"
  | "REVIEW"
  | "RENDERING"
  | "DONE"
  | "FAILED";

/** The source fields the producer is allowed to see. */
export interface ProducerSource {
  id: string;
  status: SourceLifecycle;
  durationSec: number | null;
  /** Layout knobs, stored per source so a replay uses the same geometry. */
  sectionSec: number;
  chunkSec: number;
  overlapSec: number;
}

export interface SectionUpsert {
  sourceId: string;
  index: number;
  startSec: number;
  endSec: number;
}

export interface ChunkUpsert {
  sourceId: string;
  sectionId: string;
  index: number;
  startSec: number;
  endSec: number;
}

export interface ChunkRef {
  id: string;
  index: number;
}

/**
 * Persistence boundary. `upsert*` must be idempotent on `(sourceId, index)`;
 * `created` is used only for reporting.
 *
 * There is deliberately no transaction method. The source is flipped to
 * SCANNING only after every upsert has succeeded, and a PENDING chunk with a
 * null `startedAt` is invisible to the reconciler, so a partial write cannot be
 * dispatched. A retry finishes the missing rows.
 */
export interface ProducerStore {
  loadSource(sourceId: string): Promise<ProducerSource | null>;

  upsertSection(input: SectionUpsert): Promise<{ id: string; created: boolean }>;

  upsertChunk(input: ChunkUpsert): Promise<{ id: string; created: boolean }>;

  setSourceStatus(sourceId: string, status: SourceLifecycle): Promise<void>;

  /** First non-terminal chunk in index order, or null when the source is done. */
  firstUnfinishedChunk(sourceId: string): Promise<ChunkRef | null>;

  /** The chunk after `afterIndex`, regardless of its status. */
  nextChunk(sourceId: string, afterIndex: number): Promise<ChunkRef | null>;

  loadChunk(chunkId: string): Promise<{ id: string; sourceId: string; index: number } | null>;
}

export interface ChunkEvent {
  chunkId: string;
  /** The attempt this event is expected to become. Producer work is attempt 0. */
  attempts: number;
}

export type EmitChunk = (event: ChunkEvent) => Promise<void>;

export interface ProduceDeps {
  store: ProducerStore;
  emit: EmitChunk;
}

export type ProduceOutcome =
  | "produced"
  | "resumed"
  | "complete"
  | "refused"
  | "missing";

export interface ProduceReport {
  sourceId: string;
  outcome: ProduceOutcome;
  sections: number;
  chunks: number;
  /** Rows actually inserted (0 on a pure replay). */
  created: number;
  emittedChunkId: string | null;
  error?: string;
  layout?: Layout;
}

/**
 * Accept READY (first run) and SCANNING (a step retry). Everything else is a
 * refusal: a source that has not been probed has no duration, and one that is
 * paused or finished must not be restarted by a stray event.
 */
export function canProduce(status: SourceLifecycle): boolean {
  return status === "READY" || status === "SCANNING";
}

export async function produceSource(
  deps: ProduceDeps,
  sourceId: string,
): Promise<ProduceReport> {
  const empty = {
    sourceId,
    sections: 0,
    chunks: 0,
    created: 0,
    emittedChunkId: null,
  } as const;

  const source = await deps.store.loadSource(sourceId);
  if (source === null) {
    return { ...empty, outcome: "missing", error: `source ${sourceId} not found` };
  }

  if (!canProduce(source.status)) {
    return {
      ...empty,
      outcome: "refused",
      error:
        `source ${sourceId} is ${source.status}; only READY or SCANNING ` +
        "sources are produced",
    };
  }

  // Defence in depth: intake refuses an over-long source, but a row inserted by
  // any other path (a fixture, a script, a future API) must not be able to lay
  // out 42+ chunks of paid work.
  const durationSec = source.durationSec;
  const durationProblem = sourceDurationProblem(durationSec);
  if (durationProblem !== null || durationSec === null) {
    return {
      ...empty,
      outcome: "refused",
      error: durationProblem ?? `source ${sourceId} has no usable duration`,
    };
  }

  const layout = buildLayout({
    durationSec,
    sectionSec: source.sectionSec,
    chunkSec: source.chunkSec,
    overlapSec: source.overlapSec,
  });

  let created = 0;
  const sectionIds = new Map<number, string>();

  for (const section of layout.sections) {
    const row = await deps.store.upsertSection({
      sourceId,
      index: section.index,
      startSec: section.startSec,
      endSec: section.endSec,
    });
    sectionIds.set(section.index, row.id);
    if (row.created) created += 1;
  }

  for (const chunk of layout.chunks) {
    const sectionId = sectionIds.get(chunk.sectionIndex);
    if (sectionId === undefined) {
      throw new Error(
        `layout is inconsistent: chunk ${chunk.index} has no section ` +
          `${chunk.sectionIndex}`,
      );
    }
    const row = await deps.store.upsertChunk({
      sourceId,
      sectionId,
      index: chunk.index,
      startSec: chunk.startSec,
      endSec: chunk.endSec,
    });
    if (row.created) created += 1;
  }

  // The commit point. Before this line no chunk can be dispatched; after it,
  // replaying the event finds the same rows and the same first chunk.
  if (source.status !== "SCANNING") {
    await deps.store.setSourceStatus(sourceId, "SCANNING");
  }

  const next = await deps.store.firstUnfinishedChunk(sourceId);
  if (next === null) {
    await deps.store.setSourceStatus(sourceId, "REVIEW");
    return {
      ...empty,
      outcome: "complete",
      sections: layout.sections.length,
      chunks: layout.chunks.length,
      created,
      layout,
    };
  }

  await deps.emit({ chunkId: next.id, attempts: 0 });

  return {
    sourceId,
    outcome: source.status === "SCANNING" ? "resumed" : "produced",
    sections: layout.sections.length,
    chunks: layout.chunks.length,
    created,
    emittedChunkId: next.id,
    layout,
  };
}

export type AdvanceOutcome = "advanced" | "complete" | "missing" | "noop";

export interface AdvanceReport {
  sourceId: string;
  outcome: AdvanceOutcome;
  emittedChunkId: string | null;
  error?: string;
}

/**
 * Called once after a chunk completes. Emits the next chunk, or flips the
 * source to REVIEW when there is none.
 *
 * A replay of an old completion re-emits the immediate next chunk; the claim
 * compare-and-set makes the duplicate harmless. Cancelled chunks do not call
 * this at all: an operator decision stops the source rather than being papered
 * over by advancing past it.
 */
export async function advanceSource(
  deps: ProduceDeps,
  input: { sourceId: string; completedChunkId: string },
): Promise<AdvanceReport> {
  const chunk = await deps.store.loadChunk(input.completedChunkId);
  if (chunk === null || chunk.sourceId !== input.sourceId) {
    return {
      sourceId: input.sourceId,
      outcome: "missing",
      emittedChunkId: null,
      error: `chunk ${input.completedChunkId} does not belong to ${input.sourceId}`,
    };
  }

  const next = await deps.store.nextChunk(input.sourceId, chunk.index);
  if (next === null) {
    await deps.store.setSourceStatus(input.sourceId, "REVIEW");
    return {
      sourceId: input.sourceId,
      outcome: "complete",
      emittedChunkId: null,
    };
  }

  await deps.emit({ chunkId: next.id, attempts: 0 });
  return {
    sourceId: input.sourceId,
    outcome: "advanced",
    emittedChunkId: next.id,
  };
}
