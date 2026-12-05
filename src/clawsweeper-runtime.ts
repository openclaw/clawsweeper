#!/usr/bin/env node
import {
  REVIEW_ITEM_PROMPT_PATHS,
  CLAWSWEEPER_DECISION_SCHEMA_PATH,
  PR_CLOSE_COVERAGE_PROOF_PROMPT_PATH,
} from "./clawsweeper-repository-paths.js";
import { run, ensureDir } from "./clawsweeper-review-io.js";
import { reviewPolicyHash as sharedReviewPolicyHash } from "./clawsweeper-review-policy-hash.js";
import { sha256 } from "./content-hash.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { flushWorkflowActionEvents } from "./action-ledger-runtime.js";
import { parseArgs, stringArg, type Args } from "./clawsweeper-args.js";
import { dispatchCommand, type CommandHandler } from "./clawsweeper-command-dispatch.js";
import { reviewDecisionParser } from "./clawsweeper-decision-parser.js";

import { AUTOMATION_LIMITS } from "./limits.js";
import { reviewPullChecksDigestParts } from "./review-checks-digest.js";
import {
  reviewStructuralQuery,
  reviewStructuralRecordFromGraphql,
  type ReviewStructuralRecord,
} from "./review-structural-cache.js";
import { stableJson } from "./stable-json.js";
import { asRecord, nonBlankStringOrUndefined } from "./value-coerce.js";
import { targetsDefaultBranch } from "./agent-input-scan.js";

