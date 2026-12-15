import { reviewCommentBodyDigest } from "../dist/clawsweeper-source-revision.js";
import { frontMatterValue, replaceFrontMatterValue } from "../dist/report-front-matter.js";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { renderReviewStartStatusComment } from "../dist/clawsweeper.js";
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

test("a new pass needs a complete required read, even without a saved receipt", () => {
  for (const snapshot of [
    { headSha: head, requiredChecks: { complete: true } },
    checks([], false),
    checks([pending], false),
    checks(),
    { ...checks(), headSha: "b".repeat(40) },
  ]) {
    assert.equal(pass(report(snapshot)), false);
  }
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

for (const scenario of [
  "failure before manual publication",
  "unavailable checks before publication",
  "failure after comment",
  "base change after comment",
  "vanished live comment",
  "successful rerun",
  "failed rerun",
]) {
  test(`required CI: ${scenario}`, () => {
    withApplyTestWorkspace(join(tmpdir(), "required-sync-"), (w) => {
      const { number, title, updatedAt } = subject;
      const calls = join(w.root, "calls");
      const path = join(w.itemsDir, number + ".md");
      const sent = join(w.root, `comment-state-${number}.json`);
      const removed = join(w.root, "removed");
      const labels = scenario.endsWith("after comment")
        ? ["status: 📣 needs proof", "clawsweeper-recovery-stuck"]
        : scenario === "failed rerun"
          ? ["status: 👀 ready for maintainer look"]
          : [];
      const review = report(
        scenario === "successful rerun" ? checks([pending], false) : checks([passed]),
      );
      writeFileSync(path, replaceFrontMatterValue(review, "labels", JSON.stringify(labels)));
      const comment = (id, body) => ({
        id,
        body,
        user: { login: "clawsweeper[bot]", type: "Bot" },
        created_at: updatedAt,
        updated_at: updatedAt,
      });
      const lease = comment(
        1,
        renderReviewStartStatusComment({
          number,
          title,
          kind: "pull_request",
          headSha: head,
          leaseOwner: "fixture",
          startedAt: new Date(Date.now() - 10000).toISOString(),
          leaseExpiresAt: new Date(Date.now() + 300000).toISOString(),
        }),
      );
      const comments = [lease];
      if (scenario === "vanished live comment" || scenario === "failed rerun")
        comments.push(
          comment(9000 + number, reportWithSyncedReviewComment(review, number).comment),
        );

      // Change the live evidence at an observable publication boundary, independent of read counts.
      const gh =
        `{
        const fs = require("node:fs");
        const args = process.argv.slice(2), route = args[1] || "";
        const scenario = ${JSON.stringify(scenario)};
        const sent = fs.existsSync(${JSON.stringify(sent)});
        const reply = value => {console.log(JSON.stringify(value)); process.exit(0)};
        if (route.includes("/rules/branches/")) reply([]);
        if (route.includes("/commits/")) reply({total_count:0,statuses:[],check_runs:[]});
        if (route.endsWith("/labels?per_page=100")) {
          if (scenario === "vanished live comment") fs.writeFileSync(${JSON.stringify(removed)},"");
          reply([${JSON.stringify(labels.map((name) => ({ name })))}]);
        }
        if (route.includes("/issues/${number}/comments") && fs.existsSync(${JSON.stringify(removed)}))
          reply(args.includes("--slurp") ? [[${JSON.stringify(lease)}]] : [${JSON.stringify(lease)}]);
        if (route === "graphql" && args.some(a => a.includes("statusCheckRollup"))) {
          if (scenario === "unavailable checks before publication") reply({errors:[{message:"unavailable"}]});
          const failed = scenario === "failed rerun" || scenario === "failure before manual publication" || (sent && scenario === "failure after comment");
          const nodes = [{id:"build",context:"build",isRequired:true,state:failed?"FAILURE":"SUCCESS"}];
          const object = {oid:"${head}",statusCheckRollup:{contexts:{nodes,pageInfo:{hasNextPage:false}}}};
          const pullRequest = {headRefOid:object.oid,baseRefName:"main",baseRefOid:"base-sha",potentialMergeCommit:null};
          reply({data:{repository:{pullRequest,object,ref:{branchProtectionRule:null}}}});
        }
      }\n` +
        promotionGhMock({
          number,
          title,
          headSha: head,
          itemUpdatedAt: updatedAt,
          labels,
          comments,
          comment: "",
          commandLogPath: calls,
          pullAfterCommentWrite:
            scenario === "base change after comment"
              ? { base: { ref: "main", sha: "new-base" } }
              : {},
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
            "--event-apply-proof",
            "--exact-event-publication",
            ...(scenario === "failure before manual publication"
              ? ["--suppress-automation-markers"]
              : []),
          ],
        }),
      );
      const [result] = JSON.parse(readText(w.reportPath));
      const edits = readText(calls)
        .split("\n")
        .filter((line) => line.includes("--add-label") || line.includes("--remove-label"));
      if (scenario === "successful rerun") {
        assert.match(edits.join("\n"), /--add-label.*ready for maintainer look/);
        assert.match(JSON.parse(readText(sent)).body, /clawsweeper-verdict:pass/);
      } else if (scenario === "failed rerun") {
        assert.match(edits.join("\n"), /--remove-label.*ready for maintainer look/);
        const body = JSON.parse(readText(sent)).body;
        assert.match(body, /Codex review: passed\./);
        assert.match(body, /Blocked before merge/);
        assert.doesNotMatch(body, /clawsweeper-verdict:pass/);
      } else if (scenario === "failure after comment") {
        assert.doesNotMatch(edits.join("\n"), /ready for maintainer look/);
        assert.equal(edits.length, 1);
        assert.match(edits[0], /--add-label.*proof: sufficient/);
        assert.match(edits[0], /--remove-label.*needs proof/);
        const body = JSON.parse(readText(sent)).body;
        assert.match(body, /Planned label changes:/);
        assert.equal(
          frontMatterValue(readText(path), "review_comment_sha256"),
          reviewCommentBodyDigest(body),
        );
      } else {
        assert.deepEqual(edits, []);
        assert.equal(existsSync(sent), scenario === "base change after comment");
        assert.notEqual(result.durableReviewSynced, true);
        if (scenario === "vanished live comment") assert.ok(existsSync(removed));
        if (scenario === "failure before manual publication")
          assert.equal(result.reason, "required checks changed since review");
        if (scenario === "base change after comment")
          assert.equal(result.reason, "PR base or evaluated revision changed since review");
        if (scenario === "unavailable checks before publication") {
          assert.equal(result.reason, "required checks unavailable");
          assert.notEqual(result.sourceDriftVerified, true);
        }
      }
    });
  });
}
