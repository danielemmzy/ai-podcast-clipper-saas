import test from "node:test";
import assert from "node:assert/strict";

import {
  B2_PRODUCTION_REQUIRED_CAPABILITIES,
  B2_PRODUCTION_VARIABLES,
  evaluateProductionB2Key,
  parseB2AuthorizeKeyInfo,
  resolveProductionB2Config,
} from "../../src/lib/pipeline/b2-production.ts";

const GOOD_ENV = {
  AWS_ACCESS_KEY_ID: "production-key-id",
  AWS_SECRET_ACCESS_KEY: "production-secret",
  AWS_REGION: "us-east-005",
  S3_BUCKET_NAME: "ai-podcast-clipper-daniel",
  S3_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
};

const GOOD_KEY = {
  capabilities: [...B2_PRODUCTION_REQUIRED_CAPABILITIES],
  bucketName: "ai-podcast-clipper-daniel",
  hasBucketId: true,
  hasNamePrefix: false,
  expiresAt: null,
};

function authorizePayload(overrides: Record<string, unknown> = {}) {
  return {
    accountId: "account",
    authorizationToken: "token",
    applicationKeyExpirationTimestamp: null,
    apiInfo: {
      storageApi: {
        capabilities: GOOD_KEY.capabilities,
        bucketName: GOOD_KEY.bucketName,
        bucketId: "bucket-id",
        namePrefix: null,
        ...overrides,
      },
    },
  };
}

test("production config resolves from the app's exact variable names", () => {
  const verdict = resolveProductionB2Config(GOOD_ENV);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.config?.bucketName, "ai-podcast-clipper-daniel");
  assert.deepEqual(verdict.problems, []);
});

test("missing production variables are listed by exact name without values", () => {
  const verdict = resolveProductionB2Config({});
  assert.equal(verdict.ok, false);
  assert.equal(verdict.config, null);
  assert.deepEqual(verdict.problems[0]?.variables, [
    ...B2_PRODUCTION_VARIABLES,
  ]);
  assert.equal(JSON.stringify(verdict).includes("production-secret"), false);
});

test("B2_APPLICATION_* names are reported as unsupported aliases", () => {
  const verdict = resolveProductionB2Config({
    ...GOOD_ENV,
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "",
    B2_APPLICATION_KEY_ID: "alias-key-id",
    B2_APPLICATION_KEY: "alias-secret",
  });
  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.problems.some((problem) => problem.code === "UNSUPPORTED_VARIABLE_NAME"),
  );
  assert.deepEqual(verdict.ignoredVariables, [
    "B2_APPLICATION_KEY_ID",
    "B2_APPLICATION_KEY",
  ]);
});

test("malformed bucket and non-https endpoint are refused", () => {
  const verdict = resolveProductionB2Config({
    ...GOOD_ENV,
    S3_BUCKET_NAME: "bad name!",
    S3_ENDPOINT: "http://s3.us-east-005.backblazeb2.com",
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((problem) => problem.code === "INVALID_BUCKET"));
  assert.ok(verdict.problems.some((problem) => problem.code === "INVALID_ENDPOINT"));
});

test("authorize parser reads capabilities and bucket scope without secrets", () => {
  const info = parseB2AuthorizeKeyInfo(authorizePayload());
  assert.deepEqual(info, {
    capabilities: [...B2_PRODUCTION_REQUIRED_CAPABILITIES],
    bucketName: "ai-podcast-clipper-daniel",
    hasBucketId: true,
    hasNamePrefix: false,
    expiresAt: null,
  });
  assert.equal(parseB2AuthorizeKeyInfo({ apiInfo: {} }), null);
  assert.equal(parseB2AuthorizeKeyInfo(null), null);
});

test("bucket-scoped key with required capabilities passes", () => {
  const verdict = evaluateProductionB2Key(GOOD_KEY, "ai-podcast-clipper-daniel");
  assert.equal(verdict.ok, true);
  assert.equal(verdict.scopedToExpectedBucket, true);
  assert.deepEqual(verdict.missingCapabilities, []);
  assert.deepEqual(verdict.dangerousCapabilities, []);
});

test("missing required capabilities and dangerous capabilities fail", () => {
  const missing = evaluateProductionB2Key(
    { ...GOOD_KEY, capabilities: ["listFiles", "readFiles"] },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(missing.ok, false);
  assert.ok(missing.missingCapabilities.includes("writeFiles"));
  assert.ok(missing.missingCapabilities.includes("deleteFiles"));
  assert.ok(missing.problems.some((problem) => problem.code === "MISSING_CAPABILITIES"));

  const dangerous = evaluateProductionB2Key(
    {
      ...GOOD_KEY,
      capabilities: [...GOOD_KEY.capabilities, "writeKeys", "deleteBuckets"],
    },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(dangerous.ok, false);
  assert.deepEqual(dangerous.dangerousCapabilities, ["writeKeys", "deleteBuckets"]);
  assert.ok(dangerous.problems.some((problem) => problem.code === "DANGEROUS_CAPABILITIES"));
});

test("account-wide key, wrong bucket and prefix restriction fail", () => {
  const accountWide = evaluateProductionB2Key(
    { ...GOOD_KEY, bucketName: null, hasBucketId: false },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(accountWide.ok, false);
  assert.equal(accountWide.scopedToExpectedBucket, false);
  assert.ok(accountWide.problems.some((problem) => problem.code === "ACCOUNT_WIDE_KEY"));

  const wrongBucket = evaluateProductionB2Key(
    { ...GOOD_KEY, bucketName: "some-other-bucket" },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(wrongBucket.ok, false);
  assert.ok(wrongBucket.problems.some((problem) => problem.code === "BUCKET_MISMATCH"));

  const prefix = evaluateProductionB2Key(
    { ...GOOD_KEY, hasNamePrefix: true },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(prefix.ok, false);
  assert.ok(prefix.problems.some((problem) => problem.code === "PREFIX_RESTRICTED"));
});

test("extra capabilities become warnings and expiry is reported", () => {
  const verdict = evaluateProductionB2Key(
    {
      ...GOOD_KEY,
      capabilities: [...GOOD_KEY.capabilities, "shareFiles", "writeBuckets"],
      expiresAt: "2027-01-01T00:00:00Z",
    },
    "ai-podcast-clipper-daniel",
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.extraCapabilities, ["shareFiles", "writeBuckets"]);
  assert.ok(verdict.warnings.some((warning) => warning.includes("extra capabilities")));
  assert.ok(verdict.warnings.some((warning) => warning.includes("expires")));
});
