import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { TRUFFLEHOG_VERSION } from "../dist/review-tool-bootstrap.js";

import {
  codexFailureDecisionForTest,
  codexFailureLogKindForTest,
  redactInternalCodexModel,
  runCodexForTest,
} from "../dist/clawsweeper.js";
import { closeDecision, item, tmpPrefix } from "./helpers.ts";
import { writeFakeScanner } from "./agent-input-scan-helpers.ts";

const trackedCheckoutContent = "tracked checkout content\n";
const trackedCheckoutFingerprint = "8b9382c9009cdc46cb69d59eb0078522d45023b2";
const reviewResultBytes = 4 * 1024 * 1024;
const fakeCodexSandboxPass = `if (process.argv[2] === "sandbox") {
  process.stdout.write(${JSON.stringify(trackedCheckoutFingerprint)} + "\\n");
  process.exit(0);
}
// Like the real CLI, consume the prompt before a review result or early exit.
require("node:fs").readFileSync(0, "utf8");`;
const fakeManagedDecision = `process.stdout.write(process.env.CODEX_DECISION_JSON + "\\n");`;

function runBoundedCodexForTest(
  options: Omit<Parameters<typeof runCodexForTest>[0], "resultFileBytes"> & {
    resultFileBytes?: number;
  },
) {
  return runCodexForTest({
    ...options,
    resultFileBytes: options.resultFileBytes ?? reviewResultBytes,
  });
}

function reportedReviewFailure(error: Error) {
  const failure = error as Error & {
    status: number | null;
    stdout: string;
    stderr: string;
    errorCode: string | null;
    signal: NodeJS.Signals | null;
    diagnostic: string;
    retryHint?: string;
  };
  assert.equal(failure.name, "CodexReviewError");
  return codexFailureDecisionForTest(
    failure.status,
    failure.message,
    failure.stdout,
    failure.stderr,
    failure,
  );
}

function initTrackedRepo(dir: string, trackedPath = "tracked.txt"): void {
  writeFileSync(join(dirname(dir), "package.json"), JSON.stringify({ type: "commonjs" }));
  writeFakeScanner(join(dirname(dir), "bin"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, trackedPath), trackedCheckoutContent);
  execFileSync("git", ["add", trackedPath], { cwd: dir, stdio: "ignore" });
  execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: dir, stdio: "ignore" },
  );
}

for (const scanner of ["missing", "error", "finding", "unexpected-output"]) {
  test(`review scan ${scanner} refuses before any provider call and retires stale artifacts`, () => {
    const root = mkdtempSync(tmpPrefix);
    const openclawDir = join(root, "target");
    const workDir = join(root, "work");
    const binDir = join(root, "bin");
    const calls = join(root, "calls");
    for (const dir of [openclawDir, workDir, binDir]) mkdirSync(dir);
    initTrackedRepo(openclawDir);
    const outputPath = join(workDir, "42.json");
    const promptPath = join(workDir, "42.prompt.md");
    writeFileSync(outputPath, JSON.stringify(closeDecision()));
    writeFileSync(promptPath, "stale-unscanned-prompt");
    writeFileSync(
      join(binDir, "codex"),
      `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, 'called\\n');
${fakeCodexSandboxPass}
if (process.argv.includes("--output-last-message")) process.exit(2);
${fakeManagedDecision}
`,
      { mode: 0o755 },
    );
    // A broken executable also proves lookup cannot fall through to a host installation.
    writeFileSync(
      join(binDir, "trufflehog"),
      scanner === "missing"
        ? "#!/missing/scanner\n"
        : `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('trufflehog ${TRUFFLEHOG_VERSION}'); process.exit(0); }\nprocess.stdout.write(${JSON.stringify(scanner === "error" ? "" : '{"Raw":"fixture-sensitive-value"}')} ); process.stderr.write('fixture-sensitive-value'); process.exit(${scanner === "error" ? 2 : scanner === "finding" ? 183 : 0});\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
    try {
      assert.throws(
        () =>
          runBoundedCodexForTest({
            item: item({ number: 42 }),
            context: { issue: {}, comments: [], timeline: [] },
            git: { mainSha: "abc123", latestRelease: null },
            model: "model-test",
            openclawDir,
            reasoningEffort: "high",
            sandboxMode: "read-only",
            serviceTier: "",
            timeoutMs: 10_000,
            workDir,
            prompt: "Return a review decision.\nfixture-sensitive-value\nsecond line",
            extraCodexConfig: [
              'web_search="disabled"',
              'features.code_mode.direct_only_tool_namespaces=["functions"]',
            ],
          }),
        (error: Error) => {
          assert.match(error.message, /Agent input scan refused/);
          assert.doesNotMatch(error.message, /fixture-sensitive-value/);
          return true;
        },
      );
      assert.equal(existsSync(calls), false);
      assert.equal(existsSync(outputPath), false);
      assert.equal(existsSync(promptPath), false, "refused prompt must not survive admission");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("Codex decision schema avoids unsupported strict-output keywords recursively", () => {
  const schema = JSON.parse(
    readFileSync(join(process.cwd(), "schema", "clawsweeper-decision.schema.json"), "utf8"),
  ) as unknown;
  const forbidden = new Set(["oneOf", "allOf", "if", "then", "uniqueItems"]);
  const found: string[] = [];

  const visit = (value: unknown, path: string): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${path}.${key}`;
      if (forbidden.has(key)) found.push(childPath);
      visit(child, childPath);
    }
  };

  visit(schema, "$");
  assert.deepEqual(found, []);
});

test("Codex failure logs distinguish provider throttling from content output failures", () => {
  assert.equal(
    codexFailureLogKindForTest(1, "Codex failed", "", "", {
      diagnostic: "Rate limit reached for model-test on tokens per min (TPM).",
    }),
    "provider_throttle",
  );
  assert.equal(
    codexFailureLogKindForTest(
      1,
      "Codex review failed for #42: Codex final output did not end with its newline frame.\nERROR: Selected model is at capacity. Please try a different model.",
    ),
    "provider_throttle",
  );
  assert.equal(codexFailureLogKindForTest(1, "Codex wrote invalid JSON"), "content_or_output");
  assert.equal(codexFailureLogKindForTest(null, "Codex review timed out."), "timeout");
  // Captured model output is evidence only. It does not change the log kind.
  assert.equal(
    codexFailureLogKindForTest(
      1,
      "Codex failed",
      "Codex review failed: invalid structured output.",
      "retryable codex transport failure (capacity)",
    ),
    "codex_execution",
  );
});

