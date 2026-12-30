import { mockReviewGitTransport } from "./review-git-transport-fixture.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, join, normalize } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { reviewPolicySelection } from "../dist/local-review-policy.js";
import { issueReviewPaths } from "../dist/review-checkout-scope.js";

import {
  ensurePullRequestReviewHead,
  ensureReviewTreeCommit,
  githubReviewBlobSizes,
  hydratePullRequestReviewBlobs,
  hydratePullRequestReviewHistory,
  materializeLocalReviewTree,
  materializePullRequestReviewTree,
  removePullRequestReviewTree,
  ReviewGitError,
} from "../dist/clawsweeper-review-blobs.js";
import {
  copyVerifiedLocalLfsAssets,
  offlineLfsEnvironment,
  localLfsEvidencePrompt,
} from "../dist/clawsweeper-review-lfs.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";
import {
  AgentInputScanError,
  agentInputScanFailureExitCode,
  MAX_SCAN_BYTES,
} from "../dist/agent-input-scan.js";
import { writeExactReviewFailureDiagnostics } from "../dist/clawsweeper-review-failure-diagnostics.js";
import {
  hydratePullRequestReviewSource,
  materializePullRequestReviewTree as materializeContextReviewTree,
  resolveReviewBlobSizes,
} from "../dist/clawsweeper-context-hydration.js";
import * as gitHubRuntime from "../dist/clawsweeper-github-runtime.js";
import { createReviewRuntime } from "../dist/clawsweeper-review-runtime.js";
import { reviewCheckoutEnvironment, runText, runTextConcurrently } from "../dist/command.js";
import { readReviewGit, reviewMergeBase } from "../dist/pr-review-evidence.js";
import { openClawCodexSourcePreparationFailureRetryable } from "../dist/openclaw-codex-source.js";
import { ReviewSourcePreparationError } from "../dist/review-source-preparation.js";
import { validationRecoveryRequired } from "../dist/validation-recovery.js";
import { withMockGh } from "./helpers.ts";

const { withGitHubRun } = gitHubRuntime;

test(
  "local review follows tracked policy links only inside the selected commit",
  {
    skip: process.platform === "win32",
  },
  () => {
    const fixture = createTransientReviewOutput("review-policy-links-");
    const repo = join(fixture.path, "source");
    try {
      mkdirSync(repo);
      git(repo, "init", "--template=");
      writeFileSync(join(fixture.path, "operator.md"), "personal policy");
      writeFileSync(join(repo, "policy.md"), "committed policy");
      fs.symlinkSync("policy.md", join(repo, "AGENTS.md"));
      for (const external of [false, true]) {
        if (external) {
          rmSync(join(repo, "AGENTS.md"));
          fs.symlinkSync(join(fixture.path, "operator.md"), join(repo, "AGENTS.md"));
        }
        git(repo, "add", ".");
        git(
          repo,
          "-c",
          "user.name=Reviewer",
          "-c",
          "user.email=review@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-qm",
          "select policy",
        );
        const workspace = createTransientReviewOutput("local-policy-checkout-", fixture);
        const checkout = () =>
          materializeLocalReviewTree(repo, git(repo, "rev-parse", "HEAD"), workspace);
        if (external)
          assert.throws(checkout, /must point to a tracked file in the selected revision/);
        else assert.equal(readFileSync(join(checkout(), "AGENTS.md"), "utf8"), "committed policy");
        workspace.cleanup();
        assert.equal(git(repo, "worktree", "list", "--porcelain").split("worktree ").length, 2);
      }
    } finally {
      fixture.cleanup();
    }
  },
);

for (const policyName of ["AGENTS.md", "Team review.md"])
  test("local review resolves a policy chain with core.symlinks=false for " + policyName, () => {
    const owner = createTransientReviewOutput("review-emulated-policy-");
    const repo = join(owner.path, "source");
    try {
      mkdirSync(repo);
      git(repo, "init", "--template=");
      git(repo, "config", "core.symlinks", "false");
      writeFileSync(join(repo, "policy.md"), "committed policy");
      git(repo, "add", "policy.md");
      for (const [path, target] of [
        [policyName, "link.md"],
        ["link.md", "policy.md"],
      ]) {
        const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
          cwd: repo,
          input: target,
          encoding: "utf8",
        }).trim();
        git(repo, "update-index", "--add", "--cacheinfo", "120000," + oid + "," + path);
      }
      git(
        repo,
        "-c",
        "user.name=Reviewer",
        "-c",
        "user.email=review@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "commit",
        "-qm",
        "select policy",
      );
      const checkout = materializeLocalReviewTree(
        repo,
        git(repo, "rev-parse", "HEAD"),
        createTransientReviewOutput("local-policy-", owner),
        { policyFallbacks: ["Team review.md"] },
      );
      assert.equal(readFileSync(join(checkout, policyName), "utf8"), "link.md");
      const policy = execFileSync("git", ["cat-file", "--batch", "--follow-symlinks"], {
        cwd: checkout,
        encoding: "utf8",
        input: "HEAD:" + policyName + "\n",
      });
      assert.match(policy, / blob 16\ncommitted policy\n$/);
      assert.equal(git(checkout, "status", "--porcelain"), "");
    } finally {
      owner.cleanup();
    }
  });

test("online issue preparation admits missing blob sizes before acquisition at the pinned revision", () => {
  const f = partialCloneFixture();
  const owner = createTransientReviewOutput("review-partial-issue-");
  try {
    assert.throws(
      () =>
        materializeLocalReviewTree(
          f.target,
          f.headSha,
          createTransientReviewOutput("offline-tree-", owner),
        ),
      /remote blob size metadata is unavailable/,
    );
    assert.throws(
      () =>
        materializeLocalReviewTree(
          f.target,
          f.headSha,
          createTransientReviewOutput("oversized-tree-", owner),
          { resolveBlobSizes: (ids) => new Map(ids.map((id) => [id, 2 ** 31])) },
        ),
      /exceed/,
    );
    assert.equal(objectExistsOffline(f.target, f.addedBlobSha), false);
    const checkout = materializeLocalReviewTree(
      f.target,
      f.headSha,
      createTransientReviewOutput("issue-tree-", owner),
      { resolveBlobSizes: resolveFixtureBlobSizes(f.source) },
    );
    assert.equal(git(checkout, "rev-parse", "HEAD"), f.headSha);
    assert.equal(readFileSync(join(checkout, "added.txt"), "utf8"), "new implementation\n");
  } finally {
    owner.cleanup();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("scoped review hydrates bare issue line anchors and their ancestor policies", () => {
  const owner = createTransientReviewOutput("anchored-partial-");
  try {
    const source = join(owner.path, "source");
    const partial = join(owner.path, "partial");
    mkdirSync(join(source, "src"), { recursive: true });
    git(source, "init", "-q", "--template=");
    const expected = new Map([
      [".editorconfig", "root = true\n"],
      ["src/worker.ts", "export const worker = 1;\n"],
      ["src/AGENTS.md", "Worker review instructions.\n"],
      ["Dockerfile", "FROM scratch\n"],
      ["entry.js", "export default 1;\n"],
      [".formatter.json", "{}\n"],
    ]);
    for (const [path, value] of expected) writeFileSync(join(source, path), value);
    writeFileSync(join(source, "README.md"), "Resident root witness.\n");
    writeFileSync(join(source, "other.txt"), "Unrelated content.\n");
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "issue references",
    );
    git(source, "config", "uploadpack.allowFilter", "true");
    git(
      owner.path,
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(source).href,
      partial,
    );
    const head = git(source, "rev-parse", "HEAD");
    git(partial, "sparse-checkout", "set", "--no-cone", "/README.md");
    git(partial, "checkout", "--detach", head);
    const index = readFileSync(join(partial, ".git", "index"));
    const object = (path: string) => git(source, "rev-parse", head + ":" + path);
    for (const path of expected.keys())
      assert.equal(objectExistsOffline(partial, object(path)), false);
    const prose = Array.from({ length: 140 }, (_, index) => "word" + index).join(" ");
    const evidencePaths = issueReviewPaths(
      prose + " Check src/worker.ts#L42",
      "See (Dockerfile#L4-L7), entry.js#L2, .editorconfig#L42 and ./.formatter.json:1:2.",
    );
    assert.equal(evidencePaths.length, 128);
    const checkout = materializeLocalReviewTree(
      partial,
      head,
      createTransientReviewOutput("issue-", owner),
      {
        evidencePaths,
        resolveBlobSizes: resolveFixtureBlobSizes(source),
      },
    );
    for (const [path, value] of expected) assertPinnedCheckoutText(checkout, path, value);
    assert.equal(objectExistsOffline(partial, object("other.txt")), false);
    assert.deepEqual(readFileSync(join(partial, ".git", "index")), index);
  } finally {
    owner.cleanup();
  }
});

test("sparse policy links traverse directory symlinks before parent components", (t) => {
  const owner = createTransientReviewOutput("sparse-policy-parents-");
  try {
    const source = join(owner.path, "source");
    const partial = join(owner.path, "partial");
    mkdirSync(join(source, "docs", "releases", "v1"), { recursive: true });
    git(source, "init", "-q", "--template=");
    writeFileSync(join(source, "input.txt"), "issue evidence");
    writeFileSync(join(source, "docs", "review.md"), "lexical decoy");
    writeFileSync(join(source, "docs", "releases", "review.md"), "tracked physical policy");
    writeFileSync(join(source, "docs", "releases", "v1", "unused.txt"), "unrelated child");
    git(source, "add", ".");
    for (const [name, target] of [
      ["AGENTS.md", "docs/current/../review.md"],
      ["docs/current", "releases/v1"],
    ] as const) {
      const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: source,
        input: target,
        encoding: "utf8",
      }).trim();
      git(source, "update-index", "--add", "--cacheinfo", "120000," + oid + "," + name);
    }
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "linked policy",
    );
    git(source, "config", "uploadpack.allowFilter", "true");
    git(
      owner.path,
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(source).href,
      partial,
    );
    const head = git(source, "rev-parse", "HEAD");
    const oid = (path: string) => git(source, "rev-parse", head + ":" + path);
    git(partial, "sparse-checkout", "set", "--no-cone", "/input.txt");
    git(partial, "checkout", "--detach", head);
    const index = readFileSync(join(partial, ".git", "index"));
    const allowed = new Set(["AGENTS.md", "docs/current", "docs/releases/review.md"].map(oid));
    for (const id of allowed) assert.equal(objectExistsOffline(partial, id), false);
    const checkout = materializeLocalReviewTree(
      partial,
      head,
      createTransientReviewOutput("tree-", owner),
      {
        evidencePaths: ["input.txt"],
        resolveBlobSizes: (ids) =>
          new Map(
            ids.map((id) => {
              assert.ok(allowed.has(id), "only governing policy blobs can be fetched");
              return [id, Number(git(source, "cat-file", "-s", id))];
            }),
          ),
      },
    );
    const policy = join(checkout, "AGENTS.md");
    if (!fs.lstatSync(policy).isSymbolicLink()) {
      assert.equal(readFileSync(policy, "utf8"), "docs/current/../review.md");
    } else if (process.platform === "win32") {
      // Win32 collapses current/.. before opening the path. Check a full native
      // checkout to distinguish that behavior from a missing Git target.
      const full = join(owner.path, "full");
      git(owner.path, "clone", "-c", "core.symlinks=true", "--no-local", source, full);
      assert.equal(readFileSync(join(full, "AGENTS.md"), "utf8"), "lexical decoy");
      assert.throws(() => readFileSync(policy), { code: "ENOENT" });
      t.diagnostic("Verified full and sparse Windows native policy link reads");
    } else {
      assert.equal(readFileSync(policy, "utf8"), "tracked physical policy");
    }
    assert.equal(
      readFileSync(join(checkout, "docs", "releases", "review.md"), "utf8"),
      "tracked physical policy",
    );
    const result = execFileSync(
      "git",
      ["-c", "protocol.allow=never", "cat-file", "--batch", "--follow-symlinks"],
      {
        cwd: checkout,
        input: "HEAD:AGENTS.md\n",
        encoding: "utf8",
      },
    );
    assert.equal(result, oid("docs/releases/review.md") + " blob 23\ntracked physical policy\n");
    assert.deepEqual(fs.readdirSync(join(checkout, "docs", "releases", "v1")), []);
    for (const path of ["docs/review.md", "docs/releases/v1/unused.txt"]) {
      assert.equal(existsSync(join(checkout, path)), false);
      assert.equal(objectExistsOffline(partial, oid(path)), false);
    }
    assert.deepEqual(readFileSync(join(partial, ".git", "index")), index);
    assert.equal(git(checkout, "status", "--porcelain"), "");
  } finally {
    owner.cleanup();
  }
});

test("pathless local issues keep unrelated partial-clone blobs remote", () => {
  const owner = createTransientReviewOutput("pathless-partial-");
  try {
    const source = join(owner.path, "source");
    const partial = join(owner.path, "partial");
    mkdirSync(source);
    git(source, "init", "-q", "--template=");
    const policy = "Root policy.\n";
    const readme = "A locally available tracked checkout witness.\n";
    writeFileSync(join(source, "AGENTS.md"), policy);
    writeFileSync(join(source, "README.md"), readme);
    writeFileSync(join(source, "archive.bin"), Buffer.alloc(512, 0));
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "pathless issue",
    );
    git(source, "config", "uploadpack.allowFilter", "true");
    git(
      owner.path,
      "clone",
      "--no-checkout",
      "--filter=blob:none",
      pathToFileURL(source).href,
      partial,
    );
    const base = git(source, "rev-parse", "HEAD");
    for (const name of ["AGENTS.md", "README.md"]) {
      const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: partial,
        input: readFileSync(join(source, name)),
        encoding: "utf8",
      }).trim();
      assert.equal(oid, git(source, "rev-parse", base + ":" + name));
    }
    git(partial, "sparse-checkout", "set", "--no-cone", "/AGENTS.md", "/README.md");
    git(partial, "-c", "protocol.allow=never", "checkout", "--detach", base);
    // The caller remains on the original checkout while the review follows a newer tip.
    const rules = "* text=auto\n";
    writeFileSync(join(source, ".gitattributes"), rules);
    mkdirSync(join(source, "optional"));
    writeFileSync(join(source, "optional", ".gitattributes"), "*.md text\n");
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-C",
      "HEAD",
    );
    git(partial, "fetch", "--filter=blob:none", "origin", "HEAD");
    const head = git(partial, "rev-parse", "FETCH_HEAD");
    const attributes = git(source, "rev-parse", head + ":.gitattributes");
    const optional = git(source, "rev-parse", head + ":optional/.gitattributes");
    assert.equal(objectExistsOffline(partial, attributes), false);
    assert.equal(objectExistsOffline(partial, optional), false);
    const archived = git(source, "rev-parse", head + ":archive.bin");
    assert.equal(objectExistsOffline(partial, archived), false);
    const index = readFileSync(join(partial, ".git", "index"));
    const registrations = git(partial, "worktree", "list", "--porcelain");
    const requested: string[] = [];
    for (const body of ["Review the current behavior.", "Look for `missing/entry.ts`."]) {
      const evidencePaths = issueReviewPaths("Investigate the issue", body);
      const workspace = createTransientReviewOutput("issue-checkout-", owner);
      const checkout = materializeLocalReviewTree(partial, head, workspace, {
        evidencePaths,
        resolveBlobSizes: (ids) => {
          assert.deepEqual(ids, [attributes]);
          requested.push(...ids);
          return new Map([[attributes, Buffer.byteLength(rules)]]);
        },
      });
      assertPinnedCheckoutText(checkout, ".gitattributes", rules);
      assertPinnedCheckoutText(checkout, "AGENTS.md", policy);
      assertPinnedCheckoutText(checkout, "README.md", readme);
      assert.equal(existsSync(join(checkout, "archive.bin")), false);
      workspace.cleanup();
      assert.equal(objectExistsOffline(partial, optional), false);
      assert.equal(objectExistsOffline(partial, archived), false);
      assert.deepEqual(readFileSync(join(partial, ".git", "index")), index);
      assert.equal(git(partial, "worktree", "list", "--porcelain"), registrations);
    }
    assert.deepEqual(requested, [attributes]);
  } finally {
    owner.cleanup();
  }
});

test("scoped review Git overrides survive restrictive shell environment filtering", () => {
  const caller = {
    ...process.env,
    GIT_INDEX_FILE: "caller-index",
    GIT_DIR: "caller-admin",
    git_common_dir: "caller-common",
  };
  const env = Object.fromEntries(
    Object.entries({ ...reviewCheckoutEnvironment(caller), ...offlineLfsEnvironment }).filter(
      ([name]) => !/KEY|TOKEN|SECRET/i.test(name),
    ),
  );
  assert.equal(env.GIT_INDEX_FILE, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.git_common_dir, undefined);
  assert.equal(
    execFileSync("git", ["config", "--get", "filter.lfs.required"], {
      env,
      encoding: "utf8",
    }).trim(),
    "false",
  );
  assert.equal(
    execFileSync("git", ["config", "--get", "filter.lfs.process"], {
      env,
      encoding: "utf8",
    }).trim(),
    "",
  );
});

function assertPinnedCheckoutText(cwd: string, file: string, canonical: string): void {
  const object = "HEAD:" + file;
  assert.deepEqual(
    execFileSync("git", ["cat-file", "blob", object], { cwd }),
    Buffer.from(canonical),
  );
  assert.deepEqual(
    readFileSync(join(cwd, file)),
    execFileSync("git", ["cat-file", "--filters", object], { cwd }),
  );
}

