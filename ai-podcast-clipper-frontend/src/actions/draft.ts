"use server";

/**
 * Retry first-pass drafting for a source whose chunks still owe it.
 *
 * Drafting can fail for reasons a scan never sees — a Gemini quota pause, a
 * transient model error, a missing consent that is later granted. The scan that
 * paid for the GPU run is kept; only drafting is unfinished, and the source
 * cannot finalize until every verified chunk has a `draftedAt`. This action is
 * the operator's recovery for that state.
 *
 * It emits `candidates/draft.requested` only for chunks that are verified and
 * still owed drafting, per the same rule the finalize gate uses. The draft
 * worker is idempotent, so re-requesting a chunk rewrites its `PROPOSED` rows
 * and never touches an approval or a rejection.
 */

import { revalidatePath } from "next/cache";

import { inngest } from "~/inngest/client";
import { planDraftRetry } from "~/lib/pipeline/draft-retry";
import { auth } from "~/server/auth";
import { db } from "~/server/db";

export type RetryDraftResult =
  | { ok: true; emitted: number; message: string }
  | { ok: false; code: string; message: string };

export async function retrySourceDrafting(
  sourceId: string,
): Promise<RetryDraftResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to retry drafting.",
    };
  }

  const source = await db.source.findFirst({
    where: { id: sourceId, userId },
    select: { id: true },
  });
  if (source === null) {
    return {
      ok: false,
      code: "SOURCE_NOT_FOUND",
      message: "That source does not exist for this account.",
    };
  }

  const chunks = await db.chunk.findMany({
    where: { sourceId },
    orderBy: { index: "asc" },
    select: {
      id: true,
      index: true,
      status: true,
      verifiedAt: true,
      draftedAt: true,
    },
  });

  const plan = planDraftRetry(
    chunks.map((chunk) => ({
      id: chunk.id,
      index: chunk.index,
      status: chunk.status,
      verifiedAt:
        chunk.verifiedAt === null ? null : chunk.verifiedAt.getTime(),
      draftedAt: chunk.draftedAt === null ? null : chunk.draftedAt.getTime(),
    })),
  );

  if (!plan.ok) {
    return { ok: false, code: plan.code, message: plan.message };
  }

  for (const chunkId of plan.chunkIds) {
    await inngest.send({
      name: "candidates/draft.requested",
      data: { chunkId },
    });
  }

  revalidatePath(`/dashboard/sources/${sourceId}`);
  revalidatePath("/dashboard");

  return {
    ok: true,
    emitted: plan.chunkIds.length,
    message: `Queued drafting for ${plan.chunkIds.length} chunk${
      plan.chunkIds.length === 1 ? "" : "s"
    }.`,
  };
}
