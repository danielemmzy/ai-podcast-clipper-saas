/**
 * `system/inngest.test.requested` — a safe, side-effect-free cloud check.
 *
 * It touches no database, storage, Gemini or worker. It validates the payload
 * and echoes the request id, so a completed run proves the cloud event key,
 * workflow sync and execution path work without processing any source.
 */

import { inngest } from "./client";
import { parseInngestTestEventData } from "./event-schemas";

export const inngestCloudTest = inngest.createFunction(
  {
    id: "inngest-cloud-test",
    retries: 0,
    concurrency: { limit: 1 },
  },
  { event: "system/inngest.test.requested" },
  async ({ event, runId }) => {
    const { requestId } = parseInngestTestEventData(event.data);
    return {
      ok: true as const,
      requestId,
      runId,
      eventId: event.id ?? null,
      completedAt: new Date().toISOString(),
    };
  },
);
