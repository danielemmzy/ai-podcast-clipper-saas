/**
 * Event-payload contracts for the durable workflows.
 *
 * Every Inngest event is untrusted JSON. A malformed payload cannot be fixed by
 * retrying, so parsing fails loudly before the function touches the database or
 * dispatches work. These schemas are pure and importable without `~/env`, db or
 * S3, so the contract can be tested deterministically.
 */

import { z } from "zod";

export const ScanSourceEventDataSchema = z.object({
  sourceId: z.string().min(1),
});

export const ScanChunkEventDataSchema = z.object({
  chunkId: z.string().min(1),
  /** Optional one-shot approval id; non-string/empty values are ignored. */
  approvalId: z.unknown().optional(),
});

export const DraftChunkEventDataSchema = z.object({
  chunkId: z.string().min(1),
});

export const FinalizeSourceEventDataSchema = z.object({
  sourceId: z.string().min(1),
});

export type ScanSourceEventData = z.infer<typeof ScanSourceEventDataSchema>;
export type ScanChunkEventData = { chunkId: string; approvalId?: string };
export type DraftChunkEventData = z.infer<typeof DraftChunkEventDataSchema>;
export type FinalizeSourceEventData = z.infer<
  typeof FinalizeSourceEventDataSchema
>;

export const InngestTestEventDataSchema = z.object({
  requestId: z
    .string()
    .trim()
    .min(4)
    .max(80)
    .regex(/^[A-Za-z0-9_.:-]+$/, "requestId must be a safe identifier"),
});

export type InngestTestEventData = z.infer<typeof InngestTestEventDataSchema>;

export function parseInngestTestEventData(data: unknown): InngestTestEventData {
  const parsed = InngestTestEventDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(
      "system/inngest.test.requested requires a safe data.requestId (4-80 chars)",
    );
  }
  return parsed.data;
}

export function parseScanSourceEventData(data: unknown): ScanSourceEventData {
  const parsed = ScanSourceEventDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error("scan/source.requested requires a non-empty data.sourceId");
  }
  return parsed.data;
}

export function parseScanChunkEventData(data: unknown): ScanChunkEventData {
  const parsed = ScanChunkEventDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error("scan/chunk.requested requires a non-empty data.chunkId");
  }
  const approvalId =
    typeof parsed.data.approvalId === "string" &&
    parsed.data.approvalId.length > 0
      ? parsed.data.approvalId
      : undefined;
  return approvalId === undefined
    ? { chunkId: parsed.data.chunkId }
    : { chunkId: parsed.data.chunkId, approvalId };
}

export function parseDraftChunkEventData(data: unknown): DraftChunkEventData {
  const parsed = DraftChunkEventDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(
      "candidates/draft.requested requires a non-empty data.chunkId",
    );
  }
  return parsed.data;
}

export function parseFinalizeSourceEventData(
  data: unknown,
): FinalizeSourceEventData {
  const parsed = FinalizeSourceEventDataSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(
      "candidates/finalize.requested requires a non-empty data.sourceId",
    );
  }
  return parsed.data;
}
