import test from "node:test";
import assert from "node:assert/strict";

import {
  ChunkTranscriptSchema,
  TranscriptError,
  TranscriptWordSchema,
  canReuseTranscript,
  clipWords,
  ensureTranscripts,
  mergeOverlapWords,
  toGlobalWords,
  transcriptHash,
} from "../../src/lib/pipeline/transcript.ts";
import type { ChunkTranscript } from "../../src/lib/pipeline/transcript.ts";
import type { TimedWord } from "../../src/lib/pipeline/types.ts";

function word(word: string, start: number, end: number): TimedWord {
  return { word, start, end };
}

function transcript(overrides: Partial<ChunkTranscript> = {}): ChunkTranscript {
  return {
    chunkId: "chunk-1",
    sourceId: "source-1",
    startSec: 0,
    endSec: 600,
    words: [
      { word: "hello", start: 1, end: 1.4 },
      { word: "world", start: 1.5, end: 1.9 },
    ],
    model: "whisper-small-int8",
    ...overrides,
  };
}

/* ------------------------------------------------------------------ schema */

test("a word whose end precedes its start is refused", () => {
  assert.equal(
    TranscriptWordSchema.safeParse({ word: "bad", start: 2, end: 1 }).success,
    false,
  );
  assert.equal(
    TranscriptWordSchema.safeParse({ word: "", start: 0, end: 1 }).success,
    false,
  );
  assert.equal(
    TranscriptWordSchema.safeParse({ word: "ok", start: 1, end: 1 }).success,
    true,
    "a zero-length word is odd but not corrupt",
  );
});

test("a transcript with an inverted window is refused", () => {
  assert.equal(
    ChunkTranscriptSchema.safeParse(
      transcript({ startSec: 60, endSec: 60 }),
    ).success,
    false,
  );
});

/* ----------------------------------------------------------- global times */

test("clip-relative words become global, rounded and sorted", () => {
  const words = toGlobalWords(
    transcript({
      startSec: 600,
      endSec: 1_200,
      words: [
        { word: "second", start: 0.1001, end: 0.4002 },
        { word: "first", start: 0.0004, end: 0.0999 },
      ],
    }),
  );

  assert.deepEqual(words, [
    { word: "first", start: 600, end: 600.1 },
    { word: "second", start: 600.1, end: 600.4 },
  ]);
});

test("clipWords keeps whole words inside the window and drops the rest", () => {
  const words = [
    word("before", 9, 10),
    word("inside", 10, 10.5),
    word("straddles", 10.5, 11),
    word("outside", 11, 12),
  ];

  assert.deepEqual(clipWords(words, 10, 11), [
    word("inside", 10, 10.5),
    word("straddles", 10.5, 11),
  ]);
  assert.throws(() => clipWords(words, 11, 11), TranscriptError);
  assert.throws(() => clipWords(words, 11, 10), TranscriptError);
});

/* -------------------------------------------------------------------- hash */

test("the transcript hash is stable for identical content", () => {
  const first = transcriptHash(transcript());
  const second = transcriptHash(transcript());

  assert.equal(first, second);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
});

test("the hash changes when a word, the window or the model changes", () => {
  const base = transcriptHash(transcript());

  assert.notEqual(
    transcriptHash(transcript({ words: [{ word: "hell0", start: 1, end: 1.4 }] })),
    base,
  );
  assert.notEqual(transcriptHash(transcript({ startSec: 0.001 })), base);
  assert.notEqual(transcriptHash(transcript({ model: "whisper-large" })), base);
  assert.notEqual(transcriptHash(transcript({ model: undefined })), base);
});

/* ------------------------------------------------------------------ overlap */

test("the overlap keeps the earlier chunk's copy and stays sorted", () => {
  const left = [word("hello", 599.98, 600.3), word("world", 600.4, 600.8)];
  const right = [word("hello", 600.02, 600.31), word("again", 600.9, 601.2)];

  const merged = mergeOverlapWords(left, right);

  assert.deepEqual(
    merged.map((w) => w.word),
    ["hello", "world", "again"],
  );
  assert.equal(merged[0], left[0], "the left copy wins");
});

test("duplicate words within the same 50 ms bucket collapse", () => {
  const merged = mergeOverlapWords(
    [word("the", 10, 10.1), word("the", 10.02, 10.12)],
    [],
  );
  assert.equal(merged.length, 1);
});

test("a repeated word at a genuinely different time is kept", () => {
  const merged = mergeOverlapWords(
    [word("the", 10, 10.1)],
    [word("the", 12, 12.1)],
  );
  assert.equal(merged.length, 2);
});

