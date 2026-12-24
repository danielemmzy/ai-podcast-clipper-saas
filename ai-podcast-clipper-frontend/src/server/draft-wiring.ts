/**
 * Prisma + B2 wiring for the drafting service.
 *
 * Two small adapters, no policy: an object reader over the private bucket and
 * a discovery client resolved from the environment. Both fail closed — an
 * unreadable object and an unconfigured key are typed refusals, never a silent
 * empty transcript or a substitution to another model.
 */

import { GetObjectCommand } from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";
import type { PrismaClient, Prisma } from "@prisma/client";

import type { ChatBucket } from "../lib/contracts.ts";
import { createDiscoveryClient } from "../lib/pipeline/discovery.ts";
import type {
  DiscoveryClient,
  DiscoveryFetch,
  DiscoveryUsage,
} from "../lib/pipeline/discovery.ts";
import { createPrismaCandidateStore } from "./candidate-store.ts";
import type { DraftService, ObjectReader } from "./draft-service.ts";
import { createDraftService } from "./draft-service.ts";

export interface ObjectReaderOptions {
  client: Pick<S3Client, "send">;
  bucket: string;
}

export function createS3ObjectReader(
  options: ObjectReaderOptions,
): ObjectReader {
  return {
    async readText(key: string): Promise<string> {
      const object = await options.client.send(
        new GetObjectCommand({ Bucket: options.bucket, Key: key }),
      );
      if (!object.Body) {
        throw new Error(`object ${key} has no body`);
      }
      return object.Body.transformToString();
    },
  };
}

export interface DiscoveryEnv {
  apiKey: string | undefined;
  consented: boolean;
  /** Optional configured free-tier model; defaults to GEMINI_FREE_MODEL. */
  model?: string | undefined;
}

export class DiscoveryUnconfiguredError extends Error {
  readonly code: "NO_API_KEY" | "NO_CONSENT";

  constructor(code: "NO_API_KEY" | "NO_CONSENT", message: string) {
    super(message);
    this.name = "DiscoveryUnconfiguredError";
    this.code = code;
  }
}

/**
 * The real Gemini client, or a typed refusal.
 *
 * Consent is checked here rather than inside the client so that the refusal
 * happens before a chunk is read and before any prompt is built.
 */
export function resolveDiscoveryClient(
  environment: DiscoveryEnv,
  fetchImpl: DiscoveryFetch,
  onUsage?: (usage: DiscoveryUsage) => void | Promise<void>,
): DiscoveryClient {
  if (!environment.consented) {
    throw new DiscoveryUnconfiguredError(
      "NO_CONSENT",
      "GEMINI_ANALYSIS_CONSENT is not accepted, so transcripts are not sent " +
        "to Gemini. Accept the data-use notice to enable drafting.",
    );
  }
  const apiKey = environment.apiKey?.trim() ?? "";
  if (apiKey === "") {
    throw new DiscoveryUnconfiguredError(
      "NO_API_KEY",
      "GEMINI_API_KEY is unset, so drafting is paused. No paid model is " +
        "substituted.",
    );
  }
  return createDiscoveryClient({
    apiKey,
    fetchImpl,
    ...(environment.model?.trim()
      ? { model: environment.model.trim() }
      : {}),
    ...(onUsage === undefined ? {} : { onUsage }),
  });
}

/** The global `fetch` as the client's injected port. */
export const discoveryFetch: DiscoveryFetch = (url, init) => fetch(url, init);

export function createAppDraftService(options: {
  db: PrismaClient;
  objects: ObjectReader;
  environment: DiscoveryEnv;
  fetchImpl?: DiscoveryFetch;
  client?: DiscoveryClient;
  /** Stored Twitch chat evidence, when the caller has a chat service wired. */
  loadChat?: (chunkId: string) => Promise<readonly ChatBucket[] | null>;
  /** Token accounting for the Gemini call this run will make. */
  onUsage?: (usage: DiscoveryUsage) => void | Promise<void>;
}): DraftService {
  const client =
    options.client ??
    resolveDiscoveryClient(
      options.environment,
      options.fetchImpl ?? discoveryFetch,
      options.onUsage,
    );
  const candidateStore = createPrismaCandidateStore(options.db);

  return createDraftService({
    db: options.db,
    objects: options.objects,
    resolveDiscovery: () => client,
    saveSelection: (input) => candidateStore.saveSelection(input),
    ...(options.loadChat === undefined ? {} : { loadChat: options.loadChat }),
    audit: async (event) => {
      await options.db.auditEvent.create({
        data: {
          sourceId: event.sourceId,
          actor: event.actor,
          action: event.action,
          detail: event.detail as unknown as Prisma.InputJsonValue,
        },
      });
    },
  });
}