test("scoped review Git commands select their checkout and honor an explicit private index", () => {
  const owner = createTransientReviewOutput("checkout-command-env-");
  const previous = [process.env.GIT_INDEX_FILE, process.env.GIT_DIR];
  try {
    const target = join(owner.path, "target");
    const caller = join(owner.path, "caller");
    for (const path of [target, caller]) {
      mkdirSync(path);
      git(path, "init", "--template=");
      writeFileSync(join(path, basename(path)), "");
      git(path, "add", basename(path));
    }
    process.env.GIT_DIR = join(caller, ".git");
    process.env.GIT_INDEX_FILE = join(caller, ".git", "index");
    const args = ["ls-files"];
    const options = { cwd: target };
    assert.equal(runText("git", args, options), "target");
    const [result] = runTextConcurrently([{ command: "git", args, options }], 1);
    assert.deepEqual(result, { output: "target" });
    assert.equal(
      runText("git", args, { ...options, env: { GIT_INDEX_FILE: join(caller, ".git", "index") } }),
      "caller",
    );
  } finally {
    for (const [index, key] of ["GIT_INDEX_FILE", "GIT_DIR"].entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
    owner.cleanup();
  }
});

test("scoped review keeps pinned context and limits policy checks to applicable ancestors", () => {
  const owner = createTransientReviewOutput("scoped-review-");
  const repo = join(owner.path, "repo");
  const gitInput = (args: string[], input: string | Buffer) =>
    execFileSync("git", args, { cwd: repo, input, encoding: "utf8" }).trim();
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
    git(repo, "config", "core.symlinks", "false");
    for (const dir of ["docs", "examples", "prior", "rules"]) mkdirSync(join(repo, dir));
    writeFileSync(join(repo, "rules", "policy.md"), "committed scoped instructions\n");
    writeFileSync(join(repo, "examples", "example.ts"), "export const example = true;\n");
    writeFileSync(join(repo, "prior", "readme.md"), "before the rename\n");
    writeFileSync(join(repo, "context.txt"), "pinned supplementary context\n");
    git(repo, "add", ".");
    const link = (name: string, target: string) => {
      const oid = gitInput(["hash-object", "-w", "--stdin"], target);
      git(repo, "update-index", "--add", "--cacheinfo", "120000," + oid + "," + name);
    };
    link("docs/AGENTS.md", "../rules/policy.md");
    link("examples/AGENTS.md", "absent.md");
    link("prior/AGENTS.md", "../rules/policy.md");
    git(repo, "commit", "-qm", "base");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "mv", "prior/readme.md", "docs/file[1].md");
    git(repo, "commit", "-qm", "rename");
    const hostedDir = join(owner.path, "hosted");
    const head = git(repo, "rev-parse", "HEAD");
    assert.ok(
      materializePullRequestReviewTree({
        targetDir: repo,
        worktreeDir: hostedDir,
        itemNumber: 1,
        headSha: head,
        baseSha: base,
      }),
    );
    assert.equal(readFileSync(join(hostedDir, "examples", "AGENTS.md"), "utf8"), "absent.md");
    assertPinnedCheckoutText(hostedDir, "context.txt", "pinned supplementary context\n");
    assert.ok(removePullRequestReviewTree({ targetDir: repo, worktreeDir: hostedDir }));
    // The encoded file predates the range. Only its canonical Git bytes are needed for extra context.
    writeFileSync(join(repo, ".gitattributes"), "*.wide working-tree-encoding=UTF-16LE\n");
    writeFileSync(join(repo, "archive.wide"), Buffer.from("committed wide text\n", "utf16le"));
    git(repo, "add", ".gitattributes", "archive.wide");
    git(repo, "commit", "-qm", "store encoded archive");
    const wideBase = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "docs", "file[1].md"), "selected documentation change\n");
    git(repo, "add", "docs/file[1].md");
    git(repo, "commit", "-qm", "update documentation");
    const wideHead = git(repo, "rev-parse", "HEAD");
    const config = readFileSync(join(repo, ".git", "config"));
    const index = readFileSync(join(repo, ".git", "index"));
    const before = git(repo, "worktree", "list", "--porcelain");
    const ws = createTransientReviewOutput("bounded-local-", owner);
    const checkout = materializeLocalReviewTree(repo, wideHead, ws, { baseSha: wideBase });
    assertPinnedCheckoutText(checkout, "docs/file[1].md", "selected documentation change\n");
    assertPinnedCheckoutText(checkout, "rules/policy.md", "committed scoped instructions\n");
    assert.equal(existsSync(join(checkout, "examples", "AGENTS.md")), false);
    assert.equal(existsSync(join(checkout, "archive.wide")), false);
    assert.equal(git(checkout, "show", "HEAD:archive.wide"), "committed wide text");
    assert.equal(git(checkout, "status", "--porcelain"), "");
    assert.equal(git(checkout, "diff-index", "--cached", "HEAD"), "");
    ws.cleanup();
    assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
    assert.deepEqual(readFileSync(join(repo, ".git", "config")), config);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
    const partial = join(owner.path, "partial");
    git(repo, "config", "uploadpack.allowFilter", "true");
    git(
      owner.path,
      "clone",
      "--no-checkout",
      "--filter=blob:none",
      pathToFileURL(repo).href,
      partial,
    );
    const archived = git(repo, "rev-parse", wideHead + ":archive.wide");
    assert.equal(objectExistsOffline(partial, archived), false);
    const scopedPartial = materializeLocalReviewTree(
      partial,
      wideHead,
      createTransientReviewOutput("partial-scope-", owner),
      { baseSha: wideBase, resolveBlobSizes: resolveFixtureBlobSizes(repo) },
    );
    assertPinnedCheckoutText(scopedPartial, "rules/policy.md", "committed scoped instructions\n");
    assert.equal(objectExistsOffline(partial, archived), false);
    const unrelated = git(repo, "rev-parse", wideHead + ":examples/example.ts");
    const hints = { evidencePaths: ["archive.wide"] };
    assert.throws(() =>
      materializeLocalReviewTree(
        partial,
        wideHead,
        createTransientReviewOutput("offline-hint-", owner),
        hints,
      ),
    );
    assert.throws(
      () =>
        materializeLocalReviewTree(
          partial,
          wideHead,
          createTransientReviewOutput("oversized-hint-", owner),
          {
            ...hints,
            resolveBlobSizes(ids) {
              const sizes = resolveFixtureBlobSizes(repo)(ids);
              if (sizes.has(archived)) sizes.set(archived, 2 ** 31 + 1);
              return sizes;
            },
          },
        ),
      /missing blob bytes exceed/,
    );
    assert.equal(objectExistsOffline(partial, archived), false);
    const issue = materializeLocalReviewTree(
      partial,
      wideHead,
      createTransientReviewOutput("online-hint-", owner),
      {
        ...hints,
        resolveBlobSizes: resolveFixtureBlobSizes(repo),
      },
    );
    assert.equal(objectExistsOffline(partial, archived), true);
    assert.equal(objectExistsOffline(partial, unrelated), false);
    assert.equal(existsSync(join(issue, "archive.wide")), false);
    assert.equal(
      git(issue, "-c", "protocol.allow=never", "show", "HEAD:archive.wide"),
      "committed wide text",
    );
    const noMatch = materializeLocalReviewTree(
      repo,
      wideHead,
      createTransientReviewOutput("unmatched-hint-", owner),
      {
        evidencePaths: issueReviewPaths(
          "read docs/file.md",
          "Check examples/removed.ts before closing.",
        ),
      },
    );
    assert.equal(existsSync(join(noMatch, "examples", "AGENTS.md")), false);
    assert.throws(
      () =>
        materializeLocalReviewTree(
          repo,
          wideHead,
          createTransientReviewOutput("scoped-issue-", owner),
          { evidencePaths: ["examples/example.ts"] },
        ),
      /must point to a tracked file in the selected revision/,
    );
  } finally {
    owner.cleanup();
  }
});

test(
  "local review validates only the governing tracked fallback name",
  { skip: process.platform === "win32" },
  () => {
    const owner = createTransientReviewOutput("review-policy-fallback-");
    const repo = join(owner.path, "source");
    const optional = "Optional\\rules.md";
    const selection = reviewPolicySelection([optional, "TEAM.md"]);
    try {
      mkdirSync(repo);
      git(repo, "init", "--template=");
      git(repo, "config", "user.name", "Reviewer");
      git(repo, "config", "user.email", "review@example.invalid");
      git(repo, "config", "commit.gpgSign", "false");
      writeFileSync(join(repo, "TEAM.md"), "Tracked team policy.\n");
      const commit = () => {
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "select tracked policy");
      };
      const checkout = () =>
        materializeLocalReviewTree(
          repo,
          git(repo, "rev-parse", "HEAD"),
          createTransientReviewOutput("view-", owner),
          selection,
        );
      commit();
      writeFileSync(join(repo, optional), "Operator-only policy.\n");
      assert.equal(existsSync(join(checkout(), optional)), false);
      assert.match(selection.prompt("review"), /\["TEAM\.md"\]$/);
      rmSync(join(repo, optional));
      fs.symlinkSync("TEAM.md", join(repo, optional));
      commit();
      assert.throws(checkout, /requires a portable checkout filename/);
      writeFileSync(join(repo, "AGENTS.md"), "Tracked standard policy.\n");
      commit();
      const shadowed = checkout();
      assertPinnedCheckoutText(shadowed, "AGENTS.md", "Tracked standard policy.\n");
      assert.equal(existsSync(join(shadowed, optional)), false);
      assert.equal(selection.prompt("review"), "review");
    } finally {
      owner.cleanup();
    }
  },
);

test("scoped review skips encoded witnesses and resolves literal issue paths", () => {
  const owner = createTransientReviewOutput("review-witness-selection-");
  const repo = join(owner.path, "repo");
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
    for (const dir of ["archive", "deploy", "src", "zplain"]) mkdirSync(join(repo, dir));
    writeFileSync(
      join(repo, "archive", ".gitattributes"),
      "*.txt working-tree-encoding=UTF-16LE\n",
    );
    writeFileSync(
      join(repo, "archive", "notes.txt"),
      Buffer.from("encoded historical checkout candidate\n", "utf16le"),
    );
    for (let i = 0; i < 265; i++)
      writeFileSync(
        join(repo, "archive", i + ".txt"),
        Buffer.from("encoded historical text\n", "utf16le"),
      );
    writeFileSync(join(repo, "deploy", "AGENTS.md"), "Policy for deployment files only.\n");
    writeFileSync(join(repo, "AGENTS.override.md"), "Root override.\n");
    writeFileSync(join(repo, "archive", "AGENTS.md"), "Inactive fallback.\n");
    writeFileSync(join(repo, "archive", "AGENTS.override.md"), "Archive tracked override.\n");
    writeFileSync(join(repo, "deploy", "Dockerfile"), "FROM scratch\n");
    writeFileSync(join(repo, "deploy", "config with spaces"), "file named in the issue\n");
    writeFileSync(join(repo, "src", "Team rules.md"), "Team rule.\n");
    writeFileSync(join(repo, "src", "second.md"), "Shadowed.\n");
    writeFileSync(join(repo, "src", "options.ts"), "x = 0\n");
    writeFileSync(join(repo, "zplain", "notes.txt"), "ordinary tracked checkout candidate\n");
    git(repo, "add", ".");
    const setEvidenceLink = (target: string) => {
      const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        input: target,
        encoding: "utf8",
      }).trim();
      git(repo, "update-index", "--add", "--cacheinfo", "120000," + oid + ",src/current");
    };
    setEvidenceLink("options.ts");
    git(repo, "commit", "-qm", "base");
    const base = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "src", "options.ts"), "x = 1\n");
    git(repo, "add", "src/options.ts");
    const targetName = "../archive/notes.txt";
    setEvidenceLink(targetName);
    git(repo, "commit", "-qm", "short change");
    writeFileSync(join(repo, "deploy", "AGENTS.override.md"), "operator policy");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "src", "personal.md"), "Caller-only policy.");
    writeFileSync(join(repo, "src", "Team rules.md"), "Changed only on disk.");
    const selection = reviewPolicySelection(["personal.md", "Team rules.md", "second.md"]);
    const local = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("short-range-", owner),
      { ...selection, baseSha: base },
    );
    assertPinnedCheckoutText(local, "src/Team rules.md", "Team rule.\n");
    assert.equal(existsSync(join(local, "src", "personal.md")), false);
    assert.equal(existsSync(join(local, "src", "second.md")), false);
    assert.match(selection.prompt("review"), /\["Team rules.md"\]$/);
    const link = join(local, "src", "current");
    if (fs.lstatSync(link).isSymbolicLink())
      assert.equal(fs.readlinkSync(link), normalize(targetName));
    else assert.equal(readFileSync(link, "utf8"), targetName);
    assert.equal(
      execFileSync("git", ["cat-file", "blob", "HEAD:src/current"], {
        cwd: local,
        encoding: "utf8",
      }),
      targetName,
    );
    assertPinnedCheckoutText(local, "zplain/notes.txt", "ordinary tracked checkout candidate\n");
    assert.equal(existsSync(join(local, "archive", "notes.txt")), false);
    assert.equal(existsSync(join(local, "deploy", "AGENTS.md")), false);
    assert.equal(git(local, "status", "--porcelain"), "");
    const hints = issueReviewPaths(
      "Check deploy/Dockerfile",
      'Read "deploy/config with spaces", `archive/notes.txt` and `missing/AGENTS.md`.',
    );
    const issue = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("issue-literals-", owner),
      { evidencePaths: hints },
    );
    assertPinnedCheckoutText(issue, "deploy/Dockerfile", "FROM scratch\n");
    assertPinnedCheckoutText(issue, "AGENTS.override.md", "Root override.\n");
    assertPinnedCheckoutText(issue, "archive/AGENTS.override.md", "Archive tracked override.\n");
    assert.equal(existsSync(join(issue, "archive", "AGENTS.md")), false);
    assert.equal(existsSync(join(issue, "deploy", "AGENTS.override.md")), false);
    assert.equal(existsSync(join(issue, "archive", "notes.txt")), false);
    assert.equal(git(issue, "ls-files", "-t", "--", "archive/notes.txt"), "S archive/notes.txt");
    assert.equal(
      git(issue, "-c", "protocol.allow=never", "show", "HEAD:archive/notes.txt"),
      "encoded historical checkout candidate",
    );
    assertPinnedCheckoutText(issue, "deploy/config with spaces", "file named in the issue\n");
    assertPinnedCheckoutText(issue, "deploy/AGENTS.md", "Policy for deployment files only.\n");
  } finally {
    owner.cleanup();
  }
});

for (const format of ["sha1", "sha256"]) {
  test("scoped review uses private Git metadata and bounded ident in " + format, (t) => {
    const owner = createTransientReviewOutput("review-private-admin-");
    const repo = join(owner.path, "repo");
    mkdirSync(repo);
    const ws = createTransientReviewOutput("read-only-source-", owner);
    const admin = join(repo, ".git");
    const originalFs = fs.statfsSync;
    try {
      git(repo, "init", "--template=", "--object-format=" + format);
      git(repo, "config", "user.name", "Reviewer");
      git(repo, "config", "user.email", "review@example.invalid");
      git(repo, "config", "commit.gpgSign", "false");
      git(repo, "config", "core.autocrlf", "false");
      mkdirSync(join(admin, "info"), { recursive: true });
      writeFileSync(join(admin, "info", "attributes"), "code.js ident text eol=crlf\n");
      const original = "$Id$$Id$\n".repeat(2048);
      writeFileSync(join(repo, "code.js"), original);
      git(repo, "add", "code.js");
      git(repo, "commit", "-qm", "identified source");
      git(repo, "tag", "fixture-release");
      const head = git(repo, "rev-parse", "HEAD");
      const registration = git(repo, "worktree", "list", "--porcelain");
      const index = readFileSync(join(admin, "index"));
      const config = readFileSync(join(admin, "config"));
      // The capacity check belongs to scratch even where Windows cannot enforce POSIX modes.
      t.mock.method(fs, "statfsSync", (path: fs.PathLike) => {
        assert.ok(!["objects", "worktrees", ".git"].includes(basename(String(path))));
        return originalFs(path);
      });
      syncBuiltinESMExports();
      chmodSync(admin, 0o555);
      const view = materializeLocalReviewTree(repo, head, ws);
      assert.ok(fs.statSync(join(view, ".git")).isDirectory());
      assertPinnedCheckoutText(view, "code.js", original);
      const oid = git(repo, "rev-parse", "HEAD:code.js");
      assert.equal(
        readFileSync(join(view, "code.js"), "utf8"),
        ("$Id: " + oid + " $$Id: " + oid + " $\r\n").repeat(2048),
      );
      assert.equal(git(view, "rev-parse", "fixture-release"), head);
      assert.equal(git(view, "status", "--porcelain"), "");
      assert.equal(git(repo, "worktree", "list", "--porcelain"), registration);
      ws.cleanup();
      assert.equal(existsSync(view), false);
      assert.deepEqual(readFileSync(join(admin, "index")), index);
      assert.deepEqual(readFileSync(join(admin, "config")), config);

      t.mock.restoreAll();
      let probes = 0;
      t.mock.method(fs, "statfsSync", (path: fs.PathLike) => ({
        ...originalFs(path),
        bsize: 4096,
        // Attribute inspection has space. At checkout only 128 KiB remains above the reserve.
        bavail: ++probes === 1 ? 1024 * 1024 : (1024 * 1024 * 1024 + 128 * 1024) / 4096,
      }));
      syncBuiltinESMExports();
      assert.throws(
        () =>
          materializeLocalReviewTree(
            repo,
            head,
            createTransientReviewOutput("ident-budget-", owner),
          ),
        /projected|workspace/,
      );
      assert.equal(git(repo, "worktree", "list", "--porcelain"), registration);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (existsSync(admin)) chmodSync(admin, 0o755);
      owner.cleanup();
    }
  });
}

test("hosted review preserves its full detached tree when a local policy is dangling", () => {
  const owner = createTransientReviewOutput("hosted-policy-links-");
  const source = join(owner.path, "source");
  try {
    mkdirSync(source);
    git(source, "init", "--template=");
    git(source, "config", "user.name", "Reviewer");
    git(source, "config", "user.email", "review@example.invalid");
    git(source, "config", "commit.gpgSign", "false");
    git(source, "config", "core.symlinks", "false");
    writeFileSync(join(source, "input.txt"), "previous input\n");
    git(source, "add", "input.txt");
    for (const [name, target] of [
      ["AGENTS.override.md", "missing.md"],
      ["AGENTS.md", "input.txt"],
    ] as const) {
      const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: source,
        input: target,
        encoding: "utf8",
      }).trim();
      git(source, "update-index", "--add", "--cacheinfo", "120000," + oid + "," + name);
    }
    git(source, "commit", "-qm", "tracked policies");
    const baseSha = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "input.txt"), "new input\n");
    git(source, "add", "input.txt");
    git(source, "commit", "-qm", "update source");
    const worktreeDir = join(owner.path, "hosted");
    const options = {
      targetDir: source,
      worktreeDir,
      itemNumber: 1,
      headSha: git(source, "rev-parse", "HEAD"),
      baseSha,
    };
    const before = git(source, "worktree", "list", "--porcelain");
    let selected = false;
    assert.ok(
      materializePullRequestReviewTree({
        ...options,
        onPolicySelection: () => {
          selected = true;
        },
      }),
    );
    assert.equal(selected, false);
    for (const file of ["AGENTS.md", "AGENTS.override.md", "input.txt"]) {
      assert.equal(git(worktreeDir, "ls-files", "-t", "--", file), "H " + file);
      assert.equal(
        readFileSync(join(worktreeDir, file), "utf8").trim(),
        git(worktreeDir, "cat-file", "blob", "HEAD:" + file),
      );
    }
    assert.equal(git(worktreeDir, "status", "--porcelain"), "");
    assert.ok(removePullRequestReviewTree(options));
    assert.throws(
      () => materializePullRequestReviewTree({ ...options, localOnly: true }),
      /must point to a tracked file/,
    );
    assert.equal(git(source, "worktree", "list", "--porcelain"), before);
  } finally {
    owner.cleanup();
  }
});

