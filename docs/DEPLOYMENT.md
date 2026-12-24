# Deployment

**Status: never deployed.** No production deployment has been performed from this
repository. Every step below is the procedure to follow, not a record of one. The
first deployment needs the operator's explicit approval.

Commands run from the repository root unless stated otherwise.

---

## 0. What the install needs

| Service | Role | Required |
|---|---|---|
| Neon Postgres | source of truth; the Phase 0 migration is already applied to the current branch | yes |
| Backblaze B2 | private object storage for media, transcripts, observations and clips | yes |
| Inngest | durable workflow runtime (cloud, or the local dev server) | yes |
| Modal | the GPU chunk worker | yes, before any chunk can be transcribed |
| Gemini (free tier) | candidate drafting | yes, before candidates appear |
| Twitch application Client-ID | VOD chat replay | optional; media works without it |
| Stripe | credit checkout and webhook | optional for operator-only V1; disabled by default (`BILLING_ENABLED=false`) |

The laptop that runs the app also runs FFmpeg for rendering. A deployed app
without a renderer can review and approve, but cannot produce a clip.

### Provider readiness (2026-12-24)

`node scripts/check-integrations.mjs` reports presence, shape and missing
variable names without values. The 2026-12-24 session ran one bounded Gemini
live validation under explicit authorization; no other provider was contacted
for a write, payment, GPU run or production event.

