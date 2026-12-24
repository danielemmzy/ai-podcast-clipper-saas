# AI Podcast Clipper — next-session handoff

## 0I. Production completion push — 2026-12-24 (continued)

Started from HEAD `49e9128` on `main`; dirty `ai-podcast-clipper-backend/asd`
gitlink preserved untouched; no secret printed; budget policy unchanged
($30 credits, $24 hard cap, $6 reserve, $22 project ceiling, anchor
`2026-12-01T00:00:00Z`); O-06 remains consumed; `WORKER_PIPELINE_READY` stays
unset. Main was pushed to `mine` only; `origin` untouched.

**Worker fix and redeploy (actual remote change):**

- Root cause of every stage reporting unready: the deployed Modal app was the
  2026-12-04 skeleton (`33bddef...`), which predated the real pipeline code.
  The web container is CPU-only and honestly reports placeholders false unless
  operator-attested; it cannot measure GPU stages.
- Added deterministic build ID hashing (`modal_chunk_worker.compute_build_id`),
  non-secret configuration diagnostics (`configuration`, `configProblems`) to
  `/v1/health`, frontend Health contract fields, readiness failure reasons for
  missing config, and worker tests (110 Python tests pass).
- Deployed current `modal_chunk_worker.py` to app
  `ai-podcast-clipper-chunk-worker` (`modal app stop -y` then deploy, CPU web
  container only, no GPU task/spend). New build
  `7a1c5c413af30f5820f80069f11d1c6922385ccc`; `/v1/health` reports
  `config: complete`, `configProblems: []` and `ready: false` (stages remain
  honestly unready because no measured GPU run or attestation exists).
- No GPU dispatch, no balance observation refresh, no `WORKER_PIPELINE_READY`.

**Other code delivered:**

- **B2 isolated:** pure guard module (`b2-isolated.ts`) and tests covering
  missing variables, production bucket/key reuse, malformed bucket/endpoint,
  permission/bucket/key/not-found/network classification, redaction, cleanup
  prefix guard and cleanup refusal; `b2-isolated-provision.ts` (account-level
  key creates private bucket + restricted key, writes ignored env file, prints
  no secret) and `b2-isolated-lifecycle.ts` (dry-run/apply bounded lifecycle,
  presigned PUT/GET, private check, prefix list, cleanup + verification).
  No live B2 call: `B2_TEST_*` and `B2_ACCOUNT_KEY_*` are missing; dry runs
  exit 2 with exact variable names.
- **Inngest:** added side-effect-free `inngest-cloud-test` workflow
  (`system/inngest.test.requested`), payload schema/tests, production refuses
  dev mode in health config and client (`isDev:false` in production), and
  `scripts/inngest-cloud-test.ts` which sends one event and requires a
  completed cloud run that echoes the request id. Not run: cloud keys missing.
- **Gemini:** `GEMINI_MODEL` is now optional env (default
  `gemini-3-flash-preview`) shared by frontend and legacy backend; model id
  validated; backend removed its second fallback model and limits retries to 2
  on the configured model only. Offline tests added; no live call this session.
- **Evaluation workspace:** `eval:workspace` CLI and pure module show all nine
  slots with missing fields/next action; label schema now supports structured
  `rejectionReason` codes and optional `candidateStartSec`/`candidateEndSec`;
  tests added. Still 0 real labels/URLs; human action only.
- **Captions:** no code defect found; existing explicit font fallback, 5-word
  limit, safe-area margin, FFmpeg failure capture and output probe/verify remain.
- **Accessibility:** added skip link to main content, linked/announced login and
  signup field errors, upload progressbar/live status/alert roles, URL intake
  alert/link, source-review error alerts; manual screen-reader checklist in
  `docs/ACCESSIBILITY-MANUAL-CHECKLIST.md`. Manual screen-reader session NOT run.
- **Deployment preparation:** recommended container architecture (Next.js +
  FFmpeg in one container, not serverless), added `Dockerfile`,
  `.dockerignore`, standalone Next output, read-only `production-smoke.ts`;
  updated `docs/DEPLOYMENT.md` with host layout, Docker run, smoke test and
  updated provider state. No hosting account/domain/token exists; no deployment
  executed and no production migration applied.

**Verified locally (this session):**

- Python worker tests: 110 passed, exit 0.
- `npm test`: 1,533 tests, 1,532 passed, 0 failed, 1 skipped, exit 0.
- `npx tsc --noEmit` exit 0; `npm run lint` exit 0 (same 3 warnings);
  `npm run build` exit 0 with standalone output.
- `npm run simulate:operator` with Impact fallback exit 0 (2 candidates,
  1080×1920, 30.5 s, all 11 resilience checks true).
- `node scripts/release-preflight.mjs` exit 0, `ok: true`, no local blockers,
  external blockers: migration-rehearsal, budget-observation, b2-isolated-test,
  gemini, twitch, inngest, modal-worker, dispatch-preflight,
  evaluation-real-labels, deployment; stripe disabled.
- `npm run eval:workspace` exit 0 (9 slots, 0 approved, 0 complete, 0 labels);
  `eval:labels` exit 0; `eval:report` exit 0 (9 missing slots, insufficient
  real-world evidence); `check-integrations` exit 0; B2 provision/lifecycle dry
  runs exit 2 with exact missing variables; worker health exit 1 (not-ready,
  config complete, new build id).
- Docker production image built locally: exit 0 (`aipc-web-check`); fixed two
  real build issues found by it (unused `shadcn-dropzone` peer conflict removed;
  npm postinstall skipped before `prisma` is copied). Container run with dummy
  env and `AUTH_TRUST_HOST=true`/`AUTH_URL`: login 200, unknown route 404,
  health 503 with dummy DB/storage, billing-disabled webhook 503, auth session
  200; `smoke:production` exit 0 with all 5 checks true. Test container and
  image removed afterwards. Docs now require `AUTH_TRUST_HOST=true` and
  `AUTH_URL` for containers.
- Browser QA was not repeated after the small accessibility markup changes;
  visual/screen-reader verification remains manual.

**Still blocked on operator / human / account-level actions:** fresh Modal
balance (<30 min) + approved GPU run or attestation; isolated B2 account key or
dashboard bucket/key creation then bounded lifecycle; Inngest cloud keys + app
sync then cloud test workflow; human evaluation URLs/rights/timeline/labels;
licensed Anton font; hosting account, domain/TLS, production env secrets,
snapshot and approved migration/deploy window; optional Twitch Client-ID;
optional Stripe enablement. Manual screen-reader session remains.

## 0H. Release validation completion — 2026-12-24

Started from HEAD `a43341c` on `main`. The dirty pre-existing
`ai-podcast-clipper-backend/asd` gitlink was preserved untouched and was never
staged. No secret was printed. Budget policy is unchanged ($30 credits, $24
hard cap, $6 reserve, $22 project ceiling, anchor `2026-12-01T00:00:00Z`);
O-06 remains consumed; `WORKER_PIPELINE_READY` stays unset. Local commits after
`a43341c` are listed by `git log --oneline a43341c..HEAD`; this handoff is in
the final docs commit. `main` was pushed to the operator's `mine` remote after
the checks passed; `origin` was not touched.

**Executed with real external validation:**

- **Neon migration rehearsal (disposable branch only):** observed existing
  branch `migration-rehearsal-2026-12-19` (`br-crimson-heart-bb9hwacc`, parent
  `br-tiny-breeze-bbu61plm`, endpoint `ep-lively-mud-bbpz6wjq`). Finished the
  existing-base-only path (`rehearsal_base_only`: resolve `0000`, deploy `0001`,
  no-op deploy, clean status/diff) and verified the existing-baseline path
  (`neondb` production copy: both migrations recorded, no-op deploy, clean
  status/diff) and fresh path (`rehearsal_fresh`). All three databases have an
  identical schema hash `bf4d3d630e94afe8` (18 tables, 8 enums, 36 indexes, 149
  constraints) and Prisma application queries succeed. A stale idle session
  holding the migration advisory lock caused `P1002`; branch-only idle sessions
  were terminated and the same command passed. Deleted the branch
  (`neon branches delete` exit 0); `neon branches list` then shows only
  production `br-tiny-breeze-bbu61plm` (ready, 31.4 MiB, created 2026-11-16,
  untouched). No production connection or write was made. The production
  migration itself was not applied and still needs a snapshot and approved
  window.
- **Bounded live Gemini validation (under the $1 limit):** auth works;
  `gemini-2.5-flash` returns HTTP 404 (retired for new users). Changed
  `GEMINI_FREE_MODEL` to `gemini-3-flash-preview` (matching the backend) and
  updated model strings in code, tests, `check-integrations.mjs` and docs.
  `gemini-3.5-flash-lite` returned 503/network errors on two of three attempts
  and a `null` optional evidence field on the third. One controlled call via
  the client with `gemini-3-flash-preview` succeeded: HTTP 200, one valid
  candidate inside 20–45 s, contract valid, `onUsage` called, ledger record
  computed (`requests:1, tokensIn:490, tokensOut:329, usdSpent:0`), paid-tier
  estimate $0.000969; total measured live estimate under $0.002 (404/503
  responses reported no tokens). Offline checks: 7/7 passed (consent/key
  refusals with zero calls, redaction, 60 s timeout config, timeout, quota
  latch with no retry, out-of-chunk candidate rejection). Fixed a live-found
  contract defect: optional model-emitted evidence text and `notes` now accept
  `null` as absent; added two regression tests. No production data was written
  for the usage ledger; the record was computed pure.
