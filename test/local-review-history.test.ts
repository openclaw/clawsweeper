import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";
import {
  changelogReviewDecision,
  item as reviewItem,
  git as reviewGit,
  reviewFinding,
  reviewReportFrontMatter,
  withReviewRecord,
} from "./helpers.ts";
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
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reviewPromptForTest } from "../dist/clawsweeper.js";
import { parseArgs } from "../dist/clawsweeper-args.js";
import { prepareReviewCommand } from "../dist/clawsweeper-review-preparation.js";
import { repositoryProfileFor } from "../dist/repository-profiles.js";
import { extractClawSweeperReviewCommentBody as extract } from "../dist/clawsweeper-context-hydration.js";
import { openLocalHistory } from "../dist/local-review-history.js";
import { emitReviewOutput } from "../dist/review-output-policy.js";
import {
  findingReconciliation,
  MAX_REVIEW_HISTORY_CYCLES,
  parseReviewHistory,
} from "../dist/review-history.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";

const privatePosixStore = {
  skip: process.platform === "win32" ? "Compact storage requires POSIX owner permissions" : false,
};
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

test(
  "local checkpoint uses loaded history only for a completed, current result",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const stdout = t.mock.method(console, "log", () => {});
    const stderr = t.mock.method(console, "error", () => {});
    const selection = {
      retention: "none",
      resultFormat: "json",
      explicitDestination: false,
      compatibilityRetention: false,
    } as const;
    const options = { item, context: {}, extract };
    for (const [i, head] of [..."abc"].entries()) {
      const history = open("--local-history");
      const loaded = history.load(options);
      const markdown = withReviewRecord(
        reviewReportFrontMatter({
          type: item.kind,
          repository: item.repo,
          number: item.number,
          review_status: "complete",
          reviewed_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
          pull_head_sha: head.repeat(40),
        }),
        changelogReviewDecision({ reviewFindings: [reviewFinding({ priority: 1 })] }),
      );
      const rendered = renderReviewCommentFromReport(markdown, "none", {
        destination: "local-history",
        previousReviewCommentBody: loaded.historyBody,
      });
      loaded.stage(rendered, markdown);
      history.save();
      const results = [{ itemNumber: item.number, path: null, markdown }];
      emitReviewOutput(selection, "completed", results, undefined, history);
      const report = JSON.parse(String(stdout.mock.calls.at(-1)!.arguments[0])).reports[0];
      assert.equal(report.review_action, "fix_blockers");
      assert.equal(Boolean(report.review_checkpoint), i === 2);
      if (i !== 2) continue;
      assert.ok(rendered.includes("**Checkpoint:** " + report.review_checkpoint));
      assert.doesNotMatch(readFileSync(path, "utf8"), /Checkpoint|Consecutive reviews/);
      emitReviewOutput(
        { ...selection, resultFormat: "text" },
        "completed",
        results,
        undefined,
        history,
      );
      assert.ok(
        stderr.mock.calls.some(({ arguments: [line] }) =>
          String(line).endsWith("review_checkpoint=" + report.review_checkpoint),
        ),
      );
      assert.equal(stdout.mock.calls.at(-1)!.arguments[0], markdown.trimEnd());
      const disabled = open("--no-local-history");
      disabled.load(options);
      for (const [status, current, source] of [
        ["failed", true, history],
        ["completed", false, history],
        ["completed", true, disabled],
      ] as const) {
        emitReviewOutput(selection, status, results, undefined, source, current);
        assert.equal(
          JSON.parse(String(stdout.mock.calls.at(-1)!.arguments[0])).reports[0].review_checkpoint,
          undefined,
        );
      }
    }
  },
);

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

  const json = ["--result-format", "json"];
  review([], "not_enabled");
  assert.equal(existsSync(path), false);
  if (process.platform === "win32") {
    review(["--local-history"], "unavailable");
    assert.equal(existsSync(path), false);
    return;
  }
  review(["--local-history"], "no_match");
  const saved = readFileSync(path, "utf8");
  assert.ok(saved.includes(title));
  assert.doesNotMatch(saved, /Private summary text|Private finding body|feature.txt/);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  const linked = join(harness, "linked");
  git("worktree", "add", "--quiet", "--detach", linked, first);
  const target = [...json, "--target-dir", linked];
  review([...target, "--local-history"], "no_match");
  assert.equal(review(target, "loaded"), first.slice(0, 12));
  assert.equal(git("-C", linked, "status", "--porcelain"), "");
  assert.equal(readFileSync(path, "utf8"), saved);
  commit("next");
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

