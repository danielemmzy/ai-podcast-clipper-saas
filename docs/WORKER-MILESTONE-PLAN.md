# Worker milestone plan (T-015, T-019, T-020, T-021)

Status: **Phase 1 deployed with readiness disabled; not dispatched, no GPU
container started, no measured chunk spend.** Image build and the CPU health
request are the only cloud work.
This document began as a plan. The offline half is built and tested — wire
contracts, workflow order, ambiguous-dispatch recovery, the Inngest producer, a
standalone Python worker, and the real media/ASR/observation/upload stages in
`worker_pipeline.py` + `modal_chunk_worker.py`. The GPU app was deployed on
2026-12-04 with `WORKER_PIPELINE_READY` unset; health reports `ready: false`.
Readiness attestation and the first dispatch remain blocked (§15).
It consolidates the audit of the Node orchestration and the legacy Modal app into
one implementation order for the remaining worker milestone.

Read with:

- `TICKETS.md` — T-015, T-019, T-020, T-021
- `BATCH_PLAN.md` — batches B, D and the O-01/O-06 gates
- `docs/TWITCH-CHAT-VERIFICATION.md` — the separate chat Client-ID gate

---

## 1. Where the milestone actually stands

The Node side is further along than the Python side, but the two halves are not
connected.

| Layer | State | Evidence |
|---|---|---|
| Wire contracts | Defined, but missing the fields a real worker needs | `src/lib/contracts.ts` |
| Gateway client | Done: short dispatch, poll, cancel, typed failures, readiness wrapper | `src/server/http-gateway.ts`, `src/server/readiness.ts` |
| Chunk lifecycle | Done: CAS claim, stage, commit, fail, requeue, reconcile | `src/lib/pipeline/chunk-state.ts`, `src/server/chunk-store.ts` |
| Dispatch workflow | Done: claim → dispatch → poll → commit | `src/lib/pipeline/scan-run.ts` |
| Cost ledger | Done, tested, and wired before dispatch | `src/lib/pipeline/modal-ledger.ts`, `src/server/modal-gate.ts`, `src/lib/pipeline/scan-run.ts` |
| Scene/loudness interpretation | Done; remote extraction missing | `src/lib/pipeline/signals.ts` |
| Section/chunk layout | Done; no database producer | `src/lib/pipeline/layout.ts` |
| Inngest functions | Registered; `scanSource` produces the first chunk, `advanceSource` the next, `draftChunk` the first pass | `src/inngest/scan-chunk.ts` |
| First-pass drafting | Done: verified chunk → grounded proposals → `PROPOSED` rows, zero ASR | `src/lib/pipeline/drafting.ts`, `src/server/draft-service.ts`, `src/inngest/draft-chunk.ts` |
| Source trim | Done: fully drafted source → ranked 3-8, zero ASR, same planner as the manual re-rank | `src/lib/pipeline/finalize.ts`, `src/server/finalize-service.ts`, `src/inngest/finalize-source.ts` |
| Python worker | Lifecycle + real media/ASR/observation/upload stages, offline-tested; separate Modal app packaged | `chunk_worker.py`, `worker_pipeline.py`, `modal_chunk_worker.py` |

The legacy app is a single `@modal.fastapi_endpoint` holding the request open
for the whole video (`timeout=900`, `retries=0`). It must stay untouched until
cutover. The new worker is a separate entry point.

### 1.1 The five gaps that block a first real chunk

1. **The worker cannot find the media.** `ScanChunkRequest` carries
   `sourceId`, `chunkId`, `startSec`, `endSec`, `asr`, `approvalId` — and no
   locator. A remote worker cannot turn `sourceId` into a key or URL.
2. **The worker cannot report what it cost.** `ScanResult` has no
   `gpuSeconds`, `computeSeconds` or `realtimeFactor`, so T-020 cannot measure
   and T-019 cannot record measured spend.
3. **Scene/loudness has nowhere to go.** `ScanArtifacts` has no
   `observationsKey`, so T-021's extracted evidence cannot be handed back.
   — *Closed: the field exists on the wire and on `Chunk`; `commitCompleted`
   persists it.*
4. **The cost gate is not in the dispatch path.** `runScanWorkflow` never calls
   `ModalDispatchGate.authorize`, and it claims the chunk before readiness is
   checked.
5. **Nothing produces chunks.** There is no code that calls `buildLayout`, writes
   `Section`/`Chunk` rows, or emits `scan/chunk.requested`.

All five are closed offline, and the drafted-candidate hop that used to be
missing between "the GPU measured a chunk" and "the operator has clips to
review" is now `candidates/draft.requested` → `draftChunk`. The remaining
blocker is **deployment and operator
attestation**, not missing code: O-01 and O-06 still gate the first GPU run.

---

## 2. Contract changes (do first, no GPU, no migration)

