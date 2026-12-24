/**
 * `npm run worker:health` — the authenticated, read-only worker check.
 *
 * It answers three questions in order, and stops at the first one that fails:
 *
 *   1. is the local worker configuration valid? (no request is made if not)
 *   2. does the deployed worker accept our bearer token?
 *   3. does it report the chunk pipeline ready, stage by stage?
 *
 * It only ever calls `GET /v1/health`. That route is served by the CPU web
 * function: it starts no GPU container, downloads no model and spends nothing.
 * The script never prints the token, and it prints the host, not the URL, so a
 * signed or tracked endpoint cannot leak into a log by accident.
 *
 * Exit codes: 0 ready, 1 answered but not ready, 2 configuration is invalid,
 * 3 the worker could not be asked.
 */

import {
  redactSecrets,
  resolveWorkerConfig,
  workerHost,
} from "../src/lib/pipeline/worker-config.ts";
import { PIPELINE_STAGES } from "../src/lib/contracts.ts";
import { createHttpGateway } from "../src/server/http-gateway.ts";
import { checkWorkerHealth } from "../src/server/worker-health.ts";

function redactAll(text: string): string {
  const token = process.env.WORKER_TOKEN?.trim() ?? "";
  return redactSecrets(text, token === "" ? [] : [token]);
}

async function main(): Promise<number> {
  const resolved = resolveWorkerConfig({
    WORKER_GATEWAY: process.env.WORKER_GATEWAY,
    WORKER_URL: process.env.WORKER_URL,
    WORKER_TOKEN: process.env.WORKER_TOKEN,
    NODE_ENV: process.env.NODE_ENV,
  });

  if (!resolved.ok) {
    console.error(`config: ${resolved.problem.code}`);
    console.error(`config: ${redactAll(resolved.problem.message)}`);
    return 2;
  }
  if (resolved.config.mode !== "http") {
    console.error(
      `config: WORKER_GATEWAY is ${JSON.stringify(resolved.config.mode)}; ` +
        "this check needs the deployed worker (http).",
    );
    return 2;
  }

  const config = resolved.config;
  console.log(`gateway: http`);
  console.log(`endpoint: ${config.host}`);
  console.log(
    `token: ${config.token === undefined ? "none" : "present (not printed)"}`,
  );
  console.log("");

  const gateway = createHttpGateway({
    baseUrl: config.baseUrl,
    ...(config.token === undefined ? {} : { token: config.token }),
  });

  const report = await checkWorkerHealth(gateway, {
    secrets: config.token === undefined ? [] : [config.token],
    requireVolumeWarm: false,
  });

  console.log(`outcome: ${report.outcome}`);
  console.log(`message: ${redactAll(report.message)}`);
  if (report.status !== undefined) console.log(`status: ${report.status}`);

  if (report.health !== undefined) {
    const health = report.health;
    console.log("");
    console.log("health:");
    console.log(`  buildId:      ${health.buildId ?? "(missing)"}`);
    console.log(`  modelId:      ${health.modelId ?? "(missing)"}`);
    console.log(`  diskFreeMb:   ${health.diskFreeMb}`);
    console.log(`  volumeWarm:   ${String(health.volumeWarm ?? false)}`);
    console.log(`  ffmpeg:       ${health.ffmpeg}`);
    console.log(`  ffprobe:      ${health.ffprobe}`);
    console.log(`  ytdlp:        ${health.ytdlp}`);
    console.log(`  fonts:        ${health.fonts}`);
    console.log(`  asrLocal:     ${health.asrLocal}`);
    console.log(`  asrRemote:    ${health.asrRemote}`);
    console.log(`  ready:        ${String(health.ready ?? false)}`);
    console.log(`  source:       ${health.pipelineSource ?? "(missing)"}`);
    if (health.configProblems !== undefined) {
      console.log(
        `  config:       ${
          health.configProblems.length === 0
            ? "complete"
            : `missing ${health.configProblems.join(", ")}`
        }`,
      );
    }
    console.log("");
    console.log("pipeline stages:");
    for (const stage of PIPELINE_STAGES) {
      const value = health.pipeline?.[stage];
      console.log(
        `  ${stage.padEnd(13)} ${value === true ? "ready" : "NOT ready"}`,
      );
    }
    if (report.reasons.length > 0) {
      console.log("");
      console.log("reasons:");
      for (const reason of report.reasons)
        console.log(`  - ${redactAll(reason)}`);
    }
  }

  console.log("");
  console.log(
    "no GPU task was created and no Gemini request was made by this check",
  );

  if (report.outcome === "ok") return 0;
  if (
    report.outcome === "not-ready" ||
    report.outcome === "unauthenticated" ||
    report.outcome === "forbidden" ||
    report.outcome === "not-found"
  ) {
    return 1;
  }
  return 3;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      redactAll(error instanceof Error ? error.message : String(error)),
    );
    process.exit(3);
  },
);
