# Implementation Plan — Long-Video Intelligence Pipeline

Status: **proposed, not started**. Nothing in this document has been executed.
No packages installed, no Modal runs, no Gemini calls, no credits consumed.

Audience: operator-only (you), single user, multi-tenant-ready schema.
Budget posture: free tiers only, explicit approval before any spend.

---

## 1. Scope and non-goals

### In scope for this plan

| # | Capability |
|---|---|
| 1 | Ingest upload, public YouTube URL, Twitch VOD URL (+ chat replay when reachable) behind a source-adapter interface |
| 2 | Probe metadata before downloading; refuse unsupported / DRM / private sources |
| 3 | Split a source into user-visible sections (1–2 h) and internal chunks (10 min, 30 s overlap) |
| 4 | Transcribe each chunk **once**; persist transcript + word timings; never re-transcribe |
| 5 | Per-chunk cheap signals: scene cuts, RMS/loudness/silence, chat density |
| 6 | Candidate discovery via Gemini **free tier**, per content category, ≤3/chunk, ≤40/source |
| 7 | Deterministic validation, clamping, dedupe and ranking |
| 8 | Mandatory review: approve / reject / nudge boundaries before any render |
| 9 | Local FFmpeg render of **approved 20–45 s segments only** |
| 10 | Pause / resume / retry / recovery across app shutdown |
| 11 | Cost + quota guards that stop instead of upgrading |

### Explicit non-goals (v1)

- Training or fine-tuning any model.
- Multi-user signup, Stripe changes, public SaaS operation.
- Multi-format export (9:16 only), auto-publishing, virality prediction.
- Bypassing DRM, paywalls, subscriber-only VODs, or bot checks.
- Replacing Neon / B2 / Inngest / Next.js.

---

## 2. Measured constraints (these drive the design)

| Constraint | Measured value | Consequence |
|---|---|---|
| Free disk on C: | 1.01 GB at Phase 0 start; 3.82 GB after Windows released pagefile + temp | Whole-source download is impossible; one chunk at a time. Headroom varies by GBs, so the preflight gate measures at run time |
| GPU | GTX 950M, 2 GB, no `nvidia-smi` | Local GPU unusable; ASR is CPU-local or Modal |
| CPU / RAM | i7-6700HQ 4c/8t, 15.9 GB | `faster-whisper small` int8 ≈ 1–2× realtime |
| ffmpeg | not on PATH, not in `node_modules` | must be installed before Phase 1 rendering |
| Anton font | absent | must be installed before Phase 1 rendering |
| B2 | 10 GB free, 3× egress/day | video must never transit B2 for URL sources |
| Current cost | ≈ $4 / source-hour | 40× over the $0.10 target |
| Current failure | `step.fetch` → 408 after 423 s / 706 s | any step holding a request open must go |

**Design rule that follows:** video is never persisted; audio and text are.

---

## 3. Architecture

### 3.1 Component split

```
Next.js (orchestrator + UI)          Python worker (perception)         External
────────────────────────────         ─────────────────────────          ────────
Prisma / Neon      ← state of truth  FastAPI  /v1/*                       B2      media+text
Inngest            ← durable steps   adapters/  probe + fetch range       Gemini  candidates
lib/pipeline/*     ← policy          media/     ffmpeg, scenes, audio     Modal   ASR only
lib/llm/*          ← all LLM calls   asr/       faster-whisper / remote
approvals, cost    ← spend gate      render/    vertical + ASS
```

**Division of responsibility (deliberate, not incidental):**

- **Python does perception only.** Fetch a range, extract audio, transcribe, detect scenes, measure loudness, sample frames. It never calls Gemini, never decides what is interesting, never writes candidate policy.
- **Node does policy only.** Validation, clamping, dedupe, ranking, LLM prompts, approvals, DB writes, UI. It never decodes media.

Why: the ranking rules must be testable without a GPU, and the LLM key must never sit inside a GPU container that bills by the second while waiting on an API.

### 3.2 Why this fixes the 408

The current function does:

```ts
await step.fetch(env.PROCESS_VIDEO_ENDPOINT, { ... })   // 200–700 s
```

The Inngest dev server proxies that request; nothing upstream tolerates a 700 s held connection, and Modal never logs a `POST /` — the request dies before dispatch.

New shape — **no HTTP request is ever held open longer than ~30 s**:

```
scan-chunk(chunkId)
  step.run("claim")        CAS PENDING|FAILED → FETCHING, attempts++      < 1 s
  step.run("dispatch")     POST /v1/chunks/{id}/scan → 202 { runId }       < 2 s
  loop (max 90 iterations):
      step.sleep("wait", 20s)
      step.run("poll")     GET /v1/runs/{runId} → { state, progress }      < 1 s
      break when state ∈ {done, failed}
  step.run("commit")       write transcript/scenes/audio refs, mark chunk  < 1 s
```

Recovery beyond Inngest: a `reconcile-stuck-chunks` cron every 5 min re-enqueues any chunk non-terminal for > 15 min. **Postgres, not Inngest, is the source of truth** — so a dev-server restart, a laptop sleep, or a killed worker all resume correctly.

### 3.3 Runtime map

