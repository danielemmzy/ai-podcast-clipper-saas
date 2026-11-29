"use server";

/**
 * Second-pass action (T-026).
 *
 * Re-ranks the proposals already stored for a source from its persisted
 * transcripts and evidence. It makes no ASR call and no Gemini call; the only
 * writes replace `PROPOSED` rows. Approvals, rejections and rendered
 * candidates are never touched.
 */

import { revalidatePath } from "next/cache";

import { auth } from "~/server/auth";
import { createPrismaCandidateStore } from "~/server/candidate-store";
import { db } from "~/server/db";
import {
  createSecondPassService,
  type SecondPassRunResult,
} from "~/server/second-pass-service";
import { createPrismaSecondPassReader } from "~/server/second-pass-store";

const candidateStore = createPrismaCandidateStore(db);

const secondPass = createSecondPassService({
  reader: createPrismaSecondPassReader(db),
  save: (input) => candidateStore.saveSelection(input),
});

export type SecondPassActionResult =
  | SecondPassRunResult
  | { ok: false; code: "UNAUTHORIZED"; message: string };

export async function rerankFromStoredEvidence(
  sourceId: string,
): Promise<SecondPassActionResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to re-rank this source.",
    };
  }

  const result = await secondPass.rerank({ sourceId, userId });

  if (result.ok && result.accepted > 0) {
    revalidatePath(`/dashboard/sources/${sourceId}`);
    revalidatePath("/dashboard");
  }

  return result;
}
