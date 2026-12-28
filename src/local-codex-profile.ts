import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  type Stats,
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

// Codex gates profile network controls separately from the permission table.
// Credential maps and nonportable socket rules cannot be staged in a private home.
function networkProxy(value: unknown) {
  if (typeof value === "boolean") return value;
  const options = table(value);
  const accepted = new Set([
    "enabled",
    "proxy_url",
    "enable_socks5",
    "transparent_tcp",
    "socks_url",
    "enable_socks5_udp",
    "allow_upstream_proxy",
    "dangerously_allow_non_loopback_proxy",
    "dangerously_allow_all_unix_sockets",
    "mode",
    "domains",
    "credential_broker",
    "allow_local_binding",
  ]);
  for (const [key, setting] of Object.entries(options)) {
    if (setting != null && !accepted.has(key)) throw new ProfileError("policy");
  }
  endpoint(options.proxy_url);
  endpoint(options.socks_url);
  return options;
}

export function executionPolicy(value: unknown, source: string) {
  const config = table(value);
  if (config.profile) throw new ProfileError("profile");
  const policy: Table = Object.fromEntries(
    fields.filter((k) => config[k] != null).map((k) => [k, config[k]]),
  );
  const features = table(config.features ?? {});
  const preserved: Table = {};
  if (features.network_proxy != null)
    preserved.network_proxy = networkProxy(features.network_proxy);
  for (const key of [
    "credential_masking",
    "prefer_mxc",
    "respect_system_proxy",
    "shell_tool",
    "system_proxy_fallback",
  ]) {
    const setting = features[key];
    if (setting == null) continue;
    if (typeof setting !== "boolean") throw new ProfileError("policy");
    preserved[key] = setting;
  }
  if (Object.keys(preserved).length) policy.features = preserved;
  // A legacy backend can first create the Windows table here. Codex then reads
  // its unset allow_mxc back as null, although TOML has no null value.
  const windows = { ...table(policy.windows ?? {}) };
  if (windows.allow_mxc === null) {
    delete windows.allow_mxc;
    policy.windows = windows;
  }
  if (windows.sandbox == null) {
    if (features.elevated_windows_sandbox === true)
      policy.windows = { ...windows, sandbox: "elevated" };
    else if (
      features.experimental_windows_sandbox === true ||
      features.enable_experimental_windows_sandbox === true
    )
      policy.windows = { ...windows, sandbox: "unelevated" };
  }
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

function checkFileEntry(entry: Stats, allowSymlink: boolean) {
  if (!entry.isFile() && !(allowSymlink && entry.isSymbolicLink()))
    throw new ProfileError("filetype");
  if (entry.nlink !== 1) throw new ProfileError("hardlinks");
}

// Check the supplied spelling and each parent before following a protected input.
function externalPath(source: string, value: unknown, regular = false) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new ProfileError("location");
  try {
    const root = realpathSync.native(source);
    if (regular) checkFileEntry(statSync(value), false);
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
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    throw new ProfileError("unresolved");
  }
}

function externalFile(source: string, path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  checkFileEntry(entry, true);
  externalPath(source, path, true);
  return realpathSync.native(path);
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
  for (const name of ["config.toml", "auth.json", "auth.lock"])
    externalFile(source, join(operator, name));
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
    const auth = externalFile(source, join(home, "auth.json"));
    const operatorLock = join(home, "auth.lock");
    const lock = externalFile(source, operatorLock) ?? operatorLock;
    if (auth) {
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
