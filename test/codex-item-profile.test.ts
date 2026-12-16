import assert from "node:assert/strict";
import test from "node:test";
import { hostedCodexProfile, LOCAL_CODEX_PROFILE } from "../dist/codex-item-profile.js";

test("hosted runs default to high reasoning on standard service", () => {
  assert.deepEqual(hostedCodexProfile({}), { reasoningEffort: "high", serviceTier: "" });
  // An unset repository variable reaches the workflow as an empty string.
  assert.deepEqual(
    hostedCodexProfile({ CLAWSWEEPER_REASONING_EFFORT: "", CLAWSWEEPER_SERVICE_TIER: " " }),
    { reasoningEffort: "high", serviceTier: "" },
  );
});

test("repository variables override the hosted profile without a deploy", () => {
  assert.deepEqual(
    hostedCodexProfile({
      CLAWSWEEPER_REASONING_EFFORT: "Medium",
      CLAWSWEEPER_SERVICE_TIER: "fast",
    }),
    { reasoningEffort: "medium", serviceTier: "fast" },
  );
  assert.equal(hostedCodexProfile({ CLAWSWEEPER_SERVICE_TIER: "standard" }).serviceTier, "");
});

test("a value that is not a plain word cannot reach Codex config", () => {
  assert.throws(
    () => hostedCodexProfile({ CLAWSWEEPER_SERVICE_TIER: 'fast"\nmodel="x' }),
    /CLAWSWEEPER_SERVICE_TIER must be a single word/,
  );
  assert.throws(
    () => hostedCodexProfile({ CLAWSWEEPER_REASONING_EFFORT: "x-high" }),
    /CLAWSWEEPER_REASONING_EFFORT must be a single word/,
  );
});

test("local reviews keep medium reasoning and the local service tier", () => {
  assert.deepEqual(LOCAL_CODEX_PROFILE, { reasoningEffort: "medium", serviceTier: "" });
});
