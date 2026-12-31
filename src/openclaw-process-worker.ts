import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  appendCodexOutputCapture,
  closeCodexOutputCapture,
  codexOutputTail,
  openCodexOutputCapture,
} from "./codex-output-capture.js";
import { resolveSpawnCommand, windowsSystemExecutable } from "./command.js";
import { signalProcessGroup } from "./process-group.js";

interface WorkerOptions {
  args: string[];
  cleanupSandbox?: boolean;
  command: string;
  timeoutMs: number;
  resultPath: string;
  stdoutPath: string;
  stderrPath: string;
  tailBytes: number;
  maxOutputFileBytes: number;
}

const options = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as WorkerOptions;
const stdout = openCodexOutputCapture(options.stdoutPath, {
  maxFileBytes: options.maxOutputFileBytes,
  tailBytes: options.tailBytes,
});
const stderr = openCodexOutputCapture(options.stderrPath, {
  maxFileBytes: options.maxOutputFileBytes,
  tailBytes: options.tailBytes,
});
const invocation = resolveSpawnCommand(options.command, options.args, {
  cwd: process.cwd(),
  env: process.env,
  missingCommandMessage: `Unable to resolve OpenClaw command: ${options.command}`,
});
const child = spawn(invocation.command, invocation.args, {
  cwd: process.cwd(),
  env: process.env,
  stdio: ["ignore", "pipe", "pipe"],
  detached: process.platform !== "win32",
  windowsHide: true,
  ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
});
let spawnError: Error | undefined;
let timeoutError: Error | undefined;
let terminating = false;
let forceKillTimer: NodeJS.Timeout | undefined;
const timeout = setTimeout(() => {
  timeoutError = new Error(`OpenClaw process timed out after ${options.timeoutMs}ms`);
  (timeoutError as NodeJS.ErrnoException).code = "ETIMEDOUT";
  forceKillTimer = terminateProcessTree(child);
}, options.timeoutMs);

child.stdout.on("data", (chunk: Buffer) => appendCodexOutputCapture(stdout, chunk));
child.stderr.on("data", (chunk: Buffer) => appendCodexOutputCapture(stderr, chunk));
child.once("error", (error) => {
  spawnError = error;
});
child.once("close", (status, signal) => {
  if (forceKillTimer) {
    clearTimeout(forceKillTimer);
    // The direct child is gone, but detached descendants in its process group may
    // still be running; finish the escalation before this worker exits.
    signalProcessGroup(child.pid, "SIGKILL");
  }
  clearTimeout(timeout);
  closeCodexOutputCapture(stdout);
  closeCodexOutputCapture(stderr);
  let sandboxCleanupComplete = false;
  if (options.cleanupSandbox) {
    const cleanupInvocation = resolveSpawnCommand(
      options.command,
      ["sandbox", "recreate", "--all", "--force"],
      { cwd: process.cwd(), env: process.env },
    );
    const cleanup = spawnSync(cleanupInvocation.command, cleanupInvocation.args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: "ignore",
      windowsHide: true,
      ...(cleanupInvocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      timeout: 30_000,
    });
    sandboxCleanupComplete = !cleanup.error && cleanup.status === 0;
  }
  writeFileSync(
    options.resultPath,
    JSON.stringify({
      status,
      signal,
      sandboxCleanupComplete,
      ...(timeoutError || spawnError
        ? { error: serializedError(timeoutError ?? spawnError!) }
        : {}),
      stdout: codexOutputTail(stdout),
      stderr: codexOutputTail(stderr),
    }),
    "utf8",
  );
  process.exit(0);
});

// The OpenClaw child runs in its own process group, so a signal that stops this
// worker never reaches it. Forward the stop to the whole tree, as the Codex worker
// does, instead of leaving the CLI running after the worker is gone.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (terminating) return;
    terminating = true;
    forceKillTimer = terminateProcessTree(child, signal);
  });
}

function terminateProcessTree(
  childProcess: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): NodeJS.Timeout | undefined {
  if (process.platform === "win32") {
    if (childProcess.pid) {
      spawnSync(
        windowsSystemExecutable("taskkill.exe", process.env),
        ["/pid", String(childProcess.pid), "/t", "/f"],
        { stdio: "ignore", windowsHide: true },
      );
    }
    return undefined;
  }
  signalProcessGroup(childProcess.pid, signal);
  const timer = setTimeout(() => signalProcessGroup(childProcess.pid, "SIGKILL"), 1_000);
  timer.unref();
  return timer;
}

function serializedError(error: Error): { message: string; code?: string } {
  const code = "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  return {
    message: error.message,
    ...(typeof code === "string" ? { code } : {}),
  };
}
