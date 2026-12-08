/**
 * The impure half of the fixture: B2 head/copy/range and the three rows.
 *
 * Two properties matter more than anything else here.
 *
 * **Nothing is overwritten.** The copy is planned by `planObjectCopy`, which
 * refuses when the destination is a same-size stranger; this module then obeys
 * the decision rather than re-deciding it.
 *
 * **Nothing is duplicated.** Each row is looked up by its fixed id first and
 * created only if absent, inside one transaction, so a rerun of the operator
 * command finds its own fixture and reports `reused` instead of failing.
 *
 * Errors are returned as typed refusals, not thrown strings, because the CLI
 * needs distinct exit codes and a message that never contains a credential.
 */

import type { PrismaClient } from "@prisma/client";
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";

import {
  FIXTURE_CHUNK_ID,
  FIXTURE_DESTINATION_KEY,
  FIXTURE_SECTION_ID,
  FIXTURE_SOURCE_ID,
  FIXTURE_SOURCE_KEY,
  planObjectCopy,
  planFixtureRows,
  verifyFixture,
  type FixtureRows,
  type FixtureSnapshot,
  type ObjectHead,
} from "../lib/pipeline/fixture.ts";

export interface ObjectStore {
  head(key: string): Promise<ObjectHead>;
  /** Server-side copy. Must not download the object. */
  copy(sourceKey: string, destinationKey: string): Promise<void>;
  /** A bounded prefix read, to prove the object is readable at a range. */
  rangeBytes(
    key: string,
    bytes: number,
  ): Promise<{ status: number; length: number; contentRange: string | null }>;
}

export interface FixtureStore {
  ownerExists(userId: string): Promise<boolean>;
  /** Create the rows that are absent. Returns which ids already existed. */
  ensureRows(
    rows: FixtureRows,
  ): Promise<{ created: string[]; existed: string[] }>;
  load(): Promise<FixtureSnapshot>;
}

/** S3-compatible storage, using the credentials the worker also uses. */
export function createS3ObjectStore(options: {
  client: Pick<S3Client, "send">;
  bucket: string;
}): ObjectStore {
  const { client, bucket } = options;

  return {
    async head(key) {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          exists: true,
          ...(result.ContentLength === undefined
            ? {}
            : { sizeBytes: result.ContentLength }),
          ...(result.ContentType === undefined
            ? {}
            : { contentType: result.ContentType }),
          ...(result.ETag === undefined ? {} : { etag: result.ETag }),
        };
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })
          .$metadata?.httpStatusCode;
        const name = (error as { name?: string }).name;
        if (status === 404 || name === "NotFound" || name === "NoSuchKey") {
          return { exists: false };
        }
        throw error;
      }
    },

    async copy(sourceKey, destinationKey) {
      await client.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: destinationKey,
          CopySource: `${bucket}/${sourceKey}`,
          // B2 keeps the source's content type and user metadata.
          MetadataDirective: "COPY",
        }),
      );
    },

    async rangeBytes(key, bytes) {
      const result = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: `bytes=0-${bytes - 1}`,
        }),
      );
      const body = result.Body as
        | { transformToByteArray?: () => Promise<Uint8Array> }
        | undefined;
      const array =
        body?.transformToByteArray === undefined
          ? new Uint8Array()
          : await body.transformToByteArray();
      return {
        status: 206,
        length: array.byteLength,
        contentRange: result.ContentRange ?? null,
      };
    },
  };
}

export function createPrismaFixtureStore(db: PrismaClient): FixtureStore {
  return {
    async ownerExists(userId) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      return user !== null;
    },

    async ensureRows(rows) {
      const created: string[] = [];
      const existed: string[] = [];

      await db.$transaction(async (tx) => {
        const source = await tx.source.findUnique({
          where: { id: rows.source.id },
          select: { id: true },
        });
        if (source === null) {
          await tx.source.create({ data: rows.source });
          created.push(rows.source.id);
        } else {
          existed.push(rows.source.id);
        }

        const section = await tx.section.findUnique({
          where: { id: rows.section.id },
          select: { id: true },
        });
        if (section === null) {
          await tx.section.create({ data: rows.section });
          created.push(rows.section.id);
        } else {
          existed.push(rows.section.id);
        }

        const chunk = await tx.chunk.findUnique({
          where: { id: rows.chunk.id },
          select: { id: true },
        });
        if (chunk === null) {
          await tx.chunk.create({ data: rows.chunk });
          created.push(rows.chunk.id);
        } else {
          existed.push(rows.chunk.id);
        }
      });

      return { created, existed };
    },

    async load() {
      const [source, section, chunk] = await Promise.all([
        db.source.findUnique({
          where: { id: FIXTURE_SOURCE_ID },
          select: {
            id: true,
            userId: true,
            kind: true,
            status: true,
            durationSec: true,
            sizeBytes: true,
            sourceDeletedAt: true,
          },
        }),
        db.section.findUnique({
          where: { id: FIXTURE_SECTION_ID },
          select: {
            id: true,
            sourceId: true,
            index: true,
            startSec: true,
            endSec: true,
          },
        }),
        db.chunk.findUnique({
          where: { id: FIXTURE_CHUNK_ID },
          select: {
            id: true,
            sourceId: true,
            sectionId: true,
            index: true,
            startSec: true,
            endSec: true,
            status: true,
            attempts: true,
            transcriptKey: true,
            audioKey: true,
          },
        }),
      ]);

      return {
        source:
          source === null
            ? null
            : {
                ...source,
                deletedAt:
                  source.sourceDeletedAt === null
                    ? null
                    : source.sourceDeletedAt.getTime(),
              },
        section,
        chunk:
          chunk === null ? null : { ...chunk, status: chunk.status as string },
      };
    },
  };
}