- **B2 isolation status:** `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
  `B2_TEST_SECRET_ACCESS_KEY` are missing; production bucket was not contacted
  for writes or modified. The production application key authenticates
  read-only (`AUTH_HTTP=200`) but lacks `writeKeys`, `deleteKeys` and
  `deleteBuckets`, so it cannot create a restricted isolated test key/bucket.
  Preflight production-reuse rejection was verified: with temporary
  production-matching test values the preflight exited 1 with `b2-isolated-test`
  `blocked-local` (`sharesProductionBucket: true`, `sharesProductionKey: true`);
  `.env.local` was restored byte-for-byte (hash verified). No live B2 fixture
  lifecycle ran.
- **Inngest cloud:** still dev mode only; `INNGEST_EVENT_KEY` and
  `INNGEST_SIGNING_KEY` missing; cloud readiness requires both. No production
  event or sync sent.
- **Twitch:** `TWITCH_CLIENT_ID` missing; chat replay unavailable (optional).
  `yt-dlp 2026.11.23` is present at `tools/yt-dlp/yt-dlp.exe`; upload-only V1 is
  unaffected. No live Twitch request was made.
- **Modal GPU:** no fresh dashboard observation was available; local balance
  observation `2026-12-09T07:42:00Z` is stale (over 21,000 min). Worker
  `/v1/health` responded with build `33bddefdd80299598a2edaf71c3b83cc5f47b548`
  and `ready: false` (all pipeline stages not ready). No GPU task, no dispatch,
  no spend; `WORKER_PIPELINE_READY` remains unset.

**Product fixes:**

- Gemini model availability and null optional-evidence handling (above).
- Accessibility defects found by a Chrome accessibility-tree audit and fixed:
  source-review candidate titles `h4` → `h2` (no skipped heading levels); usage
  page title `h2` → `h1`; dashboard tab panels given `aria-label` and a
  focus-visible ring; rights checkbox given a visible focus ring; QA selectors
  updated from `h4` to `h2`.
- Added `docs/EVALUATION-LABELLING-GUIDE.md` with the exact nine-item set and a
  concise human labelling guide; `fixtures/README.md` links to it.

**Verified locally (2026-12-24):**

- `npm test`: **1,516 tests, 1,515 passed, 0 failed, 1 skipped**, exit 0.
- Real PostgreSQL 16 suite on disposable container (port 55440): **17 passed,
  0 failed**, exit 0; container removed.
- `npx tsc --noEmit` exit 0; `npm run lint` exit 0 (3 pre-existing warnings);
  `npm run build` exit 0.
- `npm run simulate:operator` (Impact fallback) exit 0, 2 candidates,
  1080×1920, 30.5 s, all 11 resilience checks true.
- `npm run eval:report` exit 0 (0 runnable/deferred, 0 real labels, 9 missing
  slots, synthetic excluded, insufficient real-world evidence);
  `npm run eval:labels` exit 0, valid, 0 real labels.
- `node scripts/check-integrations.mjs` exit 0 (no secrets).
  `npm run release:preflight` exit 0, `ok: true`, no local blockers; external
  blockers: `migration-rehearsal`, `budget-observation`, `b2-isolated-test`,
  `gemini`, `twitch`, `inngest`, `modal-worker`, `dispatch-preflight`,
  `evaluation-real-labels`, `deployment`; `stripe` disabled.
- Browser QA (disposable PostgreSQL 16, local dev server, fake S3, fake
  Inngest) at 390×844 and 1440×900: exit 0, 22 steps each, 0 uncaught
  exceptions, 0 console errors, 0 failed requests, 0 unlabelled controls, 0
  horizontal overflow. Server/container stopped and removed.
- Automated accessibility audit on `/login`, `/dashboard`, source review,
  usage, billing: 0 issues after fixes; 8 keyboard tab stops visible, named and
  ringed. A manual screen-reader session with NVDA/JAWS/VoiceOver has not been
  done.
- Local tools: FFmpeg/FFprobe and yt-dlp present; Anton font still missing.

**Still blocked / remaining human actions:**

1. Isolated B2 test bucket and restricted key: needs an account-level B2 key
   (with `writeKeys`, `deleteKeys`, `deleteBuckets`) or dashboard creation, then
   set the three `B2_TEST_*` values and run the bounded lifecycle.
2. Inngest cloud: set `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`, unset
   `INNGEST_DEV`, sync the app and run one dedicated test workflow.
3. Modal: obtain a fresh dashboard balance observation (<30 min), redeploy a
   worker build whose stages report ready, get a new unconsumed approval and
   dispatch within the $0.05 cap only if the estimate allows; keep
   `WORKER_PIPELINE_READY` unset until measured evidence passes.
4. Twitch (optional): provide `TWITCH_CLIENT_ID` if chat replay is wanted.
5. Evaluation: a human must supply the nine approved source URLs with rights
   notes and human-reviewed labels using `docs/EVALUATION-LABELLING-GUIDE.md`.
6. Anton font (O-03): provide the licensed font for default captioned renders.
7. Deployment: no hosting target/credentials are configured in the repository;
   deployment remains prepared but not executed. Apply production migration
   only with a snapshot and approved window.

Release assessment: **Release Candidate 1 — local checks, Neon rehearsal,
Gemini bounded live validation, browser QA and accessibility audit complete;
production release still blocked by external credentials, worker readiness,
manual screen-reader testing and human evaluation labels.** No production
readiness claim is made.

## 0G. V1 completion push — 2026-12-20

Started from commit `b53cdeb` on `main`. The dirty pre-existing
`ai-podcast-clipper-backend/asd` gitlink was preserved untouched. Nothing was
pushed, deployed, or run against a live Stripe/Gemini/Twitch/Inngest call, Neon
branch write, production B2 write, or GPU dispatch. No secret was printed.
Budget policy is unchanged ($30 credits, $24 hard cap, $6 reserve, $22 project
ceiling, anchor `2026-12-01T00:00:00Z`); O-06 remains consumed;
`WORKER_PIPELINE_READY` stays unset. Local commits after `b53cdeb` are listed
by `git log --oneline b53cdeb..HEAD`; this handoff is in the final docs commit.

**Implemented in this session:**

- **Safe billing-disabled V1** (`src/lib/pipeline/billing-config.ts`,
  `src/env.js`, `src/actions/stripe.ts`, `src/actions/auth.ts`,
  `src/app/api/webhooks/stripe/route.ts`, billing/layout/dashboard/nav
  components, `.env.example`, tests). `BILLING_ENABLED` defaults to false;
  Stripe env values are optional and production boot validation succeeds with
  no Stripe values. Dashboard hides "Buy credits"; `/dashboard/billing` shows a
  disabled notice; checkout refuses before creating a Stripe client; signup
  skips Stripe and redacts failure detail; `POST /api/webhooks/stripe` returns
  503 without verifying or granting credits. When enabled, incomplete,
  placeholder or duplicate Stripe settings fail closed. V1 can deploy safely
  with billing disabled; do not set `BILLING_ENABLED=true` without real tested
  configuration.
- **Inngest cloud readiness** (`src/lib/pipeline/inngest-config.ts`,
  `src/app/api/health/route.ts`, `src/server/health-probe.ts`, tests). Cloud
  mode now requires both `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`; a partial
  setup is degraded and names the missing variable to signed-in operators.
- **Source pipeline default** (`src/env.js`, `scripts/release-preflight.mjs`).
  `FEATURE_SOURCE_V2` now defaults to true; preflight flags explicit false as a
  local V1 blocker.
- **Readiness output and preflight** (`scripts/check-integrations.mjs`,
  `scripts/release-preflight.mjs`). Check output lists exact missing variables
  for Gemini, Twitch, Inngest, isolated B2 and Modal config problems without
  values. Preflight reports `stripe` as `disabled` when billing is off and adds
  `summary.externalValidation.disabled`; local dispatch blockers and isolated
  B2 requirements remain explicit.
- **Browser QA** (`scripts/browser-release-qa.mjs`). Added a `billing-disabled`
  step: no Buy credits button, disabled notice, no purchase buttons and
  webhook HTTP 503.
- **Docs** (`docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`,
  `prisma/migrations/README.md`, `scripts/create-test-user.mjs`). Added
  required-vs-optional V1 settings, provider readiness matrix,
  billing-disabled deployment policy, bounded isolated B2 lifecycle steps,
  final GPU dispatch checklist, smoke checks and updated counts.

**Verified in this session:**

- `npm test`: **1,514 tests, 1,513 passed, 0 failed, 1 skipped**, exit 0.
- Real PostgreSQL 16 suite on disposable container (port 55436,
  `prisma db push --skip-generate`, `TEST_DATABASE_URL=... npm run test:postgres`):
  **17 passed, 0 failed**, exit 0. Container removed.
- `npx tsc --noEmit`: exit 0. `npm run lint`: exit 0 (same 3 pre-existing
  warnings). `npm run build`: exit 0 (including `/dashboard/billing` built as a
  server component).
- Focused storage/provider/config suite (migration, storage, upload, Twitch,
  Gemini, worker, billing, Inngest): **100 passed, 0 failed**, exit 0.
- `npm run simulate:operator` with Impact fallback: exit 0, 2 candidates,
  1080×1920, 30.5 s clip, 11 resilience checks true.
- `npm run eval:report` and `npm run eval:labels`: exit 0; valid, 0 real labels,
  9 missing label slots, synthetic examples excluded, insufficient real-world
  evidence reported.
- `node scripts/check-integrations.mjs`: exit 0, no secrets printed; lists
  missing provider variables. `node scripts/check-tools.mjs`: exit 0; FFmpeg/
  FFprobe present, yt-dlp and Anton missing. `node --check` on edited scripts:
  exit 0.
- `npm run release:preflight`: exit 0, `ok: true`, no local blockers;
  external blockers: `migration-rehearsal`, `budget-observation`,
  `b2-isolated-test`, `gemini`, `twitch`, `inngest`, `modal-worker`,
  `dispatch-preflight`, `evaluation-real-labels`, `deployment`; `stripe` is
  `disabled`; dispatch is blocked by stale balance and unread ledger/approval.
- Production env validation with Stripe variables unset: exit 0;
  `BILLING_ENABLED=false`, `FEATURE_SOURCE_V2=true`, Stripe values undefined.
- **Browser QA re-run** against a disposable PostgreSQL database, local dev
  server, fake S3 and fake Inngest at **390×844 mobile** and **1440×900
  desktop**: exit 0, 22 steps each, 0 uncaught exceptions, 0 console errors, 0
  failed requests, 0 unlabelled controls, 0 horizontal overflow. The
  `billing-disabled` step confirmed no Buy credits button, disabled notice, no
  purchase buttons and webhook 503. Local server/container were stopped and
  removed; production data/storage stayed untouched.

**Neon status and approval:** read-only `neon branches list` on 2026-12-20
returned only `br-tiny-breeze-bbu61plm` (`production`, archived, logical size
`32948224`, primary/default, not protected) and no snapshots. State, cost,
impact and procedure are unchanged. **No branch was created.** Exact pending
approval: create `migration-rehearsal-2026-12-19` from
`br-tiny-breeze-bbu61plm` via
`POST /projects/lingering-bird-33477939/branches` with
`{"branch":{"parent_id":"br-tiny-breeze-bbu61plm","name":"migration-rehearsal-2026-12-19"}}`
(optionally with `suspend_timeout_seconds`); it may briefly wake the archived
production branch and does not write production data/schema. Deletion after
rehearsal needs separate approval.

**B2 isolated status:** production B2 remains configured and untested;
`B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
`B2_TEST_SECRET_ACCESS_KEY` are missing; preflight reports
`isolatedConfigured: false`, no production reuse. Exact setup when approved:
separate private test bucket, restricted key, set the three `B2_TEST_*` values
in `.env.local`, confirm preflight rejects production reuse, then run the
bounded synthetic lifecycle documented in `docs/DEPLOYMENT.md` (upload, HEAD,
confirmation, private playback, expiry, duplicate confirmation, mismatch
rejection, cleanup). No live B2 call was made.

**Provider / dispatch readiness:**

- Gemini: `GEMINI_API_KEY` and `GEMINI_ANALYSIS_CONSENT=true` missing; model
  `gemini-2.5-flash`, base URL and 60 s timeout configured; no automatic retry
  or paid fallback; consent/key gates block calls.