import {
  finalizeActionEventsCommand,
  isExplicitActionLedgerCommand,
  publishActionEventPathsCommand,
  publishActionEventsCommand,
} from "./clawsweeper-action-commands.js";
import { createApplyDecisionWorkflow } from "./clawsweeper-apply-decision-workflow.js";
import { implementedOnMainCloseProvenanceBlock } from "./clawsweeper-apply-close-execution.js";
import { createApplyGuards } from "./clawsweeper-apply-guards.js";
import { createAssistWorkflow } from "./clawsweeper-assist.js";
import {
  staleVersionBugDecisionBlockReason,
  unsponsoredFeatureDecisionBlockReason,
  validateCloseDecision,
} from "./clawsweeper-close-decision.js";
import { createCommandOperations } from "./clawsweeper-command-operations.js";
import * as contextHydration from "./clawsweeper-context-hydration.js";
import { completePullChecksContext, pullChecksContext } from "./clawsweeper-context-hydration.js";
import { createRelatedContext } from "./clawsweeper-related-context.js";
import { createDashboardAudit } from "./clawsweeper-dashboard-audit.js";
import {
  fetchReviewedPrActivityCursor,
  ghPaged,
  githubCount,
} from "./clawsweeper-github-context.js";
export {
  ghPagedContextWindow,
  ghPagedLinkHeaderContextWindow,
  githubContextWindowPlan,
  githubLinkLastPageNumber,
  githubPaginatedPath,
} from "./clawsweeper-github-context.js";
import {
  ApplyMutationReviewGuardError,
  GitHubDispatchError,
  ghJson,
  ghJsonEach,
  ghJsonLines,
  ghJsonOnce,
  ghObservedMutationCommand,
  ghRawOnceWithCheckpoint,
  ghWithRetry,
  mutationErrorMessage,
  getMutationReceiptRunner,
  setMutationReceiptRunner,
  withMutationReceiptRunner,
} from "./clawsweeper-github-execution.js";
import {
  GitHubRuntimeBudgetError,
  ensureGitHubRuntimeAvailable,
  ensureRuntimeDelayFits,
  sleepMs,
  untrustedCodexEnv,
  withGitHubRun,
  withGitHubRuntimeBudget,
} from "./clawsweeper-github-runtime.js";
import { exactPublicationPublicReadToken } from "./github-public-read.js";
import { createItemContext } from "./clawsweeper-item-context.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import {
  applyBlockingProtectedLabels,
  applyKindArg,
  applyProtectedLabelReason,
  authorPrBudgetAgeSkipReason,
  closeReasonApplyAgeSkipReason,
  closeReasonEnabled,
  closeReasonFilterText,
  closeReasonsArg,
  isBulkFilerExemptAuthorAssociation,
  isBulkFilerExemptRepositoryPermission,
  isMaintainerAuthorAssociation,
  isMaintainerAuthored,
  isProtectedItem,
  isVerifiedFixedCloseReason,
  normalizeAuthorAssociation,
  normalizeLabelName,
  shouldPlanItem,
} from "./clawsweeper-item-policy.js";
import { createLabelMutationOperations } from "./clawsweeper-label-mutations.js";
import { createLabelSyncOperations } from "./clawsweeper-label-operations.js";
import * as repositoryLinks from "./clawsweeper-links.js";
import {
  repoFromArgs,
  targetProfile,
  targetRepo,
  withTargetProfile,
} from "./repository-profiles.js";
import * as repositoryPaths from "./clawsweeper-repository-paths.js";
import { createLocalRangeReviewer } from "./clawsweeper-local-review.js";
import { createPlanCommand } from "./clawsweeper-plan-command.js";
import { CLAWSWEEPER_BOT_AUTHORS } from "./clawsweeper-review-comments.js";
import { EVENT_GUARDED_OPEN_ACTIONS } from "./clawsweeper-policy.js";
import { createRegressionProvenanceVerifier } from "./clawsweeper-regression-provenance.js";
import {
  applyAuthorPrBudgetStateToReport,
  authorPrBudgetPromotion,
  contextHasNonAutomationActivityAfter,
  livePullRequestHasNoDiff,
  upgradeNoDiffPullRequestReport,
  upgradePullRequestClosePromotionReport,
} from "./clawsweeper-promotion-facts.js";
import {
  applyClosedUnmergedCanonicalBlockedReport,
  applyPrCloseCoverageProofBlockedReport,
  applyPrCloseCoverageProofReportSection,
  canonicalPullRequestCommentSyncBlock,
  completeStaleCanonicalCommentSyncReport,
  coveringPrCloseCoveragePullRequestSnapshotSha256,
  duplicateCanonicalPullRequestBlockReason,
  prCloseCoverageProofGateResult,
  staleCanonicalCommentSyncPendingReason,
  staleCanonicalPullRequestNumber,
} from "./clawsweeper-coverage-proof.js";
import { createPullRequestClosePromotion } from "./clawsweeper-close-promotion.js";
import {
  closeItem,
  currentReviewRevision as readCurrentReviewRevision,
  pullRequestHeadSha,
  reviewActionForDecision,
} from "./clawsweeper-report-actions.js";
import { markdownFor, updateReviewStructuralFrontMatter } from "./clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "./clawsweeper-report-comment-presentation.js";
import { syncWorkPlanFromReport } from "./clawsweeper-report-context.js";
import { workPlanPathForReport } from "./clawsweeper-label-presentation.js";
import { existingReview } from "./clawsweeper-record-metadata.js";
import {
  markdownFiles,
  markdownRepository,
  numberForMarkdownFile,
  repoRelativePath,
  reportFileName,
  ROOT,
} from "./clawsweeper-repository-paths.js";
import { createReviewCommandWorkflow } from "./clawsweeper-review-command-workflow.js";
import { createReviewCommentWorkflow } from "./clawsweeper-review-comments-workflow.js";
import {
  isSuppliedReviewStartLease,
  reviewLeaseStillMatchesContext,
  suppliedReviewStartLeaseFromArgs,
} from "./clawsweeper-review-lease.js";
import { createReviewActionLedger } from "./clawsweeper-review-ledger.js";
import { createReviewPlanning } from "./clawsweeper-review-planning.js";
import { createReviewRuntime } from "./clawsweeper-review-runtime.js";
import {
  isExactEventSourceRevisionChange,
  isIgnorableSourceRevisionLabel,
  itemContentDigest,
  itemSnapshotHash,
  itemSourceRevisionSha256,
  pullCommitContentRevision,
  reviewCommentBodyDigest,
  reviewCommentContentRevision,
} from "./clawsweeper-source-revision.js";
import {
  freshPullRequestReviewHead,
  pullHeadShaFromContext,
  reviewStructuralPullStateFromContext,
  stalePullRequestReviewComment,
  stalePullRequestReviewHead,
  syncStalePullRequestReviewLabels,
} from "./clawsweeper-review-comment-identity.js";
import { reviewAutomationMarkersFromReport } from "./clawsweeper-review-comment-automation.js";
export { reviewAutomationMarkersFromReport };
import { displayTitle } from "./clawsweeper-status-presentation.js";
import {
  currentClosingPullRequestReferenceFromIssueTimeline,
  createStatusContext,
  linkedIssueNumbersForImplementationProvenance,
  linkedIssueNumbersForPullRequestBody,
} from "./clawsweeper-status-context.js";
import { createSweepStatus } from "./clawsweeper-sweep-status.js";
import type {
  Decision,
  GitInfo,
  Item,
  ItemContext,
  MutationRunner,
  GitHubRuntimeBudget,
  ReportEntry,
  RootCauseNormalizationItem,
} from "./clawsweeper-types.js";
export {
  authorPrBudgetAgeSkipReason,
  closeReasonApplyAgeSkipReason,
  closeReasonsArg,
  isProtectedItem,
  obsoleteFixPrAgeSkipReason,
  protectedLabels,
  shouldPlanItem,
  staleVersionBugAgeSkipReason,
  unconfirmedProductDirectionAgeBlock,
  unsponsoredFeatureAgeSkipReason,
} from "./clawsweeper-item-policy.js";
export type {
  BulkFilerDetectionResult,
  BulkFilerReviewContext,
  ContextHydration,
  GitHubDispatchOutcome,
  GithubPageWithHeaders,
  LabelJustification,
  ReviewStartStatusCommentOptions,
} from "./clawsweeper-types.js";

