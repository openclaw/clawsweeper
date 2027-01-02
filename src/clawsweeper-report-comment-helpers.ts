import { reviewedRequiredChecks } from "./required-check-readiness.js";
import {
  oversizedPullRequestComment,
  parseOversizedPullRequestEvidence,
} from "./clawsweeper-oversized-pr-policy.js";
import type {
  AgentsPolicyStatus,
  CloseReason,
  Decision,
  Evidence,
  FixedPullRequest,
  GitInfo,
  ItemKind,
  LikelyOwner,
  MergeRiskOption,
  PublicBeforeMergeItem,
  ReviewCommentRenderOptions,
  PullRequestReviewReadiness,
  RegressionAssessment,
  ReviewFinding,
  ReviewRuntime,
  RootCauseClusterAssessment,
  PublicRegressionProvenance,
  SecurityReview,
} from "./clawsweeper-types.js";
import type { RealBehaviorProofPolicy } from "./clawsweeper-proof-policy.js";
import { reportRealBehaviorProofPolicy } from "./clawsweeper-proof-policy.js";
import { reportForIndependentReview } from "./review-record.js";
import { reportReviewDecision } from "./report-review-decision.js";
import {
  closeEvidenceLine,
  isBlockingFinding,
  isReportNoneList,
  likelyOwnerLines,
  normalizePublicReviewText,
  priorityLabel,
  publicConditionalProofRequest,
  publicRealBehaviorProofLine,
  publicReviewTextDiffers,
  publicReviewTextIsSame,
  reportRiskEntries,
  reviewFindingLocation,
  securityConcernDetailedLine,
  securityConcernLocation,
  securityReviewLine,
  sentence,
  stripListMarker,
  unprefixedFindingTitle,
} from "./clawsweeper-review-presentation.js";
import { validReviewLeaseIdentity } from "./review-comment-markers.js";
import {
  isRegressionAssessment,
  isPublicRegressionProvenance,
  isVerifiedRegressionProvenance,
  regressionAssessmentPublicLine,
  regressionProvenancePublicLine,
} from "./clawsweeper-regression-provenance.js";
import {
  appendReviewHistoryCycle,
  neutralizeReviewControlMarkers,
  parseReviewHistory,
  reviewHistoryCycleFromCommentBody,
  type ReviewHistoryCycle,
  type ReviewHistoryLedger,
} from "./review-history.js";
import {
  closeReviewLineFromDecision,
  closeReviewLineFromReport,
} from "./clawsweeper-report-context.js";
import { isIsoTimestamp, parseIsoMs } from "./iso-time.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  agentsPolicyStatusLine,
  collapsedDetailsBlock,
  neutralizeOwnedSectionSpoofing,
} from "./clawsweeper-report-helpers.js";
import { markdownLink, repoUrlFor } from "./clawsweeper-links.js";
import { requiresProofInPrBody, type RepositoryProfile } from "./repository-profiles.js";
import { formatReviewFreshnessTimestamp } from "./clawsweeper-status-presentation.js";
import { markdownRepository } from "./clawsweeper-repository-paths.js";
import { pullHeadShaFromReport } from "./clawsweeper-record-metadata.js";
import { nextStepAssessments } from "./clawsweeper-next-step.js";

export function beforeMergeItemNeedsAuthor(item: Pick<PublicBeforeMergeItem, "state" | "owner">) {
  return item.state === "needs-changes" || item.owner === "author";
}

