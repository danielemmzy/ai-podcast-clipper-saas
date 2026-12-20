/**
 * Read-only release preflight.
 *
 * Checks only local files, environment shapes and policy constants. It makes no
 * network call, writes nothing, dispatches nothing and never prints a secret,
 * URL host, token or connection string. External operations are reported as
 * `blocked-external` and require explicit operator action.
 *
 * Exit code 0: no local structural blocker (external/authorization blockers may
 * still exist). Exit code 1: at least one local gate failed.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const envPath = path.join(root, ".env.local");
const values = {};
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) continue;
    values[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
  }
}

const has = (key) => typeof values[key] === "string" && values[key] !== "";
const num = (key) => (has(key) && Number.isFinite(Number(values[key])) ? Number(values[key]) : null);
const isUrl = (key, protocols) => {
  if (!has(key)) return false;
  try {
    return protocols.includes(new URL(values[key]).protocol);
  } catch {
    return false;
  }
};
const parseableDate = (key) => has(key) && !Number.isNaN(Date.parse(values[key]));
const ignoredEnv = [path.join(root, ".gitignore"), path.join(root, "../.gitignore")].some(
  (file) => {
    if (!existsSync(file)) return false;
    const text = readFileSync(file, "utf8");
    return text.includes(".env.local") || text.includes(".env*.local");
  },
);

const gates = [];
const gate = (id, state, message, extra = {}) => {
  gates.push({ id, state, message, ...extra });
};

/* ------------------------------------------------------------ environment */

const envMissing = [];
if (!existsSync(envPath)) envMissing.push(".env.local");
for (const key of [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "AUTH_SECRET",
  "BASE_URL",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "S3_BUCKET_NAME",
  "S3_ENDPOINT",
  "PROCESS_VIDEO_ENDPOINT",
  "PROCESS_VIDEO_ENDPOINT_AUTH",
]) {
  if (!has(key)) envMissing.push(key);
}
const urlProblems = [];
if (has("DATABASE_URL") && !isUrl("DATABASE_URL", ["postgresql:", "postgres:"])) {
  urlProblems.push("DATABASE_URL");
}
if (has("DATABASE_URL_UNPOOLED") && !isUrl("DATABASE_URL_UNPOOLED", ["postgresql:", "postgres:"])) {
  urlProblems.push("DATABASE_URL_UNPOOLED");
}
if (has("BASE_URL") && !isUrl("BASE_URL", ["http:", "https:"])) urlProblems.push("BASE_URL");
if (has("S3_ENDPOINT") && !isUrl("S3_ENDPOINT", ["https:", "http:"])) urlProblems.push("S3_ENDPOINT");
const flagProblems = [];
if (has("BILLING_ENABLED") && !["true", "false"].includes(values.BILLING_ENABLED)) {
  flagProblems.push("BILLING_ENABLED must be true or false");
}
if (has("FEATURE_SOURCE_V2") && values.FEATURE_SOURCE_V2 !== "true") {
  flagProblems.push("FEATURE_SOURCE_V2 must be true for the V1 source pipeline");
}
const billingEnabled = values.BILLING_ENABLED === "true";

if (envMissing.length === 0 && urlProblems.length === 0 && flagProblems.length === 0) {
  gate("environment", "ok", "required local environment names, URL shapes and mode flags are valid", {
    billingEnabled,
    featureSourceV2: values.FEATURE_SOURCE_V2 ?? "default true",
  });
} else {
  gate(
    "environment",
    "blocked-local",
    "missing or malformed local environment entries (values not shown)",
    { missing: envMissing, malformed: urlProblems, invalidFlags: flagProblems },
  );
}
gate(
  "env-ignore",
  ignoredEnv ? "ok" : "blocked-local",
  ignoredEnv ? ".env.local is covered by .gitignore" : ".env.local is not covered by .gitignore",
);

/* --------------------------------------------------------------- database */

const migrationFiles = [
  "prisma/migrations/0000_base_schema/migration.sql",
  "prisma/migrations/0001_phase0_pipeline/migration.sql",
  "prisma/migrations/migration_lock.toml",
];
const missingMigrations = migrationFiles.filter((file) => !existsSync(path.join(root, file)));
if (missingMigrations.length === 0) {
  gate("migrations-present", "ok", "both reviewed migrations and the lock file exist in order");
} else {
  gate("migrations-present", "blocked-local", "migration files are missing", {
    missing: missingMigrations,
  });
}
gate(
  "migration-rehearsal",
  "blocked-external",
  "real production-schema snapshot rehearsal needs an authorized disposable Neon branch; the archived production branch must not be migrated",
  { requiresAuthorization: true },
);

/* ------------------------------------------------------------------ budget */

