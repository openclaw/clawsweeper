import { reviewCheckoutEnvironment } from "./command.js";
import { checkoutChallengeLine, checkoutChallengeMaxBytes } from "./review-checkout-scope.js";
import { offlineLfsEnvironment } from "./clawsweeper-review-lfs.js";
import { DEFAULT_REVIEW_CODEX_TIMEOUT_MS } from "./clawsweeper-policy.js";
import { randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexModelArgs, PUBLIC_CODEX_MODEL, redactInternalCodexModel } from "./codex-env.js";
import { runCodexProcess, type CodexProcessResult } from "./codex-process.js";
import { runOpenclawProcess } from "./openclaw-process.js";
import { AgentInputScanError, scanAgentInput, type AgentScanSource } from "./agent-input-scan.js";
import type { DecisionRepairOptions } from "./review-decision-repair.js";

export type AgentRunner = "codex" | "openclaw";

// The OpenClaw inspection pays a CLI cold start in a fresh state directory, a model
// turn, and the trajectory export that proves the read; 30 s is too tight on small hosts.
const OPENCLAW_CHECKOUT_INSPECTION_TIMEOUT_MS = 120_000;

export interface RunAgentProcessOptions {
  label: string;
  prompt: string;
  // Generated diagnostic copy only; never an original input or requested export.
  diagnosticPromptPath?: string;
  scanSource: AgentScanSource;
  model: string;
  localModel?: string | null;
  localReview?: boolean;
  sandboxOpenClaw?: boolean;
  reasoningEffort?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number | null;
  tailBytes?: number;
  outputFileBytes?: number;
  outputLastMessageBytes?: number;
  stdoutPath?: string;
  stderrPath?: string;
  codexExtraArgs?: readonly string[];
  // Codex only: one repair turn on the same thread when the final decision fails validation.
  decisionRepair?: DecisionRepairOptions;
}

export function agentRunner(env: NodeJS.ProcessEnv = process.env): AgentRunner {
  const value = env.CLAWSWEEPER_RUNNER?.trim() || "codex";
  if (value === "codex" || value === "openclaw") return value;
  throw new Error(`Invalid CLAWSWEEPER_RUNNER: ${value}. Expected "codex" or "openclaw".`);
}

export function reviewNetworkCapability(
  sandboxMode: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  networkCapability: "allowlisted-proxy" | "unrestricted" | "none";
  hasGitHubToken: boolean;
} {
  const runner = agentRunner(env);
  return {
    networkCapability:
      runner === "openclaw"
        ? "unrestricted"
        : sandboxMode === "clawsweeper-review"
          ? "allowlisted-proxy"
          : "none",
    // OpenClaw's final child allowlist strips workflow credentials, including GH_TOKEN.
    hasGitHubToken: runner === "codex" && Boolean(env.GH_TOKEN?.trim()),
  };
}

