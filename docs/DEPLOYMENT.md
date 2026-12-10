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
   - `MODAL_CREDIT_PERIOD_START` must be the exact UTC start of the current
     Modal included-credit period. Unset pauses the ledger on purpose.
   - `MODAL_DASHBOARD_REMAINING_USD` plus `MODAL_DASHBOARD_BALANCE_OBSERVED_AT`
     must be re-read within 30 minutes of any dispatch.
4. Leave `WORKER_PIPELINE_READY` unset until `/api/health` reports a measured
   ready pipeline. It is an attestation, not a switch.

---

## 2. Database

The schema is applied by migration, never by `prisma db push`.

```bash
cd ai-podcast-clipper-frontend
npx prisma migrate status     # expect: up to date, 0001_phase0_pipeline applied
npx prisma generate
```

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

The reconciliation cron (`*/5 * * * *`) is what recovers a chunk whose event was
lost; without a running Inngest there is no recovery.

---

## 5. Object storage (B2)

1. The bucket must be **private**. Nothing in the app makes an object public;
   playback and download use short-lived presigned URLs.
2. CORS must allow the browser's presigned PUT for direct uploads:

   ```bash
   node ai-podcast-clipper-frontend/scripts/b2-cors-apply.mjs
   node ai-podcast-clipper-frontend/scripts/cors-check.mjs
   ```

3. Verify connectivity and the existing fixture objects (read-only):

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

---

## 8. Rollback

| Change | Rollback |
|---|---|
| App code | redeploy the previous build; no schema change is required by app code |
| Migration | forward-only: Neon point-in-time restore (the branch keeps a 6 h history by default) |
| Worker | redeploy the previous Modal image; `WORKER_GATEWAY=disabled` stops all dispatch immediately |
| Spend | set `MODAL_MONTHLY_CAP_USD` to the current committed amount: the gate refuses anything above it |

The safest single switch is `WORKER_GATEWAY=disabled`: it stops every paid
operation without touching stored work.

---

## 9. What has not been verified

- No deployment of this app has run end to end.
- The Modal worker image was built and deployed earlier (build `33bddef`), but
  its pipeline reports every stage false, so a chunk cannot complete until a GPU
  run is measured and attested.
- No real captioned clip has been rendered (Anton font, O-03).
- No live Gemini draft and no live Twitch chat fetch have run.
