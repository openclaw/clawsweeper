import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnCodex, terminateCodexProcessTree } from "./codex-spawn.js";
import { asRecord, isRecord } from "./value-coerce.js";
import {
  checkOperatorHome,
  executionPolicy,
  ProfileError,
  stageLocalProfile,
} from "./local-codex-profile.js";

const source = process.argv[2]!;

function configFailure(message: unknown) {
  // Upstream error details can include TOML, operator paths and credentials.
  const header = typeof message === "string" ? message.slice(0, 4096).split(/[\r\n]/, 1)[0]! : "";
  const position =
    /TOML parse error at line ([1-9]\d{0,6}), column ([1-9]\d{0,6})\b/i.exec(header) ??
    /config\.toml:([1-9]\d{0,6}):([1-9]\d{0,6}):/.exec(header);
  if (position) return "config " + position[1] + " " + position[2];
  return /config(?:uration|\.toml)|TOML parse error/i.test(header) ? "config" : undefined;
}

type Reply = Record<string, unknown>;
const methods = {
  initialize: "initialize",
  "project config": "config/read",
  "effective config": "config/read",
  requirements: "configRequirements/read",
} as const;
type Request = (phase: keyof typeof methods, params: unknown) => Promise<Reply>;

async function withServer<T>(
  role: "original" | "staged",
  env: NodeJS.ProcessEnv,
  run: (request: Request, initialized: Reply) => Promise<T>,
): Promise<T> {
  let child: ReturnType<typeof spawnCodex>;
  try {
    child = spawnCodex(["app-server", "--listen", "stdio://"], { cwd: process.cwd(), env });
  } catch {
    throw new ProfileError("launcher");
  }
  let reason: string | undefined;
  let closed = false;
  const abort = (error: string) => {
    reason ??= error;
    if (!closed) terminateCodexProcessTree(child, "SIGKILL");
  };
  const interrupted = () => abort("interrupted");
  let phase: keyof typeof methods | "close" = "initialize";
  const timer = setTimeout(() => abort(`timeout ${role} ${phase}`), 10_000);
  process.on("SIGTERM", interrupted);
  process.on("SIGINT", interrupted);
  child.on("error", () => abort("launcher"));
  child.stdin.on("error", () => abort("exit"));
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", (code) => {
      closed = true;
      resolve(code);
    }),
  );
  let stderr = "";
  let received = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.subarray(0, 4096 - stderr.length).toString();
  });
  child.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > 8 * 1024 * 1024) abort("limit");
  });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  let id = 0;
  const request: Request = async (nextPhase, params) => {
    phase = nextPhase;
    const method = methods[phase];
    send({ id: ++id, method, params });
    while (true) {
      const { done, value } = await lines.next();
      if (done || reason) throw new ProfileError(reason ?? configFailure(stderr) ?? "exit");
      const response = JSON.parse(value);
      if (response.id === undefined) continue;
      if (response.id !== id) throw new ProfileError("protocol");
      if (response.error)
        throw new ProfileError(
          response.error.code === -32601
            ? "unsupported"
            : (configFailure(response.error.message) ??
                (method === "initialize" ? "initialize" : "config")),
        );
      if (!isRecord(response.result)) throw new ProfileError("protocol");
      return response.result;
    }
  };
  try {
    const initialized = await request("initialize", {
      clientInfo: { name: "clawsweeper", version: "1" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized", params: {} });
    const value = await run(request, initialized);
    phase = "close";
    child.stdin.end();
    if ((await exited) !== 0 || reason) throw new ProfileError(reason ?? "exit");
    return value;
  } catch (error) {
    abort(error instanceof ProfileError ? error.message : "protocol");
    child.stdin.destroy();
    await exited;
    throw new ProfileError(reason);
  } finally {
    clearTimeout(timer);
    reader.close();
    process.off("SIGTERM", interrupted);
    process.off("SIGINT", interrupted);
  }
}

function projectSettings(config: unknown) {
  if (!isRecord(config)) throw new ProfileError("protocol");
  const values = config.project_doc_fallback_filenames ?? [];
  if (!Array.isArray(values) || !values.every((v) => typeof v === "string"))
    throw new ProfileError("protocol");
  const fallbacks = [...new Set<string>(values)].filter(
    (name) =>
      name &&
      name !== "." &&
      name !== ".." &&
      !name.includes("\0") &&
      !name.includes("/") &&
      (process.platform !== "win32" || !(name.includes(":") || name.includes("\\"))) &&
      name !== "AGENTS.md" &&
      name !== "AGENTS.override.md",
  );
  if (fallbacks.length > 64 || Buffer.byteLength(JSON.stringify(fallbacks)) > 4096)
    throw new ProfileError("limit");
  const model = config.model ?? null;
  if (
    model != null &&
    (typeof model !== "string" || model.includes("\0") || Buffer.byteLength(model) > 1024)
  )
    throw new ProfileError("protocol");
  return { fallbacks, model: model?.trim() || null };
}

async function authority(request: Request) {
  // With cwd omitted, the vendor config loader does not add ANY project layers.
  const result = await request("effective config", { includeLayers: false, excludeOrigins: false });
  if (!isRecord(result.origins)) throw new ProfileError("protocol");
  for (const origin of Object.values(result.origins)) {
    const name = asRecord(asRecord(origin).name);
    if (name.type === "user" && name.profile) throw new ProfileError("profile");
  }
  const policy = executionPolicy(result.config, source);
  const managed = await request("requirements", null);
  if (!Object.hasOwn(managed, "requirements")) throw new ProfileError("protocol");
  return { policy, requirements: managed.requirements };
}

try {
  const configured = process.env.CODEX_HOME || join(homedir(), ".codex");
  checkOperatorHome(source, configured);
  const original = await withServer("original", process.env, async (request, initialized) => {
    const operator = initialized.codexHome;
    if (typeof operator !== "string") throw new ProfileError("protocol");
    // A forwarding launcher can select another home. Check its inputs before
    // asking that server to resolve project settings or managed requirements.
    if (operator !== configured) checkOperatorHome(source, operator);
    const project = await request("project config", {
      cwd: source,
      includeLayers: false,
      excludeOrigins: true,
    });
    const settings = projectSettings(project.config);
    const effective = await authority(request);
    const home = stageLocalProfile(process.cwd(), source, operator, effective.policy);
    return { settings, effective, home };
  });
  await withServer(
    "staged",
    { ...process.env, CODEX_HOME: original.home },
    async (request, initialized) => {
      if (
        typeof initialized.codexHome !== "string" ||
        realpathSync.native(initialized.codexHome) !== realpathSync.native(original.home) ||
        !isDeepStrictEqual(await authority(request), original.effective)
      )
        throw new ProfileError("parity");
    },
  );
  process.stdout.write(
    JSON.stringify({ ...original.settings, localCodexEnv: { CODEX_HOME: original.home } }),
  );
} catch (error) {
  process.stdout.write(error instanceof ProfileError ? error.message : "protocol");
  process.exitCode = 1;
}
