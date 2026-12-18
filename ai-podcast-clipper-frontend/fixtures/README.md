# Evaluation sheet workflow

`fixtures/sources.json` is the operator's evaluation plan. It is read-only input
to `npm run eval:report`; the report never fetches a URL, calls Gemini, renders
or writes to the database.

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

## Synthetic data stays separate

`tests/fixtures/eval-synthetic.json` is marked `"synthetic": true`. It exists
only to test the matching maths and must never be copied into
`fixtures/sources.json` or reported as real-world quality evidence.