test("runCodex preserves native counts in the synchronous handoff and in-process observation", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexHome = join(root, "codex-home");
  const sessions = join(codexHome, "sessions", "2026", "10", "13");
  mkdirSync(sessions, { recursive: true });
  const usage = {
    input_tokens: 100,
    cached_input_tokens: 20,
    cache_write_input_tokens: 30,
    output_tokens: 10,
    reasoning_output_tokens: 5,
  };
  const rollout =
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: usage },
      },
    }) + "\n";
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
${fakeCodexSandboxPass}
require("node:fs").writeFileSync(${JSON.stringify(join(root, "codex-home", "sessions", "2026", "10", "13", "rollout-test-11111111-2222-4333-8444-555555555555.jsonl"))}, ${JSON.stringify(rollout)});
process.stderr.write("OpenAI Codex v0.0.0\\n--------\\nsession id: 11111111-2222-4333-8444-555555555555\\n--------\\nuser\\n");
${fakeManagedDecision}
process.stderr.write("wrote structured output before shutdown failure\\n");
process.exit(1);
`,
  );
  chmodSync(codexPath, 0o755);
  const originalPath = process.env.PATH;
  const originalDecision = process.env.CODEX_DECISION_JSON;
  const telemetryEnv = {
    CODEX_HOME: codexHome,
    CLAWSWEEPER_REVIEW_USAGE_PATH: join(root, "review-usage.jsonl"),
    GITHUB_RUN_ID: "123",
  };
  const originalTelemetryEnv = Object.fromEntries(
    Object.keys(telemetryEnv).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, telemetryEnv);
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_DECISION_JSON = JSON.stringify(
    closeDecision({
      decision: "keep_open",
      closeReason: "none",
      confidence: "medium",
      summary: "Keep open for maintainer follow-up.",
      bestSolution: "Review the routing invariant.",
      closeComment: "",
      workReason: "Maintainer review is required.",
    }),
  );
  let observedUsage: unknown;
  try {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83393 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "model-test",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode: "read-only",
      serviceTier: "",
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
      resultFileBytes: Buffer.byteLength(process.env.CODEX_DECISION_JSON!),
      onUsage: (observed) => {
        observedUsage = observed;
      },
    });

    const lines = readFileSync(telemetryEnv.CLAWSWEEPER_REVIEW_USAGE_PATH, "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 1);
    const record: Record<string, unknown> = JSON.parse(lines[0]!);
    assert.equal(record.outcome, "failed");
    assert.deepEqual(record.usage, usage);
    assert.deepEqual(observedUsage, record.usage);
    assert.ok(!("model" in record));
    assert.equal(decision.decision, "keep_open");
    assert.equal(decision.summary, "Keep open for maintainer follow-up.");
    assert.equal(decision.localCheckoutAccess, "verified");
    const promptPath = join(workDir, "83393.prompt.md");
    assert.equal(readFileSync(promptPath, "utf8"), "Return a review decision.");
    assert.equal(statSync(promptPath).mode & 0o777, 0o600);
  } finally {
    for (const [key, value] of Object.entries(originalTelemetryEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalDecision === undefined) delete process.env.CODEX_DECISION_JSON;
    else process.env.CODEX_DECISION_JSON = originalDecision;
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex forwards direct-tool configuration only when explicitly supplied", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "target");
  const workDir = join(root, "work");
  const binDir = join(root, "bin");
  const argsPath = join(root, "codex-args");
  mkdirSync(openclawDir);
  mkdirSync(binDir);
  initTrackedRepo(openclawDir);
  writeFileSync(
    join(binDir, "codex"),
    `#!${process.execPath}
