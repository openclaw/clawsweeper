import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { runCodexProcess } from "../dist/codex-process.js";
import {
  codexSpawnInvocation,
  spawnCodex,
  terminateCodexProcessTree,
} from "../dist/codex-spawn.js";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { readLocalReviewSettings, localPolicyHash } from "../dist/local-review-policy.js";
import { executionPolicy, stageLocalProfile } from "../dist/local-codex-profile.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";
import {
  policyServerFixture,
  runPolicyFixture,
  writeNodeCodex,
} from "./helpers/local-review-codex.ts";

async function readVendorConfig(cwd: string, env: NodeJS.ProcessEnv, project?: string) {
  const vendor = spawnCodex(["app-server", "--listen", "stdio://"], {
    cwd,
    env,
  });
  const exited = once(vendor, "close");
  vendor.stderr.resume();
  const deadline = setTimeout(() => terminateCodexProcessTree(vendor, "SIGKILL"), 10_000);
  const reader = createInterface({ input: vendor.stdout });
  const send = (request: unknown) => vendor.stdin.write(JSON.stringify(request) + "\n");
  try {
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
          params: { cwd: project, includeLayers: false, excludeOrigins: true },
        });
      } else if (message.id === 2) {
        assert.ok(message.result?.config);
        return message.result.config;
      }
    }
    assert.fail("Codex must return effective configuration");
  } finally {
    vendor.stdin.end();
    reader.close();
    try {
      await exited;
    } finally {
      clearTimeout(deadline);
    }
  }
}

