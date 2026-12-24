# Prisma migrations

There are two migrations:

| Migration | Contents |
|---|---|
| `0000_base_schema` | The seven original Auth.js/app tables (`User`, `Account`, `Session`, `Post`, `UploadedFile`, `Clip`, `VerificationToken`). Generated from the original schema. |
| `0001_phase0_pipeline` | The Phase 0 pipeline tables, enums, indexes, foreign keys and nullable `Clip.candidateId`. |

## Production baseline: verify first, do not assume

The production database already has the seven base tables. Its
`_prisma_migrations` history may contain only `0001_phase0_pipeline` (if Phase 0
was applied before `0000_base_schema` existed) or neither row. Confirm the
actual state with read-only SQL before running any migration command:

```sql
SELECT tablename
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

SELECT migration_name, finished_at, rolled_back_at, applied_steps_count
FROM _prisma_migrations
ORDER BY migration_name;
```

Use a disposable Neon branch or verified backup for the rehearsal. Never run
`prisma migrate resolve`, `prisma migrate deploy`, `prisma db push` or any DDL
against production without explicit operator authorization.

### If the base tables exist and `0001` is already recorded

```bash
cd ai-podcast-clipper-frontend
# Run only after confirming the seven base tables already exist.
npx prisma migrate resolve --applied 0000_base_schema
npx prisma migrate status
npm run db:migrate:deploy
```

### If the base tables exist and no migration history exists

```bash
cd ai-podcast-clipper-frontend
npx prisma migrate resolve --applied 0000_base_schema
npm run db:migrate:deploy
npx prisma migrate status
npx prisma migrate diff --from-url "$DATABASE_URL_UNPOOLED" \
  --to-schema-datamodel prisma/schema.prisma --exit-code
```

### If the database is empty

`npm run db:migrate:deploy` applies `0000` then `0001` in order. A second run is
a no-op.

## Rehearsal evidence (2026-12-18)

A disposable PostgreSQL 16 container was used to verify the migration paths.
This is a fixture rehearsal, **not** a production-schema snapshot:

- Fresh database: `0000` then `0001` applied; second deploy no-op; `migrate
  status` clean; `migrate diff --exit-code` reported no difference.
- Existing base tables only: `0000` SQL applied first, then `resolve --applied
  0000_base_schema`, then `deploy` applied `0001`; second deploy no-op; status
  and diff clean.
- Existing base + Phase 0 tables with `0001` recorded: `resolve --applied
  0000_base_schema` then `deploy` was a no-op; status and diff clean.
- Wrong order (base + Phase 0 tables, only `0001` recorded, then `deploy`):
  failed with `P3018` / `relation "Post" already exists`. This proves
  `0000_base_schema` must be resolved before deploy on that database.

The real production-schema snapshot rehearsal is **blocked**: the Neon project
listed only the `production` branch (`br-tiny-breeze-bbu61plm`, state
`archived`) and no disposable branch existed. Creating a branch or snapshot
requires explicit operator authorization and may change production
infrastructure. Do not describe the fixture rehearsal above as production
validation.

### Live read-only Neon inspection — 2026-12-19

Checked with the installed Neon CLI/API in read-only mode (no branch, snapshot,
restore, compute or write was created):

- Project `lingering-bird-33477939` (`ai-podcast-clipper`), PostgreSQL 18,
  region `aws-us-east-1`, plan `free_v3`, branch limit 10.
- Only branch: `br-tiny-breeze-bbu61plm` (`production`, primary/default,
  protected `false`), state `archived` since `2026-12-17T05:52:52Z`, logical
  size `32,948,224` bytes, history retention 21,600 s (6 h).
- No snapshots (`/snapshots` returned an empty list) and no backup schedule
  (`/branches/.../backup_schedule` returned an empty schedule).
- One compute endpoint `ep-holy-sunset-bbyy9ha6`, currently idle/suspended with
  a read-write role; the branch auto-unarchived on the previous read-only
  `SELECT 1` and re-archived afterwards, so any connection can briefly wake the
  production branch.
- Creating a disposable branch from `production` is possible within the branch
  limit and does not write production data, but it may unarchive/attach the
  production branch and needs explicit operator approval. Proposed operation:
  `POST /projects/lingering-bird-33477939/branches` with
  `{"branch":{"parent_id":"br-tiny-breeze-bbu61plm","name":"migration-rehearsal-2026-12-19"}}`
  (plus `suspend_timeout_seconds` to limit wake time). No branch was created;
  approval is pending.

