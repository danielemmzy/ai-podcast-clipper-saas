import assert from "node:assert/strict";
import test from "node:test";

import { evaluateProductionConfig } from "../../src/lib/pipeline/production-config.ts";

const GOOD_ENV = {
  NODE_ENV: "production",
  BASE_URL: "https://clipper.example.com",
  AUTH_URL: "https://clipper.example.com",
  AUTH_TRUST_HOST: "true",
  AUTH_SECRET: "a".repeat(48),
  DATABASE_URL:
    "postgresql://user:pass@ep-example.neon.tech/neondb?sslmode=require",
  DATABASE_URL_UNPOOLED:
    "postgresql://user:pass@ep-example.neon.tech/neondb?sslmode=require",
  AWS_ACCESS_KEY_ID: "production-key-id",
  AWS_SECRET_ACCESS_KEY: "production-secret",
  AWS_REGION: "us-east-005",
  S3_BUCKET_NAME: "ai-podcast-clipper-daniel",
  S3_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
  PROCESS_VIDEO_ENDPOINT: "https://legacy-path-disabled.invalid",
  PROCESS_VIDEO_ENDPOINT_AUTH: "legacy-path-disabled",
  FEATURE_SOURCE_V2: "true",
  WORKER_GATEWAY: "disabled",
  BILLING_ENABLED: "false",
  SIGNUP_ENABLED: "false",
  MODAL_MONTHLY_CAP_USD: "24",
  MODAL_PROTECTED_RESERVE_USD: "6",
  MODAL_PROJECT_CEILING_USD: "22",
  MODAL_CREDIT_PERIOD_START: "2026-12-01T00:00:00Z",
  INNGEST_EVENT_KEY: "event-key",
  INNGEST_SIGNING_KEY: "signing-key",
  GEMINI_API_KEY: "gemini-key",
  GEMINI_ANALYSIS_CONSENT: "true",
  TWITCH_CLIENT_ID: "twitch-client-id",
};

test("a complete, safe production environment passes", () => {
  const report = evaluateProductionConfig(GOOD_ENV);
  assert.equal(report.ok, true);
  assert.deepEqual(report.problems, []);
});

test("local, insecure and mismatched app origins are refused", () => {
  const local = evaluateProductionConfig({
    ...GOOD_ENV,
    BASE_URL: "http://localhost:3000",
    AUTH_URL: "http://localhost:3000",
  });
  assert.equal(local.ok, false);
  assert.ok(local.problems.some((issue) => issue.code === "BASE_URL"));
  assert.ok(local.problems.some((issue) => issue.code === "AUTH_URL"));

  const mismatch = evaluateProductionConfig({
    ...GOOD_ENV,
    AUTH_URL: "https://other.example.com",
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.problems.some((issue) => issue.code === "AUTH_URL_MISMATCH"));
});

test("weak auth settings and local database hosts are refused", () => {
  const report = evaluateProductionConfig({
    ...GOOD_ENV,
    AUTH_SECRET: "short",
    AUTH_TRUST_HOST: "false",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
    DATABASE_URL_UNPOOLED: "postgresql://user:pass@127.0.0.1:5432/app",
  });
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((issue) => issue.code === "AUTH_SECRET"));
  assert.ok(report.problems.some((issue) => issue.code === "AUTH_TRUST_HOST"));
  assert.ok(report.problems.some((issue) => issue.code === "DATABASE_URL"));
  assert.ok(report.problems.some((issue) => issue.code === "DATABASE_URL_UNPOOLED"));
});

