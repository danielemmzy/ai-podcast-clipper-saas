/**
 * The only entry point for a first-run GPU evidence attempt.
 *
 * Usage (from `ai-podcast-clipper-frontend/`):
 *
 *   node --env-file-if-exists=.env.local scripts/evidence-run.ts \
 *     --manifest ../docs/evidence/first60.json --dry-run
 *
 *   node --env-file-if-exists=.env.local scripts/evidence-run.ts \
 *     --manifest ../docs/evidence/first60.json --execute
 *
 * `--dry-run` is the default: it reads the fixture, calls `/v1/health` (free),
 * reads the approval and prints the plan. It never claims a chunk, never
 * consumes an approval and never calls `/v1/scan`.
 *
 * `--execute` adds the one write path: the shared workflow claims, gates,
 * dispatches, polls and records measured spend. It requires all of:
 *
 *   WORKER_GATEWAY=http       (explicit; no fake fallback)
 *   WORKER_URL=<modal endpoint>
 *   WORKER_TOKEN=<worker bearer token>
 *   MODAL_CREDIT_PERIOD_START=<O-01 anchor>
 *   an unconsumed Approval with operation `modal-evidence-run`, pinned by id
 *
 * This script never prints a secret. It never marks the pipeline ready.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PrismaClient } from "@prisma/client";

import { EVIDENCE_MAX_DURATION_SEC } from "../src/lib/pipeline/evidence-run.ts";
import { PIPELINE_STAGES } from "../src/lib/contracts.ts";
import { parseEvidenceManifest } from "../src/lib/pipeline/evidence-run.ts";
import {
  preflightEvidence,
  runEvidenceOnce,
} from "../src/server/evidence-run.ts";
import type { EvidenceRunResult } from "../src/server/evidence-run.ts";
import { createHttpGateway } from "../src/server/http-gateway.ts";
import type { EvidenceMediaProbe } from "../src/server/evidence-run.ts";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  resolveWorkerConfig,
  workerEnvFromProcess,
} from "../src/lib/pipeline/worker-config.ts";

const DEFAULT_MANIFEST = "../docs/evidence/first60.json";

interface Options {
  manifestPath: string;
  execute: boolean;
  /** Overrides MODAL_DASHBOARD_REMAINING_USD when supplied. */
  dashboardRemainingUsd?: number;
}

function usage(): string {
  return [
    "Evidence run (one GPU attempt, narrowly scoped).",
    "",
    "  --manifest <path>              manifest JSON (default: docs/evidence/first60.json)",
    "  --dashboard-remaining <usd>    verified Modal dashboard balance (or env)",
    "  --dry-run                      read-only preflight; the default",
    "  --execute                      actually claim, authorize and dispatch one chunk",
    "  --help                         this text",
    "",
    "Requirements for --execute: WORKER_GATEWAY=http, WORKER_URL, WORKER_TOKEN,",
    "MODAL_CREDIT_PERIOD_START, MODAL_DASHBOARD_REMAINING_USD, and an unconsumed",
    "modal-evidence-run approval. The $6 reserve is enforced automatically.",
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  let manifestPath = DEFAULT_MANIFEST;
  let execute = false;
  let dashboardRemainingUsd: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--manifest": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("--manifest requires a path");
        }
        manifestPath = value;
        index += 1;
        break;
      }
      case "--dashboard-remaining": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("--dashboard-remaining requires a dollar amount");
        }
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error("--dashboard-remaining must be a number >= 0");
        }
        dashboardRemainingUsd = parsed;
        index += 1;
        break;
      }
      case "--execute":
        execute = true;
        break;
      case "--dry-run":
        execute = false;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }

  return {
    manifestPath,
    execute,
    ...(dashboardRemainingUsd === undefined ? {} : { dashboardRemainingUsd }),
  };
}

function optionalCap(): number | undefined {
  const raw = process.env.MODAL_MONTHLY_CAP_USD;
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("MODAL_MONTHLY_CAP_USD must be a positive number");
  }
  return value;
}

function optionalNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a number >= 0`);
  }
  return value;
}

/**
 * HEAD-only media probe over the same B2 settings the worker uses.
 *
 * It never reads the body: the question is "does the key exist and is it
 * non-empty", which a HEAD answers without transferring the object.
 */
function createMediaProbe(): EvidenceMediaProbe | null {
  const bucket = process.env.S3_BUCKET_NAME?.trim() ?? "";
  const endpoint = process.env.S3_ENDPOINT?.trim() ?? "";
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim() ?? "";
  if (bucket === "" || accessKeyId === "" || secretAccessKey === "")
    return null;

  const client = new S3Client({
    region: process.env.AWS_REGION?.trim() ?? "us-east-1",
    ...(endpoint === "" ? {} : { endpoint }),
    credentials: { accessKeyId, secretAccessKey },
  });

  return {
    async head(key) {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          exists: true,
          ...(result.ContentLength === undefined
            ? {}
            : { sizeBytes: result.ContentLength }),
        };
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } })
          .$metadata?.httpStatusCode;
        const name = (error as { name?: string }).name;
        if (status === 404 || name === "NotFound" || name === "NoSuchKey") {
          return { exists: false };
        }
        throw error;
      }
    },
  };
}

function printHealth(result: EvidenceRunResult): void {
  const health = result.health;
  if (health === undefined) return;
  console.log("health (read-only):");
  console.log(`  buildId:       ${health.buildId ?? "(missing)"}`);
  console.log(`  modelId:       ${health.modelId ?? "(missing)"}`);
  console.log(`  ffmpeg:        ${health.ffmpeg}`);
  console.log(`  ffprobe:       ${health.ffprobe}`);
  console.log(`  diskFreeMb:    ${health.diskFreeMb}`);
  console.log(
    `  ready:         ${String(health.ready)} (not required for evidence)`,
  );
  console.log(
    `  asrRemote:     ${String(health.asrRemote)} (not required for evidence)`,
  );
  console.log(
    `  pipeline:      ${health.pipeline === undefined ? "(missing)" : JSON.stringify(health.pipeline)} (not required for evidence)`,
  );
  const blocked = PIPELINE_STAGES.filter(
    (stage) => health.pipeline?.[stage] !== true,
  );
  console.log(
    `  blockers:      ${blocked.length === 0 ? "(none)" : blocked.join(", ")} — recorded, not enforced: the evidence run is what proves them`,
  );
}

function printReport(result: EvidenceRunResult): void {
  console.log("");
  console.log(`result: ${result.code}`);
  console.log(`message: ${result.message}`);
  console.log(
    `estimate: $${result.estimateUsd} / ${result.estimateGpuSeconds} GPU-seconds`,
  );
  console.log(`approval: ${result.approvalId ?? "(none)"}`);
  if (result.budget !== undefined) {
    const budget = result.budget;
    console.log(
      `budget: measured $${budget.measuredUsd} + reserved $${budget.reservedUsd} ` +
        `= committed $${budget.monthToDateUsd} / dashboard $${budget.dashboardRemainingUsd} ` +
        `- reserve $${budget.protectedReserveUsd} = ceiling $${budget.effectiveCeilingUsd}; ` +
        `remaining $${budget.remainingUsd}`,
    );
  }
  printHealth(result);

  if (result.reasons !== undefined && result.reasons.length > 0) {
    console.log("reasons:");
    for (const reason of result.reasons) console.log(`  - ${reason}`);
  }

  if (result.report !== undefined) {
    console.log("workflow:");
    console.log(`  outcome:    ${result.report.outcome}`);
    console.log(`  runId:      ${result.report.runId ?? "(none)"}`);
    console.log(`  polls:      ${result.report.polls}`);
    console.log(`  adopted:    ${String(result.report.adopted ?? false)}`);
    console.log(
      `  measured$:  ${String(result.report.measuredUsd ?? "(none)")}`,
    );
    console.log(
      `  slowSteps:  ${result.report.slowSteps.join(", ") || "(none)"}`,
    );
    if (result.report.error !== undefined) {
      console.log(`  error:      ${result.report.error}`);
    }
  }

  if (result.auditWritten !== undefined) {
    console.log(`audit recorded: ${String(result.auditWritten)}`);
  }
  console.log("production ready: false (this is evidence only)");
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    return 2;
  }

  const manifestPath = resolve(process.cwd(), options.manifestPath);
  let manifest;
  try {
    const text = await readFile(manifestPath, "utf8");
    manifest = parseEvidenceManifest(JSON.parse(text));
  } catch (error) {
    console.error(
      `manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }

  console.log(`manifest: ${manifestPath}`);
  console.log(`operation: ${manifest.operation}`);
  console.log(
    `scope: ${manifest.sourceId}/${manifest.sectionId}/${manifest.chunkId} ` +
      `${manifest.startSec}-${manifest.endSec}s attempt ${manifest.attempt} (max ${EVIDENCE_MAX_DURATION_SEC}s)`,
  );

  let workerUrl: string;
  let workerToken: string;
  let capUsd: number | undefined;
  let dashboardRemainingUsd: number | undefined;
  let protectedReserveUsd: number | undefined;
  try {
    // The same validator the application uses, so the CLI cannot disagree with
    // the app about what a usable worker configuration is.
    const resolved = resolveWorkerConfig(workerEnvFromProcess());
    if (!resolved.ok) {
      throw new Error(
        `${resolved.problem.code}: ${resolved.problem.message} ` +
          "Refusing rather than guessing a worker or a credit period.",
      );
    }
    if (resolved.config.mode !== "http") {
      throw new Error(
        `WORKER_GATEWAY is ${JSON.stringify(resolved.config.mode)}; the evidence ` +
          "path requires the real worker (http). There is deliberately no fake fallback.",
      );
    }
    workerUrl = resolved.config.baseUrl;
    workerToken = resolved.config.token ?? "";
    capUsd = optionalCap();
    dashboardRemainingUsd =
      options.dashboardRemainingUsd ??
      optionalNumber("MODAL_DASHBOARD_REMAINING_USD");
    protectedReserveUsd = optionalNumber("MODAL_PROTECTED_RESERVE_USD");
  } catch (error) {
    console.error(
      `config: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }

  const anchor = process.env.MODAL_CREDIT_PERIOD_START?.trim() || null;
  if (anchor === null) {
    console.log(
      "warning: MODAL_CREDIT_PERIOD_START is unset; the ledger will refuse (O-01).",
    );
  } else {
    console.log(`credit period anchor: ${anchor}`);
  }
  if (dashboardRemainingUsd === undefined) {
    console.log(
      "warning: MODAL_DASHBOARD_REMAINING_USD is unset; the reserve cannot be " +
        "enforced and the budget preflight will refuse (O-01).",
    );
  } else {
    console.log(`dashboard remaining: $${dashboardRemainingUsd}`);
  }

  const budgetDeps = {
    anchor,
    ...(capUsd === undefined ? {} : { capUsd }),
    ...(dashboardRemainingUsd === undefined ? {} : { dashboardRemainingUsd }),
    ...(protectedReserveUsd === undefined ? {} : { protectedReserveUsd }),
  };

  const db = new PrismaClient();
  // Raw client: no readiness wrapper, so the evidence policy is the only gate.
  const gateway = createHttpGateway({ baseUrl: workerUrl, token: workerToken });

  // Optional by design: without storage settings the rest of the preflight still
  // runs, but the media object cannot be proven to exist before an approval is
  // consumed — so say so rather than pretending it was checked.
  const media = createMediaProbe();
  if (media === null) {
    console.log(
      "warning: S3_BUCKET_NAME or the storage keys are unset, so media access is not verified before dispatch.",
    );
  }

  try {
    if (!options.execute) {
      console.log("");
      console.log(
        "mode: DRY RUN — no claim, no approval consumption, no /v1/scan",
      );
      const preflight = await preflightEvidence({
        db,
        gateway,
        manifest,
        ...(media === null ? {} : { media }),
        ...budgetDeps,
        log: (line) => console.log(line),
      });
      if (!preflight.ok) {
        printReport(preflight.result);
        return 1;
      }

      console.log("");
      console.log("preflight: OK");
      console.log(
        `fixture: source=${preflight.source.status} duration=${String(preflight.source.durationSec)}s ` +
          `section=${preflight.section.index} chunk=${preflight.chunk.status} attempts=${preflight.chunk.attempts}`,
      );
      console.log(
        `approval: ${preflight.approval.id} covers $${preflight.approval.estimatedCostUsd} / ` +
          `${preflight.approval.estimatedRuntimeSec}s`,
      );
      console.log(
        `estimate: $${preflight.estimate.usd} / ${preflight.estimate.gpuSeconds} GPU-seconds`,
      );
      console.log(
        `budget: measured $${preflight.budget.measuredUsd} + reserved ` +
          `$${preflight.budget.reservedUsd} = committed ` +
          `$${preflight.budget.monthToDateUsd} / dashboard ` +
          `$${preflight.budget.dashboardRemainingUsd} - reserve ` +
          `$${preflight.budget.protectedReserveUsd} = ceiling ` +
          `$${preflight.budget.effectiveCeilingUsd}; remaining ` +
          `$${preflight.budget.remainingUsd}`,
      );
      console.log("NO DISPATCH OCCURRED.");
      return 0;
    }

    console.log("");
    console.log("mode: EXECUTE — one evidence attempt");
    const result = await runEvidenceOnce({
      db,
      gateway,
      manifest,
      ...(media === null ? {} : { media }),
      ...budgetDeps,
      log: (line) => console.log(line),
    });
    printReport(result);
    return result.ok ? 0 : 1;
  } finally {
    await db.$disconnect();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(
      `unexpected: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
