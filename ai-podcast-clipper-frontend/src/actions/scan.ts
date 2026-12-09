"use server";

/**
 * Start (or restart) a source scan.
 *
 * This is the missing entry point between "the upload is verified / the URL is
 * registered" and `produceSource`. Before this action nothing emitted
 * `scan/source.requested`, so a READY source had no way to begin its chunks.
 *
 * The action is deliberately thin and refuses loudly:
 *
 *  1. `decideScanStart` repeats the producer's own preconditions in a typed
 *     form, so a click that would be silently refused is explained instead.
 *  2. An upload has no duration until its remote object is probed once; the
 *     layout cannot be built without it, so the probe runs here and the result
 *     is persisted (a later start is cheap and needs no probe).
 *  3. Only then is `scan/source.requested` emitted. The producer is idempotent
 *     and scan-chunk claims with a compare-and-set, so a duplicate click or a
 *     replayed event cannot dispatch paid work twice.
 *
 * It never touches the Modal ledger, never dispatches a GPU job and never
 * bypasses the financial gate — those live in `scan-chunk`.
 */

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { revalidatePath } from "next/cache";

import { inngest } from "~/inngest/client";
import { DEFAULT_MAX_ATTEMPTS } from "~/lib/pipeline/chunk-state";
import { planChunkRetry } from "~/lib/pipeline/chunk-retry";
import {
  MAX_SOURCE_DURATION_SEC,
  sourceDurationProblem,
} from "~/lib/pipeline/layout";
import { decideScanStart } from "~/lib/pipeline/scan-start";
import { resolveTool } from "~/lib/pipeline/tools";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { probeFile } from "~/server/ffprobe";
import { s3Bucket, s3Client } from "~/server/s3";

const SOURCE_ORIGINAL_KIND = "source-original";
const SIGNED_SOURCE_EXPIRES_SEC = 900;
const PROBE_TIMEOUT_MS = 60_000;

export type StartScanResult =
  | {
      ok: true;
      started: boolean;
      message: string;
      durationSec: number | null;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

function failure(code: string, message: string): StartScanResult {
  return { ok: false, code, message };
}

async function presignOriginal(key: string): Promise<string> {
  return getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: s3Bucket, Key: key }),
    { expiresIn: SIGNED_SOURCE_EXPIRES_SEC },
  );
}

/**
 * Measure the remote object once and persist what the layout needs. FFprobe
 * reads the container header over the presigned GET, so this is a header probe,
 * not a whole-file download.
 */
async function probeAndPersistDuration(
  sourceId: string,
  key: string,
): Promise<
  | { ok: true; durationSec: number }
  | { ok: false; code: string; message: string }
> {
  try {
    resolveTool("ffprobe");
  } catch (error) {
    return {
      ok: false,
      code: "FFPROBE_MISSING",
      message:
        error instanceof Error
          ? error.message
          : "ffprobe is not available, so the source duration cannot be measured.",
    };
  }

  let url: string;
  try {
    url = await presignOriginal(key);
  } catch (error) {
    return {
      ok: false,
      code: "PRESIGN_FAILED",
      message:
        error instanceof Error
          ? error.message
          : "Could not sign a URL to read the uploaded file.",
    };
  }

  let probe;
  try {
    probe = await probeFile(url, { timeoutMs: PROBE_TIMEOUT_MS });
  } catch (error) {
    return {
      ok: false,
      code: "PROBE_FAILED",
      message:
        "The uploaded file could not be measured for duration. " +
        (error instanceof Error ? error.message : String(error)),
    };
  }

  if (
    probe.durationSec === null ||
    !Number.isFinite(probe.durationSec) ||
    probe.durationSec <= 0
  ) {
    return {
      ok: false,
      code: "PROBE_FAILED",
      message:
        "The uploaded file has no usable duration, so it cannot be split into chunks.",
    };
  }

  await db.source.update({
    where: { id: sourceId },
    data: {
      durationSec: Math.round(probe.durationSec),
      ...(probe.width === null ? {} : { width: probe.width }),
      ...(probe.height === null ? {} : { height: probe.height }),
    },
  });

  return { ok: true, durationSec: Math.round(probe.durationSec) };
}

