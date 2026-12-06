# First controlled GPU run — one 60-second evidence run

Status: **procedure only. Nothing in this document has been executed.** At the
time of writing:

- production (`br-tiny-breeze-bbu61plm`) has the 7 original tables and **none**
  of the 10 Phase 0 pipeline tables or 8 enums;
- `phase0-migration.sql` is reviewed but **not applied**;
- no `Source`/`Section`/`Chunk` fixture row exists and no `Approval` row exists;
- no object is at `sources/source-first60/original` (the `sources/` prefix is
  empty);
- `WORKER_PIPELINE_READY` is unset, so `/v1/health` reports `ready: false`;
- no GPU task has ever been created for this pipeline.

This is the sequence an operator follows **after** the remaining external steps
(snapshot, migration, storage copy, fixture insert, approval insert) are each
separately approved. Do not skip ahead because a step looks harmless.

Read with:

- `docs/PHASE0-MIGRATION-REVIEW.md` — schema audit and target recommendation
- `ai-podcast-clipper-frontend/prisma/migrations/README.md` — migration policy
- `docs/WORKER-MILESTONE-PLAN.md` §6 (cost), §7 (retry/cancel), §10.2 (GPU tests)
- `TICKETS.md` — T-015, T-019, T-020
- `docs/TWITCH-CHAT-VERIFICATION.md` — unrelated chat gate

---

## 0. What this run proves (and what it does not)

Proves, on a real GPU:

1. the worker fetches **only** the requested byte range, not the whole object;
2. audio extraction, transcription, scene/loudness observation and artifact
   upload succeed end to end;
3. the returned `ScanResult` validates against `ScanResultSchema` — including
   `verified`, `audioBytes`, `sceneCount`, `rmsPeak`, `gpuSeconds`,
   `computeSeconds`, `realtimeFactor`, `modelId` and `gpu`;
4. the uploaded `ChunkObservations` object validates against
   `ChunkObservationsSchema` and its timestamps are global;
5. measured spend is recorded **before** the chunk completes;
6. a replay of the same key returns the same run and does not charge again.

Does **not** prove, and must never be reported as proof of:

- production readiness — the audit row is written with
  `productionReady: false`, and the run never sets `WORKER_PIPELINE_READY`;
- throughput (`realtimeFactor` on 60 s is cold-start dominated; T-020 uses a
  10-minute chunk);
- section batching or warm-container reuse (Phase 3);
- URL ingestion (stays disabled);
- live Twitch chat (separate gate, `docs/TWITCH-CHAT-VERIFICATION.md`).

A completed evidence run is **evidence**, not a deployment milestone.

---

## 1. The hard gates

All gates are closed right now. Each one is an external action that needs its
own approval; none is performed by the evidence command itself.

### Gate A — Phase 0 schema exists

The evidence path reads `Source`, `Section`, `Chunk`, `Approval`, `QuotaLedger`
and `AuditEvent` and writes `Chunk`, `QuotaLedger`, `Approval.consumedAt` and
`AuditEvent`. None of those tables exist in production today. If they are
missing, the CLI returns `database-unavailable` with a message that names the
Phase 0 migration — it does not crash. See §2 for the migration sequence.

### Gate B — O-01 is verified (currently **incomplete**)

O-01 is the Modal credit-period fact set. The operator supplied these on
2026-12-06:

| O-01 field | State |
|---|---|
| Plan (e.g. Starter/Team/Enterprise) | **unknown** (not required by the ledger) |
| Included monthly credit | **$30** |
| Displayed billing period | **December 1–31, 2026** |
| Billing timezone | **unknown — do not assume UTC** |
| Exact period start (UTC instant) | **unknown — the date alone does not give it** |
| Renewal | **1st of each month** |
| Dashboard remaining balance | **$28 (authoritative)** |
| Stated current spend | **$0.20** (scope unknown) |
| Internal project cap | **$24** |
| Protected safety reserve | **$6** |

`MODAL_CREDIT_PERIOD_START` must be set to the **exact UTC instant** of the
period start. Two facts are still missing and must not be invented: the billing
timezone and that UTC instant. Until both are established the anchor stays
unset. If it is absent, `createModalDispatchGate` refuses with a ledger reason
and **no dispatch happens** — that is correct, not a bug. Do not set a guessed
date to "make it work", and do not change `MODAL_MONTHLY_CAP_USD` (it defaults
to `24`; any value above `24` throws).