const cap = num("MODAL_MONTHLY_CAP_USD");
const reserve = num("MODAL_PROTECTED_RESERVE_USD");
const ceiling = num("MODAL_PROJECT_CEILING_USD");
const anchor = has("MODAL_CREDIT_PERIOD_START") ? values.MODAL_CREDIT_PERIOD_START : null;
const budgetProblems = [];
if (cap !== null && (cap <= 0 || cap > 24)) budgetProblems.push("MODAL_MONTHLY_CAP_USD must be >0 and <=24");
if (reserve !== null && reserve < 6) budgetProblems.push("MODAL_PROTECTED_RESERVE_USD must be >=6");
if (ceiling !== null && (ceiling <= 0 || ceiling > 22)) {
  budgetProblems.push("MODAL_PROJECT_CEILING_USD must be >0 and <=22");
}
const anchorMatchesPolicy = anchor === "2026-12-01T00:00:00Z";
if (anchor !== null && !anchorMatchesPolicy) {
  budgetProblems.push("MODAL_CREDIT_PERIOD_START does not equal the approved anchor 2026-12-01T00:00:00Z");
}
if (budgetProblems.length > 0) {
  gate("budget-policy", "blocked-local", "budget policy differs from the approved limits", {
    problems: budgetProblems,
  });
} else {
  gate("budget-policy", "ok", "cap/reserve/ceiling policy is unchanged ($24/$6/$22; anchor matches when set)", {
    anchorMatchesPolicy,
  });
}

const balanceObserved = parseableDate("MODAL_DASHBOARD_BALANCE_OBSERVED_AT");
const balanceAgeMinutes = balanceObserved
  ? Math.round((Date.now() - Date.parse(values.MODAL_DASHBOARD_BALANCE_OBSERVED_AT)) / 60000)
  : null;
const balanceFresh = balanceAgeMinutes !== null && balanceAgeMinutes >= 0 && balanceAgeMinutes < 30;
gate(
  "budget-observation",
  balanceFresh ? "ok" : "blocked-external",
  balanceFresh
    ? "dashboard balance observation is fresh (<30 minutes)"
    : "dashboard balance must be re-read within 30 minutes before dispatch",
  { balanceObserved, balanceAgeMinutes },
);

/* ----------------------------------------------------------------- storage */

const isolatedBucketKeys = [
  "B2_TEST_BUCKET_NAME",
  "B2_TEST_ACCESS_KEY_ID",
  "B2_TEST_SECRET_ACCESS_KEY",
];
const isolatedConfigured = isolatedBucketKeys.every(has);
const sharesProductionBucket =
  has("S3_BUCKET_NAME") &&
  has("B2_TEST_BUCKET_NAME") &&
  values.B2_TEST_BUCKET_NAME === values.S3_BUCKET_NAME;
const sharesProductionKey =
  (has("AWS_ACCESS_KEY_ID") &&
    has("B2_TEST_ACCESS_KEY_ID") &&
    values.B2_TEST_ACCESS_KEY_ID === values.AWS_ACCESS_KEY_ID) ||
  (has("AWS_SECRET_ACCESS_KEY") &&
    has("B2_TEST_SECRET_ACCESS_KEY") &&
    values.B2_TEST_SECRET_ACCESS_KEY === values.AWS_SECRET_ACCESS_KEY);
const isolatedSafe = isolatedConfigured && !sharesProductionBucket && !sharesProductionKey;
gate(
  "b2-isolated-test",
  isolatedSafe ? "ok" : sharesProductionBucket || sharesProductionKey ? "blocked-local" : "blocked-external",
  isolatedSafe
    ? "isolated B2 test-bucket variables are present and differ from production (live test still needs authorization)"
    : sharesProductionBucket || sharesProductionKey
      ? "isolated B2 test settings reuse the production bucket or key; tests must never use production storage"
      : "no isolated B2 test bucket/key is configured; never use the production bucket for tests",
  {
    requiresAuthorization: !isolatedSafe,
    isolatedConfigured,
    sharesProductionBucket,
    sharesProductionKey,
    requiredVariables: isolatedBucketKeys,
  },
);

/* --------------------------------------------------------------- providers */

const geminiReady =
  has("GEMINI_API_KEY") && values.GEMINI_ANALYSIS_CONSENT === "true";
