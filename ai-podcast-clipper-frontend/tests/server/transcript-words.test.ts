import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import {
  TranscriptUnavailableError,
  createS3TranscriptWords,
} from "../../src/server/transcript-words.ts";

function setup(options: {
  transcriptKey?: string | null;
  body?: string | null;
  fail?: boolean;
}) {
  const db = {
    chunk: {
      async findUnique() {
        return {
          id: "chunk-1",
          transcriptKey:
            options.transcriptKey === undefined
              ? "sources/source-1/chunks/chunk-1/transcript.json"
              : options.transcriptKey,
        };
      },
    },
  } as unknown as PrismaClient;

  const client = {
    async send() {
      if (options.fail === true) throw new Error("network down");
      return {
        Body:
          options.body === null || options.body === undefined
            ? null
            : {
                async transformToString() {
                  return options.body as string;
                },
              },
      };
    },
  };

  return createS3TranscriptWords({ db, client, bucket: "bucket" });
}

const TRANSCRIPT = JSON.stringify({
  chunkId: "chunk-1",
  sourceId: "source-1",
  startSec: 600,
  endSec: 1_200,
  words: [
    { word: "second", start: 5, end: 5.5 },
    { word: "first", start: 1, end: 1.5 },
  ],
});

test("stored chunk-relative words come back in global time", async () => {
  const source = setup({ body: TRANSCRIPT });

  const words = await source.load("chunk-1");

  assert.deepEqual(words, [
    { word: "first", start: 601, end: 601.5 },
    { word: "second", start: 605, end: 605.5 },
  ]);
});

test("a chunk without a transcript key is refused, not re-transcribed", async () => {
  const source = setup({ transcriptKey: null });

  await assert.rejects(
    () => source.load("chunk-1"),
    (error: unknown) =>
      error instanceof TranscriptUnavailableError &&
      error.code === "MISSING_KEY",
  );
});

test("an unreadable object is a typed refusal", async () => {
  const source = setup({ fail: true });

  await assert.rejects(
    () => source.load("chunk-1"),
    (error: unknown) =>
      error instanceof TranscriptUnavailableError &&
      error.code === "MISSING_OBJECT",
  );
});

test("an empty body is a typed refusal", async () => {
  const source = setup({ body: null });

  await assert.rejects(
    () => source.load("chunk-1"),
    (error: unknown) =>
      error instanceof TranscriptUnavailableError &&
      error.code === "MISSING_OBJECT",
  );
});

test("invalid JSON and a mismatched chunk id are both refused", async () => {
  await assert.rejects(
    () => setup({ body: "{not json" }).load("chunk-1"),
    (error: unknown) =>
      error instanceof TranscriptUnavailableError &&
      error.code === "INVALID_TRANSCRIPT",
  );

  const otherChunk = JSON.stringify({
    ...JSON.parse(TRANSCRIPT),
    chunkId: "chunk-2",
  });
  await assert.rejects(
    () => setup({ body: otherChunk }).load("chunk-1"),
    (error: unknown) =>
      error instanceof TranscriptUnavailableError &&
      error.code === "INVALID_TRANSCRIPT",
  );
});