- Twitch: `TWITCH_CLIENT_ID` missing; chat replay optional/unavailable; local
  `yt-dlp` missing so URL ingestion is unavailable until the approved binary is
  present. Upload-only V1 is not blocked by this.
- Inngest: dev mode only; `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` missing;
  cloud health requires both and remains degraded locally.
- Modal: gateway `http`, URL valid/secure, token configured, budget anchor
  valid; dashboard balance observation is stale (about 15,725 minutes on
  2026-12-20); no dispatch. O-06 is consumed; get fresh dashboard balance,
  timestamp and a new approval; follow the final dispatch checklist.
- Stripe: placeholder keys; billing disabled; no Stripe call made. Billing
  disabled is safe for operator-only V1. Enabling requires real test/live keys,
  webhook secret and distinct pack price ids plus explicit approval.
- Anton font is missing locally; captioned render uses explicit Impact fallback
  in local simulation only. Production render needs the licensed font or no
  captions.

**Remaining product defects / gaps:** no new defect was found in the locally
tested upload, review, render, playback, usage, auth, ownership, health or
billing-disabled paths. Remaining items are external validation/credentials,
font/yt-dlp assets, full screen-reader audit and the fact that V1 does not sell
or consume purchased credits. No production readiness claim is made.

**Exact external approvals still needed:** (1) create/delete the disposable
Neon rehearsal branch; (2) create the isolated B2 bucket/key and approve one
bounded test; (3) live Gemini key/consent, optional Twitch Client-ID, Inngest
cloud event/signing keys and sync, Modal fresh balance/worker evidence and new
approval; (4) any Stripe enablement (not required for billing-disabled V1);
(5) deploy/push and font provisioning. Release assessment: **Release Candidate
1 pending external validation**.

## 0F. Hardening, tests and preflight follow-up — 2026-12-20

Started from commit `e040baf` on `main`. The pre-existing dirty
`ai-podcast-clipper-backend/asd` gitlink was left untouched (never entered,
staged, reset or modified). Nothing was pushed, deployed, or run against a live
provider, Neon branch write, production B2 write, GPU dispatch, Stripe payment,
Stripe webhook or production Inngest event. No secret was printed. Budget policy
is unchanged ($30 credits, $24 hard cap, $6 reserve, $22 project ceiling, anchor
`2026-12-01T00:00:00Z`); `WORKER_PIPELINE_READY` stays unset; O-06 remains
consumed. All session changes are local commits on `main` after `e040baf`
(listed by `git log --oneline e040baf..HEAD`); this handoff is in the final
docs commit.

**Implemented in this session:**

- **Render queue ownership scoping** (`src/server/render-queue-store.ts`,
  `render-queue-service.ts`, `render-queue-runner.ts`, `src/actions/render.ts`).
  `list()` and `drain()` accept an optional `userId` and filter on
  `candidate.source.userId`; the render action drains only the signed-in user's
  jobs. A real PostgreSQL assertion and unit/service tests cover cross-user
  isolation. Runner completion-error descriptions are also sanitized.
- **Error redaction** (`src/server/playback-service.ts`,
  `source-preview-service.ts`, `src/actions/sources.ts`, `src/actions/scan.ts`,
  `src/lib/sources/ytdlp.ts`). Storage signing/presign/probe failures use
  `sanitizeStorageError`; yt-dlp failure text is redacted before classification
  and truncation. Regression tests added for signed-URL/credential leak cases.
- **Stripe webhook hardening** (`src/server/stripe-webhook.ts`,
  `stripe-webhook-route.ts`). Added `creditPackConfigurationProblems()` to flag
  missing, placeholder or duplicated pack price ids. Handles both
  `checkout.session.completed` and `checkout.session.async_payment_succeeded`
  for paid, single-customer sessions. Multi-line checkout sessions are logged
  and refused without granting credits. Refund/dispute events
  (`charge.refunded`, `charge.dispute.created`) are acknowledged as no-ops;
  credit clawback is a documented manual operator adjustment. Tests cover async
  success, unpaid/failed payment, multi-line refusal, config problems, refund,
  dispute and retry after a failed credit transaction.
- **Evaluation category validation** (`src/lib/pipeline/eval-labels.ts`). Labels
  now use the nine slot categories and map unknown categories to
  `INVALID_CATEGORY`; `fixtures/README.md` lists the allowed values.
- **Release preflight** (`scripts/release-preflight.mjs`,
  `scripts/check-integrations.mjs`, `.env.example`). Added a
  `dispatch-preflight` gate with `dispatchAllowed: false` and local blockers,
  isolated B2 env checks that reject reuse of production values and expose
  `requiredVariables`, Stripe configuration problems, and an Inngest
  `INNGEST_SIGNING_KEY` check. Added top-level `summary` with
  `localStructural`, `externalValidation` and `explicitAuthorization`; existing
  `ok`, `localBlockers`, `externalBlockers` and `gates` fields remain.
- **Docs** (`docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`,
  `prisma/migrations/README.md`, `fixtures/README.md`). Added Stripe and
  refund/dispute policy, exact isolated B2 setup steps, Inngest production
  checklist including signing key, dispatch preflight guidance, current
  verified counts and the repeated Neon read-only status.

**Verified in this session:**

- `npx tsc --noEmit`: exit 0.
- `npm run lint`: exit 0 with the same 3 pre-existing unused warnings.
- `npm run build`: exit 0.
- `npm test`: **1,506 tests, 1,505 passed, 0 failed, 1 skipped**, exit 0
  (PostgreSQL test skipped without `TEST_DATABASE_URL`).
- Real PostgreSQL 16 suite on disposable container `aipc-pg-rc1-s2`
  (port 55434, real `prisma db push --skip-generate`, then
  `TEST_DATABASE_URL=... npm run test:postgres`): **17 passed, 0 failed**,
  exit 0. Container removed afterwards.
- Focused regression run covering Stripe, playback/preview, render queue,
  Twitch contract, eval labels and storage errors: 101 passed, exit 0.
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, all 11 resilience checks true.
- `npm run eval:report`: exit 0; 0 runnable, 0 deferred, 0 real candidate
  labels, 9 missing slot labels, synthetic examples excluded, insufficient
  real-world evidence reported. `npm run eval:labels`: exit 0, valid empty
  template.
- Migration fixture test file: 18 passed, 0 failed.
- `npm run release:preflight`: exit 0, `ok: true`, no local blockers, 11
  external blockers (`migration-rehearsal`, `budget-observation`,
  `b2-isolated-test`, `gemini`, `twitch`, `inngest`, `stripe`, `modal-worker`,
  `dispatch-preflight`, `evaluation-real-labels`, `deployment`).
- Browser QA was not repeated: no UI component changed. The 2026-12-18 Chrome
  QA at 390×844 and 1440×900 remains the latest UI evidence.

**Neon recheck (read-only) and pending approval:** `neon branches list` still
returns only `br-tiny-breeze-bbu61plm` (`production`, `current_state: "archived"`,
logical size `32948224`, primary/default, protected false), with no snapshots.
No branch or write was made. Exact pending request: create a disposable branch
`migration-rehearsal-2026-12-19` from `br-tiny-breeze-bbu61plm` via
`POST /projects/lingering-bird-33477939/branches` with
`{"branch":{"parent_id":"br-tiny-breeze-bbu61plm","name":"migration-rehearsal-2026-12-19"}}`
(optionally with a short `suspend_timeout_seconds`). It may briefly wake the
archived production branch; no production data/schema write occurs. Deleting
the disposable branch after rehearsal needs separate explicit approval.

