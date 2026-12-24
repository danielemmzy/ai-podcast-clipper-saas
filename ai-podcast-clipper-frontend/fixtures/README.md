# Evaluation sheet workflow

`fixtures/sources.json` is the operator's evaluation plan. It is read-only input
to `npm run eval:report`; the report never fetches a URL, calls Gemini, renders
or writes to the database.

For the exact nine-item set, the human-review steps and a concise labelling
rubric, see [`../docs/EVALUATION-LABELLING-GUIDE.md`](../docs/EVALUATION-LABELLING-GUIDE.md).
As of 2026-12-24 there are zero approved source URLs and zero real labels.

## How to supply real reviewed examples

1. Pick a recording you have the right to process. Set `approved: true`, put the
   public YouTube/Twitch URL in `url`, and add a one-line `rightsNote`.
2. Keep the slot's `category`, `platform` and `targetDurationSec` accurate.
3. After a human has reviewed the source timeline, add `reviewedHighlights`:

   ```json
   {
     "id": "h1",
     "title": "Opening story",
     "startSec": 120,
     "endSec": 165,
     "acceptableStartRange": [115, 125],
     "acceptableEndRange": [160, 170]
   }
   ```

   `startSec`/`endSec` are the ideal window. The optional acceptable ranges
   allow boundary movement. Labels must not overlap and must end after they
   start.
4. Record provenance on the slot: `reviewedBy` (who reviewed it), `reviewedAt`
   (ISO-8601 date/time) and optional `reviewNotes`. The report lists labelled
   slots that lack provenance.
5. Run:

   ```bash
   cd ai-podcast-clipper-frontend
   npm run eval:report
   npm run eval:report -- --json
   npm run eval:report -- --score
   npm run eval:report -- --score --json
   ```

## Validation and duplicate checks

The sheet is validated before any scoring:

- duplicate slot ids are refused (`DUPLICATE_ID`);
- duplicate approved URLs are refused (`DUPLICATE_URL`);
- duplicate reviewed highlight ids within a slot are refused
  (`DUPLICATE_HIGHLIGHT_ID`);
- overlapping or inverted reviewed highlights are refused;
- approved slots need a URL, a rights note and a matching platform;
- `runsOnlyAfter` must name existing slots and cannot point to itself.

Missing labels are reported by slot id and category. A source without reviewed
labels is never scored for precision or recall. The report prints
`insufficient real-world reviewed examples` until at least one real source has
human-reviewed labels.

## Real reviewed candidate labels (`reviewed-labels.json`)
`fixtures/reviewed-labels.json` is the separate store for human labels on real
reviewed candidates. It never mixes with `tests/fixtures/eval-synthetic.json`.

Each label records:

```json
{
  "id": "label-1",
  "sourceRef": "slot:1",
  "candidateId": "cand-...",
  "label": "accepted",
  "reason": "Self-contained story with a clear payoff.",
  "category": "podcast",
  "candidateStartSec": 620,
  "candidateEndSec": 652,
  "reviewedBy": "operator",
  "reviewedAt": "2026-12-19T00:00:00Z"
}
```

Rejected labels can add `"rejectionReason"` (`not-self-contained`, `weak-hook`,
`missing-context`, `off-topic`, `duplicate`, `misleading-title`, `timing-error`,
`rights-concern`, `other`). `candidateStartSec`/`candidateEndSec` are optional
global seconds and must end after they start. Run `npm run eval:workspace` for
the nine-slot human checklist.

- `sourceRef`: the slot reference (`slot:<id>`), source id, or source URL.
- `candidateId`: the candidate row id from the review page.
- `label`: `accepted` or `rejected`.
- `reason`: one line explaining the decision.
- `category`: optional; one of the nine slot categories in `fixtures/sources.json` (`podcast`, `interview`, `movie-compilation`, `gaming-twitch`, `gaming-youtube`, `educational`, `documentary`, `short-control`, `long-stream`).
- `reviewedBy` / `reviewedAt`: required provenance.

Validate, import and export with local files only:

```bash
cd ai-podcast-clipper-frontend
npm run eval:labels                         # validate fixtures/reviewed-labels.json
npm run eval:labels -- --validate path.json
npm run eval:labels -- --import incoming.json            # dry run
npm run eval:labels -- --import incoming.json --apply    # merge into --out
npm run eval:labels -- --export backup.json --apply      # normalised copy
npm run eval:report                         # includes real label summary
npm run eval:report -- --json
```

Rules enforced by `eval:labels` and `eval:report`:

- a file must have `"kind": "real-reviewed-labels"`;
- synthetic fixtures or `"synthetic": true` are refused;
- reason, reviewedBy, reviewedAt, label and candidate id are required;
- duplicate label ids and duplicate `(sourceRef, candidateId)` pairs are refused;
- an import is all-or-nothing: no partial merge and no silent overwrite;
- the report shows real labels, missing labels, runnable/deferred slots and
  separately counted synthetic examples. With zero real labels it reports
  `insufficient-real-world-reviewed-examples` and no precision or recall score.

## Synthetic data stays separate

`tests/fixtures/eval-synthetic.json` is marked `"synthetic": true`. It exists
only to test the matching maths and must never be copied into
`fixtures/sources.json` or `fixtures/reviewed-labels.json` or reported as
real-world quality evidence.
