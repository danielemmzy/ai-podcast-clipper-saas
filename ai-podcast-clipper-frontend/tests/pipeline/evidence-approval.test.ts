/**
 * The approval document: scope, expiry, consumption and duplication.
 *
 * An approval authorizes exactly one dispatch of exactly one operation on
 * exactly one section. Each test below is a way that could stop being true.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  APPROVAL_TTL_MS,
  EVIDENCE_APPROVAL_KIND,
  EVIDENCE_ESTIMATED_COST_USD,
  EVIDENCE_ESTIMATED_RUNTIME_SEC,
  EVIDENCE_OPERATION,
  approvalExpiry,
  evaluateApproval,
  planApprovalCreate,
  type ApprovalLike,
} from "../../src/lib/pipeline/evidence-approval.ts";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

const expected = {
  sourceId: "source-first60",
  sectionId: "section-first60",
  operation: EVIDENCE_OPERATION,
  estimateUsd: EVIDENCE_ESTIMATED_COST_USD,
  estimateRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
};

function approval(overrides: Partial<ApprovalLike> = {}): ApprovalLike {
  return {
    id: "approval-1",
    sourceId: "source-first60",
    sectionId: "section-first60",
    kind: EVIDENCE_APPROVAL_KIND,
    operation: EVIDENCE_OPERATION,
    estimatedCostUsd: EVIDENCE_ESTIMATED_COST_USD,
    estimatedRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
    approvedAt: new Date(NOW - 60_000),
    approvedBy: "operator",
    consumedAt: null,
    note: null,
    ...overrides,
  };
}

describe("evaluateApproval", () => {
  it("accepts the exact approved scope", () => {
    const verdict = evaluateApproval({
      approval: approval(),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok, true);
    if (!verdict.ok) return;
    assert.equal(verdict.id, "approval-1");
    assert.equal(verdict.expiresAt, NOW - 60_000 + APPROVAL_TTL_MS);
  });

  it("refuses a missing approval", () => {
    const verdict = evaluateApproval({ approval: null, expected, now: NOW });
    assert.equal(verdict.ok === false && verdict.code, "approval-missing");
  });

  it("refuses an unapproved row", () => {
    const verdict = evaluateApproval({
      approval: approval({ approvedAt: null }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-not-approved");
  });

  it("refuses a consumed approval", () => {
    const verdict = evaluateApproval({
      approval: approval({ consumedAt: new Date(NOW - 1_000) }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-consumed");
  });

  it("refuses an expired approval, and says when it expired", () => {
    const verdict = evaluateApproval({
      approval: approval({ approvedAt: new Date(NOW - APPROVAL_TTL_MS - 1) }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-expired");
    assert.match(verdict.ok === false ? verdict.message : "", /expired at/);
  });

  it("accepts a row one millisecond inside the window", () => {
    const verdict = evaluateApproval({
      approval: approval({ approvedAt: new Date(NOW - APPROVAL_TTL_MS) }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok, true);
  });

  it("refuses another source", () => {
    const verdict = evaluateApproval({
      approval: approval({ sourceId: "source-other" }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-wrong-source");
  });

  it("refuses another section", () => {
    const verdict = evaluateApproval({
      approval: approval({ sectionId: "section-other" }),
      expected,
      now: NOW,
    });
    assert.equal(
      verdict.ok === false && verdict.code,
      "approval-wrong-section",
    );
  });

  it("refuses a source-wide approval for a section-scoped run", () => {
    const verdict = evaluateApproval({
      approval: approval({ sectionId: null }),
      expected,
      now: NOW,
    });
    assert.equal(
      verdict.ok === false && verdict.code,
      "approval-wrong-section",
    );
    assert.match(verdict.ok === false ? verdict.message : "", /whole source/);
  });

  it("refuses another operation", () => {
    const verdict = evaluateApproval({
      approval: approval({ operation: "modal-render-run" }),
      expected,
      now: NOW,
    });
    assert.equal(
      verdict.ok === false && verdict.code,
      "approval-wrong-operation",
    );
  });

  it("refuses another kind", () => {
    const verdict = evaluateApproval({
      approval: approval({ kind: "GEMINI_SECTION" }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-wrong-kind");
  });

  it("refuses an approval that authorizes less than the estimate", () => {
    for (const cost of ["0.03", "0.0341"]) {
      const verdict = evaluateApproval({
        approval: approval({ estimatedCostUsd: cost }),
        expected,
        now: NOW,
      });
      assert.equal(
        verdict.ok === false && verdict.code,
        "approval-estimate-too-low",
        cost,
      );
    }
  });

  it("accepts an approval that authorizes more", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedCostUsd: "0.50" }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok, true);
  });

  it("refuses a runtime shortfall", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedRuntimeSec: 30 }),
      expected,
      now: NOW,
    });
    assert.equal(
      verdict.ok === false && verdict.code,
      "approval-runtime-too-low",
    );
  });

  it("refuses a corrupt estimate instead of treating it as free", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedCostUsd: "many" }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-corrupt");
  });

  it("refuses a zero runtime", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedRuntimeSec: 0 }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-corrupt");
  });

  it("computes expiry from approvedAt, never from now", () => {
    const approved = new Date(NOW - 3_600_000);
    assert.equal(
      approvalExpiry(approved),
      approved.getTime() + APPROVAL_TTL_MS,
    );
    assert.equal(approvalExpiry(null), null);
  });
});

describe("planApprovalCreate", () => {
  const base = {
    source: {
      id: "source-first60",
      userId: "owner",
      status: "READY",
      deletedAt: null,
    },
    section: {
      id: "section-first60",
      sourceId: "source-first60",
      startSec: 0,
      endSec: 60,
    },
    ownerId: "owner",
    existing: [] as ApprovalLike[],
    approvedBy: "operator",
    estimatedCostUsd: EVIDENCE_ESTIMATED_COST_USD,
    estimatedRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
    now: NOW,
  };

  it("builds the row with the reviewed scope and price", () => {
    const plan = planApprovalCreate(base);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.data.sourceId, "source-first60");
    assert.equal(plan.data.sectionId, "section-first60");
    assert.equal(plan.data.kind, "MODAL_SECTION");
    assert.equal(plan.data.operation, EVIDENCE_OPERATION);
    assert.equal(plan.data.estimatedCostUsd, "0.0342");
    assert.equal(plan.data.estimatedRuntimeSec, 63);
    assert.equal(plan.data.consumedAt, null);
    assert.equal(plan.data.approvedAt.getTime(), NOW);
    assert.equal(plan.data.approvedBy, "operator");
  });

  it("refuses a missing source", () => {
    assert.equal(
      planApprovalCreate({ ...base, source: null }).ok === false,
      true,
    );
  });

  it("refuses a deleted source", () => {
    const plan = planApprovalCreate({
      ...base,
      source: { ...base.source, deletedAt: NOW },
    });
    assert.equal(plan.ok === false && plan.code, "source-missing");
  });

  it("refuses a source owned by someone else", () => {
    const plan = planApprovalCreate({
      ...base,
      source: { ...base.source, userId: "stranger" },
    });
    assert.equal(plan.ok === false && plan.code, "source-missing");
    assert.match(plan.ok === false ? plan.message : "", /belongs to stranger/);
  });

  it("refuses a missing section", () => {
    assert.equal(
      planApprovalCreate({ ...base, section: null }).ok === false,
      true,
    );
  });

  it("refuses a section from another source", () => {
    const plan = planApprovalCreate({
      ...base,
      section: { ...base.section, sourceId: "source-other" },
    });
    assert.equal(plan.ok === false && plan.code, "section-wrong-source");
  });

  it("refuses without an approver", () => {
    const plan = planApprovalCreate({ ...base, approvedBy: "  " });
    assert.equal(plan.ok === false && plan.code, "missing-approver");
  });

  it("refuses a zero or unreadable estimate", () => {
    for (const cost of ["0", "0.0000", "free"]) {
      const plan = planApprovalCreate({ ...base, estimatedCostUsd: cost });
      assert.equal(plan.ok === false && plan.code, "invalid-estimate", cost);
    }
  });

  it("refuses a fractional runtime", () => {
    const plan = planApprovalCreate({ ...base, estimatedRuntimeSec: 63.5 });
    assert.equal(plan.ok === false && plan.code, "invalid-runtime");
  });

  it("refuses a duplicate live approval for the same operation and scope", () => {
    const plan = planApprovalCreate({ ...base, existing: [approval()] });
    assert.equal(plan.ok === false && plan.code, "duplicate-active-approval");
    assert.match(plan.ok === false ? plan.message : "", /approval-1/);
  });

  it("allows a new approval after the old one was consumed", () => {
    const plan = planApprovalCreate({
      ...base,
      existing: [approval({ consumedAt: new Date(NOW - 1_000) })],
    });
    assert.equal(plan.ok, true);
  });

  it("allows a new approval after the old one expired", () => {
    const plan = planApprovalCreate({
      ...base,
      existing: [approval({ approvedAt: new Date(NOW - APPROVAL_TTL_MS - 1) })],
    });
    assert.equal(plan.ok, true);
  });

  it("ignores approvals for another operation or scope", () => {
    const plan = planApprovalCreate({
      ...base,
      existing: [
        approval({ id: "other-op", operation: "modal-render-run" }),
        approval({ id: "other-section", sectionId: "section-other" }),
      ],
    });
    assert.equal(plan.ok, true);
  });
});

/**
 * `Approval.estimatedCostUsd` is `Decimal(10,4)`, so a row read from the database
 * arrives as a Decimal object — not a string, not a number. Parsing that with
 * `usd()` threw `value.trim is not a function`, and the valid O-06 row was
 * reported `approval-corrupt` on the real database while every unit test (which
 * used plain strings) passed. These tests pin all three representations of the
 * same amount, and keep the genuinely unreadable ones refused.
 */
