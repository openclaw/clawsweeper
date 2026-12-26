import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { spawnCodex, terminateCodexProcessTree } from "../dist/codex-spawn.js";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, isAbsolute, join, relative } from "node:path";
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
        "Optional\\rules.md",
        "Local rules.md",
        ".",
        "REVIEW.md",
        "Local rules.md",
        "AGENTS.md",
      ]),
    });
    const fallbacks =
      process.platform === "win32"
        ? ["Local rules.md", "REVIEW.md"]
        : ["Optional\\rules.md", "Local rules.md", "REVIEW.md"];
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "internal"), {
      fallbacks,
      model: null,
    });
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "explicit-fixture"), {
      fallbacks,
      model: "explicit-fixture",
    });
    const launcher = process.env.CODEX_BIN!;
    const configured = relative(source, launcher);
    process.env.CODEX_BIN = configured;
    assert.deepEqual(readLocalReviewSettings(source, owner.path, "internal"), {
      fallbacks,
      model: null,
      localCodexEnv: { CODEX_BIN: realpathSync.native(launcher) },
    });
    assert.equal(process.env.CODEX_BIN, configured);
    if (process.platform !== "win32") {
      const tools = join(owner.path, "tools");
      const release = join(owner.path, "release");
      mkdirSync(tools);
      mkdirSync(join(release, "current"), { recursive: true });
      mkdirSync(join(release, "bin"));
      symlinkSync(join(release, "current"), join(tools, "current"));
      const physical = writeNodeCodex(join(release, "bin"), "process.exit(1)");
      process.env.CODEX_BIN = "../tools/current/../bin/fake-codex";
      const profile = join(release, "profile with space ");
      mkdirSync(profile);
      process.env.CODEX_HOME = "../tools/current/../profile with space ";
      assert.deepEqual(readLocalReviewSettings(source, owner.path, "internal"), {
        fallbacks,
        model: null,
        localCodexEnv: {
          CODEX_BIN: realpathSync.native(physical),
          CODEX_HOME: realpathSync.native(profile),
        },
      });
    }
    process.env.CODEX_BIN = "./" + relative(source, writeNodeCodex(source, "process.exit(1)"));
    assert.throws(
      () => readLocalReviewSettings(source, owner.path, "internal"),
      /outside the reviewed checkout/,
    );
    if (process.platform !== "win32") {
      const projectLink = join(owner.path, "tools", "project");
      symlinkSync(source, projectLink);
      process.env.CODEX_BIN = "../tools/project/fake-codex";
      assert.throws(
        () => readLocalReviewSettings(source, owner.path, "internal"),
        /outside the reviewed checkout/,
      );
    }
    process.env.CODEX_BIN = launcher;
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

test("bare Codex launchers bind to the operator PATH before entering scratch", (t) => {
  const owner = createTransientReviewOutput("bare-launcher-");
  try {
    const source = join(owner.path, "source");
    const tools = join(owner.path, "tools", "bin");
    const workspace = join(owner.path, "scratch", "settings");
    for (const dir of [source, tools, workspace]) mkdirSync(dir, { recursive: true });
    const alias = writeNodeCodex(tools, "process.exit(72)");
    const defaultCli = join(tools, process.platform === "win32" ? "codex.cmd" : "codex");
    copyFileSync(alias, defaultCli);
    t.mock.property(process, "env", {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
      ),
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: "fake-codex",
      PATH: ["../tools/bin", process.env.PATH].join(delimiter),
      FIXTURE_POLICY_SOURCE: source,
      FIXTURE_POLICY_NAMES: '["TEAM.md"]',
    });
    delete process.env.CODEX_BIN_ARGS;
    const settings = () => readLocalReviewSettings(source, workspace, "internal");
    assert.deepEqual(settings(), {
      fallbacks: ["TEAM.md"],
      model: null,
      localCodexEnv: { CODEX_BIN: realpathSync.native(alias) },
    });
    delete process.env.CODEX_BIN;
    process.env.CODEX_BIN_ARGS = '["unused-without-override"]';
    assert.deepEqual(settings(), {
      fallbacks: ["TEAM.md"],
      model: null,
      localCodexEnv: { CODEX_BIN: realpathSync.native(defaultCli) },
    });
    copyFileSync(alias, join(source, basename(alias)));
    process.env.CODEX_BIN = "fake-codex";
    process.env.PATH = "." + delimiter + process.env.PATH;
    assert.throws(settings, /outside the reviewed checkout/);
  } finally {
    owner.cleanup();
  }
});

