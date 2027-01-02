import { independentReviewConflicts, independentReviewValue } from "./independent-reviews.js";
import { reportForIndependentReview } from "./review-record.js";
import type {
  CloseReason,
  ProductFixScope,
  ProductReview,
  ProductReviewKind,
  ProductWorthIt,
  ProvenanceEntry,
  PullRequestReviewReadiness,
  ReviewCommentRenderOptions,
  ReviewFinding,
  TestingProofPath,
  TestingReview,
} from "./clawsweeper-types.js";
import {
  isVerifiedRegressionProvenance,
  regressionAssessmentPublicLine,
  regressionProvenancePublicLine,
} from "./clawsweeper-regression-provenance.js";
import { renderDecisionPacketPublicBlock } from "./decision-packets.js";
import { reviewActionFromReport, reviewActionText } from "./clawsweeper-label-policy.js";
import { reportAllowsAutomation } from "./manual-publication-policy.js";
import { reportReviewDecision } from "./report-review-decision.js";
import {
  MAX_REVIEW_HISTORY_CYCLES,
  publicationRecheckPriority,
  neutralizeReviewControlMarkers,
  renderReviewHistorySection,
} from "./review-history.js";
import {
  labelJustificationsFromPublicReport,
  labelJustificationsMarkdown,
  labelTransitionJustificationsFromPublicReport,
  labelTransitionJustificationsMarkdown,
} from "./clawsweeper-label-presentation.js";
import {
  blockedAuthorHandback,
  reviewAutomationMarkersFromReport,
  reviewVersionMarkerFromReport,
} from "./clawsweeper-review-comment-automation.js";
import { targetProfile } from "./repository-profiles.js";
import { CODE_PASS_WITH_FAILED_CHECKS } from "./clawsweeper-markdown.js";
import { repoUrl } from "./clawsweeper-links.js";
import { requiredCheckSummary } from "./github-commit-checks.js";
import {
  appendHeadingSection,
  appendPublicSection,
  appendReviewQuestionDetails,
  publicBeforeMergeBlock,
  publicChecklistText,
  publicInlineCode,
  publicMergeRiskLine,
  publicRootCauseClusterBlock,
  publicSummaryBody,
  pullRequestReviewReadinessFromReport,
  renderCloseCommentFromReport,
  REVIEW_HISTORY_RENDER_SLOT,
  reviewCheckpoint,
  reviewFreshnessText,
  reviewHistoryForRender,
  reviewWorkflowCallout,
  reviewWorkflowSummaryLine,
} from "./clawsweeper-report-comment-helpers.js";
import { frontMatterValue } from "./report-front-matter.js";
import { markerAttributeValue } from "./clawsweeper-review-comment-identity.js";
import {
  agentsPolicyStatusLine,
  collapsedDetailsBlock,
  neutralizeOwnedSectionSpoofing,
  sanitizeArchitectureDiagram,
} from "./clawsweeper-report-helpers.js";
import { pullHeadShaFromReport } from "./clawsweeper-record-metadata.js";
import { reportRealBehaviorProofPolicy } from "./clawsweeper-proof-policy.js";
import { hostedPreflightSource } from "./review-preflight-display.js";
import {
  closeEvidenceLine,
  confidenceText,
  isBlockingFinding,
  isReportNoneList,
  likelyOwnerLines,
  publicConditionalProofRequest,
  publicFailedReviewReadinessBlock,
  publicMergeReadinessBlock,
  publicRankScaleLine,
  publicReviewScoresBlock,
  publicReviewTextDiffers,
  publicReviewTextIsSame,
  publicSecurityReviewLine,
  reviewFindingDetailedLine,
  reviewFindingSummaryLine,
  securityConcernDetailedLine,
  sentence,
  stripListMarker,
} from "./clawsweeper-review-presentation.js";
import { closeReviewLineFromReport } from "./clawsweeper-report-context.js";
import {
  renderOpenClawPrSurfaceFromReport,
  renderReviewMetricsDigest,
} from "./clawsweeper-orchestration-foundation.js";

const PRODUCT_KIND_TEXT: Record<ProductReviewKind, string> = {
  bug_fix: "Bug fix",
  preference: "Preference",
  feature: "Feature",
  refactor: "Refactor",
  performance: "Performance",
  test_only: "Test only",
  docs: "Docs",
  maintenance: "Maintenance",
  not_applicable: "Not applicable",
};

const PRODUCT_WORTH_TEXT: Record<ProductWorthIt, string> = {
  yes: "Yes",
  no: "No",
  needs_maintainer: "Needs a maintainer decision",
  not_applicable: "Not applicable",
};

const PRODUCT_FIX_SCOPE_TEXT: Record<ProductFixScope, string> = {
  complete: "Complete",
  partial: "Partial",
  not_applicable: "Not applicable",
};