| Provider | Local state | Missing / blocker |
|---|---|---|
| Gemini | key and consent present; model changed to `gemini-3-flash-preview` because `gemini-2.5-flash` returns HTTP 404 "no longer available to new users"; one controlled live call succeeded (valid candidate, usage recorded, paid-tier estimate under $0.001); base URL `https://generativelanguage.googleapis.com/v1beta`, 60 s timeout, no automatic retry | None for bounded drafting; production use still needs operational monitoring |
| Twitch | Client-ID missing; chat replay unavailable; yt-dlp `2026.11.23` is present at `tools/yt-dlp/yt-dlp.exe`; media ingestion stays optional | `TWITCH_CLIENT_ID` (optional only for chat replay) |
| Inngest | dev mode only; no event or signing key; cloud health requires both | `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, unset `INNGEST_DEV`, and a real sync/integration test |
| Modal | gateway `http`, URL valid and secure, token configured, budget anchor valid; worker `/v1/health` answers but reports `ready: false` (remote ASR unavailable, pipeline stages media/asr/observations/upload not ready, build `33bddefdd80299598a2edaf71c3b83cc5f47b548`); balance observation from `2026-12-09T07:42:00Z` is stale (over 21,000 min); no dispatch | fresh Modal dashboard balance observation, a worker build with ready stages, new approval, explicit authorization |
| Stripe | placeholder keys; billing disabled by default; no Stripe call made | None for billing-disabled V1; when enabled: real `sk_test_`, `pk_test_`, `whsec_`, three distinct price ids |
| Backblaze B2 | production bucket credentials configured and untested; isolated test missing; production key authorizes (`AUTH_HTTP=200`) but lacks `writeKeys`, `deleteKeys`, `deleteBuckets` and `writeBuckets`-only without key grants | `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID`, `B2_TEST_SECRET_ACCESS_KEY` from a dedicated isolated test bucket; production key cannot create a restricted test key |
| Local tools | FFmpeg, FFprobe and yt-dlp present; Anton font missing | Anton font is required for default captioned render; explicit local fallback only |

### Required settings vs optional features (V1)

Required for a working operator-only V1:

- Neon `DATABASE_URL` and `DATABASE_URL_UNPOOLED`, `AUTH_SECRET`, `BASE_URL`
  (HTTPS origin in production).
- Private Backblaze B2 bucket plus `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_REGION`, `S3_BUCKET_NAME`, `S3_ENDPOINT`, and CORS for browser uploads.
- Inngest cloud: `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`, with
  `INNGEST_DEV` unset. Local development may use `INNGEST_DEV=1` instead.
- Modal worker (`WORKER_GATEWAY=http`, `WORKER_URL` over HTTPS with
  `WORKER_TOKEN`) and the approved budget settings/anchor before any dispatch.
- Gemini `GEMINI_API_KEY` plus `GEMINI_ANALYSIS_CONSENT=true` before drafting.
- `FEATURE_SOURCE_V2=true` (the default) so the V1 source pipeline is active.
- FFmpeg and FFprobe on the render host, plus the licensed Anton font required
  by default (or an explicit fallback only for local simulation).

Optional or feature-gated:

- Stripe/billing (`BILLING_ENABLED=false` by default): no Stripe configuration
  is needed while disabled; see the billing policy below.
- `TWITCH_CLIENT_ID`: enables VOD chat replay; media ingestion still works
  without it.
- URL ingestion (`URL_INGESTION_ENABLED=true`) needs the approved `yt-dlp`
  binary and FFmpeg pair; upload-only V1 can leave it unused or turned off.
- Local ASR is not required; analysis uses the remote worker.
- `PROCESS_VIDEO_ENDPOINT` and `PROCESS_VIDEO_ENDPOINT_AUTH` are legacy values
  still required by `src/env.js`; they are never called when
  `FEATURE_SOURCE_V2=true`. Keep them set to non-empty placeholders unless the
  retired legacy path is explicitly needed.

### Safe preflight (no network, no writes)

Run these before any deployment review. They print no secret values:

```bash
cd ai-podcast-clipper-frontend
node scripts/check-integrations.mjs   # presence/format only
npm run release:preflight             # explicit local/external gates, JSON
npm run eval:report -- --json         # evaluation readiness
npm run eval:labels                   # real reviewed labels validation
```

`release:preflight` exits 0 when no local structural blocker exists. External
blockers (`migration-rehearsal`, `budget-observation`, `b2-isolated-test`,
`gemini`, `twitch`, `inngest`, `modal-worker`, `dispatch-preflight`,
`evaluation-real-labels`, `deployment`) remain explicit and need operator
credentials or authorization. When billing is disabled (default), the `stripe`
gate is reported as `disabled` and is not a V1 blocker; when
`BILLING_ENABLED=true`, Stripe configuration and webhook validation are
required. Its JSON includes a `summary` that separates `localStructural`,
`externalValidation` and `explicitAuthorization`, plus a `dispatch-preflight`
gate with every known dispatch blocker. It never calls a provider, the database
or S3. Test, build, TypeScript, lint and browser results are verified separately
and recorded in `docs/RELEASE-CHECKLIST.md`.

---

## 1. Configuration

1. Copy `ai-podcast-clipper-frontend/.env.example` to
   `ai-podcast-clipper-frontend/.env.local` and fill it in. Every variable is
   documented in the file; the schema in `src/env.js` fails the boot if a
   required value is missing.
2. Never commit `.env.local`. Confirm it is ignored:

   ```bash
   git -C .. check-ignore -v ai-podcast-clipper-frontend/.env.local
   ```

3. Budget values that are policy, not preference:
   - `MODAL_MONTHLY_CAP_USD` can be lowered, never raised above 24.
   - `MODAL_PROTECTED_RESERVE_USD` defaults to 6 and cannot be lowered.
   - `MODAL_PROJECT_CEILING_USD` defaults to 22 and cannot be raised above 22.
   - `MODAL_CREDIT_PERIOD_START` must be the exact UTC start of the current
     Modal included-credit period. The approved anchor is
     `2026-12-01T00:00:00Z`; a different value blocks the preflight.
   - `MODAL_DASHBOARD_REMAINING_USD` plus `MODAL_DASHBOARD_BALANCE_OBSERVED_AT`
     must be re-read within 30 minutes of any dispatch. The dispatch gate now
     refuses a missing, unparseable or stale observation before reading the
     ledger or consuming an approval.
4. Leave `WORKER_PIPELINE_READY` unset until `/api/health` reports a measured
   ready pipeline. It is an attestation, not a switch.
5. Keep the public signup closed (`SIGNUP_ENABLED=false`) unless an invite code
   is configured. The operator-only install has no public signup.
6. Leave `BILLING_ENABLED=false` for operator-only V1. Stripe variables may be
   empty in that mode. Set `BILLING_ENABLED=true` only when the Stripe keys,
   price ids and webhook are real and tested.
7. Keep `FEATURE_SOURCE_V2=true` (the env default). `false` selects the retired
   legacy single-request workflow and is a preflight blocker for V1.

### Billing-disabled V1 deployment

V1 can safely deploy with `BILLING_ENABLED=false` (the default) and empty
`STRIPE_*` / `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` values:

- The dashboard hides the "Buy credits" buttons and `/dashboard/billing` shows
  a disabled notice instead of purchase forms.
- `createCheckoutSession` refuses before creating a Stripe client when billing
  is off or misconfigured.
- `signUp` does not call Stripe; public signup is closed, so create the first
  operator account with `scripts/create-test-user.mjs` against the target
  database.
- `POST /api/webhooks/stripe` returns HTTP 503 without verifying signatures,
  retrieving sessions or granting credits.
- Health and logs expose no Stripe values; release preflight reports billing as
  disabled and does not treat placeholders as an active billing setup.
- Default signup credits are a display/legacy field. The V1 scan pipeline does
  not sell or consume purchased credits; do not enable `BILLING_ENABLED=true`
  until billing behavior is approved and tested.

### Stripe and credit policy (when billing is enabled)

Stripe credentials in `.env.local` are placeholders and no live transaction has
run. When billing is approved:

- Use test-mode keys first (`sk_test_`, `pk_test_`, `whsec_`) and distinct
  `STRIPE_SMALL_CREDIT_PACK`, `STRIPE_MEDIUM_CREDIT_PACK` and
  `STRIPE_LARGE_CREDIT_PACK` price ids. Release preflight reports missing,
  placeholder or duplicated values.
- Credits are granted once for `checkout.session.completed` and
  `checkout.session.async_payment_succeeded` only when `payment_status=paid`, a
  customer id exists, and the retrieved session has exactly one line item with a
  configured pack price. Unpaid, missing-customer, multiple-line-item and
  unknown-price sessions grant no credits.
- Replayed events are idempotent by Stripe event id. A failed credit
transaction returns HTTP 500 so Stripe retries; the first successful attempt
  grants once.
- Refund and dispute events (`charge.refunded`, `charge.dispute.created`) never
grant credits and are acknowledged without automatic credit deduction. Credit
clawback is a manual operator decision because credits are a balance that can be
already spent; record the adjustment in the audit trail.

---

## 2. Database

The schema is applied by migration, never by `prisma db push`.

```bash
cd ai-podcast-clipper-frontend
npx prisma migrate status     # expect: up to date, 0001_phase0_pipeline applied
npx prisma generate
```

Migration order is `0000_base_schema` then `0001_phase0_pipeline`. Verify the
starting production schema read-only on an isolated branch first; the exact
baseline rules are in `prisma/migrations/README.md`. Do not run `migrate resolve`
or `migrate deploy` against production without an approved snapshot/branch
rehearsal and an explicit deployment window.

To apply a *future* migration:

```bash
npx prisma migrate deploy     # uses DATABASE_URL_UNPOOLED
```

Never run `prisma migrate dev` against production: it can reset the branch.

---

## 3. Build and start the app

```bash
cd ai-podcast-clipper-frontend
npm ci
npm run build                 # exit 0 is the gate; it also type-checks
npm start                     # serves on PORT, default 3000
```

A production start needs a host with a persistent process (not a static file
host): server actions, Inngest and the health probe are all request-time code.

Set `BASE_URL` to the public origin and `AUTH_SECRET` to a long random value.

---

## 4. Inngest

Local development:

```bash
npm run inngest-dev           # dev server on :8288
```

Cloud:

1. Create (or open) the app in Inngest.
2. Set the app URL to `https://<your-origin>/api/inngest`.
3. Copy the event key into `INNGEST_EVENT_KEY` and unset `INNGEST_DEV`.
4. Confirm the functions are registered: `/api/inngest` answers a GET for the
   app, and the Inngest dashboard lists `scan-source`, `scan-chunk`,
   `draft-chunk`, `finalize-source`, `reconcile-chunks`.
