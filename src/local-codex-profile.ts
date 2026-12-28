import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";

import { isRecord } from "./value-coerce.js";

type Table = Record<string, unknown>;

export class ProfileError extends Error {}

function table(value: unknown): Table {
  if (!isRecord(value)) throw new ProfileError("protocol");
  return value;
}

// config/read returns typed effective settings. Keep inference and permission policy;
// instructions, hooks, history, MCP servers and repository trust belong to the operator home.
const fields = [
  "model",
  "model_provider",
  "model_context_window",
  "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "service_tier",
  "daybreak",
  "forced_login_method",
  "forced_chatgpt_workspace_id",
  "openai_base_url",
  "chatgpt_base_url",
  "allow_login_shell",
  "approval_policy",
  "approvals_reviewer",
  "sandbox_mode",
  "sandbox_workspace_write",
  "default_permissions",
  "permissions",
  "shell_environment_policy",
  "windows",
  "web_search",
  "model_catalog_json",
] as const;

function endpoint(value: unknown) {
  if (value == null) return;
  if (typeof value !== "string") throw new ProfileError("route");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProfileError("route");
  }
  if (url.username || url.password || url.search || url.hash) throw new ProfileError("route");
}

function hasEntries(value: unknown) {
  return value != null && Object.values(table(value)).some((v) => v != null);
}

export function executionPolicy(value: unknown, source: string) {
  const config = table(value);
  if (config.profile) throw new ProfileError("profile");
  const policy: Table = Object.fromEntries(
    fields.filter((k) => config[k] != null).map((k) => [k, config[k]]),
  );
  policy.cli_auth_credentials_store = config.cli_auth_credentials_store ?? "file";
  if (
    policy.cli_auth_credentials_store !== "file" &&
    policy.cli_auth_credentials_store !== "ephemeral"
  ) {
    throw new ProfileError("store");
  }
  if (policy.model_catalog_json) externalPath(source, policy.model_catalog_json, true);
  endpoint(policy.openai_base_url);
  endpoint(policy.chatgpt_base_url);
  if (config.shell_environment_policy && hasEntries(table(config.shell_environment_policy).set)) {
    throw new ProfileError("policy");
  }
  // A credentials command, header literal or URL parameter may carry a secret.
  // Preserve environment references; stop before staging anything requiring secret duplication.
  const provider = config.model_provider ?? "openai";
  if (typeof provider !== "string") throw new ProfileError("route");
  if (config.model_providers && Object.hasOwn(table(config.model_providers), provider)) {
    const info = table(table(config.model_providers)[provider]);
    if (
      info.experimental_bearer_token ||
      info.auth ||
      info.gateway_oauth ||
      info.aws ||
      hasEntries(info.http_headers) ||
      hasEntries(info.query_params)
    ) {
      throw new ProfileError("route");
    }
    for (const key of ["base_url", "model_catalog_url", "usage_url"]) endpoint(info[key]);
    if (info.credential_file) externalPath(source, info.credential_file, true);
    const allowed = new Set([
      "name",
      "base_url",
      "model_catalog_url",
      "usage_url",
      "env_key",
      "wire_api",
      "capabilities",
      "env_http_headers",
      "project_id",
      "location",
      "credential_file",
      "request_max_retries",
      "stream_max_retries",
      "stream_idle_timeout_ms",
      "websocket_connect_timeout_ms",
      "requires_openai_auth",
      "supports_websockets",
      "supports_standalone_web_search",
    ]);
    const selected: Table = {};
    for (const [key, v] of Object.entries(info)) {
      if (
        v == null ||
        key === "env_key_instructions" ||
        key === "http_headers" ||
        key === "query_params"
      )
        continue;
      if (!allowed.has(key)) throw new ProfileError("route");
      selected[key] = v;
    }
    policy.model_providers = { [provider]: selected };
  }
  for (const profile of Object.values(table(policy.permissions ?? {}))) {
    const permission = table(profile);
    for (const key of Object.keys(table(permission.filesystem ?? {}))) {
      if (key !== "glob_scan_max_depth" && !key.startsWith(":") && !isAbsolute(key))
        throw new ProfileError("policy");
    }
    for (const key of Object.keys(table(permission.workspace_roots ?? {}))) {
      if (!isAbsolute(key) && !key.startsWith(":")) throw new ProfileError("policy");
    }
    if (permission.network) {
      const network = table(permission.network);
      endpoint(network.proxy_url);
      endpoint(network.socks_url);
      if (hasEntries(network.mitm)) throw new ProfileError("policy");
    }
  }
  return policy;
}

