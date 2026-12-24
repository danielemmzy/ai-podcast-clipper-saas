/**
 * Guard rails and read-only checks for the production Backblaze B2 key.
 *
 * The application reads the standard S3-compatible variable names:
 * `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`,
 * `S3_BUCKET_NAME` and `S3_ENDPOINT`. Other names such as
 * `B2_APPLICATION_KEY_ID` / `B2_APPLICATION_KEY` are not read by the app.
 *
 * The production key must be restricted to the production bucket and must not
 * carry account or key-administration capabilities. This module never accepts
 * or returns secret values.
 */

export const B2_PRODUCTION_VARIABLES = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "S3_BUCKET_NAME",
  "S3_ENDPOINT",
] as const;

export const B2_PRODUCTION_REQUIRED_CAPABILITIES = [
  "listBuckets",
  "listAllBucketNames",
  "listFiles",
  "readFiles",
  "writeFiles",
  "deleteFiles",
] as const;

/** Capabilities a production application key must never carry. */
export const B2_PRODUCTION_DANGEROUS_CAPABILITIES = [
  "writeKeys",
  "deleteKeys",
  "deleteBuckets",
  "listKeys",
] as const;

export const B2_APPLICATION_ALIAS_VARIABLES = [
  "B2_APPLICATION_KEY_ID",
  "B2_APPLICATION_KEY",
] as const;

const BUCKET_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{4,48}[a-zA-Z0-9]$/;

export interface ProductionB2Problem {
  code:
    | "MISSING"
    | "INVALID_BUCKET"
    | "INVALID_ENDPOINT"
    | "UNSUPPORTED_VARIABLE_NAME"
    | "MISSING_CAPABILITIES"
    | "ACCOUNT_WIDE_KEY"
    | "BUCKET_MISMATCH"
    | "PREFIX_RESTRICTED"
    | "DANGEROUS_CAPABILITIES";
  message: string;
  variables?: string[];
  capabilities?: string[];
}

export interface ProductionB2Config {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  bucketName: string;
  endpoint: string;
}

export interface ProductionB2ConfigVerdict {
  ok: boolean;
  config: ProductionB2Config | null;
  problems: ProductionB2Problem[];
  ignoredVariables: string[];
}

export interface B2AuthorizeKeyInfo {
  capabilities: string[];
  bucketName: string | null;
  hasBucketId: boolean;
  hasNamePrefix: boolean;
  expiresAt: string | null;
}

function value(
  env: Record<string, string | undefined>,
  key: string,
): string {
  return (env[key] ?? "").trim();
}

/** Resolve and validate the production storage variables without network I/O. */
export function resolveProductionB2Config(
  env: Record<string, string | undefined>,
): ProductionB2ConfigVerdict {
  const accessKeyId = value(env, "AWS_ACCESS_KEY_ID");
  const secretAccessKey = value(env, "AWS_SECRET_ACCESS_KEY");
  const region = value(env, "AWS_REGION");
  const bucketName = value(env, "S3_BUCKET_NAME");
  const endpoint = value(env, "S3_ENDPOINT").replace(/\/+$/, "");
  const problems: ProductionB2Problem[] = [];
  const ignoredVariables = B2_APPLICATION_ALIAS_VARIABLES.filter(
    (key) => value(env, key) !== "",
  ).map(String);

  const missing = B2_PRODUCTION_VARIABLES.filter(
    (key) => value(env, key) === "",
  ).map(String);
  if (missing.length > 0) {
    problems.push({
      code: "MISSING",
      message: `production B2 variables are missing: ${missing.join(", ")}`,
      variables: missing,
    });
    if (
      (missing.includes("AWS_ACCESS_KEY_ID") ||
        missing.includes("AWS_SECRET_ACCESS_KEY")) &&
      ignoredVariables.length > 0
    ) {
      problems.push({
        code: "UNSUPPORTED_VARIABLE_NAME",
        message:
          "B2_APPLICATION_KEY_ID and B2_APPLICATION_KEY are not read by the app; store production credentials in AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY",
        variables: ignoredVariables,
      });
    }
  }
  if (bucketName !== "" && !BUCKET_NAME_PATTERN.test(bucketName)) {
    problems.push({
      code: "INVALID_BUCKET",
      message:
        "S3_BUCKET_NAME must be 6-50 letters, digits or hyphens and start/end with a letter or digit",
      variables: ["S3_BUCKET_NAME"],
    });
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:") throw new Error("not https");
  } catch {
    problems.push({
      code: "INVALID_ENDPOINT",
      message: "S3_ENDPOINT must be an https URL",
      variables: ["S3_ENDPOINT"],
    });
  }

  if (problems.length > 0) {
    return { ok: false, config: null, problems, ignoredVariables };
  }
  return {
    ok: true,
    config: { accessKeyId, secretAccessKey, region, bucketName, endpoint },
    problems: [],
    ignoredVariables,
  };
}

