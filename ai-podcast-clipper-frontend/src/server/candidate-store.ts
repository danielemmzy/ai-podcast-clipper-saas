/**
 * Postgres persistence for candidates and review (T-024/T-025).
 *
 * Three guarantees live here, and all three are enforced with conditional
 * writes inside a transaction rather than by trusting the caller:
 *
 *  1. **The source cap is counted, not assumed.** A write counts candidates
 *     outside the chunks it is about to replace, so a retry cannot double-count
 *     and a new chunk cannot exceed 40.
 *  2. **A retry replaces, not duplicates.** Only `PROPOSED` rows in the
 *     rewritten chunks are deleted; approvals and rejections survive.
 *  3. **Approval is consumed once.** `claimForRender` is a single conditional
 *     `updateMany` from `APPROVED` to `RENDERED`, so two requests have one
 *     winner.
 *  4. **A review write never lands on a state it did not read.** Every review
 *     decision and edit is a compare-and-swap on `(id, status, updatedAt)`.
 *     A render claim moves the row to `RENDERED`, so a concurrent edit or
 *     nudge loses the swap instead of writing an earlier status back over a
 *     job that already exists. Because `RENDERED` is also immutable to review,
 *     the bounds and text a render job snapshots at enqueue cannot change
 *     underneath it.
 *
 * `listReview` derives every count from real rows. There is no percentage and
 * no optimistic progress: a section is complete only when its chunks say so.
 */

import type { Prisma, PrismaClient } from "@prisma/client";

import {
  planCandidateWrites,
  rewrittenChunkIds,
} from "../lib/pipeline/candidates.ts";
import { DEFAULT_MAX_ATTEMPTS } from "../lib/pipeline/chunk-state.ts";
import type { SelectionResult } from "../lib/pipeline/selection.ts";
import {
  ReviewError,
  decideReview,
  effectiveBounds,
  planEdit,
} from "../lib/pipeline/review.ts";
import type {
  ReviewAction,
  ReviewCandidate,
  ReviewStatus,
} from "../lib/pipeline/review.ts";
import type { TimedWord } from "../lib/pipeline/types.ts";

export type ReviewSectionState =
  | "pending"
  | "scanning"
  | "review"
  | "complete-empty"
  | "attention";

export interface ReviewRenderJobView {
  id: string;
  status: string;
  /**
   * True when this job finished with a verified object. The private object key
   * is deliberately NOT sent to the client; playback resolves it server-side.
   */
  hasClip: boolean;
  error: string | null;
  attempts: number;
  completedAt: string | null;
}

export interface ReviewCandidateView {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  effectiveStartSec: number;
  effectiveEndSec: number;
  hook: string;
  title: string;
  description: string;
  category: string;
  score: number;
  rank: number | null;
  status: ReviewStatus;
  scores: Record<string, unknown>;
  evidence: Record<string, unknown>;
  hasUserBounds: boolean;
  /** The newest render job, or null when this candidate was never queued. */
  render: ReviewRenderJobView | null;
}

export interface ReviewChunkView {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  attempts: number;
  maxAttempts: number;
  /** True when a FAILED chunk has no attempts left until the operator retries. */
  isExhausted: boolean;
  /** When the latest attempt began, if it did. */
  lastAttemptAt: string | null;
  completedAt: string | null;
  lastError: string | null;
  /** When the scan verified evidence for this chunk, if it did. */
  verifiedAt: string | null;
  /** When first-pass drafting finished, including an honest empty result. */
  draftedAt: string | null;
  /** Why the last drafting attempt refused, if it did. */
  draftError: string | null;
  candidates: ReviewCandidateView[];
}

export interface ReviewSectionView {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  state: ReviewSectionState;
  chunksTotal: number;
  chunksCompleted: number;
  chunksFailed: number;
  candidatesTotal: number;
  approved: number;
  chunks: ReviewChunkView[];
}

