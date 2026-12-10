/**
 * The O-06 approval: one row that authorizes exactly one paid dispatch.
 *
 * An approval is not a permission level or a setting; it is a document with a
 * scope, a price and an expiry. Everything here exists so that a row cannot
 * authorize a different source, a different section, a different operation, a
 * bigger estimate than it names, or a second run.
 *
 * Two decisions live here:
 *
 *   - `evaluateApproval` — may this row authorize *this* dispatch, now?
 *   - `planApprovalCreate` — may this row be created at all?
 *
 * Both are pure. The database and the CLI only carry the verdict out.
 *
 * Expiry is derived from `approvedAt` plus a fixed TTL rather than a new column:
 * the Approval model has no `expiresAt`, and adding one would be a production
 * migration for a value that is exactly `approvedAt + TTL`. The TTL is part of
 * the contract and is reported in every diagnostic.
 */

import { compareMoney, formatMoney, usd, usdFromDatabase } from "./money.ts";
import type { Money } from "./money.ts";

/** An approval older than this has to be re-issued. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000;

/** The only operation this module can authorize. */
export const EVIDENCE_OPERATION = "modal-evidence-run";

/** The only approval kind the worker dispatch accepts. */
export const EVIDENCE_APPROVAL_KIND = "MODAL_SECTION";

export const EVIDENCE_ESTIMATED_COST_USD = "0.0342";
export const EVIDENCE_ESTIMATED_RUNTIME_SEC = 63;

export interface ApprovalLike {
  id: string;
  sourceId: string;
  sectionId: string | null;
  kind: string;
  operation: string;
  estimatedCostUsd: unknown;
  estimatedRuntimeSec: number;
  approvedAt: Date | null;
  approvedBy: string | null;
  consumedAt: Date | null;
  note: string | null;
}

export interface ApprovalExpectation {
  sourceId: string;
  sectionId: string;
  operation: string;
  /** What this dispatch is estimated to cost. */
  estimateUsd: string | number;
  /** What it is estimated to take. */
  estimateRuntimeSec: number;
}

export type ApprovalCode =
  | "approval-missing"
  | "approval-not-approved"
  | "approval-consumed"
  | "approval-expired"
  | "approval-wrong-kind"
  | "approval-wrong-operation"
  | "approval-wrong-source"
  | "approval-wrong-section"
  | "approval-estimate-too-low"
  | "approval-runtime-too-low"
  | "approval-corrupt";

export type ApprovalVerdict =
  | {
      ok: true;
      id: string;
      estimatedCostUsd: Money;
      estimatedRuntimeSec: number;
      expiresAt: number;
      approvedBy: string | null;
    }
  | { ok: false; code: ApprovalCode; message: string };

/** When an approval stops being usable. Null when it was never approved. */
export function approvalExpiry(approvedAt: Date | null): number | null {
  return approvedAt === null ? null : approvedAt.getTime() + APPROVAL_TTL_MS;
}

/**
 * May this row authorize this dispatch, now?
 *
 * Every check names its own reason, because "approval-unavailable" tells an
 * operator nothing about whether to create a new row or fix the scope.
 */