export function runAgentProcess(options: RunAgentProcessOptions): CodexProcessResult {
  if (options.diagnosticPromptPath) rmSync(options.diagnosticPromptPath, { force: true });
  const runner = agentRunner(options.env);
  const detached = Boolean(
    options.scanSource.sourceCheckout && options.scanSource.sourceCheckout !== options.cwd,
  );
  if (runner === "openclaw") {
    if (options.timeoutMs === null) throw new Error("An untimed review requires Codex.");
    openclawModel(options.env);
  }
  const scanBudget = options.timeoutMs ?? DEFAULT_REVIEW_CODEX_TIMEOUT_MS;
  const startedAt = Date.now();
  const outputPath = codexOutputLastMessagePath(options.codexExtraArgs);
  if (
    options.outputLastMessageBytes !== undefined &&
    (!Number.isSafeInteger(options.outputLastMessageBytes) || options.outputLastMessageBytes <= 0)
  ) {
    throw new Error("outputLastMessageBytes must be a positive safe integer.");
  }
  if (options.outputLastMessageBytes !== undefined && !outputPath) {
    throw new Error("outputLastMessageBytes requires --output-last-message.");
  }
  if (outputPath) rmSync(outputPath, { force: true });
  const schemaIndex = options.codexExtraArgs?.lastIndexOf("--output-schema") ?? -1;
  const schemaPath = schemaIndex >= 0 ? options.codexExtraArgs?.[schemaIndex + 1] : undefined;
  const admittedPrompt = scanAgentInput({
    cwd: options.cwd,
    prompt: options.prompt,
    source: options.scanSource,
    timeoutMs: scanBudget,
    ...(schemaPath ? { schemaPath } : {}),
  });
  // OpenClaw has no structured-output option, so it reads the same schema file that Codex
  // receives through --output-schema as a prompt section.
  const prompt =
    runner === "openclaw" && schemaPath
      ? `${admittedPrompt.trimEnd()}\n\n## Output schema\n\nReturn one raw JSON object that matches this JSON Schema. The field descriptions are part of the review contract. Your final reply must start with { and end with }. Do not add Markdown code fences, a preamble, or trailing commentary.\n\n\`\`\`json\n${readFileSync(schemaPath, "utf8").trim()}\n\`\`\`\n\nReturn only the JSON object, without Markdown code fences or any other text.\n`
      : admittedPrompt;
  if (options.diagnosticPromptPath) {
    writeFileSync(options.diagnosticPromptPath, prompt, { mode: 0o600, flag: "wx" });
  }
  const remainingMs = scanBudget - (Date.now() - startedAt);
  if (remainingMs <= 0) {
    if (options.diagnosticPromptPath) rmSync(options.diagnosticPromptPath, { force: true });
    throw new AgentInputScanError("deadline");
  }
  if (runner === "codex") {
    const args = codexAgentArgs(options);
    const managedOutput = options.outputLastMessageBytes !== undefined && outputPath !== undefined;
    const result = runCodexProcess({
      args: managedOutput ? managedCodexStdoutArgs(args) : args,
      cwd: options.cwd,
      env: detached
        ? { ...reviewCheckoutEnvironment(options.env), ...offlineLfsEnvironment }
        : options.env,
      input: prompt,
      timeoutMs: options.timeoutMs === null ? null : remainingMs,
      ...(options.tailBytes === undefined ? {} : { tailBytes: options.tailBytes }),
      ...(options.outputFileBytes === undefined
        ? {}
        : { outputFileBytes: options.outputFileBytes }),
      ...(managedOutput
        ? {
            outputLastMessagePath: outputPath,
            outputLastMessageBytes: options.outputLastMessageBytes,
          }
        : {}),
      ...(options.stdoutPath ? { stdoutPath: options.stdoutPath } : {}),
      ...(options.stderrPath ? { stderrPath: options.stderrPath } : {}),
      ...(options.decisionRepair ? { decisionRepair: options.decisionRepair } : {}),
    });
    return options.localModel && options.localModel !== PUBLIC_CODEX_MODEL
      ? redactModelFailure(result, options.localModel, options.env.CODEX_HOME)
      : result;
  }

  const model = openclawModel(options.env);
  const rawResult = runOpenclawProcess({
    detached,
    localReview: options.localReview === true,
    sandboxOpenClaw: options.sandboxOpenClaw === true,
    label: options.label,
    prompt,
    model,
    ...(options.reasoningEffort?.trim() ? { reasoningEffort: options.reasoningEffort.trim() } : {}),
    cwd: options.cwd,
    env: options.env,
    timeoutMs: remainingMs,
    ...(options.tailBytes === undefined ? {} : { tailBytes: options.tailBytes }),
    ...(options.outputFileBytes === undefined ? {} : { outputFileBytes: options.outputFileBytes }),
    ...(options.stdoutPath ? { stdoutPath: options.stdoutPath } : {}),
    ...(options.stderrPath ? { stderrPath: options.stderrPath } : {}),
  });
  const result = redactModelFailure(rawResult, model);
  if (!result.error && result.status === 0 && outputPath) {
    if (
      options.outputLastMessageBytes !== undefined &&
      Buffer.byteLength(result.stdout) > options.outputLastMessageBytes
    ) {
      return {
        ...result,
        error: new Error(
          `OpenClaw result exceeded its ${options.outputLastMessageBytes}-byte limit.`,
        ),
      };
    }
    writeFileSync(
      outputPath,
      result.stdout,
      options.outputLastMessageBytes === undefined
        ? "utf8"
        : { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
  }
  return result;
}

export function runAgentCheckoutInspection(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  scanSource: AgentScanSource;
  initialPrompt: string;
  schemaPath?: string;
  localReview?: boolean;
  sandboxOpenClaw?: boolean;
}): CodexProcessResult {
  const deadlineAt = Date.now() + options.timeoutMs;
  const remainingMs = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new AgentInputScanError("deadline");
    return remaining;
  };
  const env = { ...reviewCheckoutEnvironment(options.env), GIT_OPTIONAL_LOCKS: "0" };
  // Large repositories list tens of thousands of tracked paths (openclaw/openclaw
  // exceeds 3 MB); the 1 MB spawnSync default returns ENOBUFS and fails inspection.
  const trackedFiles = spawnSync("git", ["ls-files", "-t", "--stage", "-z"], {
    cwd: options.cwd,
    encoding: "utf8",
    env,
    timeout: Math.min(remainingMs(), 30_000),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (trackedFiles.error || trackedFiles.status !== 0) return spawnResult(trackedFiles);
  const candidates = (trackedFiles.stdout ?? "").split("\0").flatMap((entry) => {
    const separator = entry.indexOf("\t");
    if (separator < 0) return [];
    const metadata = entry.slice(0, separator);
    const path = entry.slice(separator + 1);
    return /^H (?:100644|100755) [0-9a-f]{40,64} 0$/.test(metadata) && path ? [path] : [];
  });
  const start = candidates.length > 0 ? randomInt(candidates.length) : 0;
  const orderedCandidates = [...candidates.slice(start), ...candidates.slice(0, start)];
  if (agentRunner(env) === "openclaw") {
    const challenge = selectOpenclawCheckoutChallenge(options.cwd, orderedCandidates);
    if (!challenge) {
      return failedCheckoutInspection(
        new Error("Checkout inspection could not select a tracked text line."),
      );
    }
    const prompt = [
      "Use the read tool to inspect the workspace-relative file below.",
      `Path: ${JSON.stringify(challenge.path)}`,
      `Return exactly line ${challenge.lineNumber} with surrounding whitespace removed.`,
      "Do not add quotes, code fences, or commentary.",
    ].join("\n");
    scanAgentInput({
      cwd: options.cwd,
      prompt: options.initialPrompt,
      source: options.scanSource,
      timeoutMs: remainingMs(),
      ...(options.schemaPath ? { schemaPath: options.schemaPath } : {}),
      additionalBytes: [Buffer.from(prompt), readFileSync(join(options.cwd, challenge.path))],
    });
    return runOpenclawProcess({
      label: "checkout-inspection",
      prompt,
      model: openclawModel(env),
      cwd: options.cwd,
      env,
      timeoutMs: Math.min(remainingMs(), OPENCLAW_CHECKOUT_INSPECTION_TIMEOUT_MS),
      localReview: options.localReview === true,
      sandboxOpenClaw: options.sandboxOpenClaw === true,
      checkoutInspection: { expectedText: challenge.text, expectedPath: challenge.path },
    });
  }
  scanAgentInput({
    cwd: options.cwd,
    prompt: options.initialPrompt,
    source: options.scanSource,
    timeoutMs: remainingMs(),
    ...(options.schemaPath ? { schemaPath: options.schemaPath } : {}),
  });
  let fingerprintPath = "";
  let fingerprint = "";
  for (const candidate of orderedCandidates) {
    const hashed = spawnSync("git", ["hash-object", "--no-filters", "--", candidate], {
      cwd: options.cwd,
      encoding: "utf8",
      env,
      timeout: Math.min(remainingMs(), 30_000),
    });
    const value = (hashed.stdout ?? "").trim();
    if (!hashed.error && hashed.status === 0 && /^[0-9a-f]{40,64}$/.test(value)) {
      fingerprintPath = candidate;
      fingerprint = value;
      break;
    }
  }
  if (!fingerprintPath) {
    return {
      status: 1,
      signal: null,
      error: new Error("Checkout inspection could not select a tracked file."),
      stdout: "",
      stderr: "",
    };
  }
  return verifyCheckoutChallenge(
    runCodexProcess({
      args: [
        "sandbox",
        "--permission-profile",
        ":read-only",
        "-C",
        options.cwd,
        "--",
        "git",
        "hash-object",
        "--no-filters",
        "--",
        fingerprintPath,
      ],
      cwd: options.cwd,
      env,
      input: "",
      timeoutMs: Math.min(remainingMs(), 30_000),
    }),
    fingerprint,
  );
}

function selectOpenclawCheckoutChallenge(
  cwd: string,
  candidates: readonly string[],
): { path: string; lineNumber: number; text: string } | undefined {
  for (const path of candidates) {
    try {
      const absolutePath = join(cwd, path);
      const stat = lstatSync(absolutePath);
      if (!stat.isFile() || stat.size > checkoutChallengeMaxBytes) continue;
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(absolutePath));
      const lines = contents.split(/\r?\n/);
      const start = lines.length > 0 ? randomInt(lines.length) : 0;
      for (let offset = 0; offset < lines.length; offset += 1) {
        const lineNumber = ((start + offset) % lines.length) + 1;
        const text = lines[lineNumber - 1]?.trim() ?? "";
        if (checkoutChallengeLine(text)) {
          return { path, lineNumber, text };
        }
      }
    } catch {
      // Unreadable candidates cannot prove checkout access; try another tracked text file.
    }
  }
  return undefined;
}

function failedCheckoutInspection(error: unknown): CodexProcessResult {
  return {
    status: 1,
    signal: null,
    error: error instanceof Error ? error : new Error(String(error)),
    stdout: "",
    stderr: "",
  };
}

function verifyCheckoutChallenge(
  result: CodexProcessResult,
  fingerprint: string,
): CodexProcessResult {
  if (result.error || result.status !== 0) return result;
  if (result.stdout.trim() !== fingerprint) {
    return {
      status: 1,
      signal: result.signal,
      error: new Error("Codex checkout inspection did not return the runner challenge."),
      stdout: "",
      stderr: result.stderr,
    };
  }
  return {
    ...result,
    stdout: "",
  };
}

function spawnResult(result: ReturnType<typeof spawnSync>): CodexProcessResult {
  return {
    status: result.status,
    signal: result.signal,
    ...(result.error ? { error: result.error } : {}),
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

function redactModelFailure(
  result: CodexProcessResult,
  model: string,
  codexHome?: string,
): CodexProcessResult {
  const redact = (value: string): string => redactInternalCodexModel(value, codexHome, [model]);
  const failed = Boolean(result.error) || result.status !== 0;
  return {
    ...result,
    ...(result.error ? { error: copyError(result.error, redact(result.error.message)) } : {}),
    stdout: failed ? redact(result.stdout) : result.stdout,
    stderr: redact(result.stderr),
  };
}

function copyError(error: Error, message: string): Error {
  const copy = new Error(message);
  copy.name = error.name;
  const code = "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  if (typeof code === "string") (copy as NodeJS.ErrnoException).code = code;
  return copy;
}

export function codexAgentArgs(options: RunAgentProcessOptions): string[] {
  const extraArgs = [...(options.codexExtraArgs ?? [])];
  const hasOrderedModelArgs = extraArgs.includes("--model");
  const hasOrderedReasoningConfig = extraArgs.some((value) =>
    /^model_reasoning_effort\s*=/.test(value),
  );
  const reasoningEffort = options.reasoningEffort?.trim();
  // A detached checkout cannot discover the trusted source project’s model.
  const modelArgs = options.localModel
    ? ["--model", options.localModel]
    : codexModelArgs(options.model);
  return [
    "exec",
    ...(hasOrderedModelArgs ? [] : modelArgs),
    ...(reasoningEffort && !hasOrderedReasoningConfig
      ? ["-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
      : []),
    ...extraArgs,
  ];
}

function openclawModel(env: NodeJS.ProcessEnv): string {
  const model = env.CLAWSWEEPER_OPENCLAW_MODEL?.trim();
  if (!model) {
    throw new Error("CLAWSWEEPER_OPENCLAW_MODEL is required when CLAWSWEEPER_RUNNER=openclaw.");
  }
  if (!/^[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*$/.test(model)) {
    throw new Error(
      "CLAWSWEEPER_OPENCLAW_MODEL must use provider/model form when CLAWSWEEPER_RUNNER=openclaw.",
    );
  }
  return model;
}

function codexOutputLastMessagePath(args: readonly string[] | undefined): string | undefined {
  if (!args) return undefined;
  const index = args.lastIndexOf("--output-last-message");
  const value = index === -1 ? undefined : args[index + 1];
  return value?.trim() || undefined;
}

function managedCodexStdoutArgs(args: readonly string[]): string[] {
  const index = args.lastIndexOf("--output-last-message");
  const withoutFile = index < 0 ? [...args] : [...args.slice(0, index), ...args.slice(index + 2)];
  return withoutFile.filter((arg) => arg !== "--json" && arg !== "--experimental-json");
}