test(
  "an unrelated compact head does not mask compatible legacy debug history",
  privatePosixStore,
  (t) => {
    const { open } = fixture(t);
    const b = "b".repeat(40);
    const range = { baseSha: "c".repeat(40), applies: (value: string) => value === b };
    const options = { item: { ...item, number: 0 }, context: {}, extract, range };
    const first = open("--local-history");
    first.load(options).stage(comment, "");
    first.save();
    const next = open();
    const legacy = comment.replace(sha, b).replace("this title", "branch B");
    const loaded = next.load({ ...options, debugBody: () => legacy });
    assert.equal(loaded.body, legacy);
    assert.equal(options.context.previousClawSweeperReview.reviewedSha, b);
    loaded.stage(comment.replace(sha, "d".repeat(40)), "");
    next.save();
    const saved = open().load({ ...options, range: { ...range, applies: () => true } }).body;
    assert.match(saved, /Preserve branch B/);
    assert.ok(!saved.includes(sha));
    const disabled = open("--no-local-history").load({
      ...options,
      debugBody: () => assert.fail("must not read debug"),
    });
    assert.equal(disabled.stage, undefined);
    assert.equal(disabled.body, "");
  },
);

test(
  "overlapping exact reviews merge only their changed scopes and preserve old titles",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const options = (number: number) => ({ item: { ...item, number }, context: {}, extract });
    const original = open("--local-history");
    original.load(options(1)).stage(comment, "");
    original.save();
    const old = readFileSync(path, "utf8").replace("Preserve this title", "Preserve ::tip blocks");
    writeFileSync(path, old);
    assert.ok(open().load(options(1)).body.includes("Preserve ::tip blocks"));
    const a = open(),
      b = open();
    a.load(options(2)).stage(comment.replace("this title", ":::tip blocks"), "");
    b.load(options(3)).stage(comment, "");
    a.save();
    b.save();
    const after = open();
    assert.ok(after.load(options(1)).body.includes("Preserve ::tip blocks"));
    assert.ok(after.load(options(2)).body.includes("Preserve :::tip blocks"));
    assert.ok(after.load(options(3)).body.includes("Preserve this title"));
    const bad = old.replace("<details>", "untrusted<details>");
    writeFileSync(path, bad);
    assert.equal(open().load(options(1)).stage, undefined);
  },
);

test(
  "compact and debug prompts carry a seventh blocker, not private bullet text",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const subject = reviewItem({ kind: "pull_request", number: 0 });
    const report = withReviewRecord(
      reviewReportFrontMatter({
        type: "pull_request",
        number: "17",
        review_status: "complete",
        pull_head_sha: sha,
        reviewed_at: "2026-01-02T00:00:00Z",
        decision: "keep_open",
        close_reason: "none",
      }),
      {
        decision: "keep_open",
        closeReason: "none",
        overallCorrectness: "patch is incorrect",
        reviewFindings: Array.from({ length: 7 }, (_, index) =>
          reviewFinding({
            priority: index === 6 ? 1 : 2,
            title: index === 6 ? "Retry - preserve queued work" : "Check item " + index,
            body: "- [P1] BODY_ONLY",
            file: "private/path.ts",
          }),
        ),
      },
    );
    const detailed = renderReviewCommentFromReport(report, "none", {
      destination: "local-history",
    });
    const baseSha = "e".repeat(40);
    const options = {
      item: subject,
      range: { baseSha, applies: (head: string) => head === sha },
      extract,
    };
    const first = open("--local-history");
    first.load({ ...options, context: {} }).stage(detailed, report);
    first.save();
    const stored = readFileSync(path, "utf8");
    assert.doesNotMatch(stored, /BODY_ONLY|private\/path|Confidence:|cs-[0-9a-f]{16}/);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    function read(debugBody?: () => string) {
      const context = { pullRequest: { base: { sha: baseSha } }, comments: [] };
      open().load({ ...options, context, debugBody });
      const prompt = reviewPromptForTest(subject, context, reviewGit, "", { localRange: true });
      return JSON.parse(
        prompt.split("## GitHub Context\n")[1]!.split("```json\n")[1]!.split("\n```")[0]!,
      );
    }
    const compact = read(),
      debug = read(() => detailed);
    assert.deepEqual(compact.findingReconciliation.latest, debug.findingReconciliation.latest);
    assert.equal(compact.findingReconciliation.latest.length, 7);
    assert.match(compact.findingReconciliation.latest[6], /^cs-[0-9a-f]{16}$/);
    assert.equal(compact.previousClawSweeperReview.coverage.completedContext, "history_only");
    assert.equal(
      debug.previousClawSweeperReview.coverage.completedContext,
      "current_completed_comment",
    );
    for (const input of [compact, debug]) {
      assert.equal(input.previousClawSweeperReview.findings.length, 7);
      assert.deepEqual(input.previousClawSweeperReview.findings[6], {
        priority: "P1",
        title: "Retry - preserve queued work",
      });
    }
    const wrongBase = open().load({
      ...options,
      context: {},
      range: { ...options.range, baseSha: "f".repeat(40) },
    });
    assert.equal(wrongBase.body, "");
    const failed = open();
    failed
      .load({ ...options, context: {} })
      .stage("Codex review: did not complete due to Codex infrastructure failure.", "");
    failed.save();
    assert.equal(readFileSync(path, "utf8"), stored);
  },
);

