/**
 * `npm run eval:workspace` — show the nine-slot human evaluation checklist.
 *
 * Read-only and local: reads fixtures/sources.json and
 * fixtures/reviewed-labels.json, validates both, and prints what each human
 * reviewer still needs to supply. It never invents a URL, right, label or
 * score, and never contacts a provider or the database.
 *
 * Exit codes: 0 workspace printed, 2 configuration, 3 invalid input.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { EvalSheetSchema, validateEvalSheet } from "../src/lib/pipeline/eval.ts";
import {
  buildEvaluationWorkspace,
  formatEvaluationWorkspace,
} from "../src/lib/pipeline/eval-workspace.ts";
import { validateReviewedLabels } from "../src/lib/pipeline/eval-labels.ts";

function readJson(path: string): unknown {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function main(): number {
  const args = process.argv.slice(2);
  let json = false;
  let sheetPath = resolve(process.cwd(), "fixtures/sources.json");
  let labelsPath = resolve(process.cwd(), "fixtures/reviewed-labels.json");
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--sheet" || arg === "--labels") {
      const next = args[i + 1];
      if (!next) throw new Error(`${arg} needs a path`);
      if (arg === "--sheet") sheetPath = resolve(process.cwd(), next);
      else labelsPath = resolve(process.cwd(), next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("eval:workspace [--json] [--sheet <path>] [--labels <path>]");
      console.log("  prints the nine-slot human evaluation checklist; read-only");
      return 0;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }

  let rawSheet: unknown;
  let rawLabels: unknown;
  try {
    rawSheet = readJson(sheetPath);
    rawLabels = readJson(labelsPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const sheet = EvalSheetSchema.safeParse(rawSheet);
  if (!sheet.success) {
    console.error(
      `sheet invalid: ${sheet.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
    return 3;
  }
  const sheetVerdict = validateEvalSheet(sheet.data);
  if (!sheetVerdict.ok) {
    console.error(
      `sheet invalid: ${sheetVerdict.problems.map((p) => `slot ${p.slotId ?? "-"}: ${p.code} ${p.message}`).join("; ")}`,
    );
    return 3;
  }
  const labelsVerdict = validateReviewedLabels(rawLabels);
  if (!labelsVerdict.ok || labelsVerdict.file === null) {
    console.error(
      `labels invalid: ${labelsVerdict.problems.map((p) => `${p.code} ${p.message}`).join("; ")}`,
    );
    return 3;
  }

  const workspace = buildEvaluationWorkspace(sheet.data, labelsVerdict.file);
  console.log(
    json ? JSON.stringify(workspace, null, 2) : formatEvaluationWorkspace(workspace),
  );
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