test("a seam word is not duplicated just because the second decode punctuates it differently", () => {
  const merged = mergeOverlapWords(
    [word("world", 600.4, 600.8)],
    [word("World,", 600.44, 600.83)],
  );
  assert.deepEqual(
    merged.map((w) => w.word),
    ["world"],
    "the earlier copy wins and the punctuated duplicate is dropped",
  );
});

test("jitter wider than one 50 ms bucket still collapses the same word", () => {
  // 599.94 vs 600.08: 140 ms apart, which used to straddle bucket boundaries.
  const merged = mergeOverlapWords(
    [word("seam", 599.94, 600.2)],
    [word("seam", 600.08, 600.32)],
  );
  assert.equal(merged.length, 1);
});

test("a word genuinely repeated in quick succession is kept", () => {
  const merged = mergeOverlapWords(
    [word("no", 10, 10.2), word("no", 10.25, 10.45)],
    [],
  );
  assert.equal(merged.length, 2, "250 ms apart is two words, not jitter");
});

test("the seam drops the duplicate but keeps the words only one side heard", () => {
  const left = [
    word("so", 595, 595.3),
    word("that", 596, 596.2),
    word("is", 597, 597.1),
  ];
  const right = [
    word("Is", 597.06, 597.12),
    word("the", 598, 598.2),
    word("point", 599, 599.4),
  ];
  const merged = mergeOverlapWords(left, right);
  assert.deepEqual(
    merged.map((w) => w.word.toLowerCase()),
    ["so", "that", "is", "the", "point"],
  );
  assert.equal(new Set(merged.map((w) => w.start)).size, merged.length);
});

/* ------------------------------------------------------------------- reuse */

const BEARING = {
  status: "COMPLETED",
  transcriptKey: "transcripts/source-1/chunk-1.json",
  transcriptHash: "sha256:abc",
  wordCount: 42,
  verifiedAt: 1_700_000_000_000,
};

test("a completed, verified chunk with words and a hash can be reused", () => {
  assert.equal(canReuseTranscript(BEARING), true);
});

test("anything less than a verified transcript is not reusable", () => {
  assert.equal(canReuseTranscript({ ...BEARING, status: "FAILED" }), false);
  assert.equal(canReuseTranscript({ ...BEARING, transcriptKey: "" }), false);
  assert.equal(canReuseTranscript({ ...BEARING, transcriptKey: null }), false);
  assert.equal(canReuseTranscript({ ...BEARING, transcriptHash: null }), false);
  assert.equal(canReuseTranscript({ ...BEARING, wordCount: 0 }), false);
  assert.equal(canReuseTranscript({ ...BEARING, wordCount: null }), false);
  assert.equal(canReuseTranscript({ ...BEARING, verifiedAt: null }), false);
});

interface FakeChunk {
  id: string;
  status: string;
  transcriptKey: string | null;
  transcriptHash: string | null;
  wordCount: number | null;
  verifiedAt: number | null;
}

function chunk(id: string, overrides: Partial<FakeChunk> = {}): FakeChunk {
  return { id, ...BEARING, ...overrides };
}

test("a second pass reuses every transcript and dispatches nothing", async () => {
  let dispatches = 0;

  const result = await ensureTranscripts({
    chunks: [chunk("a"), chunk("b")],
    hasTranscript: () => true,
    dispatch: async () => {
      dispatches += 1;
    },
  });

  assert.deepEqual(result, { reused: ["a", "b"], dispatched: [], skipped: [] });
  assert.equal(dispatches, 0, "zero ASR calls on a re-run");
});

test("a missing transcript object forces a fresh dispatch even with metadata", async () => {
  const dispatch: string[] = [];

  const result = await ensureTranscripts({
    chunks: [chunk("a")],
    hasTranscript: () => false,
    dispatch: async (target) => {
      dispatch.push(target.id);
    },
  });

  assert.deepEqual(result, { reused: [], dispatched: ["a"], skipped: [] });
  assert.deepEqual(dispatch, ["a"]);
});

test("a failed chunk is retried even if it carries an old transcript", async () => {
  const result = await ensureTranscripts({
    chunks: [chunk("a", { status: "FAILED" }), chunk("b", { status: "PENDING" })],
    hasTranscript: () => true,
    dispatch: async () => undefined,
  });

  assert.deepEqual(result, { reused: [], dispatched: ["a", "b"], skipped: [] });
});

test("a terminal chunk without a transcript is skipped, not silently rerun", async () => {
  const result = await ensureTranscripts({
    chunks: [
      chunk("a", { status: "SKIPPED" }),
      chunk("b", { status: "RUNNING" }),
      chunk("c"),
    ],
    hasTranscript: () => true,
    dispatch: async () => undefined,
  });

  assert.deepEqual(result, { reused: ["c"], dispatched: [], skipped: ["a", "b"] });
});