**B2 isolated test remains blocked:** `check-integrations` shows production B2
configured but untested; `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
`B2_TEST_SECRET_ACCESS_KEY` are missing. Exact setup when approved: create a
separate private bucket in the same region, create a bucket-restricted key with
only needed read/write/delete/list permissions, set the three `B2_TEST_*`
variables in `.env.local` (never reuse production `S3_BUCKET_NAME`/`AWS_*`),
run preflight (it rejects production reuse), then run the tiny synthetic
fixture lifecycle (presigned PUT 600 s, HEAD, one confirmation/artifact,
owner-only playback, expired URL rejection, cleanup object and confirm empty).
No live B2 call was made.

**Remaining blockers / authorization requests:** (1) create and later delete
the disposable Neon rehearsal branch; (2) create a disposable B2 test bucket
and restricted key, then approve one isolated upload/playback lifecycle test;
(3) supply/approve live Gemini (`GEMINI_API_KEY`,
`GEMINI_ANALYSIS_CONSENT=true`), Twitch (`TWITCH_CLIENT_ID`), Inngest cloud
(`INNGEST_EVENT_KEY` + `INNGEST_SIGNING_KEY`, unset `INNGEST_DEV`), Stripe
test-mode keys/price ids/webhook and Modal worker; (4) refresh the real Modal
dashboard balance observation (last local observation is about 15,030 minutes
old) and approve a dispatch only after the worker/gates pass; (5) deploy and
push, neither of which was done.

## 0E. Final external validation push — 2026-12-19

Started from commit `cba819d` on `main`. The dirty pre-existing
`ai-podcast-clipper-backend/asd` gitlink was preserved untouched. No push, no
deploy, no Neon branch, no B2 write, no GPU dispatch, no live Gemini/Twitch/
Stripe call, no production Inngest event, no budget change and no secret was
printed. All changes in this session are local commits on `main`.

**Implemented in this session:**

- **Modal budget gate hardening** (`src/server/modal-gate.ts`,
  `src/lib/pipeline/billing.ts`, `src/lib/pipeline/modal-ledger.ts`,
  `src/inngest/scan-chunk.ts`, `src/server/evidence-run.ts`,
  `src/lib/pipeline/evidence-dispatch.ts`, `src/env.js`, `.env.example`).
  The real dispatch gate now enforces the $22 project ceiling and refuses a
  missing, unparseable or >30-minute-old dashboard balance observation *before*
  reading the ledger or touching an approval. New refusal codes
  `dashboard-balance-unobserved` and `dashboard-balance-stale`; policy remains
  $30 credits / $24 hard cap / $6 reserve / $22 project ceiling / anchor
  `2026-12-01T00:00:00Z`. Tests cover stale/missing balance, over-cap and
  ceiling enforcement; the atomic ledger and idempotent measured spend tests
  remain green.
- **Gemini client hardening** (`src/lib/pipeline/discovery.ts`). Per-request
  60 s timeout with abort + caller signal, API-key format validation, provider
  error detail redaction, no automatic retry and no paid-model fallback.
  Consent/key gates are tested to make zero network calls.
- **Twitch contract coverage** (`src/lib/sources/ytdlp.ts`,
  `tests/sources/twitch-provider-contract.test.ts`). Rate-limit yt-dlp
  failures map to `SourceRejectedError`, not a generic crash. 12 deterministic
  mocked tests cover valid public VOD, invalid URL, missing/private/auth/DRM,
  rate limit, outage, timeout, malformed output and chat replay failures;
  GQL Client-ID errors are classified without any live request.
- **Inngest contracts** (`src/inngest/event-schemas.ts` and the four workflow
  modules). Zod payload schemas validate events before DB/worker work, wired
  into `scan-source`, `scan-chunk`, `draft-chunk`, `finalize-source`.
  `tests/inngest/workflows.test.ts` checks schemas, retries, concurrency,
  cancellation, reconciliation cron and gate wiring.
- **Storage unit coverage** (`tests/server/storage-errors.test.ts`). Six mocked
  tests for credential/signed-URL redaction and the upload begin lifecycle.
- **Evaluation real-label workflow** (`src/lib/pipeline/eval-labels.ts`,
  `scripts/eval-labels.ts`, `fixtures/reviewed-labels.json`,
  `scripts/eval-report.ts`, `tests/pipeline/eval-labels.test.ts`,
  `fixtures/README.md`). Real reviewed labels have a strict schema and separate
  kind, reject synthetic data, detect duplicate ids and `(sourceRef,candidateId)`
  pairs, validate provenance/reason/date and support deterministic export and
  all-or-nothing import via `npm run eval:labels`. `eval:report` distinguishes
  real labels, missing slot labels, runnable/deferred slots and synthetic
  examples; with zero real labels it reports insufficient evidence and no
  precision/recall score.
- **Release preflight** (`scripts/release-preflight.mjs`,
  `package.json`). Read-only local check: env ignore, migrations present,
  budget policy/anchor, synthetic separation, ops surface; exits 0 with clear
  external blockers and prints no secrets. `npm run release:preflight`.
- **Docs** (`docs/DEPLOYMENT.md`, `docs/RELEASE-CHECKLIST.md`,
  `prisma/migrations/README.md`, `fixtures/README.md`). Added live Neon
  read-only evidence, gate/preflight commands, monitoring/redaction,
  rollback, operator acceptance checks and the current verified counts.

**Verified in this session:**

- `npm test`: **1,494 tests, 1,493 passed, 0 failed, 1 skipped** (PostgreSQL
  skipped without `TEST_DATABASE_URL`). Exit 0.
- Real PostgreSQL 16 suite on a disposable Docker container: **17 passed,
  0 failed**, exit 0. Container removed afterwards.
- `npx tsc --noEmit`: exit 0. `npm run lint`: exit 0 (3 pre-existing unused
  warnings). `npm run build`: exit 0.
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, all 11 resilience checks true.
- `npm run eval:report`: exit 0; 0 runnable, 0 deferred, 0 real candidate
  labels, 9 missing label slots, synthetic 2 highlights/5 candidates excluded,
  `insufficient-real-world-reviewed-examples`. `npm run eval:labels`: exit 0,
  valid empty template.
- `npm run release:preflight`: exit 0, `ok: true`, no local blockers, external
  blockers listed explicitly.
- Migration fixture test file: 18 passed, 0 failed. The full suite includes it.
- Browser QA was not repeated because no UI component changed this session;
  the 2026-12-18 390×844 and 1440×900 Chrome QA remains the latest UI evidence.

**Neon inspection (read-only, 2026-12-19):** project `lingering-bird-33477939`,
PostgreSQL 18, plan `free_v3`, branch limit 10. Only branch
`br-tiny-breeze-bbu61plm` (`production`, archived since 2026-12-17T05:52:52Z),
logical size ~32.9 MB, history retention 6 h. No snapshots; no backup schedule.
One suspended read-write endpoint `ep-holy-sunset-bbyy9ha6`; prior `SELECT 1`
briefly unarchived the branch and it re-archived afterwards. No branch,
snapshot or restore was created.

**Explicit Neon approval request (not yet approved):** create a disposable
branch from `production` for the real production-schema migration rehearsal.
Exact operation:
`POST /projects/lingering-bird-33477939/branches` with body
`{"branch":{"parent_id":"br-tiny-breeze-bbu61plm","name":"migration-rehearsal-2026-12-19"}}`
(or `neon branches create --project-id lingering-bird-33477939 --parent br-tiny-breeze-bbu61plm --name migration-rehearsal-2026-12-19 --no-secrets`).
Effect: copies the branch's current data/schema (~33 MB logical) to a new
branch, same free project (well within 10-branch limit/1 GB); no production
data or schema writes; may briefly wake/attach production compute. Cost:
expected within the free plan, negligible compute while active; suspend timeout
should be set. Cleanup: delete the disposable branch after evidence collection
(`DELETE /projects/lingering-bird-33477939/branches/<new-id>`), which also
needs approval unless included with this request.

**Still blocked or unverified:** real Neon production-schema snapshot rehearsal
(awaiting approval above); isolated B2 upload/playback (no dedicated test bucket
or key; production bucket untouched); live Gemini (missing consent/key in
`.env.local`); live Twitch (missing Client-ID; no live requests); Modal GPU
dispatch (`WORKER_PIPELINE_READY` unset, balance observation stale, O-06
approval consumed); Inngest cloud (dev mode only, no event key; no production
event sent); Stripe live (placeholders); deployment and GitHub push; real
reviewed evaluation URLs/labels; full screen-reader audit.

## 0D. Release validation and integration readiness — 2026-12-18

Started from `94011e3` on `main`. The pre-existing dirty
`ai-podcast-clipper-backend/asd` gitlink was left untouched. Nothing was pushed,
deployed, dispatched, or written to production. No paid provider call, Stripe
transaction, GPU run, real Twitch request, or production migration was made.

**Implemented in this session:**

- **Upload begin service and storage error redaction**
  (`src/server/upload-begin.ts`, `src/server/storage-errors.ts`,
  `src/server/upload-confirmation.ts`, `src/actions/sources.ts`). The begin step
  now has an injected signer so the full upload lifecycle is testable without
  real storage. Storage errors redact signed URLs, credentials and Bearer
  tokens before returning to clients.
- **Upload lifecycle integration test** (`tests/integration/postgres.test.ts`).
  Real PostgreSQL coverage for unauthenticated/no-rights/invalid-type refusal,
  presign failure cleanup, 600 s signed URL expiry, ownership, failed PUT/HEAD
  leaving no READY source or artifact, confirmation retry without a second PUT,
  and duplicate confirmation creating one artifact.
- **Browser QA script** (`scripts/browser-release-qa.mjs`) and richer local
  seed (`scripts/seed-local-qa.mjs`). Covers mobile and desktop login/logout,
  upload keyboard and drag-drop, validation, loading, duplicate-submit guard,
  failed upload/confirmation recovery, chunk attempts/exhausted state, failed
  and queued render states, edit/approval invalidation/approve/reject, failed
  chunk retry, usage and health. Uses local fake S3 and fake Inngest only.
- **Hydration fix** (`src/lib/utils.ts`, `src/components/dashboard-client.tsx`,
  `src/components/clip-display.tsx`). Replaced locale-dependent
  `toLocaleDateString()` with deterministic UTC date formatting; the mismatch
  had broken React handlers on the dashboard.
- **Upload validation feedback** (`src/components/source-intake.tsx`). Rejected
  files now show the exact validation message instead of failing silently.
- **Evaluation workflow** (`src/lib/pipeline/eval.ts`, `scripts/eval-report.ts`,
  `fixtures/README.md`). Added duplicate approved-URL and duplicate highlight-id
  validation, optional `reviewedBy`/`reviewedAt`/`reviewNotes` provenance,
  missing-label slot reporting and provenance warnings. Synthetic fixtures stay
  separate.
- **Integration configuration check** (`scripts/check-integrations.mjs`).
  Read-only presence/format report; prints no secret values.
- **Migration docs and checklist** (`prisma/migrations/README.md`,
  `docs/RELEASE-CHECKLIST.md`). Documented the verified fixture rehearsal and
  the blocked real production-schema rehearsal.

**Verified in this session:**

- `npm test`: **1,449 tests, 1,448 passed, 0 failed, 1 skipped** (PostgreSQL
  skipped without `TEST_DATABASE_URL`).
- Real PostgreSQL 16 suite: **17 passed, 0 failed**.
- `npx tsc --noEmit`: exit 0. `npm run lint`: exit 0 with 3 pre-existing
  warnings. `npm run build`: exit 0 (one transient Windows build-worker failure
  was retried successfully).
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, all 11 resilience checks true.
- `npm run eval:report` and `--json`: exit 0, sheet valid, 0 runnable, 0
  reviewed labels, 9 missing label slots listed, explicit insufficient
  real-world evidence message.
- Authenticated Chrome QA at 390×844 and 1440×900: all steps passed with 0
  uncaught exceptions, 0 console errors, 0 failed network requests, 0
  unlabelled interactive controls and no horizontal overflow.
- Migration fixture rehearsal on disposable PostgreSQL 16: fresh deploy,
  existing base-only baseline, existing base+Phase 0 baseline, repeated deploy
  no-op, clean status/diff, and wrong-order failure (`P3018`).
- Integration config: Gemini and Twitch credentials missing; Modal configured
  but balance stale; B2 configured but not contacted; Neon configured and
  read-only `SELECT 1` succeeded; Inngest dev mode only; Stripe placeholders;
  auth configured and locally verified.

**Still blocked or unverified:** real production-schema snapshot rehearsal (the
Neon project listed only the archived `production` branch; no branch/snapshot
was created), isolated real B2 upload verification, real Gemini/Twitch/Modal/
Stripe/Inngest connectivity, Anton font, eight reviewed evaluation URLs with
provenance, production deployment and GitHub push. Budget policy ($30 credits,
$24 cap, $6 reserve, $22 ceiling, anchor `2026-12-01T00:00:00Z`) is unchanged.
Release assessment: **Release Candidate 1 pending external validation**.

---

## 0C. Release-candidate hardening session — 2026-12-16

Started from `c44ad97` on `main`. The dirty pre-existing
`ai-podcast-clipper-backend/asd` gitlink was left untouched. Nothing was
pushed, deployed, dispatched, or written to production. No paid provider call,
Stripe transaction, GPU run, real Twitch request, or production migration was
made.

**Implemented in this session:**

- **Idempotent measured Modal spend** (`src/lib/pipeline/scan-run.ts`,
  `src/server/modal-gate.ts`, `src/server/modal-store.ts`). Measured spend is
  keyed by `modal-measured:<worker runId>`. The Prisma store records the ledger
  increment and a deterministic `AuditEvent` claim in one transaction; a replay
  returns `{duplicate: true}`, does not increment again and does not release
  another dispatch's reservation. Tests cover the gate/store/scan-run key and a
  real PostgreSQL concurrent replay.
- **Render upload retry without overwrite** (`src/server/render-upload.ts`).
  Before PUT the uploader HEADs the target key. An identical existing object is
  reused without a second PUT; a different object at the same key is refused
  with `UploadOverwriteError` before any write or artifact row. Tests cover
  reuse after a database failure, pre-existing identical object, and refusal to
  overwrite different content.
- **Chunk attempt details in operator review** (`src/server/candidate-store.ts`,
  `src/components/source-review.tsx`). The review view exposes `maxAttempts`,
  `lastAttemptAt`, `completedAt` and `isExhausted`; the UI shows attempt count,
  last attempt/completion time and a terminal exhausted warning with retry
  guidance.
- **Log redaction fix** (`src/lib/pipeline/log.ts`). `Authorization: Bearer`
  and `Authorization: Basic` values, plus standalone Bearer tokens, are now
  fully redacted. A health-probe test exposed that the Bearer token was left
  after the header name was redacted.
- **Health probe tests**: added database/storage timeouts, partial failure and
  worker secret-redaction coverage.
- **Evaluation report** (`scripts/eval-report.ts`, `src/lib/pipeline/eval.ts`).
  The read-only report now states how many slots have reviewed labels, says
  explicitly when real reviewed evidence is insufficient, and in `--score`
  mode reports missed highlights, duplicate rate, invalid output and
  category-level performance alongside precision/recall. Synthetic fixtures are
  not mixed into this report.
- **Operator simulation failure scenarios** (`src/server/operator-simulation.ts`,
  `scripts/operator-simulation.ts`). Deterministic checks now cover worker
  failure recording, retry backoff and requeue, stale claim recovery, exhausted
  chunk reporting, operator chunk retry plan, draft retry plan, render failure
  and retry, and artifact upload failure with no output. The report includes a
  `resilience` block; the CLI prints it.
- **Release checklist and rollback** (`docs/RELEASE-CHECKLIST.md`). Covers three
  states (verified locally, external credentials/infrastructure required,
  explicit operator authorization required), migration rehearsal and rollback,
  and the honest release assessment. `docs/ACCEPTANCE-CHECKLIST.md` now points
  to it.

**Verified in this session:**

- Full `npm test` without `TEST_DATABASE_URL`: **1,446 passed, 0 failed, 1
  skipped** (PostgreSQL integration file skipped by design).
- Real PostgreSQL suite on disposable `postgres:16-alpine`: **16 passed, 0
  failed** (including the new concurrent idempotent measured-spend test).
- `npx tsc --noEmit`: exit 0. `npm run lint`: exit 0 with 3 pre-existing
  warnings (`src/actions/generation.ts`, `src/inngest/functions.ts`,
  `src/server/render.ts`). `npm run build`: exit 0.
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, all 11 resilience checks true.
- `npm run eval:report`: exit 0, `sheet valid: true`, 0 runnable/0 deferred,
  `reviewed labels: 0 slot(s) with reviewed highlights, 9 missing labels`, and
  explicit insufficient real-world evidence message.

**Still blocked or unverified:** real Gemini, real Twitch, fresh Modal balance
and GPU dispatch, Anton font, eight reviewed evaluation URLs, production
deployment, production-schema migration rehearsal against an actual
backup/branch, keyboard upload control QA, real private-storage upload flow,
and visual browser QA of the review-UI changes. Budget policy ($30 credits,
$24 cap, $6 reserve, $22 ceiling, anchor `2026-12-01T00:00:00Z`) is unchanged.
No claim of production readiness is made.

---

## 0B. Release-candidate hardening session — 2026-12-15 (continued)

Started at HEAD `83b613805d642c242ec2da392615fa34e8639bd1` on `main`. The
pre-existing dirty `ai-podcast-clipper-backend/asd` gitlink was left untouched.
Nothing was pushed, deployed, dispatched, or written to production. No paid
provider call, Stripe transaction, GPU run, or real Twitch request was made.

**Implemented in this session:**

- **Reproducible base migration** (`prisma/migrations/0000_base_schema/migration.sql`).
  The migration adds the seven original tables before Phase 0. On disposable
  PostgreSQL 16, a fresh empty database applied `0000` then `0001` with
  `prisma migrate deploy`; a second deploy was a no-op and `migrate diff`
  reported no difference. An existing-baseline database was also verified:
  apply both SQL files, `migrate resolve --applied 0000_base_schema` and
  `--applied 0001_phase0_pipeline`, then deploy (no pending migrations) and
  diff (no difference). The exact production baseline step is in
  `prisma/migrations/README.md`: resolve `0000_base_schema` as applied before
  the next production deploy because the base tables already exist there.
- **Upload confirmation core** (`src/server/upload-confirmation.ts`). Auth.js
  and S3 HEAD stay in the server action; ownership, READY transition, artifact
  creation and the transaction now live in a testable server function. Fixed a
  concurrent-confirmation race found during testing by locking the `Source` row
  before the update, so two simultaneous confirmations create one artifact.
- **Direct upload-confirmation tests** (`tests/integration/postgres.test.ts`).
  Real PostgreSQL tests cover unauthenticated caller, wrong owner, unknown
  upload, missing object, size mismatch, storage error, concurrent confirmation
  (two winners, one artifact), duplicate confirmation, and refusal to reset a
  `REVIEW` source with no storage HEAD. The suite grew from 12 to 15 subtests.
- **Direct Stripe webhook tests** (`src/server/stripe-webhook-route.ts`,
  `tests/server/stripe-webhook-route.test.ts`). The route logic is now a
  dependency-injected handler. Tests use the official Stripe SDK test signature
  helper and no network call. They cover valid paid event, invalid/missing
  signature, unpaid session, unrelated event, missing customer, unknown price,
  database/apply failure (500), retrieval failure, and duplicate delivery with
  a stable event id. A real PostgreSQL subtest proves a failed credit update
  rolls back its idempotency row and a later retry applies credits once.
- **Accessibility** (`src/components/source-intake.tsx`, `package.json`).
  Replaced the `shadcn-dropzone` wrapper with `useDropzone` from the existing
  `react-dropzone` library. The drag/drop area is a labelled `role="button"`
  with keyboard focus and focus-visible styling; the file input has an
  `aria-label` and is described by the format hint. `react-dropzone` is now a
  direct dependency (`^14.4.1`).
- **Authenticated Chrome QA** repeated at 390×844 against a disposable migrated
  PostgreSQL database on `127.0.0.1:3101`. Login, dashboard, source review,
  no-op edit (0 POST), cancel restore, empty-title validation, save edit,
  approve, reject, and usage all passed with 0 horizontal overflow, 0 console
  errors, 0 failed requests, and **0 unlabelled controls on every page**
  (previously 1 on the dashboard).

**Verified in this session:**

- Full `npm test` with real PostgreSQL (`TEST_DATABASE_URL`): **1,453 passed,
  0 failed, 0 skipped** (77 suites, 15 integration subtests).
- `npx tsc --noEmit`: exit 0. `npx next lint`: exit 0 with the same 3
  pre-existing warnings. `npm run build`: exit 0.
- `npm run simulate:operator` with explicit Impact fallback: exit 0, 2
  candidates, 1080×1920, 30.5 s clip, explicit fallback (not Anton).
- `npm run eval:report`: exit 0, `sheet valid: true`, 0 runnable/0 deferred,
  operator approval false; no quality score claimed.
- Migration testing: fresh empty database and existing baseline both no-drift on
  disposable PostgreSQL 16. The disposable container was removed after testing.

**Still blocked or unverified:** real Gemini, real Twitch, fresh Modal balance
and GPU dispatch, Anton font, eight reviewed evaluation URLs, production
deployment, and a production-schema migration rehearsal against an actual
backup/branch. Broad Workstreams D/E/G/H/J/L audits are still partial; the
budget policy ($30 credits, $24 cap, $6 reserve, $22 ceiling, anchor
`2026-12-01T00:00:00Z`) is unchanged. No claim of production readiness is made.

---

## 0A. Implementation and verification session — 2026-12-15 (continued)

Started at HEAD `72ff56bb5343ec0d706f1205b7239fd8c5abff88` on `main` with the
pre-existing dirty `ai-podcast-clipper-backend/asd` gitlink untouched. The
implementation is in commit `e928599`; the handoff file is committed separately
immediately after it. Nothing was pushed, deployed, dispatched, or written to
production, and no GPU or paid provider call was made.

**Implemented in `e928599`:**

- **Real PostgreSQL concurrency and integration tests** (`tests/integration/postgres.test.ts`,
  `npm run test:postgres`). A disposable `postgres:16-alpine` Docker container
  on loopback port `55432` was seeded with the Prisma schema via `prisma db push`.
  The 12 sub-tests pass against real PostgreSQL and cover: candidate save cap and
  approval preservation; edit approval invalidation and feedback; approve/reject;
  concurrent render claims (one winner); concurrent edit versus render claim;
  concurrent render enqueue (one job); queue claim, completion proof, failure,
  stale recovery; chunk claim CAS, commit replay refusal and stale requeue;
  Modal reserve/release/record atomicity; one-shot approval consumption; the
  budget advisory lock; and duplicate Stripe checkout idempotency. The Phase 0
  baseline migration `0001` assumes pre-existing base tables, so an empty DB was
  bootstrapped with `prisma db push`; `prisma migrate deploy` on an empty DB was
  not used and production migrations were not touched.
- **Stripe webhook replay fix** (`src/server/stripe-webhook.ts`,
  `src/app/api/webhooks/stripe/route.ts`). Credits are now applied in one
  transaction using a deterministic `AuditEvent` id `stripe:<eventId>` with
  `createMany({ skipDuplicates: true })` as the idempotency claim. A repeated or
  concurrent `checkout.session.completed` event adds credits once; unpaid
  sessions and unknown prices add nothing. Verified with 3 unit tests and a
  concurrent real-PostgreSQL test (credits increase from 10 to 160 once).
- **Upload confirmation hardening** (`src/actions/sources.ts`,
  `src/lib/sources/upload-intake.ts`). Re-confirming an upload can no longer
  move a source in `SCANNING`, `REVIEW`, `DONE`, etc. back to `READY`; the status
  is re-checked inside the write transaction. Duplicate URL submissions now
  return the existing source before probing again, and a concurrent unique-key
  race adopts the winning row instead of returning a database error.
- **Pre-hydration credential leak fix** (`src/components/login-form.tsx`,
  `src/components/signup-form.tsx`). Found during browser QA: submitting before
  React hydration used the browser default GET and put `email`/`password` in the
  query string. Both forms now declare `method="post"`.
- **Authenticated browser QA helpers** (`scripts/seed-local-qa.mjs`,
  `scripts/browser-auth-qa.mjs`, `npm run qa:seed`). The seed script refuses
  non-loopback database hosts and reads `QA_PASSWORD` from the environment.

**Verified in this session:**

- `npm test` with `TEST_DATABASE_URL` pointing at the disposable container:
  **1,442 passed, 0 failed, 0 skipped** (77 suites; includes the 12 integration
  sub-tests).
- `npx tsc --noEmit`: exit 0. `npx next lint`: exit 0 with the same 3 pre-existing
  warnings (`generation.ts`, `inngest/functions.ts`, `server/render.ts`).
- `npm run build`: exit 0. `npm run eval:report`: exit 0, `sheet valid: true`,
  0 runnable/0 deferred, operator approval false (read-only, no score claims).
- `CAPTION_FONT_FALLBACK_FAMILY=Impact CAPTION_FONT_FALLBACK_DIR=C:/Windows/Fonts
  npm run simulate:operator`: exit 0, 2 candidates, real FFmpeg clip 1080×1920,
  30.5 s, explicit Impact fallback (`fallback: true`, not Anton), playback URL
  signed without leaking the key, duplicate enqueue rejected with
  `ALREADY_CONSUMED`.
- **Authenticated Chrome QA** at 390×844 against a local seeded database on
  `127.0.0.1:3101` with dummy non-production credentials/S3/worker env:
  login → dashboard (source and finished clip visible); source review; no-op
  edit closed the form with **0 POST requests**; Cancel restored the original
  title; empty title disabled Save; a real edit saved; approval showed the
  expected message and Approved state; rejection with a reason saved; usage page
  showed anchor `2026-12-01T00:00:00Z`, measured/reserved/committed split and
  blocked reasons including `dashboard-balance-stale`. 0 horizontal overflow,
  0 uncaught console errors, 0 failed requests, 0 unlabelled controls on source
  review and usage. Dashboard reported 1 unlabelled hidden file input from the
  third-party `shadcn-dropzone` render.
- **Public Chrome smoke** (`scripts/browser-smoke.mjs`): `/login`,
  `/no-such-page`, `/api/health`, `/dashboard` (signed-out redirect to `/login`)
  all had 0 horizontal overflow, 0 console errors, 0 failed requests and 0
  unlabelled controls.

**Still not verified or blocked:** real Gemini, real Twitch, real Modal balance
and GPU dispatch, Anton font, eight reviewed evaluation URLs, production
deployment, and a production-schema migration rehearsal (Phase 0 baseline
assumes existing base tables). Broad Workstreams D/E/G/H/J/L audits were only
partially covered; no claim of production readiness is made.

---

## 0. Hardening session — 2026-12-15

Started at HEAD `056bf29de79ee959b3e7e7c346d5ddb25d3551e9` on `main`, with the
pre-existing dirty `ai-podcast-clipper-backend/asd` gitlink preserved and never
staged. Nothing was pushed, deployed, dispatched, or written to production.

**Local changes in this session:**

- **Usage dashboard (`/dashboard/usage`)**: now shows the configured billing
  anchor, the balance observation instant, measured vs reserved vs committed
  spend separately, and a **Dispatch is blocked** card listing the exact gate
  reasons (`anchor-unset`, `dashboard-balance-unset`,
  `dashboard-balance-unobserved`, `dashboard-balance-stale`, `over-ceiling`).
  The `$24` cap, `$6` reserve and `$22` project ceiling are unchanged. The
  configured `MODAL_CREDIT_PERIOD_START` was confirmed to still equal the
  approved `2026-12-01T00:00:00Z` value without printing `.env.local`.
- **Evaluation harness (T-030)**: slots can now carry `reviewedHighlights`
  (title, window, optional acceptable start/end ranges). New pure functions
  compute recall, precision, missed labels, false positives, duplicates,
  invalid model outputs, score-rank of each matched label, and per-category
  averages. `scripts/eval-report.ts` prints them when labels exist and says
  "no labels recorded" otherwise. Synthetic fixtures live in
  `tests/fixtures/eval-synthetic.json` and are clearly marked synthetic. The
  eight real reviewed URLs remain unset; no real quality claim is made.
- **Review edit form**: an edit that the server refuses now leaves the form open
  with the typed text, so a conflict does not force retyping. Cancel still
  restores the prior text; a no-op edit still closes without a request.
- **Stripe action**: `createCheckoutSession` now refuses an unauthenticated
  caller and an unknown credit-pack key before touching Stripe or the database.
- **Browser smoke helper**: `scripts/browser-smoke.mjs` drives an installed
  Chrome over CDP (no new npm dependency) to check public pages at a mobile
  viewport. Local result: `/login` and `/no-such-page` render with 0 horizontal
  overflow, 0 console errors, 0 failed requests and 0 unlabelled controls;
  `/dashboard` signed-out redirects to `/login`; `/api/health` with a dead DB
  returns 503 and the public `{status,ready,checkedAt}` shape only.

**Verification in this session:** full suite **1,425 passed, 0 failed**, `tsc`
clean, `next lint` exit 0 with the same 3 pre-existing warnings, `next build`
passed, and `npm run simulate:operator` passed with the real FFmpeg fixture and
the explicit Impact fallback (1080×1920, 30.5 s clip, `fallback: true`).

**Not verified (still external or blocked):** no local PostgreSQL exists, so
Prisma concurrency/transaction behaviour remains untested against a real
PostgreSQL; authenticated browser screens (`/dashboard`, source review, usage)
were not opened in a browser because no seeded local database is available and
production records must not be used; real Gemini, real Twitch, Modal balance,
GPU dispatch, Anton, eight reviewed eval URLs and production deployment remain
for external validation. The earlier handoff sections below are kept for
history; section A–H still describes the architecture and operator gates.

---

Written at the end of the session that closed at commit `0653ef3`.
Every value below was verified against the repository or a live system during
that session; anything remembered from an earlier report is labelled as such.
No secret, credential, connection string or presigned URL appears in this file.

Read this first, then run the sequence in section J.

---

## 0. Session update — local implementation after the first review session

This section supersedes nothing above; it records what changed after the review
edit work landed. Production was not touched.

**Local commits (all unpushed, branch `main`):**

| Commit | Purpose |
|---|---|
| `69c9cc4` | candidate title/description edit; review writes became a compare-and-swap on `(id, status, updatedAt)`; queue names why its claim lost |
| `e0bc5a2` | Edit affordance in the review card, with limits, counters and approval-invalidation messaging |
| `f464860` | Gemini usage is recorded for a billed reply even when its JSON fails validation |
| `4fb6376` | removed two dead, unsafe server actions: an unauthenticated `processVideo` (it could start processing any uploaded file id) and `actions/s3.ts`'s unvalidated presigned-upload action. Uploads already go through `src/lib/sources/upload-intake.ts`, which validates name, type and size. |
| `9297e0c` | explicit, recorded caption-font fallback (see below) |
| `9abdf15` | deterministic end-to-end operator simulation, CLI + e2e test |

**Caption font.** Anton is still not installed (O-03). The renderer still
refuses rather than substituting silently, but there is now one sanctioned,
explicit substitute: set **both** `CAPTION_FONT_FALLBACK_FAMILY` (e.g. `Impact`)
and `CAPTION_FONT_FALLBACK_DIR` (e.g. `C:\Windows\Fonts`) and the resolved face
is reported as `fallback: true`. `renderClip` returns `captionFont`, and
`actions/render.ts` logs `render.captions-font` with the family, the file and
whether it was a fallback. Half a configuration is an error, and Anton always
wins when present.

**End-to-end simulation.** `npm run simulate:operator` runs layout → scripted
Gemini (no network) → grounding/ranking/dedupe → candidate rows → edit (approval
invalidated) → approval → render-queue enqueue → **real FFmpeg render of a
synthesised 45 s fixture** → upload fake → playback URL → usage → retry
idempotency, and prints a JSON report. The same flow is asserted in
`tests/e2e/operator-simulation.test.ts` with a scripted encoder. To run the real
one today:

```
CAPTION_FONT_FALLBACK_FAMILY=Impact CAPTION_FONT_FALLBACK_DIR=C:/Windows/Fonts \
  npm run simulate:operator