function readIsolatedSettings(source: string, workspace: string, model: string) {
  const { localCodexEnv, ...settings } = readLocalReviewSettings(source, workspace, model);
  const { CODEX_HOME: home, ...launcher } = localCodexEnv!;
  assert.ok(home);
  assert.equal(dirname(home), join(realpathSync.native(workspace), "codex-profiles"));
  return {
    ...settings,
    ...(Object.keys(launcher).length ? { localCodexEnv: launcher } : {}),
  };
}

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
    assert.deepEqual(readIsolatedSettings(source, owner.path, "internal"), {
      fallbacks,
      model: null,
    });
    assert.deepEqual(readIsolatedSettings(source, owner.path, "explicit-fixture"), {
      fallbacks,
      model: "explicit-fixture",
    });
    const launcher = process.env.CODEX_BIN!;
    const configured = relative(source, launcher);
    process.env.CODEX_BIN = configured;
    assert.deepEqual(readIsolatedSettings(source, owner.path, "internal"), {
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
      assert.deepEqual(readIsolatedSettings(source, owner.path, "internal"), {
        fallbacks,
        model: null,
        localCodexEnv: {
          CODEX_BIN: realpathSync.native(physical),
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
    const helpers = join(owner.path, "tools", "native");
    const workspace = join(owner.path, "scratch", "settings");
    for (const dir of [source, tools, helpers, workspace]) mkdirSync(dir, { recursive: true });
    const alias = writeNodeCodex(tools, "process.exit(72)");
    const downstream = writeNodeCodex(helpers, "process.exit(72)");
    copyFileSync(
      downstream,
      join(helpers, process.platform === "win32" ? "operator-cli.cmd" : "operator-cli"),
    );
    writeFileSync(
      alias,
      process.platform === "win32"
        ? "@echo off\r\ncall operator-cli %*\r\n"
        : '#!/bin/sh\nexec operator-cli "$@"\n',
    );
    const nodeDir = dirname(process.execPath);
    const expectedPath = [realpathSync.native(tools), realpathSync.native(helpers), nodeDir].join(
      delimiter,
    );
    const defaultCli = join(tools, process.platform === "win32" ? "codex.cmd" : "codex");
    copyFileSync(alias, defaultCli);
    t.mock.property(process, "env", {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
      ),
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: "fake-codex",
      PATH: ["../tools/bin", "../tools/native", source, "", nodeDir].join(delimiter),
      FIXTURE_POLICY_SOURCE: source,
      FIXTURE_POLICY_NAMES: '["TEAM.md"]',
    });
    delete process.env.CODEX_BIN_ARGS;
    const settings = () => readIsolatedSettings(source, workspace, "internal");
    assert.deepEqual(settings(), {
      fallbacks: ["TEAM.md"],
      model: null,
      localCodexEnv: { CODEX_BIN: realpathSync.native(alias), PATH: expectedPath },
    });
    delete process.env.CODEX_BIN;
    const server = join(helpers, "fake-codex.mjs");
    writeFileSync(
      server,
      'if (process.argv[2] !== "--operator-profile") process.exit(73);\n' +
        "process.argv.splice(2, 1);\n" +
        readFileSync(server, "utf8"),
    );
    process.env.CODEX_BIN_ARGS = '["--operator-profile"]';
    assert.deepEqual(settings(), {
      fallbacks: ["TEAM.md"],
      model: null,
      localCodexEnv: { CODEX_BIN: realpathSync.native(defaultCli), PATH: expectedPath },
    });
    copyFileSync(alias, join(source, basename(alias)));
    process.env.CODEX_BIN = "fake-codex";
    process.env.PATH = "." + delimiter + process.env.PATH;
    assert.throws(settings, /outside the reviewed checkout/);
  } finally {
    owner.cleanup();
  }
});

test("Codex launcher environment uses native spelling precedence and literal values", () => {
  const first = join(process.cwd(), "first.exe");
  const env = {
    codex_bin: join(process.cwd(), "later.exe"),
    Codex_Bin: first,
    codex_bin_args: '["later"]',
    Codex_Bin_Args: '[" first "]',
  };
  assert.deepEqual(codexSpawnInvocation(["exec"], env, "win32"), {
    command: first,
    args: [" first ", "exec"],
  });
  assert.deepEqual(codexSpawnInvocation(["exec"], env, "linux"), {
    command: "codex",
    args: ["exec"],
  });
});

test(
  "automatic Windows Desktop selection keeps mixed-case profile and argument settings",
  {
    skip: process.platform !== "win32",
  },
  (t) => {
    const owner = createTransientReviewOutput("desktop-selection-");
    try {
      const source = join(owner.path, "source");
      const scratch = join(owner.path, "settings");
      const bin = join(owner.path, "OpenAI", "Codex", "bin");
      const empty = join(owner.path, "empty");
      const profile = join(owner.path, "profile with space");
      for (const dir of [source, scratch, bin, empty, profile]) mkdirSync(dir, { recursive: true });
      const desktop = join(bin, "codex.exe");
      copyFileSync(process.execPath, desktop);
      writeFileSync(
        join(scratch, "app-server"),
        "if (!process.env.CODEX_HOME.includes('codex-home-') && process.env.CODEX_HOME !== process.env.FIXTURE_PROFILE) process.exit(9);\n" +
          policyServerFixture,
      );
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !["PATH", "LOCALAPPDATA", "CODEX_BIN", "CODEX_HOME", "CODEX_BIN_ARGS"].includes(
              key.toUpperCase(),
            ),
        ),
      );
      const prefix = "--invalid-desktop-fixture-option";
      t.mock.property(process, "env", {
        ...inherited,
        LocalAppData: owner.path,
        Path: empty,
        Codex_Bin_Args: JSON.stringify([prefix]),
        Codex_Home: relative(source, profile),
        FIXTURE_PROFILE: realpathSync.native(profile),
        CLAWSWEEPER_RUNNER: "codex",
        FIXTURE_POLICY_SOURCE: source,
        FIXTURE_POLICY_NAMES: '["TEAM.md"]',
      });
      const settings = readLocalReviewSettings(source, scratch, "internal");
      assert.deepEqual(settings.fallbacks, ["TEAM.md"]);
      assert.equal(settings.localCodexEnv?.CODEX_BIN, realpathSync.native(desktop));
      assert.equal(
        dirname(settings.localCodexEnv!.CODEX_HOME!),
        join(realpathSync.native(scratch), "codex-profiles"),
      );
      assert.equal(settings.localCodexEnv?.CODEX_BIN_ARGS, "");
      const run = (env: NodeJS.ProcessEnv) =>
        runCodexProcess({
          args: [
            "-e",
            "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
            "--",
            "fixture",
          ],
          cwd: scratch,
          env,
          input: "",
          timeoutMs: 10000,
          tailBytes: 4096,
        });
      for (const env of [process.env, { ...process.env, ...settings.localCodexEnv }]) {
        const result = run(env);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '["fixture"]');
      }
      const explicit = run({ ...process.env, Codex_Bin: desktop });
      assert.notEqual(explicit.status, 0);
      assert.ok(explicit.stderr.includes(prefix));
      process.env.Codex_Bin = relative(source, desktop);
      process.env.Codex_Bin_Args = "[]";
      assert.equal(
        readLocalReviewSettings(source, scratch, "internal").localCodexEnv?.CODEX_BIN,
        realpathSync.native(desktop),
      );
    } finally {
      owner.cleanup();
    }
  },
);

