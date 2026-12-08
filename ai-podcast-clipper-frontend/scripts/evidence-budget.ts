/**
 * `npm run evidence:budget` — why can (or can't) this period spend?
 *
 * Read-only. It resolves the anchor strictly, ages the dashboard balance, sums
 * the ledger for the period and prints the exact arithmetic behind the ceiling.
 * It never touches the anchor, the cap, the reserve or any Modal setting — the
 * only thing it can change is what the operator knows.
 *
 * Exit codes: 0 ready, 1 budget not ready (with reasons), 2 configuration
 * unreadable, 4 database unavailable.
 */

import { PrismaClient } from "@prisma/client";

import { EVIDENCE_ESTIMATED_COST_USD } from "../src/lib/pipeline/evidence-approval.ts";
import { parsePeriodAnchor } from "../src/lib/pipeline/billing.ts";
import { redactSecrets } from "../src/lib/pipeline/worker-config.ts";
import {
  assessBudget,
  budgetInputFromEnv,
  formatBudgetReport,
  readCommittedSpend,
} from "../src/server/evidence-budget.ts";

const EXIT_OK = 0;
const EXIT_NOT_READY = 1;
const EXIT_CONFIG = 2;
const EXIT_DATABASE = 4;

function parseArgs(argv: string[]): { estimateUsd: string } {
  let estimateUsd: string = EVIDENCE_ESTIMATED_COST_USD;
  for (const arg of argv) {
    if (arg.startsWith("--estimate:"))
      estimateUsd = arg.slice("--estimate:".length);
    else if (arg.startsWith("--estimate="))
      estimateUsd = arg.slice("--estimate=".length);
    else if (arg === "--help" || arg === "-h") {
      console.log("evidence:budget [--estimate:<usd>] [--help]");
      console.log("  read-only budget diagnostic; changes nothing");
      process.exit(EXIT_OK);
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  return { estimateUsd };
}

async function main(): Promise<number> {
  let options: { estimateUsd: string };
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_CONFIG;
  }

  const now = Date.now();
  console.log("budget diagnostic (read-only)");
  console.log(`now            ${new Date(now).toISOString()}`);
  console.log("");

  const anchor = parsePeriodAnchor(process.env.MODAL_CREDIT_PERIOD_START, {
    requireMonthStart: true,
    now,
  });

  let committed = "0.0000";
  let ledgerNote = "no period, so no ledger rows were read";
  if (anchor.ok) {
    const db = new PrismaClient();
    try {
      const spend = await readCommittedSpend(db, anchor.instant);
      committed = spend.committedUsd;
      ledgerNote =
        `${spend.rows} ledger row(s): measured ${spend.measuredUsd}, ` +
        `reserved ${spend.reservedUsd}`;
    } catch (error) {
      console.error(
        `database: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
      );
      return EXIT_DATABASE;
    } finally {
      await db.$disconnect();
    }
  }

  const report = assessBudget(
    budgetInputFromEnv(process.env, committed, options.estimateUsd, now),
  );

  console.log(formatBudgetReport(report));
  console.log("");
  console.log(`ledger         ${ledgerNote}`);

  if (!anchor.ok) {
    console.log("");
    console.log("the one value this needs:");
    console.log(
      "  MODAL_CREDIT_PERIOD_START=<exact UTC instant of the period start, e.g. 2026-12-01T00:00:00Z>",
    );
    console.log(
      "  It must be an explicit Z instant on the first of the month; the dashboard's",
    );
    console.log('  "December 1" does not by itself give the UTC instant.');
  }

  console.log("");
  if (report.ok) {
    console.log("result: BUDGET READY");
    return EXIT_OK;
  }
  console.log(`result: BUDGET NOT READY (${report.codes.join(", ")})`);
  return EXIT_NOT_READY;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
    process.exit(EXIT_CONFIG);
  },
);