test(
  "combined debug and compact reload keeps the surviving dispute in six evidence slots",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const subject = reviewItem({ kind: "pull_request", number: 0 });
    const baseSha = "e".repeat(40);
    let debug = "";
    let oldest: string[] = [];
    let live = "";
    for (let n = 1; n <= 10; n++) {
      const state = n === 1 ? open("--local-history") : open();
      const context = { pullRequest: { base: { sha: baseSha } }, comments: [] };
      const history = state.load({
        item: subject,
        context,
        range: { baseSha, applies: () => true },
        extract,
        debugBody: () => debug,
      });
      const prompt = reviewPromptForTest(subject, context, reviewGit, "", { localRange: true });
      const input = JSON.parse(
        prompt.split("## GitHub Context\n")[1]!.split("```json\n")[1]!.split("\n```")[0]!,
      );
      if (n === 2) oldest = input.findingReconciliation.latest;
      if (n === 8) live = input.findingReconciliation.latest[0];
      if (n === 10) {
        assert.equal(input.previousClawSweeperReview.completedReviewCycles, 9);
        assert.equal(input.findingReconciliation.earlier.length, 7);
        assert.deepEqual(input.findingReconciliation.mentions, [
          { ref: live, claim: "disputed", source: "previousClawSweeperReview.findingEvidence" },
        ]);
        assert.equal(input.findingReconciliation.disposition, "unknown");
        assert.doesNotMatch(prompt, /RECHECK_DETAIL/);
        assert.doesNotMatch(readFileSync(path, "utf8"), /RECHECK_DETAIL|cs-[0-9a-f]{16}/);
        break;
      }
      const evidence =
        n === 9
          ? [...oldest.map((ref) => ref + " resolved"), live + " disputed: RECHECK_DETAIL"]
          : [];
      const report = withReviewRecord(
        reviewReportFrontMatter({
          type: "pull_request",
          number: "0",
          repository: subject.repo,
          main_sha: baseSha,
          review_status: "complete",
          pull_head_sha: String(n).repeat(40),
          reviewed_at: new Date(Date.UTC(2026, 0, n)).toISOString(),
          decision: "keep_open",
          close_reason: "none",
        }),
        {
          decision: "keep_open",
          closeReason: "none",
          reviewFindings: Array.from({ length: n === 1 ? 6 : 1 }, (_, i) =>
            reviewFinding({ priority: 1, title: "Guard " + n + "-" + i }),
          ),
          evidence: evidence.map((detail) => ({
            label: "Recheck",
            detail,
            repo: null,
            file: null,
            line: null,
            command: null,
            sha: null,
          })),
        },
      );
      debug = renderReviewCommentFromReport(report, "none", {
        destination: "local-history",
        compactHistory: Boolean(history.stage),
        previousReviewCommentBody: history.historyBody,
      });
      if (n === 9) {
        assert.equal(oldest.length, 6);
        assert.equal(parseReviewHistory(debug).cycles.length, 8);
        assert.equal(debug.match(/^- \*\*Recheck:\*\*/gm)?.length, 6);
        assert.match(debug, /RECHECK_DETAIL/);
      }
      history.stage(debug, report);
      state.save();
    }
  },
);

