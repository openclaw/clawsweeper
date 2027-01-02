import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  materializePullRequestReviewTree,
  removePullRequestReviewTree,
  materializeLocalReviewTree,
} from "../dist/clawsweeper-review-blobs.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

for (const mode of [
  "hosted-pair",
  "hosted-other",
  "alternates",
  "shallow",
  "partial",
  "sha256",
  "codex",
  "budget",
  "explicit-pair",
] as const) {
  test("private review Git history is sandbox portable: " + mode, (t) => {
    const owner = createTransientReviewOutput("portable-history-");
    const previousRunner = process.env.CLAWSWEEPER_RUNNER;
    const previousModel = process.env.CLAWSWEEPER_OPENCLAW_MODEL;
    process.env.CLAWSWEEPER_RUNNER = mode === "codex" ? "codex" : "openclaw";
    const pair = ["anthropic/claude-sonnet-4-5", "github-copilot/gpt-5"];
    process.env.CLAWSWEEPER_OPENCLAW_MODEL = pair[1];
    if (mode.startsWith("hosted-") || mode === "explicit-pair")
      delete process.env.CLAWSWEEPER_OPENCLAW_MODEL;
    try {
      const source = join(owner.path, "source");
      mkdirSync(source);
      git(
        source,
        "init",
        "--template=",
        "--object-format=" + (mode === "sha256" ? "sha256" : "sha1"),
      );
      git(source, "config", "user.name", "Reviewer");
      git(source, "config", "user.email", "review@example.invalid");
      git(source, "config", "commit.gpgSign", "false");
      writeFileSync(
        join(source, "old.txt"),
        mode === "budget" ? "x".repeat(1024 * 1024) : "historical content\n",
      );
      git(source, "add", ".");
      git(source, "commit", "-qm", "historical");
      const oldest = git(source, "rev-parse", "HEAD");
      const oldBlob = git(source, "rev-parse", "HEAD:old.txt");
      rmSync(join(source, "old.txt"));
      writeFileSync(join(source, "code.ts"), "before\n");
      git(source, "add", "-A");
      git(source, "commit", "-qm", "base");
      const base = git(source, "rev-parse", "HEAD");
      git(source, "tag", "review-base", base);
      writeFileSync(join(source, "code.ts"), "after\n");
      git(source, "add", ".");
      git(source, "commit", "-qm", "head");
      const head = git(source, "rev-parse", "HEAD");
      git(source, "update-ref", "refs/remotes/origin/review", base);
      git(source, "config", "remote.origin.url", "https://private.invalid/credential");
      mkdirSync(join(source, ".git", "hooks"), { recursive: true });
      writeFileSync(join(source, ".git", "hooks", "private-hook"), "private hook");
      const alternate = join(owner.path, "alternate-objects");
      if (mode === "alternates") {
        git(source, "repack", "-ad");
        renameSync(join(source, ".git", "objects"), alternate);
        mkdirSync(join(source, ".git", "objects", "info"), { recursive: true });
        writeFileSync(join(source, ".git", "objects", "info", "alternates"), alternate + "\n");
      }
      if (mode === "shallow") writeFileSync(join(source, ".git", "shallow"), base + "\n");
      if (mode === "partial") {
        rmSync(join(source, ".git", "objects", oldBlob.slice(0, 2), oldBlob.slice(2)));
        git(source, "config", "extensions.partialClone", "origin");
        git(source, "config", "remote.origin.promisor", "true");
        writeFileSync(
          join(source, ".git", "packed-refs"),
          "f".repeat(40) + " refs/tags/promised\n",
        );
      }
      const workspace = createTransientReviewOutput("portable-checkout-", owner);
      if (mode === "budget") {
        const original = childProcess.spawnSync;
        t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
          const result = original(...args);
          if (args[1]?.includes("--batch-all-objects"))
            return { ...result, stdout: "9".repeat(100) + "\n" };
          return result;
        });
        syncBuiltinESMExports();
        assert.throws(
          () => materializeLocalReviewTree(source, head, workspace, { baseSha: base }),
          /insufficient scratch space for portable Git history/,
        );
        assert.equal(existsSync(join(workspace.path, "review-trees", "0")), false);
        return;
      }
      const hosted = join(workspace.path, "hosted");
      let prefetched = false;
      if (mode.startsWith("hosted-"))
        assert.equal(
          materializePullRequestReviewTree({
            targetDir: source,
            worktreeDir: hosted,
            itemNumber: 123,
            headSha: head,
            baseSha: base,
            ...(mode === "hosted-pair"
              ? {
                  beforeMaterialize: () => {
                    assert.equal(existsSync(hosted), false);
                    assert.equal(git(source, "show", oldest + ":old.txt"), "historical content");
                    prefetched = true;
                  },
                }
              : {}),
            reviewModels: mode === "hosted-pair" ? pair : [pair[0]],
          }),
          true,
        );
      const view = mode.startsWith("hosted-")
        ? hosted
        : materializeLocalReviewTree(source, head, workspace, {
            baseSha: base,
            ...(mode === "explicit-pair" ? { reviewModels: pair } : {}),
          });
      assert.equal(prefetched, mode === "hosted-pair");
      if (mode === "hosted-other") {
        assert.match(readFileSync(join(view, ".git"), "utf8"), /^gitdir:/);
        assert.equal(git(view, "show", base + ":code.ts"), "before");
        return;
      }
      const alternates = join(view, ".git", "objects", "info", "alternates");
      if (mode === "codex") {
        assert.equal(existsSync(alternates), true);
        assert.equal(git(view, "show", base + ":code.ts"), "before");
        return;
      }
      assert.equal(existsSync(alternates), false);
      assert.doesNotMatch(
        readFileSync(join(view, ".git", "config"), "utf8"),
        /private.invalid|credential|remote "origin"/,
      );
      assert.equal(existsSync(join(view, ".git", "hooks", "private-hook")), false);
      const relocated = join(owner.path, "sandbox-review");
      renameSync(view, relocated);
      rmSync(source, { recursive: true });
      rmSync(alternate, { recursive: true, force: true });
      assert.equal(git(relocated, "show", "HEAD:code.ts"), "after");
      assert.equal(git(relocated, "show", "review-base:code.ts"), "before");
      assert.equal(git(relocated, "merge-base", base, head), base);
      assert.equal(git(relocated, "diff", base, head, "--", "code.ts").includes("+after"), true);
      assert.equal(git(relocated, "rev-parse", "refs/remotes/origin/review"), base);
      assert.equal(git(relocated, "rev-list", "--count", "HEAD"), mode === "shallow" ? "2" : "3");
      if (mode === "partial") {
        assert.notEqual(
          spawnSync("git", ["cat-file", "-e", oldBlob], { cwd: relocated }).status,
          0,
        );
        assert.equal(git(relocated, "cat-file", "-t", oldest), "commit");
      } else if (mode !== "shallow") {
        assert.equal(git(relocated, "show", oldest + ":old.txt"), "historical content");
      }
      if (mode.startsWith("hosted-")) {
        assert.equal(
          removePullRequestReviewTree({ targetDir: source, worktreeDir: relocated }),
          true,
        );
        return;
      }
      assert.equal(
        git(relocated, "rev-parse", "--is-shallow-repository"),
        String(mode === "shallow"),
      );
    } finally {
      if (previousRunner === undefined) delete process.env.CLAWSWEEPER_RUNNER;
      else process.env.CLAWSWEEPER_RUNNER = previousRunner;
      if (previousModel === undefined) delete process.env.CLAWSWEEPER_OPENCLAW_MODEL;
      else process.env.CLAWSWEEPER_OPENCLAW_MODEL = previousModel;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      owner.cleanup();
    }
  });
}
