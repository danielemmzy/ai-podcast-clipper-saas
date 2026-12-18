/**
 * `npm run eval:report` — the evaluation sheet and, optionally, its verdict.
 *
 * Two modes, both read-only:
 *
 *  - default: validate `fixtures/sources.json` and print what is runnable and
 *    what is deferred, so an incomplete sheet is caught before anything is
 *    approved or paid for;
 *  - `--score`: additionally read the sources the approved slots name and score
 *    every one that exists in the database against the acceptance criteria.
 *
 * It never dispatches a chunk, calls Gemini, renders or writes a row. A source
 * that does not exist yet is reported as "not started", not as a failure: the
 * sheet is the plan, the database is what has happened.
 *
 * Exit codes: 0 report produced, 2 configuration, 3 sheet invalid,
 * 4 database, 5 usage.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PrismaClient } from "@prisma/client";

import {
  EvalSheetSchema,
  evaluateReviewedCandidates,
  evaluateSourceAcceptance,
  planEvalRun,
  summariseEvalRun,
  summariseReviewedByCategory,
  validateEvalSheet,
} from "../src/lib/pipeline/eval.ts";
import type {
  EvalCandidateFacts,
  EvalSourceFacts,
  EvalSourceResult,
} from "../src/lib/pipeline/eval.ts";
import { parseSourceUrl } from "../src/lib/sources/url.ts";

const EXIT_OK = 0;
const EXIT_CONFIG = 2;
const EXIT_SHEET = 3;
const EXIT_DATABASE = 4;
const EXIT_USAGE = 5;

/** The reviewed ceiling; the ledger's own cap is $24. */
const DEFAULT_CEILING_USD = 22;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

interface Options {
  score: boolean;
  json: boolean;
  sheetPath: string;
  ceilingUsd: number;
}

function parseArgs(argv: string[]): Options {
  let score = false;
  let json = false;
  let sheetPath = resolve(process.cwd(), "fixtures/sources.json");
  let ceilingUsd = DEFAULT_CEILING_USD;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--score") score = true;
    else if (arg === "--json") json = true;
    else if (arg === "--sheet") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--sheet needs a path");
      sheetPath = resolve(process.cwd(), next);
      index += 1;
    } else if (arg.startsWith("--ceiling-usd=")) {
      ceilingUsd = Number(arg.slice("--ceiling-usd=".length));
      if (!Number.isFinite(ceilingUsd) || ceilingUsd <= 0) {
        throw new Error("--ceiling-usd must be a positive number");
      }
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "eval:report [--score] [--json] [--sheet <path>] [--ceiling-usd=<n>]",
      );
      console.log("  default: validate the sheet and show the plan");
      console.log("  --score: also score every source the sheet names");
      console.log("  read-only: never dispatches, never renders, never writes");
      process.exit(EXIT_OK);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }

  return { score, json, sheetPath, ceilingUsd };
}

function loadSheet(path: string) {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`cannot read the sheet at ${path}`);
  }
  const parsed = EvalSheetSchema.safeParse(JSON.parse(raw) as unknown);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`the sheet does not match its contract: ${issues}`);
  }
  return parsed.data;
}

async function scoreSlots(
  db: PrismaClient,
  sheet: ReturnType<typeof loadSheet>,
): Promise<EvalSourceResult[]> {
  const results: EvalSourceResult[] = [];

  for (const slot of sheet.slots) {
    if (!slot.approved || slot.url === null) continue;
    const label = `slot ${slot.id} · ${slot.category}`;

    let providerId: string;
    try {
      providerId = parseSourceUrl(
        slot.platform === "twitch" ? "TWITCH" : "YOUTUBE",
        slot.url,
      ).providerId;
    } catch {
      continue;
    }

    const source = await db.source.findFirst({
      where: { providerId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        durationSec: true,
        status: true,
        spentUsd: true,
        chunks: {
          orderBy: { index: "asc" },
          select: { id: true, status: true, attempts: true },
        },
        candidates: {
          select: {
            id: true,
            chunkId: true,
            startSec: true,
            endSec: true,
            status: true,
            score: true,
          },
        },
      },
    });

    if (source === null) {
      results.push({
        label,
        sourceId: "(not started)",
        category: slot.category,
        verdict: "weak",
        failures: [],
        weaknesses: ["the source has not been submitted yet"],
        counts: { chunks: 0, failedChunks: 0, candidates: 0, reviewable: 0 },
        spentUsd: 0,
        reviewed:
          slot.reviewedHighlights !== undefined &&
          slot.reviewedHighlights.length > 0
            ? evaluateReviewedCandidates({
                candidates: [],
                reviewedHighlights: slot.reviewedHighlights,
              })
            : null,
      });
      continue;
    }

    const facts: EvalSourceFacts = {
      label,
      sourceId: source.id,
      durationSec: source.durationSec,
      status: source.status,
      spentUsd: Number(source.spentUsd.toString()),
      chunks: source.chunks,
      candidates: source.candidates.map(
        (candidate): EvalCandidateFacts => ({
          id: candidate.id,
          chunkId: candidate.chunkId,
          startSec: candidate.startSec,
          endSec: candidate.endSec,
          status: candidate.status,
          score: candidate.score,
        }),
      ),
      ...(slot.reviewedHighlights === undefined
        ? {}
        : { reviewedHighlights: slot.reviewedHighlights }),
      category: slot.category,
    };
    results.push(evaluateSourceAcceptance(facts));
  }

  return results;
}