test("scoped review names the applicable dangling policy after a valid link", () => {
  const owner = createTransientReviewOutput("review-policy-diagnostic-");
  try {
    const repo = owner.path;
    git(repo, "init", "--template=");
    writeFileSync(join(repo, "policy.md"), "tracked review instructions\n");
    git(repo, "add", "policy.md");
    for (const [path, text] of [
      ["AGENTS.md", "policy.md"],
      ["AGENTS.override.md", "missing.md"],
    ]) {
      const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        input: text,
        encoding: "utf8",
      }).trim();
      git(repo, "update-index", "--add", "--cacheinfo", "120000," + oid + "," + path);
    }
    git(
      repo,
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=review@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "policy links",
    );
    const head = git(repo, "rev-parse", "HEAD");
    assert.throws(
      () => materializeLocalReviewTree(repo, head, createTransientReviewOutput("bad-link-", owner)),
      {
        message:
          'Linked policy "AGENTS.override.md" must point to a tracked file in the selected revision.',
        reviewedHeadSha: head,
        diagnosticReason: "source_incompatible",
      },
    );
    const fallback = git(repo, "rev-parse", "HEAD:AGENTS.override.md");
    const override = git(repo, "rev-parse", "HEAD:AGENTS.md");
    git(repo, "update-index", "--cacheinfo", "120000," + fallback + ",AGENTS.md");
    git(repo, "update-index", "--cacheinfo", "120000," + override + ",AGENTS.override.md");
    git(
      repo,
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=review@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "use working override",
    );
    const view = materializeLocalReviewTree(
      repo,
      git(repo, "rev-parse", "HEAD"),
      createTransientReviewOutput("effective-link-", owner),
    );
    assert.equal(existsSync(join(view, "AGENTS.md")), false);
    assertPinnedCheckoutText(view, "policy.md", "tracked review instructions\n");
    const prior = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "next.md"), "changed link source evidence\n");
    git(repo, "add", "next.md");
    const next = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "next.md",
      encoding: "utf8",
    }).trim();
    git(repo, "update-index", "--cacheinfo", "120000," + next + ",AGENTS.md");
    git(
      repo,
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=review@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "change shadowed policy link",
    );
    const changed = materializeLocalReviewTree(
      repo,
      git(repo, "rev-parse", "HEAD"),
      createTransientReviewOutput("changed-link-", owner),
      { baseSha: prior },
    );
    const link = join(changed, "AGENTS.md");
    assert.equal(
      fs.lstatSync(link).isSymbolicLink() ? fs.readlinkSync(link) : readFileSync(link, "utf8"),
      "next.md",
    );
    assert.equal(git(changed, "status", "--porcelain"), "");
    const danglingOid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "missing-next.md",
      encoding: "utf8",
    }).trim();
    git(repo, "update-index", "--cacheinfo", "120000," + danglingOid + ",AGENTS.md");
    git(
      repo,
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=review@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "change shadowed link bytes",
    );
    const dangling = materializeLocalReviewTree(
      repo,
      git(repo, "rev-parse", "HEAD"),
      createTransientReviewOutput("shadowed-dangling-", owner),
      { baseSha: prior },
    );
    const raw = join(dangling, "AGENTS.md");
    assert.equal(
      fs.lstatSync(raw).isSymbolicLink() ? fs.readlinkSync(raw) : readFileSync(raw, "utf8"),
      "missing-next.md",
    );
    assert.equal(git(dangling, "status", "--porcelain"), "");
  } finally {
    owner.cleanup();
  }
});

test("scoped review freezes the effective source attributes for admission and private Git", () => {
  const owner = createTransientReviewOutput("review-attribute-layers-");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    const repo = join(owner.path, "repo");
    mkdirSync(repo);
    git(repo, "init", "--template=");
    const globalConfig = join(owner.path, "global.config");
    const globalAttrs = join(owner.path, "global.attributes");
    writeFileSync(globalAttrs, "*.ps1 working-tree-encoding=UTF-16LE\n");
    git(repo, "config", "--file", globalConfig, "core.attributesFile", globalAttrs);
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    const selected = join(repo, ".git", "selected.attributes");
    writeFileSync(selected, "*.ps1 ident text eol=crlf\n");
    git(
      repo,
      "config",
      "--file",
      join(repo, ".git", "included"),
      "core.attributesFile",
      ".git/selected.attributes",
    );
    git(repo, "config", "--local", "include.path", "included");
    writeFileSync(join(repo, "task.ps1"), "echo '$Id$'\n");
    git(repo, "add", "task.ps1");
    git(
      repo,
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=review@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "script",
    );
    const head = git(repo, "rev-parse", "HEAD");
    const view = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("attribute-view-", owner),
    );
    const expected = execFileSync("git", ["cat-file", "--filters", "HEAD:task.ps1"], { cwd: repo });
    assert.deepEqual(readFileSync(join(view, "task.ps1")), expected);
    writeFileSync(selected, "*.ps1 working-tree-encoding=UTF-16LE\n");
    assert.equal(
      git(view, "check-attr", "ident", "working-tree-encoding", "--", "task.ps1"),
      "task.ps1: ident: set\ntask.ps1: working-tree-encoding: unspecified",
    );
    assert.equal(git(view, "status", "--porcelain"), "");
    writeFileSync(selected, "");
    const empty = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("empty-attributes-", owner),
    );
    assert.equal(
      git(empty, "check-attr", "working-tree-encoding", "--", "task.ps1"),
      "task.ps1: working-tree-encoding: unspecified",
    );
    assert.deepEqual(
      readFileSync(join(empty, "task.ps1")),
      execFileSync("git", ["cat-file", "--filters", "HEAD:task.ps1"], { cwd: repo }),
    );
    assert.equal(git(empty, "status", "--porcelain"), "");
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    owner.cleanup();
  }
});

test("scoped review checks encoded changes against their pinned blob before checkout", () => {
  const owner = createTransientReviewOutput("review-identity-encoding-");
  const repo = join(owner.path, "source");
  const path = "draft.legacy";
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
    writeFileSync(
      join(repo, ".gitattributes"),
      "*.legacy text eol=lf working-tree-encoding=ISO-8859-1\n",
    );
    writeFileSync(join(repo, path), "previous source\n");
    writeFileSync(join(repo, "unrelated.txt"), "unrelated context stays in the promisor store\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    const baseSha = git(repo, "rev-parse", "HEAD");
    const changed = "review the changed ASCII source $Id$\n";
    writeFileSync(join(repo, path), changed);
    git(repo, "add", path);
    git(repo, "commit", "-qm", "change encoded source");
    const head = git(repo, "rev-parse", "HEAD");
    const callerIndex = readFileSync(join(repo, ".git", "index"));
    const callerWorktrees = git(repo, "worktree", "list", "--porcelain");
    const checkout = () =>
      materializeLocalReviewTree(repo, head, createTransientReviewOutput("encoded-view-", owner), {
        baseSha,
      });
    const view = checkout();
    assertPinnedCheckoutText(view, path, changed);
    assert.equal(git(view, "status", "--porcelain"), "");

    git(repo, "config", "uploadpack.allowFilter", "true");
    const partial = join(owner.path, "partial");
    git(
      owner.path,
      "clone",
      "--no-checkout",
      "--filter=blob:none",
      pathToFileURL(repo).href,
      partial,
    );
    const unrelated = git(repo, "rev-parse", head + ":unrelated.txt");
    assert.throws(
      () =>
        materializeLocalReviewTree(partial, head, createTransientReviewOutput("offline-", owner), {
          baseSha,
        }),
      /metadata is unavailable/,
    );
    const hydrated = materializeLocalReviewTree(
      partial,
      head,
      createTransientReviewOutput("online-", owner),
      {
        baseSha,
        resolveBlobSizes: resolveFixtureBlobSizes(repo),
      },
    );
    assertPinnedCheckoutText(hydrated, path, changed);
    assert.equal(objectExistsOffline(partial, unrelated), false);
    const admin = join(repo, ".git", "info");
    mkdirSync(admin, { recursive: true });
    for (const attr of [
      "ident",
      "text eol=crlf",
      "working-tree-encoding=UTF-16LE",
      "working-tree-encoding=unknown-test-charset",
      "filter=lfs",
    ]) {
      writeFileSync(join(admin, "attributes"), "*.legacy " + attr + "\n");
      assert.throws(checkout, /working-tree-encoding|LFS filter/);
    }
    rmSync(join(admin, "attributes"));
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), callerIndex);
    assert.equal(git(repo, "worktree", "list", "--porcelain"), callerWorktrees);
    writeFileSync(join(repo, path), Buffer.from("caf\xe9\n", "latin1"));
    git(repo, "add", path);
    git(repo, "commit", "-qm", "change physical representation");
    assert.throws(
      () =>
        materializeLocalReviewTree(
          repo,
          git(repo, "rev-parse", "HEAD"),
          createTransientReviewOutput("nonidentity-", owner),
          { baseSha: head },
        ),
      /working-tree-encoding/,
    );
  } finally {
    owner.cleanup();
  }
});

test("scoped review admits byte-identical files with inactive filter drivers", () => {
  const owner = createTransientReviewOutput("review-inactive-filter-");
  const repo = join(owner.path, "source");
  const file = "draft.txt";
  const name = "Legacy.Name";
  const marker = join(owner.path, "driver-ran");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    mkdirSync(repo);
    process.env.GIT_CONFIG_GLOBAL = join(owner.path, "gitconfig");
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "core.symlinks", "false");
    writeFileSync(
      join(repo, ".gitattributes"),
      "*.txt filter=Legacy.Name text eol=lf\nAGENTS.md filter=Legacy.Name text eol=crlf\n" +
        "rules/policy.md filter=Legacy.Name text eol=lf\n",
    );
    writeFileSync(join(repo, "AGENTS.md"), "Root policy\r\n");
    for (const name of ["rules", "nested"]) mkdirSync(join(repo, name));
    writeFileSync(join(repo, "rules", "policy.md"), "Scoped policy\n");
    writeFileSync(join(repo, "nested", "AGENTS.md"), "../rules/policy.md");
    writeFileSync(join(repo, "nested", "context.txt"), "Tracked evidence\n");
    writeFileSync(join(repo, "spare.dat"), "Unrelated context\n");
    writeFileSync(join(repo, file), "base\n");
    git(repo, "add", ".");
    const target = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "../rules/policy.md",
      encoding: "utf8",
    }).trim();
    git(repo, "update-index", "--add", "--cacheinfo", "120000," + target + ",nested/AGENTS.md");
    git(repo, "commit", "-qm", "base");
    const baseSha = git(repo, "rev-parse", "HEAD");
    const text = "updated $Id$\n";
    writeFileSync(join(repo, file), text);
    git(repo, "add", file);
    git(repo, "commit", "-qm", "changed filtered file");
    const head = git(repo, "rev-parse", "HEAD");
    const index = readFileSync(join(repo, ".git", "index"));
    const registrations = git(repo, "worktree", "list", "--porcelain");
    const driver = "echo should-not-run > " + JSON.stringify(marker.replaceAll("\\", "/"));
    const checkout = () =>
      materializeLocalReviewTree(repo, head, createTransientReviewOutput("view-", owner), {
        baseSha,
      });
    const first = checkout();
    assertPinnedCheckoutText(first, file, text);
    assert.equal(existsSync(join(first, "spare.dat")), true);
    assertPinnedCheckoutText(first, "AGENTS.md", "Root policy\n");
    assert.equal(readFileSync(join(first, "AGENTS.md"), "utf8"), "Root policy\r\n");
    const info = join(repo, ".git", "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "attributes"), "AGENTS.md working-tree-encoding=UTF-16LE\n");
    const encoded = checkout();
    assertPinnedCheckoutText(encoded, "AGENTS.md", "Root policy\n");
    assert.deepEqual(
      readFileSync(join(encoded, "AGENTS.md")),
      Buffer.from("Root policy\r\n", "utf16le"),
    );
    writeFileSync(
      join(info, "attributes"),
      "spare.dat working-tree-encoding=UTF-16LE\nrules/policy.md eol=crlf working-tree-encoding=UTF-16LE\n",
    );
    const projected = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("projected-", owner),
      { baseSha, evidencePaths: ["nested/context.txt"] },
    );
    assert.equal(existsSync(join(projected, "spare.dat")), false);
    assertPinnedCheckoutText(projected, "AGENTS.md", "Root policy\n");
    assertPinnedCheckoutText(projected, "rules/policy.md", "Scoped policy\n");
    assert.deepEqual(
      readFileSync(join(projected, "rules", "policy.md")),
      Buffer.from("Scoped policy\r\n", "utf16le"),
    );
    rmSync(join(info, "attributes"));
    const include = join(owner.path, "scratch-config");
    git(repo, "config", "--file", include, "filter." + name + ".smudge", driver);
    git(repo, "config", "--file", include, "filter." + name + ".required", "true");
    git(
      repo,
      "config",
      "--global",
      "includeIf.gitdir:**/review-trees/**.path",
      include.replaceAll("\\", "/"),
    );
    git(repo, "config", "filter.legacy.name.smudge", driver);
    git(repo, "config", "filter." + name + ".required", "off");
    const guarded = checkout();
    assertPinnedCheckoutText(guarded, file, text);
    assert.equal(git(guarded, "check-attr", "filter", file), file + ": filter: " + name);
    assert.equal(git(guarded, "config", "--get", "filter." + name + ".smudge"), "");
    assert.equal(
      git(guarded, "config", "--bool", "--get", "filter." + name + ".required"),
      "false",
    );
    assert.equal(git(guarded, "status", "--porcelain"), "");
    for (const key of ["clean", "smudge", "process", "required"]) {
      git(repo, "config", "filter." + name + "." + key, key === "required" ? "true" : driver);
      assert.throws(checkout, /unbounded filter/);
      git(repo, "config", "--unset", "filter." + name + "." + key);
    }
    git(repo, "config", "include.path", include.replaceAll("\\", "/"));
    assert.throws(checkout, /unbounded filter/);
    git(repo, "config", "--unset", "include.path");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt ident\n");
    assert.throws(checkout, /must preserve the pinned blob/);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), index);
    assert.equal(git(repo, "worktree", "list", "--porcelain"), registrations);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    owner.cleanup();
  }
});

test("scoped review preserves branches and annotated tags in Git’s selected ref store", (t) => {
  const owner = createTransientReviewOutput("review-ref-store-");
  const repo = join(owner.path, "source");
  const config = join(owner.path, "gitconfig");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=", "-b", "main");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
    git(repo, "config", "tag.gpgSign", "false");
    writeFileSync(join(repo, "README.md"), "inspect this release tag\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "release");
    git(repo, "tag", "-am", "release candidate", "v1.0.0");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/remotes/upstream/main", head);
    process.env.GIT_CONFIG_GLOBAL = config;
    git(repo, "config", "--file", config, "init.defaultRefFormat", "reftable");
    const probe = join(owner.path, "probe");
    git(repo, "init", "--template=", probe);
    if (git(probe, "rev-parse", "--show-ref-format") !== "reftable") {
      t.skip("Git does not support init.defaultRefFormat=reftable");
      return;
    }
    const view = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("view-", owner),
    );
    assert.equal(git(view, "rev-parse", "--show-ref-format"), "reftable");
    for (const ref of [
      "refs/heads/main",
      "refs/remotes/upstream/main",
      "refs/tags/v1.0.0",
      "v1.0.0^{}",
    ])
      assert.equal(
        git(view, "rev-parse", "--verify", ref),
        git(repo, "rev-parse", "--verify", ref),
      );
    assert.equal(git(view, "status", "--porcelain"), "");
    assert.equal(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: view }).status, 1);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    owner.cleanup();
  }
});

test("scoped review supplies readable Swift source for a deletion-only range", () => {
  const owner = createTransientReviewOutput("swift-read-challenge-");
  const repo = join(owner.path, "source");
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    const input = (args: string[], data: string) =>
      execFileSync("git", args, { cwd: repo, input: data, encoding: "utf8" }).trim();
    const text = "let answer: Int = 42\n// $Id$\n";
    const oid = input(["hash-object", "-w", "--stdin"], text);
    const shortText = Array.from(
      { length: 64 },
      (_, i) =>
        "100644 blob " +
        input(["hash-object", "-w", "--stdin"], "tiny" + i + "\n") +
        "\tDecoy" +
        i +
        ".txt\n",
    ).join("");
    const nearLimit = "a".repeat(496) + "$Id$\n";
    const longOid = input(["hash-object", "-w", "--stdin"], nearLimit);
    const almostFull = "read the checkout\n" + "$Id$\n".repeat(48_000);
    const fullOid = input(["hash-object", "-w", "--stdin"], almostFull);
    const rows =
      shortText +
      "100644 blob " +
      fullOid +
      "\tA0.swift\n" +
      "100644 blob " +
      longOid +
      "\tA1.swift\n" +
      "100644 blob " +
      longOid +
      "\tA2.swift\n" +
      Array.from(
        { length: 8193 },
        (_, i) => "100644 blob " + oid + "\tSource" + i + ".swift\n",
      ).join("");
    const base = input(
      ["commit-tree", input(["mktree"], rows + "100644 blob " + oid + "\tObsolete.swift\n")],
      "before\n",
    );
    const head = input(["commit-tree", input(["mktree"], rows), "-p", base], "delete source\n");
    git(repo, "update-ref", "HEAD", head);
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    for (const [attributes, expected, content] of [
      ["*.swift text eol=lf\n", "A0.swift", almostFull],
      ["*.swift text eol=crlf\n", "A1.swift", nearLimit],
      ["*.swift ident\nA2.swift -ident\n", "A2.swift", nearLimit],
      ["*.swift ident\n", "Source0.swift", text],
      ["*.swift ident filter=Legacy.Name\n", "Source0.swift", text],
    ] as const) {
      writeFileSync(join(repo, ".git", "info", "attributes"), attributes);
      const view = materializeLocalReviewTree(
        repo,
        head,
        createTransientReviewOutput("view-", owner),
        { baseSha: base },
      );
      const present = git(view, "ls-files", "-t")
        .split("\n")
        .filter((entry) => entry.startsWith("H "));
      assert.equal(present.length, 1);
      assert.equal(present[0], "H " + expected);
      assertPinnedCheckoutText(view, expected, content);
      if (expected === "Source0.swift")
        assert.ok(readFileSync(join(view, expected), "utf8").includes("$Id: " + oid + " $"));
      assert.equal(git(view, "status", "--porcelain"), "");
    }
  } finally {
    owner.cleanup();
  }
});

test("scoped review uses a binary witness only for hash-based checkout inspection", (t) => {
  const owner = createTransientReviewOutput("binary-checkout-witness-");
  const source = join(owner.path, "source");
  try {
    mkdirSync(source);
    git(source, "init", "--template=");
    git(source, "config", "user.name", "Reviewer");
    git(source, "config", "user.email", "review@example.invalid");
    const input = (args: string[], data: string | Buffer) =>
      execFileSync("git", args, { cwd: source, input: data, encoding: "utf8" }).trim();
    const bytes = Buffer.alloc(300 * 1024, 0xff);
    const oid = input(["hash-object", "-w", "--stdin"], bytes);
    const text = input(["hash-object", "-w", "--stdin"], "the last readable source\n");
    const larger = input(["hash-object", "-w", "--stdin"], Buffer.alloc(bytes.length * 2, 0xff));
    const assets =
      "100644 blob " +
      larger +
      "\tA-large.bin\n" +
      Array.from({ length: 8193 }, (_, i) => "100644 blob " + oid + "\tasset-" + i + ".bin\n").join(
        "",
      );
    const baseSha = input(
      ["commit-tree", input(["mktree"], assets + "100644 blob " + text + "\tdeleted.txt\n")],
      "base\n",
    );
    const head = input(
      ["commit-tree", input(["mktree"], assets), "-p", baseSha],
      "delete last text file\n",
    );
    git(source, "update-ref", "HEAD", head);
    t.mock.property(process, "env", { ...process.env });
    for (const runner of ["codex", "openclaw"]) {
      process.env.CLAWSWEEPER_RUNNER = runner;
      const view = materializeLocalReviewTree(
        source,
        head,
        createTransientReviewOutput("view-", owner),
        { baseSha },
      );
      const present = git(view, "ls-files", "-t")
        .split("\n")
        .filter((line) => line.startsWith("H "));
      if (runner === "codex") {
        assert.equal(present.length, 1);
        const path = present[0]!.slice(2);
        assert.deepEqual(readFileSync(join(view, path)), bytes);
        assert.equal(git(view, "hash-object", "--no-filters", "--", path), oid);
      } else assert.deepEqual(present, []);
    }
  } finally {
    owner.cleanup();
  }
});

