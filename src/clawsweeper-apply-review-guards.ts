import { pullRequestReviewReadinessFromReport } from "./clawsweeper-report-comment-helpers.js";
import { asRecord } from "./value-coerce.js";
import { requiredCheckSummary } from "./github-commit-checks.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import type {
  AcquiredReviewStartLease,
  ActionTaken,
  ApplyResult,
  CloseReason,
  Item,
  ItemContext,
  PrCloseCoverageProofGateBlock,
} from "./clawsweeper-types.js";
import { PULL_CLOSED_DURING_APPLY } from "./clawsweeper-apply-lease-guards.js";
import { frontMatterValue, replaceFrontMatterValue } from "./report-front-matter.js";
import {
  PR_CLOSE_COVERAGE_PROOF_REASONS,
  requiresPrCloseCoverageProof,
} from "./clawsweeper-policy.js";

type ApplyReviewGuardDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "applyClosedUnmergedCanonicalBlockedReport"
  | "canonicalPullRequestCommentSyncBlock"
  | "isExactEventSourceRevisionChange"
  | "reviewCommentHasCloseVerdictForCanonical"
  | "staleCanonicalPullRequestNumber"
  | "staleReviewCommentSyncReason"
  | "newerDurableReviewTupleVerified"
>;

export interface ApplyReviewGuardState {
  closeBlockedForCommentSync: PrCloseCoverageProofGateBlock | null;
  closeReason: CloseReason | undefined;
  isCloseProposal: boolean;
  markdown: string;
  staleCanonicalCommentSyncPending: boolean;
}

interface ApplyReviewGuardOptions {
  currentItemContext: () => ItemContext;
  currentPullChecks: (pull: Record<string, unknown>) => unknown;
  decision: string | undefined;
  dryRun: boolean;
  emitEventApplyProof: boolean;
  exactEventPublication: boolean;
  getProcessedCount: () => number;
  getState: () => ApplyReviewGuardState;
  item: Item;
  liveState: string;
  markApplySkipped: (action: ActionTaken, reason: string, liveGuardVerified?: boolean) => boolean;
  markdownBeforeApplyDecisionMutations: string;
  maybeLogProgress: (message: string) => void;
  number: number;
  path: string;
  processedLimit: number;
  recordApplySkipped: (action: ActionTaken, reason: string, liveGuardVerified?: boolean) => boolean;
  results: ApplyResult[];
  setProcessedCount: (value: number) => void;
  setState: (state: ApplyReviewGuardState) => void;
  shouldProbeClosedState: boolean;
  writeReportMarkdown: (path: string, markdown: string) => void;
}

