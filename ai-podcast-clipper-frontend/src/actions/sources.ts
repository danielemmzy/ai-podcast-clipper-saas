"use server";

/**
 * Source intake actions (T-014).
 *
 * Three steps, in the only order that is safe:
 *
 *  1. `beginSourceUpload` validates, creates a CREATED source and presigns one
 *     PUT to one deterministic key.
 *  2. The browser uploads directly to storage with progress.
 *  3. `confirmSourceUpload` HEADs the object, verifies size/type, records the
 *     `source-original` artifact and only then flips the source to READY.
 *
 * The UI may not say "complete" before step 3. A presigned URL is permission to
 * write, not evidence that anything was written.
 *
 * `createUrlSource` is the remote path. It parses, then asks the registry to
 * probe. Until yt-dlp is approved (O-05) the registry refuses with a typed
 * `UnsupportedCapabilityError`; nothing here bypasses that.
 */

import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { revalidatePath } from "next/cache";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { s3Bucket, s3Client } from "~/server/s3";

import type { SourceKind, SourceMeta } from "~/lib/contracts";
import {
  AdapterContractError,
  InvalidSourceUrlError,
  SourceRejectedError,
  UnsupportedCapabilityError,
  UnsupportedSourceKindError,
  parseSourceUrl,
  sourceOriginalKey,
} from "~/lib/sources";
import {
  MAX_SOURCE_DURATION_SEC,
  sourceDurationProblem,
} from "~/lib/pipeline/layout";
import { createProductionSourceRegistry } from "~/server/source-registry";
import {
  UploadValidationError,
  UploadVerificationError,
  assertRightsConfirmed,
  canConfirmUploadStatus,
  validateUploadCandidate,
  verifyUploadedObject,
  type BeginUploadResult,
  type ConfirmUploadResult,
  type CreateUrlSourceResult,
  type RemoteHead,
} from "~/lib/sources/upload-intake";

const SIGNED_URL_EXPIRES_SEC = 600;
const SOURCE_ORIGINAL_KIND = "source-original";

/* --------------------------------------------------------------- helpers */

async function currentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

function failure(code: string, message: string) {
  return { ok: false as const, code, message };
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    candidate.$metadata?.httpStatusCode === 404 ||
    candidate.name === "NotFound" ||
    candidate.name === "NoSuchKey" ||
    candidate.Code === "NotFound" ||
    candidate.Code === "NoSuchKey" ||
    candidate.code === "NotFound" ||
    candidate.code === "NoSuchKey"
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown storage error";
}

/* --------------------------------------------------------------- actions */

export async function beginSourceUpload(input: {
  filename: string;
  contentType: string;
  sizeBytes: number;
  rightsConfirmed: boolean;
}): Promise<BeginUploadResult> {
  const userId = await currentUserId();
  if (userId === null)
    return failure("UNAUTHORIZED", "Sign in to upload a source.");

  let upload;
  try {
    assertRightsConfirmed(input.rightsConfirmed);
    upload = validateUploadCandidate({
      name: input.filename,
      size: input.sizeBytes,
      contentType: input.contentType,
    });
  } catch (error) {
    if (error instanceof UploadValidationError) {
      return failure(error.code, error.message);
    }
    return failure("INVALID_FILE", "The selected file could not be validated.");
  }

  const source = await db.source.create({
    data: {
      userId,
      kind: "UPLOAD",
      storageMode: "PERSISTED_UPLOAD",
      status: "CREATED",
      title: upload.name,
      sizeBytes: BigInt(upload.size),
      rightsConfirmedAt: new Date(),
    },
    select: { id: true },
  });

  const key = sourceOriginalKey(source.id);

  try {
    const signedUrl = await getSignedUrl(
      s3Client,
      new PutObjectCommand({
        Bucket: s3Bucket,
        Key: key,
        ContentType: upload.contentType,
        ContentLength: upload.size,
      }),
      { expiresIn: SIGNED_URL_EXPIRES_SEC },
    );

    return {
      ok: true,
      sourceId: source.id,
      key,
      signedUrl,
      expiresInSec: SIGNED_URL_EXPIRES_SEC,
    };
  } catch (error) {
    // Do not leave a CREATED row pointing at a key nobody can write to.
    await db.source.delete({ where: { id: source.id } }).catch(() => undefined);
    return failure("PRESIGN_FAILED", describeError(error));
  }
}

