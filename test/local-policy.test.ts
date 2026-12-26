import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { localPolicyFallbacks, localPolicyHash } from "../dist/local-review-policy.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";
import { writeNodeCodex } from "./helpers/local-review-codex.ts";

test("local Codex reads ordered fallback names for the source without exposing other settings", (t) => {
  const owner = createTransientReviewOutput("local-policy-config-");
  try {
    const source = join(owner.path, "source");
    mkdirSync(source);
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: writeNodeCodex(owner.path, "throw Error('unexpected inference');"),
      FIXTURE_POLICY_SOURCE: source,
      FIXTURE_POLICY_NAMES: JSON.stringify([
        "../outside",
        "Local rules.md",
        ".",
        "REVIEW.md",
        "Local rules.md",
        "AGENTS.md",
      ]),
    });
    assert.deepEqual(localPolicyFallbacks(source, owner.path), ["Local rules.md", "REVIEW.md"]);
    process.env.FIXTURE_POLICY_NAMES = '["REVIEW.md",42]';
    assert.throws(() => localPolicyFallbacks(source, owner.path), /app-server config\/read/);
    process.env.CLAWSWEEPER_RUNNER = "openclaw";
    assert.deepEqual(localPolicyFallbacks(source, owner.path), []);
    assert.equal(localPolicyHash("base", []), "base");
    assert.notEqual(localPolicyHash("base", ["a", "b"]), localPolicyHash("base", ["b", "a"]));
  } finally {
    owner.cleanup();
  }
});

test(
  "genuine Codex resolves trusted project overrides independently of the review workspace",
  {
    skip: process.env.CLAWSWEEPER_TEST_REAL_POLICY !== "1",
  },
  (t) => {
    const owner = createTransientReviewOutput("local-policy-protocol-");
    try {
      const root = realpathSync(owner.path);
      const source = join(root, "source");
      const home = join(root, "profile");
      const workspace = join(root, "review");
      for (const dir of [home, workspace, join(source, ".codex")])
        mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "--quiet", "--template=", source]);
      writeFileSync(
        join(home, "config.toml"),
        'project_doc_fallback_filenames=["HOME.md"]\n[projects.' +
          JSON.stringify(source) +
          ']\ntrust_level="trusted"\n',
      );
      writeFileSync(
        join(source, ".codex", "config.toml"),
        'project_doc_fallback_filenames=["TEAM.md","Project rules.md"]\n',
      );
      t.mock.property(process, "env", {
        ...process.env,
        CODEX_HOME: home,
        CLAWSWEEPER_RUNNER: "codex",
      });
      assert.deepEqual(localPolicyFallbacks(source, workspace), ["TEAM.md", "Project rules.md"]);
      assert.deepEqual(localPolicyFallbacks(workspace, workspace), ["HOME.md"]);
    } finally {
      owner.cleanup();
    }
  },
);
