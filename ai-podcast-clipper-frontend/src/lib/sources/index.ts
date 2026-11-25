/**
 * Source adapters: the public entry point.
 *
 * The default registry is the production wiring. It is deliberately explicit:
 * every kind the schema knows about is present, and the two that cannot work
 * yet say why. A caller that wants the fixture builds its own registry with
 * `createSourceRegistry([createFixtureAdapter(...)])`.
 */

import { createSourceRegistry } from "./registry.ts";
import { twitchAdapter } from "./twitch.ts";
import { createUploadAdapter } from "./upload.ts";
import { youtubeAdapter } from "./youtube.ts";
import type { SourceRegistry } from "./types.ts";

export function defaultSourceRegistry(): SourceRegistry {
  return createSourceRegistry([
    createUploadAdapter(),
    youtubeAdapter,
    twitchAdapter,
  ]);
}

export { createSourceRegistry } from "./registry.ts";
export {
  createUploadAdapter,
  sourceOriginalKey,
  SOURCE_ORIGINAL_PREFIX,
} from "./upload.ts";
export { createFixtureAdapter, FIXTURE_META } from "./fixture.ts";
export { youtubeAdapter, YTDLP_APPROVAL_NOTE } from "./youtube.ts";
export { twitchAdapter, TWITCH_UNAVAILABLE_REASON } from "./twitch.ts";
export { parseSourceUrl, InvalidSourceUrlError } from "./url.ts";
export * from "./types.ts";
export {
  RANGE_TOLERANCE_SEC,
  assertFetchedRangeDuration,
  assertMetaKind,
  assertRangePlanMatches,
  assertRangeRequest,
  assertSourceAvailable,
  classifySource,
} from "./base.ts";
