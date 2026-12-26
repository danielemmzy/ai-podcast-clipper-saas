# Release candidate 1 — checklist and rollback

**Last updated:** 2026-12-24
**Scope:** operator-only AI Podcast Clipper. No public signup; billing is disabled by default.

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

### Production completion step — 2026-12-24 (after `49e9128`)

- Modal worker redeployed from current code (CPU web only; no GPU task/spend):
  build `7a1c5c413af30f5820f80069f11d1c6922385ccc`, `/v1/health` reports
  `config: complete`, `configProblems: []`, `ready: false` (honest).
- Added B2 isolated guard module, provisioning and lifecycle scripts (dry runs
  only; no live B2 call); Inngest side-effect-free cloud test workflow and
  verification script (not run; keys missing); configurable `GEMINI_MODEL` shared
  by frontend/backend with bounded retries and no second fallback model;
  `eval:workspace` checklist CLI and structured rejection/timeline label fields;
  accessibility skip link, live regions, progressbar and error associations;
  Dockerfile, `.dockerignore`, standalone output and production smoke script.
- Python tests 110 passed; `npm test` 1,533 tests / 1,532 passed / 0 failed /
  1 skipped exit 0; `tsc` exit 0; lint exit 0; build exit 0; simulate exit 0;
  preflight exit 0 (`ok:true`, no local blockers); eval workspace/labels/report
  exit 0. No deployment, production migration, GPU dispatch or provider write.
- Container check: `docker build` exit 0 after removing unused
  `shadcn-dropzone` and skipping npm postinstall before Prisma schema copy;
  container smoke with dummy env and `AUTH_TRUST_HOST=true`/`AUTH_URL` gave
  login 200, unknown 404, health 503 (dummy DB/storage), webhook 503, auth
  session 200 and `smoke:production` exit 0 (5/5). Test image/container removed.
- Liveness/readiness split (`d197b00`): `/api/health/live` answers 200 with a
  timestamp only; the Docker HEALTHCHECK, `render.yaml` (`healthCheckPath`,
  `autoDeploy: false`, no secret values) and `smoke:production` use it, while
  `/api/health` stays the readiness document. `npm run production:check`
  validates a production env without network or secret output. `npm test`
  1,551 tests / 1,550 passed / 0 failed / 1 skipped, `tsc` exit 0, build exit
  0 (standalone; `/api/health/live` present). No Render resource created and
  no deployment executed.

### Verified on 2026-12-24 — release validation session

Starting HEAD `a43341c` on `main`; dirty `ai-podcast-clipper-backend/asd`
preserved untouched; no secret printed. Results from actual runs:

- `npm test`: **1,516 tests, 1,515 passed, 0 failed, 1 skipped**, exit 0
  (PostgreSQL integration file skipped without `TEST_DATABASE_URL`).
- Real PostgreSQL 16 suite on a disposable local container (port 55440,
  `prisma db push --skip-generate`): **17 passed, 0 failed**, exit 0.
  Container removed afterwards.
- `npx tsc --noEmit`: exit 0. `npm run lint`: exit 0 (same 3 pre-existing
  warnings). `npm run build`: exit 0.
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, all 11 resilience checks true.
- `npm run eval:report`: exit 0, sheet valid, 0 runnable, 0 deferred, 0 slots
  with reviewed highlights, 0 real candidate labels, 9 missing label slots,
  synthetic examples excluded, insufficient real-world evidence reported.
  `npm run eval:labels`: exit 0, valid, 0 real labels.
- `node scripts/check-integrations.mjs`: exit 0, no secrets printed. Gemini
  configured (`gemini-3-flash-preview`); Inngest event/signing keys missing;
  Twitch Client-ID missing; isolated B2 missing and not reusing production;
  Modal balance stale (21,774 minutes) with valid worker config.
- `npm run release:preflight`: exit 0, `ok: true`, no local blockers,
  external blockers: `migration-rehearsal`, `budget-observation`,
  `b2-isolated-test`, `gemini`, `twitch`, `inngest`, `modal-worker`,
  `dispatch-preflight`, `evaluation-real-labels`, `deployment`; `stripe` is
  `disabled`. Preflight rejects production B2 reuse: with temporary test values
  copied from production, exit 1, `ok: false`, local blocker
  `b2-isolated-test` with `sharesProductionBucket: true` and
  `sharesProductionKey: true`; `.env.local` was restored byte-for-byte
  (hash verified).
