# Local setup plan

Goal: run `ai-podcast-clipper-saas` on a Windows machine, end to end, at effectively zero cost — upload a podcast, get AI-generated vertical clips, play them in the web app.

## Architecture (unchanged from upstream)

```
Browser
  │  presigned PUT
  ▼
Backblaze B2 (S3-compatible)  ◄──►  Modal GPU worker (FastAPI + WhisperX + LR-ASD + Gemini)
  ▲                                        │
  │  presigned GET (clip playback)          │ writes clip_<n>.mp4 + subtitle .mp4
  │                                        ▼
Next.js 15 (port 3000)  ── Inngest ──►  same bucket
  │
  ├─ Prisma 6  ──►  Neon Postgres (pooled + direct URLs)
  ├─ Auth.js v5 (credentials, JWT sessions)
  └─ Stripe (checkout + credits)  — not configured yet
```

## Decisions and why

| Area | Decision | Reason |
|---|---|---|
| Database | **Neon Postgres**, not Docker | Your Docker Postgres already owns port 5432; Neon free plan needs no card |
| Prisma URL | pooled `DATABASE_URL` + `directUrl = DATABASE_URL_UNPOOLED` | Serverless-friendly pooling, direct connection for migrations (Neon best practice) |
| Object storage | **Backblaze B2** (S3-compatible) | 10 GB free, no card, presigned PUT/GET works |
| GPU | **Modal** L40S, `scaledown_window=20` | No local GPU; Starter gives $30/month free credit |
| Transcript→clips | **Gemini `gemini-3-flash-preview`** (API `v1beta`), fallback `gemini-3.5-flash-lite` | Free tier; preview models are only served on `v1beta`; the repo's `gemini-2.5-flash-preview-04-17` is shut down |
| Local Python | venv with `modal` + `boto3` only | The heavy stack (torch/whisperx) lives only in the Modal image |
| Frontend deps | `npm ci --legacy-peer-deps` | `shadcn-dropzone@0.2.1` peer-requires React 18; app uses React 19 |

## Cost

| Service | Plan | Free allowance | Expected test cost |
|---|---|---|---|
| Neon | Free | 0.5 GB storage, autosuspend | $0 |
| Backblaze B2 | Free | 10 GB storage, 3x egress | $0 |
| Gemini API | Free tier | free tokens on Flash models | $0 |
| Modal | Starter | $30/month compute credit | ~$0.02–0.35 per short podcast |
| Stripe | — | not configured | $0 |

No card is required for Neon, B2, or Gemini. Modal may ask for a payment method to enable GPU concurrency; the $30 monthly credit covers testing. Do not upgrade to Team ($250/month).

### Measured spend (2026-11-18)

The Modal workspace hit its **billing-cycle spend limit**. Reported by the user from the dashboard: **~$6**. The CLI (1.6.4) has no billing endpoint, so there is no measured GPU-seconds figure to report here.

What is known about the cause: the app never completed one successful GPU run. It failed three times **at container startup** (torchaudio, then `weights_only`), and Modal replaces a container that fails during startup. The Inngest job also re-invoked the endpoint on failure, so each attempt started a fresh L40S container that loaded WhisperX models and crashed. Logs show at least six startup attempts in a 25-second window after the second deploy. The third deploy was killed mid-build by the limit.

For scale: $6 at $0.000542/s would be ~11,000 s (~3.1 h) of L40S if it were all GPU time; the real split between GPU, image builds and any other app in the shared workspace is only visible on the dashboard.

**Guardrail now in place:** the app is stopped, the test row is `failed`, and no further Modal container can start while the limit stands.

## What was changed in the repo

