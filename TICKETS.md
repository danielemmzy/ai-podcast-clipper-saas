# Tickets

**Date:** 2026-11-22
**Status:** backlog only. **Nothing here has started.** Every ticket is gated on explicit approval (§6).
**Derived from:** `IMPLEMENTATION_PLAN.md` (phases, schema, contracts) and `CLOUD_EXECUTION_OPTIONS.md` §0.1 (the five settled decisions).

---

## 0. How to use this file

- A ticket is the unit of **approval**, not just of work. Nothing is built, downloaded, installed or dispatched until the ticket is approved.
- Ordering inside a milestone is dependency order. Milestones do not overlap: M2 does not start until M1's acceptance criteria hold.
- Each ticket lists its **spend**. "None" means $0 and no network media. Only M4 can spend credits, and only inside the $24 cap.
- If a ticket turns out to need something not stated here — a new package, a model, a paid call, a schema change — it stops and reports instead of improvising.

### 0.1 Decision traceability

| Decision | Where it lands |
|---|---|
| 1. Option 4 hybrid: thin laptop, Modal analysis, Inngest, Neon, B2 | M2, M4, M7 |
| 2. Modal free credits only, no overage | T-019, O-01 |
| 3. Local render, one portable FFmpeg in `tools/ffmpeg/` | T-001, T-002, T-007, T-008, T-027 |
| 4. Proceed on current disk, enforced by preflight | T-003, T-004, T-027, T-028 |
| 5. Colab experimental only (`experiments/`) | T-032 |
| $24 hard monthly cap, measured seconds, manual confirm | T-019 |
| FFmpeg audit negative (no usable binary) | T-001 |

### 0.2 Non-negotiable invariants

These are acceptance criteria for **every** ticket, not separate work:

1. No entire source video is ever downloaded to the laptop. Ranges only.
2. No ML models or datasets are ever stored locally.
3. No write begins below its calculated disk requirement.
4. One media operation at a time — no parallel downloads or renders.
5. Nothing renders without an `APPROVED` candidate row.
6. A chunk/segment is never marked complete without verified audio, transcript, metadata and `ffprobe`-confirmed timestamps/duration.
7. Retries never duplicate records and never re-spend credits for work already persisted.
8. Processing is resumable after any interruption; completed work is never discarded.
9. No paid fallback, ever — on quota exhaustion the pipeline pauses and explains.
10. The app never deletes personal files or clears Windows folders. It only removes directories it created.

---

## 1. M1 — Toolchain and disk safety

*Decisions 3 and 4. Everything else depends on this milestone.*

### T-000 · Commit the current tree as a checkpoint — **DONE**
**Size:** S · **Spend:** none · **Depends on:** approval
The repo's last commit was "MIT license"; Phase 0 and every doc since were uncommitted. There was no rollback point before implementation began.
**Result:** commit `9a1082a` — "checkpoint: phase 0 pipeline core, docs and architecture decisions", 59 files, +8,341 / −66, 728 KB. No `.env`, `.modal`, key or private-key file was staged. The nested `ai-podcast-clipper-backend/asd` gitlink remains dirty, as before.

### T-001 · Portable FFmpeg, pinned and verified — **DONE**
**Size:** M · **Spend:** $0 (bandwidth only) · **Depends on:** T-000, explicit approval to write ~224 MiB
The corrected audit (§1.5 of `CLOUD_EXECUTION_OPTIONS.md`) found a working 9.0.2 encoder inside the backend `.venv` but **no `ffprobe`** anywhere, and nothing project-owned or version-pinned.
**Files:** `tools/ffmpeg/{ffmpeg.exe,ffprobe.exe,INSTALL.txt}`, `scripts/install-ffmpeg.mjs`, `scripts/check-tools.mjs`
**Pinned source:** `https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip` (119,467,219 B = 113.93 MiB), SHA-256 `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd`, published at the sibling `.zip.sha256` URL. No GPG signature is published; HTTPS + SHA-256 is the available integrity check.
**Acceptance:**
- The release URL and published checksum are written down **before** extraction; a mismatch aborts and removes the staging directory.
- Preflight runs first: `requirementFor("installTools")` = 480 MiB (224 + 256 margin), **and** `hasOperatingReserve()` must hold (1 GiB stays free after the write). Below either, it refuses and says how much is missing.
- Download → verify → extract to a project-local staging dir → verify capabilities → move into `tools/ffmpeg/`. A partial install is impossible: no file lands in `tools/ffmpeg/` unless the whole build verified.
- Only `ffmpeg.exe` and `ffprobe.exe` are kept. `ffplay.exe`, docs and extra DLLs are discarded during extraction, never written.
- `ffmpeg -encoders` reports `libx264` and `aac`; `-filters` reports `ass`, `subtitles`, `drawtext`, `scale`, `crop`, `pad`; `ffprobe -version` works.
- A generated 1 s test clip is rendered and then probed end to end.
- The original `imageio_ffmpeg` binary in the backend `.venv` is left untouched.
- `check-tools.mjs` teaches itself `tools/ffmpeg/` and flips both from "missing" to "ok" (T-002).
**Tests:** checksum-mismatch abort; interrupted extraction leaves no `tools/ffmpeg/`; resolver error is typed, not `ENOENT`.
**Resolved:** gyan 9.1 essentials was chosen over BtbN (195.95 MiB) and over reusing the venv binary (no `ffprobe`, `pip`-replaceable).

### T-002 · FFmpeg resolution and typed failures — **DONE**
**Size:** S · **Spend:** none · **Depends on:** T-001
**Why:** a missing binary must fail at preflight with an actionable message, not mid-render with a spawn error.
**Acceptance:** one resolver, order = `FFMPEG_PATH`/`FFPROBE_PATH` env override → `tools/ffmpeg/` → `PATH`. It never downloads and never installs. `check-tools` shows which source won. Missing → typed `ToolMissingError` naming the ticket that fixes it.
**Result:** `src/lib/pipeline/tools.ts` (`resolveTool`, `findProjectToolsDir`, `ToolMissingError`, ticket `T-001`) plus `src/lib/pipeline/disk-space.ts` (`measureFreeBytes`, PowerShell-backed on Windows, `statfs` elsewhere, typed `DiskMeasurementError`). `check-tools.mjs` now prints `project: <path>` for both binaries and `measured via powershell`; a broken env override fails loudly instead of falling back. 14 new tests.

### T-003 · Recalibrate and harden disk preflight — **DONE**
**Size:** M · **Spend:** none · **Depends on:** T-002
**Why:** `disk.ts` was written when analysis ran locally, so it reserves a 900 MiB `chunkWorkingSet` the laptop no longer needs. The gate must describe the adopted split.
**Files:** `src/lib/pipeline/disk.ts`, its tests
**Acceptance:**
- Local stages are `installTools` (224 MiB), `render` (160 MiB), `safetyMargin` (256 MiB), and a new `upload`/temp stage if needed.
- `OPERATING_RESERVE` = 1,024 MiB is enforced as a post-write check, separate from the per-stage gate: an operation refuses if it would leave less than 1 GiB free.
- The module never treats the 1,628 MiB **total footprint** as free-space demand. Only new bytes are gated: install 480 MiB, render 416 MiB, render with `.next` growth ~604 MiB, worst-case full extraction ~672 MiB.
- `analysis` stops gating the laptop and becomes a **remote-side** check (a container writes its own chunk); the local gate never blocks on disk the laptop will not use.
- Free space is measured at call time, never cached across operations.
- Refusal message states stage, required, free, shortfall, and non-destructive options. It never offers to delete anything.
- Boundary tests: exactly at requirement (pass), 1 byte under (refuse), negative/0 free (refuse, no divide-by-zero).
**Tests:** existing disk suite plus the boundaries above; assert no `fs.rm` in the module.
**Result:** `REMOTE_STAGES` + `isRemoteStage` make `analysis` a reported requirement rather than a local gate; `preflightDisk` now returns `gated` and only enforces remote-only stages when `scope: "remote"` is passed. `check-tools` gates `render` only and prints an INFO line for analysis. Boundary tests added for `render` and `installTools` (exact pass, 1 byte under refuses), plus a source assertion that `disk.ts` imports no `node:fs` and contains no `rm`/`unlink`/`rmdir`. Budgets unchanged (900/160/400/224/256) and now locked by assertions. Live measurement is unchanged: `disk.ts` stays pure and `measureFreeBytes` keeps no cache.

