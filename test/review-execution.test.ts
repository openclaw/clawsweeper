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

test("singleton executes exactly once in process and preserves its full result", async () => {
  const input = {} as ReviewCall;
  const result = { summary: "singleton" } as Decision;
  let calls = 0;
  assert.equal(
    await executeReviewCall(
      input,
      (options) => {
        calls++;
        assert.equal(options, input);
        return result;
      },
      false,
    ),
    result,
  );
  assert.equal(calls, 1);
});

test("joint output allowance is admitted before either producer starts", async () => {
  const output = createTransientReviewOutput("review-joint-admission-");
  try {
    const budget = createReviewOutputBudget(output.path, "none");
    let started = false;
    await assert.rejects(
      produceConcurrentReviewOutput(
        budget,
        {
          paths: [join(output.path, "one"), join(output.path, "two")],
          maxBytes: budget.maxBytes + 1,
          maxFiles: 2,
        },
        async () => {
          started = true;
        },
      ),
      /Review output exceeded/,
    );
    assert.equal(started, false);
  } finally {
    output.cleanup();
  }
});

test("async output tracking waits for all producers before inventory and propagates failure", async () => {
  const output = createTransientReviewOutput("review-joint-inventory-");
  try {
    const budget = createReviewOutputBudget(output.path, "none");
    const paths = [join(output.path, "one"), join(output.path, "two")];
    const failure = new Error("second failed");
    await assert.rejects(
      produceConcurrentReviewOutput(
        budget,
        {
          paths,
          maxBytes: 10,
          maxFiles: 2,
        },
        async () => {
          await Promise.resolve();
          writeFileSync(paths[0]!, "one");
          writeFileSync(paths[1]!, "two");
          throw failure;
        },
      ),
      (error) => error === failure,
    );
    assert.ok(paths.every((path) => budget.modelFiles.has(path)));
  } finally {
    output.cleanup();
  }
});
