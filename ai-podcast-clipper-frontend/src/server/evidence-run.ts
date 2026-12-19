/**
 * Orchestration for the one-time evidence run.
 *
 * This module is the only caller that passes `authorizationOperation:
 * EVIDENCE_OPERATION` into `runScanWorkflow`. It is imported by
 * `scripts/evidence-run.ts`, not by the Inngest functions, so normal dispatch
 * has no route to the evidence approval.
 *
 * It reads before it writes, and it refuses before it spends:
 *
 *   manifest -> fixture rows -> scope -> health -> approval -> workflow
 *
 * `preflightEvidence` performs every read-only check. The CLI exposes it as
 * `--dry-run` (the default); `--execute` additionally enters the workflow. The
 * workflow owns the claim, the gate, the dispatch, the ledger write and the
 * chunk commit. This module owns the evidence-specific preconditions and the
 * audit record that says "this was an evidence run, not production readiness".
 */

import type { PrismaClient } from "@prisma/client";

import type { Health } from "../lib/contracts.ts";
import {
  assessEvidenceReadiness,
  evidenceEstimate,
  validateEvidenceApproval,
  validateEvidenceScope,
} from "../lib/pipeline/evidence-run.ts";
import {
  EVIDENCE_OPERATION,
  evaluateModalDispatch,
  resolveCapUsd,
  resolveCreditPeriod,
  resolveReserveUsd,
  roundUsd4,
} from "../lib/pipeline/modal-ledger.ts";
import type {
  EvidenceApprovalSnapshot,
  EvidenceChunkSnapshot,
  EvidenceManifest,
  EvidenceSectionSnapshot,
  EvidenceSourceSnapshot,
} from "../lib/pipeline/evidence-run.ts";
import type { CostEstimate } from "../lib/pipeline/cost.ts";
import type {
  ScanWorkflowReport,
  StepRunner,
} from "../lib/pipeline/scan-run.ts";
import { runScanWorkflow } from "../lib/pipeline/scan-run.ts";
import { PROJECT_CEILING_USD } from "../lib/pipeline/billing.ts";
import { sourceOriginalKey } from "../lib/sources/upload.ts";
import { createPrismaChunkStore } from "./chunk-store.ts";
import type { WorkerGateway } from "./gateway.ts";
import { StoreUnavailableError } from "./modal-gate.ts";
import { createModalDispatchGate } from "./modal-gate.ts";
import {
  createPrismaBudgetLock,
  createPrismaConfirmationStore,
  createPrismaModalLedgerStore,
} from "./modal-store.ts";

export type EvidenceRunCode =
  | "completed"
  | "database-unavailable"
  | "scope-mismatch"
  | "storage-unavailable"
  | "worker-unreachable"
  | "worker-not-ready"
  | "approval-unavailable"
  | "budget-refused"
  | "not-dispatched"
  | "run-failed";

export interface EvidenceRunResult {
  ok: boolean;
  code: EvidenceRunCode;
  message: string;
  manifest: EvidenceManifest;
  estimateUsd: number;
  estimateGpuSeconds: number;
  approvalId?: string;
  health?: Health;
  budget?: EvidenceBudgetSnapshot;
  report?: ScanWorkflowReport;
  auditWritten?: boolean;
  reasons?: string[];
}

export interface EvidenceRunDeps {
  db: PrismaClient;
  /** A raw HTTP gateway. Do not pass the readiness-wrapped production client. */
  gateway: WorkerGateway;
  manifest: EvidenceManifest;
  /** Optional: proves the media object exists before anything can be consumed. */
  media?: EvidenceMediaProbe;
  /** MODAL_CREDIT_PERIOD_START. Absent means the gate refuses. */
  anchor?: string | null;
  /** Defaults to $24. Values above $24 throw. */
  capUsd?: number;
  /** The dashboard remaining balance (O-01). Absent means the reserve cannot be enforced. */
  dashboardRemainingUsd?: number;
  /** When the dashboard balance was observed. Missing/stale blocks dispatch. */
  dashboardBalanceObservedAt?: string | number | Date | null;
  /** Optional project ceiling; defaults to $22 and cannot be raised above it. */
  projectCeilingUsd?: number;
  /** Defaults to the protected $6; values below $6 throw. */
  protectedReserveUsd?: number;
  now?: () => number;
  /** Inject a fake for tests; the default sleeps for real. */
  step?: StepRunner;
  log?: (line: string) => void;
}