### T-004 · Temp lifecycle and project-only sweep — **DONE**
**Size:** S · **Spend:** none · **Depends on:** T-003
**Acceptance:** each render gets `<project>/.tmp/render/<renderId>/`. It is deleted only after the upload is verified (size + ETag). A failed render keeps its directory and records why. The sweep only removes directories under `.tmp/` older than a configured age, refuses any path outside that root, and never follows symlinks.
**Result:** `src/lib/pipeline/temp.ts` — strict render ids (`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`), `assertInsideTempRoot` containment re-check, `.clipper-temp` ownership marker written by `createRenderDir`, symlink refusal in both cleanup and sweep, idempotent cleanup (`absent` on second call), `recordRenderFailure` writes `FAILED.txt` and keeps the directory, and `sweepTempRoot` handles only `.tmp/render/*` and `.tmp/ffmpeg-install-<pid>` with a default 24 h window. `install-ffmpeg.mjs` now marks its staging directory. Caller contract: pass `uploadVerified: true` only after size + ETag are checked (T-007 supplies that).

---

## 2. M2 — Async orchestration and local render

*Decision 1's control plane, decision 3's renderer. No GPU, no network media.*

### T-005 · Replace `step.fetch` with dispatch-and-poll — **DONE**
**Size:** L · **Spend:** none · **Depends on:** T-004
**Why:** `src/inngest/functions.ts:62` holds an HTTP request open through `step.fetch` and fails with `invalid status code: 408`. The gateway contract already models the replacement.
**Files:** `src/inngest/functions.ts`, `src/inngest/scan-chunk.ts` (the ticket said `src/inngest/functions/scan-chunk.ts`; `functions.ts` already owns that module name, so a sibling directory would make `~/inngest/functions` ambiguous), `src/lib/pipeline/scan-run.ts`, `src/server/chunk-store.ts`, `src/server/gateway-factory.ts`, `src/app/api/inngest/route.ts`, `src/lib/contracts.ts`, `src/env.js`
**Acceptance:** dispatch returns `202` + `runId` immediately; polling happens in short `step.run` calls with a deadline; **no step holds a request longer than ~30 s**; a slow worker cannot pin an Inngest step; the old function stays gated by `FEATURE_SOURCE_V2` until cutover.
**Tests:** fake gateway that sleeps 45 s → dispatch returns, poll continues, no step exceeds 30 s (assert on recorded durations); worker never finishing → deadline error, chunk `FAILED`, retryable.
**Result:** `runScanWorkflow` claims with compare-and-set, dispatches once per attempt (`<chunkId>:<attempt>`), persists the run id, then `step.sleep(20s)` + one short `step.run` poll, 45 times (15 min). Each step's real duration is recorded; the suite asserts every one is under 30 s, that waiting is `step.sleep`, and that the poll count matches. Terminal `done` without a result, with a mismatched chunk id, with `verified: false`, or with a duration more than 2 s off is refused and becomes a retryable `FAILED`. A 15-minute deadline cancels the run and fails the attempt. Duplicate delivery loses the claim and dispatches nothing; a stale `runId` is ignored. `FEATURE_SOURCE_V2` (default `false`) returns early from the legacy `processVideo`; the blocking `step.fetch` is labelled legacy and is unreachable when the flag is on. The production client is still T-016: `resolveWorkerGateway()` refuses unless `WORKER_GATEWAY=fake`, so no real Modal job can be dispatched from this code.

### T-006 · Reconcile stuck chunks — **DONE**
**Size:** M · **Spend:** none · **Depends on:** T-005
**Acceptance:** cron requeues non-terminal chunks past their stale window with backoff 30 s → 120 s → 480 s, capped at 15 min; skips `PENDING` with `startedAt === null`; respects `maxAttempts`; `COMPLETED`/`SKIPPED` are terminal, `FAILED` is retryable; re-enqueue is idempotent (idempotency key includes attempt). Never duplicates `Chunk`/`Candidate` rows.
**Tests:** kill mid-run then reconcile → exactly one new attempt; double reconcile in the same tick → one requeue.
**Result:** `reconcileChunks` on `*/5 * * * *` calls `runReconcile` over non-terminal chunks. The pure `reconcile()` gained an opt-in `backoff` mode and `retryReady()`; `DEFAULT_MAX_ATTEMPTS` is `4` (one initial attempt + three retries) so the documented 30/120/480 s chain is actually reachable. Requeue is `UPDATE ... WHERE id, status, attempts, startedAt` (the snapshot); the winner sets `PENDING` with `startedAt = now`, so a lost event is re-detected on the next stale tick. The old run is cancelled before requeueing; a failed cancel is reported and does not block the retry. Exhaustion writes a stable marker once (`markExhausted`), so repeated ticks report the same state without rewriting the row. Tested: stuck → exactly one requeue and one event; two simultaneous ticks → one requeue, one lost race; a claim between list and requeue → no event; completed chunks are never scanned; failed chunks wait out 30/120/480 s; a lost event self-heals after the stale window.

### T-007 · Local renderer core — **DONE**
**Size:** L · **Spend:** $0 (CPU) · **Depends on:** T-001, T-004
**Decided:** **Node spawns FFmpeg** via `child_process` with an **argv array and no shell** (paths contain spaces). No Python renderer: the backend `main.py` builds a `modal.App(...)` at import time and its render path lives in a Modal class, and the local venv has no `torch`/`whisperx`/`ffmpegcv` — reusing it would fight decision 1. Safeguards: `windowsHide: true`, progress from `-progress pipe:1` (never stderr scraping), an explicit timeout, and `taskkill /pid <pid> /T /F` on abort so no orphan encoder holds the temp file open.
**Files:** `src/lib/pipeline/render-plan.ts` (pure argv builder), `src/server/ffmpeg-run.ts` (spawn, progress, timeout, kill tree, capture), `src/server/render.ts` (slot, preflight, orchestration), `tests/pipeline/render-plan.test.ts`, `tests/server/ffmpeg-run.test.ts`, `tests/server/render.test.ts`, `tests/server/render-fixture.test.ts`, `tests/support/fake-process.ts`
**Acceptance:** 1080×1920, H.264 High, yuv420p, AAC 128 kbps, `+faststart`; duration ≤45 s and within ±0.2 s of the approved interval; crop/pad policy documented and deterministic; one render at a time; refuses when FFmpeg is missing or disk is short; progress is observable.
**Tests:** fixture render → exact dimensions, duration tolerance, audio+video streams present; second concurrent request is rejected; disk-short request never spawns ffmpeg.
**Result:** `planRender` returns an argv array — no shell — with `-ss` before `-i`, `-t` pinning the length, `scale=…:force_original_aspect_ratio=increase,crop=…` (scale to cover, centre-crop; no padding, no stretching). Over 45 s, odd dimensions and inverted intervals are refused before spawn. `runFfmpeg` parses `out_time` from `-progress pipe:1`, keeps a 16 KiB stderr tail for error messages, and kills the whole tree at the deadline (`taskkill /T /F` on Windows). `renderClip` acquires a process-local `RenderSlot` (a second call gets `RenderBusyError`), resolves both tools, runs `preflightDisk({stage:"render"})` (160 MiB working set + 256 MiB margin; a short disk is `RenderDiskError` and never spawns), then encodes, probes and verifies. One real fixture render is in the suite: 3 s lavfi source (synthesised locally, nothing downloaded) → 1080×1920, h264/aac, duration within 0.2 s, progress observed. Every other test uses a scripted process.

