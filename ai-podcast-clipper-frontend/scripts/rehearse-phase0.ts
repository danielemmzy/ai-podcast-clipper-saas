/**
 * Rehearse the Phase 0 migration on a throwaway Neon branch.
 *
 * Default is a plan only. Nothing is written until `--apply` is passed, and even
 * then the DDL runs inside one transaction that is rolled back by default. That
 * makes the rehearsal reproducible: run it ten times and the branch is unchanged
 * every time.
 *
 *   node --env-file-if-exists=.env.local scripts/rehearse-phase0.ts
 *   node --env-file-if-exists=.env.local scripts/rehearse-phase0.ts --apply
 *   node --env-file-if-exists=.env.local scripts/rehearse-phase0.ts --apply --keep
 *   node --env-file-if-exists=.env.local scripts/rehearse-phase0.ts --apply --baseline
 *
 * `--keep` commits the transaction (use a branch you are about to delete).
 * `--baseline` additionally writes/checks
 * `prisma/migrations/0001_phase0_pipeline/migration.sql`, records the Prisma
 * baseline with `migrate resolve --applied`, and runs a drift check.
 *
 * Safety:
 *  - the target is `REHEARSAL_DATABASE_URL` (or `--branch-url`), never
 *    `DATABASE_URL`;
 *  - an identical host/database, or a URL containing a production identifier,
 *    is refused before connecting;
 *  - the output redacts credentials;
 *  - there is no `db push`, no `migrate dev`, and no production fixture.
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { resolve } from "node:path";

import { PrismaClient } from "@prisma/client";

import {
  PHASE0_STATEMENT_COUNT,
  applyGuardProblem,
  assertPreMigration,
  rehearsalSafetyProblem,
  redactConnectionString,
  splitSqlStatements,
  verifyPhase0Catalog,
} from "../src/lib/pipeline/migration-rehearsal.ts";
import type { CatalogSnapshot } from "../src/lib/pipeline/migration-rehearsal.ts";

const ROOT = resolve(process.cwd());
const SQL_PATH = resolve(ROOT, "..", "phase0-migration.sql");
const BASELINE_NAME = "0001_phase0_pipeline";
const BASELINE_DIR = resolve(ROOT, "prisma", "migrations", BASELINE_NAME);
const BASELINE_FILE = resolve(BASELINE_DIR, "migration.sql");
const EXISTING_TABLES = ["User", "UploadedFile", "Clip"] as const;

interface Options {
  apply: boolean;
  keep: boolean;
  baseline: boolean;
  branchUrl: string;
}

type RawClient = Pick<
  PrismaClient,
  "$queryRawUnsafe" | "$executeRawUnsafe"
>;

function usage(): string {
  return [
    "Phase 0 migration rehearsal (branch only).",
    "",
    "  --branch-url <url>   rehearsal database URL (or REHEARSAL_DATABASE_URL)",
    "  --apply              actually run the DDL (default: plan only)",
    "  --keep               commit instead of rolling back",
    "  --baseline           with --keep: write/check the Prisma baseline, resolve it, drift-check",
    "  --help               this text",
    "",
    "Refuses if the target equals DATABASE_URL or carries a production id.",
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  let branchUrl = process.env.REHEARSAL_DATABASE_URL?.trim() ?? "";
  let apply = false;
  let keep = false;
  let baseline = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--branch-url": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("--branch-url requires a URL");
        }
        branchUrl = value;
        index += 1;
        break;
      }
      case "--apply":
        apply = true;
        break;
      case "--keep":
        keep = true;
        break;
      case "--baseline":
        baseline = true;
        keep = true;
        break;
      case "--help":
      case "-h":
        console.log(usage());
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }

  return { apply, keep, baseline, branchUrl };
}

function mapOnDelete(code: string): string {
  switch (code) {
    case "c":
      return "CASCADE";
    case "n":
      return "SET NULL";
    case "r":
      return "RESTRICT";
    case "a":
      return "NO ACTION";
    case "d":
      return "SET DEFAULT";
    default:
      return code;
  }
}

async function readCatalog(db: RawClient): Promise<CatalogSnapshot> {
  const tableRows = await db.$queryRawUnsafe<{ table_name: string }[]>(
    `select table_name
       from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name`,
  );

  const enumRows = await db.$queryRawUnsafe<
    { name: string; value: string }[]
  >(
    `select t.typname as name, e.enumlabel as value
       from pg_type t
       join pg_enum e on e.enumtypid = t.oid
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public'
      order by t.typname, e.enumsortorder`,
  );

  const indexRows = await db.$queryRawUnsafe<
    { name: string; table: string; definition: string }[]
  >(
    `select indexname as name, tablename as table, indexdef as definition
       from pg_indexes
      where schemaname = 'public'
      order by indexname`,
  );

  const fkRows = await db.$queryRawUnsafe<
    {
      name: string;
      table: string;
      column: string;
      ref_table: string;
      ref_column: string;
      on_delete: string;
    }[]
  >(
    `select con.conname as name,
            rel.relname as table,
            att.attname as column,
            frel.relname as ref_table,
            fatt.attname as ref_column,
            con.confdeltype as on_delete
       from pg_constraint con
       join pg_class rel on rel.oid = con.conrelid
       join pg_namespace n on n.oid = rel.relnamespace
       join pg_class frel on frel.oid = con.confrelid
       join pg_attribute att
         on att.attrelid = con.conrelid and att.attnum = con.conkey[1]
       join pg_attribute fatt
         on fatt.attrelid = con.confrelid and fatt.attnum = con.confkey[1]
      where con.contype = 'f' and n.nspname = 'public'
      order by con.conname`,
  );

  const columnRows = await db.$queryRawUnsafe<
    { table_name: string; column_name: string; is_nullable: string }[]
  >(
    `select table_name, column_name, is_nullable
       from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position`,
  );

  const enums: { name: string; values: string[] }[] = [];
  for (const row of enumRows) {
    const last = enums[enums.length - 1];
    if (last !== undefined && last.name === row.name) {
      last.values.push(row.value);
    } else {
      enums.push({ name: row.name, values: [row.value] });
    }
  }

  return {
    tables: tableRows.map((row) => row.table_name),
    enums,
    indexes: indexRows.map((row) => ({
      name: row.name,
      table: row.table,
      unique: /CREATE UNIQUE INDEX/i.test(row.definition),
    })),
    foreignKeys: fkRows.map((row) => ({
      name: row.name,
      table: row.table,
      column: row.column,
      refTable: row.ref_table,
      refColumn: row.ref_column,
      onDelete: mapOnDelete(row.on_delete),
    })),
    columns: columnRows.map((row) => ({
      table: row.table_name,
      column: row.column_name,
      nullable: row.is_nullable === "YES",
    })),
  };
}

async function readCounts(db: RawClient): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of EXISTING_TABLES) {
    const rows = await db.$queryRawUnsafe<{ count: bigint }[]>(
      `select count(*)::bigint as count from "${table}"`,
    );
    counts[table] = Number(rows[0]?.count ?? 0);
  }
  return counts;
}

function prismaCli(
  args: string[],
  branchUrl: string,
): { status: number | null; stdout: string; stderr: string } {
  const cli = resolve(ROOT, "node_modules", "prisma", "build", "index.js");
  if (!existsSync(cli)) {
    throw new Error(`Prisma CLI not found at ${cli}; run npm install first.`);
  }
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      // Child-process only. The parent's production URL is untouched.
      DATABASE_URL: branchUrl,
      DATABASE_URL_UNPOOLED: branchUrl,
    },
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function baselineFile(): void {
  const source = readFileSync(SQL_PATH, "utf8").trim();
  mkdirSync(BASELINE_DIR, { recursive: true });

  if (!existsSync(BASELINE_FILE)) {
    copyFileSync(SQL_PATH, BASELINE_FILE);
    console.log(`baseline: created ${BASELINE_FILE}`);
    return;
  }

  const existing = readFileSync(BASELINE_FILE, "utf8").trim();
  if (existing !== source) {
    throw new Error(
      `${BASELINE_FILE} does not match ${SQL_PATH}. ` +
        "Regenerate the baseline from the reviewed SQL before recording it.",
    );
  }
  console.log("baseline: existing migration.sql matches the reviewed SQL");
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    return 2;
  }

  let statements: string[];
  try {
    statements = splitSqlStatements(readFileSync(SQL_PATH, "utf8"));
  } catch (error) {
    console.error(`sql: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const safety = rehearsalSafetyProblem({
    branchUrl: options.branchUrl,
    productionUrl: process.env.DATABASE_URL,
  });

  console.log(`sql: ${SQL_PATH}`);
  console.log(`statements: ${statements.length} (expected ${PHASE0_STATEMENT_COUNT})`);
  if (options.branchUrl.trim().length > 0) {
    console.log(`target: ${redactConnectionString(options.branchUrl)}`);
  }

  if (!options.apply) {
    console.log("");
    console.log("mode: PLAN ONLY — nothing connects, nothing is written");
    if (safety !== null) console.log(`safety: ${safety}`);
    console.log(
      "steps: pre-check empty branch -> apply 43 statements in one transaction " +
        "-> assert tables/enums/indexes/FKs/nullables -> assert existing row " +
        "counts -> roll back",
    );
    console.log("NO DATABASE WAS CONTACTED.");
    return safety === null ? 0 : 1;
  }

  if (safety !== null) {
    console.error(`safety: ${safety}`);
    return 2;
  }

  // An apply must be able to prove the target differs from production. Plan mode
  // tolerates a missing DATABASE_URL; an apply does not.
  const applyGuard = applyGuardProblem({
    branchUrl: options.branchUrl,
    productionUrl: process.env.DATABASE_URL,
  });
  if (applyGuard !== null) {
    console.error(`safety: ${applyGuard}`);
    return 2;
  }

  const db = new PrismaClient({ datasourceUrl: options.branchUrl });
  class RollbackSignal extends Error {}
  const rollback = new RollbackSignal("rollback rehearsal");

  try {
    const before = await readCatalog(db as unknown as RawClient);
    const preProblems = assertPreMigration(before);
    if (preProblems.length > 0) {
      console.error("pre-check: the target is not pre-Phase-0");
      for (const problem of preProblems) console.error(`  - ${problem}`);
      return 1;
    }
    console.log("pre-check: target is pre-Phase-0");

    const beforeCounts = await readCounts(db as unknown as RawClient);
    console.log(
      `existing rows: ${EXISTING_TABLES.map(
        (table) => `${table}=${beforeCounts[table]}`,
      ).join(", ")}`,
    );

    try {
      await db.$transaction(
        async (tx) => {
          const raw = tx as unknown as RawClient;
          for (const statement of statements) {
            await raw.$executeRawUnsafe(statement);
          }
          console.log(`applied: ${statements.length} statements`);

          const catalog = await readCatalog(raw);
          const problems = verifyPhase0Catalog(catalog);
          const afterCounts = await readCounts(raw);
          for (const table of EXISTING_TABLES) {
            if (beforeCounts[table] !== afterCounts[table]) {
              problems.push(
                `existing table ${table} changed row count ` +
                  `${beforeCounts[table]} -> ${afterCounts[table]}`,
              );
            }
          }

          if (problems.length > 0) {
            throw new Error(
              `catalogue assertions failed:\n${problems
                .map((problem) => `  - ${problem}`)
                .join("\n")}`,
            );
          }
          console.log(
            `asserted: ${catalog.tables.length} tables, ${catalog.enums.length} enums, ` +
              `${catalog.indexes.length} indexes, ${catalog.foreignKeys.length} FKs, ` +
              `${catalog.columns.length} columns`,
          );

          if (!options.keep) throw rollback;
        },
        { maxWait: 30_000, timeout: 180_000 },
      );
    } catch (error) {
      if (error instanceof RollbackSignal) {
        console.log("rolled back: the branch is unchanged");
        return 0;
      }
      throw error;
    }

    console.log("committed: the branch now has the Phase 0 schema");

    if (options.baseline) {
      baselineFile();

      const resolved = prismaCli(
        ["migrate", "resolve", "--applied", BASELINE_NAME],
        options.branchUrl,
      );
      if (resolved.status !== 0) {
        console.error("baseline: migrate resolve failed");
        console.error(resolved.stderr.trim() || resolved.stdout.trim());
        return 1;
      }
      console.log("baseline: recorded as applied");

      const status = prismaCli(["migrate", "status"], options.branchUrl);
      if (status.status !== 0) {
        console.error("baseline: migrate status failed");
        console.error(status.stderr.trim() || status.stdout.trim());
        return 1;
      }
      console.log("baseline: migrate status is clean");

      const diff = prismaCli(
        [
          "migrate",
          "diff",
          "--from-schema-datasource",
          "prisma/schema.prisma",
          "--to-schema-datamodel",
          "prisma/schema.prisma",
          "--exit-code",
        ],
        options.branchUrl,
      );
      if (diff.status === 2) {
        console.error("drift: the branch differs from prisma/schema.prisma");
        console.error(diff.stdout.trim() || diff.stderr.trim());
        return 1;
      }
      if (diff.status !== 0) {
        console.error("drift: migrate diff failed");
        console.error(diff.stderr.trim() || diff.stdout.trim());
        return 1;
      }
      console.log("drift: none");
    }

    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    await db.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
