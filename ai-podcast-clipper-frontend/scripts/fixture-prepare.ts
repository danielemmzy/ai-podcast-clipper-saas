/**
 * `npm run fixture:prepare` / `npm run fixture:verify` — the first evidence
 * fixture.
 *
 * Default mode is **verify**: it reads B2 and Neon and prints what it found. It
 * never writes. `--apply` performs the server-side copy (only when the
 * destination is absent) and creates the three rows (only when they are absent),
 * then verifies the result.
 *
 * Neither mode dispatches anything: no `/v1/scan`, no Modal task, no Gemini
 * call, no approval. The most it can do to B2 is copy one object to a key that
 * does not exist, and the most it can do to Neon is create three rows that
 * nothing reads until the evidence run.
 *
 * Exit codes: 0 ok, 2 configuration, 3 storage, 4 database, 5 fixture scope.
 */

import { PrismaClient } from "@prisma/client";
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import {
  FIXTURE_CHUNK_ID,
  FIXTURE_DESTINATION_KEY,
  FIXTURE_EXPECTED,
  FIXTURE_OWNER_ID,
  FIXTURE_SECTION_ID,
  FIXTURE_SOURCE_ID,
  FIXTURE_SOURCE_KEY,
  FIXTURE_WINDOW,
} from "../src/lib/pipeline/fixture.ts";
import { redactSecrets } from "../src/lib/pipeline/worker-config.ts";
import {
  createPrismaFixtureStore,
  createS3ObjectStore,
  prepareFixture,
  verifyStorageAndRows,
} from "../src/server/fixture-service.ts";

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_STORAGE = 3;
const EXIT_DATABASE = 4;
const EXIT_SCOPE = 5;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function parseArgs(argv: string[]): { apply: boolean } {
  let apply = false;
  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("fixture:prepare [--apply] [--help]");
      console.log("  default: read-only verification");
      console.log(
        "  --apply: copy the object if absent and create absent rows",
      );
      process.exit(EXIT_OK);
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  return { apply };
}

/**
 * Read the media duration without downloading the object: ffprobe seeks to the
 * container header over a short-lived presigned URL. The URL is never printed,
 * never written to disk, and expires in two minutes.
 */
async function probeDurationSec(presignedUrl: string): Promise<number | null> {
  const { spawn } = await import("node:child_process");
  const { resolve: resolvePath } = await import("node:path");
  const binary = resolvePath(
    process.cwd(),
    "..",
    "tools",
    "ffmpeg",
    "ffprobe.exe",
  );
  return await new Promise<number | null>((resolvePromise) => {
    const child = spawn(
      binary,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        presignedUrl,
      ],
      { windowsHide: true },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.on("error", () => resolvePromise(null));
    child.on("close", () => {
      const value = Number(out.trim());
      resolvePromise(Number.isFinite(value) && value > 0 ? value : null);
    });
  });
}