function publicBeforeMergeItems(options: {
  reviewFailed: boolean;
  maintainerDecisionPending: boolean;
  proofPolicy: RealBehaviorProofPolicy;
  proofInBody: boolean;
  findings: readonly ReviewFinding[];
  securityReview: SecurityReview;
  risks: string;
  nextStepAssessment: Decision["nextStep"];
  patchQualityBlocked: boolean;
  requiredRatingSteps: readonly string[];
}) {
  const items: PublicBeforeMergeItem[] = [];
  const seen = new Map<string, PublicBeforeMergeItem>();
  const add = (
    label: string,
    detail: string,
    identity?: { distinctKey: string; location?: string },
    state: PublicBeforeMergeItem["state"] = "needs-changes",
    owner?: PublicBeforeMergeItem["owner"],
  ) => {
    const rawDetail = stripListMarker(detail);
    const cleanDetail = sentence(rawDetail);
    // Typed findings pass a distinct key (title and location) so independent
    // findings that share remediation wording are all kept; free-form guidance
    // still de-duplicates on the detail text across sections.
    const key = JSON.stringify([
      owner,
      identity?.location,
      normalizePublicReviewText(identity ? `${identity.distinctKey} ${cleanDetail}` : cleanDetail),
    ]);
    if (!cleanDetail || /^none[.!]?$/i.test(rawDetail) || isReportNoneList(cleanDetail)) return;
    const duplicate =
      seen.get(key) ??
      (!identity
        ? items.find(
            (item) => item.owner === owner && !publicReviewTextDiffers(item.detail, cleanDetail),
          )
        : undefined);
    if (duplicate) {
      if (state === "blocked") duplicate.state = "blocked";
      return duplicate;
    }
    const item = {
      label,
      detail: cleanDetail,
      state,
      ...(identity?.location ? { location: identity.location } : {}),
      ...(owner ? { owner } : {}),
    };
    seen.set(key, item);
    items.push(item);
    return item;
  };

  if (options.reviewFailed) {
    add(
      "Retry ClawSweeper review",
      "ClawSweeper must complete a fresh review before readiness is known.",
      undefined,
      "blocked",
    );
  }
  let runtimeProof: PublicBeforeMergeItem | undefined;
  if (!options.reviewFailed && options.proofPolicy.proofBlocksMerge) {
    runtimeProof = add(
      options.proofPolicy.needsContributorAction
        ? "Add real behavior proof"
        : "Resolve real behavior proof assessment",
      publicRealBehaviorProofLine(options.proofPolicy, options.proofInBody),
      undefined,
      "blocked",
    );
  }
  // P3 findings are advice: they stay in the Findings section but never gate merge.
  for (const finding of options.findings.filter(isBlockingFinding)) {
    const title = unprefixedFindingTitle(finding.title);
    add(
      `${title} (${priorityLabel(finding.priority)})`,
      typedBlockerDetail(finding.body, `Resolve ${title} before merge.`),
      {
        distinctKey: finding.title,
        location: reviewFindingLocation(finding),
      },
    );
  }
  for (const concern of options.securityReview.concerns) {
    add(
      `Resolve security concern: ${concern.title.trim()} (${concern.severity})`,
      typedBlockerDetail(concern.body, `Resolve ${concern.title.trim()} before merge.`),
      {
        distinctKey: `security ${concern.severity} ${concern.title}`,
        ...(concern.file ? { location: securityConcernLocation(concern) } : {}),
      },
      "blocked",
    );
  }
  if (
    options.securityReview.status === "needs_attention" &&
    options.securityReview.concerns.length === 0
  ) {
    add(
      "Resolve security review attention item",
      typedBlockerDetail(
        options.securityReview.summary,
        "Resolve the security review before merge.",
      ),
      undefined,
      "blocked",
    );
  }
  // Each `risks` entry is unresolved merge work; the prompt keeps settled points out.
  for (const risk of reportRiskEntries(options.risks)) {
    add("Resolve merge risk", risk, undefined, "blocked");
  }
  // The model owns next-step intent. A report without a typed next step fails closed.
  if (
    options.nextStepAssessment &&
    !Array.isArray(options.nextStepAssessment) &&
    options.nextStepAssessment.kind !== "none" &&
    options.nextStepAssessment.kind !== "author_hold"
  ) {
    const maintainerOwned = options.nextStepAssessment.kind === "maintainer";
    add(
      maintainerOwned ? "Await maintainer action" : "Complete next step",
      typedBlockerDetail(
        options.nextStepAssessment.text,
        "Complete the required follow-up from this review before merge.",
      ),
      undefined,
      maintainerOwned ? "blocked" : "needs-changes",
      maintainerOwned ? "maintainer" : undefined,
    );
  } else if (!options.reviewFailed && options.nextStepAssessment === undefined) {
    add(
      "Run a fresh ClawSweeper review",
      "This review report has no valid next-step record. Run a fresh exact-head review before merge.",
      undefined,
      "blocked",
    );
  }
  let upgradeProof: PublicBeforeMergeItem | undefined =
    options.proofPolicy.assessment.dataModelCompatibility === "insufficient"
      ? {
          state: "blocked",
          label: "Add data-model compatibility proof",
          proofAction: "provide_proof",
          detail:
            "The review found that existing stored data may not work after upgrade. Show that existing data still loads and works with this change.",
        }
      : undefined;
  const addRatingStep = (step?: string) => {
    if (
      upgradeProof &&
      (!step ||
        [
          upgradeProof.label,
          upgradeProof.detail,
          `${upgradeProof.label} ${upgradeProof.detail}`,
        ].some(
          (request) =>
            publicReviewTextIsSame(step, request) ||
            publicReviewTextIsSame(step, `${request} before merge`),
        ))
    ) {
      // The concrete proof item takes the place of this contributor-owned patch follow-up.
      upgradeProof.owner = "author";
    } else {
      add(
        "Improve patch quality",
        step ??
          "Address the low patch-quality rating before merge; see the review scores for what is holding it back.",
      );
    }
  };
  // A step that deduplicates against an existing item still counts as represented remediation.
  let ratingRemediationRepresented = false;
  for (const step of options.requiredRatingSteps) {
    const cleanStep = sentence(stripListMarker(step));
    if (!cleanStep || /^none[.!]?$/i.test(cleanStep) || isReportNoneList(cleanStep)) continue;
    ratingRemediationRepresented = true;
    addRatingStep(step);
  }
  // Keep a follow-up for a low patch rating with no recorded remediation.
  if (
    options.patchQualityBlocked &&
    !ratingRemediationRepresented &&
    !options.findings.some(isBlockingFinding) &&
    options.securityReview.concerns.length === 0
  ) {
    addRatingStep();
  }

  if (runtimeProof && upgradeProof && options.proofPolicy.needsContributorAction) {
    runtimeProof.label = "Show runtime behavior and upgrade compatibility";
    runtimeProof.detail = `Show that existing data still loads and works after upgrade. If the runtime evidence shows that too, use it for both checks. ${runtimeProof.detail}`;
    if (upgradeProof.owner) runtimeProof.owner = upgradeProof.owner;
    upgradeProof = undefined;
  }
  if (runtimeProof) {
    runtimeProof.proofAction =
      options.maintainerDecisionPending || !options.proofPolicy.needsContributorAction
        ? "ask_maintainer"
        : "provide_proof";
    runtimeProof.detail = publicConditionalProofRequest(
      runtimeProof.detail,
      options.maintainerDecisionPending,
    );
  }

  // Keep list entries out of free-text matching. Only exact contributor work
  // already represented by a finding or required rating step can cover them.
  if (Array.isArray(options.nextStepAssessment)) {
    const covered = new Set(
      items.filter((item) => item.state === "needs-changes").map((item) => item.detail),
    );
    for (const step of options.nextStepAssessment) {
      if (step.kind === "none" || step.kind === "author_hold") continue;
      const detail = sentence(
        typedBlockerDetail(
          stripListMarker(step.text),
          "Complete the required follow-up from this review before merge.",
        ),
      );
      if (step.kind === "maintainer") {
        items.push({
          state: "blocked",
          label: "Await maintainer action",
          detail,
          owner: "maintainer",
        });
      } else if (!covered.has(detail)) {
        items.push({ state: "needs-changes", label: "Complete next step", detail });
      }
    }
  }
  return { items, upgradeProof };
}

function typedBlockerDetail(detail: string, fallback: string): string {
  const text = stripListMarker(detail);
  return !text || /^(?:none|n\/a|not applicable)[.!]?$/i.test(text) ? fallback : detail;
}

function readinessState(
  items: readonly PublicBeforeMergeItem[],
  decisionPending: boolean,
): PullRequestReviewReadiness["state"] {
  return items.some((item) => item.state === "blocked")
    ? "blocked"
    : items.length
      ? decisionPending
        ? "blocked"
        : "needs-changes"
      : decisionPending
        ? "awaiting-maintainer"
        : "ready";
}