- **Real Neon migration rehearsal (disposable branch
  `migration-rehearsal-2026-12-19`, `br-crimson-heart-bb9hwacc`):**
  existing-baseline path (production copy, `neondb` on branch): deploy no-op,
  status clean, diff no difference (all exit 0). Fresh path
  (`rehearsal_fresh`): `0000` then `0001` applied in order, second deploy
  no-op, status clean, diff no difference (all exit 0). Base-only path
  (`rehearsal_base_only`): `0000` resolved, `0001` applied, second deploy
  no-op, status clean, diff no difference (all exit 0). All three databases:
  18 tables, 8 enums, 36 indexes, 149 constraints, identical schema hash
  `bf4d3d630e94afe8`; Prisma app queries succeeded. A stale idle session
  holding the migration advisory lock caused `P1002` once; branch-only idle
  sessions were terminated and the same command succeeded. Branch deleted
  (`neon branches delete` exit 0); `neon branches list` shows only
  `br-tiny-breeze-bbu61plm` production (ready, 31.4 MiB, created 2026-11-16,
  untouched). No connection or write to production.
- **Bounded live Gemini validation (under the $1 limit):** auth works; the
  configured `gemini-2.5-flash` returned HTTP 404 (retired for new users), so
  the model constant was changed to `gemini-3-flash-preview` (matching the
  backend). `gemini-3.5-flash-lite` returned 503/network errors on two of three
  attempts and a `null` optional evidence field on the third. One controlled
  call through the client with `gemini-3-flash-preview` succeeded: HTTP 200,
  one valid candidate inside 20–45 s, contract valid, `onUsage` called, ledger
  record `{requests:1, tokensIn:490, tokensOut:329, usdSpent:0}` computed, not
  exhausted, paid-tier estimate $0.000969. Total measured live cost estimate
  under $0.002 (404/503 responses reported no tokens). Offline checks: 7/7
  (no-consent refusal with zero calls, no-key refusal with zero calls,
  redaction, 60 s timeout config, timeout behaviour, quota latch with no
  retry, out-of-chunk candidate rejection). Regression fix: optional
  model-emitted evidence text and notes accept `null` as absent; required
  fields still fail; 2 tests added.
- **Modal GPU:** fresh dashboard balance was not obtainable in this
  environment; local observation `2026-12-09T07:42:00Z` is stale. Worker
  `/v1/health` responded: build `33bddefdd80299598a2edaf71c3b83cc5f47b548`,
  `ready: false`, `asrRemote: false`, all four pipeline stages not ready. No
  GPU task was created, no dispatch was attempted, no cost incurred, and
  `WORKER_PIPELINE_READY` remains unset.
- **Browser QA** against a disposable PostgreSQL 16 database, local dev server,
  fake S3 and fake Inngest at **390×844 mobile** and **1440×900 desktop**:
  exit 0, 22 steps each, 0 uncaught exceptions, 0 console errors, 0 failed
  requests, 0 unlabelled controls, 0 horizontal overflow; `billing-disabled`
  step passed. Server/container stopped and removed after the run.
- **Accessibility audit** (Chrome accessibility tree + DOM semantics + Tab
  traversal) on `/login`, `/dashboard`, source review, usage and billing:
  0 issues after fixes — one `h1` per page, no skipped heading levels, no
  duplicate ids, no positive tabindex, no controls without accessible names
  (DOM or AX tree), images with alt where present, `lang="en"`, main landmark
  on every page and full banner/nav/main/contentinfo landmarks in the app
  shell; 8 keyboard tab stops all visible, named and showing a focus ring.
  Defects fixed: candidate titles were `h4` after an `h1` (now `h2`); usage
  page had no `h1` (its title is now `h1`); dashboard tab panels had no
  accessible name or focus ring (now labelled and ringed); the rights checkbox
  had no visible focus ring (now ringed). QA selectors updated from `h4` to
  `h2`. This is an automated accessibility-tree audit; a manual screen-reader
  session with NVDA/JAWS/VoiceOver has not been done.
