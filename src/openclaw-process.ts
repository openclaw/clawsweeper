import { resolveSpawnCommand } from "./command.js";
import { offlineLfsEnvironment } from "./clawsweeper-review-lfs.js";
import { isRecord } from "./value-coerce.js";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizedOutputFileBytes, normalizedTailBytes } from "./codex-output-capture.js";
import type { CodexProcessResult } from "./codex-process.js";

const OPENCLAW_PROCESS_WORKER_PATH = fileURLToPath(
  new URL("./openclaw-process-worker.js", import.meta.url),
);
const OPENCLAW_READ_RECEIPT_PLUGIN_ID = "clawsweeper-read-receipt";
const OPENCLAW_READ_RECEIPT_PLUGIN_PATH = fileURLToPath(
  new URL(`./${OPENCLAW_READ_RECEIPT_PLUGIN_ID}/`, import.meta.url),
);
const STDERR_FAILURE_TAIL_BYTES = 8 * 1024;

interface SerializedProcessResult {
  sandboxCleanupComplete?: boolean;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: { message: string; code?: string };
  stdout: string;
  stderr: string;
}

export interface OpenClawProcessOptions {
  label: string;
  prompt: string;
  model: string;
  reasoningEffort?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  tailBytes?: number;
  outputFileBytes?: number;
  stdoutPath?: string;
  stderrPath?: string;
  detached?: boolean;
  localReview?: boolean;
  sandboxOpenClaw?: boolean;
  checkoutInspection?: { expectedText: string; expectedPath: string };
}

