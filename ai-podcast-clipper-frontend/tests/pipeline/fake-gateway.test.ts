import test from "node:test";
import assert from "node:assert/strict";

import { FakeGateway } from "../../src/server/fake-gateway.ts";
import type { ScanChunkRequest } from "../../src/lib/contracts.ts";

function request(overrides: Partial<ScanChunkRequest> = {}): ScanChunkRequest {
  return {
    sourceId: "source-1",
    chunkId: "chunk-1",
    sectionId: "section-1",
    source: { kind: "UPLOAD", key: "sources/source-1/original" },
    startSec: 0,
    endSec: 630,
    asr: "local",
    ...overrides,
  };
}

test("the same idempotency key returns the same run", async () => {
  const gateway = new FakeGateway();
  const first = await gateway.scanChunk(request(), "chunk-1:1");
  const second = await gateway.scanChunk(request(), "chunk-1:1");

  assert.equal(first.runId, second.runId);
  assert.equal(gateway.dispatchAttempts, 1);
});

test("a new attempt number creates a new run", async () => {
  const gateway = new FakeGateway();
  const first = await gateway.scanChunk(request(), "chunk-1:1");
  const second = await gateway.scanChunk(request(), "chunk-1:2");

  assert.notEqual(first.runId, second.runId);
  assert.equal(gateway.dispatchAttempts, 2);
});

test("dispatch returns immediately rather than completing", async () => {
  const gateway = new FakeGateway({ pollsToFinish: 3 });
  const handle = await gateway.scanChunk(request(), "chunk-1:1");

  assert.equal(handle.state, "running");
  assert.ok(handle.progress < 1);

  const polled = await gateway.getRun(handle.runId);
  assert.equal(polled.state, "running");
});

test("polling eventually reports completion", async () => {
  const gateway = new FakeGateway({ pollsToFinish: 2 });
  const handle = await gateway.scanChunk(request(), "chunk-1:1");

  await gateway.getRun(handle.runId);
  const finished = await gateway.getRun(handle.runId);

  assert.equal(finished.state, "done");
  assert.equal(finished.progress, 1);
});

test("a scripted dispatch failure surfaces as a failed run", async () => {
  const gateway = new FakeGateway({ failOnDispatch: { 1: "container refused" } });
  const handle = await gateway.scanChunk(request(), "chunk-1:1");

  assert.equal(handle.state, "failed");
  assert.equal(handle.error, "container refused");
});

test("cancelling a running job is immediate", async () => {
  const gateway = new FakeGateway();
  const handle = await gateway.scanChunk(request(), "chunk-1:1");
  await gateway.cancelRun(handle.runId);

  const polled = await gateway.getRun(handle.runId);
  assert.equal(polled.state, "cancelled");
});

test("an unknown run id reports failed rather than throwing", async () => {
  const gateway = new FakeGateway();
  const missing = await gateway.getRun("does-not-exist");
  assert.equal(missing.state, "failed");
  assert.equal(missing.error, "unknown run");
});

test("cancelling an unknown run is a no-op", async () => {
  const gateway = new FakeGateway();
  await assert.doesNotReject(() => gateway.cancelRun("nope"));
});

test("the handle echoes the dispatch identity", async () => {
  const gateway = new FakeGateway();
  const handle = await gateway.scanChunk(request(), "chunk-1:3");

  assert.equal(handle.chunkId, "chunk-1");
  assert.equal(handle.idempotencyKey, "chunk-1:3");
});

test("getRunByChunk returns the newest run and null when unknown", async () => {
  const gateway = new FakeGateway();

  assert.equal(await gateway.getRunByChunk("chunk-1"), null);

  const first = await gateway.scanChunk(request(), "chunk-1:1");
  assert.equal((await gateway.getRunByChunk("chunk-1"))?.runId, first.runId);

  const second = await gateway.scanChunk(request(), "chunk-1:2");
  const found = await gateway.getRunByChunk("chunk-1");
  assert.equal(found?.runId, second.runId);
  assert.equal(found?.idempotencyKey, "chunk-1:2");
});

test("a lost dispatch response leaves an adoptable run behind", async () => {
  const gateway = new FakeGateway({
    loseResponseOnDispatch: { 1: "socket closed before the response" },
  });

  await assert.rejects(
    () => gateway.scanChunk(request(), "chunk-1:1"),
    /socket closed/,
  );

  const adopted = await gateway.getRunByChunk("chunk-1");
  assert.ok(adopted);
  assert.equal(adopted.chunkId, "chunk-1");
  assert.equal(adopted.state, "running");

  // Replaying the same key returns the run rather than dispatching again.
  const replay = await gateway.scanChunk(request(), "chunk-1:1");
  assert.equal(replay.runId, adopted.runId);
  assert.equal(gateway.dispatchAttempts, 1);
});

test("probe returns metadata without touching media", async () => {
  const gateway = new FakeGateway();
  const meta = await gateway.probe({ kind: "YOUTUBE", url: "https://example.com/v" });

  assert.equal(meta.kind, "YOUTUBE");
  assert.ok(meta.durationSec > 0);
  assert.equal(meta.isLive, false);
});

test("probe refuses a kind the worker cannot handle", async () => {
  const gateway = new FakeGateway({ unsupportedKinds: ["TWITCH"] });
  await assert.rejects(
    () => gateway.probe({ kind: "TWITCH", url: "https://example.com/v" }),
    /unsupported source kind/,
  );
});

test("render dispatch is idempotent too", async () => {
  const gateway = new FakeGateway();
  const payload = {
    sourceId: "source-1",
    candidateId: "candidate-1",
    startSec: 10,
    endSec: 40,
    width: 1080,
    height: 1920,
    captions: [{ text: "hello there", startSec: 10, endSec: 15 }],
  };

  const first = await gateway.render(payload, "candidate-1:1");
  const second = await gateway.render(payload, "candidate-1:1");
  assert.equal(first.runId, second.runId);
});

test("health reports the measured disk situation honestly", async () => {
  const gateway = new FakeGateway({ diskFreeMb: 1_034 });
  const health = await gateway.health();

  assert.equal(health.diskFreeMb, 1_034);
  assert.equal(health.ffmpeg, true);
  assert.equal(health.ytdlp, false);
  // The fake answers, but it is honest that no stage can run.
  assert.equal(health.ready, false);
  assert.deepEqual(health.pipeline, {
    media: false,
    asr: false,
    observations: false,
    upload: false,
  });
});
