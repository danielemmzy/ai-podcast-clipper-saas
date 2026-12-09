import test from "node:test";
import assert from "node:assert/strict";

import {
  advanceSource,
  canProduce,
  produceSource,
} from "../../src/lib/pipeline/producer.ts";
import type {
  ChunkEvent,
  ChunkRef,
  ChunkUpsert,
  ProducerSource,
  ProducerStore,
  SectionUpsert,
  SourceLifecycle,
} from "../../src/lib/pipeline/producer.ts";

const SEVEN_HOURS = 7 * 60 * 60;

/** In-memory `ProducerStore`; the Prisma adapter is tested by its shape, not SQL. */
class MemoryProducerStore implements ProducerStore {
  readonly sources = new Map<string, ProducerSource>();
  readonly sections = new Map<string, Map<number, { id: string }>>();
  readonly chunks = new Map<
    string,
    Map<number, { id: string; status: string }>
  >();
  readonly statusWrites: Array<{ sourceId: string; status: SourceLifecycle }> =
    [];

  seed(source: Partial<ProducerSource> & { id: string }): void {
    this.sources.set(source.id, {
      status: "READY",
      durationSec: SEVEN_HOURS,
      sectionSec: 7_200,
      chunkSec: 600,
      overlapSec: 30,
      ...source,
    });
  }

  async loadSource(sourceId: string): Promise<ProducerSource | null> {
    return this.sources.get(sourceId) ?? null;
  }

  async upsertSection(
    input: SectionUpsert,
  ): Promise<{ id: string; created: boolean }> {
    let byIndex = this.sections.get(input.sourceId);
    if (byIndex === undefined) {
      byIndex = new Map();
      this.sections.set(input.sourceId, byIndex);
    }
    const existing = byIndex.get(input.index);
    if (existing !== undefined) return { id: existing.id, created: false };
    const row = { id: `section-${input.index}` };
    byIndex.set(input.index, row);
    return { id: row.id, created: true };
  }

  async upsertChunk(
    input: ChunkUpsert,
  ): Promise<{ id: string; created: boolean }> {
    let byIndex = this.chunks.get(input.sourceId);
    if (byIndex === undefined) {
      byIndex = new Map();
      this.chunks.set(input.sourceId, byIndex);
    }
    const existing = byIndex.get(input.index);
    if (existing !== undefined) return { id: existing.id, created: false };
    const row = { id: `chunk-${input.index}`, status: "PENDING" };
    byIndex.set(input.index, row);
    return { id: row.id, created: true };
  }

  async setSourceStatus(
    sourceId: string,
    status: SourceLifecycle,
  ): Promise<void> {
    const source = this.sources.get(sourceId);
    if (source !== undefined) this.sources.set(sourceId, { ...source, status });
    this.statusWrites.push({ sourceId, status });
  }

  async firstUnfinishedChunk(sourceId: string): Promise<ChunkRef | null> {
    const byIndex = this.chunks.get(sourceId);
    if (byIndex === undefined) return null;
    for (const [index, row] of byIndex) {
      if (row.status !== "COMPLETED" && row.status !== "SKIPPED") {
        return { id: row.id, index };
      }
    }
    return null;
  }

  async nextChunk(sourceId: string, afterIndex: number): Promise<ChunkRef | null> {
    const byIndex = this.chunks.get(sourceId);
    if (byIndex === undefined) return null;
    for (const [index, row] of byIndex) {
      if (index > afterIndex) return { id: row.id, index };
    }
    return null;
  }

  async loadChunk(
    chunkId: string,
  ): Promise<{ id: string; sourceId: string; index: number } | null> {
    for (const [sourceId, byIndex] of this.chunks) {
      for (const [index, row] of byIndex) {
        if (row.id === chunkId) return { id: row.id, sourceId, index };
      }
    }
    return null;
  }

  markCompleted(chunkId: string): void {
    for (const byIndex of this.chunks.values()) {
      for (const row of byIndex.values()) {
        if (row.id === chunkId) row.status = "COMPLETED";
      }
    }
  }

  get chunkCount(): number {
    let total = 0;
    for (const byIndex of this.chunks.values()) total += byIndex.size;
    return total;
  }

  get sectionCount(): number {
    let total = 0;
    for (const byIndex of this.sections.values()) total += byIndex.size;
    return total;
  }
}

function recorder(): { events: ChunkEvent[]; emit: (event: ChunkEvent) => Promise<void> } {
  const events: ChunkEvent[] = [];
  return {
    events,
    emit: async (event: ChunkEvent) => {
      events.push(event);
    },
  };
}

/* -------------------------------------------------------------- production */

test("a 7 h source produces 4 sections, 42 chunks and one event", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  const report = await produceSource(
    { store, emit: emitted.emit },
    "source-1",
  );

  assert.equal(report.outcome, "produced");
  assert.equal(report.sections, 4);
  assert.equal(report.chunks, 42);
  assert.equal(report.created, 46);
  assert.equal(store.sectionCount, 4);
  assert.equal(store.chunkCount, 42);

  // Exactly one chunk event, for the first chunk, at attempt 0.
  assert.deepEqual(report.emittedChunkId, "chunk-0");
  assert.deepEqual(emitted.events, [{ chunkId: "chunk-0", attempts: 0 }]);

  // The commit point: SCANNING only after every row exists.
  assert.equal(store.sources.get("source-1")!.status, "SCANNING");
});