```

It writes no database row, no B2 object and makes no provider call. A run without
the two font variables refuses with the O-03 instructions.

**Still blocked externally (unchanged):** the exact UTC Modal billing-period
anchor, a fresh dashboard balance, the O-06 approval and any GPU dispatch; real
Gemini (`GEMINI_API_KEY`/`GEMINI_ANALYSIS_CONSENT` unset); real Twitch
(`TWITCH_CLIENT_ID` unset); the eight reviewed evaluation URLs; and therefore a
production end-to-end run. None of these may be inferred from a passing mock.

**Resume safely:** verify HEAD is `9abdf15` or later with the dirty `asd`
gitlink present, run `npm test`, `npx tsc --noEmit`, `npm run lint` and
`npm run build`, then `npm run simulate:operator` as above. Then continue from
section G.

---

## A. Project overview

**What it does.** An operator-only SaaS that takes a long recording, analyses it
remotely on a GPU, proposes the moments worth clipping, and renders approved
clips as vertical 9:16 video with burned-in captions.

**Scope for v1.** The owner operates it. It is not a public self-service product.
There is no plan to promise virality, and no rendering happens before an explicit
human approval of each candidate.

**Ingestion sources.**

| Source | State |
|---|---|
| Direct upload to B2 (persisted object) | implemented, used by the current fixture |
| YouTube URL | adapter implemented, fetching verified, **gated off** |
| Twitch VOD URL | adapter implemented, **gated off** |
| Twitch chat replay | client implemented, needs a Client-ID and real authorization; not enabled |

**Processing architecture.**

```
upload / URL → Source ─ buildLayout → Section (7200 s) ─ Chunk (600 s, 30 s overlap)
                                              │
                       Inngest: scan/source.requested → scan/chunk.requested
                                              │
        claim (CAS) → readiness → budget gate → worker /v1/scan (Modal L40S)
                                              │
              poll /v1/runs/{id} → commit artefacts → candidates/draft.requested
                                              │
             draft (Gemini free tier) → candidates/finalize.requested (trim to 3-8)
                                              │
                            operator review + approval → local FFmpeg render
