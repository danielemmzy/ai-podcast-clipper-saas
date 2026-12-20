# Release candidate 1 — checklist and rollback

**Last updated:** 2026-12-20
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
npm run eval:report -- --json

# Read-only integration configuration check; prints no secret values.
node scripts/check-integrations.mjs

# Local browser QA (requires a seeded local database and local dev server).
# QA_BASE_URL=http://127.0.0.1:3102 QA_VIEWPORT=mobile QA_PASSWORD=... \
#   node scripts/browser-release-qa.mjs
```

Verified on 2026-12-20 (latest session), retaining 2026-12-19 and 2026-12-18
checks:

- Unit/integration suite: **1,506 tests, 1,505 passed, 0 failed, 1 skipped**
  (PostgreSQL integration file skipped when `TEST_DATABASE_URL` is unset).
- Real PostgreSQL suite on a disposable PostgreSQL 16 container: **17 passed,
  0 failed**. Includes the upload begin/confirm lifecycle, concurrent
  confirmation, idempotent measured Modal spend, budget lock, Stripe replay and
  render-queue owner scoping. The container was removed after the run.
- Type check: exit 0. Lint: exit 0 with the same 3 pre-existing warnings.
  Production build: exit 0.
- Operator simulation with real FFmpeg: exit 0, 2 candidates, 1080×1920,
  30.5 s clip, all 11 resilience checks true. Uses the explicit Impact font
  fallback; Anton is not installed.
- Evaluation report: exit 0, `sheet valid: true`, 0 runnable, 0 deferred,
  0 slots with reviewed highlights, 0 real candidate labels, 9 missing label
  slots listed by id/category, synthetic fixture counted separately and
  excluded, and explicit insufficient real-world evidence message.
- `npm run eval:labels`: exit 0, template valid, 0 real labels.
- `npm run release:preflight`: exit 0, `ok: true`, no local structural
  blockers, and explicit external blockers (migration rehearsal, fresh
  balance, isolated B2, Gemini, Twitch, Inngest cloud, Stripe, Modal worker,
  `dispatch-preflight`, real labels, deployment). The JSON `summary` separates
  local structural checks, external validation and explicit authorization. It
  reports Stripe placeholder/missing/duplicate settings, rejects isolated B2
  test values equal to production values, and lists local dispatch blockers
  (`dispatchAllowed: false`). Prints no secret values.
- Migration fixture test suite: 18 passed, 0 failed. Authenticated Chrome QA was
  not repeated this session because no UI component changed; the previous
  mobile/desktop QA evidence remains valid for the reviewed UI.
- Security and contract regressions from this session: signing/presign/probe
  and queue error descriptions redact storage credentials and signed URLs;
  Twitch provider pasted output is redacted before classification; render
  queue drain/list is scoped to the signed-in owner both in unit tests and on
  real PostgreSQL; Stripe async payment success, multi-line refusal,
  refund/dispute acknowledgement and price-config checks are covered; eval
  label categories reject unknown values with `INVALID_CATEGORY`.
- **Authenticated browser QA** on local seeded data with fake local storage and
  fake local Inngest, at **390×844 mobile** and **1440×900 desktop**:
  protected-route redirect, invalid login, valid login, session persistence,
  logout, upload keyboard focus/Enter/Space, invalid/empty file validation,
  rights gate, loading state, duplicate-submit disabled state, failed PUT
  recovery, failed HEAD confirmation retry without a second PUT, drag and drop,
  review chunk attempts/max attempts/timestamps/exhausted guidance, failed and
  queued render states, edit cancel/save, approval invalidation after edit,
  approve, reject, failed-chunk retry, usage/budget display, operator and public
  health responses, and no secret leakage. Both viewports had 0 uncaught
  exceptions, 0 console errors, 0 failed network requests, 0 unlabelled
  interactive controls and no horizontal overflow.
- **Storage lifecycle** was verified with a deterministic fake S3 endpoint and
  real local PostgreSQL: presigned PUT expiry is 600 s, ownership is enforced,
  a failed PUT creates no READY source, a failed HEAD cannot create an artifact,
  retry verification does not repeat the PUT, duplicate confirmation creates one
  artifact, and storage errors redact signed URLs and credentials. **No real
  isolated B2 bucket was used.**
- **Migration fixture rehearsal** on disposable PostgreSQL 16: fresh deploy
  (`0000`+`0001`), existing base-only baseline (`resolve 0000` then deploy
  `0001`), existing base+Phase 0 baseline (`resolve 0000` then no-op deploy),
  repeated deploy no-op, clean `migrate status`, clean `migrate diff`, and a
  wrong-order failure (`P3018`, `relation "Post" already exists`). This is a
  fixture rehearsal, **not** a production-schema snapshot.
- **Neon read-only inspection** on 2026-12-19: project
  `lingering-bird-33477939`, plan `free_v3`, only branch
  `br-tiny-breeze-bbu61plm` (`production`, archived since 2026-12-17),
  logical size ~32.9 MB, no snapshots, no backup schedule, one suspended
  read-write endpoint. No branch/snapshot/restore was created. Proposed
  disposable branch operation is recorded in `prisma/migrations/README.md` and
  awaits explicit approval.
- **Budget dispatch gate hardening**: normal Inngest dispatch now passes the
  balance observation time and the project ceiling. A missing, unparseable or
  >30-minute-old balance blocks dispatch before ledger read/approval consume;
  the $22 ceiling is enforced even when the dashboard balance is larger.
- **Gemini client hardening**: per-request 60 s timeout with abort, provider
  error detail redacts API keys/credential shapes, no automatic retry, key
  format validation; consent/key gates verified to make zero network calls.
- **Twitch contract tests**: 12 deterministic mocked tests cover valid/missing/
  private/subscriber/DRM/rate-limited/outage/timeout/malformed VOD responses and
  chat replay unavailability.
- **Inngest contracts**: event payload schemas extracted and tested; function
  definitions, retries, concurrency, cron and gate wiring checked.
- **Evaluation labels workflow**: `fixtures/reviewed-labels.json` +
  `src/lib/pipeline/eval-labels.ts` + `scripts/eval-labels.ts` support
  sourceRef/candidateId/label/reason/category/provenance, duplicate detection,
  validation, deterministic export/import and real-vs-synthetic separation.
- **Storage error/lifecycle unit tests**: added 6 deterministic tests for
  upload begin/redaction alongside the real PostgreSQL lifecycle suite.
- **Release preflight** (`scripts/release-preflight.mjs`): read-only local gate
  report with no network calls and no secret output.

Defects fixed in the 2026-12-20 hardening session:

- Render queue drain/list was not scoped by owner `userId`; a signed-in user
  could trigger/process queued jobs from another user's candidates. Store,
  service, runner and action now filter by `source.userId` and retain a
  cross-user isolation assertion in the real PostgreSQL suite.
- Signing, presign, source-probe and queue errors could include storage
  credentials or signed URLs; all now pass through the storage sanitizer.
  Twitch yt-dlp failure text is redacted before classification.
- Stripe webhook ignored delayed async payment success, could trust a
  multi-line checkout session, and did not validate pack price configuration.
  It now handles `checkout.session.async_payment_succeeded`, refuses
  multi-line sessions without granting credits, and reports missing,
  placeholder or duplicate pack price ids. Refund/dispute events are
  acknowledged without automatic credit deduction (manual operator policy).
- Evaluation labels accepted unknown category strings. They now validate
  against the nine slot categories.
- Release preflight now has a `dispatch-preflight` gate with local blockers,
  an isolated B2 variable check that rejects production reuse, Stripe
  configuration problems, and an Inngest `INNGEST_SIGNING_KEY` check.

Defects fixed in the 2026-12-18 session:

- Dashboard date formatting used locale-dependent `toLocaleDateString()`,
  causing a server/client hydration mismatch and broken React handlers. Replaced
  with deterministic UTC date formatting.
- Invalid/empty file selection through the dropzone produced no visible
  validation message. Added `onDropRejected` handling through the same reducer.
- Upload begin logic was extracted to `src/server/upload-begin.ts` with an
  injected signer so the lifecycle is testable without real storage.
- Storage error messages are sanitized before returning to clients.
- PostgreSQL integration tests now use unique future periods and clean up their
  own ledger/audit rows, so repeated runs are isolated.

Known local gaps:

- Real private-storage upload against an isolated B2 bucket was not run; no
  isolated B2 test bucket/key variables (`B2_TEST_BUCKET_NAME`,
  `B2_TEST_ACCESS_KEY_ID`, `B2_TEST_SECRET_ACCESS_KEY`) are configured. The
  production bucket was not contacted or modified.
- Production-schema migration rehearsal against an actual production
  backup/branch was not run; the only branch is archived and has no snapshot.
  The branch-creation request remains unapproved.
- No real Gemini call, Twitch request, Modal GPU dispatch or Stripe live
  transaction was run. Stripe keys are still placeholders; Inngest has no
  cloud event or signing key.
- No real reviewed evaluation URLs or candidate labels have been supplied.
- Keyboard testing covered the upload dropzone and account menu; it was not a
  full screen-reader audit.

## 2. External infrastructure / credentials required

Confirm each item in the target environment before release:

- **Neon / PostgreSQL**: production `DATABASE_URL` and `DATABASE_URL_UNPOOLED`;
  a disposable branch or verified backup created from the current production
  schema; read-only verification of `_prisma_migrations` and existing tables;
  `prisma migrate status` clean after the approved migration. On 2026-12-19 the
  Neon project listed only the `production` branch
  (`br-tiny-breeze-bbu61plm`, state `archived`), with no snapshots and no
  backup schedule. No branch or snapshot was created. Creating a branch from
  the archived production branch can briefly wake production and needs explicit
  approval; proposed name `migration-rehearsal-2026-12-19`.
- **Backblaze B2**: private bucket, application key scoped to it, CORS for
  direct uploads, lifecycle/retention policy for temp and source objects.
  Confirm upload HEAD verification and signed playback against the real bucket.
  Isolated verification needs a separate private test bucket and restricted key
  set through `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
  `B2_TEST_SECRET_ACCESS_KEY`; none are configured, production values must not
  be reused (preflight rejects this), and live testing needs explicit approval.
