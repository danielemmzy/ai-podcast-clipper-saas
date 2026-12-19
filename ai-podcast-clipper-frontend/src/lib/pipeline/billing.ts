/**
 * Billing-period and balance validation for the Modal spending gate.
 *
 * Three things can be true about a budget, and the operator needs to know which
 * one they are looking at:
 *
 *   1. the anchor is missing or ambiguous — the period cannot be resolved at all;
 *   2. the anchor is fine but the balance is stale — the ceiling is arithmetic
 *      over a number nobody re-read;
 *   3. both are fine but there is not enough room for this dispatch.
 *
 * `resolveCreditPeriod` in `modal-ledger.ts` already decides (3) and enforces the
 * cap/reserve/ceiling. This module adds the strict header of the chain — the part
 * that refuses an anchor simply because `new Date()` happened to parse it — and a
 * decimal preflight that reports *why* before the gate is reached.
 *
 * The anchor rule is deliberately narrow: `MODAL_CREDIT_PERIOD_START` must be an
 * explicit UTC instant (`…Z`), must not carry an offset, and must not be a bare
 * date. `2026-12-01` parsed by `new Date()` is midnight in the *local* zone — a
 * different instant on every machine — and `2026-12-01T00:00:00+02:00` is a
 * different instant again. A monthly plan also has to agree with itself: the
 * anchor must be the first instant of a month, because a period that starts on
 * the 7th is not the "December 1–31" the dashboard shows.
 */

import {
  addMoney,
  compareMoney,
  formatMoney,
  maxMoney,
  minMoney,
  subMoney,
  usd,
} from "./money.ts";
import type { Money } from "./money.ts";

export const DEFAULT_BALANCE_MAX_AGE_MS = 30 * 60 * 1_000;

/**
 * The project's own spending ceiling for the period.
 *
 * This used to be implicit: `min(cap, balance - reserve)` gave $22 only because
 * the dashboard happened to read $28. When the balance rose to $29.98 the same
 * formula silently raised the project ceiling to $23.98 — a policy change nobody
 * approved, produced by an arithmetic side effect. The ceiling is now an explicit
 * constant that a balance cannot raise; it can only be lowered, and never above
 * the $24 cap.
 */
export const PROJECT_CEILING_USD = "22";

/**
 * Resolve the effective project ceiling. The reviewed $22 policy ceiling is the
 * maximum; configuration may lower it, never raise it.
 */
export function resolveProjectCeilingUsd(configured?: number): number {
  if (configured === undefined) return Number(PROJECT_CEILING_USD);
  if (!Number.isFinite(configured) || configured <= 0) {
    throw new RangeError(
      `MODAL_PROJECT_CEILING_USD must be a positive number, got ${configured}`,
    );
  }
  if (configured > Number(PROJECT_CEILING_USD) + 1e-9) {
    throw new RangeError(
      `MODAL_PROJECT_CEILING_USD cannot exceed the $${PROJECT_CEILING_USD} project ceiling ` +
        `(got ${configured}).`,
    );
  }
  return configured;
}

export type AnchorCode =
  | "anchor-unset"
  | "anchor-not-utc"
  | "anchor-invalid"
  | "anchor-in-future"
  | "anchor-not-month-start";

export interface AnchorProblem {
  code: AnchorCode;
  message: string;
}

export type AnchorResult =
  | { ok: true; instant: Date; iso: string }
  | { ok: false; problem: AnchorProblem };

const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * Parse the credit-period anchor, refusing anything that is not an explicit,
 * unambiguous UTC instant.
 */