/**
 * Extract non-secret scope and capability data from a v3 authorize response.
 * Returns null when the provider response lacks the storage API block.
 */
export function parseB2AuthorizeKeyInfo(
  payload: unknown,
): B2AuthorizeKeyInfo | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as {
    apiInfo?: { storageApi?: Record<string, unknown> };
    applicationKeyExpirationTimestamp?: unknown;
  };
  const api = record.apiInfo?.storageApi;
  if (typeof api !== "object" || api === null) return null;
  if (!Array.isArray(api.capabilities)) return null;
  const capabilities = api.capabilities.filter(
    (item): item is string => typeof item === "string",
  );
  return {
    capabilities,
    bucketName:
      typeof api.bucketName === "string" && api.bucketName !== ""
        ? api.bucketName
        : null,
    hasBucketId: typeof api.bucketId === "string" && api.bucketId !== "",
    hasNamePrefix:
      typeof api.namePrefix === "string" && api.namePrefix.length > 0,
    expiresAt:
      typeof record.applicationKeyExpirationTimestamp === "string" &&
      record.applicationKeyExpirationTimestamp !== ""
        ? record.applicationKeyExpirationTimestamp
        : null,
  };
}

export interface ProductionB2KeyVerdict {
  ok: boolean;
  scopedToExpectedBucket: boolean;
  missingCapabilities: string[];
  dangerousCapabilities: string[];
  extraCapabilities: string[];
  problems: ProductionB2Problem[];
  warnings: string[];
}

/** Check the key scope and capabilities without making a write request. */
export function evaluateProductionB2Key(
  info: B2AuthorizeKeyInfo,
  expectedBucket: string,
): ProductionB2KeyVerdict {
  const capabilities = new Set(info.capabilities);
  const missingCapabilities = B2_PRODUCTION_REQUIRED_CAPABILITIES.filter(
    (capability) => !capabilities.has(capability),
  );
  const dangerousCapabilities = B2_PRODUCTION_DANGEROUS_CAPABILITIES.filter(
    (capability) => capabilities.has(capability),
  );
  const extraCapabilities = info.capabilities
    .filter(
      (capability) =>
        !(B2_PRODUCTION_REQUIRED_CAPABILITIES as readonly string[]).includes(
          capability,
        ) &&
        !(B2_PRODUCTION_DANGEROUS_CAPABILITIES as readonly string[]).includes(
          capability,
        ),
    )
    .sort();
  const problems: ProductionB2Problem[] = [];
  const warnings: string[] = [];

  if (missingCapabilities.length > 0) {
    problems.push({
      code: "MISSING_CAPABILITIES",
      message: `production key is missing required capabilities: ${missingCapabilities.join(", ")}`,
      capabilities: missingCapabilities,
    });
  }
  if (info.bucketName === null) {
    problems.push({
      code: "ACCOUNT_WIDE_KEY",
      message:
        "production key is not restricted to a bucket; create a key restricted to the production bucket",
    });
  } else if (info.bucketName !== expectedBucket) {
    problems.push({
      code: "BUCKET_MISMATCH",
      message:
        "production key is restricted to a different bucket than S3_BUCKET_NAME",
    });
  }
  if (info.hasNamePrefix) {
    problems.push({
      code: "PREFIX_RESTRICTED",
      message:
        "production key is restricted to a file name prefix; the app stores sources, chunks and clips under several prefixes",
    });
  }
  if (dangerousCapabilities.length > 0) {
    problems.push({
      code: "DANGEROUS_CAPABILITIES",
      message: `production key has account or key-administration capabilities: ${dangerousCapabilities.join(", ")}`,
      capabilities: dangerousCapabilities,
    });
  }
  if (extraCapabilities.length > 0) {
    warnings.push(
      `key has extra capabilities not needed by the app: ${extraCapabilities.join(", ")}`,
    );
  }
  if (info.expiresAt !== null) {
    warnings.push(`key expires at ${info.expiresAt}`);
  }

  const scopedToExpectedBucket = info.bucketName === expectedBucket;
  return {
    ok: problems.length === 0,
    scopedToExpectedBucket,
    missingCapabilities,
    dangerousCapabilities,
    extraCapabilities,
    problems,
    warnings,
  };
}
