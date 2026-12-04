# First controlled run — one 60-second chunk

Status: **procedure only; first deployment complete, not ready.** The pipeline
app is deployed (2026-12-04, §1.2) with `WORKER_PIPELINE_READY` unset, so
`/v1/health` reports `ready: false`. No chunk has been dispatched. §1.1 remains
the attestation the second deploy needs. Every step that spends is gated.

Read with:

- `docs/WORKER-MILESTONE-PLAN.md` §6 (cost), §7 (retry/cancel), §10.2 (GPU tests)
- `TICKETS.md` — T-015, T-019, T-020
- `docs/TWITCH-CHAT-VERIFICATION.md` — unrelated chat gate

---

## 0. What this run proves (and what it does not)

Proves, on a real GPU:

1. the worker fetches **only** the requested range, not the whole object;
2. audio extraction, transcription, scene/loudness observation and artifact
   upload succeed end to end;
3. the returned `ScanResult` validates against `ScanResultSchema` — including
   `verified`, `audioBytes`, `sceneCount`, `rmsPeak`, `gpuSeconds`,
   `computeSeconds`, `realtimeFactor`, `modelId` and `gpu`;
4. the uploaded `ChunkObservations` object validates against
   `ChunkObservationsSchema` and its timestamps are global;
5. measured spend is recorded **before** the chunk completes;
6. a replay of the same key returns the same run and does not charge again.

Does **not** prove:

- throughput (`realtimeFactor` on 60 s is cold-start dominated — T-020 uses a
  10-minute chunk);
- section batching or warm-container reuse (Phase 3);
- URL ingestion (stays disabled);
- live Twitch chat (separate gate, `docs/TWITCH-CHAT-VERIFICATION.md`).

---

## 1. Preconditions — both are hard gates

| Gate | Required state |
|---|---|
| **O-01** | Verified Modal credit-period start, plan, included credit, renewal date and timezone. `MODAL_CREDIT_PERIOD_START` must be set to that verified value. If it is absent, the gate pauses and **no dispatch happens** — that is correct, not a bug. |
| **O-06** | An explicit approval for *this one dispatch*, plus a "Modal dashboard checked" confirmation row. One approval is consumed per dispatch. |

Also required:

- `MODAL_MONTHLY_CAP_USD` unchanged (must resolve to `24`; the code refuses
  anything above it and never clamps).
- A bearer token in `WORKER_AUTH_TOKEN` on the worker (the existing
  `ai-podcast-clipper-secret` may expose it as the legacy `AUTH_TOKEN`; the
  worker accepts either name), and the same token in the orchestrator's gateway
  config. A worker with neither configured refuses every request with `503`.
  It never serves unauthenticated.
- `WORKER_GPU=L40S` (or `T4`), matching the rate the ledger will price.
- `WORKER_BUILD_ID` set, so the readiness check can prove the image identity.
- **The full pipeline image is deployed**, not the lifecycle skeleton: the app
  in `modal_chunk_worker.py` with `worker_pipeline.py`, and the GPU class has
  passed the checklist in §1.1.
- **`WORKER_PIPELINE_READY=1` is set on the web container** only after §1.1 is
  complete. This is an operator attestation, not a measurement. Without it the
  web container reports `ready: false` and the preflight refuses — correct.
- The chunk's audio is already in object storage at
  `sources/<sourceId>/original`. Nothing is downloaded from a URL.

Do **not** proceed if any of these is missing. Do not invent a period, raise the
cap, or reuse an approval.

### 1.1 Deployment checklist (operator, before O-06)

This list is **not** executed by this milestone. It is the evidence required to
set `WORKER_PIPELINE_READY=1`. Nothing here invokes a chunk or a GPU method.

The attestation is read at container start, so it is a two-deploy sequence:

```
# 1) deploy with identity but no attestation
WORKER_BUILD_ID=<build-id> modal deploy modal_chunk_worker.py

# 2) after the evidence row below, redeploy with the attestation
WORKER_BUILD_ID=<build-id> WORKER_PIPELINE_READY=1 modal deploy modal_chunk_worker.py
```

1. The first deploy succeeds and the image build finishes with `ffmpeg`,
   `ffprobe`, `libcudnn8`, `whisperx` and `boto3` installed.
2. The deploy log shows the expected `WORKER_GPU` and `ASR_MODEL`; the image
   contains `chunk_worker.py` and `worker_pipeline.py` (not `main.py`).
