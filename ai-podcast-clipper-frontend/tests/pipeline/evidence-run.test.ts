import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  EVIDENCE_MAX_DURATION_SEC,
  EvidenceManifestSchema,
  assessEvidenceReadiness,
  evidenceEstimate,
  parseEvidenceManifest,
  validateEvidenceApproval,
  validateEvidenceScope,
} from "../../src/lib/pipeline/evidence-run.ts";
import type {
  EvidenceChunkSnapshot,
  EvidenceManifest,
  EvidenceSectionSnapshot,
  EvidenceSourceSnapshot,
} from "../../src/lib/pipeline/evidence-run.ts";
import { EVIDENCE_OPERATION } from "../../src/lib/pipeline/modal-ledger.ts";
import type { Health } from "../../src/lib/contracts.ts";

const MANIFEST_PATH = resolve(
  process.cwd(),
  "../docs/evidence/first60.json",
);

function manifest(): EvidenceManifest {
  return {
    version: 1,
    operation: EVIDENCE_OPERATION,
    approvalId: "approval-first60",
    sourceId: "source-first60",
    ownerUserId: "user-1",
    sectionId: "section-first60",
    chunkId: "chunk-first60",
    startSec: 0,
    endSec: 60,
    attempt: 1,
    asr: "modal",
    durationSec: 60,
    expected: { minWordCount: 1, maxGpuSeconds: 120 },
  };
}

const SOURCE: EvidenceSourceSnapshot = {
  id: "source-first60",
  userId: "user-1",
  kind: "UPLOAD",
  storageMode: "PERSISTED_UPLOAD",
  status: "READY",
  durationSec: 100,
};

const SECTION: EvidenceSectionSnapshot = {
  id: "section-first60",
  sourceId: "source-first60",
  index: 0,
  startSec: 0,
  endSec: 60,
};

const CHUNK: EvidenceChunkSnapshot = {
  id: "chunk-first60",
  sourceId: "source-first60",
  sectionId: "section-first60",
  index: 0,
  startSec: 0,
  endSec: 60,
  status: "PENDING",
  attempts: 0,
};

const HEALTH: Health = {
  ffmpeg: true,
  ffprobe: true,
  ytdlp: false,
  fonts: false,
  diskFreeMb: 500_000,
  asrLocal: false,
  asrRemote: false,
  buildId: "build-1",
  modelId: "large-v2",
  volumeWarm: false,
  ready: false,
  pipeline: { media: false, asr: false, observations: false, upload: false },
  pipelineSource: "measured",
};

/* --------------------------------------------------------------- manifest */

test("the committed first60 manifest parses", () => {
  const text = readFileSync(MANIFEST_PATH, "utf8");
  const parsed = parseEvidenceManifest(JSON.parse(text));
  assert.equal(parsed.operation, EVIDENCE_OPERATION);
  assert.equal(parsed.sourceId, "source-first60");
  assert.equal(parsed.chunkId, "chunk-first60");
  assert.equal(parsed.startSec, 0);
  assert.equal(parsed.endSec, 60);
  assert.equal(parsed.attempt, 1);
  assert.equal(parsed.durationSec, 60);
});

test("the manifest rejects a different operation", () => {
  assert.throws(() =>
    EvidenceManifestSchema.parse({ ...manifest(), operation: "modal-section-scan" }),
  );
});

test("the manifest requires duration to equal the window", () => {
  assert.throws(() => EvidenceManifestSchema.parse({ ...manifest(), durationSec: 59 }));
});

test("the manifest refuses more than 60 seconds", () => {
  assert.throws(() =>
    EvidenceManifestSchema.parse({
      ...manifest(),
      endSec: EVIDENCE_MAX_DURATION_SEC + 1,
      durationSec: EVIDENCE_MAX_DURATION_SEC + 1,
    }),
  );
});

test("the manifest requires a positive attempt", () => {
  assert.throws(() => EvidenceManifestSchema.parse({ ...manifest(), attempt: 0 }));
});

/* ------------------------------------------------------------------ scope */

test("the exact fixture scope is accepted", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: SOURCE,
    section: SECTION,
    chunk: CHUNK,
  });
  assert.deepEqual(verdict, { ok: true, reasons: [] });
});

