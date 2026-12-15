# Prisma migrations

There are two migrations:

| Migration | Contents |
|---|---|
| `0000_base_schema` | The seven original Auth.js/app tables (`User`, `Account`, `Session`, `Post`, `UploadedFile`, `Clip`, `VerificationToken`). Generated from the original schema. |
| `0001_phase0_pipeline` | The Phase 0 pipeline tables, enums, indexes, foreign keys and nullable `Clip.candidateId`. |

## Baseline for an existing production database

Production already has the seven base tables and has `0001_phase0_pipeline`
recorded as applied. When `0000_base_schema` is added, production must record it
as already applied **before** the next `prisma migrate deploy`:

```bash
cd ai-podcast-clipper-frontend
# Run only after confirming the seven base tables already exist.
npx prisma migrate resolve --applied 0000_base_schema
npx prisma migrate status
npm run db:migrate:deploy
```

Do not let `migrate deploy` run `0000_base_schema` on a database that already has
those tables; it would fail on the existing objects. For a **new empty
database**, `npm run db:migrate:deploy` applies `0000` then `0001` in order, and
a second run is a no-op. Both paths were verified against disposable PostgreSQL
16 with no schema drift.

## Rules

1. **Never run `prisma db push` against production.** It is not a migration:
   it has no history, no review artifact and no safe rollback story. It is kept
   as a script only because an existing local workflow uses it.
2. **Never point `prisma migrate dev` at production.** It can reset the database
   when it detects drift. Use a branch or a local database.
3. Every schema change lands as a reviewed SQL file under
   `prisma/migrations/<timestamp>_<name>/migration.sql`, committed with the
   schema change.
4. Production applies migrations with `prisma migrate deploy` only, after a
   snapshot and a branch rehearsal.
5. The $24 Modal cap and the O-01 credit-period anchor are **not** schema
   migrations. Do not bundle them into one.

## Phase 0 baseline (not applied yet)

The prepared DDL is `../phase0-migration.sql` at the repository root. It adds:

- 10 tables: `Source`, `Section`, `Chunk`, `Candidate`, `Feedback`, `RenderJob`,
  `Approval`, `QuotaLedger`, `Artifact`, `AuditEvent`;
- 8 enums: `SourceKind`, `StorageMode`, `SourceStatus`, `SectionStatus`,
  `ChunkStatus`, `CandidateStatus`, `RenderStatus`, `ApprovalKind`;
- a nullable `Clip.candidateId`;
- 13 foreign keys and 11 indexes.

It matches the current `schema.prisma` for those objects. Known gaps are listed
in `../../docs/PHASE0-MIGRATION-REVIEW.md`; read that before applying it.

### Safe sequence

1. Take a Neon snapshot of `production` (or create a branch from it).
2. Rehearse on the branch with the script. It applies the 43 statements inside
   one transaction, asserts tables/enums/indexes/FKs/nullables, and rolls back:

   ```bash
   cd ai-podcast-clipper-frontend
   export REHEARSAL_DATABASE_URL='<branch connection string>'
   npm run db:rehearse:phase0            # plan only; contacts nothing
   npm run db:rehearse:phase0 -- --apply # apply, assert, roll back
   ```

   The script refuses a URL that equals `DATABASE_URL` or carries a production
   identifier. It never prints credentials.

   Manual fallback (if you cannot run Node against the branch):

   ```sql
   BEGIN;
   \i phase0-migration.sql
   COMMIT;
   ```

3. To keep the schema and record the Prisma baseline on the disposable branch:

   ```bash
   npm run db:rehearse:phase0 -- --apply --keep --baseline
   ```

   This writes/verifies `0001_phase0_pipeline/migration.sql`, runs
   `prisma migrate resolve --applied`, checks `migrate status`, and fails on any
   `migrate diff` against `prisma/schema.prisma`. It does not use `db push` or
   `migrate dev`.
4. If the rehearsal fails, roll back (or let the script roll back) and fix the
   SQL. Do not edit production.
5. Snapshot production again immediately before the real apply.
6. Apply the same SQL to production inside one transaction.
7. On production, record the same baseline only after the apply:

   ```bash
   mkdir -p prisma/migrations/0001_phase0_pipeline
   cp ../phase0-migration.sql prisma/migrations/0001_phase0_pipeline/migration.sql
   npx prisma migrate resolve --applied 0001_phase0_pipeline
   ```

   `resolve --applied` records the history row without re-running the SQL.
   Confirm with `npx prisma migrate status`.

## Future changes

```bash
# 1. Edit prisma/schema.prisma
# 2. Generate a reviewable migration against a dev branch
npm run db:migrate:dev -- --name add_chunk_observations_key
# 3. Commit schema.prisma + prisma/migrations/<timestamp>_.../migration.sql
# 4. Rehearse on a branch, then apply
npm run db:migrate:status
npm run db:migrate:deploy
```

`npm run db:generate` is **`prisma generate`**, not a migration. The old script
ran `prisma migrate dev`, which was a footgun.

## Baseline caveat

`prisma migrate dev` against a database that already has the Phase 0 tables but
no `_prisma_migrations` row will see drift. That is why step 7 uses
`migrate resolve --applied` to create the baseline rather than `migrate dev`.

For a database with the base tables but no migration history, resolve both
baselines only after verifying the objects exist:

```bash
npx prisma migrate resolve --applied 0000_base_schema
npx prisma migrate resolve --applied 0001_phase0_pipeline
npx prisma migrate deploy
npx prisma migrate diff --from-url "$DATABASE_URL_UNPOOLED" --to-schema-datamodel prisma/schema.prisma --exit-code
```