- **Modal worker**: worker image deployed from the reviewed backend revision,
  health endpoint reachable with its token, current month dashboard balance
  observed fresh (not stale), budget anchor `2026-12-01T00:00:00Z`, `$30`
  monthly credits, `$24` hard cap, `$6` reserve, `$22` project ceiling
  unchanged. Current local balance observation is stale (about 15,030 minutes
  old on 2026-12-19), so dispatch is blocked.
- **Inngest**: app synced to the target environment, function URLs and signing
  keys correct, events flowing to production handlers. Local config has
  `INNGEST_DEV=1` and no `INNGEST_EVENT_KEY` or `INNGEST_SIGNING_KEY`.
- **Gemini**: `GEMINI_API_KEY` and explicit `GEMINI_ANALYSIS_CONSENT=true`;
  verify a single capped request before enabling operator runs. Both are
  currently missing locally.
- **Twitch chat (optional)**: `TWITCH_CLIENT_ID` and one approved verification
  request. Chat evidence is optional; absence must remain non-fatal. Currently
  missing locally.
- **Stripe**: local keys are placeholders; test/live `sk_test_`/`pk_test_`,
  `whsec_` and distinct price IDs for the three packs must be supplied for the
  target environment. Refund/dispute events are acknowledged without automatic
  credit deduction; any clawback is a manual operator adjustment. No live or
  test-mode transaction was run.
