# Environment setup guide

Everything lives in local env files that are **gitignored**. Never commit them, never paste the values into chat or a ticket.

Two files:

| File | Used by | Gitignored |
|---|---|---|
| `ai-podcast-clipper-frontend/.env.local` | Next.js app, Prisma CLI (`--env-file`), Inngest | yes |
| `ai-podcast-clipper-backend/.env.modal.local` | source for the Modal secret | yes |

---

## 1. Frontend — `ai-podcast-clipper-frontend/.env.local`

### Database (Neon)

Written automatically by `neon env pull` (run it from the `ai-podcast-clipper-frontend` folder):

| Variable | What it is |
|---|---|
| `DATABASE_URL` | pooled connection string — used by the app at runtime |
| `DATABASE_URL_UNPOOLED` | direct connection string — used by Prisma for `db push` / migrations |
| `NEON_BRANCH`, `NEON_BRANCH_ID`, `NEON_FUNCTION_HOST_SUFFIX` | written by the Neon CLI; unused by this app, harmless |

Get them again at any time:

```powershell
cd ai-podcast-clipper-frontend
neon env pull          # overwrites .env.local — re-add the values below afterwards
```

> `neon env pull` rewrites the whole file. If you re-run it, re-add the B2 / Modal / Stripe lines.
>
> **Never rewrite this file with `Set-Content`/`Out-File` on Windows PowerShell 5.1** — they add a UTF-8 BOM, and then the first key (`DATABASE_URL`) is read as `\uFEFFDATABASE_URL`, so Prisma reports `Environment variable not found: DATABASE_URL` while everything else keeps working. Edit by hand, or write with `[IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))`.

### Auth

| Variable | Value |
|---|---|
| `AUTH_SECRET` | random 32+ chars |
| `AUTH_TRUST_HOST` | `true` — required when running `next start` (production mode) on localhost, otherwise Auth.js throws `UntrustedHost` |

Generate a secret without printing it:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" # copy the output into the file
```

### Object storage (Backblaze B2)

Create a bucket, then an **application key** scoped to that bucket (Backblaze console → *Application Keys* → *Add a New Application Key*).

| Variable | Example / notes |
|---|---|
| `AWS_ACCESS_KEY_ID` | the B2 key ID |
| `AWS_SECRET_ACCESS_KEY` | the B2 application key |
| `AWS_REGION` | `us-east-005` (matches the bucket region) |
| `S3_BUCKET_NAME` | `your-bucket-name` |
| `S3_ENDPOINT` | `https://s3.us-east-005.backblazeb2.com` — leave **empty/unset** if you ever switch to real AWS S3 |

These five names are the only production storage variables the app reads.
`B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY` are **not** read by the app;
put the production key in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.

For V1 the production key should be restricted to the production bucket with the
capabilities `listBuckets`, `listAllBucketNames`, `listFiles`, `readFiles`,
`writeFiles` and `deleteFiles` (listBuckets/HeadBucket, list, private read and
playback, upload, delete). Do not use an account-wide key, and do not grant
`writeKeys`, `deleteKeys`, `deleteBuckets` or `listKeys` to the app. Extra
bucket-management capabilities are not needed at runtime; a separate operator
key can handle one-off CORS/lifecycle setup.

Verify the production key with a read-only check after any rotation:

```powershell
cd ai-podcast-clipper-frontend
npm run b2:check   # authorize + capability/scope + HeadBucket/ListObjectsV2 only; no writes
```

`S3_ENDPOINT` is what makes the app talk to B2 instead of AWS; when it is set the shared client also turns on path-style addressing (B2 requirement).

**Required in the B2 console — bucket → CORS rules:**

```json
[
  {
    "corsRuleName": "local-dev",
    "allowedOrigins": ["http://localhost:3000"],
    "allowedOperations": ["s3_put", "s3_get", "s3_head"],
    "allowedHeaders": ["*"],
    "exposeHeaders": ["etag"],
    "maxAgeSeconds": 3600
  }
]
```

Without this rule the browser's `OPTIONS` preflight gets a 403 and uploads fail, even though server-side S3 calls work fine.

