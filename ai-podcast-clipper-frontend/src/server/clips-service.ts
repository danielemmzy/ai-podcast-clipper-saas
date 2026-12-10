/**
 * Finished clips for the dashboard.
 *
 * The review page can already play a rendered clip, but the dashboard only ever
 * counted legacy `Clip` rows from the pre-pipeline upload flow — so an operator
 * who rendered five clips from a source saw "0 clips" on the home screen. This
 * reads the pipeline's own record of a finished render (`RenderJob.status =
 * DONE` with an output key) instead of writing a second row somewhere else:
 *
 *  - `DONE` is only set after the uploaded object was verified, so a row here
 *    means the clip exists in private storage;
 *  - ownership is part of the query (`candidate.source.userId`), so this can
 *    never list another account's render;
 *  - one row per candidate — a re-render leaves an older completed job behind,
 *    and the newest one is the clip the operator should see.
 *
 * The object key is never selected: playback signs it on demand through
 * `actions/playback.ts`.
 */

import type { PrismaClient } from "@prisma/client";

export interface FinishedClipRow {
  candidateId: string;
  sourceId: string;
  sourceTitle: string;
  title: string;
  hook: string;
  startSec: number;
  endSec: number;
  completedAt: Date | null;
}

export interface ClipsServiceDeps {
  db: PrismaClient;
}

export const DEFAULT_FINISHED_CLIP_LIMIT = 24;

export async function listFinishedClips(
  deps: ClipsServiceDeps,
  input: { userId: string; limit?: number },
): Promise<FinishedClipRow[]> {
  const limit = input.limit ?? DEFAULT_FINISHED_CLIP_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }

  const jobs = await deps.db.renderJob.findMany({
    where: {
      status: "DONE",
      outputKey: { not: null },
      candidate: { source: { userId: input.userId } },
    },
    // cuid v1 is time-ordered, so this is newest-first without a createdAt
    // column, which `RenderJob` does not have.
    orderBy: { id: "desc" },
    take: limit * 2,
    select: {
      completedAt: true,
      candidate: {
        select: {
          id: true,
          title: true,
          hook: true,
          startSec: true,
          endSec: true,
          source: { select: { id: true, title: true } },
        },
      },
    },
  });

  const seen = new Set<string>();
  const rows: FinishedClipRow[] = [];
  for (const job of jobs) {
    const candidate = job.candidate;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    rows.push({
      candidateId: candidate.id,
      sourceId: candidate.source.id,
      sourceTitle: candidate.source.title ?? "Untitled source",
      title: candidate.title,
      hook: candidate.hook,
      startSec: candidate.startSec,
      endSec: candidate.endSec,
      completedAt: job.completedAt,
    });
    if (rows.length >= limit) break;
  }

  return rows;
}
