/**
 * The process-wide logger.
 *
 * `warn` and `error` go to stderr so a shell can separate them from ordinary
 * output; everything else goes to stdout as one JSON line per event. The sink is
 * injectable so a test never writes to the console.
 *
 * Nothing here reads the environment: a level switcher that a stray `.env` can
 * turn off is how an incident becomes invisible.
 */

import {
  createLogger,
  formatLogRecord,
} from "../lib/pipeline/log.ts";
import type { LogRecord, LogSink, Logger } from "../lib/pipeline/log.ts";

export const consoleSink: LogSink = (record: LogRecord) => {
  const line = formatLogRecord(record);
  if (record.level === "error" || record.level === "warn") {
    process.stderr.write(`${line}\n`);
    return;
  }
  process.stdout.write(`${line}\n`);
};

/** The logger every pipeline module uses. */
export const log: Logger = createLogger({ sink: consoleSink });

/** True when the process is running under the Node test runner. */
export const isTestRuntime: boolean = process.env.NODE_TEST_CONTEXT !== undefined;

/**
 * A logger that writes nothing. Tests that exercise a workflow should pass this
 * rather than muting the console, so a stray log cannot hide a real failure.
 */
export const silentLog: Logger = createLogger({ sink: () => undefined });
