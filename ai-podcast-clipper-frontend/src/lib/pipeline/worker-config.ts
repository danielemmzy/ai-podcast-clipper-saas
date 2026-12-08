/**
 * One validator for the worker connection, shared by the application and every
 * standalone script.
 *
 * The configuration used to be parsed twice — once by `gateway-factory` through
 * the Next env schema, and again, differently, by `scripts/evidence-run.ts`
 * through `requireString`. Two parsers meant two sets of rules: the app
 * accepted a `WORKER_URL` with any scheme and no token, while the CLI refused a
 * URL that a human would consider obviously wrong (`worker.example.com`) only
 * after the env plumbing had already agreed with it. This module is the single
 * place those rules live; the callers only supply a plain record, so a CLI can
 * validate exactly what the app validates without booting Next.
 *
 * Rules, in the order they are enforced (each one fails closed):
 *
 *   1. `WORKER_GATEWAY` must be one of the three supported modes. Anything else
 *      is refused — never silently treated as `disabled`, because a typo in
 *      production should look like a typo.
 *   2. `http` requires a URL. No implicit default, no local fallback.
 *   3. The URL must parse, be absolute http(s), have a host, and carry no query
 *      or fragment. A path is allowed because the worker may move.
 *   4. Plain `http` is refused outside development: the bearer token would
 *      travel in clear text. `localhost`/`127.0.0.1`/`[::1]` stay allowed so
 *      local smoke tests remain possible.
 *   5. `http` requires a token, because the deployed worker enforces one and an
 *      anonymous client would only ever collect 401s. `allowAnonymous` exists
 *      for a deliberately unauthenticated worker, and must be asked for.
 *
 * Nothing here reads the environment or performs I/O.
 */

export const WORKER_GATEWAY_MODES = ["disabled", "fake", "http"] as const;
export type WorkerGatewayMode = (typeof WORKER_GATEWAY_MODES)[number];

/** The part of the environment this validator cares about. */
export interface WorkerEnvInput {
  WORKER_GATEWAY?: string | undefined;
  WORKER_URL?: string | undefined;
  WORKER_TOKEN?: string | undefined;
  NODE_ENV?: string | undefined;
}

export interface WorkerHttpConfig {
  mode: "http";
  /** Normalised base URL: scheme + host + optional path, no trailing slash. */
  baseUrl: string;
  /** Host (with port) only. Safe to print. */
  host: string;
  token: string | undefined;
}

export type WorkerConfig =
  | { mode: "disabled" }
  | { mode: "fake" }
  | WorkerHttpConfig;

export type WorkerConfigCode =
  | "MISSING_GATEWAY"
  | "UNSUPPORTED_GATEWAY"
  | "MISSING_URL"
  | "INVALID_URL"
  | "INSECURE_URL"
  | "MISSING_TOKEN";

export interface WorkerConfigProblem {
  code: WorkerConfigCode;
  /** Safe to print: never contains a token or a credential. */
  message: string;
}

export type WorkerConfigResult =
  | { ok: true; config: WorkerConfig }
  | { ok: false; problem: WorkerConfigProblem };

export interface WorkerConfigOptions {
  /** Accept `http` without a token. Default false: the worker wants one. */
  allowAnonymous?: boolean;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Narrow a process environment to the keys this validator reads.
 *
 * It lives here, not in the app bridge, so a standalone script can reuse it
 * without importing anything that pulls in Next's env validation.
 */
export function workerEnvFromProcess(
  source: NodeJS.ProcessEnv = process.env,
): WorkerEnvInput {
  return {
    WORKER_GATEWAY: source.WORKER_GATEWAY,
    WORKER_URL: source.WORKER_URL,
    WORKER_TOKEN: source.WORKER_TOKEN,
    NODE_ENV: source.NODE_ENV,
  };
}

function trimOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** `host[:port]` only, so a base URL can be mentioned in a message or a log. */
export function workerHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "(unparseable)";
  }
}