export function pullRequestReviewReadinessFromReport(
  markdown: string,
  destination: ReviewCommentRenderOptions["destination"] = "publication",
): PullRequestReviewReadiness {
  let headSha: string | null = null;
  try {
    const candidate = pullHeadShaFromReport(markdown);
    headSha = candidate && /^[0-9a-f]{40}$/i.test(candidate) ? candidate.toLowerCase() : null;
    const decision = reportReviewDecision(markdown);
    const reviewStatus = frontMatterValue(markdown, "review_status");
    if (decision.independentReviews) {
      const individual = decision.independentReviews.map((review) => ({
        review,
        readiness: pullRequestReviewReadinessFromReport(
          reportForIndependentReview(markdown, review),
          destination,
        ),
      }));
      const items = individual.flatMap(({ review, readiness }) =>
        readiness.items.map((item) => ({
          ...item,
          label: `Reviewer ${review.reviewer}: ${item.label}`,
        })),
      );
      for (const { review } of individual) {
        if (review.snapshotHash !== frontMatterValue(markdown, "item_snapshot_hash")) {
          items.push({
            state: "blocked",
            label: `Reviewer ${review.reviewer}: stale source`,
            detail: "Complete a fresh independent review of the current source snapshot.",
          });
        }
      }
      for (const step of nextStepAssessments(decision.nextStep)) {
        if (step.kind === "none") continue;
        items.push({
          state: step.kind === "required" ? "needs-changes" : "blocked",
          ...(step.kind === "maintainer" ? { owner: "maintainer" as const } : {}),
          label: "Reconcile independent review metadata",
          detail: step.text,
        });
      }
      const pending = individual.some(({ readiness }) => readiness.maintainerDecisionPending);
      return {
        headSha,
        items,
        state: readinessState(items, pending),
        maintainerDecisionPending: pending,
        normalizationFailed: individual.some(({ readiness }) => readiness.normalizationFailed),
      };
    }
    const decisionPending = Boolean(decision.maintainerDecision?.required);
    const rating = decision.prRating;
    const duplicateClose =
      decision.decision === "close" && decision.closeReason === "duplicate_or_superseded";
    const patchQualityBlocked =
      !duplicateClose &&
      decision.productReview.worthIt !== "no" &&
      (rating.patchTier === "F" || rating.patchTier === "D");
    const { items, upgradeProof } = publicBeforeMergeItems({
      reviewFailed: reviewStatus !== "complete",
      maintainerDecisionPending: decisionPending,
      proofPolicy: reportRealBehaviorProofPolicy(markdown),
      proofInBody: requiresProofInPrBody(markdownRepository(markdown)),
      findings: decision.reviewFindings,
      securityReview: decision.securityReview,
      risks: decision.risks,
      nextStepAssessment: decision.nextStep,
      patchQualityBlocked,
      requiredRatingSteps: patchQualityBlocked ? rating.nextSteps : [],
    });
    const block = (
      condition: boolean,
      label: string,
      detail: string,
      owner?: PublicBeforeMergeItem["owner"],
    ) => {
      if (condition) items.push({ state: "blocked", label, detail, ...(owner ? { owner } : {}) });
    };
    // Required results gate readiness. Only findings and explicit next steps assign work.
    const checkStart = items.length;
    const checks = reviewedRequiredChecks(markdown);
    block(
      checks === null,
      "Required checks unavailable",
      "A maintainer needs to verify the current check results and request a fresh review.",
      "maintainer",
    );
    for (const check of checks ?? []) {
      if (check.withdrawn) {
        block(
          true,
          "Passing review withdrawn",
          "A required check failed after review. A fresh review is needed.",
        );
      } else {
        const name = neutralizeOwnedSectionSpoofing(String(check.name).replace(/\s+/g, " "));
        const result =
          check.failed === null
            ? "has no verified result"
            : check.conclusion === "cancelled"
              ? "was canceled"
              : "did not pass";
        block(
          true,
          "Required check",
          `GitHub reports that ${name} ${result}. A maintainer needs to verify the current result and request a fresh review after the hold is resolved.`,
          "maintainer",
        );
      }
    }
    for (const item of items.slice(checkStart)) item.requiredCheck = true;
    const number = frontMatterValue(markdown, "number") ?? "";
    block(
      !headSha ||
        parseIsoMs(frontMatterValue(markdown, "reviewed_at")) === null ||
        (destination !== "local-history" &&
          (!/^[1-9]\d*$/.test(number) ||
            !Number.isSafeInteger(Number(number)) ||
            !validReviewLeaseIdentity(
              frontMatterValue(markdown, "review_lease_owner"),
              frontMatterValue(markdown, "review_lease_comment_id"),
            ))),
      "Bind the durable review identity",
      "Record the exact pull request, head, review time, and owned lease before publishing readiness.",
    );
    block(
      decision.confidence !== "high",
      "Resolve review confidence",
      "ClawSweeper must reach high confidence before merge readiness is known.",
    );
    block(
      decision.decision !== "keep_open",
      "Resolve review disposition",
      "Only a keep-open review can publish merge readiness.",
    );
    // An outstanding maintainer decision is the owner's work, not a defect in the
    // PR. It renders once under "Decision needed" and holds readiness through
    // `maintainerDecisionPending`; it is not a Before-merge item.
    const product = decision.productReview;
    block(
      product.worthIt === "no",
      "Product: not worth merging",
      product.reason || "The review found no user problem that justifies this change.",
    );
    // A maintainer decision packet already asks the owner; one blocker is enough.
    block(
      product.worthIt === "needs_maintainer" && !decisionPending,
      "Product call needed",
      product.reason || "An owner must decide whether this change belongs in the product.",
      "maintainer",
    );
    // The model owns the stored-data judgement; the host only shows its verdict.
    if (upgradeProof && product.worthIt !== "no" && !duplicateClose) items.push(upgradeProof);
    // The close path failed, not the patch. A maintainer decides between close and land.
    block(
      frontMatterValue(markdown, "action_taken") === "skipped_pr_close_coverage_proof",
      "Maintainer: close or keep this PR",
      "The review found that this PR may be superseded, but the close check did not confirm that the other PR covers all of its work. A maintainer must close this PR or confirm that it still has work to land.",
    );
    const correctness = decision.overallCorrectness;
    // P3 findings are advice; an incorrect verdict or queued repair backed only by them never gates merge.
    const advisoryOnly =
      decision.reviewFindings.length > 0 && !decision.reviewFindings.some(isBlockingFinding);
    if (
      correctness === "patch is incorrect" &&
      !advisoryOnly &&
      !items.some(beforeMergeItemNeedsAuthor)
    ) {
      items.push({
        state: "needs-changes",
        label: "Correct the reviewed patch",
        detail: typedBlockerDetail(
          rating.summary,
          "The review found the patch incorrect. See the merge readiness summary above for the reason.",
        ),
      });
    } else {
      block(
        reviewStatus === "complete" &&
          correctness !== "patch is correct" &&
          correctness !== "patch is incorrect",
        "Complete the correctness assessment",
        "Record a definitive patch correctness assessment before merge.",
      );
    }
    if (
      decision.workCandidate === "queue_fix_pr" &&
      !advisoryOnly &&
      !items.some(beforeMergeItemNeedsAuthor)
    ) {
      items.push({
        state: "needs-changes",
        label: "Complete the queued repair",
        detail: "Apply the queued review repair and run a fresh exact-head review before merge.",
      });
    }
    const authorHolds: PublicBeforeMergeItem[] = nextStepAssessments(decision.nextStep)
      .filter((step) => step.kind === "author_hold")
      .map((step) => ({
        state: "blocked",
        label: "Wait for the author",
        detail: sentence(
          stripListMarker(
            typedBlockerDetail(
              step.text,
              "Complete the required follow-up from this review before merge.",
            ),
          ),
        ),
        owner: "author",
      }));
    // Preserve scalar checklist ordering; compound holds follow all independent work.
    if (!Array.isArray(decision.nextStep)) items.push(...authorHolds);
    for (const entry of decision.provenance) {
      if (entry.verdict !== "overrides_without_reason") continue;
      items.push({
        state: "needs-changes",
        label: `Explain or restore the original intent of ${entry.area}`,
        detail: `${entry.introducedBy}: ${entry.originalReason || "reason not recorded"}`,
      });
    }
    if (Array.isArray(decision.nextStep)) items.push(...authorHolds);
    // A decision beside remaining work keeps the PR blocked, as before. Only a
    // decision with nothing else left is awaiting the maintainer.
    const state = readinessState(items, decisionPending);
    return {
      headSha,
      state,
      items,
      maintainerDecisionPending: decisionPending,
      normalizationFailed: false,
    };
  } catch {
    return {
      headSha,
      state: "blocked",
      maintainerDecisionPending: false,
      normalizationFailed: true,
      items: [
        {
          state: "blocked",
          label: "Regenerate malformed review report",
          detail:
            "Regenerate the ClawSweeper report and run a fresh exact-head review before merge.",
        },
      ],
    };
  }
}

