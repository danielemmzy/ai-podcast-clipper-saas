import test from "node:test";
import assert from "node:assert/strict";

import {
  AdapterContractError,
  RangeRequestError,
  RangeVerificationError,
  SourceRejectedError,
  UnsupportedCapabilityError,
  UnsupportedSourceKindError,
  assertFetchedRangeDuration,
  assertSourceAvailable,
  classifySource,
  createFixtureAdapter,
  createSourceRegistry,
  createUploadAdapter,
  defaultSourceRegistry,
  sourceOriginalKey,
} from "../../src/lib/sources/index.ts";
import type {
  RangePlan,
  SourceAdapter,
  SourceRangeRequest,
} from "../../src/lib/sources/index.ts";
import { SourceMetaSchema } from "../../src/lib/contracts.ts";
import type { SourceKind, SourceMeta } from "../../src/lib/contracts.ts";

const RANGE: SourceRangeRequest = {
  sourceId: "source-1",
  startSec: 600,
  endSec: 1_200,
  durationSec: 7_200,
};

function meta(overrides: Partial<SourceMeta> = {}): SourceMeta {
  return SourceMetaSchema.parse({
    kind: "UPLOAD",
    title: "Fixture",
    durationSec: 90,
    ...overrides,
  });
}

/* ------------------------------------------------------------------ registry */

test("the default registry covers every known kind exactly once", () => {
  const registry = defaultSourceRegistry();

  assert.deepEqual(registry.kinds(), ["UPLOAD", "YOUTUBE", "TWITCH"]);
  assert.deepEqual(registry.capabilities("UPLOAD"), {
    probe: false,
    range: true,
    chatReplay: false,
  });
  assert.deepEqual(registry.capabilities("YOUTUBE"), {
    probe: false,
    range: false,
    chatReplay: false,
  });
});

test("an unregistered kind is refused by name", () => {
  const registry = defaultSourceRegistry();

  assert.throws(
    () => registry.get("FIXTURE" as SourceKind),
    (error: unknown) =>
      error instanceof UnsupportedSourceKindError && error.kind === "FIXTURE",
  );
});

test("a duplicate adapter for one kind is a construction error", () => {
  assert.throws(
    () => createSourceRegistry([createUploadAdapter(), createUploadAdapter()]),
    /duplicate source adapter/,
  );
});

test("an adapter that cannot probe is refused before its method runs", async () => {
  let calls = 0;
  const adapter: SourceAdapter = {
    ...createFixtureAdapter({ kind: "YOUTUBE" }),
    capabilities: { probe: false, range: true, chatReplay: false },
    async probe() {
      calls += 1;
      return meta({ kind: "YOUTUBE" });
    },
  };
  const registry = createSourceRegistry([adapter]);

  await assert.rejects(
    () => registry.probe({ kind: "YOUTUBE", url: "https://example.com/v" }),
    (error: unknown) =>
      error instanceof UnsupportedCapabilityError &&
      error.capability === "probe" &&
      error.kind === "YOUTUBE",
  );
  assert.equal(calls, 0, "the capability gate must run before the adapter");
});

test("YouTube and Twitch refuse with the operator action, not a network error", async () => {
  const registry = defaultSourceRegistry();

  await assert.rejects(
    () =>
      registry.probe({ kind: "YOUTUBE", url: "https://youtu.be/abc123def45" }),
    (error: unknown) =>
      error instanceof UnsupportedCapabilityError && /O-05/.test(error.message),
  );
  assert.throws(
    () =>
      registry.planRange("TWITCH", {
        ...RANGE,
        sourceId: "12345",
      }),
    (error: unknown) =>
      error instanceof UnsupportedCapabilityError &&
      /T-013/.test(error.message),
  );
});

test("the upload adapter plans a ranged read of the deterministic key", () => {
  const registry = defaultSourceRegistry();

  const plan = registry.planRange("UPLOAD", RANGE);

  assert.deepEqual(plan, {
    kind: "UPLOAD",
    method: "ranged-http",
    startSec: 600,
    endSec: 1_200,
    durationSec: 7_200,
    locator: "sources/source-1/original",
    singleObject: true,
  });
});

test("a range is refused when it is inverted, negative or past the end", () => {
  const registry = defaultSourceRegistry();

  const cases: SourceRangeRequest[] = [
    { ...RANGE, startSec: 1_200, endSec: 600 },
    { ...RANGE, startSec: -1, endSec: 600 },
    { ...RANGE, endSec: 7_200.5 },
    { ...RANGE, durationSec: 0 },
    { ...RANGE, startSec: Number.NaN },
    { ...RANGE, sourceId: "  " },
  ];

  for (const request of cases) {
    assert.throws(
      () => registry.planRange("UPLOAD", request),
      RangeRequestError,
      JSON.stringify(request),
    );
  }
});

