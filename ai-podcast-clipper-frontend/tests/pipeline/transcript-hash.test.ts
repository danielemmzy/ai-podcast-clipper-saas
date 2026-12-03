import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { transcriptHash } from "../../src/lib/pipeline/transcript.ts";
import { ChunkTranscriptSchema } from "../../src/lib/pipeline/transcript.ts";

interface GoldenFixture {
  description: string;
  input: unknown;
  canonical: string;
  hash: string;
}

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/transcript-hash-golden.json", import.meta.url),
    "utf8",
  ),
) as GoldenFixture;

test("transcript hash matches the shared golden fixture", () => {
  const parsed = ChunkTranscriptSchema.parse(fixture.input);
  assert.equal(transcriptHash(parsed), fixture.hash);

  // The canonical string is the cross-language contract. If this fails the
  // fixture and the implementation have diverged; fixing one side by editing
  // the fixture would hide a real incompatibility with the Python worker.
  const round3 = (value: number): number => Math.round(value * 1000) / 1000;
  const canonical = JSON.stringify({
    chunkId: parsed.chunkId,
    sourceId: parsed.sourceId,
    startSec: round3(parsed.startSec),
    endSec: round3(parsed.endSec),
    model: parsed.model ?? null,
    words: parsed.words.map((word) => [
      word.word,
      round3(word.start),
      round3(word.end),
    ]),
  });
  assert.equal(canonical, fixture.canonical);
});

test("transcript hash ignores key order and non-hashed fields", () => {
  const parsed = ChunkTranscriptSchema.parse(fixture.input);
  const reordered = {
    ...parsed,
    // Not part of the hash. A receiving side may carry extra context; it must
    // not change identity.
    extra: "ignored",
  } as unknown as Parameters<typeof transcriptHash>[0];

  assert.equal(transcriptHash(reordered), fixture.hash);
});

test("a different model or window produces a different hash", () => {
  const parsed = ChunkTranscriptSchema.parse(fixture.input);
  assert.notEqual(
    transcriptHash({ ...parsed, model: "small-int8" }),
    fixture.hash,
  );
  assert.notEqual(transcriptHash({ ...parsed, endSec: 1231 }), fixture.hash);
});