export function runOpenclawProcess(options: OpenClawProcessOptions): CodexProcessResult {
  const stateDir = mkdtempSync(join(tmpdir(), "clawsweeper-openclaw-process-"));
  const sandboxed =
    options.sandboxOpenClaw === true || options.model.trim().startsWith("github-copilot/");
  const retainedSandboxWorkspace = sandboxed
    ? options.env.CLAWSWEEPER_PROOF_SCRATCH_DIR
    : undefined;
  const sandboxRoot = sandboxed
    ? retainedSandboxWorkspace || mkdtempSync(join(tmpdir(), "clawsweeper-tool-sandbox-"))
    : undefined;
  let sandboxEnv: NodeJS.ProcessEnv | undefined;
  let sandboxCleanupComplete = false;
  const configPath = join(stateDir, "openclaw.json");
  const promptPath = join(stateDir, "prompt.md");
  const workerOptionsPath = join(stateDir, "worker-options.json");
  const resultPath = join(stateDir, "result.json");
  const stdoutPath = options.stdoutPath ?? join(stateDir, "stdout.log");
  const stderrPath = options.stderrPath ?? join(stateDir, "stderr.log");
  const receiptPath = join(stateDir, "read-receipt.jsonl");
  let cleanupError: Error | undefined;
  const result = (() => {
    try {
      const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1_000));
      writeFileSync(
        configPath,
        `${JSON.stringify(openclawConfig(options, timeoutSeconds, sandboxRoot))}\n`,
        {
          encoding: "utf8",
          mode: 0o600,
        },
      );
      writeFileSync(
        promptPath,
        sandboxed
          ? `${options.prompt}\n\nAll tools are sandboxed with no network or host access. The reviewed checkout is read-only at /review (host path ${options.cwd}); leave exec workdir unset to use the default private /workspace; address checkout files by /review/... or use git -C /review within commands. For the checkout inspection, read /review/<the requested relative path>. Proof scratch is the private writable /workspace directory; generated files are retained beneath the host proof-scratch directory. Use /workspace rather than the host proof-scratch path. Prepared proof inputs, when provided, are read-only at /proof; use their /proof paths rather than host paths. Do not use host exec or elevated execution.${!options.checkoutInspection && options.prompt.includes("\n## Output schema\n") ? "\n\nReturn only the requested JSON object with no Markdown or surrounding commentary." : ""}`
          : options.prompt,
        { encoding: "utf8", mode: 0o600 },
      );
      const sessionId = openclawSessionId(options.label);
      const args = [
        "agent",
        "--local",
        "--agent",
        "main",
        "--session-id",
        sessionId,
        "--model",
        options.model,
        "--message-file",
        promptPath,
        "--timeout",
        String(timeoutSeconds),
        "--json",
      ];
      const thinking = options.reasoningEffort?.trim();
      if (thinking) args.splice(args.length - 1, 0, "--thinking", thinking);
      const childEnv: NodeJS.ProcessEnv = {
        ...pickEnv(options.env, OPENCLAW_CHILD_ENV_ALLOWLIST),
        ...providerEnvironment(options),
        ...(options.detached ? offlineLfsEnvironment : {}),
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_WORKSPACE_DIR: options.cwd,
        ...(options.checkoutInspection ? { CLAWSWEEPER_OPENCLAW_RECEIPT_PATH: receiptPath } : {}),
      };
      sandboxEnv = childEnv;
      writeFileSync(
        workerOptionsPath,
        JSON.stringify({
          args,
          ...(sandboxed ? { cleanupSandbox: true } : {}),
          command: options.env.CLAWSWEEPER_OPENCLAW_BIN?.trim() || "openclaw",
          timeoutMs: options.timeoutMs,
          resultPath,
          stdoutPath,
          stderrPath,
          tailBytes: normalizedTailBytes(options.tailBytes),
          maxOutputFileBytes: normalizedOutputFileBytes(options.outputFileBytes),
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      const worker = spawnSync(
        process.execPath,
        [OPENCLAW_PROCESS_WORKER_PATH, workerOptionsPath],
        {
          cwd: options.cwd,
          env: childEnv,
          stdio: "ignore",
          timeout: options.timeoutMs + (sandboxed ? 45_000 : 10_000),
        },
      );
      if (!existsSync(resultPath)) {
        if (worker.error) return failedResult(worker.error, worker.status, worker.signal);
        return failedResult(
          new Error(
            `OpenClaw process worker failed with exit ${worker.status ?? "unknown"} and did not write a result.`,
          ),
          worker.status,
          worker.signal,
        );
      }
      const serialized: SerializedProcessResult = JSON.parse(readFileSync(resultPath, "utf8"));
      sandboxCleanupComplete = serialized.sandboxCleanupComplete === true;
      const processResult = deserializeResult(serialized);
      if (worker.error) return { ...processResult, error: worker.error };
      return normalizeOpenclawResult(
        processResult,
        readFileSync(stdoutPath, "utf8"),
        options.checkoutInspection,
        {
          cwd: options.cwd,
          ...(sandboxed ? { sandboxCheckoutRoot: "/review" } : {}),
          // Inspect these before the isolated state directory is removed. The
          // receipt plugin writes the first; OpenClaw releases that store
          // sessions as JSONL files also keep the explicit session at the second.
          transcriptPaths: [
            receiptPath,
            join(stateDir, "agents", "main", "sessions", `${sessionId}.jsonl`),
          ],
        },
      );
    } catch (error) {
      return failedResult(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (sandboxRoot && sandboxEnv && !sandboxCleanupComplete) {
        try {
          const invocation = resolveSpawnCommand(
            options.env.CLAWSWEEPER_OPENCLAW_BIN?.trim() || "openclaw",
            ["sandbox", "recreate", "--all", "--force"],
            { cwd: options.cwd, env: sandboxEnv },
          );
          const cleanup = spawnSync(invocation.command, invocation.args, {
            windowsHide: true,
            ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            cwd: options.cwd,
            env: sandboxEnv,
            encoding: "utf8",
            timeout: 30_000,
          });
          sandboxCleanupComplete = !cleanup.error && cleanup.status === 0;
        } catch {
          sandboxCleanupComplete = false;
        }
        if (!sandboxCleanupComplete) {
          cleanupError = new Error("OpenClaw sandbox cleanup failed; review result rejected.");
          console.error(`[review] OpenClaw sandbox cleanup state retained locally at ${stateDir}`);
        }
      }
      if (cleanupError) {
        for (const path of [
          configPath,
          promptPath,
          workerOptionsPath,
          resultPath,
          receiptPath,
          join(stateDir, "stdout.log"),
          join(stateDir, "stderr.log"),
        ])
          rmSync(path, { force: true });
      } else {
        rmSync(stateDir, { recursive: true, force: true });
        if (sandboxRoot && !retainedSandboxWorkspace)
          rmSync(sandboxRoot, { recursive: true, force: true });
      }
    }
  })();
  return cleanupError ? failedResult(cleanupError, 1) : result;
}

export function parseOpenclawJsonEnvelope(
  stdout: string,
  stderr = "",
): { text: string; failure?: Error } {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return {
      text: "",
      failure: new Error(
        `OpenClaw exited successfully but produced invalid JSON.${boundedStderrDetail(stderr)}`,
      ),
    };
  }
  if (!isRecord(envelope)) {
    return { text: "", failure: new Error("OpenClaw JSON output must be an object.") };
  }
  const result = isRecord(envelope.result) ? envelope.result : envelope;
  const payloads = Array.isArray(result.payloads) ? result.payloads : [];
  const text = payloads
    .filter(isRecord)
    .map((payload) => (typeof payload.text === "string" ? payload.text : ""))
    .filter(Boolean)
    .join("\n");
  const failureDetail = openclawFailureDetail(envelope, result, payloads);
  return {
    text,
    ...(failureDetail ? { failure: new Error(`OpenClaw agent failed: ${failureDetail}`) } : {}),
  };
}

function openclawConfig(
  { env, cwd, model: selectedModel, localReview, checkoutInspection }: OpenClawProcessOptions,
  timeoutSeconds: number,
  sandboxRoot?: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    agents: {
      defaults: {
        skipBootstrap: true,
        // Local policy comes from pinned Git; challenges verify a specific read.
        // Hosted inference still needs its normal bootstrap in a detached PR checkout.
        ...(localReview || checkoutInspection ? { contextInjection: "never" } : {}),
        sandbox: sandboxRoot
          ? {
              mode: "all",
              backend: "docker",
              scope: "session",
              workspaceAccess: "none",
              workspaceRoot: sandboxRoot,
              docker: {
                image: "openclaw-sandbox:trixie-slim",
                network: "none",
                readOnlyRoot: true,
                capDrop: ["ALL"],
                env: {},
                binds: [
                  `${resolve(cwd)}:/review:ro`,
                  ...(env.CLAWSWEEPER_PROOF_INPUT_DIR
                    ? [`${resolve(env.CLAWSWEEPER_PROOF_INPUT_DIR)}:/proof:ro`]
                    : []),
                ],
              },
              browser: { enabled: false, allowHostControl: false },
            }
          : { mode: "off" },
        timeoutSeconds,
      },
    },
    // Each job gets a fresh, discarded state directory, so memory has nothing to
    // recall; left on, it syncs the workspace and session through an embeddings
    // API, and that pending work can fail the CLI after the turn has finished.
    plugins: {
      slots: { memory: "none" },
      ...(checkoutInspection
        ? {
            load: { paths: [OPENCLAW_READ_RECEIPT_PLUGIN_PATH] },
            entries: { [OPENCLAW_READ_RECEIPT_PLUGIN_ID]: { enabled: true } },
          }
        : {}),
    },
    tools: checkoutInspection
      ? {
          allow: ["read"],
          fs: { workspaceOnly: true },
          exec: { host: "gateway", mode: "deny" },
        }
      : {
          profile: "coding",
          fs: { workspaceOnly: true },
          exec: { host: "gateway", mode: "full" },
        },
  };
  if (sandboxRoot) {
    const allow = checkoutInspection
      ? ["read"]
      : ["read", "exec", "process", "write", "edit", "apply_patch"];
    config.tools = {
      allow,
      fs: { workspaceOnly: false },
      exec: { host: "sandbox", mode: checkoutInspection ? "deny" : "full" },
      elevated: { enabled: false },
      sandbox: { tools: { allow } },
    };
  }
  const providersJson = env.CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON?.trim();
  if (!providersJson) {
    const builtin = builtinProviderBlock(selectedModel.trim());
    if (builtin) config.models = { mode: "merge", providers: builtin };
    return config;
  }
  let providers: unknown;
  try {
    providers = JSON.parse(providersJson);
  } catch {
    throw new Error("CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON must be valid JSON.");
  }
  if (!isRecord(providers)) {
    throw new Error("CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON must be a JSON object.");
  }
  // OpenClaw config validation requires models[].name; default it to the id so
  // provider blocks stay minimal.
  const selectedProvider = selectedModel.trim().split("/", 1)[0]!;
  providers = Object.fromEntries(
    Object.entries(providers).filter(([name]) => name === selectedProvider),
  );
  for (const provider of Object.values(providers as Record<string, unknown>)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (isRecord(model) && typeof model.id === "string" && model.name === undefined) {
        model.name = model.id;
      }
    }
  }
  config.models = { mode: "merge", providers };
  return config;
}