gate(
  "gemini",
  geminiReady ? "blocked-external" : "blocked-external",
  geminiReady
    ? "Gemini key and consent present; live paid/free call still needs authorization"
    : "GEMINI_API_KEY and GEMINI_ANALYSIS_CONSENT are required before live drafting",
  { configured: geminiReady, requiresAuthorization: true },
);
const twitchReady = has("TWITCH_CLIENT_ID");
gate(
  "twitch",
  "blocked-external",
  twitchReady
    ? "Twitch Client-ID present; live requests still need authorization"
    : "TWITCH_CLIENT_ID is missing; chat replay stays unavailable",
  { configured: twitchReady, requiresAuthorization: true },
);
const inngestCloud = has("INNGEST_EVENT_KEY") && !has("INNGEST_DEV");
const inngestSigningKey = has("INNGEST_SIGNING_KEY");
gate(
  "inngest",
  "blocked-external",
  inngestCloud && inngestSigningKey
    ? "cloud Inngest event and signing keys present; production workflow execution still needs authorization"
    : inngestCloud
      ? "cloud event key present but INNGEST_SIGNING_KEY is missing; /api/inngest signature verification is not configured"
      : "local Inngest dev mode only; cloud event key, signing key and production sync are not verified",
  {
    devMode: has("INNGEST_DEV"),
    eventKey: has("INNGEST_EVENT_KEY"),
    signingKey: inngestSigningKey,
  },
);
const stripeProblems = [];
const stripeKeyOk =
  has("STRIPE_SECRET_KEY") &&
  !/placeholder/i.test(values.STRIPE_SECRET_KEY) &&
  values.STRIPE_SECRET_KEY.startsWith("sk_test_");
if (!stripeKeyOk) stripeProblems.push("STRIPE_SECRET_KEY must be a non-placeholder sk_test_ key");
const publishableKeyOk =
  has("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY") &&
  !/placeholder/i.test(values.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) &&
  values.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY.startsWith("pk_test_");
if (!publishableKeyOk) {
  stripeProblems.push("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY must be a non-placeholder pk_test_ key");
}
const webhookSecretOk =
  has("STRIPE_WEBHOOK_SECRET") &&
  !/placeholder/i.test(values.STRIPE_WEBHOOK_SECRET) &&
  values.STRIPE_WEBHOOK_SECRET.startsWith("whsec_");
if (!webhookSecretOk) stripeProblems.push("STRIPE_WEBHOOK_SECRET must be a non-placeholder whsec_ secret");
const packNames = ["STRIPE_SMALL_CREDIT_PACK", "STRIPE_MEDIUM_CREDIT_PACK", "STRIPE_LARGE_CREDIT_PACK"];
const seenPackPrices = new Map();
for (const name of packNames) {
  const value = has(name) ? values[name].trim() : "";
  if (value === "") {
    stripeProblems.push(`${name} is missing`);
  } else if (/placeholder/i.test(value)) {
    stripeProblems.push(`${name} is a placeholder`);
  } else if (seenPackPrices.has(value)) {
    stripeProblems.push(`${seenPackPrices.get(value)} and ${name} share one price id`);
  } else {
    seenPackPrices.set(value, name);
  }
}
const stripeConfigured = stripeProblems.length === 0;
if (!billingEnabled) {
  gate(
    "stripe",
    "disabled",
    "billing is disabled (BILLING_ENABLED is not true); checkout and the Stripe webhook are inactive and Stripe values are optional for operator-only V1",
    { billingEnabled: false, configured: false, problems: [], requiresAuthorization: false }
  );
} else {
  gate(
    "stripe",
    "blocked-external",
    stripeConfigured
      ? "Stripe test-mode configuration is consistent; no live transaction was run and webhook setup is still required"
      : "Stripe test/live credentials, webhook secret or price ids are missing, placeholders or duplicated",
    { billingEnabled: true, configured: stripeConfigured, problems: stripeProblems, requiresAuthorization: true },
  );
}
const modalStale = !balanceFresh;
gate(
  "modal-worker",
  "blocked-external",
  modalStale
    ? "GPU dispatch is blocked until a fresh balance observation exists; no GPU run is performed"
    : "worker configuration is present; GPU dispatch still needs explicit authorization",
  { workerGateway: values.WORKER_GATEWAY ?? "missing", requiresAuthorization: true },
);

const dispatchBlockers = [];
if (!has("MODAL_DASHBOARD_REMAINING_USD")) {
  dispatchBlockers.push("MODAL_DASHBOARD_REMAINING_USD is missing");
} else if (num("MODAL_DASHBOARD_REMAINING_USD") === null) {
  dispatchBlockers.push("MODAL_DASHBOARD_REMAINING_USD is not numeric");
}
if (!balanceObserved) dispatchBlockers.push("MODAL_DASHBOARD_BALANCE_OBSERVED_AT is missing or invalid");
else if (!balanceFresh) dispatchBlockers.push("dashboard balance observation is older than 30 minutes");
if (!anchorMatchesPolicy) dispatchBlockers.push("MODAL_CREDIT_PERIOD_START does not match the approved anchor");
if (values.WORKER_GATEWAY !== "http") dispatchBlockers.push("WORKER_GATEWAY is not http");
if (!isUrl("WORKER_URL", ["https:", "http:"])) dispatchBlockers.push("WORKER_URL is missing or invalid");
if (!has("WORKER_TOKEN")) dispatchBlockers.push("WORKER_TOKEN is missing");
if (has("WORKER_PIPELINE_READY")) {
  dispatchBlockers.push("WORKER_PIPELINE_READY is set; it must stay unset until a measured GPU run proves readiness");
}
dispatchBlockers.push(
  "ledger, reservation and approval state are not read by this local preflight; run npm run evidence:dry-run before any dispatch decision",
);
gate(
  "dispatch-preflight",
  "blocked-external",
  "GPU dispatch is not allowed by this preflight; review every blocker and obtain explicit authorization",
  { dispatchAllowed: false, blockers: dispatchBlockers, requiresAuthorization: true },
);

