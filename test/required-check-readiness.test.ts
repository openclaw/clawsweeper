import { clearResolvedCheckHolds } from "../dist/required-check-readiness.js";
import { reviewCommentBodyDigest } from "../dist/clawsweeper-source-revision.js";
import { frontMatterValue } from "../dist/report-front-matter.js";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createApplyReviewGuards } from "../dist/clawsweeper-apply-review-guards.js";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { renderReviewStartStatusComment } from "../dist/clawsweeper.js";
import { replaceFrontMatterValue } from "../dist/report-front-matter.js";
import {
  beforeMergeItemNeedsAuthor,
  pullRequestReviewReadinessFromReport,
} from "../dist/clawsweeper-report-comment-helpers.js";
import { readReviewRecord } from "../dist/review-record.js";
import {
  emptyReviewedPrActivityCursor,
  item,
  promotionGhMock,
  pullRequestProofReport,
  readText,
  reportWithSyncedReviewComment,
  runApplyDecisionsForTest,
  withApplyTestWorkspace,
  withMockGh,
} from "./helpers.ts";

const subject = item({ kind: "pull_request" });
const head = "a".repeat(40);
const failed = {
  id: "check-run:1",
  key: "build",
  name: "build",
  url: null,
  failed: true,
  version: "1",
};
const passed = { ...failed, failed: false, version: "2" };
const pending = { ...passed, pending: true };
const drift = "required checks changed since review";
const unavailable = "required checks unavailable";
const ready = readReviewRecord(
  pullRequestProofReport({
    author: "contributor",
    association: "CONTRIBUTOR",
    status: "sufficient",
    decision: { nextStep: { kind: "none", text: "" }, localCheckoutAccess: "verified" },
  }),
).decision;

function checks(attempts = [failed], complete = true) {
  return { headSha: head, requiredChecks: { attempts, complete } };
}
function report(pullChecks, decision = {}) {
  return markdownFor({
    item: subject,
    context: {
      issue: {},
      comments: [],
      timeline: [],
      pullRequest: { head: { sha: head } },
      pullChecks,
      pullReviewActivityCursor: emptyReviewedPrActivityCursor,
    },
    decision: { ...ready, ...decision },
    git: { mainSha: head, latestRelease: null },
    action: { actionTaken: "kept_open", closeComment: "" },
    reviewMode: "propose",
    snapshotHash: "fixture",
    contentDigest: "fixture",
    reviewPolicy: "fixture",
    runtime: { model: "fixture", reasoningEffort: "none" },
    reviewLeaseOwner: "fixture",
    reviewLeaseCommentId: 1,
  });
}
const pass = (markdown) =>
  renderReviewCommentFromReport(markdown, "none").includes("clawsweeper-verdict:pass");

function staleReason(markdown, pullChecks) {
  const guards = createApplyReviewGuards(
    { staleReviewCommentSyncReason: () => null, staleCanonicalPullRequestNumber: () => null },
    {
      item: subject,
      getState: () => ({ markdown }),
      currentItemContext: () => ({ pullChecks }),
      currentPullChecks: () => pullChecks,
    },
  );
  return guards.readinessWriteBlockReason(markdown);
}

test("a new pass needs a complete required read, even without a saved receipt", () => {
  for (const [snapshot, reason] of [
    [{ headSha: head, requiredChecks: { complete: true } }, unavailable],
    [checks([], false), unavailable],
    [checks([pending], false), unavailable],
    [checks([pending]), unavailable],
    [checks(), drift],
    [checks([failed], false), drift],
    [{ ...checks(), headSha: "b".repeat(40) }, unavailable],
  ]) {
    assert.equal(pass(report(snapshot)), false);
    assert.equal(staleReason(report(checks([])), snapshot), reason);
    assert.equal(staleReason(report(checks([passed])), snapshot), reason);
  }
  const retained = checks([{ ...failed, newerAttemptObserved: true }], false);
  assert.equal(staleReason(report(checks([passed])), retained), unavailable);
  assert.match(
    renderReviewCommentFromReport(report(retained), "none"),
    /build has no verified result/,
  );
  assert.equal(pass(report(checks([]))), true);
  const waiting = report(checks([pending]));
  assert.equal(pass(waiting), false);
  assert.match(
    renderReviewCommentFromReport(waiting, "none"),
    /Codex review: passed\.\n\n\*\*CI at review:\*\* Waiting for required checks/,
  );
  assert.equal(pullRequestReviewReadinessFromReport(waiting).state, "blocked");
  const optionalGap = { ...checks([passed]), complete: false, checkRunsTruncated: true };
  assert.equal(pass(report(optionalGap)), true);
  assert.equal(staleReason(report(checks([])), optionalGap), null);
});

