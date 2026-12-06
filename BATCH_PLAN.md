# Batch plan

Dependency-aware grouping of the remaining tickets. Written after **M2**
(`52cbe15`), which closed T-005 and T-006.

The rule this file encodes: stop only for money, missing operator input, or a
risk that needs authorisation. Everything else proceeds in the largest batch
that is safe to land together.

---

## 1. Dependency graph (only what is not done)

```
M1 (T-000..T-004) ......................... DONE
M2 (T-005, T-006) ......................... DONE
                                            |
        +-----------------------------------+-----------------------------------+
        |                                   |                                   |
        v                                   v                                   v
  BATCH A: local render              BATCH B: worker client            BATCH C: ingestion
  T-007 renderer core                T-016 gateway HTTP client         T-011 adapter registry
    |                                T-017 health + pre-dispatch        (+ fixture adapter)
    +--> T-008 captions (O-03)       T-018 persist transcripts once
    +--> T-009 ffprobe verify        T-019 $24 ledger + gate (O-01)
        |                                   |
        +--> T-010 upload+cleanup            +--> T-021 signals --> T-022 Gemini --> T-023 rank
                                                    |
                                                    v
                                            T-024 review UI --> T-025 approval --> T-026 second pass
                                                    |
                                                    v
                                            T-027 sequential queue --> T-028 retention --> T-029 B2 guard
                                                    |
                                                    v
                                            T-030 eval (O-02) --> T-031 7 h stream
```

T-014 (upload source UI) hangs off T-011 and is independent of B and C.

## 2. Why these groupings

| Batch | Tickets | Shared machinery | Why they can land together |
|---|---|---|---|
| **A** | T-007, T-008\*, T-009, T-010 | `tools/ffmpeg`, `temp.ts`, `disk.ts`, `RenderRequest`, `RenderJob` | One code path: plan → spawn → probe → upload → clean. Splitting them leaves a renderer nobody can verify or store. |
| **B** | T-016, T-017, T-018, T-019 | `WorkerGateway`, `contracts.ts`, `chunk-store.ts`, `cost.ts`, `quota.ts`, `Approval`/`QuotaLedger` | One wire format, one set of fakes, one dispatch gate. A gateway without a ledger can spend money; a ledger without a gateway has nothing to gate. |
| **C** | T-011, T-014 | `contracts.ts` probe types, registry | Registry first, upload adapter second; both are offline-testable. |
| **D** | T-021, T-022, T-023 | chunk evidence, candidate caps | Needs real transcripts (Batch B + a GPU run). |
| **E** | T-024, T-025, T-026 | review UI, `Feedback`, `Approval` | Needs candidates from D. |
| **F** | T-027, T-028, T-029 | render queue, retention, B2 guard | Needs A and E. |
| **G** | T-030, T-031 | eval harness | Needs F and O-02. |

\* T-008's ASS generation and font resolution land in A; the burn test needs
the font (O-03), so the burn is gated, not stubbed.

The remaining worker work (T-015/T-019/T-020/T-021) is sequenced separately in
[`docs/WORKER-MILESTONE-PLAN.md`](docs/WORKER-MILESTONE-PLAN.md). Phase 0 is
offline and needs no approval; the first GPU run needs O-01 and O-06. **Phase 0
is now implemented and tested offline** (contracts, workflow order, ambiguous
dispatch adoption, producer, `chunk_worker.py` lifecycle, `worker_pipeline.py`
media/ASR/observation/upload stages, separate `modal_chunk_worker.py` app); the
GPU app is packaged but not deployed, so no chunk has run.

## 3. Batching rules

1. One migration per batch at most, and only when the batch needs it. A and B
   need none: every field already exists in `schema.prisma`.
2. New modules reuse the existing ports (`WorkerGateway`, `ChunkRunStore`,
   `S3Client`) instead of inventing parallel abstractions.
3. Tests use the real FFmpeg pair for exactly one synthetic fixture, and fakes
   for everything network- or GPU-shaped.
4. Full suite + `tsc --noEmit` + `next build` at the end of each batch, once.
5. Ticket status and result text are updated as part of the batch, not after.

## 4. Operator inputs and the exact question each one answers

| ID | Needed for | What I need from you | Guess I will not make |
|---|---|---|---|
| O-01 | T-019 boundary | Modal dashboard → workspace billing/settings: the plan name, the included-credit amount, and the **exact current period start and renewal date** as displayed (plus the timezone shown). Say whether credits reset on the 1st or on an account-anniversary date. **Partially supplied 2026-12-06:** $30 monthly credits, Dec 1–31 2026, $0.20 stated spend, $28 dashboard remaining (authoritative), renews on the 1st, $24 project cap, $6 reserve. **Still missing:** billing timezone and the exact UTC period start; do not assume UTC. | "It is probably the 1st of the month." |
| O-02 | T-030 | 8 URLs, each ≤2 h, with duration, language, and a one-line rights statement per URL. Must be public, not live, not members-only, not DRM. | Any URL, or "use something public". |
| O-03 | T-008 burn | Approval to fetch **one** file, `Anton-Regular.ttf` + `OFL.txt`, from the google/fonts repository, pinned by SHA-256 (~150 KB). | Substituting a system font. |
| O-05 | T-012/T-013 | **Installed 2026-11-30** — pinned `yt-dlp` Windows x64 binary at `tools/yt-dlp/yt-dlp.exe` (22.53 MiB, SHA-256 `622ed480…e5c` verified, `--version` 2026.11.23). The adapters, range argv, binary resolver and fake-runner tests were already built; URL ingestion stays off until the runner is wired and a real range is tested. **Approval/installation record: [`docs/O-05-YTDLP-APPROVAL.md`](docs/O-05-YTDLP-APPROVAL.md), [`tools/yt-dlp/MANIFEST.json`](tools/yt-dlp/MANIFEST.json) and [`tools/yt-dlp/INSTALL.txt`](tools/yt-dlp/INSTALL.txt)**. | Shelling out to an unpinned download. |
| O-06 | T-015/T-020/T-030 | Explicit approval per real Modal dispatch (GPU, costs money). Every dispatch also needs the dashboard confirmation row required by T-019. | Any dispatch on the assumption that a previous yes covers it. |

