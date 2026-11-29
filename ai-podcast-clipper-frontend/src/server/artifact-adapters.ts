/**
 * Concrete stores for `uploadRenderedClip`.
 *
 * Kept apart from the ordering logic so that module has no `~/env`, no S3
 * client and no Prisma client — which is what lets its tests run under Node's
 * loader without touching configuration.
 *
 * B2 needs path-style addressing and rejects some checksum headers, so the
 * shared `s3Client` is reused rather than constructed here.
 */

import { createReadStream } from "node:fs";

import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import type { PrismaClient } from "@prisma/client";

import type { ArtifactStore, ObjectStore } from "./render-upload.ts";
import type { RetentionObjectRemover } from "./retention-service.ts";
import { s3Bucket, s3Client } from "./s3.ts";

export function createS3ObjectStore(
  client: typeof s3Client = s3Client,
  bucket: string = s3Bucket,
): ObjectStore {
  return {
    async put({ filePath, key, contentType }) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: createReadStream(filePath),
          ContentType: contentType,
        }),
      );
    },
    async head(key) {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          bytes: Number(result.ContentLength ?? 0),
          etag: result.ETag ?? null,
        };
      } catch (error) {
        const name = (error as { name?: string }).name;
        if (name === "NotFound" || name === "NoSuchKey") return null;
        throw error;
      }
    },
  };
}

export function createPrismaArtifactStore(db: PrismaClient): ArtifactStore {
  return {
    async create(row) {
      const created = await db.artifact.create({
        data: {
          sourceId: row.sourceId,
          chunkId: row.chunkId,
          kind: row.kind,
          s3Key: row.s3Key,
          bytes: BigInt(row.bytes),
          sha256: row.sha256,
        },
        select: { id: true },
      });
      return { id: created.id };
    },
  };
}

/**
 * DeleteObject is idempotent: removing a key that is already gone is a success,
 * which is exactly what a resumed retention sweep needs.
 */
export function createS3ObjectRemover(
  client: typeof s3Client = s3Client,
  bucket: string = s3Bucket,
): RetentionObjectRemover {
  return {
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}