### T-008 · Burned captions: ASS, ≤5 words, Anton — **PARTIAL (font blocked on O-03)**
**Size:** M · **Spend:** none · **Depends on:** T-007, O-03
**Acceptance:** every ASS event has ≤5 words; max 2 lines; word timings come from the persisted transcript, not re-ASR; safe margins respected for 9:16; no caption crosses a clip boundary; a missing font fails loudly — never a silent fallback face.
**Tests:** generated ASS fixture → assert max words per event, line count, monotonic timings; missing-font case exits non-zero with a clear message.
**Result:** `ass.ts` builds the document: ≤5 words enforced by throwing (a sixth word is a bug upstream, not something to squeeze), ≤2 lines by balanced wrapping at 20 characters (a caption that cannot fit raises), clip-relative timings, centisecond `H:MM:SS.cc`, braces escaped, events outside the clip dropped, boundary-crossing events clamped, and anything under 120 ms dropped rather than flashed. `buildAssFromWords` reuses `splitCaptionChunks`, so the review screen and the burn cannot disagree about text. `fonts.ts` resolves `Anton-Regular.ttf` (or `.otf`) from `CAPTION_FONT_DIR` or `assets/fonts`, case-insensitively, and raises `FontMissingError` naming the file, directory and licence; `CAPTION_FONT_DIR` set without the file is a configuration error, not a reason to search elsewhere. **What remains:** the actual burn test. Anton is not installed (O-03), so `renderClip` correctly refuses any request carrying captions. The moment the font lands, the existing path burns it; the only unwritten test is "burned output contains Anton", which needs the real face.

### T-009 · `ffprobe` verification before completion — **DONE**
**Size:** S · **Spend:** none · **Depends on:** T-007
**Files:** `src/server/ffprobe.ts`, `src/server/render-job-store.ts`, `tests/server/ffprobe.test.ts`, `tests/server/render-job-store.test.ts`
**Acceptance:** before a `RenderJob` becomes `DONE`, `ffprobe` confirms container, duration (±0.2 s), width/height, and that both audio and video streams exist. A mismatch marks `RENDER_FAILED` with the probe output attached. The same check verifies a downloaded segment's real timestamps before a chunk is called complete.
**Tests:** truncated file → fail; audio-only file → fail; correct file → pass.
**Result:** `parseProbeJson` handles string durations, missing streams and truncated files; `verifyRenderOutput` checks video, audio, 1080×1920, mp4 and 0.2 s, reporting every defect with the probe embedded in `RenderVerificationError`. `renderClip` probes the file it just wrote and throws before returning, so an unverified file never leaves the renderer. `render-job-store` makes `DONE` reachable only through `complete`, which re-checks the proof (non-empty key, positive duration, integer dimensions) and is a compare-and-set on `status = RENDERING`. A mismatch is recorded through `fail`, which truncates the message at 4,000 characters. `verifyDownloadedSegment` reuses `assertSegmentProof` with the 2 s chunk tolerance for the ASR path. Note: `RenderStatus` has no `RENDER_FAILED` member; the terminal failure state is `FAILED`, which is what the store writes.

### T-010 · Upload rendered clip, then clean up — **DONE**
**Size:** S · **Spend:** none · **Depends on:** T-009
**Files:** `src/server/render-upload.ts`, `src/server/artifact-adapters.ts`, `tests/server/render-upload.test.ts`
**Acceptance:** upload to B2 with the existing S3 client (path-style + CRC32 workaround intact); verify size/ETag; write the `Artifact` row; only then delete the temp directory. Upload failure keeps the file and retries without re-rendering.
**Result:** `uploadRenderedClip` hashes the file once (MD5 for the ETag, SHA-256 for the `Artifact` row), refuses an empty file, PUTs through the shared `s3Client`, then HEADs the object and requires both the byte count and a single-part MD5 ETag to match. A multipart ETag (`<hex>-2`) is explicitly not treated as an MD5, so it fails verification rather than passing by accident. The `Artifact` row is written next; `cleanupRenderDir(…, { uploadVerified: true })` runs last, so a missing object or a database failure leaves the clip and its `FAILED.txt` evidence on disk for a retry that re-uploads. The ordering logic imports neither S3 nor Prisma — the adapters live in `artifact-adapters.ts` — which keeps `~/env` out of the test loader.

---

## 3. M3 — Ingestion adapters

*Decision 1's boundaries: public sources only, no DRM, no private/subscriber-only, no auth circumvention.*

### T-011 · Adapter registry and probe contract — **DONE**
**Size:** M · **Spend:** none · **Depends on:** T-005
**Acceptance:** `{base,registry,fixture}` with one interface; adding a provider requires no change outside the adapter directory; probe returns kind, duration, title, providerId or a typed rejection (`LIVE`, `PRIVATE`, `DRM`, `UNKNOWN`); fixture adapter works offline.
**Tests:** registry resolves each kind; unknown kind rejected; fixture probe is deterministic.
**Files:** `src/lib/sources/{types,base,registry,upload,youtube,twitch,fixture,url,index}.ts`, `tests/sources/registry.test.ts`, `tests/sources/url.test.ts`
**Result:** One `SourceAdapter` interface (`kind`, declared `capabilities`, `probe`, pure `planRange`) and one registry. The registry refuses a duplicate kind at construction, refuses an unregistered kind by name, and gates `probe`/`planRange` on declared capabilities before calling the adapter — a missing feature is a typed `UnsupportedCapabilityError`, never a late crash. Probe output is re-parsed with `SourceMetaSchema`, the kind is checked, and availability is applied by the registry (`LIVE` → `DRM` → `PRIVATE` → `AUTH_REQUIRED`). Plans are data (`ranged-http` | `yt-dlp-sections`) and are rejected if they move the requested range, exceed the duration, or carry an empty locator. Range requests are refused when inverted, negative or past the end; a fetched segment must be within ±2 s (`RANGE_TOLERANCE_SEC`). The upload adapter declares `probe: false` and plans `sources/<sourceId>/original`; YouTube and Twitch are registered but refuse with O-05/T-013 named; the fixture adapter is deterministic and can be constructed unavailable so the rejection path is testable offline. URL parsing canonicalises YouTube watch/shorts/live/youtu.be and Twitch `/videos/<id>` links, and refuses playlists, clips, live channels and wrong hosts with typed codes. 22 tests.

### T-012 · YouTube adapter — **DONE (real probe + range fetch verified; ingestion activation gated)**
**Size:** M · **Spend:** $0 (bandwidth) · **Depends on:** T-011
**Acceptance:** probe via `yt-dlp -J`; segment fetch via `--download-sections "*start-end"`; rejects live/private/members-only/DRM instead of trying workarounds; audio extracted to mono 16 kHz; the fetched range's duration is verified within ±2 s; nothing but audio/transcript persists.
**Tests:** local HTTP fixture server returns a video → duration within tolerance; simulated 403 → typed failure, no retry loop.
**Files:** `src/lib/sources/ytdlp.ts`, `src/lib/sources/youtube.ts`, `src/lib/sources/types.ts` (`sourceUrl`, `fetchRange`), `src/lib/sources/registry.ts`, `src/lib/sources/base.ts`, `src/lib/sources/index.ts`, `tests/sources/ytdlp.test.ts`, `tests/sources/fetch.test.ts`, `tests/sources/adapters.test.ts`
**Result:** Probe, plan and real fetch are complete. `-J` JSON is normalised field by field (wrong types are dropped, never coerced) and mapped to `SourceMeta`; live, private, auth-required and DRM are reported as flags, and the registry — not the adapter — refuses them, so the same codes apply to a probe result and to yt-dlp's own failure text (`LIVE`, `DRM`, `PRIVATE`, `AUTH_REQUIRED`, `UNKNOWN`; an unexplained network error stays an error and is not disguised as a rejection). `planRange` is pure `yt-dlp-sections` data. `createSpawnYtDlpFetcher` runs one ranged download with `--download-sections`, `-f bestaudio/best`, mono 16 kHz extraction and forced keyframes, passes the exact `tools/ffmpeg` directory through `--ffmpeg-location`, and enforces a timeout, a 512 MiB output cap, the 1 GiB operating reserve and the existing render disk budget. It deletes the output and yt-dlp partial siblings on any failure/timeout, then measures the file with ffprobe and requires mono, 16 kHz and a duration within ±2 s before returning. Typed errors cover missing FFmpeg (`FfmpegMissingError`), oversized output, disk shortfall, process failure, bad audio format and bad duration. Real verification (2026-11-30): public video `jNQXAC9IVRw` ("Me at the zoo", 19 s) probed at 19 s, then ranges 0–5, 2–9 and 14–19 fetched as `pcm_s16le`, 1 channel, 16 000 Hz with measured durations 5.000, 7.000 and 4.999 s. The default registry still declares YouTube `probe:false, range:false`; enabling URL ingestion is a separate, explicit approval step.