const TESTING_PROOF_PATH_TEXT: Record<TestingProofPath, string> = {
  shipped_entry_point: "shipped entry point",
  in_process_harness: "in-process harness",
  unit_only: "unit tests only",
  none: "none",
  not_applicable: "not applicable",
};

function publicInlineText(value: string): string {
  return sentence(publicChecklistText(value));
}

// Old reports carry no product review; an all-empty review has nothing to show.
function publicProductBlock(product: ProductReview): string {
  if (
    product.kind === "not_applicable" &&
    product.worthIt === "not_applicable" &&
    product.fixScope === "not_applicable" &&
    !product.userProblem.trim() &&
    !product.reason.trim()
  ) {
    return "";
  }
  const facts = [
    `**Kind:** ${PRODUCT_KIND_TEXT[product.kind]}`,
    `**Worth it:** ${PRODUCT_WORTH_TEXT[product.worthIt]}`,
    ...(product.fixScope === "not_applicable"
      ? []
      : [`**Fix scope:** ${PRODUCT_FIX_SCOPE_TEXT[product.fixScope]}`]),
  ];
  return [
    facts.join(" · "),
    ...(product.userProblem.trim()
      ? [`**User problem:** ${publicInlineText(product.userProblem)}`]
      : []),
    ...(product.reason.trim() ? [`**Reason:** ${publicInlineText(product.reason)}`] : []),
  ].join("\n");
}

function publicProvenanceLine(entry: ProvenanceEntry): string {
  const area = publicInlineCode(entry.area);
  const origin = `${publicChecklistText(entry.introducedBy)}: ${
    publicInlineText(entry.originalReason) || "reason not recorded."
  }`;
  switch (entry.verdict) {
    case "overrides_without_reason":
      return `- ${area} changes intended behavior without addressing why it exists (${origin})`;
    case "unknown":
      return `- ${area}: original intent not found (${origin})`;
    case "overrides_with_reason":
      return `- ${area} changes intended behavior with a stated reason (${origin})`;
    case "respects":
      return `- ${area} keeps the original intent (${origin})`;
  }
}

// The leading block keeps the renderer's finding grammar ("- [P1] title" or
// "None.") that review history and the comment router parse; provenance and test
// notes sit under their own subheadings so they never read as P-severity findings.
function publicFindingsBlock(
  reviewFindings: readonly ReviewFinding[],
  provenance: readonly ProvenanceEntry[],
  testingReview: TestingReview,
  proofBlocksMerge: boolean,
  maintainerDecisionPending: boolean,
): string {
  const blocks: string[] = [];
  const advice = reviewFindings.filter((finding) => !isBlockingFinding(finding)).slice(0, 3);
  if (advice.length) blocks.push(advice.map(reviewFindingSummaryLine).join("\n"));
  const provenanceLines = provenance
    .filter((entry) => entry.verdict === "overrides_without_reason" || entry.verdict === "unknown")
    .map(publicProvenanceLine);
  if (provenanceLines.length) blocks.push("### Provenance", provenanceLines.join("\n"));
  const testLines = [
    ...testingReview.lowValueTests.map((test) => {
      const { file, reason } = test;
      if ("behaviors" in test) {
        return [
          `- Suggested test cut ${publicInlineCode(`${file}:${test.lineStart}-${test.lineEnd}`)}: ${publicInlineText(reason)}`,
          ...test.behaviors.map(
            ({ behavior, fault, survivor }) =>
              `  - ${publicInlineText(behavior)} Fault: ${publicInlineText(fault)} ${publicInlineCode(`${survivor.file}:${survivor.line}`)}: ${publicInlineText(survivor.failure)} Input: ${survivor.inputs.map((input) => publicInlineCode(`${input.file}:${input.lineStart}-${input.lineEnd}`)).join(", ")}`,
          ),
        ].join("\n");
      }
      const { survivor } = test;
      const line = `- Low-value test ${publicInlineCode(file)}: ${publicInlineText(reason) || "reason not recorded."}`;
      if (!survivor) return line;
      const evidence =
        "check" in survivor
          ? `Surviving check: ${publicInlineText(survivor.check)}\n  Same regression: ${publicInlineText(survivor.regression)}`
          : `Why this can go untested: ${publicInlineText(survivor.notWorthTesting)}`;
      return `${line}\n  ${evidence}`;
    }),
    ...(proofBlocksMerge && testingReview.missingE2e.trim()
      ? [
          `- Missing end-to-end proof: ${publicConditionalProofRequest(publicInlineText(testingReview.missingE2e), maintainerDecisionPending)}`,
        ]
      : []),
  ];
  if (testLines.length) blocks.push("### Tests", testLines.join("\n"));
  return blocks.join("\n\n");
}