5. Production checklist: unset `INNGEST_DEV`; set `INNGEST_EVENT_KEY` and
   `INNGEST_SIGNING_KEY` from the Inngest app; confirm the function URL is
   `https://<origin>/api/inngest`; verify `/api/health` reports `inngest` as
   configured in cloud mode. `/api/health` reports `inngest` as degraded and
   names any missing key until both keys are present. Send one test event only
   with explicit approval. Do not keep dev mode and a cloud key together.

Event payloads are validated by `src/inngest/event-schemas.ts`. Malformed
events fail before any database or worker call. Each function uses bounded
retries, concurrency 1, and database compare-and-set for duplicate delivery.

The reconciliation cron (`*/5 * * * *`) is what recovers a chunk whose event was
lost; without a running Inngest there is no recovery.

---

## 5. Object storage (B2)

1. The bucket must be **private**. Nothing in the app makes an object public;
   playback and download use short-lived presigned URLs.
2. Use a dedicated application key scoped to the bucket. Never test against the
   production bucket. Isolated verification currently has no test bucket/key and
   requires explicit authorization. Minimum safe setup when approved:
   - Create a separate private bucket (for example `aipc-isolated-test`) in the
     same region as `S3_ENDPOINT`; never reuse `S3_BUCKET_NAME`.
   - Create an application key restricted to that bucket with only the
     read/write/delete/list permissions needed for the tiny lifecycle test.
   - Set `B2_TEST_BUCKET_NAME`, `B2_TEST_ACCESS_KEY_ID` and
     `B2_TEST_SECRET_ACCESS_KEY` in `.env.local`; leave production `S3_*` and
     `AWS_*` values unchanged.
   - Run `npm run release:preflight`; it rejects test values equal to the
     production bucket or keys. Live upload still needs explicit approval.
   - Current state (2026-12-24): none of `B2_TEST_BUCKET_NAME`,
     `B2_TEST_ACCESS_KEY_ID` and `B2_TEST_SECRET_ACCESS_KEY` is configured.
     `node scripts/check-integrations.mjs` lists them under
     `backblazeB2.isolatedTestMissingVariables`. `release:preflight` was checked
     with temporary production-matching test values and rejected them
     (`ok: false`, `b2-isolated-test` = `blocked-local`, both
     `sharesProductionBucket` and `sharesProductionKey` true); `.env.local` was
     restored byte-for-byte afterwards.
   - The configured production B2 application key authenticates read-only
     (`AUTH_HTTP=200`) but lacks `writeKeys`, `listKeys`, `deleteKeys` and
     `deleteBuckets` capabilities, so it cannot create a restricted isolated
     test key or clean up a test bucket. An account-level key or dashboard
     access is required before this lifecycle can run.
   - Once an isolated bucket/key exists and a live test is explicitly
     authorized, run one bounded synthetic lifecycle using the test bucket only:
     1. Upload one tiny synthetic fixture through a presigned PUT.
     2. HEAD the object; confirm size and content type.
     3. Confirm once; confirm exactly one `source-original` artifact and READY
        source are recorded.
     4. Request private playback; verify the URL works for the owner and is not
        public.
     5. Verify presigned URL expiry (600 s upload PUT; playback expiry is
        enforced by storage) by checking an expired URL is rejected.
     6. Repeat confirmation; verify idempotency creates no second artifact.
     7. Submit a size/content-type mismatch; verify it is rejected without a
        READY source.
     8. Delete the fixture and verify cleanup; leave production objects
        untouched. Never call production storage from tests.