test("Codex settings preserve only the caller's opted-in local authentication", (t) => {
  const owner = createTransientReviewOutput("settings-auth-");
  try {
    const source = join(owner.path, "source");
    mkdirSync(source);
    const launcher = writeNodeCodex(owner.path, "");
    const script = join(owner.path, "fake-codex.mjs");
    writeFileSync(
      script,
      `if (process.env.CODEX_API_KEY !== process.env.FIXTURE_AUTH_EXPECTED) process.exit(70);
if (["GH_TOKEN", "CLAWSWEEPER_PROOF_INSPECTION_TOKEN", "EXACT_REVIEW_FIXTURE"].some(k => process.env[k])) process.exit(71);
` + readFileSync(script, "utf8"),
    );
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: launcher,
      CODEX_BIN_ARGS: "",
      CODEX_HOME: owner.path,
      CODEX_API_KEY: "fixture-only",
      GH_TOKEN: "fixture-only",
      CLAWSWEEPER_PROOF_INSPECTION_TOKEN: "fixture-only",
      FIXTURE_POLICY_NAMES: '["TEAM.md"]',
    });
    delete process.env.FIXTURE_AUTH_EXPECTED;
    delete process.env.EXACT_REVIEW_FIXTURE;
    const read = (auth?: { preserveCodexAuth: boolean }) =>
      readLocalReviewSettings(source, owner.path, "internal", auth);
    assert.deepEqual(read().fallbacks, ["TEAM.md"]);
    process.env.FIXTURE_AUTH_EXPECTED = "fixture-only";
    assert.throws(() => read(), /exited before returning settings/);
    process.env.EXACT_REVIEW_FIXTURE = "fixture-only";
    const settings = read({ preserveCodexAuth: true });
    assert.deepEqual(settings.fallbacks, ["TEAM.md"]);
    assert.ok(!JSON.stringify(settings).includes("fixture-only"));
    assert.equal(settings.localDecisionThread, undefined);
    assert.throws(
      () =>
        readLocalReviewSettings(source, owner.path, "internal", {
          preserveCodexAuth: true,
          decisionTransport: "app-server",
        }),
      /CODEX_API_KEY requires the Codex exec transport/,
    );
    // A wrapper-selected home is checked immediately after initialize. The fixture
    // exits if project settings are queried first.
    process.env.FIXTURE_PROFILE = source;
    process.env.FIXTURE_POLICY_SOURCE = "unexpected";
    assert.throws(() => read({ preserveCodexAuth: true }), /external operator profile/);
  } finally {
    owner.cleanup();
  }
});

test("Codex profile preflight distinguishes hard links, unresolved inputs and checkout paths", async (t) => {
  const owner = createTransientReviewOutput("profile-file-diagnostic-");
  try {
    const source = join(owner.path, "source");
    const operator = join(owner.path, "operator");
    mkdirSync(source);
    mkdirSync(operator);
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: writeNodeCodex(owner.path, ""),
      CODEX_BIN_ARGS: "",
      CODEX_HOME: operator,
      FIXTURE_PROFILE: operator,
    });
    const read = () => readLocalReviewSettings(source, owner.path, "internal");
    const auth = join(operator, "auth.json");
    const target = join(owner.path, "input");
    assert.ok(read().localCodexEnv);
    writeFileSync(auth, "");
    assert.ok(read().localCodexEnv);
    linkSync(auth, target);
    assert.throws(read, /multiple hard links/);
    unlinkSync(auth);
    mkdirSync(auth);
    assert.throws(read, /regular files/);
    await t.test("symbolic links are checked against their targets", (subtest) => {
      const lock = join(operator, "auth.lock");
      try {
        symlinkSync(target, lock, "file");
      } catch (error) {
        if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
          subtest.skip("this Windows account cannot create file symlinks");
          return;
        }
        throw error;
      }
      rmdirSync(auth);
      assert.ok(read().localCodexEnv);
      const alias = join(owner.path, "alias");
      linkSync(target, alias);
      assert.throws(read, /multiple hard links/);
      unlinkSync(alias);
      unlinkSync(target);
      assert.throws(read, /Could not resolve a Codex profile path/);
      unlinkSync(lock);
      const inside = join(source, "input");
      writeFileSync(inside, "");
      symlinkSync(inside, lock, "file");
      assert.throws(read, /external operator profile/);
    });
  } finally {
    owner.cleanup();
  }
});

