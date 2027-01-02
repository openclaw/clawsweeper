import { DEFAULT_REVIEW_CODEX_TIMEOUT_MS } from "./clawsweeper-policy.js";
import { localReviewCommand } from "./clawsweeper-local-composition.js";
import { runPreparedReviewItem, writePreparedReviewReport } from "./clawsweeper-review-item.js";
import { issueReviewPaths } from "./review-checkout-scope.js";
import { createTransientReviewOutput } from "./review-output-policy.js";
import { openClawCodexSetupPaths } from "./openclaw-codex-source.js";
import {
  readLocalReviewSettings,
  reviewPolicySelection,
  localPolicyHash,
} from "./local-review-policy.js";
import { materializeLocalReviewTree } from "./clawsweeper-review-blobs.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { oversizedPrSourceSnapshot } from "./clawsweeper-oversized-pr-freshness.js";
import { reportReviewDecision } from "./report-review-decision.js";
import {
  oversizedPullRequestAdmission,
  oversizedPullRequestContext,
  oversizedPullRequestDecision,
} from "./clawsweeper-oversized-pr-policy.js";
import { join } from "node:path";
import {
  decisionPublicationPolicy,
  reportMatchesPublicationPolicy,
} from "./manual-publication-policy.js";
import { ACTION_EVENT_REASON_CODES, ACTION_EVENT_STATUSES } from "./action-ledger.js";
import { AgentInputScanError, agentInputScanFailureExitCode } from "./agent-input-scan.js";
import { serializeReviewContext } from "./agent-input-scan-classifier.js";

import type { Args } from "./clawsweeper-args.js";
import { boolArg } from "./clawsweeper-args.js";
import { localHistoryDisabled } from "./local-review-history.js";

import { isMaintainerAuthorAssociation, labelNames } from "./clawsweeper-item-policy.js";
import { hostedCodexProfile, LOCAL_CODEX_PROFILE } from "./codex-item-profile.js";
import {
  isMaintainerRepositoryPermission,
  verifiedMaintainerAuthorAssociation,
} from "./maintainer-review-policy.js";
import { prepareMediaProofArtifacts } from "./clawsweeper-media-proof.js";
import type {
  AcquiredReviewStartLease,
  BulkFilerCountCache,
  BulkFilerRepositoryPermissionCache,
  FileModeSnapshot,
  Item,
  ItemContext,
  ReviewActionLedger,
} from "./clawsweeper-types.js";
import { PUBLIC_CODEX_MODEL } from "./codex-env.js";
import { UserFacingCommandError } from "./command.js";

import { isReviewedPrActivityCursor } from "./review-activity-cursor.js";
import { previousClawSweeperReviewDigest } from "./clawsweeper-review-comments.js";
import {
  EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_BYTES,
  EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_FILES,
  writeExactReviewFailureDiagnostics,
} from "./clawsweeper-review-failure-diagnostics.js";
import {
  reviewStructuralCacheDecision,
  reviewStructuralCacheProbeDecision,
  reviewStructuralRecordAtLeastAsFresh,
  reviewStructuralRecordMatchesHydratedItem,
  reviewStructuralRecordMatchesHydratedPull,
  reviewStructuralRecordMatchesObservedUpdate,
  reviewStructuralRecordsDescribeSameVerdictInput,
  type ReviewStructuralRecord,
} from "./review-structural-cache.js";
import { reviewContentCacheHit } from "./scheduler-policy.js";
import type { CreateReviewCommandWorkflowDependencies } from "./clawsweeper-review-command-dependencies.js";
import { prepareReviewCommand } from "./clawsweeper-review-preparation.js";
import { reportWithoutHydrationCache } from "./report-hydration-cache.js";
import { withHostedPreflightSource, withLocalPreflightSource } from "./review-preflight-display.js";
import { agentRunner } from "./agent-runner.js";
import { pullRequestHistoryCoverage } from "./pr-review-history.js";
import { createCommitPullResolver } from "./pr-review-provenance.js";

import { ReviewSourcePreparationError } from "./review-source-preparation.js";
import { validationRecoveryRequired } from "./validation-recovery.js";
import {
  assertReviewOutputFilePeak,
  configureReviewOutputItems,
  createReviewOutputWriter,
  finalizeReviewCommandOutput,
  emitReviewOutput,
  pruneReviewOutputItem,
  produceReviewOutput,
  reviewOutputMediaLimits,
  writeReviewOutput,
} from "./review-output-policy.js";
import { asRecord, nonBlankStringOrUndefined } from "./value-coerce.js";
import {
  frontMatterField,
  frontMatterValue,
  replaceFrontMatterValue,
} from "./report-front-matter.js";

import type { CodexFailureLogKind } from "./clawsweeper-review-runtime.js";

