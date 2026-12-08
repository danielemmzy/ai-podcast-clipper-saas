/**
 * Budget facts for the CLI diagnostics.
 *
 * The gate (`modal-gate.ts`) decides with an advisory lock and the ledger; this
 * reads the same three numbers so a diagnostic can explain them without
 * dispatching: what has been measured, what is currently held, and what the
 * operator last saw in the dashboard.
 *
 * It follows the existing provider split exactly — `modal` for measured spend,
 * `modal-reserved` for live holds — so a diagnostic cannot report a different
 * committed figure from the one the gate enforces.
 */

import type { PrismaClient } from "@prisma/client";

import {
  assessBudget,
  type BudgetInput,
  type BudgetReport,
} from "../lib/pipeline/billing.ts";
import { formatDecimal, formatMoney, usd } from "../lib/pipeline/money.ts";
import { MODAL_PROVIDER, MODAL_RESERVATION_PROVIDER } from "./modal-store.ts";

export interface CommittedSpend {
  /** Bare decimals in micro-dollars — what `usd()` accepts. Never `$`-prefixed. */
  measuredUsd: string;
  reservedUsd: string;
  committedUsd: string;
  periodStartIso: string;
  rows: number;
}

/**
 * Sum the ledger rows for one period.
 *
 * Missing rows are zero, not an error: an untouched period legitimately has no
 * ledger row, and a diagnostic should say "$0.00" rather than refuse.
 *
 * The three amounts are returned as **machine-readable** decimals, because
 * `committedUsd` is fed straight back into `budgetInputFromEnv` and then into
 * `usd()` by `assessBudget`. They used to be `formatMoney` output, so an empty
 * period produced `"$0"`, `usd()` refused it, and the gate reported
 * `committed-invalid` — a formatting choice becoming a spending-gate failure.
 * Display rendering lives in `formatCommittedSpend`; calculation never sees it.
 */
export async function readCommittedSpend(
  db: PrismaClient,
  periodStart: Date,
): Promise<CommittedSpend> {
  const rows = await db.quotaLedger.findMany({
    where: {
      provider: { in: [MODAL_PROVIDER, MODAL_RESERVATION_PROVIDER] },
      periodStart,
    },
    select: { provider: true, usdSpent: true },
  });

  let measured = 0;
  let reserved = 0;
  for (const row of rows) {
    const amount = usd(String(row.usdSpent)).micros;
    if (row.provider === MODAL_PROVIDER) measured += amount;
    else reserved += amount;
  }

  return {
    measuredUsd: formatDecimal({ micros: measured }),
    reservedUsd: formatDecimal({ micros: reserved }),
    committedUsd: formatDecimal({ micros: measured + reserved }),
    periodStartIso: periodStart.toISOString(),
    rows: rows.length,
  };
}

/**
 * Human-readable rendering of the ledger note. The only place a committed-spend
 * amount is allowed to acquire a currency symbol.
 */
export function formatCommittedSpend(spend: CommittedSpend): string {
  const measured = formatMoney(usd(spend.measuredUsd));
  const reserved = formatMoney(usd(spend.reservedUsd));
  return `${spend.rows} ledger row(s): measured ${measured}, reserved ${reserved}`;
}

/**
 * The environment keys the budget diagnostics read.
 *
 * A plain string map rather than a closed interface: `process.env` carries an
 * index signature, and a weak optional-only type would refuse it at the call
 * site for no good reason.
 */
export type BudgetEnv = Readonly<Record<string, string | undefined>>;

export function budgetInputFromEnv(
  env: BudgetEnv,
  committedUsd: string,
  estimateUsd: string,
  now: number,
): BudgetInput {
  const cap = env.MODAL_MONTHLY_CAP_USD?.trim();
  const reserve = env.MODAL_PROTECTED_RESERVE_USD?.trim();
  const projectCeiling = env.MODAL_PROJECT_CEILING_USD?.trim();
  return {
    anchor: env.MODAL_CREDIT_PERIOD_START ?? null,
    dashboardRemaining: env.MODAL_DASHBOARD_REMAINING_USD ?? null,
    balanceObservedAt: env.MODAL_DASHBOARD_BALANCE_OBSERVED_AT ?? null,
    committed: committedUsd,
    estimate: estimateUsd,
    ...(cap === undefined || cap === "" ? {} : { capUsd: Number(cap) }),
    ...(reserve === undefined || reserve === ""
      ? {}
      : { reserveUsd: Number(reserve) }),
    ...(projectCeiling === undefined || projectCeiling === ""
      ? {}
      : { projectCeilingUsd: Number(projectCeiling) }),
    now,
  };
}

const money = (value: { micros: number } | null): string =>
  value === null ? "(unknown)" : formatMoney(value);

/** Print a budget report with one line per fact and one per refusal. */
export function formatBudgetReport(report: BudgetReport): string {
  const lines = [
    `period start   ${report.periodStartIso ?? "(unresolved)"}`,
    `period end     ${report.periodEndIso ?? "(unresolved)"}`,
    `dashboard      ${money(report.dashboardRemaining)}${
      report.balanceAgeMs === null
        ? ""
        : ` (observed ${Math.round(report.balanceAgeMs / 60_000)} min ago)`
    }`,
    `project cap    ${money(report.cap)}`,
    `reserve        ${money(report.reserve)}`,
    `ceiling        ${money(report.ceiling)}`,
    `committed      ${money(report.committed)}`,
    `headroom       ${money(report.headroom)}`,
    `this dispatch  ${formatMoney(report.estimate)}`,
  ];
  if (!report.ok) {
    lines.push("", "refusals:");
    for (const message of report.messages) lines.push(`  - ${message}`);
  }
  return lines.join("\n");
}

export { assessBudget };
