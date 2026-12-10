/**
 * The operator's usage view: the same numbers the dispatch gate enforces.
 *
 * A spending control nobody can see is a control nobody trusts. This module
 * composes the figures the gate uses — the billing period, the $24 cap, the $6
 * reserve, the $22 effective ceiling, month-to-date committed spend and the
 * operator-reported dashboard balance — into one snapshot, and it refuses to
 * invent any of them:
 *
 *  - an unset or unusable anchor is a paused ledger with the reason, not
 *    "this month";
 *  - the dashboard balance is a point-in-time operator claim, so its age is
 *    part of the answer and a stale one is flagged;
 *  - headroom never goes negative, and being over the ceiling is its own flag.
 *
 * Pure: the page passes the values in. Money is integer micro-dollars
 * throughout, so no figure here is the result of float arithmetic.
 */

import { formatDecimal, maxMoney, subMoney, usd } from "./money.ts";
import type { Money } from "./money.ts";
import { PROJECT_CEILING_USD } from "./billing.ts";
import {
  effectiveProjectCeilingUsd,
  resolveCapUsd,
  resolveCreditPeriod,
  resolveReserveUsd,
} from "./modal-ledger.ts";

/** A dashboard balance older than this cannot gate a dispatch. */
export const BALANCE_MAX_AGE_MS = 30 * 60 * 1_000;

export interface UsageSourceRow {
  sourceId: string;
  title: string | null;
  status: string;
  spentUsd: string;
}

/**
 * Display a money value with at least two decimals and no trailing zeros.
 *
 * `formatMoney` prints "$1.5"; a cost column that alternates between one and
 * four decimals is hard to scan, and "$24" beside "$0.0039" reads as different
 * units. The stored value stays exact; this is presentation only.
 */
function moneyLabel(money: Money): string {
  const [whole = "0", fraction = ""] = formatDecimal(money).split(".");
  const trimmed = fraction.replace(/0+$/, "");
  const padded = trimmed.length < 2 ? trimmed.padEnd(2, "0") : trimmed;
  return `$${whole}.${padded}`;
}

export interface UsageSnapshot {
  /** Null while the ledger is paused, because "this period" is unknown. */
  periodStartIso: string | null;
  periodEndIso: string | null;
  periodLabel: string | null;
  paused: { reason: string; message: string } | null;
  capUsd: string;
  reserveUsd: string;
  /** `min(cap, dashboard − reserve)`; the wall the gate actually enforces. */
  ceilingUsd: string;
  committedUsd: string;
  headroomUsd: string;
  overCeiling: boolean;
  dashboardRemainingUsd: string | null;
  balanceAgeMinutes: number | null;
  /** True when the balance is old enough that a dispatch would be refused. */
  balanceStale: boolean;
  /** Formats for display only. */
  display: {
    cap: string;
    reserve: string;
    ceiling: string;
    committed: string;
    headroom: string;
    dashboardRemaining: string | null;
  };
}

const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * The next monthly anniversary of `start`, clamped to the target month's last
 * day — the same rule the ledger uses, so the displayed period cannot end on a
 * date the ledger does not agree with.
 */
function nextMonthlyAnniversary(start: Date): Date {
  const day = start.getUTCDate();
  const shifted = new Date(start.getTime());
  shifted.setUTCDate(1);
  shifted.setUTCMonth(shifted.getUTCMonth() + 1);
  const lastDay = new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0),
  ).getUTCDate();
  shifted.setUTCDate(Math.min(day, lastDay));
  return shifted;
}

function periodLabel(fromIso: string, toIso: string): string {
  return `${DAY_FORMAT.format(new Date(fromIso))} – ${DAY_FORMAT.format(new Date(toIso))}`;
}

export interface UsageInput {
  now: number;
  anchor: string | null | undefined;
  capUsd?: number;
  reserveUsd?: number;
  projectCeilingUsd?: number;
  /** `MODAL_DASHBOARD_REMAINING_USD`, the operator-reported balance. */
  dashboardRemainingUsd: string | number | null | undefined;
  /** `MODAL_DASHBOARD_BALANCE_OBSERVED_AT`. */
  balanceObservedAt: string | number | Date | null | undefined;
  /** Month-to-date measured plus reserved, as a bare decimal. */
  committedUsd: string | number;
}

function toMoney(value: string | number | null | undefined): Money | null {
  if (value === null || value === undefined) return null;
  try {
    return usd(value);
  } catch {
    return null;
  }
}

export function buildUsageSnapshot(input: UsageInput): UsageSnapshot {
  const cap = usd(resolveCapUsd(input.capUsd));
  const reserve = usd(resolveReserveUsd(input.reserveUsd));
  const committed = toMoney(input.committedUsd) ?? usd(0);
  const dashboard = toMoney(input.dashboardRemainingUsd);

  const period = resolveCreditPeriod({
    now: input.now,
    anchor: input.anchor ?? null,
  });

  // The ceiling is the wall the gate enforces: min(cap, balance − reserve), and
  // an explicit project ceiling can only lower it.
  // The project ceiling is `min(cap, balance − reserve)` bounded by the
  // explicit $22 policy constant, which can be lowered but not raised.
  const projectCeilingMicros =
    toMoney(input.projectCeilingUsd ?? PROJECT_CEILING_USD)?.micros ??
    cap.micros;
  const wallMicros =
    dashboard === null
      ? cap.micros
      : effectiveProjectCeilingUsd({
          capUsd: cap.micros / 1_000_000,
          dashboardRemainingUsd: dashboard.micros / 1_000_000,
          protectedReserveUsd: reserve.micros / 1_000_000,
        }) * 1_000_000;
  const ceilingMicros = Math.min(wallMicros, projectCeilingMicros);
  const ceiling: Money = { micros: Math.round(ceilingMicros) };
  const headroom = maxMoney({ micros: 0 }, subMoney(ceiling, committed));

  let balanceAgeMinutes: number | null = null;
  if (input.balanceObservedAt !== null && input.balanceObservedAt !== undefined) {
    const observed = new Date(input.balanceObservedAt).getTime();
    if (!Number.isNaN(observed)) {
      balanceAgeMinutes = Math.max(0, Math.round((input.now - observed) / 60_000));
    }
  }

  const paused =
    period.ok === true
      ? null
      : { reason: period.reason, message: period.message };

  const periodStartIso = period.ok ? period.periodStart.toISOString() : null;
  const periodEndIso = period.ok
    ? nextMonthlyAnniversary(period.periodStart).toISOString()
    : null;

  return {
    periodStartIso,
    periodEndIso,
    periodLabel:
      periodStartIso !== null && periodEndIso !== null
        ? periodLabel(periodStartIso, periodEndIso)
        : null,
    paused,
    capUsd: formatDecimal(cap),
    reserveUsd: formatDecimal(reserve),
    ceilingUsd: formatDecimal(ceiling),
    committedUsd: formatDecimal(committed),
    headroomUsd: formatDecimal(headroom),
    overCeiling: committed.micros > ceiling.micros,
    dashboardRemainingUsd: dashboard === null ? null : formatDecimal(dashboard),
    balanceAgeMinutes,
    balanceStale:
      balanceAgeMinutes === null || balanceAgeMinutes * 60_000 > BALANCE_MAX_AGE_MS,
    display: {
      cap: moneyLabel(cap),
      reserve: moneyLabel(reserve),
      ceiling: moneyLabel(ceiling),
      committed: moneyLabel(committed),
      headroom: moneyLabel(headroom),
      dashboardRemaining: dashboard === null ? null : moneyLabel(dashboard),
    },
  };
}
