/**
 * The local renderer.
 *
 * One clip at a time, by construction: `RenderSlot` refuses a second concurrent
 * request instead of interleaving two encoders on a laptop. The sequence is
 * fixed and each step can refuse:
 *
 *   tools -> disk -> temp dir -> captions -> encode -> probe -> verify
 *
 * Nothing is written to the database here. A verified file is returned; the
 * caller decides whether it becomes a `RenderJob` and an `Artifact`.
 */

import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RenderRequest } from "../lib/contracts.ts";
import { buildAssDocument } from "../lib/pipeline/ass.ts";
import { measureFreeBytes } from "../lib/pipeline/disk-space.ts";
import { preflightDisk } from "../lib/pipeline/disk.ts";
import type { DiskVerdict } from "../lib/pipeline/disk.ts";
import { resolveCaptionFont } from "../lib/pipeline/fonts.ts";
import {
  planFromRenderRequest,
  MAX_RENDER_SEC,
  RENDER_TARGET,
} from "../lib/pipeline/render-plan.ts";
import type { RenderPlan } from "../lib/pipeline/render-plan.ts";
import { assertRenderId, createRenderDir, recordRenderFailure } from "../lib/pipeline/temp.ts";
import { resolveTool } from "../lib/pipeline/tools.ts";
import type { ResolvedTool } from "../lib/pipeline/tools.ts";
import {
  runFfmpeg,
  killProcessTree,
} from "./ffmpeg-run.ts";
import type { RenderProgress, SpawnFn } from "./ffmpeg-run.ts";
import { assertVerifiedRender, probeFile } from "./ffprobe.ts";
import type { MediaProbe } from "./ffprobe.ts";

/** A 45 s clip at 1080x1920/medium is well under a minute on this laptop. */
export const DEFAULT_RENDER_TIMEOUT_MS = 5 * 60_000;

export class RenderBusyError extends Error {
  constructor() {
    super(
      "A render is already running. Renders are sequential on purpose; " +
        "retry after the current clip finishes.",
    );
    this.name = "RenderBusyError";
  }
}

export class RenderDiskError extends Error {
  readonly verdict: DiskVerdict;

  constructor(verdict: DiskVerdict) {
    super(`Render refused before spawning FFmpeg: ${verdict.message}`);
    this.name = "RenderDiskError";
    this.verdict = verdict;
  }
}

export class RenderAbortedError extends Error {
  constructor() {
    super("Render aborted");
    this.name = "RenderAbortedError";
  }
}

/** Process-local mutual exclusion. Durable ordering is T-027's queue. */
export class RenderSlot {
  private active = false;

  get busy(): boolean {
    return this.active;
  }

  tryAcquire(): void {
    if (this.active) throw new RenderBusyError();
    this.active = true;
  }

  release(): void {
    this.active = false;
  }
}

export const renderSlot = new RenderSlot();

export interface RenderClipInput {
  /** `[A-Za-z0-9_-]`, 1-64 chars — becomes the temp directory name. */
  renderId: string;
  request: RenderRequest;
  /** Local path to the downloaded source segment. */
  sourcePath: string;
  /** Pre-built .ass (clip-relative timings). Otherwise built from `request.captions`. */
  captionsPath?: string;
  onProgress?: (progress: RenderProgress) => void;
  signal?: AbortSignal;
}

export interface RenderDeps {
  projectRoot: string;
  /** Injected in tests; defaults to a real PowerShell/statfs reading. */
  freeBytes?: () => number;
  ffmpeg?: ResolvedTool;
  ffprobe?: ResolvedTool;
  spawnFn?: SpawnFn;
  killTree?: (pid: number | undefined) => void;
  timeoutMs?: number;
  slot?: RenderSlot;
  /** Font lookup override; defaults to the project's assets/fonts. */
  resolveFont?: typeof resolveCaptionFont;
  env?: Record<string, string | undefined>;
}

export interface RenderOutcome {
  outputPath: string;
  renderDir: string;
  captionsPath: string | null;
  /**
   * The caption face this clip was actually burned with, or null when the clip
   * has no burned captions. `fallback` is true only for the explicitly
   * configured substitute, never for a silent substitution.
   */
  captionFont: { family: string; fallback: boolean; file: string } | null;
  plan: RenderPlan;
  probe: MediaProbe;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
}