export function parsePeriodAnchor(
  value: string | undefined | null,
  options: { requireMonthStart?: boolean; now?: number } = {},
): AnchorResult {
  const text = (value ?? "").trim();
  if (text === "") {
    return {
      ok: false,
      problem: {
        code: "anchor-unset",
        message:
          "MODAL_CREDIT_PERIOD_START is unset. The billing period cannot be " +
          "resolved, so the ledger refuses rather than guessing the month.",
      },
    };
  }

  if (!text.endsWith("Z")) {
    return {
      ok: false,
      problem: {
        code: "anchor-not-utc",
        message:
          `MODAL_CREDIT_PERIOD_START (${text}) is not an explicit UTC instant. ` +
          "It must end in Z, e.g. 2026-12-01T00:00:00Z. A bare date or a local " +
          "time means a different instant on every machine.",
      },
    };
  }
  if (!UTC_INSTANT.test(text)) {
    return {
      ok: false,
      problem: {
        code: "anchor-not-utc",
        message:
          `MODAL_CREDIT_PERIOD_START (${text}) must be a full ISO-8601 UTC ` +
          "instant: YYYY-MM-DDTHH:mm:ssZ (milliseconds optional).",
      },
    };
  }

  const instant = new Date(text);
  if (Number.isNaN(instant.getTime())) {
    return {
      ok: false,
      problem: {
        code: "anchor-invalid",
        message: `MODAL_CREDIT_PERIOD_START (${text}) is not a real date.`,
      },
    };
  }
  if (instant.toISOString() !== instant.toISOString()) {
    // Defensive: toISOString always round-trips, but a future refactor that
    // accepts offsets must not silently change the instant being compared.
    return {
      ok: false,
      problem: {
        code: "anchor-invalid",
        message: "the anchor does not round-trip.",
      },
    };
  }

  const now = options.now ?? Date.now();
  if (instant.getTime() > now) {
    return {
      ok: false,
      problem: {
        code: "anchor-in-future",
        message:
          `MODAL_CREDIT_PERIOD_START (${text}) is in the future. Set it to the ` +
          "start of the current period, not the next renewal.",
      },
    };
  }

  if (options.requireMonthStart === true) {
    const isMonthStart =
      instant.getUTCDate() === 1 &&
      instant.getUTCHours() === 0 &&
      instant.getUTCMinutes() === 0 &&
      instant.getUTCSeconds() === 0 &&
      instant.getUTCMilliseconds() === 0;
    if (!isMonthStart) {
      return {
        ok: false,
        problem: {
          code: "anchor-not-month-start",
          message:
            `MODAL_CREDIT_PERIOD_START (${text}) is not the first instant of a ` +
            "UTC month. A monthly included-credit period starts at 00:00:00Z on " +
            "the 1st; anything else contradicts the dashboard period.",
        },
      };
    }
  }

  return { ok: true, instant, iso: instant.toISOString() };
}

export type BalanceCode = "balance-unset" | "balance-invalid" | "balance-stale";

export type BalanceResult =
  | { ok: true; remaining: Money; ageMs: number }
  | { ok: false; problem: { code: BalanceCode; message: string } };

/**
 * Read the operator-supplied balance and refuse a number nobody re-read.
 *
 * `observedAt` is when the operator looked at the dashboard. An unlabelled
 * balance is not usable for a spend decision: it could be an hour or a week old,
 * and the ceiling derived from it moves with every GPU second spent elsewhere.
 */
