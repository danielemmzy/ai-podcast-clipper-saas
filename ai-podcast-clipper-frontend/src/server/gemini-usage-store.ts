/**
 * Gemini usage accounting.
 *
 * Drafting is the one stage that spends a *quota* rather than money, and until
 * now nothing recorded it: a 7 h source makes 42 discovery requests, and an
 * operator had no way to see how much of the free tier one source consumed or
 * which model produced it.
 *
 * The ledger row is keyed by `(provider, periodStart)` exactly like the Modal
 * reservation rows, so the two never collide and `evidence:budget` keeps
 * reading only what it knows. Two rules:
 *
 *  - **The provider's figures only.** `usageMetadata` is written verbatim; if
 *    Gemini reported no usage, nothing is invented and no request is counted
 *    as unknown tokens instead of zero tokens.
 *  - **Increment, never overwrite.** Two concurrent drafts on one month must
 *    add, which is why this is an upsert with `increment` fields. A failed write
 *    is reported to the caller, which is expected to ignore it: the API call has
 *    already happened.
 */

import type { PrismaClient } from "@prisma/client";

import type { DiscoveryUsage } from "../lib/pipeline/discovery.ts";
import { utcMonthStart } from "../lib/pipeline/quota.ts";

export const GEMINI_PROVIDER = "gemini";

export interface GeminiUsageRecord {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  /** Free tier, so this stays 0 unless a paid model is ever approved. */
  usdSpent: number;
  periodStart: Date;
}

export interface GeminiUsageStore {
  record(usage: DiscoveryUsage): Promise<GeminiUsageRecord>;
}

/** Build the row this call should add, without touching the database. */
export function geminiUsageRecord(
  usage: DiscoveryUsage,
  nowMs: number,
): GeminiUsageRecord {
  return {
    requests: 1,
    tokensIn: Math.max(0, Math.round(usage.promptTokens)),
    tokensOut: Math.max(0, Math.round(usage.candidateTokens)),
    usdSpent: 0,
    periodStart: utcMonthStart(nowMs),
  };
}

export function createPrismaGeminiUsageStore(
  db: PrismaClient,
  options: { now?: () => number } = {},
): GeminiUsageStore {
  const now = options.now ?? (() => Date.now());

  return {
    async record(usage: DiscoveryUsage): Promise<GeminiUsageRecord> {
      const record = geminiUsageRecord(usage, now());

      await db.quotaLedger.upsert({
        where: {
          provider_periodStart: {
            provider: GEMINI_PROVIDER,
            periodStart: record.periodStart,
          },
        },
        create: {
          provider: GEMINI_PROVIDER,
          periodStart: record.periodStart,
          requests: record.requests,
          tokensIn: BigInt(record.tokensIn),
          tokensOut: BigInt(record.tokensOut),
          gpuSeconds: 0,
          usdSpent: record.usdSpent,
        },
        update: {
          requests: { increment: record.requests },
          tokensIn: { increment: BigInt(record.tokensIn) },
          tokensOut: { increment: BigInt(record.tokensOut) },
        },
      });

      return record;
    },
  };
}
