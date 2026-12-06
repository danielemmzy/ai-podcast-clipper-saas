/**
 * The Phase 0 migration rehearsal, as data and pure checks.
 *
 * `phase0-migration.sql` is applied to a throwaway Neon branch, verified against
 * this catalogue, and rolled back. Keeping the expectations here (rather than
 * inline SQL in a script) means the same assertions run in tests, and a typo in
 * the DDL is caught by a failing expectation instead of a human reading a diff.
 *
 * Everything here is pure: no database, no filesystem, no clock.
 */

export interface Phase0EnumExpectation {
  name: string;
  values: readonly string[];
}

export interface Phase0IndexExpectation {
  name: string;
  table: string;
  unique: boolean;
}

export interface Phase0ForeignKeyExpectation {
  name: string;
  table: string;
  column: string;
  refTable: string;
  refColumn: string;
  onDelete: "CASCADE" | "SET NULL";
}

export interface Phase0ColumnExpectation {
  table: string;
  column: string;
  nullable: boolean;
}

export interface CatalogSnapshot {
  tables: readonly string[];
  enums: readonly { name: string; values: readonly string[] }[];
  indexes: readonly { name: string; table: string; unique: boolean }[];
  foreignKeys: readonly {
    name: string;
    table: string;
    column: string;
    refTable: string;
    refColumn: string;
    onDelete: string;
  }[];
  columns: readonly { table: string; column: string; nullable: boolean }[];
}

/** The ten tables the Phase 0 DDL must create. */
export const PHASE0_TABLES = [
  "Source",
  "Section",
  "Chunk",
  "Candidate",
  "Feedback",
  "RenderJob",
  "Approval",
  "QuotaLedger",
  "Artifact",
  "AuditEvent",
] as const;

/** The eight enum types, with values in their declared (sort) order. */
export const PHASE0_ENUMS: readonly Phase0EnumExpectation[] = [
  { name: "SourceKind", values: ["UPLOAD", "YOUTUBE", "TWITCH"] },
  { name: "StorageMode", values: ["PERSISTED_UPLOAD", "EPHEMERAL_URL"] },
  {
    name: "SourceStatus",
    values: [
      "CREATED",
      "PROBING",
      "READY",
      "SCANNING",
      "PAUSED_QUOTA",
      "PAUSED_APPROVAL",
      "REVIEW",
      "RENDERING",
      "DONE",
      "FAILED",
    ],
  },
  {
    name: "SectionStatus",
    values: ["PENDING", "SCANNING", "CANDIDATES", "COMPLETED", "FAILED"],
  },
  {
    name: "ChunkStatus",
    values: [
      "PENDING",
      "FETCHING",
      "TRANSCRIBING",
      "ANALYSING",
      "CANDIDATES",
      "COMPLETED",
      "FAILED",
      "SKIPPED",
    ],
  },
  {
    name: "CandidateStatus",
    values: ["PROPOSED", "APPROVED", "REJECTED", "RENDERED", "RENDER_FAILED"],
  },
  { name: "RenderStatus", values: ["QUEUED", "RENDERING", "DONE", "FAILED"] },
  {
    name: "ApprovalKind",
    values: ["MODAL_SECTION", "GEMINI_SECTION", "EVAL_RUN"],
  },
];

/** The eleven indexes the DDL must create. */
export const PHASE0_INDEXES: readonly Phase0IndexExpectation[] = [
  { name: "Source_userId_status_idx", table: "Source", unique: false },
  {
    name: "Source_userId_kind_providerId_key",
    table: "Source",
    unique: true,
  },
  { name: "Section_sourceId_index_key", table: "Section", unique: true },
  { name: "Chunk_status_startedAt_idx", table: "Chunk", unique: false },
  { name: "Chunk_sourceId_index_key", table: "Chunk", unique: true },
  {
    name: "Candidate_sourceId_status_score_idx",
    table: "Candidate",
    unique: false,
  },
  { name: "RenderJob_status_idx", table: "RenderJob", unique: false },
  {
    name: "Approval_sourceId_kind_consumedAt_idx",
    table: "Approval",
    unique: false,
  },
  {
    name: "QuotaLedger_provider_periodStart_key",
    table: "QuotaLedger",
    unique: true,
  },
  { name: "Artifact_sourceId_kind_idx", table: "Artifact", unique: false },
  { name: "Clip_candidateId_idx", table: "Clip", unique: false },
];

