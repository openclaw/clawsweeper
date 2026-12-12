import { prStatusLabelForKind } from "./clawsweeper-label-policy.js";
import {
  IMPACT_LABEL_NAMES,
  MATURITY_LABEL_NAMES,
  PRIORITY_LABEL_NAMES,
  REVIEW_COMMENT_MARKER_PREFIX,
} from "./clawsweeper-policy.js";
import type { ItemContext, StalePullRequestReviewHead } from "./clawsweeper-types.js";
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
): StalePullRequestReviewHead | null {
  if (frontMatterValue(markdown, "type") !== "pull_request") return null;
  const reportHeadSha = pullHeadShaFromReport(markdown);
  const liveHeadSha = pullHeadShaFromContext(context);
  if (!reportHeadSha || !liveHeadSha || reportHeadSha === liveHeadSha) return null;
  return {
    reportHeadSha,
    liveHeadSha,
    reason: `live PR head ${liveHeadSha} differs from reviewed head ${reportHeadSha}`,
  };
}

export function freshPullRequestReviewHead(markdown: string, context: ItemContext): boolean {
  if (frontMatterValue(markdown, "type") !== "pull_request") return false;
  const reportHeadSha = pullHeadShaFromReport(markdown);
  const liveHeadSha = pullHeadShaFromContext(context);
  return Boolean(reportHeadSha && liveHeadSha && reportHeadSha === liveHeadSha);
}

function isStalePullRequestReviewLabel(label: string): boolean {
  return (
    isClawSweeperOwnedLabel(label) &&
    !PRIORITY_LABEL_NAMES.has(label) &&
    !IMPACT_LABEL_NAMES.has(label) &&
    !MATURITY_LABEL_NAMES.has(label) &&
    !isIssueAdvisoryLabel(label)
  );
}

export function syncStalePullRequestReviewLabels(
  options: {
    stale?: StalePullRequestReviewHead;
    number: number;
    labels: readonly string[];
    dryRun: boolean;
    onMutation?: () => void;
  },
  removeIssueLabel: LabelMutations["removeIssueLabel"],
): { labels: string[]; changed: boolean } {
  const labelsToRemove = options.stale?.retractedReviewVersion
    ? options.labels.filter(
        (label) => label === prStatusLabelForKind("ready_for_maintainer_look").name,
      )
    : options.labels.filter(isStalePullRequestReviewLabel);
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
  previousReviewCommentBody?: string;
}): string {
  const retractedVersion = options.stale.retractedReviewVersion;
  const attrs = [
    `item=${markerAttributeValue(String(options.number))}`,
    `reviewed_sha=${markerAttributeValue(options.stale.reportHeadSha)}`,
    `current_sha=${markerAttributeValue(options.stale.liveHeadSha)}`,
    retractedVersion ? "reason=required_checks_changed" : "reason=stale_head",
  ].join(" ");
  const history = renderReviewHistorySection(
    reviewHistoryForStaleComment(options.previousReviewCommentBody),
  );
  return [
    "Codex review: stale review; fresh review needed.",
    "",
    "**Summary**",
    retractedVersion
      ? "Required check results have changed since this review. Its passing verdict is no longer current."
      : `The latest durable ClawSweeper review was for head \`${options.stale.reportHeadSha}\`, but the PR head is now \`${options.stale.liveHeadSha}\`. Its old verdict and PR readiness labels are no longer current.`,
    "",
    "**Next step**",
    retractedVersion
      ? "Comment `@clawsweeper re-review` to review the current check results."
      : "Comment `@clawsweeper re-review` when the current head is ready; pushes after the first review are not reviewed automatically.",
    ...(history ? ["", history] : []),
    "",
    `<!-- clawsweeper-review-status:stale ${attrs} -->`,
    ...(retractedVersion
      ? [
          `<!-- clawsweeper-review-state:blocked item=${options.number} sha=${options.stale.reportHeadSha} v=1 -->`,
          retractedVersion,
        ]
      : []),
  ].join("\n");
}

export function markerAttributeValue(value: string): string {
  return value.trim().replace(/[^\w./:@-]/g, "_") || "unknown";
}
