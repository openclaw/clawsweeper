import {
  IMPACT_LABEL_NAMES,
  MATURITY_LABEL_NAMES,
  PRIORITY_LABEL_NAMES,
  PR_STATUS_LABEL_NAMES,
  REVIEW_COMMENT_MARKER_PREFIX,
} from "./clawsweeper-policy.js";
import type {
  ItemContext,
  ReviewCommentRenderOptions,
  StalePullRequestReviewHead,
} from "./clawsweeper-types.js";
import { renderReviewHistorySection } from "./review-history.js";
import type { ReviewStructuralPullState } from "./review-structural-cache.js";
import type { LabelMutations } from "./clawsweeper-label-mutations.js";
import { githubCount } from "./clawsweeper-github-context.js";
import { isClawSweeperOwnedLabel } from "./clawsweeper-label-presentation.js";
import { asRecord, nonBlankStringOrUndefined } from "./value-coerce.js";
import { frontMatterValue } from "./report-front-matter.js";
import { pullHeadShaFromReport } from "./clawsweeper-record-metadata.js";
import { isIssueAdvisoryLabel } from "./clawsweeper-label-selection.js";
import { reviewHistoryForStaleComment } from "./clawsweeper-report-comment-helpers.js";

export function reviewCommentMarker(number: number): string {
  return `${REVIEW_COMMENT_MARKER_PREFIX} item=${number} -->`;
}

export function closeAppliedCommentMarker(number: number): string {
  return `<!-- clawsweeper-close-applied item=${number} -->`;
}

export function pullHeadShaFromContext(context: ItemContext): string | null {
  const pull = asRecord(context.pullRequest);
  const head = asRecord(pull.head);
  const sha = head.sha;
  return typeof sha === "string" && sha.trim() ? sha.trim() : null;
}

export function reviewStructuralPullStateFromContext(
  context: ItemContext,
): ReviewStructuralPullState | null {
  const pull = asRecord(context.pullRequest);
  const head = asRecord(pull.head);
  const base = asRecord(pull.base);
  const headSha = nonBlankStringOrUndefined(head.sha);
  const baseSha = nonBlankStringOrUndefined(base.sha);
  const mergeStateStatus = nonBlankStringOrUndefined(pull.mergeableState);
  const additions = githubCount(pull.additions);
  const deletions = githubCount(pull.deletions);
  const changedFiles = githubCount(pull.changedFiles);
  const commitCount = context.counts?.pullCommits;
  if (
    !headSha ||
    !baseSha ||
    typeof pull.draft !== "boolean" ||
    (pull.mergeable !== null &&
      typeof pull.mergeable !== "boolean" &&
      typeof pull.mergeable !== "string") ||
    !mergeStateStatus ||
    additions === null ||
    deletions === null ||
    changedFiles === null ||
    typeof commitCount !== "number" ||
    !Number.isSafeInteger(commitCount) ||
    commitCount < 0
  ) {
    return null;
  }
  return {
    headSha,
    baseSha,
    draft: pull.draft,
    mergeable: pull.mergeable,
    mergeStateStatus,
    additions,
    deletions,
    changedFiles,
    commitCount,
  };
}

export function stalePullRequestReviewHead(
  markdown: string,
  context: ItemContext,
  sourceDriftVerified = false,
): StalePullRequestReviewHead | null {
  if (frontMatterValue(markdown, "type") !== "pull_request") return null;
  const reportHeadSha = pullHeadShaFromReport(markdown);
  const liveHeadSha = pullHeadShaFromContext(context);
  if (!reportHeadSha || !liveHeadSha || (reportHeadSha === liveHeadSha && !sourceDriftVerified))
    return null;
  return {
    reportHeadSha,
    liveHeadSha,
    reason:
      reportHeadSha === liveHeadSha
        ? "PR source changed before review publication"
        : `live PR head ${liveHeadSha} differs from reviewed head ${reportHeadSha}`,
  };
}

export function freshPullRequestReviewHead(markdown: string, context: ItemContext): boolean {
  if (frontMatterValue(markdown, "type") !== "pull_request") return false;
  const reportHeadSha = pullHeadShaFromReport(markdown);
  const liveHeadSha = pullHeadShaFromContext(context);
  return Boolean(reportHeadSha && liveHeadSha && reportHeadSha === liveHeadSha);
}