test(
  "compact history matches a blocker across clean reviews but not a same-title finding after rollover",
  privatePosixStore,
  (t) => {
    const { open } = fixture(t);
    let round = 0;
    function complete(findings: string[]) {
      round++;
      const reviewedAt = new Date(Date.UTC(2026, 0, round)).toISOString();
      const head = round.toString(16).padStart(40, "0");
      const body = [
        findings.length ? "Codex review: needs changes before merge." : "Codex review: passed.",
        "## Findings",
        findings.join("\n") || "- None.",
        "",
        `<!-- clawsweeper-verdict:local sha=${head} reviewed_at=${reviewedAt} -->`,
      ].join("\n");
      const writer = open("--local-history");
      writer.load({ item, context: {}, extract }).stage(body, "");
      writer.save();
      const context = {};
      open().load({ item, context, extract });
      assert.equal(context.previousClawSweeperReview.completedReviewCycles, round);
      return context;
    }

    const blocker = "- [P1] Retry lost writes";
    const advice = Array.from(
      { length: extract(comment).coverage.history.findingLimit },
      (_, i) => "- [P3] Note " + i,
    );
    const first = complete([...advice, blocker]);
    assert.deepEqual(first.previousClawSweeperReview.findings.at(-1), {
      priority: "P1",
      title: "Retry lost writes",
    });
    const original = findingReconciliation(item, first).latest.at(-1);
    let context = complete(["- [P2] Reject stale reads"]);
    const other = findingReconciliation(item, context).latest[0];
    const request = original + " resolved " + other + " disputed";
    while (round < MAX_REVIEW_HISTORY_CYCLES) context = complete([]);

    const prior = context.previousClawSweeperReview;
    assert.equal(prior.coverage.history.omittedCycles, 0);
    assert.equal(prior.earlierReviewCycles[0].findingLoss.omitted, 1);
    const full = findingReconciliation(item, context, request);
    assert.deepEqual(full.latest, []);
    assert.deepEqual(full.mentions, [
      { ref: original, source: "Maintainer Request", claim: "resolved" },
      { ref: other, source: "Maintainer Request", claim: "disputed" },
    ]);
    assert.equal(full.disposition, "unknown");

    const next = complete([blocker]);
    assert.deepEqual(next.previousClawSweeperReview.findings, [
      first.previousClawSweeperReview.findings.at(-1),
    ]);
    assert.equal(next.previousClawSweeperReview.coverage.history.status, "truncated");
    assert.equal(next.previousClawSweeperReview.coverage.history.omittedCycles, 1);
    const rolled = findingReconciliation(item, next, request);
    assert.match(rolled.latest[0], /^cs-[0-9a-f]{16}$/);
    assert.notEqual(rolled.latest[0], original);
    assert.deepEqual(rolled.mentions, [full.mentions[1]]);
    assert.equal(rolled.omittedMentions, 0);
    assert.equal(rolled.disposition, "unknown");
  },
);

test(
  "long titles share the old text budget and preserve loss across a private save",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const long = comment.replace(
      "- [P2] Preserve this title",
      Array.from(
        { length: 8 },
        (_, i) => "- [P" + (i === 7 ? 1 : 3) + "] Guard " + i + " " + "界".repeat(180),
      ).join("\n"),
    );
    const first = open("--local-history");
    first.load({ item, context: {}, extract }).stage(long, "");
    first.save();
    const context = {};
    const reloaded = open().load({ item, context, extract });
    const cycle = parseReviewHistory(reloaded.body).cycles[0]!;
    assert.deepEqual(cycle.findingLoss, { omitted: 2, shortened: 6 });
    assert.ok(cycle.findings.join(" | ").length <= 975);
    assert.match(cycle.findings.at(-1)!, /^\[P1\] Guard 7/);
    assert.deepEqual(
      context.previousClawSweeperReview.coverage.findings,
      extract(long).coverage.findings,
    );
    assert.ok(statSync(path).size <= 512 * 1024);
  },
);