/** The thirteen foreign keys, including the two `SET NULL` edges. */
export const PHASE0_FOREIGN_KEYS: readonly Phase0ForeignKeyExpectation[] = [
  {
    name: "Clip_candidateId_fkey",
    table: "Clip",
    column: "candidateId",
    refTable: "Candidate",
    refColumn: "id",
    onDelete: "SET NULL",
  },
  {
    name: "Source_userId_fkey",
    table: "Source",
    column: "userId",
    refTable: "User",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Section_sourceId_fkey",
    table: "Section",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Chunk_sourceId_fkey",
    table: "Chunk",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Chunk_sectionId_fkey",
    table: "Chunk",
    column: "sectionId",
    refTable: "Section",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Candidate_sourceId_fkey",
    table: "Candidate",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Candidate_chunkId_fkey",
    table: "Candidate",
    column: "chunkId",
    refTable: "Chunk",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Feedback_candidateId_fkey",
    table: "Feedback",
    column: "candidateId",
    refTable: "Candidate",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "RenderJob_candidateId_fkey",
    table: "RenderJob",
    column: "candidateId",
    refTable: "Candidate",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Approval_sourceId_fkey",
    table: "Approval",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Approval_sectionId_fkey",
    table: "Approval",
    column: "sectionId",
    refTable: "Section",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "Artifact_sourceId_fkey",
    table: "Artifact",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "CASCADE",
  },
  {
    name: "AuditEvent_sourceId_fkey",
    table: "AuditEvent",
    column: "sourceId",
    refTable: "Source",
    refColumn: "id",
    onDelete: "SET NULL",
  },
];

/**
 * Nullability for every Phase 0 column plus `Clip.candidateId`.
 *
 * The list is exhaustive on purpose: a column that silently becomes nullable is
 * how a half-written chunk starts looking complete.
 */