export function isStalePullRequestReviewLabel(label: string): boolean {
  return (
    isClawSweeperOwnedLabel(label) &&
    !PRIORITY_LABEL_NAMES.has(label) &&
    !IMPACT_LABEL_NAMES.has(label) &&
    !MATURITY_LABEL_NAMES.has(label) &&
    (PR_STATUS_LABEL_NAMES.has(label) || !isIssueAdvisoryLabel(label))
  );
}

export function syncStalePullRequestReviewLabels(
  options: {
    number: number;
    labels: readonly string[];
    dryRun: boolean;
    onMutation?: () => void;
  },
  removeIssueLabel: LabelMutations["removeIssueLabel"],
): { labels: string[]; changed: boolean } {
  const labelsToRemove = options.labels.filter(isStalePullRequestReviewLabel);
  if (labelsToRemove.length === 0) return { labels: [...options.labels], changed: false };
  const nextLabels = options.labels.filter((label) => !labelsToRemove.includes(label));
  if (!options.dryRun) {
    for (const label of labelsToRemove) {
      removeIssueLabel(options.number, label, options.onMutation);
    }
  }
  return { labels: nextLabels, changed: true };
}

export function stalePullRequestReviewComment(options: {
  number: number;
  stale: StalePullRequestReviewHead;
  previousReviewIdentity?: ReviewCommentRenderOptions["previousReviewIdentity"];
  previousReviewCommentBody?: string;
  retryExpected?: boolean;
}): string {
  const previous = options.previousReviewIdentity;
  const { reportHeadSha, liveHeadSha } = options.stale;
  const kind = previous?.state === "ready" ? "ready_for_maintainer_look" : previous?.handoff;
  const prior =
    previous?.headSha &&
    previous.assignedToMaintainer &&
    kind &&
    (previous.headSha === reportHeadSha || reportHeadSha === liveHeadSha)
      ? { sha: previous.headSha, reviewedAt: previous.reviewedAt, kind }
      : previous?.headSha === liveHeadSha
        ? ((previous.state === null || previous.state === "needs-changes"
            ? previous.priorHead
            : undefined) ??
          (previous.handback ? { sha: liveHeadSha, ...previous.handback } : undefined))
        : undefined;
  const handoff =
    prior &&
    (prior.sha === reportHeadSha || reportHeadSha === liveHeadSha) &&
    /^[a-f0-9]{40}$/.test(liveHeadSha)
      ? prior
      : undefined;
  const attrs = [
    `item=${markerAttributeValue(String(options.number))}`,
    `reviewed_sha=${markerAttributeValue(handoff?.sha ?? reportHeadSha)}`,
    `current_sha=${markerAttributeValue(options.stale.liveHeadSha)}`,
    "reason=stale_head",
    ...(handoff
      ? [
          `prior_head_reviewed_at=${markerAttributeValue(handoff.reviewedAt)}`,
          `prior_handoff=${handoff.kind}`,
        ]
      : []),
  ].join(" ");
  const history = renderReviewHistorySection(
    reviewHistoryForStaleComment(options.previousReviewCommentBody),
  );
  return [
    "Codex review: stale review; fresh review needed.",
    "",
    "**Summary**",
    options.retryExpected
      ? reportHeadSha === liveHeadSha
        ? `The review of head \`${reportHeadSha}\` was interrupted before publication finished. The old PR readiness labels are no longer current.`
        : `The review of head \`${reportHeadSha}\` was interrupted when the PR changed to head \`${liveHeadSha}\`. The old PR readiness labels are no longer current.`
      : `The latest durable ClawSweeper review was for head \`${options.stale.reportHeadSha}\`, but the PR head is now \`${options.stale.liveHeadSha}\`. Its old verdict and PR readiness labels are no longer current.`,
    "",
    "**Next step**",
    options.retryExpected
      ? "ClawSweeper may retry the review on the current head. If automatic retries stop, comment `@clawsweeper re-review` when the current head is ready."
      : "Comment `@clawsweeper re-review` when the current head is ready; pushes after the first review are not reviewed automatically.",
    ...(history ? ["", history] : []),
    "",
    `<!-- clawsweeper-review-status:stale ${attrs} -->`,
  ].join("\n");
}

export function markerAttributeValue(value: string): string {
  return value.trim().replace(/[^\w./:@-]/g, "_") || "unknown";
}