test("debug and compact history compete by compatible completion time", privatePosixStore, (t) => {
  const { open } = fixture(t);
  const b = "b".repeat(40);
  const options = {
    item: { ...item, number: 0 },
    context: {},
    extract,
    range: { baseSha: "f".repeat(40), applies: (head: string) => head === sha || head === b },
  };
  const seed = open("--local-history");
  seed.load(options).stage(comment, "");
  seed.save();
  const newer = comment
    .replace(sha, b)
    .replace("00:00:00Z", "00:00:01Z")
    .replace("this title", "newer debug");
  const next = open();
  const chosen = next.load({ ...options, debugBody: () => newer });
  assert.equal(chosen.body, newer);
  assert.equal(options.context.previousClawSweeperReview.reviewedSha, b);
  chosen.stage(newer.replace("00:00:01Z", "00:00:02Z"), "");
  next.save();
  for (const debug of [
    comment,
    comment.replace("00:00:00Z", "unknown"),
    newer.replace(b, "c".repeat(40)).replace("00:00:01Z", "00:00:04Z"),
    "invalid",
  ]) {
    const state = open();
    const saved = state.load({ ...options, debugBody: () => debug });
    assert.equal(state.statuses.get(0), "loaded");
    assert.equal(parseReviewHistory(saved.body).cycles.at(-1)?.reviewedAt, "2026-01-01T00:00:02Z");
  }
});

test(
  "same-scope writers append to the locked ledger without reviving evicted cycles",
  privatePosixStore,
  (t) => {
    const { open } = fixture(t);
    const options = {
      item: { ...item, number: 0 },
      context: {},
      extract,
      range: { baseSha: "f".repeat(40), applies: (head: string) => head === sha },
    };
    const seed = open("--local-history");
    seed.load(options).stage(comment, "");
    seed.save();
    const writers = Array.from({ length: 9 }, () => open());
    const pending = writers.map((w) => w.load(options));
    for (const [i, w] of writers.entries()) {
      const second = [2, 1, 3, 4, 5, 6, 7, 8, 9][i];
      pending[i].stage(comment.replace("00:00:00Z", "00:00:0" + second + "Z"), "");
      w.save();
    }
    const after = open();
    const saved = after.load(options);
    const ledger = parseReviewHistory(saved.body);
    assert.equal(ledger.totalCompletedCycles, 10);
    assert.deepEqual(
      ledger.cycles.map((c) => c.reviewedAt.slice(-2)),
      ["2Z", "3Z", "4Z", "5Z", "6Z", "7Z", "8Z", "9Z"],
    );
    saved.stage(comment.replace("00:00:00Z", "00:00:09Z"), "");
    after.save();
    assert.equal(open().load(options).body, saved.body);
  },
);

test(
  "late ancestor saves retain descendant cycles without exposing them to older heads",
  privatePosixStore,
  (t) => {
    const { checkout, open, path } = fixture(t);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
    git("config", "user.name", "Range Tester");
    git("config", "user.email", "test@example.test");
    git("config", "commit.gpgsign", "false");
    const commit = (name: string) => {
      git("commit", "--allow-empty", "-qm", name);
      return git("rev-parse", "HEAD");
    };
    const baseSha = commit("base");
    const a = commit("ancestor");
    const b = commit("child");
    git("checkout", "--detach", "-q", a);
    const sibling = commit("sibling");
    const options = (head: string) => ({
      item: { ...item, number: 0 },
      context: {},
      extract,
      range: {
        baseSha,
        applies: (value: string) =>
          spawnSync("git", ["merge-base", "--is-ancestor", value, head], { cwd: checkout })
            .status === 0,
      },
    });
    const cycle = (head: string, n: number) =>
      comment
        .replace(sha, head)
        .replace("this title", "finding " + n)
        .replace("00:00:00Z", "00:00:0" + n + "Z");
    const seed = open("--local-history");
    seed.load(options(a)).stage(cycle(a, 0), "");
    seed.save();
    const initial = readFileSync(path);
    for (const [first, last] of [
      [b, a],
      [a, b],
      [b, b],
    ]) {
      writeFileSync(path, initial);
      const left = open(),
        right = open();
      const early = left.load(options(first)),
        late = right.load(options(last));
      early.stage(cycle(first, 1), "");
      left.save();
      late.stage(cycle(last, 2), "");
      right.save();
      const loaded = open().load(options(b));
      assert.deepEqual(
        parseReviewHistory(loaded.body).cycles.map((c) => c.sha),
        [a, first, last],
      );
      for (const head of [a, sibling]) {
        const visible = parseReviewHistory(open().load(options(head)).body);
        assert.deepEqual(
          visible.cycles.map((c) => c.sha),
          [a, first, last].filter((s) => s === a),
        );
      }
    }
  },
);

