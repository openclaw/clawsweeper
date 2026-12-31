import { prStatusLabelForKind, prStatusLabelKindFromReport } from "./clawsweeper-label-policy.js";
import { asRecord } from "./value-coerce.js";
import { reportReviewDecision } from "./report-review-decision.js";
import { reportAllowsAutomation } from "./manual-publication-policy.js";
import { validReviewLeaseIdentity, type NeedsHumanHold } from "./review-comment-markers.js";
import { markerAttributeValue } from "./clawsweeper-review-comment-identity.js";
import type {
  PullRequestReviewMarkerState,
  PullRequestReviewReadiness,
  ReviewCommentRenderOptions,
} from "./clawsweeper-types.js";
import { parseIsoMs } from "./iso-time.js";
import { frontMatterValue } from "./report-front-matter.js";
import { pullHeadShaFromReport } from "./clawsweeper-record-metadata.js";
import { pullRequestReviewReadinessFromReport } from "./clawsweeper-report-comment-helpers.js";
import { reportRealBehaviorProofPolicy } from "./clawsweeper-proof-policy.js";
import { nextStepAssessments } from "./clawsweeper-next-step.js";

function canonicalReviewTimestamp(value: string | undefined): string | null {
  const parsed = parseIsoMs(value);
  return parsed === null ? null : new Date(parsed).toISOString();
}

export function reviewVersionMarkerFromReport(markdown: string): string {
  const itemKind = frontMatterValue(markdown, "type");
  if (itemKind !== "issue" && itemKind !== "pull_request") return "";
  const number = frontMatterValue(markdown, "number") ?? "";
  const itemNumber = Number(number);
  if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(itemNumber) || itemNumber <= 0) {
    return "";
  }
  const reviewedAt = canonicalReviewTimestamp(frontMatterValue(markdown, "reviewed_at"));
  if (!reviewedAt) return "";
  const reportHeadSha = pullHeadShaFromReport(markdown);
  if (itemKind === "pull_request" && !/^[0-9a-f]{40}$/i.test(reportHeadSha ?? "")) return "";
  const headSha = reportHeadSha ?? "na";
  const sourceRevision = frontMatterValue(markdown, "item_source_revision") ?? "unknown";
  const leaseOwner = frontMatterValue(markdown, "review_lease_owner") ?? "unknown";
  const leaseCommentId = frontMatterValue(markdown, "review_lease_comment_id") ?? "unknown";
  const branch = itemKind === "issue" && frontMatterValue(markdown, "target_branch");
  const attrs = [
    `item=${markerAttributeValue(number)}`,
    `reviewed_at=${markerAttributeValue(reviewedAt)}`,
    `sha=${markerAttributeValue(headSha)}`,
    `source_revision=${markerAttributeValue(sourceRevision)}`,
    `lease_owner=${markerAttributeValue(leaseOwner)}`,
    `lease_comment_id=${markerAttributeValue(leaseCommentId)}`,
    ...(branch ? [`target_branch=${markerAttributeValue(branch)}`] : []),
    "v=1",
  ].join(" ");
  return `<!-- clawsweeper-review-version ${attrs} -->`;
}

export function blockedAuthorHandback(
  readiness: PullRequestReviewReadiness,
  options: ReviewCommentRenderOptions,
): boolean {
  const previous = options.previousReviewIdentity;
  return (
    readiness.state === "blocked" &&
    !readiness.normalizationFailed &&
    (options.prStatusKind === "waiting_on_author" ||
      options.prStatusKind === "actively_grinding" ||
      options.prStatusKind === "needs_proof") &&
    (readiness.items.some((item) => item.proofAction === "provide_proof") ||
      (readiness.items.some((item) => item.requiredCheck) &&
        readiness.items.some((item) => item.state === "needs-changes" && !item.requiredCheck))) &&
    Boolean(
      previous?.headSha &&
      (previous.headSha === readiness.headSha ? previous.priorHead : previous.assignedToMaintainer),
    )
  );
}

