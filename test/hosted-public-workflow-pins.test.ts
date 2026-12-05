import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { preparePublicWorkflowPins } from "../dist/hosted-public-workflow-pins.js";

test("only public hosted preparation looks up independent caller metadata", async (t) => {
  const urls: string[] = [];
  const transport = t.mock.method(https, "get", (url: string) => {
    urls.push(url);
    throw new Error("offline");
  });
  const dir = mkdtempSync(join(tmpdir(), "workflow-pins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=proof",
        "-c",
        "user.email=proof@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  const pin = "published/workflow/.github/workflows/build.yml@" + "a".repeat(40);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(dir, ".github/workflows/caller.yml"),
    "jobs:\n  check:\n    uses: " + pin + "\n",
  );
  writeFileSync(
    join(dir, ".github/workflows/alias.yml"),
    "job: &template\n  uses: " +
      pin.replace("/build.yml", "/other.yml") +
      "\njobs:\n  check: *template\n",
  );
  writeFileSync(join(dir, "check.ts"), JSON.stringify(pin) + ";\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  const sha = git("rev-parse", "HEAD");
  appendFileSync(join(dir, "check.ts"), "// edit\n");
  git("commit", "-qam", "head");
  const head = git("rev-parse", "HEAD"),
    repo = "example/project";
  for (const [hosted, privateRepo] of [
    [false, false],
    [true, true],
    [true, false],
  ] as const) {
    const pull = {
      base: {
        sha,
        ref: "main",
        repo: {
          full_name: repo,
          private: privateRepo,
          visibility: privateRepo ? "private" : "public",
          default_branch: "main",
        },
      },
      head: { sha: head },
    };
    assert.equal(
      await preparePublicWorkflowPins({ hosted, repo, pull, targetDir: dir }),
      undefined,
    );
    assert.deepEqual(
      urls,
      hosted && !privateRepo
        ? ["https://api.github.com/repos/example/project/contents/.github/workflows?ref=" + sha]
        : [],
    );
  }
  transport.mock.restore();
  const index = ["alias.yml", "caller.yml"].map((file) => {
    const path = ".github/workflows/" + file;
    return { type: "file", path, sha: git("rev-parse", sha + ":" + path) };
  });
  const publicTarget =
    "https://raw.githubusercontent.com/published/workflow/" +
    "a".repeat(40) +
    "/.github/workflows/build.yml";
  t.mock.method(
    https,
    "get",
    (url: string, _options: unknown, callback: (res: Readable) => void) => {
      assert.ok(url === urls[0] || url === publicTarget);
      const content =
        url === urls[0] ? JSON.stringify(index) : "on: workflow_call\njobs:\n  test: {}\n";
      callback(Object.assign(Readable.from([Buffer.from(content)]), { statusCode: 200 }));
      return new EventEmitter();
    },
  );
  const pull = {
    base: {
      sha,
      ref: "main",
      repo: { full_name: repo, private: false, visibility: "public", default_branch: "main" },
    },
    head: { sha: head },
  };
  assert.deepEqual(
    await preparePublicWorkflowPins({ hosted: true, repo, pull, targetDir: dir }),
    new Set([pin]),
  );
});
