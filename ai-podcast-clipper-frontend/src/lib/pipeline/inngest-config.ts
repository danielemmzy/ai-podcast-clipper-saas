/**
 * Readiness rules for the Inngest connection.
 *
 * Local development uses the dev server when `INNGEST_DEV` is set. Cloud mode
 * needs both an event key (to send events) and a signing key (so
 * `/api/inngest` can verify requests from Inngest). One key without the other
 * is not a working setup.
 */

export interface InngestEnvInput {
  dev?: string | undefined;
  eventKey?: string | undefined;
  signingKey?: string | undefined;
  /** True in a production runtime; dev mode is refused there. */
  production?: boolean | undefined;
}

export interface InngestHealthConfig {
  configured: boolean;
  mode: "dev" | "cloud" | "unset";
  /** Exact missing variable names. Empty when configured or in dev mode. */
  missingVariables: string[];
}

function has(value: string | undefined): boolean {
  return (value ?? "").trim() !== "";
}

export function resolveInngestHealthConfig(
  input: InngestEnvInput,
): InngestHealthConfig {
  if (has(input.dev) && input.production !== true) {
    return { configured: true, mode: "dev", missingVariables: [] };
  }

  const missingVariables: string[] = [];
  if (!has(input.eventKey)) missingVariables.push("INNGEST_EVENT_KEY");
  if (!has(input.signingKey)) missingVariables.push("INNGEST_SIGNING_KEY");

  if (missingVariables.length === 0) {
    return { configured: true, mode: "cloud", missingVariables: [] };
  }

  return { configured: false, mode: "unset", missingVariables };
}
