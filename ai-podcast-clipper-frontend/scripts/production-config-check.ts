/**
 * Read-only production environment validation.
 *
 *   node --env-file=/secure/production.env scripts/production-config-check.ts
 *   npm run production:check   # uses .env.local if present
 *
 * Makes no network call, writes nothing and prints no secret values. Exit 0
 * means no unsafe/invalid configuration was found; warnings list optional or
 * external dependencies that are not configured yet (for example Inngest cloud
 * keys for an upload-only launch).
 */

import { evaluateProductionConfig } from "../src/lib/pipeline/production-config.ts";

function main(): number {
  const report = evaluateProductionConfig(process.env);
  const summary = {
    ok: report.ok,
    problemCount: report.problems.length,
    warningCount: report.warnings.length,
  };
  console.log(
    JSON.stringify(
      {
        ...summary,
        problems: report.problems,
        warnings: report.warnings,
        note: "Read-only validation: no network call, no write and no secret values were printed.",
      },
      null,
      2,
    ),
  );
  return report.ok ? 0 : 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      error:
        error instanceof Error
          ? "production configuration validation failed"
          : "unexpected error",
    }),
  );
  process.exit(1);
}