### T-013 · Twitch VOD adapter + chat replay — **PARTIAL (media probe/fetch verified; chat port tested, real chat needs an operator Client-ID)**
**Size:** M · **Spend:** $0 · **Depends on:** T-011
**Acceptance:** VOD probe and range fetch as above; chat replay parsed into per-chunk message density; chat failure returns `None` and the pipeline continues (chat is a signal, never a dependency).
**Files:** `src/lib/sources/twitch.ts`, `src/lib/sources/twitch-chat.ts`, `src/lib/sources/ytdlp.ts`, `tests/sources/adapters.test.ts`, `tests/sources/fetch.test.ts`, `tests/sources/twitch-chat.test.ts`
**Result:** Twitch VODs use the same yt-dlp boundary as YouTube: the probe maps a VOD's metadata, a live or unfinished stream is refused as `LIVE`, `planRange` returns a `yt-dlp-sections` plan, and `fetchRange` uses the same verified mono 16 kHz path. Real verification (2026-11-30): public VOD `2929918154` (2915 s) probed at 2915 s, then ranges 60–66 and 120–125 fetched as `pcm_s16le`, 1 channel, 16 000 Hz with measured durations 6.000 and 5.000 s. Chat is a separate, optional port: `createTwitchGqlChatFetcher` paginates the public GraphQL comments query with an injected Client-ID, normalises `contentOffsetSeconds` into the existing `{ comments: [...] }` shape, caps pages/comments/time, and returns `null` on any transport, auth or shape failure. The adapter claims `chatReplay` only when that port is injected, maps offsets through `countChatByWindow` into half-open windows, and returns `null` when the replay is unavailable; media ingestion never depends on it. Mocked tests cover pagination, malformed/unavailable payloads, window boundaries, throwing fetchers, invalid windows, HTTP 429 without a retry loop, request timeout/abort, a missing pagination cursor, the `maxPages` bound and non-JSON bodies (16 tests). Supplying the Client-ID through the ignored `ai-podcast-clipper-frontend/.env.local`, and the redaction rules for the one live check, are documented in `docs/TWITCH-CHAT-VERIFICATION.md`. **What remains:** a real chat-replay run needs an operator-provided Twitch GraphQL Client-ID; no client ID was supplied, so only the media half was verified against the live service. The default registry still declares Twitch `probe:false, range:false, chatReplay:false`.

### T-014 · Upload path + source creation UI — **DONE (intake)**
**Size:** M · **Spend:** none · **Depends on:** T-011
**Acceptance:** uploads already in B2 are read by **ranged GET** for the approved segment; the UI requires an explicit rights confirmation before a source becomes `READY`; a private/unlisted URL cannot be submitted as public.
**Files:** `src/lib/sources/upload-intake.ts`, `src/lib/sources/intake-machine.ts`, `src/actions/sources.ts`, `src/components/source-intake.tsx`, `src/components/dashboard-client.tsx`, `src/app/dashboard/page.tsx`, `tests/sources/upload-intake.test.ts`, `tests/sources/intake-machine.test.ts`
**Result:** Uploads validate in both browser and backend (MP4/MOV/MP3/M4A/WAV, 500 MiB inclusive; empty, oversize, unknown and missing-rights refused). `beginSourceUpload` creates a `CREATED` source and presigns exactly one PUT to the deterministic `sources/<id>/original` key; the browser transfers with XHR progress. `confirmSourceUpload` HEADs the object, requires a non-empty object with the exact recorded byte count, then writes the `source-original` `Artifact` and flips the source to `READY` in one transaction — retries do not duplicate the artifact. The intake reducer makes `ready` reachable only through `CONFIRMED` from `confirming`; a finished PUT, a late progress event or a confirmation in any other state cannot produce completion. Failures carry the step that failed, so a failed verification retries the HEAD without re-uploading. The dashboard lists `Source` rows and keeps legacy uploads separate. URL ingestion stays visibly disabled with the O-05/T-013 explanation. No object was uploaded to B2 and no storage configuration changed. 35 tests; 417 total.
**Scope note:** this ticket covers upload, verification and source creation. Reading the stored object in approved segments is the scan path's job (T-015/T-020) and is not claimed here.

---

## 4. M4 — Chunked ASR on Modal

*Decision 2. The only milestone that spends credits. Every dispatch passes T-019 first.*

### T-015 · Split the Modal app: `transcribe_chunk` — **PARTIAL (phase 1 deployed; readiness withheld; not dispatched)**
**Size:** L · **Spend:** bounded, ≤$0.10 for the measurement run · **Depends on:** T-005
**Why:** the current app has `timeout=900`, `retries=0`, `fastapi_endpoint`, and `download_file()` pulling the whole video.
**Acceptance:** new entry point transcribes **one 10-minute chunk**; input is a range/section, not a whole file; no `fastapi_endpoint` held open; one section per container call (up to 12 chunks) so model load is amortised; the existing `main.py` stays untouched until cutover; timeout and retries match chunk size, not "900 s or bust".
**Tests:** 60 s fixture through the real path; assert no `download_file` of a whole object; assert call count for a 4-chunk section.
**Result:** The chunk lifecycle is complete but the GPU work is not. `ai-podcast-clipper-backend/chunk_worker.py` is a separate service (no change to `main.py`) exposing `/v1/health`, `/v1/scan`, `/v1/runs/:id`, `/v1/runs/by-chunk/:chunkId` and `/v1/runs/:id/cancel`, with validated `ScanChunkRequest` input (source locator, `MAX_CHUNK_SEC`, SSRF URL allowlist), durable run identity (`run_id_for` keyed by chunk + idempotency key), a `MemoryRunStore`/`ModalDictRunStore` split, submit-before-spawn ordering, cooperative cancellation, a measured-usage refusal path and a transcript-hash function matching the Node golden fixture. Ranged media read, transcription, scene/loudness extraction and artifact upload are now real implementations in `worker_pipeline.py`, injected through those interfaces. `SourceMediaReader` presigns a short-lived `GetObject` URL and uses ffmpeg input seeking (`-ss` before `-i`), never `download_file`; the URL path is implemented but gated behind `WORKER_ALLOW_URL_SOURCES=1`. `WhisperXTranscriber` loads the pinned model once per container and extracts aligned words with a segment fallback. `ChunkObservationExtractor` emits global-second scene cuts (PySceneDetect threshold pinned at 27.0, `min_scene_len=15`, deduped) and 0.5 s RMS loudness; a scene failure degrades to empty cuts rather than failing a paid transcript. `S3ArtifactUploader` verifies every write with `head_object` `ContentLength` and supports best-effort `delete`; a failed, cancelled or invalid run removes its partial objects. `modal_chunk_worker.py` is a **separate** Modal app (`ai-podcast-clipper-chunk-worker`) with a CPU web ASGI app, a GPU `@app.cls` whose `@modal.enter` loads the model once, `retries=0`, a chunk-sized timeout and a volume-backed HF cache; it reuses `execute_run` instead of duplicating lifecycle logic and never imports `main.py`. `WorkerDeps.dispatch` lets the web container spawn the GPU method; the same key still adopts an existing run and never re-spawns on restart. `build_health` now reports `ready`, `pipeline` (`media/asr/observations/upload`) and `pipelineSource` (`measured` on the GPU container, `declared` on the web container only after the `WORKER_PIPELINE_READY=1` operator attestation). **Phase 1 is now deployed** (app `ap-FxviDv87pkte8qtJ1LZITB`, image `im-DBWSHUXoi7jSUugim1BOFq`, build `33bddef`) with `WORKER_PIPELINE_READY` unset; `/v1/health` reports `ready: false` with all stages false, and a worker with no token fails closed with `503`. No GPU function invocation, model download, GPU task or dispatch has happened; Python is now **107 tests**. The first-run checklist is `docs/FIRST-60S-RUN.md`, including the deployment attestation it must not skip. **What remains:** complete that attestation (including the separately approved GPU/S3 smoke test), redeploy with `WORKER_PIPELINE_READY=1`, and run the single approved 60 s chunk under O-01/O-06.

