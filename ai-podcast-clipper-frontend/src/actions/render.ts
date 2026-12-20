"use server";

/**
 * Render actions (T-027).
 *
 * `enqueueRender` is the button behind an approved candidate. It runs the
 * preflight first, then consumes the approval and creates a durable RenderJob
 * in one transaction, then attempts one queue step. A preflight refusal leaves
 * the candidate `APPROVED` and says exactly what to fix.
 *
 * `runRenderQueue` resumes the durable queue after a restart or a disk pause.
 * It processes one clip by default, because a browser request should not hold
 * a laptop encoder for ten clips.
 */

import { statSync } from "node:fs";

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { revalidatePath } from "next/cache";

import { measureFreeBytes } from "~/lib/pipeline/disk-space";
import { tryResolveCaptionFont } from "~/lib/pipeline/fonts";
import type { RenderEnvironment } from "~/lib/pipeline/render-preflight";
import { sweepTempRoot } from "~/lib/pipeline/temp";
import { resolveTool } from "~/lib/pipeline/tools";
import { auth } from "~/server/auth";
import {
  createPrismaArtifactStore,
  createS3ObjectStore,
} from "~/server/artifact-adapters";
import { db } from "~/server/db";
import { log } from "~/server/log";
import { renderClip } from "~/server/render";
import { createPrismaRenderQueueStore } from "~/server/render-queue-store";
import {
  createRenderQueueService,
  type EnqueueRenderResult,
  type RunRenderQueueResult,
} from "~/server/render-queue-service";
import { uploadRenderedClip } from "~/server/render-upload";
import { createPrismaRetentionStore } from "~/server/retention-store";
import { s3Bucket, s3Client } from "~/server/s3";
import { createStorageGuardService } from "~/server/storage-guard-service";
import { createPrismaStorageUsage } from "~/server/storage-usage";
import { createS3TranscriptWords } from "~/server/transcript-words";

const PROJECT_ROOT = process.cwd();
const SIGNED_SOURCE_EXPIRES_SEC = 900;

/**
 * Prune stale local render directories before starting new work.
 *
 * A crashed or failed render leaves a marked directory under `.tmp/render/`
 * (kept on purpose so its failure note survives). Nothing swept those in
 * production, so they accumulated. The sweep only removes project-owned
 * directories older than the 24 h default and never blocks a render, so a
 * failure here must not stop the queue.
 */
function sweepStaleTempQuietly(): void {
  try {
    sweepTempRoot({ projectRoot: PROJECT_ROOT });
  } catch {
    // A sweep failure is never a reason to refuse rendering.
  }
}