function reviewStartLeaseCommentUpdatedAt(
  comment: Record<string, unknown> | undefined,
): string | undefined {
  for (const key of ["updated_at", "created_at"]) {
    const value = comment?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

export function localReviewOutputHasPayload(
  status: "completed" | "failed",
  resultCount: number,
): boolean {
  return status === "completed" || resultCount > 0;
}

export function withRunnerPreflightProvenance(markdown: string): string {
  let promoted = replaceFrontMatterValue(markdown, "local_checkout_access", "verified");
  promoted = replaceFrontMatterValue(
    promoted,
    "local_checkout_access_source",
    "runner_preflight_v1",
  );
  return promoted;
}

export function localExactBootstrapReviewCommentBody(
  markdown: string,
  item: Pick<Item, "repo" | "number"> & Partial<Pick<Item, "kind">>,
  renderReviewCommentFromReport: CreateReviewCommandWorkflowDependencies["renderReviewCommentFromReport"],
): string {
  if (
    frontMatterField(markdown, "local_history").status !== "absent" ||
    (item.kind && frontMatterValue(markdown, "type") !== item.kind) ||
    frontMatterValue(markdown, "review_status") !== "complete" ||
    frontMatterValue(markdown, "repository")?.toLowerCase() !== item.repo.toLowerCase() ||
    frontMatterValue(markdown, "number") !== String(item.number)
  ) {
    return "";
  }
  return renderReviewCommentFromReport(markdown, "none", { destination: "local-history" });
}

export function readLocalExactReviewHistory(
  historyPath: string,
  reportPath: string,
  item: Pick<Item, "repo" | "number" | "kind">,
  render: CreateReviewCommandWorkflowDependencies["renderReviewCommentFromReport"],
): string {
  const history = existsSync(historyPath) ? readFileSync(historyPath, "utf8") : "";
  if (history.trim() || !existsSync(reportPath)) return history;
  return localExactBootstrapReviewCommentBody(readFileSync(reportPath, "utf8"), item, render);
}

export function restoreVerifiedMaintainerAuthorAssociation(
  item: Pick<Item, "author" | "authorAssociation">,
  repositoryPermission: (author: string) => string | null,
): boolean {
  if (!item.author.trim() || isMaintainerAuthorAssociation(item.authorAssociation)) {
    return false;
  }
  let permission: string | null;
  try {
    permission = repositoryPermission(item.author);
  } catch {
    return false;
  }
  if (!isMaintainerRepositoryPermission(permission)) return false;
  item.authorAssociation = verifiedMaintainerAuthorAssociation({
    authorAssociation: item.authorAssociation,
    repositoryPermission: permission,
  });
  return true;
}

export function createReviewCommandWorkflow(dependencies: CreateReviewCommandWorkflowDependencies) {
  const {
    actionLedgerFailureDisposition,
    actionLedgerItemKey,
    authorIssueCountInBulkFilerWindow,
    bulkFilerPolicyInvalidatesCachedReview,
    bulkFilerRepositoryPermission,
    codexReviewFailureRetryable,
    collectItemContext,
    commentId,
    completePullChecksContext,
    deleteOwnedDedicatedReviewStartLease,
    detectBulkFiler,
    displayDurationMs,
    displayPath,
    enforceExpectedIssueSourceRevision,
    ensureDir,
    exactLocalReviewNoCandidateError,
    extractClawSweeperReviewCommentBody,
    existingReview,
    extractLatestClawSweeperReview,
    fetchIssueReviewComments,
    fetchReviewStructuralRecord,
    finishReviewActionLedger,
    finishReviewActionLedgerItem,
    freshDedicatedReviewStartLeases,
    isBulkFilerExemptAuthorAssociation,
    isBulkFilerExemptRepositoryPermission,
    issueReviewCommentState,
    isSuppliedReviewStartLease,
    itemContentDigest,
    itemSnapshotHash,
    liveClawSweeperReviewDigest,
    localExactReviewHistoryPath,
    makeTreeReadOnly,
    materializePullRequestReviewTree,
    markdownFor,
    postReviewStartStatusComment,
    previousClawSweeperReviewDigestFromReport,
    pullHeadShaFromContext,
    pullRequestHeadSha,
    recordReviewLogPublication,
    recordReviewActionLedgerUsage,
    removePullRequestReviewTree,
    renderReviewCommentFromReport,
    reportFileName,
    restoreTreeModes,
    reviewActionForDecision,
    reviewLeaseStillMatchesContext,
    reviewMutationRunner,
    reviewStructuralPullStateFromContext,
    runReviewCheckoutInspection,
    selectCandidates,
    startReviewActionLedger,
    startReviewActionLedgerItem,
    updateBulkFilerDetectedFrontMatter,
    updateReviewStructuralFrontMatter,
  } = dependencies;

  async function reviewCommand(args: Args): Promise<void> {
    if (boolArg(args.help) && boolArg(args.preflight)) {
      console.log(
        "review --local-range --result-format json --preflight [--base <ref>] [--target-dir <path>] [--output-retention summary]",
      );
      console.log(
        "Export an advisory PR-body block from the native review. No GitHub writes. Requires a clean committed range.",
      );
      return;
    }
    if (boolArg(args.local_range)) {
      await localReviewCommand(args);
      return;
    }
    const publicationPolicy = process.env.EXACT_REVIEW_DECISION
      ? decisionPublicationPolicy(JSON.parse(process.env.EXACT_REVIEW_DECISION))
      : undefined;
    const publicationReport = (markdown: string): string =>
      publicationPolicy
        ? replaceFrontMatterValue(
            reportWithoutHydrationCache(markdown),
            "publication_policy",
            publicationPolicy,
          )
        : reportWithoutHydrationCache(markdown);
    // One cache per review run: items often share introducing commits. The provenance
    // deadline bounds each lookup, including retries.
    const resolveProvenancePull = createCommitPullResolver((repo, sha, deadlineAt) =>
      dependencies.ghJson(
        ["api", `repos/${repo}/commits/${sha}/pulls`, "-H", "Accept: application/vnd.github+json"],
        { deadlineAt },
      ),
    );
    const preparation = prepareReviewCommand(args, dependencies);
    const {
      prAdmissionInput,
      localOnly,
      itemNumber,
      itemNumbers,
      humanLocalReview,
      openclawDir,
      artifactDir,
      reviewWorkspace,
      reviewWorkspaceDir,
      itemsDir,
      batchSize,
      maxPages,
      model,
      reviewModels,
      reviewTreeOptions,
      openclawModel,
      sandboxMode,
      timeoutMs,
      expectedSourceRevision,
      allowClosed,
      coordinationHeldPath,
      shardIndex,
      shardCount,
      hotIntake,
      readonlyOpenclaw,
      skipStartComment,
      suppliedReviewLease,
      forcedLoginMethod,
      loadReviewGitInfo,
      reviewPolicy: basePolicy,
      explicitDispatch,
      maintainerRequest,
      additionalPrompt,
      outputSelection,
      outputBudget,
      retainedReviewOutput,
      localHistory,
      cleanupReviewOutput,
    } = preparation;
    const {
      results: localOutputResults,
      writeReport: writeOutputReport,
      assertBudget: assertCurrentOutputBudget,
    } = createReviewOutputWriter(preparation);
    let outputEmitted = false;
    let commandError: unknown;
    let finalizationError: unknown;
    let reviewCompleted = false;
    const emitLocalOutput = (status: "completed" | "failed"): void => {
      if (!localOnly || outputEmitted) return;
      if (!localReviewOutputHasPayload(status, localOutputResults.length)) return;
      emitReviewOutput(outputSelection, status, localOutputResults, undefined, localHistory);
      outputEmitted = true;
    };
    let { git } = preparation;
    const readonlyModeSnapshots: FileModeSnapshot[] = [];
    const acquiredReviewLeases: Array<{ itemNumber: number; lease: AcquiredReviewStartLease }> = [];
    const releaseOwnedReviewLease = (
      itemNumber: number,
      lease: AcquiredReviewStartLease,
    ): boolean =>
      // The exact-event workflow reserves a supplied lease in its write-token
      // step and owns cleanup outside this read-token review. Every lease this
      // command creates itself must still be deleted, even for a read-only checkout.
      isSuppliedReviewStartLease(suppliedReviewLease, lease) ||
      deleteOwnedDedicatedReviewStartLease(itemNumber, lease);
    const claimSuppliedReviewLease = (
      itemNumber: number,
      currentRevision: string,
    ):
      | { status: "claimed"; lease: AcquiredReviewStartLease }
      | { status: "stale" }
      | { status: "held"; retryAt: string } => {
      if (!suppliedReviewLease) return { status: "stale" };
      const freshLeases = freshDedicatedReviewStartLeases({
        comments: issueReviewCommentState(itemNumber).leaseComments,
        itemNumber,
        headSha: currentRevision,
        nowMs: Date.now(),
      });
      const winner = freshLeases[0];
      const supplied = freshLeases.find(
        (lease) =>
          commentId(lease.comment) === suppliedReviewLease.commentId &&
          lease.owner === suppliedReviewLease.owner,
      );
      if (!supplied || !winner) return { status: "stale" };
      if (
        commentId(winner.comment) !== suppliedReviewLease.commentId ||
        winner.owner !== suppliedReviewLease.owner
      ) {
        return { status: "held", retryAt: winner.expiresAt };
      }
      return {
        status: "claimed",
        lease: {
          owner: suppliedReviewLease.owner,
          commentId: suppliedReviewLease.commentId,
          headSha: currentRevision,
          comment: supplied.comment,
        },
      };
    };
    const structuralCacheCoordinationEnabled = !skipStartComment || suppliedReviewLease !== null;
    let reviewLedger: ReviewActionLedger | null = null;
    let activeReviewItem: Item | null = null;
    let completed = 0;
    let cacheHits = 0;
    try {
      let policy: (ReturnType<typeof readLocalReviewSettings> & { hash: string }) | undefined;
      function selectedPolicy(): NonNullable<typeof policy> {
        if (policy) return policy;
        const settings =
          localOnly && prAdmissionInput?.admission.admitted !== false
            ? (dependencies.readLocalReviewSettings ?? readLocalReviewSettings)(
                openclawDir,
                reviewWorkspaceDir,
                model,
                { preserveCodexAuth: localOnly },
              )
            : { fallbacks: [], model: null };
        return (policy = { ...settings, hash: localPolicyHash(basePolicy, settings) });
      }
      const reviewTreesDir = join(realpathSync(reviewWorkspaceDir), "review-trees");
      if (readonlyOpenclaw && !localOnly) makeTreeReadOnly(openclawDir, readonlyModeSnapshots);
      assertCurrentOutputBudget();
      const selectionOptions: Parameters<typeof selectCandidates>[0] = {
        batchSize,
        maxPages,
        shardIndex,
        shardCount,
        itemsDir,
        // Scans need the policy hash to select due items. Exact selection needs only
        // GitHub state, so a closed target can be reported without starting Codex.
        get reviewPolicy() {
          return selectedPolicy().hash;
        },
      };
      if (itemNumber) selectionOptions.itemNumber = itemNumber;
      if (itemNumbers) selectionOptions.itemNumbers = itemNumbers;
      if (allowClosed) selectionOptions.allowClosed = true;
      if (hotIntake) selectionOptions.hotIntake = true;
      if (humanLocalReview) {
        console.error("");
        console.error("Loading review item");
      }
      const { candidates, scannedPages } = prAdmissionInput
        ? { candidates: [prAdmissionInput.item], scannedPages: 0 }
        : selectCandidates(selectionOptions);
      const itemOutputBudget = configureReviewOutputItems(
        outputBudget,
        Math.max(1, candidates.length),
        reviewModels ? 2 : 1,
      );
      assertReviewOutputFilePeak(
        outputSelection.retention,
        Math.max(1, candidates.length),
        reviewModels ? 2 : 1,
      );
      const writeOutputMetadata = (path: string, content: string): void => {
        writeReviewOutput(outputBudget, path, content);
      };
      // An exact target can close after workflow admission. Leave its empty
      // selection to the workflow's live terminal check instead of failing
      // before that check can distinguish a close from a missing open report.
      const emptyExactSelection =
        candidates.length === 0 &&
        shardIndex === 0 &&
        (itemNumbers ? itemNumbers.length === 1 : itemNumber !== undefined);
      if (suppliedReviewLease && candidates.length !== 1 && !emptyExactSelection) {
        throw new UserFacingCommandError(
          "A supplied review lease requires exactly one selected item.",
        );
      }
      if (expectedSourceRevision && candidates.length !== 1 && !emptyExactSelection) {
        throw new UserFacingCommandError(
          `--expected-source-revision requires exactly one selected issue; selected ${candidates.length}.`,
        );
      }
      if (humanLocalReview) {
        if (candidates.length === 0) throw exactLocalReviewNoCandidateError(itemNumber, shardIndex);
        const item = candidates[0]!;
        console.error(`  item: ${item.kind === "pull_request" ? "PR" : "issue"} #${item.number}`);
        console.error(`  title: ${item.title}`);
        console.error("  state: open");
      } else {
        console.error(
          `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} selected=${candidates.length} scanned_pages=${scannedPages}`,
        );
      }
      const {
        fallbacks,
        model: localModel,
        localCodexEnv,
        hash: reviewPolicy,
      } = candidates.length
        ? selectedPolicy()
        : (policy ?? { fallbacks: [], model: null, localCodexEnv: undefined, hash: basePolicy });
      writeOutputMetadata(
        join(artifactDir, "selection.json"),
        JSON.stringify({ shardIndex, shardCount, scannedPages, candidates, reviewPolicy }, null, 2),
      );
      reviewLedger = startReviewActionLedger({
        candidates,
        reviewPolicy,
        shardIndex,
        shardCount,
        batchSize,
      });
      let coordinationHeldRetryAt: string | null = null;
      let codexFailures = 0;
      let leaseAcquisitionFailures = 0;
      let contentCacheHits = 0;
      let structuralCacheChecks = 0;
      let structuralCacheHits = 0;
      let structuralCacheProbeFailures = 0;
      let structuralCacheProbeMs = 0;
      let structuralCacheRevalidations = 0;
      let structuralCacheRevalidationFailures = 0;
      let structuralCacheRevalidationMs = 0;
      let hydrationRuns = 0;
      const bulkFilerCountCache: BulkFilerCountCache = new Map();
      const bulkFilerRepositoryPermissionCache: BulkFilerRepositoryPermissionCache = new Map();
      const bulkFilerWindowNow = Date.now();
      const structuralCacheReasons = new Map<string, number>();
      const structuralCacheRevalidationReasons = new Map<string, number>();
      const codexFailureReports: Array<{ path: string | null; kind: CodexFailureLogKind }> = [];
      const leaseAcquisitionFailureDetails: string[] = [];
      const reviewTreeCleanupFailures: string[] = [];
      // oxfmt-ignore
      for (const item of candidates) {
        const itemReadonlyModeSnapshots: ReturnType<typeof makeTreeReadOnly> = [];
        let reviewOpenclawDir = openclawDir;
        let pullRequestReviewTreeDir: string | null = null;
        let pullRequestReviewTreeSha: string | null = null;
        let issueWorkspace: ReturnType<typeof createTransientReviewOutput> | undefined;
        const policySelection = reviewPolicySelection(fallbacks);
        let issueScope = "";
        let issueDir = "";
        const sandboxedOpenClaw = agentRunner() === "openclaw" && (
          (!localOnly && Boolean(reviewModels)) ||
          (reviewModels ?? [openclawModel ?? process.env.CLAWSWEEPER_OPENCLAW_MODEL ?? ""])
            .some((model) => model.trim().startsWith("github-copilot/"))
        );
        const issueOrPreparedTree = (context?: ItemContext): string => {
          if (item.kind !== "issue" || (!localOnly && !sandboxedOpenClaw)) return reviewOpenclawDir;
          const hints = issueReviewPaths(item.title, asRecord(context?.issue).body);
          const scope = JSON.stringify(hints);
          if (issueWorkspace && scope === issueScope) return issueDir;
          if (issueWorkspace) {
            restoreTreeModes(itemReadonlyModeSnapshots);
            itemReadonlyModeSnapshots.length = 0;
            issueWorkspace.cleanup();
          }
          issueWorkspace = createTransientReviewOutput("clawsweeper-issue-", reviewWorkspace);
          issueDir = materializeLocalReviewTree(openclawDir, git.mainSha, issueWorkspace, {
            ...reviewTreeOptions, ...policySelection, evidencePaths: hints, setupPaths: openClawCodexSetupPaths(item.repo), resolveBlobSizes: dependencies.resolveReviewBlobSizes,
          });
          if (readonlyOpenclaw) makeTreeReadOnly(issueDir, itemReadonlyModeSnapshots);
          issueScope = scope;
          return issueDir;
        };
        let diagnosticPrompt = "";
        let diagnosticSourceSha = process.env.EXACT_REVIEW_SOURCE_HEAD_SHA;
        const codexWorkDir = join(artifactDir, "codex");
        const proofScratchDir = join(codexWorkDir, "proof-scratch", String(item.number));
        const pruneItemOutput = (reportPath: string): void =>
          pruneReviewOutputItem({
            artifactDir,
            codexWorkDir,
            proofScratchDir,
            reportPath,
            itemNumber: item.number,
            retention: outputSelection.retention,
          });
        const recordFailureDiagnostics = (error: unknown, classification = "codex_execution") => {
          if (!process.env.EXACT_REVIEW_ITEM_KEY) return;
          try {
            produceReviewOutput(outputBudget, {
              paths: [join(artifactDir, "failure-diagnostics")],
              maxBytes: EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_BYTES,
              maxFiles: EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_FILES,
              metadata: true,
            }, () => writeExactReviewFailureDiagnostics({
              artifactDir,
              error,
              prompt: diagnosticPrompt,
              model,
              classification,
              repo: item.repo,
              itemKind: item.kind,
              itemNumber: item.number,
              sourceSha: error instanceof ReviewSourcePreparationError || error instanceof AgentInputScanError
                ? error.reviewedHeadSha ?? diagnosticSourceSha
                : diagnosticSourceSha,
              retryable: codexReviewFailureRetryable(error),
              workflowExit: agentInputScanFailureExitCode(error) ?? 1,
            }));
          } catch {
            console.error("[review] exact-review failure diagnostics could not be written.");
          }
        };
        let cachePreflightState: "not_run" | "passed" | "failed" = "not_run";
        let structuralScanIdentity: { baseSha: string; headSha: string } | null = null;
        let preparedBase: string | undefined;
        let preparedHistory: ReturnType<typeof pullRequestHistoryCoverage> | undefined;
        const preparePullRequestReviewTree = (headSha: string, context?: ItemContext): boolean => {
          const base = asRecord(asRecord(context?.pullRequest).base).sha ?? (structuralScanIdentity?.headSha === headSha ? structuralScanIdentity.baseSha : undefined);
          const baseSha = localOnly && typeof base === "string" && base ? base : undefined;
          if (item.kind !== "pull_request") return true;
          diagnosticSourceSha = headSha;
          if (pullRequestReviewTreeDir && pullRequestReviewTreeSha === headSha && preparedBase === baseSha) return true;
          if (pullRequestReviewTreeDir && (!localOnly || pullRequestReviewTreeSha !== null)) {
            restoreTreeModes(itemReadonlyModeSnapshots);
            itemReadonlyModeSnapshots.length = 0;
            if (
              !removePullRequestReviewTree({
                targetDir: openclawDir,
                worktreeDir: pullRequestReviewTreeDir, localOnly,
              })
            ) {
              return false;
            }
          }
          ensureDir(reviewTreesDir);
          pullRequestReviewTreeDir = join(reviewTreesDir, String(item.number));
          pullRequestReviewTreeSha = null;
          reviewOpenclawDir = openclawDir;
          preparedHistory = undefined;
          if (
            !materializePullRequestReviewTree({
              targetDir: openclawDir,
              worktreeDir: pullRequestReviewTreeDir,
              itemNumber: item.number,
              ...(context && !localOnly && sandboxedOpenClaw
                ? {
                    beforeMaterialize: () => {
                      preparedHistory = pullRequestHistoryCoverage({
                        targetDir: openclawDir,
                        context,
                        mainSha: git.mainSha,
                      });
                    },
                  }
                : {}),
              ...reviewTreeOptions, headSha, localOnly, ...(localOnly ? { ...policySelection, setupPaths: openClawCodexSetupPaths(item.repo) } : {}), ...(baseSha ? { baseSha } : {}),
            })
          ) {
            return false;
          }
          reviewOpenclawDir = pullRequestReviewTreeDir;
          pullRequestReviewTreeSha = headSha;
          preparedBase = baseSha;
          if (readonlyOpenclaw) {
            makeTreeReadOnly(reviewOpenclawDir, itemReadonlyModeSnapshots);
          }
          return true;
        };
        const cachePreflightPasses = (headSha: string | null, context?: ItemContext): boolean => {
          if (cachePreflightState !== "not_run") return cachePreflightState === "passed";
          if (item.kind === "pull_request" && (!headSha || !preparePullRequestReviewTree(headSha, context))) {
            cachePreflightState = "failed";
          } else {
            const base = asRecord(asRecord(context?.pullRequest).base);
            const identity = structuralScanIdentity?.headSha === headSha ? structuralScanIdentity : null;
            const baseSha = context ? base.sha : identity?.baseSha ?? "";
            const gitMetadata = { oids: [] };
            const inspection = runReviewCheckoutInspection({
              // Structural reuse has no model payload. Hydrated reuse scans the
              // current context too, including source comments.
              initialPrompt: serializeReviewContext(
                context ?? item,
                item.kind === "pull_request"
                  ? [
                      ...(context?.pullFiles ?? []),
                      ...(context?.pullFilesRaw ?? []),
                    ]
                  : [],
                gitMetadata,
              ),
              scanSource: item.kind === "pull_request"
                ? { kind: "committed", sourceCheckout: openclawDir, baseSha: typeof baseSha === "string" ? baseSha : "", headSha: headSha ?? "", gitMetadata }
                : { kind: "prompt", sourceCheckout: openclawDir },
              itemNumber: item.number,
              openclawDir: issueOrPreparedTree(context),
              preserveCodexAuth: localOnly,
              localReview: localOnly,
              localCodexEnv,
              timeoutMs: timeoutMs === 0 ? DEFAULT_REVIEW_CODEX_TIMEOUT_MS : timeoutMs,
            });
            cachePreflightState =
              !inspection.error && inspection.status === 0 ? "passed" : "failed";
          }
          console.error(
            `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} cache-checkout-preflight=${cachePreflightState} #${item.number}`,
          );
          return cachePreflightState === "passed";
        };
        activeReviewItem = item;
        let reviewItemFailed = false;
        let itemRecoveryRequired = false;
        const previousReviewMutationRunner = dependencies.activeReviewMutationRunner;
        try {
        startReviewActionLedgerItem(reviewLedger, item);
        dependencies.activeReviewMutationRunner = reviewMutationRunner(reviewLedger, item);
        const pullObservedAt = prAdmissionInput ? prAdmissionInput.observedAt : new Date().toISOString();
        const pullRequestPayload = item.kind === "pull_request"
          ? prAdmissionInput?.pull ?? asRecord(dependencies.ghJson(["api", `repos/${item.repo}/pulls/${item.number}`]))
          : undefined;
        // Recompute display from this observed raw pull on fresh and cached reports;
        // the annotation stays outside model context and review/cache decisions.
        const historyDisabled = localOnly && localHistoryDisabled(args);
        const hostReport = (markdown: string): string => (localOnly ? withLocalPreflightSource : withHostedPreflightSource)(
          publicationReport(historyDisabled && outputSelection.retention !== "none"
            ? replaceFrontMatterValue(markdown, "local_history", "disabled")
            : markdown),
          item.kind === "pull_request"
            ? { repo: item.repo, number: item.number, pull: pullRequestPayload,
                targetDir: openclawDir }
            : undefined,
        );
        if (pullRequestPayload) {
          const admission = oversizedPullRequestAdmission(pullRequestPayload);
          if (!admission.admitted) {
            item.labels = labelNames(pullRequestPayload.labels);
            item.updatedAt = nonBlankStringOrUndefined(pullRequestPayload.updated_at) ?? item.updatedAt;
            const context = oversizedPullRequestContext(pullRequestPayload);
            const decision = oversizedPullRequestDecision(admission.decision, oversizedPrSourceSnapshot(pullRequestPayload, pullObservedAt));
            const runtime = { model: "none", reasoningEffort: "none", contextElapsedMs: 0, codexElapsedMs: 0 };
            const action = reviewActionForDecision({ item, decision, git, runtime });
            const reportPath = join(artifactDir, reportFileName(item.repo, item.number));
            writeOutputReport(item, reportPath, hostReport(markdownFor({
              item, context, decision, git, action, reviewMode: "propose",
              snapshotHash: itemSnapshotHash(item, context), contentDigest: itemContentDigest(item, context),
              reviewPolicy, runtime,
              // The workflow owns reservation and fenced publication. Carry its
              // tuple to the shared durable-comment writer without hydrating here.
              ...(suppliedReviewLease ? {
                reviewLeaseOwner: suppliedReviewLease.owner,
                reviewLeaseCommentId: suppliedReviewLease.commentId,
              } : {}),
            })));
            finishReviewActionLedgerItem({ ledger: reviewLedger, item,
              status: ACTION_EVENT_STATUSES.completed, reasonCode: ACTION_EVENT_REASON_CODES.completed,
              retryable: false, cached: false, startedAtMs: reviewLedger.startedAtMs,
              sourceRevision: admission.decision.head, reportPath, findingCount: 0,
              completionReason: "oversized_pull_request",
            });
            activeReviewItem = null;
            assertCurrentOutputBudget();
            pruneItemOutput(reportPath);
            completed += 1;
            console.error(`[review] oversized_pull_request #${item.number} total=${admission.decision.additions + admission.decision.deletions} hydration=0 scanner=0 codex=0 report=${reportPath}`);
            continue;
          }
        }
        const restoredMaintainerAssociation =
          !localOnly &&
          restoreVerifiedMaintainerAuthorAssociation(item, (author) =>
            bulkFilerRepositoryPermission(author, bulkFilerRepositoryPermissionCache),
          );
        const itemCodexProfile = localOnly ? LOCAL_CODEX_PROFILE : hostedCodexProfile();
        const bulkFilerDetection =
          !localOnly && item.kind === "issue"
            ? detectBulkFiler({
                item,
                cache: bulkFilerCountCache,
                now: bulkFilerWindowNow,
                searchCount: ({ author, windowStart, windowEnd }) =>
                  authorIssueCountInBulkFilerWindow(author, windowStart, windowEnd),
                onSearchError: (error) => {
                  console.error(
                    `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} bulk-filer-search=failed #${item.number}: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                  );
                },
              })
            : { context: null, labelPending: false, labelApplied: false };
        if (humanLocalReview) {
          console.error("");
          console.error("Collecting GitHub context");
        } else {
          console.error(
            `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start #${item.number} (${completed + 1}/${candidates.length})`,
          );
        }
        const existingPriorReview = existingReview(item, itemsDir);
        const lastFullReviewBulkFilerState = frontMatterValue(
          existingPriorReview?.markdown ?? "",
          "last_full_review_bulk_filer_detected",
        );
        const lastFullReviewBulkFilerStateMayNeedRecheck =
          existingPriorReview !== null && !/^false$/i.test(lastFullReviewBulkFilerState ?? "");
        const needsBulkFilerPermissionLookup =
          !localOnly &&
          item.kind === "issue" &&
          !isBulkFilerExemptAuthorAssociation(item.authorAssociation) &&
          (bulkFilerDetection.context?.detected || lastFullReviewBulkFilerStateMayNeedRecheck);
        const bulkFilerExemptionApplied =
          item.kind === "issue" &&
          (isBulkFilerExemptAuthorAssociation(item.authorAssociation) ||
            (needsBulkFilerPermissionLookup &&
              isBulkFilerExemptRepositoryPermission(
                bulkFilerRepositoryPermission(item.author, bulkFilerRepositoryPermissionCache),
              )));
        if (bulkFilerDetection.context?.detected && bulkFilerExemptionApplied) {
          bulkFilerDetection.context = null;
          bulkFilerDetection.labelPending = false;
          bulkFilerDetection.labelApplied = false;
        }
        let priorReview =
          item.kind === "pull_request" &&
          existingPriorReview &&
          !isReviewedPrActivityCursor(
            frontMatterValue(existingPriorReview.markdown, "review_activity_cursor"),
          )
            ? null
            : existingPriorReview;
        if (
          (restoredMaintainerAssociation &&
            priorReview !== null &&
            !isMaintainerAuthorAssociation(
              frontMatterValue(priorReview.markdown, "author_association"),
            )) ||
          bulkFilerPolicyInvalidatesCachedReview(
            priorReview?.markdown ?? null,
            bulkFilerExemptionApplied,
            bulkFilerDetection.belowThreshold === true,
          )
        ) {
          // Ownership and bulk-filer policy changes require a fresh decision;
          // carrying stale front matter would preserve the wrong safeguards.
          priorReview = null;
        }
        // Policy changes require fresh review bytes, not restamped cached provenance.
        // Keep the prior report and history available to the normal review path.
        const cacheEligibleReview =
          priorReview &&
          !reportReviewDecision(priorReview.markdown).independentReviews &&
          reportMatchesPublicationPolicy(priorReview.markdown, publicationPolicy)
            ? priorReview
            : null;
        const expectedPreviousReviewDigest = priorReview
          ? previousClawSweeperReviewDigestFromReport(priorReview.markdown)
          : null;
        let acquiredReviewLease: AcquiredReviewStartLease | null = null;
        const acquireReviewStartLease = (headSha: () => string): AcquiredReviewStartLease | null => {
          try {
            const startComment = postReviewStartStatusComment({
              item,
              headSha: headSha(),
              reviewTimeoutMs: timeoutMs,
              position: completed + 1,
              total: candidates.length,
              shardIndex,
              shardCount,
            });
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=${startComment.status} #${item.number}`,
            );
            if (startComment.status === "held") {
              coordinationHeldRetryAt = startComment.retryAt;
              return null;
            }
            acquiredReviewLeases.push({ itemNumber: item.number, lease: startComment.lease });
            return startComment.lease;
          } catch (error) {
            leaseAcquisitionFailures += 1;
            leaseAcquisitionFailureDetails.push(
              `#${item.number}: ${error instanceof Error ? error.message : String(error)}`,
            );
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=failed #${item.number}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            );
            return null;
          }
        };
        let structuralRecord: ReviewStructuralRecord | null = null;
        let preHydrationStructuralRecord: ReviewStructuralRecord | null = null;
        let hydratedStructuralAnchor: ReviewStructuralRecord | null = null;
        {
          structuralCacheChecks += 1;
          const structuralProbeDecision = reviewStructuralCacheProbeDecision({
            review: cacheEligibleReview,
            reviewPolicy,
            reviewModel: PUBLIC_CODEX_MODEL,
            explicitDispatch,
            maintainerRequest,
            coordinationEnabled: structuralCacheCoordinationEnabled,
          });
          if (!structuralProbeDecision.hit) {
            structuralCacheReasons.set(
              structuralProbeDecision.reason,
              (structuralCacheReasons.get(structuralProbeDecision.reason) ?? 0) + 1,
            );
          } else {
            const structuralProbeStartedAt = Date.now();
            try {
              git = loadReviewGitInfo();
              structuralRecord = await fetchReviewStructuralRecord({
                item,
                git,
                reviewPolicy,
                reviewModel: PUBLIC_CODEX_MODEL,
              });
              if (!reviewStructuralRecordAtLeastAsFresh(structuralRecord, item.updatedAt)) {
                structuralRecord = null;
              }
            } catch (error) {
              structuralCacheProbeFailures += 1;
              console.error(
                `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=probe-failed #${item.number}: ${
                error instanceof Error ? error.message : String(error)
              }`,
              );
            } finally {
              structuralCacheProbeMs += Date.now() - structuralProbeStartedAt;
            }
            preHydrationStructuralRecord = structuralRecord;
            if (structuralRecord) item.updatedAt = structuralRecord.activityUpdatedAt;
            const leaseRevision =
              item.kind === "pull_request"
                ? structuralRecord?.pullHeadSha
                : priorReview?.itemSourceRevision;
            const structuralDecisionInput = {
              review: priorReview,
              priorRecord: priorReview?.structuralRecord ?? null,
              currentRecord: structuralRecord,
              reviewPolicy,
              reviewModel: PUBLIC_CODEX_MODEL,
              explicitDispatch,
              maintainerRequest,
              coordinationEnabled: structuralCacheCoordinationEnabled,
            };
            let suppliedLeaseClaim: ReturnType<typeof claimSuppliedReviewLease> | null = null;
            let ownedReservationUpdatedAt: string | undefined;
            let structuralDecision = reviewStructuralCacheDecision(structuralDecisionInput);
            if (
              structuralDecision.reason === "activity_changed" &&
              suppliedReviewLease &&
              leaseRevision
            ) {
              suppliedLeaseClaim = claimSuppliedReviewLease(item.number, leaseRevision);
              if (suppliedLeaseClaim.status === "claimed") {
                ownedReservationUpdatedAt = reviewStartLeaseCommentUpdatedAt(
                  suppliedLeaseClaim.lease.comment,
                );
                if (ownedReservationUpdatedAt) {
                  structuralDecision = reviewStructuralCacheDecision({
                    ...structuralDecisionInput,
                    ownedReservationUpdatedAt,
                  });
                }
              }
            }
            structuralCacheReasons.set(
              structuralDecision.reason,
              (structuralCacheReasons.get(structuralDecision.reason) ?? 0) + 1,
            );
            if (structuralDecision.hit) {
              const initialStructuralRecord = structuralRecord;
              try {
                if (suppliedReviewLease) {
                  const claim =
                    suppliedLeaseClaim ??
                    (leaseRevision
                      ? claimSuppliedReviewLease(item.number, leaseRevision)
                      : ({ status: "stale" } as const));
                  console.error(
                    `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache-start-comment=${claim.status === "claimed" ? "reserved" : claim.status === "held" ? "held" : "stale-reservation"} #${item.number}`,
                  );
                  if (claim.status === "held") {
                    coordinationHeldRetryAt = claim.retryAt;
                    continue;
                  }
                  if (claim.status === "stale") {
                    coordinationHeldRetryAt = new Date(Date.now() + 60_000).toISOString();
                    leaseAcquisitionFailures += 1;
                    leaseAcquisitionFailureDetails.push(
                      `#${item.number}: reserved review lease is no longer fresh for the cached revision`,
                    );
                    continue;
                  }
                  acquiredReviewLease = claim.lease;
                  ownedReservationUpdatedAt ??= reviewStartLeaseCommentUpdatedAt(
                    claim.lease.comment,
                  );
                  acquiredReviewLeases.push({ itemNumber: item.number, lease: claim.lease });
                } else {
                  const startComment = postReviewStartStatusComment({
                    item,
                    headSha: leaseRevision ?? "",
                    reviewTimeoutMs: timeoutMs,
                    position: completed + 1,
                    total: candidates.length,
                    shardIndex,
                    shardCount,
                  });
                  console.error(
                    `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache-start-comment=${startComment.status} #${item.number}`,
                  );
                  if (startComment.status === "held") {
                    coordinationHeldRetryAt = startComment.retryAt;
                    continue;
                  }
                  acquiredReviewLease = startComment.lease;
                  acquiredReviewLeases.push({ itemNumber: item.number, lease: acquiredReviewLease });
                }
              } catch (error) {
                leaseAcquisitionFailures += 1;
                leaseAcquisitionFailureDetails.push(
                  `#${item.number}: ${error instanceof Error ? error.message : String(error)}`,
                );
                console.error(
                  `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache-start-comment=failed #${item.number}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                );
                continue;
              }
              structuralCacheRevalidations += 1;
              const structuralRevalidationStartedAt = Date.now();
              let revalidatedStructuralRecord: ReviewStructuralRecord | null = null;
              let revalidatedPreviousReviewDigest: string | null = null;
              try {
                git = loadReviewGitInfo();
                revalidatedStructuralRecord = await fetchReviewStructuralRecord({
                  onPullIdentity: (identity) => { structuralScanIdentity = identity; },
                  item,
                  git,
                  reviewPolicy,
                  reviewModel: PUBLIC_CODEX_MODEL,
                });
                if (
                  !reviewStructuralRecordAtLeastAsFresh(revalidatedStructuralRecord, item.updatedAt)
                ) {
                  revalidatedStructuralRecord = null;
                }
                revalidatedPreviousReviewDigest = liveClawSweeperReviewDigest(item.number);
              } catch (error) {
                structuralCacheRevalidationFailures += 1;
                console.error(
                  `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=revalidation-probe-failed #${item.number}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                );
              } finally {
                structuralCacheRevalidationMs += Date.now() - structuralRevalidationStartedAt;
              }
              const revalidationDecision = reviewStructuralCacheDecision({
                // A lease posted by this command owns activity through now. A
                // supplied reservation owns activity only through its recorded timestamp.
                review: priorReview && !suppliedReviewLease
                  ? {
                      ...priorReview,
                      reviewCommentSyncedAt: new Date().toISOString(),
                    }
                  : priorReview,
                priorRecord: initialStructuralRecord,
                currentRecord: revalidatedStructuralRecord,
                reviewPolicy,
                reviewModel: PUBLIC_CODEX_MODEL,
                explicitDispatch,
                maintainerRequest,
                coordinationEnabled: true,
                ...(ownedReservationUpdatedAt ? { ownedReservationUpdatedAt } : {}),
              });
              const previousReviewIdentityMatches =
                expectedPreviousReviewDigest !== null &&
                revalidatedPreviousReviewDigest !== null &&
                expectedPreviousReviewDigest === revalidatedPreviousReviewDigest;
              const revalidationReason = previousReviewIdentityMatches
                ? revalidationDecision.reason
                : "previous_review_changed";
              structuralCacheRevalidationReasons.set(
                revalidationReason,
                (structuralCacheRevalidationReasons.get(revalidationReason) ?? 0) + 1,
              );
              if (!revalidationDecision.hit || !previousReviewIdentityMatches) {
                const leaseToRelease = acquiredReviewLease!;
                if (!releaseOwnedReviewLease(item.number, leaseToRelease)) {
                  leaseAcquisitionFailures += 1;
                  leaseAcquisitionFailureDetails.push(
                    `#${item.number}: could not release structural cache lease after ${revalidationReason}`,
                  );
                  continue;
                }
                const acquiredIndex = acquiredReviewLeases.findIndex(
                  (entry) =>
                    entry.itemNumber === item.number &&
                    entry.lease.commentId === leaseToRelease.commentId &&
                    entry.lease.owner === leaseToRelease.owner,
                );
                if (acquiredIndex >= 0) acquiredReviewLeases.splice(acquiredIndex, 1);
                acquiredReviewLease = null;
                structuralRecord = revalidatedStructuralRecord;
                preHydrationStructuralRecord = revalidatedStructuralRecord;
                if (structuralRecord) item.updatedAt = structuralRecord.activityUpdatedAt;
                console.error(
                  `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=revalidation-miss reason=${revalidationReason} hydrate #${item.number}`,
                );
              } else {
                const confirmedStructuralRecord = revalidatedStructuralRecord!;
                structuralRecord = confirmedStructuralRecord;
                item.updatedAt = confirmedStructuralRecord.activityUpdatedAt;
                if (
                  !cachePreflightPasses(
                    item.kind === "pull_request" ? confirmedStructuralRecord.pullHeadSha : null,
                  )
                ) {
                  console.error(
                    `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=checkout-preflight-miss hydrate #${item.number}`,
                  );
                } else {
                const reportPath = join(artifactDir, reportFileName(item.repo, item.number));
                let carried = priorReview!.markdown;
                carried = replaceFrontMatterValue(carried, "reviewed_at", new Date().toISOString());
                carried = replaceFrontMatterValue(carried, "item_updated_at", item.updatedAt);
                carried = replaceFrontMatterValue(
                  carried,
                  "review_lease_owner",
                  acquiredReviewLease.owner,
                );
                carried = replaceFrontMatterValue(
                  carried,
                  "review_lease_comment_id",
                  String(acquiredReviewLease.commentId),
                );
                carried = replaceFrontMatterValue(carried, "review_cache_hit", "true");
                carried = updateBulkFilerDetectedFrontMatter(carried, bulkFilerDetection);
                carried = updateReviewStructuralFrontMatter(carried, structuralRecord, true);
                carried = withRunnerPreflightProvenance(carried);
                writeOutputReport(item, reportPath, hostReport(carried));
                finishReviewActionLedgerItem({
                  ledger: reviewLedger,
                  item,
                  status: ACTION_EVENT_STATUSES.cached,
                  reasonCode: ACTION_EVENT_REASON_CODES.contentUnchanged,
                  retryable: false,
                  cached: true,
                  startedAtMs: reviewLedger.startedAtMs,
                  ...((
                    item.kind === "pull_request"
                      ? confirmedStructuralRecord.pullHeadSha
                      : priorReview?.itemSourceRevision
                  )
                    ? {
                        sourceRevision: (item.kind === "pull_request"
                          ? confirmedStructuralRecord.pullHeadSha
                          : priorReview?.itemSourceRevision)!,
                      }
                    : {}),
                  reportPath,
                  findingCount: reportReviewDecision(carried).reviewFindings.length,
                  completionReason: "structural_cache",
                });
                completed += 1;
                cacheHits += 1;
                structuralCacheHits += 1;
                if (humanLocalReview) {
                  console.error("");
                  console.error("Structural review cache hit; GitHub context unchanged");
                  if (outputSelection.retention !== "none") {
                    console.error(`  report: ${displayPath(reportPath)}`);
                  }
                } else {
                  console.error(
                    `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} cache-hit structural-unchanged skip-hydration-model #${item.number} (${completed}/${candidates.length})`,
                  );
                }
                assertCurrentOutputBudget();
                pruneItemOutput(reportPath);
                continue;
                }
              }
            }
          }
        }
        if (!skipStartComment && !acquiredReviewLease && item.kind === "pull_request") {
          acquiredReviewLease = acquireReviewStartLease(
            () => structuralRecord?.pullHeadSha ?? nonBlankStringOrUndefined(asRecord(pullRequestPayload?.head).sha) ?? pullRequestHeadSha(item.number),
          );
          if (!acquiredReviewLease) continue;
        }
        const contextStartedAt = Date.now();
        hydrationRuns += 1;
        const context = await collectItemContext(item, {
              pullRequestPayload,
              fullTimelineForRelations: true,
              reviewCacheDigest: true,
              reviewCacheGitDir: openclawDir,
            });
        diagnosticSourceSha = item.kind === "pull_request"
          ? pullHeadShaFromContext(context) ?? undefined
          : context.sourceRevision ?? diagnosticSourceSha;
        if (item.kind === "pull_request") {
          const headSha = pullHeadShaFromContext(context);
          if (!headSha || !preparePullRequestReviewTree(headSha, context)) {
            throw new ReviewSourcePreparationError(
              "review_checkout_unavailable",
              "Could not prepare the pinned review checkout.",
            );
          }
        }
        const itemLocalReviewHistoryPath = localOnly && !historyDisabled && outputSelection.retention === "debug"
          ? localExactReviewHistoryPath(artifactDir, item.repo, item.number)
          : null;
        const history = localHistory?.load({
          item,
          context,
          extract: extractClawSweeperReviewCommentBody,
          debugBody: itemLocalReviewHistoryPath ? () => readLocalExactReviewHistory(
            itemLocalReviewHistoryPath, join(artifactDir, reportFileName(item.repo, item.number)), item, renderReviewCommentFromReport,
          ) : undefined,
        });
        if (bulkFilerDetection.context) context.bulkFiler = bulkFilerDetection.context;
        const contextElapsedMs = Date.now() - contextStartedAt;
        const contextItemUpdatedAt = nonBlankStringOrUndefined(asRecord(context.issue).updatedAt);
        if (contextItemUpdatedAt) item.updatedAt = contextItemUpdatedAt;
        if (suppliedReviewLease) {
          const currentRevision =
            item.kind === "pull_request"
              ? pullHeadShaFromContext(context)
              : context.sourceRevision ?? null;
          if (!currentRevision) {
            coordinationHeldRetryAt = new Date(Date.now() + 60_000).toISOString();
            leaseAcquisitionFailures += 1;
            leaseAcquisitionFailureDetails.push(
              `#${item.number}: current revision could not be resolved for the reserved review lease`,
            );
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=stale-reservation #${item.number}`,
            );
            continue;
          }
          const claim = claimSuppliedReviewLease(item.number, currentRevision);
          if (claim.status === "stale") {
            coordinationHeldRetryAt = new Date(Date.now() + 60_000).toISOString();
            leaseAcquisitionFailures += 1;
            leaseAcquisitionFailureDetails.push(
              `#${item.number}: reserved review lease is no longer fresh for the current revision`,
            );
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=stale-reservation #${item.number}`,
            );
            continue;
          }
          if (claim.status === "held") {
            coordinationHeldRetryAt = claim.retryAt;
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=held #${item.number}`,
            );
            continue;
          }
          acquiredReviewLease = claim.lease;
          acquiredReviewLeases.push({ itemNumber: item.number, lease: claim.lease });
        }
        if (contextItemUpdatedAt && preHydrationStructuralRecord) {
          structuralCacheRevalidations += 1;
          const structuralRevalidationStartedAt = Date.now();
          try {
            git = loadReviewGitInfo();
            const candidate = await fetchReviewStructuralRecord({
              item,
              git,
              reviewPolicy,
              reviewModel: PUBLIC_CODEX_MODEL,
            });
            if (
              reviewStructuralRecordsDescribeSameVerdictInput(
                preHydrationStructuralRecord,
                candidate,
              ) &&
              reviewStructuralRecordMatchesObservedUpdate(candidate, contextItemUpdatedAt) &&
              reviewStructuralRecordMatchesHydratedItem(
                candidate,
                context.structuralItemStateDigest,
              ) &&
              (item.kind !== "pull_request" ||
                reviewStructuralRecordMatchesHydratedPull(
                  candidate,
                  reviewStructuralPullStateFromContext(context),
                ))
            ) {
              hydratedStructuralAnchor = candidate;
            }
          } catch (error) {
            structuralCacheRevalidationFailures += 1;
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=hydrated-anchor-probe-failed #${item.number}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            );
          } finally {
            structuralCacheRevalidationMs += Date.now() - structuralRevalidationStartedAt;
          }
          const anchorReason = hydratedStructuralAnchor
            ? "hydrated_anchor_match"
            : "hydrated_anchor_miss";
          structuralCacheRevalidationReasons.set(
            anchorReason,
            (structuralCacheRevalidationReasons.get(anchorReason) ?? 0) + 1,
          );
        }
        const refreshStructuralRecordForVerdict = async (): Promise<ReviewStructuralRecord | null> => {
          if (!hydratedStructuralAnchor) return null;
          structuralCacheRevalidations += 1;
          const structuralRevalidationStartedAt = Date.now();
          let candidate: ReviewStructuralRecord | null = null;
          try {
            const refreshedGit = loadReviewGitInfo();
            candidate = await fetchReviewStructuralRecord({
              item,
              git: refreshedGit,
              reviewPolicy,
              reviewModel: PUBLIC_CODEX_MODEL,
            });
          } catch (error) {
            structuralCacheRevalidationFailures += 1;
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} structural-cache=verdict-probe-failed #${item.number}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            );
          } finally {
            structuralCacheRevalidationMs += Date.now() - structuralRevalidationStartedAt;
          }
          const matched = reviewStructuralRecordsDescribeSameVerdictInput(
            hydratedStructuralAnchor,
            candidate,
          );
          const reason = matched ? "verdict_input_match" : "verdict_input_changed";
          structuralCacheRevalidationReasons.set(
            reason,
            (structuralCacheRevalidationReasons.get(reason) ?? 0) + 1,
          );
          return matched ? candidate : null;
        };
        if (
          acquiredReviewLease &&
          !reviewLeaseStillMatchesContext(
            item.kind,
            pullHeadShaFromContext(context),
            acquiredReviewLease.headSha,
          )
        ) {
          leaseAcquisitionFailures += 1;
          leaseAcquisitionFailureDetails.push(
            `#${item.number}: PR head changed after acquiring review lease`,
          );
          console.error(
            `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=stale-head #${item.number}`,
          );
          continue;
        }
        if (expectedSourceRevision) {
          enforceExpectedIssueSourceRevision({
            expectedSourceRevision,
            itemKind: item.kind,
            repo: item.repo,
            number: item.number,
            sourceRevision: context.sourceRevision,
            artifactDir,
            writeOutput: writeOutputMetadata,
          });
        }
        if (skipStartComment) {
          if (!humanLocalReview) {
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start-comment=skipped #${item.number}`,
            );
          }
        } else if (item.kind !== "pull_request") {
          acquiredReviewLease = acquireReviewStartLease(() => context.sourceRevision ?? "");
          if (!acquiredReviewLease) continue;
        }
        if (item.kind === "issue" && acquiredReviewLease) {
          try {
            const revalidatedPreviousReview = extractLatestClawSweeperReview(
              fetchIssueReviewComments(item.number),
              item.number,
            );
            if (revalidatedPreviousReview) {
              context.previousClawSweeperReview = revalidatedPreviousReview;
            } else {
              delete context.previousClawSweeperReview;
            }
          } catch (error) {
            const leaseToRelease = acquiredReviewLease;
            leaseAcquisitionFailures += 1;
            leaseAcquisitionFailureDetails.push(
              `#${item.number}: could not refresh durable review after acquiring issue lease: ${
              error instanceof Error ? error.message : String(error)
            }`,
            );
            if (!releaseOwnedReviewLease(item.number, leaseToRelease)) {
              leaseAcquisitionFailureDetails.push(
                `#${item.number}: could not release issue review lease after durable review refresh failed`,
              );
              continue;
            }
            const acquiredIndex = acquiredReviewLeases.findIndex(
              (entry) =>
                entry.itemNumber === item.number &&
                entry.lease.commentId === leaseToRelease.commentId &&
                entry.lease.owner === leaseToRelease.owner,
            );
            if (acquiredIndex >= 0) acquiredReviewLeases.splice(acquiredIndex, 1);
            acquiredReviewLease = null;
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} durable-review=revalidation-failed defer #${item.number}: ${
              error instanceof Error ? error.message : String(error)
            }`,
            );
            continue;
          }
        }
        const contentDigest = itemContentDigest(item, context, git);
        const currentPreviousReviewDigest = previousClawSweeperReviewDigest(
          context.previousClawSweeperReview,
        );
        const previousReviewIdentityChanged =
          (!expectedPreviousReviewDigest ||
            !currentPreviousReviewDigest ||
            expectedPreviousReviewDigest !== currentPreviousReviewDigest);
        const contentCacheReview =
          explicitDispatch ||
          maintainerRequest ||
          previousReviewIdentityChanged ||
          !git.releaseStateComplete ||
          (item.kind === "pull_request" && !completePullChecksContext(context.pullChecks))
            ? null
            : cacheEligibleReview;
        // A carried report keeps the target SHA and digest of its last full review, so
        // target-only drift is measured against that review, not the latest carry.
        const reviewedTargetSha =
          item.kind === "issue" && contentCacheReview
            ? frontMatterValue(contentCacheReview.markdown, "main_sha")
            : undefined;
        const targetDriftContentDigest =
          reviewedTargetSha &&
          /^[0-9a-f]{40}$/.test(reviewedTargetSha) &&
          reviewedTargetSha !== git.mainSha
            ? itemContentDigest(item, context, { ...git, mainSha: reviewedTargetSha })
            : null;
        const contentCacheHit = reviewContentCacheHit({
            review: contentCacheReview,
            reviewPolicy,
            contentDigest,
            targetDriftContentDigest,
            now: Date.now(),
            explicitDispatch,
            maintainerRequest,
          });
        if (
          contentCacheHit &&
          cachePreflightPasses(
            item.kind === "pull_request" ? pullHeadShaFromContext(context) : null,
            context,
          )
        ) {
          // A target-drift carry was not reviewed against the current target. Keep the
          // prior structural anchor, which names the reviewed target, so the 14-day
          // structural stage cannot extend the one-day drift window.
          const targetDriftCarry = contentCacheReview!.contentDigest !== contentDigest;
          structuralRecord = targetDriftCarry ? null : await refreshStructuralRecordForVerdict();
          const reportPath = join(artifactDir, reportFileName(item.repo, item.number));
          let carried = priorReview!.markdown;
          carried = replaceFrontMatterValue(carried, "reviewed_at", new Date().toISOString());
          carried = replaceFrontMatterValue(carried, "item_updated_at", item.updatedAt);
          carried = replaceFrontMatterValue(
            carried,
            "review_lease_owner",
            acquiredReviewLease?.owner ?? "unknown",
          );
          carried = replaceFrontMatterValue(
            carried,
            "review_lease_comment_id",
            String(acquiredReviewLease?.commentId ?? "unknown"),
          );
          carried = replaceFrontMatterValue(
            carried,
            "item_snapshot_hash",
            itemSnapshotHash(item, context),
          );
          carried = replaceFrontMatterValue(carried, "review_cache_hit", "true");
          carried = updateBulkFilerDetectedFrontMatter(carried, bulkFilerDetection);
          carried = structuralRecord
            ? updateReviewStructuralFrontMatter(carried, structuralRecord, false)
            : replaceFrontMatterValue(carried, "review_structural_cache_hit", "false");
          carried = withRunnerPreflightProvenance(carried);
          writeOutputReport(item, reportPath, hostReport(carried));
          finishReviewActionLedgerItem({
            ledger: reviewLedger,
            item,
            status: ACTION_EVENT_STATUSES.cached,
            reasonCode: ACTION_EVENT_REASON_CODES.contentUnchanged,
            retryable: false,
            cached: true,
            startedAtMs: contextStartedAt,
            ...(context.sourceRevision ? { sourceRevision: context.sourceRevision } : {}),
            reportPath,
            findingCount: reportReviewDecision(carried).reviewFindings.length,
            completionReason: "content_cache",
          });
          activeReviewItem = null;
          completed += 1;
          cacheHits += 1;
          contentCacheHits += 1;
          if (humanLocalReview) {
            console.error("");
            console.error("Review cache hit; content unchanged since the last review");
            if (outputSelection.retention !== "none") {
              console.error(`  report: ${displayPath(reportPath)}`);
            }
          } else {
            console.error(
              `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} cache-hit content-unchanged skip-model #${item.number} (${completed}/${candidates.length})`,
            );
          }
          assertCurrentOutputBudget();
          pruneItemOutput(reportPath);
          continue;
        }
        const preparedMediaProof = prepareMediaProofArtifacts(
          context, proofScratchDir, undefined,
          reviewOutputMediaLimits(outputBudget, proofScratchDir, sandboxedOpenClaw), writeOutputMetadata,
        );
        const usageLedger = reviewLedger;
        reviewOpenclawDir = issueOrPreparedTree(context);
        const { decision, runtime, codexFailure, codexFailureRetryable, snapshotHash } = await runPreparedReviewItem({
          item, context, git, model, localModel, localCodexEnv,
          ...(reviewModels ? { reviewModels } : {}),
          ...(openclawModel ? { openclawModel } : {}), sandboxMode, localOnly, localRange: false,
          sourceCheckout: openclawDir,
          reviewOpenclawDir, reviewTreesDir: issueWorkspace ? join(realpathSync(issueWorkspace.path), "review-trees") : reviewTreesDir, additionalPrompt: policySelection.prompt(additionalPrompt), proofScratchDir,
          preparedMediaProof, ...(preparedHistory ? { preparedHistory } : {}), resolveProvenancePull, shardIndex, shardCount, timeoutMs,
          humanLocalReview, outputSelection, outputBudget, itemOutputBudget, codexWorkDir,
          forcedLoginMethod, itemCodexProfile, existingPriorReview, contextElapsedMs,
          onPrompt: (prompt) => { diagnosticPrompt = prompt; },
          onUsage: (usage) => recordReviewActionLedgerUsage(usageLedger, item, usage, context.sourceRevision),
        }, dependencies);
        const codexElapsedMs = runtime.codexElapsedMs;
        const codexFailureDisposition = codexFailure
          ? actionLedgerFailureDisposition(codexFailure.error)
          : null;
        if (codexFailure) codexFailures += 1;
        structuralRecord = await refreshStructuralRecordForVerdict();
        const { action, reportPath } = writePreparedReviewReport({
          targetDir: reviewOpenclawDir,
          item, context, decision, git, runtime, artifactDir, snapshotHash, contentDigest,
          reviewPolicy, structuralRecord, acquiredReviewLease,
          itemLocalReviewHistoryPath, previousLocalReviewCommentBody: history?.historyBody ?? "", stageHistory: history?.stage,
          recoveredReview: history?.acceptedDebugBody,
          localRange: false, metadataBytes: itemOutputBudget.metadataBytes,
          writeOutputReport, writeOutputMetadata,
          onReport: () => {
            if (codexFailure) recordFailureDiagnostics(codexFailure.error, codexFailure.logKind);
          },
          transformReport: (markdown) => hostReport(updateBulkFilerDetectedFrontMatter(markdown, bulkFilerDetection)),
        }, dependencies);
        recordReviewLogPublication({
          ledger: reviewLedger,
          item,
          codexWorkDir,
          cached: false,
        });
        finishReviewActionLedgerItem({
          ledger: reviewLedger,
          item,
          status: codexFailureDisposition?.status ?? ACTION_EVENT_STATUSES.completed,
          reasonCode: codexFailureDisposition?.reasonCode ?? ACTION_EVENT_REASON_CODES.completed,
          retryable: codexFailureRetryable,
          cached: false,
          startedAtMs: contextStartedAt,
          ...(context.sourceRevision ? { sourceRevision: context.sourceRevision } : {}),
          reportPath,
          findingCount: decision.reviewFindings.length,
          completionReason: codexFailureDisposition?.completionReason ?? decision.decision,
        });
        activeReviewItem = null;
        completed += 1;
        if (codexFailure) {
          codexFailureReports.push({
            path: outputSelection.retention === "none" ? null : reportPath,
            kind: codexFailure.logKind,
          });
        }
        if (humanLocalReview) {
          console.error("");
          console.error(codexFailure ? "Codex review failed" : "Review complete");
          console.error(`  elapsed: ${displayDurationMs(codexElapsedMs)}`);
          console.error(`  decision: ${decision.decision}`);
          console.error(`  confidence: ${decision.confidence}`);
          console.error(`  action: ${action.actionTaken}`);
          if (outputSelection.retention !== "none") {
            console.error(`  report: ${displayPath(reportPath)}`);
          }
        } else {
          console.error(
            `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} done #${item.number} (${completed}/${candidates.length}) decision=${decision.decision} confidence=${decision.confidence} action=${action.actionTaken}`,
          );
        }
        assertCurrentOutputBudget();
        pruneItemOutput(reportPath);
        } catch (error) {
          reviewItemFailed = true;
          itemRecoveryRequired = validationRecoveryRequired(error) !== null;
          if (error instanceof AgentInputScanError || error instanceof ReviewSourcePreparationError) {
            recordFailureDiagnostics(error);
          }
          throw error;
        } finally {
          try {
            if (
              !reviewItemFailed &&
              activeReviewItem &&
              actionLedgerItemKey(activeReviewItem) === actionLedgerItemKey(item)
            ) {
              finishReviewActionLedgerItem({
                ledger: reviewLedger,
                item,
                status: ACTION_EVENT_STATUSES.blocked,
                reasonCode: ACTION_EVENT_REASON_CODES.leaseActive,
                retryable: true,
                cached: false,
                startedAtMs:
                  reviewLedger.items.get(actionLedgerItemKey(item))?.startedAtMs ??
                  reviewLedger.startedAtMs,
                completionReason: "coordination_deferred",
              });
              activeReviewItem = null;
            }
          } finally {
            try {
              dependencies.activeReviewMutationRunner = previousReviewMutationRunner;
            } finally {
              restoreTreeModes(itemReadonlyModeSnapshots);
              issueWorkspace?.cleanup();
              if (
                pullRequestReviewTreeDir &&
                (!localOnly || pullRequestReviewTreeSha !== null) &&
                !itemRecoveryRequired &&
                !removePullRequestReviewTree({
                  targetDir: openclawDir,
                  worktreeDir: pullRequestReviewTreeDir, localOnly,
                })
              ) {
                const detail = [
                  "could not remove restricted review checkout",
                  pullRequestReviewTreeDir,
                ].join(" ");
                reviewTreeCleanupFailures.push(detail);
                console.error(`[review] ${new Date().toISOString()} ${detail}`);
              }
              if (!reviewItemFailed) assertCurrentOutputBudget();
            }
          }
        }
      }
      if (coordinationHeldRetryAt) {
        writeOutputMetadata(
          coordinationHeldPath,
          JSON.stringify({ retry_at: coordinationHeldRetryAt }, null, 2) + "\n",
        );
      }
      if (!humanLocalReview) {
        console.error(
          `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} complete reviewed=${completed} cache_hits=${cacheHits} structural_cache_checks=${structuralCacheChecks} structural_cache_hits=${structuralCacheHits} structural_cache_revalidations=${structuralCacheRevalidations} content_cache_hits=${contentCacheHits} hydrations=${hydrationRuns}`,
        );
      }
      writeOutputMetadata(
        join(artifactDir, "review-cache-metrics.json"),
        JSON.stringify(
          {
            candidates: candidates.length,
            completed,
            cache_hits: cacheHits,
            structural_cache_checks: structuralCacheChecks,
            structural_cache_hits: structuralCacheHits,
            structural_cache_probe_failures: structuralCacheProbeFailures,
            structural_cache_probe_ms: structuralCacheProbeMs,
            structural_cache_revalidations: structuralCacheRevalidations,
            structural_cache_revalidation_failures: structuralCacheRevalidationFailures,
            structural_cache_revalidation_ms: structuralCacheRevalidationMs,
            structural_cache_reasons: Object.fromEntries(
              [...structuralCacheReasons.entries()].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            ),
            structural_cache_revalidation_reasons: Object.fromEntries(
              [...structuralCacheRevalidationReasons.entries()].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            ),
            content_cache_hits: contentCacheHits,
            hydrations: hydrationRuns,
          },
          null,
          2,
        ) + "\n",
      );
      if (leaseAcquisitionFailures > 0) {
        throw new Error(
          `Could not acquire durable review coordination for ${leaseAcquisitionFailures} item${
            leaseAcquisitionFailures === 1 ? "" : "s"
          }; the workflow recovery lane can requeue evidence-backed retryable items. ${leaseAcquisitionFailureDetails.join("; ")}`,
        );
      }
      if (reviewTreeCleanupFailures.length > 0) {
        throw new Error(reviewTreeCleanupFailures.join("; "));
      }
      if (codexFailures > 0) {
        for (const failure of codexFailureReports) {
          console.error(
            `[review] ${new Date().toISOString()} codex-failure classification=${failure.kind}${failure.path ? ` report=${displayPath(failure.path)}` : ""}`,
          );
        }
        emitLocalOutput("failed");
        const retainedFailureReports =
          outputSelection.retention !== "none" && codexFailureReports.length > 0
            ? ` Report${codexFailureReports.length === 1 ? "" : "s"}: ${codexFailureReports
                .flatMap((failure) => (failure.path ? [displayPath(failure.path)] : []))
                .join(", ")}`
            : "";
        const message = `Codex failed for ${codexFailures} item${
          codexFailures === 1 ? "" : "s"
        }; the workflow recovery lane can requeue evidence-backed retryable items.${retainedFailureReports}`;
        if (humanLocalReview) throw new UserFacingCommandError(message);
        throw new Error(message);
      }
      finishReviewActionLedger({
        ledger: reviewLedger,
        completedCount: completed,
        cacheHits,
      });
      reviewCompleted = true;
      assertCurrentOutputBudget();
    } catch (error) {
      commandError = error;
      emitLocalOutput("failed");
      if (reviewLedger) {
        for (const acquired of acquiredReviewLeases) {
          const state = [...reviewLedger.items.values()].find(
            (candidate) => candidate.item.number === acquired.itemNumber,
          );
          if (!state) continue;
          const previousReviewMutationRunner = dependencies.activeReviewMutationRunner;
          dependencies.activeReviewMutationRunner = reviewMutationRunner(reviewLedger, state.item);
          try {
            releaseOwnedReviewLease(acquired.itemNumber, acquired.lease);
          } finally {
            dependencies.activeReviewMutationRunner = previousReviewMutationRunner;
          }
        }
        finishReviewActionLedger({
          ledger: reviewLedger,
          error,
          activeItem: activeReviewItem,
          completedCount: completed,
          cacheHits,
        });
      }
      if (outputEmitted && outputSelection.resultFormat === "json") {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = agentInputScanFailureExitCode(error) ?? 1;
        return;
      }
      throw error;
    } finally {
      finalizationError = finalizeReviewCommandOutput({
        restoreTreeModes: () => restoreTreeModes(readonlyModeSnapshots),
        outputSelection,
        retainedReviewOutput,
        results: localOutputResults,
        cleanupReviewOutput,
        commandError,
      });
    }
    if (finalizationError !== undefined) throw finalizationError;
    if (reviewCompleted) {
      localHistory?.save();
      emitLocalOutput("completed");
    }
  }

  return { reviewCommand };
}