3. CORS must allow the browser's presigned PUT for direct uploads:

   ```bash
   node ai-podcast-clipper-frontend/scripts/b2-cors-apply.mjs
   node ai-podcast-clipper-frontend/scripts/cors-check.mjs
   ```

4. Verify connectivity and the existing fixture objects (read-only):

   ```bash
   cd ai-podcast-clipper-frontend && npm run fixture:verify
   ```

---

## 6. Modal worker

Deploying the worker is a separate, paid-infrastructure step; see
`docs/WORKER-MILESTONE-PLAN.md` and `docs/FIRST-60S-RUN.md`.

```bash
cd ai-podcast-clipper-backend
.venv/Scripts/modal deploy modal_chunk_worker.py
```

Then set `WORKER_GATEWAY=http`, `WORKER_URL` and `WORKER_TOKEN` in `.env.local`.
The worker's `/v1/health` route is CPU-served: a 200 means the service is alive,
not that the GPU can transcribe. `/api/health` reports those separately.

Before any GPU dispatch, re-read the Modal dashboard balance and record both
`MODAL_DASHBOARD_REMAINING_USD` and `MODAL_DASHBOARD_BALANCE_OBSERVED_AT`. A
stale or missing observation blocks the gate. Do not refresh or invent the
balance from a script, and do not reuse a consumed approval. Run
`npm run release:preflight` to see local dispatch blockers and
`npm run evidence:dry-run` for the read-only ledger/approval/worker preflight;
neither command dispatches GPU work. `WORKER_PIPELINE_READY` stays unset until a
measured GPU run proves readiness.