test("large check receipts leave coverage fields in the scalar prefix", () => {
  const text = report(
    checks(
      Array.from({ length: 100 }, (_, i) => ({ ...failed, key: String(i), name: "x".repeat(100) })),
    ),
  );
  assert.match(text.slice(0, 4096), /\nreview_status: complete\n/);
  assert.ok(
    text.indexOf("reviewed_required_checks:") > text.indexOf("local_checkout_access_source:"),
  );
});

test("a failed check holds readiness without assigning a patch defect", () => {
  const markdown = report(checks(), { summary: "The same failure occurs on the base." });
  const { items, state } = pullRequestReviewReadinessFromReport(markdown);
  assert.equal(state, "blocked");
  assert.equal(items.some(beforeMergeItemNeedsAuthor), false);
  assert.equal(
    prStatusLabelKindFromReport(markdown, { comments: [], timeline: [] }, []),
    "waiting_on_maintainer",
  );
  assert.deepEqual(readReviewRecord(markdown).decision.risks, []);
  for (const snapshot of [
    checks([]),
    checks([pending]),
    checks([passed], false),
    checks([{ ...passed, name: "different" }]),
  ])
    assert.equal(clearResolvedCheckHolds(markdown, snapshot, head), markdown);
  assert.equal(clearResolvedCheckHolds(markdown, checks([passed]), "b".repeat(40)), markdown);
  const recovered = clearResolvedCheckHolds(markdown, checks([passed]), head);
  assert.equal(pass(recovered), true);
  assert.deepEqual(readReviewRecord(recovered).decision, readReviewRecord(markdown).decision);
  const comment = renderReviewCommentFromReport(markdown, "none");
  assert.match(
    comment,
    /^Codex review: passed\.\n\n\*\*CI at review:\*\* A required check did not pass\./,
  );
  assert.match(comment, /Blocked before merge/);
  assert.doesNotMatch(comment, /clawsweeper-verdict:pass/);
  const defect = report(checks(), { overallCorrectness: "patch is incorrect" });
  assert.match(
    renderReviewCommentFromReport(defect, "none"),
    /^Codex review: needs changes before merge\./,
  );
  assert.equal(pullRequestReviewReadinessFromReport(defect).state, "needs-changes");
  assert.doesNotMatch(
    renderReviewCommentFromReport(markdown, "none"),
    /Resolve the failed required check/,
  );
});

test("CI drift does not displace an independently blocked review", () => {
  const markdown = report(checks([pending]), {
    risks: ["Repair the independently observed data loss."],
  });
  assert.equal(staleReason(markdown, checks()), null);
  assert.equal(staleReason(markdown, checks([], false)), null);
});

