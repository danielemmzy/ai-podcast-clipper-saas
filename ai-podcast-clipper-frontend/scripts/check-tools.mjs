/**
 * Honest environment report: which tools exist, which do not, and how much
 * disk is actually free right now.
 *
 * Read-only. Installs nothing, downloads nothing, contacts nothing.
 *
 *   node scripts/check-tools.mjs
 *   node scripts/check-tools.mjs --strict     # exit 1 if a Phase 1 tool is missing
 *
 * Phase 0 exit criterion: this must report the truth, including the things
 * that are missing. A green report that hides a missing ffmpeg is worse than
 * a red one.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { measureFreeBytes } from "../src/lib/pipeline/disk-space.ts";
import { formatBytes, preflightDisk } from "../src/lib/pipeline/disk.ts";
import { resolveTool, ToolMissingError } from "../src/lib/pipeline/tools.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const strict = process.argv.includes("--strict");

/**
 * Run a command and report whether it exists. `--version` is the least
 * invasive probe most tools support; a missing binary surfaces as status null
 * with an ENOENT error rather than throwing.
 */
function oneLine(text, limit = 120) {
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

function probe(command, args = ["--version"]) {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      shell: false,
    });

    if (result.error) {
      return { present: false, detail: oneLine(result.error.code ?? result.error.message) };
    }
    if (result.status !== 0) {
      return {
        present: false,
        detail: oneLine(`exited ${result.status}: ${result.stderr || result.stdout || ""}`),
      };
    }

    const firstLine = (result.stdout || result.stderr || "").trim().split(/\r?\n/)[0];
    return { present: true, detail: oneLine(firstLine) };
  } catch (error) {
    return { present: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** True if an Anton font file is installed in any of the usual Windows places. */
function findAntonFont() {
  const candidates = [
    path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts"),
    path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "Windows", "Fonts"),
    path.join(projectRoot, "assets", "fonts"),
    path.join(projectRoot, "public", "fonts"),
  ];

  const found = [];
  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (/anton/i.test(name) && /\.(ttf|otf)$/i.test(name)) {
        found.push(path.join(dir, name));
      }
    }
  }
  return found;
}

const rows = [];

function row(name, requiredFor, present, detail) {
  rows.push({ name, requiredFor, present, detail });
}

// --- media tools -----------------------------------------------------------
// The resolver decides which copy wins: env override, then the project-local
// pair, then PATH. Reporting the source is the point — "present" alone hides
// whether the portable pair is actually the one being used.
function mediaToolRow(name, requiredFor) {
  try {
    const resolved = resolveTool(name);
    const result = probe(resolved.path, ["-version"]);
    row(
      name,
      requiredFor,
      result.present,
      `${resolved.source}: ${resolved.path} — ${result.detail}`,
    );
  } catch (error) {
    if (error instanceof ToolMissingError) {
      row(name, requiredFor, false, error.message);
      return;
    }
    throw error;
  }
}

mediaToolRow("ffmpeg", "Phase 1 render");
mediaToolRow("ffprobe", "Phase 1 segment verification");

const ytdlp = probe("yt-dlp", ["--version"]);
row("yt-dlp", "Phase 1 URL adapters", ytdlp.present, ytdlp.detail);

// --- fonts -----------------------------------------------------------------
const anton = findAntonFont();
row(
  "Anton font",
  "Phase 1 burned captions",
  anton.length > 0,
  anton.length > 0 ? anton.join(", ") : "no Anton .ttf/.otf found in Windows or project font folders",
);

// --- optional local ASR ----------------------------------------------------
const python = probe("python", ["--version"]);
let asrDetail = "python not found";
let asrPresent = false;
if (python.present) {
  const asr = probe("python", ["-c", "import faster_whisper"]);
  asrPresent = asr.present;
  asrDetail = asr.present
    ? "faster_whisper importable"
    : `not installed (${asr.detail.slice(0, 80)})`;
}
row("faster-whisper", "Phase 3 local ASR (optional)", asrPresent, asrDetail);

// --- disk ------------------------------------------------------------------
// Measured now, through the Windows-aware helper. Node's statfs is not used.
// Only local stages gate: analysis runs on the remote worker.
const reading = measureFreeBytes(projectRoot);
const freeBytes = reading.bytes;
const render = preflightDisk({ stage: "render", freeBytes });

// --- output ----------------------------------------------------------------
console.log("Environment report (read-only, nothing installed)");
console.log(`  project   ${projectRoot}`);
console.log(`  node      ${process.version}  ${process.platform}/${process.arch}`);
console.log(`  cpu       ${os.cpus().length} threads  ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB RAM`);
console.log("");

const nameWidth = Math.max(...rows.map((r) => r.name.length), 4);
console.log(`${"tool".padEnd(nameWidth)}  status   needed for`);
console.log(`${"-".repeat(nameWidth)}  ------   ----------`);
for (const r of rows) {
  const status = r.present ? "present" : "MISSING";
  console.log(`${r.name.padEnd(nameWidth)}  ${status.padEnd(7)}  ${r.requiredFor}`);
  if (!r.present || r.detail.length > 0) {
    console.log(`${" ".repeat(nameWidth)}  ${r.detail}`);
  }
}

console.log("");
console.log(`disk free at project volume: ${formatBytes(freeBytes)} (measured via ${reading.source})`);
console.log(`  ${render.ok ? "PASS" : "FAIL"}  ${render.message}`);
console.log("  INFO  analysis runs on the remote worker; laptop free space does not gate it.");

const missingPhase1 = rows.filter(
  (r) => r.requiredFor.startsWith("Phase 1") && !r.present,
);

console.log("");
if (missingPhase1.length === 0) {
  console.log("Phase 1 media tools: ready.");
} else {
  console.log(
    `Phase 1 media tools: ${missingPhase1.length} missing ` +
      `(${missingPhase1.map((r) => r.name).join(", ")}). Phase 0 is unaffected.`,
  );
}

if (!render.ok) {
  console.log("Render gate: refuses to start until there is more free space.");
}

if (strict && (missingPhase1.length > 0 || !render.ok)) {
  process.exitCode = 1;
}
