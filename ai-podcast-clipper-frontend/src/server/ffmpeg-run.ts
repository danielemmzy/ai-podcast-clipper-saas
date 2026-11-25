/**
 * Running FFmpeg without a shell.
 *
 * Three promises are kept here:
 *
 *  - **No shell.** Arguments go to `spawn` as an array, so a path containing
 *    `&`, `^` or a space is data, never syntax.
 *  - **Observable progress.** `-progress pipe:1` is parsed from stdout. stderr
 *    is only kept as a bounded tail for error messages; it is never scraped for
 *    progress, because its format is not a contract.
 *  - **No orphans.** On timeout or abort the whole process tree is killed, so
 *    an encoder cannot keep a temp file open after the render was abandoned.
 *
 * The spawn function is injectable: the interesting failure modes (timeout,
 * non-zero exit, a process that never emits) are tested without an encoder.
 */

import { spawn, spawnSync } from "node:child_process";

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
}

export interface RenderProcess {
  pid: number | undefined;
  stdout: AsyncIterable<Uint8Array | string>;
  stderr: AsyncIterable<Uint8Array | string>;
  /** Resolves once, on `close` or on a spawn error. */
  wait(): Promise<ProcessExit>;
  kill(signal?: NodeJS.Signals): void;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { windowsHide: boolean },
) => RenderProcess;

export interface RenderProgress {
  /** Seconds of output written so far, as reported by FFmpeg itself. */
  seconds: number;
  /** 0..1 when the expected duration is known. */
  percent: number | null;
}

export const DEFAULT_STDERR_TAIL_BYTES = 16 * 1024;

export class FfmpegError extends Error {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string;
  readonly timedOut: boolean;

  constructor(input: {
    args: readonly string[];
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
    timedOut: boolean;
    detail: string;
  }) {
    const how = input.timedOut
      ? "timed out"
      : input.exitCode === null
        ? `was killed (${input.signal ?? "no signal"})`
        : `exited ${input.exitCode}`;
    super(
      `ffmpeg ${how}: ${input.detail}`.trim() +
        (input.stderrTail === "" ? "" : `\n--- stderr ---\n${input.stderrTail}`),
    );
    this.name = "FfmpegError";
    this.args = input.args;
    this.exitCode = input.exitCode;
    this.signal = input.signal;
    this.stderrTail = input.stderrTail;
    this.timedOut = input.timedOut;
  }
}

/** Kill the process and its children. `taskkill /T` is the Windows answer. */
export function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

export const defaultSpawn: SpawnFn = (command, args, options) => {
  const child = spawn(command, [...args], {
    windowsHide: options.windowsHide,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const exit = new Promise<ProcessExit>((resolve) => {
    let settled = false;
    const settle = (value: ProcessExit): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("error", (error: Error) => {
      settle({ code: null, signal: null, spawnError: error.message });
    });
    child.once("close", (code, signal) => {
      settle({ code, signal });
    });
  });

  return {
    pid: child.pid,
    stdout: child.stdout ?? emptyStream(),
    stderr: child.stderr ?? emptyStream(),
    wait: () => exit,
    kill: (signal) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal ?? "SIGKILL");
      }
    },
  };
};

async function* emptyStream(): AsyncGenerator<string> {
  // Nothing to read.
}

/** Parse `out_time=` (HH:MM:SS.microseconds) — the unambiguous progress field. */
export function parseOutTime(value: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value.trim());
  if (match === null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4] === undefined ? 0 : Number(`0.${match[4]}`);
  if (!Number.isFinite(hours + minutes + seconds + fraction)) return null;
  return hours * 3600 + minutes * 60 + seconds + fraction;
}

export interface RunFfmpegOptions {
  command: string;
  args: readonly string[];
  /** Wall-clock ceiling; the tree is killed when it passes. */
  timeoutMs?: number;
  expectedDurationSec?: number;
  onProgress?: (progress: RenderProgress) => void;
  onSpawn?: (pid: number | undefined) => void;
  spawnFn?: SpawnFn;
  killTree?: (pid: number | undefined) => void;
  stderrTailBytes?: number;
}

