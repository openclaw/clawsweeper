import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readLocalReviewSettings, localPolicyHash } from "../dist/local-review-policy.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";
import { writeNodeCodex } from "./helpers/local-review-codex.ts";

test("local Codex reads only source policy names and the selected model", (t) => {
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
    const fallbacks = ["Local rules.md", "REVIEW.md"];
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "internal"), {
      fallbacks,
      model: null,
    });
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "explicit-fixture"), {
      fallbacks,
      model: "explicit-fixture",
    });
    process.env.FIXTURE_POLICY_NAMES = '["REVIEW.md",42]';
    assert.throws(
      () => readLocalReviewSettings(source, owner.path, "internal"),
      /app-server config\/read/,
    );
    process.env.CLAWSWEEPER_RUNNER = "openclaw";
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "internal"), {
      fallbacks: [],
      model: null,
    });
    const empty = { fallbacks: [], model: null };
    assert.equal(localPolicyHash("base", empty), "base");
    assert.notEqual(
      localPolicyHash("base", { fallbacks, model: null }),
      localPolicyHash("base", { fallbacks: [...fallbacks].reverse(), model: null }),
    );
    assert.notEqual(
      localPolicyHash("base", { fallbacks, model: "first" }),
      localPolicyHash("base", { fallbacks, model: "second" }),
    );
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
        'model="profile-fixture"\nproject_doc_fallback_filenames=["HOME.md"]\n[projects.' +
          JSON.stringify(source) +
          ']\ntrust_level="trusted"\n',
      );
      writeFileSync(
        join(source, ".codex", "config.toml"),
        'model="project-fixture"\nproject_doc_fallback_filenames=["TEAM.md","Project rules.md"]\n',
      );
      t.mock.property(process, "env", {
        ...process.env,
        CODEX_HOME: home,
        CLAWSWEEPER_RUNNER: "codex",
      });
      const fallbacks = ["TEAM.md", "Project rules.md"];
      assert.deepEqual(readLocalReviewSettings(source, workspace, "internal"), {
        fallbacks,
        model: "project-fixture",
      });
      assert.deepEqual(readLocalReviewSettings(source, workspace, "explicit-fixture"), {
        fallbacks,
        model: "explicit-fixture",
      });
      const profile = { fallbacks: ["HOME.md"], model: "profile-fixture" };
      assert.deepEqual(readLocalReviewSettings(workspace, workspace, "internal"), profile);
      const config = join(home, "config.toml");
      writeFileSync(
        config,
        readFileSync(config, "utf8").replace('trust_level="trusted"', 'trust_level="untrusted"'),
      );
      assert.deepEqual(readLocalReviewSettings(source, workspace, "internal"), profile);
    } finally {
      owner.cleanup();
    }
  },
);