3. `GET /v1/health` on the deployed web endpoint returns:
   - `ffmpeg` and `ffprobe` true;
   - `buildId` and `modelId` non-empty;
   - `pipelineSource: "declared"` and all four stages true **only after** the
     second deploy with `WORKER_PIPELINE_READY=1`.
4. On the **first** deploy, the same endpoint reports `ready: false` and at
   least one stage false. That refusal is the pre-attestation proof. Do not
   proceed if it reports ready.
5. The GPU class starts once with a health-only method **only if** a later,
   separately approved smoke test allows it. This milestone does not.
6. Record the deploy id, image digest, `WORKER_BUILD_ID`, GPU and model in the
   run log. Do not set O-06 until this row exists.

If any item fails, leave `WORKER_PIPELINE_READY` unset and stop.

### 1.2 First deployment record (2026-12-04)

Phase 1 only: identity deployed, readiness deliberately disabled.

| Item | Value |
|---|---|
| App / app ID | `ai-podcast-clipper-chunk-worker` / `ap-FxviDv87pkte8qtJ1LZITB` (`deployed`; one CPU web container, no GPU tasks) |
| Image | `im-DBWSHUXoi7jSUugim1BOFq` |
| `WORKER_BUILD_ID` | `33bddefdd80299598a2edaf71c3b83cc5f47b548` |
| GPU / model | `L40S` / `large-v2` |
| Web endpoint | `https://danielemmzy--ai-podcast-clipper-chunk-worker-web.us-east.modal.run` |
| Secret / volume | existing `ai-podcast-clipper-secret` / `ai-podcast-clipper-model-cache` |
| Run store | `ai-podcast-clipper-runs`, created empty |

`GET /v1/health` with the approved bearer token returned `200` and:

- `ready: false`, `asrRemote: false`, all four `pipeline` stages `false`,
  `pipelineSource: "measured"` — the expected pre-attestation refusal;
- `ffmpeg: true` and `ffprobe: true` in the same image the GPU class uses;
- `buildId` equal to the build above, `modelId: "large-v2"`;
- `diskFreeMb: 524283`; `volumeWarm: false` (the web container mounts no
  volume; the GPU class does).

An unauthenticated request and a wrong token both returned `401`. No `/v1/scan`
call was made, no GPU container or task was created, and only the CPU web
container ran.

**Configuration checks (not a processing test).** The image pins
`whisperx==3.3.5`, `faster-whisper==1.1.1`, `torch==2.5.1`,
`torchaudio==2.5.1`, `pyannote-audio==3.4.0`, `ctranslate2==4.4.0` and `boto3`,
and installs `ffmpeg`/`ffprobe`. `large-v2` resolves to
`Systran/faster-whisper-large-v2`; `HF_HOME` points into the mounted volume and
the snapshot is present. The English alignment bundle
(`WAV2VEC2_ASR_BASE_960H`) maps to the cached
`hub/checkpoints/wav2vec2_fairseq_base_ls960_asr_ls960.pth`. Media access is a
900 s presigned `GetObject` consumed by ffmpeg input seeking; uploads verify
stored `ContentLength`; cancellation is checked between stages and deletes
partial uploads.

**Still unverified, so attestation withheld:**

1. WhisperX load and ASR on the L40S — requires starting the GPU class, which
   this milestone does not authorize (§1.1 item 5).
2. Live B2/S3 read with Range, and upload to the real bucket — requires external
   storage calls, which this milestone does not authorize.
3. End-to-end media → ASR → observations → upload on a real 60 s chunk.
4. Offline model load is not enforced: `HF_HUB_OFFLINE` is unset, so a real load
   may contact Hugging Face for metadata even with a warm cache.

Do not set `WORKER_PIPELINE_READY=1` until 1–3 have their own approved evidence.

**Orchestrator state (read-only).** The frontend `.env.local` currently sets
none of `WORKER_GATEWAY`, `WORKER_URL`, `WORKER_TOKEN`,
`MODAL_CREDIT_PERIOD_START` or `MODAL_MONTHLY_CAP_USD`. The gateway therefore
resolves to `disabled` (refuse), the cap defaults to `24`, and the ledger has no
anchor. Wiring `WORKER_URL` is URL activation and stays out of this milestone.

---

## 2. The fixture

One uploaded source, one chunk, no overlap with a previous chunk:

| Field | Value |
|---|---|
| `sourceId` | `source-first60` |
| `chunkId` | `chunk-first60` |
| `sectionId` | `section-first60` |
| `source` | `{ "kind": "UPLOAD", "key": "sources/source-first60/original" }` |
| `startSec` | `0` |
| `endSec` | `60` |
| `asr` | `modal` |
| `approvalId` | the id of the O-06 approval |
| `Idempotency-Key` | `chunk-first60:1` |

