# Phase 0 migration review (2026-12-05)

Status: **reviewed, not applied.** No database was written, no branch was
created, and `db:push` was not run.

## 1. What exists today

| Item | State |
|---|---|
| `DATABASE_URL` target | Neon project `lingering-bird-33477939`, branch `br-tiny-breeze-bbu61plm` (`production`), database `neondb` |
| Production tables | `Account`, `Clip`, `Post`, `Session`, `UploadedFile`, `User`, `VerificationToken` (7) |
| Pipeline tables | none of the 10 exist |
| Enum types | none of the 8 exist |
| `Clip.candidateId` | absent |
| `prisma/migrations` | absent before this review; now contains only `README.md` and `migration_lock.toml` |
| Prepared DDL | `../phase0-migration.sql`, 10,430 bytes, generated offline |

Production contains one `User` (`cmwkqe5h60000vng8c6le82un`) and one
`UploadedFile` (`cmwla1ahb0001vn6ootcmtma7`, a 100 s FaZe excerpt, status
`processed`). Nothing references the missing pipeline tables yet.

## 2. Recommended target

**Production is the real target, but do not apply to production first.**

1. Rehearse `phase0-migration.sql` on a **Neon branch created from production**.
   That gives the same data, the same PostgreSQL version and the same roles
   without exposing the live branch.
2. Apply to `production` only after the branch rehearsal, a fresh snapshot and
   an explicit operator approval.

Do **not** use a completely separate staging database for the first evidence
run: the ledger, the cap and the approval rows must live in the same database
the application uses, or the run proves nothing about production. A branch is
the right isolation for the rehearsal; production is the right target for the
run.

## 3. Does the migration match the application schema?

Yes for the objects it creates. `phase0-migration.sql` was generated from
`prisma/schema.prisma` with `prisma migrate diff`, and every model, column, enum
value, relation and index in the Phase 0 portion is present.

| Check | Result |
|---|---|
| Tables | 10/10: `Source`, `Section`, `Chunk`, `Candidate`, `Feedback`, `RenderJob`, `Approval`, `QuotaLedger`, `Artifact`, `AuditEvent` |
| Enums | 8/8, with the same values as `schema.prisma` |
| Foreign keys | 13, all `ON DELETE CASCADE` except `Clip.candidateId` and `AuditEvent.sourceId` (`SET NULL`) |
| Indexes | 11, including the unique keys `Source(userId, kind, providerId)`, `Section(sourceId, index)`, `Chunk(sourceId, index)`, `QuotaLedger(provider, periodStart)` |
| `Clip.candidateId` | nullable `TEXT`, FK to `Candidate(id)`, `ON DELETE SET NULL`, indexed |
| Defaults | match the schema (`PENDING`, `0`, `now()`, `Decimal(10,4)`) |

The migration is **additive**: it creates tables and one nullable column. It
does not drop or rename anything in the seven existing tables.

## 4. Risks and gaps

### 4.1 Not idempotent

There is no `IF NOT EXISTS`. Re-running the file after a partial apply fails on
the first existing object. Apply it **inside one transaction** so a failure
leaves no half-schema:

```sql
BEGIN;
\i phase0-migration.sql
COMMIT;
```

If PostgreSQL aborts, issue `ROLLBACK` before investigating.

### 4.2 No transaction wrapper in the file itself

The generated script is a sequence of statements with no `BEGIN`/`COMMIT`. The
operator must wrap it. Do not paste it statement-by-statement into a console
that autocommits.

### 4.3 `Chunk.observationsKey` — closed on 2026-12-06

`src/server/chunk-store.ts` used to carry `observationsKey: null` with a comment
saying the column was a future migration, so a worker's validated
`ChunkObservations` key could be reported but never persisted. The column is now
in `schema.prisma`, in this DDL (`"observationsKey" TEXT`, nullable, after
`wordCount`) and in the rehearsal's column assertions, and `commitCompleted`
writes it. It stays nullable because a worker without scene detection still
produces a valid transcript-only chunk.

This changed the reviewed column list, not the statement count (still 43), so
re-run `npm run db:rehearse:phase0` on a disposable branch before applying: the
rehearsal asserts the `Chunk` column set (now the 22 original columns plus
`observationsKey`, `draftedAt` and `draftError`) and every nullability.