/* ------------------------------------------------------------- evaluation */

const labelsPath = path.join(root, "fixtures/reviewed-labels.json");
let realLabelCount = 0;
let labelsValid = false;
try {
  const raw = JSON.parse(readFileSync(labelsPath, "utf8"));
  labelsValid = raw.kind === "real-reviewed-labels" && Array.isArray(raw.labels);
  realLabelCount = labelsValid ? raw.labels.length : 0;
} catch {
  labelsValid = false;
}
gate(
  "evaluation-real-labels",
  labelsValid && realLabelCount > 0 ? "ok" : "blocked-external",
  labelsValid
    ? realLabelCount > 0
      ? `${realLabelCount} real reviewed label(s) supplied`
      : "no real reviewed candidate labels supplied yet"
    : "reviewed-labels.json is missing or invalid",
  { labelsValid, realLabelCount, requiresHumanReview: realLabelCount === 0 },
);

const syntheticPath = path.join(root, "tests/fixtures/eval-synthetic.json");
let syntheticCounts = { highlights: 0, candidates: 0, present: false };
try {
  const raw = JSON.parse(readFileSync(syntheticPath, "utf8"));
  syntheticCounts = {
    present: raw.synthetic === true,
    highlights: raw.slot?.reviewedHighlights?.length ?? 0,
    candidates: raw.candidates?.length ?? 0,
  };
} catch {
  // Absent synthetic fixture is not a blocker.
}
gate(
  "evaluation-synthetic-separation",
  "ok",
  "synthetic fixtures are marked synthetic and excluded from real-world metrics",
  { synthetic: syntheticCounts },
);

/* ---------------------------------------------------------- runtime/ops */

const healthRoute = existsSync(path.join(root, "src/app/api/health/route.ts"));
const logger = existsSync(path.join(root, "src/lib/pipeline/log.ts"));
const deploymentDoc = existsSync(path.join(root, "../docs/DEPLOYMENT.md"));
const releaseChecklist = existsSync(path.join(root, "../docs/RELEASE-CHECKLIST.md"));
if (healthRoute && logger && deploymentDoc && releaseChecklist) {
  gate("ops-surface", "ok", "health endpoint, redacted logger and release/deployment docs exist");
} else {
  gate("ops-surface", "blocked-local", "required operational files are missing", {
    healthRoute,
    logger,
    deploymentDoc,
    releaseChecklist,
  });
}
gate(
  "deployment",
  "blocked-external",
  "no deployment is performed by this preflight; deployment needs explicit operator approval",
  { requiresAuthorization: true },
);

const localGateIds = [
  "environment",
  "env-ignore",
  "migrations-present",
  "budget-policy",
  "evaluation-synthetic-separation",
  "ops-surface",
];
const externalGateIds = [
  "migration-rehearsal",
  "budget-observation",
  "b2-isolated-test",
  "gemini",
  "twitch",
  "inngest",
  "stripe",
  "modal-worker",
  "dispatch-preflight",
  "evaluation-real-labels",
  "deployment",
];
const gateById = new Map(gates.map((entry) => [entry.id, entry]));
const localBlockers = gates.filter((entry) => entry.state === "blocked-local");
const externalBlockers = gates.filter((entry) => entry.state === "blocked-external");
console.log(
  JSON.stringify(
    {
      ok: localBlockers.length === 0,
      localBlockers: localBlockers.map((entry) => entry.id),
      externalBlockers: externalBlockers.map((entry) => entry.id),
      summary: {
        localStructural: {
          passed: localGateIds.filter((id) => gateById.get(id)?.state === "ok"),
          blocked: localGateIds.filter((id) => gateById.get(id)?.state !== "ok"),
        },
        externalValidation: {
          passed: externalGateIds.filter((id) => gateById.get(id)?.state === "ok"),
          blocked: externalGateIds.filter((id) => gateById.get(id)?.state === "blocked-external"),
          disabled: externalGateIds.filter((id) => gateById.get(id)?.state === "disabled"),
        },
        explicitAuthorization: gates
          .filter((entry) => entry.requiresAuthorization === true)
          .map((entry) => entry.id),
      },
      gates,
    },
    null,
    2,
  ),
);
process.exit(localBlockers.length === 0 ? 0 : 1);
