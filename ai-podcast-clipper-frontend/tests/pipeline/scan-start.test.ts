import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decideScanStart,
  type ScanStartSource,
} from "../../src/lib/pipeline/scan-start.ts";

function source(overrides: Partial<ScanStartSource> = {}): ScanStartSource {
  return {
    status: "READY",
    kind: "UPLOAD",
    durationSec: 3600,
    hasOriginal: true,
    ...overrides,
  };
}

describe("decideScanStart", () => {
  it("starts a READY upload that already has a duration", () => {
    const decision = decideScanStart(source());
    assert.equal(decision.kind, "start");
    if (decision.kind !== "start") return;
    assert.equal(decision.needsProbe, false);
    assert.equal(decision.restartFromFailed, false);
  });

  it("asks for a probe when a confirmed upload has no duration yet", () => {
    const decision = decideScanStart(source({ durationSec: null }));
    assert.equal(decision.kind, "start");
    if (decision.kind !== "start") return;
    assert.equal(decision.needsProbe, true);
  });

  it("treats a zero or non-finite duration as missing", () => {
    for (const durationSec of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const decision = decideScanStart(source({ durationSec }));
      assert.equal(decision.kind, "start");
      if (decision.kind !== "start") continue;
      assert.equal(decision.needsProbe, true, `duration ${durationSec}`);
    }
  });

  it("starts a READY URL source without needing a stored original", () => {
    const decision = decideScanStart(
      source({ kind: "YOUTUBE", hasOriginal: false, durationSec: 1800 }),
    );
    assert.equal(decision.kind, "start");
    if (decision.kind !== "start") return;
    assert.equal(decision.needsProbe, false);
  });

  it("is a noop while a source is already scanning", () => {
    const decision = decideScanStart(source({ status: "SCANNING" }));
    assert.equal(decision.kind, "noop");
  });

  it("refuses a READY upload whose original object is gone", () => {
    const decision = decideScanStart(source({ hasOriginal: false }));
    assert.equal(decision.kind, "refuse");
    if (decision.kind !== "refuse") return;
    assert.equal(decision.code, "SOURCE_ORIGINAL_MISSING");
  });

  it("refuses a source that is not yet verified", () => {
    for (const status of ["CREATED", "PROBING"]) {
      const decision = decideScanStart(source({ status }));
      assert.equal(decision.kind, "refuse");
      if (decision.kind !== "refuse") continue;
      assert.equal(decision.code, "SOURCE_NOT_READY");
    }
  });

  it("refuses a source that is already scanned", () => {
    for (const status of ["REVIEW", "DONE"]) {
      const decision = decideScanStart(source({ status }));
      assert.equal(decision.kind, "refuse");
      if (decision.kind !== "refuse") continue;
      assert.equal(decision.code, "SOURCE_ALREADY_SCANNED");
    }
  });

  it("refuses while a paused source cannot be resumed", () => {
    for (const status of ["PAUSED_QUOTA", "PAUSED_APPROVAL"]) {
      const decision = decideScanStart(source({ status }));
      assert.equal(decision.kind, "refuse");
      if (decision.kind !== "refuse") continue;
      assert.equal(decision.code, "SOURCE_PAUSED");
    }
  });

  it("refuses while a clip is rendering", () => {
    const decision = decideScanStart(source({ status: "RENDERING" }));
    assert.equal(decision.kind, "refuse");
    if (decision.kind !== "refuse") return;
    assert.equal(decision.code, "SOURCE_BUSY");
  });

  it("restarts a FAILED source and still probes a missing duration", () => {
    const decision = decideScanStart(
      source({ status: "FAILED", durationSec: null }),
    );
    assert.equal(decision.kind, "start");
    if (decision.kind !== "start") return;
    assert.equal(decision.restartFromFailed, true);
    assert.equal(decision.needsProbe, true);
  });

  it("refuses an unsupported source kind", () => {
    const decision = decideScanStart(source({ kind: "VIMEO" }));
    assert.equal(decision.kind, "refuse");
    if (decision.kind !== "refuse") return;
    assert.equal(decision.code, "UNSUPPORTED_KIND");
  });
});