- `frontend/src/server/s3.ts` (**new**): one shared `S3Client` + `s3Bucket`; adds `endpoint` + `forcePathStyle` only when `S3_ENDPOINT` is set, so plain AWS still works.
- `frontend/src/actions/s3.ts`, `actions/generation.ts`, `inngest/functions.ts`: use the shared client instead of three duplicated client constructions.
- `frontend/src/env.js`: `S3_ENDPOINT` added as optional (`z.string().url().optional()`).
- `frontend/prisma/schema.prisma`: `directUrl = env("DATABASE_URL_UNPOOLED")`.
- `backend/main.py`: `get_s3_client()` (s3v4, path-style, `request_checksum_calculation="when_required"` for botocore ≥ 1.36), bucket/region/endpoint from env, Gemini model from `GEMINI_MODEL` (default `gemini-3.8-flash`), heavy imports moved inside functions so `modal deploy` works without a local GPU stack.
- `backend/requirements.txt`: this file now pins the whole ML stack, because unpinned resolution produced two separate startup crashes (details in *Known gaps*):
  - `scenedetect>=0.6.7,<0.7` — 0.7 removed `scenedetect.video_manager`, which LR-ASD imports.
  - `torch==2.5.1`, `torchaudio==2.5.1`, `torchvision==0.20.1` — torch ≥ 2.6 makes `torch.load` default to `weights_only=True`, and pyannote's VAD checkpoint does not unpickle under it; torchaudio ≥ 2.9 also removed `torchaudio.AudioMetaData`, which pyannote imports.
  - `whisperx==3.3.5`, `pyannote-audio==3.4.0`, `faster-whisper==1.1.1`, `ctranslate2==4.4.0`, `numpy==2.1.3` — whisperx 3.3.5 accepts `torch>=2.5.1`; ctranslate2 4.4.0 is the last cuDNN 8 release and matches the image's `libcudnn8` (4.5+ needs cuDNN 9).
  - **Status: written but never verified on GPU** — the rebuild that would have tested it was blocked by the Modal spend limit before any container ran.