test("locked range updates never append a concurrently saved sibling", privatePosixStore, (t) => {
  const { open } = fixture(t);
  const range = (head: string) => ({
    item: { ...item, number: 0 },
    context: {},
    extract,
    range: { baseSha: "c".repeat(40), applies: (value: string) => value === head },
  });
  const left = open("--local-history");
  const right = open("--local-history");
  const sibling = "b".repeat(40);
  left.load(range(sha)).stage(comment, "");
  right.load(range(sibling)).stage(comment.replace(sha, sibling), "");
  left.save();
  right.save();
  const latest = parseReviewHistory(open().load(range(sibling)).body);
  assert.deepEqual(
    latest.cycles.map((c) => c.sha),
    [sibling],
  );
});

test(
  "an overlapping plain save does not erase a newer debug-only cycle",
  privatePosixStore,
  (t) => {
    const { open } = fixture(t);
    const options = { item, context: {}, extract };
    const cycle = (i: number) => comment.replace("00:00:00Z", "00:00:0" + i + "Z");
    const first = open("--local-history");
    first.load(options).stage(cycle(0), "");
    first.save();
    const plain = open();
    const debug = open();
    const record = debug.load({ ...options, debugBody: () => cycle(1) });
    assert.equal(record.body, cycle(1));
    plain.load(options).stage(cycle(2), "");
    plain.save();
    record.stage(cycle(3), "");
    debug.save();
    const ledger = parseReviewHistory(open().load(options).body);
    assert.deepEqual(
      ledger.cycles.map((c) => c.reviewedAt.slice(-2)),
      ["0Z", "1Z", "2Z", "3Z"],
    );
    assert.equal(ledger.totalCompletedCycles, 4);
  },
);

test(
  "debug follow-ups reunite split cycles and prefer details for the same completion",
  privatePosixStore,
  (t) => {
    const { open } = fixture(t);
    const options = { item, context: {}, extract };
    const cycle = (i: number) => comment.replace("00:00:00Z", "00:00:0" + i + "Z");
    const seed = open("--local-history");
    seed.load(options).stage(cycle(0), "");
    seed.save();
    const shared = open().load(options).body;
    const debug = cycle(1) + "\n" + shared;
    const plain = open();
    plain.load(options).stage(cycle(2), "");
    plain.save();
    const follow = open();
    const loaded = follow.load({ ...options, debugBody: () => debug });
    assert.equal(options.context.previousClawSweeperReview.reviewedAt, "2026-01-01T00:00:02Z");
    const times = (body: string) =>
      parseReviewHistory(body).cycles.map((c) => c.reviewedAt.slice(-2));
    assert.deepEqual(times(loaded.historyBody), ["0Z", "1Z", "2Z"]);
    assert.equal(options.context.previousClawSweeperReview.earlierReviewCycles.length, 2);
    const detailed = cycle(3) + "\n## Summary\n\nDebug detail only\n" + loaded.historyBody;
    loaded.stage(detailed, "");
    follow.save();
    const saved = open().load(options).body;
    assert.deepEqual(times(saved), ["0Z", "1Z", "2Z", "3Z"]);
    assert.doesNotMatch(saved, /Debug detail only/);
    open().load({ ...options, debugBody: () => detailed });
    assert.equal(options.context.previousClawSweeperReview.summary, "Debug detail only");
    assert.equal(options.context.previousClawSweeperReview.completedReviewCycles, 4);
    assert.equal(options.context.previousClawSweeperReview.coverage.history.retainedCycles, 3);
    const later = cycle(4) + "\n" + shared;
    const joined = open().load({ ...options, debugBody: () => later });
    assert.deepEqual(times(joined.historyBody), ["0Z", "1Z", "2Z", "3Z", "4Z"]);
    assert.equal(options.context.previousClawSweeperReview.earlierReviewCycles.length, 4);
  },
);