```

Key ideas: the durable state lives in Neon (source of truth), Inngest owns the
long waits, the laptop is a thin interface and the only renderer, and the GPU
does nothing but measure one chunk.

**Stack.** Next.js 15.3.2 / React 19 · FastAPI worker (Python) · Neon Postgres 18 ·
Prisma 6.7 · Inngest · Modal (L40S) · Backblaze B2 (S3-compatible) · FFmpeg ·
WhisperX · PySceneDetect · Auth.js · Stripe placeholders.

**Deliberately excluded from v1.** Public sign-up flow that bills real money
(Stripe keys are placeholders), multi-tenant isolation beyond owner scoping, DRM
or subscriber-wall circumvention, local PyTorch/Whisper inference, any automatic
cleanup of the operator's own files, and claims that YouTube terms or copyright
risk have been eliminated.

---

## B. Repository and environment

**Repository.** `C:\Users\SAMSUNG\Documents\ai-podcast-clipper-saas`

**Git.** Branch `main`, HEAD `0653ef3681ede9126049fdfd10ad355fd2beb5ee`
(`0653ef3`). The only configured remote is `origin →
https://github.com/Andreaswt/ai-podcast-clipper-saas.git`, which is the upstream
template the project was forked from. The owner's own repository
(`danielemmzy/ai-podcast-clipper-saas`) has **no remote configured here**, and
nothing from this session has been pushed.

**Directories.**