/**
 * Remove anything that could identify a secret from a string that will be
 * logged or thrown. Tokens are matched by value, and common header forms are
 * scrubbed even when the caller did not pass the secret.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/(authorization\s*:\s*)bearer\s+\S+/gi, "$1Bearer [redacted]")
    .replace(/(x-goog-api-key\s*:\s*)\S+/gi, "$1[redacted]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1[redacted]");
}

/**
 * Validate a worker configuration.
 *
 * A caller that gets `ok: false` must refuse to construct a client. This
 * function never returns a partial configuration and never substitutes a mode.
 */
export function resolveWorkerConfig(
  input: WorkerEnvInput,
  options: WorkerConfigOptions = {},
): WorkerConfigResult {
  const rawMode = trimOrUndefined(input.WORKER_GATEWAY);

  if (rawMode === undefined) {
    return {
      ok: false,
      problem: {
        code: "MISSING_GATEWAY",
        message:
          "WORKER_GATEWAY is required (one of disabled, fake, http). There is " +
          "no implicit default and no fallback.",
      },
    };
  }

  if (!WORKER_GATEWAY_MODES.includes(rawMode as WorkerGatewayMode)) {
    return {
      ok: false,
      problem: {
        code: "UNSUPPORTED_GATEWAY",
        message: `WORKER_GATEWAY must be one of ${WORKER_GATEWAY_MODES.join(", ")}; got ${JSON.stringify(rawMode)}.`,
      },
    };
  }

  const mode = rawMode as WorkerGatewayMode;
  if (mode === "disabled") return { ok: true, config: { mode: "disabled" } };
  if (mode === "fake") return { ok: true, config: { mode: "fake" } };

  const rawUrl = trimOrUndefined(input.WORKER_URL);
  if (rawUrl === undefined) {
    return {
      ok: false,
      problem: {
        code: "MISSING_URL",
        message:
          "WORKER_GATEWAY=http requires WORKER_URL (the Modal web endpoint). " +
          "There is no local fallback.",
      },
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      problem: {
        code: "INVALID_URL",
        message:
          "WORKER_URL is not an absolute URL. It must include the scheme, e.g. " +
          "https://workspace--worker.modal.run.",
      },
    };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      problem: {
        code: "INVALID_URL",
        message: `WORKER_URL must use http or https; got ${parsed.protocol.replace(":", "")}.`,
      },
    };
  }
  if (parsed.hostname === "") {
    return {
      ok: false,
      problem: {
        code: "INVALID_URL",
        message: "WORKER_URL has no host.",
      },
    };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return {
      ok: false,
      problem: {
        code: "INVALID_URL",
        message:
          "WORKER_URL must not carry a query string or fragment: the client " +
          "appends its own paths.",
      },
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      problem: {
        code: "INVALID_URL",
        message:
          "WORKER_URL must not embed credentials. The bearer token belongs in " +
          "WORKER_TOKEN, which is never placed in a URL.",
      },
    };
  }

  const insecure =
    parsed.protocol === "http:" &&
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (
    insecure &&
    input.NODE_ENV !== "development" &&
    input.NODE_ENV !== "test"
  ) {
    return {
      ok: false,
      problem: {
        code: "INSECURE_URL",
        message:
          "WORKER_URL is plain http. Outside development the bearer token must " +
          "not travel in clear text; use https, or a loopback address for a " +
          "local smoke test.",
      },
    };
  }

  const token = trimOrUndefined(input.WORKER_TOKEN);
  if (token === undefined && options.allowAnonymous !== true) {
    return {
      ok: false,
      problem: {
        code: "MISSING_TOKEN",
        message:
          "WORKER_GATEWAY=http requires WORKER_TOKEN. The deployed worker " +
          "enforces a bearer token, so an anonymous client would only collect 401s.",
      },
    };
  }

  const baseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  return {
    ok: true,
    config: {
      mode: "http",
      baseUrl,
      host: parsed.host,
      token,
    },
  };
}
