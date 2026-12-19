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
  | "confirmation-malformed"
  | "confirmation-wrong-target"
  | "confirmation-cost-not-accepted"
  | "confirmation-execute-not-requested";

export type ConfirmationResult =
  | { ok: true }
  | { ok: false; code: ConfirmationCode; message: string };

/**
 * Resolve every accepted spelling of the confirmation to its bare value.
 *
 * `--confirm dispatch:chunk-first60` (the form this command prints),
 * `--confirm=dispatch:chunk-first60` and `--confirm:dispatch:chunk-first60`
 * are one authorization written three ways, so they must not be read
 * differently. They were: the printed hint used the space-separated form and the
 * parser only understood the other two, so the exact command the tool told the
 * operator to run was refused as `confirmation-wrong-target` — before any claim,
 * but also without any way to follow the instructions.
 *
 * A `--confirm` with no value, or one whose value is another flag, is reported
 * as dangling rather than silently consuming the next argument.
 */
function collectConfirmations(argv: readonly string[]): {
  values: string[];
  dangling: boolean;
} {
  const values: string[] = [];
  let dangling = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--confirm") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        dangling = true;
        continue;
      }
      values.push(next);
      index += 1;
      continue;
    }
    if (arg.startsWith("--confirm=")) {
      values.push(arg.slice("--confirm=".length));
      continue;
    }
    if (arg.startsWith("--confirm:")) {
      values.push(arg.slice("--confirm:".length));
    }
  }
  return { values, dangling };
}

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
  const expectedValue = `${DISPATCH_CONFIRM_PREFIX}:${input.chunkId}`;
  if (!argv.includes("--execute")) {
    return {
      ok: false,
      code: "confirmation-execute-not-requested",
      message:
        "no --execute flag. This command only dispatches when asked to, " +
        `e.g. --execute --confirm ${expectedValue} ` +
        `--accept-cost-usd:${input.estimateUsd}`,
    };
  }

  const confirmations = collectConfirmations(argv);
  if (confirmations.dangling) {
    return {
      ok: false,
      code: "confirmation-malformed",
      message: `--confirm needs a value: --confirm ${expectedValue}`,
    };
  }
  if (confirmations.values.length === 0) {
    return {
      ok: false,
      code: "confirmation-missing",
      message: `--confirm is required: --confirm ${expectedValue}`,
    };
  }
  // Two confirmations are two targets until proven otherwise. Refusing an
  // ambiguous set is the only reading that cannot be talked into a dispatch.
  if (confirmations.values.length > 1) {
    return {
      ok: false,
      code: "confirmation-malformed",
      message:
        `--confirm was given ${confirmations.values.length} times (` +
        confirmations.values.map((value) => JSON.stringify(value)).join(", ") +
        `). Pass it once: --confirm ${expectedValue}`,
    };
  }

  const value = confirmations.values[0]!;
  if (value === "") {
    return {
      ok: false,
      code: "confirmation-malformed",
      message: `--confirm has no value: --confirm ${expectedValue}`,
    };
  }
  if (value !== expectedValue) {
    return {
      ok: false,
      code: "confirmation-wrong-target",
      message:
        `confirmation ${JSON.stringify(value)} does not name chunk ` +
        `${input.chunkId}. Expected ${expectedValue} ` +
        `(as \`--confirm ${expectedValue}\` or \`--confirm=${expectedValue}\`).`,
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

/* --------------------------------------------------------------- budget env */

/**
 * The environment the gate's inputs are read from.
 *
 * A plain string map, not a closed interface with three optional keys: the
 * caller passes `process.env`, and a weak optional-only type is refused at that
 * call site in TypeScript. `budgetInputFromEnv` in `evidence-budget.ts` makes
 * the same choice for the same reason.
 */
export type DispatchBudgetEnv = Readonly<Record<string, string | undefined>>;

/** Optional gate inputs. An absent field keeps the reviewed default. */
export interface DispatchBudgetDeps {
  capUsd?: number;
  dashboardRemainingUsd?: number;
  dashboardBalanceObservedAt?: string;
  projectCeilingUsd?: number;
  protectedReserveUsd?: number;
}

export type DispatchBudgetDepsResult =
  | { ok: true; deps: DispatchBudgetDeps; dashboardRemainingUsd: number | null }
  | { ok: false; code: "budget-env-invalid"; message: string };

/**
 * Read the gate's budget inputs from the environment.
 *
 * The gate refuses `dashboard-remaining-unset` when it is handed no balance, and
 * that refusal is correct: `evaluateModalDispatch` cannot enforce the protected
 * reserve without knowing the workspace has one to protect. The defect this
 * closes sat on the *other* side of that boundary — the dispatch command never
 * read `MODAL_DASHBOARD_REMAINING_USD`, so a correct gate refused every run
 * while the value sat in the environment unused. The balance is therefore
 * required here, at the composition point, and its absence is a configuration
 * refusal rather than a mystery budget failure.
 *
 * Values are passed through un-coerced (no clamping): `resolveCapUsd` and
 * `resolveReserveUsd` own the $24 / $6 limits and refuse rather than clamp.
 */
export function dispatchBudgetDeps(
  env: DispatchBudgetEnv,
): DispatchBudgetDepsResult {
  const parse = (name: string, raw: string | undefined): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `${name} must be a number >= 0, got ${JSON.stringify(raw)}`,
      );
    }
    return value;
  };

  let capUsd: number | undefined;
  let dashboardRemainingUsd: number | undefined;
  let projectCeilingUsd: number | undefined;
  let protectedReserveUsd: number | undefined;
  try {
    capUsd = parse("MODAL_MONTHLY_CAP_USD", env.MODAL_MONTHLY_CAP_USD);
    dashboardRemainingUsd = parse(
      "MODAL_DASHBOARD_REMAINING_USD",
      env.MODAL_DASHBOARD_REMAINING_USD,
    );
    projectCeilingUsd = parse(
      "MODAL_PROJECT_CEILING_USD",
      env.MODAL_PROJECT_CEILING_USD,
    );
    protectedReserveUsd = parse(
      "MODAL_PROTECTED_RESERVE_USD",
      env.MODAL_PROTECTED_RESERVE_USD,
    );
  } catch (error) {
    return {
      ok: false,
      code: "budget-env-invalid",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const observedAt = env.MODAL_DASHBOARD_BALANCE_OBSERVED_AT?.trim();

  return {
    ok: true,
    deps: {
      ...(capUsd === undefined ? {} : { capUsd }),
      ...(dashboardRemainingUsd === undefined ? {} : { dashboardRemainingUsd }),
      ...(observedAt === undefined || observedAt === ""
        ? {}
        : { dashboardBalanceObservedAt: observedAt }),
      ...(projectCeilingUsd === undefined ? {} : { projectCeilingUsd }),
      ...(protectedReserveUsd === undefined ? {} : { protectedReserveUsd }),
    },
    dashboardRemainingUsd: dashboardRemainingUsd ?? null,
  };
}
