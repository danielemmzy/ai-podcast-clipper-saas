/**
 * Guard rails for the isolated Backblaze B2 lifecycle test.
 *
 * The production bucket and key must never be touched by tests. This module
 * validates the test environment before any network call, classifies provider
 * failures without leaking credentials, and only allows cleanup under the key
 * prefix created by one test run.
 */

import { redactText } from "./log.ts";

export const B2_TEST_VARIABLES = [
  "B2_TEST_BUCKET_NAME",
  "B2_TEST_ACCESS_KEY_ID",
  "B2_TEST_SECRET_ACCESS_KEY",
] as const;

export const B2_ISOLATED_PREFIX = "isolated-test/";

export interface IsolatedB2Config {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  region: string;
}

export interface B2ConfigProblem {
  code:
    | "MISSING"
    | "PRODUCTION_BUCKET"
    | "PRODUCTION_KEY"
    | "INVALID_BUCKET"
    | "INVALID_ENDPOINT";
  message: string;
  variables: string[];
}

export interface B2ConfigVerdict {
  ok: boolean;
  config: IsolatedB2Config | null;
  problems: B2ConfigProblem[];
}

const BUCKET_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{4,48}[a-zA-Z0-9]$/;

function value(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

/**
 * Resolve the isolated test configuration. Fails closed when any value is
 * missing, malformed, or equal to a production value.
 */
export function resolveIsolatedB2Config(
  env: Record<string, string | undefined>,
): B2ConfigVerdict {
  const bucket = value(env, "B2_TEST_BUCKET_NAME");
  const accessKeyId = value(env, "B2_TEST_ACCESS_KEY_ID");
  const secretAccessKey = value(env, "B2_TEST_SECRET_ACCESS_KEY");
  const prodBucket = value(env, "S3_BUCKET_NAME");
  const prodAccessKey = value(env, "AWS_ACCESS_KEY_ID");
  const prodSecret = value(env, "AWS_SECRET_ACCESS_KEY");
  const endpoint = (
    value(env, "S3_ENDPOINT") || "https://s3.us-east-005.backblazeb2.com"
  ).replace(/\/+$/, "");
  const region = value(env, "AWS_REGION") || "us-east-005";
  const problems: B2ConfigProblem[] = [];

  const missing = B2_TEST_VARIABLES.filter(
    (key) => value(env, key) === "",
  ).map(String);
  if (missing.length > 0) {
    problems.push({
      code: "MISSING",
      message: `isolated B2 variables are missing: ${missing.join(", ")}`,
      variables: missing,
    });
  }

  if (bucket !== "" && prodBucket !== "" && bucket === prodBucket) {
    problems.push({
      code: "PRODUCTION_BUCKET",
      message:
        "B2_TEST_BUCKET_NAME equals S3_BUCKET_NAME; tests must never use the production bucket",
      variables: ["B2_TEST_BUCKET_NAME", "S3_BUCKET_NAME"],
    });
  }
  if (accessKeyId !== "" && prodAccessKey !== "" && accessKeyId === prodAccessKey) {
    problems.push({
      code: "PRODUCTION_KEY",
      message:
        "B2_TEST_ACCESS_KEY_ID equals AWS_ACCESS_KEY_ID; tests must never use the production key",
      variables: ["B2_TEST_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"],
    });
  }
  if (secretAccessKey !== "" && prodSecret !== "" && secretAccessKey === prodSecret) {
    problems.push({
      code: "PRODUCTION_KEY",
      message:
        "B2_TEST_SECRET_ACCESS_KEY equals AWS_SECRET_ACCESS_KEY; tests must never use the production key",
      variables: ["B2_TEST_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"],
    });
  }
  if (bucket !== "" && !BUCKET_NAME_PATTERN.test(bucket)) {
    problems.push({
      code: "INVALID_BUCKET",
      message:
        "B2_TEST_BUCKET_NAME must be 6-50 letters, digits or hyphens and start/end with a letter or digit",
      variables: ["B2_TEST_BUCKET_NAME"],
    });
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:") throw new Error("not https");
  } catch {
    problems.push({
      code: "INVALID_ENDPOINT",
      message: "S3_ENDPOINT must be an https URL for the isolated test client",
      variables: ["S3_ENDPOINT"],
    });
  }

  if (problems.length > 0) return { ok: false, config: null, problems };
  return {
    ok: true,
    config: { bucket, accessKeyId, secretAccessKey, endpoint, region },
    problems: [],
  };
}

export type B2ErrorKind =
  | "permission-denied"
  | "bucket-mismatch"
  | "key-mismatch"
  | "not-found"
  | "network"
  | "invalid-request"
  | "unknown";

export interface B2ErrorInfo {
  kind: B2ErrorKind;
  status: number | null;
  code: string | null;
  message: string;
}

/**
 * Classify an S3/B2 client error. The message is redacted and never contains a
 * URL query string, access key or secret.
 */
export function classifyB2Error(
  error: unknown,
  secrets: readonly string[] = [],
): B2ErrorInfo {
  const record =
    typeof error === "object" && error !== null
      ? (error as {
          name?: unknown;
          Code?: unknown;
          code?: unknown;
          message?: unknown;
          $metadata?: { httpStatusCode?: unknown };
        })
      : {};
  const name = typeof record.name === "string" ? record.name : "";
  const code =
    typeof record.Code === "string"
      ? record.Code
      : typeof record.code === "string"
        ? record.code
        : name || null;
  const statusValue = record.$metadata?.httpStatusCode;
  const status =
    typeof statusValue === "number" && Number.isFinite(statusValue)
      ? statusValue
      : null;
  let rawMessage =
    error instanceof Error
      ? error.message
      : typeof record.message === "string"
        ? record.message
        : String(error);
  for (const secret of secrets) {
    if (secret.length >= 4) {
      rawMessage = rawMessage.split(secret).join("[redacted]");
    }
  }
  const message = redactText(rawMessage).replace(/\s+/g, " ").trim().slice(0, 200);
  const text = `${name} ${code ?? ""} ${rawMessage}`;
  const lower = text.toLowerCase();

  let kind: B2ErrorKind = "unknown";
  if (
    status === 401 ||
    status === 403 ||
    /accessdenied|unauthorized|not allowed|denied|forbidden/.test(lower)
  ) {
    kind = "permission-denied";
  } else if (/nosuchbucket|invalidbucketname|bucket.*(mismatch|wrong)/.test(lower)) {
    kind = "bucket-mismatch";
  } else if (
    /invalidaccesskeyid|signaturedoesnotmatch|invalidtoken|expiredtoken|credential/.test(
      lower,
    )
  ) {
    kind = "key-mismatch";
  } else if (status === 404 || /nosuchkey|notfound|not found/.test(lower)) {
    kind = "not-found";
  } else if (
    /econnrefused|enotfound|econnreset|etimedout|timeout|socket|network/.test(
      lower,
    )
  ) {
    kind = "network";
  } else if (status === 400 || /invalidrequest|invalidargument/.test(lower)) {
    kind = "invalid-request";
  }

  return { kind, status, code, message };
}

/** Validate one run id before using it in an object key. */
export function assertRunId(runId: string): string {
  if (!/^[A-Za-z0-9-]{4,48}$/.test(runId)) {
    throw new Error(
      "run id must be 4-48 letters, digits or hyphens; it becomes part of the object key",
    );
  }
  return runId;
}

/** Every key written by a run lives under this prefix. */
export function runPrefix(runId: string): string {
  return `${B2_ISOLATED_PREFIX}runs/${assertRunId(runId)}/`;
}

/** Build a fixture key under the run prefix. */
export function isolatedFixtureKey(runId: string, name: string): string {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name) || name.includes("..")) {
    throw new Error(`invalid fixture name: ${JSON.stringify(name)}`);
  }
  return `${runPrefix(runId)}${name}`;
}

