/**
 * Read-only production smoke check.
 *
 *   node scripts/production-smoke.ts --base-url https://your-domain.example
 *   SMOKE_BASE_URL=https://your-domain.example npm run smoke:production
 *
 * It calls only public, side-effect-free routes: /login, an unknown path,
 * /api/health/live, /api/health and the Stripe webhook (which must answer 503
 * while billing is disabled). It never signs in, writes data, renders or
 * dispatches work.
 *
 * Exit codes: 0 passed, 1 a check failed, 2 usage/configuration.
 */

const TIMEOUT_MS = 15_000;

interface CheckResult {
  name: string;
  ok: boolean;
  status?: number;
  detail: string;
}

function baseUrlFromArgs(): string | null {
  const args = process.argv.slice(2);
  let value = process.env.SMOKE_BASE_URL?.trim() ?? "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base-url") {
      const next = args[i + 1];
      if (!next) throw new Error("--base-url needs a value");
      value = next;
      i += 1;
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.log("production-smoke.ts --base-url <https://origin>");
      process.exit(0);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(args[i])}`);
    }
  }
  if (value === "") return null;
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("base URL must be http(s)");
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function request(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: response.status, text: await response.text() };
}

async function main(): Promise<number> {
  let base: string | null;
  try {
    base = baseUrlFromArgs();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (base === null) {
    console.error("SMOKE_BASE_URL or --base-url is required");
    return 2;
  }
  const checks: CheckResult[] = [];
  const add = (name: string, ok: boolean, detail: string, status?: number) => {
    checks.push({ name, ok, detail, ...(status === undefined ? {} : { status }) });
  };

  try {
    const login = await request(`${base}/login`);
    add(
      "login-page",
      login.status === 200 && /sign in|password|email/i.test(login.text),
      "public sign-in page answers 200 with a sign-in form",
      login.status,
    );

    const missing = await request(`${base}/no-such-smoke-route`);
    add("unknown-route", missing.status === 404, "unknown route answers 404", missing.status);

    const live = await request(`${base}/api/health/live`);
    let liveBody: { status?: unknown } = {};
    try {
      liveBody = JSON.parse(live.text) as { status?: unknown };
    } catch {
      // Reported below.
    }
    add(
      "liveness",
      live.status === 200 && liveBody.status === "ok",
      `liveness answers ${live.status} with status ${String(liveBody.status ?? "unknown")}`,
      live.status,
    );

    const health = await request(`${base}/api/health`);
    let healthBody: { status?: unknown; ready?: unknown } = {};
    try {
      healthBody = JSON.parse(health.text) as { status?: unknown; ready?: unknown };
    } catch {
      // Reported below.
    }
    add(
      "health",
      health.status === 200 || health.status === 503,
      `health answers with status ${health.status} and body status ${String(healthBody.status ?? "unknown")}`,
      health.status,
    );

    const webhook = await request(`${base}/api/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    // Billing-disabled production must refuse the webhook with 503. A 400 means
    // billing was enabled, which is not the V1 release configuration.
    add(
      "billing-disabled-webhook",
      webhook.status === 503,
      "POST /api/webhooks/stripe answers 503 while billing is disabled",
      webhook.status,
    );

    const authProviders = await request(`${base}/api/auth/session`);
    add(
      "auth-session",
      authProviders.status === 200,
      "auth session endpoint answers 200 without credentials",
      authProviders.status,
    );
  } catch (error) {
    add(
      "network",
      false,
      `request failed: ${error instanceof Error ? error.message.slice(0, 180) : "unknown"}`,
    );
  }

  const ok = checks.every((check) => check.ok);
  console.log(JSON.stringify({ ok, baseUrl: base, checks }, null, 2));
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