export const PHASE0_COLUMNS: readonly Phase0ColumnExpectation[] = [
  { table: "Clip", column: "candidateId", nullable: true },

  { table: "Source", column: "id", nullable: false },
  { table: "Source", column: "userId", nullable: false },
  { table: "Source", column: "kind", nullable: false },
  { table: "Source", column: "storageMode", nullable: false },
  { table: "Source", column: "status", nullable: false },
  { table: "Source", column: "url", nullable: true },
  { table: "Source", column: "providerId", nullable: true },
  { table: "Source", column: "title", nullable: true },
  { table: "Source", column: "channel", nullable: true },
  { table: "Source", column: "thumbnailUrl", nullable: true },
  { table: "Source", column: "durationSec", nullable: true },
  { table: "Source", column: "width", nullable: true },
  { table: "Source", column: "height", nullable: true },
  { table: "Source", column: "fps", nullable: true },
  { table: "Source", column: "sizeBytes", nullable: true },
  { table: "Source", column: "language", nullable: true },
  { table: "Source", column: "brief", nullable: true },
  { table: "Source", column: "category", nullable: true },
  { table: "Source", column: "targetClips", nullable: false },
  { table: "Source", column: "minClipSec", nullable: false },
  { table: "Source", column: "maxClipSec", nullable: false },
  { table: "Source", column: "aspect", nullable: false },
  { table: "Source", column: "sectionSec", nullable: false },
  { table: "Source", column: "chunkSec", nullable: false },
  { table: "Source", column: "overlapSec", nullable: false },
  { table: "Source", column: "maxPerChunk", nullable: false },
  { table: "Source", column: "maxCandidates", nullable: false },
  { table: "Source", column: "costCapUsd", nullable: false },
  { table: "Source", column: "spentUsd", nullable: false },
  { table: "Source", column: "rightsConfirmedAt", nullable: true },
  { table: "Source", column: "sourceDeletedAt", nullable: true },
  { table: "Source", column: "lastError", nullable: true },
  { table: "Source", column: "createdAt", nullable: false },
  { table: "Source", column: "updatedAt", nullable: false },

  { table: "Section", column: "id", nullable: false },
  { table: "Section", column: "sourceId", nullable: false },
  { table: "Section", column: "index", nullable: false },
  { table: "Section", column: "startSec", nullable: false },
  { table: "Section", column: "endSec", nullable: false },
  { table: "Section", column: "status", nullable: false },
  { table: "Section", column: "candidateCount", nullable: false },
  { table: "Section", column: "scannedAt", nullable: true },
  { table: "Section", column: "lastError", nullable: true },

  { table: "Chunk", column: "id", nullable: false },
  { table: "Chunk", column: "sourceId", nullable: false },
  { table: "Chunk", column: "sectionId", nullable: false },
  { table: "Chunk", column: "index", nullable: false },
  { table: "Chunk", column: "startSec", nullable: false },
  { table: "Chunk", column: "endSec", nullable: false },
  { table: "Chunk", column: "status", nullable: false },
  { table: "Chunk", column: "attempts", nullable: false },
  { table: "Chunk", column: "runId", nullable: true },
  { table: "Chunk", column: "lastError", nullable: true },
  { table: "Chunk", column: "audioKey", nullable: true },
  { table: "Chunk", column: "audioDurationSec", nullable: true },
  { table: "Chunk", column: "audioBytes", nullable: true },
  { table: "Chunk", column: "transcriptKey", nullable: true },
  { table: "Chunk", column: "transcriptHash", nullable: true },
  { table: "Chunk", column: "wordCount", nullable: true },
  { table: "Chunk", column: "observationsKey", nullable: true },
  { table: "Chunk", column: "sceneCount", nullable: true },
  { table: "Chunk", column: "rmsPeak", nullable: true },
  { table: "Chunk", column: "startedAt", nullable: true },
  { table: "Chunk", column: "verifiedAt", nullable: true },
  { table: "Chunk", column: "completedAt", nullable: true },
  { table: "Chunk", column: "draftedAt", nullable: true },
  { table: "Chunk", column: "draftError", nullable: true },

  { table: "Candidate", column: "id", nullable: false },
  { table: "Candidate", column: "sourceId", nullable: false },
  { table: "Candidate", column: "chunkId", nullable: false },
  { table: "Candidate", column: "startSec", nullable: false },
  { table: "Candidate", column: "endSec", nullable: false },
  { table: "Candidate", column: "hook", nullable: false },
  { table: "Candidate", column: "title", nullable: false },
  { table: "Candidate", column: "description", nullable: false },
  { table: "Candidate", column: "category", nullable: false },
  { table: "Candidate", column: "score", nullable: false },
  { table: "Candidate", column: "scores", nullable: false },
  { table: "Candidate", column: "evidence", nullable: false },
  { table: "Candidate", column: "status", nullable: false },
  { table: "Candidate", column: "rank", nullable: true },
  { table: "Candidate", column: "dedupeGroup", nullable: true },
  { table: "Candidate", column: "mergedIntoId", nullable: true },
  { table: "Candidate", column: "userStartSec", nullable: true },
  { table: "Candidate", column: "userEndSec", nullable: true },
  { table: "Candidate", column: "createdAt", nullable: false },
  { table: "Candidate", column: "updatedAt", nullable: false },

  { table: "Feedback", column: "id", nullable: false },
  { table: "Feedback", column: "candidateId", nullable: false },
  { table: "Feedback", column: "action", nullable: false },
  { table: "Feedback", column: "fromStart", nullable: true },
  { table: "Feedback", column: "fromEnd", nullable: true },
  { table: "Feedback", column: "toStart", nullable: true },
  { table: "Feedback", column: "toEnd", nullable: true },
  { table: "Feedback", column: "reason", nullable: true },
  { table: "Feedback", column: "createdAt", nullable: false },

  { table: "RenderJob", column: "id", nullable: false },
  { table: "RenderJob", column: "candidateId", nullable: false },
  { table: "RenderJob", column: "status", nullable: false },
  { table: "RenderJob", column: "outputKey", nullable: true },
  { table: "RenderJob", column: "durationSec", nullable: true },
  { table: "RenderJob", column: "width", nullable: true },
  { table: "RenderJob", column: "height", nullable: true },
  { table: "RenderJob", column: "attempts", nullable: false },
  { table: "RenderJob", column: "error", nullable: true },
  { table: "RenderJob", column: "startedAt", nullable: true },
  { table: "RenderJob", column: "completedAt", nullable: true },

  { table: "Approval", column: "id", nullable: false },
  { table: "Approval", column: "sourceId", nullable: false },
  { table: "Approval", column: "sectionId", nullable: true },
  { table: "Approval", column: "kind", nullable: false },
  { table: "Approval", column: "operation", nullable: false },
  { table: "Approval", column: "estimatedCostUsd", nullable: false },
  { table: "Approval", column: "estimatedRuntimeSec", nullable: false },
  { table: "Approval", column: "approvedAt", nullable: true },
  { table: "Approval", column: "approvedBy", nullable: true },
  { table: "Approval", column: "consumedAt", nullable: true },
  { table: "Approval", column: "note", nullable: true },

  { table: "QuotaLedger", column: "id", nullable: false },
  { table: "QuotaLedger", column: "provider", nullable: false },
  { table: "QuotaLedger", column: "periodStart", nullable: false },
  { table: "QuotaLedger", column: "requests", nullable: false },
  { table: "QuotaLedger", column: "tokensIn", nullable: false },
  { table: "QuotaLedger", column: "tokensOut", nullable: false },
  { table: "QuotaLedger", column: "gpuSeconds", nullable: false },
  { table: "QuotaLedger", column: "usdSpent", nullable: false },

  { table: "Artifact", column: "id", nullable: false },
  { table: "Artifact", column: "sourceId", nullable: false },
  { table: "Artifact", column: "chunkId", nullable: true },
  { table: "Artifact", column: "kind", nullable: false },
  { table: "Artifact", column: "s3Key", nullable: false },
  { table: "Artifact", column: "bytes", nullable: false },
  { table: "Artifact", column: "sha256", nullable: true },
  { table: "Artifact", column: "createdAt", nullable: false },

  { table: "AuditEvent", column: "id", nullable: false },
  { table: "AuditEvent", column: "sourceId", nullable: true },
  { table: "AuditEvent", column: "actor", nullable: false },
  { table: "AuditEvent", column: "action", nullable: false },
  { table: "AuditEvent", column: "detail", nullable: false },
  { table: "AuditEvent", column: "createdAt", nullable: false },
];