test("an ownership mismatch is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: { ...SOURCE, userId: "someone-else" },
    section: SECTION,
    chunk: CHUNK,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /owner/);
});

test("a source that is not READY is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: { ...SOURCE, status: "CREATED" },
    section: SECTION,
    chunk: CHUNK,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /requires READY/);
});

test("a chunk that already has an attempt is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: SOURCE,
    section: SECTION,
    chunk: { ...CHUNK, attempts: 1 },
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /second GPU job/);
});

test("a chunk that is not PENDING is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: SOURCE,
    section: SECTION,
    chunk: { ...CHUNK, status: "FETCHING" },
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /PENDING/);
});

test("a chunk window outside its section is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: SOURCE,
    section: { ...SECTION, endSec: 30 },
    chunk: CHUNK,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /outside section/);
});

test("a chunk past the end of the source is refused", () => {
  const verdict = validateEvidenceScope({
    manifest: manifest(),
    source: { ...SOURCE, durationSec: 30 },
    section: SECTION,
    chunk: CHUNK,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /only 30s/);
});

/* -------------------------------------------------------------- readiness */

test("evidence readiness ignores ready/asrRemote/pipeline but checks identity and disk", () => {
  const verdict = assessEvidenceReadiness(HEALTH);
  assert.deepEqual(verdict, { ok: true, reasons: [] });

  assert.match(
    assessEvidenceReadiness({ ...HEALTH, ffmpeg: false }).reasons.join(" "),
    /ffmpeg/,
  );
  assert.match(
    assessEvidenceReadiness({ ...HEALTH, buildId: undefined }).reasons.join(" "),
    /buildId/,
  );
  assert.match(
    assessEvidenceReadiness({ ...HEALTH, modelId: undefined }).reasons.join(" "),
    /modelId/,
  );
  assert.match(
    assessEvidenceReadiness({ ...HEALTH, diskFreeMb: 0 }).reasons.join(" "),
    /free|disk|space/i,
  );
});

/* --------------------------------------------------------------- estimate */

test("the evidence estimate is the 63 GPU-second cold-start figure", () => {
  const estimate = evidenceEstimate(60);
  assert.equal(estimate.gpuSeconds, 63);
  assert.ok(Math.abs(estimate.usd - 0.034146) < 1e-12);
  assert.ok(
    Math.abs(estimate.usdPerSourceHour - 0.034146 / (60 / 3_600)) < 1e-12,
  );
});

/* --------------------------------------------------------------- approval */

test("an unconsumed approval that covers cost and runtime is accepted", () => {
  const estimate = evidenceEstimate(60);
  const verdict = validateEvidenceApproval({
    manifest: manifest(),
    approval: {
      id: "approval-first60",
      estimatedCostUsd: 0.0342,
      estimatedRuntimeSec: 63,
    },
    estimate,
  });
  assert.deepEqual(verdict, { ok: true, reasons: [] });
});

test("a missing approval is refused", () => {
  const verdict = validateEvidenceApproval({
    manifest: manifest(),
    approval: null,
    estimate: evidenceEstimate(60),
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /no unconsumed approval/);
});

test("the approval must be the pinned id", () => {
  const verdict = validateEvidenceApproval({
    manifest: manifest(),
    approval: {
      id: "a-different-approval",
      estimatedCostUsd: 1,
      estimatedRuntimeSec: 300,
    },
    estimate: evidenceEstimate(60),
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /does not match manifest/);
});

test("the approval must cover both cost and runtime", () => {
  const estimate = evidenceEstimate(60);
  const cheap = validateEvidenceApproval({
    manifest: manifest(),
    approval: {
      id: "approval-first60",
      estimatedCostUsd: 0.0341,
      estimatedRuntimeSec: 63,
    },
    estimate,
  });
  assert.equal(cheap.ok, false);
  assert.match(cheap.reasons.join(" "), /covers/);

  const short = validateEvidenceApproval({
    manifest: manifest(),
    approval: {
      id: "approval-first60",
      estimatedCostUsd: 1,
      estimatedRuntimeSec: 62,
    },
    estimate,
  });
  assert.equal(short.ok, false);
  assert.match(short.reasons.join(" "), /runtime/);
});
