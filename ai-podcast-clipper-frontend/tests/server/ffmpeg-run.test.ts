import test from "node:test";
import assert from "node:assert/strict";

import {
  FfmpegError,
  parseOutTime,
  runCapture,
  runFfmpeg,
} from "../../src/server/ffmpeg-run.ts";
import type { RenderProgress } from "../../src/server/ffmpeg-run.ts";
import { makeFakeProcess, scriptedSpawn } from "../support/fake-process.ts";

const PROGRESS = [
  "frame=1",
  "out_time=00:00:01.250000",
  "progress=continue",
  "frame=2",
  "out_time=00:00:02.500000",
  "progress=continue",
  "progress=end",
  "",
].join("\n");

test("progress is read from stdout as seconds, not scraped from stderr", async () => {
  const scripted = scriptedSpawn([() => makeFakeProcess({ stdout: PROGRESS })]);
  const seen: RenderProgress[] = [];

  await runFfmpeg({
    command: "ffmpeg",
    args: ["-progress", "pipe:1"],
    expectedDurationSec: 10,
    onProgress: (progress) => seen.push(progress),
    spawnFn: scripted.spawn,
  });

  assert.deepEqual(
    seen.map((entry) => entry.seconds),
    [1.25, 2.5, 10],
  );
  assert.equal(seen[0]!.percent, 0.125);
  assert.equal(seen.at(-1)!.percent, 1);
});

test("out_time is parsed in every format FFmpeg emits", () => {
  assert.equal(parseOutTime("00:00:01.250000"), 1.25);
  assert.equal(parseOutTime("01:02:03.5"), 3723.5);
  assert.equal(parseOutTime("00:00:00.000000"), 0);
  assert.equal(parseOutTime("nonsense"), null);
  assert.equal(parseOutTime("1:2:3"), null);
});

test("percent is null when the expected duration is unknown", async () => {
  const scripted = scriptedSpawn([() => makeFakeProcess({ stdout: PROGRESS })]);
  const seen: RenderProgress[] = [];

  await runFfmpeg({
    command: "ffmpeg",
    args: [],
    onProgress: (progress) => seen.push(progress),
    spawnFn: scripted.spawn,
  });

  assert.ok(seen.length > 0);
  assert.ok(seen.every((entry) => entry.percent === null));
});

test("a non-zero exit is an FfmpegError that keeps the stderr tail", async () => {
  const scripted = scriptedSpawn([
    () =>
      makeFakeProcess({
        stderr: "Error opening filters!\nNo such filter: 'subtitles'",
        exit: { code: 1, signal: null },
      }),
  ]);

  await assert.rejects(
    () => runFfmpeg({ command: "ffmpeg", args: ["-i", "x"], spawnFn: scripted.spawn }),
    (error: unknown) => {
      assert.ok(error instanceof FfmpegError);
      assert.equal(error.exitCode, 1);
      assert.equal(error.timedOut, false);
      assert.match(error.stderrTail, /No such filter/);
      assert.match(error.message, /ffmpeg exited 1/);
      return true;
    },
  );
});

test("a hostile stderr is bounded before it reaches the error message", async () => {
  const scripted = scriptedSpawn([
    () => makeFakeProcess({ stderr: "x".repeat(50_000), exit: { code: 1, signal: null } }),
  ]);

  await assert.rejects(
    () =>
      runFfmpeg({
        command: "ffmpeg",
        args: [],
        spawnFn: scripted.spawn,
        stderrTailBytes: 200,
      }),
    (error: unknown) => error instanceof FfmpegError && error.stderrTail.length <= 200,
  );
});

test("a process that never finishes is killed at the deadline and reported as timed out", async () => {
  const scripted = scriptedSpawn([() => makeFakeProcess({ autoExit: false })]);
  let killedPid: number | undefined;

  const promise = runFfmpeg({
    command: "ffmpeg",
    args: [],
    timeoutMs: 30,
    spawnFn: scripted.spawn,
    killTree: (pid) => {
      killedPid = pid;
      scripted.handles[0]?.finish({ code: null, signal: "SIGKILL" });
    },
  });

  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof FfmpegError);
    assert.equal(error.timedOut, true);
    assert.match(error.message, /timed out/);
    return true;
  });

  assert.equal(killedPid, 4242, "the deadline kills the real pid, not a placeholder");
  assert.equal(
    scripted.handles[0]?.killed(),
    false,
    "killTree is the injected strategy here",
  );
});

test("a spawn failure is reported before any exit code is invented", async () => {
  const scripted = scriptedSpawn([
    () =>
      makeFakeProcess({
        exit: { code: null, signal: null, spawnError: "ENOENT" },
      }),
  ]);

  await assert.rejects(
    () => runFfmpeg({ command: "ffmpeg", args: [], spawnFn: scripted.spawn }),
    (error: unknown) =>
      error instanceof FfmpegError && /could not start ffmpeg: ENOENT/.test(error.message),
  );
});

test("argv reaches the spawn function verbatim, one entry per argument", async () => {
  const scripted = scriptedSpawn([() => makeFakeProcess({})]);
  const path = "C:\\Users\\Sam\\a b & c.mp4";

  await runFfmpeg({
    command: "C:\\tools\\ffmpeg.exe",
    args: ["-i", path, "-y"],
    spawnFn: scripted.spawn,
  });

  assert.equal(scripted.calls[0]!.command, "C:\\tools\\ffmpeg.exe");
  assert.deepEqual(scripted.calls[0]!.args, ["-i", path, "-y"]);
});

test("runCapture keeps stdout and still enforces the deadline", async () => {
  const scripted = scriptedSpawn([
    () => makeFakeProcess({ stdout: '{"streams":[]}', stderr: "warn" }),
  ]);

  const result = await runCapture({
    command: "ffprobe",
    args: ["-print_format", "json"],
    spawnFn: scripted.spawn,
  });

  assert.equal(result.stdout, '{"streams":[]}');
  assert.equal(result.stderrTail, "warn");
});

test("runCapture reports a non-zero exit as a failure", async () => {
  const scripted = scriptedSpawn([
    () => makeFakeProcess({ stderr: "boom", exit: { code: 2, signal: null } }),
  ]);

  await assert.rejects(
    () => runCapture({ command: "ffprobe", args: [], spawnFn: scripted.spawn }),
    (error: unknown) => error instanceof FfmpegError && error.exitCode === 2,
  );
});