### Final GPU dispatch checklist

Do not dispatch without fresh dashboard evidence and explicit written
operator authorization. Re-check every item immediately before a run:

1. **Fresh dashboard balance**: read the Modal dashboard and record
   `MODAL_DASHBOARD_REMAINING_USD` plus UTC
   `MODAL_DASHBOARD_BALANCE_OBSERVED_AT`. The observation must be under 30
   minutes old; a script must not invent or refresh it. Current local
   observation is stale (`2026-12-09T07:42:00Z`, over 21,000 minutes on
   2026-12-24). The worker health check on 2026-12-24 answered but reported
   `ready: false` (stages not ready), so no dispatch was attempted.
2. **Budget policy unchanged**: $30 monthly credits, $24 hard cap, $6 protected
   reserve, $22 project ceiling, anchor `2026-12-01T00:00:00Z`. Compute effective
   headroom as the lower of cap/ceiling and dashboard balance minus reserve,
   minus already committed measured + reserved spend from the ledger.
3. **Approval**: use a fresh, unconsumed approval for `modal-evidence-run`;
   O-06 is consumed and must not be reused. Record approval id, approved USD
   ceiling and expiry.
4. **Scope**: record source id, section id, chunk id, time range, attempt,
   manifest path and expected GPU duration/cost.
5. **Pre-dispatch checks**: run `npm run evidence:dry-run` for the read-only
   ledger/approval/worker preflight, then `npm run release:preflight`; both
   must show no unresolved dispatch blocker. Do not run `evidence:dispatch`
   until all items pass and the operator confirms the exact chunk and cost.
6. **Failure recovery**: confirm retry policy, worker cancellation, approval
   release/recovery path and how an exhausted/failed chunk is reported.
7. **Spend reconciliation**: after the run, record measured GPU seconds and USD
   against the ledger and dashboard; keep `WORKER_PIPELINE_READY` unset until
   measured evidence proves the pipeline ready.

---

## 7. Verify the deployment

```bash
curl -s https://<origin>/api/health | jq
```

Expected shape while signed out:

```json
{ "status": "degraded", "ready": false, "checkedAt": "..." }
```

`status` is `ok` only when every dependency is healthy. `ready` requires the
database, bucket, Inngest, worker and a measured-ready pipeline. `503` means at
least one dependency is down; the signed-in view names which.

Then, as the operator:

1. Sign in (create the first account with
   `node scripts/create-test-user.mjs you@example.com '<password>'`, because
   public signup is closed).
