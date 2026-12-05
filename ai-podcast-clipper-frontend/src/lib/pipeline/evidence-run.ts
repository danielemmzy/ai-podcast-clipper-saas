/**
 * The first-run evidence path.
 *
 * The normal pipeline refuses to dispatch until every stage is proven, but the
 * first GPU chunk is what proves those stages. This module is the narrow,
 * explicitly-approved exception:
 *
 *  - it is reachable only through `scripts/evidence-run.ts`, never through the
 *    normal Inngest dispatch;
 *  - it requires an approval whose `operation` is exactly
 *    `EVIDENCE_OPERATION`, pinned by id;
 *  - it pins one source, one section, one chunk, one exact window and one
 *    exact attempt;
 *  - it uses a readiness policy that checks only what the web container can
 *    actually measure (`ffmpeg`, `ffprobe`, identity, disk). It deliberately
 *    does not consult `ready`, `asrRemote` or `pipeline`, because those are the
 *    facts the evidence run exists to establish;
 *  - it refuses to report the pipeline ready. A completed evidence run is
 *    recorded as an evidence run, not as a production-ready milestone.
 *
 * Everything here is pure: no Prisma, no network, no clock.
 */

import { z } from "zod";

import type { Health } from "../contracts.ts";
import { MiB, preflightDisk } from "./disk.ts";
import { estimateChunkDispatch } from "./cost.ts";
import type { CostEstimate } from "./cost.ts";
import { EVIDENCE_OPERATION } from "./modal-ledger.ts";

/** The evidence path will never approve more than this. */
export const EVIDENCE_MAX_DURATION_SEC = 60;

/**
 * A manifest is the operator's written declaration of the one GPU job they
 * intend to pay for. It is committed next to the runbook so the exact scope is
 * reviewable before the command is run.
 */
export const EvidenceManifestSchema = z
  .object({
    version: z.literal(1),
    operation: z.literal(EVIDENCE_OPERATION),
    /** The exact Approval row to consume. Not "the oldest one". */
    approvalId: z.string().min(1),
    sourceId: z.string().min(1),
    ownerUserId: z.string().min(1),
    sectionId: z.string().min(1),
    chunkId: z.string().min(1),
    startSec: z.number().int().nonnegative(),
    endSec: z.number().int().positive(),
    /** Must equal the chunk's current `attempts + 1`. */
    attempt: z.number().int().positive(),
    asr: z.literal("modal"),
    durationSec: z.number().int().positive(),
    expected: z.object({
      minWordCount: z.number().int().positive().default(1),
      /** Optional ceiling; a measurement above it is an operator-visible stop. */
      maxGpuSeconds: z.number().positive().optional(),
      /** Optional exact SHA-256 of the transcript body, for regression checks. */
      transcriptSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    }),
  })
  .superRefine((manifest, ctx) => {
    const window = manifest.endSec - manifest.startSec;
    if (window <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endSec"],
        message: "endSec must be greater than startSec",
      });
    }
    if (window !== manifest.durationSec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["durationSec"],
        message: `durationSec ${manifest.durationSec} must equal endSec - startSec (${window})`,
      });
    }
    if (manifest.durationSec > EVIDENCE_MAX_DURATION_SEC) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["durationSec"],
        message: `the evidence path is limited to ${EVIDENCE_MAX_DURATION_SEC}s, got ${manifest.durationSec}`,
      });
    }
  });

export type EvidenceManifest = z.infer<typeof EvidenceManifestSchema>;

export function parseEvidenceManifest(input: unknown): EvidenceManifest {
  return EvidenceManifestSchema.parse(input);
}

export interface EvidenceValidation {
  ok: boolean;
  reasons: string[];
}

export interface EvidenceSourceSnapshot {
  id: string;
  userId: string;
  kind: string;
  storageMode: string;
  status: string;
  durationSec: number | null;
}

export interface EvidenceSectionSnapshot {
  id: string;
  sourceId: string;
  index: number;
  startSec: number;
  endSec: number;
}

export interface EvidenceChunkSnapshot {
  id: string;
  sourceId: string;
  sectionId: string;
  index: number;
  startSec: number;
  endSec: number;
  status: string;
  attempts: number;
}

/**
 * Check the manifest against the exact rows it names. This is what makes the
 * run "one source, one chunk, one attempt": the attempt must be the next one,
 * the chunk must be PENDING, and every id must agree in both directions.
 */
