/**
 * `npm run evidence:approval` — inspect, and (only when asked) create the O-06
 * approval for the first evidence run.
 *
 * Default is `--status`: read-only. It lists every approval for the evidence
 * operation with its scope, estimate, age and remaining validity, and says
 * plainly whether a run could proceed today.
 *
 * `--create --by "<operator>"` creates one, but only when every relationship
 * checks out and no live approval already covers the same operation and scope.
 *
 * This command has never created the real O-06 row on its own initiative: the
 * operator runs it.
 *
 * Exit codes: 0 ok, 1 no usable approval / refused create, 2 configuration or
 * arguments, 4 database unavailable.
 */

import { PrismaClient } from "@prisma/client";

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
} from "../src/lib/pipeline/evidence-approval.ts";
import {
  FIXTURE_OWNER_ID,
  FIXTURE_SECTION_ID,
  FIXTURE_SOURCE_ID,
} from "../src/lib/pipeline/fixture.ts";
import { formatMoney, usdFromDatabase } from "../src/lib/pipeline/money.ts";
import { redactSecrets } from "../src/lib/pipeline/worker-config.ts";

const EXIT_OK = 0;
const EXIT_NOT_READY = 1;
const EXIT_CONFIG = 2;
const EXIT_DATABASE = 4;

interface Options {
  create: boolean;
  by: string | null;
  sourceId: string;
  sectionId: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    create: false,
    by: null,
    sourceId: FIXTURE_SOURCE_ID,
    sectionId: FIXTURE_SECTION_ID,
  };
  for (const arg of argv) {
    if (arg === "--create") options.create = true;
    else if (arg.startsWith("--by:")) options.by = arg.slice("--by:".length);
    else if (arg.startsWith("--by=")) options.by = arg.slice("--by=".length);
    else if (arg.startsWith("--source:"))
      options.sourceId = arg.slice("--source:".length);
    else if (arg.startsWith("--section:"))
      options.sectionId = arg.slice("--section:".length);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "evidence:approval [--status] [--create --by:<operator>] [--source:<id>] [--section:<id>]",
      );
      console.log("  --status  (default) read-only inspection");
      console.log(
        "  --create  create the approval, if no live one already covers it",
      );
      process.exit(EXIT_OK);
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  return options;
}

const APPROVAL_SELECT = {
  id: true,
  sourceId: true,
  sectionId: true,
  kind: true,
  operation: true,
  estimatedCostUsd: true,
  estimatedRuntimeSec: true,
  approvedAt: true,
  approvedBy: true,
  consumedAt: true,
  note: true,
} as const;

