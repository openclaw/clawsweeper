import { readFileSync } from "node:fs";
import { GitcrawlContextNotPreparedError } from "./gitcrawl-cluster-service.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import {
  unreadableReviewRecordReason,
  validateReportClose,
} from "./clawsweeper-apply-close-decision.js";
import { liveApplyCloseReasonPolicyBlock } from "./clawsweeper-apply-close-policies.js";
import type {
  ApplyCloseGuardBlock,
  ActionTaken,
  ApplyKind,
  AuthorPrBudgetApplyGate,
  CloseReason,
  Item,
  ItemKind,
  PrCloseCoverageProofGateBlock,
  ReportEntry,
} from "./clawsweeper-types.js";
import type { MaintainerDecision } from "./decision-packets.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  hasAutoCloseAllowedMetadata,
  hasVerifiedLocalCheckoutAccess,
  isApplyCloseCandidateReport,
  isRetryableCloseSkipReport,
  reportCloseReason,
  reportItemKind,
  shouldSyncReviewComment,
} from "./clawsweeper-record-metadata.js";
import { lockedConversationApplyReason } from "./clawsweeper-item-policy.js";
import { markdownRepository } from "./clawsweeper-repository-paths.js";
import { reportReviewDecision } from "./report-review-decision.js";
import {
  requiresPrCloseCoverageProof,
  requiresMaintainerProductClose,
} from "./clawsweeper-policy.js";

export function markLockedConversationApplySkipped(
  reason: string | null,
  staleCanonicalCommentSyncPending: boolean,
  markApplySkipped: (action: ActionTaken, reason: string, liveGuardVerified?: boolean) => boolean,
): boolean | null {
  if (!reason) return null;
  const action = staleCanonicalCommentSyncPending
    ? "retry_stale_canonical_comment_sync"
    : "skipped_locked_conversation";
  return markApplySkipped(
    action,
    staleCanonicalCommentSyncPending
      ? `${reason}; stale canonical comment correction remains pending`
      : reason,
    !staleCanonicalCommentSyncPending,
  );
}

export function isGuardedApplyReviewAction(
  action: string | undefined,
  isLiveRecheckGuardClose: boolean,
): boolean {
  return (
    isLiveRecheckGuardClose ||
    action === "skipped_protected_label" ||
    action === "skipped_close_exempt_label" ||
    action === "skipped_maintainer_authored" ||
    action === "skipped_invalid_decision"
  );
}

export function requiresLockedReviewCommentMutation(
  {
    commentBody,
    commentBodyMatches,
    markedReviewCommentBody,
    renderReviewCommentFromReport,
  }: Pick<
    CreateApplyDecisionWorkflowDependencies,
    | "commentBody"
    | "commentBodyMatches"
    | "markedReviewCommentBody"
    | "renderReviewCommentFromReport"
  >,
  options: {
    action: string | undefined;
    closeReason: CloseReason;
    commentSyncMinAgeDays: number;
    existingReviewComment: Record<string, unknown> | undefined;
    hasOpenLinkedPullRequest?: boolean;
    isCloseProposal: boolean;
    isLiveRecheckGuardClose: boolean;
    markdown: string;
    number: number;
    previousLabels: string[];
    reviewedSourceFresh: boolean;
    savedReviewCommentBody?: string | null;
    staleCanonicalCommentSyncPending: boolean;
    suppressAutomationMarkers: boolean;
  },
): boolean {
  const previousReviewCommentBody = commentBody(options.existingReviewComment);
  const expectedReviewComment = markedReviewCommentBody(
    options.number,
    options.savedReviewCommentBody ??
      renderReviewCommentFromReport(options.markdown, options.closeReason, {
        previousLabels: options.previousLabels,
        publishedLabels: options.previousLabels,
        suppressAutomationMarkers: options.suppressAutomationMarkers,
        ...(options.hasOpenLinkedPullRequest === undefined
          ? {}
          : { hasOpenLinkedPullRequest: options.hasOpenLinkedPullRequest }),
        ...(previousReviewCommentBody?.trim() ? { previousReviewCommentBody } : {}),
      }),
  );
  if (
    !options.staleCanonicalCommentSyncPending &&
    commentBodyMatches(options.existingReviewComment, expectedReviewComment)
  ) {
    return false;
  }
  const guarded =
    options.reviewedSourceFresh &&
    isGuardedApplyReviewAction(options.action, options.isLiveRecheckGuardClose);
  return shouldSyncReviewComment({
    syncCommentsOnly: true,
    isCloseProposal: options.isCloseProposal,
    commentSyncMinAgeDays: options.commentSyncMinAgeDays,
    reviewCommentSyncedAt: frontMatterValue(options.markdown, "review_comment_synced_at"),
    reviewCommentVerifiedAt: frontMatterValue(options.markdown, "review_comment_checked_at"),
    reviewedAt: frontMatterValue(options.markdown, "reviewed_at"),
    lastFullReviewAt: frontMatterValue(options.markdown, "last_full_review_at"),
    guardedReviewedAt: guarded ? frontMatterValue(options.markdown, "apply_checked_at") : undefined,
    hasExistingReviewComment: Boolean(options.existingReviewComment),
    needsReviewCommentBodySync: true,
    needsReviewCommentHashSync: false,
    needsReviewCommentReferenceSync:
      /^(?:none|unknown)?$/.test(frontMatterValue(options.markdown, "review_comment_id") ?? "") ||
      /^(?:none|unknown)?$/.test(frontMatterValue(options.markdown, "review_comment_url") ?? ""),
    forceReviewCommentBodySync: options.staleCanonicalCommentSyncPending || guarded,
  });
}