### T-016 · `spawn()` + poll gateway client — **DONE (HTTP dispatch + poll)**
**Size:** M · **Spend:** none (contract only) · **Depends on:** T-015
**Acceptance:** `gateway.ts` dispatches via `spawn`, returns a call id, polls status, maps failures to `GatewayRejectedError`/`GatewayUnavailableError`; never blocks a request; a container death is a failed call, not a lost chunk.
**Decided:** the local Next/Inngest process cannot `spawn()` a Modal container — Modal is reached over its HTTPS endpoint. The ticket's shape is kept, not its transport: `POST /v1/scan` returns a `runId` immediately, `GET /v1/runs/:id` is the poll, and `scan-run.ts` needed no change because it already consumed the `WorkerGateway` port.
**Files:** `src/server/http-gateway.ts`, `tests/server/http-gateway.test.ts`, `src/server/gateway-factory.ts`
**Result:** `HttpWorkerGateway` gives every call a 10 s `AbortSignal.timeout`, so no request can outlive a chunk. Dispatch validates the request and the `<chunkId>:<attempt>` idempotency key before the network, sends it as `Idempotency-Key`, and parses the handle through `RunHandleSchema` (defaults applied, never trusted as raw JSON). Failure mapping is deliberate: 4xx except 429 is `GatewayRejectedError` with the worker's own `error`/`detail`; 429, 5xx, timeout, refused connection, malformed JSON and an empty body are all `GatewayUnavailableError`, because "not now" and "no" need different handling. A container that has died therefore surfaces as an unavailable poll, and the workflow's existing requeue owns the retry — the chunk is not lost. Empty run ids are refused locally, `render` refuses with 501 (rendering is local, T-007) without touching the network, and the factory now has three explicit modes: `disabled` refuses, `fake` is offline development, `http` requires `WORKER_URL` and wraps the client in T-017's readiness gate. There is no implicit fallback. Tests run against a real loopback `node:http` server and cover the header/body, 409, 429/503, malformed and empty bodies, schema-invalid handles, timeout, refused connection, path encoding, 204 cancel, health identity, render refusal and constructor validation.

### T-017 · `/v1/health` and pre-dispatch readiness — **DONE**
**Size:** S · **Spend:** none · **Depends on:** T-016
**Acceptance:** health returns build id, model id, and whether the volume cache is warm; dispatch refuses if health fails; health never triggers a paid action.
**Files:** `src/server/readiness.ts`, `tests/server/readiness.test.ts`, `src/lib/contracts.ts` (`HealthSchema`)
**Result:** `HealthSchema` gains optional `buildId`, `modelId` and `volumeWarm` (optional at the schema level so the pre-existing fake still parses). `assessReadiness` requires `ffmpeg`, `ffprobe` and remote ASR, requires **identity by default** so a stale container cannot serve last week's model, enforces the remote analysis budget (`preflightDisk({stage:"analysis", scope:"remote"})`, 900 MiB + 256 MiB) against the worker's own reported free space, and treats a cold volume as a refusal only when `requireVolumeWarm` is set — cold is slow, not broken. `withReadiness` wraps `scanChunk` and nothing else: a poll or cancel must keep working even when the worker has gone unready, otherwise cleanup would depend on the thing being cleaned up. A refusal is `WorkerNotReadyError extends GatewayUnavailableError`, so the workflow's retry/requeue path handles it like any other "not now". Health is a read-only GET; nothing in this path can start a container or spend money. **Pipeline readiness is now part of the gate:** `HealthSchema` gained optional `ready`, `pipeline` (`media`/`asr`/`observations`/`upload`) and `pipelineSource`; `assessReadiness` requires `ready: true` **and** every stage true by default (`requirePipeline: true`), naming each unready stage. A missing `ready` or `pipeline` is a refusal, never an assumed pass, so a service that answers but cannot fetch, transcribe, observe or upload cannot be dispatched. The fake gateway now reports `ready: false` with all stages false instead of implying a pipeline. The live worker must actually serve these fields; until T-015 deploys and the §1.1 attestation is complete, `WORKER_GATEWAY=http` will correctly refuse every dispatch rather than guess.

### T-018 · Persist transcripts once, reuse forever — **DONE (rules + persistence contract)**
**Size:** M · **Spend:** none · **Depends on:** T-016
**Acceptance:** transcript + word timings + intermediate evidence persisted per chunk; a second pass or a retry after a later failure performs **zero** ASR calls (assert call count); global timestamps are offset correctly across overlaps.
**Files:** `src/lib/pipeline/transcript.ts`, `tests/pipeline/transcript.test.ts`; persistence already in `src/server/chunk-store.ts`
**Result:** `ChunkTranscriptSchema` refuses an inverted window or a word that ends before it starts. `toGlobalWords` converts clip-relative words to source time, rounds to milliseconds and sorts; `clipWords` keeps only wholly-contained words; `transcriptHash` is a canonical SHA-256 over chunk id, window, model and words, so identical content hashes identically and a different model is visibly different. `mergeOverlapWords` resolves the 30 s overlap deterministically — the earlier chunk wins inside a 50 ms bucket — so the result depends on chunk order, not on arrival order. `canReuseTranscript` demands `COMPLETED`, a transcript key and hash, a positive word count and a verification timestamp; a `FAILED` chunk with an old transcript is retried, because the failure may have been the transcript. `ensureTranscripts` returns explicit `reused`/`dispatched`/`skipped` lists, and the tests assert **zero dispatches** on a full second pass and zero for a chunk whose stored object is present. The write side already exists: `chunk-store.commitCompleted` stores `transcriptKey`, `transcriptHash`, `wordCount` and `verifiedAt` in the same conditional update that marks the chunk complete. Wiring `ensureTranscripts` into the second-pass workflow is T-026; this ticket owns the rules and the call-count assertion.

### T-019 · $24 Modal ledger and dispatch gate — **PARTIAL (O-01)**
**Size:** L · **Spend:** none to build · **Depends on:** T-016
**Acceptance:**
- Month-to-date spend is the sum of **measured GPU seconds × the rate actually used**, never the estimate.
- The fit check includes estimated cold starts and retries: dispatch is refused unless `estimate ≤ 24 − month_to_date`.
- Hard refuse at the threshold. The UI cannot click past it; only an explicit config edit changes the cap.
- A separate "Modal dashboard checked" confirmation is required per dispatch and stored as an approval row.
- Ledger carries the period key and resets only on the verified renewal anchor (`modalCreditPeriodStart`). Unverified anchor → pause, do not guess a calendar month.
- `cost.ts` gains the T4/other rate rows and a measured-seconds path; `quota.ts` keeps its pause-never-fallback behaviour.
**Tests:** estimate exactly equal to remaining (pass), 1 cent over (refuse); confirmed dashboard + insufficient budget (still refuse); missing confirmation (refuse); anchor unset at boundary (pause, no reset); measured 300 s at L40S adds $0.1626 exactly.
**Files:** `src/lib/pipeline/modal-ledger.ts`, `src/server/modal-gate.ts`, `src/server/modal-store.ts`, `src/lib/pipeline/cost.ts`, `tests/pipeline/modal-ledger.test.ts`, `tests/server/modal-gate.test.ts`, `tests/server/modal-store.test.ts`, `tests/pipeline/cost.test.ts`, `src/env.js`
**Result:** The rate table moved into `cost.ts` — one price list, not two: `L40S = 0.000542`, `T4 = 0.000164` USD/GPU-second, plus `measuredCostUsd` and `roundUsd4`, re-exported by `modal-ledger.ts`. `modal-ledger.ts` is pure: the hard ceiling is 24, `resolveCapUsd` accepts a lower value and throws on anything above 24 (never clamps), `estimateDispatchCost` prices cold start and retries explicitly, and `resolveCreditPeriod` returns the most recent monthly anniversary of the configured anchor or refuses with `anchor-unset` / `anchor-invalid` / `anchor-in-future`. `evaluateModalDispatch` checks in order: period, cap validity, ledger validity, estimate validity, dashboard confirmation, approval coverage, then the wall (`estimate ≤ cap − month-to-date`; equality passes, a cent over refuses). `modal-gate.ts` supplies the facts: it reads month-to-date only when the period resolves, finds the oldest **unconsumed** `MODAL_SECTION` approval for that source/section, and refuses **without consuming** when any check fails — a refusal must not burn the confirmation. Consumption is a compare-and-set on `consumedAt IS NULL`; a test races two authorizations for one approval and gets exactly one winner. `recordMeasured` prices measured GPU seconds and returns the exact $0.1626 for 300 s on L40S. `modal-store.ts` upserts `QuotaLedger` with `increment` (so concurrent measurements add, not overwrite), converts `Decimal(10,4)` at the boundary, and scopes the confirmation query to approved, unconsumed rows. Known limit, documented in the module: the cap check is not a reservation — two dispatches can both read the same month-to-date before either measures anything; the per-dispatch one-shot approval is the guard, and the $24 wall is enforced between periods. **What remains:** O-01's verified period start. Until it is set the gate pauses at the boundary by design; that is the correct behaviour, not a bug. The review UI's disabled button lands with T-024. No dispatch was made and no credit was spent.
**Phase 0 wiring:** `runScanWorkflow` now calls the gate in the required order — preflight → claim → request → **authorize** → dispatch — and the gate's `approvalId` overrides the event's. After a `done` result it calls `recordMeasured` **before** `commitCompleted`; a zero `gpuSeconds` or a ledger failure fails the chunk rather than understating spend. Authorization refusals and safe pre-dispatch failures `release` the claim, so no attempt or approval is consumed. The cap and period logic are unchanged; only the call site is now real. Still blocked on O-01 for any live dispatch.