- **Local tools:** FFmpeg 9.1, FFprobe and yt-dlp 2026.11.23 present; Anton
  font still missing (O-03).

Verified on 2026-12-20 V1 completion session, retaining the prior 2026-12-20,
2026-12-19 and 2026-12-18 checks:

- Unit/integration suite: **1,514 tests, 1,513 passed, 0 failed, 1 skipped**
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
  blockers, and external blockers (migration rehearsal, fresh balance, isolated
  B2, Gemini, Twitch, Inngest cloud, Modal worker, `dispatch-preflight`, real
  labels, deployment). `stripe` is reported as `disabled` in
  `summary.externalValidation.disabled` when `BILLING_ENABLED=false`, not as a
  blocker. The JSON `summary` separates local structural checks, external
  validation and explicit authorization. It reports isolated B2 missing
  variables, validates mode flags, and lists local dispatch blockers
  (`dispatchAllowed: false`, stale balance). Prints no secret values.
- Migration fixture test suite: 18 passed, 0 failed. Storage/provider focused
  suite: 100 passed, 0 failed.
- **Billing-disabled V1 hardening** (verified): `BILLING_ENABLED=false` is the
  default; production boot validation passes with empty Stripe variables;
  dashboard hides "Buy credits"; `/dashboard/billing` shows a disabled notice
  with no purchase buttons; `POST /api/webhooks/stripe` returns 503 without
  calling Stripe or granting credits; `signUp` skips Stripe; and checkout
  refuses before creating a Stripe client. `BILLING_ENABLED=true` requires
  non-placeholder test/live keys and distinct price ids.
- **Inngest readiness hardening** (verified): cloud health now requires both
  `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`; partial configuration is
  degraded and names the missing variable. `FEATURE_SOURCE_V2` now defaults to
  true and preflight rejects an explicit false value for V1.
- **Authenticated browser QA was repeated** for the billing-disabled UI and
  server behavior at **390×844 mobile** and **1440×900 desktop**, 22 steps per
  viewport, exit 0, 0 uncaught exceptions, 0 console errors, 0 failed network
  requests, 0 unlabelled controls, 0 horizontal overflow. The new
  `billing-disabled` step confirmed no Buy credits button, disabled billing
  notice, no purchase buttons and webhook HTTP 503.
- Prior-session security and contract regressions retained: signing/presign/
  probe and queue error redaction; Twitch provider output redaction; render
  queue owner scoping in unit and real PostgreSQL tests; Stripe async payment
  success, multi-line refusal, refund/dispute acknowledgement and price-config
  checks; eval label category validation (`INVALID_CATEGORY`).
- **Authenticated browser QA (prior 2026-12-18 coverage, re-run 2026-12-20)**
  on local seeded data with fake local storage and fake local Inngest, at
  **390×844 mobile** and **1440×900 desktop**:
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

Defects fixed in the 2026-12-20 V1 completion session:

- Placeholder Stripe keys were still advertised as active billing, checkout
  could call Stripe, signup attempted customer creation, and the webhook had no
  disabled mode. Added `BILLING_ENABLED` (default false), optional Stripe env
  validation, disabled UI state, action/webhook guards and redacted signup
  failure logging. V1 can deploy with billing safely disabled.
- Inngest health reported cloud mode with only an event key, hiding a missing
  signing key. Health now requires both cloud keys and names missing variables.
- `FEATURE_SOURCE_V2` defaulted to false, keeping the retired legacy workflow
  selectable by omission. Default is now true and preflight rejects explicit
  false for V1.
- Integration readiness output now lists exact missing provider variables
  (Gemini, Twitch, Inngest, B2 isolated test, Modal config problems) without
  values.

Defects fixed in the prior 2026-12-20 hardening session:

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

B2 production credential check — 2026-12-24 (read-only, no object changes):

- The app's canonical storage variables (`AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `S3_BUCKET_NAME`, `S3_ENDPOINT`)
  resolve to private bucket `ai-podcast-clipper-daniel` in `us-east-005`.
