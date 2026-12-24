/**
 * The first pass: a verified chunk becomes candidate drafts.
 *
 * These tests pin the ordering that matters — verified evidence, then the
 * model, then grounding, then caps — and the refusals that must never be
 * turned into rows. The discovery client is a fake: no network, no key.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  CandidateDraft,
  ChunkObservations,
} from "../../src/lib/contracts.ts";
import {
  ConsentRequiredError,
  QuotaExhaustedError,
} from "../../src/lib/pipeline/discovery.ts";
import type {
  DiscoveryClient,
  DiscoveryContext,
} from "../../src/lib/pipeline/discovery.ts";
import {
  formatTranscriptForPrompt,
  groundDraftSignals,
  LOUD_WINDOW_DBFS,
  planDrafting,
  PROMPT_LINE_SEC,
} from "../../src/lib/pipeline/drafting.ts";
import type {
  DraftingChunk,
  DraftingSource,
} from "../../src/lib/pipeline/drafting.ts";
import type { ChunkTranscript } from "../../src/lib/pipeline/transcript.ts";

const CHUNK_START = 600;
const CHUNK_END = 1200;

function draft(
  startSec: number,
  endSec: number,
  overrides: Partial<CandidateDraft> = {},
): CandidateDraft {
  return {
    startSec,
    endSec,
    hook: "the moment the argument flips",
    title: "The flip",
    description: "A complete story with a turn at the end.",
    category: "dramatic",
    signals: {
      transcript: 0.8,
      audio: 0.7,
      visual: 0.2,
      chat: 0,
      modelConfidence: 0.75,
    },
    confidence: 0.75,
    evidence: { transcript: "and then he said it" },
    ...overrides,
  };
}

function chunk(overrides: Partial<DraftingChunk> = {}): DraftingChunk {
  return {
    id: "chunk-1",
    sourceId: "source-1",
    index: 0,
    startSec: CHUNK_START,
    endSec: CHUNK_END,
    status: "COMPLETED",
    transcriptKey: "sources/source-1/chunks/0/transcript.json",
    transcriptHash: "hash",
    wordCount: 40,
    observationsKey: "sources/source-1/chunks/0/observations.json",
    verifiedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function source(overrides: Partial<DraftingSource> = {}): DraftingSource {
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

/** Twelve words a second apart, all inside the chunk. */
function transcript(overrides: Partial<ChunkTranscript> = {}): ChunkTranscript {
  const words = Array.from({ length: 12 }, (_, index) => ({
    word: `w${index}`,
    start: index + 1,
    end: index + 1.5,
  }));
  return {
    chunkId: "chunk-1",
    sourceId: "source-1",
    startSec: CHUNK_START,
    endSec: CHUNK_END,
    words,
    ...overrides,
  };
}

function observations(
  overrides: Partial<ChunkObservations> = {},
): ChunkObservations {
  return {
    chunkId: "chunk-1",
    sceneCuts: [CHUNK_START + 100],
    loudness: [
      { atSec: CHUNK_START + 100, rmsDbfs: -12 },
      { atSec: CHUNK_START + 500, rmsDbfs: -40 },
    ],
    ...overrides,
  };
}

function fakeDiscovery(
  candidates: readonly CandidateDraft[],
  options: {
    notes?: string;
    dropped?: readonly CandidateDraft[];
    onCall?: (context: DiscoveryContext) => void;
  } = {},
): DiscoveryClient {
  return {
    model: "gemini-3-flash-preview",
    exhausted: false,
    retryAfterSec: null,
    async discover(context) {
      options.onCall?.(context);
      return {
        chunkId: context.chunkId,
        model: "gemini-3-flash-preview",
        candidates: [...candidates],
        dropped: [...(options.dropped ?? [])],
        ...(options.notes === undefined ? {} : { notes: options.notes }),
      };
    },
  };
}

function throwingDiscovery(error: Error): DiscoveryClient {
  return {
    model: "gemini-3-flash-preview",
    exhausted: false,
    retryAfterSec: null,
    async discover() {
      throw error;
    },
  };
}

describe("formatTranscriptForPrompt", () => {
  it("emits global timestamps, not chunk-local ones", () => {
    const text = formatTranscriptForPrompt(transcript());
    assert.match(text, /^\[601-608\.5\] w0 w1/);
    assert.match(text, /\n\[609-612\.5\] w8 w9/);
  });

  it("splits lines at the requested interval", () => {
    const words = Array.from({ length: 30 }, (_, index) => ({
      word: `w${index}`,
      start: index,
      end: index + 0.4,
    }));
    const text = formatTranscriptForPrompt(
      transcript({ chunkId: "chunk-1", words }),
      PROMPT_LINE_SEC,
    );
    const lines = text.split("\n");
    // 30 words at one second each, bucketed every 8 s.
    assert.equal(lines.length, 4);
    assert.match(lines[0]!, /^\[600-607\.4\]/);
    assert.match(lines[1]!, /^\[608-615\.4\]/);
  });

  it("returns an empty string for an empty transcript", () => {
    assert.equal(formatTranscriptForPrompt(transcript({ words: [] })), "");
  });

  it("refuses a non-positive line interval", () => {
    assert.throws(() => formatTranscriptForPrompt(transcript(), 0), RangeError);
  });
});

