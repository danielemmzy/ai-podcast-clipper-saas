/**
 * The Twitch chat evidence boundary: no Neon, no B2, no Twitch.
 *
 * Every refusal is exercised, because the one thing that must never happen is a
 * chat failure breaking a chunk that already paid for a GPU run.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CHUNK_CHAT_KIND,
  createChatEvidenceService,
} from "../../src/server/chat-evidence.ts";
import type {
  ChatEvidenceDeps,
  ChatEvidenceObjects,
} from "../../src/server/chat-evidence.ts";
import type { SourceRegistry } from "../../src/lib/sources/types.ts";

const CHUNK_START = 600;
const CHUNK_END = 1200;

interface FakeDbState {
  chunk: {
    id: string;
    sourceId: string;
    startSec: number;
    endSec: number;
  } | null;
  source: { id: string; kind: string; url: string | null } | null;
  artifacts: Array<{
    id: string;
    chunkId: string;
    sourceId: string;
    kind: string;
    s3Key: string;
    bytes: bigint;
    sha256: string | null;
  }>;
}

function fakeDb(state: FakeDbState) {
  let nextId = 1;
  const db = {
    chunk: {
      async findUnique() {
        return state.chunk;
      },
    },
    source: {
      async findUnique() {
        return state.source;
      },
    },
    artifact: {
      async findFirst(args: {
        where: { chunkId?: string; kind?: string };
      }) {
        const rows = state.artifacts.filter(
          (row) =>
            (args.where.chunkId === undefined ||
              row.chunkId === args.where.chunkId) &&
            (args.where.kind === undefined || row.kind === args.where.kind),
        );
        return rows.length === 0 ? null : { ...rows[rows.length - 1]! };
      },
      async create(args: {
        data: {
          sourceId: string;
          chunkId: string;
          kind: string;
          s3Key: string;
          bytes: bigint;
          sha256: string | null;
        };
      }) {
        const row = { id: `artifact-${nextId++}`, ...args.data };
        state.artifacts.push(row);
        return row;
      },
      async update(args: {
        where: { id: string };
        data: { s3Key: string; bytes: bigint; sha256: string | null };
      }) {
        const row = state.artifacts.find((item) => item.id === args.where.id);
        if (row !== undefined) Object.assign(row, args.data);
        return row;
      },
    },
  };
  return db as unknown as ChatEvidenceDeps["db"];
}

function fakeObjects(store = new Map<string, string>()): {
  objects: ChatEvidenceObjects;
  store: Map<string, string>;
  failWrite: { value: boolean };
} {
  const failWrite = { value: false };
  return {
    store,
    failWrite,
    objects: {
      async readText(key: string) {
        const value = store.get(key);
        if (value === undefined) throw new Error(`no object ${key}`);
        return value;
      },
      async writeText(key: string, body: string) {
        if (failWrite.value) throw new Error("storage refused");
        store.set(key, body);
      },
    },
  };
}

function fakeRegistry(options: {
  chatReplay: boolean;
  offsets?: number[] | null;
  throws?: boolean;
}): { registry: SourceRegistry; calls: Array<{ sourceId: string; windows: unknown }> } {
  const calls: Array<{ sourceId: string; windows: unknown }> = [];
  const registry = {
    capabilities() {
      return { probe: true, range: true, chatReplay: options.chatReplay };
    },
    async fetchChat(
      _kind: string,
      request: { sourceId: string; windows: readonly unknown[] },
    ) {
      calls.push({ sourceId: request.sourceId, windows: request.windows });
      if (options.throws === true) throw new Error("429 too many requests");
      return options.offsets === undefined ? null : options.offsets;
    },
  };
  return { registry: registry as unknown as SourceRegistry, calls };
}

function baseState(overrides: Partial<FakeDbState> = {}): FakeDbState {
  return {
    chunk: {
      id: "chunk-2",
      sourceId: "source-1",
      startSec: CHUNK_START,
      endSec: CHUNK_END,
    },
    source: {
      id: "source-1",
      kind: "TWITCH",
      url: "https://www.twitch.tv/videos/2929918154",
    },
    artifacts: [],
    ...overrides,
  };
}

describe("refreshChunkChat", () => {
  it("stores normalised buckets and an artefact row", async () => {
    const state = baseState();
    const { objects, store } = fakeObjects();
    const { registry } = fakeRegistry({
      chatReplay: true,
      offsets: [601, 602, 611],
    });

    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.messageCount, 3);
    assert.equal(outcome.stored, true);
    assert.deepEqual(
      outcome.buckets.map((b) => [b.atSec, b.count]),
      [
        [600, 2],
        [610, 1],
      ],
    );
    assert.equal(state.artifacts.length, 1);
    assert.equal(state.artifacts[0]?.kind, CHUNK_CHAT_KIND);
    assert.equal(state.artifacts[0]?.s3Key, "chunks/chunk-2/chat.json");
    assert.ok(store.has("chunks/chunk-2/chat.json"));
  });

  it("asks for exactly this chunk's half-open window", async () => {
    const state = baseState();
    const { objects } = fakeObjects();
    const { registry, calls } = fakeRegistry({ chatReplay: true, offsets: [700] });

    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });
    await service.refreshChunkChat("chunk-2");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.sourceId, "source-1");
    assert.deepEqual(calls[0]?.windows, [
      { startSec: CHUNK_START, endSec: CHUNK_END },
    ]);
  });

  it("is idempotent: a second run updates the same artefact row", async () => {
    const state = baseState();
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [601] });

    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });
    await service.refreshChunkChat("chunk-2");
    await service.refreshChunkChat("chunk-2");

    assert.equal(state.artifacts.length, 1);
  });

  it("reports a chunk that does not exist", async () => {
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [] });
    const service = createChatEvidenceService({
      db: fakeDb(baseState({ chunk: null })),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "CHUNK_MISSING");
  });

  it("refuses a non-Twitch source without calling the fetcher", async () => {
    const state = baseState({
      source: { id: "source-1", kind: "YOUTUBE", url: "https://youtu.be/abc" },
    });
    const { objects } = fakeObjects();
    const { registry, calls } = fakeRegistry({ chatReplay: true, offsets: [1] });
    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "NOT_TWITCH");
    assert.equal(calls.length, 0);
  });

  it("refuses cleanly when no Client-ID is configured", async () => {
    const { objects } = fakeObjects();
    const { registry, calls } = fakeRegistry({ chatReplay: false, offsets: [1] });
    const service = createChatEvidenceService({
      db: fakeDb(baseState()),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "CHAT_DISABLED");
    assert.equal(calls.length, 0);
  });

  it("treats an unavailable replay as a refusal, not an error", async () => {
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: null });
    const service = createChatEvidenceService({
      db: fakeDb(baseState()),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "CHAT_UNAVAILABLE");
    assert.doesNotMatch(outcome.message, /2929918154/);
  });

  it("treats a transport failure as a refusal", async () => {
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, throws: true });
    const service = createChatEvidenceService({
      db: fakeDb(baseState()),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "CHAT_UNAVAILABLE");
  });

  it("records a silent VOD without writing an object", async () => {
    const state = baseState();
    const { objects, store } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [] });
    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.messageCount, 0);
    assert.equal(outcome.stored, false);
    assert.equal(store.size, 0);
    assert.equal(state.artifacts.length, 0);
  });

  it("never writes an artefact row when the object write fails", async () => {
    const state = baseState();
    const fake = fakeObjects();
    fake.failWrite.value = true;
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [601] });
    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects: fake.objects,
    });
    const outcome = await service.refreshChunkChat("chunk-2");
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.code, "STORE_UNAVAILABLE");
    assert.equal(state.artifacts.length, 0);
  });
});

describe("loadChunkChat", () => {
  it("reads back what refreshChunkChat stored", async () => {
    const state = baseState();
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({
      chatReplay: true,
      offsets: [601, 601, 611],
    });
    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });

    await service.refreshChunkChat("chunk-2");
    const loaded = await service.loadChunkChat("chunk-2");

    assert.deepEqual(loaded, [
      { atSec: 600, count: 2 },
      { atSec: 610, count: 1 },
    ]);
  });

  it("returns null when nothing was stored", async () => {
    const { objects } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [] });
    const service = createChatEvidenceService({
      db: fakeDb(baseState()),
      registry,
      objects,
    });
    assert.equal(await service.loadChunkChat("chunk-2"), null);
  });

  it("returns null when the stored object is missing or malformed", async () => {
    const state = baseState({
      artifacts: [
        {
          id: "artifact-1",
          chunkId: "chunk-2",
          sourceId: "source-1",
          kind: CHUNK_CHAT_KIND,
          s3Key: "chunks/chunk-2/chat.json",
          bytes: 10n,
          sha256: null,
        },
      ],
    });
    const { objects, store } = fakeObjects();
    const { registry } = fakeRegistry({ chatReplay: true, offsets: [] });
    const service = createChatEvidenceService({
      db: fakeDb(state),
      registry,
      objects,
    });

    // Object absent entirely.
    assert.equal(await service.loadChunkChat("chunk-2"), null);

    // Object present but not a valid chat payload.
    store.set("chunks/chunk-2/chat.json", JSON.stringify({ chat: [{ atSec: "x" }] }));
    assert.equal(await service.loadChunkChat("chunk-2"), null);

    store.set("chunks/chunk-2/chat.json", "not json");
    assert.equal(await service.loadChunkChat("chunk-2"), null);
  });
});
