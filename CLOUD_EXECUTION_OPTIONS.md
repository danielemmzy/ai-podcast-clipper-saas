# Cloud Execution Options

**Date:** 2026-11-21 · **decisions recorded:** 2026-11-22
**Status:** investigation complete; five architecture decisions settled (§0.1). No code, configuration, schema or infrastructure has been changed. Nothing was installed, downloaded, deployed or run.
**Scope:** where the heavy Python work (ASR, scene detection, face tracking, rendering) should run, given ~1–2 GB free on C: and no second drive.

---

## 0. Bottom line

| Question | Answer |
|---|---|
| Is Google Colab usable as the pipeline's Python worker? | **No.** It is fine as a scratchpad for Python experiments, but it is an interactive notebook, has no inbound network, dies with the browser session, and its own FAQ forbids using the free tier as a remote-controlled worker. |
| Is the existing Modal worker usable? | **Yes, after four concrete changes.** It is already deployed, already has B2 and Gemini secrets, and is the only option here that runs unattended and survives a disconnect. |
| Do we need to move orchestration to the cloud too? | **No.** Next.js + Inngest + Neon are tiny. Only the media data plane is heavy. |
| **Architecture chosen** | **Option 4 (hybrid), with rendering local.** Thin laptop — Next.js, Prisma, Inngest dev, review UI, one portable FFmpeg. Modal does range fetch, ASR, scene/loudness and face analysis. Neon holds state, B2 holds artefacts. Colab is one optional notebook in `experiments/`, never in the pipeline. |
| **Is freeing 4 GB on C: genuinely necessary?** | **No.** The adopted design needs **~1.6 GB** free, and 1.59 GB was measured at the decision date. 4 GB was the requirement for *local ASR*, which is not part of this design. Freeing ~1 GB is cheap insurance, not a precondition. |

The short version: **the laptop should be a control and review surface, not an analysis computer.** The repo is already 80% built that way. The one exception the decisions introduced is rendering: it stays local, because it is short, needs no GPU, and produces the artefact a human has to look at anyway.

---

## 0.1 Decisions taken (settled 2026-11-22)

These supersede §13. **None of them has been implemented.**

| # | Decision | Consequence |
|---|---|---|
| 1 | **Architecture: Option 4 hybrid** — thin local laptop, Modal for media analysis, Inngest for durable orchestration, Neon for state, Backblaze B2 for artefacts. | No new services. The heavy data plane lives on Modal; the laptop keeps the control plane and the review surface. |
| 2 | **Modal: existing free credits only.** No intentional overage, no new subscription, no spending-limit increase. | Every GPU dispatch is gated on remaining allowance, not on good intentions. |
| 3 | **Rendering: local**, using one portable FFmpeg build in a project-local `tools/ffmpeg/` folder. No system install; nothing reinstalled. | ~200 MB on disk. The laptop must be awake for the render step only, not for analysis. |
| 4 | **Disk: proceed with the current C: space**, enforced by preflight. | Every write is preceded by a measurement and a requirement calculation. Refuse rather than squeeze. |
| 5 | **Colab: experiments only.** One optional notebook under `experiments/`, never in the pipeline. | No Inngest integration, no app dispatch, no fallback worker, no paid upgrades. |

Two further constraints were fixed at the same time:

**Modal hard cap — $24 of the $30 monthly allowance, $6 held as buffer.** The app tracks month-to-date spend from **measured GPU seconds × the applicable rate** (not from the pre-job estimate, which is used only for the fit check), refuses any dispatch whose estimate — including cold starts and retries — would cross the remaining budget, and separately requires a manual "Modal dashboard checked" confirmation before each dispatch. The cap cannot be raised from code; it is a configuration value only the operator edits. The ledger resets against the **real credit renewal period**, not an assumed calendar boundary, and holds the period key so an unverified anchor pauses rather than guesses.

**FFmpeg audit result — negative.** No usable FFmpeg exists on this machine (§1.5). The only binary present is Playwright's stripped VP9-only build: no H.264, no AAC, no libass, no `ffprobe`. Decision 3 therefore means exactly one portable build is downloaded once into the project, checksum-verified, and reduced to `ffmpeg.exe` + `ffprobe.exe`.

---

## 1. What I inspected

