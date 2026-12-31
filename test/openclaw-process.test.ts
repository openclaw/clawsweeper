import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";

import { reviewNetworkCapability, runAgentProcess } from "../dist/agent-runner.js";
import { parseOpenclawJsonEnvelope, runOpenclawProcess } from "../dist/openclaw-process.js";
import { codexProcessErrorCode } from "../dist/codex-process.js";

const OPENCLAW_PROCESS_WORKER_PATH = fileURLToPath(
  new URL("../dist/openclaw-process-worker.js", import.meta.url),
);

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  // A killed orphan stays a zombie until PID 1 reaps it, and kill(pid, 0) still succeeds
  // for zombies; treat an exited-but-unreaped process as gone.
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  const stat = (state.stdout ?? "").trim();
  return stat.length > 0 && !stat.startsWith("Z");
}

function fakeOpenclaw(root: string): string {
  const binary = join(root, "fake-openclaw.cjs");
  writeFileSync(
    binary,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[2] === "sandbox") {
  fs.writeFileSync(process.env.OPENCLAW_TEST_RECORD + ".cleanup", JSON.stringify({ args: process.argv.slice(2), stateDir: process.env.OPENCLAW_STATE_DIR, count: fs.existsSync(process.env.OPENCLAW_TEST_RECORD + ".cleanup") ? JSON.parse(fs.readFileSync(process.env.OPENCLAW_TEST_RECORD + ".cleanup", "utf8")).count + 1 : 1 }));
  process.exit(process.env.OPENCLAW_TEST_CLEANUP_FAIL === "1" ? 1 : 0);
}
const record = {
  args: process.argv.slice(2),
  stateDir: process.env.OPENCLAW_STATE_DIR,
  configPath: process.env.OPENCLAW_CONFIG_PATH,
  workspaceDir: process.env.OPENCLAW_WORKSPACE_DIR,
  config: JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH, "utf8")),
  prompt: fs.readFileSync(process.argv[process.argv.indexOf("--message-file") + 1], "utf8"),
  env: {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN ?? null,
    COPILOT_GITHUB_DOMAIN: process.env.COPILOT_GITHUB_DOMAIN ?? null,
    CLAWSWEEPER_WEBHOOK_SECRET: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? null,
    CLAWSWEEPER_APP_PRIVATE_KEY: process.env.CLAWSWEEPER_APP_PRIVATE_KEY ?? null,
    KIMI_API_KEY: process.env.KIMI_API_KEY ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    OPENCLAW_GATEWAY_TOKEN: process.env.OPENCLAW_GATEWAY_TOKEN ?? null,
    OPENCLAW_GATEWAY_PASSWORD: process.env.OPENCLAW_GATEWAY_PASSWORD ?? null,
    OPENCLAW_CRON_WEBHOOK_TOKEN: process.env.OPENCLAW_CRON_WEBHOOK_TOKEN ?? null,
    OPENCLAW_LOG_LEVEL: process.env.OPENCLAW_LOG_LEVEL ?? null,
  },
};
fs.writeFileSync(process.env.OPENCLAW_TEST_RECORD, JSON.stringify(record));
let databaseMessages;
if (process.env.OPENCLAW_TEST_READ_PATH) {
  const sessionId = record.args[record.args.indexOf("--session-id") + 1];
  const sessionFile = require("node:path").join(record.stateDir, "agents", "main", "sessions", sessionId + ".jsonl");
  fs.mkdirSync(require("node:path").dirname(sessionFile), { recursive: true });
  const toolCallId = "read-checkout";
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: process.env.OPENCLAW_TEST_READ_PATH } }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId,
        toolName: "read",
        isError: process.env.OPENCLAW_TEST_READ_ERROR === "1",
        content: [{ type: "text", text: "file contents" }],
      },
    },
  ];
  if (process.env.OPENCLAW_TEST_RECEIPT_EXTRA) {
    entries.push(...JSON.parse(process.env.OPENCLAW_TEST_RECEIPT_EXTRA));
  }
  if (process.env.OPENCLAW_TEST_TRANSCRIPT_STORE === "database") {
    // Like current OpenClaw: no session file, only before_message_write hooks
    // of the enabled plugins see each message before it is stored.
    databaseMessages = entries.map((entry) => entry.message);
  } else {
    fs.writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\\n") + "\\n");
  }
}
const finish = () => {
  process.stderr.write(process.env.OPENCLAW_TEST_STDERR || "");
  process.stdout.write(process.env.OPENCLAW_TEST_STDOUT || JSON.stringify({ payloads: [{ text: "done" }], meta: { stopReason: "stop" } }));
};
if (databaseMessages) {
  (async () => {
    const plugins = record.config.plugins ?? {};
    for (const pluginPath of plugins.load?.paths ?? []) {
      const manifest = JSON.parse(fs.readFileSync(path.join(pluginPath, "openclaw.plugin.json"), "utf8"));
      if (plugins.entries?.[manifest.id]?.enabled !== true) continue;
      const handlers = [];
      const plugin = (await import(require("node:url").pathToFileURL(path.join(pluginPath, "index.js")).href)).default;
      plugin.register({ on: (hook, handler) => { if (hook === "before_message_write") handlers.push(handler); } });
      for (const message of databaseMessages) for (const handler of handlers) handler({ message });
    }
    finish();
  })();
} else {
  finish();
}
`,
  );
  chmodSync(binary, 0o755);
  return binary;
}

test("detached local and hosted OpenClaw reviews select their own workspace bootstrap", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-bootstrap-"));
  try {
    const binary = fakeOpenclaw(root);
    const recordPath = join(root, "record.json");
    for (const localReview of [false, true]) {
      const result = runOpenclawProcess({
        label: "review",
        prompt: "Inspect this patch.",
        model: "fixture/model",
        cwd: root,
        timeoutMs: 10_000,
        detached: true,
        localReview,
        env: { ...process.env, CLAWSWEEPER_OPENCLAW_BIN: binary, OPENCLAW_TEST_RECORD: recordPath },
      });
      assert.equal(result.status, 0, result.stderr);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      assert.equal(
        record.config.agents.defaults.contextInjection,
        localReview ? "never" : undefined,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw process emits isolated config and invocation, joins payloads, and cleans state", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      localReview: true,
      label: "Review #42",
      prompt: "Inspect this patch.",
      model: "kimi/kimi-for-coding",
      reasoningEffort: "high",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON: JSON.stringify({
          kimi: {
            baseUrl: "https://api.kimi.com/coding/",
            apiKey: "${KIMI_API_KEY}",
            api: "anthropic-messages",
            models: [{ id: "kimi-for-coding" }],
          },
        }),
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "first" }, { text: "second" }],
          meta: { stopReason: "stop" },
        }),
      },
      timeoutMs: 12_345,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, "first\nsecond");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.workspaceDir, root);
    assert.equal(record.prompt, "Inspect this patch.");
    assert.deepEqual(record.config, {
      agents: {
        defaults: {
          skipBootstrap: true,
          contextInjection: "never",
          sandbox: { mode: "off" },
          timeoutSeconds: 13,
        },
      },
      plugins: { slots: { memory: "none" } },
      tools: {
        profile: "coding",
        fs: { workspaceOnly: true },
        exec: { host: "gateway", mode: "full" },
      },
      models: {
        mode: "merge",
        providers: {
          kimi: {
            baseUrl: "https://api.kimi.com/coding/",
            apiKey: "${KIMI_API_KEY}",
            api: "anthropic-messages",
            // name defaults to the id: OpenClaw config validation requires it.
            models: [{ id: "kimi-for-coding", name: "kimi-for-coding" }],
          },
        },
      },
    });
    assert.deepEqual(record.args.slice(0, 6), [
      "agent",
      "--local",
      "--agent",
      "main",
      "--session-id",
      record.args[5],
    ]);
    assert.match(record.args[5], /^review-42-/);
    assert.equal(record.args[record.args.indexOf("--model") + 1], "kimi/kimi-for-coding");
    assert.equal(record.args[record.args.indexOf("--timeout") + 1], "13");
    assert.equal(record.args[record.args.indexOf("--thinking") + 1], "high");
    assert.equal(record.args.at(-1), "--json");
    assert.equal(existsSync(record.stateDir), false);
    assert.equal(existsSync(record.configPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw checkout inspection requires structured read evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  const checkoutInspection = {
    expectedText: "tracked checkout content",
    expectedPath: "tracked.txt",
  };
  try {
    const result = runOpenclawProcess({
      label: "checkout-inspection",
      sandboxOpenClaw: true,
      prompt: "Read the challenged line.",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_READ_PATH: "tracked.txt",
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "tracked checkout content" }],
          meta: { stopReason: "stop" },
        }),
      },
      timeoutMs: 10_000,
      checkoutInspection,
    });
    assert.equal(result.status, 0, result.error?.message);
    assert.equal(result.stdout, "");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.config.agents.defaults.contextInjection, "never");
    assert.deepEqual(record.config.tools, {
      allow: ["read"],
      fs: { workspaceOnly: false },
      exec: { host: "sandbox", mode: "deny" },
      elevated: { enabled: false },
      sandbox: { tools: { allow: ["read"] } },
    });

    const wrongText = runOpenclawProcess({
      label: "checkout-inspection-wrong-text",
      prompt: "Read the challenged line.",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_READ_PATH: "tracked.txt",
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "different checkout content" }],
          meta: { stopReason: "stop" },
        }),
      },
      timeoutMs: 10_000,
      checkoutInspection,
    });
    assert.equal(wrongText.status, 1);
    assert.match(wrongText.error?.message ?? "", /runner challenge/);

    const wrongReadPath = runOpenclawProcess({
      label: "checkout-inspection-wrong-path",
      prompt: "Read the challenged line.",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_READ_PATH: "different.txt",
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "tracked checkout content" }],
          meta: { stopReason: "stop" },
        }),
      },
      timeoutMs: 10_000,
      checkoutInspection,
    });
    assert.equal(wrongReadPath.status, 1);
    assert.match(wrongReadPath.error?.message ?? "", /exact challenged path/);

    const failedRead = runOpenclawProcess({
      label: "checkout-inspection-failed-read",
      prompt: "Read the challenged line.",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_READ_PATH: "tracked.txt",
        OPENCLAW_TEST_READ_ERROR: "1",
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "tracked checkout content" }],
          meta: { stopReason: "stop" },
        }),
      },
      timeoutMs: 10_000,
      checkoutInspection,
    });
    assert.equal(failedRead.status, 1);
    assert.match(failedRead.error?.message ?? "", /exact challenged path/);

    for (const [label, extraReceipt] of [
      [
        "non-read tool",
        [
          {
            type: "message",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "exec-after-read", name: "exec", arguments: {} }],
            },
          },
          {
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: "exec-after-read",
              toolName: "exec",
              isError: false,
              content: [],
            },
          },
        ],
      ],
      [
        "failed later read",
        [
          {
            type: "message",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "failed-read-after-success",
                  name: "read",
                  arguments: { path: "tracked.txt" },
                },
              ],
            },
          },
          {
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: "failed-read-after-success",
              toolName: "read",
              isError: true,
              content: [],
            },
          },
        ],
      ],
    ] as const) {
      const mixedReceipt = runOpenclawProcess({
        label: `checkout-inspection-${label}`,
        prompt: "Read the challenged line.",
        model: "openai/test",
        cwd: root,
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: binary,
          OPENCLAW_TEST_RECORD: recordPath,
          OPENCLAW_TEST_READ_PATH: "tracked.txt",
          OPENCLAW_TEST_RECEIPT_EXTRA: JSON.stringify(extraReceipt),
          OPENCLAW_TEST_STDOUT: JSON.stringify({
            payloads: [{ text: "tracked checkout content" }],
            meta: { stopReason: "stop" },
          }),
        },
        timeoutMs: 10_000,
        checkoutInspection,
      });
      assert.equal(mixedReceipt.status, 1, label);
      assert.match(mixedReceipt.error?.message ?? "", /exact challenged path/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw checkout inspection reads the receipt plugin when sessions live in the database", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  const inspect = (env: Record<string, string>) =>
    runOpenclawProcess({
      label: "checkout-inspection",
      prompt: "Read the challenged line.",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_TRANSCRIPT_STORE: "database",
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [{ text: "tracked checkout content" }],
          meta: { stopReason: "stop" },
        }),
        ...env,
      },
      timeoutMs: 10_000,
      checkoutInspection: { expectedText: "tracked checkout content", expectedPath: "tracked.txt" },
    });
  try {
    // An absolute path is the shape a model often uses; it must survive as is.
    const absoluteRead = inspect({ OPENCLAW_TEST_READ_PATH: join(root, "tracked.txt") });
    assert.equal(absoluteRead.status, 0, absoluteRead.error?.message);
    assert.equal(absoluteRead.stdout, "");
    assert.equal(existsSync(JSON.parse(readFileSync(recordPath, "utf8")).stateDir), false);

    const relativeRead = inspect({ OPENCLAW_TEST_READ_PATH: "tracked.txt" });
    assert.equal(relativeRead.status, 0, relativeRead.error?.message);

    for (const env of [
      { OPENCLAW_TEST_READ_PATH: "different.txt" },
      { OPENCLAW_TEST_READ_PATH: "tracked.txt", OPENCLAW_TEST_READ_ERROR: "1" },
      {},
    ]) {
      const rejected = inspect(env);
      assert.equal(rejected.status, 1, JSON.stringify(env));
      assert.match(rejected.error?.message ?? "", /exact challenged path/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw exit-zero error envelopes synthesize process failures", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const binary = fakeOpenclaw(root);
  try {
    for (const [name, envelope, expected] of [
      [
        "meta error",
        { payloads: [], meta: { error: { message: "provider unavailable" } } },
        /provider unavailable/,
      ],
      [
        "error payload",
        { payloads: [{ text: "tool failed", isError: true }], meta: {} },
        /tool failed/,
      ],
      [
        "fallback exhaustion",
        { payloads: [], meta: { executionTrace: { exhausted: true } } },
        /fallbacks were exhausted/,
      ],
    ] as const) {
      const result = runOpenclawProcess({
        label: name,
        prompt: "prompt",
        model: "openai/test",
        cwd: root,
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: binary,
          OPENCLAW_TEST_RECORD: join(root, `${name}.json`),
          OPENCLAW_TEST_STDOUT: JSON.stringify(envelope),
        },
        timeoutMs: 10_000,
      });
      assert.equal(result.status, 1);
      assert.match(result.error?.message ?? "", expected);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw timeout stop reasons are exposed as ETIMEDOUT", () => {
  const parsed = parseOpenclawJsonEnvelope(
    JSON.stringify({ payloads: [], meta: { aborted: true, stopReason: "timeout" } }),
  );
  assert.match(parsed.failure?.message ?? "", /timeout/);

  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "timeout",
      prompt: "prompt",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: join(root, "timeout.json"),
        OPENCLAW_TEST_STDOUT: JSON.stringify({
          payloads: [],
          meta: { aborted: true, stopReason: "timeout" },
        }),
      },
      timeoutMs: 10_000,
    });
    assert.equal(result.status, 1);
    assert.equal(codexProcessErrorCode(result.error), "ETIMEDOUT");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw invalid JSON fails closed with a bounded stderr tail", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "invalid-json",
      prompt: "prompt",
      model: "openai/test",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: join(root, "invalid.json"),
        OPENCLAW_TEST_STDOUT: "not-json",
        OPENCLAW_TEST_STDERR: `${"x".repeat(12_000)}stderr-tail-marker`,
      },
      timeoutMs: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.error?.message ?? "", /invalid JSON/);
    assert.match(result.error?.message ?? "", /stderr-tail-marker/);
    assert.ok(Buffer.byteLength(result.error?.message ?? "") < 9 * 1024);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw runner writes the normalized last message", (t) => {
  useFakeScanner(t);
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const binary = fakeOpenclaw(root);
  const outputPath = join(root, "last-message.txt");
  try {
    const result = runAgentProcess({
      label: "managed-output-openclaw",
      scanSource: { kind: "prompt" },
      prompt: "prompt",
      model: "internal",
      reasoningEffort: "medium",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_RUNNER: "openclaw",
        CLAWSWEEPER_OPENCLAW_MODEL: "openai/test",
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: join(root, "managed-output.json"),
      },
      timeoutMs: 10_000,
      codexExtraArgs: ["--output-last-message", outputPath, "--json", "-"],
      outputLastMessageBytes: 4,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(outputPath, "utf8"), "done");

    const oversizedPath = join(root, "oversized-last-message.txt");
    const oversized = runAgentProcess({
      label: "bounded-openclaw",
      scanSource: { kind: "prompt" },
      prompt: "prompt",
      model: "internal",
      reasoningEffort: "medium",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_RUNNER: "openclaw",
        CLAWSWEEPER_OPENCLAW_MODEL: "openai/test",
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: join(root, "bounded.json"),
      },
      timeoutMs: 10_000,
      codexExtraArgs: ["--output-last-message", oversizedPath, "--json", "-"],
      outputLastMessageBytes: 3,
    });
    assert.match(oversized.error?.message ?? "", /exceeded its 3-byte limit/);
    assert.equal(existsSync(oversizedPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw provider config rejects malformed and non-object JSON without echoing it", () => {
  for (const value of ["{secret-api-key", "[]"]) {
    const result = runOpenclawProcess({
      label: "bad-provider-config",
      prompt: "prompt",
      model: "openai/test",
      cwd: process.cwd(),
      env: { CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON: value },
      timeoutMs: 1_000,
    });
    assert.match(result.error?.message ?? "", /CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON/);
    assert.doesNotMatch(result.error?.message ?? "", /secret-api-key/);
  }
});

test("OpenClaw kimi models get built-in provider defaults when none are configured", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "kimi-defaults",
      prompt: "hi",
      model: "kimi/k3",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        CLAWSWEEPER_OPENCLAW_MODEL: "kimi/k3",
        CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON: "",
        OPENCLAW_TEST_RECORD: recordPath,
      },
      timeoutMs: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(record.config.models, {
      mode: "merge",
      providers: {
        kimi: {
          baseUrl: "https://api.kimi.com/coding/",
          apiKey: "${KIMI_API_KEY}",
          api: "anthropic-messages",
          models: [
            { id: "kimi-for-coding", name: "Kimi Code", contextWindow: 262144, maxTokens: 65536 },
            { id: "k3", name: "Kimi K3", contextWindow: 1048576, maxTokens: 131072 },
          ],
        },
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw non-kimi models get no built-in provider block", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "no-defaults",
      prompt: "hi",
      model: "openai/gpt-5.6-sol",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        CLAWSWEEPER_OPENCLAW_MODEL: "openai/gpt-5.6-sol",
        OPENCLAW_TEST_RECORD: recordPath,
      },
      timeoutMs: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.config.models, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw subprocess env strips workflow credentials and keeps provider keys", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const env = {
      ...process.env,
      CLAWSWEEPER_OPENCLAW_BIN: binary,
      OPENCLAW_TEST_RECORD: recordPath,
      GITHUB_TOKEN: "workflow-github",
      GH_TOKEN: "workflow-gh",
      CLAWSWEEPER_WEBHOOK_SECRET: "workflow-webhook",
      CLAWSWEEPER_APP_PRIVATE_KEY: "workflow-app",
      KIMI_API_KEY: "provider-kimi",
      OPENCLAW_GATEWAY_TOKEN: "gateway-token",
      OPENCLAW_GATEWAY_PASSWORD: "gateway-password",
      OPENCLAW_CRON_WEBHOOK_TOKEN: "cron-webhook",
      OPENCLAW_LOG_LEVEL: "debug",
    };
    const capability = reviewNetworkCapability("clawsweeper-review", {
      ...env,
      CLAWSWEEPER_RUNNER: "openclaw",
    });
    const result = runOpenclawProcess({
      localReview: true,
      label: "env-allowlist",
      prompt: JSON.stringify(capability),
      model: "kimi/k3",
      cwd: root,
      env,
      timeoutMs: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.env.GITHUB_TOKEN, null);
    assert.equal(record.env.GH_TOKEN, null);
    assert.equal(capability.hasGitHubToken, Boolean(record.env.GH_TOKEN));
    assert.deepEqual(JSON.parse(record.prompt), capability);
    assert.equal(record.env.CLAWSWEEPER_WEBHOOK_SECRET, null);
    assert.equal(record.env.CLAWSWEEPER_APP_PRIVATE_KEY, null);
    assert.equal(record.env.KIMI_API_KEY, "provider-kimi");
    assert.equal(record.env.OPENCLAW_GATEWAY_TOKEN, null);
    assert.equal(record.env.OPENCLAW_GATEWAY_PASSWORD, null);
    assert.equal(record.env.OPENCLAW_CRON_WEBHOOK_TOKEN, null);
    assert.equal(record.env.OPENCLAW_LOG_LEVEL, "debug");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw binds only dedicated Copilot credentials to Copilot runs", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const binary = fakeOpenclaw(root);
  try {
    for (const model of ["github-copilot/gpt-5.6-sol", "openai/test"]) {
      for (const token of ["copilot-provider-token", undefined]) {
        const recordPath = join(root, "record.json");
        const result = runOpenclawProcess({
          label: "copilot-credentials",
          prompt: "hi",
          model,
          cwd: root,
          env: {
            ...process.env,
            CLAWSWEEPER_OPENCLAW_BIN: binary,
            OPENCLAW_TEST_RECORD: recordPath,
            OPENCLAW_STATE_DIR: root,
            GH_TOKEN: "workflow-gh",
            GITHUB_TOKEN: "workflow-github",
            COPILOT_GITHUB_TOKEN: token,
            COPILOT_GITHUB_DOMAIN: "example.ghe.com",
          },
          timeoutMs: 10_000,
        });
        assert.equal(result.status, 0, result.stderr);
        const record = JSON.parse(readFileSync(recordPath, "utf8"));
        const copilot = model.startsWith("github-copilot/");
        assert.equal(record.env.COPILOT_GITHUB_TOKEN, copilot ? (token ?? null) : null);
        assert.equal(record.env.COPILOT_GITHUB_DOMAIN, copilot ? "example.ghe.com" : null);
        assert.equal(record.env.GH_TOKEN, null);
        assert.equal(record.env.GITHUB_TOKEN, null);
        assert.doesNotMatch(JSON.stringify(record.config), /copilot-provider-token|workflow-gh/);
        assert.equal(existsSync(record.stateDir), false);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw cerebras models get built-in provider defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "cerebras-defaults",
      prompt: "hi",
      model: "cerebras/zai-glm-4.7",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        CLAWSWEEPER_OPENCLAW_MODEL: "cerebras/zai-glm-4.7",
        OPENCLAW_TEST_RECORD: recordPath,
      },
      timeoutMs: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(record.config.models, {
      mode: "merge",
      providers: {
        cerebras: {
          baseUrl: "https://api.cerebras.ai/v1",
          apiKey: "${CEREBRAS_API_KEY}",
          api: "openai-completions",
          models: [
            { id: "zai-glm-4.7", name: "Z.ai GLM 4.7", contextWindow: 128000, maxTokens: 8192 },
          ],
        },
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw zai models get built-in Coding Plan endpoint defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
  const recordPath = join(root, "record.json");
  const binary = fakeOpenclaw(root);
  try {
    const result = runOpenclawProcess({
      label: "zai-defaults",
      prompt: "hi",
      model: "zai/glm-5.2",
      cwd: root,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        CLAWSWEEPER_OPENCLAW_MODEL: "zai/glm-5.2",
        OPENCLAW_TEST_RECORD: recordPath,
      },
      timeoutMs: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(record.config.models, {
      mode: "merge",
      providers: {
        zai: {
          baseUrl: "https://api.z.ai/api/coding/paas/v4",
          apiKey: "${ZAI_API_KEY}",
          api: "openai-completions",
          models: [{ id: "glm-5.2", name: "GLM-5.2", contextWindow: 1000000, maxTokens: 131072 }],
        },
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const repeated of [false, true]) {
  test(
    `OpenClaw worker kills a child that ignores SIGTERM when the worker itself is terminated${repeated ? " repeatedly" : ""}`,
    { skip: process.platform === "win32" ? "uses POSIX signals" : false },
    async () => {
      const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
      const pidPath = join(root, "openclaw.pid");
      const binary = join(root, "hanging-openclaw.cjs");
      writeFileSync(
        binary,
        `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const readyPath = process.env.OPENCLAW_TEST_PID_PATH + ".ready";