test("canonical B2 names are required and unused aliases are warnings", () => {
  const missing = evaluateProductionConfig({
    ...GOOD_ENV,
    AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "",
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((issue) => issue.code === "B2_MISSING"));

  const aliases = evaluateProductionConfig({
    ...GOOD_ENV,
    B2_APPLICATION_KEY_ID: "alias-id",
    B2_APPLICATION_KEY: "alias-secret",
  });
  assert.equal(aliases.ok, true);
  assert.ok(aliases.warnings.some((issue) => issue.code === "B2_IGNORED_VARIABLES"));
});

test("worker safety: fake rejected, disabled warned, ready attestation rejected", () => {
  const fake = evaluateProductionConfig({ ...GOOD_ENV, WORKER_GATEWAY: "fake" });
  assert.equal(fake.ok, false);
  assert.ok(fake.problems.some((issue) => issue.code === "WORKER_FAKE"));

  const disabled = evaluateProductionConfig({
    ...GOOD_ENV,
    WORKER_GATEWAY: "disabled",
  });
  assert.equal(disabled.ok, true);
  assert.ok(disabled.warnings.some((issue) => issue.code === "WORKER_DISABLED"));

  const ready = evaluateProductionConfig({
    ...GOOD_ENV,
    WORKER_PIPELINE_READY: "1",
  });
  assert.equal(ready.ok, false);
  assert.ok(ready.problems.some((issue) => issue.code === "WORKER_PIPELINE_READY"));

  const httpMissingToken = evaluateProductionConfig({
    ...GOOD_ENV,
    WORKER_GATEWAY: "http",
    WORKER_URL: "https://worker.example.modal.run",
    WORKER_TOKEN: "",
  });
  assert.equal(httpMissingToken.ok, false);
  assert.ok(httpMissingToken.problems.some((issue) => issue.code === "WORKER_MISSING_TOKEN"));
});

test("Inngest dev mode is refused while missing cloud keys are warnings", () => {
  const dev = evaluateProductionConfig({ ...GOOD_ENV, INNGEST_DEV: "1" });
  assert.equal(dev.ok, false);
  assert.ok(dev.problems.some((issue) => issue.code === "INNGEST_DEV"));

  const missing = evaluateProductionConfig({
    ...GOOD_ENV,
    INNGEST_EVENT_KEY: "",
    INNGEST_SIGNING_KEY: "",
  });
  assert.equal(missing.ok, true);
  const warning = missing.warnings.find(
    (issue) => issue.code === "INNGEST_NOT_CONFIGURED",
  );
  assert.ok(warning);
  assert.deepEqual(warning?.variables, [
    "INNGEST_EVENT_KEY",
    "INNGEST_SIGNING_KEY",
  ]);
});

test("billing, budget policy, signup and model values are validated", () => {
  const billing = evaluateProductionConfig({
    ...GOOD_ENV,
    BILLING_ENABLED: "true",
  });
  assert.equal(billing.ok, false);
  assert.ok(billing.problems.some((issue) => issue.code === "BILLING_ENABLED"));

  const budget = evaluateProductionConfig({
    ...GOOD_ENV,
    MODAL_MONTHLY_CAP_USD: "30",
    MODAL_PROTECTED_RESERVE_USD: "5",
    MODAL_PROJECT_CEILING_USD: "25",
    MODAL_CREDIT_PERIOD_START: "2026-12-02T00:00:00Z",
  });
  assert.equal(budget.ok, false);
  for (const code of [
    "MODAL_MONTHLY_CAP_USD",
    "MODAL_PROTECTED_RESERVE_USD",
    "MODAL_PROJECT_CEILING_USD",
    "MODAL_CREDIT_PERIOD_START",
  ]) {
    assert.ok(budget.problems.some((issue) => issue.code === code), code);
  }

  const signup = evaluateProductionConfig({
    ...GOOD_ENV,
    SIGNUP_ENABLED: "true",
    OPERATOR_SIGNUP_CODE: "",
  });
  assert.equal(signup.ok, false);
  assert.ok(signup.problems.some((issue) => issue.code === "OPERATOR_SIGNUP_CODE"));

  const model = evaluateProductionConfig({
    ...GOOD_ENV,
    GEMINI_MODEL: "bad model!",
  });
  assert.equal(model.ok, false);
  assert.ok(model.problems.some((issue) => issue.code === "GEMINI_MODEL"));
});

test("validation report never echoes secret values", () => {
  const secret = "super-secret-value-that-must-not-leak";
  const report = evaluateProductionConfig({
    ...GOOD_ENV,
    AUTH_SECRET: secret,
    AWS_SECRET_ACCESS_KEY: secret,
    GEMINI_API_KEY: secret,
    INNGEST_SIGNING_KEY: secret,
  });
  const serialised = JSON.stringify(report);
  assert.equal(serialised.includes(secret), false);
});