All changes are additive and stay backward-compatible with the fake gateway.
The Prisma models already contain `Section`, `Chunk`, `Approval` and
`QuotaLedger`; **no migration is required for this milestone**.

### 2.1 `ScanChunkRequest`: add a source locator and section

```ts
export const ScanSourceLocatorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("UPLOAD"), key: z.string().min(1) }),
  z.object({ kind: z.literal("YOUTUBE"), url: z.string().url() }),
  z.object({ kind: z.literal("TWITCH"), url: z.string().url() }),
]);

export const ScanChunkRequestSchema = z.object({
  sourceId: z.string().min(1),
  chunkId: z.string().min(1),
  sectionId: z.string().min(1).optional(),
  source: ScanSourceLocatorSchema,
  startSec: z.number().finite().nonnegative(),
  endSec: z.number().finite().positive(),
  asr: AsrEngineSchema,
  approvalId: z.string().min(1).optional(),
}).refine(...);
```

Rules:

- `UPLOAD` locator is `sources/<sourceId>/original` (already produced by
  `sourceOriginalKey` in `src/lib/sources/upload.ts`).
- URL locators are the canonical URL already stored on `Source.url`; the worker
  must accept only `youtube.com`, `youtu.be` and `twitch.tv` hosts and must not
  fetch arbitrary URLs from the request. This is an SSRF boundary, not a
  convenience.
- `sectionId` is optional. It exists for warm-container grouping and approval
  scoping; it does not change the work unit.
- `buildScanRequest` in `scan-run.ts` must be given the locator. `ClaimedScan`
  needs the source row (kind, url) or a precomputed locator; add it to the
  `claim` result rather than doing a second read.

### 2.2 `ScanResult`: add measured metrics

```ts
export const ScanResultSchema = z.object({
  chunkId: z.string().min(1),
  artifacts: ScanArtifactsSchema,
  candidateCount: z.number().int().nonnegative(),
  /** Wall-clock seconds the GPU function was alive for this run. */
  gpuSeconds: z.number().finite().nonnegative(),
  /** Seconds actually spent in ASR + analysis, excluding cold start. */
  computeSeconds: z.number().finite().nonnegative(),
  audioDurationSec: z.number().finite().positive(),
  /** audioDurationSec / computeSeconds; the T-020 number. */
  realtimeFactor: z.number().finite().positive(),
  modelId: z.string().min(1),
  gpu: z.enum(["L40S", "T4"]),
});
```

`gpuSeconds` is what the ledger records. `realtimeFactor` is what T-020 decides
on. Neither is inferred from the estimate.

### 2.3 `ScanArtifacts`: add the observations object

```ts
export const ScanArtifactsSchema = z.object({
  audioKey: z.string().min(1),
  audioDurationSec: z.number().finite().positive(),
  audioBytes: z.number().int().nonnegative().optional(),
  transcriptKey: z.string().min(1),
  transcriptHash: z.string().min(1),
  wordCount: z.number().int().positive(),
  observationsKey: z.string().min(1).optional(),
  sceneCount: z.number().int().nonnegative().optional(),
  rmsPeak: z.number().min(0).max(1).optional(),
  verified: z.boolean(),
});
```

`observationsKey` points at a `ChunkObservations` JSON object, validated on
arrival with `ChunkObservationsSchema` and summarised by
`summariseChunkObservations`. It is optional so a worker that cannot run scene
detection still produces a valid transcript-only chunk; T-021 then reports
"observations missing" rather than failing the chunk.

### 2.4 `RunHandle`: echo the dispatch identity

Add optional `chunkId` and `idempotencyKey` to the handle. They let a poll prove
which dispatch it belongs to and let reconcile adopt an orphaned run.

### 2.5 Run lookup by chunk

Add `GET /v1/runs/by-chunk/{chunkId}` returning the current `RunHandle` (404 if
none). This is the recovery path for the ambiguous-dispatch case in §6.3. It is
read-only and never starts work.

### 2.6 Transcript hash golden fixture

`transcriptHash` is computed in TypeScript. The worker will compute the same
canonical hash in Python (or the Node side will recompute it on arrival). Either
way, add one shared fixture:

```
tests/fixtures/transcript-hash-golden.json
```

containing a chunk id, window, model and word list, plus the expected SHA-256.
Both `tests/pipeline/transcript.test.ts` and the Python contract test must read
it. A hash that differs across languages is a silent cache miss and a second ASR
bill.

**Acceptance:** contract tests round-trip every new field; the fake gateway
emits the new `ScanResult`; an old-shaped payload without the new optional
fields still parses.

---

## 3. Worker API skeleton (new entry point, legacy untouched)

Create `ai-podcast-clipper-backend/chunk_worker.py` (and a small
`worker_storage.py` if shared helpers are needed). Do **not** import `main.py`:
importing it constructs the legacy `modal.App` and class.

### 3.1 Shape