export async function startSourceScan(
  sourceId: string,
): Promise<StartScanResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return failure("UNAUTHORIZED", "Sign in to start a scan.");
  }

  const source = await db.source.findFirst({
    where: { id: sourceId, userId },
    select: {
      id: true,
      kind: true,
      status: true,
      durationSec: true,
      artifacts: {
        where: { kind: SOURCE_ORIGINAL_KIND },
        take: 1,
        select: { s3Key: true },
      },
    },
  });
  if (source === null) {
    return failure(
      "SOURCE_NOT_FOUND",
      "That source does not exist for this account.",
    );
  }

  // A measured source must still fit the seven-hour ceiling. This is the last
  // cheap place to refuse: past it, the producer would lay out dozens of paid
  // chunks for a source the product does not accept.
  const durationProblem = sourceDurationProblem(source.durationSec);
  if (source.durationSec !== null && durationProblem !== null) {
    return failure(
      source.durationSec > MAX_SOURCE_DURATION_SEC
        ? "SOURCE_TOO_LONG"
        : "SOURCE_DURATION_UNKNOWN",
      durationProblem,
    );
  }

  const originalKey = source.artifacts[0]?.s3Key ?? null;
  const decision = decideScanStart({
    status: source.status,
    kind: source.kind,
    durationSec: source.durationSec,
    hasOriginal: originalKey !== null,
  });

  if (decision.kind === "refuse") {
    return failure(decision.code, decision.message);
  }
  if (decision.kind === "noop") {
    return {
      ok: true,
      started: false,
      message: decision.message,
      durationSec: source.durationSec,
    };
  }

  let durationSec = source.durationSec;

  if (decision.needsProbe) {
    if (source.kind === "UPLOAD") {
      if (originalKey === null) {
        return failure(
          "SOURCE_ORIGINAL_MISSING",
          "The uploaded file is missing from storage, so there is nothing to scan.",
        );
      }
      const probed = await probeAndPersistDuration(source.id, originalKey);
      if (!probed.ok) {
        return failure(probed.code, probed.message);
      }
      // The measurement is persisted, but a freshly probed file over the
      // ceiling is refused here rather than laid out.
      if (probed.durationSec > MAX_SOURCE_DURATION_SEC) {
        await db.source.update({
          where: { id: source.id },
          data: { status: "FAILED", lastError: sourceDurationProblem(probed.durationSec) },
        });
        return failure(
          "SOURCE_TOO_LONG",
          sourceDurationProblem(probed.durationSec) ??
            "This source is longer than the seven hour limit.",
        );
      }
      durationSec = probed.durationSec;
    } else {
      // A URL source carries its duration from the yt-dlp probe; a null here is
      // not something this action can repair remotely.
      return failure(
        "SOURCE_DURATION_UNKNOWN",
        "This link has no recorded duration, so it cannot be laid out. Remove it and add it again.",
      );
    }
  }

  if (decision.restartFromFailed) {
    await db.source.update({
      where: { id: source.id },
      data: { status: "READY", lastError: null },
    });
  }

  await inngest.send({
    name: "scan/source.requested",
    data: { sourceId: source.id },
  });

  revalidatePath(`/dashboard/sources/${source.id}`);
  revalidatePath("/dashboard");

  return {
    ok: true,
    started: true,
    message:
      "Scan queued. Sections appear as the first chunk is laid out, and each chunk is processed one at a time.",
    durationSec,
  };
}

export type RetryChunksResult =
  | { ok: true; retried: number; exhausted: number; message: string }
  | { ok: false; code: string; message: string };

/**
 * Reset failed chunks to a fresh attempt budget and re-dispatch each one.
 *
 * A chunk that exhausted its attempts is left `FAILED` by the reconciler with
 * `EXHAUSTED_LAST_ERROR`, and reconciliation will never retry it again. This is
 * the operator's recovery: reset attempts, then emit one `scan/chunk.requested`
 * per chunk. Emitting per chunk (rather than one source event) is gap-tolerant:
 * each event carries its own chunk id and the claim compare-and-set makes a
 * duplicate dispatch harmless. No GPU work is repeated for a chunk that already
 * completed — only `FAILED` chunks are touched.
 */
export async function retryFailedChunks(
  sourceId: string,
): Promise<RetryChunksResult> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Sign in to retry a scan.",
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
    select: { id: true, index: true, status: true, attempts: true },
  });

  const plan = planChunkRetry(
    chunks.map((chunk) => ({
      id: chunk.id,
      index: chunk.index,
      status: chunk.status,
      attempts: chunk.attempts,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
    })),
  );
  if (!plan.ok) {
    return { ok: false, code: plan.code, message: plan.message };
  }

  // Compare-and-set on FAILED: a chunk that changed state since the read is
  // left alone rather than having a live attempt reset underneath it.
  const reset = await db.chunk.updateMany({
    where: {
      sourceId,
      id: { in: plan.chunkIds },
      status: "FAILED",
    },
    data: {
      status: "PENDING",
      attempts: 0,
      startedAt: null,
      runId: null,
      lastError: null,
    },
  });

  for (const chunkId of plan.chunkIds) {
    await inngest.send({
      name: "scan/chunk.requested",
      data: { chunkId, attempts: 0 },
    });
  }

  revalidatePath(`/dashboard/sources/${sourceId}`);
  revalidatePath("/dashboard");

  return {
    ok: true,
    retried: plan.chunkIds.length,
    exhausted: plan.exhausted,
    message: `Reset and re-queued ${reset.count} failed chunk${
      reset.count === 1 ? "" : "s"
    }${plan.exhausted > 0 ? ` (${plan.exhausted} had exhausted attempts)` : ""}.`,
  };
}
