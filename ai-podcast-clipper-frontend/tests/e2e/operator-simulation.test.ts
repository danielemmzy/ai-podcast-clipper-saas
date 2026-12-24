/**
 * End-to-end operator simulation (Workstream Q), with a scripted encoder.
 *
 * The real layout, drafting, grounding, ranking, dedupe, edit, approval,
 * render-queue, playback and usage modules all run. Only the boundaries that
 * need a database, B2, a model API or a GPU/encoder are faked. The CLI
 * (`npm run simulate:operator`) runs the identical flow with the real
 * `renderClip` against a locally synthesised fixture.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { runOperatorSimulation } from "../../src/server/operator-simulation.ts";
import { SIMULATION_CANDIDATE } from "../../src/server/operator-simulation.ts";
import type {
  RenderClipInput,
  RenderOutcome,
} from "../../src/server/render.ts";
import type {
  UploadClipInput,
  UploadClipResult,
} from "../../src/server/render-upload.ts";

const NOW = 1_763_000_000_000;

function ports() {
  const requests: RenderClipInput[] = [];
  const uploads: string[] = [];
  return {
    requests,
    uploads,
    async render(input: RenderClipInput): Promise<RenderOutcome> {
      requests.push(input);
      return {
        outputPath: "C:/tmp/simulation/clip.mp4",
        renderDir: "C:/tmp/simulation",
        captionsPath: "C:/tmp/simulation/captions.ass",
        captionFont: { family: "Impact", fallback: true, file: "impact.ttf" },
        plan: {
          args: [],
          durationSec: 30,
          width: 1080,
          height: 1920,
        },
        probe: {
          formatName: "mov,mp4,m4a,3gp,3g2,mj2",
          durationSec: 30,
          width: 1080,
          height: 1920,
          videoCodec: "h264",
          audioCodec: "aac",
          hasVideo: true,
          hasAudio: true,
        },
        bytes: 250_000,
        durationSec: 30,
        width: 1080,
        height: 1920,
      };
    },
    async upload(input: UploadClipInput): Promise<UploadClipResult> {
      uploads.push(input.key);
      return {
        key: input.key,
        bytes: 250_000,
        sha256: "simulation-sha256",
        artifactId: "artifact-simulation",
        cleanup: { dir: "C:/tmp/simulation", removed: true, reason: "removed" },
      };
    },
    async presignSource(key: string) {
      // In the test no encoder runs, so any path is enough to prove it was used.
      return `C:/media/${encodeURIComponent(key)}`;
    },
    async presignClip(key: string) {
      return `https://signed.example/${encodeURIComponent(key)}?sig=x`;
    },
  };
}

test("the operator simulation walks source → draft → edit → approve → render → playback", async () => {
  const harness = ports();
  const report = await runOperatorSimulation(harness, { now: NOW });

  // Layout: the real 600 s chunk arithmetic.
  assert.equal(report.layout.chunks, 1);
  assert.equal(report.layout.chunkEndSec, 600);

  // Drafting: real grounding, caps, ranking and dedupe.
  assert.equal(report.draft.model, "gemini-3-flash-preview");
  assert.ok(report.draft.drafted >= 2);
  assert.ok(report.draft.written >= 1);
  assert.ok(report.draft.selected >= 1);
  assert.ok(report.draft.written <= 40);

  // Every candidate is inside the chunk and inside the 20-45 s window.
  for (const candidate of report.candidates) {
    assert.ok(candidate.startSec >= 0 && candidate.endSec <= 600);
    const duration = candidate.endSec - candidate.startSec;
    assert.ok(duration >= 20 && duration <= 45, `duration ${duration}`);
  }

  // Review: a meaningful edit invalidated the approval, the no-op preserved it.
  assert.equal(report.review.editingAnApprovedCandidate, "PROPOSED");
  assert.equal(report.review.noopEdit, "preserved");
  assert.equal(report.review.approved, "APPROVED");

  // Render: consumed exactly once, through the real queue service.
  assert.equal(report.render.outcome, "rendered");
  assert.equal(report.render.jobStatus, "DONE");
  assert.equal(report.render.candidateStatus, "RENDERED");
  // Windows snap to stored word edges, so allow the sub-second snap but not a
  // drift: the clip still starts and ends where the moment does.
  assert.ok(report.render.window !== null);
  assert.ok(
    Math.abs(report.render.window.startSec - SIMULATION_CANDIDATE.startSec) <= 0.5,
  );
  assert.ok(
    Math.abs(report.render.window.endSec - SIMULATION_CANDIDATE.endSec) <= 0.5,
  );
  assert.ok(report.render.captionEvents > 0, "the clip must have captions");
  assert.equal(report.render.width, 1080);
  assert.equal(report.render.height, 1920);
  assert.equal(report.render.durationSec, 30);
  assert.deepEqual(report.render.captionFont, {
    family: "Impact",
    fallback: true,
    file: "impact.ttf",
  });
  assert.ok(report.render.outputKey !== null);

  // The render port saw the approved bounds and real captions.
  assert.equal(harness.requests.length, 1);
  const request = harness.requests[0]!.request;
  assert.ok(
    Math.abs(request.startSec - SIMULATION_CANDIDATE.startSec) <= 0.5,
  );
  assert.ok(
    Math.abs(request.endSec - SIMULATION_CANDIDATE.endSec) <= 0.5,
  );
  assert.ok(request.captions.length > 0);
  for (const event of request.captions) {
    assert.ok(event.text.split(/\s+/).length <= 5);
  }

  // Playback: the real service, a signed URL, and no private key leaked.
  assert.equal(report.playback.ok, true);
  assert.equal(report.playback.keyLeaked, false);
  assert.equal(report.playback.url, "signed");
  assert.equal(harness.uploads.length, 1);

  // Usage: one provider response, the provider's own token figures.
  assert.deepEqual(report.usage, {
    requests: 1,
    promptTokens: 1_000,
    candidateTokens: 150,
  });

  // Idempotency: same inputs, same rows; a consumed approval cannot be queued.
  assert.equal(report.idempotency.draftIsDeterministic, true);
  assert.equal(
    report.idempotency.secondDraftWrote,
    report.draft.written,
  );
  assert.equal(report.idempotency.secondEnqueueOk, false);
  assert.equal(report.idempotency.secondEnqueueCode, "ALREADY_CONSUMED");
  assert.equal(report.idempotency.jobsCreated, 1);
  // The retry issued one new provider request. That is the real call it made,
  // not a second record of the first response — one response is charged once.
  assert.equal(report.idempotency.retryProviderRequests, 1);

  // Failure and recovery: every deterministic scenario must pass.
  assert.deepEqual(report.resilience, {
    workerFailureRecorded: true,
    workerRetryRequeued: true,
    retryBackoffRespected: true,
    staleClaimRecovered: true,
    exhaustedChunkReported: true,
    operatorChunkRetryPlanned: true,
    draftRetryPlanned: true,
    renderFailureRecorded: true,
    renderRetrySucceeded: true,
    uploadFailureRecorded: true,
    uploadFailureProducedNoOutput: true,
  });
});

test("the same simulation run twice produces the same candidate rows", async () => {
  const first = await runOperatorSimulation(ports(), { now: NOW });
  const second = await runOperatorSimulation(ports(), { now: NOW });

  // Determinism is the property the evaluation harness depends on.
  assert.deepEqual(second.candidates, first.candidates);
  assert.equal(second.draft.written, first.draft.written);
  assert.equal(
    second.render.window?.startSec,
    first.render.window?.startSec,
  );
});
