import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeStorageError } from "../../src/server/storage-errors.ts";
import { beginUpload, SIGNED_UPLOAD_EXPIRES_SEC } from "../../src/server/upload-begin.ts";

test("storage errors redact signed URL query strings, credentials and bearer tokens", () => {
  const signed =
    "https://s3.us-east-005.backblazeb2.com/bucket/key?X-Amz-Signature=deadbeef&X-Amz-Credential=abc";
  const message =
    `PUT failed for ${signed} with Authorization: Bearer topsecret ` +
    "and AWS_SECRET_ACCESS_KEY=supersecretvalue";

  const sanitized = sanitizeStorageError(new Error(message));

  assert.equal(sanitized.includes("deadbeef"), false);
  assert.equal(sanitized.includes("topsecret"), false);
  assert.equal(sanitized.includes("supersecretvalue"), false);
  assert.ok(sanitized.length <= 240);
});

test("storage errors never return an empty message", () => {
  assert.equal(sanitizeStorageError(new Error("   ")), "Storage request failed.");
  assert.equal(sanitizeStorageError("not an error"), "Unknown storage error");
});

interface CreatedSource {
  data: Record<string, unknown>;
}

function fakeDb(created: CreatedSource[], deleted: string[] = []) {
  return {
    source: {
      async create(input: CreatedSource) {
        created.push(input);
        return { id: "source-1" };
      },
      async delete(input: { where: { id: string } }) {
        deleted.push(input.where.id);
        return {};
      },
    },
  };
}

const VALID_INPUT = {
  filename: "episode.mp4",
  contentType: "video/mp4",
  sizeBytes: 1_000,
  rightsConfirmed: true,
};

test("beginUpload refuses an unauthenticated caller before touching the database or signer", async () => {
  const created: CreatedSource[] = [];
  let signed = 0;

  const result = await beginUpload({
    db: fakeDb(created) as never,
    userId: null,
    input: VALID_INPUT,
    signPut: async () => {
      signed += 1;
      return "https://example.invalid/upload";
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "UNAUTHORIZED");
  assert.equal(created.length, 0);
  assert.equal(signed, 0);
});

test("beginUpload refuses unconfirmed rights and invalid files before any write", async () => {
  const created: CreatedSource[] = [];

  const noRights = await beginUpload({
    db: fakeDb(created) as never,
    userId: "user-1",
    input: { ...VALID_INPUT, rightsConfirmed: false },
    signPut: async () => "https://example.invalid/upload",
  });
  assert.equal(noRights.ok, false);
  if (!noRights.ok) assert.equal(noRights.code, "RIGHTS_REQUIRED");

  const badType = await beginUpload({
    db: fakeDb(created) as never,
    userId: "user-1",
    input: { ...VALID_INPUT, contentType: "application/x-msdownload" },
    signPut: async () => "https://example.invalid/upload",
  });
  assert.equal(badType.ok, false);
  assert.equal(created.length, 0);
});

test("beginUpload creates a CREATED source and signs a 600 s PUT for its key", async () => {
  const created: CreatedSource[] = [];
  let signInput: Record<string, unknown> | null = null;

  const result = await beginUpload({
    db: fakeDb(created) as never,
    userId: "user-1",
    input: VALID_INPUT,
    signPut: async (input) => {
      signInput = { ...input };
      return "https://example.invalid/signed-put";
    },
  });

  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.data.userId, "user-1");
  assert.equal(created[0]!.data.status, "CREATED");
  assert.equal(created[0]!.data.kind, "UPLOAD");
  assert.equal(created[0]!.data.storageMode, "PERSISTED_UPLOAD");
  assert.equal(signInput?.["expiresInSec"], SIGNED_UPLOAD_EXPIRES_SEC);
  assert.equal(SIGNED_UPLOAD_EXPIRES_SEC, 600);
  if (result.ok) {
    assert.equal(result.sourceId, "source-1");
    assert.equal(result.key, signInput?.["key"]);
  }
});

test("beginUpload deletes the CREATED row and redacts the signer error when presign fails", async () => {
  const created: CreatedSource[] = [];
  const deleted: string[] = [];

  const result = await beginUpload({
    db: fakeDb(created, deleted) as never,
    userId: "user-1",
    input: VALID_INPUT,
    signPut: async () => {
      throw new Error(
        "sign failed: https://s3.example/key?X-Amz-Signature=secret123 Bearer tok123",
      );
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "PRESIGN_FAILED");
    assert.equal(result.message.includes("secret123"), false);
    assert.equal(result.message.includes("tok123"), false);
  }
  assert.deepEqual(deleted, ["source-1"]);
});