export { itemNumbersArg } from "./clawsweeper-args.js";
export {
  prepareMediaProofArtifactsForTest,
  proofMediaUrlsFromContextForTest,
  proofVideoUrlsFromContextForTest,
} from "./clawsweeper-media-proof.js";
export {
  heldReviewStartStatusCommentResult as heldReviewStartStatusCommentResultForTest,
  isSuppliedReviewStartLease as isSuppliedReviewStartLeaseForTest,
  reviewLeaseStillMatchesContext as reviewLeaseStillMatchesContextForTest,
} from "./clawsweeper-review-lease.js";
export { safeOutputTail } from "./clawsweeper-text.js";
export {
  codexEnv,
  codexLoginConfig,
  codexLoginMethod,
  redactInternalCodexModel,
} from "./codex-env.js";
export {
  buildDecisionPacketFromReport,
  renderDecisionPacketPublicBlock,
} from "./decision-packets.js";
export {
  parseGhJson,
  parseGhJsonLines,
  parseGhJsonLinesWithRetry,
  parseGhJsonWithRetry,
  parseGhJsonWithRetryAsync,
} from "./github-json.js";
export {
  ghRetryKind,
  ghRetryWaitMs,
  isGitHubNotFoundError,
  isGitHubRequiresAuthenticationError,
  isLockedConversationCommentError,
  shouldRetryGh,
} from "./github-retry.js";

const DEFAULT_PLAN_BATCH_SIZE = 3;
const DEFAULT_PLAN_SHARD_COUNT = AUTOMATION_LIMITS.review_shards.normal_default;
const MAX_PLAN_SHARD_COUNT = AUTOMATION_LIMITS.review_shards.hard_cap;

const PR_CLOSE_COVERAGE_PROOF_SCHEMA_PATH = join(
  ROOT,
  "schema",
  "clawsweeper-pr-close-coverage-proof.schema.json",
);

export function guardedOpenApplyProofFields(
  actionTaken: string,
  options: { emitEventApplyProof: boolean; liveGuardVerified: boolean },
): { guardedOpenStateVerified?: true } {
  return options.emitEventApplyProof &&
    options.liveGuardVerified &&
    EVENT_GUARDED_OPEN_ACTIONS.has(actionTaken)
    ? { guardedOpenStateVerified: true }
    : {};
}

const { reportUrl } = repositoryLinks;

const sweepStatus = createSweepStatus({
  ensureDir,
  readSweepStatusSummary: (...args) => readSweepStatusSummary(...args),
  ROOT,
  targetProfile,
});
const { defaultClosedDir, defaultItemsDir } = repositoryPaths;

export { isExactEventSourceRevisionChange };

function reviewPolicyHash(options: { model?: string; sandboxMode?: string }): string {
  return sharedReviewPolicyHash(options, reviewRuntime);
}

const { defaultRootCauseCluster } = reviewDecisionParser;

export function parseDecision(value: unknown, item?: RootCauseNormalizationItem): Decision {
  return reviewDecisionParser.parseDecision(value, item);
}

const applyGuards = createApplyGuards({
  ghJson: <T>(args: string[]): T =>
    ghJson<T>(
      exactPublicationPublicReadToken(args, targetRepo()) ? [...args, "--method", "GET"] : args,
    ),
  ghPaged: <T>(path: string): T[] => ghPaged<T>(path, { requireApp: true }),
  targetRepo,
});
const { resetGuardReadCache } = applyGuards;
const { pullRequestClosePromotion } = createPullRequestClosePromotion(
  applyGuards.pullRequestHeadActivity,
);
export function stalledUnprovenProofRequestBlockReason(
  ...args: Parameters<typeof applyGuards.stalledUnprovenProofRequestBlockReason>
): ReturnType<typeof applyGuards.stalledUnprovenProofRequestBlockReason> {
  resetGuardReadCache();
  return applyGuards.stalledUnprovenProofRequestBlockReason(...args);
}

const relatedContext = createRelatedContext({
  root: ROOT,
  targetRepo,
  reportUrl,
  defaultItemsDir: repositoryPaths.defaultItemsDir,
  defaultClosedDir: repositoryPaths.defaultClosedDir,
  isMarkdownForActiveRepo: repositoryPaths.isMarkdownForActiveRepo,
  gitHubRuntimeBudgetError: GitHubRuntimeBudgetError,
  ghJsonEach,
  ghJsonOnce,
  compactIssue: contextHydration.compactIssue,
  compactPullRequest: contextHydration.compactPullRequest,
  displayTitle,
  repoRelativePath,
});
export const {
  compactReferencingMergedPullRequestForTest,
  referencingMergedPullRequestCandidatesForTest,
  referencingMergedPullRequestsForIssueForTest,
  relatedGitHubIssueSearchQueryForTest,
  relatedTitleSearchTerms,
} = relatedContext;
const { structuralExternalRelationSensitivity } = relatedContext;
export {
  authorPrBudget,
  authorPrBudgetMaxClosesPerRun,
  bulkFilerThreshold,
  bulkFilerWindowDays,
  closingPullRequestReferenceTarget,
  compactMappedSlice,
  compactMappedWindow,
  openClosingPullRequestApplyReason,
  sameAuthorCounterpartApplyReason,
} from "./clawsweeper-context-hydration.js";

