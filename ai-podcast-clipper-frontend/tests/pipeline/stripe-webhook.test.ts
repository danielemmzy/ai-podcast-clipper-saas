import test from "node:test";
import assert from "node:assert/strict";

import {
  creditPackConfigurationProblems,
  creditsForPrice,
} from "../../src/server/stripe-webhook.ts";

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

test("credit pack configuration refuses missing, placeholder and duplicate price ids", () => {
  assert.deepEqual(creditPackConfigurationProblems(packs), []);
  assert.ok(
    creditPackConfigurationProblems({ small: "", medium: "p_m", large: "p_l" }).some(
      (problem) => problem.includes("small price id is missing"),
    ),
  );
  assert.ok(
    creditPackConfigurationProblems({
      small: "price_placeholder",
      medium: "p_m",
      large: "p_l",
    }).some((problem) => problem.includes("placeholder")),
  );
  assert.ok(
    creditPackConfigurationProblems({
      small: "same",
      medium: "same",
      large: "p_l",
    }).some((problem) => problem.includes("share the same price id")),
  );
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
