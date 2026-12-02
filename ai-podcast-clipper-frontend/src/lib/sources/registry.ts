/**
 * The source registry (T-011).
 *
 * The registry is the only place a caller learns whether a kind is supported.
 * It turns three failure modes into distinct, typed errors:
 *
 *  - no adapter for the kind          -> `UnsupportedSourceKindError`
 *  - adapter cannot do the operation  -> `UnsupportedCapabilityError`
 *  - adapter broke its own contract   -> `AdapterContractError`
 *
 * Probe results are re-validated here, so an adapter cannot smuggle a malformed
 * or unavailable source past the boundary by returning it directly.
 */

import { SourceMetaSchema } from "../contracts.ts";
import type { ProbeRequest, SourceKind, SourceMeta } from "../contracts.ts";
import {
  assertChatRequest,
  assertFetchedRange,
  assertMetaKind,
  assertRangePlanMatches,
  assertRangeRequest,
  assertSourceAvailable,
} from "./base.ts";
import {
  AdapterContractError,
  UnsupportedCapabilityError,
  UnsupportedSourceKindError,
} from "./types.ts";
import type {
  AdapterCapabilities,
  AdapterCapability,
  FetchedRange,
  RangePlan,
  SourceAdapter,
  SourceChatRequest,
  SourceFetchRequest,
  SourceRangeRequest,
  SourceRegistry,
} from "./types.ts";

export function createSourceRegistry(
  adapters: readonly SourceAdapter[],
): SourceRegistry {
  const byKind = new Map<SourceKind, SourceAdapter>();

  for (const adapter of adapters) {
    if (byKind.has(adapter.kind)) {
      throw new Error(
        `duplicate source adapter for kind ${adapter.kind}; the registry must be unambiguous`,
      );
    }
    byKind.set(adapter.kind, adapter);
  }

  const get = (kind: SourceKind): SourceAdapter => {
    const adapter = byKind.get(kind);
    if (adapter === undefined) throw new UnsupportedSourceKindError(kind);
    return adapter;
  };

  const requireCapability = (
    adapter: SourceAdapter,
    capability: AdapterCapability,
  ): void => {
    if (!adapter.capabilities[capability]) {
      throw new UnsupportedCapabilityError(
        adapter.kind,
        capability,
        adapter.unavailableReason,
      );
    }
  };

  return {
    get,

    capabilities(kind: SourceKind): AdapterCapabilities {
      return { ...get(kind).capabilities };
    },

    kinds(): SourceKind[] {
      return [...byKind.keys()];
    },

    async probe(request: ProbeRequest): Promise<SourceMeta> {
      const adapter = get(request.kind);
      requireCapability(adapter, "probe");

      const raw = await adapter.probe(request);
      const parsed = SourceMetaSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map(
            (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          )
          .join("; ");
        throw new AdapterContractError(
          adapter.kind,
          `invalid metadata (${issues})`,
        );
      }

      assertMetaKind(parsed.data, adapter.kind);
      // Availability is a registry decision, not an adapter's opinion.
      assertSourceAvailable(parsed.data);
      return parsed.data;
    },

    planRange(kind: SourceKind, request: SourceRangeRequest): RangePlan {
      const adapter = get(kind);
      requireCapability(adapter, "range");
      assertRangeRequest(request);

      const plan = adapter.planRange(request);
      assertRangePlanMatches(plan, adapter.kind, request);
      return plan;
    },

    async fetchRange(
      kind: SourceKind,
      request: SourceFetchRequest,
    ): Promise<FetchedRange> {
      const adapter = get(kind);
      requireCapability(adapter, "range");
      assertRangeRequest(request);

      if (adapter.fetchRange === undefined) {
        throw new UnsupportedCapabilityError(
          adapter.kind,
          "range",
          adapter.unavailableReason ??
            "this adapter can plan a range but is not wired to a fetcher",
        );
      }

      const result = await adapter.fetchRange(request);
      assertFetchedRange(adapter.kind, result, request);
      return result;
    },

    async fetchChat(
      kind: SourceKind,
      request: SourceChatRequest,
    ): Promise<number[] | null> {
      const adapter = get(kind);
      requireCapability(adapter, "chatReplay");
      assertChatRequest(request);

      if (adapter.fetchChat === undefined) {
        throw new UnsupportedCapabilityError(
          adapter.kind,
          "chatReplay",
          adapter.unavailableReason ??
            "this adapter declares chat replay but is not wired to a fetcher",
        );
      }

      return adapter.fetchChat(request);
    },
  };
}
