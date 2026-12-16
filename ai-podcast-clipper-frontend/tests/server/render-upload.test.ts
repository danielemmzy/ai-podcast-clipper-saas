import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createRenderDir } from "../../src/lib/pipeline/temp.ts";
import {
  UploadOverwriteError,
  UploadVerificationError,
  etagMatchesMd5,
  hashFile,
  uploadRenderedClip,
  verifyUpload,
} from "../../src/server/render-upload.ts";
import type {
  ArtifactRow,
  ObjectStore,
  RemoteObject,
} from "../../src/server/render-upload.ts";

const CONTENT = Buffer.from("pretend this is a clip");

function md5Of(buffer: Buffer): string {
  return createHash("md5").update(buffer).digest("hex");
}

function sha256Of(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

interface Harness {
  root: string;
  filePath: string;
  puts: { key: string; contentType: string; bytesOnDisk: number }[];
  objects: ObjectStore;
  artifacts: ArtifactRow[];
  artifactStore: { create(row: ArtifactRow): Promise<{ id: string }> };
  state: { failArtifact: boolean };
}

function harness(
  t: TestContext,
  options: {
    /** What HEAD returns before PUT (an object left by an earlier attempt). */
    existingRemote?: RemoteObject | null;
    /** What HEAD returns after PUT (the verification read). */
    remote?: RemoteObject | null;
    failArtifact?: boolean;
  } = {},
): Harness & { renderId: string } {
  const root = mkdtempSync(path.join(tmpdir(), "clipper-upload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const renderId = "job-upload-1";
  const dir = createRenderDir(root, renderId);
  const filePath = path.join(dir, "clip.mp4");
  writeFileSync(filePath, CONTENT);

  const puts: Harness["puts"] = [];
  const remote: RemoteObject | null =
    options.remote === undefined
      ? { bytes: CONTENT.length, etag: `"${md5Of(CONTENT)}"` }
      : options.remote;
  let putHappened = false;

  const objects: ObjectStore = {
    async put({ key, contentType }) {
      puts.push({ key, contentType, bytesOnDisk: CONTENT.length });
      putHappened = true;
    },
    async head() {
      if (putHappened) return remote;
      return options.existingRemote ?? null;
    },
  };

  const state = { failArtifact: options.failArtifact === true };
  const artifacts: ArtifactRow[] = [];
  const artifactStore = {
    async create(row: ArtifactRow) {
      if (state.failArtifact) throw new Error("database unavailable");
      artifacts.push(row);
      return { id: "artifact-1" };
    },
  };

  return {
    root,
    filePath,
    puts,
    objects,
    artifacts,
    artifactStore,
    state,
    renderId,
  };
}

test("hashFile reports both digests and the byte count in one pass", async (t) => {
  const h = harness(t);
  const hashes = await hashFile(h.filePath);

  assert.equal(hashes.bytes, CONTENT.length);
  assert.equal(hashes.md5, md5Of(CONTENT));
  assert.equal(hashes.sha256, sha256Of(CONTENT));
});

test("ETag comparison accepts a quoted single-part MD5 and nothing else", () => {
  const md5 = md5Of(CONTENT);
  assert.equal(etagMatchesMd5(`"${md5}"`, md5), true);
  assert.equal(etagMatchesMd5(md5, md5), true);
  assert.equal(etagMatchesMd5(md5.toUpperCase(), md5), true);
  assert.equal(etagMatchesMd5(`"${md5}-3"`, md5), false, "multipart ETags are not MD5s");
  assert.equal(etagMatchesMd5(null, md5), false);
  assert.equal(etagMatchesMd5(`"${"0".repeat(32)}"`, md5), false);
});

test("verifyUpload refuses a missing object, a size mismatch and an ETag mismatch", () => {
  const local = { bytes: CONTENT.length, md5: md5Of(CONTENT) };

  assert.throws(() => verifyUpload(local, null), UploadVerificationError);
  assert.throws(
    () => verifyUpload(local, { bytes: local.bytes + 1, etag: `"${local.md5}"` }),
    UploadVerificationError,
  );
  assert.throws(
    () => verifyUpload(local, { bytes: local.bytes, etag: `"${"1".repeat(32)}"` }),
    UploadVerificationError,
  );
  assert.doesNotThrow(() => verifyUpload(local, { bytes: local.bytes, etag: `"${local.md5}"` }));
});

test("a verified upload writes the Artifact row and only then deletes the directory", async (t) => {
  const h = harness(t);

  const result = await uploadRenderedClip(
    { renderId: h.renderId, filePath: h.filePath, key: "clips/job-upload-1.mp4", sourceId: "source-1" },
    { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
  );

  assert.equal(result.key, "clips/job-upload-1.mp4");
  assert.equal(result.bytes, CONTENT.length);
  assert.equal(result.sha256, sha256Of(CONTENT));
  assert.equal(result.artifactId, "artifact-1");
  assert.deepEqual(result.cleanup, {
    dir: path.join(h.root, ".tmp", "render", h.renderId),
    removed: true,
    reason: "removed",
  });

  assert.equal(h.puts.length, 1);
  assert.equal(h.puts[0]!.contentType, "video/mp4");
  assert.deepEqual(h.artifacts, [
    {
      sourceId: "source-1",
      chunkId: null,
      kind: "clip",
      s3Key: "clips/job-upload-1.mp4",
      bytes: CONTENT.length,
      sha256: sha256Of(CONTENT),
    },
  ]);

  assert.equal(existsSync(path.join(h.root, ".tmp", "render", h.renderId)), false);
});

test("an object that is not visible after PUT keeps the local file and writes no row", async (t) => {
  const h = harness(t, { remote: null });

  await assert.rejects(
    () =>
      uploadRenderedClip(
        { renderId: h.renderId, filePath: h.filePath, key: "clips/x.mp4", sourceId: "source-1" },
        { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
      ),
    UploadVerificationError,
  );

  assert.equal(h.artifacts.length, 0);
  assert.ok(existsSync(h.filePath), "the clip must survive for a retry");
});

test("a size mismatch is an upload failure, not a successful upload with a warning", async (t) => {
  const h = harness(t, {
    remote: { bytes: CONTENT.length - 5, etag: `"${md5Of(CONTENT)}"` },
  });

  await assert.rejects(
    () =>
      uploadRenderedClip(
        { renderId: h.renderId, filePath: h.filePath, key: "clips/x.mp4", sourceId: "source-1" },
        { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
      ),
    (error: unknown) =>
      error instanceof UploadVerificationError && /does not match/.test(error.message),
  );

  assert.equal(h.artifacts.length, 0);
  assert.ok(existsSync(h.filePath));
});

test("a database failure after a good upload keeps the file instead of deleting evidence", async (t) => {
  const h = harness(t, { failArtifact: true });

  await assert.rejects(
    () =>
      uploadRenderedClip(
        { renderId: h.renderId, filePath: h.filePath, key: "clips/x.mp4", sourceId: "source-1" },
        { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
      ),
    /database unavailable/,
  );

  assert.ok(existsSync(h.filePath), "the render directory must stay when the row is missing");
});

test("a retry reuses an identical existing object without overwriting it", async (t) => {
  const h = harness(t, {
    existingRemote: { bytes: CONTENT.length, etag: `"${md5Of(CONTENT)}"` },
  });

  const result = await uploadRenderedClip(
    { renderId: h.renderId, filePath: h.filePath, key: "clips/job-upload-1.mp4", sourceId: "source-1" },
    { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
  );

  assert.equal(result.key, "clips/job-upload-1.mp4");
  assert.equal(result.bytes, CONTENT.length);
  assert.equal(h.puts.length, 0, "an existing identical object must not be PUT again");
  assert.equal(h.artifacts.length, 1);
});

test("a different object at the same key is never overwritten", async (t) => {
  const h = harness(t, {
    existingRemote: {
      bytes: CONTENT.length,
      etag: `"${"f".repeat(32)}"`,
    },
  });

  await assert.rejects(
    () =>
      uploadRenderedClip(
        { renderId: h.renderId, filePath: h.filePath, key: "clips/job-upload-1.mp4", sourceId: "source-1" },
        { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
      ),
    (error: unknown) =>
      error instanceof UploadOverwriteError &&
      /Refusing to overwrite existing object/.test(error.message),
  );

  assert.equal(h.puts.length, 0);
  assert.equal(h.artifacts.length, 0);
  assert.ok(existsSync(h.filePath), "the render directory must stay for inspection");
});

test("a database failure after upload is retried without a second PUT", async (t) => {
  const h = harness(t, { failArtifact: true });
  const input = {
    renderId: h.renderId,
    filePath: h.filePath,
    key: "clips/job-upload-1.mp4",
    sourceId: "source-1",
  };
  const deps = {
    projectRoot: h.root,
    objects: h.objects,
    artifacts: h.artifactStore,
  };

  await assert.rejects(() => uploadRenderedClip(input, deps), /database unavailable/);
  assert.equal(h.puts.length, 1);

  h.state.failArtifact = false;
  const retry = await uploadRenderedClip(input, deps);
  assert.equal(retry.bytes, CONTENT.length);
  assert.equal(h.puts.length, 1, "the retry must find and reuse the uploaded object");
  assert.equal(h.artifacts.length, 1);
});

test("an empty file is refused before any network call", async (t) => {
  const h = harness(t);
  writeFileSync(h.filePath, "");

  await assert.rejects(
    () =>
      uploadRenderedClip(
        { renderId: h.renderId, filePath: h.filePath, key: "clips/x.mp4", sourceId: "source-1" },
        { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
      ),
    /refusing to upload an empty file/,
  );

  assert.equal(h.puts.length, 0);
});

test("chunk-scoped uploads carry the chunk id and a custom kind", async (t) => {
  const h = harness(t);

  await uploadRenderedClip(
    {
      renderId: h.renderId,
      filePath: h.filePath,
      key: "chunks/abc/audio.flac",
      sourceId: "source-1",
      chunkId: "chunk-9",
      kind: "chunk-audio",
      contentType: "audio/flac",
    },
    { projectRoot: h.root, objects: h.objects, artifacts: h.artifactStore },
  );

  assert.equal(h.artifacts[0]!.chunkId, "chunk-9");
  assert.equal(h.artifacts[0]!.kind, "chunk-audio");
  assert.equal(h.puts[0]!.contentType, "audio/flac");
});