${fakeCodexSandboxPass}
require("node:fs").writeFileSync(process.env.CODEX_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
${fakeManagedDecision}
`,
    { mode: 0o755 },
  );
  const previous = {
    PATH: process.env.PATH,
    CODEX_ARGS_PATH: process.env.CODEX_ARGS_PATH,
    CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_ARGS_PATH = argsPath;
  process.env.CODEX_DECISION_JSON = JSON.stringify(closeDecision({ decision: "keep_open" }));
  const directConfig = 'features.code_mode.direct_only_tool_namespaces=["functions"]';
  try {
    for (const extraCodexConfig of [undefined, ['web_search="disabled"', directConfig]]) {
      const decision = runBoundedCodexForTest({
        item: item({ number: 83403 }),
        context: { issue: {}, comments: [], timeline: [] },
        git: { mainSha: "abc123", latestRelease: null },
        model: "model-test",
        openclawDir,
        reasoningEffort: "high",
        sandboxMode: "read-only",
        serviceTier: "",
        timeoutMs: 10_000,
        workDir,
        prompt: "Return a review decision.",
        ...(extraCodexConfig ? { extraCodexConfig } : {}),
      });
      assert.equal(decision.localCheckoutAccess, "verified");
      const args = JSON.parse(readFileSync(argsPath, "utf8")) as string[];
      const config = args.filter((_, index) => args[index - 1] === "-c");
      assert.deepEqual(
        config.filter((value) => value.startsWith("features.code_mode")),
        extraCodexConfig ? [directConfig] : [],
      );
      if (extraCodexConfig) assert.deepEqual(config.slice(-2), extraCodexConfig);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex stops before model review when the sandbox cannot prove the tracked file", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  const invocationsPath = join(root, "codex-invocations");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.CODEX_INVOCATIONS_PATH, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "sandbox") {
  process.stdout.write("0000000000000000000000000000000000000000\\n");
  process.exit(0);
}
process.exit(0);
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_INVOCATIONS_PATH: process.env.CODEX_INVOCATIONS_PATH,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_INVOCATIONS_PATH = invocationsPath;
  try {
    assert.throws(() =>
      runBoundedCodexForTest({
        item: item({ number: 83396 }),
        context: { issue: {}, comments: [], timeline: [] },
        git: { mainSha: "abc123", latestRelease: null },
        model: "model-test",
        openclawDir,
        reasoningEffort: "high",
        sandboxMode: "read-only",
        serviceTier: "",
        timeoutMs: 10_000,
        workDir,
        prompt: "Return a review decision.",
      }),
    );
    assert.deepEqual(JSON.parse(readFileSync(invocationsPath, "utf8")), [
      "sandbox",
      "--permission-profile",
      ":read-only",
      "-C",
      openclawDir,
      "--",
      "git",
      "hash-object",
      "--no-filters",
      "--",
      "tracked.txt",
    ]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex supports whitespace and Unicode in regular tracked paths", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  const argsPath = join(root, "codex-args");
  const trackedPath = "review proof ü.txt";
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir, trackedPath);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.CODEX_ARGS_PATH, JSON.stringify(process.argv.slice(2)) + "\\n");
${fakeCodexSandboxPass}
${fakeManagedDecision}
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_ARGS_PATH: process.env.CODEX_ARGS_PATH,
    CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_ARGS_PATH = argsPath;
  process.env.CODEX_DECISION_JSON = JSON.stringify(closeDecision({ decision: "keep_open" }));
  try {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83401 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "model-test",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode: "read-only",
      serviceTier: "",
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
    });
    assert.equal(decision.localCheckoutAccess, "verified");
    const [inspectionArgs] = readFileSync(argsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(inspectionArgs?.at(-1), trackedPath);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex supports newlines in regular tracked paths", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  const argsPath = join(root, "codex-args");
  const trackedPath = "review\nproof.txt";
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir, trackedPath);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.CODEX_ARGS_PATH, JSON.stringify(process.argv.slice(2)) + "\\n");
${fakeCodexSandboxPass}
${fakeManagedDecision}
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_ARGS_PATH: process.env.CODEX_ARGS_PATH,
    CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_ARGS_PATH = argsPath;
  process.env.CODEX_DECISION_JSON = JSON.stringify(closeDecision({ decision: "keep_open" }));
  try {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83402 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "model-test",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode: "read-only",
      serviceTier: "",
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
    });
    assert.equal(decision.localCheckoutAccess, "verified");
    const [inspectionArgs] = readFileSync(argsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(inspectionArgs?.at(-1), trackedPath);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "runCodex rejects a tracked symlink that escapes the checkout",
  { skip: process.platform === "win32" },
  () => {
    const root = mkdtempSync(tmpPrefix);
    const openclawDir = join(root, "openclaw");
    const workDir = join(root, "codex-work");
    const binDir = join(root, "bin");
    const invocationsPath = join(root, "codex-invocations");
    const outsidePath = join(root, "outside.txt");
    mkdirSync(openclawDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: openclawDir, stdio: "ignore" });
    writeFileSync(outsidePath, trackedCheckoutContent);
    symlinkSync(outsidePath, join(openclawDir, "escape-link"));
    execFileSync("git", ["add", "escape-link"], { cwd: openclawDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
      { cwd: openclawDir, stdio: "ignore" },
    );
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.CODEX_INVOCATIONS_PATH, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "sandbox") {
  process.stdout.write(${JSON.stringify(trackedCheckoutFingerprint)} + "\\n");
  process.exit(0);
}
process.exit(0);
`,
    );
    chmodSync(codexPath, 0o755);
    const previous = {
      PATH: process.env.PATH,
      CODEX_INVOCATIONS_PATH: process.env.CODEX_INVOCATIONS_PATH,
    };
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    process.env.CODEX_INVOCATIONS_PATH = invocationsPath;
    try {
      assert.throws(() =>
        runBoundedCodexForTest({
          item: item({ number: 83400 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "model-test",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
        }),
      );
      assert.equal(existsSync(invocationsPath), false);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("runCodex counts checkout inspection against the review timeout", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "sandbox") {
  setTimeout(() => {
    process.stdout.write(${JSON.stringify(trackedCheckoutFingerprint)} + "\\n");
    process.exit(0);
  }, 400);
} else {
  fs.readFileSync(0, "utf8");
  setTimeout(() => {
    ${fakeManagedDecision}
  }, 400);
}
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
    CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_DECISION_JSON = JSON.stringify(closeDecision({ decision: "keep_open" }));
  process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = "1";
  try {
    assert.throws(() =>
      runBoundedCodexForTest({
        item: item({ number: 83399 }),
        context: { issue: {}, comments: [], timeline: [] },
        git: { mainSha: "abc123", latestRelease: null },
        model: "model-test",
        openclawDir,
        reasoningEffort: "high",
        sandboxMode: "read-only",
        serviceTier: "",
        timeoutMs: 650,
        workDir,
        prompt: "Return a review decision.",
      }),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex rejects OpenClaw checkout text without structured read evidence", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "review-work");
  const openclawPath = join(root, "fake-openclaw");
  const invocationsPath = join(root, "openclaw-invocations");
  mkdirSync(openclawDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const expected = closeDecision({ decision: "keep_open", summary: "Reviewed with OpenClaw." });
  writeFileSync(
    openclawPath,
    `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) === '["sandbox","recreate","--all","--force"]') process.exit(0);
const fs = require("node:fs");
const path = require("node:path");
const count = fs.existsSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH)
  ? Number(fs.readFileSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH, "utf8"))
  : 0;
fs.writeFileSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH, String(count + 1));
const prompt = fs.readFileSync(process.argv[process.argv.indexOf("--message-file") + 1], "utf8");
const relativePath = JSON.parse(prompt.match(/^Path: (.+)$/m)[1]);
const challenged = fs.readFileSync(path.join(process.env.OPENCLAW_WORKSPACE_DIR, relativePath), "utf8").trim();
const text = count === 0 ? challenged : ${JSON.stringify(JSON.stringify(expected))};
process.stdout.write(JSON.stringify({ payloads: [{ text }], meta: { stopReason: "stop" } }));
`,
  );
  chmodSync(openclawPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CLAWSWEEPER_RUNNER: process.env.CLAWSWEEPER_RUNNER,
    CLAWSWEEPER_OPENCLAW_BIN: process.env.CLAWSWEEPER_OPENCLAW_BIN,
    CLAWSWEEPER_OPENCLAW_MODEL: process.env.CLAWSWEEPER_OPENCLAW_MODEL,
    CODEX_BIN: process.env.CODEX_BIN,
    OPENCLAW_TEST_INVOCATIONS_PATH: process.env.OPENCLAW_TEST_INVOCATIONS_PATH,
  };
  process.env.PATH = `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CLAWSWEEPER_RUNNER = "openclaw";
  process.env.CLAWSWEEPER_OPENCLAW_BIN = openclawPath;
  process.env.CLAWSWEEPER_OPENCLAW_MODEL = "openai/gpt-5";
  process.env.CODEX_BIN = join(root, "missing-codex");
  process.env.OPENCLAW_TEST_INVOCATIONS_PATH = invocationsPath;
  try {
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 83397 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "internal",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
        }),
      /exact challenged path/,
    );
    assert.equal(readFileSync(invocationsPath, "utf8"), "1");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex reports the OpenClaw checkout inspection reason ahead of stderr warnings", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "review-work");
  const openclawPath = join(root, "fake-openclaw");
  mkdirSync(openclawDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const warning =
    "[plugins] clawsweeper-read-receipt: OpenClaw can't verify where this plugin came from.";
  writeFileSync(
    openclawPath,
    `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) === '["sandbox","recreate","--all","--force"]') process.exit(0);
const fs = require("node:fs");
const path = require("node:path");
process.stderr.write(${JSON.stringify(warning)} + "\\n");
const prompt = fs.readFileSync(process.argv[process.argv.indexOf("--message-file") + 1], "utf8");
const relativePath = JSON.parse(prompt.match(/^Path: (.+)$/m)[1]);
const challenged = fs.readFileSync(path.join(process.env.OPENCLAW_WORKSPACE_DIR, relativePath), "utf8").trim();
process.stdout.write(JSON.stringify({ payloads: [{ text: challenged }], meta: { stopReason: "stop" } }));
`,
  );
  chmodSync(openclawPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CLAWSWEEPER_RUNNER: process.env.CLAWSWEEPER_RUNNER,
    CLAWSWEEPER_OPENCLAW_BIN: process.env.CLAWSWEEPER_OPENCLAW_BIN,
    CLAWSWEEPER_OPENCLAW_MODEL: process.env.CLAWSWEEPER_OPENCLAW_MODEL,
    CODEX_BIN: process.env.CODEX_BIN,
  };
  process.env.PATH = `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CLAWSWEEPER_RUNNER = "openclaw";
  process.env.CLAWSWEEPER_OPENCLAW_BIN = openclawPath;
  process.env.CLAWSWEEPER_OPENCLAW_MODEL = "openai/gpt-5";
  process.env.CODEX_BIN = join(root, "missing-codex");
  try {
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 83396 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "internal",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
        }),
      (error: Error) => {
        assert.match(
          error.message,
          /^Read-only checkout inspection failed for #83396: OpenClaw checkout inspection did not read the exact challenged path\.\n/,
        );
        assert.ok(error.message.includes(warning));
        return true;
      },
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  {
    name: "leads with the Codex challenge mismatch",
    sandbox: `process.stderr.write("codex progress log\\n"); process.stdout.write("wrong text\\n"); process.exit(0);`,
    expected:
      /^Read-only checkout inspection failed for #83395: Codex checkout inspection did not return the runner challenge\.\ncodex progress log/,
  },
  {
    name: "keeps stderr for a failed Codex sandbox",
    sandbox: `process.stderr.write("sandbox exploded\\n"); process.exit(1);`,
    expected: /^Read-only checkout inspection failed for #83395: sandbox exploded\n?$/,
  },
]) {
  test(`runCodex checkout inspection failure ${scenario.name}`, () => {
    const root = mkdtempSync(tmpPrefix);
    const openclawDir = join(root, "openclaw");
    const workDir = join(root, "codex-work");
    const binDir = join(root, "bin");
    mkdirSync(openclawDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    initTrackedRepo(openclawDir);
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!/usr/bin/env node
if (process.argv[2] === "sandbox") {
  ${scenario.sandbox}
}
process.exit(2);
`,
    );
    chmodSync(codexPath, 0o755);
    const previous = {
      PATH: process.env.PATH,
      CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS,
    };
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = "1";
    try {
      assert.throws(
        () =>
          runBoundedCodexForTest({
            item: item({ number: 83395 }),
            context: { issue: {}, comments: [], timeline: [] },
            git: { mainSha: "abc123", latestRelease: null },
            model: "model-test",
            openclawDir,
            reasoningEffort: "high",
            sandboxMode: "read-only",
            serviceTier: "",
            timeoutMs: 10_000,
            workDir,
            prompt: "Return a review decision.",
          }),
        (error: Error) => {
          assert.match(error.message, scenario.expected);
          return true;
        },
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("runCodex reviews after an attested OpenClaw checkout challenge", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "review-work");
  const openclawPath = join(root, "fake-openclaw");
  const invocationsPath = join(root, "openclaw-invocations");
  mkdirSync(openclawDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const expected = closeDecision({ decision: "keep_open", summary: "Reviewed with OpenClaw." });
  writeFileSync(
    openclawPath,
    `#!/usr/bin/env node
if (JSON.stringify(process.argv.slice(2)) === '["sandbox","recreate","--all","--force"]') process.exit(0);
const fs = require("node:fs");
const path = require("node:path");
const count = fs.existsSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH)
  ? Number(fs.readFileSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH, "utf8"))
  : 0;
fs.writeFileSync(process.env.OPENCLAW_TEST_INVOCATIONS_PATH, String(count + 1));
const review = { payloads: [{ text: ${JSON.stringify(JSON.stringify(expected))} }], meta: { stopReason: "stop" } };
if (count > 0) {
  process.stdout.write(JSON.stringify(review));
} else {
  const prompt = fs.readFileSync(process.argv[process.argv.indexOf("--message-file") + 1], "utf8");
  const relativePath = JSON.parse(prompt.match(/^Path: (.+)$/m)[1]);
  const toolCallId = "read-checkout";
  const sessionId = process.argv[process.argv.indexOf("--session-id") + 1];
  const sessionFile = path.join(process.env.OPENCLAW_STATE_DIR, "agents", "main", "sessions", sessionId + ".jsonl");
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  const entries = [
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: relativePath } }] } },
    { type: "message", message: { role: "toolResult", toolCallId, toolName: "read", isError: false, content: [{ type: "text", text: "tracked checkout content" }] } },
  ];
  fs.writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\\n") + "\\n");
  process.stdout.write(JSON.stringify({
    payloads: [{ text: fs.readFileSync(path.join(process.env.OPENCLAW_WORKSPACE_DIR, relativePath), "utf8").trim() }],
    meta: { stopReason: "stop" },
  }));
}
`,
  );
  chmodSync(openclawPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CLAWSWEEPER_RUNNER: process.env.CLAWSWEEPER_RUNNER,
    CLAWSWEEPER_OPENCLAW_BIN: process.env.CLAWSWEEPER_OPENCLAW_BIN,
    CLAWSWEEPER_OPENCLAW_MODEL: process.env.CLAWSWEEPER_OPENCLAW_MODEL,
    CODEX_BIN: process.env.CODEX_BIN,
    OPENCLAW_TEST_INVOCATIONS_PATH: process.env.OPENCLAW_TEST_INVOCATIONS_PATH,
  };
  process.env.PATH = `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CLAWSWEEPER_RUNNER = "openclaw";
  process.env.CLAWSWEEPER_OPENCLAW_BIN = openclawPath;
  process.env.CLAWSWEEPER_OPENCLAW_MODEL = "openai/gpt-5";
  process.env.CODEX_BIN = join(root, "missing-codex");
  process.env.OPENCLAW_TEST_INVOCATIONS_PATH = invocationsPath;
  try {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83396 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "internal",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode: "read-only",
      serviceTier: "",
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
    });
    assert.equal(decision.summary, "Reviewed with OpenClaw.");
    assert.equal(readFileSync(invocationsPath, "utf8"), "2");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex honors env login config unless preserving local Codex auth", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  const argsPath = join(root, "codex-args.json");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