| Stage | Runs on | Cost | Gate |
|---|---|---|---|
| Probe metadata | local (Python adapter) | free | none |
| Fetch 10-min chunk | local temp | free | free disk ≥ 900 MB |
| Audio extract + upload to B2 | local | free | — |
| Scene detect / loudness | local CPU | free | — |
| ASR ≤ 20 min source | local `faster-whisper small` int8 | free | runtime estimate shown first |
| ASR > 20 min | Modal L40S | paid credit | **per-section approval** |
| Candidate discovery | Node → Gemini free tier | free | quota ledger check |
| Validation / dedupe / ranking | Node | free | — |
| Second pass | local frames + Gemini free tier | free | quota ledger check |
| Render approved clip | local ffmpeg | free | approval recorded |
| Retention sweep | Node cron | free | — |

---

## 4. Storage flow for a 7-hour source on a tight disk

Measured numbers, not estimates. Free space on C: moved between 1.01 GB and 3.82 GB during Phase 0 as Windows resized the pagefile and released temp files, which is exactly why the gate is a runtime measurement.

| Artefact | 7 h source | Lives where | Lifetime |
|---|---|---|---|
| Source video | 10–20 GB | **nowhere** for URL sources | never assembled |
| One 10-min chunk | 300–600 MB | local temp | minutes |
| Audio per chunk | 3–7 MB (16 kHz mono FLAC) | B2 `audio/{sourceId}/` | until section scanned |
| Transcript per chunk | 0.3–1 MB JSON | B2 + DB | permanent |
| Scenes / loudness / chat | ~50 KB | DB | permanent |
| Candidate evidence | ≤40 × 20 KB | DB | permanent |
| Thumbnails | ~50 KB each | B2 | until retention |
| Rendered clips | 3–8 × 3–8 MB | B2 `clips/` | retention setting |
| **Total B2 per 7 h job** | **≈ 250–400 MB** | | |

### Per chunk

```
0  preflight: free disk ≥ 900 MB, ffmpeg present, adapter healthy
   else → refuse with a specific message, do not start

1  adapter.probe(url) → duration, resolution, fps, availability
   DB: Source + Sections + Chunks rows. Zero bytes on disk.

2  for chunk n (10 min, 30 s overlap):
   a adapter.fetchRange(url, start, end, tmp/chunk_n.mp4)
       → verify: ffprobe duration within ±2 s of requested, PTS starts at ~0
   b ffmpeg → tmp/chunk_n.flac  → upload B2 audio/{id}/chunk_n.flac
   c PySceneDetect on chunk_n.mp4 → cuts → DB (global timestamps)
   d ffmpeg loudnorm/astats → RMS, peaks, silence spans → DB
   e delete chunk_n.mp4                      ← peak disk back to ~0
   f ASR reads FLAC from B2 (local or Modal) → transcript JSON → B2 + DB
   g Node: Gemini free tier over transcript+features → ≤3 candidates → DB
   h verify all of: audio key exists, transcript hash matches, word count > 0,
     duration verified → only then chunk = COMPLETED
   i delete FLAC after the section's last chunk is scanned
```

### Peak disk, honestly

| Phase | Peak (bytes reserved by preflight) |
|---|---|
| Phase 0–1 (tools + fixtures only) | ~200 MB set-aside |
| Analysis (one 10-min chunk) | 900 MiB working set |
| Render (one approved clip) | 160 MiB working set |
| Local ASR installed (later phases) | +400 MiB |
| Safety margin on every stage | +256 MiB |

At 1.01 GB free the analysis gate failed by ~122 MB; at 3.82 GB it passes with ~2.7 GB headroom. Because that number is volatile, `preflightDisk()` re-measures on every run instead of trusting a constant.
**Recommendation: 4 GB floor, 25 GB comfortable, external drive preferred.**
This is a hard preflight gate, not a warning banner.

**Irreversibility warning (must appear in UI):** for URL sources the video is never stored. If the upstream VOD is deleted, approved-but-unrendered candidates cannot be rendered.

---

## 5. Database changes

New models alongside the existing `User` / `Account` / `Session` / `Post` / `VerificationToken` (untouched).
Ten new models: `Source`, `Section`, `Chunk`, `Candidate`, `Feedback`, `RenderJob`, `Approval`, `QuotaLedger`, `Artifact`, `AuditEvent`, plus eight new enums.
`UploadedFile` and `Clip` are **kept** so the current dashboard keeps working; `Clip` gains a nullable `candidateId` link. Migration is additive; no destructive step.