| Route | Method | Behaviour |
|---|---|---|
| `/v1/health` | GET | Pure read. No model load, no spend. Returns `Health`. |
| `/v1/scan` | POST | Validate, derive `runId`, durably bind idempotency key, `spawn` the GPU function, return 202 + handle. |
| `/v1/runs/{runId}` | GET | Read run state from `modal.Dict`. 404 if unknown. |
| `/v1/runs/by-chunk/{chunkId}` | GET | Read the latest run for a chunk. 404 if none. |
| `/v1/runs/{runId}/cancel` | POST | Set a cancel flag; return 204. Idempotent, 404 is success for cleanup. |

- Auth: bearer token from a Modal secret (`WORKER_AUTH_TOKEN`), checked before
  any work. Reuse the legacy pattern, not the legacy endpoint.
- Durable run state: `modal.Dict` keyed `run:<runId>` and
  `idem:<idempotencyKey>` → `runId`. A Dict write is what makes an ambiguous
  dispatch recoverable.
- The endpoint must **not** hold the request open for transcription. It only
  validates and spawns. The GPU function is a `@app.function` /
  `@app.cls` method with `gpu="L40S"`, `retries=0`, and a timeout derived from
  the chunk length (for example `max(300, 3 × chunkSec)`), not `900`.
- Image: reuse the pinned `requirements.txt`, the CUDA base and the `asd`
  directory. Add `yt-dlp` only when URL sources are enabled. Keep the same
  pinned stack; do not re-resolve it.

### 3.2 Reuse map

| Legacy code | Reuse as | Do not |
|---|---|---|
| `get_s3_client()` | copy into `worker_storage.py` | import `main.py` |
| `load_model()` | same WhisperX + alignment load, in `@modal.enter` | load per request |
| `transcribe_video()` | split into `extract_audio` + `transcribe_words` | call `download_file()` on a whole object |
| image definition | same base, same pins | add unpinned packages |
| `create_vertical_video`, `process_clip` | out of scope for this milestone | touch rendering |

### 3.3 Media access

- **Uploads (first target):** presign a `GetObject` for
  `sources/<sourceId>/original`; the worker runs `ffmpeg -ss <start> -t <dur>`
  against the presigned URL, or performs a ranged `GetObject` and decodes the
  chunk. It must never call `download_file` on the whole object.
- **URL sources (second target, still disabled):** the worker runs `yt-dlp`
  with `--download-sections "*<start>-<end>"` and the same mono-16 kHz
  post-processing. This path stays behind the existing URL-ingestion approval;
  it is not part of the first GPU run.
- **Guard:** the worker refuses a range longer than `MAX_CHUNK_SEC` (for
  example 15 min) and a `startSec`/`endSec` outside the source duration.

### 3.4 Run states

`queued → running → done | failed | cancelled`, matching `RUN_STATES`. Update
`progress` and `stage` at fetch, transcribe and analyse boundaries. On an
unhandled exception, write `failed` with a redacted message before the
container exits.

---

## 4. Chunk transcription (T-015)

### 4.1 The "one section per container call" question

T-015's acceptance says "one section per container call (up to 12 chunks) so
model load is amortised". Taken literally, that conflicts with the orchestration
that already exists:

- the retry unit is one chunk (`attempts`, `runId`, `Idempotency-Key`);
- the cost unit is one chunk (`gpuSeconds` per run, one `Approval` per dispatch);
- a section call that fails at chunk 11 loses ten chunks of paid work;
- `scan-run.ts` and `chunk-store.ts` would both need a batch lifecycle.

**Recommendation: keep one chunk per dispatch and amortise the model load with a
warm container.** Modal's `scaledown_window` keeps the container (and the loaded
WhisperX model) alive between sequential dispatches. Inngest already runs
`scan-chunk` at `concurrency: 1`, so chunks are dispatched one at a time in
section order and land on the same warm container.

Set `scaledown_window` to cover the gap between chunk dispatches (for example
5–10 minutes) and measure cold-start share. Only if cold start is a material
fraction of GPU seconds after a full section should a second phase add an
optional `POST /v1/scan-section` batch endpoint. That endpoint would still
return per-chunk results and per-chunk `gpuSeconds`; it would not replace the
chunk workflow.

This satisfies the ticket's *intent* (no model reload per chunk) without
weakening retry, idempotency or the $24 ledger. Record the decision in T-015's
result text when it lands.

### 4.2 Transcription pipeline

1. Fetch the ranged media into a per-run temp directory.
2. `ffmpeg -vn -ac 1 -ar 16000 -c:a pcm_s16le` to `audio.wav`.
3. `whisperx.load_audio` → `transcribe(batch_size=16)` → `align`.
4. Keep words with finite `start`/`end`; drop unaligned words; fall back to
   segment text exactly as the legacy code does.
5. Emit **chunk-local** word times. Node applies `toGlobalWords` with the chunk
   start.