### T-020 · Measure realtime factor, then decide
**Size:** S · **Spend:** one bounded run, ≤$0.10 · **Depends on:** T-019
**Acceptance:** measured RTF recorded per model/GPU; **≥40×** → proceed; **<25×** → stop and report that the $0.10/source-hour target is not met; between 25× and 40× → report and ask, do not silently accept. No conclusion from a benchmark is treated as a guarantee.
**Phase 0 note:** the measurement contract is in place and enforced end to end. `ScanResult` now requires `gpuSeconds`, `computeSeconds`, `realtimeFactor`, `audioDurationSec`, `modelId` and `gpu`; the workflow refuses to commit a `done` run that reports zero GPU seconds and records measured spend before completion. What is missing is the run itself: producing a real RTF needs O-06 (a per-dispatch GPU approval) and a worker that actually measures. No benchmark has been run.

---

## 5. M5 — Signals, discovery, ranking

### T-021 · Scene and loudness signals — **PARTIAL (worker extraction implemented offline; remote run awaits O-06)**
**Size:** M · **Spend:** none · **Depends on:** T-018
**Acceptance:** per-chunk scene boundaries and audio energy computed remotely; stored as evidence, not as candidates; deterministic on the same input.
**Files:** `src/lib/contracts.ts` (`ChunkObservationsSchema`), `src/lib/pipeline/signals.ts`, `tests/pipeline/signals.test.ts`
**Result:** The interpretation half is complete and testable without a GPU. `ChunkObservationsSchema` is raw evidence only — global-second scene cuts, RMS samples and optional chat buckets, with a hard 0 dBFS ceiling — and deliberately contains no candidate. `summariseChunkObservations` refuses an inverted window or any timestamp more than ±2 s outside its chunk (the same `RANGE_TOLERANCE_SEC` every range uses), so a worker offset bug fails loudly instead of skewing rank. The summary is relative rather than absolute: loudness is the 95th percentile mapped from a −60 dBFS floor (one door slam cannot lift a chunk; the peak is still kept for `Chunk.rmsPeak`), scene cuts become a rate per minute saturating at 12/min, chat becomes messages per minute saturating at 60/min. Duplicate cuts at the same instant count once, and reversing the input produces an identical summary. The worker side is now implemented offline in `worker_pipeline.py`: `detect_scene_cuts` pins PySceneDetect `ContentDetector(threshold=27.0, min_scene_len=15)`, offsets cuts to global seconds and dedupes to 3 decimals; `compute_loudness` reads the worker's own mono/16 kHz/pcm_s16le WAV in 0.5 s RMS windows, clamps dBFS to `[-60, 0]` and timestamps each window by its midpoint; `ChunkObservationExtractor` omits scene cuts (rather than failing) when no video stream exists, so an audio-only source still yields a valid loudness object. `chunk_worker.validate_observations` enforces the same `ChunkObservationsSchema` shape, ±2 s window, `rmsDbfs <= 0` and integer chat counts before upload; any timestamp outside the chunk fails the run. The `rmsPeak` artifact is the normalised 0..1 peak (`(dbfs + 60) / 60`), not the negative dBFS value Node ranks with. **What remains:** the remote measurement itself is a Modal dispatch (O-06); no run has produced a real `observationsKey` yet.

### T-022 · Gemini discovery with quota pause — **PARTIAL (offline client; live call awaits operator key + store/UI)**
**Size:** L · **Spend:** free tier only · **Depends on:** T-021
**Acceptance:** ≤3 candidates per chunk, ≤40 per source enforced in the DB; malformed model JSON fails the chunk with no partial insert; quota exhaustion → `PAUSED_QUOTA` + banner explaining what is blocked and when it resets; **no paid model is ever substituted** (assert no network call after exhaustion); data-use disclosure shown before the first call.
**Files:** `src/lib/pipeline/discovery.ts`, `tests/pipeline/discovery.test.ts`
**Result:** One model, one contract, no fallback. `GEMINI_FREE_MODEL = "gemini-2.5-flash"` is a single constant, the key travels in `x-goog-api-key` (never the URL), and `responseMimeType: application/json` is requested but not trusted: `parseDiscoveryText` accepts fenced JSON, rejects the whole chunk on any schema issue or any candidate outside the chunk (±2 s), and applies the hard per-chunk cap of 3 by confidence while returning the valid overflow as `dropped` for the audit trail. A `429` **or** a `RESOURCE_EXHAUSTED` body latches the client (`exhausted`, `retry-after` header or `retryDelay` body); every later `discover` throws `QuotaExhaustedError` **without calling `fetch`**, and a test asserts the call count stays at one. A 5xx deliberately does not latch (a later chunk may still succeed) and a 404 is reported rather than routed to another model. `assertGeminiConsent` makes the data-use notice a gate, and `assertSourceCap`/`remainingSourceCapacity` express the 40-per-source limit for the transactional store. Network access is injected, so all of this is tested offline. **Blocked:** the live call needs an operator API key, the consent UI, and a transactional DB store that inserts and re-checks the source cap in one transaction (deferred to the review/store batch); nothing here spends credit.

### T-023 · Dedupe, rank, and cap to 3–8 — **DONE**
**Size:** M · **Spend:** none · **Depends on:** T-022
**Acceptance:** overlap >50% merges keeping the higher score; ranking is deterministic (stable tie-break), diversity-aware, and respects the 3–8 target after validation; 7 h layout yields 4 sections and 42 chunks.
**Files:** `src/lib/pipeline/selection.ts`, `tests/pipeline/selection.test.ts`
**Result:** `selectCandidates` is the one place the stages run in order, and the only place that owns the product contract around them: chunk-range check → `validateCandidate` (snapped to word edges) → per-chunk cap of 3 with an explicit score/start/id tie-break → cross-chunk `dedupeCandidates(…, 0.5)` keeping the higher score → `rankAndSelect` limited to a target clamped into 3–8. Pure (no DB, network, clock or randomness), so reversing the input produces byte-identical ranks and scores; a test asserts it. Rejections carry typed `ValidationIssue`s rather than disappearing, capped ids stay visible, and merge records report `{id, intoId, overlap}`. A brief feeds `briefMatchScore` for tie-breaking without touching measured evidence. Empty input is an empty selection, not an error. The 7 h layout test pins 4 sections and 42 chunks. **What remains:** persisting `rank`, `scores` and `mergedIntoId` and surfacing the selection is T-024/T-025, which need the review UI rather than more ranking logic.

---