### Re-check — 2026-12-20

A second read-only `neon branches list` call returned the same single branch
`br-tiny-breeze-bbu61plm` (`production`, `current_state: "archived"`, logical
size `32948224`, primary/default, not protected) and no snapshots. No branch,
snapshot, restore or compute write was created. The proposed
`migration-rehearsal-2026-12-19` branch request and its later cleanup deletion
remain unapproved; do not retry the create call without explicit written
approval.

Re-checked read-only again during the V1 completion push (2026-12-20): still one
archived `production` branch, same logical size, no snapshots. Cost, impact and
procedure are unchanged. The branch was not created; the approval request above
remains pending and deletion still needs separate approval.

### Real production-schema rehearsal — Neon disposable branch (2026-12-24)

Under the operator's written authorization, the disposable Neon branch was used
and then deleted. No connection was made to the production branch and no
production data, schema or migration history was written.

- **Branch:** `migration-rehearsal-2026-12-19`, ID
  `br-crimson-heart-bb9hwacc`, parent `br-tiny-breeze-bbu61plm`, endpoint
  `ep-lively-mud-bbpz6wjq`; created `2026-12-20T08:09:29Z` (present at the start
  of this session; only this branch's endpoint was used). An earlier attempt
  `br-ancient-tooth-bbvn4pog` was already absent from the branch list.
- **Existing-baseline path (production copy, `neondb` on the branch):**
  `_prisma_migrations` records both `0000_base_schema` and
  `0001_phase0_pipeline` finished with no rollback; `prisma migrate deploy`
  reported no pending migrations (exit 0); `prisma migrate status` reported the
  schema up to date (exit 0); `prisma migrate diff --exit-code` reported no
  difference (exit 0). The copied branch data held 1 User and 1 Source; this
  session did not change them.
- **Fresh-database path (`rehearsal_fresh` on the branch):** empty database;
  `prisma migrate deploy` applied `0000_base_schema` then `0001_phase0_pipeline`
  in order (exit 0); a second deploy was a no-op (exit 0); status up to date;
  `migrate diff --exit-code` reported no difference (exit 0). Prisma application
  queries against the resulting schema succeeded.
- **Existing base-tables-only path (`rehearsal_base_only` on the branch):**
  the seven base tables existed with no `_prisma_migrations` table; `prisma
  migrate resolve --applied 0000_base_schema` recorded the baseline, then
  `prisma migrate deploy` applied only `0001_phase0_pipeline` (exit 0); the
  second deploy was a no-op (exit 0); status up to date; `migrate diff
  --exit-code` reported no difference (exit 0). Prisma application queries
  succeeded.
- **Schema consistency:** all three databases have an identical schema hash
  (`bf4d3d630e94afe8`): 18 tables (17 application tables plus
  `_prisma_migrations`), 8 enums, 36 indexes and 149 constraints (excluding
  `_prisma_migrations`).
- **Operational note:** a `prisma migrate deploy` attempt hit `P1002` because an
  idle session from an earlier attempt still held the migration advisory lock.
  The branch-only idle sessions were terminated and the same command succeeded
  (exit 0). This was a transient connection-lock condition, not a migration
  defect. No migration SQL was changed.
- **Cleanup:** `neon branches delete br-crimson-heart-bb9hwacc` succeeded
  (exit 0). `neon branches list` then showed only `br-tiny-breeze-bbu61plm`
  (`production`, `current_state: ready`, created `2026-11-16T05:43:58Z`,
  logical size `31.4 MiB`). Production was not migrated, repaired or otherwise
  modified. Applying `0001_phase0_pipeline` (if ever pending) to production
  still requires a pre-apply snapshot and an approved deployment window.

## Rules

1. **Never run `prisma db push` against production.** It is not a migration:
   it has no history, no review artifact and no safe rollback story.
2. **Never point `prisma migrate dev` at production.** It can reset the database
   when it detects drift. Use a branch or a local database.
3. Every schema change lands as a reviewed SQL file under
   `prisma/migrations/<timestamp>_<name>/migration.sql`, committed with the
   schema change.
4. Production applies migrations with `prisma migrate deploy` only, after a
   snapshot and a branch rehearsal.
5. The $24 Modal cap and the O-01 credit-period anchor are **not** schema
   migrations. Do not bundle them into one.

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
no `_prisma_migrations` row will see drift. That is why the baseline uses
`migrate resolve --applied` to create the history row rather than `migrate dev`.