function toml(value: unknown): string {
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(toml).join(", ") + "]";
  const entries = Object.entries(table(value)).filter(([, v]) => v != null);
  return "{ " + entries.map(([k, v]) => JSON.stringify(k) + " = " + toml(v)).join(", ") + " }";
}

function outside(root: string, path: string) {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
}

// Check the supplied spelling and each parent before following a protected input.
function externalPath(source: string, value: unknown, regular = false) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new ProfileError("location");
  try {
    const root = realpathSync.native(source);
    if (regular) {
      const target = statSync(value);
      if (!target.isFile() || target.nlink !== 1) throw new ProfileError("location");
    }
    const pending = [value];
    const visited = new Set<string>();
    while (pending.length) {
      let path = pending.pop()!;
      while (!visited.has(path)) {
        visited.add(path);
        if (!outside(root, path) || !outside(root, realpathSync.native(path)))
          throw new ProfileError("location");
        const parent = dirname(path);
        if (lstatSync(path).isSymbolicLink()) {
          const link = readlinkSync(path);
          pending.push(isAbsolute(link) ? link : parent + sep + link);
        }
        if (parent === path) break;
        path = parent;
      }
    }
  } catch {
    throw new ProfileError("location");
  }
}

export function checkOperatorHome(source: string, operator: string) {
  if (!outside(realpathSync.native(source), operator)) throw new ProfileError("location");
  externalPath(
    source,
    lstatSync(operator, { throwIfNoEntry: false }) ? operator : dirname(operator),
  );
  const rules = join(operator, "rules");
  if (lstatSync(rules, { throwIfNoEntry: false })) externalPath(source, rules);
  // Original-home config/read can bootstrap managed policy before reporting the
  // selected store. Check source-controlled links without opening any login data.
  for (const name of ["config.toml", "auth.json", "auth.lock"]) {
    const path = join(operator, name);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) continue;
    if ((!file.isFile() && !file.isSymbolicLink()) || file.nlink !== 1)
      throw new ProfileError("location");
    externalPath(source, path, true);
  }
}

export const localProfileDirectory = "codex-profiles";

export function stageLocalProfile(
  workspace: string,
  source: string,
  operator: string,
  policy: Table,
) {
  const root = realpathSync.native(source);
  const location = realpathSync.native(workspace);
  const home = realpathSync.native(operator);
  if (!outside(root, home) || !outside(root, location)) throw new ProfileError("location");
  const rules = join(home, "rules");
  try {
    if (
      readdirSync(rules, { withFileTypes: true }).some(
        (entry) => entry.isFile() && extname(entry.name) === ".rules",
      )
    )
      throw new ProfileError("rules");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const profiles = join(location, localProfileDirectory);
  mkdirSync(profiles, { recursive: true, mode: 0o700 });
  const privateHome = mkdtempSync(join(profiles, "codex-home-"));
  writeFileSync(
    join(privateHome, "config.toml"),
    Object.entries(policy)
      .map(([k, v]) => k + " = " + toml(v) + "\n")
      .join(""),
    { flag: "wx", mode: 0o600 },
  );
  if (policy.cli_auth_credentials_store === "file") {
    const auth = join(home, "auth.json");
    const lock = join(home, "auth.lock");
    const file = lstatSync(auth, { throwIfNoEntry: false });
    const mutex = lstatSync(lock, { throwIfNoEntry: false });
    if (
      (file && (!file.isFile() || file.nlink !== 1)) ||
      (mutex && (!mutex.isFile() || mutex.nlink !== 1))
    )
      throw new ProfileError("login");
    if (file) {
      // Vendor refresh replaces the resolved auth.json atomically. Its lock lives
      // at CODEX_HOME/auth.lock and must name the same inode for every writer.
      try {
        symlinkSync(auth, join(privateHome, "auth.json"), "file");
        symlinkSync(lock, join(privateHome, "auth.lock"), "file");
      } catch {
        throw new ProfileError("links");
      }
    }
  }
  return privateHome;
}