/**
 * The generated DDL is 43 statements: 8 enums, 1 `ALTER TABLE "Clip"`, 10
 * tables, 11 indexes and 13 foreign keys. The count is asserted so a truncated
 * or accidentally reordered file fails the rehearsal instead of half-applying.
 */
export const PHASE0_STATEMENT_COUNT = 43;

/**
 * Split the generated SQL into executable statements.
 *
 * This is deliberately strict rather than clever: the file is generated and has
 * no dollar-quoted bodies or semicolons inside literals. A line with an odd
 * number of single quotes is refused so a future hand edit cannot silently
 * split a string in half.
 */
export function splitSqlStatements(
  sql: string,
  expectedCount: number | null = PHASE0_STATEMENT_COUNT,
): string[] {
  const lines = sql.split(/\r?\n/);
  const stripped: string[] = [];

  for (const line of lines) {
    const commentAt = line.indexOf("--");
    const code = commentAt === -1 ? line : line.slice(0, commentAt);
    const quotes = (code.match(/'/g) ?? []).length;
    if (quotes % 2 !== 0) {
      throw new Error(
        `unbalanced single quote in SQL line: ${JSON.stringify(line.trim())}`,
      );
    }
    stripped.push(code);
  }

  const statements = stripped
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

  if (expectedCount !== null && statements.length !== expectedCount) {
    throw new Error(
      `expected ${expectedCount} statements, found ${statements.length}`,
    );
  }

  return statements;
}

/** Compare a live catalogue against the Phase 0 expectations. */
export function verifyPhase0Catalog(snapshot: CatalogSnapshot): string[] {
  const problems: string[] = [];
  const tables = new Set(snapshot.tables);

  for (const table of PHASE0_TABLES) {
    if (!tables.has(table)) problems.push(`missing table ${table}`);
  }

  for (const expected of PHASE0_ENUMS) {
    const actual = snapshot.enums.find((entry) => entry.name === expected.name);
    if (actual === undefined) {
      problems.push(`missing enum ${expected.name}`);
      continue;
    }
    if (actual.values.join(",") !== expected.values.join(",")) {
      problems.push(
        `enum ${expected.name} has [${actual.values.join(", ")}], ` +
          `expected [${expected.values.join(", ")}]`,
      );
    }
  }

  for (const expected of PHASE0_INDEXES) {
    const actual = snapshot.indexes.find(
      (entry) => entry.name === expected.name,
    );
    if (actual === undefined) {
      problems.push(`missing index ${expected.name}`);
      continue;
    }
    if (actual.table !== expected.table) {
      problems.push(
        `index ${expected.name} is on ${actual.table}, expected ${expected.table}`,
      );
    }
    if (actual.unique !== expected.unique) {
      problems.push(
        `index ${expected.name} unique=${String(actual.unique)}, ` +
          `expected unique=${String(expected.unique)}`,
      );
    }
  }

  for (const expected of PHASE0_FOREIGN_KEYS) {
    const actual = snapshot.foreignKeys.find(
      (entry) => entry.name === expected.name,
    );
    if (actual === undefined) {
      problems.push(`missing foreign key ${expected.name}`);
      continue;
    }
    if (
      actual.table !== expected.table ||
      actual.column !== expected.column ||
      actual.refTable !== expected.refTable ||
      actual.refColumn !== expected.refColumn
    ) {
      problems.push(
        `foreign key ${expected.name} is ` +
          `${actual.table}.${actual.column} -> ${actual.refTable}.${actual.refColumn}, ` +
          `expected ${expected.table}.${expected.column} -> ` +
          `${expected.refTable}.${expected.refColumn}`,
      );
    }
    if (actual.onDelete !== expected.onDelete) {
      problems.push(
        `foreign key ${expected.name} ON DELETE ${actual.onDelete}, ` +
          `expected ${expected.onDelete}`,
      );
    }
  }

  for (const expected of PHASE0_COLUMNS) {
    const actual = snapshot.columns.find(
      (entry) =>
        entry.table === expected.table && entry.column === expected.column,
    );
    if (actual === undefined) {
      problems.push(`missing column ${expected.table}.${expected.column}`);
      continue;
    }
    if (actual.nullable !== expected.nullable) {
      problems.push(
        `${expected.table}.${expected.column} nullable=${String(actual.nullable)}, ` +
          `expected nullable=${String(expected.nullable)}`,
      );
    }
  }

  return problems;
}

/**
 * The branch must be pre-Phase-0. Applying the DDL twice would fail on the first
 * existing object; refusing early is clearer and never leaves a partial apply.
 */
export function assertPreMigration(snapshot: CatalogSnapshot): string[] {
  const problems: string[] = [];
  const tables = new Set(snapshot.tables);
  const enums = new Set(snapshot.enums.map((entry) => entry.name));

  for (const table of PHASE0_TABLES) {
    if (tables.has(table)) problems.push(`table ${table} already exists`);
  }
  for (const expected of PHASE0_ENUMS) {
    if (enums.has(expected.name))
      problems.push(`enum ${expected.name} already exists`);
  }
  if (
    snapshot.columns.some(
      (entry) => entry.table === "Clip" && entry.column === "candidateId",
    )
  ) {
    problems.push("column Clip.candidateId already exists");
  }

  return problems;
}

/**
 * The rehearsal must never point at the production connection string. Equality
 * is the primary guard; the two production identifiers are a belt-and-braces
 * check for a URL that carries them in a comment or query parameter.
 */
export function rehearsalSafetyProblem(input: {
  branchUrl: string;
  productionUrl?: string | undefined;
}): string | null {
  const branchUrl = input.branchUrl.trim();
  if (branchUrl.length === 0) {
    return "REHEARSAL_DATABASE_URL is required; refusing to guess a target.";
  }

  const productionUrl = input.productionUrl?.trim();
  if (productionUrl !== undefined && productionUrl.length > 0) {
    if (branchUrl === productionUrl) {
      return (
        "the rehearsal URL is identical to DATABASE_URL. Refusing to apply " +
        "Phase 0 to the production connection string."
      );
    }
    if (targetKey(branchUrl) === targetKey(productionUrl)) {
      return (
        "the rehearsal URL resolves to the same host and database as " +
        "DATABASE_URL. Refusing to apply Phase 0 to production."
      );
    }
  }

  for (const marker of ["br-tiny-breeze-bbu61plm", "lingering-bird-33477939"]) {
    if (branchUrl.includes(marker)) {
      return (
        `the rehearsal URL contains the production identifier ${marker}. ` +
        "Use a branch created from production, not production itself."
      );
    }
  }

  return null;
}

function targetKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.toLowerCase()}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/**
 * The stricter guard used only when the DDL is about to run (`--apply`).
 *
 * `rehearsalSafetyProblem` can only prove a target differs from production when
 * it knows the production URL. In plan mode that is fine, but an apply with an
 * unset `DATABASE_URL` skips the strongest check (equality + host/database) and
 * leaves only the branch-id substring heuristic — which does not necessarily
 * appear in a Neon endpoint connection string. So an apply additionally requires
 * a comparable production URL; without it, refuse rather than guess.
 */
export function applyGuardProblem(input: {
  branchUrl: string;
  productionUrl?: string | undefined;
}): string | null {
  const base = rehearsalSafetyProblem(input);
  if (base !== null) return base;
  if ((input.productionUrl ?? "").trim().length === 0) {
    return (
      "DATABASE_URL is unset, so the rehearsal cannot prove the target is not " +
      "production. Refusing to --apply to an unverifiable target."
    );
  }
  return null;
}

/** `host/database` only: never print a password or query string. */
export function redactConnectionString(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return "(unparseable connection string)";
  }
}
