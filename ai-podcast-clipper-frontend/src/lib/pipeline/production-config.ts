/**
 * Production V1 configuration validation.
 *
 * Pure: accepts a plain env record and returns variable-level problems and
 * warnings. Values are never returned or echoed in messages.
 *
 * `problems` are unsafe or invalid settings that must be fixed before deploy:
 * localhost URLs, weak/missing auth settings, missing canonical storage names,
 * a fake worker, dev Inngest mode, billing enabled for V1, invalid budget
 * policy, or an unset required database URL.
 *
 * `warnings` are external dependencies that are intentionally optional for an
 * upload-only V1 launch, such as missing Inngest cloud keys, Gemini drafting
 * credentials, or a disabled worker. They keep `ok` true when nothing unsafe is
 * configured, but they are listed so the operator knows what is not ready.
 */

import { resolveProductionB2Config } from "./b2-production.ts";
import { resolveInngestHealthConfig } from "./inngest-config.ts";
import { resolveWorkerConfig } from "./worker-config.ts";

export interface ProductionConfigIssue {
  code: string;
  message: string;
  variables?: string[];
}

export interface ProductionConfigReport {
  /** True when there are no unsafe or invalid settings. */
  ok: boolean;
  problems: ProductionConfigIssue[];
  warnings: ProductionConfigIssue[];
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$/;
const APPROVED_ANCHOR = "2026-12-01T00:00:00Z";

function value(
  env: Record<string, string | undefined>,
  key: string,
): string {
  return (env[key] ?? "").trim();
}

function isPlaceholder(text: string): boolean {
  return /placeholder|changeme|change-me|replace-me/i.test(text);
}

function httpsUrlProblem(
  name: string,
  raw: string,
): { problem: string | null; url: URL | null } {
  if (raw === "") {
    return { problem: `${name} is missing`, url: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { problem: `${name} must be an absolute URL`, url: null };
  }
  if (parsed.protocol !== "https:") {
    return { problem: `${name} must use https in production`, url: null };
  }
  if (parsed.hostname === "") {
    return { problem: `${name} has no host`, url: null };
  }
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      problem: `${name} must not point to a loopback host in production`,
      url: null,
    };
  }
  return { problem: null, url: parsed };
}

function postgresUrlProblem(name: string, raw: string): string | null {
  if (raw === "") return `${name} is missing`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return `${name} must be a PostgreSQL connection URL`;
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    return `${name} must use the postgresql:// scheme`;
  }
  if (parsed.hostname === "") return `${name} has no host`;
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return `${name} must not point to a loopback host in production`;
  }
  return null;
}