test("Codex settings failures identify the recovery action without exposing configuration", (t) => {
  const owner = createTransientReviewOutput("policy-diagnostic-");
  try {
    const source = join(owner.path, "source");
    mkdirSync(source);
    const fixture = writeNodeCodex(owner.path, "");
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: join(owner.path, "missing-codex"),
      CODEX_HOME: owner.path,
    });
    const read = () => readLocalReviewSettings(source, owner.path, "internal");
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
          if (id) console.log(JSON.stringify(id === 1 ? {id,result:{codexHome:process.env.CODEX_HOME}} : {id,error:${JSON.stringify(error)}}));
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
    assert.throws(read, /settings discovery timed out \(original initialize\)\. Check/);
  } finally {
    owner.cleanup();
  }
});

test("settings deadlines distinguish staged shutdown from the outer policy worker", (t) => {
  const owner = createTransientReviewOutput("policy-deadline-");
  try {
    const source = join(owner.path, "source");
    const profile = join(owner.path, "profile");
    mkdirSync(source);
    mkdirSync(profile);
    const launcher = writeNodeCodex(owner.path, "");
    t.mock.property(process, "env", {
      ...process.env,
      CLAWSWEEPER_RUNNER: "codex",
      CODEX_BIN: launcher,
      CODEX_BIN_ARGS: "",
      CODEX_HOME: profile,
      FIXTURE_PROFILE: profile,
    });
    const read = () => readLocalReviewSettings(source, owner.path, "internal");
    writeFileSync(
      join(owner.path, "fake-codex.mjs"),
      `${policyServerFixture}
      if (process.env.CODEX_HOME !== process.env.FIXTURE_PROFILE) setInterval(() => {}, 60_000);`,
    );
    assert.throws(read, /settings discovery timed out \(staged close\)\. Check/);

    // Stall only this disposable worker before it can spawn a server. Its parent
    // must report the actual spawnSync deadline even without any worker output.
    const preload = join(owner.path, "wait.mjs");
    writeFileSync(preload, "await new Promise(resolve => setTimeout(resolve, 60_000));");
    process.env.NODE_OPTIONS = "--import=" + pathToFileURL(preload).href;
    assert.throws(read, /settings discovery timed out \(outer worker\)\. Check/);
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
    await runPolicyFixture(t, owner, async (stage) => {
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
        CODEX_BIN: process.env.CLAWSWEEPER_TEST_CODEX_BIN ?? "",
        CODEX_BIN_ARGS: "",
        CLAWSWEEPER_RUNNER: "codex",
      });
      const fallbacks =
        process.platform === "win32"
          ? ["TEAM.md", "Project rules.md"]
          : ["Optional\\rules.md", "TEAM.md", "Project rules.md"];
      // This case runs the pinned stock launcher. Keep the complete settings
      // contract visible, including absence where decision threads are unavailable.
      const stockCapability =
        process.platform === "darwin" || (process.platform === "linux" && process.arch === "x64")
          ? { localDecisionThread: "stock" }
          : {};
      const expectedProject = { fallbacks, model: "project-fixture", ...stockCapability };
      stage("trusted project settings");
      const { localCodexEnv, ...projectSettings } = readLocalReviewSettings(
        source,
        workspace,
        "internal",
      );
      assert.deepEqual(projectSettings, expectedProject);
      if (localCodexEnv?.CODEX_BIN) {
        assert.ok(isAbsolute(localCodexEnv.CODEX_BIN));
        // The remaining protocol checks reuse the executable that served config/read.
        process.env.CODEX_BIN = localCodexEnv.CODEX_BIN;
      }
      const scratch = join(workspace, "settings");
      mkdirSync(scratch);
      const relativeHome = relative(source, home);
      stage("relative profile directory");
      process.env.CODEX_HOME = relativeHome;
      assert.deepEqual(readIsolatedSettings(source, scratch, "internal"), expectedProject);
      assert.equal(process.env.CODEX_HOME, relativeHome);
      stage("missing profile directory");
      process.env.CODEX_HOME = relative(source, join(home, "absent"));
      assert.throws(
        () => readLocalReviewSettings(source, scratch, "internal"),
        /existing profile directory/,
      );
      stage("non-directory profile");
      process.env.CODEX_HOME = relative(source, join(home, "config.toml"));
      assert.throws(
        () => readLocalReviewSettings(source, scratch, "internal"),
        /existing profile directory/,
      );
      stage("explicit model override");
      process.env.CODEX_HOME = home;
      assert.deepEqual(readIsolatedSettings(source, workspace, "explicit-fixture"), {
        fallbacks,
        model: "explicit-fixture",
        ...stockCapability,
      });
      stage("profile settings outside the trusted project");
      const profile = { fallbacks: ["HOME.md"], model: "profile-fixture", ...stockCapability };
      assert.deepEqual(readIsolatedSettings(workspace, root, "internal"), profile);
      // Codex accepts the trusted project's model and strips its provider settings,
      // even when the same provider ID exists in the operator profile.
      stage("trusted provider override");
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
      assert.deepEqual(readIsolatedSettings(source, workspace, "internal"), expectedProject);
      // Inspect the native result directly. A worker returning only the model cannot
      // establish which provider genuine Codex would use when launched from the source.
      stage("native trusted provider config");
      const selected = await readVendorConfig(source, process.env, source);
      assert.equal(selected.model, "project-fixture");
      assert.equal(selected.model_provider, "primary");
      assert.equal(selected.model_providers.secondary.base_url, "http://localhost/secondary");
      const previous = readFileSync(config, "utf8");
      for (const enabled of [undefined, false, true]) {
        stage(`permissions profile (${enabled ?? "default"}), prepare`);
        writeFileSync(
          config,
          [
            'default_permissions="review"',
            'features.network_proxy={enabled=true, mode="limited"}',
            ...(enabled === undefined
              ? []
              : [
                  `features.prefer_mxc=${enabled}`,
                  `features.respect_system_proxy=${enabled}`,
                  `features.system_proxy_fallback=${!enabled}`,
                ]),
            previous,
            "[permissions.review.filesystem]",
            '":root"="read"',
            "[permissions.review.network]",
            "enabled=true",
            "[permissions.review.network.domains]",
            '"fixture.invalid"="allow"',
          ].join("\n"),
        );
        const prepared = readLocalReviewSettings(source, workspace, "internal");
        stage(`permissions profile (${enabled ?? "default"}), original`);
        const original = await readVendorConfig(workspace, process.env);
        stage(`permissions profile (${enabled ?? "default"}), isolated`);
        const isolated = await readVendorConfig(workspace, {
          ...process.env,
          ...prepared.localCodexEnv,
        });
        for (const features of [original.features, isolated.features]) {
          assert.equal(features.prefer_mxc, enabled);
          assert.equal(features.respect_system_proxy, enabled);
          assert.equal(
            features.system_proxy_fallback,
            enabled === undefined ? undefined : !enabled,
          );
        }
        assert.equal(original.default_permissions, "review");
        assert.deepEqual(original.features.network_proxy, { enabled: true, mode: "limited" });
        assert.equal(original.permissions.review.network.domains["fixture.invalid"], "allow");
        assert.equal(isolated.default_permissions, original.default_permissions);
        assert.deepEqual(isolated.features.network_proxy, original.features.network_proxy);
        assert.deepEqual(isolated.permissions.review.network, original.permissions.review.network);
      }
      stage("untrusted project settings");
      writeFileSync(config, previous);
      writeFileSync(
        config,
        readFileSync(config, "utf8").replace('trust_level="trusted"', 'trust_level="untrusted"'),
      );
      assert.deepEqual(readIsolatedSettings(source, workspace, "internal"), profile);
      writeFileSync(
        config,
        'model="profile-fixture"\n[projects.' +
          JSON.stringify(source) +
          ']\ntrust_level="trusted"\n',
      );
      stage("malformed project config");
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
      stage("malformed profile config");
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
    });
  },
);

