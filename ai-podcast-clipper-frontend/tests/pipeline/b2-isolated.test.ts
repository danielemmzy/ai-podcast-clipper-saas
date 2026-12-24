import test from "node:test";
import assert from "node:assert/strict";

import {
  B2_TEST_VARIABLES,
  assertCleanupAllowed,
  classifyB2Error,
  isolatedFixtureKey,
  planLifecycle,
  resolveIsolatedB2Config,
  runPrefix,
} from "../../src/lib/pipeline/b2-isolated.ts";

const GOOD_ENV = {
  B2_TEST_BUCKET_NAME: "aipc-isolated-test",
  B2_TEST_ACCESS_KEY_ID: "test-key-id",
  B2_TEST_SECRET_ACCESS_KEY: "test-secret-value",
  S3_BUCKET_NAME: "production-bucket-name",
  AWS_ACCESS_KEY_ID: "production-key-id",
  AWS_SECRET_ACCESS_KEY: "production-secret-value",
  S3_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
  AWS_REGION: "us-east-005",
};

test("isolated config resolves only from distinct test values", () => {
  const verdict = resolveIsolatedB2Config(GOOD_ENV);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.config?.bucket, "aipc-isolated-test");
  assert.equal(verdict.problems.length, 0);
});

test("missing test variables are listed by exact name without values", () => {
  const verdict = resolveIsolatedB2Config({ S3_ENDPOINT: GOOD_ENV.S3_ENDPOINT });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.config, null);
  assert.deepEqual(verdict.problems[0]?.variables, [...B2_TEST_VARIABLES]);
  assert.match(verdict.problems[0]?.message ?? "", /B2_TEST_BUCKET_NAME/);
  assert.match(verdict.problems[0]?.message ?? "", /B2_TEST_ACCESS_KEY_ID/);
  assert.match(verdict.problems[0]?.message ?? "", /B2_TEST_SECRET_ACCESS_KEY/);
});

test("production bucket reuse is refused", () => {
  const verdict = resolveIsolatedB2Config({
    ...GOOD_ENV,
    B2_TEST_BUCKET_NAME: GOOD_ENV.S3_BUCKET_NAME,
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((p) => p.code === "PRODUCTION_BUCKET"));
});

test("production key id or secret reuse is refused", () => {
  const keyId = resolveIsolatedB2Config({
    ...GOOD_ENV,
    B2_TEST_ACCESS_KEY_ID: GOOD_ENV.AWS_ACCESS_KEY_ID,
  });
  assert.equal(keyId.ok, false);
  assert.ok(keyId.problems.some((p) => p.code === "PRODUCTION_KEY"));

  const secret = resolveIsolatedB2Config({
    ...GOOD_ENV,
    B2_TEST_SECRET_ACCESS_KEY: GOOD_ENV.AWS_SECRET_ACCESS_KEY,
  });
  assert.equal(secret.ok, false);
  assert.ok(secret.problems.some((p) => p.code === "PRODUCTION_KEY"));
});

test("malformed bucket name and non-https endpoint are refused", () => {
  const verdict = resolveIsolatedB2Config({
    ...GOOD_ENV,
    B2_TEST_BUCKET_NAME: "bad name!",
    S3_ENDPOINT: "http://s3.us-east-005.backblazeb2.com",
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.problems.some((p) => p.code === "INVALID_BUCKET"));
  assert.ok(verdict.problems.some((p) => p.code === "INVALID_ENDPOINT"));
});

test("provider errors map to permission, bucket, key, not-found and network kinds", () => {
  assert.equal(
    classifyB2Error({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } })
      .kind,
    "permission-denied",
  );
  assert.equal(
    classifyB2Error({ name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } })
      .kind,
    "bucket-mismatch",
  );
  assert.equal(
    classifyB2Error({
      name: "InvalidAccessKeyId",
      $metadata: { httpStatusCode: 400 },
    }).kind,
    "key-mismatch",
  );
  assert.equal(
    classifyB2Error({ name: "SignatureDoesNotMatch" }).kind,
    "key-mismatch",
  );
  assert.equal(
    classifyB2Error({ name: "NoSuchKey", $metadata: { httpStatusCode: 404 } })
      .kind,
    "not-found",
  );
  assert.equal(
    classifyB2Error({ name: "TimeoutError", message: "socket timed out" }).kind,
    "network",
  );
});

test("classified provider errors never echo credentials or signed URLs", () => {
  const info = classifyB2Error(
    new Error(
      "request https://s3.example.test/bucket/key?X-Amz-Signature=abc123secret failed for test-secret-value",
    ),
    ["test-secret-value"],
  );
  assert.equal(info.message.includes("abc123secret"), false);
  assert.equal(info.message.includes("test-secret-value"), false);
});

test("cleanup is limited to keys under the same run prefix", () => {
  const prefix = runPrefix("run-1234");
  assert.equal(prefix, "isolated-test/runs/run-1234/");
  const key = isolatedFixtureKey("run-1234", "fixture.txt");
  assert.doesNotThrow(() => assertCleanupAllowed(key, prefix));
  assert.throws(
    () => assertCleanupAllowed("sources/source-1/original", prefix),
    /outside the test run prefix/,
  );
  assert.throws(
    () => assertCleanupAllowed("isolated-test/runs/other-run/fixture.txt", prefix),
    /outside the test run prefix/,
  );
  assert.throws(
    () => assertCleanupAllowed("isolated-test/runs/run-1234/../escape", prefix),
    /traversing|outside/,
  );
  assert.throws(() => assertCleanupAllowed(key, "sources/"), /isolated-test/);
  assert.throws(() => runPrefix("../prod"), /run id/);
  assert.throws(() => isolatedFixtureKey("run-1234", "../x"), /fixture name/);
});

test("lifecycle plan keeps both objects inside the run prefix", () => {
  const plan = planLifecycle("run-1234");
  assert.ok(plan.uploadKey.startsWith(plan.prefix));
  assert.ok(plan.presignKey.startsWith(plan.prefix));
  assert.ok(plan.fixtureBytes > 0);
  assert.ok(plan.steps.length >= 8);
});
