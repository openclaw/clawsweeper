import assert from "node:assert/strict";
import test from "node:test";

import { forcedReplayCommandFields, readCommentRouterConfig } from "../../dist/repair/config.js";

test("comment router config preserves target branch from dispatch args", () => {
  const config = readCommentRouterConfig({
    repo: "openclaw/example",
    "target-branch": "master",
    "review-repo": "openclaw/clawsweeper",
  });

  assert.equal(config.targetRepo, "openclaw/example");
  assert.equal(config.targetBranch, "master");
});

test("comment router config omits target branch by default", () => {
  const originalTargetBranch = process.env.CLAWSWEEPER_TARGET_BRANCH;
  delete process.env.CLAWSWEEPER_TARGET_BRANCH;
  try {
    const config = readCommentRouterConfig({
      repo: "openclaw/example",
      "review-repo": "openclaw/clawsweeper",
    });

    assert.equal(config.targetRepo, "openclaw/example");
    assert.equal(config.targetBranch, "");
  } finally {
    if (originalTargetBranch === undefined) {
      delete process.env.CLAWSWEEPER_TARGET_BRANCH;
    } else {
      process.env.CLAWSWEEPER_TARGET_BRANCH = originalTargetBranch;
    }
  }
});

test("comment router keeps event and exact-review receipts on the sweep workflow", () => {
  const previous = process.env.CLAWSWEEPER_REVIEW_WORKFLOW;
  delete process.env.CLAWSWEEPER_REVIEW_WORKFLOW;
  try {
    const config = readCommentRouterConfig({ repo: "openclaw/example" });
    assert.equal(config.reviewWorkflow, "sweep.yml");
    assert.equal(
      readCommentRouterConfig({
        repo: "openclaw/example",
        "review-workflow": "custom-event-review.yml",
      }).reviewWorkflow,
      "custom-event-review.yml",
    );
  } finally {
    if (previous === undefined) delete process.env.CLAWSWEEPER_REVIEW_WORKFLOW;
    else process.env.CLAWSWEEPER_REVIEW_WORKFLOW = previous;
  }
});

test("comment router config derives and binds durable forced replay identity", () => {
  const previousRunId = process.env.GITHUB_RUN_ID;
  const previousRunAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ID = "32345";
  process.env.GITHUB_RUN_ATTEMPT = "2";
  try {
    const config = readCommentRouterConfig({
      repo: "openclaw/example",
      "review-repo": "openclaw/clawsweeper",
      "force-reprocess": true,
    });

    assert.equal(config.attemptId, "forced-replay-32345");
    assert.deepEqual(forcedReplayCommandFields(config), {
      forced_replay: true,
      attempt_id: "forced-replay-32345",
    });

    process.env.GITHUB_RUN_ATTEMPT = "3";
    const retried = readCommentRouterConfig({
      repo: "openclaw/example",
      "review-repo": "openclaw/clawsweeper",
      "force-reprocess": true,
    });
    assert.equal(retried.attemptId, config.attemptId);
  } finally {
    if (previousRunId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = previousRunId;
    if (previousRunAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousRunAttempt;
  }
});

test("comment router config rejects unscoped or invalid replay attempts", () => {
  const base = {
    repo: "openclaw/example",
    "review-repo": "openclaw/clawsweeper",
  };

  assert.throws(
    () => readCommentRouterConfig({ ...base, "attempt-id": "forced-replay-1" }),
    /requires --force-reprocess/,
  );
  assert.throws(
    () =>
      readCommentRouterConfig({
        ...base,
        "force-reprocess": true,
        "attempt-id": "invalid replay",
      }),
    /non-empty token/,
  );
});

test("retired repair policy inputs cannot block review routing", () => {
  const config = readCommentRouterConfig({
    repo: "openclaw/enterprise",
    "review-repo": "openclaw/clawsweeper",
    "max-live-workers": "invalid",
    "automerge-max-live-workers": "invalid",
    "max-auto-repairs-per-head": "invalid",
    "max-autoclose-targets": "invalid",
    "repair-repo": "invalid",
  });
  assert.equal(config.targetRepo, "openclaw/enterprise");
  assert.equal("repairRepo" in config, false);
  assert.equal("maxLiveWorkers" in config, false);
});

test("comment router config fails closed on false string boolean flags", () => {
  const previousForce = process.env.CLAWSWEEPER_COMMENT_FORCE_REPROCESS;
  delete process.env.CLAWSWEEPER_COMMENT_FORCE_REPROCESS;
  try {
    const base = {
      repo: "openclaw/example",
      "review-repo": "openclaw/clawsweeper",
    };
    for (const falsy of ["false", "0", "no", "off", "FALSE"]) {
      const disabled = readCommentRouterConfig({
        ...base,
        execute: falsy,
        "force-reprocess": falsy,
        "write-report": falsy,
      });
      assert.equal(disabled.execute, false, falsy);
      assert.equal(disabled.forceReprocess, false, falsy);
      assert.equal(disabled.writeReport, false, falsy);
    }

    const bare = readCommentRouterConfig({ ...base, execute: true });
    assert.equal(bare.execute, true);
    assert.equal(bare.writeReport, true);

    const explicit = readCommentRouterConfig({
      ...base,
      execute: "true",
      "force-reprocess": "yes",
      "attempt-id": "forced-replay-1",
    });
    assert.equal(explicit.execute, true);
    assert.equal(explicit.forceReprocess, true);
    assert.equal(explicit.writeReport, true);
  } finally {
    if (previousForce === undefined) delete process.env.CLAWSWEEPER_COMMENT_FORCE_REPROCESS;
    else process.env.CLAWSWEEPER_COMMENT_FORCE_REPROCESS = previousForce;
  }
});