// This function runs inside the fixture's gh subprocess. All writes go to the test workspace.
function checkApi({ phase, number, summary, boundary, writes, head, labels, comments, posted }) {
  const fs = require("node:fs");
  const missingRevision = phase === "base-read" || phase === "head-read";
  const vanished = phase === "vanished" || phase === "ordinary";
  const retarget = ["retarget", "rewrite-base", "hydrated", "initial-gap"].includes(phase);
  const args = process.argv.slice(2);
  const route = args[1] ?? "";
  const method = args[args.indexOf("--method") + 1];
  if (phase === "optional" && args.includes("create") && args.includes("proof: sufficient")) {
    fs.writeFileSync(boundary, "skipped");
    process.exit(1);
  }
  if (posted && method === "POST" && route.endsWith("/comments"))
    fs.writeFileSync(boundary, "publishing");
  function reply(value) {
    console.log(JSON.stringify(value));
    process.exit(0);
  }
  if (route === "graphql" && args.some((arg) => arg.includes("statusCheckRollup"))) {
    if (phase === "hydrated") fs.writeFileSync(boundary, "base moved");
    if (phase === "refresh" || (phase === "initial-gap" && !fs.existsSync(boundary)))
      reply({ errors: [{ message: "required results unavailable" }] });
    let failure =
      phase === "early" ||
      (!vanished && !retarget && phase !== "optional" && fs.existsSync(boundary));
    // upsertReviewComment stages its payload before the final mutation guard.
    if (
      (phase === "recovery" ||
        phase === "labels" ||
        phase === "partial" ||
        phase === "rewrite" ||
        phase === "manual") &&
      !failure &&
      fs.existsSync(".artifacts")
    ) {
      failure = fs.readdirSync(".artifacts").some((name) => {
        if (!name.startsWith(`comment-${number}-`) || !name.endsWith(".json")) return false;
        const body = fs.readFileSync(".artifacts/" + name, "utf8");
        return body.includes(summary) && body.includes("Codex review: passed.");
      });
      if (phase === "recovery" && failure) fs.writeFileSync(boundary, "staged pass");
    }
    if ((phase === "partial" || phase === "cleanup-unavailable") && failure)
      reply({ errors: [{ message: "rollup unavailable" }] });
    // Drop a field from the revision read immediately after the final check rollup.
    if (missingRevision && failure) fs.writeFileSync(boundary, "rollup read");
    const nodes =
      phase === "stale"
        ? []
        : [
            {
              id: "build",
              context: "build",
              state: failure ? "FAILURE" : "SUCCESS",
              isRequired: true,
            },
          ];
    const unverified = phase === "merge-unavailable" && fs.existsSync(boundary);
    const pullRequest = {
      headRefOid: head,
      baseRefName: phase === "branch" ? "release" : "main",
      baseRefOid: unverified || (retarget && fs.existsSync(boundary)) ? "new-base" : "base-sha",
      potentialMergeCommit: unverified ? {} : null,
    };
    const contexts = { nodes, pageInfo: { hasNextPage: false } };
    const object = { oid: head, statusCheckRollup: { contexts } };
    const ref = { branchProtectionRule: null };
    reply({ data: { repository: { pullRequest, object, ref } } });
  }
  if (retarget && fs.existsSync(boundary) && route.endsWith("/pulls/" + number)) {
    reply({
      state: "open",
      body: "Stale PR body.",
      head: { sha: head },
      base: { ref: "main", sha: "new-base" },
    });
  }
  if (route.includes("/rules/branches/")) reply([]);
  if (route.includes("/commits/")) reply({ total_count: 0, statuses: [], check_runs: [] });
  if (route.endsWith("/labels?per_page=100")) {
    if (
      missingRevision ||
      vanished ||
      retarget ||
      ["labels", "confirmed", "missing"].includes(phase)
    )
      fs.writeFileSync(boundary, "preparing publication");
    const current = labels.map((name) => ({ name }));
    reply(args.includes("--slurp") ? [current] : current);
  }
  if (
    (phase === "missing" || vanished) &&
    fs.existsSync(boundary) &&
    new RegExp("/issues/" + number + "/comments(?:\\?|$)").test(route) &&
    !args.includes("--method")
  ) {
    reply(args.includes("--slurp") ? [comments.slice(0, 1)] : comments.slice(0, 1));
  }
  if (
    missingRevision &&
    route.endsWith("/pulls/" + number) &&
    fs.existsSync(boundary) &&
    fs.readFileSync(boundary, "utf8") === "rollup read"
  ) {
    fs.writeFileSync(boundary, "revision unavailable");
    reply({
      state: "open",
      body: "Stale PR body.",
      head: phase === "head-read" ? {} : { sha: head },
      base: phase === "base-read" ? { ref: "main" } : { ref: "main", sha: "base-sha" },
    });
  }
  if (["stale", "refresh", "rewrite", "manual", "optional", "rerun"].includes(phase)) return;
  const mutation =
    args.includes("--method") || ["edit", "close", "create", "delete", "comment"].includes(args[1]);
  const leaseCleanup = method === "DELETE" && route.endsWith("/issues/comments/1");
  if (!posted && phase !== "hydrated" && mutation && !leaseCleanup) {
    fs.appendFileSync(writes, JSON.stringify(args) + "\n");
    throw new Error("Unexpected publication write");
  }
}