export function validateEvidenceScope(input: {
  manifest: EvidenceManifest;
  source: EvidenceSourceSnapshot;
  section: EvidenceSectionSnapshot;
  chunk: EvidenceChunkSnapshot;
}): EvidenceValidation {
  const { manifest, source, section, chunk } = input;
  const reasons: string[] = [];

  if (source.id !== manifest.sourceId) {
    reasons.push(`source id ${source.id} does not match manifest ${manifest.sourceId}`);
  }
  if (source.userId !== manifest.ownerUserId) {
    reasons.push(`source owner ${source.userId} does not match manifest ${manifest.ownerUserId}`);
  }
  if (source.kind !== "UPLOAD") {
    reasons.push(`source kind is ${source.kind}; the evidence fixture must be an UPLOAD`);
  }
  if (source.storageMode !== "PERSISTED_UPLOAD") {
    reasons.push(
      `source storageMode is ${source.storageMode}; the evidence fixture must be PERSISTED_UPLOAD`,
    );
  }
  if (source.status !== "READY") {
    reasons.push(`source status is ${source.status}; the evidence run requires READY`);
  }

  if (section.id !== manifest.sectionId) {
    reasons.push(`section id ${section.id} does not match manifest ${manifest.sectionId}`);
  }
  if (section.sourceId !== manifest.sourceId) {
    reasons.push(`section belongs to ${section.sourceId}, not ${manifest.sourceId}`);
  }

  if (chunk.id !== manifest.chunkId) {
    reasons.push(`chunk id ${chunk.id} does not match manifest ${manifest.chunkId}`);
  }
  if (chunk.sourceId !== manifest.sourceId) {
    reasons.push(`chunk belongs to ${chunk.sourceId}, not ${manifest.sourceId}`);
  }
  if (chunk.sectionId !== manifest.sectionId) {
    reasons.push(`chunk belongs to section ${chunk.sectionId}, not ${manifest.sectionId}`);
  }
  if (chunk.startSec !== manifest.startSec || chunk.endSec !== manifest.endSec) {
    reasons.push(
      `chunk window is ${chunk.startSec}-${chunk.endSec}, manifest pins ${manifest.startSec}-${manifest.endSec}`,
    );
  }
  if (section.startSec > manifest.startSec || section.endSec < manifest.endSec) {
    reasons.push(
      `chunk window ${manifest.startSec}-${manifest.endSec} is outside section ${section.startSec}-${section.endSec}`,
    );
  }
  if (source.durationSec !== null && manifest.endSec > source.durationSec) {
    reasons.push(
      `chunk ends at ${manifest.endSec}s but the source is only ${source.durationSec}s`,
    );
  }

  if (chunk.status !== "PENDING") {
    reasons.push(
      `chunk status is ${chunk.status}; an evidence run starts only from PENDING so no earlier GPU job can be reused`,
    );
  }
  if (chunk.attempts !== manifest.attempt - 1) {
    reasons.push(
      `chunk has ${chunk.attempts} prior attempt(s); manifest pins attempt ${manifest.attempt}. ` +
        "A retry, a lost response or a duplicate event must not start a second GPU job — " +
        "inspect the chunk and create a new approval and manifest if another run is intended.",
    );
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * The evidence readiness policy. It is intentionally narrower than
 * `assessReadiness`: the web container cannot load WhisperX, so requiring
 * `asrRemote` or the pipeline stages here would deadlock the very run that is
 * supposed to prove them. Those facts are outcomes of this run, not inputs.
 */
export function assessEvidenceReadiness(health: Health): EvidenceValidation {
  const reasons: string[] = [];

  if (!health.ffmpeg) reasons.push("ffmpeg is missing");
  if (!health.ffprobe) reasons.push("ffprobe is missing");
  if (health.buildId === undefined || health.buildId.trim() === "") {
    reasons.push("buildId is missing from /v1/health");
  }
  if (health.modelId === undefined || health.modelId.trim() === "") {
    reasons.push("modelId is missing from /v1/health");
  }

  const disk = preflightDisk({
    stage: "analysis",
    freeBytes: health.diskFreeMb * MiB,
    scope: "remote",
  });
  if (!disk.ok) reasons.push(disk.message);

  return { ok: reasons.length === 0, reasons };
}

/** The same arithmetic the workflow will use, exposed for the preflight report. */
export function evidenceEstimate(durationSec: number): CostEstimate {
  return estimateChunkDispatch({ audioSec: durationSec, retries: 0 });
}

export interface EvidenceApprovalSnapshot {
  id: string;
  estimatedCostUsd: number;
  estimatedRuntimeSec: number;
}

/**
 * The gate re-checks cost coverage atomically when it consumes the row; this
 * preflight is for the operator's report and for the runtime bound the gate
 * does not enforce.
 */
export function validateEvidenceApproval(input: {
  manifest: EvidenceManifest;
  approval: EvidenceApprovalSnapshot | null;
  estimate: CostEstimate;
}): EvidenceValidation {
  const { manifest, approval, estimate } = input;
  const reasons: string[] = [];

  if (approval === null) {
    reasons.push(
      `no unconsumed approval ${manifest.approvalId} with operation ${EVIDENCE_OPERATION} ` +
        `for ${manifest.sourceId}/${manifest.sectionId}`,
    );
    return { ok: false, reasons };
  }

  if (approval.id !== manifest.approvalId) {
    reasons.push(`approval id ${approval.id} does not match manifest ${manifest.approvalId}`);
  }
  if (
    !Number.isFinite(approval.estimatedCostUsd) ||
    approval.estimatedCostUsd + 1e-9 < estimate.usd
  ) {
    reasons.push(
      `approval covers $${String(approval.estimatedCostUsd)} but the estimate is $${estimate.usd}`,
    );
  }
  if (
    !Number.isInteger(approval.estimatedRuntimeSec) ||
    approval.estimatedRuntimeSec < estimate.gpuSeconds
  ) {
    reasons.push(
      `approval runtime is ${String(approval.estimatedRuntimeSec)}s but the estimate is ` +
        `${estimate.gpuSeconds}s of GPU time`,
    );
  }

  return { ok: reasons.length === 0, reasons };
}