#### B.1 The existing spend is not in the ledger

`monthToDateUsd` sums only this project's `QuotaLedger` rows for the resolved
period. No row exists for December 2026, so the gate reads month-to-date as
`$0.00`; the `$0.20` — and any other workspace spend — is invisible to it. The
ledger has no baseline or opening-balance field. Do not seed it with a guess,
and do not assume the whole workspace spend belongs to this project; the cap
bounds **new project spend**, not the workspace balance.

The dashboard figures are also not one measure: `$30 − $0.20 = $29.80`, while
the dashboard shows `$28`, implying about `$2.00` of workspace spend. Treat
`$28` as authoritative and do not reconcile the gap by assumption.

#### B.2 The $6 reserve is enforced by the gate

`MODAL_PROTECTED_RESERVE_USD` defaults to `$6` in `modal-ledger.ts` and cannot
be lowered; `resolveReserveUsd` throws for any value below `$6`. The effective
project ceiling is `min(cap, dashboardRemaining − reserve)`: with `$28`
remaining, the `$24` cap and the `$6` reserve this is `$22`, not `$24`. The gate
refuses with `reserve-protected` rather than allowing a dispatch that would draw
the dashboard balance into the reserve.

The dashboard balance is not guessed: `MODAL_DASHBOARD_REMAINING_USD` must be
set to the balance read from the Modal dashboard immediately before dispatch
(O-01). When it is absent or invalid the gate refuses
(`dashboard-remaining-unset` / `dashboard-remaining-invalid`) and no dispatch
happens. `MODAL_PROTECTED_RESERVE_USD` may be raised above `$6` but never
lowered, and `MODAL_MONTHLY_CAP_USD` (default `$24`) cannot be raised by an env
file either — the pure evaluator re-checks both.

In-flight dispatches reserve their estimate in the ledger under the
`modal-reserved` provider key before the approval is consumed. Concurrent
dispatch is serialized by a Postgres advisory lock
(`pg_advisory_xact_lock(hashtext('modal-budget-gate'))`), and the reservation is
released only after the measured spend is durable. A crash leaves the hold in
place, which is conservative: it reduces future headroom rather than
under-counting spend.

### Gate C — O-06 approval exists for exactly this run

There is currently **no** `Approval` row, and one cannot be created until Gate A
passes (the row has foreign keys to `Source` and `Section`). The evidence path
will only consume an approval that satisfies **all** of:

- `operation = "modal-evidence-run"` (the evidence operation; normal dispatch
  explicitly excludes it — see §3);