/**
 * Cleanup may only delete keys created under the same run prefix. This is the
 * last guard between the test and a production object key.
 */
export function assertCleanupAllowed(key: string, expectedRunPrefix: string): void {
  if (!expectedRunPrefix.startsWith(B2_ISOLATED_PREFIX)) {
    throw new Error("cleanup prefix must be under isolated-test/");
  }
  if (!key.startsWith(expectedRunPrefix)) {
    throw new Error(
      `refusing to delete key outside the test run prefix: ${JSON.stringify(key)}`,
    );
  }
  if (key.split("/").includes("..") || key.includes("\\")) {
    throw new Error("refusing to delete a traversing key");
  }
}

export interface LifecyclePlan {
  runId: string;
  prefix: string;
  uploadKey: string;
  presignKey: string;
  fixtureBytes: number;
  steps: readonly string[];
}

export const LIFECYCLE_STEPS = [
  "authorize isolated bucket (HeadBucket)",
  "refuse a public anonymous read target",
  "upload tiny fixture with a presigned PUT",
  "HEAD object and verify size and content type",
  "read object back with a presigned GET",
  "confirm an unsigned request is refused",
  "list objects under the run prefix",
  "delete every object created by this run",
  "verify deleted objects return not-found",
] as const;

export function planLifecycle(runId: string): LifecyclePlan {
  const prefix = runPrefix(runId);
  return {
    runId,
    prefix,
    uploadKey: isolatedFixtureKey(runId, "fixture.txt"),
    presignKey: isolatedFixtureKey(runId, "presigned.txt"),
    fixtureBytes: Buffer.byteLength(fixtureContent(runId), "utf8"),
    steps: LIFECYCLE_STEPS,
  };
}

export function fixtureContent(runId: string): string {
  return `aipc isolated B2 lifecycle fixture ${assertRunId(runId)}\n`;
}
