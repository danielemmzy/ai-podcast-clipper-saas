/**
 * Offline parity between `phase0-migration.sql` and `prisma/schema.prisma`.
 *
 * The rehearsal in `migration-rehearsal.ts` asserts what a *live* branch looks
 * like after the DDL. That catches "the SQL did not do what we said", but it
 * cannot catch "the SQL and the schema now disagree" — e.g. someone adds a
 * `Chunk` column to `schema.prisma` and forgets the migration, exactly the way
 * three columns (`observationsKey`, `draftedAt`, `draftError`) were added after
 * the first cut. Production would then drift silently: Prisma would build rows
 * the migrated table cannot hold.
 *
 * This module parses both artefacts and compares every table, column (with
 * nullability), enum value list, index and foreign key for the Phase 0 subset,
 * with no database and no Prisma binary involved.
 *
 * Scope, deliberately limited to what the migration owns:
 *  - the ten Phase 0 tables in full;
 *  - `Clip.candidateId` (the one pre-existing column the migration adds), plus
 *    its index and foreign key — other `Clip` columns and indexes pre-date it.
 */

export interface ParsedColumn {
  nullable: boolean;
}

export interface ParsedTable {
  columns: Map<string, ParsedColumn>;
}

export interface ParsedIndex {
  table: string;
  columns: string[];
  unique: boolean;
}

export interface ParsedForeignKey {
  table: string;
  column: string;
  refTable: string;
  onDelete: string;
}

export interface ParsedSql {
  enums: Map<string, string[]>;
  tables: Map<string, ParsedTable>;
  /** Columns added by `ALTER TABLE ... ADD COLUMN` outside a CREATE TABLE. */
  addedColumns: { table: string; column: string; nullable: boolean }[];
  indexes: ParsedIndex[];
  foreignKeys: ParsedForeignKey[];
}

export interface ParsedPrismaModel {
  columns: Map<string, ParsedColumn>;
  indexes: ParsedIndex[];
  foreignKeys: ParsedForeignKey[];
}

export interface ParsedPrisma {
  enums: Map<string, string[]>;
  models: Map<string, ParsedPrismaModel>;
}

const SCALAR_TYPES = new Set([
  "String",
  "Int",
  "Float",
  "Boolean",
  "DateTime",
  "Json",
  "BigInt",
  "Decimal",
  "Bytes",
]);

/** Split on top-level commas, respecting parentheses (e.g. DECIMAL(10,4)). */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of body) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

/** Extract the group inside the first balanced parentheses after `open`. */
function readParenGroup(text: string, open: number): { body: string; end: number } {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(open + 1, index), end: index };
    }
  }
  throw new Error("unbalanced parentheses while parsing SQL");
}

function unquote(value: string): string {
  return value.trim().replace(/^"+|"+$/g, "");
}

/* ----------------------------------------------------------------- SQL in */

