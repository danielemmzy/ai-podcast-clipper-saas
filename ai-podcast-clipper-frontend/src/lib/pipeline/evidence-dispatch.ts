/**
 * Dispatch identity: the difference between "looked" and "spent".
 *
 * The dry-run and the dispatch read the same manifest and run the same preflight.
 * What separates them is this module: an explicit confirmation that names the
 * chunk, a plan the operator is shown *before* anything happens, a durable run
 * identity read back from the chunk row, and a phase vocabulary that never lets
 * a scroll of output be mistaken for a completed run.
 *
 * Nothing here performs I/O. The CLI supplies the facts; this decides.
 */

export const DISPATCH_CONFIRM_PREFIX = "dispatch";

export type ConfirmationCode =
  | "confirmation-missing"
  | "confirmation-wrong-target"
  | "confirmation-cost-not-accepted"
  | "confirmation-execute-not-requested";

export type ConfirmationResult =
  | { ok: true }
  | { ok: false; code: ConfirmationCode; message: string };

/**
 * Require `--execute --confirm dispatch:<chunkId> --accept-cost-usd:<exact>`.
 *
 * Three tokens, because a spend authorization that can be satisfied by one word
 * is not an authorization. The chunk id makes the confirmation specific to the
 * fixture; the exact cost makes it specific to the amount. Both are printed in
 * the plan block immediately above.
 */
export function parseDispatchConfirmation(input: {
  argv: readonly string[];
  chunkId: string;
  estimateUsd: string;
}): ConfirmationResult {
  const argv = input.argv.map((arg) => arg.trim());
  if (!argv.includes("--execute")) {
    return {
      ok: false,
      code: "confirmation-execute-not-requested",
      message:
        "no --execute flag. This command only dispatches when asked to, " +
        `e.g. --execute --confirm ${DISPATCH_CONFIRM_PREFIX}:${input.chunkId} ` +
        `--accept-cost-usd:${input.estimateUsd}`,
    };
  }

  const confirm = argv.find((arg) => arg.startsWith("--confirm"));
  if (confirm === undefined) {
    return {
      ok: false,
      code: "confirmation-missing",
      message: `--confirm is required: --confirm ${DISPATCH_CONFIRM_PREFIX}:${input.chunkId}`,
    };
  }
  const expectedConfirm = `--confirm=${DISPATCH_CONFIRM_PREFIX}:${input.chunkId}`;
  const normalised = confirm.replace(/^--confirm:/, "--confirm=");
  if (normalised !== expectedConfirm) {
    return {
      ok: false,
      code: "confirmation-wrong-target",
      message:
        `confirmation ${JSON.stringify(confirm)} does not name chunk ` +
        `${input.chunkId}. Expected ${expectedConfirm}.`,
    };
  }

  const cost = argv.find((arg) => arg.startsWith("--accept-cost-usd"));
  if (cost === undefined) {
    return {
      ok: false,
      code: "confirmation-cost-not-accepted",
      message: `--accept-cost-usd:${input.estimateUsd} is required to accept the price`,
    };
  }
  const accepted = cost.replace(/^--accept-cost-usd[:=]/, "");
  if (accepted !== input.estimateUsd) {
    return {
      ok: false,
      code: "confirmation-cost-not-accepted",
      message:
        `accepted cost ${JSON.stringify(accepted)} does not match the estimate ` +
        `${input.estimateUsd}`,
    };
  }

  return { ok: true };
}

export type DispatchPhase =
  | "preflight-failed"
  | "plan-ready"
  | "dispatch-accepted"
  | "processing"
  | "completed"
  | "failed";

/** Stable, greppable words. A run is never "probably done". */
export const PHASE_LABELS: Record<DispatchPhase, string> = {
  "preflight-failed":
    "PREFLIGHT FAILED — nothing was claimed and nothing was spent",
  "plan-ready": "PLAN READY — preflight passed; not dispatched yet",
  "dispatch-accepted":
    "DISPATCH ACCEPTED — the worker acknowledged the request",
  processing: "PROCESSING — the chunk is claimed and the worker is working",
  completed: "COMPLETED — the chunk committed with measured spend",
  failed: "FAILED — the run ended without committing",
};

export interface PlanSummaryInput {
  sourceId: string;
  sectionId: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  attempt: number;
  estimateUsd: string;
  estimateGpuSeconds: number;
  approvalId: string;
  approvalCostUsd: string;
  approvalExpiresAt: string;
  periodStartIso: string;
  ceilingUsd: string;
  headroomUsd: string;
  workerHost: string;
  mediaKey: string;
  mediaBytes: number | null;
}

/**
 * The block an operator reads before typing the confirmation.
 *
 * It states the price twice — estimate and authorized amount — because those are
 * the two numbers whose disagreement must stop a run.
 */
export function formatPlanSummary(input: PlanSummaryInput): string {
  const lines = [
    "dispatch plan",
    `  source        ${input.sourceId}`,
    `  section       ${input.sectionId}`,
    `  chunk         ${input.chunkId}  (${input.startSec}-${input.endSec} s, attempt ${input.attempt})`,
    `  media         ${input.mediaKey}${input.mediaBytes === null ? "" : ` (${input.mediaBytes} bytes)`}`,
    `  worker        ${input.workerHost}`,
    `  estimate      ${input.estimateUsd} for ${input.estimateGpuSeconds} GPU-seconds`,
    `  approval      ${input.approvalId} authorizes ${input.approvalCostUsd}, expires ${input.approvalExpiresAt}`,
    `  budget period ${input.periodStartIso}`,
    `  ceiling       ${input.ceilingUsd} of project spend; ${input.headroomUsd} left`,
  ];
  return lines.join("\n");
}

export type RecoveryAction =
  | { action: "fresh"; reason: string }
  | { action: "adopt"; runId: string; reason: string }
  | {
      action: "refuse";
      code: "duplicate-execution" | "chunk-terminal";
      reason: string;
    };

/**
 * What to do about a chunk that may already be in flight.
 *
 * `runId` is the durable identity: the workflow writes it before it dispatches,
 * so its presence means a run exists and re-dispatching would start a second
 * container against the same approval. Adopting the existing run is always safer
 * than starting a new one, and a terminal chunk is simply done.
 */
export function planRecovery(input: {
  chunkStatus: string;
  runId: string | null;
  attempts: number;
}): RecoveryAction {
  if (
    ["COMPLETED", "SKIPPED", "FAILED", "CANDIDATES"].includes(input.chunkStatus)
  ) {
    return {
      action: "refuse",
      code: "chunk-terminal",
      reason: `chunk is ${input.chunkStatus}; there is nothing left to dispatch`,
    };
  }
  if (input.runId !== null) {
    return {
      action: "adopt",
      runId: input.runId,
      reason: `chunk already has run ${input.runId}; resume it instead of starting a second`,
    };
  }
  if (input.attempts > 0) {
    return {
      action: "fresh",
      reason:
        `chunk has ${input.attempts} previous attempt(s) and no run id: the last ` +
        "attempt never reached the worker, so a new attempt does not double-spend",
    };
  }
  return { action: "fresh", reason: "chunk has never been dispatched" };
}
