import assert from "node:assert/strict";
import test from "node:test";

import { emitReviewOutput } from "../dist/review-output-policy.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { syncApplyPullRequestLabels } from "../dist/clawsweeper-apply-pull-request-labels.js";
import { createLabelMutationOperations } from "../dist/clawsweeper-label-mutations.js";
import { createLabelSyncOperations } from "../dist/clawsweeper-label-operations.js";
import { readReviewRecord, ReviewRecordFormatError } from "../dist/review-record.js";
import * as facts from "../dist/clawsweeper-promotion-facts.js";
import { reviewSectionValue } from "../dist/clawsweeper-record-metadata.js";
import { reportRealBehaviorProofPolicy } from "../dist/clawsweeper-proof-policy.js";
import { pullRequestReviewReadinessFromReport } from "../dist/clawsweeper-report-comment-helpers.js";
import { ratingLabelForTier } from "../dist/clawsweeper-rating.js";
import { authorPrBudgetSignalBlockReason } from "../dist/clawsweeper-apply-guard-activity.js";
import { createPullRequestClosePromotion } from "../dist/clawsweeper-close-promotion.js";
import { createApplyGuards } from "../dist/clawsweeper-apply-guards.js";
import { ghJson } from "../dist/clawsweeper-github-execution.js";
import { ghPaged } from "../dist/clawsweeper-github-context.js";
import { targetRepo } from "../dist/repository-profiles.js";
import * as coverage from "../dist/clawsweeper-coverage-proof.js";
import { createApplyCandidateGuards } from "../dist/clawsweeper-apply-candidate-guards.js";
import { replaceFrontMatterValue } from "../dist/report-front-matter.js";
import {
  AUTHORITY_CHAIN_PROOF_MARKER,
  FEATURE_SHOWCASE_LABEL,
  MERGE_RISK_LABELS,
  PROOF_OVERRIDE_LABEL,
  PROOF_SUFFICIENT_LABEL,
} from "../dist/clawsweeper-policy.js";
import {
  canonicalPullRequestClusterForTest,
  closeDecision,
  detailsBody,
  item,
  realBehaviorProofReportSection,
  reviewFinding,
  reviewReportFrontMatter,
  withReviewRecord,
} from "./helpers.ts";

// The report text selects P1 and the impact label. The review record selects P2 only.
function pullRequestReport(): string {
  return `${reviewReportFrontMatter({
    type: "pull_request",
    number: "74461",
    review_status: "complete",
    author: "contributor",
    author_association: "CONTRIBUTOR",
    labels: JSON.stringify([]),
    work_candidate: "none",
    triage_priority: "P1",
    impact_labels: JSON.stringify(["impact:message-loss"]),
    label_justifications: JSON.stringify([
      { label: "P1", reason: "The report text selects P1." },
      { label: "impact:message-loss", reason: "The report text selects message loss." },
    ]),
  })}

## Summary

Keep this PR open for maintainer review.

${realBehaviorProofReportSection({ status: "sufficient", evidenceKind: "terminal" })}

## Review Findings

Overall correctness: patch is correct

Overall confidence: 0.8

Full review comments:

- none
`;
}

const recordedPullRequestDecision = {
  decision: "keep_open",
  closeReason: "none",
  triagePriority: "P2",
  impactLabels: [],
  mergeRiskLabels: [],
  maturityLabels: [],
  labelJustifications: [{ label: "P2", reason: "The review record selects P2." }],
};

test("PR review comment label details come from the review record", () => {
  const report = pullRequestReport();
  assert.throws(() => renderReviewCommentFromReport(report, "none"), ReviewRecordFormatError);

  const typed = withReviewRecord(report, {
    ...recordedPullRequestDecision,
    mergeRiskLabels: ["merge-risk: 🚨 compatibility"],
    labelJustifications: [
      ...recordedPullRequestDecision.labelJustifications,
      { label: "merge-risk: 🚨 compatibility", reason: "The review record selects compatibility." },
    ],
  });
  const labelDetails = detailsBody(renderReviewCommentFromReport(typed, "none"), "Label changes");
  assert.ok(
    labelDetails.includes(
      "- add `merge-risk: 🚨 compatibility`: The review record selects compatibility.",
    ),
  );
  assert.ok(
    labelDetails.includes(
      "- `merge-risk: 🚨 compatibility`: The review record selects compatibility.",
    ),
  );
  assert.doesNotMatch(labelDetails, /`P1`|`P2`|impact:message-loss/);
});