function closeIntro(
  reason: CloseReason,
  profile: RepositoryProfile,
  notWorthMerging: boolean,
): string {
  switch (reason) {
    case "oversized_pull_request":
      return "Pull request exceeds the review size limit.";
    case "implemented_on_main":
      return "Thanks for the context here. I did a careful shell check against current `main`, and this is already implemented.";
    case "mostly_implemented_on_main":
      return "Thanks for the context here. I did a careful shell check against current `main`, and the useful part of this older PR is already implemented there.";
    case "cannot_reproduce":
      return "Thanks for the report.";
    case "clawhub":
      return `Thanks for the idea. I checked the current extension path, and this is a better fit for ${markdownLink("ClawHub.com", profile.communityUrl ?? "https://clawhub.ai/")} than OpenClaw core.`;
    case "duplicate_or_superseded":
      return "Thanks for the context here. I swept through the related work, and this is now duplicate or superseded.";
    case "low_signal_unmergeable_pr":
      return "Thanks for the contribution. I reviewed the branch, and this PR is not a good landing base for OpenClaw.";
    case "stalled_unproven_pr":
      if (notWorthMerging)
        return "Thanks for the contribution. The review recommends against merging this PR.";
      return "Thanks for the contribution. This PR still needs the requested real-behavior proof, and the branch has been idle since that ask.";
    case "abandoned_pr":
      return "Thanks for the contribution. This PR has been inactive for a while and still is not in a landable state.";
    case "unconfirmed_product_direction":
      return "Thanks for the contribution. ClawSweeper proposes closing this for now: the implementation may be reasonable, but passing review and proof does not establish that OpenClaw should add this product surface.";
    case "unsponsored_feature_request":
      return "Thanks for sharing this idea. The proposed product direction still needs maintainer sponsorship.";
    case "author_pr_budget_exceeded":
      return "Thanks for the contribution. The author is over the repository's open-PR budget, and this is the lowest-signal PR.";
    case "stale_version_bug":
      return "Thanks for the report. This was filed against an older version, and the relevant code has changed substantially since then.";
    case "obsolete_fix_pr":
      return "Thanks for the contribution. The target code has since been rewritten or removed on `main`, so this fix no longer applies in its original form.";
    case "not_actionable_in_repo":
      return "Thanks for writing this up. I checked the repo boundary, and this lives outside the OpenClaw source shell.";
    case "incoherent":
      return "Thanks for the note. I could not crack enough detail here to turn it into a concrete OpenClaw code or docs action.";
    case "stale_insufficient_info":
      return "Thanks for the report. I checked current `main`, but this shell is missing enough reproduction detail to verify a current bug.";
    case "none":
      return "Thanks for the context here. The review recommends closure based on the evidence below.";
  }
}