2. Submit a source and watch the sections progress on its page.
3. Approve one candidate and render it.
4. Download the clip from the dashboard.

Operator acceptance checks: protected routes redirect when signed out; an
invalid login is refused; upload validation rejects bad type/size and requires
rights confirmation; a failed upload leaves no READY source; review edit,
approve, reject and retry work; the usage page shows the anchor, measured vs
reserved vs committed spend and all blocker reasons; `/api/health` never leaks
credentials or hosts to a signed-out caller. On a billing-disabled deployment,
confirm `/dashboard` has no Buy credits button, `/dashboard/billing` shows the
disabled notice, and `POST /api/webhooks/stripe` returns 503 without granting
credits. A smoke run should also confirm upload, scan, draft, approval, render,
private playback and cleanup on a disposable source before real use.

---

## 8. Monitoring and logging

- `/api/health` is the liveness/readiness probe. Signed-out callers receive only
  `status`, `ready` and `checkedAt`; signed-in operators receive per-dependency
  checks and blockers. Degraded responses are logged by the app without host
  names or secrets.
- Application logs go through `src/lib/pipeline/log.ts`. Presigned URL queries,
  bearer tokens, connection strings, access keys and long opaque blobs are
  redacted before writing. Storage errors returned to clients pass through
  `src/server/storage-errors.ts`.
- A degraded health response returns HTTP 503 so uptime monitoring fails loudly.
- No external error-monitoring service is configured; confirm the host's log
  retention before production use.

---

## 9. Rollback

| Change | Rollback |
|---|---|
| App code | redeploy the previous build; no schema change is required by app code |
| Migration | forward-only: restore the pre-apply Neon snapshot/branch; never run reverse SQL by hand |
| Worker | redeploy the previous Modal image; `WORKER_GATEWAY=disabled` stops all dispatch immediately |
| Spend | set `MODAL_MONTHLY_CAP_USD` to the current committed amount: the gate refuses anything above it |

The safest single switch is `WORKER_GATEWAY=disabled`: it stops every paid
operation without touching stored work.

---

## 10. What has not been verified (2026-12-24)

- No deployment of this app has run end to end. No hosting target
  (`vercel.json`, Dockerfile, Fly/Render/Railway config or deployment token) is
  configured in the repository, so deployment remains prepared, not executed.
- The production-schema migration rehearsal **has run** on the disposable Neon
  branch `migration-rehearsal-2026-12-19` (see `prisma/migrations/README.md`);
  the branch was then deleted and the production branch was not migrated or
  modified. Applying the reviewed migration to production still needs a backup
  or snapshot and an approved deployment window.
- The Modal worker image was built and deployed earlier (build `33bddef`), but
  its health check on 2026-12-24 reports `ready: false` with every pipeline
  stage not ready, so a chunk cannot complete until the worker is redeployed and
  a measured GPU run is attested. No dispatch was attempted: the dashboard
  balance observation is stale and no fresh observation was available.
- No real isolated B2 upload/playback test has run; storage lifecycle was
  verified with fake S3 and real local PostgreSQL. The isolated `B2_TEST_*`
  bucket/key is not configured and the available production key cannot create
  one.
- One bounded live Gemini call succeeded on 2026-12-24 (`gemini-3-flash-preview`,
  synthetic transcript, one candidate, usage callback recorded). No Twitch
  request, Stripe transaction, production Inngest workflow or real Twitch chat
  fetch has run.
- No real captioned clip with the licensed Anton font has been rendered; local
  simulation used the explicit Impact fallback (O-03 remains open).
- No real reviewed evaluation URLs or candidate labels have been supplied; see
  `docs/EVALUATION-LABELLING-GUIDE.md` for the exact nine-item set and the
  remaining human action.
- Billing-disabled V1 was verified locally by unit/build checks and
  mobile/desktop Chrome QA (no Buy credits button, billing-disabled notice,
  webhook 503); no live Stripe call was made.
