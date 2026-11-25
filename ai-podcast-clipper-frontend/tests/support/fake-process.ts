/**
 * A controllable stand-in for `child_process.spawn`.
 *
 * The render pipeline cares about four things a real encoder is bad at testing:
 * which argv arrived, what the process wrote, whether it was killed, and what
 * happens when it never finishes. This fake exposes exactly those.
 */

import { Readable } from "node:stream";

import type {
  ProcessExit,
  RenderProcess,
  SpawnFn,
} from "../../src/server/ffmpeg-run.ts";

export interface FakeProcessOptions {
  stdout?: string;
  stderr?: string;
  /** Resolve `wait()` immediately with this result. Default: exit 0. */
  exit?: ProcessExit;
  /** When false, `wait()` stays pending until `finish()` or `kill()`. */
  autoExit?: boolean;
}

export interface FakeProcessHandle {
  process: RenderProcess;
  /** Settle the process. Safe to call twice. */
  finish(exit?: ProcessExit): void;
  killed(): boolean;
  args: readonly string[];
  command: string;
}

export function makeFakeProcess(
  options: FakeProcessOptions = {},
): FakeProcessHandle {
  let settle: (exit: ProcessExit) => void = () => {};
  const exited = new Promise<ProcessExit>((resolve) => {
    settle = resolve;
  });

  let done = false;
  let killed = false;

  const finish = (exit: ProcessExit = { code: 0, signal: null }): void => {
    if (done) return;
    done = true;
    settle(exit);
  };

  const process: RenderProcess = {
    pid: 4242,
    stdout: Readable.from(options.stdout === undefined ? [] : [options.stdout]),
    stderr: Readable.from(options.stderr === undefined ? [] : [options.stderr]),
    wait: () => exited,
    kill: () => {
      killed = true;
      finish({ code: null, signal: "SIGKILL" });
    },
  };

  if (options.autoExit !== false) {
    // Resolve after the current microtask so stream reads get a chance to run.
    queueMicrotask(() => finish(options.exit ?? { code: 0, signal: null }));
  }

  return {
    process,
    finish,
    killed: () => killed,
    args: [],
    command: "",
  };
}

export interface ScriptedSpawn {
  spawn: SpawnFn;
  calls: { command: string; args: readonly string[] }[];
  handles: FakeProcessHandle[];
}

/**
 * Returns a spawn function that hands out the supplied processes in order.
 * Each recorded call keeps its own command and argv so tests can assert that
 * arguments were passed as data, not re-parsed by a shell.
 */
export function scriptedSpawn(
  factories: ((
    call: { command: string; args: readonly string[] },
  ) => FakeProcessHandle)[],
): ScriptedSpawn {
  const calls: { command: string; args: readonly string[] }[] = [];
  const handles: FakeProcessHandle[] = [];
  let index = 0;

  const spawn: SpawnFn = (command, args) => {
    const call = { command, args: [...args] };
    calls.push(call);
    const factory = factories[index];
    index += 1;
    if (factory === undefined) {
      throw new Error(`scriptedSpawn: unexpected spawn #${index} (${command})`);
    }
    const handle = factory(call);
    handle.command = command;
    handle.args = call.args;
    handles.push(handle);
    return handle.process;
  };

  return { spawn, calls, handles };
}