- **Font (O-03)**: licensed Anton font present in the expected asset directory.
  Until then captioned render refuses, or an explicit fallback is configured for
  local simulation only.
- **Evaluation inputs**: eight operator-approved real source URLs and
  human-reviewed highlight/candidate labels with `reviewedBy`/`reviewedAt`
  provenance (`fixtures/reviewed-labels.json`). See
  `ai-podcast-clipper-frontend/fixtures/README.md`. Synthetic fixtures are
  test math only and must never be reported as content quality.
- **Health checks**: `/api/health` distinguishes database, storage, worker,
  Inngest and pipeline readiness. Local browser QA confirmed the public response
  exposes only status/ready/checkedAt and the operator response reports
  blockers without leaking credentials.

## 3. Explicit operator authorization required

Do not run these without a recorded decision from the operator:

- Creating or deleting a Neon branch/snapshot, or applying any migration to
  production Neon. The pending request is to create
  `migration-rehearsal-2026-12-19` from the archived production branch and
  later delete it after evidence collection; both steps need approval.
- Creating or deleting a disposable B2 test bucket/key, or writing to the
  production B2 bucket. Live isolated B2 testing needs its own approval.
- Dispatching paid Modal GPU runs or changing budget limits/anchor.
- Running paid Gemini discovery on real sources.
- Processing real Twitch VODs or making live Twitch requests.
- Creating or capturing Stripe test-mode or live payments and webhook events.
- Sending live Gemini/Twitch requests or production Inngest events.
- Downloading or bundling third-party fonts.
- Deploying frontend, worker or Inngest changes.
- Pushing commits to GitHub.
- Using production data for QA instead of a disposable database.