- `backend/asd/ASD.py`: `torch.load(..., weights_only=False)` for torch ≥ 2.6.
- `frontend/package.json`: `inngest-dev` pinned to `inngest-cli@1.5.10` (1.53.x rejects the repo's `inngest@3.35.1` SDK with `sdk_version_denied`).
- `frontend/scripts/`: `create-test-user.mjs` (bypasses Stripe for local logins), `cors-check.mjs`, `b2-cors-apply.mjs`, `cors-apply.mjs`.
- `.gitignore`: `.neon`, backend `.env*.local`.

## End-to-end attempt: Twitch VOD (2026-11-17/18)

Target was a real Twitch VOD, to answer "can I hand it a Twitch link?" The answer is **no**, and the attempt stopped at Modal before any clip was produced.

**Twitch URL ingestion does not exist in this repo.** The only entry point is the dashboard dropzone (`accept={{ "video/mp4": [".mp4"] }}`) → `generateUploadUrl()` → presigned PUT → `processVideo()` → Inngest → `POST PROCESS_VIDEO_ENDPOINT` with `{ s3_key }`. There is no URL field, no route, and the backend downloads from S3 with boto3, so a Twitch page URL would be fetched as HTML.

**What was verified without GPU cost:**

- VOD metadata from Twitch's public web GraphQL (no download, no auth): *FAZE $100K FLANK INVITATIONAL DAY 1 #FaZeUp*, channel FaZe, `lengthSeconds=26133` (7 h 15 m 33 s), `ARCHIVE`, anonymous playback token issued (publicly playable).
- A full-length run is not possible on this deployment even with credit: `@app.cls(timeout=900)` caps one attempt at 15 minutes, and a 7 h transcript does not fit one Gemini call.
- A 100-second excerpt was cut from HLS segments only (8 segments, 640x360, 30 fps, h264/aac, 7.6 MB) and pushed through the **real** flow: presigned PUT 200 in 17.1 s (0.4 MB/s), `UploadedFile` row created, Inngest event `01M7NTRAVVKAEF70ZNS5G7N3NS` accepted, `process-video` registered.
- B2 CORS preflight and large-object behaviour: 7.6 MB PUT works; 41 MB PUT failed with `InternalError`/`ECONNRESET` on this connection. No orphan objects were left behind (`probe/` prefix is empty).

**What failed (GPU side):**

1. `AttributeError: module 'torchaudio' has no attribute 'AudioMetaData'` — pip resolved `torch 2.15.0` + `torchaudio 2.11.1`; `pyannote-audio 3.4.0` still imports `AudioMetaData`, removed in torchaudio ≥ 2.9.
2. After pinning torch 2.7.1: `_pickle.UnpicklingError: Weights only load failed ... omegaconf.listconfig.ListConfig` — torch ≥ 2.6 defaults `torch.load(weights_only=True)`; the pyannote VAD checkpoint needs it off.
3. The fix for both (full pin set above) never reached a container: `modal deploy` was terminated with **"Container terminated due to reaching billing cycle spend limit"**.

**Net result:** 0 clips, `UploadedFile.status = failed`, no clip objects in B2, no successful GPU run. Container startup failure plus automatic container replacement is what produced the spend — see *Measured spend*.

## Zero-cost verification with a stub endpoint (2026-11-18)

With Modal unavailable, the non-GPU half of the pipeline was verified by pointing `PROCESS_VIDEO_ENDPOINT` at a small local HTTP server (temporarily, then restored). The stub did what the Modal worker's last step does: it wrote two MP4s named `clip_0.mp4` and `clip_1.mp4` under the upload's existing prefix, then returned 200. Those clips are **synthetic test patterns with a tone**, not real AI output.

**What this proved (all steps real, nothing mocked inside the app):**

| Check | Result |
|---|---|
| `POST /api/inngest` registration | 200, `function_count: 1`, `mode: dev` |
| Inngest event accepted | `01M7Q6S54988WWZPJQHHH7BWPY` |
| `step.fetch` reached the endpoint | stub logged the POST with the real `s3_key` and bearer token |
| `set-status-processing` → `set-status-processed` | row went `queued` → `processed` |
| `create-clips-in-db` (B2 list by prefix, exclude `original.mp4`) | 2 `Clip` rows |
| `deduct-credits` | credits 10 → 8 (`min(credits, clipsFound)`) |
| Objects in B2 | `original.mp4` (7.55 MB) + `clip_0.mp4` (152 834 B) + `clip_1.mp4` (30 489 B) |
| Presigned playback (`GetObject` like `getClipPlayUrl`) | both clips 200, `video/mp4`, valid `ftyp` header |
| `/dashboard` authenticated render | 200, shows filename, `Processed`, `2 clips` |
| Stub latency | 2.4 s for the whole `step.fetch` including two B2 uploads |

**What this did NOT prove:** WhisperX transcription, Gemini moment selection, LR-ASD active-speaker tracking, the 1080x1920 render, burned subtitles, and clip quality — i.e. everything inside the Modal container. The pinned ML stack is still unverified.

**Artifacts deliberately left behind (easy to remove):**

- upload row `cmwla1ahb0001vn6ootcmtma7`, renamed to `STUB TEST - pipeline check (synthetic clips, not real output).mp4`
- 2 `Clip` rows for that upload
- B2 prefix `39f65115-6dc0-4629-a0d5-109599f6dfa2/` (`original.mp4` + the two synthetic clips)

Delete the `Clip` rows and the three objects (B2 console or SDK) if you want a clean slate before a real run. The `original.mp4` is the real 100-second Twitch excerpt, so a real run can reuse that object by resetting the row to `queued` and pointing the endpoint back at Modal.


## Real-run readiness (2026-11-18)

Goal: process the existing B2 `original.mp4` with the real WhisperX → Gemini → LR-ASD → FFmpeg pipeline. No GPU has been triggered.

### The blocker

`modal deploy` terminates with:

```
Container terminated due to reaching billing cycle spend limit
```

That is a workspace billing gate, not a code or capacity problem: while it stands, Modal refuses **both** new containers and image builds. The deployed app is `stopped`, so its endpoint returns 404. Modal CLI 1.6.4 has no billing reader — `modal workspace settings list` returns only `default-environment` and `image-builder-version` — so the exact limit, usage and reset date are only visible in the Modal dashboard (Settings → Billing). The same workspace also hosts four older deployed apps (`vividgen-wan`, `file-to-s3`, `Hallo3-portrait-avartar`, `chatterbox-text-to-speech-generator`), all idle with 0 tasks; their past usage may share the same cycle.

Second-order blocker: the image that exists on Modal is the **old** one with the broken dependency resolution. The fixed `requirements.txt` / `main.py` have never been built, so raising the limit must be followed by one deploy before anything can run.

### Free credit vs. spend limit (why credits alone did not help)

Modal separates three numbers, and the error names the third one:

| Concept | What it caps | Do credits help? |
|---|---|---|
| **Workspace budget** (shown as "usage limit") | Gross usage in the cycle, **before credits are applied** | No — the cap is reached before credits are counted |
| **Credits** | What you actually pay at invoice time | They are the thing that absorbs usage |
| **Spend limit** | Net charges **after credits**, i.e. out-of-pocket | Yes — default is `usage limit − credits` |

Per Modal's docs: "When the spend limit is reached, Modal stops workloads that would incur additional out-of-pocket charges. Workloads that can still be covered by remaining applicable credits may continue until the usage limit is reached." And: "If you do not set a custom spend limit, Modal uses the cycle's usage limit minus credits."

So remaining free credit **should** keep containers running, unless one of these is true:

1. A **custom spend limit** was set (for example `$0`, or a value from before the credits existed). Adding credit does not raise a custom spend limit — it only affects the *default*. Fix: Usage & Billing → **Reset to default**.
2. The **workspace budget / usage limit** itself is exhausted. Then credits cannot help at all, because that cap applies to gross usage before credits. Fix: raise the budget — but "the maximum budget you can set depends on prior successful charges".
3. The credits are not "applicable" to this usage (e.g. restricted promotional credit).

Starter is `$0 + compute` with `$30/month` included compute. Environment-level budgets are Team/Enterprise only, so on Starter the gate is necessarily the workspace budget and/or the spend limit — not an environment budget. Both live at `/settings/usage` and can only be changed by a Workspace Owner or Manager; Modal CLI 1.6.4 exposes no billing commands at all.

### Input verified

`original.mp4` (7,552,931 bytes) downloads cleanly from B2:

| Property | Value |
|---|---|
| Container | MP4 (`isom`), h264 Main, yuv420p, bt709 |
| Duration | **100.01 s** (3,000 frames decoded end-to-end, no corrupt frames) |
| Video | 640x360, 30 fps, 531 kb/s |
| Audio | AAC-LC, 48 kHz, stereo, 64 kb/s |
| Overall bitrate | 604 kb/s |

### Workflow prepared

- **Dependencies:** pins resolve on Python 3.12 / linux with no conflicts (186 packages). Key results: `torch/torchaudio/torchvision 2.5.1/2.5.1/0.20.1`, `whisperx 3.3.5`, `pyannote-audio 3.4.0`, `faster-whisper 1.1.1`, `ctranslate2 4.4.0`, `numpy 2.1.3`, `transformers 4.57.6`, `opencv-python 4.14.0.94`, `scenedetect 0.6.7.1`. `transformers<5` and `opencv-python<5` were added because the resolver otherwise picks majors newer than whisperx 3.3.5/LR-ASD were written against. `scipy 1.18.1` was verified to still expose `interp1d` and `wavfile.read`, both used by ASD.
- **Model cache:** `HF_HOME` now points at `/root/.cache/torch/huggingface` (inside the mounted volume) and `load_model` calls `volume.commit()`. Before this, every cold start re-downloaded Whisper large-v2 + the alignment model.
- **Gemini:** the key works. `gemini-3.8-flash` currently answers **503 UNAVAILABLE (high demand)**; `gemini-3-flash-preview` answers 200; `gemini-2.5-flash` is retired for new users. `identify_moments` now retries the configured model twice and falls back to `gemini-3-flash-preview`, so a transient outage cannot discard a completed transcription.
- **ASD:** `asd/weight/finetuning_TalkSet.model` (3,425,337 B) and `Columbia_test.py` are present in the image (`add_local_dir("asd", "/asd", copy=True)`), so the vertical/caption stage has its weights.
- **Credits:** no clip rows, credits restored to 10, upload row `queued`. The workflow deducts credits only in `deduct-credits`, which runs after `create-clips-in-db` — i.e. only when clip objects actually exist in B2.

### Real GPU run — measured (2026-11-19)

The spend limit was raised and the app deployed with the pinned image. Getting one clean run took five separate fixes, each a hard failure:

| # | Failure | Fix |
|---|---|---|
| 1 | whisperx 3.3.5 omits `start`/`end` on words it could not align → `KeyError` | skip unaligned words, sentence-level fallback for subtitle timing |
| 2 | Podcast-only Gemini prompt returned `[]` on gameplay footage | prompt rewritten to be content-agnostic (≥15 s allowed when the source is under ~120 s) |
| 3 | `sfd_face.pth` missing; auto-download used `gdown --id`, removed in gdown 6.x | weights downloaded out-of-band (`gdown 1KafnHz7ccT-3IyddBsL5yi2xGtxAKypt`, 89,844,381 B) and baked into the image; strict `load_state_dict` check: 0 missing / 0 unexpected |
| 4 | `np.int` removed in NumPy 2 → S3FD box decode aborts | `asd/model/faceDetector/s3fd/box_utils.py:38` → `astype(int)` |
| 5 | Gemini preview models 404 on API `v1` | `genai.Client(..., http_options={"api_version": "v1beta"})` |

**Direct endpoint call (no Inngest in the path): HTTP 200 in 204.5 s.** Produced in B2 from the existing 100 s excerpt:

| Clip | Duration | Frame | Subtitles | ASD |
|---|---|---|---|---|
| `clip_0.mp4` | 11.64 s | 1080×1920, h264, 25 fps | 8 ASS events, Anton resolved from `/usr/share/fonts/truetype/custom` | 0 tracks |
| `clip_1.mp4` | 7.56 s | 1080×1920, h264, 25 fps | 5 ASS events | 0 tracks |

Gemini chose 61.003→72.546 s and 74.847→82.31 s. Because ASD found no faces on this gameplay footage, the renderer used the blurred-fill vertical layout rather than a face crop — that is the pipeline's intended fallback, not a failure.

**Inngest path did not complete, and this is a real limitation.** `step.fetch` is executed by the Inngest dev server's HTTP client; two attempts were cut with `invalid status code: 408` (423 s and 706 s) and neither left a `POST /` line in the Modal logs, i.e. the request never reached a container. A blocking HTTP step is the wrong shape for a GPU cold start plus a 3–4 minute job. The correct fix is to trigger Modal asynchronously and poll B2 for `clip_*.mp4` inside a `step.run` loop; that is a small, architecture-preserving change but was not made here.

**Bookkeeping completed against the real clips:** B2 prefix listing → 2 `Clip` rows → credits 10 → 8 (`min(credits, clipsFound)`) → `status=processed`. Verified through the real login flow: `/dashboard` returns 200 and renders `FaZe Twitch excerpt ... Processed 2 clips`. Frames extracted from both clips confirm the vertical layout and burned-in Anton captions.

**Measured vs estimated spend:** the CLI exposes no billing reader, so there is no measured GPU-seconds figure. Estimated from container count: roughly 6–7 L40S containers across all attempts, of which one full 204 s run plus partial/queued attempts were billed — order of **$0.6–0.9**, against the $6 already reported before the limit was raised. Treat this as an estimate, not an invoice figure; the authoritative number is on the Modal dashboard.

## Known gaps

1. ~~B2 CORS rule not applied~~ — fixed: the bucket's native CORS rules now include `s3_put` with `allowedHeaders: ["*"]` for `http://localhost:3000`; preflight returns 200. See `scripts/b2-cors-apply.mjs`.
2. **Stripe not configured** — the signup server action creates a Stripe customer, so it fails with placeholder keys. For local testing, create users with `frontend/scripts/create-test-user.mjs` (see `LOCAL_RUN_GUIDE.md`).
3. **GPU stage now verified by direct call; the Inngest-triggered path is not.** A direct `POST` to the Modal endpoint returned 200 in 204.5 s and produced two genuine vertical clips. `step.fetch` through the local Inngest dev server is cut with `408` before a container is reached, so the orchestrated path needs an async trigger + B2 polling (see *Real GPU run*).
4. ~~Modal spend limit reached~~ — the limit was raised and the app deployed successfully. The app is currently deployed and idle (0 tasks, `scaledown_window=20`); stop it with `modal app stop ai-podcast-clipper` when finished.
5. **Twitch/YouTube URL input is unsupported** (see above). Only `.mp4` upload through the dashboard works.
6. **Large uploads are unreliable on this connection** — 7.6 MB succeeds, 41 MB fails with `InternalError`/`ECONNRESET`. Browser uploads of long podcasts may fail here through no fault of the app.
7. The upstream README is out of date (claims SQLite, hardcodes the bucket); this document set supersedes it.