interface ApplyCloseGuardContext {
  applyCloseReasons: ReadonlySet<CloseReason> | null;
  applyKind: ApplyKind;
  canClosePairCounterpartInThisRun: (number: number, repo?: string) => boolean;
  closedDir: string;
  commentSyncMinAgeDays: number;
  currentAuthorPrBudgetApplyGate: () => AuthorPrBudgetApplyGate;
  currentCloseState: () => {
    closedCount: number;
    closeReason: CloseReason | undefined;
    markdown: string;
    needsReviewCommentSync: boolean;
    processedCount: number;
    storedUpdatedAt: string | undefined;
  };
  currentObsoleteFixPrBlock: () => ApplyCloseGuardBlock | null;
  currentPrCloseCoverageProofGateBlock: () => PrCloseCoverageProofGateBlock | null;
  currentStaleVersionBugBlock: () => ApplyCloseGuardBlock | null;
  fileEntries: ReportEntry[];
  isRetryableSkippedClose: boolean;
  item: Item;
  itemsDir: string;
  limit: number;
  minAgeDescription: string;
  minAgeMs: number;
  number: number;
  openReportEntry: (number: number) => ReportEntry | undefined;
  processedLimit: number;
  repo: string;
  requiredMaintainerDecision: MaintainerDecision | null;
  staleMinAgeDays: number;
}