describe("groundDraftSignals", () => {
  it("halves an audio claim that no loud sample supports", () => {
    const { draft: grounded, adjustments } = groundDraftSignals(
      draft(CHUNK_START + 200, CHUNK_START + 230),
      observations(),
    );
    assert.equal(adjustments, 1);
    assert.equal(grounded.signals.audio, 0.35);
    assert.equal(grounded.signals.transcript, 0.8);
  });

  it("leaves an audio claim a loud window supports", () => {
    const { draft: grounded, adjustments } = groundDraftSignals(
      draft(CHUNK_START + 90, CHUNK_START + 130),
      observations(),
    );
    assert.equal(adjustments, 0);
    assert.equal(grounded.signals.audio, 0.7);
  });

  it("halves a visual claim with no scene cut in the window", () => {
    const claim = draft(CHUNK_START + 200, CHUNK_START + 230, {
      signals: {
        transcript: 0.5,
        audio: 0.1,
        visual: 0.9,
        chat: 0,
        modelConfidence: 0.5,
      },
    });
    const { draft: grounded, adjustments } = groundDraftSignals(
      claim,
      observations(),
    );
    assert.equal(adjustments, 1);
    assert.equal(grounded.signals.visual, 0.45);
  });

  it("halves a chat claim when no chat was measured at all", () => {
    const claim = draft(CHUNK_START + 90, CHUNK_START + 130, {
      signals: {
        transcript: 0.5,
        audio: 0,
        visual: 0,
        chat: 0.8,
        modelConfidence: 0.5,
      },
    });
    const { draft: grounded, adjustments } = groundDraftSignals(
      claim,
      observations(),
    );
    assert.equal(adjustments, 1);
    assert.equal(grounded.signals.chat, 0.4);
  });

  it("changes nothing when observations are missing", () => {
    const claim = draft(CHUNK_START + 200, CHUNK_START + 230);
    const { draft: grounded, adjustments } = groundDraftSignals(claim, null);
    assert.equal(adjustments, 0);
    assert.equal(grounded, claim);
  });

  it("treats the threshold as loud enough to keep the claim", () => {
    const { adjustments } = groundDraftSignals(
      draft(CHUNK_START + 90, CHUNK_START + 130),
      observations({
        loudness: [{ atSec: CHUNK_START + 100, rmsDbfs: LOUD_WINDOW_DBFS }],
      }),
    );
    // The scene cut in the fixture also falls inside the window, so nothing is
    // discounted: exactly at the threshold is still loud enough.
    assert.equal(adjustments, 0);
  });
});

describe("planDrafting refusals", () => {
  const base = {
    source: source(),
    transcript: transcript(),
    discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)]),
    existingOutsideChunks: 0,
  };

  it("refuses a chunk with no verified transcript", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk({ verifiedAt: null }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "CHUNK_NOT_VERIFIED");
  });

  it("refuses a chunk with no transcript key", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk({ transcriptKey: null }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "CHUNK_NOT_VERIFIED");
  });

  it("refuses a transcript that belongs to another chunk", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      transcript: transcript({ chunkId: "chunk-9" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "TRANSCRIPT_MISMATCH");
  });

  it("refuses a transcript that reaches outside the chunk", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      transcript: transcript({ endSec: CHUNK_END + 5 }),
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.ok === false && result.code,
      "TRANSCRIPT_OUTSIDE_CHUNK",
    );
  });

  it("refuses a transcript with no words", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      transcript: transcript({ words: [] }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "TRANSCRIPT_MISMATCH");
  });

  it("refuses an impossible clip window", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      source: source({ minClipSec: 60, maxClipSec: 30 }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "CLIP_WINDOW_INVALID");
  });

  it("reports missing consent as its own code, not a generic failure", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      discovery: throwingDiscovery(new ConsentRequiredError()),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "CONSENT_REQUIRED");
  });

  it("reports an exhausted free quota with its retry hint", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      discovery: throwingDiscovery(new QuotaExhaustedError(120)),
    });
    assert.equal(result.ok, false);
    if (result.ok === false) {
      assert.equal(result.code, "QUOTA_EXHAUSTED");
      assert.equal(result.retryAfterSec, 120);
    }
  });

  it("treats zero proposals as an honest empty result", async () => {
    const result = await planDrafting({
      ...base,
      chunk: chunk(),
      discovery: fakeDiscovery([]),
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "NO_CANDIDATES");
  });
});

