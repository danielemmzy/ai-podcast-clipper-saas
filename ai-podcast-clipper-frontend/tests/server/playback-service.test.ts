import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { createPlaybackService } from "../../src/server/playback-service.ts";

interface RenderJobSeed {
  outputKey: string | null;
  status: string;
}

interface CandidateSeed {
  id: string;
  userId: string;
  renderJobs: RenderJobSeed[];
}

function fakeDb(seed: CandidateSeed | null) {
  const calls: unknown[] = [];
  const db = {
    candidate: {
      async findFirst(args: unknown) {
        calls.push(args);
        return seed;
      },
    },
  } as unknown as PrismaClient;
  return { db, calls };
}

function presigner(overrides: { throws?: Error } = {}) {
  const keys: string[] = [];
  return {
    keys,
    async presign(key: string) {
      keys.push(key);
      if (overrides.throws !== undefined) throw overrides.throws;
      return `https://signed.example/${encodeURIComponent(key)}?sig=x`;
    },
  };
}

test("returns a short-lived URL for the owner's completed clip", async () => {
  const { db } = fakeDb({
    id: "cand-1",
    userId: "user-1",
    renderJobs: [{ outputKey: "clips/source-1/cand-1/job-1.mp4", status: "DONE" }],
  });
  const signer = presigner();
  const service = createPlaybackService({ db, presign: signer.presign, expiresInSec: 3600 });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "user-1" });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.match(result.url, /^https:\/\/signed\.example\//);
    assert.equal(result.expiresInSec, 3600);
    // The private key and any credentials never appear in the client payload.
    assert.deepEqual(Object.keys(result).sort(), ["expiresInSec", "ok", "url"]);
    assert.doesNotMatch(JSON.stringify(result), /clips\/source-1/);
  }
  assert.deepEqual(signer.keys, ["clips/source-1/cand-1/job-1.mp4"]);
});

test("ownership is enforced in the query: another user's candidate is not found", async () => {
  const { db, calls } = fakeDb(null);
  const service = createPlaybackService({
    db,
    presign: presigner().presign,
    expiresInSec: 3600,
  });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "intruder" });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "CANDIDATE_NOT_FOUND");

  // The userId must be part of the same findFirst filter, not a post-check.
  const where = (calls[0] as { where: { source: { userId: string } } }).where;
  assert.equal(where.source.userId, "intruder");
});

test("a candidate without a completed render is NOT_RENDERED", async () => {
  const { db } = fakeDb({ id: "cand-1", userId: "user-1", renderJobs: [] });
  const service = createPlaybackService({
    db,
    presign: presigner().presign,
    expiresInSec: 3600,
  });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "user-1" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "NOT_RENDERED");
});

test("a completed job with no key is CLIP_MISSING, not a broken URL", async () => {
  const { db } = fakeDb({
    id: "cand-1",
    userId: "user-1",
    renderJobs: [{ outputKey: null, status: "DONE" }],
  });
  const signer = presigner();
  const service = createPlaybackService({ db, presign: signer.presign, expiresInSec: 3600 });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "user-1" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "CLIP_MISSING");
  assert.equal(signer.keys.length, 0, "no key is signed when there is none");
});

test("the service signs the newest DONE job the database returned first", async () => {
  // The service relies on the query's orderBy(id desc) take 1; it must sign
  // jobs[0], which the database returns as the latest.
  const { db } = fakeDb({
    id: "cand-1",
    userId: "user-1",
    renderJobs: [{ outputKey: "clips/source-1/cand-1/job-NEW.mp4", status: "DONE" }],
  });
  const signer = presigner();
  const service = createPlaybackService({ db, presign: signer.presign, expiresInSec: 3600 });

  await service.getUrl({ candidateId: "cand-1", userId: "user-1" });
  assert.deepEqual(signer.keys, ["clips/source-1/cand-1/job-NEW.mp4"]);
});

test("signing errors are redacted before they reach the client", async () => {
  const { db } = fakeDb({
    id: "cand-1",
    userId: "user-1",
    renderJobs: [{ outputKey: "clips/source-1/cand-1/job-1.mp4", status: "DONE" }],
  });
  const service = createPlaybackService({
    db,
    presign: presigner({
      throws: new Error(
        "sign failed for https://bucket.example/clip.mp4?X-Amz-Signature=abc123&token=secret Bearer sk_live_abc",
      ),
    }).presign,
    expiresInSec: 3600,
  });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "user-1" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "SIGN_FAILED");
  assert.doesNotMatch(result.message, /X-Amz-Signature=abc123/);
  assert.doesNotMatch(result.message, /sk_live_abc/);
  assert.match(result.message, /\[redacted\]/);
});

test("missing storage configuration surfaces as a clear SIGN_FAILED", async () => {
  const { db } = fakeDb({
    id: "cand-1",
    userId: "user-1",
    renderJobs: [{ outputKey: "clips/source-1/cand-1/job-1.mp4", status: "DONE" }],
  });
  const service = createPlaybackService({
    db,
    presign: presigner({
      throws: new Error("S3 credentials are not configured"),
    }).presign,
    expiresInSec: 3600,
  });

  const result = await service.getUrl({ candidateId: "cand-1", userId: "user-1" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "SIGN_FAILED");
    assert.match(result.message, /credentials/);
  }
});
