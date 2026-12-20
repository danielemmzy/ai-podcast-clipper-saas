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
| Stripe | credit checkout | placeholders until billing is approved |

The laptop that runs the app also runs FFmpeg for rendering. A deployed app
without a renderer can review and approve, but cannot produce a clip.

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
`gemini`, `twitch`, `inngest`, `stripe`, `modal-worker`, `dispatch-preflight`,
`evaluation-real-labels`, `deployment`) remain explicit and need operator
credentials or authorization. Its JSON includes a `summary` that separates
`localStructural`, `externalValidation` and `explicitAuthorization`, plus a
`dispatch-preflight` gate with every known dispatch blocker. It never calls a
provider, the database or S3. Test, build, TypeScript, lint and browser results
are verified separately and recorded in `docs/RELEASE-CHECKLIST.md`.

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

### Stripe and credit policy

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
   configured in cloud mode; then send one test event only with explicit
   approval. Do not keep dev mode and a cloud key together.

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
   - Use only a tiny synthetic fixture, verify presigned PUT expiry (600 s),
     HEAD, single confirmation/artifact, owner-only playback and expired URL
     rejection, then delete the test object and confirm cleanup. Never call
     production storage from tests.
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
credentials or hosts to a signed-out caller.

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

## 10. What has not been verified

- No deployment of this app has run end to end.
- The production-schema migration rehearsal against a real Neon branch has not
  run; only disposable PostgreSQL 16 fixture rehearsals passed.
- The Modal worker image was built and deployed earlier (build `33bddef`), but
  its pipeline reports every stage false, so a chunk cannot complete until a GPU
  run is measured and attested.
- No real isolated B2 upload/playback test has run; storage lifecycle was
  verified with fake S3 and real local PostgreSQL.
- No live Gemini draft, Twitch request, Stripe transaction, production Inngest
  workflow or real Twitch chat fetch has run.
- No real captioned clip has been rendered (Anton font, O-03).
- No real reviewed evaluation URLs or candidate labels have been supplied.
- The dashboard balance observation is stale (about 15,030 minutes on
  2026-12-19); no dispatch is permitted until a real operator observation.
- Neon still exposes only the archived `production` branch; the real
  production-schema migration rehearsal awaits explicit branch approval.
