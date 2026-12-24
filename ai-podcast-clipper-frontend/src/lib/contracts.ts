/**
 * Wire contracts between the Next.js orchestrator and the Python worker.
 *
 * Both sides validate against these shapes. They are the only place a payload
 * layout is defined, so a worker change cannot silently drift from the caller.
 *
 * Pure schemas — importing this module must not pull in env validation, S3, or
 * Prisma, because it is also used by tests and by the worker's contract tests.
 */

import { z } from "zod";

export const SOURCE_KINDS = ["UPLOAD", "YOUTUBE", "TWITCH"] as const;
export const SourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const ASR_ENGINES = ["local", "modal"] as const;
export const AsrEngineSchema = z.enum(ASR_ENGINES);
export type AsrEngine = z.infer<typeof AsrEngineSchema>;

export const RUN_STATES = [
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
] as const;
export const RunStateSchema = z.enum(RUN_STATES);
export type RunState = z.infer<typeof RunStateSchema>;

export const TERMINAL_RUN_STATES: readonly RunState[] = [
  "done",
  "failed",
  "cancelled",
];

export function isTerminalRun(state: RunState): boolean {
  return TERMINAL_RUN_STATES.includes(state);
}

/* ------------------------------------------------------------------ sources */

export const ProbeRequestSchema = z.object({
  kind: SourceKindSchema,
  url: z.string().url().optional(),
});
export type ProbeRequest = z.infer<typeof ProbeRequestSchema>;

export const SourceMetaSchema = z.object({
  kind: SourceKindSchema,
  providerId: z.string().min(1).optional(),
  title: z.string().min(1),
  durationSec: z.number().finite().positive(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  thumbnailUrl: z.string().url().optional(),
  language: z.string().min(2).max(16).optional(),
  isLive: z.boolean().default(false),
  isPrivate: z.boolean().default(false),
  requiresAuth: z.boolean().default(false),
  hasDrm: z.boolean().default(false),
});
export type SourceMeta = z.infer<typeof SourceMetaSchema>;

export class UnprocessableSourceError extends Error {
  readonly reason: string;
  readonly detail: string;

  constructor(reason: string, detail: string) {
    super(`Source cannot be processed (${reason}): ${detail}`);
    this.name = "UnprocessableSourceError";
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * Refuse before a single byte is downloaded. There is deliberately no override
 * flag: DRM, private and subscriber-only content are out of scope by design.
 */
export function assertProcessableSource(meta: SourceMeta): void {
  if (meta.isLive) {
    throw new UnprocessableSourceError(
      "live",
      "this is an active livestream; wait until a VOD exists",
    );
  }
  if (meta.hasDrm) {
    throw new UnprocessableSourceError(
      "drm",
      "DRM-protected content is never processed",
    );
  }
  if (meta.isPrivate) {
    throw new UnprocessableSourceError(
      "private",
      "the source is not publicly accessible",
    );
  }
  if (meta.requiresAuth) {
    throw new UnprocessableSourceError(
      "requires-auth",
      "subscriber-only or login-gated content is out of scope",
    );
  }
}

/* ------------------------------------------------------------------- chunks */

/** `<chunkId>:<attempt>` — one dispatch identity per claim. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}:\d+$/;

export const IdempotencyKeySchema = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN, "expected '<chunkId>:<attempt>'");
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

/**
 * How the worker can reach the media for a chunk.
 *
 * This is a deliberate SSRF boundary, not a convenience: the worker only knows
 * the canonical locator the orchestrator stored. `UPLOAD` is an object key; the
 * URL variants are validated again by the worker against a host allowlist.
 */
export const ScanSourceLocatorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("UPLOAD"), key: z.string().min(1) }),
  z.object({ kind: z.literal("YOUTUBE"), url: z.string().url() }),
  z.object({ kind: z.literal("TWITCH"), url: z.string().url() }),
]);
export type ScanSourceLocator = z.infer<typeof ScanSourceLocatorSchema>;