export interface ReviewView {
  source: {
    id: string;
    title: string | null;
    kind: string;
    status: string;
    durationSec: number | null;
    targetClips: number;
    minClipSec: number;
    maxClipSec: number;
    brief: string | null;
    category: string | null;
    lastError: string | null;
  };
  sections: ReviewSectionView[];
  paused: { code: string; title: string; detail: string } | null;
  totals: {
    chunksTotal: number;
    chunksCompleted: number;
    chunksFailed: number;
    candidatesTotal: number;
    approved: number;
    rejected: number;
  };
}

export type StoreCode =
  | "SOURCE_NOT_FOUND"
  | "CANDIDATE_NOT_FOUND"
  | "SOURCE_DURATION_UNKNOWN"
  | "NOT_APPROVED"
  | "ALREADY_CONSUMED"
  | "REVIEW_REJECTED";

export type StoreResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: StoreCode; message: string };

export interface SaveSelectionResult {
  accepted: number;
  dropped: number;
  replacedChunks: string[];
  remaining: number;
}

export interface ApplyReviewResult {
  candidateId: string;
  status: ReviewStatus;
  noop: boolean;
  startSec: number;
  endSec: number;
}

export interface ClaimRenderResult {
  candidateId: string;
  startSec: number;
  endSec: number;
}

export interface CandidateStore {
  saveSelection(input: {
    sourceId: string;
    selection: Pick<SelectionResult, "selected">;
    /**
     * Extra chunks whose PROPOSED rows must be cleared. A re-rank can drop
     * every proposal from a chunk, so deriving the rewrite set from the new
     * selection alone would leave those stale rows behind.
     */
    rewriteChunkIds?: readonly string[];
  }): Promise<StoreResult<SaveSelectionResult>>;
  listReview(input: {
    sourceId: string;
    userId: string;
  }): Promise<ReviewView | null>;
  applyReview(input: {
    userId: string;
    candidateId: string;
    action: ReviewAction;
    startSec?: number;
    endSec?: number;
    reason?: string;
    /** `edit` only: the corrected text. An edit never approves a candidate. */
    title?: string;
    description?: string;
    words?: readonly TimedWord[];
  }): Promise<StoreResult<ApplyReviewResult>>;
  claimForRender(input: {
    userId: string;
    candidateId: string;
  }): Promise<StoreResult<ClaimRenderResult>>;
}

const CANDIDATE_SELECT = {
  id: true,
  chunkId: true,
  startSec: true,
  endSec: true,
  userStartSec: true,
  userEndSec: true,
  hook: true,
  title: true,
  description: true,
  category: true,
  score: true,
  rank: true,
  status: true,
  scores: true,
  evidence: true,
  renderJobs: {
    // No createdAt column: cuid v1 is time-ordered, so the newest id is the
    // newest job. A failed render is then re-approved into a fresh job rather
    // than reusing the failed row.
    orderBy: { id: "desc" },
    take: 1,
    select: {
      id: true,
      status: true,
      outputKey: true,
      error: true,
      attempts: true,
      completedAt: true,
    },
  },
} as const;

interface RenderJobRow {
  id: string;
  status: string;
  outputKey: string | null;
  error: string | null;
  attempts: number;
  completedAt: Date | null;
}

interface CandidateRow {
  id: string;
  chunkId: string;
  startSec: number;
  endSec: number;
  userStartSec: number | null;
  userEndSec: number | null;
  hook: string;
  title: string;
  description: string;
  category: string;
  score: number;
  rank: number | null;
  status: ReviewStatus;
  scores: unknown;
  evidence: unknown;
  renderJobs?: RenderJobRow[];
}

