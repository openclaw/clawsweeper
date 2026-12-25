import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexEnv } from "../dist/codex-env.js";
import { runCodexProcess } from "../dist/codex-process.js";

const builder = codexEnv;
test(
  `${builder.name} removes inherited Git configuration before native Git runs`,
  {
    skip: process.platform === "win32" ? "native Git proof uses the Linux review runtime" : false,
  },
  () => {
    const original = process.env;
    const root = mkdtempSync(join(tmpdir(), "codex-git-env-"));
    const emptyConfig = join(root, "empty-config");
    writeFileSync(emptyConfig, "");
    try {
      process.env = {
        ...original,
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_CONFIG_SYSTEM: emptyConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GH_TOKEN: "synthetic-token",
        GITHUB_TOKEN: "synthetic-token",
        CLAWSWEEPER_TEST_GH_TOKEN: "synthetic-token",
      };
      for (const key of Object.keys(process.env)) {
        if (/^GIT_CONFIG_(COUNT|PARAMETERS|(KEY|VALUE)_\d+)$/i.test(key)) delete process.env[key];
      }
      const git = (env: NodeJS.ProcessEnv, ...args: string[]) =>
        execFileSync("git", args, {
          cwd: root,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      git(process.env, "init");
      git(process.env, "config", "proof.indexed", "repository");
      git(process.env, "config", "proof.parameter", "repository");
      Object.assign(process.env, {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "proof.indexed",
        GIT_CONFIG_VALUE_0: "inherited-indexed",
        GIT_CONFIG_KEY_10: "proof.unused",
        GIT_CONFIG_VALUE_10: "unused",
        GIT_CONFIG_PARAMETERS: "'proof.parameter=inherited-parameter'",
      });
      assert.equal(git(process.env, "config", "--get", "proof.indexed"), "inherited-indexed");
      assert.equal(git(process.env, "config", "--get", "proof.parameter"), "inherited-parameter");
      const env = builder();
      assert.equal(git(env, "config", "--get", "proof.indexed"), "repository");
      assert.equal(git(env, "config", "--get", "proof.parameter"), "repository");
      assert.equal(
        git(env, "-c", "proof.indexed=explicit", "config", "--get", "proof.indexed"),
        "explicit",
      );
      git(env, "status", "--porcelain");
      for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
        assert.equal(env[key], process.env[key]);
      }
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "CLAWSWEEPER_TEST_GH_TOKEN"])
        assert.equal(env[key], undefined);
      assert.ok(
        !Object.keys(env).some((key) =>
          /^GIT_CONFIG_(COUNT|PARAMETERS|(KEY|VALUE)_\d+)$/i.test(key),
        ),
      );
      assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
      console.log(
        JSON.stringify({
          builder: builder.name,
          git: git(env, "--version"),
          node: process.version,
          inheritedOverridesObserved: true,
          overridesRemoved: true,
          explicitConfigPreserved: true,
          isolationPreserved: true,
          tokensRemoved: true,
        }),
      );
    } finally {
      process.env = original;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(`${builder.name} strips case variants and unused numbered override keys`, () => {
  const original = process.env;
  const keys = [
    "git_config_count",
    "Git_Config_Parameters",
    "git_config_key_0",
    "git_config_value_0",
    "GIT_CONFIG_KEY_42",
    "GIT_CONFIG_VALUE_42",
  ];
  try {
    process.env = {
      ...original,
      PATH: "",
      ...Object.fromEntries(keys.map((key) => [key, "synthetic"])),
    };
    const env = builder();
    for (const key of keys) assert.equal(env[key], undefined, key);
  } finally {
    process.env = original;
  }
});

test(`${builder.name} strips GitHub Enterprise token aliases regardless of casing while preserving explicit ghToken`, () => {
  const original = process.env;
  try {
    process.env = {
      ...original,
      GH_TOKEN: "ambient-github",
      GITHUB_TOKEN: "ambient-actions",
      GH_ENTERPRISE_TOKEN: "enterprise-token",
      GITHUB_ENTERPRISE_TOKEN: "enterprise-token-alias",
      Gh_Enterprise_Token: "enterprise-token-mixed",
      github_enterprise_token: "enterprise-token-lower",
      gh_token: "ambient-lower",
      GitHub_Token: "ambient-mixed",
    };
    const env = builder({ ghToken: "explicit-read" });
    assert.equal(env.GH_TOKEN, "explicit-read");
    for (const key of [
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "Gh_Enterprise_Token",
      "github_enterprise_token",
      "gh_token",
      "GitHub_Token",
    ]) {
      assert.equal(env[key], undefined, key);
    }

    const noTokenEnv = builder();
    assert.equal(noTokenEnv.GH_TOKEN, undefined);
    for (const key of Object.keys(noTokenEnv)) {
      assert.equal(/^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i.test(key), false, key);
    }
  } finally {
    process.env = original;
  }
});

test("runCodexProcess launches with scrubbed Enterprise token casing and explicit ghToken only", (t) => {
  const original = process.env;
  const root = mkdtempSync(join(tmpdir(), "codex-env-launch-"));
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  const probeScript = join(root, "probe.mjs");
  writeFileSync(
    probeScript,
    `const keys = Object.keys(process.env);
const matching = keys.filter((key) => /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i.test(key)).sort();
process.stdout.write(JSON.stringify({
  matchingKeys: matching,
  ghTokenMatchesExplicit: process.env.GH_TOKEN === "synthetic-read-only",
  hasEnterpriseKey: keys.some((key) => /^(GH|GITHUB)_ENTERPRISE_TOKEN$/i.test(key)),
}));
`,
  );
  const fakeCodex = process.platform === "win32" ? join(root, "codex.cmd") : join(root, "codex");
  if (process.platform === "win32") {
    writeFileSync(fakeCodex, `@echo off\r\n"${process.execPath}" "${probeScript}"\r\n`);
  } else {
    writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${probeScript}"\n`);
    chmodSync(fakeCodex, 0o755);
  }

  process.env = {
    ...original,
    CODEX_BIN: fakeCodex,
    GH_TOKEN: "ambient-github",
    GITHUB_TOKEN: "ambient-actions",
    GH_ENTERPRISE_TOKEN: "synthetic-ent-upper",
    GITHUB_ENTERPRISE_TOKEN: "synthetic-ent-alias",
    Gh_Enterprise_Token: "synthetic-ent-mixed",
    github_enterprise_token: "synthetic-ent-lower",
  };

  const withExplicit = runCodexProcess({
    args: ["exec"],
    cwd: root,
    env: codexEnv({ ghToken: "synthetic-read-only" }),
    input: "",
    timeoutMs: 30_000,
  });
  assert.equal(withExplicit.status, 0, withExplicit.stderr);
  assert.deepEqual(JSON.parse(withExplicit.stdout), {
    matchingKeys: ["GH_TOKEN"],
    ghTokenMatchesExplicit: true,
    hasEnterpriseKey: false,
  });

  const withoutExplicit = runCodexProcess({
    args: ["exec"],
    cwd: root,
    env: codexEnv(),
    input: "",
    timeoutMs: 30_000,
  });
  assert.equal(withoutExplicit.status, 0, withoutExplicit.stderr);
  assert.deepEqual(JSON.parse(withoutExplicit.stdout), {
    matchingKeys: [],
    ghTokenMatchesExplicit: false,
    hasEnterpriseKey: false,
  });
});