The idempotency key **must** name the chunk (`<chunkId>:<attempt>`); the worker
refuses a mismatch. Attempt `1` is the first and only dispatch.

---

## 3. Pre-dispatch checks (read-only)

1. **Worker health.** `GET /v1/health` with the bearer token. Require:
   - `ffmpeg` and `ffprobe` true;
   - `asrRemote` true (a skeleton reports false and must not be dispatched);
   - `ready` exactly `true`;
   - `pipeline.media`, `pipeline.asr`, `pipeline.observations` and
     `pipeline.upload` all true;
   - `pipelineSource` present (`declared` on the web container);
   - `diskFreeMb` above the project reserve (the 1 GiB reserve is preserved);
   - `buildId` and `modelId` non-empty.
2. **Readiness.** The orchestrator's `preflightWorker` must pass before the claim.
   It requires the full pipeline by default; a missing `ready`/`pipeline` is a
   refusal, not an assumed pass.
3. **Estimate.** Compute the conservative estimate with the existing helper:

   ```
   estimateChunkDispatch({ audioSec: 60 })
     = gpuSeconds (60 / 20) + 60 cold start = 63 s
     = 63 × 0.000542 ≈ $0.0341
   ```

   Confirm `estimate ≤ 24 − month_to_date`. Equality passes; one cent over
   refuses. A 60 s run is cold-start dominated, so its per-source-hour figure is
   **not** the T-020 throughput number.
4. **Approval.** Record the dashboard check and confirm the approval row is
   unconsumed. The gate consumes it only on a successful authorization.

If any check fails, stop. No claim is taken and no attempt is consumed.

---

## 4. Dispatch — exactly once

```
POST /v1/scan
Authorization: Bearer <token>
Idempotency-Key: chunk-first60:1
Content-Type: application/json

{ "sourceId": "source-first60",
  "chunkId": "chunk-first60",
  "sectionId": "section-first60",
  "source": { "kind": "UPLOAD", "key": "sources/source-first60/original" },
  "startSec": 0,
  "endSec": 60,
  "asr": "modal",
  "approvalId": "<approval-id>" }
```

Expect `202` and a `runId`. Persist the `runId` immediately.

Rules:

- **Never** re-POST the same key to "hurry it up". A replay returns `200` with
  the same run; it never starts a second executor.
- Poll `GET /v1/runs/<runId>` in short intervals. Do not hold the dispatch
  request open.
- If the dispatch response is lost (timeout/5xx), call
  `GET /v1/runs/by-chunk/chunk-first60` **before** considering a retry. A run
  found there is adopted; the workflow does not dispatch again.
- If both the dispatch and the by-chunk lookup fail, let the workflow decide:
  a transient failure is retried with the **same** key, which cannot create a
  second run.

---

## 5. Expected artifacts

On `done`, `result.artifacts` must contain:

| Field | Expected |
|---|---|
| `audioKey` | `sources/source-first60/chunks/chunk-first60/audio.wav` |
| `audioDurationSec` | 60 ± the segment tolerance |
| `audioBytes` | `> 0`, equal to the stored object's `ContentLength` |
| `transcriptKey` | `transcripts/source-first60/chunk-first60.json` |
| `transcriptHash` | `sha256:…`, equal to the hash of the uploaded transcript |
| `wordCount` | > 0 |
| `verified` | `true` — this is the ffprobe segment proof |
| `observationsKey` | `observations/source-first60/chunk-first60.json` |
| `sceneCount` | `>= 0`; zero is valid for a single-shot or audio-only source |
| `rmsPeak` | `0..1`; `0` only for a genuinely silent chunk |

The uploaded transcript JSON must contain `chunkId`, `sourceId`, `startSec`,
`endSec`, `model`, `words` and a `hash` equal to
`result.artifacts.transcriptHash`. The Node/Python golden fixture is the
contract; a mismatch is a failure, not a warning.

The uploaded observations JSON must validate against
`ChunkObservationsSchema`: `chunkId` matches, every `sceneCuts`/`loudness.atSec`
timestamp is **global** and within the chunk ±2 s, and every `rmsDbfs` is `<= 0`.
An invalid object fails the run before completion and its uploaded keys are
deleted.

---

## 6. Measured metrics to record

`result` must also carry, all measured (never synthesised):