- Backblaze `b2_authorize_account` returned HTTP 200. The canonical key is
  restricted to `ai-podcast-clipper-daniel` and has `listBuckets`,
  `listAllBucketNames`, `listFiles`, `readFiles`, `writeFiles` and `deleteFiles`,
  so read/list checks pass and upload/playback are supported by the capability
  set. It also carries extra bucket-management capabilities (including
  `writeBuckets`, bucket logging/encryption/notification/replication and
  `shareFiles`) and `readBuckets`; these are not needed at runtime and are
  reported as warnings by `npm run b2:check`. Create a least-privilege replacement
  when rotating.
- The separately added `B2_APPLICATION_KEY_ID` / `B2_APPLICATION_KEY` pair is
  **not read by the app** and is account-wide (29 capabilities, no bucket
  restriction) with `writeKeys`, `deleteKeys` and `deleteBuckets`. It was not
  wired into production and must not be used as the application key. On
  2026-12-24 both unused lines were removed from the local `.env.local`, and no
  other local env file references them. That account-wide key can be revoked if
  it is not needed for isolated provisioning; keep the bucket-scoped key used
  by `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.
- Read-only S3 checks with the canonical key: HeadBucket OK; ListObjectsV2
  (MaxKeys=1) OK. No production object was uploaded, modified, deleted or
  renamed; no bucket setting, lifecycle rule or key was changed; the isolated
  B2 safety guard was not altered; `b2:lifecycle --apply` was not run.
- Isolated test bucket/key variables remain absent; no isolated bucket was
  created or assumed.

Known local gaps (updated 2026-12-24):

- Real private-storage upload against an isolated B2 bucket was not run; no
  isolated B2 test bucket/key variables (`B2_TEST_BUCKET_NAME`,
  `B2_TEST_ACCESS_KEY_ID`, `B2_TEST_SECRET_ACCESS_KEY`) are configured. The
  production bucket was not modified. The configured production application
  key authenticates read-only but lacks `writeKeys`, `deleteKeys` and
  `deleteBuckets`, so it cannot create or clean up a restricted isolated test
  key/bucket.
- Production-schema migration rehearsal **was completed** on disposable Neon
  branch `migration-rehearsal-2026-12-19` and the branch was deleted; production
  was not migrated. Applying anything to production still needs a snapshot and
  an approved deployment window.
- Bounded live Gemini validation succeeded on 2026-12-24 with
  `gemini-3-flash-preview` (paid-tier estimate under $0.001). No Twitch
  request, Modal GPU dispatch or Stripe live transaction was run. Stripe
  remains disabled with placeholder values; Inngest has no cloud event or
  signing key; yt-dlp is present, Anton font is missing (blocks default
  captioned rendering).
- No real reviewed evaluation URLs or candidate labels have been supplied; the
  exact nine-item set and labelling guide are in
  `docs/EVALUATION-LABELLING-GUIDE.md`.
- Accessibility was audited with Chrome's accessibility tree, DOM semantics and
  keyboard traversal (0 issues after fixes); a manual screen-reader session
  with NVDA/JAWS/VoiceOver has not been done.

## 2. External infrastructure / credentials required

Confirm each item in the target environment before release:

- **Neon / PostgreSQL**: production `DATABASE_URL` and `DATABASE_URL_UNPOOLED`;
  `prisma migrate status` clean after the approved production migration. The
  real production-schema rehearsal was completed on 2026-12-24 on disposable
  branch `migration-rehearsal-2026-12-19` (three databases, all schema hashes
  match, see section 1) and that branch was deleted; production remains the
  only branch (ready, ~31.4 MiB, created 2026-11-16) and was not migrated.
  Production migration still requires a pre-apply snapshot and approved
  deployment window.
- **Backblaze B2**: private bucket, application key scoped to it, CORS for
  direct uploads, lifecycle/retention policy for temp and source objects.
  Confirm upload HEAD verification and signed playback against the real bucket.
  Isolated verification needs a separate private test bucket and restricted key
  set through `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
  `B2_TEST_SECRET_ACCESS_KEY`; none are configured, production values must not
  be reused (preflight rejects this), and live testing needs explicit approval.
  The production key lacks `writeKeys`/`deleteKeys`/`deleteBuckets`, so an
  account-level key or dashboard action is needed to create the isolated
  bucket/key.
