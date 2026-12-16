import assert from "node:assert/strict";
import test from "node:test";
import { HOSTED_CODEX_PROFILE, LOCAL_CODEX_PROFILE } from "../dist/codex-item-profile.js";

test("hosted reviews use high reasoning on standard service for every author", () => {
  assert.deepEqual(HOSTED_CODEX_PROFILE, { reasoningEffort: "high", serviceTier: "" });
});

test("local reviews keep medium reasoning and the local service tier", () => {
  assert.deepEqual(LOCAL_CODEX_PROFILE, { reasoningEffort: "medium", serviceTier: "" });
});