export async function confirmSourceUpload(
  sourceId: string,
): Promise<ConfirmUploadResult> {
  const userId = await currentUserId();
  if (userId === null)
    return failure("UNAUTHORIZED", "Sign in to confirm an upload.");

  const source = await db.source.findFirst({
    where: { id: sourceId, userId, kind: "UPLOAD" },
    select: { id: true, sizeBytes: true, status: true },
  });
  if (source === null) {
    return failure(
      "SOURCE_NOT_FOUND",
      "That upload does not exist for this account.",
    );
  }
  if (source.sizeBytes === null) {
    return failure(
      "SIZE_UNKNOWN",
      "The upload has no recorded size, so it cannot be verified. Start the upload again.",
    );
  }
  if (!canConfirmUploadStatus(source.status)) {
    return failure(
      "SOURCE_NOT_UPLOADABLE",
      `This source is already ${source.status}; upload confirmation cannot move it backwards.`,
    );
  }

  const key = sourceOriginalKey(source.id);
  const expectedSize = Number(source.sizeBytes);

  let head: RemoteHead | null;
  try {
    const response = await s3Client.send(
      new HeadObjectCommand({ Bucket: s3Bucket, Key: key }),
    );
    head = {
      bytes: Number(response.ContentLength ?? 0),
      contentType: response.ContentType ?? null,
    };
  } catch (error) {
    if (isNotFound(error)) {
      head = null;
    } else {
      return failure("STORAGE_ERROR", describeError(error));
    }
  }

  try {
    // The content type is not persisted on Source, so only size is compared.
    // The presigned PUT already bound the type; bytes are the proof we keep.
    verifyUploadedObject({ size: expectedSize, contentType: "" }, head);
  } catch (error) {
    if (error instanceof UploadVerificationError) {
      return failure(error.code, error.message);
    }
    return failure("VERIFICATION_FAILED", describeError(error));
  }

  const verifiedBytes = BigInt(head?.bytes ?? expectedSize);

  const applied = await db.$transaction(async (tx) => {
    // Re-check the status in the same write that marks the upload ready. A
    // concurrent scan or review transition must not be overwritten with READY.
    const updated = await tx.source.updateMany({
      where: {
        id: source.id,
        userId,
        kind: "UPLOAD",
        status: { in: ["CREATED", "READY"] },
      },
      data: {
        status: "READY",
        sizeBytes: verifiedBytes,
        lastError: null,
      },
    });
    if (updated.count === 0) return false;

    const existing = await tx.artifact.findFirst({
      where: { sourceId: source.id, kind: SOURCE_ORIGINAL_KIND },
      select: { id: true },
    });
    if (existing === null) {
      await tx.artifact.create({
        data: {
          sourceId: source.id,
          kind: SOURCE_ORIGINAL_KIND,
          s3Key: key,
          bytes: verifiedBytes,
          sha256: null,
        },
      });
    }
    return true;
  });
  if (!applied) {
    return failure(
      "SOURCE_NOT_UPLOADABLE",
      "This source changed state while the upload was being confirmed; it was not reset to READY.",
    );
  }

  revalidatePath("/dashboard");
  return { ok: true, sourceId: source.id };
}

export async function createUrlSource(input: {
  kind: SourceKind;
  url: string;
  rightsConfirmed: boolean;
}): Promise<CreateUrlSourceResult> {
  const userId = await currentUserId();
  if (userId === null)
    return failure("UNAUTHORIZED", "Sign in to add a source.");

  try {
    assertRightsConfirmed(input.rightsConfirmed);
  } catch (error) {
    if (error instanceof UploadValidationError) {
      return failure(error.code, error.message);
    }
    return failure(
      "RIGHTS_REQUIRED",
      "Confirm the rights before adding a source.",
    );
  }

  if (input.kind !== "YOUTUBE" && input.kind !== "TWITCH") {
    return failure(
      "UNSUPPORTED_KIND",
      "Only YouTube and Twitch links are accepted.",
    );
  }

  let parsed;
  try {
    parsed = parseSourceUrl(input.kind, input.url);
  } catch (error) {
    if (error instanceof InvalidSourceUrlError) {
      return failure(error.code, error.message);
    }
    return failure("INVALID_URL", "That link could not be parsed.");
  }

  // A repeated submission must not probe the remote service again.
  const already = await db.source.findFirst({
    where: {
      userId,
      kind: parsed.kind,
      providerId: parsed.providerId,
    },
    select: { id: true },
  });
  if (already !== null) {
    return { ok: true, sourceId: already.id };
  }

  // The composition root injects the approved yt-dlp binary and FFmpeg pair.
  // When either is missing the registry keeps refusing, but the operator gets
  // the resolver's reason instead of a generic "unsupported".
  const composed = createProductionSourceRegistry();

  let meta: SourceMeta;
  try {
    meta = await composed.registry.probe({
      kind: parsed.kind,
      url: parsed.url,
    });
  } catch (error) {
    if (error instanceof SourceRejectedError) {
      return failure(error.code, error.detail);
    }
    if (error instanceof UnsupportedCapabilityError) {
      return failure(
        "UNSUPPORTED",
        composed.config.enabled ? error.message : composed.config.reason,
      );
    }
    if (
      error instanceof UnsupportedSourceKindError ||
      error instanceof AdapterContractError
    ) {
      return failure("ADAPTER_ERROR", error.message);
    }
    return failure("PROBE_FAILED", describeError(error));
  }

  // The seven-hour ceiling is decided here, before a Source row exists: an
  // over-long link must not become a row that only fails at the first dispatch.
  const durationProblem = sourceDurationProblem(meta.durationSec);
  if (durationProblem !== null) {
    return failure(
      meta.durationSec > MAX_SOURCE_DURATION_SEC
        ? "SOURCE_TOO_LONG"
        : "DURATION_UNKNOWN",
      durationProblem,
    );
  }

  let created: { id: string };
  try {
    created = await db.source.create({
      data: {
        userId,
        kind: parsed.kind,
        storageMode: "EPHEMERAL_URL",
        status: "READY",
        url: parsed.url,
        providerId: parsed.providerId,
        title: meta.title,
        durationSec: Math.round(meta.durationSec),
        width: meta.width ?? null,
        height: meta.height ?? null,
        fps: meta.fps ?? null,
        sizeBytes: meta.sizeBytes === undefined ? null : BigInt(meta.sizeBytes),
        thumbnailUrl: meta.thumbnailUrl ?? null,
        language: meta.language ?? null,
        rightsConfirmedAt: new Date(),
      },
      select: { id: true },
    });
  } catch (error) {
    // A concurrent submission of the same link won the unique key. Adopt its
    // row instead of surfacing a database error or creating duplicate work.
    const winner = await db.source.findFirst({
      where: {
        userId,
        kind: parsed.kind,
        providerId: parsed.providerId,
      },
      select: { id: true },
    });
    if (winner === null) throw error;
    return { ok: true, sourceId: winner.id };
  }

  revalidatePath("/dashboard");
  return { ok: true, sourceId: created.id };
}