test("a review record that does not read stops the review comment", () => {
  const typed = withReviewRecord(pullRequestReport(), recordedPullRequestDecision);
  const corrupt = typed.replace(/^review_record: \{/m, "review_record: {broken");
  assert.throws(() => renderReviewCommentFromReport(corrupt, "none"), ReviewRecordFormatError);
});

test("issue advisory label changes come from the review record", () => {
  const report = `${reviewReportFrontMatter({
    number: "9001",
    review_status: "complete",
    labels: JSON.stringify([]),
    item_category: "bug",
    reproduction_status: "unclear",
    reproduction_confidence: "low",
    work_candidate: "none",
  })}

## Summary

The issue reports a crash on startup.
`;
  assert.throws(() => renderReviewCommentFromReport(report, "none"), ReviewRecordFormatError);

  const typed = withReviewRecord(report, {
    decision: "keep_open",
    closeReason: "none",
    itemCategory: "bug",
    reproductionStatus: "reproduced",
    reproductionConfidence: "high",
  });
  const labelDetails = detailsBody(renderReviewCommentFromReport(typed, "none"), "Label changes");
  assert.match(labelDetails, /- add `clawsweeper:current-main-repro`/);
  assert.doesNotMatch(labelDetails, /clawsweeper:needs-info/);
});

function syncedPullRequestLabels(report: string): string[] {
  const commands: string[][] = [];
  const labelSync = createLabelSyncOperations(
    createLabelMutationOperations({
      readLabelCatalogPages: () => [[]],
      ghObservedMutationCommand: ({ args }) => {
        commands.push(args);
        return "";
      },
    }),
  );
  return syncApplyPullRequestLabels(
    {
      ...labelSync,
      syncStalePullRequestReviewLabels: () => assert.fail("the review head is current"),
    },
    {
      markdown: report,
      item: item({ kind: "pull_request", number: 74461, labels: [] }),
      number: 74461,
      currentItemContext: () => ({ comments: [], timeline: [] }),
      dryRun: false,
      labelSyncFreshEnough: () => true,
      staleReviewHead: null,
      onMutation: () => {},
    },
  ).labels;
}

test("apply PR label sync reads proof status from the review record", () => {
  const report = pullRequestReport();
  assert.throws(() => syncedPullRequestLabels(report), ReviewRecordFormatError);
  const recordedProof = {
    evidenceKind: "terminal",
    needsContributorAction: false,
    summary: "The saved review assessed the real flow.",
  };
  const sufficient = syncedPullRequestLabels(
    withReviewRecord(report, {
      ...recordedPullRequestDecision,
      realBehaviorProof: { ...recordedProof, status: "sufficient" },
    }),
  );
  assert.ok(sufficient.includes(PROOF_SUFFICIENT_LABEL));
  const missing = syncedPullRequestLabels(
    withReviewRecord(report, {
      ...recordedPullRequestDecision,
      realBehaviorProof: { ...recordedProof, status: "missing" },
    }),
  );
  assert.ok(!missing.includes(PROOF_SUFFICIENT_LABEL));
});

const readyDecision = {
  ...recordedPullRequestDecision,
  confidence: "high",
  overallCorrectness: "patch is correct",
  nextStep: { kind: "none", text: "" },
  realBehaviorProof: {
    status: "sufficient",
    evidenceKind: "recording",
    needsContributorAction: false,
    summary: "The saved review verified the real user flow.",
  },
  prRating: {
    proofTier: "A",
    patchTier: "A",
    overallTier: "A",
    summary: "The saved review is ready.",
    nextSteps: [],
  },
};

test("proof, rating, showcase, status and comment body share the saved decision", () => {
  const report = pullRequestReport().replace(
    "author_association: CONTRIBUTOR",
    "author_association: CONTRIBUTOR\npull_head_sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  const typed = withReviewRecord(report, {
    ...readyDecision,
    summary: "Typed summary.",
    changeSummary: "Typed change.",
    itemCategory: "feature",
    requiresNewFeature: true,
    featureShowcase: { status: "showcase", reason: "Typed showcase rationale." },
    productReview: {
      kind: "feature",
      userProblem: "Typed user problem.",
      fixScope: "complete",
      worthIt: "yes",
      reason: "Typed product rationale.",
    },
  });
  const labels = syncedPullRequestLabels(typed);
  assert.ok(labels.includes(PROOF_SUFFICIENT_LABEL));
  assert.ok(labels.includes(ratingLabelForTier("A").name));
  assert.ok(labels.includes(FEATURE_SHOWCASE_LABEL));
  assert.equal(pullRequestReviewReadinessFromReport(typed).state, "ready");
  const comment = renderReviewCommentFromReport(typed, "none");
  assert.match(comment, /Typed change\./);
  assert.match(comment, /Typed summary\./);
  assert.match(comment, /Typed user problem\./);
  assert.match(comment, /The saved review verified the real user flow\./);
  assert.doesNotMatch(comment, /Keep this PR open for maintainer review/);
});

