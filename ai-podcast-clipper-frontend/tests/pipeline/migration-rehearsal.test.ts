import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  PHASE0_COLUMNS,
  PHASE0_ENUMS,
  PHASE0_FOREIGN_KEYS,
  PHASE0_INDEXES,
  PHASE0_STATEMENT_COUNT,
  PHASE0_TABLES,
  applyGuardProblem,
  assertPreMigration,
  redactConnectionString,
  rehearsalSafetyProblem,
  splitSqlStatements,
  verifyPhase0Catalog,
} from "../../src/lib/pipeline/migration-rehearsal.ts";
import type { CatalogSnapshot } from "../../src/lib/pipeline/migration-rehearsal.ts";

const SQL_PATH = resolve(process.cwd(), "..", "phase0-migration.sql");

function catalog(): CatalogSnapshot {
  return {
    tables: [...PHASE0_TABLES],
    enums: PHASE0_ENUMS.map((entry) => ({
      name: entry.name,
      values: [...entry.values],
    })),
    indexes: PHASE0_INDEXES.map((entry) => ({ ...entry })),
    foreignKeys: PHASE0_FOREIGN_KEYS.map((entry) => ({ ...entry })),
    columns: PHASE0_COLUMNS.map((entry) => ({ ...entry })),
  };
}

function emptyCatalog(): CatalogSnapshot {
  return { tables: [], enums: [], indexes: [], foreignKeys: [], columns: [] };
}

/* ------------------------------------------------------------------- sql */

test("the reviewed SQL is exactly 43 executable statements", () => {
  const statements = splitSqlStatements(readFileSync(SQL_PATH, "utf8"));

  assert.equal(statements.length, PHASE0_STATEMENT_COUNT);
  assert.equal(statements.length, 43);
  for (const statement of statements) {
    assert.match(
      statement,
      /^(CREATE (TYPE|TABLE|INDEX|UNIQUE INDEX)|ALTER TABLE)\b/,
      `unexpected statement: ${statement.slice(0, 60)}`,
    );
  }
  assert.equal(
    statements.filter((statement) => statement.startsWith("CREATE TYPE")).length,
    8,
  );
  assert.equal(
    statements.filter((statement) => statement.startsWith("CREATE TABLE")).length,
    10,
  );
  assert.equal(
    statements.filter((statement) =>
      statement.startsWith("CREATE UNIQUE INDEX"),
    ).length,
    4,
  );
  assert.equal(
    statements.filter(
      (statement) =>
        statement.startsWith("CREATE INDEX") &&
        !statement.startsWith("CREATE UNIQUE INDEX"),
    ).length,
    7,
  );
});

test("the splitter removes comments and refuses an unbalanced quote", () => {
  const sql = [
    "-- a comment with no statement",
    'CREATE TYPE "A" AS ENUM (\'one\', \'two\'); -- trailing',
    'CREATE TABLE "B" ("id" TEXT NOT NULL);',
  ].join("\n");

  assert.deepEqual(splitSqlStatements(sql, null), [
    'CREATE TYPE "A" AS ENUM (\'one\', \'two\')',
    'CREATE TABLE "B" ("id" TEXT NOT NULL)',
  ]);

  assert.throws(
    () => splitSqlStatements('CREATE TABLE "B" ("id" TEXT DEFAULT \'x);', null),
    /unbalanced single quote/,
  );
});

test("the statement count is enforced, not just reported", () => {
  assert.throws(
    () => splitSqlStatements("CREATE TABLE \"A\" (\"id\" TEXT);"),
    /expected 43 statements, found 1/,
  );
});

/* -------------------------------------------------------------- catalogue */

test("the full Phase 0 catalogue has no problems", () => {
  assert.deepEqual(verifyPhase0Catalog(catalog()), []);
});

test("a missing table is named", () => {
  const snapshot = catalog();
  snapshot.tables = snapshot.tables.filter((table) => table !== "QuotaLedger");

  assert.deepEqual(verifyPhase0Catalog(snapshot), [
    "missing table QuotaLedger",
  ]);
});

test("enum values are compared in order, not as a set", () => {
  const snapshot = catalog();
  const sourceStatus = snapshot.enums.find(
    (entry) => entry.name === "SourceStatus",
  );
  assert.ok(sourceStatus !== undefined);
  sourceStatus.values = [...sourceStatus.values].reverse();

  const problems = verifyPhase0Catalog(snapshot);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /enum SourceStatus has/);
});

test("an index must exist, be on the right table and keep its uniqueness", () => {
  const snapshot = catalog();
  snapshot.indexes = snapshot.indexes.filter(
    (entry) => entry.name !== "Chunk_sourceId_index_key",
  );
  const approval = snapshot.indexes.find(
    (entry) => entry.name === "Approval_sourceId_kind_consumedAt_idx",
  );
  assert.ok(approval !== undefined);
  approval.table = "Chunk";
  const quota = snapshot.indexes.find(
    (entry) => entry.name === "QuotaLedger_provider_periodStart_key",
  );
  assert.ok(quota !== undefined);
  quota.unique = false;

  const problems = verifyPhase0Catalog(snapshot);
  assert.ok(problems.some((problem) => problem === "missing index Chunk_sourceId_index_key"));
  assert.ok(problems.some((problem) => problem.includes("is on Chunk")));
  assert.ok(problems.some((problem) => problem.includes("unique=false")));
});

