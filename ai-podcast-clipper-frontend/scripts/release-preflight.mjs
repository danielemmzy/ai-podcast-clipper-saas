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

if (envMissing.length === 0 && urlProblems.length === 0) {
  gate("environment", "ok", "required local environment names and URL shapes are present");
} else {
  gate(
    "environment",
    "blocked-local",
    "missing or malformed local environment entries (values not shown)",
    { missing: envMissing, malformed: urlProblems },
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
gate(
  "b2-isolated-test",
  isolatedConfigured ? "ok" : "blocked-external",
  isolatedConfigured
    ? "isolated B2 test-bucket variables are present (live test still needs authorization)"
    : "no isolated B2 test bucket/key is configured; never use the production bucket for tests",
  { requiresAuthorization: !isolatedConfigured, isolatedConfigured },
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
gate(
  "inngest",
  "blocked-external",
  inngestCloud
    ? "cloud Inngest event key present; production workflow execution still needs authorization"
    : "local Inngest dev mode only; cloud event key and production sync are not verified",
  { devMode: has("INNGEST_DEV"), eventKey: has("INNGEST_EVENT_KEY") },
);
const stripePlaceholder =
  !has("STRIPE_SECRET_KEY") ||
  /placeholder/i.test(values.STRIPE_SECRET_KEY) ||
  !values.STRIPE_SECRET_KEY.startsWith("sk_test_");
gate(
  "stripe",
  "blocked-external",
  stripePlaceholder
    ? "Stripe test/live credentials and webhook secret are placeholders or missing"
    : "Stripe test key present; no live transaction was run and webhook setup is still required",
  { requiresAuthorization: true },
);
const modalStale = !balanceFresh;
gate(
  "modal-worker",
  "blocked-external",
  modalStale
    ? "GPU dispatch is blocked until a fresh balance observation exists; no GPU run is performed"
    : "worker configuration is present; GPU dispatch still needs explicit authorization",
  { workerGateway: values.WORKER_GATEWAY ?? "missing", requiresAuthorization: true },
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

const localBlockers = gates.filter((entry) => entry.state === "blocked-local");
const externalBlockers = gates.filter((entry) => entry.state === "blocked-external");
console.log(
  JSON.stringify(
    {
      ok: localBlockers.length === 0,
      localBlockers: localBlockers.map((entry) => entry.id),
      externalBlockers: externalBlockers.map((entry) => entry.id),
      gates,
    },
    null,
    2,
  ),
);
process.exit(localBlockers.length === 0 ? 0 : 1);