export function reviewAutomationMarkersFromReport(
  markdown: string,
  precomputedReadiness?: PullRequestReviewReadiness,
  options: ReviewCommentRenderOptions = {},
): string {
  if (!reportAllowsAutomation(markdown)) return "";
  const itemKind = frontMatterValue(markdown, "type");
  const reviewed = reportReviewDecision(markdown);
  if (itemKind === "issue") {
    const decision = reviewed.decision;
    const closeReason = reviewed.closeReason;
    if (decision !== "close" || closeReason !== "unsponsored_feature_request") return "";
    const reportReviewedAt = frontMatterValue(markdown, "reviewed_at");
    const reviewedAt = canonicalReviewTimestamp(reportReviewedAt) ?? reportReviewedAt ?? "unknown";
    const attrs = [
      `item=${markerAttributeValue(frontMatterValue(markdown, "number") ?? "unknown")}`,
      `confidence=${markerAttributeValue(reviewed.confidence ?? "unknown")}`,
      `updated_at=${markerAttributeValue(frontMatterValue(markdown, "item_updated_at") ?? "unknown")}`,
      `reviewed_at=${markerAttributeValue(reviewedAt)}`,
      `source_revision=${markerAttributeValue(frontMatterValue(markdown, "item_source_revision") ?? "unknown")}`,
      `action_taken=${markerAttributeValue(frontMatterValue(markdown, "action_taken") ?? "unknown")}`,
      `reason=${markerAttributeValue(closeReason)}`,
    ].join(" ");
    return [
      `<!-- clawsweeper-verdict:close ${attrs} -->`,
      `<!-- clawsweeper-action:close-required ${attrs} -->`,
    ].join("\n");
  }
  if (itemKind !== "pull_request") return "";
  const number = frontMatterValue(markdown, "number") ?? "unknown";
  const itemNumber = Number(number);
  const hasExactItemNumber =
    /^[1-9]\d*$/.test(number) && Number.isSafeInteger(itemNumber) && itemNumber > 0;
  const decision = reviewed.decision;
  const confidence = reviewed.confidence ?? "unknown";
  const headSha = pullHeadShaFromReport(markdown) ?? "unknown";
  const itemUpdatedAt = frontMatterValue(markdown, "item_updated_at") ?? "unknown";
  const reportReviewedAt = frontMatterValue(markdown, "reviewed_at");
  const reviewedAt = canonicalReviewTimestamp(reportReviewedAt) ?? reportReviewedAt ?? "unknown";
  const reviewLeaseOwner = frontMatterValue(markdown, "review_lease_owner") ?? "unknown";
  const reviewLeaseCommentId = frontMatterValue(markdown, "review_lease_comment_id") ?? "unknown";
  const sourceRevision = frontMatterValue(markdown, "item_source_revision") ?? "unknown";
  const previous = options.previousReviewIdentity;
  const previousKind =
    previous?.state === "ready" ? "ready_for_maintainer_look" : previous?.handoff;
  const handback =
    previous &&
    previous.headSha === headSha &&
    Date.parse(previous.reviewedAt) <= Date.parse(reviewedAt)
      ? previousKind && options.prStatusKind !== previousKind
        ? { kind: previousKind, reviewedAt: previous.reviewedAt }
        : previous.handback
      : undefined;
  const reviewReadiness =
    precomputedReadiness?.headSha === headSha.toLowerCase()
      ? precomputedReadiness
      : pullRequestReviewReadinessFromReport(markdown);
  const hasDurableReviewIdentity =
    Boolean(reviewVersionMarkerFromReport(markdown)) &&
    validReviewLeaseIdentity(reviewLeaseOwner, reviewLeaseCommentId);
  // The v1 wire contract has three states and released readers fail closed on any
  // other value. An awaiting-maintainer review therefore publishes `blocked` plus an
  // additive `hold=maintainer_decision` attribute, which v1 readers ignore.
  const awaitingMaintainer = reviewReadiness.state === "awaiting-maintainer";
  const markerState: PullRequestReviewMarkerState = blockedAuthorHandback(reviewReadiness, options)
    ? "needs-changes"
    : reviewReadiness.state === "awaiting-maintainer"
      ? "blocked"
      : reviewReadiness.state;
  const priorHead =
    hasDurableReviewIdentity &&
    decision === "keep_open" &&
    markerState === "needs-changes" &&
    previous?.headSha &&
    Date.parse(previous.reviewedAt) <= Date.parse(reviewedAt)
      ? previous.headSha === headSha
        ? previous.state === "needs-changes" || previous.state === null
          ? previous.priorHead
          : undefined
        : previous.assignedToMaintainer &&
            previousKind &&
            Date.parse(previous.reviewedAt) < Date.parse(reviewedAt)
          ? { sha: previous.headSha, reviewedAt: previous.reviewedAt, kind: previousKind }
          : undefined
      : undefined;
  const baseAttrs = [
    `item=${markerAttributeValue(number)}`,
    `sha=${markerAttributeValue(headSha)}`,
    `confidence=${markerAttributeValue(confidence)}`,
    `updated_at=${markerAttributeValue(itemUpdatedAt)}`,
    `reviewed_at=${markerAttributeValue(reviewedAt)}`,
    `lease_owner=${markerAttributeValue(reviewLeaseOwner)}`,
    `lease_comment_id=${markerAttributeValue(reviewLeaseCommentId)}`,
    `source_revision=${markerAttributeValue(sourceRevision)}`,
    ...(priorHead
      ? [
          `prior_head=${markerAttributeValue(priorHead.sha)}`,
          `prior_head_reviewed_at=${markerAttributeValue(priorHead.reviewedAt)}`,
          `prior_handoff=${priorHead.kind}`,
        ]
      : []),
    ...(handback
      ? [
          `handback=${handback.kind}`,
          `handoff_reviewed_at=${markerAttributeValue(handback.reviewedAt)}`,
        ]
      : []),
  ].join(" ");
  const reviewStateMarker =
    hasDurableReviewIdentity && hasExactItemNumber && /^[0-9a-f]{40}$/i.test(headSha)
      ? `<!-- clawsweeper-review-state:${markerState} ` +
        `item=${markerAttributeValue(number)} sha=${markerAttributeValue(headSha)} v=1` +
        `${awaitingMaintainer ? " hold=maintainer_decision" : ""} -->`
      : "";
  const withReviewState = (...markers: string[]): string =>
    [...markers.filter(Boolean), reviewStateMarker].join("\n");
  // The router reads `hold` and `findings` to route a needs-human verdict.
  // It must not read the review prose for this decision. A failed or unnormalized
  // review has no findings that automation can act on.
  const findingCount =
    reviewReadiness.normalizationFailed || frontMatterValue(markdown, "review_status") === "failed"
      ? 0
      : reviewed.reviewFindings.length;
  const handoff =
    hasDurableReviewIdentity &&
    markerState === "blocked" &&
    decision === "keep_open" &&
    !reviewReadiness.normalizationFailed
      ? prStatusLabelKindFromReport(markdown, { comments: [], timeline: [] }, [])
      : null;
  const assignment =
    markerState === "ready"
      ? "ready_for_maintainer_look"
      : handoff === "waiting_on_maintainer" || handoff === "needs_maintainer_proof_decision"
        ? handoff
        : null;
  const handoffAttr =
    assignment && assignment !== "ready_for_maintainer_look" ? ` handoff=${assignment}` : "";
  let sinceAttr = "";
  if (assignment) {
    const label = prStatusLabelForKind(assignment).name;
    if (
      previous?.handoffSince &&
      previousKind === assignment &&
      previous.headSha === headSha &&
      options.prStatusKind === assignment &&
      options.previousLabels?.includes(label) &&
      Date.parse(previous.reviewedAt) <= Date.parse(reviewedAt) &&
      Date.parse(previous.handoffSince) < Date.parse(reviewedAt) &&
      options.priorLabelEvents &&
      !options.priorLabelEvents.some((value) => {
        const event = asRecord(value);
        return (
          event.event === "unlabeled" &&
          event.label === label &&
          !(
            typeof event.createdAt === "string" &&
            Date.parse(event.createdAt) < Date.parse(previous.reviewedAt)
          )
        );
      })
    ) {
      sinceAttr = ` handoff_since=${markerAttributeValue(previous.handoffSince)}`;
    }
  }
  if (reviewed.independentReviews) {
    return withReviewState(
      reviewed.securityReview.status === "needs_attention"
        ? `<!-- clawsweeper-security:security-sensitive ${baseAttrs} -->`
        : "",
      `<!-- clawsweeper-verdict:advisory ${baseAttrs}${handoffAttr}${sinceAttr} hold=${awaitingMaintainer ? "maintainer_decision" : "blocked"} -->`,
    );
  }
  const needsHumanVerdict = (hold: NeedsHumanHold): string =>
    `<!-- clawsweeper-verdict:${decision === "keep_open" && nextStepAssessments(reviewed.nextStep).some((step) => step.kind === "author_hold") ? "human-review" : "needs-human"} ${baseAttrs}${handoffAttr}${handoffAttr ? sinceAttr : ""} hold=${hold} findings=${findingCount} -->`;
  if (reviewReadiness.normalizationFailed) {
    return withReviewState(needsHumanVerdict("normalization_failed"));
  }
  const securityNeedsAttention = reviewed.securityReview.status === "needs_attention";
  const humanReviewMarkers = (hold: NeedsHumanHold): string => {
    const markers = [];
    if (securityNeedsAttention) {
      markers.push(`<!-- clawsweeper-security:security-sensitive ${baseAttrs} -->`);
    }
    markers.push(needsHumanVerdict(hold));
    return withReviewState(...markers);
  };

  if (!hasDurableReviewIdentity) return humanReviewMarkers("review_identity");
  // A maintainer opt-in can waive a hold only when that hold is the one Before-merge item.
  // Security attention is never waivable.
  if (reviewed.maintainerDecision?.required) {
    // The decision is not a Before-merge item, so it is the only hold when the
    // checklist is empty.
    const onlyDecision = reviewReadiness.items.length === 0;
    return humanReviewMarkers(
      securityNeedsAttention ? "security" : onlyDecision ? "maintainer_decision" : "blocked",
    );
  }
  if (frontMatterValue(markdown, "review_status") === "failed") {
    return humanReviewMarkers("review_failed");
  }
  if (securityNeedsAttention) return humanReviewMarkers("security");
  const proof = reportRealBehaviorProofPolicy(markdown);
  if (proof.blocksMerge) {
    const onlyProofBlocker = proof.proofBlocksMerge && reviewReadiness.items.length === 1;
    return withReviewState(needsHumanVerdict(onlyProofBlocker ? "proof" : "blocked"));
  }
  if (decision === "keep_open") {
    if (reviewReadiness.state === "ready") {
      return withReviewState(`<!-- clawsweeper-verdict:pass ${baseAttrs}${sinceAttr} -->`);
    }
    if (reviewReadiness.state === "needs-changes") {
      return withReviewState(`<!-- clawsweeper-verdict:needs-changes ${baseAttrs} -->`);
    }
    return withReviewState(needsHumanVerdict("blocked"));
  }
  if (decision === "close") {
    const closeReason = reviewed.closeReason ?? "unknown";
    const actionTaken = frontMatterValue(markdown, "action_taken") ?? "unknown";
    if (actionTaken === "skipped_low_signal_live_guard") {
      return withReviewState(needsHumanVerdict("undecided"));
    }
    const closeAttrs = `${baseAttrs} action_taken=${markerAttributeValue(actionTaken)} reason=${markerAttributeValue(closeReason)}`;
    return withReviewState(
      `<!-- clawsweeper-verdict:close ${closeAttrs} -->`,
      `<!-- clawsweeper-action:close-required ${closeAttrs} -->`,
    );
  }
  return withReviewState(needsHumanVerdict("undecided"));
}