function closeOutro(
  reason: CloseReason,
  canonicalLinks: readonly string[],
  profile: RepositoryProfile,
  proposeDuplicateClose: boolean,
  notWorthMerging: boolean,
  actionTaken?: string,
  kind?: ItemKind,
): string {
  if (kind === "pull_request" && actionTaken === "skipped_same_author_pair") {
    const nextStep = canonicalLinks.length
      ? `Please continue the discussion in ${formatCanonicalLinks(canonicalLinks)}.`
      : "If the review missed something, add the missing evidence here and ask for another review.";
    return `ClawSweeper recommends closing this PR but left it open because your related issue was still open. ${nextStep}`;
  }
  const outcome =
    actionTaken === "closed"
      ? "This item was closed."
      : "This review recommends closure, subject to final checks.";
  switch (reason) {
    case "implemented_on_main":
    case "mostly_implemented_on_main":
    case "not_actionable_in_repo":
      return outcome;
    case "clawhub":
      return `${outcome} Please upload or publish it through ${markdownLink("ClawHub.com", profile.communityUrl ?? "https://clawhub.ai/")} so it can live as an installable ClawHub package instead of a bundled OpenClaw core change.`;
    case "duplicate_or_superseded":
      if (proposeDuplicateClose) {
        return canonicalLinks.length
          ? `The same work is tracked in ${formatCanonicalLinks(canonicalLinks)}. ${outcome} Please continue the discussion there.`
          : outcome;
      }
      return canonicalLinks.length
        ? `So I’m closing this here and keeping the remaining discussion on ${formatCanonicalLinks(canonicalLinks)}.`
        : "So I’m closing this here because the remaining work is already tracked in the canonical issue.";
    case "low_signal_unmergeable_pr":
      return `${outcome} A new narrow PR that carries only the useful part is welcome.`;
    case "stalled_unproven_pr":
      if (notWorthMerging) return outcome;
      return `${outcome} If this PR is closed, reopen it or open a fresh PR with real-behavior proof (a live run, logs, or a reproducible validation transcript) for another review.`;
    case "abandoned_pr":
      return `${outcome} If you pick the work back up, push a rebased branch with green checks. You can reopen a closed PR or open a fresh one for review.`;
    case "unconfirmed_product_direction":
      return "This is a proposal only until the separate default-off apply policy is enabled and all live maintainer-signal checks pass. A maintainer can sponsor the direction, request a narrower version, or apply `clawsweeper:human-review` to keep it open.";
    case "unsponsored_feature_request": {
      const archiveOutcome =
        actionTaken === "closed"
          ? "ClawSweeper archived this idea. A maintainer can reopen this issue to sponsor it."
          : actionTaken === "skipped_protected_label"
            ? "A protected label kept this issue open. A maintainer can sponsor the idea here."
            : "ClawSweeper recommends archiving this request until a maintainer sponsors the idea.";
      return `${archiveOutcome} When the idea fits an extension, ${markdownLink("ClawHub.com", profile.communityUrl ?? "https://clawhub.ai/")} remains the self-serve path.`;
    }
    case "author_pr_budget_exceeded":
      if (notWorthMerging)
        return `${outcome} Finishing or closing other open PRs frees review budget.`;
      return `${outcome} Finishing or closing other open PRs frees review budget. If this PR is closed, it can be reopened once the author is under budget or when real behavior proof is added.`;
    case "stale_version_bug":
      return "Please retest on the current release. If the problem still reproduces, add a fresh reproduction with the current version and this issue will be reopened.";
    case "obsolete_fix_pr":
      return "If the original problem still reproduces on current `main`, a fresh PR against the current code is very welcome.";
    default:
      return "";
  }
}

function closeClawHubHandoffBlock(reason: CloseReason): string {
  if (reason !== "clawhub") return "";
  return [
    "If you want to carry this forward, package it as a self-serve ClawHub item rather than a core patch:",
    "",
    "- Scope: choose the smallest skill, plugin, provider, channel, bundle, or MCP integration that matches the requested capability.",
    "- Checklist: include package metadata/manifest, entrypoint, required permissions, secrets/config notes, install/update docs, example usage, and a smoke test or proof command.",
    "- Boundary: ClawSweeper will not open a ClawHub issue or PR, create a tracking issue, or publish the package automatically; the contributor should create that ClawHub work separately.",
  ].join("\n");
}

function issueOrPullReferenceNumbers(value: string): string[] {
  return [
    ...value.matchAll(
      /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/(\d+)|#(\d+)\b/g,
    ),
  ].map((match) => match[1] ?? match[2] ?? "");
}

function issueOrPullReferenceUrls(value: string): string[] {
  return [
    ...value.matchAll(
      /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+/g,
    ),
  ].map((match) => match[0]);
}

function itemPublicUrl(
  item: { repo?: string; kind?: ItemKind; number?: number } | undefined,
  profile: RepositoryProfile,
): string {
  if (!item?.number || !Number.isInteger(item.number) || item.number <= 0) return "";
  return repoUrlFor(
    item.repo ?? profile.targetRepo,
    `/${item.kind === "pull_request" ? "pull" : "issues"}/${item.number}`,
  );
}

function addsIssueOrPullReference(candidate: string, summaryLine: string): boolean {
  const summaryRefs = new Set(issueOrPullReferenceNumbers(summaryLine));
  return issueOrPullReferenceNumbers(candidate).some((ref) => ref && !summaryRefs.has(ref));
}

function duplicateCanonicalTexts(options: {
  reason: CloseReason;
  bestSolutionLine: string;
  evidence: Evidence[];
}): string[] {
  if (options.reason !== "duplicate_or_superseded") return [];
  return [
    options.bestSolutionLine,
    ...options.evidence
      .filter((entry) => /\b(?:canonical|duplicate|superseded|implementation)\b/i.test(entry.label))
      .map((entry) => sentence(entry.detail)),
  ];
}

function duplicateCanonicalLinks(candidates: string[], currentItemUrl: string): string[] {
  return [...new Set(candidates.flatMap(issueOrPullReferenceUrls))].filter(
    (url) => url !== currentItemUrl,
  );
}

function duplicateCanonicalPathLine(candidates: string[], summaryLine: string): string {
  const canonical =
    candidates.find((candidate) => candidate && addsIssueOrPullReference(candidate, summaryLine)) ??
    candidates.find((candidate) => candidate && publicReviewTextDiffers(candidate, summaryLine));
  return canonical ? `Canonical path: ${canonical}` : "";
}

function formatCanonicalLinks(links: readonly string[]): string {
  if (links.length <= 1) return links[0] ?? "the canonical issue";
  if (links.length === 2) return `${links[0]} and ${links[1]}`;
  return `${links.slice(0, -1).join(", ")}, and ${links[links.length - 1]}`;
}

