# Evaluation set and labelling guide

**Status:** 2026-12-24 — **human review required.**
Current state: 9 slots, 0 approved source URLs, 0 human-reviewed highlight
labels, 0 real candidate labels. No precision, recall or acceptance rate is
reported. Synthetic fixtures (`tests/fixtures/eval-synthetic.json`) are test
math only and are excluded from every real metric.

## The exact nine-item evaluation set

The sheet is `ai-podcast-clipper-frontend/fixtures/sources.json`. Do not change
slot `id`, `category`, `platform` or `targetDurationSec`; they define the
evaluation.

| Slot | Category | Platform | Target duration | Extra requirement |
|---|---|---|---|---|
| 1 | `podcast` | youtube | 5,400–7,200 s (90–120 min) | — |
| 2 | `interview` | youtube | 2,700–3,600 s (45–60 min) | — |
| 3 | `movie-compilation` | youtube | 3,000–4,200 s (50–70 min) | — |
| 4 | `gaming-twitch` | twitch | 5,400–7,200 s (90–120 min) | `expectChat: true` |
| 5 | `gaming-youtube` | youtube | 4,500–5,400 s (75–90 min) | — |
| 6 | `educational` | youtube | 3,600–4,500 s (60–75 min) | — |
| 7 | `documentary` | youtube | 3,600–5,400 s (60–90 min) | — |
| 8 | `short-control` | youtube | 60–300 s (1–5 min) | short-source control |
| 9 | `long-stream` | twitch | 24,000–25,200 s (6 h 40 min–7 h) | `expectChat: true`; `runsOnlyAfter: [1..8]` |

All nine items are inside the 7-hour (25,200 s) source ceiling. Slot 9 runs only
after slots 1–8 are complete.

## Legitimate source material

Use only recordings you own or have documented permission to process (for
example your own recordings, or public material whose licence clearly permits
remixing/clipping). Record the reason in `rightsNote` on each slot and set
`approved: true` plus the public URL. Set the top-level `approvedByOperator`
to `true` only when you approve the set. Never invent URLs, rights notes or
labels, and never bypass login, DRM, subscriber walls or platform access
controls. Missing or unavailable Twitch chat replay is a valid outcome; note it
and continue.

## Step 1 — choose and approve the nine sources (human)

For each slot in `fixtures/sources.json`, fill:

```json
{
  "id": 1,
  "category": "podcast",
  "targetDurationSec": [5400, 7200],
  "platform": "youtube",
  "url": "https://<public source URL>",
  "approved": true,
  "rightsNote": "Own recording / written permission / licence name",
  "reviewedBy": "operator-name",
  "reviewedAt": "2026-12-24T00:00:00Z",
  "reviewNotes": "What this source tests"
}
```

Validation refuses duplicate slot ids, duplicate approved URLs and an approved
slot without a URL, rights note or matching platform.

Print the live checklist at any point (read-only):

```bash
cd ai-podcast-clipper-frontend
npm run eval:workspace
npm run eval:workspace -- --json
```

It lists all nine slots, what is still missing and the exact next action for
each one. It never fills in missing data.

## Step 2 — human-review each source timeline (human)

For every source a human must mark the moments that deserve to be clips, using
global seconds. Add `reviewedHighlights` to the slot:

```json
"reviewedHighlights": [
  {
    "id": "h1",
    "title": "Clear story with a payoff",
    "startSec": 620,
    "endSec": 655,
    "acceptableStartRange": [615, 625],
    "acceptableEndRange": [650, 660]
  }
]
```

- Highlights must not overlap and must end after they start.
- Use 20–45 s clips (the product window); optional acceptable ranges allow
  boundary movement.
- Record `reviewedBy` and `reviewedAt` provenance on the slot; do not label a
  source you have not actually reviewed.

## Step 3 — run each approved source through the product

Process the approved sources in the normal operator workflow (upload or URL,
scan, draft, review). Keep the source id and candidate ids from the review
pages. Slot 9 runs only after slots 1–8.

## Step 4 — label real candidates (human)

In `ai-podcast-clipper-frontend/fixtures/reviewed-labels.json`, record one
entry per reviewed candidate:

```json
{
  "kind": "real-reviewed-labels",
  "labels": [
    {
      "id": "label-1",
      "sourceRef": "slot:1",
      "candidateId": "cand-...",
      "label": "accepted",
      "reason": "Self-contained story with a clear payoff and accurate timestamps.",
      "category": "podcast",
      "candidateStartSec": 620,
      "candidateEndSec": 652,
      "reviewedBy": "operator-name",
      "reviewedAt": "2026-12-24T00:00:00Z"
    },
    {
      "id": "label-2",
      "sourceRef": "slot:1",
      "candidateId": "cand-...",
      "label": "rejected",
      "reason": "Starts mid-story and misses the question.",
      "rejectionReason": "missing-context",
      "category": "podcast",
      "reviewedBy": "operator-name",
      "reviewedAt": "2026-12-24T00:00:00Z"
    }
  ]
}
```

Rules: `label` is `accepted` or `rejected`; `reason`, `reviewedBy`,
`reviewedAt`, `candidateId` and `sourceRef` are required; `category` must be one
of the nine categories above; `candidateStartSec`/`candidateEndSec` are optional
global seconds and must end after they start; `rejectionReason` is optional for
an accepted label and recommended for a rejection — one of `not-self-contained`,
`weak-hook`, `missing-context`, `off-topic`, `duplicate`, `misleading-title`,
`timing-error`, `rights-concern`, `other`. Duplicate ids and duplicate
`(sourceRef, candidateId)` pairs are refused; imports are all-or-nothing.

### Labelling rubric (apply consistently)

Accept a candidate when all are true:

- It works without setup: a complete story, question/answer, claim, punchline,
  reaction or self-contained explanation.
- The start and end seconds match the real transcript moment; no invented
  quotes or events.
- Its length is 20–45 s and it stays inside the source.
- It is not a near-duplicate of another accepted candidate in the same source.

Reject it when the clip starts mid-thought, needs outside context, is truncated
before the payoff, is mostly silence/filler, has wrong timestamps, duplicates a
better candidate, or would breach the source rights or platform rules. Write
one short reason for every rejection.

## Step 5 — validate and report

```bash
cd ai-podcast-clipper-frontend
npm run eval:workspace                    # see remaining human items per slot
npm run eval:labels                       # validate the labels file
npm run eval:labels -- --import incoming.json   # dry run merge
npm run eval:report                       # human-readable readiness
npm run eval:report -- --json             # machine-readable
npm run eval:report -- --score            # metrics only after real labels exist
```

Metrics are printed only when real labels exist. With zero real labels the
report says `insufficient real-world reviewed examples` and reports no
precision, recall or acceptance rate.

## Remaining human action

A human must (1) select and approve the nine legitimate source URLs with
rights notes, (2) review each source timeline and add `reviewedHighlights` with
provenance, and (3) label the real candidate outputs as accepted or rejected
with reasons. Until then, the evaluation has no real-world labels, all nine
label slots are reported missing, and no quality claim is possible.