### 1.1 Hardware and disk (measured now, not assumed)

| Item | Value |
|---|---|
| CPU / RAM | i7-6700HQ, 4c/8t, 15.9 GB |
| GPU | GTX 950M, 2 GB, no `nvidia-smi` → unusable for CUDA |
| Free space on C: | **1.23 GB** measured for the original report; **1.59 GB** at the decision date (2026-11-22) |
| Node | v24.12.0 (runs `.ts` tests natively) |
| Frontend on disk | 866.8 MB total — `node_modules` 688.4 MB, `.next` 176.4 MB |

Free space readings taken across two days: **1.01 GB**, **3.82 GB**, **1.23 GB**, **1.59 GB**. Nothing in this repo changed by 2.8 GB, so something on the machine (pagefile/temp growth) reclaims and re-takes space. That volatility is the reason the preflight measures at run time instead of trusting a constant, and the reason §6 treats 1.6 GB as a line to check rather than a guarantee.

### 1.2 What runs where today

| Layer | Where | Weight |
|---|---|---|
| UI + server actions | Next.js on the laptop | tiny |
| Orchestration | Inngest cloud executes steps, local dev server serves them | tiny |
| State | Neon Postgres | metadata only |
| Media storage | Backblaze B2 over the S3 API | audio, transcripts, clips |
| Media processing | Modal app `ai-podcast-clipper` (L40S) | heavy |
| Rendering | inside the same Modal call (`process_clip`) today; **moves to local FFmpeg** in the adopted design | heavy |

### 1.3 What the existing Modal worker actually does

From `ai-podcast-clipper-backend/main.py`:

- `@app.cls(gpu="L40S", timeout=900, retries=0, ...)` — a **15-minute hard cap**, zero retries.
- `@modal.fastapi_endpoint(method="POST")` — an HTTP request that must finish inside that cap.
- `s3_client.download_file(bucket, s3_key, "input.mp4")` — **downloads the entire source video** into the container.
- Transcribes the whole file with WhisperX, asks Gemini for moments, then renders up to 5 clips sequentially, then deletes the temp dir.
- A Modal Volume caches WhisperX/alignment weights so cold starts do not re-download several GB.

Two consequences that matter for 7-hour sources:

1. A 7 h source cannot be a single call. It needs 42 chunk calls (the Phase 0 layout: 2 h sections, 10 min chunks, 30 s overlap).
2. The whole-video download must become a range/section download. For URL sources the video should never be assembled at all.

This is already Phase 3 work in `IMPLEMENTATION_PLAN.md`. Nothing here was changed.

### 1.4 Colab's own rules (quoted, not inferred)

From the official Colab FAQ (`research.google.com/colaboratory/faq.html`), read for this report:

- Free notebooks "can run for at most 12 hours, depending on availability and your usage patterns".
- "Virtual machines are deleted when idle for a while, and have a maximum lifetime enforced by the Colab service." The idle window, maximum lifetime and GPU type are explicitly **not published** and "vary over time".
- Disallowed on managed runtimes without paid compute units:
  - "remote control such as SSH shells, remote desktops"
  - "bypassing the notebook UI to interact primarily via a web UI"
  - "running distributed computing workers"
- Disallowed on all managed runtimes: file hosting / media serving, torrents, remote proxies, mining, containerisation to bypass anti-abuse.
- "Colab prioritizes users who are actively programming in a notebook."

A job dispatcher that hands work to a Colab VM and collects results is, in plain terms, a remote-controlled distributed worker. That is the exact category the free tier reserves the right to terminate.

### 1.5 FFmpeg audit (2026-11-22) — negative

Decision 3 depends on a working FFmpeg, so this was checked before anything else. Read-only scan of: `PATH` and `where.exe`, the Windows uninstall registry (HKLM, WOW6432Node, HKCU), `C:\ffmpeg`, `Program Files` and `Program Files (x86)`, Chocolatey, WinGet links, Scoop, `%LOCALAPPDATA%\Programs`, `AppData`, Downloads / Desktop / Documents (folders *and* archives), `node_modules`, the project's Python virtualenvs, `imageio-ffmpeg` bundles, and WSL.

Exactly one binary exists:

