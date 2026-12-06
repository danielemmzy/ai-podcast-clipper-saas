import test from "node:test";
import assert from "node:assert/strict";

import { buildSourceLocator } from "../../src/lib/pipeline/scan-run.ts";
import type { ScanSlice } from "../../src/lib/pipeline/scan-run.ts";
import { sourceOriginalKey } from "../../src/lib/sources/upload.ts";

function slice(overrides: Partial<ScanSlice> = {}): ScanSlice {
  return {
    sourceId: "source-1",
    sectionId: "section-1",
    startSec: 600,
    endSec: 1200,
    sourceKind: "UPLOAD",
    sourceUrl: null,
    ...overrides,
  };
}

test("an UPLOAD slice resolves to the stored original key, not a URL", () => {
  const locator = buildSourceLocator(slice());
  assert.deepEqual(locator, {
    kind: "UPLOAD",
    key: sourceOriginalKey("source-1"),
  });
});

test("a YouTube slice resolves to its canonical URL for range scanning", () => {
  const locator = buildSourceLocator(
    slice({ sourceKind: "YOUTUBE", sourceUrl: "https://www.youtube.com/watch?v=abc123" }),
  );
  assert.deepEqual(locator, {
    kind: "YOUTUBE",
    url: "https://www.youtube.com/watch?v=abc123",
  });
});

test("a youtu.be short link is on the allowlist", () => {
  const locator = buildSourceLocator(
    slice({ sourceKind: "YOUTUBE", sourceUrl: "https://youtu.be/abc123" }),
  );
  assert.equal(locator.kind, "YOUTUBE");
});

test("a Twitch slice resolves to its canonical URL", () => {
  const locator = buildSourceLocator(
    slice({ sourceKind: "TWITCH", sourceUrl: "https://www.twitch.tv/videos/123456789" }),
  );
  assert.deepEqual(locator, {
    kind: "TWITCH",
    url: "https://www.twitch.tv/videos/123456789",
  });
});

test("a source URL outside the allowlist is refused before any fetch", () => {
  assert.throws(
    () =>
      buildSourceLocator(
        slice({ sourceKind: "YOUTUBE", sourceUrl: "https://evil.example/watch?v=x" }),
      ),
    /outside the allowlist/,
  );
});

test("a host that does not match the declared kind is refused", () => {
  // Declared YouTube but the URL is a Twitch link: the kind/allowlist must agree.
  assert.throws(
    () =>
      buildSourceLocator(
        slice({ sourceKind: "YOUTUBE", sourceUrl: "https://www.twitch.tv/videos/1" }),
      ),
    /outside the allowlist/,
  );
});

test("a URL source with no canonical URL is refused, not defaulted", () => {
  assert.throws(
    () => buildSourceLocator(slice({ sourceKind: "YOUTUBE", sourceUrl: "   " })),
    /has no canonical URL/,
  );
});
