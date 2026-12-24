import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";
import { changelogReviewDecision, reviewFinding } from "./helpers.ts";
import { writeLocalReviewCodex } from "./helpers/local-review-codex.ts";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  statSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "../dist/clawsweeper-args.js";
import { extractClawSweeperReviewCommentBody as extract } from "../dist/clawsweeper-context-hydration.js";
import { openLocalHistory } from "../dist/local-review-history.js";
import { parseReviewHistory } from "../dist/review-history.js";

const sha = "a".repeat(40);
const item = { repo: "example/private-tool", number: 17, kind: "pull_request" };
const comment = [
  "Codex review: needs changes before merge.",
  "## Findings",
  "- [P2] Preserve this title",
  "",
  "<!-- clawsweeper-verdict:local sha=" + sha + " reviewed_at=2026-01-01T00:00:00Z -->",
].join("\n");

function fixture(t: import("node:test").TestContext) {
  const checkout = mkdtempSync(join(tmpdir(), "local-history-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", checkout]);
  return {
    checkout,
    path: join(checkout, ".git", "clawsweeper-local-history.json"),
    open: (...args: string[]) => openLocalHistory(parseArgs(args), checkout),
  };
}

test("local history follows clean descendants without keeping reports or debug files", (t) => {
  useFakeScanner(t);
  const { checkout: dir, path } = fixture(t);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("config", "user.name", "Range Tester");
  git("config", "user.email", "test@example.test");
  git("config", "commit.gpgsign", "false");
  const harness = mkdtempSync(join(tmpdir(), "lrr-continuity-"));
  t.after(() => {
    rmSync(harness, { recursive: true, force: true });
  });
  const title = "Keep previous findings available";
  const decision = join(harness, "decision.json");
  const capture = join(harness, "capture.json");
  const codex = writeLocalReviewCodex(harness, title);
  writeFileSync(
    decision,
    JSON.stringify(
      changelogReviewDecision({
        summary: "Private summary text",
        reviewFindings: [
          reviewFinding({ title, body: "Private finding body", file: "feature.txt" }),
        ],
      }),
    ),
  );
  const commit = (text: string) => {
    writeFileSync(join(dir, "feature.txt"), text);
    git("add", "feature.txt");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  function review(flags: string[], expected: string, failed = false) {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/clawsweeper-local.js", import.meta.url)),
        "review",
        "--local-range",
        "--base",
        "base-ref",
        "--target-repo",
        "example/private-tool",
        ...flags,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 60000,
        env: {
          ...process.env,
          CODEX_BIN: codex,
          LOCAL_REVIEW_CAPTURE: capture,
          LOCAL_REVIEW_DECISION: decision,
          LOCAL_REVIEW_FAIL: failed ? "1" : "0",
          CLAWSWEEPER_CODEX_REVIEW_ATTEMPTS: "1",
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, failed ? 1 : 0, result.stderr);
    assert.ok(result.stderr.includes("local-history=" + expected), result.stderr);
    if (flags.includes("json")) {
      const report = JSON.parse(result.stdout).reports[0];
      assert.equal(report.local_history, expected);
      assert.equal(report.artifact_path, null);
    }
    const prompt = JSON.parse(readFileSync(capture, "utf8")).at(-1);
    assert.equal(prompt.hasPriorFinding, expected === "loaded");
    return prompt.previousReviewedSha;
  }
  commit("base");
  git("branch", "base-ref");
  const first = commit("first");

  review([], "not_enabled");
  assert.equal(existsSync(path), false);
  review(["--local-history"], "no_match");
  const saved = readFileSync(path, "utf8");
  assert.ok(saved.includes(title));
  assert.doesNotMatch(saved, /Private summary text|Private finding body|feature.txt/);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  commit("next");
  const json = ["--result-format", "json"];
  review([...json, "--output-retention", "none", "--local-history"], "disabled");
  assert.equal(review(json, "loaded", true), first.slice(0, 12));
  assert.equal(readFileSync(path, "utf8"), saved);
  assert.equal(review(json, "loaded"), first.slice(0, 12));
  assert.equal(existsSync(join(dir, ".git", "clawsweeper")), false);
  const summary = join(harness, "summary");
  review(["--output-retention", "summary", "--artifact-dir", summary], "loaded");
  assert.deepEqual(readdirSync(summary), ["0.md"]);
  const beforeOptOut = readFileSync(path, "utf8");
  review(["--no-local-history", "--artifact-dir", join(harness, "debug")], "disabled");
  assert.equal(readFileSync(path, "utf8"), beforeOptOut);
  assert.equal(existsSync(join(dir, ".git", "clawsweeper")), false);
  assert.equal(git("status", "--porcelain"), "");
});

test("exact history is isolated by repository, item and kind and uses a bounded private ledger", (t) => {
  const { path, open } = fixture(t);
  const first = open("--local-history");
  first.load({ item, context: {}, extract }).stage(comment, "");
  first.save();
  const next = open();
  const context = {};
  next.load({ item, context, extract });
  assert.equal(context.previousClawSweeperReview.reviewedSha, sha);
  assert.equal(context.previousClawSweeperReview.status, "needs changes before merge.");
  assert.deepEqual(context.previousClawSweeperReview.findings, [
    { priority: "P2", title: "Preserve this title" },
  ]);
  for (const change of [{ repo: "example/other" }, { number: 18 }, { kind: "issue" }]) {
    assert.equal(next.load({ item: { ...item, ...change }, context: {}, extract }).body, "");
  }
  const issue = { ...item, kind: "issue" };
  next
    .load({ item: issue, context: {}, extract })
    .stage(
      "Codex review: this still needs some work.",
      "---\nmain_sha: " + sha + "\nreviewed_at: 2026-01-01T00:00:00Z\n---\n",
    );
  next.save();
  assert.ok(open().load({ item: issue, context: {}, extract }).body.includes(sha));
  const batch = open();
  for (let number = 20; number < 30; number++) {
    batch.load({ item: { ...item, number }, context: {}, extract }).stage(comment, "");
  }
  batch.save();
  assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 8);
  assert.equal(open().load({ item, context: {}, extract }).body, "");
});

test("range history checks ancestry and ignores invalid or oversized state without replacing it", (t) => {
  const { path, open } = fixture(t);
  const range = { baseSha: "b".repeat(40), applies: (value: string) => value === sha };
  const options = { item: { ...item, number: 0 }, context: {}, extract, range };
  const history = open("--local-history");
  for (let i = 0; i < 10; i++) {
    history.load(options).stage(comment.replace("00:00:00Z", "00:00:0" + i + "Z"), "");
  }
  history.save();
  const loaded = open();
  const ledger = parseReviewHistory(loaded.load(options).body);
  assert.equal(ledger.totalCompletedCycles, 10);
  assert.equal(ledger.cycles.length, 8);
  assert.equal(loaded.load({ ...options, range: { ...range, applies: () => false } }).body, "");
  assert.equal(loaded.statuses.get(0), "unrelated");
  assert.equal(loaded.load({ ...options, range: { ...range, baseSha: sha } }).body, "");
  assert.equal(loaded.statuses.get(0), "no_match");
  for (const contents of ["not JSON", "x".repeat(512 * 1024 + 1)]) {
    writeFileSync(path, contents);
    const invalid = open();
    assert.equal(invalid.load(options).stage, undefined);
    assert.equal(invalid.statuses.get(0), "invalid");
    invalid.save();
    assert.equal(readFileSync(path, "utf8"), contents);
  }
});
