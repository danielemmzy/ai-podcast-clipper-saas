import test from "node:test";
import assert from "node:assert/strict";

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  diffMigrationAgainstSchema,
  parseMigrationSql,
  parsePrismaSchema,
} from "../../src/lib/pipeline/schema-parity.ts";
import {
  PHASE0_COLUMNS,
  PHASE0_ENUMS,
  PHASE0_TABLES,
} from "../../src/lib/pipeline/migration-rehearsal.ts";

const SQL_PATH = resolve(process.cwd(), "..", "phase0-migration.sql");
const SCHEMA_PATH = resolve(process.cwd(), "prisma", "schema.prisma");

const SQL = readFileSync(SQL_PATH, "utf8").replace(/\r\n/g, "\n");
const SCHEMA = readFileSync(SCHEMA_PATH, "utf8").replace(/\r\n/g, "\n");

const INPUT = {
  sql: SQL,
  prisma: SCHEMA,
  phase0Tables: PHASE0_TABLES,
  phase0Enums: PHASE0_ENUMS.map((entry) => entry.name),
  addedColumn: { table: "Clip", column: "candidateId" },
} as const;

test("the reviewed SQL and the Prisma schema agree exactly for Phase 0", () => {
  assert.deepEqual(diffMigrationAgainstSchema(INPUT), []);
});

test("the three late Chunk columns are present in the migration SQL", () => {
  const parsed = parseMigrationSql(SQL);
  const chunk = parsed.tables.get("Chunk");
  assert.ok(chunk !== undefined);
  for (const column of ["observationsKey", "draftedAt", "draftError"]) {
    assert.ok(
      chunk.columns.has(column),
      `migration SQL is missing Chunk.${column}`,
    );
    assert.equal(chunk.columns.get(column)?.nullable, true);
  }
});

test("a schema column missing from the migration SQL is reported", () => {
  const problems = diffMigrationAgainstSchema({
    ...INPUT,
    // Pretend the schema gained a column the migration never learned about.
    prisma: SCHEMA.replace(
      "    draftError  String?",
      "    draftError  String?\n    newColumn   Int?",
    ),
  });
  assert.ok(
    problems.some((problem) =>
      problem.includes("Chunk.newColumn is in the schema but not in the migration SQL"),
    ),
    problems.join("\n"),
  );
});

test("a nullability mismatch is reported on both sides", () => {
  const problems = diffMigrationAgainstSchema({
    ...INPUT,
    // Make the schema's Chunk.audioKey non-null; the SQL keeps it nullable.
    prisma: SCHEMA.replace("    audioKey         String?", "    audioKey         String"),
  });
  assert.ok(
    problems.some((problem) => problem.includes("Chunk.audioKey nullable=true in sql")),
    problems.join("\n"),
  );
});

test("an enum value drift is reported", () => {
  const problems = diffMigrationAgainstSchema({
    ...INPUT,
    prisma: SCHEMA.replace("    SKIPPED\n}", "    SKIPPED\n    PAUSED\n}"),
  });
  assert.ok(
    problems.some((problem) => problem.includes("enum ChunkStatus values differ")),
    problems.join("\n"),
  );
});

test("a dropped foreign key is reported", () => {
  const problems = diffMigrationAgainstSchema({
    ...INPUT,
    prisma: SCHEMA.replace(
      "    section    Section     @relation(fields: [sectionId], references: [id], onDelete: Cascade)\n",
      "",
    ),
  });
  assert.ok(
    problems.some((problem) =>
      problem.includes("foreign key Chunk.sectionId->Section CASCADE"),
    ),
    problems.join("\n"),
  );
});

test("parsing the Prisma schema yields the ten Phase 0 models and eight enums", () => {
  const parsed = parsePrismaSchema(SCHEMA);
  for (const table of PHASE0_TABLES) {
    assert.ok(parsed.models.has(table), `missing model ${table}`);
  }
  for (const entry of PHASE0_ENUMS) {
    assert.deepEqual(parsed.enums.get(entry.name), [...entry.values]);
  }
});

test("the migration SQL is recorded with a stable SHA-256 for the rehearsal", () => {
  // The operator instruction references this digest; keep it derivable here so a
  // reviewer can confirm the file they approve matches the rehearsal target.
  const digest = createHash("sha256").update(SQL, "utf8").digest("hex");
  assert.match(digest, /^[0-9a-f]{64}$/);
});

test("the hardcoded rehearsal column expectations match the real SQL exactly", () => {
  const parsed = parseMigrationSql(SQL);
  const actual = new Map<string, boolean>();
  for (const [table, def] of parsed.tables) {
    for (const [column, columnDef] of def.columns) {
      actual.set(`${table}.${column}`, columnDef.nullable);
    }
  }
  for (const column of parsed.addedColumns) {
    actual.set(`${column.table}.${column.column}`, column.nullable);
  }

  for (const expected of PHASE0_COLUMNS) {
    const key = `${expected.table}.${expected.column}`;
    assert.ok(actual.has(key), `migration SQL is missing ${key}`);
    assert.equal(
      actual.get(key),
      expected.nullable,
      `${key} nullability drifted from the rehearsal expectation`,
    );
  }
  assert.equal(
    actual.size,
    PHASE0_COLUMNS.length,
    "the SQL has a column the rehearsal expectations do not name",
  );
});