export async function renderClip(
  input: RenderClipInput,
  deps: RenderDeps,
): Promise<RenderOutcome> {
  const renderId = assertRenderId(input.renderId);
  const slot = deps.slot ?? renderSlot;
  slot.tryAcquire();

  let renderDir: string | null = null;

  try {
    if (input.signal?.aborted === true) throw new RenderAbortedError();

    const ffmpeg = deps.ffmpeg ?? resolveTool("ffmpeg", { env: deps.env });
    const ffprobe = deps.ffprobe ?? resolveTool("ffprobe", { env: deps.env });

    const freeBytes =
      deps.freeBytes !== undefined
        ? deps.freeBytes()
        : measureFreeBytes(deps.projectRoot).bytes;

    const verdict = preflightDisk({ stage: "render", freeBytes });
    if (!verdict.ok) throw new RenderDiskError(verdict);

    const { createRenderDir } = await import("../lib/pipeline/temp.ts");
    renderDir = createRenderDir(deps.projectRoot, renderId);

    let captionsPath: string | null = null;
    let fontsDir: string | null = null;
    let captionFont: RenderOutcome["captionFont"] = null;

    if (input.captionsPath !== undefined && input.captionsPath !== null) {
      captionsPath = input.captionsPath;
    } else if (input.request.captions.length > 0) {
      const font = (deps.resolveFont ?? resolveCaptionFont)({
        env: deps.env,
        projectRoot: deps.projectRoot,
      });
      fontsDir = font.dir;
      captionFont = {
        family: font.family,
        fallback: font.fallback,
        file: path.basename(font.path),
      };
      captionsPath = path.join(renderDir, "captions.ass");
      mkdirSync(path.dirname(captionsPath), { recursive: true });
      writeFileSync(
        captionsPath,
        buildAssDocument({
          captions: input.request.captions,
          clipStartSec: input.request.startSec,
          clipEndSec: input.request.endSec,
          width: input.request.width,
          height: input.request.height,
          fontName: font.family,
        }),
        "utf8",
      );
    }

    const outputPath = path.join(renderDir, "clip.mp4");
    const plan = planFromRenderRequest(input.request, {
      sourcePath: input.sourcePath,
      outputPath,
      ...(captionsPath === null ? {} : { captionsPath }),
      ...(fontsDir === null ? {} : { fontsDir }),
    });

    let aborted = Boolean(input.signal?.aborted);
    let pid: number | undefined;
    const killTree = deps.killTree ?? killProcessTree;
    const onAbort = (): void => {
      aborted = true;
      killTree(pid);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await runFfmpeg({
        command: ffmpeg.path,
        args: plan.args,
        timeoutMs: deps.timeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS,
        expectedDurationSec: plan.durationSec,
        ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
        onSpawn: (spawnedPid) => {
          pid = spawnedPid;
        },
        ...(deps.spawnFn === undefined ? {} : { spawnFn: deps.spawnFn }),
        killTree,
      });
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }

    if (aborted) throw new RenderAbortedError();

    const probe = await probeFile(outputPath, {
      ffprobe,
      ...(deps.spawnFn === undefined ? {} : { spawnFn: deps.spawnFn }),
      killTree,
    });

    assertVerifiedRender(probe, {
      width: plan.width,
      height: plan.height,
      durationSec: plan.durationSec,
    });

    const bytes = statSync(outputPath).size;
    if (bytes <= 0) {
      throw new Error(`render produced an empty file: ${outputPath}`);
    }

    return {
      outputPath,
      renderDir,
      captionsPath,
      captionFont,
      plan,
      probe,
      bytes,
      durationSec: probe.durationSec ?? plan.durationSec,
      width: plan.width,
      height: plan.height,
    };
  } catch (error) {
    if (renderDir !== null) {
      try {
        recordRenderFailure(deps.projectRoot, renderId, describe(error));
      } catch {
        // Losing the note must not mask the original failure.
      }
    }
    throw error;
  } finally {
    slot.release();
  }
}

/** Documented limits, exported so the UI and tests agree with the renderer. */
export const RENDER_LIMITS = {
  maxSec: MAX_RENDER_SEC,
  width: RENDER_TARGET.width,
  height: RENDER_TARGET.height,
  oneAtATime: true,
} as const;

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