export async function runFfmpeg(options: RunFfmpegOptions): Promise<void> {
  const spawnFn = options.spawnFn ?? defaultSpawn;
  const killTree = options.killTree ?? killProcessTree;
  const tailLimit = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;

  const child = spawnFn(options.command, options.args, { windowsHide: true });
  options.onSpawn?.(child.pid);

  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, options.timeoutMs);
  }

  const stderr = readStderr(child, tailLimit);
  const progress = readProgress(child, options);

  const exit = await child.wait();
  if (timer !== undefined) clearTimeout(timer);

  await Promise.allSettled([stderr, progress]);
  const stderrTail = (await stderr) ?? "";

  if (timedOut) {
    throw new FfmpegError({
      args: options.args,
      exitCode: exit.code,
      signal: exit.signal,
      stderrTail,
      timedOut: true,
      detail: `no completion within ${options.timeoutMs} ms; process tree killed`,
    });
  }
  if (exit.spawnError !== undefined) {
    throw new FfmpegError({
      args: options.args,
      exitCode: null,
      signal: null,
      stderrTail,
      timedOut: false,
      detail: `could not start ffmpeg: ${exit.spawnError}`,
    });
  }
  if (exit.code !== 0) {
    throw new FfmpegError({
      args: options.args,
      exitCode: exit.code,
      signal: exit.signal,
      stderrTail,
      timedOut: false,
      detail: "ffmpeg reported failure",
    });
  }
}

async function readStderr(
  child: RenderProcess,
  limit: number,
): Promise<string> {
  let tail = "";
  try {
    for await (const chunk of child.stderr) {
      tail += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      if (tail.length > limit) tail = tail.slice(-limit);
    }
  } catch {
    // A killed process can reject the stream; the tail we have is still useful.
  }
  return tail.trim();
}

async function readProgress(
  child: RenderProcess,
  options: RunFfmpegOptions,
): Promise<void> {
  const duration = options.expectedDurationSec;
  let buffered = "";

  try {
    for await (const chunk of child.stdout) {
      buffered +=
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");

      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");

        if (line === "" || options.onProgress === undefined) continue;
        const separator = line.indexOf("=");
        if (separator === -1) continue;
        const key = line.slice(0, separator);
        const value = line.slice(separator + 1);

        if (key === "out_time") {
          const seconds = parseOutTime(value);
          if (seconds === null) continue;
          const percent =
            duration !== undefined && duration > 0
              ? Math.max(0, Math.min(1, seconds / duration))
              : null;
          options.onProgress({ seconds, percent });
        } else if (key === "progress" && value === "end" && duration !== undefined) {
          options.onProgress({ seconds: duration, percent: 1 });
        }
      }
    }
  } catch {
    // Same as stderr: a killed process may reject mid-read.
  }
}

/* ----------------------------------------------------------------- capture */

export interface CaptureOptions {
  command: string;
  args: readonly string[];
  timeoutMs?: number;
  /** Bound on retained stdout. JSON probes are small; a runaway is truncated. */
  maxStdoutBytes?: number;
  stderrTailBytes?: number;
  spawnFn?: SpawnFn;
  killTree?: (pid: number | undefined) => void;
}

export interface CaptureResult {
  stdout: string;
  stderrTail: string;
}

/**
 * Run a short-lived process and keep its stdout. Used for `ffprobe -print_format
 * json`; never for encoding, which emits progress instead of a document.
 */
export async function runCapture(options: CaptureOptions): Promise<CaptureResult> {
  const spawnFn = options.spawnFn ?? defaultSpawn;
  const killTree = options.killTree ?? killProcessTree;
  const maxBytes = options.maxStdoutBytes ?? 4 * 1024 * 1024;
  const tailLimit = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;

  const child = spawnFn(options.command, options.args, { windowsHide: true });

  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, options.timeoutMs);
  }

  let stdout = "";
  const stdoutDone = (async () => {
    try {
      for await (const chunk of child.stdout) {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        if (stdout.length > maxBytes) {
          stdout = stdout.slice(0, maxBytes);
          killTree(child.pid);
          break;
        }
      }
    } catch {
      // Killed process; caller decides based on exit.
    }
  })();

  const stderrDone = readStderr(child, tailLimit);
  const exit = await child.wait();
  if (timer !== undefined) clearTimeout(timer);
  await Promise.allSettled([stdoutDone]);
  const stderrTail = await stderrDone;

  if (timedOut) {
    throw new FfmpegError({
      args: options.args,
      exitCode: exit.code,
      signal: exit.signal,
      stderrTail,
      timedOut: true,
      detail: `no completion within ${options.timeoutMs} ms; process tree killed`,
    });
  }
  if (exit.spawnError !== undefined) {
    throw new FfmpegError({
      args: options.args,
      exitCode: null,
      signal: null,
      stderrTail,
      timedOut: false,
      detail: `could not start ${options.command}: ${exit.spawnError}`,
    });
  }
  if (exit.code !== 0) {
    throw new FfmpegError({
      args: options.args,
      exitCode: exit.code,
      signal: exit.signal,
      stderrTail,
      timedOut: false,
      detail: `${options.command} reported failure`,
    });
  }

  return { stdout, stderrTail };
}