| Path | Responsibility |
|---|---|
| `ai-podcast-clipper-frontend/` | Next.js app, Prisma schema, Inngest functions, all operator scripts, Node tests |
| `ai-podcast-clipper-frontend/src/lib/pipeline/` | pure decision modules (no I/O): chunk state, layout, ranking, selection, drafting, finalize, money, billing, approvals, dispatch |
| `ai-podcast-clipper-frontend/src/server/` | Prisma/S3/HTTP adapters and services that carry those decisions out |
| `ai-podcast-clipper-frontend/src/inngest/` | durable functions: `scan-source`, `scan-chunk`, `draft-chunk`, `finalize-source`, `reconcile-chunks` |
| `ai-podcast-clipper-frontend/scripts/` | operator CLIs (health, fixture, dry-run, approval, budget, dispatch, rehearsal) |
| `ai-podcast-clipper-frontend/tests/` | `node --test` suites, pipeline (pure) and server (adapter) |
| `ai-podcast-clipper-backend/` | FastAPI worker (`chunk_worker.py`), real pipeline (`worker_pipeline.py`), Modal app (`modal_chunk_worker.py`), Python tests |
| `ai-podcast-clipper-backend/asd/` | a nested dirty gitlink that **must be preserved**; it is not part of this work |
| `tools/ffmpeg/` | portable `ffmpeg.exe` / `ffprobe.exe` (ignored by Git) |
| `docs/` | runbooks, reviews, evidence manifest directory |
| `phase0-migration.sql` | the reviewed Phase 0 DDL, applied in production |

**Environment files.** `ai-podcast-clipper-frontend/.env.local` (gitignored;
application and script configuration) and
`ai-podcast-clipper-backend/.env.modal.local` (the payload that creates the Modal
secret). Standalone scripts load `.env.local` explicitly via `--env-file`; they do
not inherit it from Next. Never print either file.

**Windows machine constraints.** Windows 10, Intel i7-6700HQ, 16 GB RAM, GTX 950M
with 2 GB VRAM (no usable CUDA), C: only. Disk has been as low as 5.58 GiB.
Therefore: no local PyTorch, no local Whisper model, no large downloads, no
assumption of a D: drive. The render path enforces an analysis budget of 900 MiB,
render 160 MiB, safety margin 256 MiB, install tools 224 MiB and an operating
reserve of 1 GiB.

**Role of each external service.**

| Service | Role |
|---|---|
| Neon | the source of truth for pipeline state; project `lingering-bird-33477939`, branch `br-tiny-breeze-bbu61plm` (`production`), database `neondb` |
| Backblaze B2 | private object storage for media, transcripts, observations and clips |
| Modal | one GPU app that measures a single 600 s chunk, plus a CPU web container that serves `/v1/health` and the job API |
| Inngest | durable orchestration, sleeps, retries and the reconciliation cron |

**Environment variable names and what they control** (values never recorded here):

| Name | Controls |
|---|---|
| `DATABASE_URL` / `DATABASE_URL_UNPOOLED` | pooled and direct Neon connections (Prisma needs both) |
| `AUTH_SECRET`, `AUTH_TRUST_HOST`, `BASE_URL` | Auth.js session and app origin |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `S3_BUCKET_NAME`, `S3_ENDPOINT` | B2 access; the same five values are in the Modal secret |
| `WORKER_GATEWAY` | `disabled` \| `fake` \| `http`; the evidence path requires `http` |
| `WORKER_URL`, `WORKER_TOKEN` | the Modal web endpoint and its bearer token (same value as `AUTH_TOKEN` in the Modal secret) |
| `MODAL_CREDIT_PERIOD_START` | the billing-period anchor; **unset**, and must stay unset until verified |
| `MODAL_MONTHLY_CAP_USD` | project cap; cannot exceed 24 |
| `MODAL_PROTECTED_RESERVE_USD` | protected reserve; cannot go below 6 |
| `MODAL_PROJECT_CEILING_USD` | optional explicit project ceiling; defaults to 22 |
| `MODAL_DASHBOARD_REMAINING_USD` | operator-read dashboard balance (currently 29.98, point in time) |
| `MODAL_DASHBOARD_BALANCE_OBSERVED_AT` | **unset**; when the balance was read (must be < 30 min old at dispatch) |
| `INNGEST_DEV` | points the app at the local Inngest dev server |
| `PROCESS_VIDEO_ENDPOINT`, `PROCESS_VIDEO_ENDPOINT_AUTH` | legacy single-request backend; `…_AUTH` equals the worker bearer token |
| `GEMINI_API_KEY`, `GEMINI_ANALYSIS_CONSENT` | drafting; both unset/false, so drafting refuses cleanly |
| `STRIPE_*`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | placeholders only |

Modal secret names in use: `ai-podcast-clipper-secret` (worker), plus unrelated
`vividgen-wan-secret` and `aws-secret` that belong to other projects — **do not
touch those**.

---

## C. Completed implementation history

All five hashes below were re-verified with `git log -1` at handoff time.

### Phase 0 — production schema migration and Prisma baseline (`2b6a06a`)

- **Implemented earlier in the session:** the reviewed 43-statement DDL
  (`phase0-migration.sql`, SHA-256 `3225f6e6…a829`) was applied to production in
  one transaction inside an explicit authorization, with the catalogue asserted
  before commit and the existing rows proved unchanged. `Clip.candidateId` was
  added; 10 pipeline tables and 8 enums created.
- **Then baselined** as `0001_phase0_pipeline` with `prisma migrate resolve
  --applied`; `migrate status` reports "Database schema is up to date" and
  `migrate diff` reports no drift. `2b6a06a` is the commit that added
  `prisma/migrations/0001_phase0_pipeline/migration.sql`.
- **Production change made:** yes, the schema (once, authorized, verified after).
- **Remaining restriction:** never run `prisma db push` or `prisma migrate dev`
  against production.

### Worker integration (`82a282f`)

- **Implemented:** one central worker-configuration validator
  (`src/lib/pipeline/worker-config.ts`) used by both Next and the scripts;
  strict URL/mode/token rules; typed refusals with credential-free messages;
  secret redaction; a separate response-body timeout in the HTTP client; schema
  failures in a 200 response now raise `GatewayUnavailableError`; and
  `checkWorkerHealth` + `npm run worker:health` reporting ten distinct outcomes
  and per-stage readiness.
- **Tests:** 47 new at the time; suite 1001 passing.
- **Production change made:** none (configuration only, in `.env.local`).
- **Remaining restriction:** the CPU web container measures only what it can; it
  cannot certify GPU stages.

### Phase 1 — first real B2/Neon fixture and dry-run (`0418a3e`)

- **Implemented:** pure fixture rules (`src/lib/pipeline/fixture.ts`) plus
  `src/server/fixture-service.ts` and `scripts/fixture-prepare.ts`
  (`fixture:verify` read-only, `fixture:prepare --apply`). Server-side
  `CopyObject` into `sources/source-first60/original`, duration measured by
  ffprobe over a short-lived presigned URL, 0–60 s validated against it, then
  three rows created inside one transaction only when absent. `verifyFixture`
  re-checks ownership, boundaries, PENDING status, zero attempts and the absence
  of fabricated artefacts.
- **Defect found and fixed:** `preflightEvidence` never checked the media object,
  so a deleted key could consume the approval and start a GPU container. It now
  HEADs the object between the scope check and the worker health check and returns
  `storage-unavailable`.
- **Tests:** 51 new; suite 1052.
- **Production change made:** the B2 copy and the three fixture rows — the only
  production writes in this phase, both authorized.
- **Remaining restriction:** no transcript, no candidate, no approval, no run.

### Phase 2 — dispatch separation, money, approval and budget gates (`54a0364`, `0653ef3`)

- **Implemented:**
  - the `--execute` branch was **deleted** from `scripts/evidence-run.ts`; it now
    refuses `--execute` and points at the new command, and a test reads the file
    to fail the suite if a dispatch-capable import or call ever returns;
  - `npm run evidence:dispatch` — target, strict config, strict anchor, durable
    run identity (`runId` ⇒ duplicate execution), full preflight, exact budget,
    plan printed with the price twice, confirmation
    `--execute --confirm dispatch:<chunkId> --accept-cost-usd:<exact>`,
    preflight re-run immediately before the first write, then one dispatch;
  - `src/lib/pipeline/money.ts` — integer micro-dollars, no floats;
  - `src/lib/pipeline/billing.ts` — strict `Z`-only month-start anchor, balance
    freshness, exact ceiling/headroom with per-refusal reasons;
  - `src/lib/pipeline/evidence-approval.ts` — scope, kind, operation, expiry
    (24 h from `approvedAt`), consumption, estimate/runtime sufficiency, and
    duplicate-active-approval prevention;
  - `npm run evidence:approval` (inspect; create only with `--create --by:<who>`)
    and `npm run evidence:budget` (read-only diagnostic);
  - the $22 ceiling became an explicit constant, and the ledger gate now bounds
    *headroom* with it, not just the number it prints (`0653ef3` fixed the
    approval status line that said "READY" when nothing was usable).
- **Tests:** 149 new; suite **1149 passing**.
- **Production change made:** none. Nothing was created, consumed, claimed or
  spent. Production row counts were identical before and after every command run.

---

## D. Current production state

Verified live during Phase 2 unless marked historical.