for (const phase of [
  "early",
  "labels",
  "partial",
  "recovery",
  "cleanup",
  "cleanup-unavailable",
  "rerun",
  "conflict",
  "refresh",
  "rewrite",
  "rewrite-base",
  "manual",
  "optional",
  "confirmed",
  "missing",
  "retarget",
  "hydrated",
  "branch",
  "initial-gap",
  "vanished",
  "ordinary",
  "metadata",
  "base-read",
  "head-read",
  "already-ready",
  "recovery-only",
  "merge-unavailable",
]) {
  test(`required CI changes during ${phase} publication`, () => {
    withApplyTestWorkspace(join(tmpdir(), "required-sync-"), (w) => {
      const rewrite = phase === "rewrite" || phase === "rewrite-base";
      const refresh = phase === "refresh" || rewrite;
      const vanished = phase === "vanished" || phase === "ordinary";
      const restConflict = ["conflict", "already-ready", "recovery-only"].includes(phase);
      const conflict = restConflict || phase === "merge-unavailable";
      const missingRevision = phase === "base-read" || phase === "head-read";
      const cleanup = phase.startsWith("cleanup");
      const recovery = "clawsweeper-recovery-stuck";
      const labels =
        cleanup || phase === "conflict"
          ? ["status: 📣 needs proof", recovery]
          : refresh || phase === "already-ready" || phase === "recovery-only"
            ? ["status: 👀 ready for maintainer look"]
            : phase === "recovery"
              ? [recovery]
              : [];
      if (phase === "recovery-only")
        labels.push("proof: sufficient", "rating: 🦞 diamond lobster", recovery);
      const summary = `Required result for ${basename(w.root)}`;
      const markdown = report(checks([phase === "rerun" ? pending : passed]), {
        changeSummary: summary,
      });
      let stored = replaceFrontMatterValue(markdown, "labels", JSON.stringify(labels));
      const comment = (id, body) => ({
        id,
        body,
        user: { login: "clawsweeper[bot]", type: "Bot" },
        created_at: subject.updatedAt,
        updated_at: subject.updatedAt,
      });
      const comments = [];
      if (phase !== "early") {
        const lease = renderReviewStartStatusComment({
          number: subject.number,
          title: subject.title,
          kind: "pull_request",
          headSha: head,
          leaseOwner: "fixture",
          startedAt: new Date(Date.now() - 10000).toISOString(),
          leaseExpiresAt: new Date(Date.now() + 300000).toISOString(),
        });
        comments.push(comment(1, lease));
      }
      if (
        refresh ||
        missingRevision ||
        vanished ||
        ["confirmed", "missing", "retarget", "initial-gap", "metadata"].includes(phase)
      ) {
        const synced = reportWithSyncedReviewComment(stored, subject.number);
        if (!refresh && !vanished && phase !== "metadata") stored = synced.report;
        if (phase === "metadata") {
          const prior = synced.comment.replace(/updated_at=\S+/, "updated_at=2026-01-02T00:00:00Z");
          assert.notEqual(prior, synced.comment);
          synced.comment = prior;
        }
        comments.push(
          comment(
            9000 + subject.number,
            rewrite
              ? "Different text\n" + synced.comment
              : refresh
                ? synced.comment.replace(/<!-- clawsweeper-verdict:pass [^>]*-->/, "")
                : synced.comment,
          ),
        );
      }
      writeFileSync(join(w.itemsDir, subject.number + ".md"), stored);
      const inputs = {
        phase,
        posted: cleanup || conflict,
        summary,
        head,
        labels,
        number: subject.number,
        comments,
        boundary: join(w.root, "boundary"),
        writes: join(w.root, "writes"),
      };
      const gh =
        `(${checkApi.toString()})(${JSON.stringify(inputs)});\n` +
        promotionGhMock({
          number: subject.number,
          title: subject.title,
          headSha: head,
          itemUpdatedAt: subject.updatedAt,
          commandLogPath: join(w.root, "calls"),
          pullAfterCommentWrite: restConflict ? { base: { ref: "main", sha: "new-base" } } : {},
          labels,
          comment: "",
          comments,
        });
      withMockGh(w.root, gh, () =>
        runApplyDecisionsForTest({
          ...w,
          targetRepo: subject.repo,
          extraArgs: [
            "--skip-dashboard",
            "--sync-comments-only",
            "--item-number",
            String(subject.number),
            "--comment-sync-min-age-days",
            "0",
            ...(phase === "manual" ? ["--suppress-automation-markers"] : []),
            ...(refresh || phase === "ordinary"
              ? []
              : ["--event-apply-proof", "--exact-event-publication"]),
            ...(phase === "early" ? ["--dry-run"] : []),
          ],
        }),
      );
      const [result] = JSON.parse(readText(w.reportPath));
      if (phase === "rerun") {
        const body = JSON.parse(
          readText(join(w.root, "comment-state-" + subject.number + ".json")),
        ).body;
        assert.match(body, /clawsweeper-verdict:pass/);
        assert.match(readText(join(w.root, "calls")), /--add-label.*ready for maintainer look/);
        return;
      }
      if (phase === "optional" || cleanup) {
        const body = JSON.parse(
          readText(join(w.root, "comment-state-" + subject.number + ".json")),
        ).body;
        assert.match(body, /Planned label changes:/);
        assert.equal(
          frontMatterValue(
            readText(join(w.itemsDir, subject.number + ".md")),
            "review_comment_sha256",
          ),
          reviewCommentBodyDigest(body),
        );
        if (phase === "optional") {
          assert.equal(readText(inputs.boundary), "skipped");
          return;
        }
      }
      if (refresh || phase === "manual") {
        const path = join(w.root, "comment-state-" + subject.number + ".json");
        assert.equal(
          existsSync(path),
          false,
          JSON.stringify({
            result,
            passWritten:
              existsSync(path) && JSON.parse(readText(path)).body.includes("Codex review: passed."),
          }),
        );
        if (phase === "rewrite-base") {
          assert.doesNotMatch(readText(join(w.root, "calls")), /--(?:add|remove)-label/);
          assert.equal(result.reason, "PR base or evaluated revision changed since review");
        } else {
          assert.equal(result.reason, phase === "refresh" ? unavailable : drift);
        }
        return;
      }
      assert.equal(existsSync(inputs.writes), false);
      if (phase === "partial") {
        assert.equal(result.action, "kept_open");
        assert.equal(result.reason, unavailable);
        assert.notEqual(result.sourceDriftVerified, true);
        return;
      }
      if (phase === "confirmed") {
        assert.equal(result.reason, "confirmed published review");
        assert.equal(result.durableReviewSynced, true);
        return;
      }
      if (phase === "missing") assert.notEqual(result.durableReviewSynced, true);
      if (phase === "recovery") assert.equal(readText(inputs.boundary), "staged pass");
      const edits = readText(join(w.root, "calls"))
        .split("\n")
        .filter((line) => line.includes("--add-label") || line.includes("--remove-label"));
      if (phase === "metadata") {
        assert.equal(result.durableReviewSynced, true);
        assert.match(edits.join("\n"), /--add-label.*ready for maintainer look/);
        const saved = readText(join(w.itemsDir, subject.number + ".md"));
        assert.equal(
          frontMatterValue(saved, "review_comment_sha256"),
          reviewCommentBodyDigest(comments[1].body),
        );
        return;
      }
      if (
        conflict ||
        missingRevision ||
        vanished ||
        ["retarget", "hydrated", "initial-gap", "branch"].includes(phase)
      ) {
        assert.deepEqual(edits, []);
        const written = join(w.root, "comment-state-" + subject.number + ".json");
        assert.equal(existsSync(written), conflict);
        assert.notEqual(result.durableReviewSynced, true);
        if (missingRevision || vanished) {
          assert.equal(result.action, "kept_open");
          assert.notEqual(result.sourceDriftVerified, true);
          if (phase === "base-read") assert.equal(result.reason, "PR revision unavailable");
          if (phase === "head-read") assert.match(result.reason, /live PR head SHA unavailable/);
        } else {
          assert.equal(result.sourceDriftVerified, true);
          assert.equal(result.reason, "PR base or evaluated revision changed since review");
        }
        return;
      }
      if (cleanup) {
        const savedLabels = JSON.parse(
          frontMatterValue(readText(join(w.itemsDir, subject.number + ".md")), "labels"),
        );
        assert.ok(savedLabels.includes("proof: sufficient"), JSON.stringify(savedLabels));
        assert.ok(!savedLabels.includes("status: 📣 needs proof"), JSON.stringify(savedLabels));
        assert.ok(!savedLabels.includes("status: 👀 ready for maintainer look"));
        assert.ok(!savedLabels.includes(recovery));
        assert.equal(existsSync(inputs.boundary), true);
        assert.equal(edits.length, 1);
        assert.match(edits[0], /--remove-label.*clawsweeper-recovery-stuck/);
        assert.match(edits.join("\n"), /--remove-label.*needs proof/);
        assert.match(edits.join("\n"), /--add-label.*proof: sufficient/);
        assert.doesNotMatch(edits.join("\n"), /ready for maintainer look/);
        assert.equal(result.durableReviewSynced, true, JSON.stringify(result));
        assert.match(result.reason, /withheld ready label/);
        assert.match(result.reason, /cleared resolved review recovery label/);
        return;
      }
      assert.equal(result.action, "skipped_changed_since_review", JSON.stringify(result));
      assert.equal(result.reason, drift);
      assert.equal(result.sourceDriftVerified, true);
    });
  });
}