export const ScanChunkRequestSchema = z
  .object({
    sourceId: z.string().min(1),
    chunkId: z.string().min(1),
    /** Warm-container grouping and approval scoping; not the work unit. */
    sectionId: z.string().min(1).optional(),
    source: ScanSourceLocatorSchema,
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    asr: AsrEngineSchema,
    /** Present only when `asr` is "modal" and an approval was recorded. */
    approvalId: z.string().min(1).optional(),
  })
  .refine((value) => value.endSec > value.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type ScanChunkRequest = z.infer<typeof ScanChunkRequestSchema>;

/**
 * What a finished scan must hand back before a chunk is allowed to complete.
 *
 * `verified` is the worker's own ffprobe confirmation that the segment it
 * downloaded matches the range it was asked for. It is deliberately a claim
 * plus data: the caller re-checks the duration against the chunk's expected
 * length, so a false claim cannot turn a half-processed chunk into COMPLETED.
 */
export const ScanArtifactsSchema = z.object({
  audioKey: z.string().min(1),
  audioDurationSec: z.number().finite().positive(),
  audioBytes: z.number().int().nonnegative().optional(),
  transcriptKey: z.string().min(1),
  transcriptHash: z.string().min(1),
  wordCount: z.number().int().positive(),
  /**
   * Points at a `ChunkObservations` JSON object. Optional so a worker without
   * scene detection still produces a valid transcript-only chunk.
   */
  observationsKey: z.string().min(1).optional(),
  sceneCount: z.number().int().nonnegative().optional(),
  rmsPeak: z.number().min(0).max(1).optional(),
  verified: z.boolean(),
});
export type ScanArtifacts = z.infer<typeof ScanArtifactsSchema>;

export const ScanResultSchema = z.object({
  /** Must match the chunk that was dispatched; a mismatch is a failure. */
  chunkId: z.string().min(1),
  artifacts: ScanArtifactsSchema,
  /** Reported for observability; candidate policies live in ranking (T-023). */
  candidateCount: z.number().int().nonnegative(),
  /** Wall-clock seconds the GPU function was alive for this run. */
  gpuSeconds: z.number().finite().nonnegative(),
  /** Seconds actually spent in ASR + analysis, excluding cold start. */
  computeSeconds: z.number().finite().nonnegative(),
  audioDurationSec: z.number().finite().positive(),
  /** audioDurationSec / computeSeconds; the T-020 number. */
  realtimeFactor: z.number().finite().positive(),
  modelId: z.string().min(1),
  gpu: z.enum(["L40S", "T4"]),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

export const RunHandleSchema = z.object({
  runId: z.string().min(1),
  state: RunStateSchema,
  /** 0..1, best effort. */
  progress: z.number().min(0).max(1).default(0),
  stage: z.string().min(1).optional(),
  error: z.string().min(1).optional(),
  /** Echoes the dispatch identity so a poll can prove which attempt it is. */
  chunkId: z.string().min(1).optional(),
  idempotencyKey: IdempotencyKeySchema.optional(),
  /**
   * Present only on a `done` scan. Optional at the schema level because render
   * handles also use this shape; the scan workflow enforces that `done` without
   * a result is a failure.
   */
  result: ScanResultSchema.optional(),
});
export type RunHandle = z.infer<typeof RunHandleSchema>;

/* ------------------------------------------------------------------ segment */

export const SegmentProofSchema = z
  .object({
    requestedStartSec: z.number().finite().nonnegative(),
    requestedEndSec: z.number().finite().positive(),
    actualStartSec: z.number().finite().nonnegative(),
    actualEndSec: z.number().finite().positive(),
    durationSec: z.number().finite().positive(),
    vcodec: z.string().min(1),
    acodec: z.string().min(1),
  })
  .refine((value) => value.actualEndSec > value.actualStartSec, {
    message: "actualEndSec must be greater than actualStartSec",
    path: ["actualEndSec"],
  });
export type SegmentProof = z.infer<typeof SegmentProofSchema>;

export class SegmentVerificationError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(`Downloaded segment failed verification: ${detail}`);
    this.name = "SegmentVerificationError";
    this.detail = detail;
  }
}

/**
 * A segment is only trusted when its measured duration matches what was asked
 * for, within tolerance. This is the check that prevents a 30 s range request
 * silently becoming a 2 s fragment and poisoning the transcript.
 */
export function assertSegmentProof(
  proof: SegmentProof,
  toleranceSec = 2,
): void {
  const requested = proof.requestedEndSec - proof.requestedStartSec;
  const delta = Math.abs(proof.durationSec - requested);

  if (delta > toleranceSec) {
    throw new SegmentVerificationError(
      `requested ${requested.toFixed(1)} s but got ${proof.durationSec.toFixed(1)} s (${delta.toFixed(1)} s off)`,
    );
  }
  if (proof.actualStartSec < 0) {
    throw new SegmentVerificationError("negative start timestamp");
  }
}

/* --------------------------------------------------------------- candidates */

export const SIGNAL_KEYS = [
  "transcript",
  "audio",
  "visual",
  "chat",
  "modelConfidence",
] as const;

export const SignalsSchema = z.object({
  transcript: z.number().min(0).max(1),
  audio: z.number().min(0).max(1),
  visual: z.number().min(0).max(1),
  chat: z.number().min(0).max(1),
  modelConfidence: z.number().min(0).max(1),
});
export type Signals = z.infer<typeof SignalsSchema>;

/** Model-emitted optional text fields may arrive as null; treat that as absent. */
const OptionalModelText = (max: number) =>
  z.preprocess((value) => (value === null ? undefined : value), z.string().max(max).optional());

export const CandidateDraftSchema = z
  .object({
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    hook: z.string().min(1).max(300),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(2_000),
    category: z.string().min(1).max(64),
    signals: SignalsSchema,
    confidence: z.number().min(0).max(1),
    evidence: z.object({
      transcript: OptionalModelText(4_000),
      audioNotes: OptionalModelText(1_000),
      visualNotes: OptionalModelText(1_000),
      chatNotes: OptionalModelText(1_000),
      uncertainty: OptionalModelText(1_000),
    }),
  })
  .refine((value) => value.endSec > value.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type CandidateDraft = z.infer<typeof CandidateDraftSchema>;

export const DiscoveryResponseSchema = z.object({
  candidates: z.array(CandidateDraftSchema).max(20),
  notes: OptionalModelText(2_000),
});
export type DiscoveryResponse = z.infer<typeof DiscoveryResponseSchema>;

/* ------------------------------------------------------- chunk observations */

/**
 * What the worker measures about a chunk (T-021). Raw evidence only — scene
 * cut instants, loudness samples and chat buckets. It is deliberately not a
 * candidate: a loud moment has to earn a candidate through ranking.
 *
 * All timestamps are GLOBAL seconds from the start of the source, matching the
 * transcript and the layout. Chunk-local times never leave the worker.
 */
export const LoudnessSampleSchema = z.object({
  atSec: z.number().finite().nonnegative(),
  /** RMS in dBFS, so 0 is full scale and -60 is near silence. */
  rmsDbfs: z.number().finite().max(0),
});

export const ChatBucketSchema = z.object({
  atSec: z.number().finite().nonnegative(),
  count: z.number().int().nonnegative(),
});

export const ChunkObservationsSchema = z.object({
  chunkId: z.string().min(1),
  sceneCuts: z.array(z.number().finite().nonnegative()).max(5_000),
  loudness: z.array(LoudnessSampleSchema).max(50_000),
  /** Absent when the source has no chat replay (an upload, for example). */
  chat: z.array(ChatBucketSchema).max(50_000).optional(),
});
export type ChunkObservations = z.infer<typeof ChunkObservationsSchema>;
export type LoudnessSample = z.infer<typeof LoudnessSampleSchema>;
export type ChatBucket = z.infer<typeof ChatBucketSchema>;

/* ------------------------------------------------------------------ render */

export const CaptionChunkSchema = z
  .object({
    text: z.string().min(1),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
  })
  .refine((value) => value.endSec > value.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type CaptionChunkPayload = z.infer<typeof CaptionChunkSchema>;

export const RenderRequestSchema = z
  .object({
    sourceId: z.string().min(1),
    candidateId: z.string().min(1),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    width: z.number().int().positive().default(1080),
    height: z.number().int().positive().default(1920),
    captions: z.array(CaptionChunkSchema),
  })
  .refine((value) => value.endSec > value.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type RenderRequest = z.infer<typeof RenderRequestSchema>;

/* ------------------------------------------------------------------ health */

/**
 * The stages a chunk needs. The worker reports each one separately so a
 * reachable service cannot be mistaken for a working pipeline: a skeleton
 * container can answer `/v1/health` while every paid stage is a placeholder.
 */
export const PIPELINE_STAGES = [
  "media",
  "asr",
  "observations",
  "upload",
] as const;
export const PipelineStageSchema = z.enum(PIPELINE_STAGES);
export type PipelineStage = z.infer<typeof PipelineStageSchema>;

export const HealthPipelineSchema = z.object({
  media: z.boolean(),
  asr: z.boolean(),
  observations: z.boolean(),
  upload: z.boolean(),
});
export type HealthPipeline = z.infer<typeof HealthPipelineSchema>;

export const HealthSchema = z.object({
  ffmpeg: z.boolean(),
  ffprobe: z.boolean(),
  ytdlp: z.boolean(),
  fonts: z.boolean(),
  diskFreeMb: z.number().nonnegative(),
  asrLocal: z.boolean(),
  asrRemote: z.boolean(),
  /**
   * T-017: identity of the image actually running. Optional at the schema level
   * because the in-memory fake predates them; the pre-dispatch readiness gate
   * requires both when a real worker is configured, so a stale container cannot
   * silently serve last week's model.
   */
  buildId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  /** Whether the model cache volume is warm. A cold start is paid time. */
  volumeWarm: z.boolean().optional(),
  /**
   * The worker's own answer to "could a chunk complete right now?". Optional for
   * backward compatibility with older containers, but the readiness gate treats
   * a missing value as not ready.
   */
  ready: z.boolean().optional(),
  /**
   * Per-stage readiness. `measured` on the GPU container (it has the real
   * implementations), `declared` on the web container (an operator attestation
   * after the GPU image is deployed and verified).
   */
  pipeline: HealthPipelineSchema.optional(),
  pipelineSource: z.enum(["measured", "declared"]).optional(),
  /** Non-secret presence flags for the worker container's environment. */
  configuration: z
    .object({
      s3BucketConfigured: z.boolean().optional(),
      s3CredentialsConfigured: z.boolean().optional(),
      s3EndpointConfigured: z.boolean().optional(),
      authTokenConfigured: z.boolean().optional(),
      asrModel: z.string().optional(),
      gpu: z.string().optional(),
      urlSourcesAllowed: z.boolean().optional(),
      missing: z.array(z.string()).optional(),
    })
    .optional(),
  /** Exact missing variable names, shown without values. */
  configProblems: z.array(z.string()).optional(),
});
export type Health = z.infer<typeof HealthSchema>;

/* ----------------------------------------------------------------- helpers */

export interface ParseSuccess<T> {
  ok: true;
  value: T;
}

export interface ParseFailure {
  ok: false;
  issues: { path: string; message: string }[];
}

export function parseOrThrow<T>(
  schema: z.ZodType<T>,
  input: unknown,
  label: string,
): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`${label} failed validation — ${issues}`);
  }
  return result.data;
}