## 6. M6 — Review

### T-024 · Source detail and section progress — **DONE**
**Size:** M · **Spend:** none · **Depends on:** T-023
**Acceptance:** sections 1–2 h are visible with per-section and per-chunk state; a paused/quota state explains itself; no fake progress.
**Files:** `src/server/candidate-store.ts` (`listReview`), `src/app/dashboard/sources/[id]/page.tsx`, `src/components/source-review.tsx`, `src/components/dashboard-client.tsx`, `tests/server/candidate-store.test.ts`
**Result:** The detail page shows what the database knows and nothing more. Sections list their real chunk counts (`completed / total`, `failed`), every chunk shows its stored status, attempts and last error, and every candidate shows its rank, effective bounds, score, status and stored evidence. `sectionState` is derived: any failed chunk is `attention`, all-complete with candidates is `review`, all-complete without is `complete-empty`, partial is `scanning`, none is `pending`. There is no percentage bar and no optimistic completion. A quota pause is a dedicated banner explaining that completed chunks are kept and no paid model is substituted; `PAUSED_APPROVAL` and `FAILED` get their own explanations. Source ownership is enforced in the query, so another user's source is a 404. Section rows themselves are created by the scan path (T-015/T-020); until then the page says so instead of inventing sections.

### T-025 · Review and approval — **DONE (review + gate; render button delivered by T-027)**
**Size:** L · **Spend:** none · **Depends on:** T-024
**Acceptance:** approve / nudge / reject writes exact `Feedback` rows; approval is server-enforced — a render request without an `APPROVED` candidate is rejected before any ffmpeg spawn; an approval cannot be consumed twice; boundary nudges snap to word boundaries.
**Files:** `src/lib/pipeline/review.ts`, `src/server/candidate-store.ts` (`applyReview`, `claimForRender`), `src/server/transcript-words.ts`, `src/actions/review.ts`, `src/components/source-review.tsx`, `tests/pipeline/review.test.ts`, `tests/server/transcript-words.test.ts`
**Result:** `decideReview` is the single decision point and it is pure: approve is legal from `PROPOSED` (repeat is a no-op), reject is legal before render, and a nudge snaps both edges to stored word timings, re-validates the 20–45 s window and **resets approval** because the clip is no longer the one that was approved. A nudge without a transcript is refused rather than written unsnapped; `transcript-words.ts` reads the already-stored chunk transcript from B2 and never calls ASR. `applyReview` re-reads status and ownership inside a transaction, writes the exact `Feedback` row (`action`, `from*`, `to*`, `reason`) and updates the candidate. `assertRenderable` refuses anything not `APPROVED`, and `claimForRender` consumes approval with one conditional `updateMany` from `APPROVED` to `RENDERED`; a second claim returns `ALREADY_CONSUMED`, tested. T-027 replaced the placeholder `requestRender` gate with `src/actions/render.ts`, which runs preflight first and only then consumes the approval inside the same transaction that creates the durable `RenderJob`; a refusal leaves the candidate `APPROVED`.

### T-026 · Second pass without re-transcription — **DONE (planner, service, store, action and review UI; no live second pass was run)**
**Size:** M · **Spend:** free tier only · **Depends on:** T-025
**Acceptance:** re-ranking a source reuses persisted transcripts and evidence; ASR call count is zero on the second pass; new candidates respect the same caps.
**Files:** `src/lib/pipeline/second-pass.ts`, `src/server/second-pass-store.ts`, `src/server/second-pass-service.ts`, `src/actions/second-pass.ts`, `src/server/candidate-store.ts` (`rewriteChunkIds`), `src/components/source-review.tsx` (`SecondPassPanel`), `tests/pipeline/second-pass.test.ts`, `tests/server/second-pass-store.test.ts`, `tests/server/second-pass-service.test.ts`, `tests/server/candidate-store.test.ts`
**Result:** `second-pass.ts` is the pure planner. It rebuilds drafts from the stored `PROPOSED` rows — hook, title, description, category, signals and quoted evidence — and re-runs `selectCandidates` and `planCandidateWrites`, so the target (3–8), the per-chunk cap (≤3) and the source cap (≤40) are the same code paths a scan uses. It has **no dispatch port and no ASR import**, so the zero-ASR guarantee is structural; if any chunk that owns a proposal cannot prove a reusable transcript (`COMPLETED`, non-empty key/hash, `wordCount > 0`, `verifiedAt`), the whole pass refuses with `TRANSCRIPT_MISSING` rather than re-transcribing. Rows whose stored signals are missing or outside `[0,1]` are skipped and reported, never silently scored as zero. Approvals, rejections and rendered candidates are not drafts and are never re-ranked, but they still count against the source cap. The store loads only the source settings, chunk transcript proof and candidate evidence, scoped to the owner. The service refuses a source that is actively scanning/rendering (`SOURCE_BUSY`), a missing duration, an impossible configuration, and a missing transcript before any write; it then persists through the same transactional `saveSelection`, which now accepts `rewriteChunkIds` so a chunk that loses every proposal still has its stale `PROPOSED` rows cleared. The review page exposes "Re-rank from stored evidence", showing the counts and the zero-ASR result. It makes no Gemini call either; producing moments that were never stored still needs a discovery pass, which is out of this zero-cost ticket. 637 tests, typecheck and build clean.

---

## 7. M7 — Render at scale and retention

### T-027 · Sequential render queue with per-clip preflight — **PARTIAL (queue, preflight, resume and UI done; a real clip needs O-03, URL sources need O-05)**
**Size:** M · **Spend:** $0 · **Depends on:** T-010, T-025
**Acceptance:** approved clips render **one at a time** in a durable queue; each clip runs preflight before fetching its range; a disk-short clip pauses the queue with an explanation rather than starting; resume after restart re-enters at the first unfinished clip; peak local usage stays within the 160 MiB working set plus margin.
**Files:** `src/lib/pipeline/render-queue.ts`, `src/lib/pipeline/render-preflight.ts`, `src/lib/pipeline/caption-events.ts`, `src/server/render-queue-runner.ts`, `src/server/render-queue-store.ts`, `src/server/render-queue-service.ts`, `src/actions/render.ts`, `src/server/candidate-store.ts`, `src/components/source-review.tsx`, `tests/pipeline/render-queue.test.ts`, `tests/pipeline/render-preflight.test.ts`, `tests/pipeline/caption-events.test.ts`, `tests/server/render-queue-runner.test.ts`, `tests/server/render-queue-store.test.ts`, `tests/server/render-queue-service.test.ts`
**Result:** `render-queue.ts` is the pure planner: oldest `QUEUED` first with an id tie-break, `RENDERING` rows older than 15 minutes recovered, and a short disk returns `pause` **without claiming**. A recovered job stays runnable even though `begin` already incremented `attempts`: resuming a crashed render is the resume path, while a render that actually failed is moved to `FAILED` and needs a fresh approval. `render-queue-store.ts` makes enqueue one transaction — conditional `APPROVED → RENDERED` claim plus `RenderJob` create — so two requests produce one job, and `fail` moves both the job and the candidate to `FAILED`/`RENDER_FAILED` so a retry needs a fresh approval. `render-queue-runner.ts` runs recover → plan → claim → resolve → render → upload → complete, stops a drain at the first failure, and passes the probed facts to `complete`, which reuses `assertCompletionProof`. `render-queue-service.ts` runs preflight **before** enqueue (so a missing font, missing tool, short disk, URL source or absent source original refuses without consuming the approval), builds captions from the already-stored chunk transcript (`clipWords` + `splitCaptionChunks`, never ASR), presigns the stored `source-original` so FFmpeg seeks with `-ss` instead of downloading the whole video, and holds a process-wide exclusive lock so a second request gets `QUEUE_BUSY` rather than claiming a second job. The UI shows the newest job per candidate, offers `Render clip` only on `APPROVED`, exposes `Run queue` for resumed/queued work, and lets a `RENDER_FAILED` candidate be re-approved. Queue order comes from the cuid id (`queuedAtFromId`) because `RenderJob` has no `createdAt` column and this batch deliberately did not push a schema change at the shared database. **Blockers:** no clip can complete on this machine until the Anton font is approved (O-03, `assets/fonts` is empty), and URL-source clips additionally need the `yt-dlp` download approval (O-05). Nothing was rendered and no GPU or paid API was touched.

