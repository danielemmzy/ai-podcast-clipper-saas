import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { createPrismaSecondPassReader } from "../../src/server/second-pass-store.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

test("the source read is scoped to the owner and selects only what a re-rank needs", async () => {
  const db = {
    source: {
      async findFirst(call: {
        where: unknown;
        select: Record<string, boolean>;
      }) {
        assert.deepEqual(call.where, {
          id: "source-1",
          userId: "user-1",
        });
        assert.deepEqual(call.select, {
          id: true,
          status: true,
          durationSec: true,
          minClipSec: true,
          maxClipSec: true,
          targetClips: true,
          maxPerChunk: true,
          maxCandidates: true,
          brief: true,
        });
        return {
          id: "source-1",
          status: "REVIEW",
          durationSec: 3600,
          minClipSec: 20,
          maxClipSec: 45,
          targetClips: 5,
          maxPerChunk: 3,
          maxCandidates: 40,
          brief: "business",
        };
      },
    },
  } as unknown as PrismaClient;

  const source = await createPrismaSecondPassReader(db).loadSource({
    sourceId: "source-1",
    userId: "user-1",
  });

  assert.equal(source?.status, "REVIEW");
  assert.equal(source?.durationSec, 3600);
  assert.equal(source?.brief, "business");
});

test("a source the account does not own is null, not a guess", async () => {
  const db = {
    source: {
      async findFirst() {
        return null;
      },
    },
  } as unknown as PrismaClient;

  const source = await createPrismaSecondPassReader(db).loadSource({
    sourceId: "source-1",
    userId: "user-2",
  });

  assert.equal(source, null);
});

test("chunks are ordered by index and verifiedAt becomes epoch milliseconds", async () => {
  const db = {
    chunk: {
      async findMany(call: { where: unknown; orderBy: unknown }) {
        assert.deepEqual(call.where, { sourceId: "source-1" });
        assert.deepEqual(call.orderBy, { index: "asc" });
        return [
          {
            id: "chunk-1",
            index: 0,
            startSec: 0,
            endSec: 600,
            status: "COMPLETED",
            transcriptKey: "chunks/chunk-1/transcript.json",
            transcriptHash: "sha256:abc",
            wordCount: 120,
            verifiedAt: new Date(NOW),
          },
          {
            id: "chunk-2",
            index: 1,
            startSec: 570,
            endSec: 1170,
            status: "PENDING",
            transcriptKey: null,
            transcriptHash: null,
            wordCount: null,
            verifiedAt: null,
          },
        ];
      },
    },
  } as unknown as PrismaClient;

  const chunks = await createPrismaSecondPassReader(db).listChunks("source-1");

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.verifiedAt, NOW);
  assert.equal(chunks[1]?.verifiedAt, null);
  assert.equal(chunks[1]?.transcriptKey, null);
});

test("every candidate row is loaded as evidence, whatever its status", async () => {
  const db = {
    candidate: {
      async findMany(call: { where: unknown; orderBy: unknown }) {
        assert.deepEqual(call.where, { sourceId: "source-1" });
        assert.deepEqual(call.orderBy, [
          { chunkId: "asc" },
          { rank: "asc" },
          { score: "desc" },
        ]);
        return [
          {
            id: "cand-1",
            chunkId: "chunk-1",
            startSec: 100,
            endSec: 135,
            hook: "A claim",
            title: "Claim",
            description: "A claim is made.",
            category: "insight",
            status: "PROPOSED",
            scores: { transcript: 0.8 },
            evidence: { transcript: "quote" },
          },
          {
            id: "cand-2",
            chunkId: "chunk-2",
            startSec: 650,
            endSec: 685,
            hook: "An approval",
            title: "Approved",
            description: "Already approved.",
            category: "insight",
            status: "APPROVED",
            scores: {},
            evidence: {},
          },
        ];
      },
    },
  } as unknown as PrismaClient;

  const rows = await createPrismaSecondPassReader(db).listEvidence("source-1");

  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.status, "PROPOSED");
  assert.equal(rows[1]?.status, "APPROVED");
  assert.deepEqual(rows[0]?.scores, { transcript: 0.8 });
});
