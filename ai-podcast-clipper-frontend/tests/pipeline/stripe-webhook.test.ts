import test from "node:test";
import assert from "node:assert/strict";

import { creditsForPrice } from "../../src/server/stripe-webhook.ts";

const packs = { small: "p_small", medium: "p_medium", large: "p_large" };

test("each configured credit pack maps to its credit amount", () => {
  assert.equal(creditsForPrice("p_small", packs), 50);
  assert.equal(creditsForPrice("p_medium", packs), 150);
  assert.equal(creditsForPrice("p_large", packs), 500);
});

test("an unknown, empty or missing price grants no credits", () => {
  assert.equal(creditsForPrice("p_other", packs), 0);
  assert.equal(creditsForPrice("", packs), 0);
  assert.equal(creditsForPrice(null, packs), 0);
  assert.equal(creditsForPrice(undefined, packs), 0);
});

test("unset pack configuration never matches an arbitrary price id", () => {
  assert.equal(
    creditsForPrice("", { small: undefined, medium: undefined, large: undefined }),
    0,
  );
  assert.equal(
    creditsForPrice("undefined", {
      small: undefined,
      medium: undefined,
      large: undefined,
    }),
    0,
  );
});
