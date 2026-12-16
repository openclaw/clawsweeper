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

test("unsupported values are rejected before they reach Codex config", () => {
  assert.throws(
    () => hostedCodexProfile({ CLAWSWEEPER_SERVICE_TIER: 'fast"\nmodel="x' }),
    /CLAWSWEEPER_SERVICE_TIER is not a supported value/,
  );
  for (const effort of ["x-high", "minimal"]) {
    assert.throws(
      () => hostedCodexProfile({ CLAWSWEEPER_REASONING_EFFORT: effort }),
      /CLAWSWEEPER_REASONING_EFFORT is not a supported value/,
    );
  }
  assert.equal(
    hostedCodexProfile({ CLAWSWEEPER_REASONING_EFFORT: "xhigh" }).reasoningEffort,
    "xhigh",
  );
});

test("local reviews keep medium reasoning and the local service tier", () => {
  assert.deepEqual(LOCAL_CODEX_PROFILE, { reasoningEffort: "medium", serviceTier: "" });
});