function normalizeOpenclawResult(
  processResult: CodexProcessResult,
  completeStdout: string,
  checkoutInspection?: { expectedText: string; expectedPath: string },
  receipt?: { cwd: string; transcriptPaths: string[]; sandboxCheckoutRoot?: string },
): CodexProcessResult {
  if (processResult.error || processResult.status !== 0) return processResult;
  const parsed = parseOpenclawJsonEnvelope(completeStdout, processResult.stderr);
  if (!parsed.failure) {
    if (!checkoutInspection) return { ...processResult, stdout: parsed.text };
    if (parsed.text.trim() !== checkoutInspection.expectedText) {
      return failedInspectionResult(
        processResult,
        "OpenClaw checkout inspection did not return the runner challenge.",
      );
    }
    // The runtime-owned session receipt binds the successful read to the
    // host-selected tracked path, whose expected line never enters the prompt.
    if (
      !receipt ||
      !hasSuccessfulReadReceipt({
        ...receipt,
        expectedPath: checkoutInspection.expectedPath,
      })
    ) {
      return failedInspectionResult(
        processResult,
        "OpenClaw checkout inspection did not read the exact challenged path.",
      );
    }
    return { ...processResult, stdout: "" };
  }
  if (/\btimeout\b/i.test(parsed.failure.message)) {
    (parsed.failure as NodeJS.ErrnoException).code = "ETIMEDOUT";
  }
  return { ...processResult, status: 1, error: parsed.failure, stdout: parsed.text };
}