```
C:\Users\SAMSUNG\AppData\Local\ms-playwright\ffmpeg-1013\ffmpeg-win64.exe   3,998,720 bytes
```

It is Playwright's internal recorder build, configured with `--disable-everything` and re-enabled only for mjpeg decode, VP9/libvpx, png, webm and image2. Therefore:

| Need | Present? |
|---|---|
| H.264 encode (libx264) | **no** |
| AAC encode | **no** |
| `libass` / `ass` / `subtitles` filter | **no** |
| `drawtext` | **no** |
| `ffprobe` (for segment verification) | **no** — the file does not exist |

It cannot render a 9:16 H.264 clip, cannot burn Anton captions, and cannot verify a downloaded segment's real duration. It is also replaced or removed whenever Playwright updates. **It is not usable and will not be used.**

The consequence is recorded in §0.1: one portable full build, downloaded once into `ai-podcast-clipper-saas/tools/ffmpeg/`, checksum-verified, `ffplay.exe` deleted, `ffmpeg.exe` + `ffprobe.exe` kept. This is the only download the adopted architecture adds, and it is preflight-gated like every other write.

---

## 2. The distinction that decides everything

| | Control plane | Data plane — analysis | Data plane — render |
|---|---|---|---|
| What | Next.js, Prisma, Inngest, approval UI, DB rows | range fetch, ASR, scene detect, face track | one approved 20–45 s clip, 9:16, burned captions |
| Size | kilobytes of state | gigabytes of media, minutes of GPU | tens of MB in, a few MB out |
| Needs | always-on-ish, durable | bursty, disposable, survives disconnect | laptop awake for seconds; restartable |
| Where it lives (**decided**) | laptop + Neon + Inngest | Modal | **laptop, portable FFmpeg** |

Every option below is really an answer to one question: **where does the heavy work run?** The control plane does not need to move, and moving it adds services without solving the disk problem. The adopted answer splits the last two columns: analysis is remote because it is GPU-bound and long; render is local because it is short, CPU-only, and produces the thing a human reviews.

Three transfer rules follow from the existing design and apply to every option:

- **URL sources:** the analysis worker fetches only `[start, end]` with `yt-dlp --download-sections`, straight from YouTube/Twitch. The video never lands on the laptop, and never lands in B2. Only audio (3–7 MB), transcript (0.3–1 MB) and rendered clips (3–8 MB) are stored.
- **Uploads:** the file is already in B2; the worker streams the chunk range, or the app issues a presigned ranged GET for the approved segment.
- **Render:** the laptop pulls only the approved `[start, end]` range (3–8 MB), writes one output under a temp directory, uploads it, and deletes the directory. It never downloads the source.

That is how "no whole-video download to my laptop" is satisfied without new infrastructure.

---

## 3. Option 1 — Local development + Colab for Python processing

### What runs where

| Laptop | Colab | Elsewhere |
|---|---|---|
| Next.js, Prisma, Inngest dev, browser, review UI | a notebook that downloads a chunk, runs WhisperX/scene detect, uploads results | Neon (state), B2 (artefacts) |

### Can it handle 7 h in 10-minute chunks?

Technically yes: 42 chunks, each a few hundred MB of video and a few minutes of work. In practice it assumes the notebook stays alive and executing for roughly the whole job. The 12 h ceiling is only just above a 7 h source, and the unpublished idle timeout can kill a run during a slow download. There is no retry: the cell simply stops.

### Can it pause and resume?

Only at chunk boundaries, and only with a human. The VM is deleted on disconnect, taking any in-flight chunk with it. Resume means: open the notebook, re-run the setup cells (pip installs again, model download again unless cached in Drive), re-read claims from Postgres, skip completed chunks. Everything is manual, and the "setup cells" cost is paid on every attempt.

### Does it talk to the existing stack reliably?

- It can call **outbound** to Neon, B2, Gemini and any public API.
- It **cannot** receive inbound connections. There is no webhook, no `/v1/health`, no way for Inngest to call it.
- To be driven by the app you would either expose the local Next.js app through a tunnel (ngrok/cloudflared — another service, another credential, and your laptop must be online) or have the notebook poll Neon/B2 directly (B2 and Neon credentials on a Google VM).
- No retries, no idempotency guarantees, no trace. Everything Phase 0's `chunk-state.ts` and `fake-gateway.ts` were built to make testable would be untested again.

