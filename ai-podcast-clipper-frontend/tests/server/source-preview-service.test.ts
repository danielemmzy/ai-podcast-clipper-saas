/**
 * Source-segment preview: ownership, the stored-original rule, and which window.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PrismaClient } from "@prisma/client";

import { createSourcePreviewService } from "../../src/server/source-preview-service.ts";

interface CandidateRow {
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
  source: {
    id: string;
    title: string | null;
    userId: string;
    artifacts: { s3Key: string }[];
  };
}

function fakeDb(row: CandidateRow | null) {
  const calls: unknown[] = [];
  const db = {
    candidate: {
      findFirst: async (args: { where: { id: string; source: { userId: string } } }) => {
        calls.push(args);
        if (row === null) return null;
        return row.source.userId === args.where.source.userId ? row : null;
      },
    },
  };
  return { db: db as unknown as PrismaClient, calls };
}

function row(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    startSec: 120,
    endSec: 150,
    userStartSec: null,
    userEndSec: null,
    source: {
      id: "source-1",
      title: "Episode 12",
      userId: "user-1",
      artifacts: [{ s3Key: "sources/source-1/original" }],
    },
    ...overrides,
  };
}

function service(
  db: PrismaClient,
  presign: (key: string) => Promise<string> = async () => "https://signed.example/x",
) {
  return createSourcePreviewService({ db, presign, expiresInSec: 900 });
}

describe("source preview", () => {
  it("scopes the lookup to the owner", async () => {
    const { db, calls } = fakeDb(row());
    await service(db).getUrl({ candidateId: "c-1", userId: "user-1" });
    const where = (calls[0] as { where: { source: { userId: string } } }).where;
    assert.equal(where.source.userId, "user-1");
  });

  it("signs the stored original and returns the candidate window", async () => {
    const signed: string[] = [];
    const { db } = fakeDb(row());
    const result = await service(db, async (key) => {
      signed.push(key);
      return "https://signed.example/original";
    }).getUrl({ candidateId: "c-1", userId: "user-1" });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(signed, ["sources/source-1/original"]);
    assert.equal(result.url, "https://signed.example/original");
    assert.equal(result.startSec, 120);
    assert.equal(result.endSec, 150);
    assert.equal(result.expiresInSec, 900);
  });

  it("prefers the operator's edited window", async () => {
    const { db } = fakeDb(row({ userStartSec: 118.5, userEndSec: 149 }));
    const result = await service(db).getUrl({ candidateId: "c-1", userId: "user-1" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.startSec, 118.5);
    assert.equal(result.endSec, 149);
  });

  it("refuses another account's candidate", async () => {
    const { db } = fakeDb(row());
    const result = await service(db).getUrl({ candidateId: "c-1", userId: "user-2" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CANDIDATE_NOT_FOUND");
  });

  it("refuses a URL source, which keeps no original", async () => {
    const { db } = fakeDb(
      row({ source: { id: "s", title: "VOD", userId: "user-1", artifacts: [] } }),
    );
    const result = await service(db).getUrl({ candidateId: "c-1", userId: "user-1" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "SOURCE_NOT_STORED");
    assert.match(result.message, /ranges/);
  });

  it("reports a signing failure rather than a broken player", async () => {
    const { db } = fakeDb(row());
    const result = await service(db, async () => {
      throw new Error("credentials missing");
    }).getUrl({ candidateId: "c-1", userId: "user-1" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "SIGN_FAILED");
  });

  it("redacts credentials and signed URLs from a signing failure", async () => {
    const { db } = fakeDb(row());
    const result = await service(db, async () => {
      throw new Error(
        "presign failed for https://bucket.example/source.mp4?X-Amz-Signature=abc123 Authorization: Bearer secret",
      );
    }).getUrl({ candidateId: "c-1", userId: "user-1" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "SIGN_FAILED");
    assert.doesNotMatch(result.message, /X-Amz-Signature=abc123/);
    assert.doesNotMatch(result.message, /Bearer secret/);
    assert.match(result.message, /\[redacted\]/);
  });

  it("never returns the object key", async () => {
    const { db } = fakeDb(row());
    const result = await service(db).getUrl({ candidateId: "c-1", userId: "user-1" });
    assert.ok(result.ok);
    assert.equal(JSON.stringify(result).includes("sources/source-1/original"), false);
  });
});