export function parseDashboardBalance(input: {
  remaining: string | number | undefined | null;
  observedAt?: string | number | Date | null;
  now?: number;
  maxAgeMs?: number;
}): BalanceResult {
  const raw = input.remaining;
  const text = typeof raw === "number" ? String(raw) : (raw ?? "").trim();
  if (text === "") {
    return {
      ok: false,
      problem: {
        code: "balance-unset",
        message:
          "MODAL_DASHBOARD_REMAINING_USD is unset. The workspace balance is the " +
          "outer bound on spending and cannot be inferred from the cap.",
      },
    };
  }

  let remaining: Money;
  try {
    remaining = usd(text);
  } catch (error) {
    return {
      ok: false,
      problem: {
        code: "balance-invalid",
        message: `MODAL_DASHBOARD_REMAINING_USD could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    };
  }
  if (compareMoney(remaining, { micros: 0 }) < 0) {
    return {
      ok: false,
      problem: {
        code: "balance-invalid",
        message: `MODAL_DASHBOARD_REMAINING_USD is negative (${formatMoney(remaining)}).`,
      },
    };
  }

  const now = input.now ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_BALANCE_MAX_AGE_MS;
  const observed = input.observedAt;
  if (observed === undefined || observed === null || observed === "") {
    return {
      ok: false,
      problem: {
        code: "balance-stale",
        message:
          "MODAL_DASHBOARD_BALANCE_OBSERVED_AT is unset, so the balance has no " +
          "age and could be arbitrarily old. Re-read the dashboard and record the instant.",
      },
    };
  }
  const observedMs =
    observed instanceof Date
      ? observed.getTime()
      : typeof observed === "number"
        ? observed
        : Date.parse(observed);
  if (Number.isNaN(observedMs)) {
    return {
      ok: false,
      problem: {
        code: "balance-stale",
        message:
          "MODAL_DASHBOARD_BALANCE_OBSERVED_AT is not a parseable instant.",
      },
    };
  }
  if (observedMs > now + 60_000) {
    return {
      ok: false,
      problem: {
        code: "balance-stale",
        message: "MODAL_DASHBOARD_BALANCE_OBSERVED_AT is in the future.",
      },
    };
  }
  const ageMs = now - observedMs;
  if (ageMs > maxAgeMs) {
    return {
      ok: false,
      problem: {
        code: "balance-stale",
        message:
          `the dashboard balance is ${Math.round(ageMs / 60_000)} minutes old; ` +
          `anything over ${Math.round(maxAgeMs / 60_000)} minutes must be re-read ` +
          "before spending.",
      },
    };
  }

  return { ok: true, remaining, ageMs };
}

export type BudgetCode =
  | AnchorCode
  | BalanceCode
  | "cap-invalid"
  | "reserve-invalid"
  | "project-ceiling-invalid"
  | "budget-insufficient"
  | "committed-invalid";

export interface BudgetReport {
  ok: boolean;
  codes: BudgetCode[];
  messages: string[];
  anchor: string | null;
  periodStartIso: string | null;
  periodEndIso: string | null;
  cap: Money | null;
  reserve: Money | null;
  projectCeiling: Money | null;
  dashboardRemaining: Money | null;
  balanceAgeMs: number | null;
  committed: Money | null;
  ceiling: Money | null;
  headroom: Money | null;
  estimate: Money;
}

export interface BudgetInput {
  anchor: string | undefined | null;
  dashboardRemaining: string | number | undefined | null;
  balanceObservedAt?: string | number | Date | null;
  /** Month-to-date project spend already recorded, as stored. */
  committed: string | number;
  estimate: string | number;
  capUsd?: number;
  reserveUsd?: number;
  /** Defaults to `PROJECT_CEILING_USD`; may be lowered, never raised past the cap. */
  projectCeilingUsd?: number;
  now?: number;
  balanceMaxAgeMs?: number;
}

/**
 * The whole budget decision, in exact arithmetic, with a reason per refusal.
 *
 * It is the diagnostic twin of the dispatch gate: the gate enforces (with an
 * advisory lock and the ledger), this explains. A dispatch re-runs both.
 */
export function assessBudget(input: BudgetInput): BudgetReport {
  const now = input.now ?? Date.now();
  const codes: BudgetCode[] = [];
  const messages: string[] = [];
  const estimate = usd(input.estimate);
  const push = (code: BudgetCode, message: string) => {
    codes.push(code);
    messages.push(message);
  };

  const anchor = parsePeriodAnchor(input.anchor, {
    requireMonthStart: true,
    now,
  });
  const balance = parseDashboardBalance({
    remaining: input.dashboardRemaining,
    observedAt: input.balanceObservedAt ?? null,
    now,
    ...(input.balanceMaxAgeMs === undefined
      ? {}
      : { maxAgeMs: input.balanceMaxAgeMs }),
  });

  let cap: Money | null = null;
  if (input.capUsd === undefined) {
    cap = usd("24.00");
  } else {
    try {
      const candidate = usd(input.capUsd);
      if (compareMoney(candidate, usd("24.00")) > 0) {
        push(
          "cap-invalid",
          `MODAL_MONTHLY_CAP_USD cannot exceed the $24 application cap.`,
        );
      } else if (compareMoney(candidate, { micros: 0 }) <= 0) {
        push("cap-invalid", "MODAL_MONTHLY_CAP_USD must be positive.");
      } else {
        cap = candidate;
      }
    } catch (error) {
      push(
        "cap-invalid",
        `MODAL_MONTHLY_CAP_USD could not be read: ${String(error)}`,
      );
    }
  }

  let reserve: Money | null = null;
  if (input.reserveUsd === undefined) {
    reserve = usd("6.00");
  } else {
    try {
      const candidate = usd(input.reserveUsd);
      if (compareMoney(candidate, usd("6.00")) < 0) {
        push(
          "reserve-invalid",
          "MODAL_PROTECTED_RESERVE_USD cannot be lowered below $6.",
        );
      } else {
        reserve = candidate;
      }
    } catch (error) {
      push(
        "reserve-invalid",
        `MODAL_PROTECTED_RESERVE_USD could not be read: ${String(error)}`,
      );
    }
  }

  let projectCeiling: Money | null = usd(PROJECT_CEILING_USD);
  if (input.projectCeilingUsd !== undefined) {
    try {
      const candidate = usd(input.projectCeilingUsd);
              if (compareMoney(candidate, { micros: 0 }) <= 0) {
          push(
            "project-ceiling-invalid",
            "MODAL_PROJECT_CEILING_USD must be positive.",
          );
          projectCeiling = null;
        } else if (
          compareMoney(candidate, usd(PROJECT_CEILING_USD)) > 0
        ) {
          push(
            "project-ceiling-invalid",
            `MODAL_PROJECT_CEILING_USD cannot exceed the $${PROJECT_CEILING_USD} project ceiling.`,
          );
          projectCeiling = null;
        } else {
        projectCeiling = candidate;
      }
    } catch (error) {
      push(
        "project-ceiling-invalid",
        `MODAL_PROJECT_CEILING_USD could not be read: ${String(error)}`,
      );
      projectCeiling = null;
    }
  }

  let committed: Money | null = null;
  try {
    committed = usd(input.committed);
    if (compareMoney(committed, { micros: 0 }) < 0) {
      push("committed-invalid", "recorded spend for the period is negative.");
      committed = null;
    }
  } catch (error) {
    push(
      "committed-invalid",
      `recorded spend could not be read: ${String(error)}`,
    );
  }

  if (!anchor.ok) {
    codes.push(anchor.problem.code);
    messages.push(anchor.problem.message);
  }
  if (!balance.ok) {
    codes.push(balance.problem.code);
    messages.push(balance.problem.message);
  }

  let ceiling: Money | null = null;
  let headroom: Money | null = null;
  // The ceiling is a property of the *resolved period*: reporting one while the
  // anchor is unresolved would suggest a budget that does not exist.
  if (
    anchor.ok &&
    cap !== null &&
    reserve !== null &&
    projectCeiling !== null &&
    balance.ok
  ) {
    ceiling = maxMoney(
      { micros: 0 },
      minMoney(
        minMoney(cap, projectCeiling),
        subMoney(balance.remaining, reserve),
      ),
    );
    if (committed !== null) {
      headroom = subMoney(ceiling, committed);
      if (compareMoney(headroom, estimate) < 0) {
        push(
          "budget-insufficient",
          `the dispatch needs ${formatMoney(estimate)} but only ${formatMoney(
            maxMoney(headroom, { micros: 0 }),
          )} of the ${formatMoney(ceiling)} ceiling is left after ${formatMoney(committed)} spent.`,
        );
      }
    }
  }

  const periodEndIso = anchor.ok
    ? new Date(
        Date.UTC(
          anchor.instant.getUTCFullYear(),
          anchor.instant.getUTCMonth() + 1,
          1,
        ),
      ).toISOString()
    : null;

  return {
    ok: codes.length === 0,
    codes,
    messages,
    anchor: anchor.ok ? anchor.iso : null,
    periodStartIso: anchor.ok ? anchor.iso : null,
    periodEndIso,
    cap,
    reserve,
    projectCeiling,
    dashboardRemaining: balance.ok ? balance.remaining : null,
    balanceAgeMs: balance.ok ? balance.ageMs : null,
    committed,
    ceiling,
    headroom,
    estimate,
  };
}

/** Reserved project spend that is already held but not yet measured. */
export function committedTotal(
  measured: string | number,
  reserved: string | number,
): Money {
  return addMoney(usd(measured), usd(reserved));
}
