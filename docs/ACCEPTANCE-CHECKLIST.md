# Acceptance checklist — operator V1

> This file records the 2026-12-10 acceptance snapshot. For the current release
gates, migration rehearsal and rollback steps, see `docs/RELEASE-CHECKLIST.md`.

**Last verified:** 2026-12-10, at commit `1e80b21` plus the four preceding
commits from this session.

This file is the honest answer to "is it done". Every line names the evidence
that supports it. Three states are used and they are not interchangeable:

| State | Means |
|---|---|
| **Verified** | Ran, now, and the result is recorded here |
| **Implemented** | Code and tests exist; the live path has not been run in this environment |
| **Blocked** | Cannot be completed without a credential or an approval |

Nothing below is "Verified" because a test passed. Where a live run happened,
the run id or the measured numbers are quoted.

---

## 1. Source ingestion

| Requirement | State | Evidence |
|---|---|---|
| Direct upload: presigned PUT, size/type/format validation, 500 MiB cap, rights confirmation | Verified | `tests/sources/upload-intake.test.ts`, `tests/server/fixture-service.test.ts`; the B2 object for `source-first60` exists at 7,552,931 bytes with a matching ETag (`npm run fixture:verify`, 2026-12-10) |
| Upload confirmation re-HEADs the object and writes one `Artifact` | Implemented | `confirmSourceUpload` + `tests/server/fixture-service.test.ts`; no new upload was made this session |
| YouTube URL: parse, probe metadata, duration ceiling, range fetch | Implemented | `tests/sources/{url,adapters,ytdlp,registry}.test.ts`; real probe + range fetch were verified in an earlier session (T-012) and are re-runnable with `yt-dlp` present |
| Twitch VOD URL: parse, probe, duration ceiling | Implemented | same suites; `docs/TWITCH-CHAT-VERIFICATION.md` records the earlier media verification |
| Twitch chat replay: pagination, 30 s overlap mapping, 429/timeout/unavailable → null | Implemented (mocked) | `tests/sources/twitch-chat.test.ts`, `tests/server/chat-evidence.test.ts` (404 assertions). **No live chat request has been made** |
| Seven-hour ceiling refused before a row is created | Implemented | `sourceDurationProblem` in `actions/sources.ts`, `tests/pipeline/layout.test.ts` |
| Same downstream contract for all three kinds | Verified | one `SourceAdapter` registry; `tests/sources/registry.test.ts` |

**Blocked:** a live Twitch chat run needs `TWITCH_CLIENT_ID` (public app id, no
scopes) plus one approved verification request.

---

## 2. Processing

| Requirement | State | Evidence |
|---|---|---|
| 10-minute chunks, 30 s overlap, 2 h sections, global timestamps | Implemented | `lib/pipeline/layout.ts`, `tests/pipeline/layout.test.ts` |
| Real GPU chunk transcribed | **Verified (one chunk)** | Run `run_11ccd78e6fd30e4f7b8f49ed`, 7.185 GPU-seconds, $0.0039. `chunk-first60` is `COMPLETED`, 195 words, `large-v2` |
| Transcript integrity | **Verified** | Re-read from B2 on 2026-12-10: embedded hash = `Chunk.transcriptHash` = recomputed `transcriptHash()`; all 195 words inside 0–60 s; start order monotonic; every word `end > start` |
| Observations inside the chunk window | **Verified** | 120 loudness samples, 0.25 → 59.75 s, 0.5 s spacing, peak −18.61 dBFS; `rmsPeak` 0.69 matches `(−18.61 + 60) / 60`. No scene cut in this 60 s talking-head source, and `sceneCount` is 0 |
| Overlap de-duplication at the seam | Implemented | `mergeOverlapWords` + `tests/pipeline/transcript.test.ts`; **a second chunk has never been run**, so the seam is proven only by unit test |
| Resume without re-ASR | Implemented | `tests/pipeline/{chunk-retry,reconcile}.test.ts`, `tests/server/render-queue-runner.test.ts` |

---

## 3. Candidate generation

| Requirement | State | Evidence |
|---|---|---|
| Gemini client, strict schema, no paid fallback, quota latch | Implemented | `lib/pipeline/discovery.ts`, `tests/pipeline/discovery.test.ts` |
| 20–45 s windows, ≤3 per chunk, ≤40 per source, 3–8 target | Implemented | `lib/pipeline/{selection,ranking,finalize}.ts` + tests |
| Chat evidence used when present, absent is not an error | Implemented | `withChatEvidence`, `tests/pipeline/chat-evidence.test.ts` |
| Usage written to the quota ledger | Implemented | `server/gemini-usage-store.ts`, `tests/server/gemini-usage-store.test.ts` |
| Live drafting | **Blocked** | needs `GEMINI_API_KEY` and `GEMINI_ANALYSIS_CONSENT=true`; both are unset, and drafting refuses cleanly (`NO_API_KEY` / `NO_CONSENT`) |