${fakeCodexSandboxPass}
const fs = require("node:fs");
if (process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN || process.env.GITHUB_TOKEN) process.exit(3);
fs.writeFileSync(process.env.CODEX_ARGS_PATH + ".env", JSON.stringify({ GH_TOKEN: process.env.GH_TOKEN }));
fs.writeFileSync(process.env.CODEX_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes("--output-last-message")) process.exit(2);
${fakeManagedDecision}
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_ARGS_PATH: process.env.CODEX_ARGS_PATH,
    CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
    CLAWSWEEPER_CODEX_LOGIN_METHOD: process.env.CLAWSWEEPER_CODEX_LOGIN_METHOD,
    CLAWSWEEPER_PROOF_INSPECTION_TOKEN: process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_ARGS_PATH = argsPath;
  process.env.CLAWSWEEPER_CODEX_LOGIN_METHOD = "chatgpt";
  process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN = "synthetic-inspection-token";
  process.env.CODEX_DECISION_JSON = JSON.stringify(
    closeDecision({
      decision: "keep_open",
      closeReason: "none",
      confidence: "medium",
      summary: "Keep open for maintainer follow-up.",
      bestSolution: "Review the routing invariant.",
      closeComment: "",
      workReason: "Maintainer review is required.",
    }),
  );

  const runAndReadArgs = (preserveCodexAuth: boolean, sandboxMode = "read-only"): string[] => {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83395 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "model-test",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode,
      serviceTier: "",
      preserveCodexAuth,
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
    });
    assert.equal(decision.decision, "keep_open");
    assert.deepEqual(
      JSON.parse(readFileSync(argsPath + ".env", "utf8")),
      process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN
        ? { GH_TOKEN: "synthetic-inspection-token" }
        : {},
    );
    return JSON.parse(readFileSync(argsPath, "utf8")) as string[];
  };

  try {
    const networkArgs = runAndReadArgs(false, "clawsweeper-review");
    assert.ok(networkArgs.includes('default_permissions="clawsweeper-review"'));
    assert.ok(networkArgs.includes('approval_policy="never"'));
    assert.equal(networkArgs.includes("--sandbox"), false);
    delete process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN;
    runAndReadArgs(false, "clawsweeper-review");
    runAndReadArgs(false);
    process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN = "synthetic-inspection-token";
    const defaultArgs = runAndReadArgs(false);
    assert.deepEqual(defaultArgs, [
      "exec",
      "--model",
      "model-test",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      'forced_login_method="chatgpt"',
      "-c",
      'approval_policy="never"',
      "-C",
      openclawDir,
      "--output-schema",
      join(workDir, "83395.schema.json"),
      "--sandbox",
      "read-only",
      "--add-dir",
      join(workDir, "proof-scratch", "83395"),
      "-",
    ]);
    assert.equal(runAndReadArgs(true).includes('forced_login_method="chatgpt"'), false);
    assert.equal(
      runAndReadArgs(true).some((arg) => arg.startsWith("forced_login_method=")),
      false,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex preserves redacted process output when Codex exits without a decision", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
${fakeCodexSandboxPass}
process.stdout.write("startup banner GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz123456 CODEX_ACCESS_TOKEN=codex-access-token-secret\\n");
process.stderr.write("Rate limit reached for model-test on tokens per min (TPM); OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456 {\\"CODEX_ACCESS_TOKEN\\":\\"codex-json-token-secret\\"}\\n");
process.exit(1);
`,
  );
  chmodSync(codexPath, 0o755);
  const originalPath = process.env.PATH;
  const originalAttempts = process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS;
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = "1";
  try {
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 83394 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "model-test",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
        }),
      (error: unknown) => {
        const reviewError = error as Error & {
          status?: number | null;
          stderr?: string;
          stdout?: string;
        };
        assert.equal(reviewError.status, 1);
        assert.match(reviewError.stderr ?? "", /Rate limit reached/);
        assert.match(reviewError.stderr ?? "", /OPENAI_API_KEY=\[REDACTED\]/);
        assert.match(reviewError.stderr ?? "", /"CODEX_ACCESS_TOKEN":"\[REDACTED\]"/);
        assert.doesNotMatch(reviewError.stderr ?? "", /sk-proj-/);
        assert.doesNotMatch(reviewError.stderr ?? "", /codex-json-token-secret/);
        assert.match(reviewError.stdout ?? "", /startup banner/);
        assert.match(reviewError.stdout ?? "", /GH_TOKEN=\[REDACTED\]/);
        assert.match(reviewError.stdout ?? "", /CODEX_ACCESS_TOKEN=\[REDACTED\]/);
        assert.doesNotMatch(reviewError.stdout ?? "", /ghp_/);
        assert.doesNotMatch(reviewError.stdout ?? "", /codex-access-token-secret/);
        return true;
      },
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalAttempts === undefined) delete process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS;
    else process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = originalAttempts;
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCodex keeps its managed decision when diagnostic capture truncates", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
${fakeCodexSandboxPass}
const fs = require("node:fs");
for (let index = 0; index < 32; index += 1) {
  fs.writeSync(
    2,
    "tool diagnostic: " + "x".repeat(64) + "\\n",
  );
}
${fakeManagedDecision}
`,
  );
  chmodSync(codexPath, 0o755);
  const originalPath = process.env.PATH;
  const originalDecision = process.env.CODEX_DECISION_JSON;
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_DECISION_JSON = JSON.stringify(
    closeDecision({
      decision: "keep_open",
      closeReason: "none",
      confidence: "medium",
      summary: "Review survived verbose Codex output.",
      bestSolution: "Keep file-backed process output.",
      closeComment: "",
      workReason: "No additional implementation is required.",
    }),
  );
  try {
    const decision = runBoundedCodexForTest({
      item: item({ number: 83395 }),
      context: { issue: {}, comments: [], timeline: [] },
      git: { mainSha: "abc123", latestRelease: null },
      model: "model-test",
      openclawDir,
      reasoningEffort: "high",
      sandboxMode: "read-only",
      serviceTier: "",
      timeoutMs: 10_000,
      workDir,
      prompt: "Return a review decision.",
      streamFileBytes: 128,
    });

    assert.equal(decision.summary, "Review survived verbose Codex output.");
    assert.equal(statSync(join(workDir, "83395.1.codex.stdout.log")).size, 128);
    assert.equal(statSync(join(workDir, "83395.1.codex.stderr.log")).size, 128);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalDecision === undefined) delete process.env.CODEX_DECISION_JSON;
    else process.env.CODEX_DECISION_JSON = originalDecision;
    rmSync(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  "repaired",
  "invalid-twice",
  "repair-rate-limited",
  "valid-first",
  "inactive-decision-repaired",
  "inactive-decision-invalid-twice",
  "wrong-item-kind-repaired",
  "wrong-item-kind-invalid-twice",
] as const) {
  test(`runCodex decision repair turn: ${scenario}`, () => {
    const root = mkdtempSync(tmpPrefix);
    const openclawDir = join(root, "openclaw");
    const workDir = join(root, "codex-work");
    const binDir = join(root, "bin");
    const callsPath = join(root, "codex-calls.jsonl");
    const sessionId = "019f0560-0000-7000-8000-0000000000a1";
    const validDecision = JSON.stringify(
      closeDecision({
        decision: "keep_open",
        closeReason: "none",
        confidence: "medium",
        summary: "Repaired decision.",
        bestSolution: "Keep the validator.",
        closeComment: "",
        workReason: "Maintainer review is required.",
      }),
    );
    const inactiveDecision = JSON.parse(validDecision);
    inactiveDecision.maintainerDecision.likelyOwner = { person: "@alice" };
    const invalidDecision = JSON.stringify(
      scenario.startsWith("wrong-item-kind-")
        ? closeDecision({ closeReason: "unconfirmed_product_direction" })
        : inactiveDecision,
    );
    const validationError = scenario.startsWith("wrong-item-kind-")
      ? "decision.closeReason: unconfirmed_product_direction is allowed only for pull requests"
      : scenario.startsWith("inactive-decision-")
        ? "decision.maintainerDecision must be empty when no decision is required"
        : "decision.evidence must be an array";
    mkdirSync(openclawDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    initTrackedRepo(openclawDir);
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "sandbox") {
  process.stdout.write(${JSON.stringify(trackedCheckoutFingerprint)} + "\\n");
  process.exit(0);
}
const stdin = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, stdin }) + "\\n");
process.stderr.write("OpenAI Codex v0.0.0\\n--------\\nsandbox: read-only\\nsession id: ${sessionId}\\n--------\\nuser\\n" + stdin + "\\n");
const resumed = args.includes("resume");
const scenario = ${JSON.stringify(scenario)};
if (resumed && scenario === "repair-rate-limited") {
  process.stderr.write("ERROR: stream disconnected: Rate limit reached for model-test on tokens per min (TPM). Please try again in 1ms.\\n");
  process.exit(1);
}
const schema = JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
if (schema.properties.testingReview || !schema.properties.securityReview) throw Error("wrong issue schema");
const valid = ${validDecision};
const reply = JSON.stringify(Object.fromEntries(Object.entries(valid).filter(([field]) => Object.hasOwn(schema.properties, field))));
const output = resumed
  ? scenario === "inactive-decision-invalid-twice" || scenario === "wrong-item-kind-invalid-twice" ? ${JSON.stringify(invalidDecision)}
    : scenario === "invalid-twice" ? "not json" : reply
  : scenario.startsWith("inactive-decision-") || scenario.startsWith("wrong-item-kind-") ? ${JSON.stringify(invalidDecision)}
    : scenario === "valid-first" ? reply : '{"decision":"keep_open"}';