test("private Codex profiles preserve file-store ownership and reject unsupported policy before inference", () => {
  const owner = createTransientReviewOutput("local-profile-policy-");
  try {
    const source = join(owner.path, "source");
    const operator = join(owner.path, "operator");
    mkdirSync(source);
    mkdirSync(operator);
    for (const store of ["auto", "keyring"]) {
      assert.throws(
        () => executionPolicy({ cli_auth_credentials_store: store }, source),
        /^Error: store$/,
      );
    }
    const configured = {
      model_provider: "test",
      model_providers: { test: { experimental_bearer_token: "private-value" } },
    };
    assert.throws(() => executionPolicy(configured, source), /^Error: route$/);
    for (const value of [false, true, { enabled: true, domains: { "fixture.invalid": "allow" } }]) {
      const permissions = {
        review: { network: { enabled: true, domains: { "fixture.invalid": "allow" } } },
      };
      const policy = executionPolicy(
        {
          features: { network_proxy: value, credential_masking: true },
          default_permissions: "review",
          permissions,
        },
        source,
      );
      assert.deepEqual(policy.features, { network_proxy: value, credential_masking: true });
      assert.deepEqual(policy.permissions, permissions);
      assert.equal(policy.default_permissions, "review");
    }
    assert.equal(executionPolicy({}, source).features, undefined);
    assert.throws(
      () =>
        executionPolicy({ features: { network_proxy: { credentials: { fixture: {} } } } }, source),
      /^Error: policy$/,
    );
    const legacy = { experimental_windows_sandbox: true, elevated_windows_sandbox: true };
    for (const allow_mxc of [false, true]) {
      const policy = executionPolicy({ features: legacy, windows: { allow_mxc } }, source);
      assert.deepEqual(policy.windows, { allow_mxc, sandbox: "elevated" });
    }
    assert.deepEqual(
      executionPolicy({ windows: { sandbox: "elevated", allow_mxc: null } }, source).windows,
      executionPolicy({ features: legacy }, source).windows,
    );
    assert.deepEqual(
      executionPolicy({ features: legacy, windows: { sandbox: "unelevated" } }, source).windows,
      { sandbox: "unelevated" },
    );
    assert.deepEqual(
      executionPolicy({ features: { enable_experimental_windows_sandbox: true } }, source).windows,
      { sandbox: "unelevated" },
    );
    assert.equal(
      executionPolicy({ features: { experimental_windows_sandbox: false } }, source).windows,
      undefined,
    );
    const file = join(source, "catalog.json");
    writeFileSync(file, "{}");
    assert.throws(() => executionPolicy({ model_catalog_json: file }, source), /^Error: location$/);
    if (process.platform !== "win32") {
      const outside = join(operator, "catalog.json");
      writeFileSync(outside, "{}");
      const candidateLink = join(source, "redirect");
      symlinkSync(outside, candidateLink);
      const linked = join(operator, "through-source");
      symlinkSync(candidateLink, linked);
      assert.throws(
        () => executionPolicy({ model_catalog_json: linked }, source),
        /^Error: location$/,
      );
    }
    const rules = join(operator, "rules");
    mkdirSync(rules);
    const policy = executionPolicy({}, source);
    const privateHome = stageLocalProfile(owner.path, source, operator, policy);
    assert.ok(
      readFileSync(join(privateHome, "config.toml"), "utf8").includes(
        'cli_auth_credentials_store = "file"',
      ),
    );
    writeFileSync(join(rules, "local.rules"), "# fixture");
    assert.throws(() => stageLocalProfile(owner.path, source, operator, policy), /^Error: rules$/);
  } finally {
    owner.cleanup();
  }
});