function renderCloseComment(
  options: {
    reason: CloseReason;
    summary: string;
    bestSolution?: string;
    notWorthMerging: boolean;
    reproductionAssessment?: string;
    solutionAssessment?: string;
    agentsPolicyStatus?: AgentsPolicyStatus | undefined;
    evidence: Evidence[];
    likelyOwners?: LikelyOwner[];
    fixedPullRequest?: FixedPullRequest | null;
    regressionAssessment?: RegressionAssessment | null;
    regressionProvenance?: PublicRegressionProvenance | null;
    securityReview?: SecurityReview;
    rootCauseCluster?: RootCauseClusterAssessment;
    reviewLine: string;
    currentItem?: { repo?: string; kind?: ItemKind; number?: number } | undefined;
    proposeDuplicateClose?: boolean;
    actionTaken?: string | undefined;
  },
  profile: RepositoryProfile,
): string {
  const evidence = options.evidence.slice(0, 6).map((entry) => closeEvidenceLine(entry, profile));
  const likelyOwners = likelyOwnerLines(options.likelyOwners ?? [], profile);
  const summaryLine = sentence(options.summary);
  const lines = [closeIntro(options.reason, profile, options.notWorthMerging)];
  const leadWithReproduction = options.reason === "cannot_reproduce";
  if (leadWithReproduction && options.reproductionAssessment) {
    lines.push("", sentence(options.reproductionAssessment));
  }
  lines.push("", summaryLine);
  if (options.fixedPullRequest?.confidence === "high") {
    lines.push(
      "",
      `The review identified a likely fix in this merged PR: ${markdownLink(
        `#${options.fixedPullRequest.number}: ${options.fixedPullRequest.title}`,
        options.fixedPullRequest.url,
      )}.`,
    );
  }
  const regressionProvenanceLine = regressionProvenancePublicLine(
    options.regressionProvenance,
    options.regressionAssessment,
  );
  const regressionAssessmentLine = regressionAssessmentPublicLine(options.regressionAssessment, {
    predecessorAttributed: options.regressionProvenance?.evidenceType === "rewrite_equivalent",
  });
  if (regressionProvenanceLine) lines.push("", regressionProvenanceLine);
  if (regressionAssessmentLine && !isVerifiedRegressionProvenance(options.regressionProvenance)) {
    lines.push("", regressionAssessmentLine);
  }
  const cluster = options.rootCauseCluster;
  const rootCauseCluster = publicRootCauseClusterBlock(cluster);
  if (rootCauseCluster) lines.push("", "**Root-cause cluster**", rootCauseCluster);
  const bestSolutionLine = sentence(options.bestSolution ?? "");
  const canonicalRef =
    options.reason === "duplicate_or_superseded" &&
    cluster?.confidence === "high" &&
    (cluster.currentItemRelationship === "duplicate" ||
      cluster.currentItemRelationship === "superseded")
      ? cluster.canonicalRef
      : null;
  const candidates = canonicalRef ? [] : duplicateCanonicalTexts({ ...options, bestSolutionLine });
  const canonicalLinks = canonicalRef
    ? [canonicalRef]
    : duplicateCanonicalLinks(candidates, itemPublicUrl(options.currentItem, profile));
  const canonicalPathLine = options.notWorthMerging
    ? ""
    : duplicateCanonicalPathLine(candidates, summaryLine);
  if (canonicalPathLine) lines.push("", canonicalPathLine);
  const details: string[] = [];
  if (
    !options.notWorthMerging &&
    bestSolutionLine &&
    publicReviewTextDiffers(bestSolutionLine, summaryLine)
  ) {
    details.push("Best possible solution:", "", bestSolutionLine);
  }
  appendReviewQuestionDetails(
    details,
    leadWithReproduction ? undefined : options.reproductionAssessment,
    options.solutionAssessment,
  );
  if (options.securityReview) {
    details.push("", "Security review:", "", securityReviewLine(options.securityReview));
    if (options.securityReview.concerns.length) {
      details.push("", ...options.securityReview.concerns.map(securityConcernDetailedLine));
    }
  }
  const agentsPolicyLine = agentsPolicyStatusLine(options.agentsPolicyStatus);
  if (agentsPolicyLine) details.push("", agentsPolicyLine);
  if (evidence.length) details.push("", "What I checked:", "", ...evidence);
  if (likelyOwners.length) details.push("", "Likely related people:", "", ...likelyOwners);

  const clawhubHandoff = closeClawHubHandoffBlock(options.reason);
  if (clawhubHandoff) lines.push("", "**ClawHub handoff**", clawhubHandoff);
  const outro = closeOutro(
    options.reason,
    canonicalLinks,
    profile,
    options.proposeDuplicateClose === true,
    options.notWorthMerging,
    options.actionTaken,
    options.currentItem?.kind,
  );
  if (outro) lines.push("", outro);
  if (options.reviewLine) details.push("", options.reviewLine);
  const detailsBlock = collapsedDetailsBlock("Review details", details);
  if (detailsBlock) lines.push("", detailsBlock);

  return lines.join("\n");
}

export function renderCloseCommentFromReport(
  markdown: string,
  reason: CloseReason,
  profile: RepositoryProfile,
  options: { proposeDuplicateClose?: boolean } = {},
): string {
  if (reason === "oversized_pull_request") {
    const size = parseOversizedPullRequestEvidence(
      frontMatterValue(markdown, "oversized_pull_request"),
    );
    return size
      ? oversizedPullRequestComment(size, frontMatterValue(markdown, "action_taken") === "closed")
      : "";
  }
  const decision = reportReviewDecision(markdown);
  return neutralizeReviewControlMarkers(
    renderCloseComment(
      {
        reason,
        summary: decision.summary,
        bestSolution: decision.bestSolution,
        notWorthMerging: decision.productReview.worthIt === "no",
        reproductionAssessment: decision.reproductionAssessment,
        solutionAssessment: decision.solutionAssessment,
        agentsPolicyStatus: decision.agentsPolicyStatus,
        evidence: decision.evidence,
        likelyOwners: decision.likelyOwners,
        fixedPullRequest: decision.fixedPullRequest ?? null,
        regressionAssessment: decision.regressionAssessment,
        regressionProvenance: decision.regressionProvenance,
        securityReview: decision.securityReview,
        rootCauseCluster: decision.rootCauseCluster,
        reviewLine: closeReviewLineFromReport(markdown, profile),
        actionTaken: frontMatterValue(markdown, "action_taken"),
        ...options,
        currentItem: {
          repo: markdownRepository(markdown),
          number: Number(frontMatterValue(markdown, "number")),
          kind: (frontMatterValue(markdown, "type") as ItemKind | undefined) ?? "issue",
        },
      },
      profile,
    ),
  );
}

export function normalizeComment(
  decision: Decision,
  git: GitInfo,
  runtime: Pick<ReviewRuntime, "model" | "reasoningEffort"> | undefined,
  item: { repo?: string; kind?: ItemKind; number?: number } | undefined,
  profile: RepositoryProfile,
): string {
  if (decision.closeReason === "oversized_pull_request") {
    const size = parseOversizedPullRequestEvidence(decision.oversizedPullRequest);
    return size ? oversizedPullRequestComment(size) : "";
  }
  return renderCloseComment(
    {
      reason: decision.closeReason,
      summary: decision.summary,
      bestSolution: decision.bestSolution,
      notWorthMerging: decision.productReview.worthIt === "no",
      reproductionAssessment: decision.reproductionAssessment,
      solutionAssessment: decision.solutionAssessment,
      agentsPolicyStatus: decision.agentsPolicyStatus,
      evidence: decision.evidence,
      likelyOwners: decision.likelyOwners,
      fixedPullRequest: decision.fixedPullRequest ?? null,
      regressionAssessment: isRegressionAssessment(decision.regressionAssessment)
        ? decision.regressionAssessment
        : null,
      regressionProvenance: isPublicRegressionProvenance(decision.regressionProvenance)
        ? decision.regressionProvenance
        : null,
      securityReview: decision.securityReview,
      rootCauseCluster: decision.rootCauseCluster,
      reviewLine: closeReviewLineFromDecision(decision, git, runtime, profile),
      currentItem: item,
    },
    profile,
  );
}

export function appendPublicSection(lines: string[], heading: string, body: string): void {
  lines.push(`**${heading}**`, body, "");
}

export function appendHeadingSection(lines: string[], heading: string, body: string): void {
  lines.push(`## ${heading}`, "", body, "");
}