test("typed findings, product and security block the same readiness used by labels", () => {
  const typed = withReviewRecord(pullRequestReport(), {
    ...readyDecision,
    reviewFindings: [
      {
        title: "Typed finding",
        body: "The saved finding must be fixed.",
        priority: 1,
        confidenceScore: 0.9,
        file: "src/example.ts",
        lineStart: 1,
        lineEnd: 1,
      },
    ],
    securityReview: {
      status: "needs_attention",
      summary: "Typed security blocker.",
      concerns: [],
    },
    productReview: {
      kind: "feature",
      userProblem: "No supported use case.",
      fixScope: "complete",
      worthIt: "no",
      reason: "Typed product blocker.",
    },
  });
  const readiness = pullRequestReviewReadinessFromReport(typed);
  assert.equal(readiness.state, "blocked");
  const comment = renderReviewCommentFromReport(typed, "none");
  assert.match(comment, /Typed finding/);
  assert.match(comment, /Typed security blocker/);
  assert.match(comment, /Typed product blocker/);
});

test("P3 findings stay visible but never block readiness", () => {
  const finding = {
    title: "Advisory finding",
    body: "A low-impact defect worth fixing later.",
    priority: 3 as const,
    confidenceScore: 0.9,
    file: "src/example.ts",
    lineStart: 1,
    lineEnd: 1,
  };
  const report = pullRequestReport().replace(
    "author_association: CONTRIBUTOR",
    "author_association: CONTRIBUTOR\npull_head_sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  );
  const typed = withReviewRecord(report, {
    ...readyDecision,
    overallCorrectness: "patch is incorrect",
    workCandidate: "queue_fix_pr",
    reviewFindings: [finding],
  });
  assert.equal(pullRequestReviewReadinessFromReport(typed).state, "ready");
  const comment = renderReviewCommentFromReport(typed, "none");
  assert.match(comment, /Advisory finding/);
  assert.match(comment, /P3 findings are advisory/);
  assert.doesNotMatch(comment, /1 actionable review finding/);
  const blocking = withReviewRecord(report, {
    ...readyDecision,
    overallCorrectness: "patch is incorrect",
    workCandidate: "queue_fix_pr",
    reviewFindings: [{ ...finding, priority: 2 as const }],
  });
  assert.equal(pullRequestReviewReadinessFromReport(blocking).state, "needs-changes");
});

test("local PR actions and hosted guidance agree without treating completion as a pass", (t) => {
  const report = replaceFrontMatterValue(pullRequestReport(), "pull_head_sha", "a".repeat(40));
  const finding = reviewFinding({
    title: "Share optional test setup",
    body: "Consider a fixture.",
    priority: 3,
  });
  const hold = { kind: "author_hold", text: "Wait for the author." };
  const { maintainerDecision } = closeDecision({ closeReason: "unconfirmed_product_direction" });
  const blocker = reviewFinding({ title: "Fix missing input", priority: 2 });
  const missingProof = {
    status: "missing",
    summary: "Show the command.",
    evidenceKind: "none",
    needsContributorAction: true,
  };
  const heldProof = { ...missingProof, status: "insufficient", needsContributorAction: false };
  const upgradeProof = { ...heldProof, dataModelCompatibility: "insufficient" };
  const combinedProof = {
    maintainerDecision,
    realBehaviorProof: { ...missingProof, dataModelCompatibility: "insufficient" },
    prRating: {
      ...readyDecision.prRating,
      patchTier: "D",
      nextSteps: ["Add data-model compatibility proof"],
    },
  };
  const selection = {
    retention: "none",
    resultFormat: "json",
    explicitDestination: false,
    compatibilityRetention: false,
  } as const;
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  for (const [expected, changes] of [
    ["hand_off", {}],
    [
      "hand_off",
      {
        reviewFindings: [finding],
        overallCorrectness: "patch is incorrect",
        workCandidate: "queue_fix_pr",
      },
    ],
    ["hand_off", { prRating: { ...readyDecision.prRating, nextSteps: ["Shorten the example."] } }],
    ...[0, 1, 2].map(
      (priority) =>
        [
          "fix_blockers",
          { reviewFindings: [finding, { ...finding, title: "Fix missing input", priority }] },
        ] as const,
    ),
    [
      "fix_blockers",
      {
        prRating: {
          ...readyDecision.prRating,
          patchTier: "D",
          nextSteps: ["Restore compatibility."],
        },
      },
    ],
    ["provide_proof", { realBehaviorProof: missingProof }],
    ["ask_maintainer", { maintainerDecision, realBehaviorProof: missingProof }],
    [
      "fix_blockers",
      { maintainerDecision, realBehaviorProof: missingProof, reviewFindings: [blocker] },
    ],
    ["ask_maintainer", combinedProof],
    ["fix_blockers", { ...combinedProof, reviewFindings: [blocker] }],
    ["provide_proof", { realBehaviorProof: upgradeProof }],
    [
      "provide_proof",
      {
        realBehaviorProof: {
          ...readyDecision.realBehaviorProof,
          dataModelCompatibility: "insufficient",
        },
      },
    ],
    ["fix_blockers", { realBehaviorProof: upgradeProof, reviewFindings: [blocker] }],
    ["ask_maintainer", { realBehaviorProof: heldProof }],
    ["fix_blockers", { realBehaviorProof: heldProof, reviewFindings: [blocker] }],
    ["ask_maintainer", { nextStep: { kind: "maintainer", text: "Choose a product direction." } }],
    ["wait_for_author", { nextStep: hold }],
    ["wait_for_author", { nextStep: [hold], realBehaviorProof: missingProof }],
    ["blocked", { confidence: "medium" }],
  ] as const) {
    const markdown = withReviewRecord(report, { ...readyDecision, ...changes });
    const results = [{ itemNumber: 74461, path: null, markdown }];
    emitReviewOutput(selection, "completed", results);
    const output = JSON.parse(String(stdout.mock.calls.at(-1)!.arguments[0]));
    assert.equal(output.reports[0].review_action, expected);
    emitReviewOutput({ ...selection, resultFormat: "text" }, "completed", results);
    assert.equal(stdout.mock.calls.at(-1)!.arguments[0], markdown.trimEnd());
    const guidance = String(stderr.mock.calls.at(-1)!.arguments[0]).split(
      "review_action=" + expected + ": ",
    )[1];
    assert.ok(guidance);
    assert.equal(
      guidance.includes("test the result the user or caller receives"),
      expected === "fix_blockers",
    );
    const comment = renderReviewCommentFromReport(markdown, "none");
    assert.ok(comment.includes("**Next action:** " + guidance));
    if ("maintainerDecision" in changes)
      assert.match(comment, /After the maintainer chooses an approach/);
    if (
      "realBehaviorProof" in changes &&
      changes.realBehaviorProof === combinedProof.realBehaviorProof
    )
      assert.match(comment, /Show runtime behavior and upgrade compatibility/);
    if ("realBehaviorProof" in changes && changes.realBehaviorProof === upgradeProof) {
      assert.match(comment, /Maintainer: supply the remaining proof or override it/);
      assert.match(comment, /Add data-model compatibility proof/);
    }
    if ("realBehaviorProof" in changes && changes.realBehaviorProof === heldProof)
      assert.match(comment, /Maintainer: supply the remaining proof or override it/);
    if (expected === "wait_for_author" && "realBehaviorProof" in changes)
      assert.match(comment, /Add real behavior proof/);
    if ("reviewFindings" in changes && changes.reviewFindings.length === 2)
      assert.match(comment, /1 actionable review finding remains/);
  }
});

test("failed, stale or malformed local reviews never hand off a clean-looking report", (t) => {
  const clean = withReviewRecord(
    replaceFrontMatterValue(pullRequestReport(), "pull_head_sha", "a".repeat(40)),
    readyDecision,
  );
  const stdout = t.mock.method(console, "log", () => {});
  for (const [status, markdown, preflight] of [
    ["failed", clean],
    ["completed", clean, { block: null, error: "Source changed" }],
    ["completed", replaceFrontMatterValue(clean, "review_status", "failed")],
    ["completed", replaceFrontMatterValue(clean, "review_status", "pending")],
    ["completed", replaceFrontMatterValue(clean, "review_record", "invalid")],
  ] as const) {
    emitReviewOutput(
      {
        retention: "none",
        resultFormat: "json",
        explicitDestination: false,
        compatibilityRetention: false,
      },
      status,
      [{ itemNumber: 74461, path: null, markdown }],
      preflight,
    );
    const output = JSON.parse(String(stdout.mock.calls.at(-1)!.arguments[0]));
    assert.equal(output.status, status);
    assert.equal(output.reports[0].review_action, "review_incomplete");
  }
});

test("host proof rules retain overrides, author exemptions, empty summaries and authority markers", () => {
  const missing = {
    status: "missing",
    summary: "Typed proof request.",
    evidenceKind: "none",
    needsContributorAction: true,
    dataModelCompatibility: "insufficient",
  };
  const report = pullRequestReport();
  const typed = (source: string, proof = missing) =>
    withReviewRecord(source, { ...readyDecision, realBehaviorProof: proof });
  assert.equal(reportRealBehaviorProofPolicy(typed(report)).assessment.status, "missing");
  const maintainer = report.replace(
    "author_association: CONTRIBUTOR",
    "author_association: MEMBER",
  );
  assert.equal(
    reportRealBehaviorProofPolicy(typed(maintainer)).assessment.status,
    "not_applicable",
  );
  const bot = report.replace("author: contributor", "author: dependabot[bot]");
  assert.equal(reportRealBehaviorProofPolicy(typed(bot)).assessment.status, "not_applicable");
  const override = report.replace(
    "labels: []",
    `labels: ${JSON.stringify([PROOF_OVERRIDE_LABEL])}`,
  );
  const overridden = reportRealBehaviorProofPolicy(typed(override));
  assert.equal(overridden.assessment.status, "override");
  assert.equal(overridden.assessment.dataModelCompatibility, "insufficient");
  assert.equal(overridden.proofBlocksMerge, false);
  const empty = reportRealBehaviorProofPolicy(typed(report, { ...missing, summary: "" }));
  assert.equal(empty.assessment.status, "missing");
  assert.match(empty.assessment.summary, /No after-fix real behavior proof was recorded/);
  const authority = reportRealBehaviorProofPolicy(
    typed(maintainer, {
      ...missing,
      status: "not_applicable",
      needsContributorAction: false,
      summary: `  ${AUTHORITY_CHAIN_PROOF_MARKER} verify the changed authority.`,
    }),
  );
  assert.equal(authority.required, true);
  assert.equal(authority.proofBlocksMerge, true);
});

test("typed close disposition and maintainer decision control comment choice", () => {
  const report = pullRequestReport();
  const close = withReviewRecord(report, {
    ...readyDecision,
    decision: "close",
    closeReason: "implemented_on_main",
    summary: "The saved decision closes this item.",
  });
  assert.match(renderReviewCommentFromReport(close, "implemented_on_main"), /already implemented/);
  const keep = withReviewRecord(report.replace("decision: keep_open", "decision: close"), {
    ...readyDecision,
    summary: "The saved decision keeps this item open.",
  });
  assert.doesNotMatch(
    renderReviewCommentFromReport(keep, "implemented_on_main"),
    /already implemented/,
  );
  const needsOwner = withReviewRecord(report, {
    ...readyDecision,
    decision: "close",
    closeReason: "implemented_on_main",
    maintainerDecision: {
      required: true,
      kind: "product_direction",
      question: "Typed owner question?",
      rationale: "Typed owner rationale.",
      options: [
        { title: "Keep", body: "Keep the change.", recommended: true },
        { title: "Close", body: "Close the change.", recommended: false },
      ],
      likelyOwner: {
        person: "@alice",
        reason: "Owns the product direction.",
        confidence: "high",
      },
    },
  });
  const comment = renderReviewCommentFromReport(needsOwner, "implemented_on_main");
  assert.match(comment, /Typed owner question/);
  assert.doesNotMatch(comment, /already implemented/);
});

test("unreadable records fail closed for proof and label synchronization", () => {
  const report = withReviewRecord(pullRequestReport(), readyDecision).replace(
    /^review_record: \{/m,
    "review_record: {broken",
  );
  assert.throws(() => reportRealBehaviorProofPolicy(report), ReviewRecordFormatError);
  assert.throws(() => syncedPullRequestLabels(report), ReviewRecordFormatError);
  assert.equal(pullRequestReviewReadinessFromReport(report).normalizationFailed, true);
});

test("typed findings drive the repair marker with the same readiness as the comment", () => {
  const report = pullRequestReport()
    .replace("labels: []", 'labels: ["clawsweeper:autofix"]')
    .replace(
      "author_association: CONTRIBUTOR",
      "author_association: CONTRIBUTOR\npull_head_sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
  const typed = withReviewRecord(report, {
    ...readyDecision,
    reviewFindings: [
      {
        title: "Typed repair",
        body: "Repair this saved finding.",
        priority: 1,
        confidenceScore: 0.9,
        file: "src/example.ts",
        lineStart: 1,
        lineEnd: 1,
      },
    ],
  });
  assert.equal(pullRequestReviewReadinessFromReport(typed).state, "needs-changes");
  const comment = renderReviewCommentFromReport(typed, "none");
  assert.doesNotMatch(comment, /clawsweeper-action:fix-required/);
  assert.doesNotMatch(comment, /hold=blocked findings=0/);
});

test("no-diff promotion renders and stores the promoted typed decision", () => {
  const source = withReviewRecord(pullRequestReport(), {
    ...readyDecision,
    summary: "Keep this PR open.",
    bestSolution: "Continue the old review.",
    evidence: [],
  });
  const promoted = facts.upgradeNoDiffPullRequestReport(
    source,
    item({ kind: "pull_request", number: 74461 }),
  );
  const comment = reviewSectionValue(promoted, "closeComment");
  assert.match(comment, /GitHub reports no changed files/);
  assert.match(comment, /changed_files: 0/);
  assert.doesNotMatch(comment, /Keep this PR open|Continue the old review/);
  assert.equal(readReviewRecord(promoted)?.decision.closeComment, comment);
});

test("author budget guards and promotion facts prefer recorded proof and rating", () => {
  const legacy = pullRequestReport();
  const typed = withReviewRecord(legacy, {
    ...readyDecision,
    realBehaviorProof: {
      status: "missing",
      evidenceKind: "none",
      summary: "The recorded review needs real proof.",
      needsContributorAction: true,
    },
    prRating: {
      overallTier: "D",
      proofTier: "F",
      patchTier: "D",
      summary: "Recorded low-signal rating.",
      nextSteps: [],
    },
  });
  assert.throws(() => authorPrBudgetSignalBlockReason(legacy), ReviewRecordFormatError);
  assert.equal(authorPrBudgetSignalBlockReason(typed), null);
  const promotion = facts.authorPrBudgetPromotion(typed, {
    author: "contributor",
    openPrCount: 12,
    budget: 10,
  });
  assert.match(promotion.summary, /overall rating is D.*proof is missing/);
  const corrupt = typed.replace(/^review_record: \{/m, "review_record: {broken");
  assert.throws(() => authorPrBudgetSignalBlockReason(corrupt), ReviewRecordFormatError);
  assert.throws(
    () =>
      facts.authorPrBudgetPromotion(corrupt, {
        author: "contributor",
        openPrCount: 12,
        budget: 10,
      }),
    ReviewRecordFormatError,
  );
});

test("pause or close recommendations require the recorded review", () => {
  const guards = createApplyGuards({ ghJson, ghPaged, targetRepo });
  const { pullRequestClosePromotion } = createPullRequestClosePromotion(
    guards.pullRequestHeadActivity,
  );
  const legacy = pullRequestReport();
  const option = {
    category: "pause_or_close",
    title: "Use the canonical PR",
    body: "Close this superseded branch.",
    recommended: true,
  };
  const riskLabel = MERGE_RISK_LABELS[0].name;
  const typed = withReviewRecord(legacy, {
    ...readyDecision,
    mergeRiskLabels: [riskLabel],
    labelJustifications: [
      ...readyDecision.labelJustifications,
      { label: riskLabel, reason: "The canonical PR is the safer landing path." },
    ],
    mergeRiskOptions: [option],
  });
  const sourceItem = item({ kind: "pull_request" });
  const context = { issue: {}, comments: [], timeline: [] };
  assert.throws(
    () => pullRequestClosePromotion(legacy, sourceItem, context, 0),
    ReviewRecordFormatError,
  );
  assert.equal(
    pullRequestClosePromotion(typed, sourceItem, context, 0)?.closeReason,
    "duplicate_or_superseded",
  );
  assert.throws(
    () =>
      pullRequestClosePromotion(
        typed.replace(/^review_record: \{/m, "review_record: {broken"),
        sourceItem,
        context,
        0,
      ),
    ReviewRecordFormatError,
  );
});

test("coverage proof demotion preserves recorded evidence rather than stale report prose", () => {
  const legacy = `${pullRequestReport()}\n## Evidence\n\n- stale report evidence\n`;
  const typed = withReviewRecord(legacy, {
    ...readyDecision,
    evidence: [
      {
        label: "recorded evidence",
        detail: "The recorded evidence must survive demotion.",
        repo: null,
        file: null,
        sha: null,
        line: null,
        command: null,
      },
    ],
  });
  const block = {
    actionTaken: "skipped_pr_close_coverage_proof" as const,
    reason: "Coverage is absent.",
  };
  const demoted = coverage.applyPrCloseCoverageProofBlockedReport(typed, block);
  assert.match(reviewSectionValue(demoted, "evidence"), /recorded evidence/);
  assert.doesNotMatch(reviewSectionValue(demoted, "evidence"), /stale report evidence/);
  assert.equal(readReviewRecord(demoted)?.decision.evidence.length, 2);
  assert.throws(
    () => coverage.applyPrCloseCoverageProofBlockedReport(legacy, block),
    ReviewRecordFormatError,
  );
  assert.throws(
    () =>
      coverage.applyPrCloseCoverageProofBlockedReport(
        typed.replace(/^review_record: \{/m, "review_record: {broken"),
        block,
      ),
    ReviewRecordFormatError,
  );
});

test("candidate proof gates read the recorded close decision and reject unreadable records", () => {
  const legacy = replaceFrontMatterValue(pullRequestReport(), "decision", "close");
  const typed = withReviewRecord(legacy, { ...readyDecision, decision: "keep_open" });
  const guards = (markdown: string) =>
    createApplyCandidateGuards(
      {} as Parameters<typeof createApplyCandidateGuards>[0],
      {
        currentDecisionState: () => ({ markdown, closeReason: "duplicate_or_superseded" }),
      } as Parameters<typeof createApplyCandidateGuards>[1],
    );
  assert.equal(guards(typed).currentPrCloseCoverageProofGateBlock(), null);
  assert.throws(
    () =>
      guards(
        typed.replace(/^review_record: \{/m, "review_record: {broken"),
      ).currentPrCloseCoverageProofGateBlock(),
    ReviewRecordFormatError,
  );
});

test("canonical PR selection uses the recorded cluster rather than report metadata", () => {
  const legacy = pullRequestReport();
  const typed = withReviewRecord(legacy, {
    ...readyDecision,
    rootCauseCluster: JSON.parse(
      canonicalPullRequestClusterForTest("https://github.com/openclaw/openclaw/pull/123"),
    ),
  });
  assert.throws(
    () => facts.canonicalPullRequestNumbersFromReport(legacy, 74461),
    ReviewRecordFormatError,
  );
  assert.deepEqual(facts.canonicalPullRequestNumbersFromReport(typed, 74461), [123]);
  assert.deepEqual(facts.canonicalPullRequestNumbersFromReport(typed, 123), []);
  assert.throws(
    () =>
      facts.canonicalPullRequestNumbersFromReport(
        typed.replace(/^review_record: \{/m, "review_record: {broken"),
        74461,
      ),
    ReviewRecordFormatError,
  );
});