6. `ffprobe` the extracted audio and return `verified: true` only when codec,
   sample rate, channels and duration are within `SEGMENT_DURATION_TOLERANCE_SEC`.
7. Upload `audio.wav` and `transcript.json`; return keys, byte count, word count,
   duration and hash.

### 4.3 Model choice

Start with the legacy `large-v2` for quality parity, behind `ASR_MODEL`. T-020
measures the realtime factor for the model actually used. Do not silently
downgrade to `small` to make the number look good; a cheaper model is a separate
decision with its own quality evidence.

---

## 5. Scene and loudness extraction (T-021)

The contract and the maths already exist. The worker only has to produce raw
evidence.

- **Scene cuts:** PySceneDetect `ContentDetector` over the chunk video (already
  pinned as `scenedetect>=0.6.7,<0.7`). Convert each cut to **global** seconds:
  `chunk.startSec + localSec`. Deduplicate identical timestamps.
- **Loudness:** decode the chunk audio and compute RMS in dBFS over short
  windows (for example 0.5 s), clamped to `[-60, 0]`. Emit
  `{ atSec, rmsDbfs }` in global seconds. The 95th percentile and the
  `Chunk.rmsPeak` value are computed by `summariseChunkObservations`, not by the
  worker.
- **Chat:** not the worker's job. Chat buckets are a Node concern
  (`countChatByWindow`), and chat replay remains gated on the operator
  Client-ID.
- **Storage:** write one JSON object per chunk to
  `observations/<sourceId>/<chunkId>.json`, validate it with
  `ChunkObservationsSchema` before upload, and return `observationsKey`,
  `sceneCount` and `rmsPeak`.
- **Determinism:** the same media and the same thresholds must produce the same
  cuts and samples. Pin the detector threshold in config; do not let a default
  drift between runs.

**Acceptance:** a stored observations object for a 60 s fixture validates, its
timestamps sit inside the chunk ±2 s, and `summariseChunkObservations` returns
the same summary as the unit tests.

---

## 6. Cost enforcement and safe dispatch (T-019)

This is the highest-risk gap: the ledger exists but is not in the path.

### 6.1 Fix the order: health → claim → authorize → dispatch

Today `runScanWorkflow` does:

```
claim → build request → dispatch (withReadiness inside) → record run
```

A cold or unready worker therefore burns an attempt before any free check
happens. Change to:

```
preflight health (free, no state)
  → claim (CAS)
  → authorize (ledger + one-shot approval)
  → dispatch
  → poll
  → record measured spend
  → commit
```

- `preflight` calls `gateway.health()` and `assessReadiness` **before** the
  claim. A refusal returns `outcome: "not-ready"` and changes no chunk state.
  The readiness wrapper can stay on `scanChunk` as defence in depth.
- `authorize` needs `sourceId`, `sectionId`, an estimate and a GPU-seconds
  estimate. Build them from the claimed slice:
  `estimateDispatchCost({ audioSec: endSec - startSec, realtimeFactor, coldStartSec, retries })`.
  Use a conservative RTF until T-020 measures one; state the assumption in the
  refusal/audit note.
- If `authorize` refuses, **release the claim** and return
  `outcome: "refused"` with the gate's reason. A refusal must not consume an
  attempt, and it must not consume the dashboard approval (the gate already
  refuses without consuming when a check fails).
- If `authorize` succeeds but dispatch fails, the approval is spent and the
  attempt is burned. That is correct: a dispatch attempt may cost money even if
  it returns no result.

### 6.2 Add `release` to the store

`ChunkRunStore` has no way to undo a claim. Add:

```ts
release(chunkId: string, attempts: number, now: number): Promise<boolean>;
```

Implemented as a single conditional update: only when `id`, `attempts` and
`status` still match, and `runId` is null, set status back to `PENDING`,
`startedAt` to null, and leave `attempts` unchanged. A failed release means
another attempt owns the chunk; the caller must not touch it.

### 6.3 Ambiguous dispatch and double spend

`HttpWorkerGateway` sends `Idempotency-Key: <chunkId>:<attempt>`. If the POST
times out after the worker accepted it, the workflow sees
`GatewayUnavailableError`, never records the `runId`, and a retry can start a
second run — two GPU charges for one chunk.

Fix in three places:

1. **Worker:** `idem:<key>` is written **before** spawning, and a repeat POST
   with the same key returns the existing `runId` (200/202), not a new run.
2. **Node:** on a dispatch error, do not immediately `fail` and requeue. First
   call `getRunByChunk(chunkId)` (new gateway method). If a run exists, adopt
   it with `setRun`; only if none exists treat the dispatch as failed.
3. **Reconcile:** before requeueing a stale chunk, call `getRunByChunk`; if a
   live run exists, poll it instead of cancelling and re-dispatching.

Also record the idempotency key on the chunk row (or in the run handle) so a
later operator can prove which dispatch a run belongs to. This is the
`RunHandle.idempotencyKey` echo from §2.4.