`draftedAt` is the first pass's bookkeeping: null means drafting still owes this
chunk work, and the source trim refuses to run while any verified chunk is null.
`draftError` keeps the refusal text so the operator can see why a chunk produced
nothing; both are cleared on a successful draft.

### 4.4 `Artifact.chunkId` has no foreign key

The schema models `chunkId String?` without a relation, so the DDL has no FK for
it either. Artifacts can outlive a deleted chunk; that may be intentional for
retention, but it should be a documented decision, not an accident.

### 4.5 Prisma history baseline

After the SQL is applied, the database will have the tables but no row in
`_prisma_migrations`. `prisma migrate dev` would see drift and may offer to
reset. Create the baseline directory and mark it applied with
`prisma migrate resolve --applied 0001_phase0_pipeline` (see
`ai-podcast-clipper-frontend/prisma/migrations/README.md`). The rehearsal
script's `--baseline` flag does both steps on the branch. Do not run
`migrate dev` against production.

### 4.6 Production writes still require a human

The migration is schema-only, but it is still a production write. The runbook
requires a snapshot and an explicit approval before it is applied. This review
does not authorize it.

## 5. Verification after the rehearsal

### 5.1 Automated rehearsal (branch only)

`scripts/rehearse-phase0.ts` performs the rehearsal reproducibly. It refuses to
target `DATABASE_URL`, applies the 43 statements inside one transaction, checks
the catalogue, and rolls back by default:

```bash
# from ai-podcast-clipper-frontend/, with a branch URL in REHEARSAL_DATABASE_URL
npm run db:rehearse:phase0            # plan only; contacts nothing
npm run db:rehearse:phase0 -- --apply # apply, assert, roll back
```

The assertions cover all 10 tables, all 8 enums (values and order), all 11
indexes (table and uniqueness), all 13 foreign keys (endpoints and `ON DELETE`),
and every Phase 0 column's nullability. It also checks that the existing
`User`, `UploadedFile` and `Clip` row counts are unchanged.

To keep the schema on a disposable branch and record the Prisma baseline:

```bash
npm run db:rehearse:phase0 -- --apply --keep --baseline
```

`--baseline` writes/verifies
`prisma/migrations/0001_phase0_pipeline/migration.sql`, runs
`prisma migrate resolve --applied 0001_phase0_pipeline`, checks
`prisma migrate status`, and runs `prisma migrate diff` against
`prisma/schema.prisma`. A non-zero diff is a failure. It never runs `db push` or
`migrate dev`.

The script never prints credentials, and it refuses a URL that is identical to
`DATABASE_URL`, resolves to the same host/database, or contains
`br-tiny-breeze-bbu61plm` or `lingering-bird-33477939`.

### 5.2 Manual queries

Run these read-only queries on the branch and compare with the expected counts:

```sql
select count(*) from information_schema.tables
 where table_schema = 'public';
-- expected: 17 (7 existing + 10 new)

select typname from pg_type where typtype = 'e' order by typname;
-- expected: the 8 Phase 0 enums

select conname from pg_constraint
 where contype = 'f' and connamespace = 'public'::regnamespace
 order by conname;
-- expected: the 13 new FKs plus the existing ones

select indexname from pg_indexes
 where schemaname = 'public' and tablename in
   ('Source','Section','Chunk','Candidate','RenderJob','Approval','QuotaLedger','Artifact','Clip')
 order by indexname;

select column_name, is_nullable from information_schema.columns
 where table_name = 'Clip' and column_name = 'candidateId';
-- expected: candidateId | YES
```

Also confirm the existing rows are untouched:

```sql
select count(*) from "User";          -- 1
select count(*) from "UploadedFile";  -- 1
select count(*) from "Clip";          -- the pre-migration count
```

## 6. Future migration management

See `ai-podcast-clipper-frontend/prisma/migrations/README.md`. In short:

- `prisma migrate dev` only against a branch or local database;
- commit the generated SQL;
- `prisma migrate deploy` for production, after a snapshot;
- never `prisma db push` against production;
- `npm run db:generate` is now `prisma generate`, not a migration.