function normaliseBase(url: URL): string {
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

export function evaluateProductionConfig(
  env: Record<string, string | undefined>,
): ProductionConfigReport {
  const problems: ProductionConfigIssue[] = [];
  const warnings: ProductionConfigIssue[] = [];
  const addProblem = (issue: ProductionConfigIssue) => problems.push(issue);
  const addWarning = (issue: ProductionConfigIssue) => warnings.push(issue);

  if (value(env, "NODE_ENV") !== "production") {
    addProblem({
      code: "NODE_ENV",
      message: "NODE_ENV must be production for a production deployment",
      variables: ["NODE_ENV"],
    });
  }

  const baseRaw = value(env, "BASE_URL");
  const authUrlRaw = value(env, "AUTH_URL");
  const base = httpsUrlProblem("BASE_URL", baseRaw);
  if (base.problem !== null) {
    addProblem({
      code: "BASE_URL",
      message: base.problem,
      variables: ["BASE_URL"],
    });
  }
  const authUrl = httpsUrlProblem("AUTH_URL", authUrlRaw);
  if (authUrl.problem !== null) {
    addProblem({
      code: "AUTH_URL",
      message: authUrl.problem,
      variables: ["AUTH_URL"],
    });
  }
  if (
    base.url !== null &&
    authUrl.url !== null &&
    normaliseBase(base.url) !== normaliseBase(authUrl.url)
  ) {
    addProblem({
      code: "AUTH_URL_MISMATCH",
      message: "AUTH_URL must match BASE_URL for Auth.js callbacks",
      variables: ["BASE_URL", "AUTH_URL"],
    });
  }

  if (value(env, "AUTH_TRUST_HOST") !== "true") {
    addProblem({
      code: "AUTH_TRUST_HOST",
      message:
        "AUTH_TRUST_HOST=true is required for Auth.js on a container host",
      variables: ["AUTH_TRUST_HOST"],
    });
  }
  const authSecret = value(env, "AUTH_SECRET");
  if (authSecret.length < 32 || isPlaceholder(authSecret)) {
    addProblem({
      code: "AUTH_SECRET",
      message:
        "AUTH_SECRET must be a non-placeholder random value of at least 32 characters",
      variables: ["AUTH_SECRET"],
    });
  }

  for (const key of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as const) {
    const problem = postgresUrlProblem(key, value(env, key));
    if (problem !== null) {
      addProblem({ code: key, message: problem, variables: [key] });
    }
  }

  if (value(env, "FEATURE_SOURCE_V2") === "false") {
    addProblem({
      code: "FEATURE_SOURCE_V2",
      message: "FEATURE_SOURCE_V2=false selects the retired legacy path; V1 requires true",
      variables: ["FEATURE_SOURCE_V2"],
    });
  }

  if (value(env, "SIGNUP_ENABLED") === "true") {
    if (value(env, "OPERATOR_SIGNUP_CODE").length < 8) {
      addProblem({
        code: "OPERATOR_SIGNUP_CODE",
        message:
          "SIGNUP_ENABLED=true requires OPERATOR_SIGNUP_CODE of at least 8 characters",
        variables: ["OPERATOR_SIGNUP_CODE"],
      });
    }
  }

  if (value(env, "BILLING_ENABLED") === "true") {
    addProblem({
      code: "BILLING_ENABLED",
      message:
        "V1 must keep BILLING_ENABLED=false; Stripe enablement needs separate approval and validation",
      variables: ["BILLING_ENABLED"],
    });
  }

  const b2 = resolveProductionB2Config(env);
  for (const problem of b2.problems) {
    addProblem({
      code: `B2_${problem.code}`,
      message: problem.message,
      ...(problem.variables === undefined
        ? {}
        : { variables: problem.variables }),
    });
  }
  if (b2.ignoredVariables.length > 0) {
    addWarning({
      code: "B2_IGNORED_VARIABLES",
      message:
        "B2_APPLICATION_KEY_ID / B2_APPLICATION_KEY are present but not read by the app; use only AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY",
      variables: b2.ignoredVariables,
    });
  }

  const worker = resolveWorkerConfig(
    {
      WORKER_GATEWAY: env.WORKER_GATEWAY,
      WORKER_URL: env.WORKER_URL,
      WORKER_TOKEN: env.WORKER_TOKEN,
      NODE_ENV: env.NODE_ENV,
    },
    {},
  );
  if (!worker.ok) {
    addProblem({
      code: `WORKER_${worker.problem.code}`,
      message: worker.problem.message,
      variables: ["WORKER_GATEWAY", "WORKER_URL", "WORKER_TOKEN"],
    });
  } else if (worker.config.mode === "fake") {
    addProblem({
      code: "WORKER_FAKE",
      message: "WORKER_GATEWAY=fake is not allowed in production",
      variables: ["WORKER_GATEWAY"],
    });
  } else if (worker.config.mode === "disabled") {
    addWarning({
      code: "WORKER_DISABLED",
      message:
        "WORKER_GATEWAY=disabled: upload-only V1 works, but no source can be scanned or rendered",
      variables: ["WORKER_GATEWAY"],
    });
  }

  if (value(env, "WORKER_PIPELINE_READY") !== "") {
    addProblem({
      code: "WORKER_PIPELINE_READY",
      message:
        "WORKER_PIPELINE_READY must stay unset until a measured GPU run proves the pipeline ready",
      variables: ["WORKER_PIPELINE_READY"],
    });
  }

  const capRaw = value(env, "MODAL_MONTHLY_CAP_USD");
  if (capRaw !== "") {
    const cap = Number(capRaw);
    if (!Number.isFinite(cap) || cap <= 0 || cap > 24) {
      addProblem({
        code: "MODAL_MONTHLY_CAP_USD",
        message: "MODAL_MONTHLY_CAP_USD must be greater than 0 and at most 24",
        variables: ["MODAL_MONTHLY_CAP_USD"],
      });
    }
  }
  const reserveRaw = value(env, "MODAL_PROTECTED_RESERVE_USD");
  if (reserveRaw !== "") {
    const reserve = Number(reserveRaw);
    if (!Number.isFinite(reserve) || reserve < 6) {
      addProblem({
        code: "MODAL_PROTECTED_RESERVE_USD",
        message: "MODAL_PROTECTED_RESERVE_USD must be at least 6",
        variables: ["MODAL_PROTECTED_RESERVE_USD"],
      });
    }
  }
  const ceilingRaw = value(env, "MODAL_PROJECT_CEILING_USD");
  if (ceilingRaw !== "") {
    const ceiling = Number(ceilingRaw);
    if (!Number.isFinite(ceiling) || ceiling <= 0 || ceiling > 22) {
      addProblem({
        code: "MODAL_PROJECT_CEILING_USD",
        message: "MODAL_PROJECT_CEILING_USD must be greater than 0 and at most 22",
        variables: ["MODAL_PROJECT_CEILING_USD"],
      });
    }
  }
  const anchor = value(env, "MODAL_CREDIT_PERIOD_START");
  if (anchor !== "" && anchor !== APPROVED_ANCHOR) {
    addProblem({
      code: "MODAL_CREDIT_PERIOD_START",
      message: `MODAL_CREDIT_PERIOD_START must equal the approved anchor ${APPROVED_ANCHOR}`,
      variables: ["MODAL_CREDIT_PERIOD_START"],
    });
  }

  const dev = value(env, "INNGEST_DEV");
  if (dev !== "") {
    addProblem({
      code: "INNGEST_DEV",
      message: "INNGEST_DEV must be unset in production",
      variables: ["INNGEST_DEV"],
    });
  }
  const inngest = resolveInngestHealthConfig({
    dev,
    eventKey: env.INNGEST_EVENT_KEY,
    signingKey: env.INNGEST_SIGNING_KEY,
    production: true,
  });
  if (!inngest.configured) {
    addWarning({
      code: "INNGEST_NOT_CONFIGURED",
      message: `Inngest cloud is not configured; missing ${inngest.missingVariables.join(", ")}`,
      variables: inngest.missingVariables,
    });
  }

  const geminiModel =
    value(env, "GEMINI_MODEL") || "gemini-3-flash-preview";
  if (!MODEL_PATTERN.test(geminiModel)) {
    addProblem({
      code: "GEMINI_MODEL",
      message: "GEMINI_MODEL must be a valid model id",
      variables: ["GEMINI_MODEL"],
    });
  }
  const geminiKey = value(env, "GEMINI_API_KEY");
  const geminiConsent = value(env, "GEMINI_ANALYSIS_CONSENT") === "true";
  if (geminiKey === "" || !geminiConsent) {
    addWarning({
      code: "GEMINI_NOT_CONFIGURED",
      message:
        "Gemini drafting is not configured (GEMINI_API_KEY and GEMINI_ANALYSIS_CONSENT=true are required); upload-only V1 still works",
      variables: [
        ...(geminiKey === "" ? ["GEMINI_API_KEY"] : []),
        ...(geminiConsent ? [] : ["GEMINI_ANALYSIS_CONSENT"]),
      ],
    });
  }

  if (value(env, "TWITCH_CLIENT_ID") === "") {
    addWarning({
      code: "TWITCH_NOT_CONFIGURED",
      message: "TWITCH_CLIENT_ID is unset; Twitch chat replay is unavailable (optional)",
      variables: ["TWITCH_CLIENT_ID"],
    });
  }

  return { ok: problems.length === 0, problems, warnings };
}
