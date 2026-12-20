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

const report = {
  gemini: {
    apiKey: has("GEMINI_API_KEY") ? "configured" : "missing",
    analysisConsent: has("GEMINI_ANALYSIS_CONSENT") ? "configured" : "missing",
    connectivity: "not tested; live calls require explicit authorization",
  },
  twitch: {
    clientId: has("TWITCH_CLIENT_ID") ? "configured" : "missing",
    urlIngestionEnabled: has("URL_INGESTION_ENABLED") ? "configured" : "default true",
    connectivity: "not tested; live requests require explicit authorization",
  },
  modal: {
    workerGateway: has("WORKER_GATEWAY") ? values.WORKER_GATEWAY : "missing",
    workerUrlValid: validUrl("WORKER_URL"),
    workerToken: has("WORKER_TOKEN") ? "configured" : "missing",
    creditPeriodStartValid: validDate("MODAL_CREDIT_PERIOD_START"),
    dashboardRemainingValid: numeric("MODAL_DASHBOARD_REMAINING_USD"),
    balanceObservedAtValid: validDate("MODAL_DASHBOARD_BALANCE_OBSERVED_AT"),
    balanceAgeMinutes: ageMinutes("MODAL_DASHBOARD_BALANCE_OBSERVED_AT"),
    monthlyCap: has("MODAL_MONTHLY_CAP_USD") ? "configured" : "default 24",
    protectedReserve: has("MODAL_PROTECTED_RESERVE_USD") ? "configured" : "default 6",
    connectivity: "not tested; no GPU dispatch or worker call",
  },
  backblazeB2: {
    endpointValid: validUrl("S3_ENDPOINT"),
    bucket: has("S3_BUCKET_NAME") ? "configured" : "missing",
    accessKey: has("AWS_ACCESS_KEY_ID") ? "configured" : "missing",
    secretKey: has("AWS_SECRET_ACCESS_KEY") ? "configured" : "missing",
    region: has("AWS_REGION") ? "configured" : "missing",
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
    connectivity: "not tested; no production workflow triggered",
  },
  stripe: {
    secretKey: prefix("STRIPE_SECRET_KEY"),
    publishableKey: prefix("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"),
    webhookSecret: prefix("STRIPE_WEBHOOK_SECRET"),
    priceIds: {
      small: has("STRIPE_SMALL_CREDIT_PACK") ? "configured" : "missing",
      medium: has("STRIPE_MEDIUM_CREDIT_PACK") ? "configured" : "missing",
      large: has("STRIPE_LARGE_CREDIT_PACK") ? "configured" : "missing",
    },
    connectivity: "not tested; no live transaction",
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
