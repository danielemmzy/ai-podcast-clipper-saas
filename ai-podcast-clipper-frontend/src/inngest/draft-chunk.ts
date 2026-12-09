/**
 * `candidates/draft.requested` — turn one verified chunk into reviewable clips.
 *
 * The scan step stops at "the GPU measured this chunk". This function is the
 * next link: it drafts proposals from the stored transcript, grounds them in
 * the measured observations and writes `PROPOSED` rows. It is separate from
 * `scan-chunk` on purpose:
 *
 *   - drafting must not lengthen the GPU step's timeout budget;
 *   - a discovery refusal (no key, no consent, quota exhausted) must not fail a
 *     scan that already cost real money;
 *   - the second pass re-ranks these same rows later with zero ASR, so drafting
 *     has to be idempotent and cheap to retry.
 *
 * Retries are deliberately low. A free-tier quota error is not fixed by trying
 * again a minute later, so the function reports it and stops; the operator can
 * re-emit the event once the quota resets.
 */

import { env } from "~/env";
import { db } from "~/server/db";
import {
  createChatEvidenceService,
  createS3ChatEvidenceObjects,
} from "~/server/chat-evidence";
import { createPrismaGeminiUsageStore } from "~/server/gemini-usage-store";
import { log } from "~/server/log";
import { createProductionSourceRegistry } from "~/server/source-registry";
import {
  createAppDraftService,
  createS3ObjectReader,
  DiscoveryUnconfiguredError,
} from "~/server/draft-wiring";
import { sourceFullyDrafted } from "~/server/finalize-service";
import { s3Bucket, s3Client } from "~/server/s3";

import { inngest } from "./client";

interface DraftChunkEventData {
  chunkId?: unknown;
}

export const draftChunk = inngest.createFunction(
  {
    id: "draft-chunk",
    retries: 1,
    concurrency: { limit: 1 },
  },
  { event: "candidates/draft.requested" },
  async ({ event, step }) => {
    const data = event.data as DraftChunkEventData;
    if (typeof data.chunkId !== "string" || data.chunkId.length === 0) {
      throw new Error(
        "candidates/draft.requested requires a non-empty data.chunkId",
      );
    }
    const chunkId = data.chunkId;

    return step.run("draft-chunk", async () => {
      let service;
      try {
        // Chat evidence was collected right after the chunk's media finished.
        // Reading it here costs no network call and no discovery tokens; a
        // missing object simply leaves the audio/visual signals as they are.
        const chat = createChatEvidenceService({
          db,
          registry: createProductionSourceRegistry().registry,
          objects: createS3ChatEvidenceObjects({
            client: s3Client,
            bucket: s3Bucket,
          }),
        });

        service = createAppDraftService({
          db,
          objects: createS3ObjectReader({ client: s3Client, bucket: s3Bucket }),
          environment: {
            apiKey: env.GEMINI_API_KEY,
            consented: env.GEMINI_ANALYSIS_CONSENT,
          },
          loadChat: (chunkId) => chat.loadChunkChat(chunkId),
          // Every Gemini call is written to the ledger before the draft is
          // returned, so a source's free-tier consumption is visible even when
          // the model proposes nothing.
          onUsage: (usage) =>
            createPrismaGeminiUsageStore(db).record(usage).then(() => undefined),
        });
      } catch (error) {
        if (error instanceof DiscoveryUnconfiguredError) {
          // A configuration refusal is not a transient failure: retrying would
          // burn attempts and change nothing. Report it and stop.
          log.warn({
            event: "draft.unconfigured",
            chunkId,
            fields: { code: error.code },
          });
          return {
            chunkId,
            ok: false as const,
            code: error.code,
            message: error.message,
          };
        }
        throw error;
      }

      const outcome = await service.draftChunk(chunkId);
      if (outcome.ok) {
        log.info({
          event: "draft.completed",
          chunkId,
          sourceId: outcome.value.sourceId,
          fields: {
            accepted: outcome.value.accepted,
            model: outcome.value.model,
          },
        });
        // A draft that finished may have been the source's last one. Ask for the
        // trim only when nothing is still owed, so the review shortlist is not
        // computed twice.
        const complete = await sourceFullyDrafted(db, outcome.value.sourceId);
        if (complete) {
          await inngest.send({
            name: "candidates/finalize.requested",
            data: { sourceId: outcome.value.sourceId },
          });
        }
        return { ok: true as const, ...outcome.value };
      }

      if (outcome.code === "QUOTA_EXHAUSTED") {
        log.warn({
          event: "draft.quota-exhausted",
          chunkId,
          fields: { code: outcome.code },
        });
        return {
          chunkId,
          ok: false as const,
          code: outcome.code,
          message: outcome.message,
          retryAfterSec: outcome.retryAfterSec ?? null,
        };
      }
      if (outcome.code === "NO_CANDIDATES") {
        log.info({
          event: "draft.no-candidates",
          chunkId,
          fields: { code: outcome.code },
        });
        // An honest empty result: the chunk had no self-contained moment. It is
        // still finished, so the source may now be complete enough to trim.
        const draftOwner = await db.chunk.findUnique({
          where: { id: chunkId },
          select: { sourceId: true },
        });
        if (
          draftOwner !== null &&
          (await sourceFullyDrafted(db, draftOwner.sourceId))
        ) {
          await inngest.send({
            name: "candidates/finalize.requested",
            data: { sourceId: draftOwner.sourceId },
          });
        }
        return {
          chunkId,
          ok: false as const,
          code: outcome.code,
          message: outcome.message,
        };
      }
      log.error({
        event: "draft.failed",
        chunkId,
        fields: { code: outcome.code },
        error: outcome.message,
      });
      throw new Error(outcome.message);
    });
  },
);