const reviewPlanning = createReviewPlanning({
  maxPlanShardCount: MAX_PLAN_SHARD_COUNT,
  targetRepo,
  ghJson,
  ghJsonLines,
  fetchReviewedPrActivityCursor,
  ghPaged,
  githubCount,
  itemSourceRevisionSha256,
  normalizeAuthorAssociation,
  shouldPlanItem,
  failedReviewRetryStatePath: (stateDir, number) => failedReviewRetryStatePath(stateDir, number),
  readFailedReviewRetryState: (statePath) => readFailedReviewRetryState(statePath),
  failedReviewRetryMarkdownWithState: (markdown, state) =>
    failedReviewRetryMarkdownWithState(markdown, state),
  repoRelativePath,
});
export const {
  dashboardFailedReviewRetryActivityForTest,
  shardItemNumbers,
  shouldSkipScheduledHotIntakeExactReviewForTest,
} = reviewPlanning;
const {
  exactLocalReviewNoCandidateError,
  fetchItem,
  fetchOpenItemNumbers,
  planCandidates,
  selectCandidates,
} = reviewPlanning;

async function fetchReviewStructuralRecord(options: {
  item: Item;
  git: GitInfo;
  reviewPolicy: string;
  reviewModel: string;
  onPullIdentity?: (identity: { baseSha: string; headSha: string; trustBase: boolean }) => void;
}): Promise<ReviewStructuralRecord | null> {
  if (!options.git.releaseStateComplete) return null;
  const [owner, name] = options.item.repo.split("/");
  if (!owner || !name) return null;
  const externalRelationSensitive = await structuralExternalRelationSensitivity(options.item);
  if (externalRelationSensitive === null) {
    throw new Error(`structural relation probe failed for #${options.item.number}`);
  }
  const response = ghJson<unknown>([
    "api",
    "graphql",
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${options.item.number}`,
    "-f",
    `query=${reviewStructuralQuery(options.item.kind)}`,
  ]);
  let pullChecksDigest: string | null = null;
  if (options.item.kind === "pull_request") {
    const pull = asRecord(asRecord(asRecord(response).data).repository).pullRequest;
    const headSha = nonBlankStringOrUndefined(asRecord(pull).headRefOid)?.trim().toLowerCase();
    if (!headSha) return null;
    const pullChecks = pullChecksContext(options.item.number, headSha);
    if (!completePullChecksContext(pullChecks)) return null;
    pullChecksDigest = sha256(stableJson(reviewPullChecksDigestParts(pullChecks)));
    options.onPullIdentity?.({
      baseSha: nonBlankStringOrUndefined(asRecord(pull).baseRefOid)?.trim().toLowerCase() ?? "",
      headSha,
      trustBase: targetsDefaultBranch(
        asRecord(pull).baseRefName,
        asRecord(asRecord(asRecord(pull).baseRepository).defaultBranchRef).name,
      ),
    });
  }
  return reviewStructuralRecordFromGraphql({
    response,
    repo: options.item.repo,
    number: options.item.number,
    kind: options.item.kind,
    targetHeadSha: options.git.mainSha.trim().toLowerCase(),
    latestReleaseTag: options.git.latestRelease?.tagName ?? null,
    latestReleaseSha: options.git.latestRelease?.sha?.trim().toLowerCase() ?? null,
    pullChecksDigest,
    reviewPolicy: options.reviewPolicy,
    reviewModel: options.reviewModel,
    ignoreAuthor: (author) => CLAWSWEEPER_BOT_AUTHORS.has(author.toLowerCase()),
    ignoreLabel: (label) => isIgnorableSourceRevisionLabel(normalizeLabelName(label)),
    externalRelationSensitive,
  });
}

const { collectItemContext } = createItemContext(relatedContext);

async function collectReviewItemContext(
  item: Item,
  options?: Parameters<typeof collectItemContext>[1],
): Promise<ItemContext> {
  const relations = await relatedContext.prepareReviewRelations(item);
  return createItemContext(relations).collectItemContext(item, options);
}

const prepareApplyItemContext: CreateApplyDecisionWorkflowDependencies["prepareApplyItemContext"] =
  async (item, options) => {
    const relations = relatedContext.createApplyRelations();
    if (!relations) return null;
    await relations.prepare(item);
    const { collectItemContext: collectPreparedContext } = createItemContext(relations);
    if (item.kind !== "pull_request" || !options.prepareCounterparts) return collectPreparedContext;
    const context = collectPreparedContext(item, {
      fullTimelineForRelations: true,
      reviewCacheDigest: true,
      liveReadGeneration: options.liveReadGeneration,
      bypassGenerationCache: true,
    });
    const counterparts = new Set<number>();
    contextHydration.sameAuthorCounterpartApplyReason(
      item,
      context.relatedItems ?? [],
      (number, kind) => {
        if (kind === "issue" && options.hasReport(number)) counterparts.add(number);
        return true;
      },
    );
    if (options.includeImplementationLinkedIssue) {
      // Match close execution's full-body provenance read; the review context
      // deliberately truncates long PR bodies before their closing directives.
      const { body } = ghJson<{ body?: unknown }>([
        "api",
        `repos/${item.repo}/pulls/${item.number}`,
        "--jq",
        "{body}",
      ]);
      if (typeof body === "string") {
        const linked = linkedIssueNumbersForImplementationProvenance(body, item.repo);
        if (linked?.length === 1 && options.hasReport(linked[0]!)) counterparts.add(linked[0]!);
      }
    }
    for (const number of counterparts) {
      const counterpart = fetchItem(number, {
        liveReadGeneration: options.liveReadGeneration,
        bypassGenerationCache: true,
      });
      await relations.prepare(counterpart.item);
    }
    // The workflow clears preliminary GitHub reads and refetches the primary
    // before installing its guards. Only historical cluster evidence is retained.
    return collectPreparedContext;
  };

const reviewRuntime = createReviewRuntime({
  reviewItemPromptPaths: REVIEW_ITEM_PROMPT_PATHS,
  decisionSchemaPath: CLAWSWEEPER_DECISION_SCHEMA_PATH,
  prCloseCoverageProofPromptPath: PR_CLOSE_COVERAGE_PROOF_PROMPT_PATH,
  targetRepo,
  run,
  untrustedCodexEnv,
  ghJson,
  defaultRootCauseCluster,
  parseDecision,
  ensureDir,
});
export const {
  codexFailureDecisionForTest,
  codexFailureLogKindForTest,
  codexReviewFailureRetryableForTest,
  defaultReviewArtifactDirForTest,
  localExactReviewHistoryPathForTest,
  makeTreeReadOnlyForTest,
  prepareManagedLocalReviewCheckoutForTest,
  restoreTreeModesForTest,
  reviewCodexForcedLoginMethodForTest,
  reviewDecisionSchemaText,
  reviewPromptForTest,
  reviewPromptTelemetryForTest,
  reviewPromptTemplates,
  runCodexForTest,
} = reviewRuntime;
const { codexFailureReason, prCloseCoverageProofPromptTemplate } = reviewRuntime;

const assistWorkflow = createAssistWorkflow({
  root: ROOT,
  canPatchReviewComment: (comment) => canPatchReviewComment(comment),
  collectItemContext,
  ensureDir,
  fetchItem,
  ghJson,
  ghPaged,
  ghWithRetry,
  repoFromArgs,
  targetRepo,
  untrustedCodexEnv,
  writeCommentPayload: (number, body) => writeCommentPayload(number, body),
});
export const {
  assistIssueUrlMatchesForTest,
  assistPromptContextForTest,
  stripEmptyMaintainerRulingFieldsForTest,
} = assistWorkflow;
const {
  assistGenerateCommand,
  assistPublishCommand,
  assistResolveTargetCommand,
  assistValidateArtifactCommand,
} = assistWorkflow;

const statusContext = createStatusContext();
export {
  currentClosingPullRequestReferenceFromIssueTimeline,
  implementedOnMainCloseProvenanceBlock,
  linkedIssueNumbersForPullRequestBody,
  linkedIssueNumbersForImplementationProvenance,
};
const {
  attachFixedPullRequest,
  implementedOnMainPullRequestProvenanceApplyBlock,
  readSweepStatusSummary,
} = statusContext;

const regressionProvenanceVerifier = createRegressionProvenanceVerifier({
  fetchPull: (repo, number) =>
    ghJson<unknown>([
      "api",
      `repos/${repo}/pulls/${number}`,
      "-H",
      "Accept: application/vnd.github+json",
    ]),
  fetchPullDiff: (repo, number) =>
    run("gh", [
      "api",
      `repos/${repo}/pulls/${number}`,
      "-H",
      "Accept: application/vnd.github.v3.diff",
    ]),
});

function verifyRegressionProvenance(
  decision: Decision,
  item: Item,
  context: ItemContext,
  checkoutDir: string,
  git: GitInfo,
): Decision {
  const regressionProvenance = regressionProvenanceVerifier.verify({
    candidate: decision.regressionProvenance,
    item,
    checkoutDir,
    targetBranch: git.targetBranch,
    reviewedCommitShas:
      item.kind === "pull_request"
        ? [git.mainSha, pullHeadShaFromContext(context) ?? undefined]
        : [git.mainSha],
  });
  // Missing local history is incomplete proof. Keep a generic preliminary
  // assessment, if any, but never hydrate history or name a predecessor.
  return {
    ...decision,
    regressionProvenance,
  };
}

const labelMutations = createLabelMutationOperations({
  readLabelCatalogPages: () =>
    ghJson<unknown>(["api", `repos/${targetRepo()}/labels?per_page=100`, "--paginate", "--slurp"]),
  ghObservedMutationCommand,
});
const labelSyncOperations = createLabelSyncOperations(labelMutations);

export {
  staleVersionBugDecisionBlockReason,
  unsponsoredFeatureDecisionBlockReason,
  validateCloseDecision,
};

const currentReviewRevision = (item: Item): string =>
  readCurrentReviewRevision(item, (number) => commandOperations.liveIssueSourceRevision(number));
const reviewCommentWorkflow = createReviewCommentWorkflow(currentReviewRevision);
export const {
  canPatchReviewComment,
  coverageProofRetryExhaustedRuntimeBudget,
  isCodexReviewCommentBody,
  recordedLabelSyncCoversUpdate,
  removeCurrentCursorTraceItem,
  renderReviewStartStatusComment,
  reviewArtifactDestination,
  runtimeBudgetExceeded,
  shouldPreserveReviewStartLease,
  timeoutWithinRuntimeBudget,
  withReviewStartStatusLease,
} = reviewCommentWorkflow;
const { writeCommentPayload } = reviewCommentWorkflow;

const planCommand = createPlanCommand({
  defaultBatchSize: DEFAULT_PLAN_BATCH_SIZE,
  defaultItemsDir,
  defaultShardCount: DEFAULT_PLAN_SHARD_COUNT,
  planCandidates,
  repoFromArgs,
  reviewPolicyHash,
  targetProfile,
});

const buildLocalRangeReview = createLocalRangeReviewer({
  run,
  pullCommitContentRevision,
  reviewCommentContentRevision,
});

const reviewActionLedger = createReviewActionLedger({
  root: ROOT,
  targetRepo,
  repoRelativePath,
  isRuntimeBudgetError: (error) => error instanceof GitHubRuntimeBudgetError,
});
export const { actionLedgerFailureDisposition } = reviewActionLedger;
const { actionLedgerItemKey } = reviewActionLedger;

const commandOperations = createCommandOperations({
  ...reviewActionLedger,
  applyDecisionsCommandInner: (...args) => applyDecisionsCommandInner(...args),
  artifactTargetIsOpen,
  codexFailureReason,
  currentReviewRevision,
  syncWorkPlanFromReport,
  workPlanPathForReport,
  ...repositoryPaths,
  ensureDir,
  ensureGitHubRuntimeAvailable,
  GitHubRuntimeBudgetError,
  withGitHubRuntimeBudget,
  ...reviewCommentWorkflow,
  fetchItem,
  fetchOpenItemNumbers,
  ghJson,
  ghPaged,
  ghRawOnceWithCheckpoint,
  ghWithRetry,
  GitHubDispatchError,
  itemSourceRevisionSha256,
  reconcileFolders: (...args) => reconcileFolders(...args),
  repoFromArgs,
  repoRelativePath,
  reviewActionLedger,
  ROOT,
  targetRepo,
});
export const {
  applyActionEventDisposition,
  applyRuntimeBudgetForTest,
  applyRuntimeBudgetYieldResultsForTest,
  enforceExpectedIssueSourceRevisionForTest,
  preserveFailedReviewRetryMetadataForTest,
  reviewCommentPublicationEventDisposition,
  reviewRetryActionDisposition,
  reviewRetryActionNeedsItemEventForTest,
  reviewRetryBatchEventDisposition,
  reviewRetryBusinessIdempotencyIdentityForTest,
} = commandOperations;
const {
  applyArtifactsCommand,
  applyDecisionsCommand,
  enforceExpectedIssueSourceRevision,
  failedReviewRetryMarkdownWithState,
  failedReviewRetryStatePath,
  readFailedReviewRetryState,
  reserveReviewLeaseCommand,
  expireReviewLeaseCommand,
  retryFailedReviewsCommand,
} = commandOperations;

const { reviewCommand: reviewCommandWithoutReceipts } = createReviewCommandWorkflow({
  ghJson,
  existingReview,
  reportFileName,
  ...reviewActionLedger,
  get activeReviewMutationRunner() {
    return getMutationReceiptRunner();
  },
  set activeReviewMutationRunner(value: MutationRunner | null) {
    setMutationReceiptRunner(value);
  },
  attachFixedPullRequest,
  verifyRegressionProvenance,
  ...contextHydration,
  buildLocalRangeReview,
  ...reviewRuntime,
  collectItemContext: collectReviewItemContext,
  ...reviewCommentWorkflow,
  pullHeadShaFromContext,
  reviewStructuralPullStateFromContext,
  DEFAULT_PLAN_BATCH_SIZE,
  defaultItemsDir,
  enforceExpectedIssueSourceRevision,
  ensureDir,
  exactLocalReviewNoCandidateError,
  fetchReviewStructuralRecord,
  isBulkFilerExemptAuthorAssociation,
  isBulkFilerExemptRepositoryPermission,
  isSuppliedReviewStartLease,
  itemContentDigest,
  itemSnapshotHash,
  markdownFor,
  pullRequestHeadSha,
  renderReviewCommentFromReport,
  reviewActionForDecision,
  updateReviewStructuralFrontMatter,
  repoFromArgs,
  reviewLeaseStillMatchesContext,
  reviewPolicyHash,
  selectCandidates,
  suppliedReviewStartLeaseFromArgs,
  targetRepo,
});

function reviewCommand(args: Args): Promise<void> {
  return withMutationReceiptRunner(null, () => reviewCommandWithoutReceipts(args));
}

const { applyDecisionsCommandInner: applyDecisionsWithoutReceipts } = createApplyDecisionWorkflow({
  ...applyGuards,
  actionLedgerItemKey,
  get activeApplyMutationRunner() {
    return getMutationReceiptRunner();
  },
  set activeApplyMutationRunner(value: MutationRunner | null) {
    setMutationReceiptRunner(value);
  },
  ...labelMutations,
  ...labelSyncOperations,
  applyAuthorPrBudgetStateToReport,
  applyClosedUnmergedCanonicalBlockedReport,
  applyPrCloseCoverageProofBlockedReport,
  applyPrCloseCoverageProofReportSection,
  authorPrBudgetPromotion,
  canonicalPullRequestCommentSyncBlock,
  closeItem,
  completeStaleCanonicalCommentSyncReport,
  contextHasNonAutomationActivityAfter,
  coveringPrCloseCoveragePullRequestSnapshotSha256,
  duplicateCanonicalPullRequestBlockReason,
  livePullRequestHasNoDiff,
  prCloseCoverageProofGateResult,
  pullRequestClosePromotion,
  renderReviewCommentFromReport,
  staleCanonicalCommentSyncPendingReason,
  staleCanonicalPullRequestNumber,
  syncWorkPlanFromReport,
  upgradeNoDiffPullRequestReport,
  upgradePullRequestClosePromotionReport,
  applyBlockingProtectedLabels,
  applyKindArg,
  ApplyMutationReviewGuardError,
  applyProtectedLabelReason,
  ...commandOperations,
  authorPrBudgetAgeSkipReason,
  ...contextHydration,
  CLAWSWEEPER_BOT_AUTHORS,
  ...reviewCommentWorkflow,
  syncStalePullRequestReviewLabels: (options) =>
    syncStalePullRequestReviewLabels(options, labelMutations.removeIssueLabel),
  freshPullRequestReviewHead,
  pullHeadShaFromContext,
  stalePullRequestReviewComment,
  stalePullRequestReviewHead,
  closeReasonApplyAgeSkipReason,
  closeReasonEnabled,
  closeReasonFilterText,
  closeReasonsArg,
  collectItemContext,
  prepareApplyItemContext,
  ...repositoryPaths,
  ensureDir,
  ensureRuntimeDelayFits,
  GitHubRuntimeBudgetError,
  sleepMs,
  fetchItem,
  fetchReviewedPrActivityCursor,
  ghJson,
  guardedOpenApplyProofFields,
  isBulkFilerExemptAuthorAssociation,
  isExactEventSourceRevisionChange,
  itemSnapshotHash,
  reviewCommentBodyDigest,
  isMaintainerAuthorAssociation,
  implementedOnMainPullRequestProvenanceApplyBlock,
  isVerifiedFixedCloseReason,
  mutationErrorMessage,
  normalizeAuthorAssociation,
  normalizeLabelName,
  PR_CLOSE_COVERAGE_PROOF_SCHEMA_PATH,
  prCloseCoverageProofPromptTemplate,
  repoFromArgs,
  reportEntriesForDir,
  ROOT,

  targetRepo,
  validateCloseDecision,
});

function applyDecisionsCommandInner(args: Args, budget: GitHubRuntimeBudget): Promise<void> {
  return withMutationReceiptRunner(null, () => applyDecisionsWithoutReceipts(args, budget));
}

function artifactTargetIsOpen(number: number, openNumbers: Set<number> | null): boolean {
  if (openNumbers) return openNumbers.has(number);
  return fetchItem(number).state === "open";
}

function reportEntriesForDir(dir: string, itemNumbers?: ReadonlySet<number>): ReportEntry[] {
  return markdownFiles(dir)
    .filter((name) => !itemNumbers || itemNumbers.has(numberForMarkdownFile(name)))
    .map((name) => {
      const path = join(dir, name);
      const markdown = readFileSync(path, "utf8");
      return {
        name,
        number: numberForMarkdownFile(name),
        path,
        repo: markdownRepository(markdown, path),
        markdown,
      };
    });
}

const dashboardAudit = createDashboardAudit({
  ...reviewPlanning,
  applyBlockingProtectedLabels,
  applyHealthStatusArg,
  ...sweepStatus,
  ...statusContext,
  ...repositoryPaths,
  ensureDir,
  ghJson,
  isMaintainerAuthored,
  isProtectedItem,
  ...repositoryLinks,
  repoFromArgs,
  repoRelativePath,
  reportEntriesForDir,
  ROOT,
  shouldPlanItem,
  syncWorkPlanFromReport,
  targetProfile,
  targetRepo,
  withTargetProfile,
  workPlanPathForReport,
});
export const {
  auditFromSnapshot,
  auditHasStrictFailures,
  auditHealthSection,
  dashboardClosedAt,
  formatRecentClosedRows,
} = dashboardAudit;
const { auditCommand, reconcileCommand, reconcileFolders, statusCommand, updateDashboard } =
  dashboardAudit;

function applyHealthStatusArg(args: Args): Record<string, unknown> | undefined {
  const filePath = stringArg(args.apply_health_file, "");
  const jsonText = stringArg(args.apply_health_json, "");
  if (filePath && jsonText) {
    throw new Error("--apply-health-file and --apply-health-json are mutually exclusive");
  }
  const text = filePath ? readFileSync(resolve(filePath), "utf8") : jsonText;
  if (!text.trim()) return undefined;
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("apply health status must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function checkCommand(): void {
  JSON.parse(reviewDecisionSchemaText());
  if (!existsSync(join(ROOT, ".github", "workflows", "sweep.yml")))
    throw new Error("Missing workflow");
  console.log("ok");
}

function dashboardCommand(args: Args): void {
  repoFromArgs(args);
  updateDashboard(
    resolve(stringArg(args.items_dir, defaultItemsDir())),
    resolve(stringArg(args.closed_dir, defaultClosedDir())),
  );
}

const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler<Args>>> = {
  plan: planCommand,
  "reserve-review-lease": reserveReviewLeaseCommand,
  "expire-review-lease": expireReviewLeaseCommand,
  review: reviewCommand,
  "retry-failed-reviews": retryFailedReviewsCommand,
  "apply-artifacts": applyArtifactsCommand,
  "apply-decisions": applyDecisionsCommand,
  "publish-action-events": publishActionEventsCommand,
  "publish-action-event-paths": publishActionEventPathsCommand,
  audit: auditCommand,
  reconcile: reconcileCommand,
  dashboard: dashboardCommand,
  status: statusCommand,
  "assist-target": assistResolveTargetCommand,
  assist: assistGenerateCommand,
  "assist-generate": assistGenerateCommand,
  "assist-validate": assistValidateArtifactCommand,
  "assist-publish": assistPublishCommand,
  check: checkCommand,
  "finalize-action-events": finalizeActionEventsCommand,
};

export async function main(
  argv = process.argv.slice(2),
  dependencies: {
    flushWorkflowActionEvents?: typeof flushWorkflowActionEvents;
  } = {},
): Promise<void> {
  return withGitHubRun(async () => {
    const args = parseArgs(argv);
    const command = args._[0] ?? "review";
    const flushActionEvents = dependencies.flushWorkflowActionEvents ?? flushWorkflowActionEvents;
    if (!process.env.CLAWSWEEPER_ACTION_LEDGER_INVOCATION) {
      process.env.CLAWSWEEPER_ACTION_LEDGER_INVOCATION = sha256(
        stableJson({ command, args }),
      ).slice(0, 16);
    }
    let commandFailed = false;
    let commandError: unknown;
    try {
      await dispatchCommand(command, args, COMMAND_HANDLERS);
    } catch (error) {
      commandFailed = true;
      commandError = error;
    }
    try {
      const shardPaths = await flushActionEvents(ROOT);
      if (shardPaths.length > 0) {
        console.error(
          `[action-ledger] finalized ${shardPaths.length} immutable workflow shard${
            shardPaths.length === 1 ? "" : "s"
          }`,
        );
      }
    } catch (error) {
      if (commandFailed) {
        console.error(
          `[action-ledger] best-effort finalization failed after command failure: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } else if (isExplicitActionLedgerCommand(command)) {
        commandFailed = true;
        commandError = error;
      } else {
        console.error(
          `[action-ledger] best-effort finalization failed after successful ${command}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (commandFailed) throw commandError;
  });
}