function printPlan(plan: ReturnType<typeof planEvalRun>): void {
  console.log(`sheet: ${plan.runnable.length} runnable, ${plan.deferred.length} deferred`);
  for (const problem of plan.problems) {
    console.log(
      `  problem: slot ${problem.slotId ?? "-"} ${problem.code} — ${problem.message}`,
    );
  }
  for (const slot of plan.runnable) {
    console.log(`  run:     slot ${slot.id} · ${slot.category} (${slot.platform})`);
  }
  for (const slot of plan.deferred) {
    console.log(
      `  defer:   slot ${slot.id} · ${slot.category} — waits on ${(slot.runsOnlyAfter ?? []).join(", ")}`,
    );
  }
  if (plan.runnable.length === 0 && plan.deferred.length === 0) {
    console.log("  no slot is approved; nothing will be fetched or spent");
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const sheet = loadSheet(options.sheetPath);
  const plan = planEvalRun(sheet);
  const verdict = validateEvalSheet(sheet);

  const labelledSlotList = sheet.slots.filter(
    (slot) => (slot.reviewedHighlights?.length ?? 0) > 0,
  );
  const labelledSlots = labelledSlotList.length;
  const unlabelledSlots = sheet.slots.length - labelledSlots;
  const missingLabelSlots = sheet.slots
    .filter((slot) => (slot.reviewedHighlights?.length ?? 0) === 0)
    .map((slot) => ({ id: slot.id, category: slot.category }));
  const missingProvenanceSlots = labelledSlotList
    .filter((slot) => slot.reviewedBy === undefined || slot.reviewedAt === undefined)
    .map((slot) => slot.id);
  const qualityEvidence =
    labelledSlots === 0
      ? "insufficient-real-world-reviewed-examples"
      : "reviewed-labels-present";

  if (!options.score) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            approved: sheet.approvedByOperator,
            ready: plan.ready,
            problems: plan.problems,
            runnable: plan.runnable.map((slot) => slot.id),
            deferred: plan.deferred.map((slot) => slot.id),
            reviewedLabels: {
              labelledSlots,
              unlabelledSlots,
              missingLabelSlots,
              missingProvenanceSlots,
              qualityEvidence,
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`approved by operator: ${sheet.approvedByOperator}`);
      printPlan(plan);
      console.log(
        `reviewed labels: ${labelledSlots} slot(s) with reviewed highlights, ${unlabelledSlots} missing labels`,
      );
      if (missingLabelSlots.length > 0) {
        console.log(
          `  missing label slots: ${missingLabelSlots
            .map((slot) => `${slot.id} (${slot.category})`)
            .join(", ")}`,
        );
      }
      if (missingProvenanceSlots.length > 0) {
        console.log(
          `  labels without reviewedBy/reviewedAt provenance: slots ${missingProvenanceSlots.join(", ")}`,
        );
      }
      if (labelledSlots === 0) {
        console.log(
          "real-world quality: insufficient real-world reviewed examples; no precision or recall score is reported",
        );
      }
      console.log(`sheet valid: ${verdict.ok}`);
    }
    return verdict.ok ? EXIT_OK : EXIT_SHEET;
  }

  requireEnv("DATABASE_URL");
  const db = new PrismaClient();
  try {
    const results = await scoreSlots(db, sheet);
    const summary = summariseEvalRun(results, {
      ceilingUsd: options.ceilingUsd,
    });
    const emptyUnlabelled = evaluateReviewedCandidates({
      candidates: [],
      reviewedHighlights: [],
    });
    const categories = summariseReviewedByCategory(
      summary.results.map((result) => ({
        category: result.category ?? "(uncategorised)",
        reviewed: result.reviewed ?? emptyUnlabelled,
      })),
    );
    const labelledResults = summary.results.filter(
      (result) => result.reviewed?.labelled === true,
    ).length;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ...summary,
            categories,
            reviewedLabels: {
              labelledSources: labelledResults,
              unlabelledSources: summary.results.length - labelledResults,
              missingLabelSlots,
              missingProvenanceSlots,
              qualityEvidence:
                labelledResults === 0
                  ? "insufficient-real-world-reviewed-examples"
                  : "reviewed-labels-present",
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `sources ${summary.totals.sources} · pass ${summary.totals.passed} · ` +
          `weak ${summary.totals.weak} · fail ${summary.totals.failed} · ` +
          `spend $${summary.totals.spendUsd.toFixed(4)} of $${options.ceilingUsd.toFixed(2)}`,
      );
      console.log(
        `reviewed labels: ${labelledResults} source(s) with reviewed labels, ${summary.results.length - labelledResults} without (missing labels are never scored)`,
      );
      if (missingLabelSlots.length > 0) {
        console.log(
          `  missing label slots: ${missingLabelSlots
            .map((slot) => `${slot.id} (${slot.category})`)
            .join(", ")}`,
        );
      }
      if (missingProvenanceSlots.length > 0) {
        console.log(
          `  labels without reviewedBy/reviewedAt provenance: slots ${missingProvenanceSlots.join(", ")}`,
        );
      }
      if (labelledResults === 0) {
        console.log(
          "real-world quality: insufficient real-world reviewed examples; no precision or recall score is reported",
        );
      }
      for (const result of summary.results) {
        console.log(
          `\n${result.verdict.toUpperCase()}  ${result.label} (${result.sourceId})`,
        );
        console.log(
          `  chunks ${result.counts.chunks} (${result.counts.failedChunks} failed) · ` +
            `candidates ${result.counts.candidates} (${result.counts.reviewable} reviewable) · ` +
            `spend $${result.spentUsd.toFixed(4)}`,
        );
        for (const failure of result.failures) console.log(`  fail: ${failure}`);
        for (const weakness of result.weaknesses)
          console.log(`  weak: ${weakness}`);
        if (result.reviewed !== null) {
          const r = result.reviewed;
          const duplicateRate =
            r.candidateCount > 0
              ? Math.round((r.duplicates.length / r.candidateCount) * 1000) / 10
              : 0;
          console.log(
            `  reviewed: recall ${
              r.recall === null ? "n/a" : `${Math.round(r.recall * 100)}%`
            } (${r.matched.length}/${r.labelCount}) · precision ${
              r.precision === null ? "n/a" : `${Math.round(r.precision * 100)}%`
            } · false positives ${r.falsePositiveIds.length} · missed highlights ${r.missed.length} · duplicate rate ${duplicateRate}% · invalid model output ${r.invalidOutputs.length}`,
          );
          for (const entry of r.ranking) {
            console.log(
              `  rank: ${entry.labelTitle} -> ${entry.candidateId} (#${entry.rank})`,
            );
          }
        } else {
          console.log("  reviewed: no labels recorded; quality is not scored");
        }
      }
      console.log("\ncategory performance:");
      for (const category of categories) {
        console.log(
          `  ${category.category}: labelled ${category.labelledSources}, unlabelled ${category.unlabelledSources} · recall ${
            category.recall === null
              ? "n/a"
              : `${Math.round(category.recall * 100)}%`
          } · precision ${
            category.precision === null
              ? "n/a"
              : `${Math.round(category.precision * 100)}%`
          } · duplicates ${category.duplicates} · invalid ${category.invalidOutputs}`,
        );
      }
      if (summary.reasons.length > 0) {
        console.log("\nrun verdict: FAIL");
        for (const reason of summary.reasons) console.log(`  - ${reason}`);
      } else {
        console.log("\nrun verdict: PASS");
      }
    }

    return EXIT_OK;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const code = /DATABASE_URL is required/.test(message)
      ? EXIT_CONFIG
      : /cannot read the sheet|does not match its contract/.test(message)
        ? EXIT_SHEET
        : /unknown argument|needs a path|positive number/.test(message)
          ? EXIT_USAGE
          : EXIT_DATABASE;
    console.error(`eval:report failed: ${message}`);
    process.exit(code);
  },
);