### Transfer

The same range trick works (`yt-dlp --download-sections`, or a presigned ranged GET from B2 for uploads), but you would be writing and babysitting that plumbing inside a notebook. Realistically a run fetches a whole 10-minute chunk (300–600 MB) and uploads only audio and JSON. Bytes are fine; the failure modes are not.

### What happens on disconnect

VM deleted, process killed, ephemeral disk gone. Uncommitted artefacts are lost. Relaunching may not give you a GPU immediately. Repeat heavy use triggers usage limits.

### Free-tier limits and charges

- No charge unless you subscribe to Pro/Pro+.
- No guarantee of GPU, GPU type, session length or availability.
- The free tier may require a human check before granting a GPU.
- The bigger risk is not money: it is **account restriction** for using it as a worker.

### New service?

No new paid service, but a new hard dependency on a consumer product whose rules forbid this use.

### Changes needed

- A notebook plus a claim API (or direct DB access), credential handling on the VM, and either a tunnel or a polling loop.
- Still no scheduler, no retry, no health check. The architecture would have to tolerate a worker that silently does not exist for days.

### Realistic local disk

~1.6 GB free (the app's own growth plus a local ffmpeg for renders). Colab's own disk is ephemeral and irrelevant to C:.

### Verdict

**Usable for experiments, not for the pipeline.** Try a 60-second clip there to compare Whisper models; do not put it on the critical path.

---

## 4. Option 2 — Local development + the existing Modal worker

### What runs where

| Laptop | Modal | Elsewhere |
|---|---|---|
| Next.js, Prisma, Inngest dev, review UI, optional local ffmpeg | chunk fetch, ASR, scene/loudness, face track, render | Neon, B2 |

### Can it handle 7 h in 10-minute chunks?

Yes, and this is the only option that already has the right shape. 42 chunk calls, each 10 minutes of audio. With the model warm and T4-class throughput, a chunk is seconds of GPU time; the bottleneck becomes network, not compute.

But the current endpoint cannot do it as written: `timeout=900`, `retries=0`, whole-file download, HTTP response held for the entire job. Four changes are required (all Phase 3 work):

1. **Split the app** into `transcribe_chunk` and `render_clip` (the plan already says this).
2. **Range download**: `yt-dlp --download-sections` for URLs, presigned ranged GET for uploads. No whole-video download.
3. **Replace the web endpoint with `spawn()` + poll** — dispatch returns a call id immediately, the app polls `FunctionCall`, Inngest never holds a request open. This is the same shape Phase 0's `gateway.ts` already models.
4. **One section per container call** (12 chunks) rather than one chunk, so the ~40–60 s model load is amortised: 4 cold starts per 7 h job instead of 42.

### Can it pause and resume?

Yes. That is the whole point of the split:

- Modal calls are durable; a container dying is a failed call, not lost work.
- The client polls, so no request is held open (fixes the current `408`).
- `Chunk` rows in Postgres are the source of truth; `reconcile()` re-enqueues anything stuck past its stale window.
- Inngest keeps run state server-side; if the laptop sleeps, steps resume when it comes back.
- Retries are bounded (3 attempts, 30 s → 120 s → 480 s) and never duplicate records, because the idempotency key includes the attempt number.

### Does it talk to the existing stack reliably?

Yes, and it already does: bearer-token HTTP, the same B2 S3 client (with the CRC32 workaround for S3-compatible providers), `modal.Secret` for credentials, and Gemini inside the container. Calling it from Inngest is a normal `step.run` around `spawn`, not a long `step.fetch`.

### Transfer

Only the requested range is fetched. Only audio and transcript are written to B2. Nothing large touches the laptop unless you ask for a clip.

### What happens on disconnect

Nothing. There is no browser session to disconnect. The container is managed by Modal; the laptop only polls. If the laptop is off, Inngest waits and resumes.

### Free-tier limits and charges

- Modal Starter: **$0/month, $30/month of included compute**, 100 containers, 10 concurrent GPUs, 5 deployed crons, 1 TiB/month egress included.
- Beyond the credits, usage is **billed to the card on file** — this is an allowance, not a hard stop. That is the one genuine "unexpected charge" risk in this comparison.
- Arithmetic for this workload (estimates to be measured):
  - L40S is $0.000542/s ≈ $1.95/h. 7 h of audio at 40× realtime = 630 s compute ≈ **$0.34**, plus 4 cold starts ≈ **$0.47/job**.
  - A T4 ($0.000164/s ≈ $0.59/h) is ~3.3× cheaper and is the right class for ASR alone; if it sustains 40×, a 7 h job is roughly **$0.10–0.25**.
  - At $0.47/job, $30 covers ~60 seven-hour jobs per month. Personal use will not approach that — and the adopted design stops at $24 anyway (§0.1), so the practical figure is ~50.
- Mitigation, now decided: the credit allowance is treated as a **hard budget of $24**, tracked from measured GPU seconds, with dispatch refused before the remaining budget could be crossed, plus a manual dashboard confirmation per job. `cost.ts` keeps the per-job cap; `quota.ts` becomes the monthly ledger; `modal app stop` remains the manual kill switch.

### New service?

No. It is already deployed and idle.

### Changes needed

The four changes above, plus a `/v1/health`. No schema change: Phase 0's 10 models already describe chunks, candidates, render jobs and approvals. (In the adopted design a `render_clip` endpoint on Modal is **not** built — rendering is local, §6.)

### Realistic local disk

~1.6 GB free if rendering stays local (this is what was adopted); ~1.3 GB if rendering also moves to Modal.

### Verdict

**The realistic answer for unattended work.** It is the only option that already exists, survives disconnects, and can be tested offline with `FakeGateway`.

---

## 5. Option 3 — Move more of Python *and* orchestration to the cloud

### What runs where

| Laptop | Cloud |
|---|---|
| browser, editor, occasional `npm run dev` | Next.js host, Inngest, Neon, B2, Modal or Cloud Run |

### Assessment

The orchestration is **already** remote: Inngest cloud runs the durable steps, Neon holds the state. The only local piece is the Next.js process that serves the Inngest endpoint. Moving that adds a host, a deploy pipeline, secret distribution and a publicly reachable admin surface — for a single-operator tool.

If "cloud" means Google Cloud Run for the FastAPI renderer:

- Free allowance is generous (roughly 2M requests, 180k vCPU-seconds, 360k GiB-seconds per month), and a 45 s 1080×1920 render at 2 vCPU is tens of seconds.
- But it **requires a billing account and a card**, an Artifact Registry repo, a 2 GB image, and a Docker build loop to maintain. It is a paid Google Cloud resource in practice, so it needs explicit approval and a written cost model first. Not recommended as a first step.
- Cloud Run's 60-minute request cap is fine for a clip, irrelevant for a 10-minute chunk if you use jobs.

### Pause/resume, transfer, disconnect, limits

Same as Option 2 for the media plane (B2 ranges, no whole-video download), plus a second place where a run can fail. More services, more credentials, no benefit to a single operator who can leave a laptop on while a job runs.

### Realistic local disk

Lowest of all (~0.6 GB) because nothing media-related ever touches the machine. That is the only advantage, and the adopted design gives it up on purpose — ~1 GB of extra local disk buys a render loop that does not need a dispatch.

### Verdict

**Not now.** Only worth revisiting if the pipeline must run while the laptop is off, or if you later want a second person to use it.

---

## 6. Option 4 — Hybrid, as adopted: Modal analysis, local render

This is Option 2's control plane with one deliberate difference: **the laptop renders; Modal only analyses.** Rendering is the one step whose output a human has to look at anyway, it needs no GPU, and a 20–45 s vertical clip is a few seconds of CPU. Keeping it local means an approved clip does not need another dispatch, and the review loop stays instant.

### What runs where

| Laptop | Modal | Elsewhere |
|---|---|---|
| Next.js, Prisma, Inngest dev, browser, approval UI, **probe + render via portable ffmpeg** | range fetch, ASR, scene/loudness, face track | Neon, B2 |

### Exact local disk arithmetic

| Component | Bytes |
|---|---|
| `node_modules` (already there) | 688 MB |
| `.next` build cache (measured 176 MB; allow growth) | 300 MB |
| Portable FFmpeg (`ffmpeg.exe` + `ffprobe.exe`, `ffplay` deleted) | 200 MB |
| Render working set for one 45 s 9:16 clip (source range + audio + ASS + output) | 160 MB |
| Safety margin | 256 MB |
| **Total to keep free** | **1,604 MiB ≈ 1.57 GB — plan for 1.6 GB** |

That is the honest figure, and it is higher than the "0.6–0.9 GB" in the first draft of this document — that draft assumed rendering stayed on Modal. Measured free space at the decision date was **1.59 GB**, so the machine sits **exactly on the line**. The preflight, not this table, decides each operation, and §1.1 explains why a table can never be trusted here.

What keeps it survivable at the line:

- **One clip at a time.** The 160 MB render working set never multiplies.
- **Project-local temp directories**, deleted after the clip is uploaded to B2 and the upload verified. A failed render leaves its directory for inspection; a successful one leaves nothing.
- **No whole-video download, ever.** A render pulls only the approved `[start, end]` range, which is 3–8 MB of source for a 45 s clip.
- **No models or datasets on this disk.** ASR weights live in the Modal Volume. The only large addition is the 200 MB FFmpeg build, downloaded once.
- **Refuse, don't squeeze.** If measured free space is below the calculated requirement, the operation does not start; it pauses and reports what would need to be freed.

### Transfer

Only `[start, end]` is fetched from the origin, audio and transcript go to B2, and the laptop pulls just the approved range — 3–8 MB — to render. Nothing else large lands here.

### Why this is still the best fit

- **No new service.** Colab adds a policy dependency; Cloud Run adds a billing account.
- **Unattended analysis.** Dispatch, poll, retry, reconcile — all already designed.
- **Disconnect-proof where it matters.** A Modal container dying is a failed call, not lost work. Only the short render step needs the laptop awake, and it is resumable from the approval row.
- **No whole videos.** Only ranges in, only artefacts out.
- **Nearly free.** Analysis is the only compute that costs credits, and it stays far inside the $24 cap. A local render costs nothing.
- **Testable offline.** `FakeGateway` exercises the analysis loop with zero network; a fixture render exercises the local path with zero cloud.

### What local rendering costs you

- ~200 MB permanent (FFmpeg) plus ~160 MB transient per clip.
- The laptop must be awake and idle enough to encode for a few seconds to a minute per clip.
- The FFmpeg build becomes something the project owns and pins. It is checksum-verified once and never auto-updated, because a silent FFmpeg upgrade is exactly how "it worked yesterday" happens.
- If the build is ever lost, rendering blocks until it is restored — but analysis, review and ranking keep working, because they do not depend on it.

### Its real cost

Accepting Modal's **$30 credit allowance with a card behind it** as the only "free-tier" risk, bounded by the $24 hard cap in §0.1. If that ever became unacceptable, the honest fallback is local CPU ASR plus a 4 GB disk cleanup — slower, needs `faster-whisper`, and reintroduces exactly the install this design avoids.

---

## 7. Side-by-side on the questions asked

| Question | 1. Colab | 2. Modal (as-is + fixes) | 3. Cloud-heavy | 4. Hybrid (**adopted**) |
|---|---|---|---|---|
| Runs on laptop | Next.js, Inngest, ffmpeg | Next.js, Inngest, ffmpeg | browser only | Next.js, Inngest, ffmpeg |
| Runs remotely | Colab notebook | Modal GPU/CPU | host + Modal/Cloud Run | Modal (analysis only) |
| 7 h in 10-min chunks | possible, fragile | yes | yes | yes |
| Pause / resume | manual, chunk-granular | automatic | automatic | automatic (analysis); render restarts from approval |
| Talks to Next/Neon/Inngest/B2 | outbound only, no inbound | yes (already) | yes, more moving parts | yes |
| Avoids whole-video download | yes (range fetch) | yes (range fetch) | yes | yes |
| On disconnect | VM deleted, work lost | no effect | no effect | no effect on analysis |
| Free limits | unpublished, variable, 12 h cap | $30/mo credits, then billed | free allowance, then billed; card required | $30/mo credits, hard-stopped at $24 |
| New service | yes (policy dependency) | no | yes (host, registry) | no |
| Architecture change | large, unverifiable | 4 focused changes | largest | 4 focused changes + local renderer |
| Local disk needed | ~1.6 GB | ~1.6 GB | ~0.6 GB | **~1.6 GB** |

---

## 8. Colab reality check

Worth stating plainly, because "it gives you a free GPU Python runtime" is the whole temptation:

1. **It is not a server.** No inbound ports, no long-lived process, no health endpoint. Anything that needs to be called cannot be called.
2. **Its lifetime is the browser tab.** Close the laptop, lose the VM. Idle timeout is unpublished and can fire during a long download.
3. **Its rules exclude this use.** "Bypassing the notebook UI to interact primarily via a web UI" and "running distributed computing workers" are disallowed on the free tier. A dispatcher is precisely that.
4. **There is no durability.** A cell either finishes or does not. No retry, no idempotency, no trace.
5. **Credential exposure is worse.** A notebook holds B2 and Neon credentials on a Google VM; notebooks get shared, and Colab's AI features can see notebook contents.
6. **Repeated heavy use degrades access.** Limits are dynamic by design and prioritise interactive users.

The legitimate use: open a notebook, pull 60 seconds of audio from B2, run a Whisper variant, look at the word timings, and then port the winner into the Modal image. That is genuinely useful and costs nothing.

**Adopted (decision 5):** exactly that, as `experiments/whisper-compare.ipynb`. The notebook carries a header saying it is experimental and is not a worker. It is never imported, never called by Inngest, never dispatched to by the app, and never used as a fallback. It takes a ≤60 s sample, compares model settings, prints word timings, and stops. No paid Colab upgrades, no automatic runs, and no large model or dataset downloads without asking first.

---

## 9. Free-tier arithmetic, so nothing is a surprise

| Service | Free allowance | This workload | Headroom |
|---|---|---|---|
| Modal | $30/month credits, 1 TiB egress | ~$0.10–0.50 per 7 h job | **hard-stopped at $24/month**; ~50–200 jobs before the stop |
| Inngest | 50k executions, 5 concurrent steps, 30-day runs | ~250 executions per 7 h job | ~200 jobs/month |
| Neon | free plan, 0.5 GB storage | metadata only, a few MB per job | years |
| B2 | 10 GB storage, egress free up to 3× stored | ~250–400 MB per 7 h job | ~25–40 jobs before cleanup |
| Colab | unpublished, non-guaranteed | one optional `experiments/` notebook | not a pipeline stage; not counted on |

Things that would actually produce a charge:

- Modal credits exhausted mid-month. The $24 cap exists to make this impossible by construction: the app refuses to dispatch before the remaining budget could be crossed.
- B2 storage past 10 GB if artefacts are never pruned.
- Any Google Cloud product (Cloud Run, Artifact Registry, Colab Enterprise, Vertex) — all require a card and are **not proposed here**.
- Colab Pro/Pro+ — not proposed, and the notebook is written to run on the free tier.

No paid Google Cloud resource is recommended. If one is ever needed, it will come with a written cost estimate and an explicit approval step first.

---

## 10. Is freeing 4 GB on C: genuinely necessary?

**No.** The number came from a design where the laptop does everything, including local ASR:

| Design | Free space needed | 1.59 GB (measured) | 1.9 GB | 4 GB |
|---|---|---|---|---|
| Local ASR + local render (original plan) | ~2.5 GB | no | no | yes |
| Remote ASR + **local render (adopted)** | **~1.6 GB** | **on the line** | yes | yes |
| Remote ASR + remote render | ~1.3 GB | yes | yes | yes |
| All-cloud incl. orchestration | ~0.6 GB | yes | yes | yes |

So:

- **4 GB is not required** for the adopted hybrid. It buys comfort, not capability.
- **1.59 GB is exactly at the requirement**, which is why decision 4 is *proceed with preflight* rather than *proceed and hope*. The preflight is what converts "on the line" into a safe operating point: it measures, computes, and refuses.
- **~1 GB of headroom is still worth having** opportunistically, because free space on this machine has swung from 1.01 to 3.82 to 1.23 to 1.59 GB in two days, and a render that aborts halfway wastes the work.
- Freeing space is **cheap and reversible**: TEMP held 2.41 GB at the last measurement and is the obvious first target; Windows Disk Cleanup and `npm cache clean --force` are next. **None of that is done automatically** — the app never deletes personal files or clears Windows folders, and this investigation did not either.
- Freeing 4 GB becomes **genuinely necessary only if** you later decide to run `faster-whisper` locally, or to hold a whole uploaded video on this machine. Both remain avoidable.

---

## 11. Adopted architecture and order of work

**Option 4 as described in §6 is the design.** The order below is dependency order, not calendar order, and every step is gated on explicit approval; the ticket breakdown lives in `TICKETS.md`.

1. **Laptop stays thin for analysis.** Next.js + Prisma + Inngest dev + review UI. No torch, no ASR models, no local media pipeline. The only local media tool is the pinned portable FFmpeg in `tools/ffmpeg/`.
2. **FFmpeg first, because rendering depends on it.** One portable build, checksum-verified, reduced to `ffmpeg.exe` + `ffprobe.exe`, wired into preflight so the app reports honestly when it is missing.
3. **Disk preflight before every write.** Measure free space, compute the requirement for the specific operation (download, extract, render, temp), refuse if short, and never delete personal files to make room.
4. **Modal split** (Phase 3 scope): `transcribe_chunk`, range download, `spawn()` + poll, one section per container call, `/v1/health`. Rendering is **not** part of this split — it is local.
5. **$24 ledger and dispatch gate.** Measured GPU seconds × the rate actually used, cold starts and retries included in the fit check, hard refuse at the threshold, manual dashboard confirmation per dispatch, reset only on the verified renewal anchor.
6. **Local renderer.** 9:16, Anton captions via ASS at ≤5 words per event, one clip at a time, temp directory per clip, deleted after a verified upload.
7. **B2 and Neon unchanged in shape.** Audio + transcript durable; video never persisted for URL sources.
8. **Colab stays in `experiments/`.** One notebook, labelled experimental, never wired in.
9. **Free ~1 GB when convenient**, not 4 GB, and always re-measure at run time rather than trusting any figure in this document.

What this does not solve, and should be said out loud: if Modal's credit model changes, the fallback is local CPU ASR at roughly 1–2× realtime, which needs the 4 GB and roughly 4–7 hours of laptop time per 7-hour source. That is the price of "free with no card". It is a fallback, not a plan.

---

## 12. What this investigation did not do

- No packages installed, no models or datasets downloaded, no videos fetched.
- No GPU jobs run, locally or remotely. Modal was not called.
- No code, configuration, schema, migration, database or infrastructure changed.
- No `.env` file read and no secret or environment value printed.
- No personal files deleted and no Windows folder cleared.
- Files written: this document, and `TICKETS.md` alongside it.

Measurement commands used were read-only: disk/volume queries, directory sizes, `Select-String` over source and docs, one `ffmpeg -version` / `-encoders` / `-filters` invocation against an existing binary, and public documentation pages (Colab FAQ, Modal pricing, Inngest pricing).

---

## 13. Open items and the approval gate

**Settled:** all five architecture decisions and the $24 cap, recorded in §0.1.

**Still open — operator input required, none of it blocks the design:**

| Item | Why it matters | Resolution |
|---|---|---|
| `modalCreditPeriodStart` | The ledger must reset on the real credit renewal, not an assumed calendar month. Guessing would let a month's spend carry over silently. | Set once you read the renewal date from the Modal dashboard. Until then the ledger holds the period key and pauses at the boundary instead of resetting. |
| Eval source URLs | `fixtures/sources.json` has nine slots, all `url: null`, all `approvedByOperator: false`. Nothing is processed without approval. | You supply the eight ≤2 h sources; the 7 h stream only after those pass. |
| Anton font | Captions need it; it is not installed. | Approve one ~100 KB OFL download (TICKETS.md O-03). Until it exists, the renderer fails loudly rather than substituting a default face. |
| Existing `step.fetch` 408 | `src/inngest/functions.ts:62` still holds a request open through `step.fetch`. | Replaced by dispatch-and-poll (TICKETS.md). |

**Approval gate:** nothing in `TICKETS.md` starts until you say so. The first two tickets — **T-000** (commit the current tree as a rollback point) and **T-001** (the ~200 MB FFmpeg build) — need their own explicit yes because they change the repo and write to disk. No GPU job, no paid call, no dependency install, no code change before that.