### 6.4 Measured spend

After a `done` poll:

1. Validate `ScanResult` and require `gpuSeconds > 0`.
2. `gate.recordMeasured({ periodStart, gpuSeconds, gpu })`.
3. Only then `commitCompleted`.

If `recordMeasured` fails, do **not** mark the chunk complete: the spend is
real and unrecorded, and the next dispatch would overstate the remaining
headroom. Fail the chunk with a ledger error and surface it; a human resolves
the ledger before more dispatch.

### 6.5 Credit-period information

`MODAL_CREDIT_PERIOD_START` is still unset. Without O-01's verified period
start, `resolveCreditPeriod` returns `anchor-unset` and the gate pauses. That is
correct behaviour. **No cost-gated dispatch can run until O-01 supplies the
plan name, included-credit amount, exact period start/renewal date and
timezone.** Do not guess the 1st of the month.

---

## 7. Retry, cancellation and recovery

| Case | Current behaviour | Required behaviour |
|---|---|---|
| Worker 5xx / timeout | `GatewayUnavailableError`, `fail` + requeue | Unchanged, plus the by-chunk adoption in §6.3 |
| Worker 4xx | `GatewayRejectedError`, `fail` | Unchanged; do not retry a refusal |
| Readiness refusal | Wrapped inside dispatch, after claim | Preflight before claim; no attempt burned |
| Cost refusal | Not wired | Release claim, no attempt burned, no approval consumed |
| Poll 404 | Treated as unavailable | Adopt via by-chunk; if still none, fail |
| Cancel | `cancelRun` exists; reconcile cancels before requeue | Idempotent; 404 is success; GPU function checks the flag between stages |
| Container death | Poll fails, requeue | Same, but a re-dispatch must reuse the idempotency key |
| Chunk exhausted | `FAILED` with a readable last error | Unchanged; surface in the source status |

Cancellation cannot refund GPU time already spent. Document that in the run
record and in the review UI: cancel stops further work, it does not undo the
charge.

---

## 8. Inngest producer (the missing front half)

Nothing currently emits `scan/chunk.requested`. Add one function,
`scan/source.requested`, that:

1. Loads the source and refuses unless it is `READY` with a duration.
2. Calls `buildLayout({ durationSec, sectionSec, chunkSec, overlapSec })`.
3. Upserts `Section` and `Chunk` rows in one transaction, keyed by
   `@@unique([sourceId, index])`, so a replay is idempotent. Use the layout's
   global ranges; do not recompute them in the producer.
4. Sets the source to `SCANNING` and emits `scan/chunk.requested` for the first
   chunk only, in order. Each `scanChunk` completion (or the reconcile cron)
   emits the next chunk, keeping `concurrency: 1` and preserving section order.
5. On the last chunk, sets the source to `REVIEW` (or `PAUSED_QUOTA` /
   `PAUSED_APPROVAL` when the ledger says so).

Design notes:

- Emitting one event at a time is deliberate: it matches the "one media
  operation at a time" invariant and the single-GPU budget.
- A producer replay must not create duplicate chunks. The unique constraint is
  the guard; catch `P2002` and continue.
- The producer does not dispatch and does not touch the ledger. Cost stays in
  the chunk workflow.
- The UI already renders `SCANNING`, `PAUSED_QUOTA` and `PAUSED_APPROVAL`; no
  new status is needed.

**Acceptance:** a 7 h fixture produces 4 sections and 42 chunks (the existing
layout test), a replay produces zero new rows, and exactly one
`scan/chunk.requested` is emitted per chunk.

---

## 9. Artifact storage and cleanup