test("a replay creates no rows and still emits exactly one event", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  const first = await produceSource({ store, emit: emitted.emit }, "source-1");
  const second = await produceSource({ store, emit: emitted.emit }, "source-1");

  assert.equal(first.created, 46);
  assert.equal(second.created, 0);
  assert.equal(second.outcome, "resumed");
  assert.equal(store.sectionCount, 4);
  assert.equal(store.chunkCount, 42);
  assert.deepEqual(emitted.events, [
    { chunkId: "chunk-0", attempts: 0 },
    { chunkId: "chunk-0", attempts: 0 },
  ]);
});

test("a resume emits the first unfinished chunk, not the first chunk", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  await produceSource({ store, emit: emitted.emit }, "source-1");
  store.markCompleted("chunk-0");
  store.markCompleted("chunk-1");

  const resumed = await produceSource({ store, emit: emitted.emit }, "source-1");

  assert.equal(resumed.outcome, "resumed");
  assert.equal(resumed.created, 0);
  assert.equal(resumed.emittedChunkId, "chunk-2");
  assert.deepEqual(emitted.events.at(-1), { chunkId: "chunk-2", attempts: 0 });
});

test("a source that is already fully complete is flipped to REVIEW", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1", durationSec: SEVEN_HOURS });
  const emitted = recorder();

  await produceSource({ store, emit: emitted.emit }, "source-1");
  for (let index = 0; index < 42; index += 1) {
    store.markCompleted(`chunk-${index}`);
  }

  const report = await produceSource({ store, emit: emitted.emit }, "source-1");

  assert.equal(report.outcome, "complete");
  assert.equal(report.emittedChunkId, null);
  assert.equal(store.sources.get("source-1")!.status, "REVIEW");
});

/* ---------------------------------------------------------------- refusals */

test("only READY and SCANNING sources are produced", async () => {
  for (const status of [
    "CREATED",
    "PROBING",
    "PAUSED_QUOTA",
    "PAUSED_APPROVAL",
    "REVIEW",
    "RENDERING",
    "DONE",
    "FAILED",
  ] as const) {
    const store = new MemoryProducerStore();
    store.seed({ id: "source-1", status });
    const emitted = recorder();

    const report = await produceSource({ store, emit: emitted.emit }, "source-1");

    assert.equal(report.outcome, "refused", status);
    assert.equal(store.chunkCount, 0, status);
    assert.deepEqual(emitted.events, [], status);
  }

  assert.equal(canProduce("READY"), true);
  assert.equal(canProduce("SCANNING"), true);
});

test("a source with no usable duration is refused", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1", durationSec: null });
  const emitted = recorder();

  const report = await produceSource({ store, emit: emitted.emit }, "source-1");

  assert.equal(report.outcome, "refused");
  assert.match(report.error ?? "", /no measured duration/);
  assert.equal(store.chunkCount, 0);
});

test("an unknown source is reported, not invented", async () => {
  const store = new MemoryProducerStore();
  const emitted = recorder();

  const report = await produceSource({ store, emit: emitted.emit }, "nope");

  assert.equal(report.outcome, "missing");
  assert.deepEqual(emitted.events, []);
});

/* ---------------------------------------------------------------- advance */

test("completion advances to exactly the next chunk", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  await produceSource({ store, emit: emitted.emit }, "source-1");
  store.markCompleted("chunk-0");

  const report = await advanceSource(
    { store, emit: emitted.emit },
    { sourceId: "source-1", completedChunkId: "chunk-0" },
  );

  assert.equal(report.outcome, "advanced");
  assert.equal(report.emittedChunkId, "chunk-1");
  assert.deepEqual(emitted.events.at(-1), { chunkId: "chunk-1", attempts: 0 });
});

test("advancing past the last chunk flips the source to REVIEW", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  await produceSource({ store, emit: emitted.emit }, "source-1");
  store.markCompleted("chunk-41");

  const report = await advanceSource(
    { store, emit: emitted.emit },
    { sourceId: "source-1", completedChunkId: "chunk-41" },
  );

  assert.equal(report.outcome, "complete");
  assert.equal(report.emittedChunkId, null);
  assert.equal(store.sources.get("source-1")!.status, "REVIEW");
});

test("advance refuses a chunk that belongs to another source", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1" });
  const emitted = recorder();

  await produceSource({ store, emit: emitted.emit }, "source-1");

  const report = await advanceSource(
    { store, emit: emitted.emit },
    { sourceId: "source-2", completedChunkId: "chunk-0" },
  );

  assert.equal(report.outcome, "missing");
  assert.equal(store.sources.get("source-2"), undefined);
});

test("a source longer than seven hours is refused before any row is written", async () => {
  const store = new MemoryProducerStore();
  store.seed({ id: "source-1", durationSec: 25_201 });
  const emitted = recorder();

  const report = await produceSource({ store, emit: emitted.emit }, "source-1");

  assert.equal(report.outcome, "refused");
  assert.match(report.error ?? "", /7 hours/);
  assert.equal(store.chunkCount, 0);
  assert.equal(store.sectionCount, 0);
  assert.equal(emitted.events.length, 0);
});
