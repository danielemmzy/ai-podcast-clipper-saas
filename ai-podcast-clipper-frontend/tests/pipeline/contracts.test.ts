import test from "node:test";
import assert from "node:assert/strict";

import {
  assertProcessableSource,
  assertSegmentProof,
  CandidateDraftSchema,
  DiscoveryResponseSchema,
  IDEMPOTENCY_KEY_PATTERN,
  isTerminalRun,
  parseOrThrow,
  ScanArtifactsSchema,
  ScanChunkRequestSchema,
  ScanResultSchema,
  SegmentProofSchema,
  SegmentVerificationError,
  SourceMetaSchema,
  UnprocessableSourceError,
} from "../../src/lib/contracts.ts";

const META = {
  kind: "YOUTUBE" as const,
  title: "Fixture",
  durationSec: 1_200,
};

test("source metadata parses and fills safe defaults", () => {
  const parsed = SourceMetaSchema.parse(META);
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.hasDrm, false);
  assert.equal(parsed.requiresAuth, false);
});

test("live, DRM, private and login-gated sources are refused", () => {
  assert.throws(
    () => assertProcessableSource(SourceMetaSchema.parse({ ...META, isLive: true })),
    UnprocessableSourceError,
  );
  assert.throws(
    () => assertProcessableSource(SourceMetaSchema.parse({ ...META, hasDrm: true })),
    UnprocessableSourceError,
  );
  assert.throws(
    () => assertProcessableSource(SourceMetaSchema.parse({ ...META, isPrivate: true })),
    UnprocessableSourceError,
  );
  assert.throws(
    () =>
      assertProcessableSource(SourceMetaSchema.parse({ ...META, requiresAuth: true })),
    UnprocessableSourceError,
  );

  assert.doesNotThrow(() => assertProcessableSource(SourceMetaSchema.parse(META)));
});

test("a source without a duration is not accepted", () => {
  assert.equal(SourceMetaSchema.safeParse({ kind: "UPLOAD", title: "x" }).success, false);
});

test("unknown source kinds are rejected", () => {
  assert.equal(
    SourceMetaSchema.safeParse({ ...META, kind: "VIMEO" }).success,
    false,
  );
});

test("a scan request with inverted timestamps is rejected", () => {
  const result = ScanChunkRequestSchema.safeParse({
    sourceId: "s1",
    chunkId: "c1",
    source: { kind: "UPLOAD", key: "sources/s1/original" },
    startSec: 600,
    endSec: 600,
    asr: "local",
  });
  assert.equal(result.success, false);
});

test("a valid scan request parses", () => {
  const result = ScanChunkRequestSchema.safeParse({
    sourceId: "s1",
    chunkId: "c1",
    sectionId: "sec-1",
    source: { kind: "UPLOAD", key: "sources/s1/original" },
    startSec: 570,
    endSec: 1_200,
    asr: "modal",
    approvalId: "appr_1",
  });
  assert.equal(result.success, true);
});

test("a scan request requires a source locator", () => {
  const result = ScanChunkRequestSchema.safeParse({
    sourceId: "s1",
    chunkId: "c1",
    startSec: 570,
    endSec: 1_200,
    asr: "local",
  });
  assert.equal(result.success, false);
});

test("a source locator must match its kind", () => {
  const base = {
    sourceId: "s1",
    chunkId: "c1",
    startSec: 570,
    endSec: 1_200,
    asr: "local" as const,
  };
  assert.equal(
    ScanChunkRequestSchema.safeParse({
      ...base,
      source: { kind: "UPLOAD", url: "https://youtu.be/x" },
    }).success,
    false,
  );
  assert.equal(
    ScanChunkRequestSchema.safeParse({
      ...base,
      source: { kind: "YOUTUBE", key: "sources/s1/original" },
    }).success,
    false,
  );
  assert.equal(
    ScanChunkRequestSchema.safeParse({
      ...base,
      source: { kind: "YOUTUBE", url: "https://youtu.be/x" },
    }).success,
    true,
  );
});

test("a scan result must carry measured GPU and compute metrics", () => {
  const artifacts = {
    audioKey: "sources/s1/chunks/c1/audio.wav",
    audioDurationSec: 630,
    transcriptKey: "transcripts/s1/c1.json",
    transcriptHash: "sha256:abc",
    wordCount: 120,
    observationsKey: "observations/s1/c1.json",
    verified: true,
  };
  assert.equal(ScanArtifactsSchema.safeParse(artifacts).success, true);

  const base = {
    chunkId: "c1",
    artifacts,
    candidateCount: 2,
    audioDurationSec: 630,
    modelId: "large-v2",
    gpu: "L40S" as const,
  };
  assert.equal(
    ScanResultSchema.safeParse({
      ...base,
      gpuSeconds: 42,
      computeSeconds: 40,
      realtimeFactor: 15.75,
    }).success,
    true,
  );
  // Every metric is measured by the worker; none may be omitted.
  for (const missing of ["gpuSeconds", "computeSeconds", "realtimeFactor"]) {
    const withMissing: Record<string, unknown> = {
      ...base,
      gpuSeconds: 42,
      computeSeconds: 40,
      realtimeFactor: 15.75,
    };
    delete withMissing[missing];
    assert.equal(
      ScanResultSchema.safeParse(withMissing).success,
      false,
      `${missing} must be required`,
    );
  }
});

