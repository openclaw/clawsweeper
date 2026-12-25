import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  forcedReplayCommandFields,
  parseCommentRouterArgs,
  readCommentRouterConfig,
} from "../../dist/repair/config.js";

const sourceRepoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const execFileAsync = promisify(execFile);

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
    for (const falsy of ["", "false", "0", "no", "off", "FALSE"]) {
      const disabled = readCommentRouterConfig({
        ...base,
        execute: falsy,
        "force-reprocess": falsy,
        "write-report": falsy,
      });
      assert.equal(disabled.execute, false, JSON.stringify(falsy));
      assert.equal(disabled.forceReprocess, false, JSON.stringify(falsy));
      assert.equal(disabled.writeReport, false, JSON.stringify(falsy));
    }

    const emptyParsed = readCommentRouterConfig(
      parseCommentRouterArgs([
        "--repo",
        "openclaw/example",
        "--review-repo",
        "openclaw/clawsweeper",
        "--execute",
        "",
        "--force-reprocess=",
        "--write-report",
        "",
      ]),
    );
    assert.equal(emptyParsed.execute, false);
    assert.equal(emptyParsed.forceReprocess, false);
    assert.equal(emptyParsed.writeReport, false);

    const bare = readCommentRouterConfig(
      parseCommentRouterArgs([
        "--repo",
        "openclaw/example",
        "--review-repo",
        "openclaw/clawsweeper",
        "--execute",
      ]),
    );
    assert.equal(bare.execute, true);
    assert.equal(bare.writeReport, true);

    assert.throws(
      () =>
        readCommentRouterConfig(
          parseCommentRouterArgs(["--repo", "openclaw/example", "--item-numbers", "", "--execute"]),
        ),
      /invalid item-numbers/,
    );
    assert.throws(
      () => readCommentRouterConfig(parseCommentRouterArgs(["--repo", "", "--execute"])),
      /repo/,
    );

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

test(
  "compiled comment-router stays dry-run on false/empty flags and executes on bare switches against loopback fixture",
  { skip: process.platform === "win32" ? "POSIX shell gh shim fixture" : false },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "clawsweeper-router-e2e-"));
    const binDir = join(root, "bin");
    const appRoot = join(root, "app");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(appRoot, { recursive: true });
    cpSync(join(sourceRepoRoot, "dist"), join(appRoot, "dist"), { recursive: true });
    cpSync(join(sourceRepoRoot, "package.json"), join(appRoot, "package.json"));
    symlinkSync(join(sourceRepoRoot, "node_modules"), join(appRoot, "node_modules"), "dir");

    const dispatches: Array<{ method?: string; url?: string; signed: boolean }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        dispatches.push({
          method: req.method,
          url: req.url,
          signed: Boolean(req.headers["x-clawsweeper-exact-review-signature"] && body.length > 0),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            accepted: true,
            deduped: false,
            command_version_id: "cmd-9001",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const ghScript = join(binDir, "gh-impl.mjs");
    writeFileSync(
      ghScript,
      `const args = process.argv.slice(2);
const joined = args.join(" ");
if (args[0] === "api" && args[1] === "user") {
  console.log(JSON.stringify({ login: "clawsweeper[bot]" }));
} else if (joined.includes("issues/comments?")) {
  console.log(JSON.stringify([{
    id: 9001,
    body: "@clawsweeper review",
    created_at: "2026-12-25T02:00:00Z",
    updated_at: "2026-12-25T02:00:00Z",
    author_association: "OWNER",
    html_url: "https://github.com/openclaw/example/pull/42#issuecomment-9001",
    issue_url: "https://api.github.com/repos/openclaw/example/issues/42",
    user: { login: "alice", type: "User" },
  }]));
} else if (joined.includes("issues/42/comments")) {
  console.log("[]");
} else if (joined.includes("collaborators/alice/permission")) {
  console.log(JSON.stringify({ permission: "admin", user: { login: "alice" } }));
} else if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({
    number: 42,
    state: "OPEN",
    isDraft: false,
    title: "Test PR",
    url: "https://github.com/openclaw/example/pull/42",
    updatedAt: "2026-12-25T02:00:00Z",
    headRefOid: "a".repeat(40),
    baseRefName: "main",
    baseRefOid: "b".repeat(40),
    author: { login: "alice" },
    labels: [],
  }));
} else if (joined.includes("repos/openclaw/example/issues/42")) {
  console.log(JSON.stringify({
    number: 42,
    state: "open",
    title: "Test PR",
    html_url: "https://github.com/openclaw/example/pull/42",
    updated_at: "2026-12-25T02:00:00Z",
    pull_request: { url: "https://api.github.com/repos/openclaw/example/pulls/42" },
    user: { login: "alice" },
    labels: [],
  }));
} else if (joined.includes("/reactions")) {
  console.log(JSON.stringify({ id: 1, content: "eyes" }));
} else if (joined.includes("repos/openclaw/example")) {
  console.log(JSON.stringify({ private: false, default_branch: "main", visibility: "public" }));
} else {
  console.log("{}");
}
`,
    );
    const ghShim = join(binDir, "gh");
    writeFileSync(ghShim, `#!/bin/sh\nexec "${process.execPath}" "${ghScript}" "$@"\n`);
    chmodSync(ghShim, 0o755);

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("CLAWSWEEPER_")) delete env[key];
    }
    env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ""}`;
    env.QUEUE_URL = `http://127.0.0.1:${address.port}`;
    env.CLAWSWEEPER_WEBHOOK_SECRET = "synthetic-loopback-secret";
    env.CLAWSWEEPER_TARGET_INSTALLATION_ID = "12345";
    const common = [
      join(appRoot, "dist/repair/comment-router.js"),
      "--repo",
      "openclaw/example",
      "--review-repo",
      "openclaw/clawsweeper",
      "--since",
      "2026-12-25T01:00:00Z",
    ];

    for (const extra of [
      ["--execute", "false", "--force-reprocess", "false", "--write-report", "false"],
      ["--execute", "", "--force-reprocess", "", "--write-report", ""],
      ["--execute=false", "--force-reprocess=0", "--write-report=no"],
    ]) {
      const { stdout } = await execFileAsync(process.execPath, [...common, ...extra], {
        cwd: appRoot,
        env,
        encoding: "utf8",
      });
      const report = JSON.parse(stdout) as {
        status: string;
        execute: boolean;
        force_reprocess: boolean;
        actionable: number;
      };
      assert.equal(report.status, "dry_run");
      assert.equal(report.execute, false);
      assert.equal(report.force_reprocess, false);
      assert.equal(report.actionable, 1);
      assert.equal(dispatches.length, 0);
      assert.equal(existsSync(join(appRoot, "results/comment-router-latest.json")), false);
      assert.equal(existsSync(join(appRoot, "results/comment-router.json")), false);
    }

    const { stdout: liveStdout } = await execFileAsync(
      process.execPath,
      [...common, "--execute", "--write-report"],
      {
        cwd: appRoot,
        env,
        encoding: "utf8",
      },
    );
    const liveReport = JSON.parse(liveStdout) as {
      status: string;
      execute: boolean;
      actionable: number;
    };
    assert.equal(liveReport.status, "executed");
    assert.equal(liveReport.execute, true);
    assert.equal(liveReport.actionable, 1);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]?.url, "/internal/exact-review/command-intake");
    assert.equal(dispatches[0]?.signed, true);
    assert.equal(existsSync(join(appRoot, "results/comment-router-latest.json")), true);
    assert.equal(existsSync(join(appRoot, "results/comment-router.json")), true);
  },
);