function checkTool(name: "ffmpeg" | "ffprobe"): {
  ok: boolean;
  message?: string;
} {
  try {
    resolveTool(name, { startDir: PROJECT_ROOT });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function measureEnvironment(): RenderEnvironment {
  const font = tryResolveCaptionFont({ projectRoot: PROJECT_ROOT });

  let freeBytes: number | null = null;
  let diskError: string | undefined;
  try {
    freeBytes = measureFreeBytes(PROJECT_ROOT).bytes;
  } catch (error) {
    diskError = error instanceof Error ? error.message : String(error);
  }

  return {
    font: font.ok ? { ok: true } : { ok: false, message: font.error.message },
    ffmpeg: checkTool("ffmpeg"),
    ffprobe: checkTool("ffprobe"),
    freeBytes,
    ...(diskError === undefined ? {} : { diskError }),
  };
}

const transcriptWords = createS3TranscriptWords({
  db,
  client: s3Client,
  bucket: s3Bucket,
});

const objectStore = createS3ObjectStore();
const artifactStore = createPrismaArtifactStore(db);

/**
 * The B2 guard is checked twice: once before a job is queued (so an already-full
 * account never consumes an approval) and once before the actual upload with the
 * real file size (so a render that grew past the allowance is not written).
 */
const storageGuard = createStorageGuardService({
  usage: createPrismaStorageUsage(db),
  retention: createPrismaRetentionStore(db),
});

async function ownerOfSource(sourceId: string): Promise<string | null> {
  const row = await db.source.findUnique({
    where: { id: sourceId },
    select: { userId: true },
  });
  return row?.userId ?? null;
}

/**
 * One service per process, so its sequential-render lock is process-wide.
 */
const renderService = createRenderQueueService({
  store: createPrismaRenderQueueStore(db),

  async loadCandidate(candidateId, userId) {
    const row = await db.candidate.findFirst({
      where: {
        id: candidateId,
        ...(userId === undefined ? {} : { source: { userId } }),
      },
      select: {
        id: true,
        sourceId: true,
        chunkId: true,
        status: true,
        startSec: true,
        endSec: true,
        userStartSec: true,
        userEndSec: true,
      },
    });
    return row;
  },

  async loadSource(sourceId) {
    const row = await db.source.findUnique({
      where: { id: sourceId },
      select: {
        kind: true,
        storageMode: true,
        artifacts: {
          where: { kind: "source-original" },
          take: 1,
          select: { s3Key: true },
        },
      },
    });
    if (row === null) return null;
    return {
      kind: row.kind,
      storageMode: row.storageMode,
      originalKey: row.artifacts[0]?.s3Key ?? null,
    };
  },

  loadWords: (chunkId) => transcriptWords.load(chunkId),

  async presignSource(key) {
    return getSignedUrl(
      s3Client,
      new GetObjectCommand({ Bucket: s3Bucket, Key: key }),
      { expiresIn: SIGNED_SOURCE_EXPIRES_SEC },
    );
  },

  async render(input) {
    const outcome = await renderClip(input, { projectRoot: PROJECT_ROOT });
    // The face is recorded from the renderer's own resolution, so a clip can
    // never claim Anton while libass burned something else.
    if (outcome.captionFont !== null) {
      log.info({
        event: "render.captions-font",
        fields: {
          candidateId: input.request.candidateId,
          family: outcome.captionFont.family,
          fallback: outcome.captionFont.fallback,
          file: outcome.captionFont.file,
        },
      });
    }
    return outcome;
  },

  async upload(input) {
    // The real output size is only known now. Refuse before the PUT so an
    // over-allowance clip is never written; the rendered file is kept for a
    // retry after the operator prunes.
    const userId = await ownerOfSource(input.sourceId);
    if (userId !== null) {
      const incomingBytes = statSync(input.filePath).size;
      const check = await storageGuard.check({ userId, incomingBytes });
      if (!check.ok) throw new Error(check.message);
    }

    return uploadRenderedClip(input, {
      projectRoot: PROJECT_ROOT,
      objects: objectStore,
      artifacts: artifactStore,
    });
  },

  environment: measureEnvironment,

  freeBytes() {
    try {
      return measureFreeBytes(PROJECT_ROOT).bytes;
    } catch {
      // The queue planner treats zero as a disk pause, which is the safe
      // outcome: the job stays queued instead of being claimed and failing.
      return 0;
    }
  },
});

async function currentUserId(): Promise<string | null> {
  const session = await auth();
  return session?.user?.id ?? null;
}

export type EnqueueRenderActionResult =
  | EnqueueRenderResult
  | {
      ok: false;
      code: "UNAUTHORIZED" | "STORAGE_FULL";
      message: string;
    };

export type RunRenderQueueActionResult =
  | RunRenderQueueResult
  | {
      ok: false;
      code: "UNAUTHORIZED" | "STORAGE_FULL";
      message: string;
    };

export async function enqueueRender(
  candidateId: string,
): Promise<EnqueueRenderActionResult> {
  const userId = await currentUserId();
  if (userId === null) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to render a clip.",
    };
  }

  // A full account must not consume an approval on a clip that cannot upload.
  const storage = await storageGuard.check({ userId });
  if (!storage.ok) {
    return { ok: false, code: "STORAGE_FULL", message: storage.message };
  }

  sweepStaleTempQuietly();
  const result = await renderService.enqueue({ candidateId, userId });

  // One line per enqueue: an approval that produced no job is otherwise
  // invisible until someone notices a clip is missing.
  if (result.ok) {
    log.info({
      event: "render.enqueued",
      fields: { candidateId, jobId: result.jobId },
    });
  } else {
    log.warn({
      event: "render.refused",
      fields: { candidateId, code: result.code },
    });
  }

  if (result.ok) {
    const candidate = await db.candidate.findFirst({
      where: { id: candidateId, source: { userId } },
      select: { sourceId: true },
    });
    if (candidate !== null) {
      revalidatePath(`/dashboard/sources/${candidate.sourceId}`);
    }
    revalidatePath("/dashboard");
  }

  return result;
}

export async function runRenderQueue(
  max = 1,
): Promise<RunRenderQueueActionResult> {
  const userId = await currentUserId();
  if (userId === null) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to run the render queue.",
    };
  }

  const limit = Math.min(Math.max(1, Math.trunc(max)), 10);

  // Refuse to claim a job that will only fail at upload because storage is full.
  const storage = await storageGuard.check({ userId });
  if (!storage.ok) {
    return { ok: false, code: "STORAGE_FULL", message: storage.message };
  }

  sweepStaleTempQuietly();
  const result = await renderService.drain(limit, userId);

  if (result.ok) {
    log.info({
      event: "render.queue-drained",
      fields: { results: result.results.length },
    });
  } else {
    log.warn({
      event: "render.queue-refused",
      fields: { code: result.code },
    });
  }

  if (result.ok) {
    revalidatePath("/dashboard");
    revalidatePath("/dashboard/sources/[id]", "page");
  }

  return result;
}