Because B2 rejects the S3 `PutBucketCors` call once native rules exist, apply it through the native API (needs the key's `writeBuckets` capability):

```powershell
cd ai-podcast-clipper-frontend
node --env-file=.env.local scripts/b2-cors-apply.mjs
```

Verify with:

```powershell
cd ai-podcast-clipper-frontend
node --env-file=.env.local scripts/cors-check.mjs   # "CORS: READY" when the rule is live
```

### Modal GPU worker

| Variable | Value |
|---|---|
| `PROCESS_VIDEO_ENDPOINT` | the web endpoint printed by `modal deploy` — `https://<workspace>--ai-podcast-clipper-...modal.run` |
| `PROCESS_VIDEO_ENDPOINT_AUTH` | must equal `AUTH_TOKEN` inside the Modal secret |

Both sides must match exactly. To rotate: change `AUTH_TOKEN` in `.env.modal.local`, re-create the secret, update `PROCESS_VIDEO_ENDPOINT_AUTH`, redeploy the frontend.

### Inngest

| Variable | Value |
|---|---|
| `INNGEST_DEV` | `1` — makes the app talk to the local Inngest dev server instead of Inngest Cloud |

### Discovery (T-022 candidate drafting)

| Variable | Value |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio free-tier key. Unset pauses drafting; there is no paid fallback. |
| `GEMINI_ANALYSIS_CONSENT` | `true` only after the operator has read `GEMINI_DATA_USE_NOTICE`. Default `false`, which refuses every drafting call. |

Drafting runs in the `draft-chunk` Inngest function, not in the worker, and it
never sends audio — only the chunk's transcript text, in global seconds. It uses
`gemini-3-flash-preview` and nothing else. (`gemini-2.5-flash` was retired for
new users and returns HTTP 404; the model constant is in
`src/lib/pipeline/discovery.ts`.)

### Stripe (deferred)

The env schema requires these keys to be **present**, but any non-empty placeholder works until you actually enable billing:

```
STRIPE_SECRET_KEY=sk_test_placeholder
STRIPE_WEBHOOK_SECRET=whsec_placeholder
STRIPE_SMALL_CREDIT_PACK=price_placeholder
STRIPE_MEDIUM_CREDIT_PACK=price_placeholder
STRIPE_LARGE_CREDIT_PACK=price_placeholder
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_placeholder
```

Consequence: the **signup form fails** (it creates a Stripe customer first). Create users with `scripts/create-test-user.mjs` instead — see `LOCAL_RUN_GUIDE.md`.

### Misc

| Variable | Value |
|---|---|
| `BASE_URL` | `http://localhost:3000` |

---

## 2. Backend — `ai-podcast-clipper-backend/.env.modal.local`

This file is not read at runtime by the deployed app. It is the payload you turn into a Modal secret.

| Variable | Same value as |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio → *Get API key* (free tier) |
| `GEMINI_MODEL` | `gemini-3-flash-preview` |
| `AUTH_TOKEN` | `PROCESS_VIDEO_ENDPOINT_AUTH` in the frontend |
| `AWS_ACCESS_KEY_ID` | same as frontend |
| `AWS_SECRET_ACCESS_KEY` | same as frontend |
| `AWS_REGION` | same as frontend |
| `S3_BUCKET_NAME` | same as frontend |
| `S3_ENDPOINT` | same as frontend |

> **Gemini model availability (measured 2026-11-19):** preview models are only served on the **`v1beta`** API. The SDK defaults to `v1`, which returns `404 NOT_FOUND` for them, so `genai.Client(...)` is created with `http_options={"api_version": "v1beta"}`. Do not remove that argument when changing `GEMINI_MODEL`.
>
> Latency measured on this key, 3 calls each: `gemini-3-flash-preview` 3/3 OK @ 1.25 s, `gemini-3.5-flash-lite` 3/3 OK @ 0.86 s, `gemini-3.5-flash` 3/3 OK @ 31.85 s (rejected as too slow for a request-scoped pipeline). `identify_moments` retries the configured model twice, then falls back to `gemini-3.5-flash-lite`, so a transient outage cannot discard a completed transcription. Check the live model list with a `models.list` call before changing `GEMINI_MODEL`.

Then push it to Modal:

```powershell
cd ai-podcast-clipper-backend
# .env.modal.local -> JSON -> secret (avoids the python-dotenv dependency)
.venv\Scripts\python -c "import json,pathlib; d={}; [d.setdefault(*l.split('=',1)) for l in pathlib.Path('.env.modal.local').read_text(encoding='utf-8').splitlines() if '=' in l and not l.startswith('#')]; pathlib.Path('.modal-secret.tmp.json').write_text(json.dumps({k.strip():v.strip() for k,v in d.items()}), encoding='utf-8')"
.venv\Scripts\modal secret create ai-podcast-clipper-secret --from-json .modal-secret.tmp.json --force
Remove-Item .modal-secret.tmp.json
```

### Modal credentials

There is no API key to copy by hand. The CLI opens a browser and writes a token to `C:\Users\<you>\.modal.toml`:

```powershell
cd ai-podcast-clipper-backend
.venv\Scripts\modal token new     # browser flow, then "Token verified successfully"
.venv\Scripts\modal token info    # shows workspace + token id (not the secret)
```

### Deploy with UTF-8 console

Modal's progress output contains box-drawing characters. On Windows the default console codepage makes the CLI die with `'charmap' codec can't encode characters`:

```powershell
cd ai-podcast-clipper-backend
$env:PYTHONIOENCODING="utf-8"; $env:PYTHONUTF8="1"; chcp 65001 | Out-Null
.venv\Scripts\modal deploy main.py
```

The image build takes ~5 minutes the first time (CUDA + torch + whisperx) and is cached afterwards. Copy the `...modal.run` URL it prints into `PROCESS_VIDEO_ENDPOINT`.

### Requirements are pinned on purpose

`backend/requirements.txt` is not a loose list. It pins `torch==2.5.1` / `torchaudio==2.5.1` / `torchvision==0.20.1`, `whisperx==3.3.5`, `pyannote-audio==3.4.0`, `faster-whisper==1.1.1`, `ctranslate2==4.4.0`, `numpy==2.1.3`. Unpinned resolution breaks container startup in two ways:

- torchaudio ≥ 2.9 removed `torchaudio.AudioMetaData`, which pyannote imports → `AttributeError` at model load.
- torch ≥ 2.6 defaults `torch.load(weights_only=True)`, and the pyannote VAD checkpoint fails to unpickle → `UnpicklingError: ... omegaconf.listconfig.ListConfig`.

ctranslate2 4.4.0 is the last cuDNN 8 build and matches the image's `libcudnn8`; 4.5+ expects cuDNN 9. Do not "modernise" these pins without a GPU run to verify them.

### Bundled weights and source patches (required, easy to lose)

Two things that are not in `requirements.txt` still decide whether a run works:

1. **S3FD face-detector weights.** `asd/model/faceDetector/s3fd/sfd_face.pth` must exist in the image (89,844,381 B). Upstream auto-downloads it with `gdown --id`, which gdown 6.x removed, so the download now fails at runtime. The file is baked in via `add_local_dir("asd", ...)`; verify with:
   ```powershell
   cd ai-podcast-clipper-backend
   Get-Item asd\model\faceDetector\s3fd\sfd_face.pth | Select-Object Length
   ```
   Expected `89844381`. The checkpoint is a legacy pickle; it loads with `torch.load(..., weights_only=False)`.
2. **NumPy 2 patch.** `asd/model/faceDetector/s3fd/box_utils.py` line 38 uses `astype(int)`. Upstream calls `np.int`, removed in NumPy 2, which aborts face detection. The `asd` directory is a gitlink with no `.gitmodules` entry, so this change does **not** appear in the parent repo's `git status` — it is easy to lose on a fresh clone.

### Modal spend limit

If `modal deploy` ends with:

```
Container terminated due to reaching billing cycle spend limit
```

the workspace has exhausted its compute limit. **No image build or container can run** until it is raised on the Modal dashboard (Usage/Billing), and the deployed app will return `404`. Before deploying, confirm the app is stopped from any previous attempt (`modal app list`), because a crash-looping container is replaced repeatedly and each replacement bills GPU time.

---

## 3. Rotation checklist

If a key leaks:

1. Revoke it at the provider (B2 app key, Google AI Studio key, Neon password).
2. Update `.env.local` **and** `.env.modal.local`.
3. `modal secret create ... --force` and `modal deploy main.py` again (the secret is mounted at container start).
4. `npm run build && npm start` again — Next.js inlines env at build time for server code that reads `env` during build, so a restart is not always enough.