test("Codex settings failures identify the recovery action without exposing configuration", (t) => {
  const owner = createTransientReviewOutput("policy-diagnostic-");
  try {
    const fixture = writeNodeCodex(owner.path, "");
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: join(owner.path, "missing-codex"),
    });
    const read = () => readLocalReviewSettings(owner.path, owner.path, "internal");
    assert.throws(read, /Could not start the Codex launcher/);
    process.env.CODEX_BIN = fixture;
    const script = join(owner.path, "fake-codex.mjs");
    for (const [error, expected] of [
      [
        { code: -32601, message: "secret-fixture" },
        /CLI with config\/read support.*forward app-server/,
      ],
      [
        {
          code: -32603,
          message:
            "failed to read configuration layers: secret-fixture/config.toml:7:11: secret-fixture",
        },
        /line 7, column 11/,
      ],
      [
        {
          code: -32603,
          message: "failed to read configuration layers\nsecret-fixture config.toml:7:11:",
        },
        /Check the profile and trusted project config\.toml/,
      ],
    ] as const) {
      writeFileSync(
        script,
        `import {createInterface} from "node:readline";
        for await (const line of createInterface({input:process.stdin})) {
          const {id} = JSON.parse(line);
          if (id) console.log(JSON.stringify(id === 1 ? {id,result:{}} : {id,error:${JSON.stringify(error)}}));
        }`,
      );
      assert.throws(read, (e: Error) => {
        assert.match(e.message, expected);
        assert.doesNotMatch(e.message, /secret-fixture/);
        return true;
      });
    }
    writeFileSync(
      script,
      'if (!["sandbox", "exec"].includes(process.argv[2])) { console.error("secret-fixture"); process.exit(64); }',
    );
    assert.throws(read, (e: Error) => {
      assert.match(e.message, /forward app-server --listen stdio:\/\//);
      assert.doesNotMatch(e.message, /secret-fixture/);
      return true;
    });
    writeFileSync(script, "process.stdin.resume();");
    assert.throws(read, /settings discovery timed out/);
  } finally {
    owner.cleanup();
  }
});