export interface EvidenceBudgetSnapshot {
  /** Measured project spend for the period. */
  measuredUsd: number;
  /** Outstanding estimate holds from in-flight dispatches. */
  reservedUsd: number;
  /** `measuredUsd + reservedUsd`; the value the gate evaluates. */
  monthToDateUsd: number;
  dashboardRemainingUsd: number;
  protectedReserveUsd: number;
  /** `min(cap, dashboardRemaining - reserve)` for the current period. */
  effectiveCeilingUsd: number;
  /** `min(cap - mtd, dashboardRemaining - reserve)`. */
  remainingUsd: number;
  estimateUsd: number;
}

export interface EvidencePreflightSuccess {
  ok: true;
  manifest: EvidenceManifest;
  estimate: CostEstimate;
  source: EvidenceSourceSnapshot;
  section: EvidenceSectionSnapshot;
  chunk: EvidenceChunkSnapshot;
  health: Health;
  approval: EvidenceApprovalSnapshot;
  budget: EvidenceBudgetSnapshot;
}

export type EvidencePreflight =
  | EvidencePreflightSuccess
  | { ok: false; result: EvidenceRunResult };

function dbCode(error: unknown): string | null {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

function describeDbFailure(error: unknown): string {
  if (error instanceof StoreUnavailableError) return error.message;
  const code = dbCode(error);
  if (code === "P2021" || code === "P2022") {
    return (
      `the database schema is missing a table or column (Prisma ${code}). ` +
      "Apply the reviewed Phase 0 migration before creating an approval or running evidence."
    );
  }
  return `the database could not be read${code === null ? "" : ` (${code})`}.`;
}

function parseDurationMs(duration: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(duration.trim());
  if (match === null) {
    throw new Error(`unsupported duration ${JSON.stringify(duration)}`);
  }
  const value = Number(match[1]);
  const unit = match[2];
  const factor =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : 3_600_000;
  return value * factor;
}

/** A real-clock step runner for the CLI; tests inject a fake instead. */
export function createImmediateStepRunner(): StepRunner {
  return {
    run: async <T>(_id: string, fn: () => Promise<T>): Promise<T> => fn(),
    sleep: async (_id: string, duration: string): Promise<void> => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, parseDurationMs(duration));
      });
    },
  };
}

function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function failure(
  manifest: EvidenceManifest,
  code: EvidenceRunCode,
  message: string,
  extra: Partial<EvidenceRunResult> = {},
): EvidenceRunResult {
  const estimate = evidenceEstimate(manifest.durationSec);
  return {
    ok: false,
    code,
    message,
    manifest,
    estimateUsd: estimate.usd,
    estimateGpuSeconds: estimate.gpuSeconds,
    ...extra,
  };
}

/**
 * Every read-only precondition, in one place. A failure here means no claim,
 * no approval consumption, no dispatch and no spend.
 */
export interface EvidenceMediaProbe {
  /** HEAD the media object. Never downloads it. */
  head(key: string): Promise<{ exists: boolean; sizeBytes?: number }>;
}

/**
 * Every read-only precondition, in one place. A failure here means no claim,
 * no approval consumption, no dispatch and no spend.
 *
 * Ordering: fixture, scope, media, worker, approval, budget. The media object is
 * proven to exist before the worker is even asked, so an empty or deleted key
 * cannot consume an approval and then fail on the GPU where the money is
 * already spent.
 */