```prisma
enum SourceKind      { UPLOAD YOUTUBE TWITCH }
enum StorageMode     { PERSISTED_UPLOAD EPHEMERAL_URL }
enum SourceStatus    { CREATED PROBING READY SCANNING PAUSED_QUOTA PAUSED_APPROVAL REVIEW RENDERING DONE FAILED }
enum SectionStatus   { PENDING SCANNING CANDIDATES COMPLETED FAILED }
enum ChunkStatus     { PENDING FETCHING TRANSCRIBING ANALYSING CANDIDATES COMPLETED FAILED SKIPPED }
enum CandidateStatus { PROPOSED APPROVED REJECTED RENDERED RENDER_FAILED }
enum RenderStatus    { QUEUED RENDERING DONE FAILED }
enum ApprovalKind    { MODAL_SECTION GEMINI_SECTION EVAL_RUN }

model Source {
  id              String        @id @default(cuid())
  userId          String
  kind            SourceKind
  storageMode     StorageMode
  status          SourceStatus  @default(CREATED)

  url             String?
  providerId      String?       // youtube video id / twitch vod id
  title           String?
  channel         String?
  thumbnailUrl    String?
  durationSec     Int?
  width           Int?
  height          Int?
  fps             Float?
  sizeBytes       BigInt?       // convert with Number() at the API edge
  language        String?

  brief           String?       // optional "find the funniest moments"
  category        String?       // gaming|podcast|interview|movie|educational|documentary|unknown
  targetClips     Int           @default(5)
  minClipSec      Int           @default(20)
  maxClipSec      Int           @default(45)
  aspect          String        @default("9:16")
  sectionSec      Int           @default(7200)   // 2 h, so 7 h = 4 sections / 42 chunks
  chunkSec        Int           @default(600)
  overlapSec      Int           @default(30)
  maxPerChunk     Int           @default(3)
  maxCandidates   Int           @default(40)

  costCapUsd      Decimal       @default(0.10) @db.Decimal(10,4)
  spentUsd        Decimal       @default(0)    @db.Decimal(10,4)
  rightsConfirmedAt DateTime?
  sourceDeletedAt DateTime?
  lastError       String?
  createdAt       DateTime      @default(now())
  updatedAt       DateTime      @updatedAt

  user       User        @relation(fields: [userId], references: [id], onDelete: Cascade)
  sections   Section[]
  chunks     Chunk[]
  candidates Candidate[]
  approvals  Approval[]
  artifacts  Artifact[]
  audit      AuditEvent[]

  @@unique([userId, kind, providerId])   // re-adding the same URL is idempotent
  @@index([userId, status])
}

model Section {
  id            String        @id @default(cuid())
  sourceId      String
  index         Int
  startSec      Int
  endSec        Int
  status        SectionStatus @default(PENDING)
  candidateCount Int          @default(0)
  scannedAt     DateTime?
  lastError     String?

  source  Source  @relation(fields: [sourceId], references: [id], onDelete: Cascade)
  chunks  Chunk[]
  approvals Approval[]

  @@unique([sourceId, index])
}

model Chunk {
  id            String      @id @default(cuid())
  sourceId      String
  sectionId     String
  index         Int
  startSec      Int
  endSec        Int

  status        ChunkStatus @default(PENDING)
  attempts      Int         @default(0)
  runId         String?     // worker run handle for resume
  lastError     String?

  audioKey      String?
  audioDurationSec Float?
  audioBytes    Int?
  transcriptKey String?
  transcriptHash String?
  wordCount     Int?
  sceneCount    Int?
  rmsPeak       Float?

  startedAt     DateTime?
  verifiedAt    DateTime?
  completedAt   DateTime?

  source  Source  @relation(fields: [sourceId], references: [id], onDelete: Cascade)
  section Section @relation(fields: [sectionId], references: [id], onDelete: Cascade)
  candidates Candidate[]

  @@unique([sourceId, index])
  @@index([status, startedAt])
}

model Candidate {
  id          String          @id @default(cuid())
  sourceId    String
  chunkId     String

  startSec    Float
  endSec      Float
  hook        String
  title       String
  description String
  category    String
  score       Float           @default(0)
  scores      Json            // per-signal breakdown
  evidence    Json            // transcript span, audio, visual, chat, model rationale

  status      CandidateStatus @default(PROPOSED)
  rank        Int?
  dedupeGroup String?
  mergedIntoId String?
  userStartSec Float?
  userEndSec   Float?

  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  source  Source  @relation(fields: [sourceId], references: [id], onDelete: Cascade)
  chunk   Chunk   @relation(fields: [chunkId], references: [id], onDelete: Cascade)
  feedback Feedback[]
  renderJobs RenderJob[]
  clips   Clip[]

  @@index([sourceId, status, score])
}

model Feedback {
  id          String   @id @default(cuid())
  candidateId String
  action      String   // ACCEPT | REJECT | NUDGE | RERATE
  fromStart   Float?
  fromEnd     Float?
  toStart     Float?
  toEnd       Float?
  reason      String?
  createdAt   DateTime @default(now())
  candidate   Candidate @relation(fields: [candidateId], references: [id], onDelete: Cascade)
}

model RenderJob {
  id           String       @id @default(cuid())
  candidateId  String
  status       RenderStatus @default(QUEUED)
  outputKey    String?
  durationSec  Float?
  width        Int?
  height       Int?
  attempts     Int          @default(0)
  error        String?
  startedAt    DateTime?
  completedAt  DateTime?
  candidate    Candidate    @relation(fields: [candidateId], references: [id], onDelete: Cascade)
  @@index([status])
}

model Approval {
  id                 String       @id @default(cuid())
  sourceId           String
  sectionId          String?
  kind               ApprovalKind
  operation          String       // e.g. "transcribe section 2 on L40S"
  estimatedCostUsd   Decimal      @db.Decimal(10,4)
  estimatedRuntimeSec Int
  approvedAt         DateTime?
  approvedBy         String?
  consumedAt         DateTime?
  note               String?
  source   Source   @relation(fields: [sourceId], references: [id], onDelete: Cascade)
  section  Section? @relation(fields: [sectionId], references: [id], onDelete: Cascade)
  @@index([sourceId, kind, consumedAt])
}

model QuotaLedger {
  id          String   @id @default(cuid())
  provider    String   // gemini | modal
  periodStart DateTime // UTC day
  requests    Int      @default(0)
  tokensIn    BigInt   @default(0)
  tokensOut   BigInt   @default(0)
  gpuSeconds  Float    @default(0)
  usdSpent    Decimal  @default(0) @db.Decimal(10,4)
  @@unique([provider, periodStart])
}

model Artifact {
  id        String   @id @default(cuid())
  sourceId  String
  chunkId   String?
  kind      String   // audio | transcript | thumbnail | segment | clip
  s3Key     String
  bytes     BigInt
  sha256    String?
  createdAt DateTime @default(now())
  source    Source   @relation(fields: [sourceId], references: [id], onDelete: Cascade)
  @@index([sourceId, kind])
}

model AuditEvent {
  id        String   @id @default(cuid())
  sourceId  String?
  actor     String   // operator | system
  action    String
  detail    Json
  createdAt DateTime @default(now())
  source    Source?  @relation(fields: [sourceId], references: [id], onDelete: SetNull)
}
```

