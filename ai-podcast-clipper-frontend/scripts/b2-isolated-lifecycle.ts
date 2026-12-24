/**
 * Bounded isolated Backblaze B2 lifecycle test.
 *
 * Uses ONLY `B2_TEST_*` credentials and bucket. Refuses to run when any test
 * value equals a production value, and only deletes keys under the run prefix.
 *
 *   node --env-file-if-exists=.env.local scripts/b2-isolated-lifecycle.ts --dry-run
 *   node --env-file-if-exists=.env.local scripts/b2-isolated-lifecycle.ts --apply
 *
 * Dry run reads no network resource and writes nothing. Apply performs one tiny
 * fixture lifecycle and always attempts cleanup. No secret or signed URL is
 * printed.
 */

import { randomBytes } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import {
  assertCleanupAllowed,
  classifyB2Error,
  fixtureContent,
  planLifecycle,
  resolveIsolatedB2Config,
} from "../src/lib/pipeline/b2-isolated.ts";
import type { B2ErrorInfo, B2ErrorKind } from "../src/lib/pipeline/b2-isolated.ts";

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_PERMISSION = 3;
const EXIT_BUCKET = 4;
const EXIT_KEY = 5;
const EXIT_CLEANUP = 6;
const EXIT_FAILED = 7;

function exitFor(kind: B2ErrorKind): number {
  if (kind === "permission-denied") return EXIT_PERMISSION;
  if (kind === "bucket-mismatch") return EXIT_BUCKET;
  if (kind === "key-mismatch") return EXIT_KEY;
  return EXIT_FAILED;
}

function fail(
  step: string,
  error: unknown,
  uploaded: string[],
  secrets: readonly string[],
): number {
  const info: B2ErrorInfo = classifyB2Error(error, secrets);
  console.log(
    JSON.stringify(
      { ok: false, step, errorKind: info.kind, status: info.status, code: info.code, message: info.message, uploadedKeys: uploaded.length },
      null,
      2,
    ),
  );
  return exitFor(info.kind);
}

function clientFor(config: {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): S3Client {
  return new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const dryRun = args.includes("--dry-run") || !apply;
  if (args.some((arg) => arg !== "--apply" && arg !== "--dry-run")) {
    console.error("usage: b2-isolated-lifecycle.ts [--dry-run | --apply]");
    return EXIT_CONFIG;
  }

  const verdict = resolveIsolatedB2Config(process.env);
  if (!verdict.ok || verdict.config === null) {
    console.log(JSON.stringify({ ok: false, stage: "config", problems: verdict.problems }, null, 2));
    return EXIT_CONFIG;
  }
  const config = verdict.config;
  const runId = `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const plan = planLifecycle(runId);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          stage: "dry-run",
          applied: false,
          bucket: config.bucket,
          prefix: plan.prefix,
          steps: plan.steps,
          productionReuse: false,
        },
        null,
        2,
      ),
    );
    return EXIT_OK;
  }

  const client = clientFor(config);
  const secrets = [config.accessKeyId, config.secretAccessKey];
  const uploaded: string[] = [];
  const checks: Record<string, boolean> = {};
  const content = fixtureContent(runId);
  let primaryFailure: number | null = null;
  let primaryStep = "head-bucket";

  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    checks.bucketReachable = true;

    primaryStep = "presigned-put";
    const putCommand = new PutObjectCommand({
      Bucket: config.bucket,
      Key: plan.presignKey,
      ContentType: "text/plain",
      ContentLength: Buffer.byteLength(content, "utf8"),
    });
    const putUrl = await getSignedUrl(client, putCommand, { expiresIn: 120 });
    const putResponse = await fetch(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: content,
    });
    if (!putResponse.ok) {
      throw new Error(`presigned PUT returned HTTP ${putResponse.status}`);
    }
    uploaded.push(plan.presignKey);
    checks.presignedPut = true;

    primaryStep = "head-object";
    const head = await client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: plan.presignKey }),
    );
    const expectedBytes = Buffer.byteLength(content, "utf8");
    if (head.ContentLength !== expectedBytes) {
      throw new Error(
        `HEAD returned ${head.ContentLength ?? "no"} bytes, expected ${expectedBytes}`,
      );
    }
    if (head.ContentType !== "text/plain") {
      throw new Error(`HEAD returned content type ${head.ContentType ?? "none"}`);
    }
    checks.headVerified = true;

    primaryStep = "presigned-get";
    const getUrl = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: config.bucket, Key: plan.presignKey }),
      { expiresIn: 60 },
    );
    const getResponse = await fetch(getUrl);
    if (!getResponse.ok) {
      throw new Error(`presigned GET returned HTTP ${getResponse.status}`);
    }
    const readBack = await getResponse.text();
    if (readBack !== content) {
      throw new Error("presigned GET content did not match the fixture");
    }
    checks.privatePlayback = true;

    primaryStep = "unsigned-refused";
    const unsignedUrl = `${config.endpoint}/${encodeURIComponent(config.bucket)}/${plan.presignKey
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    const unsignedResponse = await fetch(unsignedUrl, { method: "GET" });
    if (unsignedResponse.status === 200) {
      throw new Error("an unsigned GET succeeded; the bucket is not private");
    }
    checks.unsignedRequestRefused = true;

    primaryStep = "list-prefix";
    const listed = await client.send(
      new ListObjectsV2Command({ Bucket: config.bucket, Prefix: plan.prefix }),
    );
    const keys = (listed.Contents ?? []).map((entry) => entry.Key ?? "");
    if (!keys.includes(plan.presignKey)) {
      throw new Error("uploaded fixture was not listed under the run prefix");
    }
    checks.listPrefix = true;

    console.log(
      JSON.stringify(
        { ok: true, stage: "applied", applied: true, bucket: config.bucket, checks },
        null,
        2,
      ),
    );
  } catch (error) {
    primaryFailure = fail(primaryStep, error, uploaded, secrets);
  } finally {
    let cleanupOk = true;
    for (const key of uploaded) {
      try {
        assertCleanupAllowed(key, plan.prefix);
        primaryStep = "cleanup";
        await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
        try {
          await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
          cleanupOk = false;
          console.error(`cleanup: key still exists after delete: ${key}`);
        } catch (error) {
          const info = classifyB2Error(error, secrets);
          if (info.kind !== "not-found") {
            cleanupOk = false;
            console.error(`cleanup: could not verify deletion (${info.kind})`);
          }
        }
      } catch (error) {
        cleanupOk = false;
        const info = classifyB2Error(error, secrets);
        console.error(`cleanup failed (${info.kind}) for ${key}`);
      }
    }
    client.destroy();
    if (!cleanupOk) {
      console.error("cleanup: FAILED; remove the remaining object manually");
      primaryFailure = primaryFailure ?? EXIT_CLEANUP;
    }
  }

  return primaryFailure ?? EXIT_OK;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    const info = classifyB2Error(error, [
      process.env.B2_TEST_ACCESS_KEY_ID ?? "",
      process.env.B2_TEST_SECRET_ACCESS_KEY ?? "",
    ]);
    console.error(JSON.stringify({ ok: false, errorKind: info.kind, message: info.message }));
    process.exit(EXIT_FAILED);
  },
);