| Fact | Value |
|---|---|
| Neon project / branch / database | `lingering-bird-33477939` / `br-tiny-breeze-bbu61plm` (`production`) / `neondb`, PostgreSQL 18.7 |
| PITR window | `history_retention_seconds = 21600` (6 hours), measured 2026-12-08 |
| Migration ledger | one row: `0001_phase0_pipeline`, finished 2026-12-07T01:05:18Z, `rolled_back_at` null |
| Schema parity | `verifyPhase0Catalog` → 0 problems; `prisma migrate status` → up to date; `migrate diff` → no difference |
| Fixture source | `source-first60` — owner `cmwkqe5h60000vng8c6le82un`, `UPLOAD`/`PERSISTED_UPLOAD`, status `READY`, `durationSec` 100, `sizeBytes` 7,552,931, not deleted |
| Fixture section | `section-first60` — source `source-first60`, index 0, 0–60 s, `PENDING`, `candidateCount` 0 |
| Fixture chunk | `chunk-first60` — source `source-first60`, section `section-first60`, index 0, 0–60 s, status **PENDING**, attempts **0**, `runId` null, no audio/transcript keys |
| Row counts | `User` 1 · `UploadedFile` 1 · `Clip` 2 · `Source` 1 · `Section` 1 · `Chunk` 1 · `Approval` **0** · `QuotaLedger` **0** · `Candidate` **0** · `AuditEvent` **0** |
| B2 source object | bucket `ai-podcast-clipper-daniel`, region `us-east-005`, key `39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4`, 7,552,931 bytes, `video/mp4`, ETag `7cad2e33b4fd145a9c927d9409b228a7`, duration 100.014667 s, H.264 640×360 30 fps, AAC 48 kHz stereo |
| B2 destination object | `sources/source-first60/original`, same size, `video/mp4`, same ETag, Range GET `bytes=0-1023` → 206 with 1,024 bytes |
| Worker app | `ai-podcast-clipper-chunk-worker`, `ap-FxviDv87pkte8qtJ1LZITB`, state `deployed`, no running containers |
| Worker endpoint | `https://danielemmzy--ai-podcast-clipper-chunk-worker-web.us-east.modal.run`, resolved from the deployed function |
| Worker build reported | `33bddefdd80299598a2edaf71c3b83cc5f47b548` (matches the repository's worker sources; only a Python *test* file changed since) |
| Worker auth | no token → 401, wrong token → 401, approved token → 200 |
| Worker health | `ffmpeg` true, `ffprobe` true, `ytdlp` false, `fonts` false, `diskFreeMb` 524283, `aslLocal` false, `asrRemote` false, `volumeWarm` false, `ready` false, `pipelineSource` `measured`, model `large-v2` |
| Worker stages | `media` false · `asr` false · `observations` false · `upload` false |

Historical values from earlier reports (not re-verified at handoff): Modal
dashboard balance $29.98 (operator-supplied), build time 239.32 s for image
`im-DBWSHUXoi7jSUugim1BOFq`, and the earlier $0.20/$28 figures from the O-01
report. Treat them as history, not measurements.

---

## E. Current implementation and commands

Run every command from `ai-podcast-clipper-frontend/`. Exit codes are stable and
documented in each script's header.

| Command | What it does | Writes? | Can cost money? |
|---|---|---|---|
| `npm run worker:health` | one authenticated `GET /v1/health`; prints endpoint host (never the token), every stage, and the readiness blockers | **read-only** | **no** |
| `npm run fixture:verify` | HEADs both B2 objects, does a 1,024-byte range read, reads the three rows and checks every relationship | **read-only** | no |
| `npm run fixture:prepare` | the above, plus `CopyObject` when the destination is absent and the three rows when missing; idempotent | **writes** (B2 copy, 3 rows) | no |
| `npm run evidence:dry-run` | manifest → fixture → scope → media → worker health → approval; prints what would block a dispatch. **Permanently non-dispatching** — the dispatch code path was deleted and a test enforces it | **read-only** | **no** |
| `npm run evidence:approval` | lists every `modal-evidence-run` row with scope, estimate, age, expiry and whether a run could proceed | **read-only** | no |
| `npm run evidence:approval -- --create --by:<operator>` | creates the O-06 approval if scope and owner check out and no live duplicate exists; writes an `approval.created` audit row | **writes** (1 row + audit) | no |
| `npm run evidence:budget` | resolves the anchor strictly, ages the balance, sums the ledger for the period, prints the ceiling/headroom arithmetic and the missing manual value | **read-only** | no |
| `npm run evidence:dispatch` | prints the plan, then requires `--execute --confirm dispatch:<chunkId> --accept-cost-usd:<exact>`; re-runs the preflight immediately before dispatch | **writes** when confirmed | **yes, one GPU run** |
| `npm run db:rehearse:phase0` | applies the 43 statements inside a transaction on a *disposable branch* and rolls back | writes to that branch only | no |

Safe failure conditions you will see today: `worker:health` → `not-ready` (exit
1); `evidence:dry-run` → `approval-unavailable` (exit 1); `evidence:budget` →
`BUDGET NOT READY (anchor-unset, balance-stale)` (exit 1); `evidence:approval` →
`NO USABLE APPROVAL` (exit 1); `evidence:dispatch` → `anchor-unset` (exit 6)
before anything is claimed. All of these are correct behaviour, not defects.

**The two commands are separate by construction.** `evidence:dry-run` cannot
dispatch even if an approval appears, and `evidence:dispatch` never runs from a
dry-run invocation.

---

## F. Current safety gates

| Gate | Value | Why it exists |
|---|---|---|
| Modal hard cap | **$24** | the reviewed ceiling on project spend; `resolveCapUsd` refuses anything higher, so an env edit cannot raise it |
| Protected reserve | **$6** | leaves the workspace a floor so this project cannot drain the account; refuses anything lower |
| Effective project ceiling | **$22** | `min(cap, projectCeiling)`; it is now an explicit constant because with a $29.98 balance the old `balance − reserve` formula silently produced $23.98 — a policy change nobody approved |
| Dashboard balance | **$29.98**, operator-reported | the outer bound on the whole workspace; **point in time**, not a live query. Modal exposes no billing balance through the CLI/API used here, so it can never be independently verified by an agent |
| Balance freshness | **< 30 minutes** | a ceiling computed from an unlabelled number is a guess; `MODAL_DASHBOARD_BALANCE_OBSERVED_AT` is unset, so this gate currently refuses |
| `MODAL_CREDIT_PERIOD_START` | **unset** | the ledger pauses rather than guessing which month it is in; `new Date("2026-12-01")` is a different instant on every machine |
| `WORKER_PIPELINE_READY` | **unset** | setting it is an operator attestation that a GPU run has already succeeded; setting it before evidence would turn a claim into a green light |
| Approval gate | one row, one scope, one price, 24 h | an approval is a document, not a permission level: it names the source, section, operation, estimate and runtime, and is consumed atomically |
| Dispatch confirmation | `--execute --confirm dispatch:<chunkId> --accept-cost-usd:<exact>` | a spend authorization that one word can satisfy is not an authorization |

In Phase 2 **no GPU task, no Gemini request, no Inngest event, no `/v1/scan`, no
candidate, no render and no quota debit occurred**, and the Modal container list
was empty at the end.

---

## G. Remaining blockers before the first real GPU test

In order. None of these may be invented or skipped by the next agent.

1. **Obtain authoritative confirmation of the exact UTC instant of the Modal
   billing-period start.** The dashboard's "December 1–31" is a label; it does
   not give the instant. It must be an explicit UTC instant at `00:00:00` on the
   1st, e.g. `2026-12-01T00:00:00Z`, and it must come from the operator or an
   authoritative source. Set `MODAL_CREDIT_PERIOD_START` only then.
2. **Re-read the Modal dashboard balance** and record both the amount
   (`MODAL_DASHBOARD_REMAINING_USD`) and the instant it was read
   (`MODAL_DASHBOARD_BALANCE_OBSERVED_AT`, ISO-8601). It must be re-read within
   30 minutes of a dispatch.
3. **Run `npm run evidence:budget`** and require `BUDGET READY`.
4. **Obtain explicit authorization to create the O-06 approval.** The previous
   instruction was that the approval must not be created until separately
   authorized.
5. **Create it:** `npm run evidence:approval -- --create --by:<operator>`, then
   inspect it with `npm run evidence:approval`.
6. **Record the returned approval id** in `docs/evidence/first60.json` as
   `approvalId`, replacing the `REPLACE_WITH_O06_APPROVAL_ID` placeholder. Do not
   invent an id.
7. **Review the dispatch plan** — `npm run evidence:dispatch` without the
   confirmation flags prints the target, the estimate and the plan, then refuses
   with exit 9. Check the scope, the price and the approval it names.
8. **Obtain explicit operator authorization before GPU dispatch**, then run the
   full confirmation. This is the only command that spends money.

---

## H. Next implementation stage (after the first evidence run)

Do not treat any of this as done. Once one real 60 s chunk has completed:

1. **Inspect the actual transcript output.** Open the uploaded transcript object,
   confirm word timings are global (0–60 s inside a 100.015 s source), confirm the
   fallback path when alignment fails, and compare the stored `transcriptHash`
   with a recomputation.
2. **Verify global timestamps and overlap.** The fixture has one chunk, so
   overlap is untested: a second chunk (600 s window, 30 s overlap) is needed to
   prove that `mergeOverlapWords` neither duplicates nor drops words at the seam.
3. **Verify observation extraction.** Check `ChunkObservations` scene cuts,
   loudness samples and chat buckets are inside the chunk window, that
   `sceneCount`/`rmsPeak` match the object, and that `observationsKey` persisted.
4. **Validate candidate quality and boundaries.** Confirm candidates are 20–45 s,
   that at most three per chunk and forty per source were written, that the source
   trim produced 3–8, and that every window snaps to stored word timings.
5. **Verify persistence and retry behaviour.** Re-emit the same events and prove
   no duplicate transcript, observation, candidate or ledger charge appears; then
   kill a run mid-flight and prove the reconciler adopts rather than duplicates.
6. **Only then, rendering.** The render path needs the Anton font (O-03) before a
   real clip can burn captions.

---

## I. Known risks and lessons

- **Neon suspends compute.** During Phase 2 the database became unreachable for a
  couple of minutes (`Can't reach database server …`) and recovered on its own;
  the branch reported `ready` again. Retry once before concluding anything is
  broken, and expect the same cold-start before an evidence run.
- **CPU health is not GPU readiness.** The web container answers `/v1/health`
  from a CPU container with stubbed stage implementations; it will always report
  the four stages false until a GPU run has been measured and attested.
- **The Modal balance cannot be read programmatically** through the CLI/API used
  so far. Treat any stored balance as a point-in-time operator claim.
- **Never download models or run large inference locally.** This machine has no
  usable CUDA and has been as low as 5.58 GiB free.
- **A 200 from `/v1/health` means the service is alive, not that the pipeline is
  ready.** The readiness gate exists because an available-but-unready worker
  silently wastes a chunk attempt.
- **Never let a dry-run become a dispatch** through an environment change or the
  appearance of an approval row. That separation is structural and tested; keep
  it that way.
- **Preserve production data and Git work.** The `asd` gitlink is dirty on
  purpose. Production rows were never mutated except for the authorized fixture
  and schema work.
- **Money is not a float.** Rounding drift in a spending gate is a defect; the
  exact-arithmetic module exists for that reason.

---

## J. Exact next-session starting instructions

1. Read this handoff in full.
2. Verify Git: `git -C C:\Users\SAMSUNG\Documents\ai-podcast-clipper-saas status`
   — expect branch `main`, HEAD `0653ef3` (or later legitimate work), the dirty
   `ai-podcast-clipper-backend/asd` gitlink and the untracked `tatus --short`
   file. Do not clean, reset or delete either.
3. Inspect the current evidence stack before changing anything:
   `scripts/evidence-dispatch.ts`, `scripts/evidence-run.ts`,
   `src/lib/pipeline/{billing,money,evidence-approval,evidence-dispatch}.ts`,
   `src/server/evidence-run.ts`.
4. Run these read-only checks to refresh live state (no writes, no spend):
   `npm run worker:health`, `npm run fixture:verify`,
   `npm run evidence:dry-run`, `npm run evidence:approval`,
   `npm run evidence:budget`.
5. Continue from the operator gates in section G — starting with the exact UTC
   billing-period anchor and a fresh dashboard balance.
6. **Do not repeat** Phase 0 (migration and baseline are applied and verified),
   the worker integration, Phase 1 (the fixture exists and is verified) or
   Phase 2 (dispatch separation, money, approval and budget gates). Do not add
   another schema migration, do not re-copy the B2 object, and do not create a
   second approval row.