const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.OPENCLAW_TEST_READY_PATH, '1'); setInterval(() => {}, 1000)"],
  { stdio: "ignore", env: { ...process.env, OPENCLAW_TEST_READY_PATH: readyPath } },
);
process.on("SIGTERM", () => {});
const announce = () => {
  if (!fs.existsSync(readyPath)) return setTimeout(announce, 10);
  fs.writeFileSync(
    process.env.OPENCLAW_TEST_PID_PATH + ".tmp",
    JSON.stringify({ child: process.pid, grandchild: grandchild.pid }),
  );
  fs.renameSync(process.env.OPENCLAW_TEST_PID_PATH + ".tmp", process.env.OPENCLAW_TEST_PID_PATH);
};
announce();
setInterval(() => {}, 1000);
`,
      );
      chmodSync(binary, 0o755);
      const optionsPath = join(root, "worker-options.json");
      const resultPath = join(root, "result.json");
      writeFileSync(
        optionsPath,
        JSON.stringify({
          args: [],
          command: binary,
          timeoutMs: 60_000,
          resultPath,
          stdoutPath: join(root, "stdout.log"),
          stderrPath: join(root, "stderr.log"),
          tailBytes: 4096,
          maxOutputFileBytes: 65_536,
        }),
      );
      const worker = spawn(process.execPath, [OPENCLAW_PROCESS_WORKER_PATH, optionsPath], {
        cwd: root,
        env: { ...process.env, OPENCLAW_TEST_PID_PATH: pidPath },
        stdio: "ignore",
      });
      const workerExit = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => worker.once("exit", (code, signal) => resolve({ code, signal })));
      let pids: { child: number; grandchild: number } | undefined;
      try {
        const deadline = Date.now() + 10_000;
        while (!existsSync(pidPath)) {
          if (Date.now() > deadline) throw new Error("hanging OpenClaw child never started");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        pids = JSON.parse(readFileSync(pidPath, "utf8")) as {
          child: number;
          grandchild: number;
        };
        worker.kill("SIGTERM");
        if (repeated) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          assert.equal(worker.kill("SIGTERM"), true, "worker must survive until escalation");
        }
        const exit = await workerExit;
        const reapDeadline = Date.now() + 3_000;
        while (Date.now() < reapDeadline && [pids.child, pids.grandchild].some(processAlive)) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        for (const pid of [pids.child, pids.grandchild]) {
          assert.equal(processAlive(pid), false, `pid ${pid} survived worker termination`);
        }
        assert.equal(exit.code, 0, JSON.stringify(exit));
        const result = JSON.parse(readFileSync(resultPath, "utf8")) as { signal: string | null };
        assert.equal(result.signal, "SIGKILL");
      } finally {
        for (const pid of [pids?.child, pids?.grandchild]) {
          if (pid) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
        }
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
}

test(
  "OpenClaw worker kills a signal-ignoring grandchild after the direct child exits on SIGTERM",
  { skip: process.platform === "win32" ? "uses POSIX signals" : false },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-test-"));
    const pidPath = join(root, "openclaw.pid");
    const binary = join(root, "exiting-openclaw.cjs");
    writeFileSync(
      binary,
      `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const readyPath = process.env.OPENCLAW_TEST_PID_PATH + ".ready";
