import { ghPaged } from "./clawsweeper-github-context.js";
import { hostedCodexProfile } from "./codex-item-profile.js";
import {
  isScheduledReadOnlyDecision,
  isScheduledIssueRepeat,
  scheduledStalePrScope,
  STALE_PR_ONLY,
  hasScheduledSecurityHold,
} from "./scheduled-advisory-policy.js";
import { isOpenClawStalePr, scheduledAdvisoryLabelHold } from "./clawsweeper-item-policy.js";
import { withGitHubRuntimeBudget } from "./clawsweeper-github-runtime.js";
import { configuredGitcrawlClusterService } from "./gitcrawl-cluster-service.js";
import { sha256 } from "./content-hash.js";
import { GitHubItemMovedError } from "./github-item-identity.js";
import {
  isExplicitReviewRequest,
  requiresMaintainerReviewRequest,
  legacyIssueMayRepeat,
} from "./maintainer-review-policy.js";
import {
  createOversizedPrFreshnessGuard,
  parseOversizedPrSourceSnapshot,
  pendingOversizedLabelRemoval,
} from "./clawsweeper-oversized-pr-freshness.js";
import { REVIEW_SECTIONS, requiresPrCloseCoverageProof } from "./clawsweeper-policy.js";
import {
  oversizedPrCloseEnabled,
  parseOversizedPullRequestEvidence,
  oversizedPullRequestContext,
  oversizedPullRequestLiveBlock,
} from "./clawsweeper-oversized-pr-policy.js";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { reportPublicationPolicy } from "./manual-publication-policy.js";
import { issueSourceDriftReason } from "./clawsweeper-source-revision.js";
import {
  assertManualPublicationAuthority,
  ManualPublicationAuthorityTransportError,
} from "./manual-publication-authority.js";
import { createApplyCandidateGuards } from "./clawsweeper-apply-candidate-guards.js";
import {
  unreadableReviewRecordReason,
  validateReportClose,
} from "./clawsweeper-apply-close-decision.js";
import { executeApplyClose } from "./clawsweeper-apply-close-execution.js";
import {
  createApplyCloseGuards,
  isGuardedApplyReviewAction,
  markLockedConversationApplySkipped,
  requiresLockedReviewCommentMutation,
} from "./clawsweeper-apply-close-guards.js";
import { evaluateApplyClosePolicy } from "./clawsweeper-apply-close-policies.js";
import { lowSignalMaintainerCommentBlock } from "./clawsweeper-apply-guard-policy.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import { createApplyLeaseGuards } from "./clawsweeper-apply-lease-guards.js";
import { primaryBodySourceSha256 } from "./clawsweeper-primary-body.js";
import {
  type ApplySelfMutationItemReceipt,
  createApplyProofFreshnessGuards,
} from "./clawsweeper-apply-proof-freshness.js";
import { syncApplyPullRequestLabels } from "./clawsweeper-apply-pull-request-labels.js";
import { prStatusLabelForKind } from "./clawsweeper-label-policy.js";
import { promoteApplyPullRequest } from "./clawsweeper-apply-pull-request-promotion.js";
import { syncApplyReportLabels } from "./clawsweeper-apply-report-labels.js";
import { createApplyReviewActivityGuard } from "./clawsweeper-apply-review-activity.js";
import { createApplyReviewGuards } from "./clawsweeper-apply-review-guards.js";
import {
  applyReviewedSourceDriftEvidence,
  createApplyChangedSinceReviewMarker,
  createApplySourceFreshness,
} from "./clawsweeper-apply-source-freshness.js";
import { createApplyRecordOperations } from "./clawsweeper-apply-records.js";
import {
  boolArg,
  itemNumbersArg,
  numberArg,
  optionalNumberArg,
  stringArg,
  type Args,
} from "./clawsweeper-args.js";
import {
  DAY_MS,
  DEFAULT_CODEX_MODEL,
  STALE_INSUFFICIENT_INFO_MIN_AGE_DAYS,
  isGitHubVerifiedFixedPullRequestSource,
} from "./clawsweeper-policy.js";
import { rawCommentBody } from "./clawsweeper-review-comments.js";
import { previousReviewStatus } from "./clawsweeper-markdown.js";
import { isStalePullRequestReviewLabel } from "./clawsweeper-review-comment-identity.js";
import {
  canPatchReviewComment,
  previousReviewForRender,
  losslessReviewComment,
} from "./clawsweeper-review-comment-state.js";
import { DurableReviewPublicationBlockedError } from "./clawsweeper-review-comment-publication.js";
import {
  completeActivityContextSymbol,
  labelOnlyActivityContextSymbol,
} from "./clawsweeper-types.js";
import type {
  AcquiredReviewStartLease,
  ActionTaken,
  ApplyResult,
  BulkFilerRepositoryPermissionCache,
  CloseReason,
  GitHubRuntimeBudget,
  ItemContext,
  PrCloseCoverageProofGateBlock,
  PrStatusLabelKind,
  ReportEntry,
  ReviewCommentRenderOptions,
} from "./clawsweeper-types.js";
import { type DecisionPacketSubjectState, type MaintainerDecision } from "./decision-packets.js";
import {
  GitHubRateLimitError,
  isGitHubForbiddenError,
  isGitHubNotFoundError,
  isGitHubRequiresAuthenticationError,
  isLockedConversationCommentError,
} from "./github-retry.js";
import { type PrCloseCoverageProofRuntime } from "./pr-close-coverage-proof.js";
import {
  compareReviewedPrActivityCursors,
  isReviewedPrActivityCursor,
} from "./review-activity-cursor.js";
import {
  clearResolvedReviewRecoveryLabel,
  REVIEW_RECOVERY_STUCK_LABEL,
} from "./review-recovery-label-backfill.js";
import { isAutoCloseAllowed, repositoryProfileFor } from "./repository-profiles.js";
import { stableJson } from "./stable-json.js";
import { LiveReadGeneration, type GenerationBoundValue } from "./live-read-generation.js";
import { asRecord, login } from "./value-coerce.js";
import {
  frontMatterStringArray,
  frontMatterValue,
  replaceFrontMatterValue,
  replaceSectionValue,
} from "./report-front-matter.js";
import {
  exactEventReviewLeaseDisposition,
  hasVerifiedLocalCheckoutAccess,
  isApplyCloseCandidateReport,
  isLiveRecheckCloseGuardReport,
  isPairBlockedCloseReport,
  isRetryableCloseSkipReport,
  isRetryableKeptOpenCloseReport,
  isRetryablePrCloseCoverageProofReport,
  reviewLeaseRevisionFromReport,
  shouldProbeClosedStateReport,
  shouldSyncReviewComment,
} from "./clawsweeper-record-metadata.js";
import { lockedConversationApplyReason } from "./clawsweeper-item-policy.js";
import { prAutoCloseExemptDecisionReason } from "./clawsweeper-apply-guard-activity.js";
import { reportReviewDecision } from "./report-review-decision.js";

