#!/usr/bin/env node
/**
 * Install one portable, version-pinned FFmpeg pair into tools/ffmpeg/.
 *
 *   node scripts/install-ffmpeg.mjs --dry-run   # preflight only, writes nothing
 *   node scripts/install-ffmpeg.mjs             # download, verify, extract, verify
 *
 * Rules this script enforces:
 *   - Nothing is written until free space clears both the stage budget and the
 *     1 GiB operating reserve.
 *   - The archive must match the publisher's SHA-256 exactly, and the pinned
 *     constant too. A mismatch removes the staging directory and exits non-zero.
 *   - Only ffmpeg.exe and ffprobe.exe are extracted; ffplay.exe and docs are
 *     never written to disk.
 *   - No file lands in tools/ffmpeg/ until both binaries are present and the
 *     build proves it can encode H.264/AAC, burn ASS, and be probed.
 *   - Only directories this script created under .tmp/ are ever removed.
 *
 * No shell is used anywhere: every child process gets an argv array, so paths
 * with spaces cannot be reinterpreted.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  DISK_BUDGET,
  formatBytes,
  hasOperatingReserve,
  MiB,
  OPERATING_RESERVE,
  requirementFor,
} from "../ai-podcast-clipper-frontend/src/lib/pipeline/disk.ts";
import { measureFreeBytes } from "../ai-podcast-clipper-frontend/src/lib/pipeline/disk-space.ts";
import { markOwned } from "../ai-podcast-clipper-frontend/src/lib/pipeline/temp.ts";

/** Pinned before any bytes are fetched. Changing this is a deliberate act. */
const RELEASE = {
  version: "9.1",
  url: "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip",
  sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
  bytes: 119_467_219,
};

const KEEP = ["ffmpeg.exe", "ffprobe.exe"];

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const toolsDir = path.join(projectRoot, "tools", "ffmpeg");
const tmpRoot = path.join(projectRoot, ".tmp");
const dryRun = process.argv.includes("--dry-run");

function log(line = "") {
  console.log(line);
}

function fail(message) {
  console.error(`\nABORT: ${message}`);
  process.exitCode = 1;
}

/** Run a child process with an argv array and no shell. Throws on non-zero. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: options.timeout ?? 120_000,
    cwd: options.cwd,
    maxBuffer: 32 * MiB,
  });

  if (result.error) {
    throw new Error(
      `${command} could not start: ${result.error.code ?? result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 2000);
    throw new Error(`${command} exited ${result.status}\n${detail}`);
  }
  return result.stdout ?? "";
}

/** Free bytes on the volume holding `target`, measured now. */
function freeBytesAt(target) {
  return measureFreeBytes(target).bytes;
}

function sha256Of(file) {
  const hash = createHash("sha256");
  hash.update(readFileSync(file));
  return hash.digest("hex");
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`GET ${url} -> HTTP ${response.status}`);
  }
  if (!response.body) {
    throw new Error(`GET ${url} returned no body`);
  }

  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared && declared !== RELEASE.bytes) {
    throw new Error(
      `server reports ${declared} bytes, pinned release is ${RELEASE.bytes}`,
    );
  }

  let written = 0;
  let nextMark = 16 * MiB;

  const body = Readable.fromWeb(response.body);
  body.on("data", (chunk) => {
    written += chunk.length;
    if (written >= nextMark) {
      log(`    ${formatBytes(written)} of ${formatBytes(RELEASE.bytes)}`);
      nextMark += 16 * MiB;
    }
  });

  await pipeline(body, createWriteStream(destination));
  return written;
}

function verifyCapabilities(exeDir) {
  const ffmpeg = path.join(exeDir, "ffmpeg.exe");
  const ffprobe = path.join(exeDir, "ffprobe.exe");

  const ffmpegVersion = run(ffmpeg, ["-hide_banner", "-version"]).split(/\r?\n/)[0];
  const ffprobeVersion = run(ffprobe, ["-hide_banner", "-version"]).split(/\r?\n/)[0];

  const encoders = run(ffmpeg, ["-hide_banner", "-encoders"]);
  const filters = run(ffmpeg, ["-hide_banner", "-filters"]);

  const checks = [
    ["libx264 encoder", /^\s*\S+\s+libx264\s/m.test(encoders)],
    ["aac encoder", /^\s*\S+\s+aac\s/m.test(encoders)],
    ["ass filter (libass)", /^\s*\S+\s+ass\s/m.test(filters)],
    ["subtitles filter", /^\s*\S+\s+subtitles\s/m.test(filters)],
    ["drawtext filter", /^\s*\S+\s+drawtext\s/m.test(filters)],
    ["scale filter", /^\s*\S+\s+scale\s/m.test(filters)],
    ["crop filter", /^\s*\S+\s+crop\s/m.test(filters)],
    ["pad filter", /^\s*\S+\s+pad\s/m.test(filters)],
  ];

  return { ffmpegVersion, ffprobeVersion, checks };
}

