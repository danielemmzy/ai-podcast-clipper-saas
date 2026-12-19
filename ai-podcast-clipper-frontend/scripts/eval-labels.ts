/**
 * `npm run eval:labels` — validate, import and export real reviewed labels.
 *
 * Modes (all local files, no network, no database):
 *
 *   default / --validate [path]   validate a labels file (default: fixtures/reviewed-labels.json)
 *   --import <path>               merge an incoming file into --out (dry run unless --apply)
 *   --export <path>               write the normalised labels to <path> (requires --apply)
 *
 * `--out <path>` selects the canonical file for validate/import (default:
 * fixtures/reviewed-labels.json). Synthetic fixtures are refused by the schema.
 *
 * Exit codes: 0 ok, 2 configuration/usage, 3 invalid labels, 4 read/write failure.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  REVIEWED_LABELS_KIND,
  exportReviewedLabels,
  importReviewedLabels,
  summariseReviewedLabels,
  validateReviewedLabels,
} from "../src/lib/pipeline/eval-labels.ts";
import type {
  ReviewedLabelsFile,
  ReviewedLabelsProblem,
} from "../src/lib/pipeline/eval-labels.ts";

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_INVALID = 3;
const EXIT_IO = 4;

interface Options {
  mode: "validate" | "import" | "export";
  targetPath: string | null;
  outPath: string;
  apply: boolean;
}

function parseArgs(argv: string[]): Options {
  let mode: Options["mode"] = "validate";
  let targetPath: string | null = null;
  let outPath = resolve(process.cwd(), "fixtures/reviewed-labels.json");
  let apply = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--validate") {
      mode = "validate";
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        targetPath = resolve(process.cwd(), next);
        index += 1;
      }
    } else if (arg === "--import") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--import needs a path");
      mode = "import";
      targetPath = resolve(process.cwd(), next);
      index += 1;
    } else if (arg === "--export") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--export needs a path");
      mode = "export";
      targetPath = resolve(process.cwd(), next);
      index += 1;
    } else if (arg === "--out") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--out needs a path");
      outPath = resolve(process.cwd(), next);
      index += 1;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("eval:labels [--validate [path]] [--import <path>] [--export <path>] [--out <path>] [--apply]");
      console.log("  local files only; never calls a provider or the database");
      process.exit(EXIT_OK);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }

  return { mode, targetPath, outPath, apply };
}

function readJson(path: string): unknown {
  if (!existsSync(path)) {
    throw new Error(`file not found: ${path}`);
  }
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`file is not valid JSON: ${path}`);
  }
}

function printProblems(problems: ReviewedLabelsProblem[]): void {
  for (const problem of problems) {
    console.log(
      `  problem: ${problem.index === null ? "-" : `label ${problem.index}`} ${problem.code} — ${problem.message}`,
    );
  }
}

function printSummary(file: ReviewedLabelsFile): void {
  const summary = summariseReviewedLabels(file.labels);
  console.log(
    `real reviewed labels: ${summary.total} (accepted ${summary.accepted}, rejected ${summary.rejected})`,
  );
  console.log(
    `candidate acceptance rate: ${
      summary.acceptanceRate === null
        ? "n/a (no real labels yet)"
        : `${Math.round(summary.acceptanceRate * 100)}%`
    }`,
  );
  console.log(`provenance complete: ${summary.provenanceComplete}`);
  for (const category of summary.byCategory) {
    console.log(
      `  ${category.category}: ${category.total} label(s), accepted ${category.accepted}, rejected ${category.rejected}`,
    );
  }
  console.log("synthetic fixtures: excluded from real reviewed labels");
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));

  if (options.mode === "validate") {
    const path = options.targetPath ?? options.outPath;
    let raw: unknown;
    try {
      raw = readJson(path);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return EXIT_IO;
    }
    const verdict = validateReviewedLabels(raw);
    if (!verdict.ok || verdict.file === null) {
      console.log(`labels valid: false (${path})`);
      printProblems(verdict.problems);
      return EXIT_INVALID;
    }
    console.log(`labels valid: true (${path})`);
    printSummary(verdict.file);
    return EXIT_OK;
  }

  if (options.mode === "import") {
    const incomingPath = options.targetPath;
    if (incomingPath === null) return EXIT_CONFIG;
    let incoming: unknown;
    try {
      incoming = readJson(incomingPath);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return EXIT_IO;
    }
    let existing: unknown = null;
    if (existsSync(options.outPath)) {
      try {
        existing = readJson(options.outPath);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return EXIT_IO;
      }
    }
    const result = importReviewedLabels(existing, incoming);
    if (!result.ok) {
      console.log("import refused; nothing was written");
      printProblems(result.problems);
      return EXIT_INVALID;
    }
    if (options.apply) {
      try {
        writeFileSync(options.outPath, result.json, "utf8");
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return EXIT_IO;
      }
      console.log(
        `imported ${result.added} label(s); ${result.mergedCount} total in ${options.outPath}`,
      );
    } else {
      console.log(
        `dry run: would import ${result.added} label(s); ${result.mergedCount} total (pass --apply to write)`,
      );
    }
    printSummary(result.file);
    return EXIT_OK;
  }

  // export
  if (options.targetPath === null) return EXIT_CONFIG;
  let raw: unknown;
  try {
    raw = readJson(options.outPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_IO;
  }
  const verdict = validateReviewedLabels(raw);
  if (!verdict.ok || verdict.file === null) {
    console.log("export refused: labels are invalid");
    printProblems(verdict.problems);
    return EXIT_INVALID;
  }
  const json = exportReviewedLabels(verdict.file);
  if (!options.apply) {
    console.log("dry run: validated labels are exportable (pass --apply to write)");
    console.log(json);
    return EXIT_OK;
  }
  try {
    writeFileSync(
      options.targetPath,
      exportReviewedLabels({ kind: REVIEWED_LABELS_KIND, labels: verdict.file.labels, ...(verdict.file.note === undefined ? {} : { note: verdict.file.note }) }),
      "utf8",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_IO;
  }
  console.log(`exported ${verdict.file.labels.length} label(s) to ${options.targetPath}`);
  return EXIT_OK;
}

try {
  process.exit(main());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(EXIT_CONFIG);
}
