import assert from "node:assert/strict";
import test from "node:test";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import {
  beforeMergeItemNeedsAuthor,
  pullRequestReviewReadinessFromReport,
} from "../dist/clawsweeper-report-comment-helpers.js";
import { readReviewRecord } from "../dist/review-record.js";
import { emptyReviewedPrActivityCursor, item, pullRequestProofReport } from "./helpers.ts";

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