export function parseMigrationSql(sql: string): ParsedSql {
  const enums = new Map<string, string[]>();
  const tables = new Map<string, ParsedTable>();
  const addedColumns: { table: string; column: string; nullable: boolean }[] = [];
  const indexes: ParsedIndex[] = [];
  const foreignKeys: ParsedForeignKey[] = [];

  // Strip line comments; the file has no dollar-quoted bodies or in-literal ';'.
  const code = sql
    .split(/\r?\n/)
    .map((line) => {
      const at = line.indexOf("--");
      return at === -1 ? line : line.slice(0, at);
    })
    .join("\n");

  const statements = code
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

  for (const statement of statements) {
    const enumMatch = /^CREATE TYPE "([^"]+)" AS ENUM\s*\(([\s\S]*)\)$/i.exec(
      statement,
    );
    if (enumMatch !== null) {
      const values = splitTopLevel(enumMatch[2] ?? "").map((value) =>
        value.trim().replace(/^'|'$/g, ""),
      );
      enums.set(enumMatch[1]!, values);
      continue;
    }

    const tableMatch = /^CREATE TABLE "([^"]+)"\s*\(/i.exec(statement);
    if (tableMatch !== null) {
      const open = statement.indexOf("(", tableMatch[0].length - 1);
      const { body } = readParenGroup(statement, open);
      const table: ParsedTable = { columns: new Map() };
      for (const part of splitTopLevel(body)) {
        const trimmed = part.trim();
        if (trimmed.length === 0) continue;
        // Table-level constraints are not columns.
        if (/^CONSTRAINT\b/i.test(trimmed) || /^PRIMARY KEY\b/i.test(trimmed)) {
          continue;
        }
        const columnMatch = /^"([^"]+)"\s+([\s\S]+)$/.exec(trimmed);
        if (columnMatch === null) {
          throw new Error(`unparseable column in ${tableMatch[1]}: ${trimmed}`);
        }
        table.columns.set(columnMatch[1]!, {
          nullable: !/\bNOT NULL\b/i.test(columnMatch[2]!),
        });
      }
      tables.set(tableMatch[1]!, table);
      continue;
    }

    const addColumnMatch =
      /^ALTER TABLE "([^"]+)"\s+ADD COLUMN\s+"([^"]+)"\s+([\s\S]+)$/i.exec(
        statement,
      );
    if (addColumnMatch !== null) {
      addedColumns.push({
        table: addColumnMatch[1]!,
        column: addColumnMatch[2]!,
        nullable: !/\bNOT NULL\b/i.test(addColumnMatch[3]!),
      });
      continue;
    }

    const indexMatch =
      /^CREATE\s+(UNIQUE\s+)?INDEX\s+"([^"]+)"\s+ON\s+"([^"]+)"\s*\(([\s\S]*)\)$/i.exec(
        statement,
      );
    if (indexMatch !== null) {
      const columns = splitTopLevel(indexMatch[4] ?? "").map(unquote);
      indexes.push({
        table: indexMatch[3]!,
        columns,
        unique: indexMatch[1] !== undefined,
      });
      continue;
    }

    const fkMatch =
      /^ALTER TABLE "([^"]+)"\s+ADD CONSTRAINT\s+"[^"]+"\s+FOREIGN KEY\s*\("([^"]+)"\)\s*REFERENCES\s+"([^"]+)"\s*\("([^"]+)"\)\s*ON DELETE\s+([A-Z ]+?)\s+ON UPDATE/i.exec(
        statement,
      );
    if (fkMatch !== null) {
      foreignKeys.push({
        table: fkMatch[1]!,
        column: fkMatch[2]!,
        refTable: fkMatch[3]!,
        onDelete: fkMatch[5]!.trim().toUpperCase(),
      });
      continue;
    }

    throw new Error(`unrecognised SQL statement: ${statement.slice(0, 80)}`);
  }

  return { enums, tables, addedColumns, indexes, foreignKeys };
}

/* -------------------------------------------------------------- Prisma in */

const PRISMA_ON_DELETE: Record<string, string> = {
  Cascade: "CASCADE",
  SetNull: "SET NULL",
  Restrict: "RESTRICT",
  NoAction: "NO ACTION",
  SetDefault: "SET DEFAULT",
};