export function evaluateApproval(input: {
  approval: ApprovalLike | null;
  expected: ApprovalExpectation;
  now: number;
}): ApprovalVerdict {
  const { approval, expected, now } = input;

  if (approval === null) {
    return {
      ok: false,
      code: "approval-missing",
      message:
        `no unconsumed approval for ${expected.operation} on ` +
        `${expected.sourceId}/${expected.sectionId}`,
    };
  }
  if (approval.approvedAt === null) {
    return {
      ok: false,
      code: "approval-not-approved",
      message: `approval ${approval.id} was never approved (approvedAt is null)`,
    };
  }
  if (approval.consumedAt !== null) {
    return {
      ok: false,
      code: "approval-consumed",
      message: `approval ${approval.id} was already consumed at ${approval.consumedAt.toISOString()}`,
    };
  }
  const expiresAt = approvalExpiry(approval.approvedAt);
  if (expiresAt !== null && now > expiresAt) {
    return {
      ok: false,
      code: "approval-expired",
      message:
        `approval ${approval.id} expired at ${new Date(expiresAt).toISOString()} ` +
        `(approved ${approval.approvedAt.toISOString()}, TTL ${APPROVAL_TTL_MS / 3_600_000} h)`,
    };
  }
  if (approval.kind !== EVIDENCE_APPROVAL_KIND) {
    return {
      ok: false,
      code: "approval-wrong-kind",
      message: `approval ${approval.id} has kind ${approval.kind}, expected ${EVIDENCE_APPROVAL_KIND}`,
    };
  }
  if (approval.operation !== expected.operation) {
    return {
      ok: false,
      code: "approval-wrong-operation",
      message:
        `approval ${approval.id} authorizes ${JSON.stringify(approval.operation)}, ` +
        `not ${JSON.stringify(expected.operation)}`,
    };
  }
  if (approval.sourceId !== expected.sourceId) {
    return {
      ok: false,
      code: "approval-wrong-source",
      message: `approval ${approval.id} is scoped to source ${approval.sourceId}`,
    };
  }
  // A source-wide approval (`null`) must not authorize a section-scoped run.
  if (approval.sectionId !== expected.sectionId) {
    return {
      ok: false,
      code: "approval-wrong-section",
      message:
        `approval ${approval.id} is scoped to section ` +
        `${approval.sectionId ?? "(whole source)"}, not ${expected.sectionId}`,
    };
  }

  // `Approval.estimatedCostUsd` is `Decimal(10,4)`, so a row read from Prisma
  // carries a Decimal object — neither a string nor a number. Parsing it with
  // `usd()` threw "value.trim is not a function" and every real approval was
  // reported `approval-corrupt` while the row itself was perfectly valid; a
  // cast to `string | number` was enough to hide it from the compiler.
  // `usdFromDatabase` exists for this shape and is what the other readers use.
  let cost: Money;
  try {
    cost = usdFromDatabase(approval.estimatedCostUsd);
  } catch (error) {
    return {
      ok: false,
      code: "approval-corrupt",
      message: `approval ${approval.id} has an unreadable estimate: ${String(error)}`,
    };
  }
  if (
    !Number.isFinite(approval.estimatedRuntimeSec) ||
    approval.estimatedRuntimeSec <= 0
  ) {
    return {
      ok: false,
      code: "approval-corrupt",
      message: `approval ${approval.id} has an unusable runtime estimate`,
    };
  }
  if (compareMoney(cost, usd(expected.estimateUsd)) < 0) {
    return {
      ok: false,
      code: "approval-estimate-too-low",
      message:
        `approval ${approval.id} authorizes ${formatMoney(cost)}, which is less ` +
        `than this dispatch's estimate of ${formatMoney(usd(expected.estimateUsd))}`,
    };
  }
  if (approval.estimatedRuntimeSec < expected.estimateRuntimeSec) {
    return {
      ok: false,
      code: "approval-runtime-too-low",
      message:
        `approval ${approval.id} authorizes ${approval.estimatedRuntimeSec} s, ` +
        `less than the ${expected.estimateRuntimeSec} s estimate`,
    };
  }

  return {
    ok: true,
    id: approval.id,
    estimatedCostUsd: cost,
    estimatedRuntimeSec: approval.estimatedRuntimeSec,
    expiresAt: expiresAt ?? now,
    approvedBy: approval.approvedBy,
  };
}

export type CreateCode =
  | "source-missing"
  | "section-missing"
  | "section-wrong-source"
  | "duplicate-active-approval"
  | "invalid-estimate"
  | "invalid-runtime"
  | "missing-approver";

export interface CreatePlanInput {
  source: {
    id: string;
    userId: string;
    status: string;
    deletedAt: number | null;
  } | null;
  section: {
    id: string;
    sourceId: string;
    startSec: number;
    endSec: number;
  } | null;
  ownerId: string;
  /** Existing approvals for the same operation and scope. */
  existing: readonly ApprovalLike[];
  approvedBy: string;
  estimatedCostUsd: string;
  estimatedRuntimeSec: number;
  now: number;
}