function hasSuccessfulReadReceipt(options: {
  cwd: string;
  transcriptPaths: string[];
  expectedPath: string;
  sandboxCheckoutRoot?: string;
}): boolean {
  const transcriptPath = options.transcriptPaths.find((path) => existsSync(path));
  if (!transcriptPath) return false;
  let transcript: string;
  try {
    transcript = readFileSync(transcriptPath, "utf8");
  } catch {
    return false;
  }
  const readCalls = new Map<string, { matchesExpectedPath: boolean; resolved: boolean }>();
  let challengedReadSucceeded = false;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isRecord(entry) || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        if (
          block.name !== "read" ||
          typeof block.id !== "string" ||
          !isRecord(block.arguments) ||
          typeof block.arguments.path !== "string" ||
          readCalls.has(block.id)
        ) {
          return false;
        }
        readCalls.set(block.id, {
          matchesExpectedPath:
            resolve(options.cwd, block.arguments.path) ===
              resolve(options.cwd, options.expectedPath) ||
            (options.sandboxCheckoutRoot !== undefined &&
              resolve(block.arguments.path) ===
                resolve(options.sandboxCheckoutRoot, options.expectedPath)),
          resolved: false,
        });
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    if (message.toolName !== "read" || typeof message.toolCallId !== "string") return false;
    const call = readCalls.get(message.toolCallId);
    if (!call || call.resolved || message.isError !== false) return false;
    call.resolved = true;
    if (call.matchesExpectedPath) challengedReadSucceeded = true;
  }
  return challengedReadSucceeded && [...readCalls.values()].every((call) => call.resolved);
}

function failedInspectionResult(
  processResult: CodexProcessResult,
  message: string,
): CodexProcessResult {
  return { ...processResult, status: 1, error: new Error(message), stdout: "" };
}