async function main(): Promise<number> {
  const { apply } = parseArgs(process.argv.slice(2));

  let bucket: string;
  let client: S3Client;
  let db: PrismaClient;
  try {
    bucket = requireEnv("S3_BUCKET_NAME");
    const endpoint = requireEnv("S3_ENDPOINT");
    const region = requireEnv("AWS_REGION");
    client = new S3Client({
      region,
      endpoint,
      credentials: {
        accessKeyId: requireEnv("AWS_ACCESS_KEY_ID"),
        secretAccessKey: requireEnv("AWS_SECRET_ACCESS_KEY"),
      },
    });
    requireEnv("DATABASE_URL");
    db = new PrismaClient();
  } catch (error) {
    console.error(
      `config: ${error instanceof Error ? error.message : "invalid configuration"}`,
    );
    return EXIT_CONFIG;
  }

  const objects = createS3ObjectStore({ client, bucket });
  const store = createPrismaFixtureStore(db);

  console.log(`mode: ${apply ? "APPLY" : "VERIFY (read-only)"}`);
  console.log(`source object: ${FIXTURE_SOURCE_KEY}`);
  console.log(`destination object: ${FIXTURE_DESTINATION_KEY}`);
  console.log(
    `fixture: ${FIXTURE_SOURCE_ID} / ${FIXTURE_SECTION_ID} / ${FIXTURE_CHUNK_ID} ` +
      `(${FIXTURE_WINDOW.startSec}-${FIXTURE_WINDOW.endSec} s)`,
  );
  console.log("");

  try {
    if (apply) {
      // The duration is measured from the object itself, never assumed: the
      // chunk range is validated against it before any row is written.
      const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: bucket, Key: FIXTURE_SOURCE_KEY }),
        { expiresIn: 120 },
      );
      const measured = await probeDurationSec(url);
      console.log(
        `measured duration: ${measured === null ? "(ffprobe unavailable)" : `${measured.toFixed(3)} s`}`,
      );

      const outcome = await prepareFixture({
        objects,
        store,
        ownerId: FIXTURE_OWNER_ID,
        startSec: FIXTURE_WINDOW.startSec,
        endSec: FIXTURE_WINDOW.endSec,
        durationSec: measured,
      });

      if (!outcome.ok) {
        console.error(`prepare: ${outcome.code}`);
        console.error(`prepare: ${redactSecrets(outcome.message)}`);
        if (
          outcome.code === "STORAGE_UNAVAILABLE" ||
          outcome.code === "COPY_FAILED"
        ) {
          return EXIT_STORAGE;
        }
        if (outcome.code === "DATABASE_FAILED") return EXIT_DATABASE;
        if (
          outcome.code === "COPY_REFUSED" ||
          outcome.code === "DESTINATION_MISMATCH"
        ) {
          return EXIT_SCOPE;
        }
        return EXIT_SCOPE;
      }

      console.log(`copy: ${outcome.copy}`);
      console.log(
        `rows created: ${outcome.created.length === 0 ? "(none)" : outcome.created.join(", ")}`,
      );
      console.log(
        `rows reused: ${outcome.existed.length === 0 ? "(none)" : outcome.existed.join(", ")}`,
      );
      console.log(
        `destination size: ${String(outcome.destination.sizeBytes)} bytes`,
      );
      console.log(
        `destination content-type: ${outcome.destination.contentType ?? "(none)"}`,
      );
      console.log(
        `range read: ${outcome.range.status}, ${outcome.range.length} bytes`,
      );
      console.log("");
    }

    const report = await verifyStorageAndRows({ objects, store });

    if (report.object !== null) {
      console.log(`object exists: ${report.object.exists}`);
      console.log(
        report.object.exists
          ? `object size: ${String(report.object.sizeBytes)} bytes (expected ${FIXTURE_EXPECTED.sizeBytes})`
          : `object size: (absent; expected ${FIXTURE_EXPECTED.sizeBytes} bytes)`,
      );
      console.log(
        `object content-type: ${report.object.contentType ?? "(none)"}`,
      );
      console.log(`object etag: ${report.object.etag ?? "(none)"}`);
      if (report.range !== null) {
        console.log(
          `range read: ${report.range.status}, ${report.range.length} bytes`,
        );
      }
    }

    const { snapshot } = report;
    if (snapshot !== null) {
      console.log(
        `source: ${snapshot.source === null ? "MISSING" : `${snapshot.source.id} (${snapshot.source.status}, ${String(snapshot.source.durationSec)} s)`}`,
      );
      console.log(
        `section: ${snapshot.section === null ? "MISSING" : `${snapshot.section.id} ${snapshot.section.startSec}-${snapshot.section.endSec} s`}`,
      );
      console.log(
        `chunk: ${snapshot.chunk === null ? "MISSING" : `${snapshot.chunk.id} ${snapshot.chunk.startSec}-${snapshot.chunk.endSec} s ${snapshot.chunk.status} attempts=${snapshot.chunk.attempts}`}`,
      );
    }

    console.log("");
    if (report.problems.length > 0) {
      console.log("problems:");
      for (const problem of report.problems)
        console.log(`  - ${redactSecrets(problem)}`);
      console.log("");
      console.log("result: FIXTURE INCOMPLETE");
      return EXIT_SCOPE;
    }

    console.log("result: FIXTURE VERIFIED");
    console.log(
      "no GPU task, no Gemini request, no scan dispatch, no approval consumed",
    );
    return EXIT_OK;
  } catch (error) {
    console.error(
      `failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
    );
    return EXIT_DATABASE;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
    process.exit(EXIT_SCOPE);
  },
);