test("ordinary sync clears a passing review and ready label after a push", () => {
  withApplyTestWorkspace(join(tmpdir(), "stale-pass-"), (w) => {
    const { number, title } = subject;
    const live = "b".repeat(40);
    const label = "status: 👀 ready for maintainer look";
    const synced = reportWithSyncedReviewComment(report(checks([])), number);
    assert.match(synced.comment, /clawsweeper-verdict:pass/);
    writeFileSync(join(w.itemsDir, number + ".md"), synced.report);
    const calls = join(w.root, "calls");
    const inputs = {
      phase: "stale",
      head: live,
      labels: [label],
      boundary: join(w.root, "unused"),
    };
    const gh =
      `(${checkApi.toString()})(${JSON.stringify(inputs)});\n` +
      promotionGhMock({
        number,
        title,
        labels: [label],
        headSha: live,
        comment: synced.comment,
        commandLogPath: calls,
      });
    withMockGh(w.root, gh, () =>
      runApplyDecisionsForTest({
        ...w,
        targetRepo: subject.repo,
        extraArgs: [
          "--skip-dashboard",
          "--sync-comments-only",
          "--item-number",
          String(number),
          "--comment-sync-min-age-days",
          "0",
        ],
      }),
    );
    const path = join(w.root, "comment-state-" + number + ".json");
    const body = existsSync(path) ? JSON.parse(readText(path)).body : synced.comment;
    assert.ok(body.includes(`reviewed_sha=${head} current_sha=${live}`), readText(w.reportPath));
    assert.doesNotMatch(body, /clawsweeper-verdict:pass/);
    assert.match(readText(calls), /--remove-label.*ready for maintainer look/);
  });
});