Additive change to `Clip`:

```prisma
model Clip {
  // ...existing fields...
  candidateId String?
  candidate   Candidate? @relation(fields: [candidateId], references: [id], onDelete: SetNull)
}
```

**Idempotency guarantees encoded in the schema**

| Risk | Guard |
|---|---|
| Duplicate source from re-pasting a URL | `@@unique([userId, kind, providerId])` |
| Duplicate chunk processing | `@@unique([sourceId, index])` + CAS claim on status |
| Duplicate candidates from retry | delete-then-insert per `chunkId` inside one transaction, keyed by `(startSec, endSec)` |
| Double credit deduction | credit change is a single step keyed on `RenderJob.id`, recorded in `AuditEvent` |
| Double Modal spend | `Approval.consumedAt` set atomically before dispatch; second dispatch aborts |
| Double Gemini spend | `QuotaLedger` increment inside the same transaction that records the request |

---

## 6. Worker contracts

All endpoints under `/v1`, bearer `AUTH_TOKEN` (already exists), all return within ~30 s.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/v1/probe` | `{kind, url}` | `SourceMeta` or `UnsupportedSource` |
| POST | `/v1/chunks/{chunkId}/scan` | `{sourceId, startSec, endSec, asr: "local"\|"modal"}` | `202 {runId}` |
| GET | `/v1/runs/{runId}` | — | `{state, progress, error, artifacts}` |
| POST | `/v1/runs/{runId}/cancel` | — | `202` |
| POST | `/v1/segments` | `{sourceId, startSec, endSec}` | `{path, proof}` |
| POST | `/v1/render` | `{candidateId, startSec, endSec, captions, outKey}` | `202 {runId}` |
| POST | `/v1/second-pass` | `{sourceId, candidateId, startSec, endSec}` | `{frames, descriptors}` |
| GET | `/v1/health` | — | `{ffmpeg, ytdlp, diskFreeMb, asr}` |

Contract notes

- `Idempotency-Key: {chunkId}:{attemptBucket}`; replaying the same key returns the existing `runId` instead of starting new work.
- `SegmentProof` = `{requestedStart, requestedEnd, actualStart, actualEnd, duration, vcodec, acodec}` — **a chunk cannot be marked complete without it**, matching your "verify real timestamps/duration" rule.
- Zod schemas for every payload live in `src/lib/contracts.ts` and are the single source both sides test against.

---

## 7. Source adapters

`ai-podcast-clipper-backend/app/adapters/`

```
base.py         SourceAdapter protocol:
                  probe(url) -> SourceMeta
                  fetch_range(url, start, end, out) -> SegmentProof
                  fetch_chat(url) -> ChatEvent[] | None
                  supports(url) -> bool