## 4. Migration rehearsal and rollback

The repository baseline is:

- `prisma/migrations/0000_base_schema`
- `prisma/migrations/0001_phase0_pipeline`

The fixture rehearsal above is **not** a production copy. The real production
snapshot rehearsal remains blocked until an isolated branch or verified backup
is authorized and available.

Safe rehearsal sequence:

1. Get explicit approval and create a Neon branch or restore a backup of
   production. Never point `DATABASE_URL` at production.
2. On the branch, verify the starting schema and history read-only:

   ```sql
   SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;
   SELECT migration_name, finished_at, rolled_back_at, applied_steps_count
   FROM _prisma_migrations ORDER BY migration_name;
   ```

3. Resolve baseline rows only after confirming the baseline tables actually
   exist. If base tables exist and `0001` is already recorded, resolve
   `0000_base_schema` before deploy. If base tables exist and no history exists,
   resolve `0000_base_schema` then deploy `0001`. If the database is empty,
   deploy both in order.
4. Rehearse on a second disposable copy first. Record the exact output of
   `prisma migrate deploy`, a second deploy (must be a no-op),
   `prisma migrate status` and `prisma migrate diff --exit-code`.
5. Snapshot production immediately before the approved apply.
6. Apply the same reviewed migration inside the approved deployment window.
7. Verify with `prisma migrate status`, `prisma migrate diff --exit-code`, and a
   read-only application smoke test.

Rollback:

- Application rollback: deploy the previous reviewed image and keep the schema.
  Migrations are additive; do not drop columns or tables during a routine
  rollback.
- Database rollback: if the migration fails mid-way, stop workers and restore
  the pre-apply Neon snapshot/branch. Do not run reverse SQL by hand without a
  reviewed plan.
- Worker/queue rollback: pause the queue and worker dispatch before restoring
  the database. Failed or stale render jobs remain recoverable through the
  render queue's stale-claim and retry paths; never delete artifacts without a
  recorded reason.
- Record the incident time, deployed commit, migration ID, snapshot ID and the
  exact commands run.

These rollback steps are documented, not tested against production.

## 5. Release assessment

**Release Candidate 1 pending external validation.** The local engineering
surface is verified: full test suite, real PostgreSQL suite, type check, lint,
production build, real FFmpeg simulation, failure recovery scenarios, browser QA
at mobile and desktop sizes, deterministic storage lifecycle, and read-only
evaluation validation all pass. The release is **not cleared for production**
until the real production-schema snapshot rehearsal, isolated B2 verification,
real provider credentials/connectivity, and explicit operator authorization are
completed. The 2026-12-20 hardening session added local regression fixes for
queue ownership, error redaction, Stripe webhook behavior, evaluation category
validation and preflight coverage, but these do not replace external
validation. No claim of production readiness is made.