export function createApplyReviewGuards(
  dependencies: ApplyReviewGuardDependencies,
  options: ApplyReviewGuardOptions,
) {
  const {
    applyClosedUnmergedCanonicalBlockedReport,
    canonicalPullRequestCommentSyncBlock,
    isExactEventSourceRevisionChange,
    reviewCommentHasCloseVerdictForCanonical,
    staleCanonicalPullRequestNumber,
    staleReviewCommentSyncReason,
    newerDurableReviewTupleVerified,
  } = dependencies;
  const {
    currentItemContext,
    currentPullChecks,
    decision,
    dryRun,
    emitEventApplyProof,
    exactEventPublication,
    getProcessedCount,
    getState,
    item,
    liveState,
    markApplySkipped,
    markdownBeforeApplyDecisionMutations,
    maybeLogProgress,
    number,
    path,
    processedLimit,
    recordApplySkipped,
    results,
    setProcessedCount,
    setState,
    shouldProbeClosedState,
    writeReportMarkdown,
  } = options;
  let canonicalCommentSyncChecked = false;
  let staleCanonicalClosedUnmergedValidated = false;

  const recordReviewGuardSkip = (
    action: "kept_open" | "skipped_stale_review_comment_sync" | "skipped_already_closed",
    reason: string,
    restoreOriginal = true,
    activeReviewLeaseExpiresAt?: string,
    newerReviewTupleVerified = false,
  ): boolean => {
    const state = getState();
    const markdown = replaceFrontMatterValue(
      restoreOriginal ? markdownBeforeApplyDecisionMutations : state.markdown,
      "apply_checked_at",
      new Date().toISOString(),
    );
    setState({ ...state, markdown });
    if (!dryRun) writeReportMarkdown(path, markdown);
    results.push({
      number,
      action,
      reason,
      ...(emitEventApplyProof && action === "skipped_already_closed"
        ? { terminalStateVerified: true }
        : {}),
      ...(emitEventApplyProof && action === "kept_open" && activeReviewLeaseExpiresAt
        ? { activeReviewLeaseVerified: true, activeReviewLeaseExpiresAt }
        : {}),
      ...(emitEventApplyProof &&
      action === "skipped_stale_review_comment_sync" &&
      newerReviewTupleVerified
        ? { newerReviewTupleVerified: true }
        : {}),
    });
    const processedCount = getProcessedCount() + 1;
    setProcessedCount(processedCount);
    maybeLogProgress(`skipped #${number}: ${reason}`);
    return processedCount >= processedLimit;
  };
  const recordReviewLeaseSkip = (
    reason: string,
    restoreOriginal = true,
    activeReviewLeaseExpiresAt?: string,
  ): boolean => {
    if (reason === PULL_CLOSED_DURING_APPLY) {
      return recordReviewGuardSkip("skipped_already_closed", reason, restoreOriginal);
    }
    const sourceChanged =
      reason === "pull request review activity changed since review" ||
      reason === "pull request review activity exceeds the bounded reviewed cursor" ||
      (exactEventPublication && isExactEventSourceRevisionChange(item.kind, reason));
    if (sourceChanged) return markApplySkipped("skipped_changed_since_review", reason);
    if (getState().staleCanonicalCommentSyncPending) {
      return markApplySkipped(
        "retry_stale_canonical_comment_sync",
        `${reason}; stale canonical comment correction remains pending`,
      );
    }
    return recordReviewGuardSkip("kept_open", reason, restoreOriginal, activeReviewLeaseExpiresAt);
  };
  const recordActiveReviewLeaseSkip = (expiresAt: string): boolean =>
    recordReviewLeaseSkip(
      `${item.kind === "pull_request" ? "same-head" : "same-revision"} ClawSweeper review is active until ${expiresAt}`,
      true,
      expiresAt,
    );
  const shouldCheckCanonicalCommentSync = (): boolean => {
    const state = getState();
    return (
      liveState === "open" &&
      (state.staleCanonicalCommentSyncPending ||
        (requiresPrCloseCoverageProof(state.closeReason) &&
          (state.isCloseProposal || (decision === "close" && shouldProbeClosedState))))
    );
  };
  const applyCanonicalCommentSyncGuard = (
    forceRecheck = false,
  ): { skipCurrentItem: boolean; stopApply: boolean } => {
    if ((canonicalCommentSyncChecked && !forceRecheck) || !shouldCheckCanonicalCommentSync()) {
      return { skipCurrentItem: false, stopApply: false };
    }
    canonicalCommentSyncChecked = true;
    staleCanonicalClosedUnmergedValidated = false;
    const state = getState();
    const pendingCanonicalNumber = state.staleCanonicalCommentSyncPending
      ? staleCanonicalPullRequestNumber(state.markdown)
      : null;
    if (state.staleCanonicalCommentSyncPending && pendingCanonicalNumber === null) {
      const reason =
        "pending stale canonical comment correction lacks its canonical PR identity; fresh review required";
      return {
        skipCurrentItem: true,
        stopApply: markApplySkipped("retry_stale_canonical_comment_sync", reason),
      };
    }
    const block = canonicalPullRequestCommentSyncBlock(state.markdown, item);
    if (block?.kind === "unreadable") {
      const action: ActionTaken = state.staleCanonicalCommentSyncPending
        ? "retry_stale_canonical_comment_sync"
        : "retry_pr_close_coverage_proof";
      return {
        skipCurrentItem: true,
        stopApply: state.staleCanonicalCommentSyncPending
          ? markApplySkipped(action, block.reason)
          : recordApplySkipped(action, block.reason),
      };
    }
    if (block?.kind === "closed_unmerged") {
      staleCanonicalClosedUnmergedValidated = true;
      const closeBlockedForCommentSync: PrCloseCoverageProofGateBlock = {
        actionTaken: "kept_open",
        reason: block.reason,
      };
      setState({
        ...state,
        closeBlockedForCommentSync,
        closeReason: "none",
        isCloseProposal: false,
        markdown: applyClosedUnmergedCanonicalBlockedReport(
          state.markdown,
          closeBlockedForCommentSync,
          block.number,
        ),
        staleCanonicalCommentSyncPending: true,
      });
      return { skipCurrentItem: false, stopApply: false };
    }
    if (state.staleCanonicalCommentSyncPending && pendingCanonicalNumber !== null) {
      const reason = `linked canonical PR #${pendingCanonicalNumber} is no longer closed and unmerged; fresh review required before stale comment correction`;
      return {
        skipCurrentItem: true,
        stopApply: markApplySkipped("retry_stale_canonical_comment_sync", reason),
      };
    }
    return { skipCurrentItem: false, stopApply: false };
  };
  const canonicalBoundStaleReviewReason = (
    sourceMarkdown: string,
    comment: Record<string, unknown> | undefined,
    liveLease?: AcquiredReviewStartLease | null,
  ): string | null => {
    const staleReason = staleReviewCommentSyncReason(
      sourceMarkdown,
      comment,
      number,
      item.kind === "pull_request" ? currentItemContext() : undefined,
      liveLease,
    );
    const pendingCanonicalNumber = staleCanonicalPullRequestNumber(getState().markdown);
    if (!staleCanonicalClosedUnmergedValidated || pendingCanonicalNumber === null)
      return staleReason;
    if (
      PR_CLOSE_COVERAGE_PROOF_REASONS.some((reason) =>
        reviewCommentHasCloseVerdictForCanonical(comment, number, reason, pendingCanonicalNumber),
      )
    ) {
      return null;
    }
    return (
      staleReason ??
      `live durable review comment is not bound to stored canonical PR #${pendingCanonicalNumber}; fresh review required before stale comment correction`
    );
  };
  let checkedRevision: { baseRef: unknown; baseSha: unknown; evaluatedSha: unknown } | undefined;
  const readinessWriteBlockReason = (
    source: string,
    freshPull?: Record<string, unknown>,
  ): string | null => {
    if (pullRequestReviewReadinessFromReport(source).state !== "ready") return null;
    const reviewedHead = frontMatterValue(source, "pull_head_sha") ?? "";
    const context = freshPull ? undefined : currentItemContext();
    const pull = freshPull ?? asRecord(context?.pullRequest);
    const base = asRecord(pull.base);
    const checks = freshPull ? currentPullChecks(freshPull) : context?.pullChecks;
    const current = requiredCheckSummary(checks, reviewedHead);
    // The base is observed before the rollup and remains binding even if that read fails.
    const baseRef = base.ref ?? current.baseRef;
    const baseSha = base.sha ?? current.baseSha;
    const evaluatedSha =
      current.baseSha && current.mergeSha !== null ? (current.mergeSha ?? reviewedHead) : undefined;
    const mergeSha = freshPull ? pull.merge_commit_sha : pull.mergeCommitSha;
    const changed = (a: unknown, b: unknown) => Boolean(a && b && a !== b);
    if (
      changed(baseRef, current.baseRef) ||
      changed(baseSha, current.baseSha) ||
      changed(mergeSha, current.mergeSha) ||
      changed(checkedRevision?.baseRef, baseRef) ||
      changed(checkedRevision?.baseSha, baseSha) ||
      changed(checkedRevision?.evaluatedSha, evaluatedSha)
    )
      return "PR base or evaluated revision changed since review";
    if (freshPull && (!base.ref || !base.sha || (current.mergeSha && !mergeSha)))
      return "PR revision unavailable";
    checkedRevision = {
      baseRef,
      baseSha,
      evaluatedSha: evaluatedSha ?? checkedRevision?.evaluatedSha,
    };
    if (current.blockers.some((row) => row.failed === true))
      return "required checks changed since review";
    if (current.blockers.length) return "required checks unavailable";
    return null;
  };
  const refreshedReviewStaleReason = (
    comment: Record<string, unknown> | undefined,
    liveLease?: AcquiredReviewStartLease | null,
  ) => canonicalBoundStaleReviewReason(markdownBeforeApplyDecisionMutations, comment, liveLease);
  const verifiedNewerReviewTuple = (
    sourceMarkdown: string,
    comment: Record<string, unknown> | undefined,
    reason: string,
  ): boolean =>
    reason === staleReviewCommentSyncReason(sourceMarkdown, comment, number) &&
    newerDurableReviewTupleVerified(sourceMarkdown, comment, number);
  const recordRefreshedReviewStaleReason = (
    reason: string,
    comment: Record<string, unknown> | undefined,
    restoreOriginal = true,
  ): boolean =>
    getState().staleCanonicalCommentSyncPending
      ? markApplySkipped(
          "retry_stale_canonical_comment_sync",
          `${reason}; stale canonical comment correction remains pending`,
        )
      : recordReviewGuardSkip(
          "skipped_stale_review_comment_sync",
          reason,
          restoreOriginal,
          undefined,
          verifiedNewerReviewTuple(
            restoreOriginal ? markdownBeforeApplyDecisionMutations : getState().markdown,
            comment,
            reason,
          ),
        );

  return {
    applyCanonicalCommentSyncGuard,
    readinessWriteBlockReason,
    canonicalBoundStaleReviewReason,
    recordActiveReviewLeaseSkip,
    recordRefreshedReviewStaleReason,
    recordReviewGuardSkip,
    recordReviewLeaseSkip,
    refreshedReviewStaleReason,
    shouldCheckCanonicalCommentSync,
  };
}
