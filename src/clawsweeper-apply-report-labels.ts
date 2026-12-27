import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import {
  GOOD_FIRST_ISSUE_LABEL,
  MAINTAINER_HANDOFF,
  NO_STALE_LABEL,
} from "./clawsweeper-policy.js";
import { BULK_FILED_LABEL } from "./repair/exact-review-guard-labels.js";
import type {
  BulkFilerRepositoryPermissionCache,
  Item,
  ItemContext,
  ReviewCommentRenderOptions,
} from "./clawsweeper-types.js";
import { isGitHubRequiresAuthenticationError } from "./github-retry.js";
import { reportAllowsAutomation } from "./manual-publication-policy.js";
import {
  frontMatterBoolean,
  frontMatterValue,
  replaceFrontMatterValue,
} from "./report-front-matter.js";
import { hasNormalizedLabel } from "./clawsweeper-item-policy.js";
import {
  isGoodFirstIssue,
  issueAdvisoryLabelState,
  issueAdvisoryLabelsHadQueueableProtection,
  ownsQueueableExemption,
  reporterRequestSinceWait,
} from "./clawsweeper-label-selection.js";
import { reportReviewDecision } from "./report-review-decision.js";

type ApplyReportLabelDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "bulkFilerRepositoryPermission"
  | "closingPullRequestsForIssue"
  | "isBulkFilerExemptAuthorAssociation"
  | "openClosingPullRequestApplyReason"
  | "syncBulkFilerLabel"
  | "syncImpactLabels"
  | "syncIssueAdvisoryLabels"
  | "syncMaturityLabels"
  | "syncMergeRiskLabels"
  | "syncPriorityLabel"
  | "syncIntakeLabels"
>;

interface ApplyReportLabelOptions {
  bulkFilerRepositoryPermissionCache: BulkFilerRepositoryPermissionCache;
  clawSweeperLabelsChanged: boolean;
  currentApplyMutationLeaseBlockReason: () => string | null;
  currentClosingPullRequests: unknown[] | undefined;
  currentItemContext: () => ItemContext;
  dryRun: boolean;
  isCloseProposal: boolean;
  isCurrentCompleteReport: boolean;
  isCurrentLabelSyncReport: boolean;
  item: Item;
  markLabelSyncAuthSkipped: (kind: string) => boolean;
  markdown: string;
  number: number;
  onMutation: (parentEventId?: string | null) => void;
  recordReviewLeaseSkip: (reason: string, restoreOriginal?: boolean) => boolean;
  rememberSelfMutationUpdatedAt: () => void;
  renderOptions: ReviewCommentRenderOptions;
  reportLabelsBeforeApply: readonly string[];
  setMarkdown: (markdown: string) => void;
  state: string;
}

interface ApplyReportLabelResult {
  clawSweeperLabelsChanged: boolean;
  currentClosingPullRequests: unknown[] | undefined;
  issueAdvisoryLabelsChanged: boolean;
  markdown: string;
  skipCurrentItem: boolean;
  stopApply: boolean;
}

