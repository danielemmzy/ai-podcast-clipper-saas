/**
 * Read-only production Backblaze B2 check.
 *
 *   node --env-file-if-exists=.env.local scripts/b2-production-check.ts
 *
 * Uses only the production variables the app reads (`AWS_ACCESS_KEY_ID`,
 * `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `S3_BUCKET_NAME`, `S3_ENDPOINT`).
 * It authorizes the key, checks bucket scope and capabilities, then performs
 * only HeadBucket and ListObjectsV2(MaxKeys=1). It never uploads, modifies,
 * deletes, renames or presigns anything, and never prints a secret value.
 */

import {
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";

import { classifyB2Error } from "../src/lib/pipeline/b2-isolated.ts";
import {
  B2_PRODUCTION_REQUIRED_CAPABILITIES,
  evaluateProductionB2Key,
  parseB2AuthorizeKeyInfo,
  resolveProductionB2Config,
} from "../src/lib/pipeline/b2-production.ts";

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_AUTH = 3;
const EXIT_KEY = 4;
const EXIT_READ = 5;

async function main(): Promise<number> {
  const resolved = resolveProductionB2Config(process.env);
  if (!resolved.ok || resolved.config === null) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          mode: "read-only",
          stage: "config",
          problems: resolved.problems,
          ignoredVariables: resolved.ignoredVariables,
        },
        null,
        2,
      ),
    );
    return EXIT_CONFIG;
  }
  const config = resolved.config;
  const secrets = [config.accessKeyId, config.secretAccessKey];

  let authResponse: Response;
  try {
    authResponse = await fetch(
      "https://api.backblazeb2.com/b2api/v3/b2_authorize_account",
      {
        headers: {
          Authorization:
            "Basic " +
            Buffer.from(`${config.accessKeyId}:${config.secretAccessKey}`).toString(
              "base64",
            ),
        },
        signal: AbortSignal.timeout(15000),
      },
    );
  } catch (error) {
    const info = classifyB2Error(error, secrets);
    console.log(
      JSON.stringify(
        {
          ok: false,
          mode: "read-only",
          stage: "authorize",
          errorKind: info.kind,
          message: info.message,
        },
        null,
        2,
      ),
    );
    return EXIT_AUTH;
  }

  if (!authResponse.ok) {
    let code: string | null = null;
    try {
      const body = (await authResponse.json()) as { code?: unknown };
      if (typeof body?.code === "string") code = body.code;
    } catch {
      // Ignore a non-JSON error body; do not echo it.
    }
    console.log(
      JSON.stringify(
        {
          ok: false,
          mode: "read-only",
          stage: "authorize",
          status: authResponse.status,
          code,
        },
        null,
        2,
      ),
    );
    return EXIT_AUTH;
  }

  let payload: unknown;
  try {
    payload = await authResponse.json();
  } catch {
    console.log(
      JSON.stringify({
        ok: false,
        mode: "read-only",
        stage: "authorize",
        message: "authorize response was not valid JSON",
      }),
    );
    return EXIT_AUTH;
  }
  const keyInfo = parseB2AuthorizeKeyInfo(payload);
  if (keyInfo === null) {
    console.log(
      JSON.stringify({
        ok: false,
        mode: "read-only",
        stage: "authorize",
        message: "authorize response did not include the storage API details",
      }),
    );
    return EXIT_AUTH;
  }

  const keyVerdict = evaluateProductionB2Key(keyInfo, config.bucketName);

  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
  const readOnly: Record<string, unknown> = {};
  let readOk = true;
  try {
    try {
      await client.send(new HeadBucketCommand({ Bucket: config.bucketName }));
      readOnly.headBucket = { ok: true };
    } catch (error) {
      readOk = false;
      const info = classifyB2Error(error, secrets);
      readOnly.headBucket = {
        ok: false,
        errorKind: info.kind,
        status: info.status,
        code: info.code,
      };
    }
    try {
      const listed = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucketName,
          MaxKeys: 1,
        }),
      );
      readOnly.listObjectsV2 = {
        ok: true,
        returnedCount: Array.isArray(listed.Contents)
          ? listed.Contents.length
          : 0,
        truncated: Boolean(listed.IsTruncated),
      };
    } catch (error) {
      readOk = false;
      const info = classifyB2Error(error, secrets);
      readOnly.listObjectsV2 = {
        ok: false,
        errorKind: info.kind,
        status: info.status,
        code: info.code,
      };
    }
  } finally {
    client.destroy();
  }

  const ok = keyVerdict.ok && readOk;
  console.log(
    JSON.stringify(
      {
        ok,
        mode: "read-only",
        bucketName: config.bucketName,
        region: config.region,
        endpoint: config.endpoint,
        ignoredVariables: resolved.ignoredVariables,
        authorize: {
          ok: true,
          scopedToExpectedBucket: keyVerdict.scopedToExpectedBucket,
          requiredCapabilities: [...B2_PRODUCTION_REQUIRED_CAPABILITIES],
          missingCapabilities: keyVerdict.missingCapabilities,
          dangerousCapabilities: keyVerdict.dangerousCapabilities,
          extraCapabilities: keyVerdict.extraCapabilities,
          problems: keyVerdict.problems,
          warnings: keyVerdict.warnings,
        },
        readOnly,
        note: "No object was uploaded, modified or deleted. Upload and playback support is checked from key capabilities only.",
      },
      null,
      2,
    ),
  );

  if (!keyVerdict.ok) return EXIT_KEY;
  if (!readOk) return EXIT_READ;
  return EXIT_OK;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    const info = classifyB2Error(error, [
      process.env.AWS_ACCESS_KEY_ID ?? "",
      process.env.AWS_SECRET_ACCESS_KEY ?? "",
    ]);
    console.error(
      JSON.stringify({ ok: false, errorKind: info.kind, message: info.message }),
    );
    process.exit(EXIT_READ);
  },
);