## 5. Cost and disk envelope per batch

| Batch | Modal | Local CPU | Network | Disk (new bytes) |
|---|---|---|---|---|
| A | none | a few seconds per fixture render | none | < 10 MiB (`in` + `out` fixtures) |
| B | none | none | none (fake HTTP server on loopback) | < 1 MiB |
| C | none | none | none | < 1 MiB |
| D | **bounded, needs approval** | none | Gemini free tier | per chunk |
| E–F | none | render time | B2 writes | 160 MiB working set |
| G | **bounded, needs approval** | none | B2 + Gemini | per source |
| H | none | none | none | < 1 MiB |

The $24 cap (T-019) is not touched by A, B or C.

## 6. Status

| Batch | State |
|---|---|
| A | **done** — T-007, T-009, T-010 complete; T-008 built but the burn waits on O-03 |
| B | **done** — T-016, T-017, T-018 complete; T-019 built and tested but pauses at the boundary until O-01 |
| C | **done** — T-011 and T-014 (intake) complete. T-012/T-013 real fetch integration complete (2026-11-30): yt-dlp `-J` mapping, typed failure classification, pure `yt-dlp-sections` plan, mono-16 kHz range argv with the exact portable `--ffmpeg-location`, a spawn runner and spawn fetcher, ffprobe verification (mono, 16 kHz, ±2 s), disk-reserve/output-cap enforcement, partial-file cleanup, and an optional Twitch GraphQL chat port with half-open window counts. Real YouTube and Twitch ranges were fetched and verified. Twitch chat now has mocked coverage for 429, timeout/abort, cursor edges, `maxPages` and non-JSON bodies, plus the Client-ID handling note in `docs/TWITCH-CHAT-VERIFICATION.md`. The default registry still refuses both URL kinds; enabling ingestion is a separate approval. 714 tests, typecheck clean |
| D | **offline slice done** — T-023 complete; T-021 contract/interpretation and T-022 client/parser/quota latch/caps complete. Remote extraction waits on O-06; the live Gemini call waits on an operator key plus the consent UI and transactional store. 461 tests, typecheck and build clean |
| E | **done** — T-024 and T-025 complete: candidate write planning with the 40-per-source cap, transactional review feedback, word-snapped nudges from stored transcripts, a source review page with real section/chunk state, and a once-only approval gate. The render queue itself is T-027. 499 tests, typecheck and build clean |
| F | **T-027, T-028 and T-029 done offline** — durable sequential queue (claim + job in one transaction), pure planner with stale recovery and a disk pause that never claims, preflight before the approval is consumed, captions from the stored transcript, presigned `source-original` seeking, and review UI render/queue controls. T-028 adds a per-source retention planner (app-owned keys only, idle-source gate, age window), an owner-scoped store, an object-before-row confirmed sweep with per-item failures and a 200-item cap, and a review panel plus the URL-source irreversibility banner. T-029 adds a pure 10 GB B2 budget, account usage and per-source prunable reporting, an enqueue refusal before an approval is consumed, and an upload-time size check. 606 tests, typecheck and build clean. A real clip still needs O-03 (Anton); URL sources are now wired and fetch-verified, but activation awaits explicit approval |
| G | blocked on O-01..O-03 and O-06; URL ingestion is wired and verified but still disabled pending explicit approval |
| H | **T-026 done offline** — a pure second-pass planner that rebuilds drafts from the stored `PROPOSED` evidence and re-runs the same validation, per-chunk cap, de-dupe, ranking and source-cap path; a zero-ASR guarantee by construction (no dispatch port; a missing verified transcript refuses the pass); an owner-scoped reader, a service that refuses busy/undurationed/invalid sources before any write, and a review-page "Re-rank from stored evidence" action. `saveSelection` now accepts `rewriteChunkIds`, so a chunk that loses every proposal is cleared too. No Gemini call: producing moments that were never stored needs a discovery pass. 637 tests, typecheck and build clean |
| G (drafting) | **first pass built (2026-12-06)** — the missing hop between "the GPU measured a chunk" and "the operator has clips": `planDrafting` refuses unverified evidence, asks the free-tier Gemini client once per chunk, grounds audio/visual/chat claims in the measured observations, then applies the 3-per-chunk and 40-per-source caps through the existing selector. `Chunk.observationsKey` is persisted, `draft-chunk` runs it as its own Inngest function, and `finalize-source` trims the source to its ranked 3–8 with the same zero-ASR re-ranker, automatically, once every verified chunk is drafted. Gemini consent and key are fail-closed. 896 tests, typecheck and build clean. No live Gemini call, no GPU run and no B2 copy has happened |
