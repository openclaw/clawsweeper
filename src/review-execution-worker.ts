import { parentPort, workerData } from "node:worker_threads";
import type { ReviewCall, ReviewWorkerMessage } from "./review-execution.js";

const port = parentPort;
if (!port) throw new Error("Review worker requires a parent port.");
const send = (message: ReviewWorkerMessage) => port.postMessage(message);
try {
  // Windows worker environment copies are case-sensitive, unlike the parent.
  // Preserve scanner and Git discovery when Windows supplies "Path".
  if (process.platform === "win32" && process.env.PATH === undefined && process.env.Path) {
    process.env.PATH = process.env.Path;
  }
  const { createReviewModelRuntime } = await import("./clawsweeper-review-core-composition.js");
  const { runCodex: runReviewModel } = createReviewModelRuntime();
  const { options, deadline } = workerData as { options: ReviewCall; deadline?: number };
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Review deadline expired before the worker started.");
    options.timeoutMs = remaining;
  }
  const decision = runReviewModel({
    ...options,
    onUsage: (usage) => send({ kind: "usage", usage }),
  });
  send({ kind: "result", decision });
} catch (error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  send({
    kind: "failure",
    name: failure.name,
    message: failure.message,
    ...(failure.stack ? { stack: failure.stack } : {}),
    properties: Object.fromEntries(Object.entries(failure)),
  });
} finally {
  port.close();
}