test("scoped review reaches tracked files beneath a wide directory tree", (t) => {
  const owner = createTransientReviewOutput("wide-checkout-witness-");
  const source = join(owner.path, "source");
  try {
    mkdirSync(source);
    git(source, "init", "--template=");
    git(source, "config", "user.name", "Reviewer");
    git(source, "config", "user.email", "review@example.invalid");
    const input = (args: string[], data: string) =>
      execFileSync("git", args, { cwd: source, input: data, encoding: "utf8" }).trim();
    const content = "a tracked nested checkout witness\n";
    const blob = input(["hash-object", "-w", "--stdin"], content);
    const files = Array.from(
      { length: 265 },
      (_, i) => "100644 blob " + blob + "\tfile-" + i + ".txt\n",
    ).join("");
    const subtree = input(["mktree"], "040000 tree " + input(["mktree"], files) + "\tsrc\n");
    const rows = Array.from(
      { length: 31 },
      (_, i) => "040000 tree " + subtree + "\tproject-" + i + "\n",
    ).join("");
    const binary = input(["hash-object", "-w", "--stdin"], "\0binary\n");
    const assets = input(
      ["mktree"],
      Array.from(
        { length: 274 },
        (_, i) => "100644 blob " + binary + "\tasset-" + i + ".bin\n",
      ).join(""),
    );
    const wide = input(
      ["mktree"],
      Array.from({ length: 30 }, (_, i) => "040000 tree " + assets + "\tbucket-" + i + "\n").join(
        "",
      ),
    );
    const readme = input(["mktree"], "100644 blob " + blob + "\tREADME.md\n");
    const filler = input(["mktree"], "100644 blob " + binary + "\tonly.bin\n");
    const siblings =
      "040000 tree " +
      wide +
      "\ta-assets\n" +
      Array.from({ length: 29 }, (_, i) => "040000 tree " + filler + "\tmiddle-" + i + "\n").join(
        "",
      ) +
      "040000 tree " +
      readme +
      "\tzz-docs\n";
    t.mock.property(process, "env", { ...process.env });
    for (const [forest, expected] of [
      [rows, /^project-\d+\/src\/file-\d+\.txt$/],
      [siblings, /^zz-docs\/README\.md$/],
    ] as const) {
      const baseSha = input(
        ["commit-tree", input(["mktree"], forest + "100644 blob " + blob + "\tdeleted.txt\n")],
        "before\n",
      );
      const head = input(
        ["commit-tree", input(["mktree"], forest), "-p", baseSha],
        "delete source\n",
      );
      git(source, "update-ref", "HEAD", head);
      for (const runner of ["codex", "openclaw"]) {
        process.env.CLAWSWEEPER_RUNNER = runner;
        const view = materializeLocalReviewTree(
          source,
          head,
          createTransientReviewOutput("view-", owner),
          { baseSha },
        );
        const present = git(view, "ls-files", "-t")
          .split("\n")
          .filter((line) => line.startsWith("H "));
        assert.equal(present.length, 1);
        const path = present[0]!.slice(2);
        assert.match(path, expected);
        assertPinnedCheckoutText(view, path, content);
      }
    }
  } finally {
    owner.cleanup();
  }
});

test("scoped review admits a small change in a tree above both whole-checkout limits", () => {
  const owner = createTransientReviewOutput("large-local-review-");
  const repo = join(owner.path, "repo");
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    const input = (args: string[], bytes: string | Buffer) =>
      execFileSync("git", args, { cwd: repo, input: bytes, encoding: "utf8" }).trim();
    const blob = input(["hash-object", "-w", "--stdin"], Buffer.alloc(8192, 65));
    const group = input(
      ["mktree"],
      Array.from({ length: 512 }, (_, i) => "100644 blob " + blob + "\tfile-" + i + "\n").join(""),
    );
    const manifest = input(["hash-object", "-w", "--stdin"], "{}\n");
    const codex = input(["mktree"], "100644 blob " + manifest + "\tpackage.json\n");
    const extensions = input(["mktree"], "040000 tree " + codex + "\tcodex\n");
    const tree = (text: string) =>
      input(
        ["mktree"],
        "040000 tree " +
          extensions +
          "\textensions\n" +
          Array.from(
            { length: 392 },
            (_, i) => "040000 tree " + group + "\tgroup-" + i + "\n",
          ).join("") +
          "100644 blob " +
          input(["hash-object", "-w", "--stdin"], text) +
          "\tREADME.md\n",
      );
    const commit = (tree: string, parent?: string) =>
      input(
        [
          "-c",
          "user.name=Reviewer",
          "-c",
          "user.email=review@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "commit-tree",
          tree,
          ...(parent ? ["-p", parent] : []),
        ],
        "fixture\n",
      );
    const base = commit(tree("before documentation change\n"));
    const head = commit(tree("after documentation change\n"), base);
    git(repo, "update-ref", "HEAD", head);
    const checkout = materializeLocalReviewTree(
      repo,
      head,
      createTransientReviewOutput("large-tree-", owner),
      { baseSha: base, setupPaths: ["extensions/codex/package.json"] },
    );
    assertPinnedCheckoutText(checkout, "extensions/codex/package.json", "{}\n");
    assertPinnedCheckoutText(checkout, "README.md", "after documentation change\n");
    assert.equal(existsSync(join(checkout, "group-0")), false);
    assert.equal(git(checkout, "rev-parse", "HEAD"), head);
    assert.equal(git(checkout, "cat-file", "-s", "HEAD:group-391/file-511"), "8192");
    assert.equal(git(checkout, "diff-index", "--cached", "HEAD"), "");
    assert.equal(git(checkout, "status", "--porcelain"), "");
  } finally {
    owner.cleanup();
  }
});

