import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type CodexEnvOptions = {
  ghToken?: string | undefined;
  preserveCodexAuth?: boolean | undefined;
};

export type CodexLoginMethod = "api" | "chatgpt";

export const PUBLIC_CODEX_MODEL = "internal";

export function codexLoginMethod(
  value = process.env.CLAWSWEEPER_CODEX_LOGIN_METHOD,
): CodexLoginMethod {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return "api";
  if (normalized === "api" || normalized === "chatgpt") return normalized;
  throw new Error(`Invalid CLAWSWEEPER_CODEX_LOGIN_METHOD: ${value}. Expected "api" or "chatgpt".`);
}

export function codexLoginConfig(value?: string): string {
  return `forced_login_method="${codexLoginMethod(value)}"`;
}

export function internalCodexModel(requestedModel: string): string {
  return process.env.CLAWSWEEPER_INTERNAL_MODEL?.trim() || requestedModel;
}

export function codexModelArgs(requestedModel: string): string[] {
  const model = String(requestedModel ?? "").trim();
  const internalModel = process.env.CLAWSWEEPER_INTERNAL_MODEL?.trim();
  if (!model || model === PUBLIC_CODEX_MODEL || (internalModel && model === internalModel))
    return [];
  return ["--model", model];
}

export function redactCodexCredentials(value: string): string {
  return value
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_OPENAI_KEY]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(
      /\b(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|GH_TOKEN|GITHUB_TOKEN)=([^\s"']+)/g,
      "$1=[REDACTED]",
    )
    .replace(
      /"((?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|GH_TOKEN|GITHUB_TOKEN))"\s*:\s*"[^"]*"/g,
      '"$1":"[REDACTED]"',
    );
}

export function redactInternalCodexModel(
  value: string | null | undefined,
  codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
  additionalModels: readonly string[] = [],
): string {
  let redacted = value ?? "";
  const configuredModels = [
    process.env.CLAWSWEEPER_INTERNAL_MODEL?.trim() ?? "",
    process.env.CLAWSWEEPER_OPENCLAW_MODEL?.trim() ?? "",
    ...additionalModels,
  ];
  const configPath = codexHome ? join(codexHome, "config.toml") : "";
  if (configPath && existsSync(configPath)) {
    const match = readFileSync(configPath, "utf8").match(
      /^\s*model\s*=\s*("(?:\\.|[^"\\])*")\s*$/m,
    );
    if (match?.[1]) {
      try {
        configuredModels.push(String(JSON.parse(match[1])).trim());
      } catch {
        // Malformed config is a Codex setup failure, not a reason to expose its contents.
      }
    }
  }
  // Replacing a prefix first would expose the remainder of a longer private ID.
  for (const model of configuredModels.filter(Boolean).sort((a, b) => b.length - a.length)) {
    redacted = redacted.replaceAll(model, "[REDACTED_INTERNAL_MODEL]");
  }
  return redacted.replace(
    /(Rate limit reached for\s+)\S+(?=\s+(?:\(for limit\b|on (?:tokens|requests) per min\b))/gi,
    "$1[REDACTED_INTERNAL_MODEL]",
  );
}

export function copyCodexEnvironment(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return { ...env };
  // A plain object loses Windows' case-insensitive lookup. Node passes the
  // lexicographically first spelling to the child when several names collide.
  const copy: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env).sort()) {
    const name = key.toUpperCase();
    if (!Object.hasOwn(copy, name)) copy[name] = env[key];
  }
  return copy;
}

export function codexEnv(options: CodexEnvOptions = {}): NodeJS.ProcessEnv {
  const env = copyCodexEnvironment(process.env);
  const ghToken = options.ghToken?.trim();
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.REPO_TOKEN;
  delete env.COMMIT_SWEEPER_TARGET_GH_TOKEN;
  delete env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN;
  delete env.CLAWSWEEPER_APP_ID;
  delete env.CLAWSWEEPER_APP_PRIVATE_KEY;
  delete env.CLAWSWEEPER_CRABFLEET_AGENT_TOKEN;
  delete env.CLAWSWEEPER_CRABFLEET_SERVICE_TOKEN;
  delete env.CLAWSWEEPER_CRABFLEET_RUNNER_PTY_URL;
  delete env.CLAWSWEEPER_CRABFLEET_WORK_STATE_URL;
  for (const key of Object.keys(env)) {
    // Keep trusted preparation's process-local Git overrides out of model subprocesses.
    if (/^GIT_CONFIG_(COUNT|PARAMETERS|(KEY|VALUE)_\d+)$/i.test(key)) delete env[key];
    if (/^CLAWSWEEPER_.*GH_TOKEN$/.test(key)) delete env[key];
  }
  if (!options.preserveCodexAuth) {
    if (env.CLAWSWEEPER_RUNNER !== "openclaw") delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
    delete env.CODEX_ACCESS_TOKEN;
  }
  delete env.CLAWSWEEPER_INTERNAL_MODEL;
  if (ghToken) env.GH_TOKEN = ghToken;
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

export function untrustedCodexEnv(options: CodexEnvOptions = {}): NodeJS.ProcessEnv {
  const env = codexEnv(options);
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAWSWEEPER_ACTION_LEDGER_") || key.startsWith("EXACT_REVIEW_"))
      delete env[key];
  }
  return env;
}