export type CreatePlan =
  | {
      ok: true;
      data: {
        sourceId: string;
        sectionId: string;
        kind: typeof EVIDENCE_APPROVAL_KIND;
        operation: typeof EVIDENCE_OPERATION;
        estimatedCostUsd: string;
        estimatedRuntimeSec: number;
        approvedAt: Date;
        approvedBy: string;
        consumedAt: null;
        note: string;
      };
    }
  | { ok: false; code: CreateCode; message: string };

/**
 * Would creating this approval be safe and non-duplicative?
 *
 * A live approval for the same operation and scope blocks a second one: two
 * rows would mean two authorized runs, and the operator only ever intends one.
 * A consumed or expired row is history and does not block a fresh one.
 */
export function planApprovalCreate(input: CreatePlanInput): CreatePlan {
  if (input.source === null) {
    return {
      ok: false,
      code: "source-missing",
      message: "the source does not exist",
    };
  }
  if (input.source.deletedAt !== null) {
    return {
      ok: false,
      code: "source-missing",
      message: "the source is marked deleted",
    };
  }
  if (input.source.userId !== input.ownerId) {
    return {
      ok: false,
      code: "source-missing",
      message: `the source belongs to ${input.source.userId}, not ${input.ownerId}`,
    };
  }
  if (input.section === null) {
    return {
      ok: false,
      code: "section-missing",
      message: "the section does not exist",
    };
  }
  if (input.section.sourceId !== input.source.id) {
    return {
      ok: false,
      code: "section-wrong-source",
      message: `section ${input.section.id} belongs to ${input.section.sourceId}`,
    };
  }
  if (input.approvedBy.trim() === "") {
    return {
      ok: false,
      code: "missing-approver",
      message: "approvedBy must name the operator who is approving the spend",
    };
  }

  let cost: Money;
  try {
    cost = usd(input.estimatedCostUsd);
  } catch (error) {
    return {
      ok: false,
      code: "invalid-estimate",
      message: `estimatedCostUsd could not be read: ${String(error)}`,
    };
  }
  if (compareMoney(cost, { micros: 0 }) <= 0) {
    return {
      ok: false,
      code: "invalid-estimate",
      message: "estimatedCostUsd must be positive",
    };
  }
  if (
    !Number.isInteger(input.estimatedRuntimeSec) ||
    input.estimatedRuntimeSec <= 0
  ) {
    return {
      ok: false,
      code: "invalid-runtime",
      message: "estimatedRuntimeSec must be a positive whole number of seconds",
    };
  }

  for (const existing of input.existing) {
    const verdict = evaluateApproval({
      approval: existing,
      expected: {
        sourceId: input.source.id,
        sectionId: input.section.id,
        operation: EVIDENCE_OPERATION,
        estimateUsd: input.estimatedCostUsd,
        estimateRuntimeSec: input.estimatedRuntimeSec,
      },
      now: input.now,
    });
    // A row that would still authorize this run today is a duplicate, whatever
    // else is wrong with it (a low estimate is a different problem, but a second
    // authorization is not the fix for it).
    const live =
      existing.consumedAt === null &&
      existing.approvedAt !== null &&
      (approvalExpiry(existing.approvedAt) ?? 0) >= input.now &&
      existing.sourceId === input.source.id &&
      existing.sectionId === input.section.id &&
      existing.operation === EVIDENCE_OPERATION;
    if (live || verdict.ok) {
      return {
        ok: false,
        code: "duplicate-active-approval",
        message:
          `approval ${existing.id} is already active for this operation and scope ` +
          `(expires ${new Date(approvalExpiry(existing.approvedAt) ?? input.now).toISOString()}). ` +
          "Consume or wait it out instead of issuing a second one.",
      };
    }
  }

  return {
    ok: true,
    data: {
      sourceId: input.source.id,
      sectionId: input.section.id,
      kind: EVIDENCE_APPROVAL_KIND,
      operation: EVIDENCE_OPERATION,
      // Stored at the database's four decimal places, exactly.
      estimatedCostUsd: input.estimatedCostUsd,
      estimatedRuntimeSec: input.estimatedRuntimeSec,
      approvedAt: new Date(input.now),
      approvedBy: input.approvedBy,
      consumedAt: null,
      note: `O-06 first controlled 60s evidence run, ${input.section.id} ${input.section.startSec}-${input.section.endSec}s`,
    },
  };
}