function modelNames(schema: string): Set<string> {
  const names = new Set<string>();
  for (const match of schema.matchAll(/^\s*model\s+([A-Za-z0-9_]+)\s*\{/gm)) {
    names.add(match[1]!);
  }
  return names;
}

export function parsePrismaSchema(schema: string): ParsedPrisma {
  const enums = new Map<string, string[]>();
  const models = new Map<string, ParsedPrismaModel>();
  const models_ = modelNames(schema);

  // Comments would otherwise leak into field parsing.
  const stripped = schema
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

  for (const match of stripped.matchAll(
    /^\s*enum\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\}/gm,
  )) {
    const values = (match[2] ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("@@"))
      .map((line) => line.split(/\s+/)[0]!);
    enums.set(match[1]!, values);
  }

  for (const match of stripped.matchAll(
    /^\s*model\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\}/gm,
  )) {
    const name = match[1]!;
    const body = match[2] ?? "";
    const model: ParsedPrismaModel = {
      columns: new Map(),
      indexes: [],
      foreignKeys: [],
    };

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;

      const indexMatch = /^@@(index|unique)\s*\(\s*\[([^\]]*)\]/.exec(line);
      if (indexMatch !== null) {
        const columns = indexMatch[2]!
          .split(",")
          .map((column) => column.trim().split(/\s+/)[0]!)
          .filter((column) => column.length > 0);
        model.indexes.push({
          table: name,
          columns,
          unique: indexMatch[1] === "unique",
        });
        continue;
      }
      if (line.startsWith("@@")) continue;

      const fieldMatch = /^([A-Za-z0-9_]+)\s+([A-Za-z0-9_]+)(\[\])?(\?)?\s*(.*)$/.exec(
        line,
      );
      if (fieldMatch === null) continue;
      const [, fieldName, baseType, listSuffix, optional, attrs] = fieldMatch;

      const isRelationType = models_.has(baseType!) && !SCALAR_TYPES.has(baseType!);
      const isEnumType = enums.has(baseType!);
      const isScalar = SCALAR_TYPES.has(baseType!);

      if (isRelationType && listSuffix === undefined) {
        // A to-one relation. Only the side carrying `fields:` owns the FK.
        const relation = /@relation\(([^)]*)\)/.exec(attrs ?? "");
        if (relation !== null) {
          const fields = /fields:\s*\[([^\]]*)\]/.exec(relation[1]!);
          if (fields !== null) {
            const column = fields[1]!.split(",")[0]!.trim();
            const onDeleteMatch = /onDelete:\s*([A-Za-z]+)/.exec(relation[1]!);
            model.foreignKeys.push({
              table: name,
              column,
              refTable: baseType!,
              onDelete: PRISMA_ON_DELETE[onDeleteMatch?.[1] ?? "Restrict"] ?? "RESTRICT",
            });
          }
        }
        continue;
      }

      if ((isScalar || isEnumType) && optional !== undefined) {
        model.columns.set(fieldName!, { nullable: true });
        continue;
      }
      if ((isScalar || isEnumType) && optional === undefined) {
        model.columns.set(fieldName!, { nullable: false });
        continue;
      }
      // Scalar/enum lists are not columns the migration owns here; ignore.
    }

    models.set(name, model);
  }

  return { enums, models };
}

/* ---------------------------------------------------------------- compare */

export interface MigrationParityInput {
  sql: string;
  prisma: string;
  /** The Phase 0 tables the migration owns in full. */
  phase0Tables: readonly string[];
  /** The Phase 0 enums, in the order they must be declared. */
  phase0Enums: readonly string[];
  /** The single pre-existing table column the migration adds. */
  addedColumn: { table: string; column: string };
}

function indexKey(index: ParsedIndex): string {
  return `${index.table}(${index.columns.join(",")})${index.unique ? " unique" : ""}`;
}

function fkKey(fk: ParsedForeignKey): string {
  return `${fk.table}.${fk.column}->${fk.refTable} ${fk.onDelete}`;
}

/**
 * Compare the migration DDL to the Prisma datamodel for the Phase 0 subset.
 * Returns human-readable problems; an empty array means they agree exactly.
 */