Proposed keys (all under the app's own prefixes):

```
sources/<sourceId>/original                       (upload, existing)
sources/<sourceId>/chunks/<chunkId>/audio.wav     (retention-eligible)
transcripts/<sourceId>/<chunkId>.json             (kept)
observations/<sourceId>/<chunkId>.json            (retention-eligible)
```

- The worker uploads directly with the existing S3 client and its Modal secret;
  it does not need a presigned PUT.
- `commitCompleted` already stores `audioKey`, `transcriptKey`, `wordCount`,
  `transcriptHash`, `verifiedAt`, `observationsKey`, `sceneCount`/`rmsPeak`.
- Retention (`src/lib/pipeline/retention.ts`) already removes `chunk-audio` and
  `chunk-segment` for idle sources and keeps `transcript` and `clip`. Add
  `observations` to the removable kinds only if the review UI can tolerate a
  missing evidence object; otherwise keep it. Do not delete on the worker.
- The worker deletes its temp directory in a `finally` block. A failed run must
  not leave a 10-minute WAV on the container.

---

## 10. Verification plan

### 10.1 No-GPU tests (land first)

- Contract round-trip for every new field; old payloads still parse.
- `buildScanRequest` produces the locator from `UPLOAD`/`YOUTUBE`/`TWITCH`.
- Transcript hash golden fixture matches in TS and Python.
- `release` CAS: wrong attempt, wrong status, non-null runId all refuse.
- Workflow order: health refusal happens before claim; cost refusal releases the
  claim; neither burns an attempt.
- Cost arithmetic: estimate exactly equal to remaining passes; one cent over
  refuses; missing approval refuses without consuming.
- Ambiguous dispatch: gateway times out, `getRunByChunk` returns a run, the
  workflow adopts it and does not dispatch twice.
- Cancel: 204 and 404 both succeed; a second cancel is a no-op.
- Observations: out-of-window timestamp refuses; reversed input gives the same
  summary.
- Producer: 7 h layout → 4 sections / 42 chunks; replay → zero new rows; one
  event per chunk.

### 10.2 GPU tests (each needs O-06 approval)

1. **60 s upload fixture, one chunk.** Proves range fetch, audio extraction,
   transcription, artifact upload, `verified`, measured `gpuSeconds`, and a
   `ScanResult` that validates. No scene detection yet.
2. **Same chunk again.** Proves idempotency: same key returns the same run, no
   second charge.
3. **60 s chunk with scene/loudness.** Proves `observationsKey`, schema
   validation and a summary.
4. **10-minute chunk.** T-020's measurement. Record RTF per model/GPU:
   - ≥ 40× → proceed;
   - < 25× → stop and report that $0.10/source-hour is not met;
   - 25–40× → report and ask; do not silently accept.
5. **One 4-chunk section, sequential.** Proves warm-container reuse and the
   cold-start share. This is the evidence that decides whether section batching
   is ever needed.

### 10.3 Regression

Run the focused suites after each phase, and the full suite once at the end:

```
node --test "tests/pipeline/*.test.ts"
node --test "tests/server/*.test.ts"
node --test "tests/**/*.test.ts"
npx tsc --noEmit
```

Do not run `next build` for this milestone unless a route or UI changes.

---

## 11. Gates and open inputs

| Gate | Blocks | What is needed |
|---|---|---|
| **O-01** | Any cost-gated dispatch | Verified Modal period start, plan, included credit, renewal date and timezone |
| **O-06** | Every real Modal dispatch | Explicit per-dispatch approval; each dispatch also needs its own dashboard confirmation row |
| Twitch Client-ID | Chat replay only | Operator-supplied app Client-ID in ignored `.env.local`; not needed for the worker |
| URL-ingestion approval | `YOUTUBE`/`TWITCH` worker path | Explicit activation; default registry stays `probe:false`, `range:false`, `chatReplay:false` |
| Gemini key | T-022, not this milestone | Operator key + consent UI + transactional store |
| O-03 | T-008, not this milestone | Anton font approval |

**Missing information, stated plainly:** there is still no verified
credit-period start. The ledger will pause at the boundary, so a "first real
chunk" cannot be cost-authorized yet even if O-06 is granted. O-01 is the
blocker for the money path, not for the code.

---

## 12. Recommended order and next batch

### Phase 0 — no GPU, no approval (recommended next batch)

1. Contract additions (§2) and the golden transcript fixture.
2. `ChunkRunStore.release` + `getRunByChunk` on the gateway port.
3. Workflow reorder: preflight → claim → authorize → dispatch → record measured.
4. Cost-gate wiring in `scan-chunk.ts`; estimate helper in `cost.ts`.
5. Producer function (`scan/source.requested`) and next-chunk emission.
6. Worker lifecycle (`chunk_worker.py`), real stages (`worker_pipeline.py`) and
   the separate Modal app (`modal_chunk_worker.py`) — packaged but not deployed,
   no dispatch. Health reports `ready: false` until all stages are measured or
   explicitly attested.
7. Focused tests + full suite + typecheck.

This phase is entirely offline and reversible. It closes gaps 1, 2 (partly), 4
and 5 without spending anything.

### Phase 1 — first GPU run (needs O-01 + O-06)

One 60 s upload chunk through the real path, then the same chunk again for
idempotency. Report measured `gpuSeconds`, `computeSeconds` and RTF. Stop.

### Phase 2 — evidence and measurement (needs O-06 per run)

Scene/loudness on the 60 s chunk, then the 10-minute RTF measurement and the
T-020 decision. Stop and report before any section-scale run.

### Phase 3 — section scale (needs O-06)

Four sequential chunks, warm-container evidence, retry/cancel drills, reconcile
adoption. Only after this decide whether section batching is worth building.

### Explicitly out of scope for this milestone

- Rendering, captions and the local FFmpeg pipeline (T-007–T-010).
- Gemini discovery (T-022) and ranking changes (T-023).
- URL ingestion activation, Twitch chat live verification.
- Any change to the $24 cap, the operating reserve, or the legacy `main.py`.
- Any migration: the schema already has every field this plan uses.

---

## 13. Risk register

| Risk | Impact | Mitigation |
|---|---|---|
| Ambiguous dispatch double-charges | Money | Durable `idem:` key in the worker + by-chunk adoption in Node |
| Claim burned by a cold worker | Wasted retries | Health preflight before claim |
| Approval consumed by a failed preflight | Wasted human confirmation | Health before authorize; gate refuses without consuming |
| Unrecorded measured spend | Cap drift | Record before `commitCompleted`; fail the chunk if recording fails |
| Section batching loses 12 chunks of work | Money and time | Keep chunk as the unit; warm container instead |
| Worker fetches an arbitrary URL | SSRF | Discriminated locator + host allowlist; URL path stays disabled |
| Transcript hash differs across languages | Duplicate ASR spend | Shared golden fixture in both test suites |
| Scene thresholds drift | Non-deterministic ranking | Pin the detector threshold in config |
| Worker leaves temp media behind | Disk and privacy | `finally` cleanup; retention handles stored intermediates |
| O-01 still unset | Cannot dispatch at all | Pause is correct; do not guess a calendar month |

---

## 14. Phase 0 checkpoint (offline)

Implemented and tested without any network, GPU, model download or spend. This
section records what is real versus what is still a placeholder, so no later
step mistakes one for the other.

**Working (tested):**

- **Contracts.** `ScanChunkRequest` carries a discriminated `source` locator
  (`UPLOAD` key, or allowlisted `YOUTUBE`/`TWITCH` URL) and an optional
  `sectionId`. `ScanResult` requires `gpuSeconds`, `computeSeconds`,
  `realtimeFactor`, `audioDurationSec`, `modelId` and `gpu`. `ScanArtifacts`
  carries `observationsKey`.
- **Workflow order.** `runScanWorkflow` runs preflight → claim → build request →
  **authorize** → by-chunk lookup → dispatch (or adopt) → persist run id → poll
  → record measured usage → persist verified artifacts. Dispatch cannot happen
  before authorization; a refusal or a safe pre-dispatch failure releases the
  claim, and a claim is never released once dispatch may have started.
- **Ambiguous dispatch.** Every dispatch is preceded by a by-chunk lookup and
  every dispatch error is followed by one, so a lost response, worker restart or
  duplicate delivery adopts the existing run instead of spawning a second.
- **Reconcile.** A stale chunk with a live or completed run is re-enqueued for
  polling; a dead or absent run is cancelled then requeued; a lookup failure
  requeues without cancelling unproven work. The claim CAS is the dedupe.
- **Producer.** `produceSource`/`advanceSource` create sections and chunks
  idempotently (upsert, adopt-on-conflict), emit exactly one chunk event per
  call, resume at the first unfinished chunk, and flip the source to `REVIEW`
  only after all chunks are terminal. A 7 h source yields 4 sections / 42 chunks
  with 30 s overlap.
- **Python worker.** `ai-podcast-clipper-backend/chunk_worker.py` serves the five
  `/v1/*` routes, validates input with a chunk-size ceiling and URL allowlist,
  keeps durable run identity (`run_id_for`), binds the run store before spawning,
  supports cooperative cancel and a measured-usage refusal, validates its own
  `ScanResult` against a Python mirror of `ScanResultSchema` before uploading or
  publishing, and computes the transcript hash that matches the Node golden
  fixture. Core imports use the standard library only; FastAPI is imported lazily
  inside `create_app`.
- **Shared hash fixture.** `tests/fixtures/transcript-hash-golden.json` is asserted
  by both the Node and Python suites, so a hash drift fails in both languages.
- **Shared wire-contract fixture.** `tests/fixtures/scan-contract-cases.json`
  carries 19 request and 22 result cases consumed by both suites; a payload one
  side accepts and the other refuses fails in both languages.
- **First-run procedure.** `docs/FIRST-60S-RUN.md` is the gated checklist for the
  first 60-second chunk: preconditions, fixture, pre-dispatch checks, artifacts,
  measured metrics, cost verification, cancel/rollback and stop conditions.

**Implemented offline (tested through injected fakes):**

- **Media.** `SourceMediaReader` presigns a `GetObject` URL and uses ffmpeg
  input seeking (`-ss` before `-i`), returning audio plus optional video. It
  never calls `download_file`; the URL path exists but is disabled unless
  `WORKER_ALLOW_URL_SOURCES=1`. A probe/verification failure stops before ASR.
- **ASR.** `WhisperXTranscriber` loads once per container, extracts aligned
  word timings with a segment fallback, and reports its own ffprobe duration
  proof. Model, device and compute type are explicit.
- **Observations.** Scene cuts use a pinned detector threshold; loudness uses
  0.5 s RMS windows in global seconds. The object is validated against
  `ChunkObservationsSchema` before upload; scene failure degrades to empty cuts.
- **Upload.** `S3ArtifactUploader` verifies every write by stored
  `ContentLength`; failed, cancelled or invalid runs delete their partial keys.
- **Packaging.** `modal_chunk_worker.py` is a separate Modal app with a CPU web
  ASGI app and a GPU class; health reports `ready`, `pipeline` and
  `pipelineSource`. `main.py` is untouched.
- **Readiness.** Node requires `ready: true` and all four stages by default, so a
  reachable-but-placeholder worker is refused before a claim.

**Operator/deployment work only:**

- ~~Deploy `modal_chunk_worker.py`~~ — done 2026-12-04 with readiness disabled
  (§15).
- Complete `docs/FIRST-60S-RUN.md` §1.1, including the separately approved
  GPU/S3 smoke test, then set `WORKER_PIPELINE_READY=1` and redeploy.
- Run the first 60 s chunk under O-01 + O-06.

**Verification at this checkpoint:** Node — 763 tests pass (0 skipped);
`tsc --noEmit` clean; `next build` succeeds. Python — 105 tests pass in the
project-local `.venv`, including HTTP routes and an import-only Modal app check
(with injected S3/ffmpeg/probe/ASR fakes; no torch, no GPU, no network).
`requirements-dev.txt` pins the test-only `httpx`; the pinned ML stack is
untouched.

**Still blocked:** O-01 verified Modal period start (the dispatch gate pauses),
O-06 per-dispatch GPU approval, O-02 eight eval URLs, and the separately
approved GPU/S3 smoke test that §1.1 requires. No dispatch, no GPU task, no
measured chunk spend, no cap or period change, no migration, no URL ingestion. The
phase-1 deployment in §15 did not satisfy the readiness attestation by itself.

---

## 15. First deployment record (2026-12-04)

Phase 1 only: identity deployed, readiness deliberately disabled. No `/v1/scan`
call, no GPU container, no dispatch, no model download, no GPU spend.

| Item | Value |
|---|---|
| App | `ai-podcast-clipper-chunk-worker` |
| App ID | `ap-FxviDv87pkte8qtJ1LZITB` (`deployed`; one CPU web container, no GPU tasks) |
| Image | `im-DBWSHUXoi7jSUugim1BOFq` (built in 239.32 s) |
| Build ID | `33bddefdd80299598a2edaf71c3b83cc5f47b548` |
| GPU / model | `L40S` / `large-v2` |
| Function config | `timeout=2700`, `startup_timeout=900`, `scaledown_window=600`, `retries=0`, no `min_containers` |
| Secret / volume | existing `ai-podcast-clipper-secret` / `ai-podcast-clipper-model-cache` |
| Run store | `ai-podcast-clipper-runs`, created empty |
| Web endpoint | `https://danielemmzy--ai-podcast-clipper-chunk-worker-web.us-east.modal.run` |

`GET /v1/health` with the approved token returned `200` and exactly the
pre-attestation surface: `ready: false`, `asrRemote: false`, all four
`pipeline` stages `false`, `pipelineSource: "measured"`, `ffmpeg: true`,
`ffprobe: true`, `buildId` equal to the build above, `modelId: "large-v2"`,
`diskFreeMb: 524283`. `volumeWarm` is `false` on the web container (it mounts no
volume; the GPU class does). An unauthenticated request and a wrong token both
returned `401`; neither the token nor a header value was logged.

**Configuration evidence collected (not a processing test):**

- The image pins `whisperx==3.3.5`, `faster-whisper==1.1.1`, `torch==2.5.1`,
  `torchaudio==2.5.1`, `pyannote-audio==3.4.0`, `ctranslate2==4.4.0`, `boto3`,
  and installs `ffmpeg`/`ffprobe`.
- `large-v2` resolves to `Systran/faster-whisper-large-v2`. `HF_HOME` points
  inside the mounted volume and the snapshot is present.
- The English alignment bundle (`WAV2VEC2_ASR_BASE_960H`) maps to the cached
  `hub/checkpoints/wav2vec2_fairseq_base_ls960_asr_ls960.pth`.
- Media access is a 900 s presigned `GetObject` consumed by ffmpeg input
  seeking; uploads verify stored `ContentLength`; cancellation is checked
  between stages and deletes partial uploads; usage uses monotonic timing and
  refuses zero GPU or compute seconds.
- `main.py` is unchanged.

**Unverified, therefore no attestation deploy:**

1. WhisperX load and ASR on the L40S — requires starting the GPU class, which
   this milestone does not authorize (§1.1 item 5).
2. Live B2/S3 read with Range, and upload to the real bucket — requires external
   storage calls, which this milestone does not authorize.
3. A real 60 s media → ASR → observations → upload run.
4. Offline model load is not enforced (`HF_HUB_OFFLINE` is unset), so a real
   load may still contact Hugging Face for metadata despite the warm cache.

Setting `WORKER_PIPELINE_READY=1` without these would turn an operator claim
into a false GPU-tested claim. It stays unset.