function describe(approval: ApprovalLike, now: number): string {
  // `estimatedCostUsd` is a Prisma `Decimal`, not a string: the same object
  // `evaluateApproval` now parses, so the description must use the same reader
  // or it prints "(unreadable)" for a perfectly valid row.
  const cost = (() => {
    try {
      return formatMoney(usdFromDatabase(approval.estimatedCostUsd));
    } catch {
      return "(unreadable)";
    }
  })();
  const expires = approvalExpiry(approval.approvedAt);
  const state =
    approval.consumedAt !== null
      ? "consumed"
      : approval.approvedAt === null
        ? "not approved"
        : expires !== null && now > expires
          ? "expired"
          : "active";
  return [
    `  ${approval.id}`,
    `    scope      ${approval.sourceId}/${approval.sectionId ?? "(whole source)"}`,
    `    operation  ${approval.operation}   kind ${approval.kind}`,
    `    estimate   ${cost} / ${approval.estimatedRuntimeSec} s`,
    `    approved   ${approval.approvedAt?.toISOString() ?? "(never)"} by ${approval.approvedBy ?? "(unknown)"}`,
    `    expires    ${expires === null ? "(never)" : new Date(expires).toISOString()}`,
    `    consumed   ${approval.consumedAt?.toISOString() ?? "(no)"}`,
    `    state      ${state}`,
  ].join("\n");
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_CONFIG;
  }

  const now = Date.now();
  console.log(`mode: ${options.create ? "CREATE" : "STATUS (read-only)"}`);
  console.log(`operation: ${EVIDENCE_OPERATION}`);
  console.log(`scope: ${options.sourceId}/${options.sectionId}`);
  console.log("");

  const db = new PrismaClient();
  try {
    const approvals = (await db.approval.findMany({
      where: { operation: EVIDENCE_OPERATION, sourceId: options.sourceId },
      orderBy: { approvedAt: "desc" },
      select: APPROVAL_SELECT,
    })) as unknown as ApprovalLike[];

    if (approvals.length === 0) {
      console.log("no approval rows for this operation and source");
    } else {
      console.log(`${approvals.length} approval row(s):`);
      for (const approval of approvals) console.log(describe(approval, now));
      console.log("");
    }

    const verdict = evaluateApproval({
      approval: approvals.find((row) => row.consumedAt === null) ?? null,
      expected: {
        sourceId: options.sourceId,
        sectionId: options.sectionId,
        operation: EVIDENCE_OPERATION,
        estimateUsd: EVIDENCE_ESTIMATED_COST_USD,
        estimateRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
      },
      now,
    });

    if (!options.create) {
      console.log(
        `usable now: ${verdict.ok ? `yes (${verdict.id})` : `no — ${verdict.code}`}`,
      );
      if (!verdict.ok) console.log(`  ${verdict.message}`);
      console.log("");
      console.log(
        `an approval is valid for ${APPROVAL_TTL_MS / 3_600_000} h after approvedAt`,
      );
      console.log(`result: ${verdict.ok ? "APPROVAL READY" : "NO USABLE APPROVAL"}`);
      return verdict.ok ? EXIT_OK : EXIT_NOT_READY;
    }

    const source = await db.source.findUnique({
      where: { id: options.sourceId },
      select: { id: true, userId: true, status: true, sourceDeletedAt: true },
    });
    const section = await db.section.findUnique({
      where: { id: options.sectionId },
      select: { id: true, sourceId: true, startSec: true, endSec: true },
    });

    const plan = planApprovalCreate({
      source:
        source === null
          ? null
          : {
              id: source.id,
              userId: source.userId,
              status: source.status,
              deletedAt:
                source.sourceDeletedAt === null
                  ? null
                  : source.sourceDeletedAt.getTime(),
            },
      section,
      ownerId: FIXTURE_OWNER_ID,
      existing: approvals,
      approvedBy: options.by ?? "",
      estimatedCostUsd: EVIDENCE_ESTIMATED_COST_USD,
      estimatedRuntimeSec: EVIDENCE_ESTIMATED_RUNTIME_SEC,
      now,
    });

    if (!plan.ok) {
      console.error(`create refused: ${plan.code}`);
      console.error(`  ${plan.message}`);
      return EXIT_NOT_READY;
    }

    // One transaction, re-checking the duplicate rule inside it: an approval is
    // an authorization to spend, and two rows would mean two authorizations.
    const created = await db.$transaction(async (tx) => {
      const live = await tx.approval.findFirst({
        where: {
          operation: EVIDENCE_OPERATION,
          sourceId: plan.data.sourceId,
          sectionId: plan.data.sectionId,
          consumedAt: null,
          approvedAt: { not: null },
        },
        select: { id: true, approvedAt: true },
      });
      if (live !== null) return { ok: false as const, id: live.id };
      const row = await tx.approval.create({
        data: plan.data,
        select: { id: true },
      });
      return { ok: true as const, id: row.id };
    });

    if (!created.ok) {
      console.error(
        `create refused: duplicate-active-approval (${created.id})`,
      );
      return EXIT_NOT_READY;
    }

    await db.auditEvent.create({
      data: {
        sourceId: plan.data.sourceId,
        actor: plan.data.approvedBy,
        action: "approval.created",
        detail: {
          approvalId: created.id,
          operation: plan.data.operation,
          kind: plan.data.kind,
          sectionId: plan.data.sectionId,
          estimatedCostUsd: plan.data.estimatedCostUsd,
          estimatedRuntimeSec: plan.data.estimatedRuntimeSec,
        },
      },
    });

    console.log(`created approval ${created.id}`);
    console.log(
      `put this id in docs/evidence/first60.json as approvalId, then run npm run evidence:dispatch`,
    );
    console.log("result: CREATED");
    return EXIT_OK;
  } catch (error) {
    console.error(
      `database: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
    );
    return EXIT_DATABASE;
  } finally {
    await db.$disconnect();
  }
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
