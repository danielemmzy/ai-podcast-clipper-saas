# Local run guide

How to actually use the app: upload a podcast → get vertical clips → play them.

Assumes `ENV_SETUP_GUIDE.md` is done (`.env.local` filled in, Modal deployed, B2 bucket + CORS rule present).

---

## 0. One-time checks

```powershell
cd ai-podcast-clipper-saas\ai-podcast-clipper-frontend
npm ci --legacy-peer-deps     # shadcn-dropzone peer-requires React 18; app uses React 19
npx prisma db push            # uses DATABASE_URL_UNPOOLED via directUrl
npm run build                 # must exit 0
```

`prisma db push` needs the env file loaded explicitly, because the Prisma CLI does not read `.env.local` the way Next.js does:

```powershell
node --env-file=.env.local node_modules\prisma\build\index.js db push
```

---

## 1. Start the three processes

Use three terminals.

**Terminal A — Inngest dev server** (queue that orchestrates the pipeline)

```powershell
cd ai-podcast-clipper-saas\ai-podcast-clipper-frontend
npm run inngest-dev      # UI on http://localhost:8288
```

> The script pins `inngest-cli@1.5.10`. Do **not** switch it back to `@latest`: the current dev server (1.53.x) rejects the repo's `inngest@3.35.1` SDK with `sdk_version_denied`, and the app never registers. If you later upgrade the `inngest` npm package to 4.x, `@latest` becomes safe again.

**Terminal B — Next.js**

```powershell
cd ai-podcast-clipper-saas\ai-podcast-clipper-frontend
npm start                # http://localhost:3000  (production build)
# or, for hot reload: npm run dev
```

**Terminal C — nothing.** Modal is cloud-side; it is already deployed.

> `npm start` is production mode, so `AUTH_TRUST_HOST=true` must be in `.env.local`, otherwise every page that calls `auth()` returns HTTP 500 `UntrustedHost`.

Health checks:

- `http://localhost:3000/login` → 200
- `http://localhost:3000/dashboard` while logged out → redirect to `/login`
- `http://localhost:8288` → Inngest dev UI, app `ai-podcast-clipper-frontend` should appear within ~10s

---

## 2. Create a test user (Stripe is not configured)

Signup goes through `signUp()`, which creates a Stripe customer first — with placeholder Stripe keys it always fails. Write the user row directly instead:

```powershell
cd ai-podcast-clipper-saas\ai-podcast-clipper-frontend
node --env-file=.env.local scripts/create-test-user.mjs you@example.com "some-password" 10
```

- password must be ≥ 8 chars (same rule as the signup form)
- `10` = starting credits; the pipeline spends 1 credit per clip found, capped at the credits you own
- re-running with the same email resets the password and credits

Log in at `http://localhost:3000/login`.

---

## 3. Upload a podcast

1. Go to `/dashboard`.
2. Drop a video file (`.mp4` recommended; the backend runs WhisperX + LR-ASD on it).
3. Click upload.

What happens under the hood:

```
browser --PUT (presigned, 600s)--> B2  <key>/original.mp4
   │
   ├─ processVideo() server action: DB row uploaded=true, inngest.send("process-video-events")
   │
Inngest: check-credits → status=processing → POST PROCESS_VIDEO_ENDPOINT
   │        (json {s3_key}, bearer PROCESS_VIDEO_ENDPOINT_AUTH)
   ▼
Modal L40S container:
   downloads s3_key from B2
   WhisperX transcription + word alignment
   Gemini gemini-3-flash-preview (API v1beta, fallback gemini-3.5-flash-lite)
     picks 0–5 moments; 30–60 s normally, ≥15 s allowed when the source is
     shorter than ~120 s; works on podcasts, gameplay, talking-head footage
   per moment: ffmpeg cut → LR-ASD active-speaker tracking → 1080x1920 crop
               → burned-in Anton subtitles (max 5 words per caption)
   uploads <key-prefix>/clip_<n>.mp4 back to B2
   │
Inngest: list B2 by prefix → create Clip rows → deduct credits → status=processed
   │
/dashboard lists clips; clicking play calls getClipPlayUrl() → presigned GET (3600s)
```

Status values on the dashboard: `queued` → `processing` → `processed` | `failed` | `no credits`.

Credits are deducted only in the `deduct-credits` step, which runs after `create-clips-in-db` has listed real `clip_*.mp4` objects from B2. A run that fails, times out, or finds no moments therefore costs **no credits** — only Modal time.

**First run is slow.** The first request cold-starts a GPU container and populates the `ai-podcast-clipper-model-cache` Modal volume with WhisperX weights — expect several minutes before any output. Later runs reuse the volume but still cold-start the container (~30–60s) plus processing time roughly proportional to podcast length.

---

## 4. Verify it worked

- Dashboard file row flips to `processed` and shows a clip count.
- Clip thumbnails/players appear; playback URL is a B2 presigned GET.
- In B2, the bucket now contains `<uuid>/original.mp4` plus `<uuid>/clip_0.mp4`, `clip_1.mp4`, …
- Inngest dev UI shows `process-video` run green with steps: `check-credits`, `set-status-processing`, `create-clips-in-db`, `deduct-credits`, `set-status-processed`.

Watch GPU-side logs while it runs:

```powershell
cd ai-podcast-clipper-saas\ai-podcast-clipper-backend
.venv\Scripts\modal app logs ai-podcast-clipper
```

---

