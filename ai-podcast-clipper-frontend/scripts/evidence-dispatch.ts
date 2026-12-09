/**
 * `npm run evidence:dispatch` — the only command that can start a paid GPU run.
 *
 * It is separate from `evidence:dry-run` on purpose, and the separation is
 * structural rather than a flag: `evidence-run.ts` no longer contains any
 * dispatch code path at all, so no environment change can turn a look into a
 * spend.
 *
 * The order here is the contract:
 *
 *   1. read the manifest (fixed scope, fixed price);
 *   2. configure the worker strictly, and refuse anything ambiguous;
 *   3. run the full read-only preflight — fixture, scope, media, worker, approval;
 *   4. prove the budget in exact arithmetic, with a fresh balance;
 *   5. check the durable run identity, so an interrupted run is resumed, never
 *      duplicated;
 *   6. print the plan and require `--execute --confirm dispatch:<chunkId>
 *      --accept-cost-usd:<exact>`;
 *   7. re-run the preflight immediately before the first write;
 *   8. dispatch once, then report the phase in words that cannot be misread.
 *
 * Exit codes (stable, so a script can branch):
 *   0 completed · 1 failed or refused after preflight · 2 configuration or
 *   arguments · 3 storage · 4 database · 5 approval · 6 budget · 7 worker ·
 *   8 duplicate execution · 9 confirmation missing.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { PrismaClient } from "@prisma/client";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";

import {
  EVIDENCE_ESTIMATED_COST_USD,
  EVIDENCE_ESTIMATED_RUNTIME_SEC,
  EVIDENCE_OPERATION,
  approvalExpiry,
  evaluateApproval,
  type ApprovalLike,
} from "../src/lib/pipeline/evidence-approval.ts";
import {
  evidenceEstimate,
  parseEvidenceManifest,
  type EvidenceManifest,
} from "../src/lib/pipeline/evidence-run.ts";
import {
  PHASE_LABELS,
  dispatchBudgetDeps,
  formatPlanSummary,
  parseDispatchConfirmation,
  planRecovery,
} from "../src/lib/pipeline/evidence-dispatch.ts";
import {
  assessBudget,
  parsePeriodAnchor,
} from "../src/lib/pipeline/billing.ts";
import { formatMoney, usd } from "../src/lib/pipeline/money.ts";
import { FIXTURE_DESTINATION_KEY } from "../src/lib/pipeline/fixture.ts";
import {
  redactSecrets,
  resolveWorkerConfig,
  workerHost,
} from "../src/lib/pipeline/worker-config.ts";
import { createHttpGateway } from "../src/server/http-gateway.ts";
import {
  preflightEvidence,
  runEvidenceOnce,
} from "../src/server/evidence-run.ts";
import type { EvidenceMediaProbe } from "../src/server/evidence-run.ts";
import {
  budgetInputFromEnv,
  formatBudgetReport,
  readCommittedSpend,
} from "../src/server/evidence-budget.ts";
import { workerEnvFromProcess } from "../src/lib/pipeline/worker-config.ts";

const EXIT = {
  completed: 0,
  failed: 1,
  config: 2,
  storage: 3,
  database: 4,
  approval: 5,
  budget: 6,
  worker: 7,
  duplicate: 8,
  confirmation: 9,
} as const;

const DEFAULT_MANIFEST = "../docs/evidence/first60.json";

function argValue(argv: readonly string[], name: string): string | null {
  const flag = argv.find(
    (arg) =>
      arg === `--${name}` ||
      arg.startsWith(`--${name}:`) ||
      arg.startsWith(`--${name}=`),
  );
  if (flag === undefined) return null;
  if (flag === `--${name}`) return "";
  return flag.replace(new RegExp(`^--${name}[:=]`), "");
}

function createMediaProbe(): EvidenceMediaProbe | null {
  const bucket = process.env.S3_BUCKET_NAME?.trim() ?? "";
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim() ?? "";
  if (bucket === "" || accessKeyId === "" || secretAccessKey === "")
    return null;
  const endpoint = process.env.S3_ENDPOINT?.trim() ?? "";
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
        if (status === 404 || name === "NotFound" || name === "NoSuchKey")
          return { exists: false };
        throw error;
      }
    },
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      "evidence:dispatch --execute --confirm:dispatch:<chunkId> --accept-cost-usd:<exact>",
    );
    console.log(
      "  Runs one paid evidence attempt. Preflight is re-run immediately before dispatch.",
    );
    console.log("  For a read-only look, use `npm run evidence:dry-run`.");
    return EXIT.completed;
  }

  const manifestPath = resolve(
    process.cwd(),
    argValue(argv, "manifest") ?? DEFAULT_MANIFEST,
  );
  let manifest: EvidenceManifest;
  try {
    manifest = parseEvidenceManifest(
      JSON.parse(await readFile(manifestPath, "utf8")),
    );
  } catch (error) {
    console.error(
      `manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
    return EXIT.config;
  }

  const estimate = evidenceEstimate(manifest.durationSec);
  const estimateUsd = estimate.usd.toFixed(6);

  // Printed unconditionally: even a refusal at the first gate should say exactly
  // what it refused to do.
  console.log("dispatch target");
  console.log(`  source      ${manifest.sourceId}`);
  console.log(`  section     ${manifest.sectionId}`);
  console.log(
    `  chunk       ${manifest.chunkId} (${manifest.startSec}-${manifest.endSec} s, attempt ${manifest.attempt})`,
  );
  console.log(`  estimate    ${formatMoney(usd(estimateUsd))} for ${estimate.gpuSeconds} GPU-seconds`);
  console.log(`  approval    ${manifest.approvalId}`);
  console.log("");

  const worker = resolveWorkerConfig(workerEnvFromProcess());
  if (!worker.ok) {
    console.error(`config: ${worker.problem.code}: ${worker.problem.message}`);
    return EXIT.config;
  }
  if (worker.config.mode !== "http") {
    console.error(
      `config: WORKER_GATEWAY is ${JSON.stringify(worker.config.mode)}; dispatch needs the real worker (http)`,
    );
    return EXIT.config;
  }
  const token = worker.config.token;

  const anchor = parsePeriodAnchor(process.env.MODAL_CREDIT_PERIOD_START, {
    requireMonthStart: true,
    now: Date.now(),
  });
  if (!anchor.ok) {
    console.error(`budget: ${anchor.problem.code}: ${anchor.problem.message}`);
    console.error("budget: solve this first with `npm run evidence:budget`");
    return EXIT.budget;
  }

  // The gate prices a dispatch from the workspace balance as well as the cap and
  // the reserve. Without this the preflight (and the gate itself) refused with
  // `dashboard-remaining-unset` even with a fresh balance in the environment, so
  // no run could ever reach the worker.
  const budgetEnv = dispatchBudgetDeps(process.env);
  if (!budgetEnv.ok) {
    console.error(`budget: ${budgetEnv.code}: ${budgetEnv.message}`);
    return EXIT.config;
  }
  const budgetDeps = budgetEnv.deps;
  if (budgetEnv.dashboardRemainingUsd === null) {
    console.error(
      "budget: MODAL_DASHBOARD_REMAINING_USD is unset; the protected reserve " +
        "cannot be enforced without the workspace balance. Read it from the " +
        "dashboard (O-01) and set it before dispatching.",
    );
    return EXIT.budget;
  }

  const db = new PrismaClient();
  const gateway = createHttpGateway({
    baseUrl: worker.config.baseUrl,
    ...(token === undefined ? {} : { token }),
  });
  const media = createMediaProbe();

  try {
    /* ---------------------------------------------------- durable identity */

    const chunkRow = await db.chunk.findUnique({
      where: { id: manifest.chunkId },
      select: { id: true, status: true, runId: true, attempts: true },
    });
    if (chunkRow === null) {
      console.error(`scope: chunk ${manifest.chunkId} does not exist`);
      return EXIT.database;
    }
    const recovery = planRecovery({
      chunkStatus: chunkRow.status,
      runId: chunkRow.runId,
      attempts: chunkRow.attempts,
    });
    if (recovery.action === "refuse") {
      console.error(`recovery: ${recovery.code}: ${recovery.reason}`);
      return recovery.code === "duplicate-execution"
        ? EXIT.duplicate
        : EXIT.failed;
    }
    if (recovery.action === "adopt") {
      console.error(`recovery: duplicate-execution: ${recovery.reason}`);
      console.error(
        "recovery: an interrupted run is resumed by the reconciliation command, not by a second dispatch",
      );
      return EXIT.duplicate;
    }

    /* ------------------------------------------------------------ preflight */

    const preflight = await preflightEvidence({
      db,
      gateway,
      manifest,
      ...(media === null ? {} : { media }),
      anchor: process.env.MODAL_CREDIT_PERIOD_START ?? null,
      ...budgetDeps,
      log: (line) => console.log(line),
    });
    if (!preflight.ok) {
      console.log("");
      console.log(PHASE_LABELS["preflight-failed"]);
      console.log(`result: ${preflight.result.code}`);
      console.log(`message: ${redactSecrets(preflight.result.message)}`);
      for (const reason of preflight.result.reasons ?? [])
        console.log(`  - ${reason}`);
      return preflight.result.code === "storage-unavailable"
        ? EXIT.storage
        : preflight.result.code === "approval-unavailable"
          ? EXIT.approval
          : preflight.result.code === "budget-refused"
            ? EXIT.budget
            : preflight.result.code === "database-unavailable"
              ? EXIT.database
              : EXIT.worker;
    }

    /* ---------------------------------------------------------------- budget */

    const spend = await readCommittedSpend(db, anchor.instant);
    const budget = assessBudget(
      budgetInputFromEnv(
        process.env,
        spend.committedUsd,
        estimateUsd,
        Date.now(),
      ),
    );
    if (!budget.ok) {
      console.log("");
      console.log(formatBudgetReport(budget));
      console.log("");
      console.log(PHASE_LABELS["preflight-failed"]);
      return EXIT.budget;
    }

    /* ------------------------------------------------------------------ plan */

    // The approval is re-evaluated against the *manifest's* identity, so the
    // row that authorizes this run cannot authorize a different one.
    const approvalRow = (await db.approval.findUnique({
      where: { id: preflight.approval.id },
      select: {
        id: true,
        sourceId: true,
        sectionId: true,
        kind: true,
        operation: true,
        estimatedCostUsd: true,
        estimatedRuntimeSec: true,
        approvedAt: true,
        approvedBy: true,
        consumedAt: true,
        note: true,
      },
    })) as unknown as ApprovalLike | null;

    const approvalVerdict = evaluateApproval({
      approval: approvalRow,
      expected: {
        sourceId: manifest.sourceId,
        sectionId: manifest.sectionId,
        operation: EVIDENCE_OPERATION,
        estimateUsd: estimateUsd,
        estimateRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
      },
      now: Date.now(),
    });
    if (!approvalVerdict.ok) {
      console.error(
        `approval: ${approvalVerdict.code}: ${approvalVerdict.message}`,
      );
      return EXIT.approval;
    }

    console.log("");
    console.log(
      formatPlanSummary({
        sourceId: manifest.sourceId,
        sectionId: manifest.sectionId,
        chunkId: manifest.chunkId,
        startSec: manifest.startSec,
        endSec: manifest.endSec,
        attempt: manifest.attempt,
        estimateUsd: formatMoney(usd(estimateUsd)),
        estimateGpuSeconds: estimate.gpuSeconds,
        approvalId: approvalVerdict.id,
        approvalCostUsd: formatMoney(approvalVerdict.estimatedCostUsd),
        approvalExpiresAt: new Date(approvalVerdict.expiresAt).toISOString(),
        periodStartIso: anchor.iso,
        ceilingUsd: formatMoney(budget.ceiling ?? usd("0")),
        headroomUsd: formatMoney(budget.headroom ?? usd("0")),
        workerHost: workerHost(worker.config.baseUrl),
        mediaKey: FIXTURE_DESTINATION_KEY,
        mediaBytes: null,
      }),
    );
    console.log("");

    const confirmation = parseDispatchConfirmation({
      argv,
      chunkId: manifest.chunkId,
      estimateUsd,
    });
    if (!confirmation.ok) {
      console.log(`confirmation: ${confirmation.code}`);
      console.log(`  ${confirmation.message}`);
      console.log("");
      console.log(
        `to dispatch: npm run evidence:dispatch -- --execute --confirm dispatch:${manifest.chunkId} --accept-cost-usd:${estimateUsd}`,
      );
      return EXIT.confirmation;
    }

    /* -------------------------------------------------------- re-preflight */

    // Immediately before the first write. The gap between the plan and here is
    // where a balance goes stale or an approval gets consumed; this closes it.
    const again = await preflightEvidence({
      db,
      gateway,
      manifest,
      ...(media === null ? {} : { media }),
      anchor: process.env.MODAL_CREDIT_PERIOD_START ?? null,
      ...budgetDeps,
    });
    if (!again.ok) {
      console.log(PHASE_LABELS["preflight-failed"]);
      console.log(`message: ${redactSecrets(again.result.message)}`);
      return EXIT[
        again.result.code === "storage-unavailable" ? "storage" : "approval"
      ];
    }

    /* ------------------------------------------------------------- dispatch */

    console.log(PHASE_LABELS["plan-ready"]);
    console.log("dispatching…");
    const result = await runEvidenceOnce({
      db,
      gateway,
      manifest,
      ...(media === null ? {} : { media }),
      anchor: process.env.MODAL_CREDIT_PERIOD_START ?? null,
      ...budgetDeps,
      log: (line) => console.log(line),
    });

    console.log("");
    console.log(`result: ${result.code}`);
    console.log(`message: ${redactSecrets(result.message)}`);
    if (result.report !== undefined) {
      console.log(`  outcome:   ${result.report.outcome}`);
      console.log(`  runId:     ${result.report.runId ?? "(none)"}`);
      console.log(`  polls:     ${result.report.polls}`);
      console.log(
        `  measured$: ${result.report.measuredUsd === undefined ? "(none)" : String(result.report.measuredUsd)}`,
      );
    }
    console.log(`audit recorded: ${String(result.auditWritten ?? false)}`);

    if (result.ok) {
      console.log("");
      console.log(PHASE_LABELS.completed);
      return EXIT.completed;
    }
    console.log("");
    console.log(PHASE_LABELS.failed);
    if (result.code === "worker-not-ready") return EXIT.worker;
    if (result.code === "budget-refused") return EXIT.budget;
    if (result.code === "scope-mismatch") return EXIT.failed;
    return EXIT.failed;
  } catch (error) {
    console.error(
      `failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
    );
    return EXIT.failed;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
    process.exit(EXIT.failed);
  },
);