describe("evaluateApproval with a database Decimal estimate", () => {
  /** The shape Prisma returns: `toNumber()`, `toString()`, and a valueOf that is not a number. */
  function decimalLike(text: string, numeric: number): unknown {
    return {
      toNumber: () => numeric,
      toString: () => text,
      valueOf: () => text,
      toJSON: () => text,
    };
  }

  it("accepts the Decimal object Prisma actually returns", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedCostUsd: decimalLike("0.0342", 0.0342) }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok, true);
    if (!verdict.ok) return;
    assert.equal(verdict.estimatedCostUsd.micros, 34_200);
  });

  it("reads string, number and Decimal as the same amount", () => {
    const representations: Array<[string, unknown]> = [
      ["string", "0.0342"],
      ["number", 0.0342],
      ["Decimal", decimalLike("0.0342", 0.0342)],
    ];
    for (const [label, cost] of representations) {
      const verdict = evaluateApproval({
        approval: approval({ estimatedCostUsd: cost }),
        expected,
        now: NOW,
      });
      assert.equal(verdict.ok, true, `${label} should be accepted`);
      if (!verdict.ok) continue;
      assert.equal(verdict.estimatedCostUsd.micros, 34_200, label);
    }
  });

  it("keeps the too-low comparison working through a Decimal", () => {
    const verdict = evaluateApproval({
      approval: approval({ estimatedCostUsd: decimalLike("0.03", 0.03) }),
      expected,
      now: NOW,
    });
    assert.equal(verdict.ok === false && verdict.code, "approval-estimate-too-low");
  });

  it("still refuses a missing estimate", () => {
    for (const cost of [null, undefined]) {
      const verdict = evaluateApproval({
        approval: approval({ estimatedCostUsd: cost }),
        expected,
        now: NOW,
      });
      assert.equal(
        verdict.ok === false && verdict.code,
        "approval-corrupt",
        String(cost),
      );
    }
  });

  it("still refuses an unreadable estimate", () => {
    for (const cost of [
      "many",
      "$0.0342",
      {},
      { toString: () => "many" },
      { toString: () => "" },
      true,
    ]) {
      const verdict = evaluateApproval({
        approval: approval({ estimatedCostUsd: cost }),
        expected,
        now: NOW,
      });
      assert.equal(
        verdict.ok === false && verdict.code,
        "approval-corrupt",
        JSON.stringify(cost),
      );
    }
  });

  it("a valid Decimal estimate cannot rescue an out-of-scope row", () => {
    const cases: Array<[string, Partial<ApprovalLike>]> = [
      ["wrong source", { sourceId: "source-other" }],
      ["wrong section", { sectionId: "section-other" }],
      ["whole-source scope", { sectionId: null }],
      ["wrong operation", { operation: "modal-render-run" }],
      ["wrong kind", { kind: "GEMINI_SECTION" }],
      ["already consumed", { consumedAt: new Date(NOW - 1_000) }],
      ["expired", { approvedAt: new Date(NOW - APPROVAL_TTL_MS - 1) }],
    ];
    for (const [label, overrides] of cases) {
      const verdict = evaluateApproval({
        approval: approval({
          ...overrides,
          estimatedCostUsd: decimalLike("0.0342", 0.0342),
        }),
        expected,
        now: NOW,
      });
      assert.equal(verdict.ok, false, label);
    }
  });
});