interface ChunkRow {
  id: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  attempts: number;
  lastError: string | null;
  startedAt?: Date | null;
  completedAt?: Date | null;
  verifiedAt?: Date | null;
  draftedAt?: Date | null;
  draftError?: string | null;
  candidates: CandidateRow[];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function toCandidateView(row: CandidateRow): ReviewCandidateView {
  const bounds = effectiveBounds(row);
  const job = row.renderJobs?.[0];
  return {
    id: row.id,
    chunkId: row.chunkId,
    startSec: row.startSec,
    endSec: row.endSec,
    effectiveStartSec: bounds.startSec,
    effectiveEndSec: bounds.endSec,
    hook: row.hook,
    title: row.title,
    description: row.description,
    category: row.category,
    score: row.score,
    rank: row.rank,
    status: row.status,
    scores: asRecord(row.scores),
    evidence: asRecord(row.evidence),
    hasUserBounds: row.userStartSec !== null || row.userEndSec !== null,
    render:
      job === undefined
        ? null
        : {
            id: job.id,
            status: job.status,
            // A DONE job always carries a key (the completion proof requires it),
            // so the client only needs to know a clip exists, never its key.
            hasClip: job.outputKey !== null && job.outputKey.trim() !== "",
            error: job.error,
            attempts: job.attempts,
            completedAt:
              job.completedAt === null ? null : job.completedAt.toISOString(),
          },
  };
}

function sectionState(chunks: ChunkRow[]): ReviewSectionState {
  const failed = chunks.filter((chunk) => chunk.status === "FAILED").length;
  const completed = chunks.filter(
    (chunk) => chunk.status === "COMPLETED",
  ).length;
  const candidates = chunks.reduce(
    (total, chunk) => total + chunk.candidates.length,
    0,
  );

  if (failed > 0) return "attention";
  if (chunks.length > 0 && completed === chunks.length) {
    return candidates > 0 ? "review" : "complete-empty";
  }
  if (completed > 0) return "scanning";
  return "pending";
}

function pausedFor(source: {
  status: string;
  lastError: string | null;
}): ReviewView["paused"] {
  if (source.status === "PAUSED_QUOTA") {
    return {
      code: "PAUSED_QUOTA",
      title: "Paused: Gemini free-tier quota exhausted",
      detail:
        "Scanning is paused until the free quota resets. No paid model is substituted. Completed chunks are kept, and the next run resumes from them.",
    };
  }
  if (source.status === "PAUSED_APPROVAL") {
    return {
      code: "PAUSED_APPROVAL",
      title: "Paused: waiting for operator approval",
      detail:
        "The next GPU dispatch needs an explicit per-dispatch approval and a checked Modal dashboard. Nothing is dispatched automatically.",
    };
  }
  if (source.status === "FAILED") {
    return {
      code: "FAILED",
      title: "Source failed",
      detail:
        source.lastError ??
        "The last stage failed. Completed chunks are preserved; retry resumes from them.",
    };
  }
  return null;
}

export function createPrismaCandidateStore(db: PrismaClient): CandidateStore {
  return {
    async saveSelection({ sourceId, selection, rewriteChunkIds }) {
      return db.$transaction(async (tx) => {
        const source = await tx.source.findUnique({
          where: { id: sourceId },
          select: { id: true, maxCandidates: true },
        });
        if (source === null) {
          return {
            ok: false as const,
            code: "SOURCE_NOT_FOUND" as const,
            message: `Source ${sourceId} does not exist.`,
          };
        }

        const chunkIds = [
          ...new Set([
            ...rewrittenChunkIds(selection),
            ...(rewriteChunkIds ?? []),
          ]),
        ].sort();
        if (chunkIds.length === 0) {
          return {
            ok: true as const,
            accepted: 0,
            dropped: 0,
            replacedChunks: [],
            remaining: source.maxCandidates,
          };
        }

        const existingOutside = await tx.candidate.count({
          where: { sourceId, chunkId: { notIn: chunkIds } },
        });
        const plan = planCandidateWrites(selection, {
          existingOutsideChunks: existingOutside,
          max: source.maxCandidates,
        });

        // A retry rewrites the same chunks. Approvals are not proposed rows.
        await tx.candidate.deleteMany({
          where: { chunkId: { in: chunkIds }, status: "PROPOSED" },
        });

        if (plan.accepted.length > 0) {
          await tx.candidate.createMany({
            data: plan.accepted.map((row) => ({
              sourceId,
              chunkId: row.chunkId,
              startSec: row.startSec,
              endSec: row.endSec,
              hook: row.hook,
              title: row.title,
              description: row.description,
              category: row.category,
              score: row.score,
              scores: row.scores as unknown as Prisma.InputJsonValue,
              evidence: row.evidence as unknown as Prisma.InputJsonValue,
              rank: row.rank,
            })),
          });
        }

        // The section counter is a cache for lists; recompute it from rows so
        // it can never claim more than exists.
        const sections = await tx.section.findMany({
          where: { sourceId },
          select: { id: true },
        });
        for (const section of sections) {
          const count = await tx.candidate.count({
            where: { sourceId, chunk: { sectionId: section.id } },
          });
          await tx.section.update({
            where: { id: section.id },
            data: { candidateCount: count },
          });
        }

        return {
          ok: true as const,
          accepted: plan.accepted.length,
          dropped: plan.dropped.length,
          replacedChunks: chunkIds,
          remaining: plan.remaining,
        };
      });
    },

    async listReview({ sourceId, userId }) {
      const source = await db.source.findFirst({
        where: { id: sourceId, userId },
        select: {
          id: true,
          title: true,
          kind: true,
          status: true,
          durationSec: true,
          targetClips: true,
          minClipSec: true,
          maxClipSec: true,
          brief: true,
          category: true,
          lastError: true,
          sections: {
            orderBy: { index: "asc" },
            select: {
              id: true,
              index: true,
              startSec: true,
              endSec: true,
              chunks: {
                orderBy: { index: "asc" },
                select: {
                  id: true,
                  index: true,
                  startSec: true,
                  endSec: true,
                  status: true,
                  attempts: true,
                  lastError: true,
                  startedAt: true,
                  completedAt: true,
                  verifiedAt: true,
                  draftedAt: true,
                  draftError: true,
                  candidates: {
                    orderBy: [{ rank: "asc" }, { score: "desc" }],
                    select: CANDIDATE_SELECT,
                  },
                },
              },
            },
          },
        },
      });
      if (source === null) return null;

      const sections: ReviewSectionView[] = source.sections.map((section) => {
        const chunks: ReviewChunkView[] = section.chunks.map((chunk) => ({
          id: chunk.id,
          index: chunk.index,
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          status: chunk.status,
          attempts: chunk.attempts,
          maxAttempts: DEFAULT_MAX_ATTEMPTS,
          isExhausted:
            chunk.status === "FAILED" &&
            chunk.attempts >= DEFAULT_MAX_ATTEMPTS,
          lastAttemptAt:
            chunk.startedAt == null ? null : chunk.startedAt.toISOString(),
          completedAt:
            chunk.completedAt == null ? null : chunk.completedAt.toISOString(),
          lastError: chunk.lastError,
          verifiedAt:
            chunk.verifiedAt == null ? null : chunk.verifiedAt.toISOString(),
          draftedAt:
            chunk.draftedAt === null ? null : chunk.draftedAt.toISOString(),
          draftError: chunk.draftError,
          candidates: chunk.candidates.map((row) =>
            toCandidateView(row as CandidateRow),
          ),
        }));

        const candidates = chunks.flatMap((chunk) => chunk.candidates);
        return {
          id: section.id,
          index: section.index,
          startSec: section.startSec,
          endSec: section.endSec,
          state: sectionState(section.chunks as ChunkRow[]),
          chunksTotal: chunks.length,
          chunksCompleted: chunks.filter(
            (chunk) => chunk.status === "COMPLETED",
          ).length,
          chunksFailed: chunks.filter((chunk) => chunk.status === "FAILED")
            .length,
          candidatesTotal: candidates.length,
          approved: candidates.filter(
            (candidate) => candidate.status === "APPROVED",
          ).length,
          chunks,
        };
      });

      const allCandidates = sections.flatMap((section) =>
        section.chunks.flatMap((chunk) => chunk.candidates),
      );

      return {
        source: {
          id: source.id,
          title: source.title,
          kind: source.kind,
          status: source.status,
          durationSec: source.durationSec,
          targetClips: source.targetClips,
          minClipSec: source.minClipSec,
          maxClipSec: source.maxClipSec,
          brief: source.brief,
          category: source.category,
          lastError: source.lastError,
        },
        sections,
        paused: pausedFor(source),
        totals: {
          chunksTotal: sections.reduce(
            (total, section) => total + section.chunksTotal,
            0,
          ),
          chunksCompleted: sections.reduce(
            (total, section) => total + section.chunksCompleted,
            0,
          ),
          chunksFailed: sections.reduce(
            (total, section) => total + section.chunksFailed,
            0,
          ),
          candidatesTotal: allCandidates.length,
          approved: allCandidates.filter(
            (candidate) => candidate.status === "APPROVED",
          ).length,
          rejected: allCandidates.filter(
            (candidate) => candidate.status === "REJECTED",
          ).length,
        },
      };
    },

    async applyReview(input) {
      return db.$transaction(async (tx) => {
        const row = await tx.candidate.findFirst({
          where: { id: input.candidateId, source: { userId: input.userId } },
          select: {
            id: true,
            status: true,
            startSec: true,
            endSec: true,
            userStartSec: true,
            userEndSec: true,
            title: true,
            description: true,
            // The optimistic version: Prisma bumps it on every write.
            updatedAt: true,
            source: {
              select: { durationSec: true, minClipSec: true, maxClipSec: true },
            },
          },
        });
        if (row === null) {
          return {
            ok: false as const,
            code: "CANDIDATE_NOT_FOUND" as const,
            message: `Candidate ${input.candidateId} does not exist for this account.`,
          };
        }
        if (row.source.durationSec === null || row.source.durationSec <= 0) {
          return {
            ok: false as const,
            code: "SOURCE_DURATION_UNKNOWN" as const,
            message:
              "The source has no verified duration, so a clip cannot be validated for review.",
          };
        }

        // Every write below is a compare-and-swap against the row this
        // transaction read. Checking `status` and `updatedAt` means a
        // concurrent decision, edit or render claim makes the write fail
        // instead of overwriting the newer state with an earlier one.
        const commit = async (
          data: Prisma.CandidateUpdateManyMutationInput,
        ): Promise<boolean> => {
          const result = await tx.candidate.updateMany({
            where: {
              id: row.id,
              status: row.status,
              ...(row.updatedAt instanceof Date
                ? { updatedAt: row.updatedAt }
                : {}),
            },
            data,
          });
          return result.count === 1;
        };

        const conflict = {
          ok: false as const,
          code: "REVIEW_REJECTED" as const,
          message:
            "The candidate changed while this review was being saved (it may " +
            "have been approved, edited or claimed for rendering). Reload the " +
            "review page and try again.",
        };

        // A text edit is its own decision: it changes the label, never the
        // approval state, and an approved candidate goes back to PROPOSED.
        if (input.action === "edit") {
          let edit;
          try {
            edit = planEdit(
              {
                id: row.id,
                status: row.status,
                title: row.title,
                description: row.description,
              },
              {
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.description === undefined
                  ? {}
                  : { description: input.description }),
              },
            );
          } catch (error) {
            if (error instanceof ReviewError) {
              return {
                ok: false as const,
                code: "REVIEW_REJECTED" as const,
                message: error.message,
              };
            }
            throw error;
          }

          if (edit.noop) {
            const unchanged = effectiveBounds(row);
            return {
              ok: true as const,
              candidateId: row.id,
              status: edit.status,
              noop: true,
              startSec: unchanged.startSec,
              endSec: unchanged.endSec,
            };
          }

          // The text write comes first: if the row moved on, nothing is
          // recorded, so a rejected edit leaves no feedback claiming it applied.
          const applied = await commit({
            status: edit.status,
            title: edit.title,
            description: edit.description,
          });
          if (!applied) return conflict;

          if (edit.feedback !== null) {
            await tx.feedback.create({
              data: {
                candidateId: row.id,
                action: edit.feedback.action,
                reason: edit.feedback.reason,
              },
            });
          }

          const edited = effectiveBounds(row);

          return {
            ok: true as const,
            candidateId: row.id,
            status: edit.status,
            noop: edit.noop,
            startSec: edited.startSec,
            endSec: edited.endSec,
          };
        }

        const candidate: ReviewCandidate = {
          id: row.id,
          status: row.status,
          startSec: row.startSec,
          endSec: row.endSec,
          userStartSec: row.userStartSec,
          userEndSec: row.userEndSec,
        };

        let decision;
        try {
          decision = decideReview(
            candidate,
            input.action,
            {
              durationSec: row.source.durationSec,
              minClipSec: row.source.minClipSec,
              maxClipSec: row.source.maxClipSec,
              ...(input.words === undefined ? {} : { words: input.words }),
            },
            {
              ...(input.startSec === undefined
                ? {}
                : { startSec: input.startSec }),
              ...(input.endSec === undefined ? {} : { endSec: input.endSec }),
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            },
          );
        } catch (error) {
          if (error instanceof ReviewError) {
            return {
              ok: false as const,
              code: "REVIEW_REJECTED" as const,
              message: error.message,
            };
          }
          throw error;
        }

        if (!decision.noop) {
          const applied = await commit({
            status: decision.status,
            userStartSec: decision.userStartSec,
            userEndSec: decision.userEndSec,
          });
          if (!applied) return conflict;
        }

        if (decision.feedback !== null) {
          await tx.feedback.create({
            data: {
              candidateId: row.id,
              action: decision.feedback.action,
              fromStart: decision.feedback.fromStart,
              fromEnd: decision.feedback.fromEnd,
              toStart: decision.feedback.toStart,
              toEnd: decision.feedback.toEnd,
              reason: decision.feedback.reason,
            },
          });
        }

        const bounds = effectiveBounds({
          ...candidate,
          userStartSec: decision.userStartSec,
          userEndSec: decision.userEndSec,
        });

        return {
          ok: true as const,
          candidateId: row.id,
          status: decision.status,
          noop: decision.noop,
          startSec: bounds.startSec,
          endSec: bounds.endSec,
        };
      });
    },

    async claimForRender({ userId, candidateId }) {
      const claimed = await db.candidate.updateMany({
        where: {
          id: candidateId,
          status: "APPROVED",
          source: { userId },
        },
        data: { status: "RENDERED" },
      });
      if (claimed.count === 1) {
        const row = await db.candidate.findUniqueOrThrow({
          where: { id: candidateId },
          select: {
            id: true,
            startSec: true,
            endSec: true,
            userStartSec: true,
            userEndSec: true,
            status: true,
          },
        });
        const bounds = effectiveBounds(row as ReviewCandidate);
        return {
          ok: true as const,
          candidateId: row.id,
          startSec: bounds.startSec,
          endSec: bounds.endSec,
        };
      }

      const existing = await db.candidate.findFirst({
        where: { id: candidateId, source: { userId } },
        select: { status: true },
      });
      if (existing === null) {
        return {
          ok: false as const,
          code: "CANDIDATE_NOT_FOUND" as const,
          message: `Candidate ${candidateId} does not exist for this account.`,
        };
      }
      if (existing.status === "RENDERED") {
        return {
          ok: false as const,
          code: "ALREADY_CONSUMED" as const,
          message: "This candidate's approval has already been consumed.",
        };
      }
      return {
        ok: false as const,
        code: "NOT_APPROVED" as const,
        message: `Candidate is ${existing.status}; only an approved candidate may be rendered.`,
      };
    },
  };
}
