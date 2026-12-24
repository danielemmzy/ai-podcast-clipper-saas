import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft, Clock3, Gauge, TriangleAlert } from "lucide-react";

import { env } from "~/env";
import { buildUsageSnapshot } from "~/lib/pipeline/usage";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { readCommittedSpend } from "~/server/evidence-budget";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

export const dynamic = "force-dynamic";

/**
 * Usage and cost, read from the ledger the dispatch gate enforces.
 *
 * Nothing is estimated: month-to-date is the sum of the measured and reserved
 * `QuotaLedger` rows, the ceiling is the same arithmetic the gate applies, and
 * the dashboard balance is shown with its age because it is an operator claim,
 * not a live query.
 */
export default async function UsagePage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const now = Date.now();
  const anchor = env.MODAL_CREDIT_PERIOD_START ?? null;

  // Read the ledger only when the period resolves; a paused ledger has no
  // period to sum.
  const probe = buildUsageSnapshot({
    now,
    anchor,
    capUsd: env.MODAL_MONTHLY_CAP_USD,
    reserveUsd: env.MODAL_PROTECTED_RESERVE_USD,
    dashboardRemainingUsd: env.MODAL_DASHBOARD_REMAINING_USD ?? null,
    balanceObservedAt: process.env.MODAL_DASHBOARD_BALANCE_OBSERVED_AT ?? null,
    committedUsd: "0",
  });

  const committed =
    probe.periodStartIso === null
      ? null
      : await readCommittedSpend(db, new Date(probe.periodStartIso));

  const usage = buildUsageSnapshot({
    now,
    anchor,
    capUsd: env.MODAL_MONTHLY_CAP_USD,
    reserveUsd: env.MODAL_PROTECTED_RESERVE_USD,
    dashboardRemainingUsd: env.MODAL_DASHBOARD_REMAINING_USD ?? null,
    balanceObservedAt: process.env.MODAL_DASHBOARD_BALANCE_OBSERVED_AT ?? null,
    committedUsd: committed?.committedUsd ?? "0",
    measuredUsd: committed?.measuredUsd ?? "0",
    reservedUsd: committed?.reservedUsd ?? "0",
  });

  const sources = await db.source.findMany({
    where: { userId: session.user.id },
    orderBy: { spentUsd: "desc" },
    take: 10,
    select: {
      id: true,
      title: true,
      status: true,
      spentUsd: true,
      durationSec: true,
    },
  });

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
      <header className="animate-fade-up">
        <Button variant="ghost" size="sm" asChild className="mb-3 -ml-2">
          <Link href="/dashboard">
            <ArrowLeft aria-hidden="true" />
            Back to studio
          </Link>
        </Button>
        <div className="max-w-2xl">
          <p className="text-primary text-[11px] font-medium tracking-[0.16em] uppercase">
            Usage
          </p>
          <h1 className="text-foreground mt-2 text-3xl font-semibold tracking-[-0.03em]">
            What analysis has cost
          </h1>
          <p className="text-muted-foreground mt-3 text-sm leading-relaxed">
            These are the same figures the dispatch gate checks before any GPU
            work starts. Nothing here is an estimate except the dashboard
            balance, which is entered by hand and shown with its age.
          </p>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="gap-1">
            <CardDescription>Committed this period</CardDescription>
            <CardTitle className="numeric text-2xl">
              {usage.display.committed}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground text-xs">
            measured {usage.display.measured} + reserved {usage.display.reserved}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="gap-1">
            <CardDescription>Headroom to ceiling</CardDescription>
            <CardTitle className="numeric text-2xl">
              {usage.display.headroom}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground text-xs">
            ceiling {usage.display.ceiling} · cap {usage.display.cap} · reserve{" "}
            {usage.display.reserve}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="gap-1">
            <CardDescription>Billing period</CardDescription>
            <CardTitle className="text-base">
              {usage.periodLabel ?? "unresolved"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground space-y-0.5 text-xs">
            <p>
              {usage.anchorIso === null
                ? "anchor not configured"
                : `anchor ${usage.anchorIso}`}
            </p>
            <p>
              {usage.periodStartIso === null
                ? "the ledger is paused"
                : `UTC · ${committed?.rows ?? 0} ledger row(s)`}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="gap-1">
            <CardDescription>Dashboard balance</CardDescription>
            <CardTitle className="numeric text-2xl">
              {usage.display.dashboardRemaining ?? "—"}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground space-y-0.5 text-xs">
            <p className="flex items-center gap-1.5">
              <Clock3 className="size-3" aria-hidden="true" />
              {usage.balanceAgeMinutes === null
                ? "never recorded"
                : `read ${usage.balanceAgeMinutes} min ago`}
              {usage.balanceStale && (
                <Badge variant="warning" className="ml-1">
                  stale
                </Badge>
              )}
            </p>
            <p>
              {usage.balanceObservedAtIso === null
                ? "no observation time"
                : `observed ${usage.balanceObservedAtIso}`}
            </p>
          </CardContent>
        </Card>
      </div>

      {usage.blockedReasons.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TriangleAlert
                className="text-warning size-4"
                aria-hidden="true"
              />
              Dispatch is blocked
            </CardTitle>
            <CardDescription>
              No paid GPU work can be dispatched until every item below is
              resolved. Stored work is kept.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1.5 text-sm">
              {usage.blockedReasons.map((reason) => (
                <li key={reason.code} className="flex gap-2">
                  <span className="text-warning font-mono text-xs">
                    {reason.code}
                  </span>
                  <span className="text-muted-foreground">{reason.message}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {usage.paused !== null && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TriangleAlert
                className="text-warning size-4"
                aria-hidden="true"
              />
              Spending control is paused
            </CardTitle>
            <CardDescription>
              {usage.paused.message} No GPU work can be dispatched until this is
              resolved, and no existing work is lost.
            </CardDescription>
          </CardHeader>
        </Card>
      )}

      {usage.overCeiling && (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TriangleAlert
                className="text-destructive size-4"
                aria-hidden="true"
              />
              Over the project ceiling
            </CardTitle>
            <CardDescription>
              Committed spend is above the ceiling this project enforces. New
              dispatches are refused until the balance is topped up or the
              period resets.
            </CardDescription>
          </CardHeader>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Gauge className="size-4" aria-hidden="true" />
            Spend by source
          </CardTitle>
          <CardDescription>
            Measured GPU cost recorded against each source you have submitted.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {sources.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No source has been analysed yet.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Source</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Duration</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sources.map((source) => (
                  <TableRow key={source.id}>
                    <TableCell className="max-w-[22rem] truncate">
                      <Link
                        href={`/dashboard/sources/${source.id}`}
                        className="hover:text-foreground underline-offset-4 hover:underline"
                      >
                        {source.title ?? "Untitled source"}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{source.status}</Badge>
                    </TableCell>
                    <TableCell className="numeric text-right">
                      {source.durationSec === null
                        ? "—"
                        : `${Math.round(source.durationSec / 60)} min`}
                    </TableCell>
                    <TableCell className="numeric text-right">
                      ${Number(source.spentUsd.toString()).toFixed(4)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