export function createApplyDecisionWorkflow(dependencies: CreateApplyDecisionWorkflowDependencies) {
  const {
    actionLedgerItemKey,
    applyBlockingProtectedLabels,
    applyKindArg,
    ApplyMutationReviewGuardError,
    CLAWSWEEPER_BOT_AUTHORS,
    applyPrCloseCoverageProofBlockedReport,
    applyProtectedLabelReason,
    applyRuntimeBudgetYieldResults,
    beginIssueLabelMutationBatch,
    closeReasonApplyAgeSkipReason,
    closeReasonEnabled,
    closeReasonFilterText,
    closeReasonsArg,
    closingPullRequestsForIssue,
    collectItemContext,
    commentBodyMatches,
    commentId,
    commentUpdatedAt,
    completeStaleCanonicalCommentSyncReport,
    contextHasNonAutomationActivityAfter,
    decisionPacketsDirFromArgs,
    defaultClosedDir,
    defaultItemsDir,
    defaultPlansDir,
    deleteOwnedDedicatedReviewStartLease,
    discardIssueLabelMutationBatch,
    duplicateCanonicalPullRequestBlockReason,
    ensureDir,
    fetchItem,
    fetchReviewedPrActivityCursor,
    finishApplyMutationAttempt,
    flushIssueLabelMutationBatch,
    freshPullRequestReviewHead,
    ghJson,
    GitHubRuntimeBudgetError,
    guardedOpenApplyProofFields,
    isMaintainerAuthorAssociation,
    issueReviewComment,
    isVerifiedFixedCloseReason,
    liveIssueSourceRevision,
    lowSignalUnmergeablePrApplyBlockReasonSafe,
    markedReviewCommentBody,
    mutationErrorMessage,
    normalizeAuthorAssociation,
    normalizeLabelName,
    openClosingPullRequestApplyReason,
    orderedApplyItemNumbers,
    pairCloseKey,
    PR_CLOSE_COVERAGE_PROOF_SCHEMA_PATH,
    prCloseCoverageProofPromptTemplate,
    pullHeadShaFromContext,
    recordApplyActionEvents,
    recordApplyActionLedgerItemResults,
    recordApplyMutationBoundary,
    resetGuardReadCache,
    setGuardReadGeneration,
    removeCurrentCursorTraceItem,
    removeIssueLabel,
    renderReviewCommentFromReport,
    repoFromArgs,
    reportEntriesForDir,
    reviewCommentBodyDigest,
    reviewCommentHashMatches,
    ROOT,
    runtimeBudgetExceeded,
    sameAuthorCounterpartApplyReason,
    staleCanonicalCommentSyncPendingReason,
    stalePullRequestReviewComment,
    stalePullRequestReviewHead,
    startApplyActionLedger,
    startApplyActionLedgerItem,
    startApplyMutationAttempt,
    syncWorkPlanFromReport,
    targetRepo,
    updateReviewCommentMetadata,
    upsertReviewComment,
    withGuardReadOptions,
  } = dependencies;

  async function applyDecisionsCommandInner(
    args: Args,
    runtimeBudget: GitHubRuntimeBudget,
  ): Promise<void> {
    configuredGitcrawlClusterService();
    const profile = repoFromArgs(args);
    const recordRoot = resolve(stringArg(args.record_root, ROOT));
    const itemsDir = resolve(stringArg(args.items_dir, defaultItemsDir()));
    const closedDir = resolve(stringArg(args.closed_dir, defaultClosedDir()));
    const plansDir = resolve(stringArg(args.plans_dir, defaultPlansDir()));
    const decisionPacketsDir = decisionPacketsDirFromArgs(args, itemsDir, closedDir);
    const limit = numberArg(args.limit, 20);
    const processedLimit = numberArg(args.processed_limit, Math.max(limit * 2, 50));
    const minAgeDays = numberArg(args.min_age_days, 0);
    const minAgeMinutes = optionalNumberArg(args.min_age_minutes);
    const minAgeMs = minAgeMinutes === undefined ? minAgeDays * DAY_MS : minAgeMinutes * 60 * 1000;
    const minAgeDescription =
      minAgeMinutes === undefined ? `${minAgeDays} days` : `${minAgeMinutes} minutes`;
    const applyKind = applyKindArg(args.apply_kind);
    const applyCloseReasons = closeReasonsArg(args.apply_close_reasons);
    const staleMinAgeDays = numberArg(
      args.stale_min_age_days,
      STALE_INSUFFICIENT_INFO_MIN_AGE_DAYS,
    );
    const closeDelayMs = numberArg(args.close_delay_ms, 2_000);
    const progressEvery = Math.max(1, numberArg(args.progress_every, 10));
    const dryRun = boolArg(args.dry_run);
    const canonicalBaselineDir = stringArg(
      args.canonical_record_baseline_dir,
      process.env.CLAWSWEEPER_CANONICAL_RECORD_BASELINE_DIR ?? "",
    ).trim();
    const requirePrecomputedPrCloseCoverageProof = boolArg(
      args.require_precomputed_pr_close_coverage_proof,
    );
    const syncCommentsOnly = boolArg(args.sync_comments_only);
    const suppressAutomationMarkers = boolArg(args.suppress_automation_markers);
    const requestedSyncCommentsOnly = syncCommentsOnly;
    const requestedSuppressAutomationMarkers = suppressAutomationMarkers;
    const emitEventApplyProof = boolArg(args.event_apply_proof);
    const exactEventPublication = boolArg(args.exact_event_publication);
    const commentSyncMinAgeDays = numberArg(args.comment_sync_min_age_days, 0);
    const reportPath = resolve(stringArg(args.report_path, join(ROOT, "apply-report.json")));
    const artifactDir = resolve(stringArg(args.artifact_dir, join(ROOT, "artifacts", "apply")));
    const cursorTraceArg = stringArg(args.cursor_trace, "").trim();
    const cursorTracePath = cursorTraceArg ? resolve(cursorTraceArg) : null;
    const commentSyncCursor = optionalNumberArg(args.comment_sync_cursor);
    if (
      commentSyncCursor !== undefined &&
      (!Number.isSafeInteger(commentSyncCursor) || commentSyncCursor < 0)
    ) {
      throw new Error("Invalid --comment-sync-cursor");
    }
    const prCloseCoverageProofRuntime: PrCloseCoverageProofRuntime = {
      model: stringArg(args.codex_model, DEFAULT_CODEX_MODEL),
      reasoningEffort: stringArg(args.codex_reasoning_effort, hostedCodexProfile().reasoningEffort),
      sandboxMode: stringArg(args.codex_sandbox, "read-only"),
      serviceTier: stringArg(args.codex_service_tier, hostedCodexProfile().serviceTier),
      timeoutMs: numberArg(args.codex_timeout_ms, 600_000),
      workDir: join(artifactDir, "pr-close-coverage-proof"),
      rootDir: ROOT,
      schemaPath: PR_CLOSE_COVERAGE_PROOF_SCHEMA_PATH,
      promptTemplate: prCloseCoverageProofPromptTemplate(),
      ...(process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN
        ? { ghToken: process.env.CLAWSWEEPER_PROOF_INSPECTION_TOKEN }
        : {}),
    };
    const startedAtMs = Date.now();
    const { maxRuntimeMs } = runtimeBudget;
    const bulkFilerRepositoryPermissionCache: BulkFilerRepositoryPermissionCache = new Map();
    const requestedItemNumbers = itemNumbersArg(args.item_numbers, args.item_number);
    const requestedItemNumberSet = new Set(requestedItemNumbers);
    const reconciliationDeferredItemNumbers = new Set(
      itemNumbersArg(
        args.deferred_item_numbers ?? process.env.CLAWSWEEPER_RECONCILIATION_DEFERRED_ITEM_NUMBERS,
        undefined,
      ),
    );
    const requestedItemOrder = orderedApplyItemNumbers(args.item_numbers, args.item_number);
    const requestedItemOrderIndex = new Map(
      requestedItemOrder.map((number, index) => [number, index]),
    );
    const advancingCommentSyncNumbers =
      commentSyncCursor === undefined
        ? []
        : requestedItemNumbers.filter((number) => number > commentSyncCursor);
    const commentSyncFrontier =
      commentSyncCursor === undefined || requestedItemNumbers.length === 0
        ? undefined
        : Math.min(
            ...(advancingCommentSyncNumbers.length > 0
              ? advancingCommentSyncNumbers
              : requestedItemNumbers),
          );
    const results: ApplyResult[] = [];
    const examinedItemNumbers: number[] = [];
    let closedCount = 0;
    let processedCount = 0;
    const logProgress = (message: string): void => {
      const counts = results.reduce<Record<string, number>>((accumulator, result) => {
        accumulator[result.action] = (accumulator[result.action] ?? 0) + 1;
        return accumulator;
      }, {});
      console.error(
        [
          `[apply] ${new Date().toISOString()} ${message}`,
          `closed=${closedCount}/${limit}`,
          `processed=${processedCount}/${processedLimit}`,
          `counts=${JSON.stringify(counts)}`,
        ].join(" "),
      );
    };
    const maybeLogProgress = (message: string): void => {
      if (processedCount % progressEvery === 0) logProgress(message);
    };
    const {
      applyReportEntriesForDir,
      createOpenReportLookup,
      captureApplyCanonicalBaseline,
      syncDecisionPacketMarkdown,
      writeReportMarkdown,
    } = createApplyRecordOperations({
      ...dependencies,
      applyKind,
      canonicalBaselineDir,
      closedDir,
      decisionPacketsDir,
      dryRun,
      itemsDir,
      plansDir,
      profile,
      recordRoot,
      requestedItemNumberSet,
      syncCommentsOnly,
    });

    const fileEntries = applyReportEntriesForDir(itemsDir, "items").sort(
      commentSyncFrontier !== undefined
        ? (left, right) =>
            Number(right.number === commentSyncFrontier) -
              Number(left.number === commentSyncFrontier) ||
            (requestedItemOrderIndex.get(left.number) ?? Number.MAX_SAFE_INTEGER) -
              (requestedItemOrderIndex.get(right.number) ?? Number.MAX_SAFE_INTEGER) ||
            left.number - right.number
        : cursorTracePath
          ? (left, right) =>
              (requestedItemOrderIndex.get(left.number) ?? Number.MAX_SAFE_INTEGER) -
                (requestedItemOrderIndex.get(right.number) ?? Number.MAX_SAFE_INTEGER) ||
              left.number - right.number
          : (left, right) =>
              left.priority - right.priority ||
              left.applyCheckedAt - right.applyCheckedAt ||
              left.number - right.number,
    );
    const boundedExactSelection = exactEventPublication && requestedItemNumberSet.size > 0;
    const openReportEntry = createOpenReportLookup(fileEntries, boundedExactSelection);
    const pairedIssueCloseoutReportKeys = new Set<string>();
    const closedThisRun = new Set<string>();
    const authorPrBudgetClosesThisRun = new Map<string, number>();
    // Counts every same-author PR closed this run regardless of reason: the budget
    // projection must see closes GitHub Search has not indexed yet, whatever closed them.
    const authorPrClosesThisRun = new Map<string, number>();
    const recordAuthorPrClose = (
      author: string,
      closeReason: CloseReason | "none" | null,
    ): void => {
      const authorKey = author.trim().toLowerCase();
      if (!authorKey) return;
      authorPrClosesThisRun.set(authorKey, (authorPrClosesThisRun.get(authorKey) ?? 0) + 1);
      if (closeReason === "author_pr_budget_exceeded") {
        authorPrBudgetClosesThisRun.set(
          authorKey,
          (authorPrBudgetClosesThisRun.get(authorKey) ?? 0) + 1,
        );
      }
    };
    const applyLedger = startApplyActionLedger({
      applyKind,
      closeReasons: applyCloseReasons,
      dryRun,
      syncCommentsOnly,
      requestedItemNumbers,
      reportPath,
      candidates: fileEntries,
    });
    const mutationByItem = new Map<string, boolean>();
    let activeApplyItem: { repo: string; number: number; mutationOccurred: boolean } | null = null;
    let applyEventsFinalized = false;
    const writeCursorTrace = (): void => {
      if (!cursorTracePath) return;
      ensureDir(dirname(cursorTracePath));
      writeFileSync(
        cursorTracePath,
        `${JSON.stringify(
          { schema_version: 1, examined_item_numbers: examinedItemNumbers },
          null,
          2,
        )}\n`,
        "utf8",
      );
    };
    const finishApply = (failed = false, failure?: unknown): void => {
      if (applyEventsFinalized) return;
      const publicResults = results.map(
        ({ mutationOccurred: _mutationOccurred, commentMutationOccurred, ...result }) => ({
          ...result,
          ...(emitEventApplyProof &&
          result.action === "kept_open" &&
          commentMutationOccurred === true
            ? { commentMutationOccurred: true }
            : {}),
        }),
      );
      let publicationError: unknown = null;
      try {
        ensureDir(dirname(reportPath));
        writeFileSync(reportPath, JSON.stringify(publicResults, null, 2), "utf8");
        writeCursorTrace();
      } catch (error) {
        publicationError = error;
      }
      // Reload current run evidence, including interrupted paired mutations, without
      // retaining unrelated open records or the full archived history.
      const finalEntryNumbers = new Set([
        ...requestedItemNumberSet,
        ...results.flatMap((result) => (result.number > 0 ? [result.number] : [])),
        ...[...applyLedger.items.values()]
          .filter((state) => state.started && !state.terminal)
          .map((state) => state.entry.number),
        ...(activeApplyItem ? [activeApplyItem.number] : []),
      ]);
      const finalEntries = new Map<number, ReportEntry>();
      for (const finalEntry of [
        ...reportEntriesForDir(itemsDir, finalEntryNumbers),
        ...reportEntriesForDir(closedDir, finalEntryNumbers),
      ].filter((candidate) => candidate.repo === targetRepo())) {
        finalEntries.set(finalEntry.number, finalEntry);
      }
      recordApplyActionEvents({
        ledger: applyLedger,
        results,
        entries: finalEntries,
        mutationByItem,
        dryRun,
        reportPath,
        failed: failed || publicationError !== null,
        failure: failure ?? publicationError,
        ...(activeApplyItem ? { inFlightItem: activeApplyItem } : {}),
      });
      applyEventsFinalized = true;
      if (publicationError) throw publicationError;
      logProgress(failed ? "failed apply" : "finished apply");
      console.log(JSON.stringify(publicResults, null, 2));
    };
    let activeApplyMutationLease: {
      itemNumber: number;
      lease: AcquiredReviewStartLease;
    } | null = null;
    const currentPublicationLease = (): AcquiredReviewStartLease | null =>
      activeApplyMutationLease?.lease ?? null;
    // Spend the remaining time only on releasing a known lease. Keep the original
    // deadline and the separate report-flush reserve, even after work has yielded.
    const leaseCleanupBudget = { ...runtimeBudget };
    const leaseCleanupReserveMs = Math.min(10_000, Math.floor(runtimeBudget.maxRuntimeMs / 10));
    const releaseOwnedApplyLease = (itemNumber: number, lease: AcquiredReviewStartLease) =>
      withGitHubRuntimeBudget(leaseCleanupBudget, () =>
        deleteOwnedDedicatedReviewStartLease(itemNumber, lease, { throwOnError: true }),
      );
    const releaseActiveApplyMutationLease = (applySucceeded = false): void => {
      const active = activeApplyMutationLease;
      activeApplyMutationLease = null;
      delete runtimeBudget.leaseCleanupReserveMs;
      if (!active) return;
      try {
        releaseOwnedApplyLease(active.itemNumber, active.lease);
      } catch (error) {
        if (error instanceof GitHubRateLimitError) throw error;
        if (applySucceeded && error instanceof ManualPublicationAuthorityTransportError) {
          releaseOwnedApplyLease(active.itemNumber, active.lease);
          return;
        }
        console.error(
          `[apply] could not delete owned review lease comment ${active.lease.commentId}: ${mutationErrorMessage(error)}`,
        );
      }
    };
    runtimeBudget.onFailure = (error: unknown): void => {
      releaseActiveApplyMutationLease();
      if (applyEventsFinalized) return;
      try {
        finishApply(true, error);
      } catch (finalizationError) {
        console.error(
          `[action-ledger] failed to finalize partial apply events: ${
            finalizationError instanceof Error
              ? finalizationError.message
              : String(finalizationError)
          }`,
        );
      }
    };
    runtimeBudget.onYield = (reason: string, resumeCurrent = true): void => {
      releaseActiveApplyMutationLease();
      const interruptedItem = resumeCurrent ? activeApplyItem : null;
      if (interruptedItem) {
        removeCurrentCursorTraceItem(examinedItemNumbers, interruptedItem.number);
      }
      for (const result of interruptedItem
        ? applyRuntimeBudgetYieldResults(interruptedItem.number, reason)
        : [{ number: 0, action: "skipped_runtime_budget" as const, reason }]) {
        if (
          !results.some(
            (existing) =>
              existing.number === result.number && existing.action === "skipped_runtime_budget",
          )
        ) {
          results.push(result);
        }
      }
      logProgress(`budget stop, resume next cycle: ${reason}`);
      finishApply();
    };
    if (fileEntries.length === 0 && !existsSync(itemsDir)) {
      console.log("No items directory.");
      finishApply();
      return;
    }
    logProgress(
      `starting apply: files=${fileEntries.length} dry_run=${dryRun} apply_kind=${applyKind} min_age=${minAgeDescription} apply_close_reasons=${closeReasonFilterText(applyCloseReasons)} stale_min_age_days=${staleMinAgeDays} close_delay_ms=${closeDelayMs} sync_comments_only=${syncCommentsOnly} suppress_automation_markers=${suppressAutomationMarkers} comment_sync_min_age_days=${commentSyncMinAgeDays} comment_sync_cursor=${commentSyncCursor ?? "none"} max_runtime_ms=${maxRuntimeMs} item_numbers=${requestedItemNumbers.join(",") || "all"} reconciliation_deferred=${[...reconciliationDeferredItemNumbers].join(",") || "none"}`,
    );
    // oxfmt-ignore
    for (const entry of fileEntries) {
      if (pairedIssueCloseoutReportKeys.has(pairCloseKey(entry.repo, entry.number))) continue;
      releaseActiveApplyMutationLease();
      resetGuardReadCache();
      const file = entry.name;
      const path = entry.path;
      if (runtimeBudgetExceeded(startedAtMs, maxRuntimeMs, Date.now())) {
        const reason =
          runtimeBudget.limitReason ?? `max runtime ${maxRuntimeMs}ms reached`;
        runtimeBudget.onYield?.(reason, false);
        return;
      }
      let markdown = entry.markdown;
      const publicationPolicy = reportPublicationPolicy(markdown);
      const restrictedPublication = Boolean(publicationPolicy);
      // Only fresh reports minted with this separate policy are eligible. Neither
      // the review publisher nor any old record/comment-only report can close.
      const scopedReason = publicationPolicy === STALE_PR_ONLY ? reportReviewDecision(markdown).closeReason : undefined;
      const staleApply = publicationPolicy === STALE_PR_ONLY && !exactEventPublication && !requestedSyncCommentsOnly &&
        entry.repo === "openclaw/openclaw" && frontMatterValue(markdown, "type") === "pull_request" &&
        frontMatterValue(markdown, "repository") === entry.repo && frontMatterValue(markdown, "number") === String(entry.number) &&
        (scopedReason === "abandoned_pr" || scopedReason === "stalled_unproven_pr") && isApplyCloseCandidateReport(markdown);
      if (restrictedPublication && !exactEventPublication && !staleApply) continue;
      if (restrictedPublication && exactEventPublication) assertManualPublicationAuthority(markdown, entry.repo, entry.number);
      const syncCommentsOnly = (restrictedPublication && !staleApply) || requestedSyncCommentsOnly;
      const suppressAutomationMarkers = restrictedPublication || requestedSuppressAutomationMarkers;
      const repo = entry.repo;
      const number = entry.number;
      let mutationLedgerEntry: ReportEntry = entry;
      const liveReadGeneration = new LiveReadGeneration();
      setGuardReadGeneration(liveReadGeneration);
      const fetchApplyItem = (
        itemNumber: number,
        options: { bypassGenerationCache?: boolean } = {},
      ) => fetchItem(itemNumber, { ...options, liveReadGeneration });
      let preparedCollectItemContext = collectItemContext;
      const collectApplyItemContext = (
        contextItem: Parameters<typeof collectItemContext>[0],
        options: NonNullable<Parameters<typeof collectItemContext>[1]> = {},
      ) => preparedCollectItemContext(contextItem, { ...options, liveReadGeneration });
      const applyReadDependencies: CreateApplyDecisionWorkflowDependencies = {
        ...dependencies,
        fetchItem: fetchApplyItem,
        collectItemContext: collectApplyItemContext,
        postReviewStartStatusComment: (options) => {
          runtimeBudget.leaseCleanupReserveMs = leaseCleanupReserveMs;
          return dependencies.postReviewStartStatusComment({ ...options, leaseCleanupBudget });
        },
      };
      activeApplyItem = { repo, number, mutationOccurred: false };
      startApplyActionLedgerItem(applyLedger, entry);
      const applyItemResultStart = results.length;
      let oversizedPublicationResult: ApplyResult | undefined;
      let applyItemFailed = false;
      let currentApplyMutationGuard: (() => string | null) | null = null;
      let postDeferredItemMutationLease: (() => string | null) | null = null;
      let currentCloseMutationPolicyGuard: ((mutationNumber: number) => string | null) | null = null;
      let recordApplyMutationGuardReason: ((reason: string) => boolean) | null = null;
      let issueLabelBatchActive = false;
      let pendingStaleHead: string | undefined;
      let preserveGuardReadCacheAfterMutation = false;
      let mutationGuardBoundaryCached = false;
      let mutationGuardBoundaryReason: string | null = null;
      let currentApplyMutationBoundaryBlockReason = (): string | null => null;
      let deferredSelfMutationReceipt = false;
      let publishedIssueLabelMutation = false;
      let publishedReviewLabelMutation = false;
      let rememberSelfMutationUpdatedAt = (
        _options: {
          ownedWriteUpdatedAt?: string | undefined;
          postReviewActivityStartedAtMs?: number;
          requiresReviewedPrActivityCursor?: boolean;
        } = {},
      ): boolean => false;
      let reconcileSkippedIssueLabelAdditions = (_labels: readonly string[]): void => {};
      let refreshRenderedReviewComment = (): void => {};
      let restoreDiscardedIssueLabelState = (): void => {};
      let resetGenerationBoundReads = (): void => {};
      const rememberPublishedLabelSync = (): void => {
        if (dryRun) return;
        publishedIssueLabelMutation = true;
        markdown = replaceFrontMatterValue(markdown, "labels_synced_at", new Date().toISOString());
      };
      const rememberLabelMutationUpdatedAt = (): void => {
        if (issueLabelBatchActive) deferredSelfMutationReceipt = true;
        else {
          rememberPublishedLabelSync();
          rememberSelfMutationUpdatedAt();
        }
      };
      const previousApplyMutationRunner = dependencies.activeApplyMutationRunner;
      const resetMutationGuardBoundary = (): void => {
        mutationGuardBoundaryCached = false;
        mutationGuardBoundaryReason = null;
        resetGuardReadCache();
      };
      const rememberLabelMutationResult = (confirmed: boolean, labels: readonly string[]): void => {
        if (confirmed) rememberPublishedLabelSync();
        publishedReviewLabelMutation ||= confirmed && labels.some(isStalePullRequestReviewLabel);
        rememberSelfMutationUpdatedAt();
        deferredSelfMutationReceipt = false;
        resetMutationGuardBoundary();
      };
      const flushIssueLabelBatch = (rememberMutation = true): boolean => {
        if (!issueLabelBatchActive) return false;
        try {
          resetMutationGuardBoundary();
          const result = flushIssueLabelMutationBatch(
            number,
            resetMutationGuardBoundary,
            rememberLabelMutationResult,
          );
          if (result.skippedAdditions.length > 0) {
            reconcileSkippedIssueLabelAdditions(result.skippedAdditions);
          }
          if (result.itemMutationPublished && rememberMutation && deferredSelfMutationReceipt) {
            rememberSelfMutationUpdatedAt();
            deferredSelfMutationReceipt = false;
          }
          if (pendingStaleHead) {
            markdown = replaceFrontMatterValue(markdown, "current_pull_head_sha", pendingStaleHead);
          }
          issueLabelBatchActive = false;
          refreshRenderedReviewComment();
          return result.itemMutationPublished;
        } catch (error) {
          if (error instanceof ApplyMutationReviewGuardError || pendingStaleHead) {
            restoreDiscardedIssueLabelState();
          }
          if (pendingStaleHead && isGitHubRequiresAuthenticationError(error)) {
            throw new ApplyMutationReviewGuardError("GitHub rejected stale review label sync with Requires authentication");
          }
          throw error;
        } finally {
          issueLabelBatchActive = false;
        }
      };
      const discardIssueLabelBatch = (): void => {
        if (!issueLabelBatchActive) return;
        try {
          discardIssueLabelMutationBatch(number);
          restoreDiscardedIssueLabelState();
        } finally {
          issueLabelBatchActive = false;
        }
      };
      const writeReportAfterDiscardingIssueLabelBatch = (
        reportPath: string,
        nextMarkdown: string,
      ): void => {
        markdown = nextMarkdown;
        discardIssueLabelBatch();
        writeReportMarkdown(reportPath, markdown);
      };
      try {
      const markMutationObserved = (mutationEntry = mutationLedgerEntry): void => {
        if (dryRun) return;
        liveReadGeneration.invalidate();
        resetGenerationBoundReads();
        if (!preserveGuardReadCacheAfterMutation) resetMutationGuardBoundary();
        activeApplyItem = {
          repo: mutationEntry.repo,
          number: mutationEntry.number,
          mutationOccurred: true,
        };
        mutationByItem.set(`${mutationEntry.repo}#${mutationEntry.number}`, true);
      };
      const recordMutation = (parentEventId?: string | null): void => {
        markMutationObserved();
        recordApplyMutationBoundary(applyLedger, mutationLedgerEntry, parentEventId);
      };
      dependencies.activeApplyMutationRunner = <T>(options: {
        identity: string;
        idempotencyIdentity: string;
        operation: () => T;
        didMutate?: ((result: T) => boolean) | undefined;
        knownNoMutation?: ((error: unknown) => boolean) | undefined;
      }): T => {
        if (restrictedPublication) {
          const staleClose = staleApply && options.idempotencyIdentity === `item_close:${number}:pull_request:${scopedReason}`;
          const staleReceipt = staleApply && options.identity.startsWith(`close_applied_comment:${number}:`);
          // Background stale apply must acquire and release its normal same-item
          // mutation lease; the lease implementation still enforces head/owner fences.
          const staleLease = staleApply && new RegExp(`^review_lease_(?:post|delete|release|reap|supersede):${number}:`).test(options.idempotencyIdentity);
          if (!staleClose && !staleReceipt && !staleLease && !options.identity.startsWith(`review_comment_upsert:${number}:`) && !(exactEventPublication && options.identity.startsWith("review_lease_"))) {
            throw new Error("manual publication forbids this mutation");
          }
          if (exactEventPublication) assertManualPublicationAuthority(markdown, repo, number);
          const decision = process.env.EXACT_REVIEW_DECISION && JSON.parse(process.env.EXACT_REVIEW_DECISION);
          if (!options.identity.startsWith("review_lease_") && (staleApply || isScheduledReadOnlyDecision(decision))) {
            const live = fetchApplyItem(number, { bypassGenerationCache: true });
            const issueRepeat = isScheduledIssueRepeat(decision, repo, number);
            if ((issueRepeat && !legacyIssueMayRepeat(live.item, live.item.kind)) ||
                (staleApply && (!scheduledStalePrScope(repo, live.item.kind, live.item.labels) || applyBlockingProtectedLabels(live.item.labels, scopedReason, live.item).length > 0)) || live.state !== "open" || live.item.locked ||
                (!issueRepeat && (live.item.assignees?.length ?? 0) > 0) ||
                scheduledAdvisoryLabelHold(live.item.labels) ||
                hasScheduledSecurityHold(ghPaged<unknown>(`repos/${repo}/issues/${number}/comments`),
                  number, frontMatterValue(markdown, "pull_head_sha"))) {
              throw new ApplyMutationReviewGuardError("scheduled read-only review acquired an independent hold");
            }
          }
        }
        if (dryRun) return options.operation();
        const attempt = startApplyMutationAttempt(
          applyLedger,
          mutationLedgerEntry,
          options.identity,
          options.idempotencyIdentity,
        );
        const finalClosePolicyGuard = (): void => {
          if (!options.identity.startsWith("item_close:")) return;
          const reason = currentCloseMutationPolicyGuard?.(Number(options.identity.split(":")[1]));
          if (reason) throw new ApplyMutationReviewGuardError(reason);
        };
        // Live guards and read invalidation apply even when receipt recording is disabled.
        try {
          if (!options.identity.startsWith("review_lease_")) {
            const deferredLeaseReason = postDeferredItemMutationLease?.();
            if (deferredLeaseReason) throw new ApplyMutationReviewGuardError(deferredLeaseReason);
            const mutationGuardReason = currentApplyMutationGuard?.();
            if (mutationGuardReason) {
              throw new ApplyMutationReviewGuardError(mutationGuardReason);
            }
          }
          finalClosePolicyGuard();
          const result = options.operation();
          const mutated = options.didMutate?.(result) ?? true;
          const outcomeEventId = attempt
            ? finishApplyMutationAttempt({
                ledger: applyLedger,
                entry: mutationLedgerEntry,
                attempt,
                outcome: mutated ? "accepted" : "rejected",
              })
            : undefined;
          if (mutated) {
            recordMutation(outcomeEventId);
            if (
              preserveGuardReadCacheAfterMutation &&
              /^(?:label_create|label_upsert):/.test(options.identity)
            ) {
              // Repository label-definition writes do not change the item. Do
              // not let their earlier item-freshness read cover the later
              // combined issue-label publication.
              resetMutationGuardBoundary();
            }
          }
          return result;
        } catch (error) {
          const rejected =
            error instanceof ApplyMutationReviewGuardError ||
            options.knownNoMutation?.(error) === true;
          if (attempt) {
            finishApplyMutationAttempt({
              ledger: applyLedger,
              entry: mutationLedgerEntry,
              attempt,
              outcome: rejected ? "rejected" : "unknown",
            });
          }
          if (!rejected) {
            markMutationObserved();
            // An ambiguous write cannot preserve a previously checked lease
            // across the next native retry, even during an exact-event batch.
            resetMutationGuardBoundary();
          }
          throw error;
        }
      };
      examinedItemNumbers.push(number);
      const unreadableRecordReason = unreadableReviewRecordReason(markdown);
      const { decision, closeReason: reviewedCloseReason } = unreadableRecordReason
        ? {}
        : reportReviewDecision(markdown);
      let closeReason = reviewedCloseReason;
      const action = frontMatterValue(markdown, "action_taken");
      const interruptedPublication = syncCommentsOnly && !exactEventPublication && emitEventApplyProof &&
        process.env.EXACT_EVENT_PUBLICATION === "true" && action === "skipped_changed_since_review";
      const changedSinceReviewDuplicateCommentRepair =
        action === "skipped_changed_since_review" &&
        decision === "close" &&
        requiresPrCloseCoverageProof(closeReason);
      let staleCanonicalCommentSyncPending = action === "retry_stale_canonical_comment_sync";
      let storedHash = frontMatterValue(markdown, "item_snapshot_hash");
      let storedUpdatedAt = frontMatterValue(markdown, "item_updated_at");
      const storedAuthorAssociation = frontMatterValue(markdown, "author_association");
      let requiredMaintainerDecision: MaintainerDecision | null;
      const oversizedEvidence = closeReason === "oversized_pull_request"
        ? parseOversizedPullRequestEvidence(frontMatterValue(markdown, "oversized_pull_request"))
        : null;
      const oversizedMetadataDecision = oversizedEvidence !== null;
      const priorOversizedReceipt = oversizedMetadataDecision ? frontMatterValue(markdown, "oversized_activity_receipt") : undefined;
      const labelRetry = oversizedMetadataDecision && pendingOversizedLabelRemoval(priorOversizedReceipt) !== null;
      let oversizedActivityGuard: ReturnType<typeof createOversizedPrFreshnessGuard> | undefined;
      const persistOversizedActivityReceipt = (): void => {
        const receipt = oversizedActivityGuard?.receipt();
        if (!receipt || dryRun || frontMatterValue(markdown, "action_taken") === "closed" || !existsSync(path)) return;
        markdown = replaceFrontMatterValue(markdown, "oversized_activity_receipt", JSON.stringify(receipt));
        writeReportMarkdown(path, markdown);
      };
      const verifiedLocalCheckout = hasVerifiedLocalCheckoutAccess(markdown);
      const canClosePairCounterpartInThisRun = (
        counterpartNumber: number,
        counterpartRepo = repo,
      ): boolean =>
        counterpartRepo === repo && closedThisRun.has(pairCloseKey(repo, counterpartNumber));
      const archiveClosed = (nextMarkdown: string): void => {
        if (dryRun) return;
        captureApplyCanonicalBaseline(path);
        ensureDir(closedDir);
        const closedPath = join(closedDir, file);
        const syncedMarkdown = syncDecisionPacketMarkdown(closedPath, nextMarkdown, "closed");
        writeFileSync(path, syncedMarkdown, "utf8");
        syncWorkPlanFromReport({
          markdown: syncedMarkdown,
          reportPath: path,
          plansDir,
        });
        renameSync(path, closedPath);
      };
      const archivePairedIssue = (issueNumber: number): void => {
        const pairedEntry = openReportEntry(issueNumber);
        if (!pairedEntry) {
          throw new Error(`missing independently reviewed linked issue report #${issueNumber}`);
        }
        if (dryRun) {
          pairedIssueCloseoutReportKeys.add(pairCloseKey(pairedEntry.repo, issueNumber));
          return;
        }
        captureApplyCanonicalBaseline(pairedEntry.path);
        ensureDir(closedDir);
        let pairedMarkdown = readFileSync(pairedEntry.path, "utf8");
        pairedMarkdown = replaceFrontMatterValue(pairedMarkdown, "action_taken", "closed");
        pairedMarkdown = replaceFrontMatterValue(
          pairedMarkdown,
          "applied_at",
          new Date().toISOString(),
        );
        pairedMarkdown = replaceFrontMatterValue(
          pairedMarkdown,
          "apply_checked_at",
          new Date().toISOString(),
        );
        const pairedClosedPath = join(closedDir, pairedEntry.name);
        const syncedMarkdown = syncDecisionPacketMarkdown(pairedClosedPath, pairedMarkdown, "closed");
        writeFileSync(pairedEntry.path, syncedMarkdown, "utf8");
        syncWorkPlanFromReport({
          markdown: syncedMarkdown,
          reportPath: pairedEntry.path,
          plansDir,
        });
        renameSync(pairedEntry.path, pairedClosedPath);
        pairedIssueCloseoutReportKeys.add(pairCloseKey(pairedEntry.repo, issueNumber));
      };
      const pairedIssueCanonicalProvenanceBlock = (issueNumber: number): string | null => {
        const pairedEntry = openReportEntry(issueNumber);
        if (!pairedEntry) return "implemented-on-main paired closeout requires an independently reviewed linked issue report";
        if (reportPublicationPolicy(pairedEntry.markdown)) return "linked issue publication policy forbids paired closeout";
        const unreadablePairedRecordReason = unreadableReviewRecordReason(pairedEntry.markdown);
        if (unreadablePairedRecordReason) {
          return `linked issue #${issueNumber}: ${unreadablePairedRecordReason}`;
        }
        const parentFixedPr = reportReviewDecision(markdown).fixedPullRequestFields;
        const pairedFixedPr = reportReviewDecision(pairedEntry.markdown).fixedPullRequestFields;
        if (
          !parentFixedPr.number ||
          parentFixedPr.number !== pairedFixedPr.number ||
          !parentFixedPr.url ||
          parentFixedPr.url !== pairedFixedPr.url ||
          pairedFixedPr.confidence !== "high" ||
          !isGitHubVerifiedFixedPullRequestSource(pairedFixedPr.source) ||
          !pairedFixedPr.mergedAt ||
          pairedFixedPr.mergedAt === "unknown"
        ) {
          return "implemented-on-main paired closeout requires the linked issue's independent review to cite the same GitHub-verified fixing pull request";
        }
        return null;
      };
      const withPairedIssueMutationLedger = <T>(issueNumber: number, operation: () => T): T => {
        const pairedEntry = openReportEntry(issueNumber);
        if (!pairedEntry) throw new Error(`missing independently reviewed linked issue report #${issueNumber}`);
        const previousMutationLedgerEntry = mutationLedgerEntry;
        const previousActiveApplyItem = activeApplyItem;
        mutationLedgerEntry = pairedEntry;
        activeApplyItem = { repo: pairedEntry.repo, number: pairedEntry.number, mutationOccurred: false };
        startApplyActionLedgerItem(applyLedger, pairedEntry);
        let completed = false;
        try {
          const result = operation();
          completed = true;
          return result;
        } catch (error) {
          if (error instanceof ApplyMutationReviewGuardError) activeApplyItem = previousActiveApplyItem;
          throw error;
        } finally {
          mutationLedgerEntry = previousMutationLedgerEntry;
          if (completed) activeApplyItem = previousActiveApplyItem;
        }
      };
      const markApplyChecked = (subjectState: DecisionPacketSubjectState = "open"): void => {
        discardIssueLabelBatch();
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        if (!dryRun) writeReportMarkdown(path, markdown, subjectState);
      };
      const eventApplyDispositionProof = (actionTaken: ActionTaken): Partial<ApplyResult> => {
        if (!emitEventApplyProof) return {};
        if (actionTaken === "skipped_same_author_pair") {
          return { terminalPolicyNoopVerified: true };
        }
        if (actionTaken === "skipped_changed_since_review") {
          return { sourceDriftVerified: true };
        }
        return {};
      };
      const recordApplySkipped = (
        actionTaken: ActionTaken,
        reason: string,
        liveGuardVerified = false,
        publicationProof: Pick<ApplyResult, "commentMutationOccurred" | "guardedOpenStateVerified" | "oversizedClosePolicyDeferred" | "closePolicyHoldVerified" | "terminalPolicyNoopVerified"> = {},
      ): boolean => {
        const { closePolicyHoldVerified, ...otherPublicationProof } = publicationProof;
        let policyHoldVerified = false;
        if (emitEventApplyProof && !dryRun && closePolicyHoldVerified) {
          const activityBlock = currentReviewActivityBlock();
          if (activityBlock) return recordReviewLeaseSkip(activityBlock);
          const refreshed = fetchApplyItem(number, { bypassGenerationCache: true });
          const context = collectApplyItemContext(refreshed.item, {
            fullTimelineForRelations: true,
            reviewCacheDigest: true,
            bypassGenerationCache: true,
          });
          currentContext = liveReadGeneration.bind(context);
          const contextState = asRecord(context.issue).state;
          policyHoldVerified = refreshed.state === "open" && contextState === "open" && completeReviewActivityReceiptMatches(context);
          // Re-read source at the receipt boundary: an unchanged head/cursor does not
          // prove that a PR body stayed equal while the policy was being evaluated.
          const lowSignalHold = actionTaken === "skipped_low_signal_live_guard";
          if (refreshed.state !== "open" || (typeof contextState === "string" && contextState !== "open") || (!lowSignalHold && !policyHoldVerified && reviewHasCompleteActivityIdentity && context[completeActivityContextSymbol])) {
            return markApplySkipped("skipped_changed_since_review", "reviewed source or activity changed before close-policy hold");
          }
          if (policyHoldVerified && exactEventPublication &&
              (lowSignalHold ||
                (closeReason === "unconfirmed_product_direction" && requiredMaintainerDecision?.required)) &&
              frontMatterValue(markdown, "review_status") === "complete") {
            closeBlockedForCommentSync = { actionTaken, reason, closePolicyHoldVerified: true };
            return false;
          }
        }
        markApplyChecked();
        results.push({
          number,
          action: actionTaken,
          reason,
          ...guardedOpenApplyProofFields(actionTaken, {
            emitEventApplyProof,
            liveGuardVerified,
          }),
          ...eventApplyDispositionProof(actionTaken),
          ...otherPublicationProof,
          // Only the policy owner can positively prove a no-mutation hold.
          // Failed reads and incomplete evidence never acquire this receipt.
          ...(policyHoldVerified
            ? { guardedOpenStateVerified: true, closePolicyHoldVerified: true }
            : {}),
        });
        processedCount += 1;
        maybeLogProgress(`skipped #${number}: ${reason}`);
        return processedCount >= processedLimit;
      };
      const markApplySkipped = (
        actionTaken: ActionTaken,
        reason: string,
        liveGuardVerified = false,
        publicationProof: Pick<ApplyResult, "commentMutationOccurred" | "guardedOpenStateVerified" | "oversizedClosePolicyDeferred" | "closePolicyHoldVerified"> = {},
      ): boolean => {
        markdown = replaceFrontMatterValue(markdown, "action_taken", actionTaken);
        return recordApplySkipped(actionTaken, reason, liveGuardVerified, publicationProof);
      };
      const skipLockedConversation = (reason: string | null): boolean | null =>
        markLockedConversationApplySkipped(reason, staleCanonicalCommentSyncPending, markApplySkipped);
      if (reconciliationDeferredItemNumbers.has(number)) {
        if (
          markApplySkipped(
            "skipped_changed_since_review",
            "canonical record changed during reconciliation; fresh review required",
          )
        ) {
          break;
        }
        continue;
      }
      // A promotion removes a record that does not read, so do this check before a promotion.
      if (unreadableRecordReason) {
        if (markApplySkipped("skipped_changed_since_review", unreadableRecordReason)) break;
        continue;
      }
      const shouldProbeClosedState = shouldProbeClosedStateReport(markdown);
      const isRetryableSkippedClose = isRetryableCloseSkipReport(markdown);
      const isLiveRecheckGuardClose = isLiveRecheckCloseGuardReport(markdown);
      const isUpgradedCloseCandidate =
        isRetryableSkippedClose ||
        isLiveRecheckGuardClose ||
        isRetryablePrCloseCoverageProofReport(markdown) ||
        isRetryableKeptOpenCloseReport(markdown) ||
        isPairBlockedCloseReport(markdown);
      const markLabelSyncAuthSkipped = (labelKind: string): boolean => {
        const reason = `GitHub rejected ${labelKind} label sync with Requires authentication`;
        return staleCanonicalCommentSyncPending
          ? markApplySkipped(
              "retry_stale_canonical_comment_sync",
              `${reason}; stale canonical comment correction remains pending`,
            )
          : markApplySkipped("kept_open", reason);
      };
      const { maintainerDecision } = reportReviewDecision(markdown);
      requiredMaintainerDecision = maintainerDecision;
      if (closeReason === "oversized_pull_request" &&
          (dryRun || syncCommentsOnly || !oversizedPrCloseEnabled() || !closeReasonEnabled(closeReason, applyCloseReasons))) {
        const policyReason = syncCommentsOnly
          ? "comments_only"
          : !oversizedPrCloseEnabled()
            ? "close_gate_disabled"
            : "close_reason_disabled";
        // Retain the proposal for a later authorized apply. This proves only a
        // policy refusal, never live open state or a delivered GitHub comment.
        const policyProof = !dryRun && emitEventApplyProof && oversizedMetadataDecision &&
          decision === "close" && action === "proposed_close"
          ? { oversizedClosePolicyDeferred: policyReason } as const
          : {};
        if (recordApplySkipped("kept_open", dryRun
          ? "dry-run: oversized PR close proposal retained"
          : `oversized PR close proposal retained: ${policyReason}`, false, policyProof)) break;
        continue;
      }
      if (!verifiedLocalCheckout && !oversizedMetadataDecision && !shouldProbeClosedState) {
        if (markApplySkipped("kept_open", "review lacks verified local checkout access")) break;
        continue;
      }
      if (
        !storedHash ||
        (action !== "proposed_close" &&
          action !== "kept_open" &&
          action !== "skipped_pr_close_coverage_proof" &&
          action !== "retry_pr_close_coverage_proof" &&
          !shouldProbeClosedState)
      ) {
        if (
          !storedHash &&
          requestedItemNumberSet.has(number) &&
          recordApplySkipped("kept_open", "review lacks an item snapshot hash")
        ) {
          break;
        }
        continue;
      }
      let isCloseProposal = isApplyCloseCandidateReport(markdown);
      if (decision === "close" && !isCloseProposal && !shouldProbeClosedState) {
        continue;
      }
      let liveItem: ReturnType<typeof fetchItem>;
      try {
        liveItem = fetchApplyItem(number);
      } catch (error) {
        if (!(error instanceof GitHubItemMovedError) && !isGitHubNotFoundError(error)) throw error;
        // A repository lookup can return the same 404 when the repo is missing or
        // inaccessible. Confirm repo access before treating this as an item miss.
        ghJson<unknown>(["api", `repos/${targetRepo()}`]);
        if (syncCommentsOnly) {
          markApplyChecked("closed");
          results.push({
            number,
            action: "skipped_already_closed",
            reason: "item not found on GitHub",
            ...(emitEventApplyProof ? { terminalMissingVerified: true } : {}),
          });
          processedCount += 1;
          maybeLogProgress(`skipped comment sync #${number}: item not found on GitHub`);
          if (processedCount >= processedLimit) break;
          continue;
        }
        // Items can be deleted after review but before apply. Treat that terminal
        // state like an already-closed item instead of failing the whole apply run.
        markdown = replaceFrontMatterValue(markdown, "action_taken", "skipped_already_closed");
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        archiveClosed(markdown);
        results.push({
          number,
          action: "skipped_already_closed",
          reason: "item not found on GitHub",
          ...(emitEventApplyProof ? { terminalMissingVerified: true } : {}),
        });
        processedCount += 1;
        maybeLogProgress(`archived #${number}: item not found on GitHub`);
        if (processedCount >= processedLimit) break;
        continue;
      }
      // A missing counterpart is not evidence that the primary was deleted.
      // A post-wait lookup failure retains the report for the next apply run.
      const prepared = oversizedMetadataDecision ? null : await dependencies.prepareApplyItemContext(liveItem.item, {
        liveReadGeneration,
        hasReport: (counterpart) => Boolean(openReportEntry(counterpart)),
        prepareCounterparts: isCloseProposal,
        includeImplementationLinkedIssue: liveItem.item.kind === "pull_request" &&
          (closeReason === "implemented_on_main" || closeReason === "mostly_implemented_on_main"),
      });
      if (prepared) {
        preparedCollectItemContext = prepared;
        liveReadGeneration.invalidate();
        resetGuardReadCache();
        liveItem = fetchApplyItem(number);
      }
      const { item, state } = liveItem;
      let expectedPullState = state;
      const eventDecision = state === "open" && exactEventPublication && process.env.EXACT_REVIEW_DECISION
        ? JSON.parse(process.env.EXACT_REVIEW_DECISION) : null;
      if (eventDecision && requiresMaintainerReviewRequest(item) &&
        !(restrictedPublication && isScheduledIssueRepeat(eventDecision, repo, number) && legacyIssueMayRepeat(item, item.kind)) &&
        !isExplicitReviewRequest(eventDecision)) {
        if (markApplySkipped("skipped_maintainer_authored", "maintainer review requires an explicit request", true)) break;
        continue;
      }
      if (
        state === "open" &&
        decision === "close" &&
        closeReason &&
        applyBlockingProtectedLabels(item.labels, closeReason, item).length === 0 &&
        !prAutoCloseExemptDecisionReason(item, closeReason) &&
        !isAutoCloseAllowed(repositoryProfileFor(repo), item.kind, closeReason)
      ) {
        if (
          markApplySkipped(
            "skipped_invalid_decision",
            `${closeReason} is not allowed for ${repo} ${item.kind} apply policy`,
          )
        ) {
          break;
        }
        continue;
      }
      const previousLabels = [...item.labels];
      const reportLabelsBeforeApply = frontMatterStringArray(markdown, "labels");
      const markdownBeforeApplyDecisionMutations = markdown;
      let currentContext: GenerationBoundValue<ItemContext> | undefined;
      let currentClosingPullRequests: unknown[] | undefined;
      let clawSweeperLabelsChanged = false;
      let issueAdvisoryLabelsChanged = false;
      const selfMutationItemReceipts: ApplySelfMutationItemReceipt[] = [];
      reconcileSkippedIssueLabelAdditions = (labels): void => {
        const skipped = new Set(labels.map((label) => normalizeLabelName(label)));
        item.labels = item.labels.filter((label) => !skipped.has(normalizeLabelName(label)));
        markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
        const before = new Set(reportLabelsBeforeApply.map((label) => normalizeLabelName(label)));
        const after = new Set(item.labels.map((label) => normalizeLabelName(label)));
        const changedKeys = new Set(
          [...before, ...after].filter((key) => before.has(key) !== after.has(key)),
        );
        clawSweeperLabelsChanged = changedKeys.size > 0;
        if (!clawSweeperLabelsChanged) issueAdvisoryLabelsChanged = false;
      };
      restoreDiscardedIssueLabelState = (): void => {
        item.labels = [...previousLabels];
        markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(reportLabelsBeforeApply));
        clawSweeperLabelsChanged = false;
        issueAdvisoryLabelsChanged = false;
        deferredSelfMutationReceipt = false;
      };
      const currentItemContext = (): ItemContext => {
        if (oversizedMetadataDecision) {
          currentContext ??= liveReadGeneration.bind(oversizedPullRequestContext(asRecord(ghJson(["api", `repos/${repo}/pulls/${number}`]))));
          return liveReadGeneration.value(currentContext);
        }
        currentContext ??= liveReadGeneration.bind(
          collectApplyItemContext(item, {
            fullTimelineForRelations: true,
            reviewCacheDigest: true,
          }),
        );
        return liveReadGeneration.value(currentContext);
      };
      resetGenerationBoundReads = (): void => {
        currentContext = undefined;
      };
      const expectedReviewActivityCursor = frontMatterValue(
        markdownBeforeApplyDecisionMutations,
        "review_activity_cursor",
      );
      const reviewedSourceRevision = frontMatterValue(
        markdownBeforeApplyDecisionMutations,
        "item_source_revision",
      );
      const reviewedTimelineRevision = frontMatterValue(
        markdownBeforeApplyDecisionMutations,
        "review_timeline_revision",
      );
      const reviewedHumanActivityRevision = frontMatterValue(
        markdownBeforeApplyDecisionMutations,
        "review_human_activity_revision",
      );
      const hasHumanActivityReceipt = /^[0-9a-f]{64}$/.test(reviewedHumanActivityRevision ?? "");
      const reviewHasCompleteActivityIdentity = Boolean(
        reviewedSourceRevision &&
          reviewedSourceRevision !== "unknown" &&
          reviewedTimelineRevision &&
          /^[0-9a-f]{64}$/.test(reviewedTimelineRevision) &&
          (item.kind !== "pull_request" ||
            (frontMatterValue(markdownBeforeApplyDecisionMutations, "pull_head_sha") &&
              isReviewedPrActivityCursor(expectedReviewActivityCursor))),
      );
      const completeReviewActivityReceiptMatches = (
        context: ItemContext,
        scope: "all" | "human" = "all",
      ): boolean => {
        if (!reviewHasCompleteActivityIdentity || !context[completeActivityContextSymbol]) {
          return false;
        }
        // Labels only need the human-visible source unchanged; closes need everything.
        const sourceMatches =
          scope === "human" && hasHumanActivityReceipt
            ? context.humanActivityRevision === reviewedHumanActivityRevision
            : context.sourceRevision === reviewedSourceRevision &&
              context.timelineRevision === reviewedTimelineRevision;
        if (!sourceMatches) return false;
        return (
          item.kind !== "pull_request" ||
          (freshPullRequestReviewHead(markdownBeforeApplyDecisionMutations, context) &&
            compareReviewedPrActivityCursors(
              context.pullReviewActivityCursor,
              expectedReviewActivityCursor,
            ) === "equal")
        );
      };
      let currentReviewActivityBlock = oversizedMetadataDecision ? () => oversizedActivityGuard?.check(liveReadGeneration.id) ?? null : createApplyReviewActivityGuard(dependencies, {
        expectedCursor: expectedReviewActivityCursor,
        itemKind: item.kind,
        number,
      });
      const reportReviewRevision = reviewLeaseRevisionFromReport(
        markdownBeforeApplyDecisionMutations,
      );
      const reportReviewLeaseOwner = frontMatterValue(
        markdownBeforeApplyDecisionMutations,
        "review_lease_owner",
      );
      const reportReviewLeaseCommentId = Number(
        frontMatterValue(markdownBeforeApplyDecisionMutations, "review_lease_comment_id"),
      );
      // Current reviews carry this complete tuple. Tuple-less backlog reports keep their legacy
      // apply path, while the active-lease and newer-verdict guards still fail them closed.
      const requiresApplyMutationLease = Boolean(
        reportReviewRevision &&
        reportReviewLeaseOwner &&
        reportReviewLeaseOwner !== "unknown" &&
        Number.isInteger(reportReviewLeaseCommentId) &&
        reportReviewLeaseCommentId > 0,
      );
      const pullContext = item.kind === "pull_request" ? currentItemContext() : undefined;
      const initialReviewHeadSha = pullContext
        ? (pullHeadShaFromContext(pullContext) ?? "")
        : liveIssueSourceRevision(number, { liveReadGeneration });
      const keepOversizedProposalOpen = (reason: string, canRetry = true): boolean => {
        const retry = canRetry && (oversizedActivityGuard?.needsLabelRetry() ?? labelRetry);
        // A later item would advance the cursor past this unfinished removal.
        if (retry) removeCurrentCursorTraceItem(examinedItemNumbers, number);
        else {
          const pending = pendingOversizedLabelRemoval(frontMatterValue(markdown, "oversized_activity_receipt"));
          if (pending) {
            delete pending.ownedLabelRemoval;
            delete pending.applyLease;
            markdown = replaceFrontMatterValue(markdown, "oversized_activity_receipt", JSON.stringify(pending));
          }
        }
        if (!oversizedPublicationResult) return markApplySkipped("kept_open", reason) || retry;
        oversizedPublicationResult.action = "kept_open";
        oversizedPublicationResult.reason += "; " + reason;
        markdown = replaceFrontMatterValue(markdown, "action_taken", "kept_open");
        markApplyChecked();
        return retry || processedCount >= processedLimit;
      };
      if (labelRetry && state === "open" && item.kind === "pull_request") {
        const block = oversizedPullRequestLiveBlock(oversizedEvidence, asRecord(currentItemContext().pullRequest));
        if (block) {
          if (keepOversizedProposalOpen(block.reason, block.retryLabelRemoval)) break;
          continue;
        }
      }
      if (state === "open" && exactEventPublication && !oversizedMetadataDecision) {
        const exactLeaseDisposition = exactEventReviewLeaseDisposition(
          markdownBeforeApplyDecisionMutations,
          initialReviewHeadSha,
        );
        if (exactLeaseDisposition.status === "source_drift") {
          const reason =
            item.kind === "pull_request"
              ? `live PR head ${exactLeaseDisposition.liveRevision || "unknown"} differs from reviewed head ${exactLeaseDisposition.reportRevision}`
              : issueSourceDriftReason(exactLeaseDisposition.liveRevision, exactLeaseDisposition.reportRevision);
          if (markApplySkipped("skipped_changed_since_review", reason)) break;
          continue;
        }
        if (exactLeaseDisposition.status === "legacy_tupleless") {
          if (
            markApplySkipped(
              "skipped_stale_review_comment_sync",
              exactLeaseDisposition.reason,
            )
          ) {
            break;
          }
          continue;
        }
        if (exactLeaseDisposition.status === "invalid") {
          if (markApplySkipped("kept_open", exactLeaseDisposition.reason)) break;
          continue;
        }
      }
      let canonicalBoundStaleReviewReason: (
        sourceMarkdown: string,
        comment: Record<string, unknown> | undefined,
        liveLease?: AcquiredReviewStartLease | null,
      ) => string | null;
      const {
        acquireApplyMutationLease,
        currentApplyMutationLeaseBlockReason,
        postDeferredApplyMutationLease,
        refreshReviewStartLeaseState,
      } = createApplyLeaseGuards({
        ...applyReadDependencies,
        deferLeasePost: true,
        canonicalBoundStaleReviewReason: (...args) => canonicalBoundStaleReviewReason(...args),
        closeDelayMs,
        currentReviewActivityBlock: () => currentReviewActivityBlock(),
        dryRun,
        getActiveApplyMutationLease: () => activeApplyMutationLease,
        expectedPullState: () => expectedPullState,
        initialReviewHeadSha,
        initialPullBodySha256:
          item.kind === "pull_request" && !oversizedMetadataDecision
            ? primaryBodySourceSha256(currentItemContext().issue)
            : null,
        item,
        liveReadGeneration,
        markdownBeforeApplyDecisionMutations,
        number,
        reportReviewRevision,
        requiresApplyMutationLease,
        setActiveApplyMutationLease: (lease) => {
          activeApplyMutationLease = lease;
          // The next guard read can exhaust quota and leave this lease in place.
          if (oversizedActivityGuard && lease?.lease.comment) persistOversizedActivityReceipt();
          runtimeBudget.leaseCleanupReserveMs = leaseCleanupReserveMs;
        },
      });
      currentApplyMutationBoundaryBlockReason = (): string | null => {
        if (preserveGuardReadCacheAfterMutation && mutationGuardBoundaryCached) {
          return mutationGuardBoundaryReason;
        }
        const reason = currentApplyMutationLeaseBlockReason();
        if (preserveGuardReadCacheAfterMutation) {
          mutationGuardBoundaryCached = true;
          mutationGuardBoundaryReason = reason;
        }
        return reason;
      };
      currentApplyMutationGuard = currentApplyMutationBoundaryBlockReason;
      postDeferredItemMutationLease = postDeferredApplyMutationLease;
      let existingReviewComment: Record<string, unknown> | undefined;
      const pendingStaleCanonicalCommentReason = staleCanonicalCommentSyncPending
        ? staleCanonicalCommentSyncPendingReason(markdown)
        : null;
      let closeBlockedForCommentSync: PrCloseCoverageProofGateBlock | null =
        pendingStaleCanonicalCommentReason
          ? { actionTaken: "kept_open", reason: pendingStaleCanonicalCommentReason }
          : null;
      const reviewGuards = createApplyReviewGuards(dependencies, {
        currentItemContext,
        decision,
        dryRun,
        emitEventApplyProof,
        exactEventPublication,
        getProcessedCount: () => processedCount,
        getState: () => ({
          closeBlockedForCommentSync,
          closeReason,
          isCloseProposal,
          markdown,
          staleCanonicalCommentSyncPending,
        }),
        item,
        liveState: state,
        markApplySkipped,
        markdownBeforeApplyDecisionMutations,
        maybeLogProgress,
        number,
        path,
        processedLimit,
        recordApplySkipped,
        results,
        setProcessedCount: (next) => {
          processedCount = next;
        },
        setState: (next) => {
          closeBlockedForCommentSync = next.closeBlockedForCommentSync;
          closeReason = next.closeReason;
          isCloseProposal = next.isCloseProposal;
          markdown = next.markdown;
          staleCanonicalCommentSyncPending = next.staleCanonicalCommentSyncPending;
        },
        shouldProbeClosedState,
        writeReportMarkdown: writeReportAfterDiscardingIssueLabelBatch,
      });
      const {
        applyCanonicalCommentSyncGuard,
        recordActiveReviewLeaseSkip,
        recordRefreshedReviewStaleReason,
        recordReviewLeaseSkip,
        refreshedReviewStaleReason,
        verifiedNewerReviewTuple,
        shouldCheckCanonicalCommentSync,
      } = reviewGuards;
      const recordLeaseReadBlock = ({ blockReason, incomplete }: { blockReason: string | null; incomplete: boolean }, restoreOriginal = true) => {
        if (!blockReason) return false;
        return labelRetry && incomplete
          ? keepOversizedProposalOpen(blockReason)
          : recordReviewLeaseSkip(blockReason, restoreOriginal);
      };
      canonicalBoundStaleReviewReason = reviewGuards.canonicalBoundStaleReviewReason;
      recordApplyMutationGuardReason = (reason) => recordReviewLeaseSkip(reason, false);
      const initialCanonicalCommentSyncGuard = applyCanonicalCommentSyncGuard();
      if (initialCanonicalCommentSyncGuard.stopApply) break;
      if (initialCanonicalCommentSyncGuard.skipCurrentItem) continue;
      rememberSelfMutationUpdatedAt = (
        options?: {
          /** `updated_at` GitHub returned for the ClawSweeper write itself (the comment). */
          ownedWriteUpdatedAt?: string | undefined;
          postReviewActivityStartedAtMs?: number;
          requiresReviewedPrActivityCursor?: boolean;
        },
      ): boolean => {
        if (dryRun) return false;
        const automationItem = fetchApplyItem(number).item;
        const automationItemUpdatedAt = automationItem.updatedAt;
        markdown = replaceFrontMatterValue(
          markdown,
          "automation_item_updated_at",
          automationItemUpdatedAt,
        );
        // Metadata-only admission has no source-review receipt to refresh.
        // The close writer revalidates its recorded size and head immediately before close.
        if (oversizedMetadataDecision) {
          const block = oversizedActivityGuard ? oversizedActivityGuard.check(liveReadGeneration.id, true) : "missing metadata activity receipt";
          return !block;
        }
        // A post-mutation item timestamp is not operation-specific. Admit it
        // into this apply run only when an immediate structural receipt still
        // matches the reviewed source, PR head, and review-activity cursor. The
        // final close gate repeats those checks and verifies that no target-side
        // activity landed after proof.
        const receiptContext = collectApplyItemContext(automationItem, {
          fullTimelineForRelations: true,
          reviewCacheDigest: true,
        });
        const allowsPostReviewAutomationActivity =
          options?.postReviewActivityStartedAtMs !== undefined;
        const requiresReviewedPrActivityCursor =
          options?.requiresReviewedPrActivityCursor === true;
        if (
          requiresReviewedPrActivityCursor &&
          (!reviewedSourceRevision || reviewedSourceRevision === "unknown")
        )
          return false;
        if (
          !allowsPostReviewAutomationActivity &&
          !completeReviewActivityReceiptMatches(receiptContext)
        )
          return false;
        if (
          allowsPostReviewAutomationActivity &&
          ((requiresReviewedPrActivityCursor &&
            receiptContext.sourceRevision !== reviewedSourceRevision) ||
            (item.kind === "pull_request" &&
              (!freshPullRequestReviewHead(markdownBeforeApplyDecisionMutations, receiptContext) ||
                (requiresReviewedPrActivityCursor &&
                  (!isReviewedPrActivityCursor(expectedReviewActivityCursor) ||
                    compareReviewedPrActivityCursors(
                      receiptContext.pullReviewActivityCursor,
                      expectedReviewActivityCursor,
                    ) !== "equal")))) ||
            contextHasNonAutomationActivityAfter(
              receiptContext,
              options!.postReviewActivityStartedAtMs! - 1,
              { truncationCountsAsActivity: true, useCompleteActivityContext: true },
            ))
        )
          return false;
        const completeActivityContext = receiptContext[completeActivityContextSymbol];
        if (!completeActivityContext) return false;
        selfMutationItemReceipts.push({
          updatedAt: automationItemUpdatedAt,
          // GitHub can report the item's updated_at before it reflects this write, then move it
          // to the write's own time. Keep both so the final gate recognizes either.
          ...(options?.ownedWriteUpdatedAt && options.ownedWriteUpdatedAt !== automationItemUpdatedAt
            ? { ownedWriteUpdatedAt: options.ownedWriteUpdatedAt }
            : {}),
          sourceRevision: receiptContext.sourceRevision ?? "",
          activityReceipt: stableJson(completeActivityContext),
          allowsPostReviewAutomationActivity,
          ...(options?.postReviewActivityStartedAtMs === undefined
            ? {}
            : { postReviewActivityStartedAtMs: options.postReviewActivityStartedAtMs }),
          requiresReviewedPrActivityCursor,
          prHeadSha: contextPullHeadSha(receiptContext),
          prHeadMatches:
            item.kind !== "pull_request" ||
            freshPullRequestReviewHead(markdownBeforeApplyDecisionMutations, receiptContext),
          reviewActivityCursor:
            item.kind === "pull_request" ? fetchReviewedPrActivityCursor(number) : null,
        });
        return true;
      };
      const candidateGuards = createApplyCandidateGuards(dependencies, {
        authorPrBudgetClosesThisRun,
        authorPrClosesThisRun,
        currentDecisionState: () => ({ closeReason, markdown }),
        currentItemContext,
        item,
        maxRuntimeMs,
        number,
        prCloseCoverageProofRuntime,
        requirePrecomputedPrCloseCoverageProof,
        startedAtMs,
      });
      const {
        coverageProofState,
        currentAuthorPrBudgetApplyGate,
        candidateObsoleteFixPrBlock,
        currentPrCloseCoverageProofGateBlock,
        candidateStaleVersionBugBlock,
      } = candidateGuards;
      const currentObsoleteFixPrBlock = () => dependencies.obsoleteFixPrApplyBlockSafe(number, item);
      const currentStaleVersionBugBlock = () => dependencies.staleVersionBugApplyBlockSafe(number, item);
      const recordRuntimeBudgetYield = (reason: string): void => {
        discardIssueLabelBatch();
        if (clawSweeperLabelsChanged && !dryRun && !issueLabelBatchActive) {
          writeReportMarkdown(path, markdown);
        }
        removeCurrentCursorTraceItem(examinedItemNumbers, number);
        results.push(...applyRuntimeBudgetYieldResults(number, reason));
        logProgress(`budget stop, resume next cycle: ${reason}`);
      };
      const { canStartSameAuthorPairCloseInThisRun } = createApplyCloseGuards(
        applyReadDependencies,
        {
        applyCloseReasons,
        applyKind,
        canClosePairCounterpartInThisRun,
        closedDir,
        commentSyncMinAgeDays,
        currentAuthorPrBudgetApplyGate: () => currentAuthorPrBudgetApplyGate(true),
        currentCloseState: () => ({
          closedCount,
          closeReason,
          markdown,
          needsReviewCommentSync,
          processedCount,
          storedUpdatedAt,
        }),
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
        },
      );
      if (syncCommentsOnly && state !== "open") {
        markApplyChecked("closed");
        results.push({
          number,
          action: "skipped_already_closed",
          reason: `state is ${state}`,
          ...(emitEventApplyProof ? { terminalStateVerified: true } : {}),
        });
        processedCount += 1;
        maybeLogProgress(`skipped comment sync #${number}: already ${state}`);
        if (processedCount >= processedLimit) break;
        continue;
      }
      if (state === "open" && !verifiedLocalCheckout && !oversizedMetadataDecision && !staleCanonicalCommentSyncPending) {
        if (isCloseProposal) {
          if (markApplySkipped("kept_open", "review lacks verified local checkout access")) break;
        }
        continue;
      }
      if (
        state === "open" &&
        shouldProbeClosedState &&
        !isCloseProposal &&
        !syncCommentsOnly &&
        !staleCanonicalCommentSyncPending
      ) {
        const protectedReason =
          action === "skipped_protected_label" &&
          applyBlockingProtectedLabels(item.labels, closeReason, item).length > 0
            ? applyProtectedLabelReason(item.labels, closeReason, item)
            : null;
        const closeExemptReason =
          action === "skipped_close_exempt_label"
            ? prAutoCloseExemptDecisionReason(item, closeReason)
            : null;
        const currentAuthorAssociation = normalizeAuthorAssociation(item.authorAssociation);
        const reviewedAuthorAssociation = normalizeAuthorAssociation(storedAuthorAssociation);
        const maintainerReason =
          action === "skipped_maintainer_authored" &&
          closeReason !== "oversized_pull_request" &&
        !isVerifiedFixedCloseReason(closeReason) &&
          (isMaintainerAuthorAssociation(currentAuthorAssociation) ||
            isMaintainerAuthorAssociation(reviewedAuthorAssociation))
            ? `author association is ${
              isMaintainerAuthorAssociation(currentAuthorAssociation)
                ? currentAuthorAssociation
                : reviewedAuthorAssociation
            }`
            : null;
        const lockedReason =
          action === "skipped_locked_conversation" ? lockedConversationApplyReason(item) : null;
        const guardedOpenProof: { action: ActionTaken; reason: string } | null = protectedReason
          ? { action: "skipped_protected_label", reason: protectedReason }
          : closeExemptReason
            ? { action: "skipped_close_exempt_label", reason: closeExemptReason }
            : maintainerReason
              ? { action: "skipped_maintainer_authored", reason: maintainerReason }
              : lockedReason
                ? { action: "skipped_locked_conversation", reason: lockedReason }
                : null;
        if (guardedOpenProof) {
          if (
            emitEventApplyProof &&
            recordApplySkipped(guardedOpenProof.action, guardedOpenProof.reason, true)
          ) {
            break;
          }
          continue;
        }
        if (isLiveRecheckGuardClose) {
          markdown = replaceFrontMatterValue(markdown, "action_taken", "proposed_close");
          isCloseProposal = isApplyCloseCandidateReport(markdown);
        }
        if (!isCloseProposal) {
          // The reviewer rejected this close, and apply has no eligible retry.
          // Replaying the immutable proposal cannot turn it into a valid close.
          if (
            exactEventPublication && emitEventApplyProof && !dryRun &&
            action === "skipped_invalid_decision" && decision === "close" &&
            frontMatterValue(markdown, "review_status") === "complete" &&
            recordApplySkipped(action, "review rejected the close proposal", false, { terminalPolicyNoopVerified: true })
          ) break;
          continue;
        }
      }
      const earlyLeaseState = refreshReviewStartLeaseState();
      existingReviewComment = earlyLeaseState.comment;
      if (state === "open" && earlyLeaseState.blockReason) {
        if (recordLeaseReadBlock(earlyLeaseState)) break;
        continue;
      }
      if (state === "open" && earlyLeaseState.preserve && earlyLeaseState.lease) {
        if (recordActiveReviewLeaseSkip(earlyLeaseState.lease.expiresAt)) break;
        continue;
      }
      const earlyStaleReason = refreshedReviewStaleReason(existingReviewComment, earlyLeaseState.currentLease);
      if (state === "open" && earlyStaleReason) {
        if (recordRefreshedReviewStaleReason(earlyStaleReason, existingReviewComment)) break;
        continue;
      }
      const previouslyHeldPr = item.kind === "pull_request" && action === "skipped_same_author_pair";
      if (isUpgradedCloseCandidate && !syncCommentsOnly && !previouslyHeldPr) {
        markdown = replaceFrontMatterValue(markdown, "action_taken", "proposed_close");
      }
      const promotion = promoteApplyPullRequest(dependencies, {
        action,
        applyCloseReasons,
        closedDir,
        closeReason,
        currentAuthorPrBudgetApplyGate,
        currentItemContext,
        decision,
        isCloseProposal,
        item,
        itemsDir,
        markdown,
        resetCoverageProof: candidateGuards.resetCoverageProof,
        staleMinAgeDays,
        state,
        storedHash,
        storedUpdatedAt,
      });
      ({ closeReason, isCloseProposal, markdown, storedHash, storedUpdatedAt } = promotion);
      const attemptedPullRequestClosePromotion = promotion.attempted;
      const applyClosePolicy = (phase: "before-canonical" | "after-canonical") =>
        evaluateApplyClosePolicy(dependencies, {
          applyCloseReasons,
          applyKind: oversizedMetadataDecision ? "all" : applyKind,
          closeReason,
          currentAuthorPrBudgetApplyGate,
          currentObsoleteFixPrBlock: candidateObsoleteFixPrBlock,
          currentStaleVersionBugBlock: candidateStaleVersionBugBlock,
          isCloseProposal,
          item,
          markdown,
          number,
          phase,
          state,
          staleMinAgeDays,
          storedUpdatedAt,
          syncCommentsOnly,
        });
      const recordClosePolicyBlock = (block: NonNullable<ReturnType<typeof applyClosePolicy>["block"]>, fresh = false): boolean => {
        if (closeReason === "low_signal_unmergeable_pr" && !block.preserveOriginalAction && !block.closePolicyHoldVerified) {
          const live = withGuardReadOptions({ bypassGenerationCache: fresh }, () =>
            lowSignalUnmergeablePrApplyBlockReasonSafe(number, staleMinAgeDays),
          );
          if (live?.verified) return markApplySkipped("skipped_low_signal_live_guard", live.reason, true, { closePolicyHoldVerified: exactEventPublication });
        }
        if (labelRetry && block.retryLabelRemoval !== undefined)
          return keepOversizedProposalOpen(block.reason, block.retryLabelRemoval);
        return block.preserveOriginalAction
          ? recordApplySkipped("kept_open", block.reason, false, { closePolicyHoldVerified: block.closePolicyHoldVerified === true })
          : markApplySkipped("kept_open", block.reason, false, { closePolicyHoldVerified: block.closePolicyHoldVerified === true });
      };
      if (state === "open" && isCloseProposal && closeReason === "low_signal_unmergeable_pr") {
        const commentBlock = lowSignalMaintainerCommentBlock(earlyLeaseState.comments);
        if (commentBlock) {
          if (markApplySkipped("skipped_low_signal_live_guard", commentBlock, true, { closePolicyHoldVerified: exactEventPublication })) break;
          if (!closeBlockedForCommentSync?.closePolicyHoldVerified) continue;
        }
      }
      if (!closeBlockedForCommentSync?.closePolicyHoldVerified) {
        const earlyClosePolicy = applyClosePolicy("before-canonical");
        markdown = earlyClosePolicy.markdown;
        if (earlyClosePolicy.block) {
          if (recordClosePolicyBlock(earlyClosePolicy.block)) break;
          if (!closeBlockedForCommentSync?.closePolicyHoldVerified) continue;
        }
      }
      const promotedCanonicalCommentSyncGuard = applyCanonicalCommentSyncGuard();
      if (promotedCanonicalCommentSyncGuard.stopApply) break;
      if (promotedCanonicalCommentSyncGuard.skipCurrentItem) continue;
      if (!closeBlockedForCommentSync?.closePolicyHoldVerified) {
        const lateClosePolicy = applyClosePolicy("after-canonical");
        markdown = lateClosePolicy.markdown;
        if (lateClosePolicy.block) {
          if (recordClosePolicyBlock(lateClosePolicy.block)) break;
          if (!closeBlockedForCommentSync?.closePolicyHoldVerified) continue;
        }
      }
      if (!closeBlockedForCommentSync?.closePolicyHoldVerified && state === "open" && isCloseProposal && closeReason === "low_signal_unmergeable_pr" && !interruptedPublication) {
        // Reject stale low-signal verdicts before they can become durable public comments. The
        // final close gate repeats this live check to catch activity arriving after comment sync.
        const lowSignalBlockReason = lowSignalUnmergeablePrApplyBlockReasonSafe(
          number,
          staleMinAgeDays,
        );
        if (lowSignalBlockReason) {
          if (markApplySkipped("skipped_low_signal_live_guard", lowSignalBlockReason.reason, lowSignalBlockReason.verified, { closePolicyHoldVerified: exactEventPublication && lowSignalBlockReason.verified })) break;
          if (!closeBlockedForCommentSync?.closePolicyHoldVerified) continue;
        }
      }
      const publishHeldReview = closeBlockedForCommentSync?.closePolicyHoldVerified;
      const heldLowSignalReview = publishHeldReview && closeReason === "low_signal_unmergeable_pr";
      existingReviewComment ??= issueReviewComment(number, [
        renderReviewCommentFromReport(markdown, closeReason ?? "none", {
          previousLabels,
          suppressAutomationMarkers,
        }),
        reportReviewDecision(markdown).publishedCloseComment,
      ]);
      const markedReviewCommentForApply = (body: string): string =>
        markedReviewCommentBody(number, body);
      const staleReviewCommentReason = canonicalBoundStaleReviewReason(
        markdown,
        existingReviewComment,
        earlyLeaseState.currentLease,
      );
      if (state === "open" && staleReviewCommentReason) {
        if (staleCanonicalCommentSyncPending) {
          if (
            markApplySkipped(
              "retry_stale_canonical_comment_sync",
              `${staleReviewCommentReason}; stale canonical comment correction remains pending`,
            )
          ) {
            break;
          }
          continue;
        }
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        if (!dryRun) writeReportMarkdown(path, markdown);
        results.push({
          number,
          action: "skipped_stale_review_comment_sync",
          reason: staleReviewCommentReason,
          ...(emitEventApplyProof &&
          verifiedNewerReviewTuple(markdown, existingReviewComment, staleReviewCommentReason)
            ? { newerReviewTupleVerified: true }
            : {}),
        });
        processedCount += 1;
        maybeLogProgress(`skipped stale review comment sync #${number}`);
        if (processedCount >= processedLimit) break;
        continue;
      }
      const {
        driftDiagnostics,
        labelSyncFreshEnough,
        reviewedSourceFresh,
        retryCloseCoverageCommandStatusOnlyUpdate,
        sameSecondCloseActivityIsAmbiguous,
      } = createApplySourceFreshness(dependencies, {
        action,
        comments: earlyLeaseState.comments,
        completeReviewActivityReceiptMatches,
        currentItemContext,
        currentState: () => ({ isCloseProposal, markdown, storedUpdatedAt }),
        existingReviewComment,
        item,
        leaseComments: earlyLeaseState.leaseComments,
        markdownBeforeApplyDecisionMutations,
        number,
        reportLabelsBeforeApply,
        reportReviewLeaseCommentId,
        reportReviewLeaseOwner,
        reviewHasCompleteActivityIdentity,
        requiresApplyMutationLease,
        storedHash,
      });
      const markChangedSinceReview = createApplyChangedSinceReviewMarker({
        dryRun,
        emitEventApplyProof,
        getMarkdown: () => markdown,
        getProcessedCount: () => processedCount,
        maybeLogProgress,
        number,
        path,
        processedLimit,
        results,
        setMarkdown: (next) => { markdown = next; },
        setProcessedCount: (next) => { processedCount = next; },
        writeReportMarkdown: writeReportAfterDiscardingIssueLabelBatch,
      });
      const stalePrReviewHead =
        state === "open" && item.kind === "pull_request"
          ? stalePullRequestReviewHead(markdown, currentItemContext(), interruptedPublication)
          : null;
      if (
        syncCommentsOnly && !exactEventPublication && item.kind === "pull_request" &&
        (interruptedPublication || (!isCloseProposal && decision === "keep_open"))
      ) {
        if (action === "skipped_changed_since_review" && !stalePrReviewHead) continue;
        if (
          stalePrReviewHead &&
          frontMatterValue(markdown, "review_status") === "complete" &&
          isReviewedPrActivityCursor(expectedReviewActivityCursor) &&
          (interruptedPublication || canPatchReviewComment(existingReviewComment))
        ) {
          // Retraction describes the live head. Pin its activity through every write,
          // even when a review on that head superseded the original activity cursor.
          currentReviewActivityBlock = createApplyReviewActivityGuard(dependencies, {
            expectedCursor: currentItemContext().pullReviewActivityCursor,
            itemKind: item.kind,
            number,
          });
        }
      }
      const guardedReviewAction = isGuardedApplyReviewAction(action, isLiveRecheckGuardClose);
      const markReviewedSourceDrift = () => {
        console.error(`[apply] source drift #${number} ${JSON.stringify(driftDiagnostics())}`);
        return markChangedSinceReview({
          ...applyReviewedSourceDriftEvidence(dependencies, {
            currentItemContext,
            item,
            storedUpdatedAt,
          }),
          preserveAction: guardedReviewAction ? action : undefined,
        });
      };
      const reusableRecordedReviewComment = (): string | null => {
        const recordedBody = rawCommentBody(existingReviewComment);
        return !exactEventPublication && !staleCanonicalCommentSyncPending && !stalePrReviewHead && !clawSweeperLabelsChanged && recordedBody &&
          (frontMatterValue(markdown, "review_status") !== "complete" || !reviewedSourceFresh() || !labelSyncFreshEnough()) &&
          frontMatterValue(markdown, "review_comment_sha256") === reviewCommentBodyDigest(recordedBody)
          ? recordedBody : null;
      };
      let currentPrStatusKind: PrStatusLabelKind | null = null;
      let lockedMetadataOnly = false;
      if (state === "open") {
        const reviewActivityBlock = currentReviewActivityBlock();
        if (reviewActivityBlock) {
          if (recordReviewLeaseSkip(reviewActivityBlock)) break;
          continue;
        }
        const lateLeaseState = refreshReviewStartLeaseState();
        if (lateLeaseState.blockReason) {
          if (recordLeaseReadBlock(lateLeaseState)) break;
          continue;
        }
        const lateStaleReason = refreshedReviewStaleReason(lateLeaseState.comment, lateLeaseState.currentLease);
        if (lateStaleReason) {
          if (recordRefreshedReviewStaleReason(lateStaleReason, lateLeaseState.comment)) break;
          continue;
        }
        if (lateLeaseState.preserve && lateLeaseState.lease) {
          if (recordActiveReviewLeaseSkip(lateLeaseState.lease.expiresAt)) break;
          continue;
        }
        const isLockable = syncCommentsOnly && requiresApplyMutationLease && item.kind === "issue";
        const lockedIssueReason = isLockable ? lockedConversationApplyReason(item) : null;
        if (lockedIssueReason && previousLabels.includes("clawsweeper:linked-pr-open")) {
          currentClosingPullRequests ??= closingPullRequestsForIssue(number);
        }
        const needsLockedCommentMutation =
          lockedIssueReason &&
          requiresLockedReviewCommentMutation(dependencies, {
            savedReviewCommentBody: reusableRecordedReviewComment(),
            action,
            closeReason: closeReason ?? "none",
            commentSyncMinAgeDays,
            existingReviewComment,
            ...(currentClosingPullRequests
              ? {
                  hasOpenLinkedPullRequest:
                    openClosingPullRequestApplyReason(currentClosingPullRequests) !== null,
                }
              : {}),
            isCloseProposal,
            isLiveRecheckGuardClose,
            markdown,
            number,
            previousLabels,
            reviewedSourceFresh: reviewedSourceFresh(),
            staleCanonicalCommentSyncPending,
            suppressAutomationMarkers,
          });
        lockedMetadataOnly = Boolean(lockedIssueReason && !lateLeaseState.lease);
        if (!lockedMetadataOnly) {
          const leaseBlock = acquireApplyMutationLease(lateLeaseState);
          if (leaseBlock) {
            if (recordLeaseReadBlock(leaseBlock)) break;
            continue;
          }
        }
        if (
          lockedIssueReason &&
          (isCloseProposal || guardedReviewAction) &&
          !reviewedSourceFresh()
        ) {
          if (markReviewedSourceDrift()) break;
          continue;
        }
        if (needsLockedCommentMutation) {
          if (skipLockedConversation(lockedIssueReason)) break;
          continue;
        }
      }
      if (stalePrReviewHead && (interruptedPublication || (!isCloseProposal && decision === "keep_open")) && !dryRun) {
        pendingStaleHead = stalePrReviewHead.liveHeadSha;
      }
      if (!restrictedPublication && !publishHeldReview && state === "open" && (exactEventPublication || pendingStaleHead) && !dryRun) {
        beginIssueLabelMutationBatch(number);
        issueLabelBatchActive = true;
        preserveGuardReadCacheAfterMutation = exactEventPublication;
        resetMutationGuardBoundary();
      }
      const allowReviewLabels = !oversizedMetadataDecision && !restrictedPublication && !publishHeldReview;
      if (allowReviewLabels && state === "open") {
        if (exactEventPublication && !isCloseProposal && decision === "keep_open" &&
            frontMatterValue(markdown, "review_status") === "complete" &&
            reviewHasCompleteActivityIdentity && hasHumanActivityReceipt) {
          const context = currentItemContext();
          // Finishing the comment would consume the automatic review while its labels are stale.
          // Only a complete read can prove drift and request a fresh review.
          if ((context[completeActivityContextSymbol] || context[labelOnlyActivityContextSymbol]) &&
              context.humanActivityRevision && context.humanActivityRevision !== reviewedHumanActivityRevision) {
            if (markApplySkipped("skipped_changed_since_review", `reviewed ${item.kind === "issue" ? "issue" : "PR"} source or timeline changed before label publication`)) break;
            continue;
          }
        }
      }
      if (allowReviewLabels && state === "open" && item.kind === "pull_request") {
        const pullRequestLabels = syncApplyPullRequestLabels(dependencies, {
          currentItemContext,
          dryRun,
          item,
          labelSyncFreshEnough: () =>
            labelSyncFreshEnough() && (!guardedReviewAction || reviewedSourceFresh()),
          markdown,
          number,
          onMutation: recordMutation,
          staleReviewHead: stalePrReviewHead,
        });
        item.labels = pullRequestLabels.labels;
        if (stalePrReviewHead && !pendingStaleHead) {
          markdown = replaceFrontMatterValue(markdown, "current_pull_head_sha", stalePrReviewHead.liveHeadSha);
        }
        currentPrStatusKind = pullRequestLabels.currentPrStatusKind;
        clawSweeperLabelsChanged ||= pullRequestLabels.changed;
      }
      markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
      if (clawSweeperLabelsChanged && !dryRun) {
        rememberLabelMutationUpdatedAt();
      }
      if (
        state === "open" &&
        isCloseProposal &&
        applyBlockingProtectedLabels(item.labels, closeReason, item).length > 0
      ) {
        if (
          markApplySkipped(
            "skipped_protected_label",
            applyProtectedLabelReason(item.labels, closeReason, item),
            true,
          )
        )
          break;
        continue;
      }
      if (isCloseProposal && isOpenClawStalePr(item, closeReason) && (staleApply || scheduledStalePrScope(repo, item.kind, item.labels))) {
        const blocked = (staleApply && !scheduledStalePrScope(repo, item.kind, item.labels)) || scheduledAdvisoryLabelHold(item.labels) ||
          hasScheduledSecurityHold(ghPaged<unknown>(`repos/${repo}/issues/${number}/comments`), number, frontMatterValue(markdown, "pull_head_sha"));
        if (blocked) {
          if (markApplySkipped("kept_open", "stale PR close is outside the reviewed scope or has an independent hold", true)) break;
          continue;
        }
      }
      const currentAuthorAssociation = normalizeAuthorAssociation(item.authorAssociation);
      const reviewedAuthorAssociation = normalizeAuthorAssociation(storedAuthorAssociation);
      if (
        isCloseProposal &&
        closeReason !== "oversized_pull_request" &&
        !isVerifiedFixedCloseReason(closeReason) &&
        (isMaintainerAuthorAssociation(currentAuthorAssociation) ||
          isMaintainerAuthorAssociation(reviewedAuthorAssociation))
      ) {
        const authorAssociation = isMaintainerAuthorAssociation(currentAuthorAssociation)
          ? currentAuthorAssociation
          : reviewedAuthorAssociation;
        markdown = replaceFrontMatterValue(markdown, "author_association", authorAssociation);
        markdown = replaceFrontMatterValue(markdown, "action_taken", "skipped_maintainer_authored");
        if (
          recordApplySkipped(
            "skipped_maintainer_authored",
            `author association is ${authorAssociation}`,
            true,
          )
        )
          break;
        continue;
      }
      if (
        state === "open" &&
        (isCloseProposal || guardedReviewAction) &&
        !stalePrReviewHead &&
        !oversizedMetadataDecision &&
        !reviewedSourceFresh()
      ) {
        if (markReviewedSourceDrift()) break;
        continue;
      }
      const renderOptions: ReviewCommentRenderOptions = {
        closePolicyHoldVerified: Boolean(publishHeldReview),
        pullChecks: pullContext?.pullChecks,
        prStatusKind: currentPrStatusKind,
        priorLabelEvents: pullContext?.[completeActivityContextSymbol]?.timeline ??
          pullContext?.[labelOnlyActivityContextSymbol]?.timeline ??
          (pullContext?.counts?.timelineTruncated ? undefined : pullContext?.timeline),
        previousReviewIdentity: previousReviewForRender(existingReviewComment, number),
        previousLabels,
        get publishedLabels() {
          return issueLabelBatchActive ? previousLabels : item.labels;
        },
        suppressAutomationMarkers,
      };
      if (item.kind === "issue" && currentClosingPullRequests) {
        renderOptions.hasOpenLinkedPullRequest =
          openClosingPullRequestApplyReason(currentClosingPullRequests) !== null;
      }
      const deferBudgetNotice =
        state === "open" && closeReason === "author_pr_budget_exceeded" && reportReviewDecision(markdown).reviewFindings.length > 0;
      const renderCurrentReviewComment = (): string => {
        const recordedBody = reusableRecordedReviewComment();
        if (recordedBody && previousReviewStatus(recordedBody) !== "passed.") return recordedBody;
        const rendered = stalePrReviewHead
          ? stalePullRequestReviewComment({
              number,
              stale: stalePrReviewHead,
              retryExpected: interruptedPublication,
              previousReviewIdentity: suppressAutomationMarkers ? null : renderOptions.previousReviewIdentity,
              ...(!suppressAutomationMarkers && renderOptions.previousReviewCommentBody
                ? { previousReviewCommentBody: renderOptions.previousReviewCommentBody }
                : {}),
            })
          : renderReviewCommentFromReport(markdown, deferBudgetNotice || heldLowSignalReview ? "none" : closeReason ?? "none", renderOptions);
        if (!recordedBody) return rendered;
        return previousReviewStatus(rendered) === "passed."
          ? recordedBody.replace(/^[^\n]*/, () => rendered.split("\n", 1)[0] ?? "")
          : recordedBody;
      };
      let reviewComment = renderCurrentReviewComment();
      const existingReviewCommentBody = rawCommentBody(existingReviewComment);
      if (existingReviewCommentBody.trim()) {
        renderOptions.previousReviewCommentBody = existingReviewCommentBody;
        reviewComment = renderCurrentReviewComment();
      }
      let markedReviewComment = markedReviewCommentForApply(reviewComment);
      if (oversizedMetadataDecision && state === "open") {
        oversizedActivityGuard = createOversizedPrFreshnessGuard({
          repo, number, source: parseOversizedPrSourceSnapshot(frontMatterValue(markdown, "oversized_pr_source")),
          priorReceipt: priorOversizedReceipt,
          reviewLeaseId: reportReviewLeaseCommentId,
          activeLease: currentPublicationLease,
          ...(existingReviewComment && commentBodyMatches(existingReviewComment, markedReviewComment) ? { ownedComment: existingReviewComment } : {}),
          ghJson,
        });
        const block = oversizedActivityGuard.check(liveReadGeneration.id, true);
        if (block) {
          if (keepOversizedProposalOpen(block)) break;
          continue;
        }
        item.labels = oversizedActivityGuard.labels();
        markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
        persistOversizedActivityReceipt();
      }
      const { postProofCoveringPrFreshnessBlock, postProofFreshnessBlock } =
        createApplyProofFreshnessGuards({
          ...applyReadDependencies,
          action,
          automationItemUpdatedAt: frontMatterValue(
            markdownBeforeApplyDecisionMutations,
            "automation_item_updated_at",
          ),
          completeReviewActivityReceiptMatches,
          currentProofState: () => ({
            ...coverageProofState,
            acceptedUpdatedAt: reviewedSourceFresh() ? item.updatedAt : undefined,
            storedHash,
            storedUpdatedAt,
          }),
          expectedReviewActivityCursor,
          itemKind: item.kind,
          number,
          reviewHasCompleteActivityIdentity,
          reviewMarkdown: markdownBeforeApplyDecisionMutations,
          retryCloseCoverageCommandStatusOnlyUpdate,
          selfMutationItemReceipts,
        });
      if (state !== "open") {
        if (item.closedAt) {
          markdown = replaceFrontMatterValue(markdown, "current_item_closed_at", item.closedAt);
        }
        if (existingReviewComment) {
          markdown = updateReviewCommentMetadata(
            markdown,
            existingReviewComment,
            markedReviewComment,
          );
          markdown = replaceFrontMatterValue(markdown, "action_taken", "closed");
          markdown = replaceFrontMatterValue(
            markdown,
            "applied_at",
            commentUpdatedAt(existingReviewComment) ?? new Date().toISOString(),
          );
          markdown = replaceFrontMatterValue(
            markdown,
            "apply_checked_at",
            new Date().toISOString(),
          );
          archiveClosed(markdown);
          closedCount += 1;
          processedCount += 1;
          results.push({
            number,
            action: "closed",
            reason: "matching ClawSweeper review comment already exists",
            ...(emitEventApplyProof
              ? { durableReviewSynced: true, terminalStateVerified: true }
              : {}),
          });
          maybeLogProgress(`archived #${number}: already ${state} with matching review comment`);
          if (processedCount >= processedLimit || closedCount >= limit) break;
          continue;
        }
        markdown = replaceFrontMatterValue(markdown, "action_taken", "skipped_already_closed");
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        archiveClosed(markdown);
        results.push({
          number,
          action: "skipped_already_closed",
          reason: `state is ${state}`,
          ...(emitEventApplyProof ? { terminalStateVerified: true } : {}),
        });
        processedCount += 1;
        maybeLogProgress(`archived #${number}: already ${state}`);
        if (processedCount >= processedLimit) break;
        continue;
      }
      if (isCloseProposal && stalePrReviewHead && !interruptedPublication) {
        if (
          markChangedSinceReview({
            reason: stalePrReviewHead.reason,
            currentUpdatedAt: item.updatedAt,
          })
        )
          break;
        continue;
      }
      if (sameSecondCloseActivityIsAmbiguous && !interruptedPublication) {
        if (
          markChangedSinceReview({
            reason: "same-second activity requires a fresh review",
            currentUpdatedAt: item.updatedAt,
          })
        )
          break;
        continue;
      }
      const labelsCanSync = allowReviewLabels && !lockedMetadataOnly && !stalePrReviewHead && labelSyncFreshEnough();
      const complete = frontMatterValue(markdown, "review_status") === "complete" && labelsCanSync;
      const reportLabelSync = syncApplyReportLabels(dependencies, {
        bulkFilerRepositoryPermissionCache,
        clawSweeperLabelsChanged,
        currentApplyMutationLeaseBlockReason,
        currentClosingPullRequests,
        currentItemContext,
        dryRun,
        isCloseProposal,
        isCurrentCompleteReport: complete,
        isCurrentLabelSyncReport: labelsCanSync,
        item,
        markLabelSyncAuthSkipped,
        markdown,
        number,
        onMutation: recordMutation,
        recordReviewLeaseSkip,
        rememberSelfMutationUpdatedAt: rememberLabelMutationUpdatedAt,
        renderOptions,
        reportLabelsBeforeApply,
        setMarkdown: (value) => { markdown = value; },
        state,
      });
      clawSweeperLabelsChanged = reportLabelSync.clawSweeperLabelsChanged;
      currentClosingPullRequests = reportLabelSync.currentClosingPullRequests;
      issueAdvisoryLabelsChanged = reportLabelSync.issueAdvisoryLabelsChanged;
      markdown = reportLabelSync.markdown;
      if (publishedIssueLabelMutation && !issueLabelBatchActive && !dryRun) {
        markdown = replaceFrontMatterValue(markdown, "labels_synced_at", new Date().toISOString());
      }
      if (reportLabelSync.stopApply) break;
      if (reportLabelSync.skipCurrentItem) continue;
      reviewComment = renderCurrentReviewComment();
      markedReviewComment = markedReviewCommentForApply(reviewComment);
      refreshRenderedReviewComment = (): void => {
        reviewComment = renderCurrentReviewComment();
        markedReviewComment = markedReviewCommentForApply(reviewComment);
      };
      if (isCloseProposal && item.kind === "issue") {
        currentClosingPullRequests ??= closingPullRequestsForIssue(number);
        const openClosingPullRequestReason = openClosingPullRequestApplyReason(
          currentClosingPullRequests,
          (pullNumber, pullRepo) => canClosePairCounterpartInThisRun(pullNumber, pullRepo),
        );
        if (openClosingPullRequestReason) {
          if (markApplySkipped("skipped_open_closing_pr", openClosingPullRequestReason, true))
            break;
          continue;
        }
      }
      const allowApplyCloseActionUpgrade = isUpgradedCloseCandidate && !syncCommentsOnly;
      const guarded =
        guardedReviewAction &&
        reviewedSourceFresh() &&
        !stalePrReviewHead;
      const reviewCommentSyncState = (mode: "current" | "rewritten", forceBodySync = true) => {
        const reviewCommentHash = reviewCommentBodyDigest(markedReviewComment);
        const matchOptions = mode === "current" ? { allowApplyCloseActionUpgrade } : undefined;
        const existingReviewCommentMatches = commentBodyMatches(
          existingReviewComment,
          markedReviewComment,
          matchOptions,
        );
        const needsReviewCommentBodySync = !existingReviewComment || !existingReviewCommentMatches;
        const needsReviewCommentHashSync = mode === "current"
          ? !reviewCommentHashMatches(
              existingReviewComment,
              markedReviewComment,
              frontMatterValue(markdown, "review_comment_sha256"),
              reviewCommentHash,
              matchOptions,
            )
          : frontMatterValue(markdown, "review_comment_sha256") !== reviewCommentHash;
        const needsReviewCommentReferenceSync =
          /^(?:none|unknown)?$/.test(frontMatterValue(markdown, "review_comment_id") ?? "") ||
          /^(?:none|unknown)?$/.test(frontMatterValue(markdown, "review_comment_url") ?? "");
        return {
          needsReviewCommentBodySync,
          needsReviewCommentSync: shouldSyncReviewComment({
            syncCommentsOnly,
            isCloseProposal,
            commentSyncMinAgeDays,
            reviewCommentSyncedAt: frontMatterValue(markdown, "review_comment_synced_at"),
            reviewedAt: frontMatterValue(markdown, "reviewed_at"),
            lastFullReviewAt: frontMatterValue(markdown, "last_full_review_at"),
            // Rewritten reports cannot reuse the prior verification or guarded-review receipt.
            ...(mode === "current" ? {
              reviewCommentVerifiedAt: frontMatterValue(markdown, "review_comment_checked_at"),
              guardedReviewedAt: guarded ? frontMatterValue(markdown, "apply_checked_at") : undefined,
            } : {}),
            hasExistingReviewComment: Boolean(existingReviewComment),
            needsReviewCommentBodySync,
            needsReviewCommentHashSync,
            needsReviewCommentReferenceSync,
            forceReviewCommentBodySync: forceBodySync,
          }),
        };
      };
      let { needsReviewCommentBodySync, needsReviewCommentSync } = reviewCommentSyncState(
        "current",
        clawSweeperLabelsChanged || Boolean(closeBlockedForCommentSync) || guarded ||
          Boolean(stalePrReviewHead),
      );
      if (
        isCloseProposal &&
        requiresPrCloseCoverageProof(closeReason) &&
        !syncCommentsOnly &&
        (applyKind === "all" || item.kind === applyKind) &&
        closeReasonEnabled(closeReason, applyCloseReasons)
      ) {
        const preSyncReportValidation = validateReportClose(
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
        );
        const preSyncValidationPassed =
          preSyncReportValidation.ok || preSyncReportValidation.actionTaken === "kept_open";
        if (
          preSyncValidationPassed &&
          !duplicateCanonicalPullRequestBlockReason(markdown, item, {
            reportDirs: [itemsDir, closedDir],
          }) &&
          !closeReasonApplyAgeSkipReason(item, closeReason, {
            minAgeMs,
            minAgeDescription,
            staleMinAgeDays,
          })
        ) {
          const prCloseCoverageBlock = currentPrCloseCoverageProofGateBlock();
          if (prCloseCoverageBlock) {
            if (prCloseCoverageBlock.actionTaken === "skipped_runtime_budget") {
              recordRuntimeBudgetYield(prCloseCoverageBlock.reason);
              break;
            }
            if (prCloseCoverageBlock.actionTaken !== "skipped_pr_close_coverage_proof") {
              if (markApplySkipped(prCloseCoverageBlock.actionTaken, prCloseCoverageBlock.reason))
                break;
              continue;
            }
            closeBlockedForCommentSync = prCloseCoverageBlock;
            markdown = applyPrCloseCoverageProofBlockedReport(markdown, prCloseCoverageBlock);
            markdown = replaceFrontMatterValue(
              markdown,
              "action_taken",
              prCloseCoverageBlock.actionTaken,
            );
            markdown = replaceFrontMatterValue(
              markdown,
              "apply_checked_at",
              new Date().toISOString(),
            );
            closeReason = "none";
            isCloseProposal = false;
            reviewComment = renderReviewCommentFromReport(markdown, closeReason, renderOptions);
            markedReviewComment = markedReviewCommentForApply(reviewComment);
            ({ needsReviewCommentBodySync, needsReviewCommentSync } = reviewCommentSyncState("rewritten"));
          }
          const coveringFreshnessBlock = postProofCoveringPrFreshnessBlock();
          if (coveringFreshnessBlock) {
            if (markApplySkipped(coveringFreshnessBlock.actionTaken, coveringFreshnessBlock.reason))
              break;
            continue;
          }
          const freshnessBlock = postProofFreshnessBlock();
          if (freshnessBlock) {
            if (markChangedSinceReview(freshnessBlock)) break;
            continue;
          }
        }
      }
      const knownPairRelatedItems = isCloseProposal ? currentItemContext().relatedItems ?? [] : [];
      const currentSameAuthorPairBlockReason = (): string | null => {
        try {
          return sameAuthorCounterpartApplyReason(
            item,
            [...knownPairRelatedItems, ...(currentItemContext().relatedItems ?? [])],
            (counterpartNumber, counterpartKind) => canStartSameAuthorPairCloseInThisRun(counterpartNumber, counterpartKind),
            (counterpartNumber) => fetchApplyItem(counterpartNumber, { bypassGenerationCache: true }),
          );
        } catch (error) {
          return `same-author pair could not be revalidated: ${mutationErrorMessage(error)}`;
        }
      };
      if (publishHeldReview) {
        needsReviewCommentSync = true;
      } else if (isCloseProposal) {
        const sameAuthorCounterpartReason = sameAuthorCounterpartApplyReason(
          item,
          knownPairRelatedItems,
          (counterpartNumber, counterpartKind) =>
            canClosePairCounterpartInThisRun(counterpartNumber) ||
            canStartSameAuthorPairCloseInThisRun(counterpartNumber, counterpartKind),
        );
        if (item.kind === "pull_request" && (sameAuthorCounterpartReason || (previouslyHeldPr && needsReviewCommentSync))) {
          if (sameAuthorCounterpartReason) discardIssueLabelBatch();
          markdown = replaceFrontMatterValue(markdown, "action_taken", sameAuthorCounterpartReason ? "skipped_same_author_pair" : "proposed_close");
          refreshRenderedReviewComment();
          ({ needsReviewCommentBodySync, needsReviewCommentSync } = reviewCommentSyncState("rewritten"));
        }
        if (sameAuthorCounterpartReason) {
          if (item.kind === "issue" || !needsReviewCommentSync) {
            if (markApplySkipped("skipped_same_author_pair", sameAuthorCounterpartReason, true)) break;
            continue;
          }
          closeBlockedForCommentSync = { actionTaken: "skipped_same_author_pair", reason: sameAuthorCounterpartReason };
        }
      }
      const labelSyncReason = issueAdvisoryLabelsChanged
        ? dryRun
          ? "dry-run: would sync advisory issue labels"
          : "synced advisory issue labels"
        : dryRun
          ? "dry-run: would sync ClawSweeper labels"
          : "synced ClawSweeper labels";
      const labelSyncProgressMessage = issueAdvisoryLabelsChanged
        ? `synced advisory issue labels #${number}`
        : `synced ClawSweeper labels #${number}`;
      if (
        needsReviewCommentSync &&
        needsReviewCommentBodySync &&
        shouldCheckCanonicalCommentSync()
      ) {
        const wasStaleCanonicalCommentSyncPending = staleCanonicalCommentSyncPending;
        const mutationBoundaryGuard = applyCanonicalCommentSyncGuard(true);
        if (mutationBoundaryGuard.stopApply) break;
        if (mutationBoundaryGuard.skipCurrentItem) continue;
        if (changedSinceReviewDuplicateCommentRepair && !staleCanonicalCommentSyncPending && !interruptedPublication) {
          needsReviewCommentSync = false;
        }
        if (!wasStaleCanonicalCommentSyncPending && staleCanonicalCommentSyncPending) {
          reviewComment = renderCurrentReviewComment();
          markedReviewComment = markedReviewCommentForApply(reviewComment);
          ({ needsReviewCommentBodySync, needsReviewCommentSync } = reviewCommentSyncState("rewritten"));
        }
      }
      if (
        !closeBlockedForCommentSync &&
        !needsReviewCommentBodySync &&
        (!isCloseProposal || syncCommentsOnly)
      ) {
        const markedReviewCommentBeforeLabelFlush = markedReviewComment;
        flushIssueLabelBatch();
        if (markedReviewComment !== markedReviewCommentBeforeLabelFlush) {
          ({ needsReviewCommentBodySync, needsReviewCommentSync } = reviewCommentSyncState("current"));
        }
      }
      if (needsReviewCommentSync) {
        const lockedCommentSkip = skipLockedConversation(
          needsReviewCommentBodySync ? lockedConversationApplyReason(item) : null,
        );
        if (lockedCommentSkip !== null) {
          if (lockedCommentSkip) break;
          continue;
        }
        let syncedComment = existingReviewComment;
        const syncReasons: string[] = [];
        if (needsReviewCommentBodySync) {
          if (dryRun) {
            syncReasons.push(
              existingReviewComment
                ? "would update durable Codex review comment"
                : "would create durable Codex review comment",
            );
          } else {
            const preLeaseCanonicalGuard = applyCanonicalCommentSyncGuard(true);
            if (preLeaseCanonicalGuard.stopApply) break;
            if (preLeaseCanonicalGuard.skipCurrentItem) continue;
            const mutationLeaseBlockReason = currentApplyMutationBoundaryBlockReason();
            if (mutationLeaseBlockReason) {
              if (recordReviewLeaseSkip(mutationLeaseBlockReason, false)) break;
              continue;
            }
            const latestLeaseState = refreshReviewStartLeaseState();
            if (latestLeaseState.blockReason) {
              if (recordLeaseReadBlock(latestLeaseState, false)) break;
              continue;
            }
            const finalCanonicalGuard = applyCanonicalCommentSyncGuard(true);
            if (finalCanonicalGuard.stopApply) break;
            if (finalCanonicalGuard.skipCurrentItem) continue;
            existingReviewComment = latestLeaseState.comment;
            const hadPreviousReview = Boolean(renderOptions.previousReviewIdentity);
            renderOptions.previousReviewIdentity = previousReviewForRender(existingReviewComment, number);
            if (staleCanonicalCommentSyncPending || (item.kind === "pull_request" && (hadPreviousReview || renderOptions.previousReviewIdentity))) {
              const latestReviewCommentBody = rawCommentBody(existingReviewComment);
              if (latestReviewCommentBody.trim()) {
                renderOptions.previousReviewCommentBody = latestReviewCommentBody;
              }
              reviewComment = renderCurrentReviewComment();
              markedReviewComment = markedReviewCommentForApply(reviewComment);
            }
            const latestStaleSyncReason = canonicalBoundStaleReviewReason(
              markdown,
              existingReviewComment,
              latestLeaseState.currentLease,
            );
            if (latestStaleSyncReason) {
              markdown = replaceFrontMatterValue(
                markdown,
                "apply_checked_at",
                new Date().toISOString(),
              );
              writeReportAfterDiscardingIssueLabelBatch(path, markdown);
              results.push({
                number,
                action: "skipped_stale_review_comment_sync",
                reason: latestStaleSyncReason,
                ...(emitEventApplyProof &&
                verifiedNewerReviewTuple(markdown, existingReviewComment, latestStaleSyncReason)
                  ? { newerReviewTupleVerified: true }
                  : {}),
              });
              processedCount += 1;
              maybeLogProgress(`skipped stale review comment sync #${number}`);
              if (processedCount >= processedLimit) break;
              continue;
            }
            if (closeReason === "low_signal_unmergeable_pr" && !heldLowSignalReview) {
              resetGuardReadCache();
              const freshPolicy = withGuardReadOptions({ bypassGenerationCache: true }, () =>
                applyClosePolicy("before-canonical"),
              );
              if (freshPolicy.block) {
                if (recordClosePolicyBlock(freshPolicy.block, true)) break;
                continue;
              }
              const block = interruptedPublication ? null : withGuardReadOptions({ bypassGenerationCache: true }, () =>
                lowSignalUnmergeablePrApplyBlockReasonSafe(number, staleMinAgeDays),
              );
              if (block) {
                if (markApplySkipped("skipped_low_signal_live_guard", block.reason, block.verified)) break;
                continue;
              }
            }
            const delayIssueLabelBatchForRecoveryCleanup = Boolean(
              exactEventPublication &&
              complete &&
              item.labels.includes(REVIEW_RECOVERY_STUCK_LABEL),
            );
            const flushIssueLabelBatchForDurableComment = (): void => {
              const labelMutationPublished = flushIssueLabelBatch(false);
              preserveGuardReadCacheAfterMutation = false;
              resetMutationGuardBoundary();
              if (labelMutationPublished && deferredSelfMutationReceipt) {
                rememberSelfMutationUpdatedAt();
                deferredSelfMutationReceipt = false;
                resetMutationGuardBoundary();
              }
            };
            if (!pendingStaleHead && !delayIssueLabelBatchForRecoveryCleanup) {
              flushIssueLabelBatchForDurableComment();
            }
            try {
              syncedComment = upsertReviewComment(
                number,
                markedReviewComment,
                existingReviewComment,
                undefined,
                { suppressAutomationMarkers, preserveReviewStartLease: currentPublicationLease() },
              );
              oversizedActivityGuard?.recordOwnComment(syncedComment);
              if (!oversizedActivityGuard) {
                rememberSelfMutationUpdatedAt({ ownedWriteUpdatedAt: commentUpdatedAt(syncedComment) });
              }
              deferredSelfMutationReceipt = false;
              syncReasons.push("updated durable Codex review comment");
              if (complete && item.labels.includes(REVIEW_RECOVERY_STUCK_LABEL)) {
                try {
                  clearResolvedReviewRecoveryLabel({
                    number,
                    labels: item.labels,
                    complete,
                    removeLabel: removeIssueLabel,
                    onMutation: recordMutation,
                  });
                  markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
                  if (issueLabelBatchActive) {
                    clawSweeperLabelsChanged = true;
                    rememberLabelMutationUpdatedAt();
                  } else {
                    markdown = replaceFrontMatterValue(
                      markdown,
                      "labels_synced_at",
                      new Date().toISOString(),
                    );
                    rememberSelfMutationUpdatedAt();
                  }
                  syncReasons.push("cleared resolved review recovery label");
                } catch (error) {
                  if (error instanceof GitHubRuntimeBudgetError || error instanceof GitHubRateLimitError)
                    throw error;
                  console.error(
                    `[apply] could not clear resolved review recovery label for #${number}: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
              if (delayIssueLabelBatchForRecoveryCleanup) {
                const publishedBody = markedReviewComment;
                flushIssueLabelBatchForDurableComment();
                markedReviewComment = publishedBody;
              }
            } catch (error) {
              if (error instanceof DurableReviewPublicationBlockedError) {
                rememberSelfMutationUpdatedAt();
                deferredSelfMutationReceipt = false;
                markdown = updateReviewCommentMetadata(markdown, error.syncedComment, error.publishedBody);
                if (markApplySkipped("kept_open", error.message, false, {
                  commentMutationOccurred: true,
                  guardedOpenStateVerified: state === "open",
                })) break;
                continue;
              }
              const commentAuthError = isGitHubRequiresAuthenticationError(error);
              if (!commentAuthError && !isLockedConversationCommentError(error)) throw error;
              const fallbackActionTaken: ActionTaken = commentAuthError
                ? "skipped_comment_auth"
                : "skipped_locked_conversation";
              const fallbackReason = commentAuthError
                ? "GitHub rejected durable review comment write with Requires authentication"
                : "conversation was locked while syncing review comment";
              const actionTaken: ActionTaken = staleCanonicalCommentSyncPending
                ? "retry_stale_canonical_comment_sync"
                : fallbackActionTaken;
              const reason = staleCanonicalCommentSyncPending
                ? `${fallbackReason}; stale canonical comment correction remains pending`
                : fallbackReason;
              const skip = pendingStaleHead && actionTaken === "skipped_comment_auth"
                ? recordApplySkipped
                : markApplySkipped;
              if (skip(actionTaken, reason, actionTaken === "skipped_locked_conversation")) break;
              continue;
            }
          }
        } else {
          syncReasons.push("recorded existing durable comment metadata");
        }
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        markdown = updateReviewCommentMetadata(markdown, syncedComment, markedReviewComment);
        if (staleCanonicalCommentSyncPending) {
          markdown = completeStaleCanonicalCommentSyncReport(markdown);
        }
        if (!isCloseProposal || syncCommentsOnly) flushIssueLabelBatch();
        const publicationResult: ApplyResult = {
          number,
          action: closeBlockedForCommentSync?.actionTaken ?? "review_comment_synced",
          reason: closeBlockedForCommentSync
            ? [closeBlockedForCommentSync.reason, ...syncReasons].join("; ")
            : syncReasons.join("; "),
          commentMutationOccurred: !dryRun && needsReviewCommentBodySync,
          ...(emitEventApplyProof ? { durableReviewSynced: true } : {}),
        };
        results.push(publicationResult);
        processedCount += 1;
        if (oversizedActivityGuard) oversizedPublicationResult = publicationResult;
        else if (!dryRun && !issueLabelBatchActive) writeReportMarkdown(path, markdown);
        maybeLogProgress(`synced review comment #${number}`);
      }
      if (oversizedActivityGuard && !dryRun) {
        const readyLabel = prStatusLabelForKind("ready_for_maintainer_look").name;
        const removeReadiness = item.labels.includes(readyLabel);
        // Checkpoint the proposal and any pending edit together before the first live read.
        if (removeReadiness) oversizedActivityGuard.prepareOwnLabelRemoval(readyLabel, Date.now());
        if (removeReadiness || oversizedPublicationResult) persistOversizedActivityReceipt();
        if (oversizedPublicationResult?.commentMutationOccurred) {
          rememberSelfMutationUpdatedAt();
          writeReportMarkdown(path, markdown);
        }
        if (removeReadiness) {
          let block: string | null;
          let refused = false;
          try {
            flushIssueLabelBatch();
            preserveGuardReadCacheAfterMutation = false;
            resetMutationGuardBoundary();
            removeIssueLabel(number, readyLabel);
            block = oversizedActivityGuard.check(liveReadGeneration.id, true);
            if (!block && oversizedActivityGuard.needsLabelRetry()) {
              block = "oversized PR label removal was not observed";
            }
          } catch (error) {
            if (error instanceof ApplyMutationReviewGuardError) block = error.message;
            else if (isGitHubRequiresAuthenticationError(error)) {
              refused = true;
              block = "GitHub rejected oversized PR label removal with Requires authentication";
            } else if (
              isGitHubForbiddenError(error) ||
              (!(error instanceof GitHubRateLimitError) &&
                /non-200 OK status code: 403 Forbidden body: .*Resource not accessible by (?:integration|personal access token)/i.test(mutationErrorMessage(error)))
            ) {
              refused = true;
              block = "GitHub rejected oversized PR label removal with insufficient permissions";
            } else throw error;
          }
          if (block) {
            if (keepOversizedProposalOpen(block, !refused)) break;
            continue;
          }
          item.labels = item.labels.filter((label) => label !== readyLabel);
          markdown = replaceFrontMatterValue(markdown, "labels", JSON.stringify(item.labels));
          rememberPublishedLabelSync();
          persistOversizedActivityReceipt();
          if (!labelRetry && !needsReviewCommentSync && closedCount >= limit) {
            removeCurrentCursorTraceItem(examinedItemNumbers, number);
            markApplySkipped("kept_open", "removed stale maintainer readiness; close limit reached");
            break;
          }
        }
      }
      if (labelRetry) {
        // Scheduled cleanup has no authority to close an oversized PR.
        if (!needsReviewCommentSync) markApplySkipped("kept_open", "confirmed oversized PR readiness removal");
        if (processedCount >= processedLimit) break;
        continue;
      }
      if (needsReviewCommentSync && processedCount >= processedLimit) break;
      if (closeBlockedForCommentSync) {
        if (!needsReviewCommentSync) {
          discardIssueLabelBatch();
          if (staleCanonicalCommentSyncPending) {
            markdown = completeStaleCanonicalCommentSyncReport(markdown);
          }
          markdown = replaceFrontMatterValue(
            markdown,
            "apply_checked_at",
            new Date().toISOString(),
          );
          if (!dryRun) writeReportMarkdown(path, markdown);
          results.push({
            number,
            action: closeBlockedForCommentSync.actionTaken,
            reason: closeBlockedForCommentSync.reason,
          });
          processedCount += 1;
          maybeLogProgress(`skipped #${number}: ${closeBlockedForCommentSync.reason}`);
          if (processedCount >= processedLimit) break;
        }
        continue;
      }
      if (
        clawSweeperLabelsChanged &&
        !needsReviewCommentSync &&
        (!isCloseProposal || syncCommentsOnly)
      ) {
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        if (!dryRun) writeReportMarkdown(path, markdown);
        results.push({
          number,
          action: "kept_open",
          reason: labelSyncReason,
        });
        processedCount += 1;
        maybeLogProgress(labelSyncProgressMessage);
        if (processedCount >= processedLimit) break;
      }
      if (syncCommentsOnly) continue;
      if (!isCloseProposal || !closeReason) {
        if (!isCloseProposal && attemptedPullRequestClosePromotion) markApplyChecked();
        continue;
      }
      flushIssueLabelBatch();
      preserveGuardReadCacheAfterMutation = false;
      resetMutationGuardBoundary();
      const appliedCloseReason = closeReason;
      const budgetNotice = deferBudgetNotice
        ? renderReviewCommentFromReport(replaceFrontMatterValue(markdown, "action_taken", "proposed_close"), appliedCloseReason, renderOptions)
        : null;
      const withPairedIssueMutationLease = <T>(
        pairedNumber: number,
        operation: () => T,
        options: { onOperationCompleted?: () => void } = {},
      ): T =>
        withPairedIssueMutationLedger(pairedNumber, () => {
        const pairedEntry = openReportEntry(pairedNumber);
        if (!pairedEntry) {
          throw new ApplyMutationReviewGuardError(
            `missing independently reviewed linked issue report #${pairedNumber}`,
          );
        }
        const pairedItem = fetchApplyItem(pairedNumber, { bypassGenerationCache: true }).item;
        if (pairedItem.kind !== "issue") {
          throw new ApplyMutationReviewGuardError(
            `linked item #${pairedNumber} is no longer an issue`,
          );
        }
        const pairedInitialRevision = liveIssueSourceRevision(pairedNumber, {
          liveReadGeneration,
          bypassGenerationCache: true,
        });
        if (!pairedInitialRevision) {
          throw new ApplyMutationReviewGuardError(
            `linked issue #${pairedNumber} source revision could not be read`,
          );
        }
        const pairedMarkdown = pairedEntry.markdown;
        let pairedActiveMutationLease: {
          itemNumber: number;
          lease: AcquiredReviewStartLease;
        } | null = null;
        const createPairedLeaseGuards = (initialRevision: string, leaseMarkdown: string) =>
          createApplyLeaseGuards({
            ...applyReadDependencies,
            // The paired-close path separately revalidates the linked report,
            // immutable source snapshot, and all post-review activity. Do not
            // reinterpret a newer trusted linked-issue review as stale here:
            // that review is explicitly permitted by the paired activity guard.
            canonicalBoundStaleReviewReason: () => null,
            closeDelayMs,
            currentReviewActivityBlock: () => null,
            dryRun,
            getActiveApplyMutationLease: () => pairedActiveMutationLease,
            initialReviewHeadSha: initialRevision,
            item: pairedItem,
            liveReadGeneration,
            markdownBeforeApplyDecisionMutations: leaseMarkdown,
            number: pairedNumber,
            reportReviewRevision: reviewLeaseRevisionFromReport(leaseMarkdown),
            // A paired closeout is an independent mutation target. Even a legacy
            // report must obtain its own live lease rather than borrow the parent
            // pull request's lease.
            requiresApplyMutationLease: true,
            setActiveApplyMutationLease: (lease) => {
              pairedActiveMutationLease = lease;
            },
          });
        let pairedLeaseGuards = createPairedLeaseGuards(pairedInitialRevision, pairedMarkdown);
        const previousApplyMutationGuard = currentApplyMutationGuard;
        let pairedOperationCompleted = false;
        const cleanupPairedLease = (operationError?: unknown): void => {
          // The lease setter runs through a closure, so avoid stale control-flow
          // narrowing when reading the nested lease for deterministic cleanup.
          const pairedLease = pairedActiveMutationLease as {
            itemNumber: number;
            lease: AcquiredReviewStartLease;
          } | null;
          pairedActiveMutationLease = null;
          if (!pairedLease) return;
          if (pairedOperationCompleted && options.onOperationCompleted) {
            try {
              releaseOwnedApplyLease(pairedLease.itemNumber, pairedLease.lease);
            } catch (error) {
              console.error(
                `[apply] linked issue #${pairedNumber} closed and archived but could not delete owned review lease ${pairedLease.lease.commentId}: ${mutationErrorMessage(error)}`,
              );
            }
            return;
          }
          try {
            releaseOwnedApplyLease(pairedLease.itemNumber, pairedLease.lease);
          } catch (error) {
            if (!operationError || !isLockedConversationCommentError(error)) throw error;
            console.error(
              `[apply] linked issue #${pairedNumber} became locked and owned review lease ${pairedLease.lease.commentId} could not be deleted: ${mutationErrorMessage(error)}`,
            );
          }
        };
        try {
          let leaseBlock = pairedLeaseGuards.acquireApplyMutationLease(
            pairedLeaseGuards.refreshReviewStartLeaseState(),
          );
          // Posting a dedicated lease is an owned issue-comment mutation. Rebase
          // that new owned lease on its post-comment revision before the guarded
          // operation. Existing report leases and any other source drift still
          // fail closed.
          const acquiredLease = pairedActiveMutationLease as {
            itemNumber: number;
            lease: AcquiredReviewStartLease;
          } | null;
          if (
            leaseBlock?.blockReason.includes("changed while holding the apply mutation lease") &&
            acquiredLease
          ) {
            const postLeaseRevision = liveIssueSourceRevision(pairedNumber, {
              liveReadGeneration,
              bypassGenerationCache: true,
            });
            if (postLeaseRevision) {
              const rebasedLeaseMarkdown = replaceFrontMatterValue(
                replaceFrontMatterValue(
                  replaceFrontMatterValue(
                    pairedMarkdown,
                    "review_lease_owner",
                    acquiredLease.lease.owner,
                  ),
                  "review_lease_comment_id",
                  String(acquiredLease.lease.commentId),
                ),
                "item_source_revision",
                postLeaseRevision,
              );
              pairedLeaseGuards = createPairedLeaseGuards(postLeaseRevision, rebasedLeaseMarkdown);
              leaseBlock = pairedLeaseGuards.acquireApplyMutationLease(
                pairedLeaseGuards.refreshReviewStartLeaseState(),
              );
            }
          }
          if (leaseBlock) throw new ApplyMutationReviewGuardError(leaseBlock.blockReason);
          currentApplyMutationGuard = pairedLeaseGuards.currentApplyMutationLeaseBlockReason;
          const result = operation();
          options.onOperationCompleted?.();
          pairedOperationCompleted = true;
          cleanupPairedLease();
          return result;
        } catch (error) {
          if (error instanceof ApplyMutationReviewGuardError) {
            pairedIssueCloseoutReportKeys.add(pairCloseKey(repo, pairedNumber));
          }
          cleanupPairedLease(error);
          throw error;
        } finally {
          currentApplyMutationGuard = previousApplyMutationGuard;
          pairedActiveMutationLease = null;
        }
        });
      const durableReviewCommentUpdatedAt = (
        reviewMarkdown: string,
        reviewNumber: number,
        reviewCloseReason: CloseReason,
      ): string | null => {
        const storedHash = frontMatterValue(reviewMarkdown, "review_comment_sha256");
        const storedId = Number(frontMatterValue(reviewMarkdown, "review_comment_id"));
        const storedUrl = frontMatterValue(reviewMarkdown, "review_comment_url");
        // A paired report whose record does not read has no comment that apply can verify.
        if (
          !storedHash ||
          !Number.isSafeInteger(storedId) ||
          storedId <= 0 ||
          !storedUrl ||
          unreadableReviewRecordReason(reviewMarkdown)
        ) {
          return null;
        }
        const reviewComment = issueReviewComment(reviewNumber, [
          renderReviewCommentFromReport(reviewMarkdown, reviewCloseReason),
          reportReviewDecision(reviewMarkdown).publishedCloseComment,
        ]);
        if (
          commentId(reviewComment) !== storedId ||
          reviewComment?.html_url !== storedUrl ||
          reviewCommentBodyDigest(rawCommentBody(reviewComment)) !== storedHash
        ) {
          return null;
        }
        const author = login(reviewComment?.user)?.trim().toLowerCase();
        return author && CLAWSWEEPER_BOT_AUTHORS.has(author)
          ? commentUpdatedAt(reviewComment) ?? null
          : null;
      };
      const closeFlow = executeApplyClose(
        {
          ...applyReadDependencies,
          implementedOnMainPullRequestProvenanceApplyBlock: (...args) =>
            withGuardReadOptions({ bypassGenerationCache: true }, () =>
              applyReadDependencies.implementedOnMainPullRequestProvenanceApplyBlock(...args),
            ),
          lowSignalUnmergeablePrApplyBlockReasonSafe: (...args) =>
            withGuardReadOptions({ bypassGenerationCache: true }, () =>
              lowSignalUnmergeablePrApplyBlockReasonSafe(...args),
            ),
        },
        {
        applyCloseReasons,
        applyKind,
        archiveClosed: (closedMarkdown) => {
          expectedPullState = "closed";
          if (item.kind === "pull_request" && appliedCloseReason === "duplicate_or_superseded") {
            const label = prStatusLabelForKind("needs_proof").name;
            if (item.labels.includes(label)) {
              try {
                removeIssueLabel(number, label);
                item.labels = item.labels.filter((name) => name !== label);
                closedMarkdown = replaceFrontMatterValue(closedMarkdown, "labels", JSON.stringify(item.labels));
              } catch (error) {
                console.error(`[apply] #${number} closed; proof label removal failed: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          archiveClosed(closedMarkdown);
        },
        archivePairedIssue,
        canStartPairedIssueClose: (pairedNumber, pairedKind) =>
          applyLedger.items.has(pairCloseKey(repo, pairedNumber)) &&
          canStartSameAuthorPairCloseInThisRun(pairedNumber, pairedKind),
        pairedIssueMarkdown: (pairedNumber) => openReportEntry(pairedNumber)?.markdown ?? null,
        pairedIssueReviewUpdatedAt: (pairedNumber) => {
          const pairedMarkdown = openReportEntry(pairedNumber)?.markdown;
          return pairedMarkdown ? frontMatterValue(pairedMarkdown, "item_updated_at") ?? null : null;
        },
        pairedIssueDurableReviewCommentUpdatedAt: (pairedNumber) => {
          const pairedMarkdown = openReportEntry(pairedNumber)?.markdown;
          if (!pairedMarkdown) return null;
          return durableReviewCommentUpdatedAt(pairedMarkdown, pairedNumber, "implemented_on_main");
        },
        closeDelayMs,
        closeLimitReached: closedCount >= limit,
        closeReason: appliedCloseReason,
        closedDir,
        currentApplyMutationLeaseBlockReason: currentApplyMutationBoundaryBlockReason,
        currentAuthorPrBudgetApplyGate: () => currentAuthorPrBudgetApplyGate(true),
        currentObsoleteFixPrBlock,
        currentSameAuthorPairBlockReason,
        setCloseMutationPolicyGuard: (guard) => {
          currentCloseMutationPolicyGuard = (mutationNumber) => {
            const block = guard(mutationNumber);
            if (!block) return null;
            recordApplyMutationGuardReason = () => markApplySkipped(block.actionTaken, block.reason, false, { closePolicyHoldVerified: block.closePolicyHoldVerified === true });
            return block.reason;
          };
        },
        currentPrCloseCoverageProofGateBlock,
        currentStaleVersionBugBlock,
        currentDurableReviewCommentUpdatedAt: () =>
          durableReviewCommentUpdatedAt(markdown, number, appliedCloseReason),
        deferPairedIssueForThisRun: (pairedNumber) => {
          pairedIssueCloseoutReportKeys.add(pairCloseKey(repo, pairedNumber));
        },
        dryRun,
        emitEventApplyProof,
        examinedItemNumbers,
        getMarkdown: () => markdown,
        isRetryableSkippedClose,
        item,
        itemsDir,
        logProgress,
        markApplySkipped,
        markChangedSinceReview,
        minAgeDescription,
        minAgeMs,
        number,
        onClosed: (result, simulated) => {
          closedCount += 1;
          processedCount += 1;
          results.push(result);
          logProgress(`${simulated ? "would close" : "closed"} #${number}`);
          closedThisRun.add(pairCloseKey(repo, number));
          if (item.kind === "pull_request") recordAuthorPrClose(item.author, appliedCloseReason);
          return processedCount >= processedLimit;
        },
        onPairedIssueClosed: (result, simulated) => {
          closedCount += 1;
          processedCount += 1;
          results.push(result);
          logProgress(`${simulated ? "would close" : "closed"} linked issue #${result.number}`);
          closedThisRun.add(pairCloseKey(repo, result.number));
          const pairedEntry = openReportEntry(result.number);
          const pairedState = pairedEntry
            ? startApplyActionLedgerItem(applyLedger, pairedEntry)
            : null;
          if (pairedEntry && pairedState) {
            const pairedClosedPath = join(closedDir, pairedEntry.name);
            const pairedLedgerEntry = existsSync(pairedClosedPath)
              ? { ...pairedEntry, path: pairedClosedPath, markdown: readFileSync(pairedClosedPath, "utf8") }
              : pairedEntry;
            recordApplyActionLedgerItemResults({
              ledger: applyLedger,
              state: pairedState,
              results: [result],
              entry: pairedLedgerEntry,
              mutationOccurred: mutationByItem.get(`${pairedEntry.repo}#${pairedEntry.number}`) === true,
              dryRun,
            });
          }
          return processedCount >= processedLimit;
        },
        oversizedActivityBlock: () => oversizedActivityGuard ? oversizedActivityGuard.check(liveReadGeneration.id, true) : "missing metadata activity receipt",
        finalizeCloseNotice: () => {
          if (!budgetNotice && !oversizedActivityGuard) return;
          oversizedActivityGuard?.markClosed();
          try {
          let liveComment = withGuardReadOptions({ bypassGenerationCache: true }, () => issueReviewComment(number));
          // Finish only our pending notice; never replace a newer canonical review.
          const matchOptions = { allowApplyCloseActionUpgrade: deferBudgetNotice && allowApplyCloseActionUpgrade };
          if (!liveComment) return;
          if (!commentBodyMatches(liveComment, markedReviewComment, matchOptions)) {
            const id = commentId(liveComment);
            if (!deferBudgetNotice || id === null) return;
            liveComment = losslessReviewComment(id);
            if (!liveComment || !commentBodyMatches(liveComment, markedReviewComment, matchOptions)) return;
          }
          const completedBody = markedReviewCommentForApply(budgetNotice ?? renderReviewCommentFromReport(markdown, appliedCloseReason, renderOptions));
          const completedComment = upsertReviewComment(number, completedBody, liveComment, undefined, { suppressAutomationMarkers, preserveReviewStartLease: currentPublicationLease() });
          markdown = updateReviewCommentMetadata(markdown, completedComment, completedBody);
          markdown = replaceSectionValue(markdown, REVIEW_SECTIONS.closeComment, completedBody);
          markdown = replaceFrontMatterValue(markdown, "close_comment_sha256", sha256(completedBody));
          writeReportMarkdown(join(closedDir, file), markdown);
          } catch (error) {
            // Closing already succeeded; a notice failure must not recreate an open record.
            console.error(`[apply] #${number} closed; close notice update failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        pairedIssueCanonicalProvenanceBlock,
        pairedIssueCloseCapacityAvailable:
          closedCount + 2 <= limit && processedCount + 2 <= processedLimit,
        postProofCoveringPrFreshnessBlock,
        postProofFreshnessBlock,
        proofResult: () => coverageProofState.cachedPrCloseCoverageProofGateResult,
        recordApplySkipped,
        recordMutation,
        rememberSelfMutationUpdatedAt,
        recordReviewLeaseSkip,
        recordRuntimeBudgetYield,
        repo,
        requiredMaintainerDecision,
        reviewComment: budgetNotice ?? reviewComment,
        runtimeBudget,
        setMarkdown: (value) => { markdown = value; },
        staleMinAgeDays,
        withPairedIssueMutationLease,
        },
      );
      if (closeFlow === "yield") return;
      if (closeFlow === "stop") break;
      continue;
      } catch (error) {
        if (error instanceof ApplyMutationReviewGuardError && recordApplyMutationGuardReason) {
          discardIssueLabelBatch();
          if (recordApplyMutationGuardReason(error.message)) break;
          continue;
        }
        if (
          oversizedPublicationResult &&
          (error instanceof GitHubRuntimeBudgetError || error instanceof GitHubRateLimitError)
        ) {
          oversizedPublicationResult.action = "skipped_runtime_budget";
          oversizedPublicationResult.reason = [oversizedPublicationResult.reason, error.message].join("; ");
        }
        applyItemFailed = true;
        if (error instanceof GitHubRateLimitError) {
          // Keep the durable lease until expiry; releasing it would spend the exhausted quota.
          activeApplyMutationLease = null;
        }
        throw error;
      } finally {
        discardIssueLabelBatch();
        try {
          releaseActiveApplyMutationLease(!applyItemFailed);
        } finally {
          setGuardReadGeneration(null);
          dependencies.activeApplyMutationRunner = previousApplyMutationRunner;
        }
        if (!applyItemFailed) {
          const state = applyLedger.items.get(actionLedgerItemKey(entry));
          if (!applyLedger.terminal && state?.started && !state.terminal) {
            const closedEntryPath = join(closedDir, file);
            const currentEntryPath = existsSync(path)
              ? path
              : existsSync(closedEntryPath)
                ? closedEntryPath
                : entry.path;
            const currentEntry = existsSync(currentEntryPath)
              ? {
                  ...entry,
                  path: currentEntryPath,
                  markdown: readFileSync(currentEntryPath, "utf8"),
                }
              : entry;
            recordApplyActionLedgerItemResults({
              ledger: applyLedger,
              state,
              results: results
                .slice(applyItemResultStart)
                .filter(
                  (result) => (result.repo ?? targetRepo()) === repo && result.number === number,
                ),
              entry: currentEntry,
              mutationOccurred: mutationByItem.get(`${repo}#${number}`) === true,
              dryRun,
            });
          }
          if (emitEventApplyProof && exactEventPublication && publishedReviewLabelMutation) {
            for (const result of results.slice(applyItemResultStart)) {
              if ((result.repo ?? targetRepo()) === repo && result.number === number && result.sourceDriftVerified) {
                result.reviewLabelsPublished = true;
              }
            }
          }
          activeApplyItem = null;
        }
      }
    }
    releaseActiveApplyMutationLease();
    activeApplyItem = null;
    if (runtimeBudget.yieldReason) {
      runtimeBudget.onYield?.(runtimeBudget.yieldReason);
      return;
    }
    finishApply();
  }

  return { applyDecisionsCommandInner };
}

function contextPullHeadSha(context: ItemContext): string | null {
  const pullRequest = context.pullRequest;
  if (!pullRequest || typeof pullRequest !== "object") return null;
  const head = (pullRequest as { head?: unknown }).head;
  if (!head || typeof head !== "object") return null;
  const sha = (head as { sha?: unknown }).sha;
  return typeof sha === "string" && sha ? sha : null;
}