## 5. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Upload toast: "Upload failed", network tab shows `OPTIONS 403` on the B2 URL | bucket CORS rule missing | add the rule from `ENV_SETUP_GUIDE.md`; re-run `node --env-file=.env.local scripts/cors-check.mjs` |
| Upload succeeds but status stays `queued` | Inngest dev server not running, or app not registered with it | start `npm run inngest-dev`, confirm the app appears at `localhost:8288`, re-upload |
| Inngest logs `error registering functions: sdk_version_denied` | dev server too new for `inngest@3.35.1` | use the pinned `inngest-cli@1.5.10` from `npm run inngest-dev` |
| Status `failed` immediately | Modal returned non-2xx: wrong `AUTH_TOKEN`, bad `s3_key`, or Gemini/quota error | `modal app logs ai-podcast-clipper`; confirm `PROCESS_VIDEO_ENDPOINT_AUTH` == secret `AUTH_TOKEN` |
| `/dashboard` returns 500 `UntrustedHost` | `AUTH_TRUST_HOST` missing in production mode | add `AUTH_TRUST_HOST=true`, restart |
| Login says invalid credentials | user created with a different password, or DB is a different branch | re-run `create-test-user.mjs`, check `DATABASE_URL` points at the Neon branch you pushed the schema to |
| `Environment variable not found: DATABASE_URL` from Prisma, but S3/Neon calls work | `.env.local` has a UTF-8 BOM (Windows `Set-Content`/`Out-File` do this); the first line becomes `\uFEFFDATABASE_URL` | rewrite the file without a BOM (see `ENV_SETUP_GUIDE.md`) |
| `PrismaClientInitializationError: Can't reach database server at 'ep-...neon.tech:5432'` while the pipeline otherwise worked | local DNS cache/hotspot resolver stopped resolving `neon.tech`; public resolvers still return an A record | `ipconfig /flushdns`, then retry. Confirm with `Resolve-DnsName <host>` and a TCP test to port 5432. If it recurs, point Windows DNS at `1.1.1.1` |
| Inngest run ends with `invalid status code: 408` and the row stays `queued` | the `step.fetch` gateway cut the HTTP call to Modal (~12 min in that case) | a healthy run returns in ~3–4 min; if the endpoint is genuinely slower, call it outside Inngest (`node --env-file=.env.local direct-call.tmp.mjs`) to separate gateway limits from container time |
| Signup form error | Stripe not configured (expected) | use the script from section 2 |
| `modal deploy` dies with `'charmap' codec can't encode characters` | Windows console codepage | `$env:PYTHONIOENCODING="utf-8"; $env:PYTHONUTF8="1"; chcp 65001`, retry |
| `modal deploy` fails with `AttributeError: module 'torchaudio' has no attribute 'AudioMetaData'` | unpinned torchaudio resolved to ≥ 2.9; pyannote still imports `AudioMetaData` | keep the pins in `backend/requirements.txt` (`torch/torchaudio/torchvision==2.5.1/2.5.1/0.20.1`) |
| `modal deploy` succeeds but the container dies with `UnpicklingError: Weights only load failed ... omegaconf.listconfig.ListConfig` | torch ≥ 2.6 defaults `torch.load(weights_only=True)`; the pyannote VAD checkpoint needs it off | same fix: torch 2.5.1 from `requirements.txt` |
| Endpoint returns `404` and clips never appear | the Modal app is stopped (crash loop, manual stop, or spend limit) | `modal app list`; redeploy only after the cause is fixed — a stopped app does not process anything |
| `modal deploy` dies with `Container terminated due to reaching billing cycle spend limit` | workspace compute credit/limit exhausted | check the Modal dashboard → Usage; raising the limit is an account decision, not a code fix |
| Clips created but `clipsCount` is 0 | Modal uploaded nothing (no moments found, or ASD found no faces) | check logs for `Identified moments`; try a podcast with visible speakers and clear Q&A structure |
| Credit count went down by less than clips found | by design: `decrement: min(credits, clipsFound)` | top up credits with `create-test-user.mjs ... 10` |

---

## 6. Cost and cleanup

- Modal bills per GPU-second (L40S, $0.000542/s ≈ $1.95/h). A 10-minute podcast is roughly a few cents; the Starter plan's monthly credit covers testing.
- **Watch startup failures, not just successful runs.** If a container fails while loading models, Modal replaces it and the queued Inngest step retries the endpoint — each attempt is a fresh paid GPU container. Stop the app the moment you see a startup crash loop, fix the image, then deploy once:
  ```powershell
  cd ai-podcast-clipper-saas\ai-podcast-clipper-backend
  .venv\Scripts\modal app stop ai-podcast-clipper
  .venv\Scripts\modal app list          # State must read "stopped" before you change requirements.txt
  ```
  A workspace that reaches its spend limit blocks even CPU image builds, so the cheap fix is to stop early.
- Stop paying for idle: containers scale down automatically (`scaledown_window=20`).
- Remove the deployment when done: `modal app stop ai-podcast-clipper` (or delete it in the Modal dashboard).
- Neon: the free branch auto-suspends when idle.
- B2: delete test objects to stay inside the 10 GB free tier.
- Inngest, Next.js, Prisma are all local/self-hosted here — no cost.

---

## 7. Before you call it "production ready"

1. Apply the B2 CORS rule (otherwise browser uploads never work).
2. Replace the Stripe placeholders with real test keys; then delete `scripts/create-test-user.mjs` and use the signup form.
3. Rotate `AUTH_TOKEN` / `PROCESS_VIDEO_ENDPOINT_AUTH` (they were generated for local testing).
4. Restrict the B2 application key to the single bucket.
5. `npm run check` (lint + typecheck).
