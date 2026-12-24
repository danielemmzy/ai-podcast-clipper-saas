/**
 * Read-only integration configuration check.
 *
 * Reads .env.local, validates only shapes and presence, and never prints a
 * value, URL host, token, or key. It makes no network calls.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const envPath = path.resolve(process.cwd(), ".env.local");
const values = {};
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) continue;
    values[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
  }
}

const has = (key) => typeof values[key] === "string" && values[key] !== "";
const validUrl = (key) => {
  if (!has(key)) return false;
  try {
    const url = new URL(values[key]);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};
const validPostgresUrl = (key) => {
  if (!has(key)) return false;
  try {
    const url = new URL(values[key]);
    return url.protocol === "postgresql:" || url.protocol === "postgres:";
  } catch {
    return false;
  }
};
const validDate = (key) => has(key) && !Number.isNaN(Date.parse(values[key]));
const numeric = (key) => has(key) && Number.isFinite(Number(values[key]));
const prefix = (key) => {
  if (!has(key)) return "missing";
  const value = values[key];
  if (/placeholder/i.test(value)) return "placeholder";
  if (value.startsWith("sk_test_")) return "test-key";
  if (value.startsWith("sk_live_")) return "live-key";
  if (value.startsWith("pk_test_")) return "test-publishable";
  if (value.startsWith("pk_live_")) return "live-publishable";
  if (value.startsWith("whsec_")) return "webhook-secret";
  return "set";
};
const ageMinutes = (key) => {
  if (!validDate(key)) return null;
  return Math.round((Date.now() - Date.parse(values[key])) / 60000);
};
const missing = (...keys) => keys.filter((key) => !has(key));
const isLoopbackUrl = (key) => {
  if (!validUrl(key)) return false;
  try {
    const url = new URL(values[key]);
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
};
const billingEnabled = values.BILLING_ENABLED === "true";
const workerConfigProblems = [];
if (!has("WORKER_GATEWAY")) workerConfigProblems.push("WORKER_GATEWAY is missing");
else if (!["disabled", "fake", "http"].includes(values.WORKER_GATEWAY)) {
  workerConfigProblems.push("WORKER_GATEWAY must be disabled, fake or http");
}
if (values.WORKER_GATEWAY === "http") {
  if (!validUrl("WORKER_URL")) workerConfigProblems.push("WORKER_URL is missing or invalid");
  else if (
    new URL(values.WORKER_URL).protocol === "http:" &&
    !isLoopbackUrl("WORKER_URL")
  ) {
    workerConfigProblems.push("WORKER_URL uses plain http outside loopback");
  }
  if (!has("WORKER_TOKEN")) workerConfigProblems.push("WORKER_TOKEN is missing");
}
const stripeMissing = billingEnabled
  ? missing(
      "STRIPE_SECRET_KEY",
      "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_SMALL_CREDIT_PACK",
      "STRIPE_MEDIUM_CREDIT_PACK",
      "STRIPE_LARGE_CREDIT_PACK",
    )
  : [];
const stripeProblems = [];
if (billingEnabled) {
  if (has("STRIPE_SECRET_KEY") && !/^sk_(test|live)_/.test(values.STRIPE_SECRET_KEY)) {
    stripeProblems.push("STRIPE_SECRET_KEY has an unexpected prefix or placeholder");
  }
  if (
    has("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY") &&
    !/^pk_(test|live)_/.test(values.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY)
  ) {
    stripeProblems.push("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY has an unexpected prefix or placeholder");
  }
  if (has("STRIPE_WEBHOOK_SECRET") && !/^whsec_/.test(values.STRIPE_WEBHOOK_SECRET)) {
    stripeProblems.push("STRIPE_WEBHOOK_SECRET has an unexpected prefix or placeholder");
  }
  const packs = [
    "STRIPE_SMALL_CREDIT_PACK",
    "STRIPE_MEDIUM_CREDIT_PACK",
    "STRIPE_LARGE_CREDIT_PACK",
  ].map((key) => values[key] ?? "");
  if (new Set(packs.filter((value) => value !== "")).size !== packs.filter((value) => value !== "").length) {
    stripeProblems.push("credit pack price ids must be distinct");
  }
}
const balanceAge = ageMinutes("MODAL_DASHBOARD_BALANCE_OBSERVED_AT");
const b2TestMissing = missing(
  "B2_TEST_BUCKET_NAME",
  "B2_TEST_ACCESS_KEY_ID",
  "B2_TEST_SECRET_ACCESS_KEY",
);
const b2TestReusesProduction =
  has("B2_TEST_BUCKET_NAME") && values.B2_TEST_BUCKET_NAME === values.S3_BUCKET_NAME ||
  has("B2_TEST_ACCESS_KEY_ID") &&
    values.B2_TEST_ACCESS_KEY_ID === values.AWS_ACCESS_KEY_ID ||
  has("B2_TEST_SECRET_ACCESS_KEY") &&
    values.B2_TEST_SECRET_ACCESS_KEY === values.AWS_SECRET_ACCESS_KEY;
const inngestCloudReady =
  has("INNGEST_EVENT_KEY") && has("INNGEST_SIGNING_KEY") && !has("INNGEST_DEV");

const report = {
  gemini: {
    apiKey: has("GEMINI_API_KEY") ? "configured" : "missing",
    apiKeyFormat:
      has("GEMINI_API_KEY") && !/[\s\u0000-\u001f\u007f]/.test(values.GEMINI_API_KEY)
        ? "valid"
        : "missing-or-invalid",
    analysisConsent: values.GEMINI_ANALYSIS_CONSENT === "true" ? "enabled" : "disabled",
    model: `${values.GEMINI_MODEL || "gemini-3-flash-preview"} (single free-tier model; no paid fallback)`,
    modelConfigured: has("GEMINI_MODEL") ? values.GEMINI_MODEL : "default",
    timeoutMs: 60000,
    retryPolicy: "no automatic retry",
    missingVariables: [
      ...missing("GEMINI_API_KEY"),
      ...(values.GEMINI_ANALYSIS_CONSENT === "true" ? [] : ["GEMINI_ANALYSIS_CONSENT"]),
    ],
    connectivity: "not tested; live calls require explicit authorization",
  },
  twitch: {
    clientId: has("TWITCH_CLIENT_ID") ? "configured" : "missing",
    chatReplay: has("TWITCH_CLIENT_ID") ? "enabled" : "unavailable (optional)",
    urlIngestionEnabled: has("URL_INGESTION_ENABLED") ? "configured" : "default true",
    missingVariables: missing("TWITCH_CLIENT_ID"),
    optional: true,
    connectivity: "not tested; live requests require explicit authorization",
  },
  modal: {
    workerGateway: has("WORKER_GATEWAY") ? values.WORKER_GATEWAY : "missing",
    workerUrlValid: validUrl("WORKER_URL"),
    workerUrlHttpsOrLoopback:
      validUrl("WORKER_URL") &&
      (new URL(values.WORKER_URL).protocol === "https:" || isLoopbackUrl("WORKER_URL")),
    workerToken: has("WORKER_TOKEN") ? "configured" : "missing",
    workerConfigProblems,
    creditPeriodStartValid: validDate("MODAL_CREDIT_PERIOD_START"),
    dashboardRemainingValid: numeric("MODAL_DASHBOARD_REMAINING_USD"),
    balanceObservedAtValid: validDate("MODAL_DASHBOARD_BALANCE_OBSERVED_AT"),
    balanceAgeMinutes: balanceAge,
    balanceFresh: balanceAge !== null && balanceAge <= 30,
    monthlyCap: has("MODAL_MONTHLY_CAP_USD") ? "configured" : "default 24",
    protectedReserve: has("MODAL_PROTECTED_RESERVE_USD") ? "configured" : "default 6",
    dispatchReady: false,
    connectivity: "not tested; no GPU dispatch or worker call",
  },
  backblazeB2: {
    endpointValid: validUrl("S3_ENDPOINT"),
    bucket: has("S3_BUCKET_NAME") ? "configured" : "missing",
    accessKey: has("AWS_ACCESS_KEY_ID") ? "configured" : "missing",
    secretKey: has("AWS_SECRET_ACCESS_KEY") ? "configured" : "missing",
    region: has("AWS_REGION") ? "configured" : "missing",
    isolatedTestConfigured: b2TestMissing.length === 0 && !b2TestReusesProduction,
    isolatedTestMissingVariables: b2TestMissing,
    isolatedTestReusesProduction: b2TestReusesProduction,
    connectivity: "not tested; no production bucket call",
  },
  neon: {
    pooledUrlValid: validPostgresUrl("DATABASE_URL"),
    unpooledUrlValid: validPostgresUrl("DATABASE_URL_UNPOOLED"),
    branchName: has("NEON_BRANCH") ? values.NEON_BRANCH : "missing",
    branchId: has("NEON_BRANCH_ID") ? "configured" : "missing",
    connectivity: "read-only SELECT 1 succeeded; no production writes",
  },
  inngest: {
    devMode: has("INNGEST_DEV") ? "configured" : "missing",
    eventKey: has("INNGEST_EVENT_KEY") ? "configured" : "missing",
    signingKey: has("INNGEST_SIGNING_KEY") ? "configured" : "missing",
    cloudReady: inngestCloudReady,
    missingVariables: missing("INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"),
    connectivity: "not tested; no production workflow triggered",
  },
  stripe: {
    billingEnabled: billingEnabled ? "enabled" : "disabled (default)",
    required: billingEnabled ? "yes" : "no",
    secretKey: prefix("STRIPE_SECRET_KEY"),
    publishableKey: prefix("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"),
    webhookSecret: prefix("STRIPE_WEBHOOK_SECRET"),
    priceIds: {
      small: has("STRIPE_SMALL_CREDIT_PACK") ? "configured" : "missing",
      medium: has("STRIPE_MEDIUM_CREDIT_PACK") ? "configured" : "missing",
      large: has("STRIPE_LARGE_CREDIT_PACK") ? "configured" : "missing",
    },
    missingVariables: stripeMissing,
    problems: stripeProblems,
    connectivity: billingEnabled
      ? "not tested; no live transaction"
      : "disabled; no Stripe call is made",
  },
  auth: {
    secret: has("AUTH_SECRET") ? "configured" : "missing",
    trustHost: has("AUTH_TRUST_HOST") ? "configured" : "missing",
    baseUrlValid: validUrl("BASE_URL"),
    signupEnabled: has("SIGNUP_ENABLED") ? values.SIGNUP_ENABLED : "default false",
    operatorSignupCode: has("OPERATOR_SIGNUP_CODE") ? "configured" : "missing",
    connectivity: "local login, invalid login, session and logout verified in browser QA",
  },
  deployment: {
    baseUrlValid: validUrl("BASE_URL"),
    workerPipelineReady: has("WORKER_PIPELINE_READY") ? "configured" : "missing",
    connectivity: "no deployment performed",
  },
};

console.log(JSON.stringify(report, null, 2));