---

## 4. Operator review

| Requirement | State | Evidence |
|---|---|---|
| Source, section, chunk and candidate state from the database only | Verified | `listReview` scopes by owner; 404 for another account's source (`app/not-found.tsx`) |
| Approve / reject / nudge with word-boundary snapping | Implemented | `lib/pipeline/review.ts`, `server/candidate-store.ts`, `tests/pipeline/review.test.ts` |
| No automatic approval; render refuses an unapproved candidate | Implemented | `assertRenderable`, `claimForRender` compare-and-set, `tests/server/candidate-store.test.ts` |
| Every decision persists a `Feedback` row | Implemented | `applyReview` transaction + tests |
| Second pass re-ranks with zero ASR | Implemented | `tests/pipeline/second-pass.test.ts`, `tests/server/second-pass-store.test.ts` |

---

## 5. Rendering and download

| Requirement | State | Evidence |
|---|---|---|
| 1080×1920, H.264/AAC, `+faststart`, cover-crop, duration ±0.2 s | Verified | Real-encoder fixture render in `tests/server/render-fixture.test.ts` probes the file it wrote |
| ffprobe checks container, size, streams, duration before `DONE` | Implemented | `tests/server/ffprobe.test.ts`, `tests/server/render-job-store.test.ts` |
| Captions ≤5 words, ≤2 lines, clip-relative timings | Verified | `tests/pipeline/ass.test.ts`, `tests/pipeline/caption-events.test.ts` |
| Caption burn on Windows (filter escaping) | Verified | real-encoder test with an injected system face; fix in `f4edfc0` |
| Anton font | **Blocked (O-03)** | not downloaded, not substituted; the renderer refuses a captioned render without it |
| Upload to private B2, verify size + ETag, then delete temp | Implemented | `tests/server/render-upload.test.ts`; no real clip uploaded |
| Download | Verified | `getCandidatePlaybackUrl` signs a one-hour URL only for an owned candidate with a `DONE` render (307 to `/login` when signed out) |

---

## 6. Orchestration, quota and security

| Requirement | State | Evidence |
|---|---|---|
| Inngest chain: source → chunk → draft → finalize → review | Implemented | `tests/pipeline/{producer,scan-run,scan-start}.test.ts`, `tests/e2e/*` |
| One chunk at a time, no duplicate dispatch on retry | Implemented | claim compare-and-set, `tests/pipeline/scan-run.test.ts` |
| $24 cap / $6 reserve / $22 ceiling / 30-minute balance | Verified | `lib/pipeline/{billing,modal-ledger}.ts` tests; `/dashboard/usage` renders the same numbers |
| Anchor `2026-12-01T00:00:00Z` | Verified | `MODAL_CREDIT_PERIOD_START` is set in `.env.local`; the period resolves to 2026-12-01 → 2027-01-01 |
| `WORKER_PIPELINE_READY` | Correctly off | the worker reports all four stages false; `/api/health` reports `pipeline: degraded`, never ready |
| Public signup closed | Implemented | `lib/pipeline/operator-access.ts`, `tests/pipeline/operator-access.test.ts` |
| Ownership in every query | Verified | `tests/server/playback-service.test.ts`, `tests/server/clips-service.test.ts`, `listReview` |
| No secrets in logs or health output | Verified | `redactText` in the logger and in every probe message; `tests/pipeline/log.test.ts` |
| `/api/health` | **Verified live** | 2026-12-10: `{"status":"degraded","ready":false}` with `database:ok,storage:ok,inngest:ok,worker:ok,pipeline:degraded` while Neon was reachable |

---

## 7. What must happen before "production ready"

1. **A real captioned clip.** Blocked on O-03 (Anton). Until one clip is encoded
   with real captions and played back, the caption path is mechanically verified
   only.
2. **One live Gemini draft.** Blocked on the operator key + consent. Until then
   candidate quality is unmeasured.
3. **One live Twitch chat fetch.** Blocked on `TWITCH_CLIENT_ID`.
4. **The eight-source evaluation.** Blocked on O-02 (approved URLs). The harness
   is ready: `npm run eval:report` validates the sheet, `--score` grades whatever
   has run.
5. **A second chunk**, to prove the 30 s overlap merge against real ASR output
   rather than a fixture.

Nothing in this list can be satisfied by code alone; each needs a credential or
an approval.

---

## 8. How to re-run the verification above

```bash
cd ai-podcast-clipper-frontend
npm test                 # 1356 tests
npx tsc --noEmit         # type check
npm run build            # production build
npm run worker:health    # read-only worker report
npm run fixture:verify   # read-only B2 + Neon fixture check
npm run evidence:budget  # read-only ledger/budget arithmetic
npm run eval:report      # validate the evaluation sheet
curl -s localhost:3000/api/health
```