### T-028 · Retention sweep and the irreversibility warning — **DONE (planner, service, store, action and UI; no live sweep was run)**
**Size:** S · **Spend:** none · **Depends on:** T-027
**Acceptance:** retention deletes only artefacts the app created, per an explicit setting; the UI warns that for URL sources a deleted upstream VOD makes approved-but-unrendered candidates unrecoverable; the sweep never touches source rows or user files.
**Files:** `src/lib/pipeline/retention.ts`, `src/server/retention-store.ts`, `src/server/retention-service.ts`, `src/actions/retention.ts`, `src/server/artifact-adapters.ts` (`createS3ObjectRemover`), `src/components/source-review.tsx` (`RetentionPanel`, URL-source banner), `tests/pipeline/retention.test.ts`, `tests/server/retention-store.test.ts`, `tests/server/retention-service.test.ts`
**Result:** `retention.ts` is the pure planner. It removes only `source-original | chunk-segment | chunk-audio`, only under the app's own `sources/ | chunks/ | clips/` prefixes, only for a `DONE` or `REVIEW` source with zero unfinished candidates and zero live render jobs, and only older than the operator-chosen window (`maxAgeDays`, default `0`). `clip` and `transcript` are never eligible, and a key with an absolute path, backslash, `..`, empty segment or URL scheme is refused as `outside-namespace` even if its row claims a retained kind. The store scopes every read and delete to the owning `userId`; "unfinished" counts `PROPOSED | APPROVED | RENDER_FAILED` candidates **plus** `QUEUED | RENDERING` render jobs, because enqueue moves the candidate to `RENDERED` before the clip exists. The service requires `confirm: true` before any delete, removes the **object before the row** (DeleteObject is idempotent, so an interrupted sweep finishes on the next run), records per-item failures instead of aborting, and caps one sweep at 200 artefacts with the rest reported as `deferred`. The UI panel previews the exact plan (stored/removable bytes, per-key list, kept reasons and why), exposes the age window, requires a checkbox before deleting, and reports removed bytes plus any failures. A separate banner appears for `YOUTUBE`/`TWITCH` sources: the video is re-fetched at render time, so a deleted or private upstream makes approved-but-unrendered candidates unrecoverable. No sweep was executed against B2 in this batch; no source row, clip or transcript is ever deleted by this code.

### T-029 · B2 storage guard — **DONE (budget, guard, render-path enforcement and UI; no upload crossed the allowance)**
**Size:** S · **Spend:** none · **Depends on:** T-028
**Acceptance:** usage is reported before upload; crossing the 10 GB free allowance pauses with a clear message and a list of what can be pruned; no automatic deletion of anything the user might want.
**Files:** `src/lib/pipeline/storage-budget.ts`, `src/server/storage-usage.ts`, `src/server/storage-guard-service.ts`, `src/actions/render.ts`, `src/app/dashboard/sources/[id]/page.tsx`, `src/components/source-review.tsx` (`RetentionPanel` storage readout), `tests/pipeline/storage-budget.test.ts`, `tests/server/storage-usage.test.ts`, `tests/server/storage-guard-service.test.ts`
**Result:** `storage-budget.ts` is the pure verdict: `used + incoming` against the 10 GB (`10^9`-byte) B2 allowance, `ok` below 90%, `warn` from 90%, and `full` only when the upload would exceed the allowance; invalid byte counts throw rather than silently pass. `storage-usage.ts` sums the account's `Artifact.bytes` (BigInt-safe) and lists its sources. `storage-guard-service.ts` reuses the T-028 `planRetention` per source, so "prunable" means the same safe, idle-source, app-owned artefacts the retention panel offers — never clips, transcripts or source rows — and returns groups by kind plus per-source removable bytes. Enforcement is two-stage in `src/actions/render.ts`: `enqueueRender` refuses with `STORAGE_FULL` **before** an approval is consumed when the account is already over, and the upload port checks the real output file size before the PUT so an over-allowance clip is never written (the rendered file is kept for a retry after pruning). `runRenderQueue` refuses to claim a job when storage is already full. The source page passes the account report into the review UI, which shows used/allowance, the guard's message, and the top sources that could be pruned. Nothing is deleted automatically.

---

## 8. M8 — Evaluation

### T-030 · Eval harness on 8 sources
**Size:** L · **Spend:** bounded Modal + free tier · **Depends on:** T-027, O-02
**Acceptance:** 8 sources, each ≤2 h, run unattended through the real pipeline; per-source cost, duration, chunk failures and candidate quality recorded; top-3 vs baseline ≥70% wins on human labels; total spend reported against the $24 ledger.
**Phase 0 note:** the unattended run is not possible yet, but the machinery it depends on now exists: an idempotent producer (`produceSource`/`advanceSource`) creates sections and chunks without duplicates, resumes at the first unfinished chunk, emits **one** chunk event at a time with no duplicate events, and flips a source to `REVIEW` only after every chunk is terminal. The eval itself still needs O-02 (eight approved URLs) and O-06 (per-dispatch GPU approval).

### T-031 · One 7-hour stream
**Size:** M · **Spend:** bounded, ~$0.10–0.50 measured · **Depends on:** T-030 passing
**Acceptance:** 42 chunks / 4 sections complete with zero duplicate rows; interruption mid-run resumes without re-ASR; measured cost within the estimate; ledger after the run still under $24.

---

## 9. Experiments (never in the pipeline)

### T-032 · `experiments/whisper-compare.ipynb`
**Size:** S · **Spend:** $0 · **Depends on:** nothing
**Acceptance:** header states "experimental — not a worker"; input is a ≤60 s sample already in B2; compares 2–3 model settings and prints word timings plus RTF; no inbound server, no webhook, no polling loop, no Inngest reference; no app code imports it; no paid Colab tier; any model or dataset download asks first. Nothing from this notebook is referenced by production code except as a documented finding.

---

## 10. Operator tasks

| ID | Task | Blocks | Notes |
|---|---|---|---|
| O-01 | Set `modalCreditPeriodStart` from the Modal dashboard's actual renewal date | T-019 boundary behaviour | Until set, the ledger pauses at the boundary instead of resetting |
| O-02 | Approve the eight eval URLs (≤2 h each) | T-030 | `fixtures/sources.json` is all `null`, `approvedByOperator: false` |
| O-03 | Allow the Anton font download (~100 KB, OFL) | T-008 | Captions need it; the renderer must not substitute a default face |
| O-04 | Optional: free ~1 GB (TEMP / Disk Cleanup) | nothing | Cheap insurance; not required. Largest single operation is ~604 MiB. The app never does this itself |

---

## 11. Documentation debts

Known stale text, to fix in a single doc pass — **not** part of any ticket above:

- `IMPLEMENTATION_PLAN.md` §4 conclusion: "4 GB floor, 25 GB comfortable" describes local ASR. The adopted design's **total footprint** is ~1,628 MiB and its largest single operation needs ~604 MiB free, against a 1 GiB operating reserve. The earlier "~1.6 GB floor" conflated footprint with free space; corrected in `CLOUD_EXECUTION_OPTIONS.md` §6 and §10.
- §12 Phase 1 file list still names `app/media/render.py`, `app/main.py` `/v1/render`, and `scripts/install-tools.ps1`. Rendering is local (T-007) and tools are installed by T-001.
- §12 Phase 6 exit criterion "peak disk < 700 MB" assumed remote render; the local figure is 160 MiB working set + margin.
- §13 lists ffmpeg as "must install"; it is now a pinned portable build in the project.
- §12 Phase 3 names `modal_transcribe.py`; T-015 uses `transcribe_chunk`.
- Appendix A's 113-test count will move with M1/M2; keep it a dated snapshot rather than a live number.

---

## 12. The gate

Nothing above starts without an explicit yes. **T-000** (commit `9a1082a`) and **T-001** (gyan 9.1 FFmpeg pair) are approved and executed. Every later ticket — starting with T-002 — needs its own approval. No GPU job, no paid API call, no dependency install, no schema push, and no further code change happens before that.