test(
  "genuine Codex resolves trusted project overrides independently of the review workspace",
  {
    skip: process.env.CLAWSWEEPER_TEST_REAL_POLICY !== "1",
  },
  async (t) => {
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
        'model="project-fixture"\nproject_doc_fallback_filenames=["Optional\\\\rules.md","TEAM.md","Project rules.md"]\n',
      );
      t.mock.property(process, "env", {
        ...process.env,
        CODEX_HOME: home,
        CLAWSWEEPER_RUNNER: "codex",
      });
      const fallbacks =
        process.platform === "win32"
          ? ["TEAM.md", "Project rules.md"]
          : ["Optional\\rules.md", "TEAM.md", "Project rules.md"];
      const { localCodexEnv, ...projectSettings } = readLocalReviewSettings(
        source,
        workspace,
        "internal",
      );
      assert.deepEqual(projectSettings, { fallbacks, model: "project-fixture" });
      if (localCodexEnv?.CODEX_BIN) {
        assert.ok(isAbsolute(localCodexEnv.CODEX_BIN));
        // The remaining protocol checks reuse the executable that served config/read.
        process.env.CODEX_BIN = localCodexEnv.CODEX_BIN;
      }
      const scratch = join(workspace, "settings");
      mkdirSync(scratch);
      const relativeHome = relative(source, home);
      process.env.CODEX_HOME = relativeHome;
      assert.deepEqual(readLocalReviewSettings(source, scratch, "internal"), {
        fallbacks,
        model: "project-fixture",
        localCodexEnv: { CODEX_HOME: realpathSync.native(home) },
      });
      assert.equal(process.env.CODEX_HOME, relativeHome);
      process.env.CODEX_HOME = relative(source, join(home, "absent"));
      assert.throws(
        () => readLocalReviewSettings(source, scratch, "internal"),
        /existing profile directory/,
      );
      process.env.CODEX_HOME = relative(source, join(home, "config.toml"));
      assert.throws(
        () => readLocalReviewSettings(source, scratch, "internal"),
        /existing profile directory/,
      );
      process.env.CODEX_HOME = home;
      assert.deepEqual(readLocalReviewSettings(source, workspace, "explicit-fixture"), {
        fallbacks,
        model: "explicit-fixture",
      });
      const profile = { fallbacks: ["HOME.md"], model: "profile-fixture" };
      assert.deepEqual(readLocalReviewSettings(workspace, workspace, "internal"), profile);
      // Codex accepts the trusted project's model and strips its provider settings,
      // even when the same provider ID exists in the operator profile.
      const config = join(home, "config.toml");
      writeFileSync(
        config,
        'model_provider="primary"\n' +
          readFileSync(config, "utf8") +
          '\n[model_providers.primary]\nname="Primary"\nbase_url="http://localhost/primary"\n' +
          '\n[model_providers.secondary]\nname="Secondary"\nbase_url="http://localhost/secondary"\n',
      );
      const projectConfig = join(source, ".codex", "config.toml");
      writeFileSync(
        projectConfig,
        'model_provider="secondary"\n' +
          readFileSync(projectConfig, "utf8") +
          '\n[model_providers.secondary]\nbase_url="http://localhost/project-only"\n',
      );
      assert.deepEqual(readLocalReviewSettings(source, workspace, "internal"), {
        fallbacks,
        model: "project-fixture",
      });
      // Inspect the native result directly. A worker returning only the model cannot
      // establish which provider genuine Codex would use when launched from the source.
      const vendor = spawnCodex(["app-server", "--listen", "stdio://"], {
        cwd: source,
        env: process.env,
      });
      const exited = once(vendor, "close");
      vendor.stderr.resume();
      const deadline = setTimeout(() => terminateCodexProcessTree(vendor, "SIGKILL"), 10_000);
      const reader = createInterface({ input: vendor.stdout });
      const send = (request: unknown) => vendor.stdin.write(JSON.stringify(request) + "\n");
      try {
        let checked = false;
        send({
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "clawsweeper-test", version: "1" } },
        });
        for await (const line of reader) {
          const message = JSON.parse(line);
          if (message.id === 1) {
            assert.ok(message.result);
            send({ method: "initialized", params: {} });
            send({
              id: 2,
              method: "config/read",
              params: { cwd: source, includeLayers: false, excludeOrigins: true },
            });
          } else if (message.id === 2) {
            const selected = message.result.config;
            assert.equal(selected.model, "project-fixture");
            assert.equal(selected.model_provider, "primary");
            assert.equal(selected.model_providers.secondary.base_url, "http://localhost/secondary");
            checked = true;
            break;
          }
        }
        assert.ok(checked, "Codex must return effective configuration for the trusted source");
      } finally {
        vendor.stdin.end();
        reader.close();
        try {
          await exited;
        } finally {
          clearTimeout(deadline);
        }
      }
      writeFileSync(
        config,
        readFileSync(config, "utf8").replace('trust_level="trusted"', 'trust_level="untrusted"'),
      );
      assert.deepEqual(readLocalReviewSettings(source, workspace, "internal"), profile);
      writeFileSync(
        config,
        'model="profile-fixture"\n[projects.' +
          JSON.stringify(source) +
          ']\ntrust_level="trusted"\n',
      );
      writeFileSync(projectConfig, 'model="test"\nbroken=secret-fixture-value\n');
      assert.throws(
        () => readLocalReviewSettings(source, workspace, "internal"),
        (error: Error) => {
          assert.match(error.message, /line 2, column \d+/);
          assert.doesNotMatch(error.message, /secret-fixture-value/);
          assert.ok(!error.message.includes(source));
          return true;
        },
      );
      writeFileSync(config, 'model="test"\nbroken=private-profile-fixture\n');
      assert.throws(
        () => readLocalReviewSettings(workspace, workspace, "internal"),
        (error: Error) => {
          assert.match(error.message, /line 2, column \d+/);
          assert.doesNotMatch(error.message, /private-profile-fixture/);
          assert.ok(!error.message.includes(home));
          return true;
        },
      );
    } finally {
      owner.cleanup();
    }
  },
);
