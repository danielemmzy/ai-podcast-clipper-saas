# Release candidate 1 — checklist and rollback

**Last updated:** 2026-12-16
**Scope:** operator-only AI Podcast Clipper. No public signup, no billing UI.

This checklist separates three different states. Do not treat one as another.

| State | Meaning |
|---|---|
| **Verified locally** | Ran in this environment and passed. |
| **External infrastructure / credentials required** | Cannot be proven locally; needs a real account, credential, network or deployed service. |
| **Explicit operator authorization required** | May spend money, change production data or contact third parties. Never run without written operator approval. |

## 1. Verified locally

Run these before every release commit:

```bash
cd ai-podcast-clipper-frontend
npm test                      # unit, server, pipeline and simulated e2e tests
npx tsc --noEmit              # type check
npm run lint                  # lint (3 pre-existing warnings in generation.ts, inngest/functions.ts, render.ts)
npm run build                 # production build
```

Real local checks:

```bash
cd ai-podcast-clipper-frontend
# Real PostgreSQL integration suite against a disposable database only.
# TEST_DATABASE_URL=postgresql://... npm run test:postgres

# Real FFmpeg render path with a scripted provider and fake upload.
CAPTION_FONT_FALLBACK_FAMILY=Impact CAPTION_FONT_FALLBACK_DIR=C:/Windows/Fonts npm run simulate:operator

# Read-only evaluation-sheet validation. Default mode never calls Gemini.
npm run eval:report
```

Verified on 2026-12-16:

- Unit/integration suite: 1446 passed, 0 failed, 1 skipped because `TEST_DATABASE_URL` was unset.
- Real PostgreSQL suite on a disposable PostgreSQL 16 container: 16 passed, 0 failed (including concurrent replay of one measured Modal run recording spend once). Container removed after the run.
- Type check: passed.
- Production build: passed. Lint: exit 0 with 3 pre-existing warnings.
- Operator simulation with real FFmpeg: passed, including deterministic failure/recovery scenarios (worker failure, retry backoff, stale claim, exhausted chunk, chunk/draft retry plans, render failure retry, upload failure). Uses the explicit Impact font fallback; Anton is not installed.
- Evaluation report: read-only sheet validation passed; no real reviewed labels exist, so it reports insufficient real-world evidence and makes no quality claim.
- Local browser QA: authentication flow checked earlier at 390×844 with no unlabelled controls, console errors or horizontal overflow. The changes in this session have not been visually re-checked in a browser.

Known local gaps:

- Keyboard operation of the upload control and a real private-storage upload flow were not manually verified.
- Production-schema migration rehearsal against an actual production backup/branch has not been done. The base and Phase 0 migrations were verified earlier on a disposable PostgreSQL 16 database and fresh/existing schemas only.
- No real Gemini call, Twitch request, Modal GPU dispatch or Stripe live transaction has been run in this session.

## 2. External infrastructure / credentials required

Confirm each item in the target environment before release:

- **Neon / PostgreSQL**: production `DATABASE_URL` and `DATABASE_URL_UNPOOLED`; backup or branch created from the current production schema; `prisma migrate status` clean after approved migration.
- **Backblaze B2**: private bucket, application key scoped to it, CORS for direct uploads, lifecycle/retention policy for temp and source objects. Confirm upload HEAD verification and signed playback against the real bucket.
- **Modal worker**: worker image deployed from the reviewed backend revision, health endpoint reachable with its token, current month dashboard balance observed fresh (not stale), budget anchor `2026-12-01T00:00:00Z`, `$30` monthly credits, `$24` hard cap, `$6` reserve, `$22` project ceiling unchanged.
- **Inngest**: app synced to the target environment, function URLs and signing keys correct, events flowing to production handlers.
- **Gemini**: `GEMINI_API_KEY` and explicit `GEMINI_ANALYSIS_CONSENT=true`; verify a single capped request before enabling operator runs.
- **Twitch chat (optional)**: `TWITCH_CLIENT_ID` and one approved verification request. Chat evidence is optional; absence must remain non-fatal.
- **Font (O-03)**: licensed Anton font present in the expected asset directory. Until then captioned render refuses, or an explicit fallback is configured for local simulation only.
- **Evaluation inputs**: eight operator-approved real source URLs and human-reviewed highlight labels. Synthetic fixtures are test math only and must never be reported as content quality.
- **Health checks**: `/api/health` and `/api/ready` distinguish database, storage, worker, Inngest and pipeline readiness; confirm a partial failure reports unhealthy/degraded honestly.

## 3. Explicit operator authorization required

Do not run these without a recorded decision from the operator:

- Applying any migration to production Neon.
- Dispatching paid Modal GPU runs or changing budget limits/anchor.
- Running paid Gemini discovery on real sources.
- Processing real Twitch VODs or making live Twitch requests.
- Creating or capturing live Stripe payments.
- Downloading or bundling third-party fonts.
- Deploying frontend, worker or Inngest changes.
- Using production data for QA instead of a disposable database.

## 4. Migration rehearsal and rollback

The repository baseline is:

- `prisma/migrations/0000_base_schema`
- `prisma/migrations/0001_phase0_pipeline`

Earlier sessions verified both on a disposable PostgreSQL 16 container, including fresh databases and databases with pre-existing baseline tables. That is a schema rehearsal, **not** a production snapshot. A hand-built fixture must never be described as a production copy.

Safe rehearsal sequence:

1. Create a Neon branch or restore a backup of production. Never point `DATABASE_URL` at production.
2. On the branch, run:

   ```bash
   cd ai-podcast-clipper-frontend
   npx prisma migrate diff --from-url "$BRANCH_DATABASE_URL" \
     --to-schema-datamodel prisma/schema.prisma --exit-code
   npx prisma migrate status
   ```

   Resolve baseline rows only after confirming the baseline tables actually exist.
3. Rehearse on a second disposable copy first. Run `prisma migrate deploy` (or the documented Phase 0 rehearsal script for pre-baseline databases) and record the exact output.
4. Snapshot production immediately before the approved apply.
5. Apply the same reviewed migration inside the approved deployment window.
6. Verify with `prisma migrate status`, `prisma migrate diff --exit-code`, and a read-only application smoke test.

Rollback:

- Application rollback: deploy the previous reviewed image and keep the schema. Migrations are additive; do not drop columns or tables during a routine rollback.
- Database rollback: if the migration fails mid-way, stop workers and restore the pre-apply Neon snapshot/branch. Do not run reverse SQL by hand without a reviewed plan.
- Worker/queue rollback: pause the queue and worker dispatch before restoring the database. Failed or stale render jobs remain recoverable through the render queue's stale-claim and retry paths; never delete artifacts without a recorded reason.
- Record the incident time, deployed commit, migration ID, snapshot ID and the exact commands run.

## 5. Release assessment

The release candidate is **not cleared for production** until every external item in section 2 is confirmed and the production-schema rehearsal in section 4 is recorded. The local engineering surface is strong: test suite, type check, build, real FFmpeg simulation, failure recovery scenarios and read-only evaluation validation pass. Remaining release risk is external integration and authorization, not an unverified local code path.