test("local LFS evidence respects file capacity and allocation rounding", () => {
  const owner = createTransientReviewOutput("local-lfs-budget-");
  try {
    const source = join(owner.path, "source");
    const checkout = join(owner.path, "tree");
    mkdirSync(source);
    mkdirSync(checkout);
    const content = Buffer.from("x");
    const oid = createHash("sha256").update(content).digest("hex");
    writeFileSync(join(source, "small.asset"), content);
    writeFileSync(
      join(checkout, "small.asset"),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 1\n`,
    );
    const media = join(checkout, ".git", "clawsweeper-lfs", oid);
    for (const budget of [
      { bytes: 8191, files: 1 },
      { bytes: 8192, files: 0 },
      { bytes: 8192, files: 1 },
    ]) {
      copyVerifiedLocalLfsAssets(source, checkout, ["small.asset"], { ...budget, blockSize: 4096 });
      assert.equal(existsSync(media), budget.bytes === 8192 && budget.files === 1);
    }
    assert.deepEqual(readFileSync(media), content);
  } finally {
    owner.cleanup();
  }
});

test("local reviews preserve only unchanged verified Git LFS assets", (t) => {
  if (spawnSync("git", ["lfs", "version"]).status !== 0) return t.skip("Git LFS is unavailable");
  const owner = createTransientReviewOutput("review-local-lfs-");
  const repo = join(owner.path, "source");
  try {
    mkdirSync(repo);
    git(repo, "init", "--template=");
    git(repo, "config", "user.name", "Reviewer");
    git(repo, "config", "user.email", "review@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
    git(repo, "lfs", "install", "--local", "--skip-repo");
    git(repo, "commit", "--allow-empty", "-qm", "before asset");
    const beforeAsset = git(repo, "rev-parse", "HEAD");
    git(repo, "lfs", "track", "*.asset");
    writeFileSync(join(repo, "image.asset"), "selected asset");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "store asset");
    const baseSha = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "docs.md"), "docs-only change");
    git(repo, "add", "docs.md");
    git(repo, "commit", "-qm", "edit docs");
    const headSha = git(repo, "rev-parse", "HEAD");
    const readAsset = (base: string) => {
      const ws = createTransientReviewOutput("local-lfs-", owner);
      try {
        const checkout = materializeLocalReviewTree(repo, headSha, ws, { baseSha: base });
        assert.equal(git(checkout, "status", "--porcelain"), "");
        assert.equal(readFileSync(join(checkout, "image.asset"), "utf8"), pointer);
        const media = join(
          checkout,
          ".git",
          "clawsweeper-lfs",
          pointer.match(/oid sha256:([a-f0-9]{64})/)![1]!,
        );
        return existsSync(media) ? readFileSync(media, "utf8") : null;
      } finally {
        ws.cleanup();
      }
    };
    const pointer = git(repo, "show", headSha + ":image.asset") + "\n";
    assert.match(pointer, /oid sha256:/);
    const batch = join(owner.path, "batch");
    mkdirSync(batch);
    const oid = pointer.match(/oid sha256:([a-f0-9]{64})/)![1]!;
    for (const [index, base] of [baseSha, beforeAsset].entries()) {
      const worktreeDir = join(batch, String(index));
      const options = {
        targetDir: repo,
        worktreeDir,
        baseSha: base,
        headSha,
        itemNumber: index + 1,
        localOnly: true,
      };
      assert.ok(materializePullRequestReviewTree(options));
      const media = join(worktreeDir, ".git", "clawsweeper-lfs", oid);
      if (index === 0) {
        assert.equal(readFileSync(media, "utf8"), "selected asset");
        assert.match(localLfsEvidencePrompt("review", worktreeDir), /[.]git\/clawsweeper-lfs/);
      } else {
        assert.equal(existsSync(media), false);
        assert.equal(localLfsEvidencePrompt("review", worktreeDir), "review");
      }
      assert.ok(removePullRequestReviewTree(options));
      assert.deepEqual(fs.readdirSync(batch), []);
    }
    assert.equal(readAsset(baseSha), "selected asset");
    git(repo, "lfs", "install", "--local", "--skip-repo", "--force", "--skip-smudge");
    assert.equal(readAsset(baseSha), "selected asset");
    writeFileSync(join(repo, "image.asset"), "different data");
    assert.equal(readAsset(baseSha), null);
    rmSync(join(repo, "image.asset"));
    assert.equal(readAsset(baseSha), null);
    writeFileSync(join(repo, "image.asset"), "selected asset");
    const emptyTree = git(repo, "hash-object", "-t", "tree", "--stdin");
    assert.equal(readAsset(emptyTree), null);
  } finally {
    owner.cleanup();
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// Fake \`gh api graphql\` for blob sizes: answers each aliased object from the
// fixture's source repository, and null for objects it does not hold.
function reviewBlobGhScript(source: string, onRequest = ""): string {
  return `const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
assert.deepEqual([args[0], args[1], args[2]], ["api", "graphql", "-f"]);
assert.deepEqual(args.slice(4), ["--jq", ".data.repository"]);
const query = args[3].slice("query=".length);
${onRequest}
const repository = {};
for (const [, alias, oid] of query.matchAll(/(b\\d+): object\\(oid: "([0-9a-f]{40})"\\)/g)) {
  try {
    const type = execFileSync("git", ["cat-file", "-t", oid], { cwd: ${JSON.stringify(source)}, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const byteSize = Number(execFileSync("git", ["cat-file", "-s", oid], { cwd: ${JSON.stringify(source)}, encoding: "utf8" }).trim());
    repository[alias] = type === "blob" ? { oid, byteSize } : {};
  } catch {
    repository[alias] = null;
  }
}
process.stdout.write(JSON.stringify(repository));
`;
}

function ensureShallowPullRequestReviewHead(targetDir: string, headSha: string): boolean {
  git(
    targetDir,
    "fetch",
    "-q",
    "--filter=blob:none",
    "--depth=1",
    "origin",
    "refs/pull/982/head:refs/clawsweeper/review-cache/head-982",
  );
  return objectExistsOffline(targetDir, `${headSha}^{commit}`);
}

function partialCloneFixture({
  extraFiles = 0,
  largeFiles = [],
  prefetchHead = true,
  historicalBase = false,
  attributes = false,
}: {
  extraFiles?: number;
  largeFiles?: number[];
  prefetchHead?: boolean;
  historicalBase?: boolean;
  attributes?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-review-promisor-"));
  const origin = join(root, "origin.git");
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  git(root, "init", "--bare", "-q", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(source, "init", "-q", "-b", "main");
  git(source, "config", "user.name", "ClawSweeper Review Test");
  git(source, "config", "user.email", "review-test@example.com");
  git(source, "config", "commit.gpgsign", "false");
  writeFileSync(join(source, "changed.txt"), "before\n");
  writeFileSync(join(source, "removed.txt"), "remove me\n");
  if (historicalBase) {
    writeFileSync(join(source, "mode.txt"), "mode only\n");
    for (let index = 0; index < extraFiles; index++) {
      writeFileSync(join(source, `additional-${index}.txt`), `before ${index}\n`);
    }
    for (const [index, bytes] of largeFiles.entries()) {
      const data = Buffer.alloc(bytes, index + 10);
      data[0] = 0;
      writeFileSync(join(source, `large-${index}.bin`), data);
    }
  }
  git(source, "add", ".");
  git(source, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/library`);
  git(source, "commit", "-qm", "base");
  const baseSha = git(source, "rev-parse", "HEAD");
  git(source, "remote", "add", "origin", origin);
  git(source, "push", "-q", "origin", "main");

  git(source, "checkout", "-qb", "feature");
  writeFileSync(join(source, "changed.txt"), "after\n");
  writeFileSync(join(source, "added.txt"), "new implementation\n");
  mkdirSync(join(source, "nested"));
  writeFileSync(join(source, "nested", "feature[1].txt"), "nested literal\n");
  writeFileSync(join(source, ":(glob)literal.txt"), "pathspec literal\n");
  if (attributes) writeFileSync(join(source, ".gitattributes"), "*.txt -text\n");
  for (let index = 0; index < extraFiles; index += 1) {
    writeFileSync(join(source, `additional-${index}.txt`), `additional ${index}\n`);
  }
  for (const [index, bytes] of largeFiles.entries()) {
    const data = Buffer.alloc(bytes, index + 1);
    data[0] = 0;
    writeFileSync(join(source, `large-${index}.bin`), data);
  }
  git(source, "rm", "-q", "removed.txt");
  git(source, "add", ".");
  git(source, "update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},vendor/library`);
  if (historicalBase) {
    chmodSync(join(source, "mode.txt"), 0o755);
    git(source, "update-index", "--chmod=+x", "mode.txt");
  }
  git(source, "commit", "-qm", "feature");
  const headSha = git(source, "rev-parse", "HEAD");
  const addedBlobSha = git(source, "rev-parse", "HEAD:added.txt");
  const changedBlobSha = git(source, "rev-parse", "HEAD:changed.txt");
  git(source, "push", "-q", "origin", "HEAD:refs/pull/982/head");
  if (historicalBase) {
    git(source, "checkout", "-q", "main");
    writeFileSync(join(source, "changed.txt"), "current main\n");
    git(source, "rm", "-q", "removed.txt");
    for (let index = 0; index < extraFiles; index++) {
      writeFileSync(join(source, `additional-${index}.txt`), `main ${index}\n`);
    }
    for (const [index] of largeFiles.entries()) {
      writeFileSync(join(source, `large-${index}.bin`), "main binary replacement\n");
    }
    git(source, "add", ".");
    git(source, "commit", "-qm", "advance main past pinned base");
    git(source, "push", "-q", "origin", "main");
  }
  git(
    root,
    "clone",
    "-q",
    "--filter=blob:none",
    "--branch",
    "main",
    "--single-branch",
    `file://${origin}`,
    target,
  );
  if (prefetchHead) {
    git(
      target,
      "fetch",
      "-q",
      "--filter=blob:none",
      "origin",
      "refs/pull/982/head:refs/clawsweeper/review-cache/head-982",
      "--depth=1",
    );
  }
  return { root, source, target, baseSha, headSha, addedBlobSha, changedBlobSha };
}

function resolveFixtureBlobSizes(source: string) {
  return (objectIds: readonly string[]) => {
    const output = execFileSync("git", ["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
      cwd: source,
      encoding: "utf8",
      input: `${objectIds.join("\n")}\n`,
    });
    return new Map(
      output
        .trim()
        .split("\n")
        .map((line) => {
          const [oid, bytes] = line.split(" ");
          return [oid!, Number(bytes)];
        }),
    );
  };
}

function movedBaseFixture(deleted = false) {
  const fixture = partialCloneFixture({ prefetchHead: false });
  git(fixture.source, "checkout", "-q", "main");
  writeFileSync(join(fixture.source, "base.txt"), "REST-pinned base\n");
  git(fixture.source, "add", ".");
  git(fixture.source, "commit", "-qm", "base pin");
  const pinnedBase = git(fixture.source, "rev-parse", "HEAD");
  git(fixture.source, "push", "-q", "origin", "main", "HEAD:refs/heads/retained-base");
  git(fixture.source, "reset", "--hard", fixture.baseSha);
  writeFileSync(join(fixture.source, "replacement.txt"), "rewritten branch\n");
  git(fixture.source, "add", ".");
  git(fixture.source, "commit", "-qm", "rewrite base branch");
  git(fixture.source, "push", "-q", "--force", "origin", "main");
  if (deleted) git(join(fixture.root, "origin.git"), "update-ref", "-d", "refs/heads/main");
  return { ...fixture, pinnedBase };
}

for (const deleted of [false, true]) {
  test(`pinned base survives a ${deleted ? "deleted" : "force-pushed"} branch and reuses complete objects`, (t) => {
    const fixture = movedBaseFixture(deleted);
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const options = {
      targetDir: fixture.target,
      sha: fixture.pinnedBase,
      sourceRef: "refs/heads/main",
      destinationRef: "refs/clawsweeper/review-cache/base-982",
      phase: "base" as const,
    };
    assert.equal(objectExistsOffline(fixture.target, fixture.pinnedBase), false);
    assert.equal(ensureReviewTreeCommit(options), true);
    assert.equal(git(fixture.target, "rev-parse", options.destinationRef), fixture.pinnedBase);
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(
      reachable(fixture.target, fixture.pinnedBase),
      reachable(fixture.source, fixture.pinnedBase),
    );
    git(fixture.target, "remote", "set-url", "origin", join(fixture.root, "unavailable.git"));
    assert.equal(ensureReviewTreeCommit(options), true, "warm reuse must not fetch");
    assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(git(fixture.target, "status", "--porcelain"), "");
  });
}

test("unavailable base pin preserves native failure and structured acquisition identity", (t) => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const missing = "f".repeat(40);
  assert.throws(
    () =>
      ensureReviewTreeCommit({
        targetDir: fixture.target,
        sha: missing,
        sourceRef: "refs/heads/main",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
        phase: "base",
      }),
    (error: unknown) => {
      assert.ok(error instanceof ReviewGitError);
      assert.equal(error.diagnosticReason, "review_commit_fetch_failed");
      assert.ok(error.status! > 0);
      assert.match(error.stderr, /not our ref|couldn't find remote ref/);
      assert.deepEqual(error.commitAcquisition, {
        phase: "base",
        requestedSha: missing,
        source: "pin",
        commit: "missing",
        history: "complete",
      });
      return true;
    },
  );
});

test("a successful pin fetch cannot admit a non-commit object", (t) => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  assert.throws(
    () =>
      ensureReviewTreeCommit({
        targetDir: fixture.target,
        sha: fixture.addedBlobSha,
        sourceRef: "refs/pull/982/head",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
        phase: "base",
      }),
    (error: unknown) => {
      assert.ok(error instanceof ReviewGitError);
      assert.equal(error.diagnosticReason, "review_commits_unavailable");
      assert.equal(error.status, 0);
      assert.equal(error.commitAcquisition?.commit, "missing");
      return true;
    },
  );
});

test("successful fetches that leave shallow ancestry cannot admit a present pin", (t) => {
  const fixture = partialCloneFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const nativeSpawn = childProcess.spawnSync;
  mockReviewGitTransport(t, (command, args, options) =>
    command === "git" && args.includes("fetch")
      ? { status: 0, signal: null, stdout: "", stderr: "" }
      : nativeSpawn(command, args, options),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () =>
      ensureReviewTreeCommit({
        targetDir: fixture.target,
        sha: fixture.headSha,
        sourceRef: "refs/pull/982/head",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
        phase: "base",
      }),
    (error: unknown) => {
      assert.ok(error instanceof ReviewGitError);
      assert.equal(error.diagnosticReason, "review_commits_unavailable");
      assert.equal(error.status, 0);
      assert.equal(error.commitAcquisition?.commit, "present");
      assert.equal(error.commitAcquisition?.history, "shallow");
      return true;
    },
  );
});

test("successful incomplete base fetch retains its actual zero exit and missing-pin diagnostic", (t) => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const nativeSpawn = childProcess.spawnSync;
  const fetches: string[] = [];
  mockReviewGitTransport(t, (command, args, options) => {
    if (command === "git" && args.includes("fetch")) {
      fetches.push(args.at(-1));
      return { status: 0, signal: null, stdout: "", stderr: "" };
    }
    return nativeSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () =>
      ensureReviewTreeCommit({
        targetDir: fixture.target,
        sha: fixture.headSha,
        sourceRef: "refs/heads/main",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
        phase: "base",
      }),
    (error: unknown) => {
      assert.ok(error instanceof ReviewGitError);
      assert.equal(error.diagnosticReason, "review_commits_unavailable");
      assert.equal(error.status, 0);
      assert.deepEqual(error.commitAcquisition, {
        phase: "base",
        requestedSha: fixture.headSha,
        source: "pin",
        commit: "missing",
        history: "complete",
      });
      return true;
    },
  );
  assert.equal(fetches.length, 2);
});

test("ref and pinned-object acquisition share the original absolute deadline", (t) => {
  const fixture = movedBaseFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const nativeSpawn = childProcess.spawnSync;
  let now = Date.now();
  const deadlineAt = now + 10_000;
  const timeouts: number[] = [];
  let probes = 0;
  t.mock.method(Date, "now", () => now);
  mockReviewGitTransport(t, (command, args, options) => {
    probes++;
    if (command === "git" && args.includes("fetch")) {
      timeouts.push(options.timeout);
      const result = nativeSpawn(command, args, options);
      if (timeouts.length === 1) now += 7_500;
      return result;
    }
    return nativeSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(
    ensureReviewTreeCommit({
      targetDir: fixture.target,
      sha: fixture.pinnedBase,
      sourceRef: "refs/heads/main",
      destinationRef: "refs/clawsweeper/review-cache/base-982",
      phase: "base",
      deadlineAt,
    }),
    true,
  );
  assert.deepEqual(timeouts, [10_000, 2_500]);
  const completedProbes = probes;
  assert.throws(
    () =>
      ensureReviewTreeCommit({
        targetDir: fixture.target,
        sha: fixture.pinnedBase,
        sourceRef: "refs/heads/main",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
        phase: "base",
        deadlineAt: now,
      }),
    { errorCode: "ETIMEDOUT" },
  );
  assert.equal(probes, completedProbes, "even warm probes must obey the caller deadline");
});

function objectExistsOffline(cwd: string, sha: string): boolean {
  return (
    spawnSync("git", ["-c", "protocol.allow=never", "cat-file", "-e", sha], {
      cwd,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: "ignore",
    }).status === 0
  );
}

test("commit admission stays offline when Git ignores the lazy-fetch environment flag", () => {
  const { root, target, headSha } = partialCloneFixture({ prefetchHead: false });
  const previousEnv = process.env;
  try {
    const wrapper = join(root, "git-without-no-lazy-fetch.mjs");
    const calls = join(root, "git-calls.jsonl");
    writeFileSync(
      wrapper,
      `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
delete process.env.GIT_NO_LAZY_FETCH;
const result = spawnSync("git", args, { env: process.env, stdio: "inherit" });
process.exit(result.status ?? 1);`,
    );
    git(target, "config", "protocol.file.allow", "always");
    process.env = {
      ...previousEnv,
      GIT_ALLOW_PROTOCOL: "file",
      GIT_BIN: process.execPath,
      GIT_BIN_ARGS: JSON.stringify([wrapper]),
    };
    const options = {
      targetDir: target,
      sha: headSha,
      sourceRef: "refs/pull/982/head",
      destinationRef: "refs/clawsweeper/review-cache/head-982",
      phase: "head" as const,
    };
    assert.equal(ensureReviewTreeCommit(options), true);
    const explicitFetches = () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
        .filter((args) => args[0] === "fetch");
    assert.equal(
      explicitFetches().length,
      1,
      "a missing commit must reach the owned fetch, not an implicit probe fetch",
    );
    assert.equal(ensureReviewTreeCommit(options), true);
    assert.equal(
      explicitFetches().length,
      1,
      "installed commits remain reusable without transport",
    );
  } finally {
    process.env = previousEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

function populateFixtureHeadBlobs(source: string, target: string, headSha: string): void {
  const entries = git(
    source,
    "ls-tree",
    "-r",
    "--format=%(objectmode) %(objectname)",
    headSha,
  ).split("\n");
  for (const entry of entries) {
    const [mode, objectId] = entry.split(" ");
    if (!["100644", "100755", "120000"].includes(mode ?? "") || !objectId) continue;
    execFileSync("git", ["cat-file", "blob", objectId], {
      cwd: target,
      stdio: "ignore",
    });
  }
}

// Shallow fixtures must acquire complete ancestry without truncating history
// already retained behind the pinned base.
function reviewHistoryFixture({
  commitsBeforeBranch,
  commitsAfterBranch,
  commitsAfterMerge = 0,
  commitsPastBase = 0,
  cloneDepth,
  baseRefreshDepth = 50,
  mergeBaseIntoFeature = false,
  publishPullRef = true,
}: {
  commitsBeforeBranch: number;
  commitsAfterBranch: number;
  commitsAfterMerge?: number;
  commitsPastBase?: number;
  cloneDepth?: number;
  baseRefreshDepth?: number | null;
  mergeBaseIntoFeature?: boolean;
  publishPullRef?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-review-history-"));
  const origin = join(root, "origin.git");
  const source = join(root, "source");
  const target = join(root, "target");
  mkdirSync(source);
  git(root, "init", "--bare", "-q", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(source, "init", "-q", "-b", "main");
  // Keep history-fixture construction from racing Git's detached maintenance.
  git(source, "config", "maintenance.auto", "false");
  git(source, "config", "user.name", "ClawSweeper Review Test");
  git(source, "config", "user.email", "review-test@example.com");
  git(source, "config", "commit.gpgsign", "false");
  const commit = (name: string) => {
    writeFileSync(join(source, "history.txt"), `${name}\n`);
    git(source, "add", "-A");
    git(source, "commit", "-qm", name);
  };
  commit("root");
  for (let index = 0; index < commitsBeforeBranch; index += 1) commit(`history ${index}`);
  const branchPoint = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-qb", "feature");
  writeFileSync(join(source, "feature.txt"), "feature\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "feature");
  let headSha = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-q", "main");
  for (let index = 0; index < commitsAfterBranch; index += 1) commit(`base ${index}`);
  // The remote base may advance beyond the selected review tuple. Keep later
  // commits on main to prove acquisition preserves the pinned ancestry.
  const baseSha = git(source, "rev-parse", "HEAD");
  for (let index = 0; index < commitsPastBase; index += 1) commit(`past base ${index}`);
  git(source, "remote", "add", "origin", origin);
  git(source, "push", "-q", "origin", "main");
  if (mergeBaseIntoFeature) {
    git(source, "checkout", "-q", "feature");
    git(source, "merge", "-q", "--no-ff", baseSha, "-m", "merge main");
    for (let index = 0; index < commitsAfterMerge; index += 1) {
      writeFileSync(join(source, "feature.txt"), `after merge ${index}\n`);
      git(source, "commit", "-qam", `after merge ${index}`);
    }
    headSha = git(source, "rev-parse", "HEAD");
  }
  if (publishPullRef) git(source, "push", "-q", "origin", "feature:refs/pull/982/head");

  git(
    root,
    "clone",
    "-q",
    "--filter=blob:none",
    "--branch",
    "main",
    "--single-branch",
    ...(cloneDepth ? [`--depth=${cloneDepth}`] : []),
    `file://${origin}`,
    target,
  );
  // Explicitly shallow fixtures exercise recovery independently of metadata refresh.
  if (baseRefreshDepth !== null) {
    git(
      target,
      "fetch",
      "-q",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
      `--depth=${baseRefreshDepth}`,
    );
  }
  return { root, origin, source, target, baseSha, headSha, branchPoint };
}

function reachable(target: string, sha: string): number {
  const count = spawnSync("git", ["rev-list", "--count", sha], {
    cwd: target,
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  return count.status === 0 ? Number(count.stdout.trim()) : -1;
}

function prepareFixtureCommits(fixture: { target: string; baseSha: string; headSha: string }) {
  assert.ok(
    ensureReviewTreeCommit({
      phase: "base",
      targetDir: fixture.target,
      sha: fixture.baseSha,
      sourceRef: "refs/heads/main",
      destinationRef: "refs/clawsweeper/review-cache/base-982",
    }),
  );
  assert.ok(
    ensurePullRequestReviewHead({
      targetDir: fixture.target,
      itemNumber: 982,
      headSha: fixture.headSha,
    }),
  );
}

function reviewRuntime(releases: () => unknown = () => []) {
  const unavailable = (): never => {
    throw new Error("Unexpected dependency in native Git preparation fixture");
  };
  return createReviewRuntime({
    reviewItemPromptPaths: { core: "", issue: "", pull_request: "", closeReasons: "" },
    decisionSchemaPath: "",
    prCloseCoverageProofPromptPath: "",
    targetRepo: () => "fixture/repository",
    run: runText,
    ghJson: <T>() => releases() as T,
    evidenceEntry: unavailable,
    untrustedCodexEnv: unavailable,
    defaultRootCauseCluster: unavailable,
    parseDecision: unavailable,
    ensureDir: unavailable,
  });
}

for (const withRelease of [false, true]) {
  test(`metadata refresh preserves complete review history, release=${withRelease}`, (t) => {
    const fixture = reviewHistoryFixture({
      commitsBeforeBranch: 60,
      commitsAfterBranch: 10,
      mergeBaseIntoFeature: true,
      baseRefreshDepth: null,
    });
    const reviewTree = join(fixture.root, "review-tree");
    try {
      const releaseTag = "review-fixture-release";
      if (withRelease) {
        git(fixture.source, "-c", "tag.gpgsign=false", "tag", releaseTag, fixture.branchPoint);
        git(fixture.source, "push", "-q", "origin", `refs/tags/${releaseTag}`);
      }
      const gitInfo = reviewRuntime(() =>
        withRelease ? [{ tagName: releaseTag, isLatest: true }] : [],
      ).gitInfo;
      const expectedAncestors = reachable(fixture.source, fixture.baseSha);
      assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
      const info = gitInfo(fixture.target);
      t.diagnostic(
        JSON.stringify({
          stage: "metadata-refresh",
          withRelease,
          expectedAncestors,
          actualAncestors: reachable(fixture.target, fixture.baseSha),
          shallow: git(fixture.target, "rev-parse", "--is-shallow-repository"),
        }),
      );
      assert.equal(info.mainSha, fixture.baseSha);
      assert.equal(info.releaseStateComplete, true);
      if (withRelease) assert.equal(info.latestRelease?.sha, fixture.branchPoint);
      assert.equal(reachable(fixture.target, fixture.baseSha), expectedAncestors);
      assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");

      prepareFixtureCommits(fixture);
      assert.equal(
        hydratePullRequestReviewHistory({
          targetDir: fixture.target,
          baseSha: fixture.baseSha,
          headSha: fixture.headSha,
          itemNumber: 982,
        }),
        fixture.baseSha,
      );
      hydratePullRequestReviewBlobs({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
      });
      assert.ok(
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir: reviewTree,
          itemNumber: 982,
          headSha: fixture.headSha,
        }),
      );

      // Lease revalidation refreshes metadata after the pinned checkout already exists.
      gitInfo(fixture.target);
      assert.equal(git(reviewTree, "rev-parse", "HEAD"), fixture.headSha);
      assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
      assert.equal(reachable(reviewTree, fixture.baseSha), expectedAncestors);
      assert.equal(
        reachable(reviewTree, fixture.headSha),
        reachable(fixture.source, fixture.headSha),
      );
      assert.equal(
        reviewMergeBase(reviewTree, fixture.baseSha, fixture.headSha).sha,
        fixture.baseSha,
      );
      assert.equal(git(reviewTree, "status", "--porcelain"), "");
      assert.equal(readFileSync(join(reviewTree, "feature.txt"), "utf8"), "feature\n");
      assert.equal(git(reviewTree, "show", `${fixture.baseSha}:history.txt`), "base 9");
    } finally {
      removePullRequestReviewTree({ targetDir: fixture.target, worktreeDir: reviewTree });
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("review git info trusts only the release marked latest and fails closed otherwise", () => {
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 1,
    commitsAfterBranch: 1,
    baseRefreshDepth: null,
  });
  try {
    git(fixture.source, "-c", "tag.gpgsign=false", "tag", "v1", fixture.branchPoint);
    git(fixture.source, "-c", "tag.gpgsign=false", "tag", "v2", fixture.baseSha);
    git(fixture.source, "push", "-q", "origin", "refs/tags/v1", "refs/tags/v2");
    const older = { tagName: "v1", isLatest: false };
    for (const [name, releases, expected] of [
      [
        "latest is not first",
        () => [older, { tagName: "v2", isLatest: true }],
        { complete: true, tag: "v2", sha: fixture.baseSha },
      ],
      ["no releases", () => [], { complete: true, tag: null, sha: null }],
      ["no release marked latest", () => [older], { complete: false, tag: null, sha: null }],
      ["malformed response", () => ({}), { complete: false, tag: null, sha: null }],
      [
        "release list failure",
        () => {
          throw new Error("gh release list failed");
        },
        { complete: false, tag: null, sha: null },
      ],
    ] as const) {
      const info = reviewRuntime(releases).gitInfo(fixture.target);
      assert.deepEqual(
        {
          complete: info.releaseStateComplete,
          tag: info.latestRelease?.tagName ?? null,
          sha: info.latestRelease?.sha ?? null,
        },
        expected,
        name,
      );
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const retryable of [true, false]) {
  test(`target branch acquisition never accepts a stale ref after failed fetch: retryable=${retryable}`, (t) => {
    const fixture = partialCloneFixture();
    const nativeSpawn = childProcess.spawnSync;
    let fetches = 0;
    try {
      git(fixture.source, "checkout", "-q", "main");
      writeFileSync(join(fixture.source, "fresh.txt"), "fresh branch\n");
      git(fixture.source, "add", ".");
      git(fixture.source, "commit", "-qm", "advance main");
      git(fixture.source, "push", "-q", "origin", "main");
      const current = git(fixture.source, "rev-parse", "HEAD");
      mockReviewGitTransport(t, (command, args, options) => {
        if (command === "git" && args.includes("fetch")) {
          fetches++;
          assert.equal(options.killSignal, "SIGKILL");
          assert.ok(options.timeout > 0 && options.timeout <= 60_000);
          if (fetches === 1)
            return { status: 128, stdout: "", stderr: `fatal: HTTP ${retryable ? 503 : 403}` };
        }
        return nativeSpawn(command, args, options);
      });
      syncBuiltinESMExports();
      const acquire = () => reviewRuntime().gitInfo(fixture.target, { classifyFetchFailure: true });
      if (retryable) {
        assert.equal(acquire().mainSha, current);
        assert.equal(fetches, 2);
        assert.equal(acquire().mainSha, current);
        assert.equal(fetches, 3, "even warm branch refs require fresh remote proof");
      } else {
        assert.throws(acquire, { diagnosticReason: "review_commit_fetch_failed" });
        assert.equal(fetches, 1);
        assert.equal(git(fixture.target, "rev-parse", "refs/remotes/origin/main"), fixture.baseSha);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("fresh branch retry rechecks shallow state after an interrupted unshallow", (t) => {
  const fixture = partialCloneFixture();
  const nativeSpawn = childProcess.spawnSync;
  let fetches = 0;
  try {
    git(fixture.target, "fetch", "--depth=1", "origin", "main");
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "true");
    mockReviewGitTransport(t, (command, args, options) => {
      const result = nativeSpawn(command, args, options);
      if (command === "git" && args.includes("fetch")) {
        fetches++;
        assert.equal(args.includes("--unshallow"), fetches === 1);
        assert.equal(result.status, 0, result.stderr);
        if (fetches === 1)
          return {
            ...result,
            status: null,
            signal: "SIGKILL",
            error: Object.assign(new Error("late timeout"), { code: "ETIMEDOUT" }),
          };
      }
      return result;
    });
    syncBuiltinESMExports();
    assert.equal(reviewRuntime().gitInfo(fixture.target).mainSha, fixture.baseSha);
    assert.equal(fetches, 2, "freshness still requires a successful transport result");
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const phase of ["base", "head"] as const) {
  for (const receipt of ["", "not-json\n", '{"pid":null}\n', '{"pid":1}\n']) {
    test(`uncertain supervisor completion cannot reuse objects or try an exact-${phase} fallback: ${JSON.stringify(receipt)}`, (t) => {
      const fixture = partialCloneFixture({ prefetchHead: false });
      const nativeSpawn = childProcess.spawnSync;
      let fetches = 0;
      try {
        t.mock.method(childProcess, "spawnSync", (command, args, options) => {
          if (command === process.execPath && args[0]?.endsWith("/git-acquisition-worker.js")) {
            const input = JSON.parse(options.input);
            const installed = nativeSpawn("git", input.args, {
              cwd: input.cwd,
              env: options.env,
              encoding: "utf8",
            });
            assert.equal(installed.status, 0, installed.stderr);
            fetches++;
            return { status: 1, stdout: receipt, stderr: "interrupted supervisor", signal: null };
          }
          return nativeSpawn(command, args, options);
        });
        syncBuiltinESMExports();
        assert.throws(
          () =>
            phase === "head"
              ? ensurePullRequestReviewHead({
                  targetDir: fixture.target,
                  itemNumber: 982,
                  headSha: fixture.headSha,
                })
              : ensureReviewTreeCommit({
                  targetDir: fixture.target,
                  sha: fixture.headSha,
                  sourceRef: "refs/pull/982/head",
                  destinationRef: "refs/clawsweeper/review-cache/base-982",
                  phase,
                }),
          { errorCode: "EPROCESSSETTLEMENT" },
        );
        assert.equal(fetches, 1);
        assert.equal(objectExistsOffline(fixture.target, `${fixture.headSha}^{commit}`), true);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        rmSync(fixture.root, { recursive: true, force: true });
      }
    });
  }
}

test("optional pinned-base blobs cannot suppress unsettled acquisition", (t) => {
  const fixture = partialCloneFixture({ historicalBase: true, prefetchHead: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  // Introduce the optional blob after cloning, so the initial checkout cannot
  // prefetch it and bypass the acquisition failure exercised below.
  writeFileSync(join(fixture.source, "optional-only.txt"), "optional endpoint\n");
  git(fixture.source, "add", ".");
  git(fixture.source, "commit", "-qm", "new optional endpoint");
  git(fixture.source, "push", "-q", "origin", "main");
  const baseSha = git(fixture.source, "rev-parse", "main");
  const baseOnlyBlob = git(fixture.source, "rev-parse", "main:optional-only.txt");
  const nativeSpawn = childProcess.spawnSync;
  let interrupted = 0;
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (command === process.execPath && args[0]?.endsWith("/git-acquisition-worker.js")) {
      const request = JSON.parse(options.input);
      if (request.input?.includes(baseOnlyBlob)) {
        interrupted++;
        return {
          status: 1,
          signal: null,
          stdout: '{"pid":null}\n',
          stderr: "fixture supervisor failure",
        };
      }
    }
    return nativeSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  withMockGh(fixture.root, reviewBlobGhScript(fixture.source), () =>
    withGitHubRun(() => {
      assert.throws(
        () =>
          hydratePullRequestReviewSource({
            itemNumber: 982,
            targetDir: fixture.target,
            pullRequest: { base: { ref: "main", sha: baseSha }, head: { sha: fixture.headSha } },
          }),
        (error: unknown) => {
          assert.ok(error instanceof ReviewGitError);
          assert.equal(error.errorCode, "EPROCESSSETTLEMENT");
          assert.equal(error.reviewedHeadSha, fixture.headSha);
          assert.ok(validationRecoveryRequired(error));
          return true;
        },
      );
      assert.equal(interrupted, 1);
    }),
  );
});

test("review acquisition preserves a pinned base after main advances", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  try {
    git(fixture.source, "checkout", "-q", "main");
    writeFileSync(join(fixture.source, "main.txt"), "pinned base\n");
    git(fixture.source, "add", "main.txt");
    git(fixture.source, "commit", "-qm", "pinned REST base");
    const pinnedBase = git(fixture.source, "rev-parse", "HEAD");
    writeFileSync(join(fixture.source, "main.txt"), "new main\n");
    git(fixture.source, "commit", "-qam", "advance main");
    git(fixture.source, "push", "-q", "origin", "main");
    assert.equal(objectExistsOffline(fixture.target, pinnedBase), false);
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(
      ensureReviewTreeCommit({
        phase: "base",
        targetDir: fixture.target,
        sha: pinnedBase,
        sourceRef: "refs/heads/main",
        destinationRef: "refs/clawsweeper/review-cache/base-982",
      }),
      true,
    );
    assert.equal(objectExistsOffline(fixture.target, pinnedBase), true);
    assert.equal(reachable(fixture.target, pinnedBase), reachable(fixture.source, pinnedBase));
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(git(fixture.target, "status", "--porcelain"), "");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("optional test-merge acquisition preserves prepared head ancestry", (t) => {
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 5,
    commitsAfterBranch: 5,
    mergeBaseIntoFeature: true,
    baseRefreshDepth: null,
  });
  try {
    git(fixture.source, "checkout", "-qb", "test-merge", "main");
    git(fixture.source, "merge", "-q", "--no-ff", fixture.headSha, "-m", "test merge");
    const testMergeSha = git(fixture.source, "rev-parse", "HEAD");
    git(fixture.source, "push", "-q", "origin", "HEAD:refs/pull/982/merge");
    prepareFixtureCommits(fixture);
    assert.equal(
      hydratePullRequestReviewHistory({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        itemNumber: 982,
        testMergeSha,
      }),
      fixture.baseSha,
    );
    t.diagnostic(
      JSON.stringify({
        stage: "test-merge",
        expectedAncestors: reachable(fixture.source, testMergeSha),
        actualAncestors: reachable(fixture.target, testMergeSha),
      }),
    );
    assert.equal(reachable(fixture.target, testMergeSha), reachable(fixture.source, testMergeSha));
    assert.equal(
      reachable(fixture.target, fixture.headSha),
      reachable(fixture.source, fixture.headSha),
    );
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(git(fixture.target, "status", "--porcelain"), "");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("supplied checkout exact-review sequence recovers merged base history", () => {
  // Keep the merge from base deep in the PR history so acquisition itself must
  // preserve the ancestry needed to establish the pinned merge base.
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 10,
    commitsAfterBranch: 10,
    commitsAfterMerge: 300,
    mergeBaseIntoFeature: true,
  });
  try {
    prepareFixtureCommits(fixture);
    assert.equal(
      hydratePullRequestReviewHistory({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        itemNumber: 982,
      }),
      fixture.baseSha,
    );
    assert.equal(
      reviewMergeBase(fixture.target, fixture.baseSha, fixture.headSha).status,
      "verified",
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review source acquisition keeps base ancestry the checkout already had", () => {
  // The shallow PR tip must not discard older ancestry already present behind the
  // pinned base, even when the remote branch has advanced beyond that base.
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 300,
    commitsAfterBranch: 300,
    commitsPastBase: 100,
  });
  try {
    assert.ok(ensureShallowPullRequestReviewHead(fixture.target, fixture.headSha));
    const before = reachable(fixture.target, fixture.baseSha);
    assert.equal(before, reachable(fixture.source, fixture.baseSha));
    assert.equal(
      reviewMergeBase(fixture.target, fixture.baseSha, fixture.headSha).status,
      "unavailable",
    );

    prepareFixtureCommits(fixture);
    assert.equal(
      hydratePullRequestReviewHistory({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        itemNumber: 982,
      }),
      fixture.branchPoint,
    );

    assert.equal(
      reviewMergeBase(fixture.target, fixture.baseSha, fixture.headSha).status,
      "verified",
    );
    assert.equal(reachable(fixture.target, fixture.baseSha), before);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review source acquisition completes a genuinely shallow base and head", () => {
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 10,
    commitsAfterBranch: 20,
    cloneDepth: 1,
    baseRefreshDepth: 1,
  });
  try {
    assert.ok(ensureShallowPullRequestReviewHead(fixture.target, fixture.headSha));
    assert.equal(reachable(fixture.target, fixture.baseSha), 1);
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "true");

    prepareFixtureCommits(fixture);
    assert.equal(
      hydratePullRequestReviewHistory({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        itemNumber: 982,
      }),
      fixture.branchPoint,
    );
    assert.equal(
      reviewMergeBase(fixture.target, fixture.baseSha, fixture.headSha).status,
      "verified",
    );
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(
      reachable(fixture.target, fixture.baseSha),
      reachable(fixture.source, fixture.baseSha),
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review source acquisition refuses unrelated complete histories", () => {
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 5,
    commitsAfterBranch: 5,
    baseRefreshDepth: null,
  });
  try {
    const tree = git(fixture.source, "rev-parse", `${fixture.headSha}^{tree}`);
    const headSha = git(fixture.source, "commit-tree", tree, "-m", "unrelated review history");
    git(fixture.source, "push", "-q", "--force", "origin", `${headSha}:refs/pull/982/head`);
    prepareFixtureCommits({ ...fixture, headSha });
    assert.equal(git(fixture.target, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(
      hydratePullRequestReviewHistory({
        targetDir: fixture.target,
        baseSha: fixture.baseSha,
        headSha,
        itemNumber: 982,
      }),
      null,
    );
    assert.equal(reviewMergeBase(fixture.target, fixture.baseSha, headSha).status, "unavailable");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review source acquisition refuses an unreachable pull ref", () => {
  const fixture = reviewHistoryFixture({
    commitsBeforeBranch: 5,
    commitsAfterBranch: 5,
    publishPullRef: false,
  });
  try {
    rmSync(join(fixture.root, "origin.git"), { recursive: true, force: true });
    assert.throws(
      () =>
        ensurePullRequestReviewHead({
          targetDir: fixture.target,
          headSha: fixture.headSha,
          itemNumber: 982,
        }),
      (error: unknown) =>
        error instanceof ReviewGitError &&
        error instanceof ReviewSourcePreparationError &&
        error.diagnosticStage === "source_preparation" &&
        error.diagnosticReason === "review_commit_fetch_failed" &&
        error.reviewedHeadSha === fixture.headSha &&
        error.status !== null &&
        error.status > 0,
    );
    assert.equal(
      reviewMergeBase(fixture.target, fixture.baseSha, fixture.headSha).status,
      "unavailable",
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted PR review can inspect changed blobs from a genuine blobless clone offline", () => {
  const fixture = partialCloneFixture();
  try {
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    assert.equal(objectExistsOffline(fixture.target, fixture.changedBlobSha), false);

    const result = hydratePullRequestReviewBlobs({
      targetDir: fixture.target,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
    });

    assert.equal(result, 6);
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), true);
    assert.equal(objectExistsOffline(fixture.target, fixture.changedBlobSha), true);
    git(fixture.target, "remote", "set-url", "origin", "https://invalid.invalid/offline.git");
    assert.equal(git(fixture.target, "show", `${fixture.headSha}:added.txt`), "new implementation");
    assert.equal(git(fixture.target, "show", `${fixture.headSha}:changed.txt`), "after");
    assert.equal(
      git(fixture.target, "show", `${fixture.headSha}:nested/feature[1].txt`),
      "nested literal",
    );
    assert.equal(
      git(fixture.target, "show", `${fixture.headSha}::(glob)literal.txt`),
      "pathspec literal",
    );
    assert.match(
      git(fixture.target, "diff", fixture.baseSha, fixture.headSha, "--", "changed.txt"),
      /\+after/,
    );
    assert.equal(git(fixture.target, "status", "--porcelain"), "");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review materializes the exact pull request head before model execution", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  const reviewTree = join(fixture.root, "review-tree");
  try {
    assert.equal(objectExistsOffline(fixture.target, fixture.headSha), false);
    assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(readFileSync(join(fixture.target, "changed.txt"), "utf8"), "before\n");
    populateFixtureHeadBlobs(fixture.source, fixture.target, fixture.headSha);

    assert.equal(
      materializePullRequestReviewTree({
        targetDir: fixture.target,
        worktreeDir: reviewTree,
        itemNumber: 982,
        headSha: fixture.headSha,
        resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
      }),
      true,
    );
    assert.equal(objectExistsOffline(fixture.target, fixture.headSha), true);
    assert.equal(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(readFileSync(join(fixture.target, "changed.txt"), "utf8"), "before\n");
    assert.equal(git(reviewTree, "rev-parse", "HEAD"), fixture.headSha);
    assert.equal(readFileSync(join(reviewTree, "changed.txt"), "utf8"), "after\n");
    assert.equal(readFileSync(join(reviewTree, "added.txt"), "utf8"), "new implementation\n");
    assert.equal(git(fixture.target, "status", "--porcelain"), "");
    assert.equal(git(reviewTree, "status", "--porcelain"), "");
    assert.equal(
      git(fixture.target, "rev-parse", "refs/clawsweeper/review-cache/head-982"),
      fixture.headSha,
    );
    assert.equal(
      removePullRequestReviewTree({ targetDir: fixture.target, worktreeDir: reviewTree }),
      true,
    );
    assert.equal(existsSync(reviewTree), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const attributes of [false, true]) {
  test(`full tree acquisition retries only missing admitted blobs: attributes=${attributes}`, (t) => {
    const fixture = partialCloneFixture({ attributes });
    const nativeSpawn = childProcess.spawnSync;
    const inputs: string[][] = [];
    const reviewTree = join(fixture.root, "review-tree");
    try {
      mockReviewGitTransport(t, (command, args, options) => {
        if (command === "git" && args.includes("fetch") && args.includes("--stdin")) {
          const ids = String(options.input).trim().split("\n");
          inputs.push(ids);
          assert.equal(options.killSignal, "SIGKILL");
          assert.ok(
            options.timeout > 0 &&
              options.timeout <= (attributes && inputs.length <= 2 ? 30_000 : 60_000),
          );
          if (inputs.length === 1) {
            if (attributes) return { status: 128, stdout: "", stderr: "fatal: HTTP 503" };
            const result = nativeSpawn(command, args, { ...options, input: `${ids[0]}\n` });
            assert.equal(result.status, 0, result.stderr);
            return { ...result, status: 128, stderr: "fatal: HTTP 503" };
          }
        }
        return nativeSpawn(command, args, options);
      });
      syncBuiltinESMExports();
      const options = {
        targetDir: fixture.target,
        worktreeDir: reviewTree,
        itemNumber: 982,
        headSha: fixture.headSha,
        resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
      };
      assert.equal(materializePullRequestReviewTree(options), true);
      assert.deepEqual(inputs[1], attributes ? inputs[0] : inputs[0]!.slice(1));
      assert.equal(inputs.length, attributes ? 3 : 2);
      assert.equal(git(reviewTree, "rev-parse", "HEAD"), fixture.headSha);
      assert.equal(git(reviewTree, "status", "--porcelain"), "");
      assert.equal(readFileSync(join(reviewTree, "added.txt"), "utf8"), "new implementation\n");
      removePullRequestReviewTree({ targetDir: fixture.target, worktreeDir: reviewTree });
      assert.equal(materializePullRequestReviewTree(options), true);
      assert.equal(inputs.length, attributes ? 3 : 2, "warm admitted objects require no fetch");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const failure of ["forbidden", "incomplete", "type", "size"] as const) {
  test(`full tree acquisition rejects ${failure} without retry or checkout`, (t) => {
    const fixture = partialCloneFixture();
    const nativeSpawn = childProcess.spawnSync;
    let fetches = 0;
    try {
      mockReviewGitTransport(t, (command, args, options) => {
        if (command === "git" && args.includes("fetch") && args.includes("--stdin")) {
          fetches++;
          if (failure === "forbidden")
            return { status: 128, stdout: "", stderr: "fatal: HTTP 403" };
          if (failure === "incomplete") return { status: 0, stdout: "", stderr: "" };
        }
        const result = nativeSpawn(command, args, options);
        if (fetches && args[0] === "cat-file" && String(args[1]).startsWith("--batch-check")) {
          if (failure === "type") result.stdout = String(result.stdout).replace(" blob ", " tree ");
          if (failure === "size")
            result.stdout = String(result.stdout).replace(
              / blob (\d+)/,
              (_, bytes) => ` blob ${Number(bytes) + 1}`,
            );
        }
        return result;
      });
      syncBuiltinESMExports();
      const worktreeDir = join(fixture.root, "review-tree");
      assert.throws(
        () =>
          materializePullRequestReviewTree({
            targetDir: fixture.target,
            worktreeDir,
            itemNumber: 982,
            headSha: fixture.headSha,
            resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
          }),
        failure === "forbidden"
          ? { diagnosticReason: "review_blobs_unavailable" }
          : /fetched blob (?:metadata is incomplete|size did not match admitted metadata)/,
      );
      assert.equal(fetches, 1);
      assert.equal(existsSync(worktreeDir), false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("full tree verification settles a process that ignores SIGTERM before refusing checkout", (t) => {
  const fixture = partialCloneFixture();
  const nativeSpawn = childProcess.spawnSync;
  const marker = join(fixture.root, "verification-child");
  let fetched = false;
  try {
    mockReviewGitTransport(t, (command, args, options) => {
      if (command === "git" && args.includes("fetch") && args.includes("--stdin")) fetched = true;
      if (fetched && command === "git" && args.includes("--missing=print")) {
        assert.equal(options.killSignal, "SIGKILL");
        return nativeSpawn(
          process.execPath,
          [
            "-e",
            'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);',
            marker,
          ],
          { ...options, timeout: 1000, env: { ...options.env, NODE_V8_COVERAGE: undefined } },
        );
      }
      return nativeSpawn(command, args, options);
    });
    syncBuiltinESMExports();
    const worktreeDir = join(fixture.root, "review-tree");
    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir,
          itemNumber: 982,
          headSha: fixture.headSha,
          resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
        }),
      {
        diagnosticReason: "review_git_inspection_failed",
        errorCode: "ETIMEDOUT",
        signal: "SIGKILL",
      },
    );
    assert.throws(() => process.kill(Number(readFileSync(marker, "utf8")), 0), { code: "ESRCH" });
    assert.equal(existsSync(worktreeDir), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("attribute acquisition consumes the original metadata deadline across retries", (t) => {
  const fixture = partialCloneFixture({ attributes: true });
  const nativeSpawn = childProcess.spawnSync;
  const realNow = Date.now.bind(Date);
  let offset = 0;
  let fetches = 0;
  try {
    t.mock.method(Date, "now", () => realNow() + offset);
    mockReviewGitTransport(t, (command, args, options) => {
      if (command === "git" && args.includes("fetch") && args.includes("--stdin")) {
        fetches++;
        assert.ok(options.timeout <= 1000);
        offset += 1001;
        return {
          status: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          error: Object.assign(new Error("deadline"), { code: "ETIMEDOUT" }),
        };
      }
      return nativeSpawn(command, args, options);
    });
    syncBuiltinESMExports();
    const worktreeDir = join(fixture.root, "review-tree");
    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir,
          itemNumber: 982,
          headSha: fixture.headSha,
          resolveBlobSizes: (ids, timeout) => {
            offset += timeout - 1000;
            return resolveFixtureBlobSizes(fixture.source)(ids);
          },
        }),
      { diagnosticReason: "review_blobs_unavailable", errorCode: "ETIMEDOUT" },
    );
    assert.equal(fetches, 1);
    assert.equal(existsSync(worktreeDir), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review rejects one tracked 2.5 GiB blob before worktree materialization", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  const reviewTree = join(fixture.root, "oversized-tree");
  try {
    const worktreesBefore = git(fixture.target, "worktree", "list", "--porcelain");
    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir: reviewTree,
          itemNumber: 982,
          headSha: fixture.headSha,
          resolveBlobSizes: (ids) => new Map(ids.map((id) => [id, 2.5 * 1024 * 1024 * 1024])),
        }),
      (error) =>
        error instanceof ReviewSourcePreparationError &&
        error.diagnosticReason === "source_incompatible" &&
        /conservatively projected bytes/.test(error.message) &&
        // Production: openclaw/clawgrit-reports#26 retried this same head 32 times.
        !openClawCodexSourcePreparationFailureRetryable(error),
    );
    assert.equal(existsSync(reviewTree), false);
    assert.equal(git(fixture.target, "worktree", "list", "--porcelain"), worktreesBefore);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review admits shared and separate filesystem budgets independently", (t) => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  const worktreesBefore = git(fixture.target, "worktree", "list", "--porcelain");
  const originalStatfs = fs.statfsSync;
  const originalStat = fs.statSync;
  const reserve = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const scenarios = [
    {
      name: "shared",
      workspace: 300,
      objects: 300,
      shared: true,
      message: /shared-filesystem bytes/,
    },
    { name: "workspace", workspace: 300, objects: 1000, shared: false, message: /workspace bytes/ },
    {
      name: "object store",
      workspace: 1000,
      objects: 200,
      shared: false,
      message: /object-store bytes/,
    },
  ];
  try {
    for (const scenario of scenarios) {
      const worktreeDir = join(fixture.root, `${scenario.name}-capacity-tree`);
      t.mock.method(fs, "statfsSync", (path: fs.PathLike) => ({
        ...originalStatfs(path),
        bsize: 1,
        bavail:
          reserve +
          (String(path).endsWith("/.git/objects") ? scenario.objects : scenario.workspace) * mb,
      }));
      t.mock.method(fs, "statSync", (path: fs.PathLike) => {
        const result = originalStat(path);
        result.dev = scenario.shared || !String(path).endsWith("/.git/objects") ? 1 : 2;
        return result;
      });
      syncBuiltinESMExports();
      assert.throws(
        () =>
          materializePullRequestReviewTree({
            targetDir: fixture.target,
            worktreeDir,
            itemNumber: 982,
            headSha: fixture.headSha,
            resolveBlobSizes: (ids) => new Map(ids.map((id) => [id, 64 * mb])),
          }),
        (error) =>
          error instanceof ReviewSourcePreparationError &&
          error.diagnosticReason === "review_checkout_unavailable" &&
          scenario.message.test(error.message) &&
          // Runner disk capacity can change, so these stay retryable.
          openClawCodexSourcePreparationFailureRetryable(error),
        scenario.name,
      );
      assert.equal(existsSync(worktreeDir), false, scenario.name);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(git(fixture.target, "worktree", "list", "--porcelain"), worktreesBefore);
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review rejects oversized remote blob metadata before fetching or checkout", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  const reviewTree = join(fixture.root, "oversized-remote-tree");
  try {
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    const worktreesBefore = git(fixture.target, "worktree", "list", "--porcelain");
    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir: reviewTree,
          itemNumber: 982,
          headSha: fixture.headSha,
          resolveBlobSizes: (objectIds) =>
            new Map(objectIds.map((objectId) => [objectId, 2.5 * 1024 * 1024 * 1024])),
        }),
      (error) =>
        error instanceof ReviewSourcePreparationError &&
        error.diagnosticReason === "source_incompatible" &&
        /conservatively projected bytes/.test(error.message),
    );
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    assert.equal(existsSync(reviewTree), false);
    assert.equal(git(fixture.target, "worktree", "list", "--porcelain"), worktreesBefore);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review hydrates only bounded attributes before rejecting a remote filter", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  const reviewTree = join(fixture.root, "filtered-remote-tree");
  try {
    writeFileSync(join(fixture.source, ".gitattributes"), "*.txt filter=inflate\n");
    git(fixture.source, "add", ".gitattributes");
    git(fixture.source, "commit", "-qm", "configure remote checkout filter");
    const headSha = git(fixture.source, "rev-parse", "HEAD");
    git(fixture.source, "push", "-q", "--force", "origin", "HEAD:refs/pull/982/head");
    const requested: string[][] = [];
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);

    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.target,
          worktreeDir: reviewTree,
          itemNumber: 982,
          headSha,
          resolveBlobSizes: (objectIds) => {
            requested.push([...objectIds]);
            return resolveFixtureBlobSizes(fixture.source)(objectIds);
          },
        }),
      (error) =>
        error instanceof ReviewSourcePreparationError &&
        error.diagnosticReason === "review_checkout_unavailable" &&
        /unbounded filter/.test(error.message),
    );
    assert.equal(requested.length, 1);
    assert.equal(requested[0]!.length, 1);
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    assert.equal(existsSync(reviewTree), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review refuses unbounded filters and admits bounded EOL expansion", () => {
  const fixture = partialCloneFixture();
  const rejectedTree = join(fixture.root, "filtered-tree");
  const admittedTree = join(fixture.root, "eol-tree");
  const filterMarker = join(fixture.root, "filter-ran");
  const hookMarker = join(fixture.root, "hook-ran");
  try {
    git(
      fixture.source,
      "config",
      "filter.inflate.smudge",
      `/usr/bin/touch ${filterMarker}; /bin/cat`,
    );
    writeFileSync(join(fixture.source, ".gitattributes"), "*.txt filter=inflate\n");
    git(fixture.source, "add", ".gitattributes");
    git(fixture.source, "commit", "-qm", "configure checkout filter");
    const filteredHead = git(fixture.source, "rev-parse", "HEAD");
    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.source,
          worktreeDir: rejectedTree,
          itemNumber: 982,
          headSha: filteredHead,
        }),
      (error) =>
        error instanceof ReviewSourcePreparationError &&
        error.diagnosticReason === "review_checkout_unavailable" &&
        /unbounded filter/.test(error.message),
    );
    assert.equal(existsSync(rejectedTree), false);
    assert.equal(existsSync(filterMarker), false);

    writeFileSync(join(fixture.source, ".gitattributes"), "*.txt text eol=crlf\n");
    git(fixture.source, "add", ".gitattributes");
    git(fixture.source, "commit", "-qm", "use bounded EOL conversion");
    const eolHead = git(fixture.source, "rev-parse", "HEAD");
    const postCheckoutHook = join(fixture.source, ".git", "hooks", "post-checkout");
    writeFileSync(postCheckoutHook, `#!/bin/sh\n/usr/bin/touch ${hookMarker}\n`);
    chmodSync(postCheckoutHook, 0o755);
    assert.equal(
      materializePullRequestReviewTree({
        targetDir: fixture.source,
        worktreeDir: admittedTree,
        itemNumber: 982,
        headSha: eolHead,
      }),
      true,
    );
    assert.match(readFileSync(join(admittedTree, "changed.txt"), "utf8"), /\r\n$/);
    assert.equal(existsSync(hookMarker), false);
  } finally {
    removePullRequestReviewTree({ targetDir: fixture.source, worktreeDir: admittedTree });
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review uses a private Git 2.39-compatible attribute index and cleans it", () => {
  const fixture = partialCloneFixture();
  const reviewTreesDir = join(fixture.root, "review-trees");
  const reviewTree = join(reviewTreesDir, "filtered-tree");
  const binDir = join(fixture.root, "bin");
  const commandLog = join(fixture.root, "git-commands.log");
  const indexLog = join(fixture.root, "git-indexes.log");
  const hookMarker = join(fixture.root, "post-index-change-ran");
  const fsmonitorMarker = join(fixture.root, "fsmonitor-ran");
  const previousPath = process.env.PATH;
  try {
    writeFileSync(join(fixture.source, ".gitattributes"), "*.txt filter=inflate\n");
    git(fixture.source, "add", ".gitattributes");
    git(fixture.source, "commit", "-qm", "configure checkout filter");
    const filteredHead = git(fixture.source, "rev-parse", "HEAD");
    const hooksDir = join(fixture.root, "hooks");
    mkdirSync(hooksDir);
    writeFileSync(
      join(hooksDir, "post-index-change"),
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(hookMarker)}\n`,
    );
    chmodSync(join(hooksDir, "post-index-change"), 0o755);
    git(fixture.source, "config", "core.hooksPath", hooksDir);
    const fsmonitor = join(fixture.root, "fsmonitor");
    writeFileSync(
      fsmonitor,
      `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(fsmonitorMarker)}\nprintf 'builtin:fake\\n'\n`,
    );
    chmodSync(fsmonitor, 0o755);
    git(fixture.source, "config", "core.fsmonitor", fsmonitor);
    mkdirSync(reviewTreesDir);
    mkdirSync(binDir);
    const shim = join(binDir, "git");
    writeFileSync(
      shim,
      `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(commandLog)}
for arg in "$@"; do
  case "$arg" in
    --source=*) exit 97 ;;
  esac
done
case "$*" in
  *" read-tree "*|*" check-attr "*)
    printf '%s\n' "$GIT_INDEX_FILE" >> ${JSON.stringify(indexLog)}
    ;;
esac
exec /usr/bin/git "$@"
`,
    );
    chmodSync(shim, 0o755);
    process.env.PATH = `${binDir}${delimiter}${previousPath ?? ""}`;

    assert.throws(
      () =>
        materializePullRequestReviewTree({
          targetDir: fixture.source,
          worktreeDir: reviewTree,
          itemNumber: 982,
          headSha: filteredHead,
        }),
      /unbounded filter/,
    );
    const commands = readFileSync(commandLog, "utf8");
    assert.match(
      commands,
      /-c core\.hooksPath=\S+ -c core\.fsmonitor=false -c core\.splitIndex=false read-tree/,
    );
    assert.match(
      commands,
      /-c core\.hooksPath=\S+ -c core\.fsmonitor=false -c core\.splitIndex=false check-attr --cached/,
    );
    assert.doesNotMatch(commands, /--source=/);
    assert.equal(existsSync(hookMarker), false);
    assert.equal(existsSync(fsmonitorMarker), false);
    const indexPaths = readFileSync(indexLog, "utf8").trim().split("\n");
    assert.ok(indexPaths.length >= 2);
    for (const indexPath of indexPaths) {
      assert.ok(indexPath.startsWith(`${reviewTreesDir}/.clawsweeper-attributes-`));
      assert.equal(existsSync(indexPath), false);
      assert.equal(existsSync(join(indexPath, "..")), false);
    }
    assert.equal(existsSync(reviewTree), false);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review treats zero inode statistics as unavailable", () => {
  const fixture = partialCloneFixture();
  const reviewTree = join(fixture.root, "zero-inode-tree");
  const originalStatfsSync = fs.statfsSync;
  try {
    fs.statfsSync = ((path, options) => {
      const result = originalStatfsSync(path, options as never);
      return { ...result, files: 0, ffree: 0 };
    }) as typeof fs.statfsSync;
    syncBuiltinESMExports();
    assert.equal(
      materializePullRequestReviewTree({
        targetDir: fixture.source,
        worktreeDir: reviewTree,
        itemNumber: 982,
        headSha: fixture.headSha,
      }),
      true,
    );
  } finally {
    fs.statfsSync = originalStatfsSync;
    syncBuiltinESMExports();
    removePullRequestReviewTree({ targetDir: fixture.source, worktreeDir: reviewTree });
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("restricted review binds a force-pushed pull request to the exact REST head", () => {
  const fixture = partialCloneFixture({ prefetchHead: false });
  try {
    git(fixture.source, "push", "-q", "origin", "HEAD:refs/heads/feature");
    git(fixture.source, "push", "-q", "--force", "origin", `${fixture.baseSha}:refs/pull/982/head`);

    assert.equal(
      ensurePullRequestReviewHead({
        targetDir: fixture.target,
        itemNumber: 982,
        headSha: fixture.headSha,
      }),
      true,
    );
    assert.equal(
      git(fixture.target, "rev-parse", "refs/clawsweeper/review-cache/head-982"),
      fixture.headSha,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review hydration refuses unsafe Git paths and missing source without fetching", () => {
  const fixture = partialCloneFixture();
  try {
    for (const filename of ["a\\b", "C:drive", "control\npath"]) {
      writeFileSync(join(fixture.source, filename), "unsafe path\n");
      git(fixture.source, "add", ".");
      git(fixture.source, "commit", "-qm", "unsafe source");
      const headSha = git(fixture.source, "rev-parse", "HEAD");
      git(fixture.source, "push", "-q", "origin", "HEAD:refs/heads/unsafe");
      git(fixture.target, "fetch", "-q", "--filter=blob:none", "origin", "refs/heads/unsafe");
      assert.throws(
        () =>
          hydratePullRequestReviewBlobs({
            targetDir: fixture.target,
            baseSha: fixture.baseSha,
            headSha,
            resolveBlobSizes: () => {
              throw new Error("unsafe paths must refuse before metadata");
            },
          }),
        { name: "AgentInputScanError", reason: "unsafe_path", retryable: false },
      );
      git(fixture.source, "rm", "-q", "--", filename);
    }
    for (const baseSha of ["--unsafe", "f".repeat(40)]) {
      assert.throws(
        () =>
          hydratePullRequestReviewBlobs({
            targetDir: fixture.target,
            baseSha,
            headSha: fixture.headSha,
          }),
        { name: "AgentInputScanError", reason: "incomplete_source", retryable: false },
      );
    }
    assert.throws(
      () =>
        hydratePullRequestReviewBlobs({
          targetDir: fixture.target,
          baseSha: fixture.baseSha,
          headSha: fixture.headSha,
        }),
      {
        diagnosticStage: "source_preparation",
        diagnosticReason: "review_blob_metadata_unavailable",
      },
    );
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("missing partial-clone objects are fetched in one bounded network request", () => {
  const fixture = partialCloneFixture({ extraFiles: 12 });
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  const trace = join(fixture.root, "git-trace.jsonl");
  try {
    const paths = Array.from({ length: 12 }, (_, index) => `additional-${index}.txt`);
    const expectedBlobIds = paths.map((path) => git(fixture.source, "rev-parse", `HEAD:${path}`));
    const probeOutput = git(
      fixture.target,
      "--literal-pathspecs",
      "rev-list",
      "--objects",
      "--missing=print",
      `${fixture.baseSha}^{tree}`,
      `${fixture.headSha}^{tree}`,
      "--",
      ...paths,
    );
    const probedObjectIds = new Set(
      probeOutput.split("\n").map((entry) => entry.match(/^\??([0-9a-f]{40,64})(?: |$)/i)?.[1]),
    );
    assert.deepEqual(
      expectedBlobIds.filter((objectId) => !probedObjectIds.has(objectId)),
      [],
      "availability probe must emit every blob ID reached from the bounded commit trees",
    );

    process.env.GIT_TRACE2_EVENT = trace;
    const result = hydratePullRequestReviewBlobs({
      targetDir: fixture.target,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
    });
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;

    const traceEvents = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; argv?: string[] });
    const revLists = traceEvents.filter(
      (event) => event.event === "start" && event.argv?.includes("rev-list"),
    );
    const nestedFetches = traceEvents.filter(
      (event) => event.event === "child_start" && event.argv?.includes("fetch"),
    );
    const explicitFetches = traceEvents.filter(
      (event) => event.event === "start" && event.argv?.includes("fetch"),
    );
    assert.equal(result, 18);
    assert.equal(revLists.length, 3);
    for (const probe of revLists) {
      assert.ok(probe.argv?.includes(`${fixture.baseSha}^{tree}`));
      assert.ok(probe.argv?.includes(`${fixture.headSha}^{tree}`));
      assert.equal(
        probe.argv?.some((argument) => argument.startsWith("--no-walk")),
        false,
      );
    }
    assert.equal(nestedFetches.length, 0, "availability probe must not lazy-fetch blobs");
    assert.equal(explicitFetches.length, 1, "hydration must perform one explicit bounded fetch");
    assert.ok(explicitFetches[0]!.argv?.includes("--stdin"));
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review hydration rejects aggregate scan budget overflow and incomplete size metadata before fetching", () => {
  const fixture = partialCloneFixture();
  try {
    for (const size of [MAX_SCAN_BYTES + 1, Math.ceil(MAX_SCAN_BYTES / 2)]) {
      assert.throws(
        () =>
          hydratePullRequestReviewBlobs({
            targetDir: fixture.target,
            baseSha: fixture.baseSha,
            headSha: fixture.headSha,
            resolveBlobSizes: (ids) => new Map(ids.map((id) => [id, size as number])),
          }),
        { name: "AgentInputScanError", reason: "staging_limit", retryable: false },
      );
      assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    }
    for (const size of [NaN, -1, undefined]) {
      assert.throws(
        () =>
          hydratePullRequestReviewBlobs({
            targetDir: fixture.target,
            baseSha: fixture.baseSha,
            headSha: fixture.headSha,
            resolveBlobSizes: (ids) => new Map(ids.map((id) => [id, size as number])),
          }),
        {
          diagnosticStage: "source_preparation",
          diagnosticReason: "review_blob_metadata_unavailable",
        },
      );
      assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    }
    git(fixture.target, "remote", "set-url", "origin", join(fixture.root, "unavailable.git"));
    assert.throws(
      () =>
        hydratePullRequestReviewBlobs({
          targetDir: fixture.target,
          baseSha: fixture.baseSha,
          headSha: fixture.headSha,
          resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
        }),
      { diagnosticStage: "source_preparation", diagnosticReason: "review_blobs_unavailable" },
    );
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("expired blob fetch remains a retryable source preparation failure", (t) => {
  const fixture = partialCloneFixture();
  const originalSpawnSync = childProcess.spawnSync;
  const realNow = Date.now.bind(Date);
  const childMarker = join(fixture.root, "fetch-child");
  let clockOffset = 0;
  let fetchCount = 0;
  let fetchTimeout = 0;
  try {
    t.mock.method(Date, "now", () => realNow() + clockOffset);
    mockReviewGitTransport(t, (command, args, options) => {
      if (command === "git" && args.includes("--missing=print")) {
        assert.equal(
          options.killSignal,
          "SIGKILL",
          "availability probes must settle within their deadline",
        );
      }
      if (command === "git" && args.includes("fetch") && args.includes("--stdin")) {
        fetchCount++;
        fetchTimeout = options.timeout;
        return originalSpawnSync(
          process.execPath,
          [
            "-e",
            `require("node:fs").writeFileSync(process.argv[1], String(process.pid));
             process.stderr.write("fatal: synthetic Git transport stalled\\nAUTH_TOKEN=synthetic-private-value\\n");
             process.stdout.write("raw transport payload must stay private\\n");
             setInterval(() => {}, 1000);`,
            childMarker,
          ],
          {
            ...options,
            timeout: 5_000,
            env: { ...options.env, NODE_V8_COVERAGE: undefined },
          },
        );
      }
      return originalSpawnSync(command, args, options);
    });
    syncBuiltinESMExports();
    let failure: Error | undefined;
    assert.throws(
      () =>
        hydratePullRequestReviewBlobs({
          targetDir: fixture.target,
          baseSha: fixture.baseSha,
          headSha: fixture.headSha,
          resolveBlobSizes: (ids, deadlineAt) => {
            const sizes = resolveFixtureBlobSizes(fixture.source)(ids);
            clockOffset = deadlineAt - realNow() - 1000;
            return sizes;
          },
        }),
      (error) => {
        assert.ok(error instanceof ReviewGitError);
        failure = error;
        assert.equal(error.diagnosticReason, "review_blobs_unavailable");
        assert.equal(reviewRuntime().codexReviewFailureRetryable(error), true);
        assert.equal(agentInputScanFailureExitCode(error) ?? 1, 1);
        return true;
      },
    );
    assert.equal(fetchCount, 2);
    assert.ok(fetchTimeout > 30_000 && fetchTimeout <= 60_000);
    const childPid = Number(readFileSync(childMarker, "utf8"));
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    const output = writeExactReviewFailureDiagnostics({
      artifactDir: join(fixture.root, "diagnostics"),
      error: failure,
      prompt: "synthetic prompt",
      model: "fixture-model",
      classification: "codex_execution",
      repo: "fixture/repository",
      itemKind: "pull_request",
      itemNumber: 1,
      sourceSha: fixture.headSha,
      retryable: reviewRuntime().codexReviewFailureRetryable(failure),
      workflowExit: 1,
      env: {},
    });
    const manifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.classification, "source_preparation");
    assert.equal(manifest.retryable, true);
    assert.deepEqual(manifest.failure, {
      stage: "source_preparation",
      reason_code: "review_blobs_unavailable",
    });
    assert.deepEqual(manifest.process, {
      status: null,
      signal: "SIGKILL",
      error_code: "ETIMEDOUT",
      workflow_exit: 1,
    });
    const stderr = readFileSync(join(output, "stderr.tail.txt"), "utf8");
    assert.match(stderr, /synthetic Git transport stalled/);
    assert.doesNotMatch(stderr, /synthetic-private-value/);
    assert.equal(
      readFileSync(join(output, "stdout.error.txt"), "utf8"),
      "[no diagnostic detail]\n",
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const [message, retry] of [
  ["The requested URL returned error: 500", true],
  ["The requested URL returned error: 502", true],
  ["The requested URL returned error: 503", true],
  ["The requested URL returned error: 504", true],
  ["The requested URL returned error: 403", false],
  ["The requested URL returned error: 404", false],
  ["The requested URL returned error: 429", false],
  ["Could not resolve host: example.invalid", true],
  ["Could not resolve proxy: example.invalid", true],
  ["Failed to connect to example.invalid", true],
  ["gnutls_handshake() failed: The TLS connection was non-properly terminated.", true],
  ["OpenSSL SSL_connect: SSL_ERROR_SYSCALL", true],
  ["RPC failed; HTTP 403", false],
  ["Authentication failed", false],
  ["SSL certificate problem: unable to get local issuer certificate", false],
  ["RPC failed; SSL certificate problem: unable to get local issuer certificate", false],
] as const) {
  test(`blob transport retry classification: ${message}`, (t) => {
    const fixture = partialCloneFixture();
    const nativeSpawn = childProcess.spawnSync;
    let fetches = 0;
    try {
      mockReviewGitTransport(t, (command, args, options) => {
        if (
          command === "git" &&
          args.includes("fetch") &&
          args.includes("--stdin") &&
          ++fetches === 1
        ) {
          return { status: 128, signal: null, stdout: "", stderr: message };
        }
        return nativeSpawn(command, args, options);
      });
      syncBuiltinESMExports();
      const run = () =>
        hydratePullRequestReviewBlobs({
          targetDir: fixture.target,
          baseSha: fixture.baseSha,
          headSha: fixture.headSha,
          resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
        });
      if (retry) assert.ok(run() > 0);
      else assert.throws(run, { diagnosticReason: "review_blobs_unavailable" });
      assert.equal(fetches, retry ? 2 : 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("blob retry reuses installed objects after a transient partial fetch", (t) => {
  const fixture = partialCloneFixture();
  const nativeSpawn = childProcess.spawnSync;
  const inputs: string[][] = [];
  try {
    mockReviewGitTransport(t, (command, args, options) => {
      if (command === "git" && args.includes("fetch") && args.includes("--stdin")) {
        const ids = String(options.input).trim().split("\n");
        inputs.push(ids);
        if (inputs.length === 1) {
          const result = nativeSpawn(command, args, { ...options, input: `${ids[0]}\n` });
          assert.equal(result.status, 0, result.stderr);
          return { ...result, status: 128, stderr: "fatal: HTTP 503" };
        }
      }
      return nativeSpawn(command, args, options);
    });
    syncBuiltinESMExports();
    const options = {
      targetDir: fixture.target,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
    };
    const count = hydratePullRequestReviewBlobs(options);
    assert.ok(count > 1);
    assert.equal(inputs.length, 2);
    assert.deepEqual(inputs[1], inputs[0]!.slice(1));
    assert.equal(hydratePullRequestReviewBlobs(options), count);
    assert.equal(inputs.length, 2, "verified local objects require no new fetch");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("introduced blob hydration does not start metadata work after its deadline", (t) => {
  const fixture = partialCloneFixture();
  const startedAt = Date.now();
  const requestsPath = join(fixture.root, "requests.json");
  const ghScript = reviewBlobGhScript(
    fixture.source,
    `require("node:fs").appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify({ query: args[3].length, elapsedMs: 0 }) + "\\n");`,
  );
  try {
    t.mock.method(Date, "now", () => (existsSync(requestsPath) ? startedAt + 30_001 : startedAt));
    withMockGh(fixture.root, ghScript, () =>
      withGitHubRun(() => {
        assert.throws(
          () =>
            hydratePullRequestReviewSource({
              itemNumber: 982,
              targetDir: fixture.target,
              pullRequest: {
                base: { ref: "main", sha: fixture.baseSha },
                head: { sha: fixture.headSha },
              },
            }),
          { name: "AgentInputScanError", reason: "deadline", retryable: false },
        );
      }),
    );
    const requests: Array<{ query: number; elapsedMs: number }> = readFileSync(requestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const addedBlobStillMissing = !objectExistsOffline(fixture.target, fixture.addedBlobSha);
    t.diagnostic(JSON.stringify({ requests, addedBlobStillMissing }));
    assert.equal(
      requests.length,
      1,
      "metadata work must stop before another request after the owner deadline",
    );
    assert.equal(addedBlobStillMissing, true);
  } finally {
    t.mock.restoreAll();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// docs/proof/hydration-deadline/run-proof.mjs is a historical baseline driver.
// Its injected ghJson trace exposed metadata_admission.deadlineAt,
// request_start.timeoutMs, and the inner GitHubOperationDeadlineError.
// Current-head coverage observes the actual child lifetime and every executable
// request instead; no production collaborator or clock is replaced.
// This integration test deliberately uses the platform clock: fake timers cannot
// prove that the native synchronous command timeout signals and reaps a child.
test(
  "source hydration deadline terminates gh and admits no later metadata request",
  {
    skip: process.platform === "win32" && "requires POSIX child signal delivery",
    timeout: 60_000,
  },
  (t) => {
    const fixture = partialCloneFixture();
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const eventsPath = join(fixture.root, "deadline-child-events.jsonl");
    const ghScript = `const { appendFileSync, readFileSync } = require("node:fs");
const eventsPath = ${JSON.stringify(eventsPath)};
const previous = (() => {
  try { return readFileSync(eventsPath, "utf8").trim().split("\\n").filter(Boolean).map(JSON.parse); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
})();
const ordinal = previous.filter((event) => event.event === "start").length + 1;
const record = (event, data = {}) => appendFileSync(eventsPath,
  JSON.stringify({ event, ordinal, pid: process.pid, atMs: Date.now(), ...data }) + "\\n");
record("start", { args: process.argv.slice(2) });
process.on("exit", (code) => record("exit", { code }));
process.once("SIGTERM", () => {
  record("signal", { signal: "SIGTERM" });
  process.exit(143);
});
const respond = () => {
  record("response");
  ${reviewBlobGhScript(fixture.source)}
};
if (ordinal === 1) setTimeout(respond, 31_000);
else respond();
`;
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    assert.equal(objectExistsOffline(fixture.target, fixture.changedBlobSha), false);
    const startedAt = Date.now();
    withMockGh(fixture.root, ghScript, () =>
      withGitHubRun(() => {
        assert.throws(
          () =>
            hydratePullRequestReviewSource({
              itemNumber: 982,
              targetDir: fixture.target,
              pullRequest: {
                base: { ref: "main", sha: fixture.baseSha },
                head: { sha: fixture.headSha },
              },
            }),
          (error: unknown) => {
            assert.ok(error instanceof AgentInputScanError);
            assert.equal(error.name, "AgentInputScanError");
            assert.equal(error.reason, "deadline");
            assert.equal(error.retryable, false);
            assert.equal(error.reviewedHeadSha, fixture.headSha);
            assert.match(error.message, /^Agent input scan refused: deadline\./);
            return true;
          },
        );
      }),
    );
    const events: Array<{
      event: string;
      ordinal: number;
      pid: number;
      atMs: number;
      args?: string[];
      signal?: string;
      code?: number;
    }> = readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const starts = events.filter((event) => event.event === "start");
    assert.equal(starts.length, 1, "no second metadata request may start after expiry");
    assert.equal(starts[0]!.args?.[0], "api");
    assert.equal(starts[0]!.args?.[1], "graphql");
    assert.deepEqual(
      events.map((event) => event.event),
      ["start", "signal", "exit"],
    );
    assert.equal(events[1]!.signal, "SIGTERM");
    assert.equal(events[2]!.code, 143);
    assert.equal(
      events.every((event) => event.pid === starts[0]!.pid),
      true,
    );
    assert.throws(
      () => process.kill(starts[0]!.pid, 0),
      { code: "ESRCH" },
      "the exact gh child must be reaped before hydration returns",
    );
    assert.equal(objectExistsOffline(fixture.target, fixture.addedBlobSha), false);
    assert.equal(objectExistsOffline(fixture.target, fixture.changedBlobSha), false);
    t.diagnostic(JSON.stringify({ elapsedMs: Date.now() - startedAt, events }));
  },
);

test("source preparation reports unavailable historical blobs before restricted inspection", () => {
  const fixture = partialCloneFixture({ historicalBase: true, prefetchHead: false });
  const reviewTree = join(fixture.root, "review-tree");
  withMockGh(fixture.root, reviewBlobGhScript(fixture.source), () =>
    withGitHubRun(() => {
      try {
        // Construct a main-only unsafe path in Git without relying on host filesystem
        // filename support. Its optional endpoint delta must not block the PR delta.
        const previousBase = git(fixture.source, "rev-parse", "HEAD");
        const mainBlob = git(fixture.source, "rev-parse", "HEAD:changed.txt");
        const baseTree = execFileSync("git", ["ls-tree", "-z", "HEAD"], { cwd: fixture.source });
        const treeSha = execFileSync("git", ["mktree", "-z"], {
          cwd: fixture.source,
          encoding: "utf8",
          input: Buffer.concat([
            baseTree,
            Buffer.from("100644 blob " + mainBlob + "\tbase-only\npath\0"),
          ]),
        }).trim();
        const baseSha = git(
          fixture.source,
          "commit-tree",
          treeSha,
          "-p",
          previousBase,
          "-m",
          "main-only path",
        );
        git(fixture.source, "update-ref", "refs/heads/main", baseSha);
        git(fixture.source, "push", "-q", "origin", "main");
        git(fixture.target, "fetch", "-q", "--filter=blob:none", "origin", "main");
        const removedOid = git(fixture.source, "rev-parse", fixture.baseSha + ":removed.txt");
        assert.ok(
          ensurePullRequestReviewHead({
            targetDir: fixture.target,
            itemNumber: 982,
            headSha: fixture.headSha,
          }),
        );
        assert.equal(
          reviewMergeBase(fixture.target, baseSha, fixture.headSha).sha,
          fixture.baseSha,
        );
        assert.equal(objectExistsOffline(fixture.target, removedOid), false);
        const prepare = () =>
          hydratePullRequestReviewSource({
            itemNumber: 982,
            targetDir: fixture.target,
            pullRequest: {
              base: { ref: "main", sha: baseSha },
              head: { sha: fixture.headSha },
            },
          });
        const origin = git(fixture.target, "remote", "get-url", "origin");
        git(fixture.target, "remote", "set-url", "origin", join(fixture.root, "unavailable.git"));
        assert.throws(prepare, {
          diagnosticStage: "source_preparation",
          diagnosticReason: "review_blobs_unavailable",
          reviewedHeadSha: fixture.headSha,
        });
        assert.equal(objectExistsOffline(fixture.target, removedOid), false);

        git(fixture.target, "remote", "set-url", "origin", origin);
        prepare();
        assert.ok(
          materializePullRequestReviewTree({
            targetDir: fixture.target,
            worktreeDir: reviewTree,
            itemNumber: 982,
            headSha: fixture.headSha,
          }),
        );
        assert.equal(git(reviewTree, "rev-parse", "HEAD"), fixture.headSha);
        assert.equal(reviewMergeBase(reviewTree, baseSha, fixture.headSha).sha, fixture.baseSha);
        git(fixture.target, "remote", "set-url", "origin", join(fixture.root, "offline.git"));
        const args = [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--ignore-submodules=none",
          fixture.baseSha,
          fixture.headSha,
          "--patch",
          "--binary",
          "--full-index",
          "--",
        ];
        const patch = readReviewGit(reviewTree, args);
        assert.ok(patch);
        assert.deepEqual(patch, readReviewGit(fixture.source, args));
        assert.equal(git(reviewTree, "status", "--porcelain"), "");
      } finally {
        removePullRequestReviewTree({ targetDir: fixture.target, worktreeDir: reviewTree });
        rmSync(fixture.root, { recursive: true, force: true });
      }
    }),
  );
});

test("production review checkout resolves missing blob sizes without a tree listing", () => {
  const fixture = partialCloneFixture();
  const reviewTree = join(fixture.root, "review-tree");
  try {
    withMockGh(fixture.root, reviewBlobGhScript(fixture.source), () =>
      assert.equal(
        withGitHubRun(() =>
          materializeContextReviewTree({
            targetDir: fixture.target,
            worktreeDir: reviewTree,
            itemNumber: 982,
            headSha: fixture.headSha,
          }),
        ),
        true,
      ),
    );
    assert.equal(git(reviewTree, "rev-parse", "HEAD"), fixture.headSha);
    assert.equal(readFileSync(join(reviewTree, "added.txt"), "utf8"), "new implementation\n");
  } finally {
    removePullRequestReviewTree({ targetDir: fixture.target, worktreeDir: reviewTree });
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("review blob sizes read exactly the missing objects in bounded batches", () => {
  // Production: openclaw/openclaw's recursive tree listing became truncated, so
  // a whole-tree size lookup failed every review whose checkout lacked a blob.
  const ids = Array.from({ length: 750 }, (_, index) => index.toString(16).padStart(40, "0"));
  const queries: string[] = [];
  const result = githubReviewBlobSizes({
    repository: "openclaw/openclaw",
    objectIds: [...ids, ids[0]!],
    request: (batch) => {
      queries.push(...batch);
      return batch.map((query) => {
        const response: Record<string, unknown> = {};
        for (const [, alias, oid] of query.matchAll(/(b\d+): object\(oid: "([0-9a-f]{40})"\)/g)) {
          response[alias!] = oid === ids[749] ? null : { oid, byteSize: 7 };
        }
        return response;
      });
    },
  });
  assert.equal(queries.length, 3);
  for (const query of queries)
    assert.ok(query.length < 30_000, "a query must fit in a Windows command line");
  assert.match(queries[0]!, /repository\(owner: "openclaw", name: "openclaw"\)/);
  assert.equal(result.size, 749);
  assert.equal(result.get(ids[0]!), 7);
  assert.equal(
    result.has(ids[749]!),
    false,
    "an unknown object stays missing so the caller fails closed",
  );
  assert.throws(
    () =>
      githubReviewBlobSizes({
        repository: "openclaw/openclaw",
        objectIds: [ids[0]!],
        request: () => [{ b0: { oid: ids[1], byteSize: 7 } }],
      }),
    /invalid bounded review blob metadata/,
  );
  assert.throws(
    () =>
      githubReviewBlobSizes({
        repository: "openclaw/openclaw",
        objectIds: ['" } evil'],
        request: () => [],
      }),
    /invalid bounded review blob metadata request/,
  );
});

test("a head far behind its base sizes thousands of missing blobs inside the deadline", () => {
  // Production: openclaw/openclaw#228044 was eight days behind main and lacked
  // 12,032 blobs. Sequential 100-object queries needed about 86 seconds of the
  // 30-second deadline, so every retry failed the same way.
  const root = mkdtempSync(join(tmpdir(), "review-blob-sizes-"));
  const ids = Array.from({ length: 3000 }, (_, index) => index.toString(16).padStart(40, "0"));
  try {
    withMockGh(
      root,
      `const query = process.argv.find((arg) => arg.startsWith("query="));
const response = {};
for (const [, alias, oid] of query.matchAll(/(b\\d+): object\\(oid: "([0-9a-f]{40})"\\)/g))
  response[alias] = { oid, byteSize: 7 };
setTimeout(() => process.stdout.write(JSON.stringify(response)), 300);`,
      () =>
        withGitHubRun(() => {
          const sizes = resolveReviewBlobSizes(ids, 6_000);
          assert.equal(sizes.size, ids.length);
        }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a slow blob size lookup is not reported as a scanner refusal", () => {
  const root = mkdtempSync(join(tmpdir(), "review-blob-sizes-slow-"));
  const ids = Array.from({ length: 3000 }, (_, index) => index.toString(16).padStart(40, "0"));
  try {
    withMockGh(root, `setTimeout(() => process.stdout.write("{}"), 10_000);`, () =>
      withGitHubRun(() =>
        assert.throws(
          () => resolveReviewBlobSizes(ids, 1_000),
          (error: unknown) => error instanceof gitHubRuntime.GitHubOperationDeadlineError,
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large pinned deltas hydrate historical blobs after head checkout and produce the full offline binary patch", (t) => {
  const fixture = partialCloneFixture({
    extraFiles: 170,
    largeFiles: [3 * 1024 * 1024],
    historicalBase: true,
  });
  const reviewTree = join(fixture.root, "review-tree");
  try {
    assert.notEqual(git(fixture.target, "rev-parse", "HEAD"), fixture.baseSha);
    assert.equal(
      materializePullRequestReviewTree({
        targetDir: fixture.target,
        worktreeDir: reviewTree,
        itemNumber: 982,
        headSha: fixture.headSha,
        resolveBlobSizes: resolveFixtureBlobSizes(fixture.source),
      }),
      true,
    );
    const mergeBase = reviewMergeBase(reviewTree, fixture.baseSha, fixture.headSha);
    assert.equal(mergeBase.sha, fixture.baseSha, "the REST base must not become current main");
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--ignore-submodules=none",
      fixture.baseSha,
      fixture.headSha,
    ];
    const raw = readReviewGit(reviewTree, [...args, "--raw", "--no-abbrev", "-z", "--"]);
    assert.ok(raw);
    assert.equal(raw.toString().split("\0").length, 2 * 178 + 1);
    const patchArgs = [...args, "--patch", "--binary", "--full-index", "--"];
    assert.equal(
      readReviewGit(reviewTree, patchArgs),
      null,
      "head checkout leaves historical blobs missing",
    );
    const removedOid = git(fixture.source, "rev-parse", `${fixture.baseSha}:removed.txt`);
    assert.equal(objectExistsOffline(reviewTree, removedOid), false);
    const batches: number[] = [];
    const result = hydratePullRequestReviewBlobs({
      targetDir: reviewTree,
      baseSha: mergeBase.sha!,
      headSha: fixture.headSha,
      resolveBlobSizes: (objectIds) => {
        batches.push(objectIds.length);
        return resolveFixtureBlobSizes(fixture.source)(objectIds);
      },
    });
    assert.equal(result, 349);
    assert.deepEqual(batches, [173]);
    assert.equal(objectExistsOffline(reviewTree, removedOid), true);
    git(fixture.target, "remote", "set-url", "origin", join(fixture.root, "offline.git"));
    const patch = readReviewGit(reviewTree, patchArgs);
    assert.ok(patch);
    assert.deepEqual(patch, readReviewGit(fixture.source, patchArgs));
    assert.match(patch.toString(), /GIT binary patch/);
    assert.match(patch.toString(), /old mode 100644\nnew mode 100755/);
    assert.match(patch.toString(), /deleted file mode 100644/);
    assert.match(patch.toString(), /:\(glob\)literal.txt/);
    assert.match(patch.toString(), /feature\[1\].txt/);
    assert.equal(git(reviewTree, "status", "--porcelain"), "");
    t.diagnostic(
      JSON.stringify({
        changedFiles: 178,
        blobs: result,
        metadataBatches: batches,
        patchBytes: patch.length,
        patchSha256: createHash("sha256").update(patch).digest("hex"),
        patchUnreadableBefore: true,
        offlinePatchMatchesSource: true,
      }),
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a review checkout waits for the blob sizes of a head far behind its base", () => {
  const fixture = partialCloneFixture();
  try {
    let allowedMs = 0;
    materializePullRequestReviewTree({
      targetDir: fixture.target,
      worktreeDir: join(fixture.root, "review-tree"),
      itemNumber: 982,
      headSha: fixture.headSha,
      resolveBlobSizes: (ids, timeoutMs) => {
        allowedMs = Math.max(allowedMs, timeoutMs);
        return resolveFixtureBlobSizes(fixture.source)(ids);
      },
    });
    assert.ok(allowedMs > 60_000, `only ${allowedMs} ms allowed`);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