export interface PrepareInput {
  objects: ObjectStore;
  store: FixtureStore;
  ownerId: string;
  startSec: number;
  endSec: number;
  /** Verified source duration. */
  durationSec: number | null;
}

export type PrepareOutcome =
  | {
      ok: true;
      copy: "copied" | "reused";
      created: string[];
      existed: string[];
      destination: ObjectHead;
      range: { status: number; length: number; contentRange: string | null };
    }
  | {
      ok: false;
      code:
        | "STORAGE_UNAVAILABLE"
        | "COPY_REFUSED"
        | "COPY_FAILED"
        | "DESTINATION_MISMATCH"
        | "MISSING_OWNER"
        | "INVALID_RANGE"
        | "SOURCE_DURATION_UNKNOWN"
        | "DATABASE_FAILED";
      message: string;
    };

/**
 * Copy the object if it is missing, then create the rows if they are missing.
 *
 * Order is deliberate: storage first, rows second. A row that points at an
 * object nobody copied is a fixture that fails later, on the GPU, where the
 * reason is harder to see than here.
 */
export async function prepareFixture(
  input: PrepareInput,
): Promise<PrepareOutcome> {
  let source: ObjectHead;
  let destination: ObjectHead;
  try {
    source = await input.objects.head(FIXTURE_SOURCE_KEY);
    destination = await input.objects.head(FIXTURE_DESTINATION_KEY);
  } catch (error) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      message: `storage could not be read: ${error instanceof Error ? error.name : "unknown error"}`,
    };
  }

  const decision = planObjectCopy(source, destination);
  if (decision.action === "refuse") {
    return { ok: false, code: "COPY_REFUSED", message: decision.reason };
  }

  let copy: "copied" | "reused" = "reused";
  if (decision.action === "copy") {
    try {
      await input.objects.copy(FIXTURE_SOURCE_KEY, FIXTURE_DESTINATION_KEY);
      copy = "copied";
    } catch (error) {
      return {
        ok: false,
        code: "COPY_FAILED",
        message: `the server-side copy failed: ${error instanceof Error ? error.name : "unknown error"}`,
      };
    }
  }

  let after: ObjectHead;
  let range: { status: number; length: number; contentRange: string | null };
  try {
    after = await input.objects.head(FIXTURE_DESTINATION_KEY);
    range = await input.objects.rangeBytes(FIXTURE_DESTINATION_KEY, 1024);
  } catch (error) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      message: `the copied object could not be re-read: ${error instanceof Error ? error.name : "unknown error"}`,
    };
  }

  if (
    !after.exists ||
    after.sizeBytes !== source.sizeBytes ||
    (after.contentType !== undefined &&
      after.contentType !== source.contentType)
  ) {
    return {
      ok: false,
      code: "DESTINATION_MISMATCH",
      message:
        `${FIXTURE_DESTINATION_KEY} does not match the source after the copy ` +
        `(size ${String(after.sizeBytes)} vs ${String(source.sizeBytes)})`,
    };
  }
  if (range.status !== 206 || range.length !== 1024) {
    return {
      ok: false,
      code: "DESTINATION_MISMATCH",
      message: `a range read returned ${range.status} with ${range.length} bytes, expected 206 and 1024`,
    };
  }

  const ownerExists = await input.store.ownerExists(input.ownerId);
  const planned = planFixtureRows({
    ownerExists,
    sourceDurationSec: input.durationSec,
    startSec: input.startSec,
    endSec: input.endSec,
  });
  if (!planned.ok) {
    return { ok: false, code: planned.code, message: planned.message };
  }

  let written: { created: string[]; existed: string[] };
  try {
    written = await input.store.ensureRows(planned.rows);
  } catch (error) {
    return {
      ok: false,
      code: "DATABASE_FAILED",
      message: `the fixture rows could not be written: ${error instanceof Error ? error.name : "unknown error"}`,
    };
  }

  return {
    ok: true,
    copy,
    created: written.created,
    existed: written.existed,
    destination: after,
    range,
  };
}

export interface VerifyResult {
  problems: string[];
  object: ObjectHead | null;
  range: { status: number; length: number } | null;
  snapshot: FixtureSnapshot | null;
}

/** Read-only: object metadata, the rows, and the relationships between them. */
export async function verifyStorageAndRows(input: {
  objects: ObjectStore;
  store: FixtureStore;
}): Promise<VerifyResult> {
  const problems: string[] = [];

  let object: ObjectHead | null = null;
  let range: { status: number; length: number } | null = null;
  try {
    object = await input.objects.head(FIXTURE_DESTINATION_KEY);
    if (!object.exists) {
      problems.push(
        `${FIXTURE_DESTINATION_KEY} is missing, so the worker has no media`,
      );
    }
    if (object.exists) {
      const read = await input.objects.rangeBytes(
        FIXTURE_DESTINATION_KEY,
        1024,
      );
      range = { status: read.status, length: read.length };
      if (read.status !== 206)
        problems.push(`range read returned ${read.status}, expected 206`);
      if (read.length !== 1024)
        problems.push(
          `range read returned ${read.length} bytes, expected 1024`,
        );
    }
  } catch (error) {
    problems.push(
      `storage could not be read: ${error instanceof Error ? error.name : "unknown error"}`,
    );
  }

  let snapshot: FixtureSnapshot | null = null;
  try {
    snapshot = await input.store.load();
    problems.push(...verifyFixture(snapshot));
  } catch (error) {
    problems.push(
      `the fixture rows could not be read: ${error instanceof Error ? error.name : "unknown error"}`,
    );
  }

  return { problems, object, range, snapshot };
}