function openclawFailureDetail(
  envelope: Record<string, unknown>,
  result: Record<string, unknown>,
  payloads: unknown[],
): string {
  const meta = isRecord(result.meta) ? result.meta : {};
  const errors = [
    detailText(meta.error),
    detailText(result.error),
    detailText(envelope.error),
  ].filter(Boolean);
  if (errors.length > 0) return errors.join("; ");
  const errorPayload = payloads.filter(isRecord).find((payload) => payload.isError === true);
  if (errorPayload) {
    return detailText(errorPayload.text) || detailText(errorPayload.error) || "error payload";
  }
  const stopReason = [meta.stopReason, result.stopReason, envelope.stopReason]
    .find((value) => typeof value === "string")
    ?.toString()
    .trim();
  if (stopReason && /^(?:timeout|timed_out|error|aborted)$/i.test(stopReason)) {
    return `stop reason ${stopReason}`;
  }
  if (meta.aborted === true) return "agent run was aborted";
  const executionTrace = isRecord(meta.executionTrace) ? meta.executionTrace : {};
  if (
    executionTrace.exhausted === true ||
    meta.fallbackExhaustedFailure === true ||
    result.fallbackExhaustedFailure === true
  ) {
    const attempts = Array.isArray(executionTrace.attempts) ? executionTrace.attempts : [];
    const lastAttempt = attempts.filter(isRecord).at(-1);
    return lastAttempt
      ? `all model fallbacks were exhausted: ${detailText(lastAttempt)}`
      : "all model fallbacks were exhausted";
  }
  if (
    typeof envelope.status === "string" &&
    !["ok", "completed", "success"].includes(envelope.status)
  ) {
    return detailText(envelope.summary) || `status ${envelope.status}`;
  }
  return "";
}

function detailText(value: unknown): string {
  if (typeof value === "string") return value.trim().slice(0, 2_000);
  if (value === true) return "reported an error";
  if (!isRecord(value)) return "";
  for (const key of ["message", "errorMessage", "detail", "reason"]) {
    const nested = value[key];
    if (typeof nested === "string" && nested.trim()) return nested.trim().slice(0, 2_000);
  }
  return "reported an error";
}