export function createApplyCloseGuards(
  dependencies: CreateApplyDecisionWorkflowDependencies,
  {
    applyCloseReasons,
    applyKind,
    canClosePairCounterpartInThisRun,
    closedDir,
    commentSyncMinAgeDays,
    currentAuthorPrBudgetApplyGate,
    currentCloseState,
    currentObsoleteFixPrBlock,
    currentPrCloseCoverageProofGateBlock,
    currentStaleVersionBugBlock,
    fileEntries,
    isRetryableSkippedClose,
    item,
    itemsDir,
    limit,
    minAgeDescription,
    minAgeMs,
    number,
    openReportEntry,
    processedLimit,
    repo,
    requiredMaintainerDecision,
    staleMinAgeDays,
  }: ApplyCloseGuardContext,
) {
  const {
    applyBlockingProtectedLabels,
    closeReasonApplyAgeSkipReason,
    closeReasonEnabled,
    closingPullRequestsForIssue,
    collectItemContext,
    commentBodyMatches,
    commentUpdatedAt,
    duplicateCanonicalPullRequestBlockReason,
    fetchItem,
    isMaintainerAuthorAssociation,
    issueReviewCommentState,
    isVerifiedFixedCloseReason,
    itemSnapshotHash,
    markedReviewCommentBody,
    normalizeAuthorAssociation,
    openClosingPullRequestApplyReason,
    renderReviewCommentFromReport,
    reviewCommentBodyDigest,
    reviewCommentHashMatches,
    sameAuthorCounterpartApplyReason,
  } = dependencies;

  const currentCloseGatesPassed = (): boolean => {
    const { closeReason, markdown, needsReviewCommentSync, storedUpdatedAt } = currentCloseState();
    if (requiredMaintainerDecision?.required || requiresMaintainerProductClose(closeReason))
      return false;
    if (!closeReason || !closeReasonEnabled(closeReason, applyCloseReasons)) return false;
    if (needsReviewCommentSync) return false;
    if (
      !validateReportClose(
        dependencies,
        {
          repo,
          kind: item.kind,
          labels: item.labels,
          authorAssociation: item.authorAssociation,
        },
        markdown,
        closeReason,
        { requireCloseComment: !isRetryableSkippedClose },
      ).ok
    ) {
      return false;
    }
    if (
      requiresPrCloseCoverageProof(closeReason) &&
      duplicateCanonicalPullRequestBlockReason(markdown, item, {
        reportDirs: [itemsDir, closedDir],
      })
    ) {
      return false;
    }
    if (
      closeReasonApplyAgeSkipReason(item, closeReason, {
        minAgeMs,
        minAgeDescription,
        staleMinAgeDays,
      })
    ) {
      return false;
    }
    if (
      liveApplyCloseReasonPolicyBlock(dependencies, {
        closeReason,
        staleMinAgeDays,
        currentAuthorPrBudgetApplyGate,
        currentObsoleteFixPrBlock,
        currentStaleVersionBugBlock,
        item,
        markdown,
        number,
        storedUpdatedAt,
      })
    )
      return false;
    if (currentPrCloseCoverageProofGateBlock()) return false;
    return true;
  };

  const canStartSameAuthorPairCloseInThisRun = (
    counterpartNumber: number,
    counterpartKind: ItemKind,
  ): boolean => {
    const { closedCount, processedCount } = currentCloseState();

    let result = false;
    if (
      item.kind === "pull_request" &&
      counterpartKind === "issue" &&
      applyKind === "all" &&
      closedCount + 2 <= limit &&
      processedCount + 2 <= processedLimit &&
      currentCloseGatesPassed()
    ) {
      const counterpartEntry = openReportEntry(counterpartNumber);
      if (counterpartEntry) {
        const counterpartMarkdown = readFileSync(counterpartEntry.path, "utf8");
        if (unreadableReviewRecordReason(counterpartMarkdown)) return false;
        const counterpartReview = reportReviewDecision(counterpartMarkdown);
        const counterpartMaintainerDecisionBlocked =
          counterpartReview.maintainerDecision?.required === true;
        const counterpartRepo = markdownRepository(counterpartMarkdown, counterpartEntry.path);
        const counterpartReason = reportCloseReason(counterpartMarkdown);
        if (
          counterpartRepo === repo &&
          reportItemKind(counterpartMarkdown) === counterpartKind &&
          counterpartReason &&
          !counterpartMaintainerDecisionBlocked &&
          closeReasonEnabled(counterpartReason, applyCloseReasons) &&
          isApplyCloseCandidateReport(counterpartMarkdown) &&
          hasAutoCloseAllowedMetadata(counterpartMarkdown) &&
          hasVerifiedLocalCheckoutAccess(counterpartMarkdown)
        ) {
          const { item: counterpartItem, state: counterpartState } = fetchItem(counterpartNumber, {
            bypassGenerationCache: true,
          });
          if (counterpartState === "closed") {
            if (!fileEntries.some((entry) => entry.number === counterpartNumber))
              fileEntries.push(counterpartEntry);
            return true;
          }
          const counterpartReviewedAuthorAssociation = normalizeAuthorAssociation(
            frontMatterValue(counterpartMarkdown, "author_association"),
          );
          const counterpartStoredUpdatedAt = frontMatterValue(
            counterpartMarkdown,
            "item_updated_at",
          );
          const counterpartStoredHash = frontMatterValue(counterpartMarkdown, "item_snapshot_hash");
          const counterpartReviewCommentBody = renderReviewCommentFromReport(
            counterpartMarkdown,
            counterpartReason,
          );
          const counterpartReviewState = issueReviewCommentState(
            counterpartNumber,
            [counterpartReviewCommentBody, counterpartReview.publishedCloseComment],
            { bypassGenerationCache: true },
          );
          const counterpartReviewComment = counterpartReviewState.reviewComment;
          const counterpartMarkedReviewComment = markedReviewCommentBody(
            counterpartNumber,
            counterpartReviewCommentBody,
          );
          const counterpartAllowApplyCloseActionUpgrade =
            isApplyCloseCandidateReport(counterpartMarkdown);
          const counterpartMarkedReviewCommentHash = reviewCommentBodyDigest(
            counterpartMarkedReviewComment,
          );
          const counterpartNeedsReviewCommentSync = shouldSyncReviewComment({
            syncCommentsOnly: false,
            isCloseProposal: true,
            commentSyncMinAgeDays,
            reviewCommentSyncedAt: frontMatterValue(
              counterpartMarkdown,
              "review_comment_synced_at",
            ),
            hasExistingReviewComment: Boolean(counterpartReviewComment),
            needsReviewCommentBodySync: !commentBodyMatches(
              counterpartReviewComment,
              counterpartMarkedReviewComment,
              { allowApplyCloseActionUpgrade: counterpartAllowApplyCloseActionUpgrade },
            ),
            needsReviewCommentHashSync: !reviewCommentHashMatches(
              counterpartReviewComment,
              counterpartMarkedReviewComment,
              frontMatterValue(counterpartMarkdown, "review_comment_sha256"),
              counterpartMarkedReviewCommentHash,
              { allowApplyCloseActionUpgrade: counterpartAllowApplyCloseActionUpgrade },
            ),
            needsReviewCommentReferenceSync:
              /^(?:none|unknown)?$/.test(
                frontMatterValue(counterpartMarkdown, "review_comment_id") ?? "",
              ) ||
              /^(?:none|unknown)?$/.test(
                frontMatterValue(counterpartMarkdown, "review_comment_url") ?? "",
              ),
            forceReviewCommentBodySync: false,
          });
          const counterpartReviewCommentOnlyUpdate =
            counterpartItem.updatedAt === commentUpdatedAt(counterpartReviewComment);
          const counterpartUpdatedSinceReview = Boolean(
            counterpartStoredUpdatedAt && counterpartItem.updatedAt !== counterpartStoredUpdatedAt,
          );
          let counterpartContext: ReturnType<typeof collectItemContext>;
          try {
            counterpartContext = collectItemContext(counterpartItem, {
              fullTimelineForRelations: true,
              bypassGenerationCache: true,
            });
          } catch (error) {
            if (error instanceof GitcrawlContextNotPreparedError) return false;
            throw error;
          }
          const counterpartSnapshotChanged =
            !counterpartStoredUpdatedAt &&
            counterpartStoredHash &&
            itemSnapshotHash(counterpartItem, counterpartContext) !== counterpartStoredHash &&
            !counterpartReviewCommentOnlyUpdate;
          const counterpartOpenClosingPullRequestReason = openClosingPullRequestApplyReason(
            closingPullRequestsForIssue(counterpartNumber),
            (pullNumber, pullRepo) =>
              canClosePairCounterpartInThisRun(pullNumber, pullRepo) ||
              (pullNumber === number && (pullRepo === undefined || pullRepo === repo)),
          );
          const counterpartSameAuthorReason = sameAuthorCounterpartApplyReason(
            counterpartItem,
            counterpartContext.relatedItems ?? [],
            (relatedNumber, relatedKind) =>
              canClosePairCounterpartInThisRun(relatedNumber) ||
              (relatedNumber === number && relatedKind === item.kind),
          );
          const counterpartPolicyBlock = liveApplyCloseReasonPolicyBlock(dependencies, {
            closeReason: counterpartReason,
            staleMinAgeDays,
            comments: counterpartReviewState.comments,
            currentAuthorPrBudgetApplyGate: () =>
              dependencies.authorPrBudgetApplyGateSafe(
                counterpartNumber,
                counterpartItem,
                counterpartMarkdown,
              ),
            currentObsoleteFixPrBlock: () =>
              dependencies.obsoleteFixPrApplyBlockSafe(counterpartNumber, counterpartItem),
            currentStaleVersionBugBlock: () =>
              dependencies.staleVersionBugApplyBlockSafe(counterpartNumber, counterpartItem),
            item: counterpartItem,
            markdown: counterpartMarkdown,
            number: counterpartNumber,
            storedUpdatedAt: counterpartStoredUpdatedAt,
          });
          result =
            counterpartState === "open" &&
            lockedConversationApplyReason(counterpartItem) === null &&
            counterpartPolicyBlock === null &&
            counterpartItem.kind === counterpartKind &&
            applyBlockingProtectedLabels(counterpartItem.labels, counterpartReason).length === 0 &&
            (isVerifiedFixedCloseReason(counterpartReason) ||
              (!isMaintainerAuthorAssociation(
                normalizeAuthorAssociation(counterpartItem.authorAssociation),
              ) &&
                !isMaintainerAuthorAssociation(counterpartReviewedAuthorAssociation))) &&
            (!counterpartUpdatedSinceReview || counterpartReviewCommentOnlyUpdate) &&
            !counterpartSnapshotChanged &&
            !counterpartNeedsReviewCommentSync &&
            validateReportClose(
              dependencies,
              {
                repo: counterpartRepo,
                kind: counterpartItem.kind,
                labels: counterpartItem.labels,
                authorAssociation: counterpartItem.authorAssociation,
              },
              counterpartMarkdown,
              counterpartReason,
              { requireCloseComment: !isRetryableCloseSkipReport(counterpartMarkdown) },
            ).ok &&
            closeReasonApplyAgeSkipReason(counterpartItem, counterpartReason, {
              minAgeMs,
              minAgeDescription,
              staleMinAgeDays,
            }) === null &&
            counterpartOpenClosingPullRequestReason === null &&
            counterpartSameAuthorReason === null;
          if (result && !fileEntries.some((entry) => entry.number === counterpartNumber)) {
            fileEntries.push(counterpartEntry);
          }
        }
      }
    }

    return result;
  };

  return { canStartSameAuthorPairCloseInThisRun };
}