process.stdout.write(output + "\\n");
`,
    );
    chmodSync(codexPath, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    const review = () =>
      runBoundedCodexForTest({
        item: item({ number: 83396 }),
        context: { issue: {}, comments: [], timeline: [] },
        git: { mainSha: "abc123", latestRelease: null },
        model: "model-test",
        openclawDir,
        reasoningEffort: "high",
        sandboxMode: "read-only",
        serviceTier: "",
        timeoutMs: 10_000,
        workDir,
        prompt: "Return a review decision.",
      });
    const calls = () =>
      readFileSync(callsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; stdin: string });
    try {
      if (scenario === "repair-rate-limited") {
        // The repair turn's own failure, not the first turn's output, classifies the retry.
        assert.throws(review, (error: Error & { retryable?: boolean }) => {
          assert.equal(error.retryable, true);
          assert.match(error.message, /Rate limit reached/);
          assert.match(
            error.message,
            /first final message failed validation: decision\.evidence must be an array/,
          );
          return true;
        });
      } else if (scenario.endsWith("invalid-twice")) {
        assert.throws(review, (error: Error) => {
          assert.equal(error.name, "CodexReviewError");
          if (scenario === "invalid-twice") {
            assert.match(error.message, /schema-invalid output to .*: Unexpected token/);
          } else {
            assert.ok(error.message.includes(`: ${validationError}.`));
          }
          assert.ok(
            error.message.includes(`first final message failed validation: ${validationError}`),
          );
          return true;
        });
      } else {
        const decision = review();
        assert.equal(decision.summary, "Repaired decision.");
        assert.equal(decision.testingReview.proofPath, "not_applicable");
        assert.equal(decision.maintainerDecision.required, false);
        assert.equal(decision.maintainerDecision.likelyOwner.person, "");
      }
      const [first, repair, ...rest] = calls();
      assert.deepEqual(rest, []);
      assert.ok(first);
      assert.equal(first.stdin, "Return a review decision.");
      if (scenario === "valid-first") {
        assert.equal(repair, undefined);
        return;
      }
      assert.ok(repair);
      // Same exec args (sandbox, cwd, schema, writable dirs); only the thread resume is added.
      assert.deepEqual(repair.args, [...first.args.slice(0, -1), "resume", sessionId, "-"]);
      assert.deepEqual(first.args.slice(first.args.indexOf("-C"), first.args.indexOf("-C") + 2), [
        "-C",
        openclawDir,
      ]);
      assert.ok(first.args.includes("--output-schema"));
      assert.deepEqual(
        first.args.slice(first.args.indexOf("--sandbox"), first.args.indexOf("--sandbox") + 2),
        ["--sandbox", "read-only"],
      );
      assert.ok(repair.stdin.includes(validationError));
      assert.match(repair.stdin, /Return the corrected full JSON object/);
      assert.match(
        readFileSync(join(workDir, "83396.1.codex.stderr.log"), "utf8"),
        /\[clawsweeper\] decision repair turn/,
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("codex failure decisions expose stderr and stdout separately", () => {
  const errorMessage =
    "Rate limit reached for model-test on tokens per min (TPM). Please try again in 1ms.";
  const decision = codexFailureDecisionForTest(
    1,
    "Codex review failed for #278 with exit 1.",
    JSON.stringify({ type: "turn.failed", error: { message: errorMessage } }),
    "user\nThe reviewed prompt discusses rate limits.",
    { diagnostic: errorMessage },
  );

  assert.equal(
    decision.summary,
    "Codex review failed: retryable codex transport failure (capacity) (exit 1).",
  );
  assert.equal(decision.localCheckoutAccess, "unverified");
  assert.equal(
    decision.evidence.find((entry) => entry.label === "codex stderr")?.detail,
    "user\nThe reviewed prompt discusses rate limits.",
  );
  assert.equal(decision.regressionAssessment, null);
  assert.match(
    decision.evidence.find((entry) => entry.label === "codex stdout")?.detail ?? "",
    /"type":"turn.failed"/,
  );
});

test("codex failure decisions do not infer buffer overflow from reviewed content", () => {
  const terminalError =
    "stream disconnected before completion: The model secret-model-for-test does not exist or you do not have access to it.";
  const decision = codexFailureDecisionForTest(
    1,
    "Codex review failed for #89041 with exit 1.",
    JSON.stringify({ type: "turn.failed", error: { message: terminalError } }),
    "user\nThe reviewed PR discusses maxBufferedChunks and maxBuffer behavior.",
    { diagnostic: terminalError },
  );

  assert.equal(
    decision.summary,
    "Codex review failed: model unavailable or access denied (exit 1).",
  );
  assert.equal(
    decision.evidence.find((entry) => entry.label === "codex terminal error")?.detail,
    terminalError,
  );
  assert.equal(decision.codexTerminalFailure, true);
});

test("codex failure decisions classify structured ENOBUFS as output overflow", () => {
  const decision = codexFailureDecisionForTest(
    null,
    "Codex review failed before producing output.",
    "",
    "",
    { errorCode: "ENOBUFS", signal: "SIGTERM" },
  );

  assert.equal(decision.summary, "Codex review failed: output buffer overflow.");
  assert.equal(
    decision.evidence.find((entry) => entry.label === "process error code")?.detail,
    "ENOBUFS",
  );
  assert.equal(
    decision.evidence.find((entry) => entry.label === "process signal")?.detail,
    "SIGTERM",
  );
});

test("codex failure decisions ignore unstructured output and prompt stderr", () => {
  const decision = codexFailureDecisionForTest(
    1,
    "Codex review failed for #92565 with exit 1.",
    "ERROR: The model quoted-model does not exist or you do not have access to it.",
    "ERROR: fetch failed",
  );

  assert.equal(decision.summary, "Codex review failed: codex execution failed (exit 1).");
  assert.equal(
    decision.evidence.find((entry) => entry.label === "codex terminal error"),
    undefined,
  );
  assert.equal(decision.codexTerminalFailure, false);
});

test("codex failure decisions preserve the runtime's trusted model access diagnostic", () => {
  const terminalError =
    "ERROR: stream disconnected before completion: The model secret-model-for-test does not exist or you do not have access to it.";
  const decision = codexFailureDecisionForTest(
    1,
    "Codex review failed for #92565 with exit 1.",
    "",
    `reviewed patch text\n${terminalError}`,
    { diagnostic: terminalError },
  );

  assert.equal(
    decision.summary,
    "Codex review failed: model unavailable or access denied (exit 1).",
  );
  assert.equal(
    decision.evidence.find((entry) => entry.label === "codex terminal error")?.detail,
    terminalError,
  );
  assert.equal(decision.codexTerminalFailure, true);
});

test("interrupted reviews do not classify an untrusted stderr error suffix as terminal", () => {
  const decision = codexFailureDecisionForTest(
    null,
    "Codex review interrupted.",
    "",
    "ERROR: The model quoted-model does not exist or you do not have access to it.\ntokens used\n1,024\n",
    { signal: "SIGTERM" },
  );
  assert.equal(decision.codexTerminalFailure, false);
  assert.equal(
    decision.evidence.find((entry) => entry.label === "codex terminal error"),
    undefined,
  );
});

test("failure reporting never parses model-authored error JSON as a native diagnostic", () => {
  const denial = "The model quoted-model does not exist or you do not have access to it.";
  for (const output of [
    JSON.stringify({ type: "error", message: denial }),
    JSON.stringify({ type: "turn.failed", error: { message: denial } }),
  ]) {
    for (const processResult of [{}, { signal: "SIGTERM" as const }, { errorCode: "ETIMEDOUT" }]) {
      const decision = codexFailureDecisionForTest(
        1,
        processResult.errorCode ? "Codex review timed out." : "Codex review failed.",
        output,
        `ERROR: ${denial}\ntokens used\n1,024\n`,
        processResult,
      );
      assert.equal(decision.codexTerminalFailure, false);
      assert.doesNotMatch(decision.summary, /model unavailable|access denied/);
      assert.equal(
        decision.evidence.find((entry) => entry.label === "codex terminal error"),
        undefined,
      );
    }
  }
});

test("non-authoritative retry hints cannot override existing failure reason priority", () => {
  const retryHint =
    "ERROR: Rate limit reached\nThe model quoted-model does not exist or you do not have access to it.";
  for (const [detail, errorCode, diagnostic, reason] of [
    ["Codex dirtied the OpenClaw checkout", "", "", "dirty checkout"],
    ["Codex did not produce output", "", "", "missing structured output"],
    ["Codex wrote invalid JSON", "", "", "invalid structured output"],
    ["Codex failed", "ENOBUFS", "", "output buffer overflow"],
    ["Codex review timed out", "ETIMEDOUT", "", "timeout"],
    [
      "Codex failed",
      "",
      "ERROR: The model fixture-model does not exist or you do not have access to it.",
      "model unavailable or access denied",
    ],
    ["Codex failed: fetch failed", "", "", "retryable codex transport failure (network)"],
  ] as const) {
    const decision = codexFailureDecisionForTest(1, detail, "", retryHint, {
      errorCode,
      diagnostic,
      retryHint,
    });
    assert.equal(decision.summary, `Codex review failed: ${reason} (exit 1).`);
    assert.equal(decision.codexTerminalFailure, Boolean(diagnostic));
  }
  const denialOnly = codexFailureDecisionForTest(1, "Codex failed", "", "", {
    retryHint:
      "ERROR: upstream response\nThe model fixture does not exist or you do not have access to it.",
  });
  assert.equal(denialOnly.summary, "Codex review failed: codex execution failed (exit 1).");
  assert.equal(denialOnly.codexTerminalFailure, false);
});

for (const mode of ["zero-exit", "nonzero-exit", "timeout", "timeout-multiline"] as const) {
  test(`runCodex keeps ${mode} model output outside native failure classification`, (t) => {
    const timedOut = mode.startsWith("timeout");
    const root = mkdtempSync(tmpPrefix);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const openclawDir = join(root, "target");
    const workDir = join(root, "work");
    const binDir = join(root, "bin");
    mkdirSync(openclawDir);
    mkdirSync(binDir);
    initTrackedRepo(openclawDir);
    const denial = "The model quoted-model does not exist or you do not have access to it.";
    const failure =
      mode === "timeout-multiline"
        ? `ERROR: stream disconnected\nRate limit reached\n${denial}`
        : `ERROR: ${denial}`;
    const output = JSON.stringify({ type: "error", message: denial });
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!${process.execPath}
${fakeCodexSandboxPass}
require("node:fs").writeSync(2, ${JSON.stringify(`${failure}\ntokens used\n1,024\n`)});
${
  timedOut
    ? "setInterval(() => {}, 1000);"
    : `require("node:fs").writeSync(1, ${JSON.stringify(output + "\n")}); process.exit(${mode === "zero-exit" ? 0 : 1});`
}
`,
      { mode: 0o755 },
    );
    const preload = join(root, "synthetic-exit-tuple.mjs");
    if (timedOut) {
      // Keep the real worker timeout, but model taskkill's nonzero/null exit tuple.
      writeFileSync(
        preload,
        `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = function(...args) {
  const child = spawn.apply(this, args);
  const once = child.once;
  child.once = function(event, listener) {
    return once.call(this, event, event === "close"
      ? () => listener(1, null)
      : listener);
  };
  return child;
};
syncBuiltinESMExports();
`,
      );
    }
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
    t.after(() => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    });
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 42 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "model-test",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: timedOut ? 5_000 : 10_000,
          workDir,
          prompt: "Return a review decision.",
          reviewEnv: {
            ...process.env,
            CODEX_BIN: codexPath,
            ...(timedOut ? { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } : {}),
          },
        }),
      (
        error: Error & {
          status?: number | null;
          signal?: NodeJS.Signals | null;
          errorCode?: string | null;
          retryable?: boolean;
          diagnostic?: string;
          stderr?: string;
          retryHint?: string;
        },
      ) => {
        assert.ok(
          error.stderr?.includes(denial),
          "the worker must have captured the quoted model output",
        );
        assert.equal(error.diagnostic, "");
        assert.equal(error.retryHint, undefined);
        const decision = reportedReviewFailure(error);
        assert.equal(decision.codexTerminalFailure, false);
        assert.equal(
          decision.evidence.find((entry) => entry.label === "codex terminal error"),
          undefined,
        );
        if (timedOut) {
          assert.equal(error.status, 1);
          assert.equal(error.signal, null);
          assert.equal(error.errorCode, "ETIMEDOUT");
          assert.equal(error.retryable, true);
          assert.match(decision.summary, /timeout/);
        } else {
          assert.match(decision.summary, /invalid structured output/);
        }
        return true;
      },
    );
    assert.equal(existsSync(join(workDir, "42.json")), !timedOut);
  });
}