test("a foreign key keeps its endpoints and its delete action", () => {
  const snapshot = catalog();
  snapshot.foreignKeys = snapshot.foreignKeys.filter(
    (entry) => entry.name !== "Chunk_sectionId_fkey",
  );
  const audit = snapshot.foreignKeys.find(
    (entry) => entry.name === "AuditEvent_sourceId_fkey",
  );
  assert.ok(audit !== undefined);
  audit.onDelete = "CASCADE";

  const problems = verifyPhase0Catalog(snapshot);
  assert.ok(problems.some((problem) => problem === "missing foreign key Chunk_sectionId_fkey"));
  assert.ok(problems.some((problem) => problem.includes("AuditEvent_sourceId_fkey ON DELETE CASCADE")));
});

test("nullability is asserted for every Phase 0 column", () => {
  const snapshot = catalog();
  const chunk = snapshot.columns.find(
    (entry) => entry.table === "Chunk" && entry.column === "audioKey",
  );
  assert.ok(chunk !== undefined);
  chunk.nullable = false;

  assert.deepEqual(verifyPhase0Catalog(snapshot), [
    "Chunk.audioKey nullable=false, expected nullable=true",
  ]);
});

test("Clip.candidateId is the one existing table column that must be nullable", () => {
  const snapshot = catalog();
  const clip = snapshot.columns.find(
    (entry) => entry.table === "Clip" && entry.column === "candidateId",
  );
  assert.ok(clip !== undefined);
  assert.equal(clip.nullable, true);
});

/* ------------------------------------------------------------- pre-check */

test("an empty branch is accepted as pre-Phase-0", () => {
  assert.deepEqual(assertPreMigration(emptyCatalog()), []);
});

test("a branch that already has Phase 0 objects is refused before applying", () => {
  const snapshot = emptyCatalog();
  snapshot.tables = ["Source"];
  snapshot.enums = [{ name: "ChunkStatus", values: [...PHASE0_ENUMS[4]!.values] }];
  snapshot.columns = [{ table: "Clip", column: "candidateId", nullable: true }];

  assert.deepEqual(assertPreMigration(snapshot), [
    "table Source already exists",
    "enum ChunkStatus already exists",
    "column Clip.candidateId already exists",
  ]);
});

/* ----------------------------------------------------------------- safety */

test("the rehearsal refuses to target the production connection string", () => {
  const production = "postgresql://u:p@ep-prod.neon.tech/neondb?sslmode=require";

  assert.match(
    rehearsalSafetyProblem({ branchUrl: "", productionUrl: production }) ?? "",
    /REHEARSAL_DATABASE_URL is required/,
  );
  assert.match(
    rehearsalSafetyProblem({
      branchUrl: production,
      productionUrl: production,
    }) ?? "",
    /identical to DATABASE_URL/,
  );
  assert.match(
    rehearsalSafetyProblem({
      branchUrl: "postgresql://u:other@ep-prod.neon.tech/neondb?sslmode=verify-full",
      productionUrl: production,
    }) ?? "",
    /same host and database/,
  );
  assert.match(
    rehearsalSafetyProblem({
      branchUrl: "postgresql://u:p@ep-x.neon.tech/br-tiny-breeze-bbu61plm",
    }) ?? "",
    /production identifier/,
  );
});

test("a different branch host is accepted", () => {
  assert.equal(
    rehearsalSafetyProblem({
      branchUrl: "postgresql://u:p@ep-branch-123.neon.tech/neondb?sslmode=require",
      productionUrl: "postgresql://u:p@ep-prod.neon.tech/neondb?sslmode=require",
    }),
    null,
  );
});

test("an apply refuses an unverifiable target when DATABASE_URL is unset", () => {
  // Plan mode tolerates a missing production URL; an apply does not, because the
  // equality/host guard cannot run and only the substring heuristic remains.
  assert.match(
    applyGuardProblem({
      branchUrl: "postgresql://u:p@ep-branch-123.neon.tech/neondb?sslmode=require",
      productionUrl: undefined,
    }) ?? "",
    /DATABASE_URL is unset/,
  );
  assert.match(
    applyGuardProblem({
      branchUrl: "postgresql://u:p@ep-branch-123.neon.tech/neondb?sslmode=require",
      productionUrl: "   ",
    }) ?? "",
    /DATABASE_URL is unset/,
  );
});

test("an apply still refuses an identical production target", () => {
  const production = "postgresql://u:p@ep-prod.neon.tech/neondb?sslmode=require";
  assert.match(
    applyGuardProblem({ branchUrl: production, productionUrl: production }) ?? "",
    /identical to DATABASE_URL/,
  );
});

test("an apply accepts a provably different branch target", () => {
  assert.equal(
    applyGuardProblem({
      branchUrl: "postgresql://u:p@ep-branch-123.neon.tech/neondb?sslmode=require",
      productionUrl: "postgresql://u:p@ep-prod.neon.tech/neondb?sslmode=require",
    }),
    null,
  );
});

test("redaction never prints credentials", () => {
  const redacted = redactConnectionString(
    "postgresql://user:super-secret@ep-branch-123.neon.tech/neondb?sslmode=require",
  );

  assert.equal(redacted, "ep-branch-123.neon.tech/neondb");
  assert.doesNotMatch(redacted, /super-secret/);
  assert.equal(redactConnectionString("not a url"), "(unparseable connection string)");
});
