import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveInngestHealthConfig } from "../../src/lib/pipeline/inngest-config.ts";

describe("resolveInngestHealthConfig", () => {
  it("uses dev mode when INNGEST_DEV is set", () => {
    assert.deepEqual(
      resolveInngestHealthConfig({ dev: "1" }),
      { configured: true, mode: "dev", missingVariables: [] },
    );
  });

  it("requires both cloud keys", () => {
    assert.deepEqual(resolveInngestHealthConfig({}), {
      configured: false,
      mode: "unset",
      missingVariables: ["INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"],
    });
    assert.deepEqual(resolveInngestHealthConfig({ eventKey: "evt" }), {
      configured: false,
      mode: "unset",
      missingVariables: ["INNGEST_SIGNING_KEY"],
    });
    assert.deepEqual(resolveInngestHealthConfig({ signingKey: "sign" }), {
      configured: false,
      mode: "unset",
      missingVariables: ["INNGEST_EVENT_KEY"],
    });
  });

  it("refuses dev mode in production even when INNGEST_DEV is set", () => {
    assert.deepEqual(
      resolveInngestHealthConfig({ dev: "1", production: true }),
      {
        configured: false,
        mode: "unset",
        missingVariables: ["INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"],
      },
    );
    assert.deepEqual(
      resolveInngestHealthConfig({
        dev: "1",
        eventKey: "evt",
        signingKey: "sign",
        production: true,
      }),
      { configured: true, mode: "cloud", missingVariables: [] },
    );
  });

  it("reports cloud mode only when both keys are present", () => {
    assert.deepEqual(
      resolveInngestHealthConfig({ eventKey: "evt", signingKey: "sign" }),
      { configured: true, mode: "cloud", missingVariables: [] },
    );
  });
});
