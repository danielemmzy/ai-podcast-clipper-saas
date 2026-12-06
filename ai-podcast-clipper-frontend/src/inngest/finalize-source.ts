/**
 * `candidates/finalize.requested` — trim a fully drafted source to its best few.
 *
 * Emitted by `draft-chunk` once no chunk of the source still owes a draft. It
 * runs the same zero-ASR re-rank the review page exposes manually, so the
 * operator opens a source that already shows a ranked shortlist instead of forty
 * proposals.
 *
 * A refusal here is not an error: a source still scanning, or one whose evidence
 * is gone, simply is not trimmed yet. The function reports the reason and stops,
 * because retrying cannot make a busy source idle any faster than the scan will.
 */

import { db } from "~/server/db";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { createFinalizeService } from "~/server/finalize-service";

import { inngest } from "./client";

interface FinalizeEventData {
  sourceId?: unknown;
}

export const finalizeSource = inngest.createFunction(
  {
    id: "finalize-source",
    retries: 1,
    concurrency: { limit: 1 },
  },
  { event: "candidates/finalize.requested" },
  async ({ event, step }) => {
    const data = event.data as FinalizeEventData;
    if (typeof data.sourceId !== "string" || data.sourceId.length === 0) {
      throw new Error(
        "candidates/finalize.requested requires a non-empty data.sourceId",
      );
    }
    const sourceId = data.sourceId;

    return step.run("finalize-source", async () => {
      const candidateStore = createPrismaCandidateStore(db);
      const service = createFinalizeService({
        db,
        saveSelection: (input) => candidateStore.saveSelection(input),
        audit: async (record) => {
          await db.auditEvent.create({
            data: {
              sourceId: record.sourceId,
              actor: record.actor,
              action: record.action,
              detail: record.detail as never,
            },
          });
        },
      });

      const outcome = await service.finalizeSource(sourceId);
      if (outcome.ok) return outcome;
      // Typed refusals are states, not exceptions: a busy or partially drafted
      // source is expected during a scan and must not burn retries.
      return outcome;
    });
  },
);
