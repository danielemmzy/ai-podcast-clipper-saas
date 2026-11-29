"use server";

/**
 * Retention actions (T-028).
 *
 * Preview is read-only: it returns the exact plan and, when nothing can be
 * removed, one sentence saying why. Run requires an explicit confirmation from
 * the operator — the browser cannot trigger a delete by merely re-rendering.
 *
 * The service is created once per process so its S3 client and Prisma client are
 * shared; there is no hidden background sweep.
 */

import { revalidatePath } from "next/cache";

import { auth } from "~/server/auth";
import { createS3ObjectRemover } from "~/server/artifact-adapters";
import { db } from "~/server/db";
import {
  createRetentionService,
  type RetentionPreviewResult,
  type RetentionRunResult,
} from "~/server/retention-service";
import { createPrismaRetentionStore } from "~/server/retention-store";

const retentionService = createRetentionService({
  store: createPrismaRetentionStore(db),
  objects: createS3ObjectRemover(),
});

async function currentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

export type RetentionPreviewActionResult =
  | RetentionPreviewResult
  | { ok: false; code: "UNAUTHORIZED"; message: string };

export type RetentionRunActionResult =
  | RetentionRunResult
  | { ok: false; code: "UNAUTHORIZED"; message: string };

export async function previewRetention(
  sourceId: string,
  maxAgeDays?: number,
): Promise<RetentionPreviewActionResult> {
  const userId = await currentUserId();
  if (userId === null) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to review retention for this source.",
    };
  }

  return retentionService.preview({
    sourceId,
    userId,
    ...(maxAgeDays === undefined ? {} : { maxAgeDays }),
  });
}

export async function runRetention(input: {
  sourceId: string;
  confirm: boolean;
  maxAgeDays?: number;
}): Promise<RetentionRunActionResult> {
  const userId = await currentUserId();
  if (userId === null) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to delete stored artefacts.",
    };
  }

  const result = await retentionService.run({
    sourceId: input.sourceId,
    userId,
    confirm: input.confirm,
    ...(input.maxAgeDays === undefined ? {} : { maxAgeDays: input.maxAgeDays }),
  });

  if (result.ok && result.removed > 0) {
    revalidatePath(`/dashboard/sources/${input.sourceId}`);
    revalidatePath("/dashboard");
  }

  return result;
}