test("a zero GPU second appears valid at the contract layer but is refused upstream", () => {
  // The schema is not the cost gate: a zero is structurally valid, and the
  // workflow is what refuses to record a free dispatch.
  const result = ScanResultSchema.safeParse({
    chunkId: "c1",
    artifacts: {
      audioKey: "a",
      audioDurationSec: 630,
      transcriptKey: "t",
      transcriptHash: "sha256:abc",
      wordCount: 1,
      verified: true,
    },
    candidateCount: 0,
    gpuSeconds: 0,
    computeSeconds: 40,
    audioDurationSec: 630,
    realtimeFactor: 15.75,
    modelId: "large-v2",
    gpu: "L40S",
  });
  assert.equal(result.success, true);
});

test("idempotency keys must carry the attempt number", () => {
  assert.equal(IDEMPOTENCY_KEY_PATTERN.test("chunk_1:2"), true);
  assert.equal(IDEMPOTENCY_KEY_PATTERN.test("chunk_1"), false);
  assert.equal(IDEMPOTENCY_KEY_PATTERN.test("chunk 1:2"), false);
});

test("a downloaded segment is verified against what was requested", () => {
  const good = SegmentProofSchema.parse({
    requestedStartSec: 570,
    requestedEndSec: 1_200,
    actualStartSec: 570,
    actualEndSec: 1_200,
    durationSec: 630,
    vcodec: "h264",
    acodec: "aac",
  });
  assert.doesNotThrow(() => assertSegmentProof(good));

  const short = { ...good, durationSec: 590 };
  assert.throws(() => assertSegmentProof(short), SegmentVerificationError);
});

test("candidate drafts require every signal", () => {
  const base = {
    startSec: 10,
    endSec: 40,
    hook: "He did not expect that",
    title: "The reveal",
    description: "A guest describes the moment the plan collapsed.",
    category: "podcast",
    confidence: 0.8,
    evidence: {},
  };

  assert.equal(CandidateDraftSchema.safeParse(base).success, false);
  assert.equal(
    CandidateDraftSchema.safeParse({
      ...base,
      signals: {
        transcript: 0.8,
        audio: 0.2,
        visual: 0.1,
        chat: 0,
        modelConfidence: 0.8,
      },
    }).success,
    true,
  );
});

test("signal values outside 0..1 are rejected", () => {
  const result = CandidateDraftSchema.safeParse({
    startSec: 10,
    endSec: 40,
    hook: "h",
    title: "t",
    description: "d",
    category: "gaming",
    confidence: 0.5,
    evidence: {},
    signals: {
      transcript: 1.4,
      audio: 0,
      visual: 0,
      chat: 0,
      modelConfidence: 0.5,
    },
  });
  assert.equal(result.success, false);
});

test("a discovery response is capped so one chunk cannot flood the queue", () => {
  const many = Array.from({ length: 21 }, (_, i) => ({
    startSec: i * 10,
    endSec: i * 10 + 30,
    hook: "h",
    title: "t",
    description: "d",
    category: "gaming",
    confidence: 0.5,
    evidence: {},
    signals: {
      transcript: 0.5,
      audio: 0.5,
      visual: 0.5,
      chat: 0.5,
      modelConfidence: 0.5,
    },
  }));

  assert.equal(DiscoveryResponseSchema.safeParse({ candidates: many }).success, false);
  assert.equal(
    DiscoveryResponseSchema.safeParse({ candidates: many.slice(0, 3) }).success,
    true,
  );
});

test("parseOrThrow explains which field failed", () => {
  assert.throws(
    () => parseOrThrow(SourceMetaSchema, { kind: "UPLOAD" }, "SourceMeta"),
    /SourceMeta failed validation — title/,
  );
});

test("only done, failed and cancelled are terminal run states", () => {
  assert.equal(isTerminalRun("done"), true);
  assert.equal(isTerminalRun("failed"), true);
  assert.equal(isTerminalRun("cancelled"), true);
  assert.equal(isTerminalRun("running"), false);
  assert.equal(isTerminalRun("queued"), false);
});