export function diffMigrationAgainstSchema(
  input: MigrationParityInput,
): string[] {
  const sql = parseMigrationSql(input.sql);
  const prisma = parsePrismaSchema(input.prisma);
  const problems: string[] = [];
  const ownedTables = new Set(input.phase0Tables);

  // Enums: values must match in order.
  for (const enumName of input.phase0Enums) {
    const sqlValues = sql.enums.get(enumName);
    const prismaValues = prisma.enums.get(enumName);
    if (sqlValues === undefined) {
      problems.push(`enum ${enumName} is missing from the migration SQL`);
      continue;
    }
    if (prismaValues === undefined) {
      problems.push(`enum ${enumName} is missing from prisma/schema.prisma`);
      continue;
    }
    if (sqlValues.join(",") !== prismaValues.join(",")) {
      problems.push(
        `enum ${enumName} values differ: sql=[${sqlValues.join(", ")}] ` +
          `prisma=[${prismaValues.join(", ")}]`,
      );
    }
  }

  // Tables and columns (with nullability).
  for (const tableName of input.phase0Tables) {
    const sqlTable = sql.tables.get(tableName);
    const prismaModel = prisma.models.get(tableName);
    if (sqlTable === undefined) {
      problems.push(`table ${tableName} is missing from the migration SQL`);
      continue;
    }
    if (prismaModel === undefined) {
      problems.push(`model ${tableName} is missing from prisma/schema.prisma`);
      continue;
    }
    for (const [column, def] of prismaModel.columns) {
      const sqlColumn = sqlTable.columns.get(column);
      if (sqlColumn === undefined) {
        problems.push(
          `${tableName}.${column} is in the schema but not in the migration SQL`,
        );
        continue;
      }
      if (sqlColumn.nullable !== def.nullable) {
        problems.push(
          `${tableName}.${column} nullable=${String(sqlColumn.nullable)} in sql ` +
            `but nullable=${String(def.nullable)} in schema`,
        );
      }
    }
    for (const column of sqlTable.columns.keys()) {
      if (!prismaModel.columns.has(column)) {
        problems.push(
          `${tableName}.${column} is in the migration SQL but not in the schema`,
        );
      }
    }
  }

  // The one added column on a pre-existing table.
  const added = input.addedColumn;
  const sqlAdded = sql.addedColumns.find(
    (column) => column.table === added.table && column.column === added.column,
  );
  const prismaAdded = prisma.models.get(added.table)?.columns.get(added.column);
  if (sqlAdded === undefined) {
    problems.push(
      `${added.table}.${added.column} is not added by the migration SQL`,
    );
  }
  if (prismaAdded === undefined) {
    problems.push(
      `${added.table}.${added.column} is missing from prisma/schema.prisma`,
    );
  }
  if (
    sqlAdded !== undefined &&
    prismaAdded !== undefined &&
    sqlAdded.nullable !== prismaAdded.nullable
  ) {
    problems.push(
      `${added.table}.${added.column} nullable=${String(sqlAdded.nullable)} in sql ` +
        `but nullable=${String(prismaAdded.nullable)} in schema`,
    );
  }

  // Indexes: compare the migration's indexes to the schema's, limited to the
  // tables the migration owns plus the single added-column index.
  const prismaIndexes = [...prisma.models.values()]
    .flatMap((model) => model.indexes)
    .filter(
      (index) =>
        ownedTables.has(index.table) ||
        (index.table === added.table &&
          index.columns.length === 1 &&
          index.columns[0] === added.column),
    );
  const sqlIndexKeys = new Set(sql.indexes.map(indexKey));
  const prismaIndexKeys = new Set(prismaIndexes.map(indexKey));
  for (const key of sqlIndexKeys) {
    if (!prismaIndexKeys.has(key)) {
      problems.push(`index ${key} is in the migration SQL but not in the schema`);
    }
  }
  for (const key of prismaIndexKeys) {
    if (!sqlIndexKeys.has(key)) {
      problems.push(`index ${key} is in the schema but not in the migration SQL`);
    }
  }

  // Foreign keys: same subset rule.
  const prismaFks = [...prisma.models.values()]
    .flatMap((model) => model.foreignKeys)
    .filter(
      (fk) =>
        ownedTables.has(fk.table) ||
        (fk.table === added.table && fk.column === added.column),
    );
  const sqlFkKeys = new Set(sql.foreignKeys.map(fkKey));
  const prismaFkKeys = new Set(prismaFks.map(fkKey));
  for (const key of sqlFkKeys) {
    if (!prismaFkKeys.has(key)) {
      problems.push(`foreign key ${key} is in the migration SQL but not in the schema`);
    }
  }
  for (const key of prismaFkKeys) {
    if (!sqlFkKeys.has(key)) {
      problems.push(`foreign key ${key} is in the schema but not in the migration SQL`);
    }
  }

  return problems;
}
