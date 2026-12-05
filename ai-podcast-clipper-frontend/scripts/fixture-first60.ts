/**
 * Read-only preparation for the first 60 s fixture.
 *
 * It does three things and nothing else:
 *
 *  1. HEAD the existing 100 s B2 object and the intended destination key.
 *  2. Print the exact Prisma `create` payloads for Source, Section and Chunk,
 *     including the ownership/FK values.
 *  3. Print the exact O-06 Approval payload and the server-side copy plan.
 *
 * It never writes to the database, never copies, uploads or deletes an object,
 * and never prints a credential.
 *
 * Run from `ai-podcast-clipper-frontend/`:
 *
 *   node --env-file-if-exists=.env.local \
 *        --env-file-if-exists=../ai-podcast-clipper-backend/.env.modal.local \
 *        scripts/fixture-first60.ts
 */

import {
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const SOURCE_KEY = "39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4";
const DEST_KEY = "sources/source-first60/original";

const OWNER_USER_ID = "cmwkqe5h60000vng8c6le82un";
const SOURCE_ID = "source-first60";
const SECTION_ID = "section-first60";
const CHUNK_ID = "chunk-first60";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required (read-only probe cannot run without it)`);
  }
  return value.trim();
}

function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

const sourceCreate = {
  id: SOURCE_ID,
  userId: OWNER_USER_ID,
  kind: "UPLOAD",
  storageMode: "PERSISTED_UPLOAD",
  status: "READY",
  durationSec: 100,
  title: "FaZe Twitch excerpt 05:00-07:00 (640x360, 100s).mp4",
};

const sectionCreate = {
  id: SECTION_ID,
  sourceId: SOURCE_ID,
  index: 0,
  startSec: 0,
  endSec: 60,
  status: "PENDING",
  candidateCount: 0,
};

const chunkCreate = {
  id: CHUNK_ID,
  sourceId: SOURCE_ID,
  sectionId: SECTION_ID,
  index: 0,
  startSec: 0,
  endSec: 60,
  status: "PENDING",
  attempts: 0,
};

const approvalCreate = {
  sourceId: SOURCE_ID,
  sectionId: SECTION_ID,
  kind: "MODAL_SECTION",
  operation: "modal-evidence-run",
  estimatedCostUsd: 0.0342,
  estimatedRuntimeSec: 63,
  approvedAt: "<set to the UTC instant you checked the Modal dashboard>",
  approvedBy: "<your operator identity>",
  consumedAt: null,
  note: "O-06 first controlled 60s evidence run, chunk-first60:1",
};

async function head(
  client: S3Client,
  bucket: string,
  key: string,
): Promise<{ exists: boolean; size?: number; type?: string; etag?: string }> {
  try {
    const result = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return {
      exists: true,
      ...(result.ContentLength === undefined ? {} : { size: result.ContentLength }),
      ...(result.ContentType === undefined ? {} : { type: result.ContentType }),
      ...(result.ETag === undefined ? {} : { etag: result.ETag }),
    };
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode;
    if (status === 404) return { exists: false };
    throw error;
  }
}

async function main(): Promise<void> {
  const endpoint = requireEnv("S3_ENDPOINT");
  const region = requireEnv("AWS_REGION");
  const accessKeyId = requireEnv("AWS_ACCESS_KEY_ID");
  const secretAccessKey = requireEnv("AWS_SECRET_ACCESS_KEY");
  const bucket = requireEnv("S3_BUCKET_NAME");

  const client = new S3Client({
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });

  const source = await head(client, bucket, SOURCE_KEY);
  const destination = await head(client, bucket, DEST_KEY);

  console.log("=== storage (read-only HEAD) ===");
  console.log(`bucket: ${bucket}`);
  console.log(`source key: ${SOURCE_KEY}`);
  console.log(`source exists: ${source.exists}`);
  if (source.exists) {
    console.log(`source bytes: ${String(source.size)}`);
    console.log(`source content-type: ${source.type ?? "(none)"}`);
    console.log(`source etag: ${source.etag ?? "(none)"}`);
  }
  console.log(`destination key: ${DEST_KEY}`);
  console.log(`destination exists: ${destination.exists}`);
  if (destination.exists) {
    console.log("destination is occupied: do not overwrite without an explicit decision.");
  }

  console.log("");
  console.log("=== server-side copy plan (NOT EXECUTED) ===");
  console.log(
    `CopyObject Bucket=${bucket} Key=${DEST_KEY} CopySource=${bucket}/${SOURCE_KEY}`,
  );
  console.log("MetadataDirective: COPY (server-side; no download, no re-encode)");
  console.log("After the copy, verify:");
  console.log("  - ContentLength is identical");
  console.log("  - SHA-256 is 59a4312fa9768949f6bc2f330e5a381f5b6a810f42716c1950899cac521a5853");
  console.log("  - ffprobe duration is 100.01s, H.264 640x360, AAC 48kHz stereo");
  console.log("  - a Range GET for bytes 0-1023 returns 206 and 1024 bytes");

  console.log("");
  console.log("=== exact Prisma create payloads (NOT INSERTED) ===");
  console.log("Source:");
  console.log(json(sourceCreate));
  console.log("Section:");
  console.log(json(sectionCreate));
  console.log("Chunk:");
  console.log(json(chunkCreate));

  console.log("");
  console.log("=== O-06 approval payload (NOT CREATED) ===");
  console.log(json(approvalCreate));

  console.log("");
  console.log("=== manifest ===");
  console.log("docs/evidence/first60.json");
  console.log("Replace approvalId with the id returned when the approval row is created.");
  console.log("attempt must stay 1; the chunk must be PENDING with attempts = 0.");

  client.destroy();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