export function syncApplyReportLabels(
  dependencies: ApplyReportLabelDependencies,
  options: ApplyReportLabelOptions,
): ApplyReportLabelResult {
  const {
    bulkFilerRepositoryPermission,
    closingPullRequestsForIssue,
    isBulkFilerExemptAuthorAssociation,
    openClosingPullRequestApplyReason,
    syncBulkFilerLabel,
    syncImpactLabels,
    syncIssueAdvisoryLabels,
    syncMaturityLabels,
    syncMergeRiskLabels,
    syncPriorityLabel,
    syncIntakeLabels,
  } = dependencies;
  const {
    bulkFilerRepositoryPermissionCache,
    currentApplyMutationLeaseBlockReason,
    currentItemContext,
    dryRun,
    isCloseProposal,
    isCurrentCompleteReport,
    isCurrentLabelSyncReport,
    item,
    markLabelSyncAuthSkipped,
    number,
    onMutation,
    recordReviewLeaseSkip,
    rememberSelfMutationUpdatedAt,
    renderOptions,
    reportLabelsBeforeApply,
    setMarkdown,
    state,
  } = options;
  let { clawSweeperLabelsChanged, currentClosingPullRequests, markdown } = options;
  let issueAdvisoryLabelsChanged = false;
  const result = (skipCurrentItem = false, stopApply = false): ApplyReportLabelResult => ({
    clawSweeperLabelsChanged,
    currentClosingPullRequests,
    issueAdvisoryLabelsChanged,
    markdown,
    skipCurrentItem,
    stopApply,
  });
  const leaseBlockResult = (): ApplyReportLabelResult | null => {
    const blockReason = currentApplyMutationLeaseBlockReason();
    if (!blockReason) return null;
    setMarkdown(markdown);
    return result(true, recordReviewLeaseSkip(blockReason, false));
  };
  if (!reportAllowsAutomation(markdown)) return result();
  // The apply skips a report whose review record does not read before this step.
  const decision = reportReviewDecision(markdown);
  const skipLabelAuth = (kind: string): ApplyReportLabelResult => {
    setMarkdown(markdown);
    return result(true, markLabelSyncAuthSkipped(kind));
  };

  if (state === "open" && isCurrentLabelSyncReport) {
    const blocked = leaseBlockResult();
    if (blocked) return blocked;
    try {
      const bulkFilerDetected = frontMatterBoolean(markdown, "bulk_filer_detected");
      const needsPermission =
        item.kind === "issue" &&
        !isBulkFilerExemptAuthorAssociation(item.authorAssociation) &&
        (bulkFilerDetected || hasNormalizedLabel(item.labels, BULK_FILED_LABEL));
      const synced = syncBulkFilerLabel({
        number,
        labels: item.labels,
        bulkFilerDetected,
        bulkFilerBelowThreshold: frontMatterBoolean(markdown, "bulk_filer_below_threshold"),
        authorAssociation: item.authorAssociation,
        repositoryPermission: needsPermission
          ? bulkFilerRepositoryPermission(item.author, bulkFilerRepositoryPermissionCache)
          : null,
        dryRun,
        onMutation,
      });
      item.labels = synced.labels;
      clawSweeperLabelsChanged ||= synced.changed;
      markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
      setMarkdown(markdown);
      if (synced.changed) rememberSelfMutationUpdatedAt();
    } catch (error) {
      if (!isGitHubRequiresAuthenticationError(error)) throw error;
      return skipLabelAuth("ClawSweeper bulk-filer");
    }
  }

  if (state === "open" && isCurrentCompleteReport) {
    const blocked = leaseBlockResult();
    if (blocked) return blocked;
    try {
      let labelsChanged = false;
      const applyResult = (synced: { labels: string[]; changed: boolean }): void => {
        item.labels = synced.labels;
        labelsChanged ||= synced.changed;
        clawSweeperLabelsChanged ||= synced.changed;
        markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
        setMarkdown(markdown);
      };
      // Preliminary labels expire only when the canonical complete report owns
      // publication; stale or incomplete reviews must leave them preliminary.
      applyResult(
        syncIntakeLabels({ number, labels: item.labels, wanted: [], dryRun, onMutation }),
      );
      if (item.kind === "issue") {
        applyResult(
          syncPriorityLabel({
            number,
            labels: item.labels,
            triagePriority: decision.triagePriority,
            dryRun,
            onMutation,
          }),
        );
        applyResult(
          syncImpactLabels({
            number,
            labels: item.labels,
            impactLabels: decision.impactLabels,
            dryRun,
            onMutation,
          }),
        );
      }
      applyResult(
        syncMaturityLabels({
          number,
          labels: item.labels,
          maturityLabels: item.kind === "pull_request" ? [] : decision.maturityLabels,
          dryRun,
          onMutation,
        }),
      );
      if (item.kind === "pull_request") {
        applyResult(
          syncMergeRiskLabels({
            number,
            labels: item.labels,
            mergeRiskLabels: decision.mergeRiskLabels,
            dryRun,
            onMutation,
          }),
        );
      }
      if (labelsChanged) rememberSelfMutationUpdatedAt();
    } catch (error) {
      if (!isGitHubRequiresAuthenticationError(error)) throw error;
      return skipLabelAuth("ClawSweeper");
    }
  }

  if (state !== "open" || item.kind !== "issue" || isCloseProposal || !isCurrentCompleteReport) {
    return result();
  }
  const blocked = leaseBlockResult();
  if (blocked) return blocked;
  currentClosingPullRequests = closingPullRequestsForIssue(number);
  try {
    const hasOpenLinkedPullRequest =
      openClosingPullRequestApplyReason(currentClosingPullRequests) !== null;
    renderOptions.hasOpenLinkedPullRequest = hasOpenLinkedPullRequest;
    const advisory = issueAdvisoryLabelState(markdown, decision, {
      hasOpenLinkedPullRequest,
      locked: item.locked === true,
    });
    if (advisory.maintainerOnly && hasNormalizedLabel(item.labels, MAINTAINER_HANDOFF.name)) {
      advisory.renewMaintainerWait = reporterRequestSinceWait(
        currentItemContext(),
        frontMatterValue(markdown, "reviewed_at"),
      );
    }
    if (
      issueAdvisoryLabelsHadQueueableProtection(item.labels) &&
      hasNormalizedLabel(item.labels, NO_STALE_LABEL)
    ) {
      advisory.ownsQueueableExemption = ownsQueueableExemption(currentItemContext());
    }
    const currentHasGoodFirstIssue = item.labels.some(
      (label) => label.toLowerCase() === GOOD_FIRST_ISSUE_LABEL,
    );
    if (!currentHasGoodFirstIssue && isGoodFirstIssue(advisory, item.labels)) {
      const reportHadGoodFirstIssue = reportLabelsBeforeApply.some(
        (label) => label.toLowerCase() === GOOD_FIRST_ISSUE_LABEL,
      );
      const humanLabelState = currentItemContext().goodFirstIssueHumanLabelState ?? "unknown";
      advisory.goodFirstIssueOptedOut =
        humanLabelState === "removed" || (humanLabelState === "unknown" && reportHadGoodFirstIssue);
    }
    const synced = syncIssueAdvisoryLabels({
      number,
      labels: item.labels,
      state: advisory,
      dryRun,
      onMutation,
    });
    item.labels = synced.labels;
    issueAdvisoryLabelsChanged = synced.changed;
    clawSweeperLabelsChanged ||= synced.changed;
    markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
    setMarkdown(markdown);
    if (synced.changed) rememberSelfMutationUpdatedAt();
    return result();
  } catch (error) {
    if (!isGitHubRequiresAuthenticationError(error)) throw error;
    return skipLabelAuth("advisory issue");
  }
}
