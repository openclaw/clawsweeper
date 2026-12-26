import { createInterface } from "node:readline";
import { spawnCodex, terminateCodexProcessTree } from "./codex-spawn.js";
import { safeReviewPath } from "./pr-review-evidence.js";

const source = process.argv[2]!;
const child = spawnCodex(["app-server", "--listen", "stdio://"], {
  cwd: process.cwd(),
  env: process.env,
});
const lines = createInterface({ input: child.stdout });
let phase: "initialize" | "config" | "done" = "initialize";
let settings: { fallbacks: string[]; model: string | null } | undefined;
let failed = false;
const stop = () => {
  if (failed) return;
  failed = true;
  terminateCodexProcessTree(child, "SIGKILL");
  child.stdin.destroy();
  lines.close();
};
const timeout = setTimeout(stop, 10_000);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("error", stop);
child.stdin.on("error", stop);
child.stderr.resume();
let received = 0;
child.stdout.on("data", (chunk: Buffer | string) => {
  received += Buffer.byteLength(chunk);
  if (received > 2 * 1024 * 1024) stop();
});

const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
lines.on("line", (line) => {
  if (failed || !line) return;
  try {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    if (message.error || !message.result || typeof message.result !== "object") return stop();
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
      if (
        names.some((name) => !safeReviewPath(name)) ||
        names.length > 64 ||
        Buffer.byteLength(JSON.stringify(names)) > 4096
      )
        return stop();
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
  if (failed || code !== 0 || phase !== "done") process.exitCode = 1;
  else process.stdout.write(JSON.stringify(settings));
});
send({
  id: 1,
  method: "initialize",
  params: { clientInfo: { name: "clawsweeper", version: "1" } },
});