test("unidentified legacy issue history leaves the GitHub review in context", (t) => {
  const { open } = fixture(t);
  const github = extract(comment);
  const context = { previousClawSweeperReview: github };
  const issue = { ...item, kind: "issue" };
  const debugBody = () =>
    "Codex review: this still needs some work.\n\n<!-- clawsweeper-review-version item=17 sha=na v=1 -->";
  const state = open();
  assert.equal(state.load({ item: issue, context, extract, debugBody }).body, "");
  assert.equal(state.statuses.get(17), "invalid");
  assert.equal(context.previousClawSweeperReview, github);
  if (process.platform === "win32") return;
  const compact = open("--local-history");
  compact
    .load({ item: issue, context, extract, debugBody })
    .stage(debugBody(), "---\nmain_sha: " + sha + "\nreviewed_at: 2026-01-01T00:00:00Z\n---\n");
  compact.save();
  const next = open();
  next.load({ item: issue, context, extract, debugBody });
  assert.equal(next.statuses.get(17), "loaded");
  assert.equal(context.previousClawSweeperReview.reviewedSha, sha);
  assert.notEqual(context.previousClawSweeperReview, github);
});

test(
  "exact issue debug history carries merged cycles across a blocked compact save",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const issue = { ...item, kind: "issue" };
    const report = (n: number) =>
      withReviewRecord(
        reviewReportFrontMatter({
          type: "issue",
          number: String(issue.number),
          review_status: "complete",
          main_sha: sha,
          reviewed_at: "2026-01-01T00:00:0" + n + "Z",
        }),
        { decision: "keep_open", closeReason: "none", summary: "Issue detail " + n + "." },
      );
    const render = (n: number, previousReviewCommentBody = "") =>
      renderReviewCommentFromReport(report(n), "none", {
        destination: "local-history",
        previousReviewCommentBody,
      });
    const seed = open("--local-history");
    seed.load({ item: issue, context: {}, extract }).stage(render(1), report(1));
    seed.save();
    const compact = readFileSync(path, "utf8");
    const state = open();
    const loaded = state.load({ item: issue, context: {}, extract, debugBody: () => render(2) });
    const debug = render(3, loaded.historyBody);
    writeFileSync(path + ".lock", "held");
    loaded.stage(debug, report(3));
    state.save();
    assert.equal(readFileSync(path, "utf8"), compact);
    const context = {};
    open().load({ item: issue, context, extract, debugBody: () => debug });
    const prior = context.previousClawSweeperReview;
    assert.deepEqual(
      prior.earlierReviewCycles.map((c) => c.reviewedAt.slice(-2)),
      ["1Z", "2Z"],
    );
    assert.equal(prior.completedReviewCycles, 3);
    assert.equal(prior.reviewedSha, sha);
    assert.equal(prior.reviewedAt, "2026-01-01T00:00:03Z");
    assert.equal(prior.summary, "Issue detail 3.");
    assert.deepEqual(parseReviewHistory(render(3, debug)), parseReviewHistory(debug));
    assert.equal(
      renderReviewCommentFromReport(report(3), "none", { previousReviewCommentBody: debug }),
      renderReviewCommentFromReport(report(3), "none"),
    );
  },
);

test("distinct writers finishing in reverse order retain both reviews", privatePosixStore, (t) => {
  const { open } = fixture(t);
  const a = open("--local-history"),
    b = open("--local-history");
  const first = { item, context: {}, extract };
  const second = { ...first, item: { ...item, number: 18 } };
  a.load(first).stage(comment, "");
  b.load(second).stage(comment, "");
  b.save();
  a.save();
  const after = open();
  assert.ok(after.load(first).body);
  assert.ok(after.load(second).body);
});

test(
  "failed saves preserve another writer's lock and explain recovery without paths",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    const state = open("--local-history");
    state.load({ item, context: {}, extract }).stage(comment, "");
    writeFileSync(path + ".lock", "private contents");
    const errors = t.mock.method(console, "error", () => {});
    state.save();
    assert.equal(readFileSync(path + ".lock", "utf8"), "private contents");
    assert.equal(existsSync(path), false);
    const diagnostic = errors.mock.calls.flatMap((call) => call.arguments).join(" ");
    assert.match(diagnostic, /review result is available.*locked.*writable private checkout/);
    assert.ok(!diagnostic.includes(path) && !diagnostic.includes("private contents"));
  },
);