function renderKeepOpenCommentFromReport(
  markdown: string,
  options: ReviewCommentRenderOptions = {},
  precomputedReadiness?: PullRequestReviewReadiness,
): string {
  const profile = targetProfile();
  const isPullRequest = frontMatterValue(markdown, "type") === "pull_request";
  const reviewDecision = reportReviewDecision(markdown);
  const proofPolicy = reportRealBehaviorProofPolicy(markdown);
  // PR comments state the proof sentence once: in Review scores, or in Before merge
  // when proof blocks merge. An evidence entry that only repeats it adds nothing.
  // Entries that carry a location, commit, command, or link stay, because that is
  // the support for the proof.
  const scoreProof = reviewDecision.realBehaviorProof.summary.trim()
    ? reviewDecision.realBehaviorProof
    : proofPolicy.assessment;
  const proofSummary = isPullRequest ? scoreProof.summary : "";
  const reviewHistory = reviewHistoryForRender(
    markdown,
    options.previousReviewCommentBody,
    options.destination,
  );
  const priority = isPullRequest
    ? publicationRecheckPriority(
        options.compactHistory
          ? reviewHistory.cycles.slice(1 - MAX_REVIEW_HISTORY_CYCLES)
          : reviewHistory.cycles,
        frontMatterValue(markdown, "repository") ?? "",
        Number(frontMatterValue(markdown, "number")),
        frontMatterValue(markdown, "main_sha"),
      )
    : undefined;
  const rechecks = [];
  const otherRechecks = [];
  const supporting = [];
  for (const entry of reviewDecision.evidence) {
    const rank = priority?.(entry);
    if (rank === "retained") {
      rechecks.push(entry);
    } else if (rank === "other") {
      otherRechecks.push(entry);
    } else if (
      !proofSummary ||
      entry.file ||
      entry.sha ||
      entry.command ||
      /https?:\/\//i.test(entry.detail) ||
      !publicReviewTextIsSame(entry.detail, proofSummary)
    ) {
      supporting.push(entry);
    }
  }
  const evidence = [...rechecks, ...otherRechecks, ...supporting]
    .slice(0, 6)
    .map((entry) => closeEvidenceLine(entry, profile));
  const likelyOwners = likelyOwnerLines(reviewDecision.likelyOwners, profile);
  const reviewFindings = reviewDecision.reviewFindings;
  const securityReview = reviewDecision.securityReview;
  const prRating = reviewDecision.prRating;
  const agentsPolicyStatus = reviewDecision.agentsPolicyStatus;
  const rootCauseCluster = reviewDecision.rootCauseCluster;
  const regressionProvenance = reviewDecision.regressionProvenance;
  const regressionAssessment = reviewDecision.regressionAssessment;
  const regressionProvenanceLine = regressionProvenancePublicLine(
    regressionProvenance,
    regressionAssessment,
  );
  const regressionAssessmentLine = regressionAssessmentPublicLine(regressionAssessment, {
    predecessorAttributed: regressionProvenance?.evidenceType === "rewrite_equivalent",
  });
  const regressionPublicLine = [
    regressionProvenanceLine,
    !isVerifiedRegressionProvenance(regressionProvenance) ? regressionAssessmentLine : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n\n");
  // Budget promotion replaces the summary and solution with closure instructions.
  const budgetReview = reviewDecision.closeReason === "author_pr_budget_exceeded";
  const waivedProofRequest =
    proofPolicy.assessment.status === "not_applicable" &&
    frontMatterValue(markdown, "author_association") &&
    (scoreProof.status !== "not_applicable" || scoreProof.needsContributorAction);
  const omitSummary = budgetReview || waivedProofRequest;
  const summary = omitSummary ? "" : reviewDecision.summary;
  const changeSummary = reviewDecision.changeSummary;
  const systemContext = neutralizeOwnedSectionSpoofing(reviewDecision.systemContext);
  const architectureDiagram = sanitizeArchitectureDiagram(reviewDecision.architectureDiagram);
  const rejected = isPullRequest && reviewDecision.productReview.worthIt === "no";
  const bestSolution = rejected || budgetReview ? "" : reviewDecision.bestSolution;
  const reproductionAssessment = reviewDecision.reproductionAssessment;
  const solutionAssessment = reviewDecision.solutionAssessment;
  const risks = reviewDecision.risks;
  const mergeRiskOptions = reviewDecision.mergeRiskOptions;
  const reviewMetrics = reviewDecision.reviewMetrics;
  const workReason = reviewDecision.workReason;
  const reviewReadiness = isPullRequest
    ? (precomputedReadiness ?? pullRequestReviewReadinessFromReport(markdown))
    : undefined;
  const reviewFailed = frontMatterValue(markdown, "review_status") === "failed";
  const validation = reviewDecision.workValidation
    .slice(0, 5)
    .map((step) => `- ${stripListMarker(step)}`);
  const hasRealBehaviorProofBlocker =
    isPullRequest && !reviewFailed && proofPolicy.proofBlocksMerge;
  const summaryLine = neutralizeOwnedSectionSpoofing(sentence(summary)) || "_No summary provided._";
  const changeSummarySentence =
    neutralizeOwnedSectionSpoofing(sentence(changeSummary || summary)) ||
    "_No change summary provided._";
  const changeExample = reviewDecision.changeExample;
  const changeSummaryLine =
    changeExample.scenario && changeExample.before && changeExample.after
      ? [
          changeSummarySentence,
          "",
          `**Example:** ${neutralizeOwnedSectionSpoofing(changeExample.scenario)}`,
          `- **Before:** ${neutralizeOwnedSectionSpoofing(changeExample.before)}`,
          `- **After:** ${neutralizeOwnedSectionSpoofing(changeExample.after)}`,
        ].join("\n")
      : changeSummarySentence;
  const fallbackNextStep =
    "Continue tracking this item until the missing behavior is implemented or a maintainer decides the product direction.";
  const nextStepLine = sentence(
    workReason || bestSolution || (isPullRequest ? "" : fallbackNextStep),
  );
  const bestSolutionLine = sentence(bestSolution);
  const mergeRiskLine = isPullRequest
    ? publicMergeRiskLine(risks, nextStepLine, bestSolutionLine, mergeRiskOptions)
    : "";
  const reviewDetails: string[] = [];
  const labelDetails: string[] = [];
  const evidenceDetails: string[] = [];
  const requiredCheckFailed =
    reviewReadiness?.state === "ready" &&
    requiredCheckSummary(options.pullChecks, reviewReadiness.headSha ?? "").blockers.some(
      (check) => check.failed === true,
    );
  const verdictLine = reviewFailed
    ? "ClawSweeper review: did not complete due to Codex infrastructure failure."
    : reviewReadiness && blockedAuthorHandback(reviewReadiness, options)
      ? "Codex review: needs changes before merge."
      : reviewReadiness?.state === "blocked"
        ? hasRealBehaviorProofBlocker
          ? "Codex review: needs real behavior proof before merge."
          : "Codex review: blocked before merge."
        : reviewReadiness?.state === "needs-changes"
          ? "Codex review: needs changes before merge."
          : reviewReadiness?.state === "awaiting-maintainer"
            ? "Codex review: ready, awaiting a maintainer decision."
            : requiredCheckFailed
              ? `${CODE_PASS_WITH_FAILED_CHECKS}(${repoUrl(`/pull/${frontMatterValue(markdown, "number")}`)}).`
              : reviewReadiness?.state === "ready" && reviewDecision.decision === "keep_open"
                ? "Codex review: passed."
                : isPullRequest
                  ? "Codex review: needs maintainer review before merge."
                  : "Codex review: this still needs some work.";
  const revision = reviewHistory.totalCompletedCycles + 1;
  const lines = [verdictLine, ""];
  const prSurface = renderOpenClawPrSurfaceFromReport(markdown);
  const rootCauseClusterBlock = publicRootCauseClusterBlock(rootCauseCluster);
  // The decision rationale is model text rendered above owned sections; escape
  // heading-shaped lines so it cannot spoof them.
  const decisionPacketBlock = neutralizeOwnedSectionSpoofing(
    renderDecisionPacketPublicBlock(markdown),
  );
  const securityLine = publicSecurityReviewLine(securityReview);
  if (bestSolutionLine && publicReviewTextDiffers(bestSolutionLine, nextStepLine)) {
    reviewDetails.push("Best possible solution:", "", bestSolutionLine);
  }
  appendReviewQuestionDetails(reviewDetails, reproductionAssessment, solutionAssessment);
  const labelJustifications = labelJustificationsFromPublicReport(
    markdown,
    reviewDecision,
    options,
  );
  const labelTransitionJustifications = labelTransitionJustificationsFromPublicReport(
    markdown,
    reviewDecision,
    labelJustifications,
    options,
  );
  const labelSkipReason =
    frontMatterValue(markdown, "publication_policy") === "record_comment_only"
      ? "This run publishes the review comment only; it does not change labels."
      : options.closePolicyHoldVerified ||
          frontMatterValue(markdown, "action_taken") === "skipped_low_signal_live_guard"
        ? "A closure safeguard kept this PR open, so its labels were left unchanged."
        : undefined;
  if (labelTransitionJustifications.length) {
    labelDetails.push(
      "Label changes:",
      "",
      labelTransitionJustificationsMarkdown(labelTransitionJustifications),
    );
  } else if (
    options.previousLabels !== undefined &&
    !reviewFailed &&
    (labelJustifications.length > 0 || labelSkipReason !== undefined)
  ) {
    labelDetails.push("Label changes:", "", "No label changes.");
    if (labelSkipReason) labelDetails.push("", labelSkipReason);
  }
  if (labelJustifications.length) {
    if (labelDetails.length) labelDetails.push("");
    labelDetails.push(
      "Label justifications:",
      "",
      labelJustificationsMarkdown(labelJustifications),
    );
  }
  if (isPullRequest && (!reviewFailed || reviewFindings.length)) {
    reviewDetails.push(
      ...(reviewDetails.length ? [""] : []),
      "Full review comments:",
      "",
      ...(reviewFindings.length ? reviewFindings.map(reviewFindingDetailedLine) : ["None."]),
      "",
      `Overall correctness: ${reviewDecision.overallCorrectness}`,
      `Overall confidence: ${confidenceText(reviewDecision.overallConfidenceScore)}`,
    );
  }
  if (securityReview.concerns.length) {
    evidenceDetails.push(
      ...(evidenceDetails.length ? [""] : []),
      "Security concerns:",
      "",
      ...securityReview.concerns.map(securityConcernDetailedLine),
    );
  }
  const agentsPolicyLine = agentsPolicyStatusLine(agentsPolicyStatus);
  if (agentsPolicyLine) {
    reviewDetails.push(...(reviewDetails.length ? [""] : []), agentsPolicyLine);
  }
  if (validation.length) {
    evidenceDetails.push(
      ...(evidenceDetails.length ? [""] : []),
      "Acceptance criteria:",
      "",
      ...validation,
    );
  }
  if (evidence.length) {
    evidenceDetails.push(
      ...(evidenceDetails.length ? [""] : []),
      "What I checked:",
      "",
      ...evidence,
    );
  }
  if (likelyOwners.length) {
    evidenceDetails.push(
      ...(evidenceDetails.length ? [""] : []),
      "Likely related people:",
      "",
      ...likelyOwners,
    );
  }
  if (
    !isReportNoneList(risks) &&
    !isPullRequest &&
    publicReviewTextDiffers(risks, nextStepLine) &&
    (!bestSolutionLine || publicReviewTextDiffers(risks, bestSolutionLine))
  ) {
    reviewDetails.push(
      ...(reviewDetails.length ? [""] : []),
      "Remaining risk / open question:",
      "",
      risks,
    );
  }
  const reviewLine = closeReviewLineFromReport(markdown, profile);
  if (reviewLine) reviewDetails.push(...(reviewDetails.length ? [""] : []), reviewLine);
  const reviewHistoryBlock = renderReviewHistorySection(reviewHistory, options.destination);

  if (isPullRequest) {
    if (!reviewReadiness) {
      throw new Error("pull request review rendering requires normalized readiness");
    }
    // When patch quality itself blocks readiness, the rating's remediation steps are
    // required work, not optional rank-up advice.
    const patchQualityBlocked =
      !reviewFailed && (prRating.patchTier === "F" || prRating.patchTier === "D");
    const beforeMergeItems = reviewReadiness.items;
    appendHeadingSection(lines, "What this changes", changeSummaryLine);
    appendHeadingSection(
      lines,
      "Merge readiness",
      reviewFailed
        ? publicFailedReviewReadinessBlock(markdown)
        : publicMergeReadinessBlock(
            reviewReadiness.state,
            omitSummary ? "" : summaryLine,
            beforeMergeItems.length,
            Boolean(decisionPacketBlock),
            pullHeadShaFromReport(markdown) ?? "",
          ),
    );
    if (!reviewFailed) {
      const action = reviewActionFromReport(markdown, reviewReadiness);
      const actionText =
        action === "hand_off" && waivedProofRequest
          ? reviewActionText[action].replace("proof and checks", "checks")
          : reviewActionText[action];
      lines.push("", `**Next action:** ${actionText}`);
      const checkpoint = reviewCheckpoint(markdown, reviewReadiness, reviewHistory.cycles);
      if (checkpoint) lines.push("", `**Checkpoint:** ${checkpoint}`);
    }
    if (decisionPacketBlock) {
      appendHeadingSection(lines, "Decision needed", decisionPacketBlock);
    }
    appendHeadingSection(lines, "Before merge", publicBeforeMergeBlock(beforeMergeItems));
    const provenance = reviewDecision.provenance;
    const testingReview = reviewDecision.testingReview;
    if (!reviewFailed) {
      const findings = publicFindingsBlock(
        reviewFindings,
        provenance,
        testingReview,
        proofPolicy.proofBlocksMerge,
        reviewReadiness.maintainerDecisionPending,
      );
      if (findings) appendHeadingSection(lines, "Findings", findings);
      // The proof summary renders here, or only in Before merge when proof blocks merge.
      appendHeadingSection(
        lines,
        "Review scores",
        publicReviewScoresBlock(reviewDecision, scoreProof, proofPolicy),
      );
    }
    if (regressionPublicLine) {
      appendHeadingSection(lines, "Regression provenance", regressionPublicLine);
    }

    const agentDetails: string[] = [];
    const appendDetails = (heading: string, ...body: string[]) => {
      agentDetails.push(...(agentDetails.length ? [""] : []), `### ${heading}`, "", ...body);
    };
    const productBlock = publicProductBlock(reviewDecision.productReview);
    if (productBlock) appendDetails("Product", productBlock);
    if (systemContext && architectureDiagram) {
      appendDetails(
        "How this fits together",
        `${systemContext}\n\n\`\`\`mermaid\n${architectureDiagram}\n\`\`\``,
      );
    }
    if (reviewDetails.length) appendDetails("Technical review", ...reviewDetails);
    if (mergeRiskLine) appendDetails("Merge-risk options", mergeRiskLine);
    const checkedProvenance = provenance.filter(
      (entry) => entry.verdict === "respects" || entry.verdict === "overrides_with_reason",
    );
    if (checkedProvenance.length) {
      appendDetails("Provenance checked", checkedProvenance.map(publicProvenanceLine).join("\n"));
    }
    if (testingReview.proofPath !== "not_applicable") {
      appendDetails("Testing", `Proof path: ${TESTING_PROOF_PATH_TEXT[testingReview.proofPath]}.`);
    }
    appendDetails("Security", securityLine || "None.");
    if (evidenceDetails.length) appendDetails("Evidence", ...evidenceDetails);
    if (prSurface) appendDetails("PR surface", prSurface);
    if (
      frontMatterValue(markdown, "review_status") === "complete" &&
      reviewDecision.decision === "keep_open"
    ) {
      const preflightSource = hostedPreflightSource(markdown);
      if (preflightSource) appendDetails("Preflight source", preflightSource);
    }
    if (reviewMetrics.length) {
      appendDetails("Review metrics", renderReviewMetricsDigest(reviewMetrics));
    }
    if (rootCauseClusterBlock) appendDetails("Root-cause cluster", rootCauseClusterBlock);
    if (labelDetails.length) appendDetails("Labels", ...labelDetails);
    const rankUpMoves = prRating.nextSteps
      .map((step) => sentence(step))
      .filter((step) => step && !isReportNoneList(step) && !/^none[.!]?$/i.test(step));
    if (
      !reviewFailed &&
      !rejected &&
      reviewDecision.decision === "keep_open" &&
      !patchQualityBlocked &&
      rankUpMoves.length
    ) {
      appendDetails(
        "Rating guidance",
        rankUpMoves.map((step) => `- ${publicChecklistText(step)}`).join("\n"),
      );
    }
    if (!reviewFailed) appendDetails("Rating scale", publicRankScaleLine());
    appendDetails("Workflow", reviewWorkflowSummaryLine());
    if (reviewHistoryBlock) appendDetails("History", REVIEW_HISTORY_RENDER_SLOT);
    lines.push("", collapsedDetailsBlock("<strong>Agent review details</strong>", agentDetails));
  } else {
    appendPublicSection(lines, "Summary", publicSummaryBody(summaryLine, reproductionAssessment));
    if (regressionPublicLine) {
      appendPublicSection(lines, "Regression provenance", regressionPublicLine);
    }
    if (rootCauseClusterBlock) {
      appendPublicSection(lines, "Root-cause cluster", rootCauseClusterBlock);
    }
    if (decisionPacketBlock) {
      appendPublicSection(lines, "Maintainer decision needed", decisionPacketBlock);
    }
    appendPublicSection(lines, "Next step", nextStepLine);
    if (securityReview.status !== "not_applicable" || securityReview.concerns.length > 0) {
      appendPublicSection(lines, "Security", securityLine);
    }
    const detailsBlock = collapsedDetailsBlock("Review details", reviewDetails);
    if (detailsBlock) lines.push("", detailsBlock);
    const labelDetailsBlock = collapsedDetailsBlock("Label changes", labelDetails);
    if (labelDetailsBlock) lines.push("", labelDetailsBlock);
    const evidenceDetailsBlock = collapsedDetailsBlock("Evidence reviewed", evidenceDetails);
    if (evidenceDetailsBlock) lines.push("", evidenceDetailsBlock);
    lines.push("", ...reviewWorkflowCallout());
    if (reviewHistoryBlock) lines.push("", REVIEW_HISTORY_RENDER_SLOT);
  }
  const freshness = reviewFreshnessText(markdown, revision);
  if (freshness) lines.push("", freshness);
  const publicBody = neutralizeReviewControlMarkers(lines.join("\n"));
  if (!reviewHistoryBlock) return publicBody;
  // The slot is always the renderer-appended last occurrence; report text earlier in
  // the body could mention the sentinel, and a plain replace would expand $-sequences.
  const slotIndex = publicBody.lastIndexOf(REVIEW_HISTORY_RENDER_SLOT);
  if (slotIndex < 0) return publicBody;
  return (
    publicBody.slice(0, slotIndex) +
    reviewHistoryBlock +
    publicBody.slice(slotIndex + REVIEW_HISTORY_RENDER_SLOT.length)
  );
}

function boundedPairSection(value: string, maxBytes: number): string {
  const suffix = "\n\n[Publication excerpt; full original retained in the stored review record.]";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const bytes = Buffer.from(value);
  let end = maxBytes - Buffer.byteLength(suffix);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8") + suffix;
}

export function renderReviewCommentFromReport(
  markdown: string,
  reason: CloseReason,
  options: ReviewCommentRenderOptions = {},
): string {
  const reviewDecision = reportReviewDecision(markdown);
  // Restricted reviews may post a comment but not act on it. The same finding
  // can occur in summaries, evidence, history and close prose, not just Security.
  if (
    !reportAllowsAutomation(markdown) &&
    (reviewDecision.securityReview.status === "needs_attention" ||
      reviewDecision.securityReview.concerns.length > 0)
  ) {
    return [
      "Codex review: a maintainer should review a possible security concern. Please discuss the details privately.",
      reviewVersionMarkerFromReport(markdown),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if (reviewDecision.independentReviews) {
    const reviews = reviewDecision.independentReviews;
    const readiness =
      frontMatterValue(markdown, "type") === "pull_request"
        ? pullRequestReviewReadinessFromReport(markdown, options.destination)
        : undefined;
    const conflicts = independentReviewConflicts(reviews);
    const history = reviewHistoryForRender(
      markdown,
      options.previousReviewCommentBody,
      options.destination,
    );
    const historyBlock = renderReviewHistorySection(history, options.destination);
    const combinedFindings = collapsedDetailsBlock("Combined attributed findings", [
      "Full review comments:",
      "",
      ...reviews.flatMap((review) => {
        const lines = review.decision.reviewFindings.map((finding) =>
          neutralizeReviewControlMarkers(
            neutralizeOwnedSectionSpoofing(
              reviewFindingSummaryLine({
                ...finding,
                title: `Reviewer ${review.reviewer}: ${finding.title}`,
              }),
            ),
          ),
        );
        return lines.length ? [boundedPairSection(lines.join("\n"), 5 * 1024)] : [];
      }),
      ...(reviews.every((review) => !review.decision.reviewFindings.length) ? ["None."] : []),
    ]);
    const body = [
      frontMatterValue(markdown, "review_status") === "complete"
        ? `Codex review: two independent reviews complete; readiness ${readiness?.state ?? "not applicable"}.`
        : "ClawSweeper review: did not complete due to Codex infrastructure failure.",
      "No model consolidation, consensus or semantic deduplication. Reviewer judgments remain attributed; close and work automation are disabled for this mode.",
      ...(readiness
        ? [
            "## Merge readiness",
            publicMergeReadinessBlock(
              readiness.state,
              "Both ordinary policies must pass; no generated consensus.",
              readiness.items.length,
              readiness.maintainerDecisionPending,
              readiness.headSha ?? "",
            ),
            "## Before merge",
            publicBeforeMergeBlock(readiness.items),
          ]
        : []),
      "## Typed disagreements",
      conflicts.length
        ? conflicts
            .map(
              (path) =>
                `- ${path}: ${reviews.map((review) => `Reviewer ${review.reviewer} = ${JSON.stringify(independentReviewValue(review.decision, path)) ?? "absent"}`).join("; ")}`,
            )
            .join("\n")
        : "None in the defined typed fields; this is not semantic agreement.",
      ...reviews.flatMap((review) => [
        `## Reviewer ${review.reviewer}`,
        `Requested model: ${review.requestedModel}. Executed model: unverified. Status: ${review.status}.`,
        renderReviewCommentFromReport(
          reportForIndependentReview(markdown, review),
          review.decision.closeReason,
          {
            ...(options.destination ? { destination: options.destination } : {}),
            suppressAutomationMarkers: true,
          },
        ),
      ]),
      combinedFindings,
      historyBlock,
      reviewFreshnessText(markdown, history.totalCompletedCycles + 1),
      ...(options.suppressAutomationMarkers || options.destination === "local-history"
        ? []
        : [reviewAutomationMarkersFromReport(markdown, readiness, options)]),
      options.destination === "local-history" ? "" : reviewVersionMarkerFromReport(markdown),
    ];
    let publicBody = body.filter(Boolean).join("\n\n");
    if (Buffer.byteLength(publicBody, "utf8") > 56 * 1024) {
      const checklist: string[] = [];
      let remaining = 6144;
      for (const item of readiness?.items ?? []) {
        let line = publicBeforeMergeBlock([item]);
        if (Buffer.byteLength(line) > 768)
          line = publicBeforeMergeBlock([
            {
              state: item.state,
              label: item.label,
              detail: Array.from(item.detail).slice(0, 120).join("") + "… See stored review.",
            },
          ]);
        if (Buffer.byteLength(line) > remaining) continue;
        checklist.push(line);
        remaining -= Buffer.byteLength(line) + 1;
      }
      if (readiness && checklist.length < readiness.items.length)
        checklist.push(
          "Resolve additional requirements in the stored review record before merging.",
        );
      publicBody = [
        body[0],
        "No model consolidation or consensus. Close and work automation are disabled for this mode.",
        readiness ? `## Merge readiness\n\n${readiness.state}` : "",
        ...(checklist.length ? ["## Before merge", checklist.join("\n")] : []),
        "Publication excerpts follow; full original decisions remain in the stored review record.",
        ...reviews.map((review) => {
          const decision = review.decision.maintainerDecision;
          return [
            `## Reviewer ${review.reviewer}`,
            `Requested model: ${review.requestedModel}. Executed model: unverified. Status: ${review.status}.`,
            "Publication excerpt; full original retained in the stored review record.",
            ...(decision?.required
              ? [
                  `Maintainer decision: ${publicInlineText(Array.from(decision.question).slice(0, 240).join(""))}`,
                ]
              : []),
          ].join("\n\n");
        }),
        combinedFindings,
        historyBlock,
        reviewFreshnessText(markdown, history.totalCompletedCycles + 1),
        ...(options.suppressAutomationMarkers || options.destination === "local-history"
          ? []
          : [reviewAutomationMarkersFromReport(markdown, readiness, options)]),
        options.destination === "local-history" ? "" : reviewVersionMarkerFromReport(markdown),
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    if (options.destination === "local-history" && !options.suppressAutomationMarkers) {
      const sha = readiness ? readiness.headSha : frontMatterValue(markdown, "main_sha");
      const reviewedAt = markerAttributeValue(frontMatterValue(markdown, "reviewed_at") ?? "");
      return `${publicBody}\n\n<!-- clawsweeper-verdict:local sha=${markerAttributeValue(sha ?? "unknown")} reviewed_at=${reviewedAt} -->`;
    }
    return publicBody;
  }
  if (reason === "oversized_pull_request") {
    return [
      renderCloseCommentFromReport(markdown, reason, targetProfile()),
      reviewVersionMarkerFromReport(markdown),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const decision = reviewDecision.decision;
  const reviewReadiness =
    frontMatterValue(markdown, "type") === "pull_request"
      ? pullRequestReviewReadinessFromReport(markdown, options.destination)
      : undefined;
  if (reviewReadiness?.normalizationFailed) {
    const reviewedHead = reviewReadiness.headSha
      ? `Reviewed head: \`${reviewReadiness.headSha}\`.`
      : "The exact reviewed head could not be recovered.";
    const body = [
      "Codex review: blocked before merge.",
      "",
      "## What this changes",
      "",
      "The generated review report could not be normalized safely.",
      "",
      "## Merge readiness",
      "",
      "**Blocked before merge.**",
      "",
      reviewedHead,
      "",
      "## Before merge",
      "",
      publicBeforeMergeBlock(reviewReadiness.items),
    ].join("\n");
    const markers = options.suppressAutomationMarkers
      ? ""
      : reviewAutomationMarkersFromReport(markdown, reviewReadiness);
    return [body, markers, reviewVersionMarkerFromReport(markdown)].filter(Boolean).join("\n\n");
  }
  const action = frontMatterValue(markdown, "action_taken");
  const showCloseComment =
    reason === "author_pr_budget_exceeded"
      ? action === "proposed_close" || action === "closed"
      : !reviewDecision.maintainerDecision?.required || reason === "unsponsored_feature_request";
  const body =
    decision === "close" && reason !== "none" && showCloseComment
      ? renderCloseCommentFromReport(markdown, reason, targetProfile(), {
          proposeDuplicateClose: true,
        })
      : renderKeepOpenCommentFromReport(markdown, options, reviewReadiness);
  if (options.destination === "local-history") {
    if (options.suppressAutomationMarkers) return body.trimEnd();
    // History needs the reviewed revision and time, without a hosted automation verdict.
    const sha = reviewReadiness ? reviewReadiness.headSha : frontMatterValue(markdown, "main_sha");
    const reviewedAt = markerAttributeValue(frontMatterValue(markdown, "reviewed_at") ?? "");
    return `${body.trimEnd()}\n\n<!-- clawsweeper-verdict:local sha=${markerAttributeValue(sha ?? "unknown")} reviewed_at=${reviewedAt} -->`;
  }
  const markers = options.suppressAutomationMarkers
    ? ""
    : reviewAutomationMarkersFromReport(markdown, reviewReadiness, options);
  return [body.trimEnd(), markers, reviewVersionMarkerFromReport(markdown)]
    .filter(Boolean)
    .join("\n\n");
}