- **Modal worker**: worker image deployed from the reviewed backend revision,
  health endpoint reachable with its token, current month dashboard balance
  observed fresh (not stale), budget anchor `2026-12-01T00:00:00Z`, `$30`
  monthly credits, `$24` hard cap, `$6` reserve, `$22` project ceiling
  unchanged. On 2026-12-24 the worker health endpoint responded with build
  `33bddefdd80299598a2edaf71c3b83cc5f47b548` and `ready: false` (all pipeline
  stages not ready); the local balance observation (`2026-12-09T07:42:00Z`) is
  stale (over 21,000 minutes), so dispatch is blocked.
- **Inngest**: app synced to the target environment, function URLs and signing
  keys correct, events flowing to production handlers. Local config has
  `INNGEST_DEV=1` and no `INNGEST_EVENT_KEY` or `INNGEST_SIGNING_KEY`.
- **Gemini**: configured locally (`GEMINI_API_KEY`, `GEMINI_ANALYSIS_CONSENT=true`)
  with `gemini-3-flash-preview`, 60 s timeout, no automatic retry or paid
  fallback. One bounded live call succeeded on 2026-12-24. Production use
  still needs monitoring and no large uncontrolled batch.
- **Twitch chat (optional)**: `TWITCH_CLIENT_ID` and one approved verification
  request. Chat evidence is optional; absence must remain non-fatal. Currently
  missing locally. yt-dlp 2026.11.23 is present; URL ingestion remains manual
  and optional.
- **Stripe (optional for V1)**: keep `BILLING_ENABLED=false` with empty or
  placeholder Stripe values for a billing-disabled deployment. If billing is
  turned on, supply real `sk_test_`/`pk_test_`, `whsec_` and distinct price IDs
  for the three packs; incomplete settings fail closed. Refund/dispute events
  are acknowledged without automatic credit deduction; any clawback is a manual
  operator adjustment. No live or test-mode transaction was run.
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
  production Neon. The disposable `migration-rehearsal-2026-12-19` branch was
  authorized, rehearsed and deleted on 2026-12-24; production migration is
  still unauthorized until a snapshot and deployment window are approved.
- Creating or deleting a disposable B2 test bucket/key, or writing to the
  production B2 bucket. Live isolated B2 testing needs its own approval.
- Dispatching paid Modal GPU runs or changing budget limits/anchor.
- Running paid Gemini discovery on real sources.
- Processing real Twitch VODs or making live Twitch requests.
- Enabling billing (`BILLING_ENABLED=true`), capturing Stripe test-mode or live
  payments, or sending Stripe webhook events. Billing remains disabled for V1.
- Sending live Gemini/Twitch requests or production Inngest events.
- Downloading or bundling third-party fonts.
- Deploying frontend, worker or Inngest changes.
- Pushing commits to GitHub.
- Using production data for QA instead of a disposable database.

## 4. Migration rehearsal and rollback

The repository baseline is:

- `prisma/migrations/0000_base_schema`
- `prisma/migrations/0001_phase0_pipeline`

The fixture rehearsal above is **not** a production copy. The real
production-schema rehearsal was completed on the authorized disposable Neon
branch on 2026-12-24 (all three paths clean, identical schema hash; branch
deleted, production untouched). Production itself has not been migrated.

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
at mobile and desktop sizes, automated accessibility audit, deterministic
storage lifecycle, read-only evaluation validation, the real Neon
production-schema migration rehearsal (branch deleted), and one bounded live
Gemini validation all pass or are recorded. The release is **not cleared for
production** because: isolated B2 upload/playback has not run (no isolated
credentials and the production key cannot create them), the Modal worker is
not ready and the dashboard balance is stale (no GPU dispatch or measured
pipeline), Inngest cloud keys/sync are missing, Twitch Client-ID is missing
(optional for upload-only V1), Anton font is missing, the nine evaluation items
still need real human labels, and no deployment target is configured. No claim
of production readiness is made.
