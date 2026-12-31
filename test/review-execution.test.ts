import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { executeReviewCall, produceConcurrentReviewOutput } from "../dist/review-execution.js";
import {
  createReviewOutputBudget,
  createTransientReviewOutput,
} from "../dist/review-output-policy.js";
import type { ReviewCall } from "../src/review-execution.ts";
import type { Decision } from "../src/clawsweeper-types.ts";

test("singleton stays in process and executes once", async (t) => {
  const input = {} as ReviewCall;
  const result = { summary: "singleton" } as Decision;
  const run = t.mock.fn(() => result);
  assert.equal(await executeReviewCall(input, run, false), result);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(run.mock.calls[0].arguments[0], input);
});

test("paired output checks admission before launch and inventories failed producers", async (t) => {
  const output = createTransientReviewOutput("review-joint-");
  t.after(() => output.cleanup());
  const budget = createReviewOutputBudget(output.path, "none");
  const paths = ["one", "two"].map((name) => join(output.path, name));
  const failure = new Error("second failed");
  const run = t.mock.fn(async () => {
    await Promise.resolve();
    for (const path of paths) writeFileSync(path, "data");
    throw failure;
  });
  const produce = (maxBytes: number) =>
    produceConcurrentReviewOutput(budget, { paths, maxBytes, maxFiles: 2 }, run);
  await assert.rejects(produce(budget.maxBytes + 1), /Review output exceeded/);
  assert.equal(run.mock.callCount(), 0);
  await assert.rejects(produce(10), failure);
  assert.ok(paths.every((path) => budget.modelFiles.has(path)));
});
