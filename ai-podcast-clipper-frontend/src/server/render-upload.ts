/**
 * Delivering a rendered clip: upload, verify, record, then delete.
 *
 * The order is the point. The temp directory is only removed after storage has
 * confirmed the object and the `Artifact` row exists. An upload that fails, or
 * that reports a different size/ETag than the file on disk, leaves the clip in
 * place so the retry re-uploads instead of re-rendering.
 *
 * This module deliberately imports no S3 client and no Prisma client. Those are
 * adapters (`artifact-adapters.ts`), which keeps the ordering logic testable
 * with fakes and keeps `~/env` out of the test loader.
 */

import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";

import { cleanupRenderDir } from "../lib/pipeline/temp.ts";
import type { CleanupResult } from "../lib/pipeline/temp.ts";

export interface RemoteObject {
  bytes: number;
  etag: string | null;
}

export interface ObjectStore {
  put(input: { filePath: string; key: string; contentType: string }): Promise<void>;
  head(key: string): Promise<RemoteObject | null>;
}

export interface ArtifactRow {
  sourceId: string;
  chunkId: string | null;
  kind: string;
  s3Key: string;
  bytes: number;
  sha256: string;
}

export interface ArtifactStore {
  create(row: ArtifactRow): Promise<{ id: string }>;
}

export class UploadVerificationError extends Error {
  readonly local: { bytes: number; md5: string };
  readonly remote: RemoteObject | null;

  constructor(local: { bytes: number; md5: string }, remote: RemoteObject | null) {
    super(
      remote === null
        ? `Uploaded object is not visible in storage (expected ${local.bytes} bytes, md5 ${local.md5})`
        : `Uploaded object does not match the file on disk: local ${local.bytes} bytes/md5 ${local.md5}, ` +
          `remote ${remote.bytes} bytes/etag ${remote.etag ?? "absent"}. The render directory was kept.`,
    );
    this.name = "UploadVerificationError";
    this.local = local;
    this.remote = remote;
  }
}

export class UploadOverwriteError extends Error {
  readonly key: string;
  readonly local: { bytes: number; md5: string };
  readonly remote: RemoteObject;

  constructor(
    key: string,
    local: { bytes: number; md5: string },
    remote: RemoteObject,
  ) {
    super(
      `Refusing to overwrite existing object ${key}: local ${local.bytes} bytes/md5 ${local.md5} ` +
        `does not match remote ${remote.bytes} bytes/etag ${remote.etag ?? "absent"}. ` +
        "The existing object was left unchanged and the render directory was kept.",
    );
    this.name = "UploadOverwriteError";
    this.key = key;
    this.local = local;
    this.remote = remote;
  }
}

export interface ClipHashes {
  bytes: number;
  md5: string;
  sha256: string;
}

/** One pass over the file; both digests the pipeline needs. */
export async function hashFile(filePath: string): Promise<ClipHashes> {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let bytes = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buffer.length;
      md5.update(buffer);
      sha256.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });

  return {
    bytes,
    md5: md5.digest("hex"),
    sha256: sha256.digest("hex"),
  };
}

/**
 * ETags are quoted hex for a single-part PUT, and `<hex>-<parts>` for a
 * multipart upload. Only the first form can be compared to an MD5.
 */
export function etagMatchesMd5(etag: string | null, md5: string): boolean {
  if (etag === null) return false;
  const normalized = etag.replace(/^"|"$/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(normalized) && normalized === md5.toLowerCase();
}

export function verifyUpload(
  local: { bytes: number; md5: string },
  remote: RemoteObject | null,
): void {
  if (remote === null) throw new UploadVerificationError(local, null);
  if (remote.bytes !== local.bytes) {
    throw new UploadVerificationError(local, remote);
  }
  if (!etagMatchesMd5(remote.etag, local.md5)) {
    throw new UploadVerificationError(local, remote);
  }
}

export interface UploadClipInput {
  renderId: string;
  filePath: string;
  /** Storage key, already namespaced by the caller (e.g. `clips/<id>.mp4`). */
  key: string;
  sourceId: string;
  chunkId?: string | null;
  kind?: string;
  contentType?: string;
}

export interface UploadClipDeps {
  projectRoot: string;
  objects: ObjectStore;
  artifacts: ArtifactStore;
}

export interface UploadClipResult {
  key: string;
  bytes: number;
  sha256: string;
  artifactId: string;
  cleanup: CleanupResult;
}

export async function uploadRenderedClip(
  input: UploadClipInput,
  deps: UploadClipDeps,
): Promise<UploadClipResult> {
  const declaredBytes = statSync(input.filePath).size;
  if (declaredBytes <= 0) {
    throw new Error(`refusing to upload an empty file: ${input.filePath}`);
  }

  const hashes = await hashFile(input.filePath);
  if (hashes.bytes !== declaredBytes) {
    throw new Error(
      `file changed while hashing: declared ${declaredBytes} bytes, read ${hashes.bytes}`,
    );
  }

  const local = { bytes: hashes.bytes, md5: hashes.md5 };
  const existing = await deps.objects.head(input.key);
  const reusableExisting = existing !== null;
  if (reusableExisting) {
    // A retry after an upload succeeded but the database write failed must
    // reuse the identical object, not silently overwrite it. A different
    // object at the same key is never replaced automatically.
    try {
      verifyUpload(local, existing);
    } catch {
      throw new UploadOverwriteError(input.key, local, existing);
    }
  } else {
    await deps.objects.put({
      filePath: input.filePath,
      key: input.key,
      contentType: input.contentType ?? "video/mp4",
    });
  }

  const remote = reusableExisting ? existing : await deps.objects.head(input.key);
  verifyUpload(local, remote);

  const artifact = await deps.artifacts.create({
    sourceId: input.sourceId,
    chunkId: input.chunkId ?? null,
    kind: input.kind ?? "clip",
    s3Key: input.key,
    bytes: hashes.bytes,
    sha256: hashes.sha256,
  });

  // Only now is the local copy disposable.
  const cleanup = cleanupRenderDir(deps.projectRoot, input.renderId, {
    uploadVerified: true,
  });

  return {
    key: input.key,
    bytes: hashes.bytes,
    sha256: hashes.sha256,
    artifactId: artifact.id,
    cleanup,
  };
}