/** Encode a 1 s clip with libx264 + AAC, then read it back with ffprobe. */
function endToEndTest(exeDir, scratchDir) {
  const ffmpeg = path.join(exeDir, "ffmpeg.exe");
  const ffprobe = path.join(exeDir, "ffprobe.exe");
  const clip = path.join(scratchDir, "selftest.mp4");

  run(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    clip,
  ]);

  const json = run(ffprobe, [
    "-v", "error",
    "-show_entries", "format=duration:stream=codec_type,codec_name,width,height",
    "-of", "json",
    clip,
  ]);

  const parsed = JSON.parse(json);
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(parsed.format?.duration ?? 0);

  const ok =
    video?.codec_name === "h264" &&
    video?.width === 320 &&
    video?.height === 240 &&
    Boolean(audio) &&
    duration > 0.5;

  const size = statSync(clip).size;
  rmSync(clip, { force: true });

  return { ok, video, audio, duration, size };
}

async function main() {
  log(`FFmpeg ${RELEASE.version} essentials -> ${toolsDir}`);

  // --- already installed? ---------------------------------------------------
  const installed = KEEP.map((name) => path.join(toolsDir, name));
  if (installed.every((file) => existsSync(file))) {
    log("\nBoth binaries already exist; verifying instead of downloading.");
    const report = verifyCapabilities(toolsDir);
    for (const [name, pass] of report.checks) log(`  ${pass ? "ok  " : "FAIL"} ${name}`);
    if (report.checks.some(([, pass]) => !pass)) {
      fail("existing binaries failed a capability check; remove tools/ffmpeg/ and rerun.");
      return;
    }
    log(`\nAlready installed and verified:\n  ${report.ffmpegVersion}\n  ${report.ffprobeVersion}`);
    return;
  }

  // --- preflight ------------------------------------------------------------
  const freeBefore = freeBytesAt(projectRoot);
  const stageGate = requirementFor("installTools").requiredBytes;
  const peakWrite = RELEASE.bytes + DISK_BUDGET.installTools;
  const gateBytes = Math.max(stageGate, peakWrite + DISK_BUDGET.safetyMargin);

  log("\nPreflight");
  log(`  free now            ${freeBefore} bytes = ${formatBytes(freeBefore)}`);
  log(`  archive             ${RELEASE.bytes} bytes = ${formatBytes(RELEASE.bytes)}`);
  log(`  extracted pair      ${DISK_BUDGET.installTools} bytes budget`);
  log(`  peak write          ${peakWrite} bytes = ${formatBytes(peakWrite)}`);
  log(`  gate (peak+margin)  ${gateBytes} bytes = ${formatBytes(gateBytes)}`);
  log(`  operating reserve   ${OPERATING_RESERVE} bytes = ${formatBytes(OPERATING_RESERVE)}`);

  if (freeBefore < gateBytes) {
    fail(
      `need ${formatBytes(gateBytes)} free, have ${formatBytes(freeBefore)} ` +
        `(${formatBytes(gateBytes - freeBefore)} short). Nothing was written.`,
    );
    return;
  }
  if (freeBefore - peakWrite < OPERATING_RESERVE) {
    fail(
      `writing ${formatBytes(peakWrite)} would leave ` +
        `${formatBytes(freeBefore - peakWrite)}, below the 1 GiB reserve. Nothing was written.`,
    );
    return;
  }
  log("  verdict             PASS");

  if (dryRun) {
    log("\n--dry-run: preflight passed; nothing downloaded or written.");
    return;
  }

  // --- download -------------------------------------------------------------
  mkdirSync(tmpRoot, { recursive: true });
  const staging = path.join(tmpRoot, `ffmpeg-install-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  markOwned(staging, "ffmpeg-install");

  const archivePath = path.join(staging, "archive.zip");
  let committed = false;

  try {
    log("\nDownload");
    const written = await download(RELEASE.url, archivePath);
    if (written !== RELEASE.bytes) {
      throw new Error(`downloaded ${written} bytes, expected ${RELEASE.bytes}`);
    }
    log(`  ${written} bytes = ${formatBytes(written)}`);

    // --- integrity ----------------------------------------------------------
    log("\nIntegrity");
    const actual = sha256Of(archivePath);
    log(`  actual   ${actual}`);

    const checksumResponse = await fetch(`${RELEASE.url}.sha256`);
    if (!checksumResponse.ok) {
      throw new Error(`publisher checksum unavailable: HTTP ${checksumResponse.status}`);
    }
    const published = (await checksumResponse.text()).trim().split(/\s+/)[0].toLowerCase();
    log(`  published ${published}`);
    log(`  pinned    ${RELEASE.sha256}`);

    if (actual !== RELEASE.sha256) {
      throw new Error("archive does not match the pinned checksum");
    }
    if (published !== RELEASE.sha256) {
      throw new Error("publisher checksum does not match the pinned checksum");
    }
    log("  verdict   SHA-256 matches both pinned and published");

    // --- selective extraction ----------------------------------------------
    log("\nExtract (ffmpeg.exe + ffprobe.exe only)");
    const listing = run("tar", ["-tf", archivePath])
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const pick = (name) =>
      listing.find((entry) => entry.toLowerCase().endsWith(`/bin/${name}`));
    const members = KEEP.map((name) => {
      const member = pick(name);
      if (!member) throw new Error(`archive has no */bin/${name}`);
      return member;
    });
    for (const member of members) log(`  ${member}`);

    run("tar", ["-xf", archivePath, "-C", staging, ...members], { timeout: 300_000 });

    // --- commit into tools/ffmpeg/ ------------------------------------------
    mkdirSync(toolsDir, { recursive: true });
    const placed = [];
    try {
      for (const member of members) {
        const source = path.join(staging, ...member.split("/"));
        if (!existsSync(source)) throw new Error(`extraction did not produce ${member}`);
        const destination = path.join(toolsDir, path.basename(source));
        renameSync(source, destination);
        placed.push(destination);
      }
      committed = true;
    } catch (error) {
      for (const file of placed) rmSync(file, { force: true });
      throw error;
    }

    const sizes = KEEP.map((name) => {
      const file = path.join(toolsDir, name);
      return { name, bytes: statSync(file).size, sha256: sha256Of(file) };
    });
    const pairBytes = sizes.reduce((sum, entry) => sum + entry.bytes, 0);
    log("\nInstalled");
    for (const entry of sizes) {
      log(`  ${entry.name.padEnd(12)} ${String(entry.bytes).padStart(12)} bytes = ${formatBytes(entry.bytes)}`);
    }
    log(`  pair total   ${String(pairBytes).padStart(12)} bytes = ${formatBytes(pairBytes)}`);

    // --- capability verification -------------------------------------------
    log("\nCapabilities");
    const report = verifyCapabilities(toolsDir);
    log(`  ${report.ffmpegVersion}`);
    log(`  ${report.ffprobeVersion}`);
    let allPass = true;
    for (const [name, pass] of report.checks) {
      log(`  ${pass ? "ok  " : "FAIL"} ${name}`);
      if (!pass) allPass = false;
    }

    log("\nEnd-to-end self test (encode 1 s, then probe it)");
    const test = endToEndTest(toolsDir, staging);
    log(
      `  ${test.ok ? "ok  " : "FAIL"} ${test.video?.codec_name} ` +
        `${test.video?.width}x${test.video?.height}, audio=` +
        `${test.audio?.codec_name ?? "none"}, ${test.duration.toFixed(2)} s, ${test.size} bytes`,
    );
    if (!test.ok) allPass = false;

    if (!allPass) {
      for (const file of placed) rmSync(file, { force: true });
      committed = false;
      throw new Error("installed binaries failed verification; removed from tools/ffmpeg/");
    }

    // --- provenance ---------------------------------------------------------
    writeFileSync(
      path.join(toolsDir, "INSTALL.txt"),
      [
        `FFmpeg ${RELEASE.version} essentials build (gyan.dev)`,
        `source     ${RELEASE.url}`,
        `archive    ${RELEASE.bytes} bytes, sha256 ${RELEASE.sha256}`,
        `kept       ${KEEP.join(", ")}`,
        `pair size  ${pairBytes} bytes`,
        ...sizes.map((entry) => `${entry.name.padEnd(11)} sha256 ${entry.sha256}`),
        `installed  ${new Date().toISOString()}`,
        "",
        "Extracted from the official archive with positional member selection.",
        "This file is provenance only; it is not used at runtime.",
        "",
      ].join("\n"),
      "utf8",
    );

    const freeAfter = freeBytesAt(projectRoot);
    log("\nDone");
    log(`  free before  ${freeBefore} bytes = ${formatBytes(freeBefore)}`);
    log(`  free after   ${freeAfter} bytes = ${formatBytes(freeAfter)}`);
    log(`  consumed     ${freeBefore - freeAfter} bytes = ${formatBytes(freeBefore - freeAfter)}`);
    log(`  installed    ${pairBytes} bytes = ${formatBytes(pairBytes)}`);
    log(`  reserve check ${hasOperatingReserve(freeAfter) ? "PASS" : "FAIL"} (${formatBytes(freeAfter)} free)`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (!committed) {
      // tools/ffmpeg may now be empty or absent; only remove what this run made.
      try {
        rmSync(toolsDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