const OPENCLAW_CHILD_ENV_ALLOWLIST = [
  // Base OS/tooling surface the CLI needs to run.
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TERM",
  "NODE_OPTIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const PROVIDER_CREDENTIALS: Record<string, readonly string[]> = {
  "github-copilot": ["COPILOT_GITHUB_TOKEN", "COPILOT_GITHUB_DOMAIN"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  xai: ["XAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  kimi: ["KIMI_API_KEY"],
  "kimi-coding": ["KIMI_API_KEY", "KIMICODE_API_KEY"],
  moonshot: ["MOONSHOT_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  zai: ["ZAI_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
};

function providerEnvironment({ model, env }: OpenClawProcessOptions): NodeJS.ProcessEnv {
  const provider = model.trim().split("/", 1)[0]!;
  const names = new Set(PROVIDER_CREDENTIALS[provider] ?? []);
  const providersJson = env.CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON?.trim();
  if (providersJson) {
    const providers: unknown = JSON.parse(providersJson);
    const selected = isRecord(providers) ? providers[provider] : undefined;
    if (isRecord(selected) && typeof selected.apiKey === "string") {
      const reference = /^\$\{([A-Z][A-Z0-9_]*_API_KEY)\}$/.exec(selected.apiKey);
      names.clear();
      if (reference?.[1]) names.add(reference[1]);
    }
  }
  const picked: NodeJS.ProcessEnv = {};
  for (const name of names) if (env[name] !== undefined) picked[name] = env[name];
  if (names.has("OPENAI_API_KEY") && !picked.OPENAI_API_KEY && env.CLAWSWEEPER_OPENCLAW_OPENAI_KEY)
    picked.OPENAI_API_KEY = env.CLAWSWEEPER_OPENCLAW_OPENAI_KEY;
  return picked;
}

// OpenClaw's own secrets share its prefix, for example OPENCLAW_GATEWAY_TOKEN and
// OPENCLAW_GATEWAY_PASSWORD on a host that also runs a Gateway.
const OPENCLAW_CREDENTIAL_NAME = /_(?:TOKEN|PASSWORD|SECRET|API_KEY|PRIVATE_KEY)$/;

function pickEnv(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    // OPENCLAW_* carries operational controls (log level, test hooks), never
    // workflow or OpenClaw credentials; everything else must be explicitly allowlisted.
    const openclawControl = name.startsWith("OPENCLAW_") && !OPENCLAW_CREDENTIAL_NAME.test(name);
    if (
      value !== undefined &&
      (names.some((allowed) => allowed.toLowerCase() === name.toLowerCase()) || openclawControl)
    ) {
      picked[name] = value;
    }
  }
  return picked;
}

// Kimi Code (api.kimi.com/coding) works with released openclaw versions that
// predate the bundled kimi provider plugin, but only via explicit provider
// config. Ship those defaults so `kimi/...` models run without extra setup.
// Verified 2026-07-25: kimi-for-coding needs maxTokens above the runtime
// default or reasoning-heavy turns die on the output cap; k3 limits are from
// the Kimi Code catalog (1M context, 131072 max output).
const BUILTIN_PROVIDERS = {
  kimi: {
    baseUrl: "https://api.kimi.com/coding/",
    apiKey: "${KIMI_API_KEY}",
    api: "anthropic-messages",
    models: [
      { id: "kimi-for-coding", name: "Kimi Code", contextWindow: 262144, maxTokens: 65536 },
      { id: "k3", name: "Kimi K3", contextWindow: 1048576, maxTokens: 131072 },
    ],
  },
  // Cerebras Code plans serve the GLM coding model at ~1000 tok/s; validated
  // live 2026-07-25 (474 tok/s wall including network, E2E tool run in 5s).
  // zai-glm-4.7 deprecates 2026-08-17 — update the id when Cerebras swaps in
  // its successor.
  cerebras: {
    baseUrl: "https://api.cerebras.ai/v1",
    apiKey: "${CEREBRAS_API_KEY}",
    api: "openai-completions",
    models: [{ id: "zai-glm-4.7", name: "Z.ai GLM 4.7", contextWindow: 128000, maxTokens: 8192 }],
  },
  // Z.AI GLM Coding Plan keys only authorize the coding endpoint — the general
  // paas endpoint rejects them with error 1113. Validated live 2026-07-25
  // (~51 tok/s, E2E tool run in 16s).
  zai: {
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    apiKey: "${ZAI_API_KEY}",
    api: "openai-completions",
    models: [{ id: "glm-5.2", name: "GLM-5.2", contextWindow: 1000000, maxTokens: 131072 }],
  },
} as const;

function builtinProviderBlock(model: string): Record<string, unknown> | undefined {
  const provider = model.split("/", 1)[0] as keyof typeof BUILTIN_PROVIDERS;
  const block = BUILTIN_PROVIDERS[provider];
  if (!block) return undefined;
  return structuredClone({ [provider]: block }) as unknown as Record<string, unknown>;
}

function boundedStderrDetail(stderr: string): string {
  const tail = Buffer.from(stderr).subarray(-STDERR_FAILURE_TAIL_BYTES).toString("utf8").trim();
  return tail ? ` OpenClaw stderr: ${tail}` : "";
}

function openclawSessionId(label: string): string {
  const safeLabel = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 48);
  return `${safeLabel || "clawsweeper"}-${randomUUID()}`;
}

function failedResult(
  error: Error,
  status: number | null = null,
  signal: NodeJS.Signals | null = null,
): CodexProcessResult {
  return { status, signal, error, stdout: "", stderr: "" };
}

function deserializeResult(value: SerializedProcessResult): CodexProcessResult {
  return {
    status: value.status,
    signal: value.signal,
    ...(value.error ? { error: deserializeError(value.error) } : {}),
    stdout: value.stdout,
    stderr: value.stderr,
  };
}

function deserializeError(value: { message: string; code?: string }): Error {
  const error = new Error(value.message);
  if (value.code) (error as NodeJS.ErrnoException).code = value.code;
  return error;
}
