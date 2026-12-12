import { durableReviewCausalIdentity } from "./clawsweeper-review-comment-state.js";
import {
  observedCheckKeys,
  retirementDiagnostics,
  reviewedRequiredChecks,
} from "./required-check-readiness.js";
import { pullRequestReviewReadinessFromReport } from "./clawsweeper-report-comment-helpers.js";
import { asRecord } from "./value-coerce.js";
import { requiredChecksForHead } from "./github-commit-checks.js";
import { reportReviewDecision } from "./report-review-decision.js";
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
  currentPullChecks: (pull: Record<string, unknown>, withDiagnostics: boolean) => unknown;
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
  const matchesPublishedReadyReview = (
    markdown: string,
    comment: Record<string, unknown> | undefined,
  ): boolean => {
    const live = durableReviewCausalIdentity(comment, number);
    return (
      live?.state === "ready" &&
      live.headSha === frontMatterValue(markdown, "pull_head_sha") &&
      live.reviewedAt === frontMatterValue(markdown, "reviewed_at") &&
      live.leaseOwner === frontMatterValue(markdown, "review_lease_owner") &&
      live.leaseCommentId === Number(frontMatterValue(markdown, "review_lease_comment_id"))
    );
  };
  let reviewPublished = false;
  let confirmedHolds = "";
  let retractingRequiredCheckPass = false;
  const prepareRequiredCheckRetraction = (
    reason: string | null,
    comment: Record<string, unknown> | undefined,
  ): string => {
    retractingRequiredCheckPass =
      Boolean(confirmedHolds) &&
      reason === "required checks changed since review" &&
      matchesPublishedReadyReview(markdownBeforeApplyDecisionMutations, comment);
    return retractingRequiredCheckPass ? confirmedHolds : "";
  };
  const canonicalBoundStaleReviewReason = (
    sourceMarkdown: string,
    comment: Record<string, unknown> | undefined,
    liveLease?: AcquiredReviewStartLease | null,
    freshPull?: Record<string, unknown>,
  ): string | null => {
    const staleReason = staleReviewCommentSyncReason(
      sourceMarkdown,
      comment,
      number,
      item.kind === "pull_request" ? currentItemContext() : undefined,
      liveLease,
    );
    const pendingCanonicalNumber = staleCanonicalPullRequestNumber(getState().markdown);
    if (staleCanonicalClosedUnmergedValidated && pendingCanonicalNumber !== null) {
      if (
        PR_CLOSE_COVERAGE_PROOF_REASONS.some((reason) =>
          reviewCommentHasCloseVerdictForCanonical(comment, number, reason, pendingCanonicalNumber),
        )
      )
        return null;
      return (
        staleReason ??
        `live durable review comment is not bound to stored canonical PR #${pendingCanonicalNumber}; fresh review required before stale comment correction`
      );
    }
    // CI can veto the comment write, but cannot undo a verified receipt
    // while the lease guard checks subsequent label cleanup.
    if (reviewPublished) return staleReason;
    if (retractingRequiredCheckPass && !matchesPublishedReadyReview(sourceMarkdown, comment))
      return staleReason ?? "durable review changed before required-check retraction";
    const newerReview = Boolean(
      staleReason && newerDurableReviewTupleVerified(sourceMarkdown, comment, number),
    );
    if (
      !newerReview &&
      item.kind === "pull_request" &&
      reportReviewDecision(sourceMarkdown).decision === "keep_open"
    ) {
      const recorded = reviewedRequiredChecks(sourceMarkdown);
      if (
        !recorded.some((entry) => entry.held === true) &&
        pullRequestReviewReadinessFromReport(sourceMarkdown).state !== "ready"
      )
        return staleReason;
      const liveChecks = freshPull
        ? currentPullChecks(
            freshPull,
            recorded.some((entry) => entry.held === false),
          )
        : currentItemContext().pullChecks;
      const reviewedHead = frontMatterValue(sourceMarkdown, "pull_head_sha") ?? "";
      const liveHead = asRecord(liveChecks).headSha;
      if (typeof liveHead === "string" && liveHead !== reviewedHead) return staleReason;
      const current = requiredChecksForHead(liveChecks, reviewedHead);
      const observed = observedCheckKeys(current);
      const held = current.attempts.filter((check) => check.failed !== false);
      const liveBase = asRecord((freshPull ?? asRecord(currentItemContext().pullRequest)).base).sha;
      const same = (entry: Record<string, unknown>, check: (typeof held)[number]) =>
        entry.key === check.key && entry.id === check.id && entry.version === check.version;
      // A partial read vetoes publication. Only positive evidence of a new
      // hold can withdraw a pass that was already published.
      const added: typeof held = [];
      let missingProof = false;
      for (const check of held) {
        const entry = recorded.find((row) => same(row, check));
        if (
          !entry &&
          check.failed === null &&
          // An unresolved lookup uses the requirement key as its ID. It
          // supplies no evidence of a replacement attempt.
          (check.id === check.key ||
            check.version === "unverified-merge" ||
            recorded.some(
              (row) => row.held === false && (row.key === check.key || row.id === check.id),
            ))
        )
          missingProof = true;
        else if (!entry) added.push(check);
        else if (entry.held === false) {
          if (typeof liveBase !== "string") missingProof = true;
          else if (liveBase !== frontMatterValue(sourceMarkdown, "main_sha")) added.push(check);
          else {
            const proof = retirementDiagnostics(check, item.repo, liveChecks);
            if (!proof) missingProof = true;
            else if (entry.diagnostics !== proof.digest) added.push(check);
          }
        }
      }
      const holds = added.length
        ? Buffer.from(JSON.stringify(added.map(({ key, name }) => ({ key, name })))).toString(
            "base64",
          )
        : "";
      if (retractingRequiredCheckPass)
        return holds === confirmedHolds ? staleReason : "required checks changed since review";
      confirmedHolds = holds;
      const changed =
        missingProof ||
        added.length > 0 ||
        recorded.some((entry) => {
          const known = current.complete || observed.has(String(entry.key));
          return entry.held === true ? known && !held.some((check) => same(entry, check)) : !known;
        });
      if (changed) return "required checks changed since review";
    }
    return staleReason;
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
    exactEventPublication && isExactEventSourceRevisionChange(item.kind, reason)
      ? markApplySkipped("skipped_changed_since_review", reason)
      : getState().staleCanonicalCommentSyncPending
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
    matchesPublishedReadyReview,
    markReviewPublished() {
      reviewPublished = true;
    },
    canonicalBoundStaleReviewReason,
    prepareRequiredCheckRetraction,
    recordActiveReviewLeaseSkip,
    recordRefreshedReviewStaleReason,
    recordReviewGuardSkip,
    recordReviewLeaseSkip,
    refreshedReviewStaleReason,
    shouldCheckCanonicalCommentSync,
  };
}