export function publicChecklistText(value: string): string {
  // Flatten line breaks (with their surrounding layout indentation) only; interior
  // runs of spaces inside commands, quoted arguments, and paths stay exact.
  return value
    .replace(/<(?=[a-z/!?])/gi, "&lt;")
    .replace(/[ \t]*(?:\r?\n|\r)+[ \t]*/g, " ")
    .trim();
}

export function publicInlineCode(value: string): string {
  return `\`${publicChecklistText(value).replaceAll("`", "'")}\``;
}

function publicChecklistLabel(value: string): string {
  return publicChecklistText(value)
    .replace(/\\/g, "\\\\")
    .replace(/([*_`[\]])/g, "\\$1");
}

export function publicBeforeMergeBlock(items: readonly PublicBeforeMergeItem[]): string {
  if (items.length === 0) return "None.";
  return items
    .map(
      (item) =>
        `- [ ] **${publicChecklistLabel(item.label)}** - ${publicChecklistText(item.detail)}${item.location ? ` ${publicInlineCode(item.location)}` : ""}`,
    )
    .join("\n");
}

export function publicRootCauseClusterBlock(
  cluster: RootCauseClusterAssessment | undefined,
): string {
  if (
    !cluster ||
    cluster.confidence !== "high" ||
    !cluster.canonicalRef ||
    cluster.members.length === 0 ||
    ["independent", "security_route", "needs_human"].includes(cluster.currentItemRelationship)
  ) {
    return "";
  }
  const visibleMembers = cluster.members.slice(0, 5);
  const memberLines = visibleMembers.map(
    (member) => `- \`${member.relationship}\`: ${member.ref} - ${sentence(member.reason)}`,
  );
  if (cluster.members.length > visibleMembers.length) {
    memberLines.push(`- ${cluster.members.length - visibleMembers.length} more in the report.`);
  }
  return [
    `Relationship: \`${cluster.currentItemRelationship}\``,
    `Canonical: ${cluster.canonicalRef}`,
    `Summary: ${sentence(cluster.summary)}`,
    "",
    "Members:",
    ...memberLines,
    "",
    "These related items are listed for context. Any action on an item requires its own checks.",
  ].join("\n");
}

function publicReproducibilityLine(reproductionAssessment: string): string {
  const assessmentLine = sentence(reproductionAssessment);
  if (!assessmentLine) return "";
  const match = assessmentLine.match(
    /^(yes|no|unclear|not applicable)(?:\s*[,.:;]\s*|\s+[-–—]\s+|$)/i,
  );
  if (!match) return `Reproducibility: ${assessmentLine}`;
  const status = match[1]?.toLowerCase() ?? "";
  const detail = sentence(assessmentLine.slice(match[0].length));
  return `Reproducibility: ${status}.${detail ? ` ${detail}` : ""}`;
}

export function publicSummaryBody(summaryLine: string, reproductionAssessment: string): string {
  return [summaryLine, publicReproducibilityLine(reproductionAssessment)]
    .filter(Boolean)
    .join("\n\n");
}

export function publicMergeRiskLine(
  risks: string,
  nextStepLine: string,
  bestSolutionLine: string,
  options: readonly MergeRiskOption[],
): string {
  if (isReportNoneList(risks)) return "";
  if (publicReviewTextIsSame(risks, nextStepLine)) return "";
  if (bestSolutionLine && publicReviewTextIsSame(risks, bestSolutionLine)) return "";
  const choices = options.length
    ? mergeRiskOptionsLines(options)
    : mergeRiskFallbackOptionsLines(bestSolutionLine, nextStepLine);
  return choices.length ? ["**Maintainer options:**", ...choices].join("\n") : "";
}

function mergeRiskFallbackOptionsLines(bestSolutionLine: string, nextStepLine: string): string[] {
  const recommended = sentence(bestSolutionLine) || sentence(nextStepLine);
  const instruction = recommended || "Decide whether the merge risk is acceptable before merging.";
  return mergeRiskOptionsLines([
    {
      title: "Decide the mitigation before merge",
      body: instruction,
      category: "fix_before_merge",
      recommended: false,
    },
    {
      title: "Pause or close",
      body: "Do not merge this PR until maintainers decide whether the risk is worth taking.",
      category: "pause_or_close",
      recommended: false,
    },
  ]);
}

function mergeRiskOptionsLines(options: readonly MergeRiskOption[]): string[] {
  return options.flatMap((option, index) => [
    `${index + 1}. **${option.title}${option.recommended ? " (recommended)" : ""}**  `,
    `   ${option.body}`,
  ]);
}

export function appendReviewQuestionDetails(
  details: string[],
  reproductionAssessment: string | undefined,
  solutionAssessment: string | undefined,
): void {
  const append = (heading: string, body: string) => {
    if (details.length) details.push("");
    details.push(heading, "", body);
  };
  const reproductionLine = sentence(reproductionAssessment ?? "");
  if (reproductionLine) {
    append("Do we have a high-confidence way to reproduce the issue?", reproductionLine);
  }
  const solutionLine = sentence(solutionAssessment ?? "");
  if (solutionLine) {
    append("Is this the best way to solve the issue?", solutionLine);
  }
}

function reviewWorkflowLines(): string[] {
  return [
    "- ClawSweeper keeps one durable marker-backed review comment per issue or PR.",
    "- Re-runs edit this comment so the latest verdict, findings, and automation markers stay together instead of adding duplicate bot comments.",
    "- A fresh review can be triggered by eligible `@clawsweeper re-review` comments, exact-item GitHub events, scheduled/background review runs, or manual workflow dispatch.",
    "- PR/issue authors and users with repository write access can comment `@clawsweeper re-review` or `@clawsweeper re-run` on an open PR or issue to request a fresh review only.",
    "- Maintainers can also comment `@clawsweeper review` to request a fresh review only.",
    "- Fresh-review commands do not start repair, autofix, rebase, CI repair, or automerge; those execution lanes are retired.",
    "- Maintainers can comment `@clawsweeper explain` to ask for more context, or `@clawsweeper stop` to stop active automation.",
  ];
}

export function reviewWorkflowCallout(): string[] {
  return [collapsedDetailsBlock("How this review workflow works", reviewWorkflowLines()), ""];
}

// PR comments keep the workflow to one line inside the collapsed details; issue
// comments keep the full callout.
export function reviewWorkflowSummaryLine(): string {
  return "ClawSweeper edits this one comment on every review. Comment `@clawsweeper re-review` for a fresh review only. Repair and merge execution lanes are retired.";
}

export function reviewFreshnessText(markdown: string, revision?: number): string {
  const timestamp = formatReviewFreshnessTimestamp(frontMatterValue(markdown, "reviewed_at"));
  if (!timestamp) return "";
  const revisionSuffix = revision !== undefined && revision >= 2 ? ` (Revision ${revision})` : "";
  return `_Reviewed ${timestamp}${revisionSuffix}._`;
}

export const REVIEW_HISTORY_RENDER_SLOT = "CLAWSWEEPER_REVIEW_HISTORY_RENDER_SLOT";

export function reviewCheckpoint(
  markdown: string,
  readiness: PullRequestReviewReadiness,
  earlier: readonly ReviewHistoryCycle[],
): string | undefined {
  const reviewedAt = frontMatterValue(markdown, "reviewed_at") ?? "";
  if (
    earlier.length < 2 ||
    !readiness.headSha ||
    /^0+$/.test(readiness.headSha) ||
    readiness.normalizationFailed ||
    !isIsoTimestamp(reviewedAt, { allowOffset: true }) ||
    frontMatterValue(markdown, "review_status") !== "complete"
  )
    return;
  const decision = reportReviewDecision(markdown);
  if (decision.decision !== "keep_open" || !decision.reviewFindings.some(isBlockingFinding)) return;

  const heads = new Set([readiness.headSha]);
  let before = Date.parse(reviewedAt);
  for (const cycle of earlier.toReversed()) {
    if (
      !/^[0-9a-f]{40}$/i.test(cycle.sha) ||
      /^0+$/.test(cycle.sha) ||
      !isIsoTimestamp(cycle.reviewedAt, { allowOffset: true }) ||
      Date.parse(cycle.reviewedAt) >= before ||
      ![
        "needs changes before merge.",
        "blocked before merge.",
        "needs real behavior proof before merge.",
      ].includes(cycle.verdict) ||
      !cycle.findings.some((title) => /^\[P[0-2]\] \S/.test(title))
    )
      break;
    before = Date.parse(cycle.reviewedAt);
    heads.add(cycle.sha.toLowerCase());
    if (heads.size >= 3)
      return "Consecutive reviews found P0–P2 patch blockers across at least 3 distinct commits.";
  }
}

export function reviewHistoryForRender(
  markdown: string,
  previousReviewCommentBody: string | undefined,
  destination: ReviewCommentRenderOptions["destination"] = "publication",
): ReviewHistoryLedger {
  if (destination !== "local-history" && frontMatterValue(markdown, "type") !== "pull_request") {
    return { cycles: [], totalCompletedCycles: 0 };
  }
  const body = previousReviewCommentBody ?? "";
  if (!body.trim()) return { cycles: [], totalCompletedCycles: 0 };
  const history = parseReviewHistory(body);
  const previousCycle = reviewHistoryCycleFromCommentBody(body);
  if (!previousCycle) return history;
  const reviewedAt = frontMatterValue(markdown, "reviewed_at");
  if (
    reviewedAt &&
    (previousCycle.reviewedAt === reviewedAt ||
      Date.parse(previousCycle.reviewedAt) === Date.parse(reviewedAt))
  ) {
    return history;
  }
  return appendReviewHistoryCycle(history, previousCycle);
}

export function reviewHistoryForStaleComment(
  previousReviewCommentBody: string | undefined,
): ReviewHistoryLedger {
  const body = previousReviewCommentBody ?? "";
  const history = parseReviewHistory(body);
  return appendReviewHistoryCycle(history, reviewHistoryCycleFromCommentBody(body));
}
