import { CodexReviewError } from "./clawsweeper-review-core.js";
import { Worker } from "node:worker_threads";
import { AgentInputScanError } from "./agent-input-scan.js";
import { ReviewSourcePreparationError } from "./review-source-preparation.js";
import type { PreparedReviewDependencies } from "./clawsweeper-review-item.js";
import { produceReviewOutput } from "./review-output-policy.js";
import type { Decision } from "./clawsweeper-types.js";
import type { ReviewTokenUsage } from "./review-usage.js";

export type ReviewCall = Parameters<PreparedReviewDependencies["runCodex"]>[0];

export type ReviewWorkerMessage =
  | { kind: "usage"; usage: ReviewTokenUsage | null }
  | { kind: "result"; decision: Decision }
  | {
      kind: "failure";
      message: string;
      name: string;
      stack?: string;
      properties: Record<string, unknown>;
    };

export async function executeReviewCall(
  options: ReviewCall,
  run: PreparedReviewDependencies["runCodex"],
  parallel: boolean,
  deadline?: number,
): Promise<Decision> {
  if (!parallel) return run(options);
  const { onUsage, ...input } = options;
  return new Promise((resolve, reject) => {
    let result: Decision | undefined;
    let failure: Error | undefined;
    const worker = new Worker(new URL("./review-execution-worker.js", import.meta.url), {
      workerData: { options: { ...input, sourcePrepared: true }, deadline },
    });
    worker.on("message", (message: ReviewWorkerMessage) => {
      if (message.kind === "usage") {
        try {
          onUsage?.(message.usage);
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error));
        }
      } else if (message.kind === "result") result = message.decision;
      else {
        failure = Object.assign(new Error(message.message), message.properties, {
          name: message.name,
          ...(message.stack ? { stack: message.stack } : {}),
        });
        if (message.name === "CodexReviewError")
          Object.setPrototypeOf(failure, CodexReviewError.prototype);
        if (message.name === "AgentInputScanError")
          Object.setPrototypeOf(failure, AgentInputScanError.prototype);
        if (message.name === "ReviewSourcePreparationError")
          Object.setPrototypeOf(failure, ReviewSourcePreparationError.prototype);
      }
    });
    worker.on("error", (error) => {
      failure = error;
    });
    worker.on("exit", (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || !result)
        reject(new Error(`Review worker exited without a result (exit ${code}).`));
      else resolve(result);
    });
  });
}

export async function produceConcurrentReviewOutput<T>(
  budget: Parameters<typeof produceReviewOutput>[0],
  allowance: Parameters<typeof produceReviewOutput>[1],
  produce: () => Promise<T>,
): Promise<T> {
  produceReviewOutput(budget, allowance, () => undefined);
  try {
    return await produce();
  } finally {
    produceReviewOutput(budget, { ...allowance, maxBytes: 0, maxFiles: 0 }, () => undefined);
  }
}