registry.py     ordered list, first match wins, rejects unknown providers
upload.py       already-uploaded B2 object; range GET; no download of whole file
youtube.py      yt-dlp -J for metadata; --download-sections for range
twitch.py       public GQL for VOD metadata + chat replay; Helix optional
fixture.py      local file + canned metadata, used by every test
```

Rules enforced in code:

- `probe` refuses if `is_live`, `is_private`, `requires_auth`, `has_drm`, or duration `None`.
- `fetch_range` never requests more than 15 min; asserts output duration within ±2 s.
- Twitch chat: public replay endpoint, cached to B2 as JSON, **silent `None`** on failure → pipeline continues with AV+text. Never an error.
- Helix is **optional**: it needs a free Twitch app registration (client id/secret). Default path uses public GQL for both metadata and chat, so no credentials are required. If you don't want an app registration, Helix stays off permanently.
- Adding a provider = one file + one registry line. No changes to chunking, discovery or rendering.

---

## 8. Chunking, signals, discovery, ranking

### 8.1 Section and chunk math (pure functions, `src/lib/pipeline/layout.ts`)

```
sections = ceil(duration / sectionSec)             // 2 h default
chunks   = ceil(sectionDuration / chunkSec)
chunk n  = [ n*600 - 30 , (n+1)*600 + 30 ] clamped to [0, duration]
```

Every timestamp stored is **global**. Chunk-local timestamps exist only inside the worker and are converted on the way out.

### 8.2 Signals per chunk

| Signal | Implementation | Cost |
|---|---|---|
| transcript + word timings | ASR | gated |
| scene cuts | PySceneDetect `ContentDetector` (installed, 0.6.7.1) | free |
| loudness / peaks / silence | `ffmpeg astats` + `ebur128` | free |
| chat density | Twitch chat bucketed at 5 s | free |
| frame descriptors (second pass only) | 3–5 frames per candidate, passed to Gemini free tier | free |

Signals are **evidence, never proof**. A loud peak alone never promotes a candidate; it is one term in the score and is shown in the review card.

### 8.3 Discovery

One Gemini call per chunk (Node side), per-category prompt selected from `lib/llm/prompts.ts`:

```
gaming        clutch, unexpected death, scream, funny failure, chat spike
podcast       surprising claim, story, argument, joke
interview     revealing answer, disagreement, emotional reaction
movie         reveal, confrontation, memorable exchange
documentary   discovery, turning point, compelling explanation
educational   demonstration, memorable explanation
```

Output contract: strict JSON array, each item `{start, end, hook, title, description, category, signals, confidence}`.
Parsing rejects anything that is not valid JSON after a single repair attempt; a rejected chunk is retried, not silently truncated. No fallback to a cheaper/paid model — if the configured free-tier model fails 3×, the chunk fails and the section pauses.

### 8.4 Validation (`lib/pipeline/validate.ts`) — this is what stops another 7.5 s clip

| Rule | Action |
|---|---|
| `end <= start` | reject |
| outside `[0, source.duration]` | clamp |
| `end - start < minClipSec` | reject (unless source < minClipSec) |
| `end - start > maxClipSec` | trim to nearest sentence boundary |
| start/end not on word boundary | snap to enclosing word |
| starts mid-sentence without a hook | flag `weakHook`, keep but rank down |
| overwrites another approved clip | resolve by score |

### 8.5 Dedupe and ranking

- Cross-chunk merge when time overlap > 50% → keep the higher score, record `mergedIntoId`.
- Category-aware scoring: `score = w1·transcript + w2·audio + w3·visual + w4·chat + w5·modelConfidence + w6·briefMatch`, weights in one config object so they are tunable and testable.
- Diversity: greedy max-marginal-relevance on time distance so 8 clips aren't all from one 3-minute burst.
- Caps enforced at insert: ≤ `maxPerChunk` per chunk, ≤ `maxCandidates` per source.
- Deterministic: same inputs → same ranking. Fully unit-testable without GPU or network.

---

## 9. Review and rendering

### Review UI

`src/app/dashboard/sources/[id]/review/page.tsx`

- Section progress table: `pending / scanning / candidates / completed / failed` with counts.
- Candidate cards: rank, hook, reason, 20-s preview, signal breakdown, category.
- Inline nudge: start/end ±0.5 s / ±2 s, snapped to words; boundary preview plays 3 s either side.
- Approve / reject / edit → writes `Candidate.status` + `Feedback` row.
- Render is **manual per clip** or "render approved (n)", never automatic.

### Rendering

`app/media/render.py`

```
1 adapter.fetchRange(start-1s, end+1s) → proof verified
2 ffmpeg: 1080×1920 blur-fill (reuse existing create_vertical_video logic)
3 ASS subtitles from stored word timings, ≤5 words/chunk, Anton
4 upload clip → B2 clips/{sourceId}/{candidateId}.mp4
5 delete segment + intermediates
6 RenderJob = DONE, Candidate = RENDERED
```

Local only. Modal is never used for rendering. If ffmpeg or the font is missing, the button is disabled with the exact missing item.

---

## 10. Cost and quota guards

`src/lib/cost.ts`

| Operation | Free path | Paid path | Guard |
|---|---|---|---|
| ASR ≤ 20 min | local `small` | — | runtime estimate shown first |
| ASR > 20 min | — | Modal L40S | `Approval` row required, per section |
| Discovery | Gemini free tier | **none** | `QuotaLedger` daily counter |
| Second pass | Gemini free tier | **none** | same ledger |
| Render | local ffmpeg | — | none |
| Storage | B2 ≤ 10 GB | — | preflight + sweeper |

`src/lib/quota.ts` behaviour when a limit is hit:

```
1 stop the chunk/section
2 Source.status = PAUSED_QUOTA
3 UI banner: which provider, which limit, when it resets, what is blocked
4 never retry against a paid endpoint
5 never change the model to a paid-only one
```

Hard stop conditions (throw, do not degrade): estimated spend > `costCapUsd - spentUsd`; approval missing; approval already consumed; `QuotaLedger.usdSpent` > cap.

---

## 11. Zero-GPU development path

Everything below runs today, on a few GB of free space, with **no** GPU, **no** Gemini calls, **no** network media.

| Piece | How |
|---|---|
| Media fixtures | `fixtures/generate.mjs` → ffmpeg `testsrc2` + `sine`, 90 s 640×360, ~4 MB |
| Transcript fixture | hand-written `fixtures/words.json` with realistic timings |
| Adapter | `FixtureAdapter` returns canned metadata + local file |
| Worker | `FakeGateway` implements the same TS interface: 200 ms delays, scripted failures |
| Gemini | `FakeGemini` replays recorded responses keyed by prompt hash |
| Modal | `FakeAsr` returns `fixtures/transcript.json` |
| Rendering | real ffmpeg on the 4 MB fixture (this part is genuinely exercised) |
| Failure injection | `FAIL_AT=transcribe,attempt=2` env flag |

Test runners: Node's built-in `node --test` (as built in Phase 0, zero packages installed) + `pytest` (backend venv, already present). `vitest` is listed in older drafts but was not needed and not installed.

**Phase 0 shipped with no new dependencies.** Phase 1 needs ffmpeg (~150 MB) + Anton (~100 KB); both fit the current disk. `faster-whisper` (~400 MB incl. model, reel + int8) is deferred to Phase 3 and blocked behind the storage gate.

---

## 12. Phases

Each phase: files, tests, exit criteria, spend. **Phase N+1 does not start until Phase N's exit criteria are met.**

### Phase 0 — Foundations (0 GPU, 0 network, 0 spend)

Files
```
prisma/schema.prisma                      + models above
prisma/migrations/*_long_video/           additive only
src/lib/contracts.ts                      zod schemas for every worker payload
src/lib/pipeline/layout.ts                section/chunk math
src/lib/pipeline/validate.ts              clamp/snap/reject rules
src/lib/pipeline/dedupe.ts                overlap merge
src/lib/pipeline/ranking.ts               score + MMR
src/lib/cost.ts                           cost table + cap assertion
src/lib/quota.ts                          ledger + pause semantics
src/lib/disk.ts                           preflight check
src/server/gateway.ts                     typed worker client
scripts/check-tools.mjs                   ffmpeg / font / disk / yt-dlp report
fixtures/**                               generator + canned data
tests/pipeline/*.test.ts                  unit tests
```

Tests
- section/chunk math: 90 s, 20 min, 2 h, 7 h sources; overlap correctness; last-chunk clamping
- validation: 7.5 s rejected, 46 s trimmed, out-of-range clamped, mid-word start snapped
- dedupe: >50% overlap merges, keeps higher score; 49% does not
- ranking: deterministic, cap-respecting, diversity enforced
- cost: cap breach throws; approval-consumed throws
- disk: preflight refuses at 500 MB free

Exit: `npm run test` green; `prisma migrate diff` shows only additive changes; `check-tools` reports honestly.
Spend: **$0**.

### Phase 1 — Async orchestration + real local render (0 GPU)

Files
```
src/inngest/functions/scan-chunk.ts
src/inngest/functions/reconcile-stuck-chunks.ts
src/inngest/functions.ts                  old function kept, gated by FEATURE_SOURCE_V2
app/main.py                               /v1/health, /v1/segments, /v1/render only
app/media/render.py                       port of create_vertical_video + ASS
scripts/install-tools.ps1                 ffmpeg + Anton, pinned versions
```

Tests
- fake worker failing at 40% → chunk retried, no duplicate rows
- kill worker mid-run → reconcile re-enqueues, run resumes
- `step.fetch` executed nowhere above 30 s (assert on code + harness timeout)
- render fixture → 1080×1920, duration within 0.2 s, ASS events ≤5 words

Exit: 90 s fixture goes probe → chunk → transcript(stub) → candidate → approve → **real MP4 rendered locally**.
Spend: **$0**.

### Phase 2 — Ingestion adapters (0 GPU, free network)

Files
```
app/adapters/{base,registry,upload,youtube,twitch,fixture}.py
app/media/ffmpeg.py                       probe + range verify
src/actions/source.ts                     createSource, confirmRights, startScan
src/app/dashboard/sources/new/page.tsx
```

Tests
- probe rejects live / private / DRM / unknown
- range fetch returns duration within ±2 s (local HTTP server fixture)
- chat failure returns `None`, pipeline continues
- adding a provider requires no change outside `adapters/`

Exit: one public YouTube URL and one Twitch VOD probe + fetch a 30 s segment with verified timestamps. Nothing persisted.
Spend: **$0** (bandwidth only).

### Phase 3 — Chunked ASR + resume (GPU gated)

Files
```
app/asr/{base,faster_whisper_engine,modal_engine}.py
modal_transcribe.py                       transcribe-only app; main.py untouched
app/jobs/scan_chunk.py                    state machine
src/inngest/functions/scan-section.ts     per-section approval gate
```

Tests
- local `small` on a 5 min fixture → words, timings, RTF recorded
- kill after transcript write → resume does **0** ASR calls (assert call count)
- Modal path refuses without `Approval` row
- approval consumed twice → second call aborts

Exit: **measured** RTF on L40S batched int8. Gate: ≥40× realtime. If < 25×, the $0.10/source-hour target is not met and we stop and report rather than proceed.

Spend: one bounded Modal run, **requires your approval first** (estimated at ≤ $0.10).

### Phase 4 — Signals + discovery + ranking (free tier)

Files
```
app/media/{scenes,audio_features}.py
src/lib/llm/{gemini,prompts,parse}.ts
src/inngest/functions/discover-chunk.ts
```

Tests
- ≤3 per chunk, ≤40 per source, enforced in DB
- malformed model JSON → chunk fails, no partial insert
- quota exhausted → `PAUSED_QUOTA`, no paid fallback (assert no network call)
- 7 h layout produces 42 chunks and 4 sections

Exit: fixture source produces ranked, deduped, validated candidates with evidence.
Spend: **$0** (fixture responses), then a tiny free-tier smoke test on one short source.

### Phase 5 — Review UI + second pass

Files
```
src/app/dashboard/sources/[id]/page.tsx
src/app/dashboard/sources/[id]/review/page.tsx
src/components/review/{candidate-card,boundary-nudge,section-progress}.tsx
src/actions/review.ts
src/app/api/jobs/[id]/route.ts
```

Exit: approve 3, nudge 1, reject 2 → exact rows in `Feedback`; nothing renders unapproved.

### Phase 6 — Rendering at scale + retention

Files
```
src/inngest/functions/render-clip.ts
src/inngest/functions/sweep-retention.ts
src/lib/storage.ts
```

Exit: 5 approved clips rendered sequentially, peak disk < 700 MB, source deleted per setting, `/v1/health` clean.

### Phase 7 — Evaluation + feedback loop

Files
```
eval/sources.json        approved 8-source list
eval/run.mjs             drives the pipeline unattended
eval/labels.json         human preference labels
eval/report.md           generated
tests/eval/*.test.ts
```

Exit: 8 sources graded, top-3 vs baseline ≥ 70% wins. 7 h run only after that passes.

---

## 13. Dependencies

### Must install before Phase 1

| Dependency | Version | Size | Licence | Why |
|---|---|---|---|---|
| ffmpeg (gyan.dev full) | 7.x, libass enabled | ~150 MB | LGPL/GPL build | audio extract, scenes, render, ASS |
| Anton | OFL | 100 KB | OFL | captions |

### Phase 2

| Dependency | Version | Size | Licence | Why |
|---|---|---|---|---|
| `yt-dlp` (pip) | pin, monthly refresh | ~3 MB | Unlicense | YouTube fetch; breaks often, pin + update cadence |

### Phase 3

| Dependency | Version | Size | Licence | Why |
|---|---|---|---|---|
| `faster-whisper` | pin | ~40 MB wheels | MIT | local ASR, no torch |
| `Systran/faster-whisper-small` int8 | — | ~250 MB | MIT | local model |
| `pytest`, `pytest-asyncio` | dev | small | MIT | backend tests |

### Dev-only (Node)

| Dependency | Size | Why |
|---|---|---|
| `vitest`, `tsx` | ~15 MB | pure-function tests without a browser |

Already present and reused: `scenedetect` 0.6.7.1, `httpx`, `pydantic`, Prisma, `@aws-sdk/*`, `zod`, Inngest, WhisperX/torch (backend venv, untouched).

**Not installed:** MobileCLIP/Amon Hen, WhisperX replacements, QVHighlights, VideoHighlighter code. All licence/size checked, none needed for v1.

---

## 14. Proposed evaluation set (needs your approval)

Nothing here is processed until you approve the list. Each URL will be probed with `yt-dlp -J` first; any that fails the probe is replaced, not worked around.

| # | Slot | Target | Proposed source (unverified) | Tests |
|---|---|---|---|---|
| 1 | Podcast | 90–120 min | Lex Fridman Podcast, any 2 h episode | long monologue, low visual change |
| 2 | Interview | 45–60 min | Channel 4 News / 60 Minutes long-form interview | Q&A boundaries, speaker turns |
| 3 | Movie compilation | ~60 min | Official studio "best scenes" compilation | dramatic beats, music, cuts |
| 4 | Gaming (Twitch) | 90–120 min | Twitch VOD with chat replay | chat spikes, clutch moments |
| 5 | Gaming (YouTube) | ~90 min | YouTube stream archive | no chat → AV+text fallback |
| 6 | Educational | 60–75 min | MIT OpenCourseWare lecture | explanation quality, board work |
| 7 | Documentary | 60–90 min | DW Documentary / free official doc | narrative turning points |
| 8 | Short control | < 5 min | any public < 5 min clip | min-duration clamping |
| 9 | Long stream (later) | ~7 h | Twitch VOD, run only after 1–8 pass | section resume, quota pacing |

Approval needed on three things: **the eight URLs**, **the baseline** (top-3 from the current prompt vs top-3 from the new pipeline), and **who labels** (you, or me labelling first and you spot-checking).

---

## 15. Risks and conflicts (read before approving)

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| 1 | **$0.10/source-hour is not yet proven.** At 20× realtime it is exactly $0.097/h with zero cold-start margin. | high | Phase 3 measures RTF and **stops** if < 25×; no further build until measured |
| 2 | Local CPU ASR cannot meet 1.5× duration for long sources (1–2× realtime for `small`, worse for accuracy). | high | Modal is the only path to the latency target; local is for ≤20 min only |
| 3 | Free space on C: swings by GBs (1.01 GB → 3.82 GB during Phase 0). | high | `preflightDisk()` measures at run time, hard 900 MiB + 256 MiB gate; recommend 4 GB / external drive |
| 4 | Gemini free tier daily limits may make the 9-source eval take days or weeks. | medium | section-level pacing, `PAUSED_QUOTA` resume; no paid fallback |
| 5 | yt-dlp breaks when YouTube changes; Twitch GQL is unofficial. | medium | pinned version + update cadence; chat failure degrades silently; adapters isolated |
| 6 | No source retention → upstream deletion makes approved clips unrenderable. | medium | explicit UI warning + `sourceDeletedAt` shown on each candidate |
| 7 | Inngest dev server state is not durable. | medium | Postgres is source of truth + reconcile cron |
| 8 | B2 10 GB is exceeded the moment a 7 h **upload** is stored. | medium | uploads warn before accepting > 2 GB; sweeper deletes after render |
| 9 | Review gate adds a manual step to every job. | low | accepted by design; it is the training signal |

---

## 16. What I need from you to start

Phase 0 is already built and green (see Appendix A). What is still gated:

1. **Approve the 8-source eval list**, or send replacements. No URL is fetched until you do.
2. **Storage decision:** free ≥ 4 GB on C: (it is 3.7 GB right now and fluctuates), or point me at an external drive.
3. **Confirm** the Phase 1 tool install: ffmpeg + ffprobe + Anton (~150 MB, free). `yt-dlp` is only needed when the URL eval starts.
4. **Approve Phase 1** (async orchestration + one real local render on the 90 s fixture). No Modal, no Gemini.

**No Modal call, no Gemini request, no media download and no eval run happens until you approve that specific operation.**

---

## 17. Reconciliation with existing docs

`LOCAL_SETUP_PLAN.md`, `ENV_SETUP_GUIDE.md` and `LOCAL_RUN_GUIDE.md` describe the working single-shot pipeline. They stay accurate until Phase 1 ships, at which point:

- `LOCAL_SETUP_PLAN.md` gains a "superseded by IMPLEMENTATION_PLAN.md §3" note and keeps the measured 204 s run as the baseline.
- `ENV_SETUP_GUIDE.md` gains the free-tier and approval rules.
- `LOCAL_RUN_GUIDE.md` gains the section/chunk workflow and the resume procedure.

No existing document is deleted. No working code path is removed before its replacement passes tests.

---

## Appendix A — Phase 0 as built (2026-11-21)

Phase 0 is **complete, green, and not applied to Neon**. Nothing was spent, no media was downloaded, no Gemini or Modal call was made, and **no package was installed**.

### Verification

| Check | Command | Result |
|---|---|---|
| Unit tests | `node --test "tests/**/*.test.ts"` | **113 tests, 113 pass, 0 fail** |
| Type check | `tsc --noEmit` | clean (exit 0, whole project) |
| Prisma schema | `prisma validate` with placeholder env | valid — 10 new models, 8 new enums |
| Migration diff | `prisma migrate diff --from-schema-datamodel … --script` (no DB) | additive only, saved to `phase0-migration.sql` |
| Environment report | `node scripts/check-tools.mjs` | reports honestly: ffmpeg/ffprobe/yt-dlp/Anton missing; analysis gate passes at 3.74 GB free |
| New dependencies | `package.json` diff | none |
| Spend | — | $0 |