describe("planDrafting output", () => {
  it("sends global chunk bounds and the source clip window to the model", async () => {
    let seen: DiscoveryContext | undefined;
    const result = await planDrafting({
      chunk: chunk(),
      source: source({ brief: "find the funny bits", category: "comedy" }),
      transcript: transcript(),
      discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)], {
        onCall: (context) => (seen = context),
      }),
      existingOutsideChunks: 0,
    });

    assert.equal(result.ok, true);
    assert.equal(seen?.startSec, CHUNK_START);
    assert.equal(seen?.endSec, CHUNK_END);
    assert.equal(seen?.brief, "find the funny bits");
    assert.equal(seen?.category, "comedy");
    assert.equal(seen?.minClipSec, 20);
    assert.equal(seen?.maxClipSec, 45);
    assert.equal(seen?.maxPerChunk, 3);
    assert.match(seen?.transcript ?? "", /\[601-608\.5\] w0/);
  });

  it("never lowers the hard per-chunk ceiling, even when the source asks", async () => {
    let seen: DiscoveryContext | undefined;
    await planDrafting({
      chunk: chunk(),
      source: source({ maxPerChunk: 9 }),
      transcript: transcript(),
      discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)], {
        onCall: (context) => (seen = context),
      }),
      existingOutsideChunks: 0,
    });
    assert.equal(seen?.maxPerChunk, 3);
  });

  it("writes at most three rows for one chunk", async () => {
    const candidates = [
      draft(CHUNK_START + 60, CHUNK_START + 90),
      draft(CHUNK_START + 200, CHUNK_START + 230),
      draft(CHUNK_START + 400, CHUNK_START + 430),
      draft(CHUNK_START + 700, CHUNK_START + 730),
    ];
    const result = await planDrafting({
      chunk: chunk(),
      source: source(),
      transcript: transcript(),
      discovery: fakeDiscovery(candidates),
      existingOutsideChunks: 0,
    });

    assert.equal(result.ok, true);
    if (!result.ok) assert.fail("expected a successful plan");
    assert.equal(result.plan.selection.selected.length, 3);
    assert.equal(result.plan.plan.accepted.length, 3);
    assert.equal(result.plan.asrCalls, 0);
    assert.deepEqual(result.plan.rewrittenChunks, ["chunk-1"]);
  });

  it("writes nothing when the source already holds its candidate cap", async () => {
    const result = await planDrafting({
      chunk: chunk(),
      source: source({ maxCandidates: 40 }),
      transcript: transcript(),
      discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)]),
      existingOutsideChunks: 40,
    });

    assert.equal(result.ok, true);
    if (!result.ok) assert.fail("expected a successful plan");
    assert.equal(result.plan.plan.accepted.length, 0);
    assert.equal(result.plan.plan.dropped.length, 1);
    assert.match(result.plan.note, /40-candidate source cap/);
  });

  it("grounds claims before they can rank", async () => {
    const result = await planDrafting({
      chunk: chunk(),
      source: source(),
      transcript: transcript(),
      observations: observations({ loudness: [], sceneCuts: [] }),
      discovery: fakeDiscovery([draft(CHUNK_START + 200, CHUNK_START + 230)]),
      existingOutsideChunks: 0,
    });

    assert.equal(result.ok, true);
    if (!result.ok) assert.fail("expected a successful plan");
    assert.equal(result.plan.groundedAdjustments, 1);
    const selected = result.plan.selection.selected[0];
    assert.equal(selected?.signals.audio, 0.35);
  });

  it("carries the model note through for the audit row", async () => {
    const result = await planDrafting({
      chunk: chunk(),
      source: source(),
      transcript: transcript(),
      discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)], {
        notes: "one strong moment",
      }),
      existingOutsideChunks: 0,
    });
    if (!result.ok) assert.fail("expected a successful plan");
    assert.equal(result.plan.modelNotes, "one strong moment");
  });

  it("reports how many valid proposals the per-chunk cap dropped", async () => {
    const result = await planDrafting({
      chunk: chunk(),
      source: source(),
      transcript: transcript(),
      discovery: fakeDiscovery([draft(CHUNK_START + 60, CHUNK_START + 90)], {
        dropped: [draft(CHUNK_START + 300, CHUNK_START + 330)],
      }),
      existingOutsideChunks: 0,
    });
    if (!result.ok) assert.fail("expected a successful plan");
    assert.equal(result.plan.droppedByCap, 1);
  });
});