const grandchild = spawn(
  process.execPath,
  ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.OPENCLAW_TEST_READY_PATH, '1'); setInterval(() => {}, 1000)"],
  { stdio: "ignore", env: { ...process.env, OPENCLAW_TEST_READY_PATH: readyPath } },
);
const announce = () => {
  if (!fs.existsSync(readyPath)) return setTimeout(announce, 10);
  fs.writeFileSync(
    process.env.OPENCLAW_TEST_PID_PATH + ".tmp",
    JSON.stringify({ child: process.pid, grandchild: grandchild.pid }),
  );
  fs.renameSync(process.env.OPENCLAW_TEST_PID_PATH + ".tmp", process.env.OPENCLAW_TEST_PID_PATH);
};
announce();
setInterval(() => {}, 1000);
`,
    );
    chmodSync(binary, 0o755);
    const optionsPath = join(root, "worker-options.json");
    const resultPath = join(root, "result.json");
    writeFileSync(
      optionsPath,
      JSON.stringify({
        args: [],
        command: binary,
        timeoutMs: 60_000,
        resultPath,
        stdoutPath: join(root, "stdout.log"),
        stderrPath: join(root, "stderr.log"),
        tailBytes: 4096,
        maxOutputFileBytes: 65_536,
      }),
    );
    const worker = spawn(process.execPath, [OPENCLAW_PROCESS_WORKER_PATH, optionsPath], {
      cwd: root,
      env: { ...process.env, OPENCLAW_TEST_PID_PATH: pidPath },
      stdio: "ignore",
    });
    const workerExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => worker.once("exit", (code, signal) => resolve({ code, signal })),
    );
    let pids: { child: number; grandchild: number } | undefined;
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidPath)) {
        if (Date.now() > deadline) throw new Error("exiting OpenClaw child never started");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      pids = JSON.parse(readFileSync(pidPath, "utf8")) as { child: number; grandchild: number };
      worker.kill("SIGTERM");
      const exit = await workerExit;
      const reapDeadline = Date.now() + 3_000;
      while (Date.now() < reapDeadline && processAlive(pids.grandchild)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(processAlive(pids.child), false, `child ${pids.child} survived`);
      assert.equal(
        processAlive(pids.grandchild),
        false,
        `grandchild ${pids.grandchild} survived after the direct child exited`,
      );
      assert.equal(exit.code, 0, JSON.stringify(exit));
      const result = JSON.parse(readFileSync(resultPath, "utf8")) as { signal: string | null };
      assert.equal(result.signal, "SIGTERM");
    } finally {
      for (const pid of [pids?.child, pids?.grandchild]) {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("Copilot tools require a no-network Docker sandbox and isolated production teardown", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-copilot-sandbox-test-"));
  try {
    const recordPath = join(root, "record.json");
    const result = runOpenclawProcess({
      label: "sandbox",
      prompt: "Review\n\n## Output schema\n{}",
      model: "github-copilot/gpt-5.6-sol",
      cwd: root,
      timeoutMs: 10000,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: fakeOpenclaw(root),
        OPENCLAW_TEST_RECORD: recordPath,
        COPILOT_GITHUB_TOKEN: "host-only",
        CLAWSWEEPER_PROOF_SCRATCH_DIR: join(root, "proof"),
      },
    });
    assert.equal(result.status, 0, result.error?.message);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.match(record.prompt, /leave exec workdir unset/);
    assert.doesNotMatch(record.prompt, /use \/review as the exec working directory/);
    assert.ok(
      record.prompt.endsWith(
        "Return only the requested JSON object with no Markdown or surrounding commentary.",
      ),
    );
    const sandbox = record.config.agents.defaults.sandbox;
    assert.equal(sandbox.mode, "all");
    assert.equal(sandbox.backend, "docker");
    assert.equal(sandbox.scope, "session");
    assert.equal(sandbox.workspaceAccess, "none");
    assert.equal(sandbox.docker.network, "none");
    assert.equal(sandbox.docker.readOnlyRoot, true);
    assert.deepEqual(sandbox.docker.capDrop, ["ALL"]);
    assert.deepEqual(sandbox.docker.env, {});
    assert.deepEqual(sandbox.docker.binds, [`${root}:/review:ro`]);
    assert.deepEqual(record.config.tools.allow, [
      "read",
      "exec",
      "process",
      "write",
      "edit",
      "apply_patch",
    ]);
    assert.equal(record.config.tools.exec.host, "sandbox");
    assert.equal(record.config.tools.elevated.enabled, false);
    assert.equal(record.env.COPILOT_GITHUB_TOKEN, "host-only");
    const cleanup = JSON.parse(readFileSync(recordPath + ".cleanup", "utf8"));
    assert.deepEqual(cleanup.args, ["sandbox", "recreate", "--all", "--force"]);
    assert.equal(cleanup.stateDir, record.stateDir);
    assert.equal(cleanup.count, 1);
    assert.equal(existsSync(record.stateDir), false);
    assert.equal(sandbox.workspaceRoot, join(root, "proof"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Copilot inspection accepts only the exact mapped checkout read and fails cleanup closed", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-copilot-receipt-test-"));
  try {
    const binary = fakeOpenclaw(root);
    const recordPath = join(root, "record.json");
    for (const path of ["/review/tracked.txt", "/review/other.txt"]) {
      const result = runOpenclawProcess({
        label: "inspection",
        prompt: "Inspect",
        model: "github-copilot/gpt-5.6-sol",
        cwd: root,
        timeoutMs: 10000,
        checkoutInspection: { expectedText: "challenge", expectedPath: "tracked.txt" },
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: binary,
          OPENCLAW_TEST_RECORD: recordPath,
          OPENCLAW_TEST_READ_PATH: path,
          OPENCLAW_TEST_STDOUT: JSON.stringify({ payloads: [{ text: "challenge" }] }),
        },
      });
      assert.equal(result.status, path === "/review/tracked.txt" ? 0 : 1, result.error?.message);
      const config = JSON.parse(readFileSync(recordPath, "utf8")).config;
      assert.deepEqual(config.tools.allow, ["read"]);
      assert.equal(config.tools.exec.mode, "deny");
    }
    const result = runOpenclawProcess({
      label: "cleanup-fail",
      prompt: "Review",
      model: "github-copilot/gpt-5.6-sol",
      cwd: root,
      timeoutMs: 10000,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: binary,
        OPENCLAW_TEST_RECORD: recordPath,
        OPENCLAW_TEST_CLEANUP_FAIL: "1",
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.error?.message ?? "", /cleanup failed/);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    try {
      assert.equal(existsSync(record.stateDir), true);
      assert.equal(existsSync(join(record.stateDir, "prompt.md")), false);
      assert.equal(existsSync(join(record.stateDir, "openclaw.json")), false);
    } finally {
      rmSync(record.stateDir, { recursive: true, force: true });
      rmSync(record.config.agents.defaults.sandbox.workspaceRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminated OpenClaw worker invokes production sandbox teardown before exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-sandbox-cancel-test-"));
  try {
    const binary = join(root, "cli.cjs"),
      ready = join(root, "ready"),
      cleanup = join(root, "cleanup");
    writeFileSync(
      binary,
      `#!/usr/bin/env node\nconst fs=require('node:fs');if(process.argv[2]==='sandbox'){fs.writeFileSync(${JSON.stringify(cleanup)},JSON.stringify(process.argv.slice(2)));process.exit(0);}fs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);`,
      { mode: 0o700 },
    );
    const options = join(root, "options.json");
    writeFileSync(
      options,
      JSON.stringify({
        command: binary,
        args: ["agent"],
        cleanupSandbox: true,
        timeoutMs: 20000,
        resultPath: join(root, "result.json"),
        stdoutPath: join(root, "out"),
        stderrPath: join(root, "err"),
        tailBytes: 4096,
        maxOutputFileBytes: 8192,
      }),
    );
    const child = spawn(process.execPath, [OPENCLAW_PROCESS_WORKER_PATH, options], {
      stdio: "ignore",
    });
    const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
    for (let i = 0; i < 200 && !existsSync(ready); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(existsSync(ready), true);
    child.kill("SIGTERM");
    assert.equal(await exit, 0);
    assert.deepEqual(JSON.parse(readFileSync(cleanup, "utf8")), [
      "sandbox",
      "recreate",
      "--all",
      "--force",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hosted mixed reviewers isolate tools and forward only the selected route credential", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-mixed-route-"));
  try {
    const binary = fakeOpenclaw(root);
    const recordPath = join(root, "record.json");
    for (const model of ["github-copilot/gpt-5.6-sol", "openai/test", "kimi/k3"]) {
      const result = runOpenclawProcess({
        label: "mixed-route",
        sandboxOpenClaw: true,
        prompt: "Review untrusted input",
        model,
        cwd: root,
        timeoutMs: 10000,
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: binary,
          OPENCLAW_TEST_RECORD: recordPath,
          COPILOT_GITHUB_TOKEN: "synthetic-copilot",
          KIMI_API_KEY: "synthetic-kimi",
          CLAWSWEEPER_OPENCLAW_OPENAI_KEY: "synthetic-openai",
          OPENAI_API_KEY: "synthetic-openai",
          GH_TOKEN: "synthetic-workflow",
        },
      });
      assert.equal(result.status, 0, result.error?.message);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      assert.equal(
        record.env.COPILOT_GITHUB_TOKEN,
        model.startsWith("github-copilot/") ? "synthetic-copilot" : null,
      );
      assert.equal(
        record.env.OPENAI_API_KEY,
        model.startsWith("openai/") ? "synthetic-openai" : null,
      );
      assert.equal(record.env.KIMI_API_KEY, model.startsWith("kimi/") ? "synthetic-kimi" : null);
      assert.equal(record.env.GH_TOKEN, null);
      const sandbox = record.config.agents.defaults.sandbox;
      assert.equal(sandbox.mode, "all");
      assert.equal(sandbox.docker.network, "none");
      assert.deepEqual(sandbox.docker.env, {});
      assert.deepEqual(sandbox.docker.binds, [`${root}:/review:ro`]);
      assert.equal(record.config.tools.exec.host, "sandbox");
      assert.equal(record.config.tools.elevated.enabled, false);
      assert.doesNotMatch(JSON.stringify(record.config), /synthetic-/);
      assert.equal(existsSync(record.stateDir), false);
      assert.equal(existsSync(sandbox.workspaceRoot), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Windows batch launcher supports both worker and fallback sandbox cleanup",
  { skip: process.platform !== "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "clawsweeper launcher space-"));
    try {
      const script = fakeOpenclaw(root);
      const launcher = join(root, "openclaw.cmd");
      writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
      const recordPath = join(root, "record.json");
      const result = runOpenclawProcess({
        label: "windows-cleanup",
        prompt: "Review",
        model: "github-copilot/test",
        cwd: root,
        timeoutMs: 10000,
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: launcher,
          OPENCLAW_TEST_RECORD: recordPath,
        },
      });
      assert.equal(result.status, 0, result.error?.message);
      assert.deepEqual(JSON.parse(readFileSync(recordPath + ".cleanup", "utf8")).args, [
        "sandbox",
        "recreate",
        "--all",
        "--force",
      ]);
      assert.equal(existsSync(JSON.parse(readFileSync(recordPath, "utf8")).stateDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("configured routes retain only their own provider block and API key reference", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-configured-route-"));
  try {
    const recordPath = join(root, "record.json");
    for (const direct of ["synthetic-custom", undefined]) {
      const result = runOpenclawProcess({
        label: "custom-route",
        prompt: "Review",
        model: "custom/test",
        cwd: root,
        timeoutMs: 10000,
        env: {
          ...process.env,
          CLAWSWEEPER_OPENCLAW_BIN: fakeOpenclaw(root),
          OPENCLAW_TEST_RECORD: recordPath,
          OPENAI_API_KEY: direct,
          CLAWSWEEPER_OPENCLAW_OPENAI_KEY: "synthetic-custom",
          KIMI_API_KEY: "synthetic-unrelated",
          CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON: JSON.stringify({
            custom: {
              apiKey: "${OPENAI_API_KEY}",
              baseUrl: "https://example.invalid",
              models: [{ id: "test" }],
            },
            kimi: {
              apiKey: "${KIMI_API_KEY}",
              baseUrl: "https://example.invalid",
              models: [{ id: "k3" }],
            },
          }),
        },
      });
      assert.equal(result.status, 0, result.error?.message);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      assert.deepEqual(Object.keys(record.config.models.providers), ["custom"]);
      assert.equal(record.env.OPENAI_API_KEY, "synthetic-custom");
      assert.equal(record.env.KIMI_API_KEY, null);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hosted runner mounts prepared proof read-only separately from writable scratch", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-proof-binding-"));
  try {
    const recordPath = join(root, "record.json");
    const input = join(root, "prepared-input");
    const scratch = join(root, "writable-scratch");
    const result = runOpenclawProcess({
      label: "prepared-proof",
      sandboxOpenClaw: true,
      prompt: "Inspect /proof/manifest.json",
      model: "openai/test",
      cwd: root,
      timeoutMs: 10000,
      env: {
        ...process.env,
        CLAWSWEEPER_OPENCLAW_BIN: fakeOpenclaw(root),
        OPENCLAW_TEST_RECORD: recordPath,
        CLAWSWEEPER_PROOF_INPUT_DIR: input,
        CLAWSWEEPER_PROOF_SCRATCH_DIR: scratch,
      },
    });
    assert.equal(result.status, 0, result.error?.message);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(record.config.agents.defaults.sandbox.docker.binds, [
      `${root}:/review:ro`,
      `${input}:/proof:ro`,
    ]);
    assert.equal(record.config.agents.defaults.sandbox.workspaceRoot, scratch);
    assert.match(record.prompt, /read-only at \/proof/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
