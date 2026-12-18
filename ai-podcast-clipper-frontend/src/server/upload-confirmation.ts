/**
 * Confirmation core for a direct upload.
 *
 * The server action owns Auth.js and the S3 HEAD call. This module owns the
 * ownership check, the READY-only transition and the artifact record, with the
 * database and object lookup injected. That makes the security rules testable
 * against real PostgreSQL without a browser or an external storage call.
 */

import type { PrismaClient } from "@prisma/client";

import { sourceOriginalKey } from "../lib/sources/index.ts";
import {
  UploadVerificationError,
  canConfirmUploadStatus,
  verifyUploadedObject,
  type ConfirmUploadResult,
  type RemoteHead,
} from "../lib/sources/upload-intake.ts";
import { sanitizeStorageError } from "./storage-errors.ts";

const SOURCE_ORIGINAL_KIND = "source-original";

export interface ConfirmUploadDeps {
  db: PrismaClient;
  userId: string | null;
  sourceId: string;
  /** HEAD the deterministic object key; null means the object is absent. */
  headObject: (key: string) => Promise<RemoteHead | null>;
}

function failure(code: string, message: string) {
  return { ok: false as const, code, message };
}

function describeError(error: unknown): string {
  return sanitizeStorageError(error);
}

export async function confirmUpload(
  deps: ConfirmUploadDeps,
): Promise<ConfirmUploadResult> {
  const { db, userId, sourceId } = deps;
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
    head = await deps.headObject(key);
  } catch (error) {
    return failure("STORAGE_ERROR", describeError(error));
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
    // Serialize concurrent confirmations for this source. Without the row lock,
    // two transactions can both see no artifact and both insert one.
    await tx.$queryRaw`SELECT "id" FROM "Source" WHERE "id" = ${source.id} FOR UPDATE`;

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

  return { ok: true, sourceId: source.id };
}