### Files added or changed

```
prisma/schema.prisma                        + 10 models, + 8 enums, Clip.candidateId (nullable)
phase0-migration.sql                        (parent folder) generated offline, NOT applied
src/lib/contracts.ts                        zod wire contracts, refusal policy, segment proof
src/lib/pipeline/layout.ts                  section/chunk math, clock + range labels
src/lib/pipeline/validate.ts                clamp / snap / reject rules
src/lib/pipeline/dedupe.ts                  >50% overlap merge, keeps higher score
src/lib/pipeline/ranking.ts                 weighted score, per-chunk cap, MMR selection, brief match
src/lib/pipeline/chunk-state.ts             claim / complete / retry / reconcile, idempotency keys
src/lib/pipeline/cost.ts                    L40S table, cap assertion, break-even solver
src/lib/pipeline/quota.ts                   ledger, free-tier policy, pause-never-fallback
src/lib/pipeline/disk.ts                    stage budgets, runtime preflight, concurrency guard
src/lib/pipeline/types.ts                   shared pipeline types
src/server/gateway.ts                       typed worker client interface
src/server/fake-gateway.ts                  in-memory idempotent worker for tests
scripts/check-tools.mjs                     read-only ffmpeg / font / disk / yt-dlp report
fixtures/words.json                         synthetic word timings
fixtures/gemini/discovery.fixture.json      recorded-shape discovery response
fixtures/sources.json                       9 eval slots, URLs null, approvedByOperator false
fixtures/generate.mjs                       ffmpeg-gated media fixture generator (not run)
tests/pipeline/*.test.ts                    10 files, 113 tests
tsconfig.json                               + allowImportingTsExtensions
package.json                                + test, test:pipeline
```