for (const [name, failure, kind] of [
  ["capacity LF", "ERROR: upstream response\n\nRate limit reached.\n", "capacity"],
  [
    "capacity CRLF with locale usage",
    "ERROR: upstream response\r\n\r\nRate limit reached.\r\ntokens used\r\n1\u202f234\r\n",
    "capacity",
  ],
  [
    "final network after quoted denial",
    "ERROR: The model quoted-model does not exist or you do not have access to it.\nERROR: stream disconnected before completion:\nfetch failed\ntokens used\n1,024\n",
    "network",
  ],
  [
    "denial-only",
    "ERROR: upstream response\nThe model quoted-model does not exist or you do not have access to it.\ntokens used\n0\n",
    "",
  ],
  [
    "mixed transient and denial",
    "ERROR: Rate limit reached\nThe model quoted-model does not exist or you do not have access to it.\nOPENAI_API_KEY=fixture-secret-value\ntokens used\n0\n",
    "capacity",
  ],
  [
    "final denial after quoted transient",
    "ERROR: quoted response\nRate limit reached.\nERROR: upstream response\nThe model quoted-model does not exist or you do not have access to it.\n",
    "",
  ],
  [
    "malformed usage",
    "ERROR: upstream response\nRate limit reached.\ntokens used\nnot a count\n",
    "",
  ],
] as const) {
  test(`runCodex keeps multiline ${name} failures separate from trusted diagnostics`, (t) => {
    const root = mkdtempSync(tmpPrefix);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const openclawDir = join(root, "target");
    const workDir = join(root, "work");
    const binDir = join(root, "bin");
    const attemptsPath = join(root, "attempts");
    mkdirSync(openclawDir);
    mkdirSync(binDir);
    initTrackedRepo(openclawDir);
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!${process.execPath}
${fakeCodexSandboxPass}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(attemptsPath)}, "attempt\\n");
fs.writeSync(2, ${JSON.stringify(failure)});
process.exit(1);
`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
    t.after(() => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    });
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 42 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "model-test",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
          reviewEnv: {
            ...process.env,
            CODEX_BIN: codexPath,
            CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: "2",
          },
        }),
      (error: Error & { retryable?: boolean; retryHint?: string; diagnostic?: string }) => {
        assert.equal(error.retryable, Boolean(kind));
        assert.equal(Boolean(error.retryHint), Boolean(kind));
        assert.equal(error.diagnostic, "");
        assert.doesNotMatch(error.message, /Rate limit|fetch failed|quoted-model|fixture-secret/);
        assert.doesNotMatch(error.retryHint ?? "", /fixture-secret-value/);
        if (name === "mixed transient and denial") {
          assert.match(error.retryHint ?? "", /OPENAI_API_KEY=\[REDACTED\]/);
        }
        const decision = reportedReviewFailure(error);
        assert.equal(decision.codexTerminalFailure, false);
        assert.equal(
          decision.summary,
          `Codex review failed: ${kind ? `retryable codex transport failure (${kind})` : "codex execution failed"} (exit 1).`,
        );
        assert.equal(
          decision.evidence.find((entry) => entry.label === "codex terminal error"),
          undefined,
        );
        const hintEvidence = decision.evidence.find((entry) => entry.label === "codex retry hint");
        assert.equal(Boolean(hintEvidence), Boolean(kind));
        if (hintEvidence) {
          assert.match(hintEvidence.detail, /Non-authoritative.*captured stderr/);
          assert.doesNotMatch(hintEvidence.detail, /Rate limit|quoted-model|fixture-secret/);
        }
        assert.doesNotMatch(JSON.stringify(decision), /fixture-secret-value/);
        return true;
      },
    );
    assert.equal(readFileSync(attemptsPath, "utf8"), "attempt\n");
    assert.equal(existsSync(join(workDir, "42.json")), false);
  });
}

for (const [label, kind, failure, message] of [
  [
    "capacity",
    "capacity",
    "stream disconnected: Rate limit reached for secret-model-for-test (for limit test) on tokens per min (TPM). Please try again in 1ms.",
    /Rate limit reached/,
  ],
  [
    "model capacity",
    "capacity",
    "Selected model is at capacity. Please try a different model.",
    /at capacity/,
  ],
  ["network", "network", "stream disconnected before completion: fetch failed", /fetch failed/],
] as const)
  test(`runCodex leaves exhausted ${label} failures with native trailers to the durable queue`, () => {
    const root = mkdtempSync(tmpPrefix);
    const openclawDir = join(root, "openclaw");
    const workDir = join(root, "codex-work");
    const binDir = join(root, "bin");
    const codexHome = join(root, "codex-home");
    const attemptsPath = join(root, "attempts");
    mkdirSync(openclawDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    initTrackedRepo(openclawDir);
    writeFileSync(join(codexHome, "config.toml"), 'model = "secret-model-for-test"\n');
    const codexPath = join(binDir, "codex");
    writeFileSync(
      codexPath,
      `#!/usr/bin/env node
${fakeCodexSandboxPass}
const fs = require("node:fs");
const attemptsPath = process.env.CODEX_ATTEMPTS_PATH;
const attempt = fs.existsSync(attemptsPath) ? Number(fs.readFileSync(attemptsPath, "utf8")) + 1 : 1;
fs.writeFileSync(attemptsPath, String(attempt));
if (attempt === 1) {
  process.stderr.write("user\\nERROR: The model contributor-quoted-model does not exist or you do not have access to it.\\n");
  process.stderr.write(${JSON.stringify(`ERROR: ${failure}\ntokens used\n1,024\n`)});
  process.exit(1);
}
${fakeManagedDecision}
`,
    );
    chmodSync(codexPath, 0o755);
    const previous = {
      PATH: process.env.PATH,
      CODEX_ATTEMPTS_PATH: process.env.CODEX_ATTEMPTS_PATH,
      CODEX_DECISION_JSON: process.env.CODEX_DECISION_JSON,
      CODEX_HOME: process.env.CODEX_HOME,
      CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS,
      CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS: process.env.CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS,
    };
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    process.env.CODEX_ATTEMPTS_PATH = attemptsPath;
    process.env.CODEX_DECISION_JSON = JSON.stringify(
      closeDecision({
        decision: "keep_open",
        closeReason: "none",
        confidence: "medium",
        summary: "Review completed after a fresh Codex process.",
        bestSolution: "Continue the existing review loop.",
        closeComment: "",
        workReason: "No additional implementation is required.",
      }),
    );
    process.env.CODEX_HOME = codexHome;
    process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = "2";
    process.env.CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS = "1";
    try {
      assert.throws(
        () =>
          runBoundedCodexForTest({
            item: item({ number: 83394 }),
            context: { issue: {}, comments: [], timeline: [] },
            git: { mainSha: "abc123", latestRelease: null },
            model: "internal",
            openclawDir,
            reasoningEffort: "high",
            sandboxMode: "read-only",
            serviceTier: "",
            timeoutMs: 10_000,
            workDir,
            prompt: "Return a review decision.",
          }),
        (error: Error & { retryable?: boolean }) => {
          assert.equal(error.retryable, true);
          assert.match(error.message, message);
          assert.doesNotMatch(error.message, /contributor-quoted-model/);
          const decision = reportedReviewFailure(error);
          assert.match(decision.summary, new RegExp(`transport failure \\(${kind}\\)`));
          assert.equal(decision.codexTerminalFailure, false);
          return true;
        },
      );
      assert.equal(readFileSync(attemptsPath, "utf8"), "1");
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

test("runCodex does not retry terminal model access failures", () => {
  const root = mkdtempSync(tmpPrefix);
  const openclawDir = join(root, "openclaw");
  const workDir = join(root, "codex-work");
  const binDir = join(root, "bin");
  const attemptsPath = join(root, "attempts");
  mkdirSync(openclawDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  initTrackedRepo(openclawDir);
  const codexPath = join(binDir, "codex");
  writeFileSync(
    codexPath,
    `#!/usr/bin/env node
${fakeCodexSandboxPass}
const fs = require("node:fs");
const attemptsPath = process.env.CODEX_ATTEMPTS_PATH;
const attempt = fs.existsSync(attemptsPath) ? Number(fs.readFileSync(attemptsPath, "utf8")) + 1 : 1;
fs.writeFileSync(attemptsPath, String(attempt));
process.stderr.write("reviewed patch text\\n");
process.stderr.write("ERROR: stream disconnected before completion: The model secret-model-for-test does not exist or you do not have access to it.\\ntokens used\\n1,024\\n");
process.exit(1);
`,
  );
  chmodSync(codexPath, 0o755);
  const previous = {
    PATH: process.env.PATH,
    CODEX_ATTEMPTS_PATH: process.env.CODEX_ATTEMPTS_PATH,
    CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS,
    CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS: process.env.CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS,
  };
  process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
  process.env.CODEX_ATTEMPTS_PATH = attemptsPath;
  process.env.CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS = "3";
  process.env.CLAWSWEEPER_CODEX_REVIEW_RETRY_DELAY_MS = "1";
  try {
    assert.throws(
      () =>
        runBoundedCodexForTest({
          item: item({ number: 89041 }),
          context: { issue: {}, comments: [], timeline: [] },
          git: { mainSha: "abc123", latestRelease: null },
          model: "internal",
          openclawDir,
          reasoningEffort: "high",
          sandboxMode: "read-only",
          serviceTier: "",
          timeoutMs: 10_000,
          workDir,
          prompt: "Return a review decision.",
        }),
      (error: unknown) => {
        const reviewError = error as Error & { stderr?: string; retryable?: boolean };
        assert.match(reviewError.stderr ?? "", /does not exist or you do not have access/);
        assert.equal(reviewError.retryable, false);
        const decision = reportedReviewFailure(reviewError);
        assert.equal(decision.codexTerminalFailure, true);
        assert.match(decision.summary, /model unavailable or access denied/);
        return true;
      },
    );
    assert.equal(readFileSync(attemptsPath, "utf8"), "1");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex failure redaction hides the configured internal model", () => {
  const root = mkdtempSync(tmpPrefix);
  writeFileSync(join(root, "config.toml"), 'model = "secret-model-for-test"\n');
  try {
    const redacted = redactInternalCodexModel(
      "selected secret-model-for-test; Rate limit reached for unknown-model (for limit test)",
      root,
    );
    assert.doesNotMatch(redacted, /secret-model-for-test|unknown-model/);
    assert.equal(redacted.match(/\[REDACTED_INTERNAL_MODEL\]/g)?.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent failure redaction hides the configured OpenClaw model", () => {
  const previous = process.env.CLAWSWEEPER_OPENCLAW_MODEL;
  try {
    process.env.CLAWSWEEPER_OPENCLAW_MODEL = "private-provider/private-model";
    assert.equal(
      redactInternalCodexModel("selected private-provider/private-model"),
      "selected [REDACTED_INTERNAL_MODEL]",
    );
  } finally {
    if (previous === undefined) delete process.env.CLAWSWEEPER_OPENCLAW_MODEL;
    else process.env.CLAWSWEEPER_OPENCLAW_MODEL = previous;
  }
});

test("Codex failure redaction reads the default home configuration", () => {
  const root = mkdtempSync(tmpPrefix);
  const codexHome = join(root, ".codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), 'model = "default-secret-model"\n');
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAWSWEEPER_INTERNAL_MODEL: process.env.CLAWSWEEPER_INTERNAL_MODEL,
  };
  try {
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.CODEX_HOME;
    delete process.env.CLAWSWEEPER_INTERNAL_MODEL;
    assert.equal(
      redactInternalCodexModel("selected default-secret-model"),
      "selected [REDACTED_INTERNAL_MODEL]",
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
