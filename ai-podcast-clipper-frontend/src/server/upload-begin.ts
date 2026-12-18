/**
 * Begin a direct upload: validate, create a CREATED source and sign one PUT.
 *
 * Auth.js, Prisma and the S3 signer are injected so the lifecycle can be tested
 * with real PostgreSQL and a fake signer. The action layer remains a thin
 * wrapper around this function.
 */

import type { PrismaClient } from "@prisma/client";

import { sourceOriginalKey } from "../lib/sources/index.ts";
import {
  UploadValidationError,
  assertRightsConfirmed,
  validateUploadCandidate,
  type BeginUploadResult,
} from "../lib/sources/upload-intake.ts";
import { sanitizeStorageError } from "./storage-errors.ts";

export const SIGNED_UPLOAD_EXPIRES_SEC = 600;

export interface BeginUploadDeps {
  db: PrismaClient;
  userId: string | null;
  input: {
    filename: string;
    contentType: string;
    sizeBytes: number;
    rightsConfirmed: boolean;
  };
  /** Sign one PUT for the deterministic object key. */
  signPut: (input: {
    key: string;
    contentType: string;
    sizeBytes: number;
    expiresInSec: number;
  }) => Promise<string>;
}

function failure(code: string, message: string) {
  return { ok: false as const, code, message };
}

export async function beginUpload(
  deps: BeginUploadDeps,
): Promise<BeginUploadResult> {
  if (deps.userId === null) {
    return failure("UNAUTHORIZED", "Sign in to upload a source.");
  }

  let upload;
  try {
    assertRightsConfirmed(deps.input.rightsConfirmed);
    upload = validateUploadCandidate({
      name: deps.input.filename,
      size: deps.input.sizeBytes,
      contentType: deps.input.contentType,
    });
  } catch (error) {
    if (error instanceof UploadValidationError) {
      return failure(error.code, error.message);
    }
    return failure("INVALID_FILE", "The selected file could not be validated.");
  }

  const source = await deps.db.source.create({
    data: {
      userId: deps.userId,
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
    const signedUrl = await deps.signPut({
      key,
      contentType: upload.contentType,
      sizeBytes: upload.size,
      expiresInSec: SIGNED_UPLOAD_EXPIRES_SEC,
    });
    return {
      ok: true,
      sourceId: source.id,
      key,
      signedUrl,
      expiresInSec: SIGNED_UPLOAD_EXPIRES_SEC,
    };
  } catch (error) {
    // Do not leave a CREATED row pointing at a key nobody can write to.
    await deps.db.source.delete({ where: { id: source.id } }).catch(() => undefined);
    return failure("PRESIGN_FAILED", sanitizeStorageError(error));
  }
}