### Deliberate deviations from the plan text

1. **Node's native test runner, not vitest.** Node 24 strips types, so `.ts` tests run directly. That kept the "install nothing" promise and made Phase 0 verifiable on this disk.
2. **`sectionSec` default is 7200, not 5400.** 2 h sections make the 7 h source exactly 4 sections / 42 chunks, which is what the requirements asked for. A non-multiple would leave a 1-chunk stub section.
3. **Ten models, not nine.** `AuditEvent` is separate from `Artifact` on purpose: artifacts are files, audit events are not.
4. **`FAILED` is not terminal.** A failed chunk with attempts left is retryable, so `isTerminal()` covers only `COMPLETED`/`SKIPPED` and `isFailed()` is separate. Conflating them silently dropped retries.
5. **`reconcile()` leaves never-started `PENDING` rows alone.** The scheduler owns those; the reconciler only rescues work that started and went quiet.
6. **Error classes use explicit field assignment.** Node's type-stripping rejects TS parameter properties (`constructor(readonly x: string)`), so that syntax must not be reintroduced in files the test runner loads.
7. **`quota.ts` owns `TierViolationError` as well as spend decisions**, so the "free tier only, never auto-upgrade" rule is enforced in one place rather than at each call site.

### Measured disk during Phase 0

Free space on C: was **1.01 GB** when Phase 0 started and **3.82 GB** when it finished. Windows released pagefile and temp allocations in between; the frontend folder itself is 866.8 MB, dominated by `node_modules`. Phase 0's own footprint is **~50 KB** of tests and fixtures.

Because that number moves by gigabytes, `preflightDisk()` measures at run time instead of trusting a constant. At 1.01 GB the analysis gate failed by ~122 MB; at 3.74–3.82 GB it passes with ~2.6 GB headroom. Nothing about that makes a 10–20 GB whole-source download possible, and nothing in the design attempts one.

### Known gaps carried into Phase 1

- `src/inngest/functions.ts` still uses `step.fetch` and still returns `invalid status code: 408`. Replacing it with dispatch-and-poll is Phase 1 work, not done here.
- `fixtures/generate.mjs` has never been executed, because ffmpeg is not installed. No media fixture exists yet.
- The eval URL list is empty by design. Phase 2/3 adapters and the eval itself stay blocked until specific URLs are approved.
- `phase0-migration.sql` is generated but **not applied**. Applying it to Neon is a separate, explicit decision.