test("a source id that is not key-safe is refused", () => {
  assert.equal(sourceOriginalKey("abc123"), "sources/abc123/original");
  assert.throws(() => sourceOriginalKey("../escape"), RangeRequestError);
  assert.throws(() => sourceOriginalKey(""), RangeRequestError);
  assert.throws(() => sourceOriginalKey("a".repeat(65)), RangeRequestError);
});

/* ------------------------------------------------------------------- fixture */

test("the fixture adapter is deterministic and offline", async () => {
  const registry = createSourceRegistry([
    createFixtureAdapter({ kind: "UPLOAD" }),
  ]);

  const first = await registry.probe({ kind: "UPLOAD" });
  const second = await registry.probe({ kind: "UPLOAD" });

  assert.deepEqual(first, second);
  assert.equal(first.title, "Fixture source (synthetic)");
  assert.equal(first.durationSec, 90);
  assert.equal(first.isLive, false);
  assert.equal(first.kind, "UPLOAD");
});

test("the fixture can be unavailable, and the registry returns a typed code", async () => {
  const cases: {
    overrides: Partial<SourceMeta>;
    code: string;
  }[] = [
    { overrides: { isLive: true }, code: "LIVE" },
    { overrides: { hasDrm: true }, code: "DRM" },
    { overrides: { isPrivate: true }, code: "PRIVATE" },
    { overrides: { requiresAuth: true }, code: "AUTH_REQUIRED" },
  ];

  for (const item of cases) {
    const registry = createSourceRegistry([
      createFixtureAdapter({ kind: "UPLOAD", meta: item.overrides }),
    ]);
    await assert.rejects(
      () => registry.probe({ kind: "UPLOAD" }),
      (error: unknown) =>
        error instanceof SourceRejectedError && error.code === item.code,
      item.code,
    );
  }
});

test("availability precedence is live, then DRM, then private, then auth", () => {
  assert.equal(classifySource(meta({ isLive: true, hasDrm: true })), "LIVE");
  assert.equal(classifySource(meta({ hasDrm: true, isPrivate: true })), "DRM");
  assert.equal(
    classifySource(meta({ isPrivate: true, requiresAuth: true })),
    "PRIVATE",
  );
  assert.equal(classifySource(meta({ requiresAuth: true })), "AUTH_REQUIRED");
  assert.equal(classifySource(meta()), null);
  assert.doesNotThrow(() => assertSourceAvailable(meta()));
});

/* ------------------------------------------------------- contract violations */

test("metadata for the wrong kind is an adapter contract error", async () => {
  const adapter: SourceAdapter = {
    ...createFixtureAdapter({ kind: "UPLOAD" }),
    async probe() {
      return meta({ kind: "YOUTUBE" });
    },
  };

  await assert.rejects(
    () => createSourceRegistry([adapter]).probe({ kind: "UPLOAD" }),
    (error: unknown) =>
      error instanceof AdapterContractError &&
      /metadata for YOUTUBE/.test(error.message),
  );
});

test("metadata that fails the schema never reaches the caller", async () => {
  const adapter: SourceAdapter = {
    ...createFixtureAdapter({ kind: "UPLOAD" }),
    async probe() {
      return { kind: "UPLOAD", title: "", durationSec: 0 } as SourceMeta;
    },
  };

  await assert.rejects(
    () => createSourceRegistry([adapter]).probe({ kind: "UPLOAD" }),
    AdapterContractError,
  );
});

test("a plan that silently moves the range is refused", () => {
  const adapter: SourceAdapter = {
    ...createFixtureAdapter({ kind: "UPLOAD" }),
    planRange(request): RangePlan {
      return {
        kind: "UPLOAD",
        method: "ranged-http",
        startSec: request.startSec + 1,
        endSec: request.endSec,
        durationSec: request.durationSec,
        locator: "sources/x/original",
        singleObject: true,
      };
    },
  };

  assert.throws(
    () => createSourceRegistry([adapter]).planRange("UPLOAD", RANGE),
    (error: unknown) =>
      error instanceof AdapterContractError &&
      /planned start/.test(error.message),
  );
});

/* -------------------------------------------------------- range verification */

test("a fetched range is accepted within two seconds and refused beyond it", () => {
  assert.doesNotThrow(() => assertFetchedRangeDuration(600, 600));
  assert.doesNotThrow(() => assertFetchedRangeDuration(600, 598));
  assert.doesNotThrow(() => assertFetchedRangeDuration(600, 602));

  assert.throws(
    () => assertFetchedRangeDuration(600, 602.5),
    (error: unknown) =>
      error instanceof RangeVerificationError &&
      error.expectedSec === 600 &&
      error.toleranceSec === 2,
  );
  assert.throws(
    () => assertFetchedRangeDuration(600, 0),
    RangeVerificationError,
  );
  assert.throws(() => assertFetchedRangeDuration(0, 10), RangeRequestError);
});
