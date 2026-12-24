import { serve } from "inngest/next";
import { inngest } from "../../../inngest/client";
import { inngestCloudTest } from "~/inngest/cloud-test";
import { processVideo } from "~/inngest/functions";
import { reconcileChunks } from "~/inngest/reconcile-chunks";
import { draftChunk } from "~/inngest/draft-chunk";
import { finalizeSource } from "~/inngest/finalize-source";
import { scanChunk } from "~/inngest/scan-chunk";
import { scanSource } from "~/inngest/scan-source";

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    inngestCloudTest,
    processVideo,
    scanSource,
    scanChunk,
    draftChunk,
    finalizeSource,
    reconcileChunks,
  ],
});