test("managed exact review checks the invocation worktree, not the temporary PR checkout", (t) => {
  const invocation = fixture(t);
  const target = fixture(t);
  t.mock.method(process, "cwd", () => invocation.checkout);
  const repo = "openclaw/clawsweeper";
  const prepare = (...flags: string[]) => {
    const prepared = prepareReviewCommand(
      parseArgs(["--local-only", "--item-number", "17", "--verbose", ...flags]),
      {
        DEFAULT_PLAN_BATCH_SIZE: 3,
        repoFromArgs: () => repositoryProfileFor(repo),
        targetRepo: () => repo,
        localExactReviewItem: () => true,
        defaultReviewArtifactDir: () => target.checkout,
        defaultItemsDir: () => target.checkout,
        resolveReviewCheckout: () => ({ mode: "managed", openclawDir: target.checkout }),
        ensureDir: () => {},
        suppliedReviewStartLeaseFromArgs: () => null,
        reviewCodexForcedLoginMethod: () => "chatgpt",
        gitInfo: () => ({ mainSha: sha, latestRelease: null }),
        reviewPolicyHash: () => "fixture-policy",
      } as unknown as Parameters<typeof prepareReviewCommand>[1],
    );
    t.after(() => prepared.cleanupReviewOutput());
    return prepared.localHistory!;
  };
  const options = { item: { ...item, repo }, context: {}, extract };
  if (process.platform !== "win32") {
    const first = prepare("--local-history");
    first.load(options).stage(comment, "");
    first.save();
    assert.ok(existsSync(invocation.path));
    assert.ok(prepare().load(options).body.includes(sha));
  } else writeFileSync(invocation.path, "prior compact history");
  t.mock.method(os, "platform", () => "win32");
  const unavailable = prepare();
  assert.equal(unavailable.load({ ...options, context: {} }).stage, undefined);
  assert.equal(unavailable.statuses.get(item.number), "unavailable");
  assert.equal(existsSync(target.path), false);
});

test(
  "invalid compact history explains recovery without exposing the file or replacing it",
  privatePosixStore,
  (t) => {
    const { open, path } = fixture(t);
    writeFileSync(path, "sensitive contents", { mode: 0o600 });
    const errors = t.mock.method(console, "error", () => {});
    const state = open("--local-history");
    assert.equal(state.load({ item, context: {}, extract }).stage, undefined);
    state.save();
    const output = errors.mock.calls.flatMap((call) => call.arguments).join(" ");
    assert.match(output, /back up.*--local-history/i);
    assert.ok(!output.includes(path) && !output.includes("sensitive contents"));
    assert.equal(readFileSync(path, "utf8"), "sensitive contents");
  },
);

test("Windows declines compact history for new and previously enabled worktrees", (t) => {
  const { open, path } = fixture(t);
  t.mock.method(os, "platform", () => "win32");
  const errors = t.mock.method(console, "error", () => {});
  const fresh = open();
  fresh.load({ item, context: {}, extract });
  assert.equal(fresh.statuses.get(item.number), "not_enabled");
  assert.doesNotMatch(
    errors.mock.calls.flatMap((call) => call.arguments).join(" "),
    /--local-history/,
  );
  for (const existing of [false, true]) {
    if (existing) writeFileSync(path, "private title");
    const state = existing ? open() : open("--local-history");
    const entry = state.load({ item, context: {}, extract });
    assert.equal(entry.stage, undefined);
    assert.equal(entry.body, "");
    assert.equal(state.statuses.get(item.number), "unavailable");
    state.save();
    if (existing) assert.equal(readFileSync(path, "utf8"), "private title");
    else assert.equal(existsSync(path), false);
  }
  const disabled = open("--output-retention", "none", "--local-history");
  const entry = disabled.load({
    item,
    context: {},
    extract,
    debugBody: () => assert.fail("disabled history read"),
  });
  assert.equal(entry.stage, undefined);
  assert.equal(disabled.statuses.get(item.number), "disabled");
  const output = errors.mock.calls.flatMap((call) => call.arguments).join(" ");
  assert.match(output, /Windows.*owner-only/);
  assert.ok(!output.includes(path) && !output.includes("private title"));
});

test(
  "exact history is isolated by repository, item and kind and uses a bounded private ledger",
  privatePosixStore,
  (t) => {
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
  },
);

test(
  "range history checks ancestry and ignores invalid or oversized state without replacing it",
  privatePosixStore,
  (t) => {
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
  },
);
