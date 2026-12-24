/**
 * The drafting boundary: reading evidence, and persisting what the planner
 * decided. No Neon, no B2, no Gemini — every dependency is a fake, so these
 * tests prove the wiring rather than the cloud.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChatBucket } from "../../src/lib/contracts.ts";
import { createDraftService } from "../../src/server/draft-service.ts";
import type { ObjectReader } from "../../src/server/draft-service.ts";
import {
  createS3ObjectReader,
  resolveDiscoveryClient,
} from "../../src/server/draft-wiring.ts";
import type { DiscoveryClient } from "../../src/lib/pipeline/discovery.ts";

const CHUNK_START = 600;
const CHUNK_END = 1200;

function storedTranscript(chunkId = "chunk-1") {
  return JSON.stringify({
    chunkId,
    sourceId: "source-1",
    startSec: CHUNK_START,
    endSec: CHUNK_END,
    words: Array.from({ length: 10 }, (_, index) => ({
      word: `w${index}`,
      start: index + 1,
      end: index + 1.4,
    })),
  });
}

function storedObservations(chunkId = "chunk-1") {
  return JSON.stringify({
    chunkId,
    sceneCuts: [CHUNK_START + 100],
    loudness: [{ atSec: CHUNK_START + 100, rmsDbfs: -14 }],
  });
}

function chunkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "chunk-1",
    sourceId: "source-1",
    index: 0,
    startSec: CHUNK_START,
    endSec: CHUNK_END,
    status: "COMPLETED",
    transcriptKey: "chunks/0/transcript.json",
    transcriptHash: "hash",
    wordCount: 10,
    observationsKey: "chunks/0/observations.json",
    verifiedAt: new Date(1_700_000_000_000),
    ...overrides,
  };
}

function sourceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "source-1",
    durationSec: 3600,
    brief: null,
    category: null,
    targetClips: 5,
    minClipSec: 20,
    maxClipSec: 45,
    maxPerChunk: 3,
    maxCandidates: 40,
    ...overrides,
  };
}

function discoveryReturning(candidates: readonly unknown[]): DiscoveryClient {
  return {
    model: "gemini-3-flash-preview",
    exhausted: false,
    retryAfterSec: null,
    async discover(context) {
      return {
        chunkId: context.chunkId,
        model: "gemini-3-flash-preview",
        candidates: candidates as never,
        dropped: [],
      };
    },
  };
}

function oneDraft() {
  return {
    startSec: CHUNK_START + 60,
    endSec: CHUNK_START + 90,
    hook: "the turn",
    title: "The turn",
    description: "A self-contained story.",
    category: "dramatic",
    signals: {
      transcript: 0.8,
      audio: 0.8,
      visual: 0.3,
      chat: 0,
      modelConfidence: 0.8,
    },
    confidence: 0.8,
    evidence: { transcript: "and then" },
  };
}

interface Harness {
  service: ReturnType<typeof createDraftService>;
  savedSelections: unknown[];
  audits: unknown[];
  objectReads: string[];
}

function harness(options: {
  chunk?: Record<string, unknown> | null;
  source?: Record<string, unknown> | null;
  objects?: Record<string, string>;
  discovery?: DiscoveryClient;
  existingOutsideChunks?: number;
  saveResult?: {
    ok: boolean;
    accepted?: number;
    dropped?: number;
    code?: string;
  };
  loadChat?: (chunkId: string) => Promise<readonly ChatBucket[] | null>;
  onContext?: (context: { observations: unknown }) => void;
}): Harness {
  const savedSelections: unknown[] = [];
  const audits: unknown[] = [];
  const objectReads: string[] = [];
  const objects: Record<string, string> = options.objects ?? {
    "chunks/0/transcript.json": storedTranscript(),
    "chunks/0/observations.json": storedObservations(),
  };

  const reader: ObjectReader = {
    async readText(key) {
      objectReads.push(key);
      const value = objects[key];
      if (value === undefined) throw new Error(`missing object ${key}`);
      return value;
    },
  };

  const db = {
    chunk: {
      findUnique: async () =>
        options.chunk === null ? null : (options.chunk ?? chunkRow()),
      update: async () => ({}),
    },
    source: {
      findUnique: async () =>
        options.source === null ? null : (options.source ?? sourceRow()),
    },
    candidate: {
      count: async () => options.existingOutsideChunks ?? 0,
    },
  };

  const service = createDraftService({
    db: db as never,
    objects: reader,
    resolveDiscovery: () =>
      options.discovery ?? discoveryReturning([oneDraft()]),
    ...(options.loadChat === undefined ? {} : { loadChat: options.loadChat }),
    saveSelection: async (input) => {
      savedSelections.push(input);
      const result = options.saveResult ?? {
        ok: true,
        accepted: 1,
        dropped: 0,
      };
      return result.ok
        ? ({
            ok: true,
            accepted: result.accepted ?? 1,
            dropped: result.dropped ?? 0,
            replacedChunks: [],
            remaining: 39,
          } as never)
        : ({
            ok: false,
            code: result.code ?? "SOURCE_NOT_FOUND",
            message: "refused",
          } as never);
    },
    audit: async (event) => {
      audits.push(event);
    },
  });

  return { service, savedSelections, audits, objectReads };
}

describe("draft service", () => {
  it("drafts a verified chunk and writes the selection", async () => {
    const { service, savedSelections, audits } = harness({});

    const outcome = await service.draftChunk("chunk-1");

    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.value.accepted, 1);
    assert.equal(outcome.value.model, "gemini-3-flash-preview");
    assert.equal(savedSelections.length, 1);
    const saved = savedSelections[0] as {
      sourceId: string;
      rewriteChunkIds: string[];
      selection: { selected: unknown[] };
    };
    assert.equal(saved.sourceId, "source-1");
    assert.deepEqual(saved.rewriteChunkIds, ["chunk-1"]);
    assert.equal(saved.selection.selected.length, 1);
    assert.equal(audits.length, 1);
  });

  it("records an audit row that carries the run's numbers", async () => {
    const { service, audits } = harness({});
    await service.draftChunk("chunk-1");
    const audit = audits[0] as {
      action: string;
      actor: string;
      detail: Record<string, unknown>;
    };
    assert.equal(audit.action, "candidates.drafted");
    assert.equal(audit.actor, "system:drafting");
    assert.equal(audit.detail.chunkId, "chunk-1");
    assert.equal(audit.detail.written, 1);
  });

  it("refuses a chunk that is gone", async () => {
    const { service } = harness({ chunk: null });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "CHUNK_MISSING");
  });

  it("refuses a chunk whose source is gone", async () => {
    const { service } = harness({ source: null });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "SOURCE_MISSING");
  });

  it("refuses a chunk with no transcript key before reading storage", async () => {
    const { service, objectReads } = harness({
      chunk: chunkRow({ transcriptKey: null }),
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "CHUNK_NOT_VERIFIED");
    assert.equal(objectReads.length, 0);
  });

  it("refuses an unreadable transcript instead of drafting from an empty one", async () => {
    const { service, savedSelections } = harness({
      objects: { "chunks/0/transcript.json": "not json" },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "TRANSCRIPT_UNREADABLE");
    assert.equal(savedSelections.length, 0);
  });

  it("refuses observations that belong to another chunk", async () => {
    const { service, savedSelections } = harness({
      objects: {
        "chunks/0/transcript.json": storedTranscript(),
        "chunks/0/observations.json": storedObservations("chunk-9"),
      },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(
      outcome.ok === false && outcome.code,
      "OBSERVATIONS_UNREADABLE",
    );
    assert.equal(savedSelections.length, 0);
  });

  it("refuses unreadable observations rather than grounding against nothing", async () => {
    const { service } = harness({
      objects: {
        "chunks/0/transcript.json": storedTranscript(),
        "chunks/0/observations.json": "{}",
      },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(
      outcome.ok === false && outcome.code,
      "OBSERVATIONS_UNREADABLE",
    );
  });

  it("drafts a transcript-only chunk when the worker produced no observations", async () => {
    const { service } = harness({
      chunk: chunkRow({ observationsKey: null }),
      objects: { "chunks/0/transcript.json": storedTranscript() },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
  });

  it("reports what the store actually wrote when the source cap drops rows", async () => {
    // The cap is enforced transactionally inside `saveSelection`, not here, so
    // the service must report the store's count rather than its own hopes.
    const { service } = harness({
      existingOutsideChunks: 40,
      saveResult: { ok: true, accepted: 0, dropped: 1 },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.ok === true && outcome.value.accepted, 0);
  });

  it("reports a refused write as store-unavailable, not success", async () => {
    const { service, audits } = harness({
      saveResult: { ok: false, code: "SOURCE_NOT_FOUND" },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "STORE_UNAVAILABLE");
    assert.equal(audits.length, 0);
  });

  it("surfaces a consent refusal without touching the store", async () => {
    const { service, savedSelections } = harness({
      discovery: {
        model: "gemini-3-flash-preview",
        exhausted: false,
        retryAfterSec: null,
        async discover() {
          const { ConsentRequiredError } = await import(
            "../../src/lib/pipeline/discovery.ts"
          );
          throw new ConsentRequiredError();
        },
      },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.code, "CONSENT_REQUIRED");
    assert.equal(savedSelections.length, 0);
  });

  function chatClaimDraft() {
    return {
      ...oneDraft(),
      // A claim the model made about chat reaction. Only measured chat can keep
      // it above the grounding threshold.
      signals: { ...oneDraft().signals, chat: 0.9 },
    };
  }

  async function savedChatSignal(
    loadChat: ((chunkId: string) => Promise<readonly ChatBucket[] | null>) | undefined,
  ): Promise<number | null> {
    const { service, savedSelections } = harness({
      ...(loadChat === undefined ? {} : { loadChat }),
      discovery: discoveryReturning([chatClaimDraft()]),
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
    const saved = savedSelections[0] as {
      selection: { selected: Array<{ signals: { chat: number } }> };
    };
    return saved.selection.selected[0]?.signals.chat ?? null;
  }

  it("keeps a chat signal that stored Twitch evidence supports", async () => {
    const chat: ChatBucket[] = [{ atSec: CHUNK_START + 70, count: 12 }];
    const withEvidence = await savedChatSignal(async () => chat);
    assert.equal(withEvidence, 0.9);
  });

  it("halves a chat signal when no chat evidence exists", async () => {
    const without = await savedChatSignal(undefined);
    assert.equal(without, 0.45);
  });

  it("drafts unchanged when chat evidence is missing", async () => {
    const { service } = harness({ loadChat: async () => null });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
  });

  it("never fails a draft because chat evidence could not be read", async () => {
    const { service } = harness({
      loadChat: async () => {
        throw new Error("twitch is down");
      },
    });
    const outcome = await service.draftChunk("chunk-1");
    assert.equal(outcome.ok, true);
  });
});

describe("discovery wiring", () => {
  const okFetch = async () => new Response("", { status: 200 });

  it("refuses to build a client without consent before any network call", () => {
    let calls = 0;
    const countedFetch = async () => {
      calls += 1;
      return new Response("", { status: 200 });
    };
    assert.throws(
      () =>
        resolveDiscoveryClient({ apiKey: "key", consented: false }, countedFetch),
      /GEMINI_ANALYSIS_CONSENT/,
    );
    assert.equal(calls, 0);
  });

  it("refuses to build a client without a key before any network call", () => {
    let calls = 0;
    const countedFetch = async () => {
      calls += 1;
      return new Response("", { status: 200 });
    };
    assert.throws(
      () =>
        resolveDiscoveryClient({ apiKey: undefined, consented: true }, countedFetch),
      /GEMINI_API_KEY/,
    );
    assert.equal(calls, 0);
  });

  it("refuses a whitespace-only key", () => {
    assert.throws(
      () => resolveDiscoveryClient({ apiKey: "   ", consented: true }, okFetch),
      /GEMINI_API_KEY/,
    );
  });

  it("builds the free-tier client once consent and a key are present", () => {
    const client = resolveDiscoveryClient(
      { apiKey: "key", consented: true },
      okFetch,
    );
    assert.equal(client.model, "gemini-3-flash-preview");
    assert.equal(client.exhausted, false);
  });

  it("uses the configured model and rejects an invalid one", () => {
    const configured = resolveDiscoveryClient(
      { apiKey: "key", consented: true, model: "gemini-3-flash-preview" },
      okFetch,
    );
    assert.equal(configured.model, "gemini-3-flash-preview");
    assert.throws(
      () =>
        resolveDiscoveryClient(
          { apiKey: "key", consented: true, model: "bad model/name" },
          okFetch,
        ),
      /model id/,
    );
  });

  it("forwards the usage recorder into the client", async () => {
    const body = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  candidates: [
                    {
                      startSec: CHUNK_START + 60,
                      endSec: CHUNK_START + 90,
                      hook: "the turn",
                      title: "The turn",
                      description: "A self-contained story.",
                      category: "dramatic",
                      signals: {
                        transcript: 0.8,
                        audio: 0.8,
                        visual: 0.3,
                        chat: 0,
                        modelConfidence: 0.8,
                      },
                      confidence: 0.8,
                      evidence: { transcript: "and then" },
                    },
                  ],
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 700, candidatesTokenCount: 90 },
    });

    const seen: number[] = [];
    const client = resolveDiscoveryClient(
      { apiKey: "key", consented: true },
      async () => new Response(body, { status: 200 }),
      (usage) => {
        seen.push(usage.totalTokens);
      },
    );

    await client.discover({
      chunkId: "chunk-1",
      startSec: CHUNK_START,
      endSec: CHUNK_END,
      durationSec: 7_200,
      transcript: "[00:10:00] and then everything changed.",
      minClipSec: 20,
      maxClipSec: 45,
    });

    assert.deepEqual(seen, [790]);
  });
});

describe("s3 object reader", () => {
  it("returns the object body as text", async () => {
    const reader = createS3ObjectReader({
      bucket: "bucket",
      client: {
        send: async () => ({
          Body: { transformToString: async () => "hello" },
        }),
      } as never,
    });
    assert.equal(await reader.readText("key"), "hello");
  });

  it("refuses an object with no body", async () => {
    const reader = createS3ObjectReader({
      bucket: "bucket",
      client: { send: async () => ({ Body: null }) } as never,
    });
    await assert.rejects(() => reader.readText("key"), /no body/);
  });
});