export async function preflightEvidence(deps: {
  db: PrismaClient;
  gateway: WorkerGateway;
  manifest: EvidenceManifest;
  /** Optional: when supplied, the media object is proven readable before dispatch. */
  media?: EvidenceMediaProbe;
  anchor?: string | null;
  capUsd?: number;
  dashboardRemainingUsd?: number;
  protectedReserveUsd?: number;
  now?: () => number;
  log?: (line: string) => void;
}): Promise<EvidencePreflight> {
  const { db, gateway, manifest } = deps;
  const log = deps.log;
  const now = deps.now ?? Date.now;
  const estimate = evidenceEstimate(manifest.durationSec);

  log?.(
    `evidence: ${manifest.chunkId} ${manifest.startSec}-${manifest.endSec}s ` +
      `attempt ${manifest.attempt}, estimate $${estimate.usd} / ${estimate.gpuSeconds} GPU-s`,
  );

  /* ------------------------------------------------------------- fixture */

  let source: EvidenceSourceSnapshot;
  let section: EvidenceSectionSnapshot;
  let chunk: EvidenceChunkSnapshot;
  try {
    const sourceRow = await db.source.findUnique({
      where: { id: manifest.sourceId },
      select: {
        id: true,
        userId: true,
        kind: true,
        storageMode: true,
        status: true,
        durationSec: true,
      },
    });
    if (sourceRow === null) {
      return {
        ok: false,
        result: failure(
          manifest,
          "scope-mismatch",
          `source ${manifest.sourceId} does not exist`,
        ),
      };
    }
    const sectionRow = await db.section.findUnique({
      where: { id: manifest.sectionId },
      select: {
        id: true,
        sourceId: true,
        index: true,
        startSec: true,
        endSec: true,
      },
    });
    if (sectionRow === null) {
      return {
        ok: false,
        result: failure(
          manifest,
          "scope-mismatch",
          `section ${manifest.sectionId} does not exist`,
        ),
      };
    }
    const chunkRow = await db.chunk.findUnique({
      where: { id: manifest.chunkId },
      select: {
        id: true,
        sourceId: true,
        sectionId: true,
        index: true,
        startSec: true,
        endSec: true,
        status: true,
        attempts: true,
      },
    });
    if (chunkRow === null) {
      return {
        ok: false,
        result: failure(
          manifest,
          "scope-mismatch",
          `chunk ${manifest.chunkId} does not exist`,
        ),
      };
    }
    source = sourceRow;
    section = sectionRow;
    chunk = chunkRow;
  } catch (error) {
    return {
      ok: false,
      result: failure(
        manifest,
        "database-unavailable",
        describeDbFailure(error),
      ),
    };
  }

  const scope = validateEvidenceScope({ manifest, source, section, chunk });
  if (!scope.ok) {
    return {
      ok: false,
      result: failure(manifest, "scope-mismatch", scope.reasons.join("; "), {
        reasons: scope.reasons,
      }),
    };
  }

  /* --------------------------------------------------------------- media */

  // A persisted upload is read from the bucket by key. Checking it here is the
  // difference between "refuse now" and "consume the approval, start the GPU,
  // then discover the key is gone". URL sources are out of scope: their
  // availability is re-established by the fetch that the worker performs.
  if (deps.media !== undefined && source.storageMode === "PERSISTED_UPLOAD") {
    const key = sourceOriginalKey(manifest.sourceId);
    let head: { exists: boolean; sizeBytes?: number };
    try {
      head = await deps.media.head(key);
    } catch (error) {
      return {
        ok: false,
        result: failure(
          manifest,
          "storage-unavailable",
          `the media object could not be read: ${
            error instanceof Error ? error.name : "unknown error"
          }`,
        ),
      };
    }
    if (!head.exists) {
      return {
        ok: false,
        result: failure(
          manifest,
          "storage-unavailable",
          `the media object ${key} for source ${manifest.sourceId} does not exist`,
        ),
      };
    }
    if (head.sizeBytes !== undefined && head.sizeBytes <= 0) {
      return {
        ok: false,
        result: failure(
          manifest,
          "storage-unavailable",
          `the media object ${key} is empty`,
        ),
      };
    }
    log?.(
      `media: ${key} present` +
        (head.sizeBytes === undefined ? "" : ` (${head.sizeBytes} bytes)`),
    );
  }

  /* -------------------------------------------------------------- health */

  let health: Health;
  try {
    health = await gateway.health();
  } catch (error) {
    return {
      ok: false,
      result: failure(
        manifest,
        "worker-unreachable",
        `the worker health check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    };
  }

  const readiness = assessEvidenceReadiness(health);
  if (!readiness.ok) {
    return {
      ok: false,
      result: failure(
        manifest,
        "worker-not-ready",
        readiness.reasons.join("; "),
        { health, reasons: readiness.reasons },
      ),
    };
  }

  /* ------------------------------------------------------------ approval */

  const confirmations = createPrismaConfirmationStore(db);
  let approval: EvidenceApprovalSnapshot | null;
  try {
    approval = await confirmations.findUnconsumed({
      sourceId: manifest.sourceId,
      sectionId: manifest.sectionId,
      operation: EVIDENCE_OPERATION,
      approvalId: manifest.approvalId,
    });
  } catch (error) {
    return {
      ok: false,
      result: failure(
        manifest,
        "database-unavailable",
        describeDbFailure(error),
        {
          health,
        },
      ),
    };
  }

  const approvalVerdict = validateEvidenceApproval({
    manifest,
    approval,
    estimate,
  });
  if (!approvalVerdict.ok) {
    return {
      ok: false,
      result: failure(
        manifest,
        "approval-unavailable",
        approvalVerdict.reasons.join("; "),
        { health, reasons: approvalVerdict.reasons },
      ),
    };
  }

  /* --------------------------------------------------------------- budget */

  let budget: EvidenceBudgetSnapshot;
  try {
    const period = resolveCreditPeriod({
      now: now(),
      anchor: deps.anchor ?? null,
    });
    if (!period.ok) {
      return {
        ok: false,
        result: failure(manifest, "budget-refused", period.message, {
          health,
          reasons: [period.reason],
        }),
      };
    }

    const capUsd = resolveCapUsd(deps.capUsd);
    const protectedReserveUsd = resolveReserveUsd(deps.protectedReserveUsd);
    const ledger = createPrismaModalLedgerStore(db);
    const measuredUsd = await ledger.monthToDateUsd(period.periodStart);
    const reservedUsd =
      ledger.reservedUsd === undefined
        ? 0
        : await ledger.reservedUsd(period.periodStart);
    const monthToDateUsd = roundUsd4(measuredUsd + reservedUsd);

    const evaluation = evaluateModalDispatch({
      monthToDateUsd,
      estimateUsd: estimate.usd,
      capUsd,
      dashboardRemainingUsd: deps.dashboardRemainingUsd ?? null,
      protectedReserveUsd,
      // The pinned, unconsumed approval is the human's dashboard check. The
      // workflow's gate re-checks and consumes it atomically.
      dashboardConfirmed: true,
      period,
      approvalEstimateUsd: approval!.estimatedCostUsd,
    });

    budget = {
      measuredUsd,
      reservedUsd,
      monthToDateUsd,
      dashboardRemainingUsd: deps.dashboardRemainingUsd ?? Number.NaN,
      protectedReserveUsd: evaluation.protectedReserveUsd,
      effectiveCeilingUsd: evaluation.effectiveCeilingUsd,
      remainingUsd: evaluation.remainingUsd,
      estimateUsd: estimate.usd,
    };

    if (!evaluation.ok) {
      return {
        ok: false,
        result: failure(
          manifest,
          "budget-refused",
          `${evaluation.reason ?? "budget-refused"}: ${evaluation.message}`,
          { health, reasons: [evaluation.reason ?? "budget-refused"] },
        ),
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      result: failure(
        manifest,
        error instanceof StoreUnavailableError
          ? "database-unavailable"
          : "budget-refused",
        `budget could not be verified: ${message}`,
        { health },
      ),
    };
  }

  return {
    ok: true,
    manifest,
    estimate,
    source,
    section,
    chunk,
    health,
    // Safe: validateEvidenceApproval returns ok only when approval is non-null.
    approval: approval!,
    budget,
  };
}

/**
 * Run exactly one evidence attempt. Every refusal happens before a GPU call;
 * once the workflow is entered, the shared claim/gate/idempotency rules apply.
 */
export async function runEvidenceOnce(
  deps: EvidenceRunDeps,
): Promise<EvidenceRunResult> {
  const { db, gateway, manifest } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log;

  const preflight = await preflightEvidence({
    db,
    gateway,
    manifest,
    ...(deps.media === undefined ? {} : { media: deps.media }),
    anchor: deps.anchor ?? null,
    ...(deps.capUsd === undefined ? {} : { capUsd: deps.capUsd }),
    ...(deps.dashboardRemainingUsd === undefined
      ? {}
      : { dashboardRemainingUsd: deps.dashboardRemainingUsd }),
    ...(deps.protectedReserveUsd === undefined
      ? {}
      : { protectedReserveUsd: deps.protectedReserveUsd }),
    now,
    log,
  });
  if (!preflight.ok) return preflight.result;

  const { estimate, health, budget } = preflight;

  const confirmations = createPrismaConfirmationStore(db);
  const gate = createModalDispatchGate({
    ledger: createPrismaModalLedgerStore(db),
    confirmations,
    ...(deps.capUsd === undefined ? {} : { capUsd: deps.capUsd }),
    ...(deps.dashboardRemainingUsd === undefined
      ? {}
      : { dashboardRemainingUsd: deps.dashboardRemainingUsd }),
    dashboardBalanceObservedAt: deps.dashboardBalanceObservedAt ?? null,
    ...(deps.protectedReserveUsd === undefined
      ? {}
      : { protectedReserveUsd: deps.protectedReserveUsd }),
    // The reviewed project ceiling. It is passed explicitly so a higher dashboard
    // balance cannot raise what this project may spend.
    projectCeilingUsd: deps.projectCeilingUsd ?? Number(PROJECT_CEILING_USD),
    anchor: deps.anchor ?? null,
    withLock: createPrismaBudgetLock(db),
    now,
  });
  const store = createPrismaChunkStore(db);
  const step = deps.step ?? createImmediateStepRunner();

  const report = await runScanWorkflow({
    chunkId: manifest.chunkId,
    gateway,
    store,
    step,
    now,
    asr: "modal",
    approvalId: manifest.approvalId,
    authorizationOperation: EVIDENCE_OPERATION,
    authorizationApprovalId: manifest.approvalId,
    gate,
    estimate: { retries: 0 },
    preflight: async () => {
      const fresh = await gateway.health();
      const verdict = assessEvidenceReadiness(fresh);
      if (!verdict.ok) {
        throw new Error(`evidence readiness: ${verdict.reasons.join("; ")}`);
      }
    },
  });

  /* --------------------------------------------------------------- audit */

  let auditWritten = false;
  try {
    await db.auditEvent.create({
      data: {
        sourceId: manifest.sourceId,
        actor: "evidence-cli",
        action: "evidence-run",
        detail: toJson({
          mode: "evidence",
          operation: EVIDENCE_OPERATION,
          manifest,
          estimate: {
            usd: estimate.usd,
            gpuSeconds: estimate.gpuSeconds,
          },
          budget,
          outcome: report.outcome,
          runId: report.runId,
          measuredUsd: report.measuredUsd ?? null,
          error: report.error ?? null,
          // Explicit: this is not a production-readiness claim.
          productionReady: false,
        }) as never,
      },
    });
    auditWritten = true;
  } catch (error) {
    log?.(`evidence: audit write failed: ${describeDbFailure(error)}`);
  }

  const code: EvidenceRunCode =
    report.outcome === "completed"
      ? "completed"
      : report.outcome === "refused"
        ? "budget-refused"
        : report.outcome === "not-ready"
          ? "worker-not-ready"
          : report.outcome === "failed" ||
              report.outcome === "superseded" ||
              report.outcome === "skipped"
            ? "run-failed"
            : "not-dispatched";

  return {
    ok: report.outcome === "completed",
    code,
    message:
      report.outcome === "completed"
        ? `evidence run completed (${report.runId}); recorded as evidence, not production readiness`
        : `evidence run ended with ${report.outcome}${report.error === undefined ? "" : `: ${report.error}`}`,
    manifest,
    estimateUsd: estimate.usd,
    estimateGpuSeconds: estimate.gpuSeconds,
    approvalId: manifest.approvalId,
    health,
    budget,
    report,
    auditWritten,
  };
}
