import { createInterface } from "node:readline";
import { writeSync } from "node:fs";
import { spawnCodex, terminateCodexProcessTree } from "./codex-spawn.js";

const source = process.argv[2]!;
function launch() {
  try {
    return spawnCodex(["app-server", "--listen", "stdio://"], {
      cwd: process.cwd(),
      env: process.env,
    });
  } catch {
    // The Windows command resolver can fail before a ChildProcess exists.
    writeSync(1, "launcher");
    process.exit(1);
  }
}
const child = launch();
const lines = createInterface({ input: child.stdout });
let phase: "initialize" | "config" | "done" = "initialize";
let settings: { fallbacks: string[]; model: string | null } | undefined;
let failure: string | undefined;
const stop = (reason = "protocol") => {
  if (failure) return;
  failure = reason;
  terminateCodexProcessTree(child, "SIGKILL");
  child.stdin.destroy();
  lines.close();
};
const timeout = setTimeout(() => stop("timeout"), 10_000);
process.on("SIGTERM", () => stop("interrupted"));
process.on("SIGINT", () => stop("interrupted"));
child.on("error", () => stop("launcher"));
child.stdin.on("error", () => stop("exit"));
let stderrPrefix = "";
child.stderr.on("data", (chunk: Buffer) => {
  if (stderrPrefix.length < 4096)
    stderrPrefix += chunk.subarray(0, 4096 - stderrPrefix.length).toString();
});
// Codex can include TOML source and operator paths. Only numeric positions
// from the diagnostic header may cross the worker boundary.
function configFailure(message: unknown) {
  const header = typeof message === "string" ? message.slice(0, 4096).split(/[\r\n]/, 1)[0]! : "";
  const position =
    /TOML parse error at line ([1-9]\d{0,6}), column ([1-9]\d{0,6})\b/i.exec(header) ??
    /config\.toml:([1-9]\d{0,6}):([1-9]\d{0,6}):/.exec(header);
  if (position) return "config " + position[1] + " " + position[2];
  return /config(?:uration|\.toml)|TOML parse error/i.test(header) ? "config" : undefined;
}
let received = 0;
child.stdout.on("data", (chunk: Buffer | string) => {
  received += Buffer.byteLength(chunk);
  if (received > 2 * 1024 * 1024) stop("limit");
});

const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
lines.on("line", (line) => {
  if (failure || !line) return;
  try {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    if (message.id !== (phase === "initialize" ? 1 : 2) || phase === "done") return stop();
    if (message.error) {
      if (message.error.code === -32601) return stop("unsupported");
      return stop(
        configFailure(message.error.message) ?? (phase === "config" ? "config" : "initialize"),
      );
    }
    if (!message.result || typeof message.result !== "object") return stop();
    if (phase === "initialize" && message.id === 1) {
      phase = "config";
      send({ method: "initialized", params: {} });
      send({
        id: 2,
        method: "config/read",
        params: { cwd: source, includeLayers: false, excludeOrigins: true },
      });
    } else if (phase === "config" && message.id === 2) {
      const config = message.result.config;
      if (!config || typeof config !== "object" || Array.isArray(config)) return stop();
      const values = config.project_doc_fallback_filenames ?? [];
      if (!Array.isArray(values) || !values.every((value) => typeof value === "string"))
        return stop();
      const names = [...new Set<string>(values)].filter(
        (name) =>
          name !== "" &&
          name !== "." &&
          name !== ".." &&
          !name.includes("\0") &&
          !name.includes("/") &&
          (process.platform !== "win32" || !(name.includes(":") || name.includes("\\"))) &&
          name !== "AGENTS.md" &&
          name !== "AGENTS.override.md",
      );
      if (names.length > 64 || Buffer.byteLength(JSON.stringify(names)) > 4096)
        return stop("limit");
      const model = config.model ?? null;
      if (
        model !== null &&
        (typeof model !== "string" || model.includes("\0") || Buffer.byteLength(model) > 1024)
      )
        return stop();
      settings = { fallbacks: names, model: model?.trim() || null };
      phase = "done";
      // Closing stdin before this reply races the app-server's asynchronous dispatcher.
      child.stdin.end();
    } else stop();
  } catch {
    stop();
  }
});
child.on("close", (code) => {
  clearTimeout(timeout);
  if (failure || code !== 0 || phase !== "done") {
    process.stdout.write(failure ?? configFailure(stderrPrefix) ?? "exit");
    process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(settings));
});
send({
  id: 1,
  method: "initialize",
  params: { clientInfo: { name: "clawsweeper", version: "1" } },
});