- `sourceId = "source-first60"` and `sectionId = "section-first60"`;
- `consumedAt = null`;
- its `id` equals `approvalId` in the manifest (it does **not** pick "the oldest
  unconsumed one");
- `estimatedCostUsd ≥ 0.034146` and `estimatedRuntimeSec ≥ 63`.

Use `estimatedCostUsd = 0.0342` (four decimals, as the column requires).
`0.0341` is refused because the unrounded estimate is `$0.034146`. Use
`estimatedRuntimeSec = 63`.

The approval is recorded after a human checks the Modal dashboard, so O-06
cannot be satisfied before O-01 is verified.

### Gate D — worker and orchestrator configuration

- `WORKER_GATEWAY=http` (the evidence path has **no fake fallback**).
- `WORKER_URL` and `WORKER_TOKEN` set; the token matches the worker's bearer
  token. A worker with no token refuses every request with `503`; a wrong token
  returns `401`.
- `WORKER_GPU=L40S` (or `T4`), matching the rate the ledger prices
  (`L40S = 0.000542`, `T4 = 0.000164`).
- `WORKER_BUILD_ID` set so `/v1/health` can prove image identity.
- The source audio is already in object storage at
  `sources/<sourceId>/original`. Nothing is fetched from a URL.

The evidence readiness policy deliberately does **not** require `ready`,
`asrRemote` or the four pipeline stages. Those are the facts this run exists to
establish; requiring them here would deadlock the run that proves them. See §3.

---

## 2. Database: Phase 0 migration sequence

Full audit: `docs/PHASE0-MIGRATION-REVIEW.md`. Policy:
`ai-podcast-clipper-frontend/prisma/migrations/README.md`.

**Target:** production is the real target, but never the first apply.
`phase0-migration.sql` adds 10 tables, 8 enums, 13 FKs, 11 indexes and a
nullable `Clip.candidateId`. It is additive and touches none of the 7 existing
tables.

### 2.1 Rehearse on a branch

1. Create a Neon branch from `production` (`br-tiny-breeze-bbu61plm`). The
   branch gets the same data, PostgreSQL version and roles.
2. Rehearse with the script. It applies the DDL **inside one transaction**,
   asserts the catalogue, and rolls back by default. The file has no
   `BEGIN`/`COMMIT` wrapper and is **not idempotent**; a partial apply must roll
   back:

   ```bash
   cd ai-podcast-clipper-frontend
   export REHEARSAL_DATABASE_URL='<branch connection string>'
   npm run db:rehearse:phase0            # plan only; contacts nothing
   npm run db:rehearse:phase0 -- --apply # apply, assert, roll back
   ```

   The script checks all 10 tables, 8 enums (values and order), 11 indexes
   (table and uniqueness), 13 foreign keys (endpoints and `ON DELETE`), every
   Phase 0 column's nullability, and that the existing `User`, `UploadedFile`
   and `Clip` row counts are unchanged. It refuses a URL equal to
   `DATABASE_URL` or one carrying a production identifier.

   Manual fallback (if Node cannot reach the branch):

   ```sql
   BEGIN;
   \i phase0-migration.sql
   COMMIT;
   ```

3. Verify on the branch (the script does this automatically):

   ```sql
   select count(*) from information_schema.tables where table_schema = 'public';
   -- expected 17 (7 existing + 10 new)

   select typname from pg_type where typtype = 'e' order by typname;
   -- expected the 8 Phase 0 enums

   select column_name, is_nullable from information_schema.columns
    where table_name = 'Clip' and column_name = 'candidateId';
   -- expected candidateId | YES

   select count(*) from "User";          -- unchanged
   select count(*) from "UploadedFile";  -- unchanged
   ```

4. To keep the schema on the disposable branch and record the Prisma baseline:

   ```bash
   npm run db:rehearse:phase0 -- --apply --keep --baseline
   ```

   This writes/verifies `0001_phase0_pipeline/migration.sql`, runs
   `prisma migrate resolve --applied`, checks `migrate status`, and fails on any
   `migrate diff` against `prisma/schema.prisma`. It never uses `db push` or
   `migrate dev`.

5. If anything fails, roll back (or let the script roll back), fix the SQL, and
   repeat on a fresh branch. Do not edit production to "repair" a failed apply.

### 2.2 Apply to production

1. Take a Neon snapshot of production (or a named branch) immediately before.
2. Apply the same file inside one transaction, during a quiet window.
3. Create the Prisma baseline so future migrations do not see drift:

   ```bash
   mkdir -p prisma/migrations/0001_phase0_pipeline
   cp ../phase0-migration.sql prisma/migrations/0001_phase0_pipeline/migration.sql
   npx prisma migrate resolve --applied 0001_phase0_pipeline
   npx prisma migrate status
   ```

   `migrate resolve --applied` records the history row **without re-running**
   the SQL. Do **not** run `prisma migrate dev` against production; it can reset
   on drift.

### 2.3 Known gaps (do not fix mid-run)

- When the chunk completes, the key persisted on `Chunk.observationsKey` (added
  2026-12-06) is the input to `candidates/draft.requested`; drafting validates the
  object against `ChunkObservationsSchema` before any proposal is written.
- `Artifact.chunkId` has no foreign key. Treat as a deliberate retention
  decision, documented; do not change it mid-run.

### 2.4 Future migrations

`npm run db:generate` is now `prisma generate`, not a migration. The old script
ran `prisma migrate dev`, which was a footgun. Never run `prisma db push`
against production.

---

## 3. Why a separate evidence path

The normal pipeline refuses to dispatch until every stage is proven. But the
first GPU chunk is what proves those stages. The evidence path is the narrow,
explicitly-approved exception, not a relaxation of normal dispatch:

| Concern | Normal dispatch | Evidence path |
|---|---|---|
| Entry point | Inngest functions | `scripts/evidence-run.ts` only |
| Readiness | requires `ready`, `asrRemote`, all 4 pipeline stages | checks only `ffmpeg`, `ffprobe`, `buildId`, `modelId`, disk |
| Approval scope | excludes `modal-evidence-run` | matches `modal-evidence-run` exactly, pinned by id |
| Scope | event-driven | one source, one section, one chunk, one exact window, one exact attempt |
| Default | dispatch when ready | `--dry-run`; dispatch only with `--execute` |

`createModalDispatchGate` sets `excludeOperation: "modal-evidence-run"` for
normal dispatch, so a normal run can never spend the evidence approval. The
evidence path pins both the operation and the approval id.

The evidence command uses a raw HTTP gateway (no readiness wrapper); its own
`assessEvidenceReadiness` is the only web-side gate. The workflow still owns the
claim, the cost gate, the dispatch, the measured-ledger write and the chunk
commit, and all of its idempotency rules apply unchanged.

---

## 4. The manifest — the one place scope is pinned

`docs/evidence/first60.json`:

```json
{
  "version": 1,
  "operation": "modal-evidence-run",
  "approvalId": "REPLACE_WITH_O06_APPROVAL_ID",
  "sourceId": "source-first60",
  "ownerUserId": "cmwkqe5h60000vng8c6le82un",
  "sectionId": "section-first60",
  "chunkId": "chunk-first60",
  "startSec": 0,
  "endSec": 60,
  "attempt": 1,
  "asr": "modal",
  "durationSec": 60,
  "expected": { "minWordCount": 1, "maxGpuSeconds": 120 }
}
```

The schema refuses:

- an operation other than `modal-evidence-run`;
- a window longer than 60 s, a non-positive window, or `durationSec` not equal
  to `endSec − startSec`;
- a non-positive `attempt`.

`attempt` must equal the chunk's current `attempts + 1`. The chunk starts at
`attempts: 0`, so `attempt: 1`. The workflow's idempotency key is derived as
`<chunkId>:<attempts-after-claim>` = `chunk-first60:1`.

Replace `REPLACE_WITH_O06_APPROVAL_ID` with the real approval id only after the
approval row exists. Commit the manifest so the exact scope is reviewable before
any command is run.

---

## 5. Fixture preparation (all external; not executed)

Run `npm run fixture:first60` from `ai-podcast-clipper-frontend/`. It is
read-only: it HEADs the source and destination keys, and prints the exact
payloads. It never writes, copies, uploads or deletes.

### 5.1 Storage copy (not executed)

| Item | Value |
|---|---|
| Source object | `39f65115-6dc0-4629-a0d5-109599f6dfa2/original.mp4` |
| Destination key | `sources/source-first60/original` |
| Size | `7,552,931` bytes |
| Content type | `video/mp4` |
| SHA-256 | `59a4312fa9768949f6bc2f330e5a381f5b6a810f42716c1950899cac521a5853` |
| Media | H.264 Main 640×360 30 fps, AAC LC 48 kHz stereo, 100.01 s |

Server-side `CopyObject` (`MetadataDirective: COPY`) — no download, no
re-encode. After the copy, verify: identical `ContentLength`; identical SHA-256;
`ffprobe` duration 100.01 s; a `Range` GET of bytes `0–1023` returns `206` with
1024 bytes. Do not overwrite an occupied destination without an explicit
decision.

### 5.2 Exact Prisma records (not inserted)

The ids are deterministic so the manifest and the runbook cannot drift.

```jsonc
// Source
{ "id": "source-first60",
  "userId": "cmwkqe5h60000vng8c6le82un",
  "kind": "UPLOAD",
  "storageMode": "PERSISTED_UPLOAD",
  "status": "READY",
  "durationSec": 100,
  "title": "FaZe Twitch excerpt 05:00-07:00 (640x360, 100s).mp4" }

// Section
{ "id": "section-first60",
  "sourceId": "source-first60",
  "index": 0, "startSec": 0, "endSec": 60,
  "status": "PENDING", "candidateCount": 0 }

// Chunk
{ "id": "chunk-first60",
  "sourceId": "source-first60",
  "sectionId": "section-first60",
  "index": 0, "startSec": 0, "endSec": 60,
  "status": "PENDING", "attempts": 0 }
```

Foreign keys: `Source.userId → User.id`
(`cmwkqe5h60000vng8c6le82un`), `Section.sourceId → Source.id`,
`Chunk.sourceId → Source.id`, `Chunk.sectionId → Section.id`. Insert order is
Source → Section → Chunk.

### 5.3 Exact O-06 approval (not created; needs §2 schema)

```jsonc
{ "sourceId": "source-first60",
  "sectionId": "section-first60",
  "kind": "MODAL_SECTION",
  "operation": "modal-evidence-run",
  "estimatedCostUsd": 0.0342,
  "estimatedRuntimeSec": 63,
  "approvedAt": "<UTC instant you checked the dashboard>",
  "approvedBy": "<your operator identity>",
  "consumedAt": null,
  "note": "O-06 first controlled 60s evidence run, chunk-first60:1" }
```

Then copy the returned `id` into the manifest's `approvalId`.

---

## 6. Dry run — the default

From `ai-podcast-clipper-frontend/`, with `WORKER_GATEWAY=http`, `WORKER_URL`,
`WORKER_TOKEN` and `MODAL_DASHBOARD_REMAINING_USD` set:

```bash
npm run evidence:dry-run -- --manifest ../docs/evidence/first60.json
# equivalent:
node --env-file-if-exists=.env.local scripts/evidence-run.ts \
  --manifest ../docs/evidence/first60.json --dry-run

# the dashboard balance can also be passed explicitly:
node --env-file-if-exists=.env.local scripts/evidence-run.ts \
  --manifest ../docs/evidence/first60.json --dry-run --dashboard-remaining 28
```

It performs every read-only check and then prints the plan:

1. parse and validate the manifest;
2. read the `Source`/`Section`/`Chunk` rows and verify the exact scope,
   ownership, `PENDING` status and `attempts = 0`;
3. call `GET /v1/health` (free; one authenticated request) and apply the
   evidence readiness policy;
4. read the pinned, unconsumed approval and check cost/runtime coverage;
5. run the budget preflight: resolve the period anchor, read measured spend and
   outstanding reservations, and evaluate the cap and `$6` reserve;
6. print the estimate (`$0.034146` / `63 GPU-s`), the budget line and
   `NO DISPATCH OCCURRED.`

A dry run never claims a chunk, never consumes the approval, never calls
`/v1/scan` and never writes to the database. If the tables are missing it
returns `database-unavailable` (a clear refusal, not an exception). If the
approval is absent it returns `approval-unavailable`. If the worker is
unhealthy it returns `worker-not-ready`. If `MODAL_CREDIT_PERIOD_START` or
`MODAL_DASHBOARD_REMAINING_USD` is missing it returns `budget-refused` — the
reserve cannot be enforced without them. All are safe to fix and re-run.

---

## 7. Execute — exactly once

Only after a green dry run, and only with a verified O-01 anchor:

```bash
npm run evidence:execute -- --manifest ../docs/evidence/first60.json
# equivalent:
node --env-file-if-exists=.env.local scripts/evidence-run.ts \
  --manifest ../docs/evidence/first60.json --execute
```

`--execute` adds `MODAL_CREDIT_PERIOD_START` and
`MODAL_DASHBOARD_REMAINING_USD` as requirements and then enters the shared
workflow once:

1. **Claim** the chunk with an atomic compare-and-set on
   `(status, attempts)`. Only one winner; a second process gets `busy`.
2. **Authorize** through the gate: inside the advisory lock it re-reads measured
   spend and outstanding reservations, evaluates the `$24` cap and `$6` reserve,
   writes the estimate as a reservation, and consumes the pinned approval only
   on success. A refusal releases the reservation and no dispatch happens.
3. **Adopt-or-dispatch:** look up `GET /v1/runs/by-chunk/chunk-first60` first;
   adopt an existing run; otherwise `POST /v1/scan` with
   `Idempotency-Key: chunk-first60:1`.
4. **Poll** `GET /v1/runs/<runId>` every 20 s, up to 45 polls.
5. **Record** measured spend **before** the chunk completes, then release the
   reservation and commit.

Rules:

- **Never** re-POST the same key to "hurry it up". A replay returns the same run;
  it never starts a second executor.
- If the dispatch response is lost (timeout/5xx), the workflow calls
  `GET /v1/runs/by-chunk/chunk-first60` before any retry and adopts a found run.
  A retry after a lost response uses the **same** key and cannot create a second
  run.
- A duplicate event or a re-run of the command finds the chunk non-`PENDING` or
  `attempts > 0` and refuses at preflight (`scope-mismatch`). To run again, that
  is a **new** attempt with a new approval and manifest — never a reuse of
  `chunk-first60:1`.
- On completion the command writes an `AuditEvent` with
  `action: "evidence-run"` and `detail.productionReady: false`, then prints
  `production ready: false (this is evidence only)`.

---

## 8. Expected artifacts

On completion, `result.artifacts` must contain:

| Field | Expected |
|---|---|
| `audioKey` | `sources/source-first60/chunks/chunk-first60/audio.wav` |
| `audioDurationSec` | 60 ± the segment tolerance |
| `audioBytes` | `> 0`, equal to the stored object's `ContentLength` |
| `transcriptKey` | `transcripts/source-first60/chunk-first60.json` |
| `transcriptHash` | `sha256:…`, equal to the hash of the uploaded transcript |
| `wordCount` | `> 0` |
| `verified` | `true` — the ffprobe segment proof |
| `observationsKey` | `observations/source-first60/chunk-first60.json` |
| `sceneCount` | `>= 0`; zero is valid for a single-shot or audio-only source |
| `rmsPeak` | `0..1`; `0` only for a genuinely silent chunk |

The uploaded transcript JSON must contain `chunkId`, `sourceId`, `startSec`,
`endSec`, `model`, `words` and a `hash` equal to
`result.artifacts.transcriptHash`. The Node/Python golden fixture is the
contract; a mismatch is a failure, not a warning.

The uploaded observations JSON must validate against `ChunkObservationsSchema`:
`chunkId` matches, every `sceneCuts`/`loudness.atSec` timestamp is **global**
and within the chunk ±2 s, and every `rmsDbfs` is `<= 0`. An invalid object
fails the run before completion and its uploaded keys are deleted.

---

## 9. Measured metrics to record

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

## 10. Cost verification

1. Compute measured USD exactly as the ledger does:
   `round4(gpuSeconds × rate)`, with `L40S = 0.000542` or `T4 = 0.000164`.
2. Read month-to-date before and after. The delta must equal the measured USD
   (to four decimals).
3. Confirm the approval row is now consumed, and that the period key is the
   verified O-01 value — unchanged.
4. Stop if the delta disagrees with the measured USD. An unrecorded or
   double-recorded dispatch is a stop-the-line event: do not run a second chunk
   until it is explained.

---

## 11. Cancellation and rollback

Cancellation is **cooperative** and not a refund.

- `POST /v1/runs/<runId>/cancel` returns `204` whether or not the run exists. It
  sets a flag; the worker checks it between stages and stops further work. It
  cannot interrupt a transcription already running, and it cannot undo GPU
  seconds already spent.
- A cancelled chunk is terminal. To retry, use a **new** attempt key
  `chunk-first60:2` with a new approval and manifest; never reuse `:1`.
- Rollback of the *run*: cancel, wait for a terminal state, and leave persisted
  artifacts in place. Do not delete objects by hand; retention owns that.
- Rollback of the *configuration*: restore the previous `WORKER_GPU` /
  `WORKER_TOKEN` / build id. Do not change the cap or the period.
- If the ledger and the invoice disagree, pause all dispatch and report. Change
  the period anchor only through the documented O-01 process.

---

## 12. Failure matrix

| Symptom | Meaning | Action |
|---|---|---|
| `database-unavailable` | Missing table/column (Prisma `P2021`/`P2022`) | Apply the Phase 0 migration (§2); do not work around it. |
| `scope-mismatch` | Fixture row, ownership, window, status or attempt disagrees | Fix the row to match the manifest; do not edit the manifest to match a wrong row. |
| `worker-unreachable` | Health call failed | Fix `WORKER_URL`/network; no run was created. |
| `worker-not-ready` | `ffmpeg`/`ffprobe`/`buildId`/`modelId`/disk failed | Fix the image or config; do not weaken the policy. |
| `approval-unavailable` | Missing, consumed, wrong id, or too small | Record a new O-06 approval; do not reuse or lower the guard. |
| `budget-refused` | Gate refused: no anchor, cap reached, estimate over remaining | Stop. Fix the gate input; do not retry around it. |
| `401` from worker | Token mismatch | Fix config; no run was created. |
| `400` on dispatch | Validation bug | Fix the request; do not weaken the schema. |
| Dispatch timeout / 5xx | Ambiguous | The workflow looks up by chunk id and adopts; never re-POST blindly. |
| Run `failed` with "not ready" / "not implemented" | Placeholder stage | Stop; deploy the real stage and re-attest. |
| Run `failed` with "ChunkObservationsSchema" | Observation contract violation | Code bug; fix the extractor, do not weaken the schema. |
| Run `failed` with "upload verification" | Stored length ≠ local bytes | Treat as a storage bug; the partial upload is deleted. |
| Run `failed` with "wire contract" | Worker emitted an invalid result | Code bug; artifacts are not uploaded in that case. |
| `verified: false` | Segment proof failed | Chunk must not complete; investigate range extraction. |
| Zero `gpuSeconds` | Measurement bug | Workflow refuses to commit; investigate the clock. |
| Ledger delta ≠ measured USD | Billing bug | Stop all dispatch and report. |

---

## 13. Explicit stop conditions

Stop and report — do not start a second run — if any of these is true:

- The Phase 0 migration has not been rehearsed on a branch and applied to
  production with a snapshot.
- O-01 is unset, or any of plan / included credit / period start / timezone /
  renewal / month-to-date cannot be verified.
- O-06 approval is missing, consumed, or does not cover `$0.034146` / `63 s`.
- The manifest's `approvalId` is still `REPLACE_WITH_O06_APPROVAL_ID`.
- The fixture object is not at `sources/source-first60/original`, or its size /
  SHA-256 / duration do not match §5.1.
- The chunk is not `PENDING` with `attempts = 0`, or any id/window disagrees
  with the manifest.
- `--dry-run` does not print `preflight: OK` and `NO DISPATCH OCCURRED.`
- The measured USD does not match the ledger delta.
- The budget gate reports any of `cap-exceeded`, `reserve-protected`,
  `dashboard-remaining-unset`, `dashboard-remaining-invalid`, `reserve-invalid`
  or a period failure. The month-to-date must not exceed `$24`, and the
  dashboard balance must not be projected to fall below the `$6` reserve
  (effective project ceiling `$22` with O-01).
- Anyone proposes setting `WORKER_PIPELINE_READY=1` **before** the evidence run
  has produced real GPU output. The attestation is an outcome, not a
  precondition.

Only after a completed, green evidence run with matching ledger delta may the
operator consider the §1.1 attestation and a second deploy. Even then, record
it as a milestone — not as full production readiness.

---

## 14. What is still not implemented after this run

- Section-scale / warm-container evidence — Phase 3.
- The 10-minute RTF measurement and the T-020 decision — Phase 2.
- `Chunk.observationsKey` persistence — closed; the column is in the DDL and
  `commitCompleted` writes it, so re-run the rehearsal before applying.
- First-pass candidate drafting on real evidence — implemented
  (`candidates/draft.requested`), exercised only with fakes so far; a real
  Gemini call is part of the evidence run, not of this document.
- URL ingestion (`WORKER_ALLOW_URL_SOURCES` stays unset).
- Live Twitch chat — `docs/TWITCH-CHAT-VERIFICATION.md`.
- The §1.1 attestation and `WORKER_PIPELINE_READY=1` — only after real GPU
  evidence, and as a separate, reviewed change.

---

## Appendix — first deployment record (2026-12-04)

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

`GET /v1/health` with the approved bearer token returned `200`:

- `ready: false`, `asrRemote: false`, all four `pipeline` stages `false`,
  `pipelineSource: "measured"` — the expected pre-attestation refusal;
- `ffmpeg: true` and `ffprobe: true` in the same image the GPU class uses;
- `buildId` equal to the build above, `modelId: "large-v2"`;
- `diskFreeMb: 524283`; `volumeWarm: false` (the web container mounts no volume;
  the GPU class does).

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

**Still unverified at that time (attestation withheld):**

1. WhisperX load and ASR on the L40S — requires starting the GPU class.
2. Live B2/S3 read with Range, and upload to the real bucket — requires external
   storage calls.
3. End-to-end media → ASR → observations → upload on a real 60 s chunk.
4. Offline model load is not enforced: `HF_HUB_OFFLINE` is unset, so a real load
   may contact Hugging Face for metadata even with a warm cache.