| Metric | Meaning | Sanity check |
|---|---|---|
| `gpuSeconds` | GPU function alive | `> 0`; zero is refused by the workflow |
| `computeSeconds` | ASR + analysis, excluding cold start | `> 0` |
| `audioDurationSec` | ffprobe duration of the chunk | ≈ 60 |
| `realtimeFactor` | `audioDurationSec / computeSeconds` | `> 0` |
| `modelId` | model actually used | non-empty |
| `gpu` | GPU actually used | `L40S` or `T4` |

Record these verbatim; do not round or reinterpret them for the report.

---

## 7. Cost verification

1. Compute measured USD exactly as the ledger does:
   `round4(gpuSeconds × rate)`, with `L40S = 0.000542` or `T4 = 0.000164`.
2. Read month-to-date before and after the run. The delta must equal the
   measured USD (to four decimals).
3. Confirm the approval row is now consumed and the period key is the verified
   O-01 value — unchanged.
4. Stop if the delta disagrees with the measured USD. An unrecorded or
   double-recorded dispatch is a stop-the-line event: do not run a second chunk
   until it is explained.

---

## 8. Cancellation and rollback

Cancellation is **cooperative** and not a refund.

- `POST /v1/runs/<runId>/cancel` returns `204` whether or not the run exists.
  It sets a flag; the worker checks it between stages and stops further work.
  It cannot interrupt a transcription already running, and it cannot undo GPU
  seconds already spent.
- A cancelled chunk is terminal. To retry, use a **new** attempt key
  `chunk-first60:2`; never reuse `:1`.
- Rollback of the *run*: cancel, wait for a terminal state, and leave persisted
  artifacts in place. Do not delete objects by hand; retention owns that.
- Rollback of the *configuration*: restore the previous `WORKER_GPU` /
  `WORKER_AUTH_TOKEN` / build id. Do not change the cap or the period.
- If the ledger and the invoice disagree, pause all dispatch (set the period
  anchor aside only through the documented O-01 process) and report.

---

## 9. Failure matrix

| Symptom | Meaning | Action |
|---|---|---|
| Gate refuses before dispatch | O-01 unset, cap reached, no approval, or estimate over remaining | Stop. Fix the gate input; do not retry around it. |
| `401` from worker | Token mismatch | Fix config; no run was created. |
| `400` on dispatch | Validation bug | Fix the request; do not weaken the schema. |
| Dispatch timeout / 5xx | Ambiguous | `GET /v1/runs/by-chunk/<chunkId>`; adopt if found. |
| Run `failed` with "not ready" / "not implemented" | Placeholder stage or unready pipeline | Stop. Do not retry; deploy the real stage and re-attest. |
| Run `failed` with "ChunkObservationsSchema" | Observation contract violation | Code bug. No artifacts remain; fix the extractor, do not weaken the schema. |
| Run `failed` with "upload verification" | Stored length ≠ local bytes | Treat as a storage bug; the partial upload is deleted. |
| Run `failed` with "wire contract" | Worker emitted an invalid result | Treat as a code bug; artifacts are not uploaded in that case. |
| `done` with `verified: false` | Segment proof failed | Chunk must not complete; investigate the range extraction. |
| `done` with zero `gpuSeconds` | Measurement bug | Workflow refuses to commit; investigate the clock. |
| Ledger delta ≠ measured USD | Billing bug | Stop all dispatch and report. |

---

## 10. Explicit stop conditions

Stop and report — do not start the second run — if any of these is true:

- O-01 is unset or the period cannot be verified.
- O-06 approval or dashboard confirmation is missing.
- The health check reports `asrRemote: false`, `ready: false`, any `pipeline`
  stage false, or a missing `pipelineSource`.
- The deployment checklist in §1.1 is incomplete or `WORKER_PIPELINE_READY` is
  set without it.
- `verified` is false, `wordCount` is zero, `observationsKey` is missing, or any
  metric is missing/zero.
- The measured USD does not match the ledger delta.
- The month-to-date would exceed `$24` at any point.

The **same chunk is then run a second time** with the same key to prove
idempotency, and only after that is the result reviewed.

---

## 11. What is still not implemented after this run

- Section-scale / warm-container evidence — Phase 3.
- The 10-minute RTF measurement and the T-020 decision — Phase 2.
- URL ingestion (`WORKER_ALLOW_URL_SOURCES` stays unset).
- Live Twitch chat — `docs/TWITCH-CHAT-VERIFICATION.md`.
- Production deployment of `modal_chunk_worker.py` and the §1.1 attestation.
  They are documented, not executed, by this milestone.
