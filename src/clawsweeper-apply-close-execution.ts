import { sha256 } from "./content-hash.js";
import {
  applyBlockingProtectedLabels,
  isOpenClawStalePr,
  labelNames,
  scheduledAdvisoryLabelHold,
} from "./clawsweeper-item-policy.js";
import {
  hasScheduledSecurityHold,
  scheduledStalePrScope,
  STALE_PR_ONLY,
} from "./scheduled-advisory-policy.js";
import { reportPublicationPolicy } from "./manual-publication-policy.js";
import { hiddenPayloadSecurityReview } from "./repair/security-signals.js";
import { ghPaged } from "./clawsweeper-github-context.js";
import {
  oversizedPullRequestLiveBlockReason,
  parseOversizedPullRequestEvidence,
} from "./clawsweeper-oversized-pr-policy.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import { validateReportClose } from "./clawsweeper-apply-close-decision.js";
import { liveApplyCloseReasonPolicyBlock } from "./clawsweeper-apply-close-policies.js";
import { inactivityWindow } from "./clawsweeper-apply-guard-activity.js";
import { closeReasonText } from "./clawsweeper-close-reasons.js";
import { linkedIssueNumbersForImplementationProvenance } from "./clawsweeper-status-context.js";
import {
  EVENT_GUARDED_OPEN_ACTIONS,
  REVIEW_SECTIONS,
  isGitHubVerifiedFixedPullRequestSource,
  requiresPrCloseCoverageProof,
  requiresMaintainerProductClose,
} from "./clawsweeper-policy.js";
import type {
  ApplyCloseGuardBlock,
  ActionTaken,
  ApplyKind,
  ApplyResult,
  AuthorPrBudgetApplyGate,
  CloseReason,
  GitHubRuntimeBudget,
  Item,
  PrCloseCoverageProofGateBlock,
  PrCloseCoverageProofGateResult,
} from "./clawsweeper-types.js";
import type { MaintainerDecision } from "./decision-packets.js";
import { IDEA_ARCHIVE_LABEL } from "./clawsweeper-policy.js";
import {
  isGitHubRequiresAuthenticationError,
  isLockedConversationCommentError,
} from "./github-retry.js";
import { stableJson } from "./stable-json.js";
import { asRecord } from "./value-coerce.js";
import { reviewStartLeaseCommentMarker } from "./review-comment-markers.js";
import type { CloseAppliedCommentResult } from "./clawsweeper-review-comment-publication.js";
import {
  frontMatterValue,
  replaceFrontMatterValue,
  replaceSectionValue,
} from "./report-front-matter.js";

type ApplyCloseExecutionDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "CLAWSWEEPER_BOT_AUTHORS"
  | "abandonedPrApplyBlockReasonSafe"
  | "applyAuthorPrBudgetStateToReport"
  | "resetGuardReadCache"
  | "withGuardReadOptions"
  | "unconfirmedProductDirectionApplyBlockSafe"
  | "addIssueLabel"
  | "applyPrCloseCoverageProofReportSection"
  | "closeItem"
  | "closeReasonApplyAgeSkipReason"
  | "closeReasonEnabled"
  | "duplicateCanonicalPullRequestBlockReason"
  | "ensureCloseAppliedComment"
  | "ensureIdeaArchiveLabel"
  | "ensureRuntimeDelayFits"
  | "fetchIssueReviewComments"
  | "fetchItem"
  | "GitHubRuntimeBudgetError"
  | "ghJson"
  | "implementedOnMainPullRequestProvenanceApplyBlock"
  | "inactivityHandoffBlock"
  | "issueRecentHumanCommentBlockSafe"
  | "lowSignalUnmergeablePrApplyBlockReasonSafe"
  | "normalizeLabelName"
  | "removeCurrentCursorTraceItem"
  | "sleepMs"
  | "stalledUnprovenPrApplyBlockReasonSafe"
  | "unsponsoredFeatureApplyBlockSafe"
  | "validateCloseDecision"
>;

type ApplyCloseFlow = "next" | "stop" | "yield";
type ReviewFreshnessBlock = {
  reason: string;
  currentUpdatedAt?: string;
  currentSnapshotHash?: string;
};

export function implementedOnMainCloseProvenanceBlock(
  markdown: string,
  itemKind: Item["kind"],
  itemNumber: number,
  closeReason: CloseReason,
): string | null {
  if (
    itemKind !== "pull_request" ||
    !["implemented_on_main", "mostly_implemented_on_main"].includes(closeReason)
  ) {
    return null;
  }
  const fixedPrUrl = markdown.match(/^fixed_pr_url: (.+)$/m)?.[1]?.trim();
  const repository = markdown.match(/^repository: (.+)$/m)?.[1]?.trim();
  const fixedPrNumber = markdown.match(/^fixed_pr_number: (\d+)$/m)?.[1]?.trim();
  const fixedPrConfidence = markdown.match(/^fixed_pr_confidence: (.+)$/m)?.[1]?.trim();
  const fixedPrSource = markdown.match(/^fixed_pr_source: "?([^"\n]+)"?$/m)?.[1];
  const fixedPrMergedAt = markdown.match(/^fixed_pr_merged_at: (.+)$/m)?.[1]?.trim();
  if (
    fixedPrUrl &&
    repository &&
    fixedPrNumber &&
    fixedPrNumber !== String(itemNumber) &&
    fixedPrUrl === `https://github.com/${repository}/pull/${fixedPrNumber}` &&
    fixedPrConfidence === "high" &&
    isGitHubVerifiedFixedPullRequestSource(fixedPrSource) &&
    fixedPrMergedAt &&
    fixedPrMergedAt !== "unknown"
  ) {
    return null;
  }
  return "implemented-on-main close requires a GitHub-verified, same-repository merged fixing pull request";
}

interface ApplyCloseExecutionOptions {
  applyCloseReasons: ReadonlySet<CloseReason> | null;
  applyKind: ApplyKind;
  archiveClosed: (markdown: string) => void;
  archivePairedIssue: (number: number) => void;
  canStartPairedIssueClose: (number: number, kind: Item["kind"]) => boolean;
  pairedIssueMarkdown: (number: number) => string | null;
  pairedIssueReviewUpdatedAt: (number: number) => string | null;
  pairedIssueDurableReviewCommentUpdatedAt: (number: number) => string | null;
  pairedIssueCanonicalProvenanceBlock: (number: number) => string | null;
  closeDelayMs: number;
  closeLimitReached: boolean;
  pairedIssueCloseCapacityAvailable: boolean;
  closeReason: CloseReason;
  closedDir: string;
  currentApplyMutationLeaseBlockReason: () => string | null;
  currentAuthorPrBudgetApplyGate: () => AuthorPrBudgetApplyGate;
  currentObsoleteFixPrBlock: () => ApplyCloseGuardBlock | null;
  currentPrCloseCoverageProofGateBlock: () => PrCloseCoverageProofGateBlock | null;
  currentStaleVersionBugBlock: () => ApplyCloseGuardBlock | null;
  currentSameAuthorPairBlockReason: () => string | null;
  setCloseMutationPolicyGuard: (
    guard: (mutationNumber: number) => PrCloseCoverageProofGateBlock | null,
  ) => void;
  currentDurableReviewCommentUpdatedAt: () => string | null;
  dryRun: boolean;
  deferPairedIssueForThisRun: (number: number) => void;
  examinedItemNumbers: number[];
  getMarkdown: () => string;
  isRetryableSkippedClose: boolean;
  item: Item;
  itemsDir: string;
  logProgress: (message: string) => void;
  markApplySkipped: (
    action: ActionTaken,
    reason: string,
    liveGuardVerified?: boolean,
    publicationProof?: Pick<ApplyResult, "closePolicyHoldVerified">,
  ) => boolean;
  markChangedSinceReview: (block: ReviewFreshnessBlock) => boolean;
  minAgeDescription: string;
  minAgeMs: number;
  number: number;
  finalizeCloseNotice?: () => void;
  oversizedActivityBlock?: () => string | null;
  onClosed: (result: ApplyResult, dryRun: boolean) => boolean;
  onPairedIssueClosed: (result: ApplyResult, dryRun: boolean) => boolean;
  postProofCoveringPrFreshnessBlock: () => PrCloseCoverageProofGateBlock | null;
  postProofFreshnessBlock: (options?: { force?: boolean }) => ReviewFreshnessBlock | null;
  proofResult: () => PrCloseCoverageProofGateResult | undefined;
  recordApplySkipped: (action: ActionTaken, reason: string) => boolean;
  recordMutation: (parentEventId?: string | null) => void;
  rememberSelfMutationUpdatedAt: (options?: {
    ownedWriteUpdatedAt?: string | undefined;
    postReviewActivityStartedAtMs?: number;
    requiresReviewedPrActivityCursor?: boolean;
  }) => boolean;
  recordReviewLeaseSkip: (reason: string, preserveLease?: boolean) => boolean;
  recordRuntimeBudgetYield: (reason: string) => void;
  repo: string;
  requiredMaintainerDecision: MaintainerDecision | null;
  reviewComment: string;
  runtimeBudget: GitHubRuntimeBudget;
  setMarkdown: (markdown: string) => void;
  staleMinAgeDays: number;
  withPairedIssueMutationLease: <T>(
    number: number,
    operation: () => T,
    options?: { onOperationCompleted?: () => void },
  ) => T;
  emitEventApplyProof: boolean;
}

export function executeApplyClose(
  dependencies: ApplyCloseExecutionDependencies,
  options: ApplyCloseExecutionOptions,
): ApplyCloseFlow {
  const {
    CLAWSWEEPER_BOT_AUTHORS,
    addIssueLabel,
    applyPrCloseCoverageProofReportSection,
    closeItem,
    closeReasonApplyAgeSkipReason,
    closeReasonEnabled,
    duplicateCanonicalPullRequestBlockReason,
    ensureCloseAppliedComment,
    ensureIdeaArchiveLabel,
    ensureRuntimeDelayFits,
    fetchIssueReviewComments,
    fetchItem,
    GitHubRuntimeBudgetError,
    ghJson,
    implementedOnMainPullRequestProvenanceApplyBlock,
    lowSignalUnmergeablePrApplyBlockReasonSafe,
    normalizeLabelName,
    removeCurrentCursorTraceItem,
    sleepMs,
  } = dependencies;
  const {
    applyCloseReasons,
    applyKind,
    archiveClosed,
    archivePairedIssue,
    canStartPairedIssueClose,
    pairedIssueMarkdown,
    pairedIssueReviewUpdatedAt,
    pairedIssueDurableReviewCommentUpdatedAt,
    pairedIssueCanonicalProvenanceBlock,
    closeDelayMs,
    closeLimitReached,
    closeReason,
    closedDir,
    currentApplyMutationLeaseBlockReason,
    currentAuthorPrBudgetApplyGate,
    currentObsoleteFixPrBlock,
    currentPrCloseCoverageProofGateBlock,
    currentStaleVersionBugBlock,
    currentSameAuthorPairBlockReason,
    setCloseMutationPolicyGuard,
    currentDurableReviewCommentUpdatedAt,
    dryRun,
    deferPairedIssueForThisRun,
    emitEventApplyProof,
    examinedItemNumbers,
    getMarkdown,
    isRetryableSkippedClose,
    item,
    itemsDir,
    logProgress,
    markApplySkipped,
    markChangedSinceReview,
    minAgeDescription,
    minAgeMs,
    number,
    onClosed,
    onPairedIssueClosed,
    pairedIssueCloseCapacityAvailable,
    postProofCoveringPrFreshnessBlock,
    postProofFreshnessBlock,
    proofResult,
    recordApplySkipped,
    recordMutation,
    rememberSelfMutationUpdatedAt,
    recordReviewLeaseSkip,
    recordRuntimeBudgetYield,
    repo,
    requiredMaintainerDecision,
    reviewComment,
    runtimeBudget,
    setMarkdown,
    staleMinAgeDays,
    withPairedIssueMutationLease,
  } = options;
  const skip = (
    action: ActionTaken,
    reason: string,
    liveGuardVerified = false,
    publicationProof: Pick<ApplyResult, "closePolicyHoldVerified"> = {},
  ): ApplyCloseFlow =>
    markApplySkipped(action, reason, liveGuardVerified, publicationProof) ? "stop" : "next";
  const recordSkip = (action: ActionTaken, reason: string): ApplyCloseFlow =>
    recordApplySkipped(action, reason) ? "stop" : "next";
  const skipLease = (reason: string): ApplyCloseFlow =>
    recordReviewLeaseSkip(reason, false) ? "stop" : "next";
  const pairedIssueSourceSnapshot = (issueNumber: number): string | null => {
    const issue = ghJson<Record<string, unknown>>(["api", `repos/${repo}/issues/${issueNumber}`]);
    if (typeof issue.title !== "string" || !Array.isArray(issue.labels)) return null;
    const labels = issue.labels
      .map((label) => {
        if (typeof label === "string") return label;
        if (!label || typeof label !== "object" || Array.isArray(label)) return null;
        const name = (label as { name?: unknown }).name;
        return typeof name === "string" ? name : null;
      })
      .filter((label): label is string => label !== null)
      .sort();
    if (labels.length !== issue.labels.length) return null;
    // A comment changes `comments` and may advance `updated_at`; exclude only
    // those self-mutation fields. Keep the rest of the issue representation so
    // changes such as assignees, milestone, state reason, or issue type block
    // the paired close instead of being mistaken for the bot's comment update.
    const { comments: _comments, updated_at: _updatedAt, labels: _rawLabels, ...source } = issue;
    return sha256(stableJson({ ...source, labels }));
  };
  const pairedIssueRecentNonSelfCommentBlockReasonSafe = (
    issueNumber: number,
    reviewedAtMs: number,
  ): string | null => {
    try {
      if (!Number.isFinite(reviewedAtMs)) {
        return "linked issue review timestamp is unavailable for final activity verification";
      }
      const cutoffMs = reviewedAtMs;
      const closeAppliedMarker = `<!-- clawsweeper-close-applied item=${issueNumber} -->`;
      for (const comment of fetchIssueReviewComments(issueNumber)) {
        const record = asRecord(comment);
        const createdAtMs = Date.parse(
          typeof record.created_at === "string" ? record.created_at : "",
        );
        const updatedAtMs = Date.parse(
          typeof record.updated_at === "string" ? record.updated_at : "",
        );
        if (!Number.isFinite(createdAtMs) || !Number.isFinite(updatedAtMs)) {
          return "linked issue comment activity check returned an invalid timestamp";
        }
        if (createdAtMs <= cutoffMs && updatedAtMs <= cutoffMs) continue;
        const user = asRecord(record.user);
        const login = typeof user.login === "string" ? user.login.trim().toLowerCase() : "";
        const body = typeof record.body === "string" ? record.body : "";
        if (
          CLAWSWEEPER_BOT_AUTHORS.has(login) &&
          (body.includes(closeAppliedMarker) ||
            body.includes(`<!-- clawsweeper-review item=${issueNumber}`) ||
            body.includes(reviewStartLeaseCommentMarker(issueNumber)))
        ) {
          continue;
        }
        return "linked issue has a non-ClawSweeper comment after its independent review";
      }
      return null;
    } catch (error) {
      return `linked issue comment activity check failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  };

  // A recommendation and a repository-wide enable flag cannot answer an
  // outstanding human choice. Product rejection is a maintainer-owned close.
  if (requiredMaintainerDecision?.required || requiresMaintainerProductClose(closeReason)) {
    return recordSkip(
      "kept_open",
      `maintainer decision required: ${requiredMaintainerDecision?.question || "product-scope rejection needs an item-specific human decision"}`,
    );
  }
  if (closeLimitReached) {
    removeCurrentCursorTraceItem(examinedItemNumbers, number);
    return "stop";
  }
  if (applyKind !== "all" && item.kind !== applyKind) {
    return recordSkip("kept_open", `type is ${item.kind}; apply kind is ${applyKind}`);
  }
  if (!closeReasonEnabled(closeReason, applyCloseReasons)) {
    return recordSkip("kept_open", `close reason ${closeReason} is not enabled for this apply run`);
  }
  const implementationBasedPrClose =
    item.kind === "pull_request" &&
    ["implemented_on_main", "mostly_implemented_on_main"].includes(closeReason);
  const implementationBasedIssueClose =
    item.kind === "issue" &&
    ["implemented_on_main", "mostly_implemented_on_main"].includes(closeReason);
  const parsedLinkedIssueNumbers = implementationBasedPrClose
    ? (() => {
        const livePull = ghJson<{ body?: unknown }>([
          "api",
          `repos/${repo}/pulls/${number}`,
          "--jq",
          "{body}",
        ]);
        return typeof livePull.body === "string"
          ? linkedIssueNumbersForImplementationProvenance(livePull.body, repo)
          : null;
      })()
    : null;
  const linkedIssueNumbers = parsedLinkedIssueNumbers ?? [];
  // A PR may be only mostly redundant while the single bug it explicitly
  // claims to fix is fully resolved by the canonical implementation.
  const linkedIssueCloseReason: CloseReason = "implemented_on_main";
  const implementationProvenanceBlock = implementedOnMainCloseProvenanceBlock(
    getMarkdown(),
    item.kind,
    item.number,
    closeReason,
  );
  if (implementationProvenanceBlock) return skip("kept_open", implementationProvenanceBlock);
  if (implementationBasedPrClose && !parsedLinkedIssueNumbers) {
    return skip(
      "kept_open",
      "implemented-on-main close requires explicit same-repository linked issues for paired closeout",
    );
  }
  if (implementationBasedPrClose && linkedIssueNumbers.length !== 1) {
    return skip(
      "kept_open",
      "implemented-on-main close requires exactly one explicit same-repository linked issue for paired closeout",
    );
  }
  const currentImplementationProvenanceBlock = implementedOnMainPullRequestProvenanceApplyBlock(
    getMarkdown(),
    item,
    closeReason,
  );
  if (currentImplementationProvenanceBlock) {
    return skip("kept_open", currentImplementationProvenanceBlock);
  }

  const currentReportValidation = validateReportClose(
    dependencies,
    { repo, kind: item.kind, labels: item.labels, authorAssociation: item.authorAssociation },
    getMarkdown(),
    closeReason,
    { requireCloseComment: !isRetryableSkippedClose },
  );
  if (!currentReportValidation.ok) {
    return skip(
      currentReportValidation.actionTaken,
      currentReportValidation.reason,
      EVENT_GUARDED_OPEN_ACTIONS.has(currentReportValidation.actionTaken),
    );
  }
  const duplicateCanonicalBlock = (): string | null =>
    requiresPrCloseCoverageProof(closeReason)
      ? duplicateCanonicalPullRequestBlockReason(getMarkdown(), item, {
          reportDirs: [itemsDir, closedDir],
        })
      : null;
  const earlyDuplicateCanonicalBlock = duplicateCanonicalBlock();
  if (earlyDuplicateCanonicalBlock) return skip("kept_open", earlyDuplicateCanonicalBlock);

  const ageSkipReason = closeReasonApplyAgeSkipReason(item, closeReason, {
    minAgeMs,
    minAgeDescription,
    staleMinAgeDays,
  });
  if (ageSkipReason) return recordSkip("kept_open", ageSkipReason);

  const proofBlock = requiresPrCloseCoverageProof(closeReason)
    ? currentPrCloseCoverageProofGateBlock()
    : null;
  if (proofBlock) {
    if (proofBlock.actionTaken === "skipped_runtime_budget") {
      recordRuntimeBudgetYield(proofBlock.reason);
      return "stop";
    }
    return skip(proofBlock.actionTaken, proofBlock.reason);
  }
  const lateDuplicateCanonicalBlock = duplicateCanonicalBlock();
  if (lateDuplicateCanonicalBlock) return skip("kept_open", lateDuplicateCanonicalBlock);
  const coveringFreshnessBlock = postProofCoveringPrFreshnessBlock();
  if (coveringFreshnessBlock) {
    return skip(coveringFreshnessBlock.actionTaken, coveringFreshnessBlock.reason);
  }
  // Keep this baseline from before the final live freshness read. A closeout
  // comment changes the item's timestamp, so a later receipt must still reject
  // contributor activity that lands between this read and comment publication.
  const closeoutActivityBaselineMs = Date.now();
  const freshnessBlock = postProofFreshnessBlock();
  if (freshnessBlock) return markChangedSinceReview(freshnessBlock) ? "stop" : "next";
  if (requiresPrCloseCoverageProof(closeReason)) {
    setMarkdown(applyPrCloseCoverageProofReportSection(getMarkdown(), proofResult()));
  }

  if (closeReason === "low_signal_unmergeable_pr") {
    const block = lowSignalUnmergeablePrApplyBlockReasonSafe(number, staleMinAgeDays);
    if (block) return skip("skipped_low_signal_live_guard", block.reason, block.verified);
  }
  const currentTerminalCloseBlock = (
    checkPair = true,
    mutationNumber = number,
  ): PrCloseCoverageProofGateBlock | null => {
    const source = asRecord(ghJson(["api", `repos/${repo}/issues/${mutationNumber}`]));
    const comments = fetchIssueReviewComments(mutationNumber);
    if (mutationNumber === number && isOpenClawStalePr(item, closeReason)) {
      const scoped = reportPublicationPolicy(getMarkdown()) === STALE_PR_ONLY;
      // Revalidate at the write boundary; labels and security findings can change
      // after the review or even after we wrote the normal closeout comment.
      if (
        !Array.isArray(source.labels) ||
        !source.labels.every((l) => typeof l === "string" || typeof asRecord(l).name === "string")
      ) {
        return { actionTaken: "kept_open", reason: "cannot verify current PR labels" };
      }
      const labels = source.labels.map((l) =>
        typeof l === "string" ? l : String(asRecord(l).name),
      );
      const boundary = scheduledStalePrScope(repo, item.kind, labels);
      if (
        applyBlockingProtectedLabels(labels, closeReason, item).length ||
        (scoped && !boundary) ||
        ((scoped || boundary || scheduledStalePrScope(repo, item.kind, item.labels)) &&
          (scheduledAdvisoryLabelHold(labels) ||
            !Array.isArray(source.assignees) ||
            source.assignees.length > 0 ||
            hasScheduledSecurityHold(
              comments,
              number,
              frontMatterValue(getMarkdown(), "pull_head_sha"),
            )))
      ) {
        return {
          actionTaken: "kept_open",
          reason: "stale PR close acquired a protected label, ownership, or security hold",
        };
      }
    }
    if (source.pull_request)
      comments.push(
        ...ghPaged<Record<string, unknown>>(`repos/${repo}/pulls/${mutationNumber}/comments`),
        ...ghPaged<Record<string, unknown>>(`repos/${repo}/pulls/${mutationNumber}/reviews`),
      );
    const security = hiddenPayloadSecurityReview(source.body, comments);
    if (security) return { actionTaken: "kept_open", reason: security.summary };
    let policyItem = item;
    if (mutationNumber === number && inactivityWindow(closeReason) !== undefined) {
      const labels = labelNames(source.labels);
      if (!Array.isArray(source.labels) || labels.length !== source.labels.length) {
        return { actionTaken: "kept_open", reason: "cannot verify current inactivity holds" };
      }
      policyItem = { ...item, labels };
    }
    const policy = liveApplyCloseReasonPolicyBlock(dependencies, {
      closeReason,
      currentAuthorPrBudgetApplyGate,
      currentObsoleteFixPrBlock,
      currentStaleVersionBugBlock,
      item: policyItem,
      staleMinAgeDays,
      markdown: getMarkdown(),
      number,
      storedUpdatedAt: frontMatterValue(getMarkdown(), "item_updated_at"),
    });
    if (policy)
      return {
        actionTaken: "kept_open",
        reason: policy.reason,
        ...(policy.closePolicyHoldVerified
          ? { closePolicyHoldVerified: policy.closePolicyHoldVerified }
          : {}),
      };
    if (closeReason === "low_signal_unmergeable_pr") {
      const block = lowSignalUnmergeablePrApplyBlockReasonSafe(number, staleMinAgeDays);
      if (block) return { actionTaken: "skipped_low_signal_live_guard", reason: block.reason };
    }
    const pairReason = checkPair ? currentSameAuthorPairBlockReason() : null;
    if (pairReason) return { actionTaken: "skipped_same_author_pair", reason: pairReason };
    // Issues get no closeout comment, so a human lock after review is only visible here.
    // Read last, after the policy reads, to keep the window before the close PATCH short.
    const live = asRecord(ghJson(["api", `repos/${repo}/issues/${mutationNumber}`]));
    return live.locked === true
      ? { actionTaken: "skipped_locked_conversation", reason: "conversation is locked" }
      : null;
  };
  // Paired implementation closes already have dedicated issue source/lease guards.
  // Recheck parent policy for both mutations; pair admission is needed for the parent.
  setCloseMutationPolicyGuard((mutationNumber) =>
    currentTerminalCloseBlock(mutationNumber === number, mutationNumber),
  );
  const initialTerminalBlock = currentTerminalCloseBlock();
  if (initialTerminalBlock)
    return skip(initialTerminalBlock.actionTaken, initialTerminalBlock.reason, false, {
      closePolicyHoldVerified: initialTerminalBlock.closePolicyHoldVerified === true,
    });

  const closeMutationLeaseBlockReason = currentApplyMutationLeaseBlockReason();
  if (closeMutationLeaseBlockReason) return skipLease(closeMutationLeaseBlockReason);
  const linkedItems = implementationBasedPrClose
    ? linkedIssueNumbers.map((issueNumber) => fetchItem(issueNumber))
    : [];
  for (const linkedItem of linkedItems) {
    if (linkedItem.item.kind !== "issue") {
      return skip(
        "kept_open",
        "implemented-on-main close found a linked item that is not an issue",
      );
    }
  }
  const linkedIssuesToClose = linkedItems.filter((liveIssue) => liveIssue.state === "open");
  if (!dryRun && implementationBasedIssueClose && !currentDurableReviewCommentUpdatedAt()) {
    return skip(
      "kept_open",
      "implemented-on-main issue close requires an exact current durable review comment for its report",
    );
  }
  if (linkedIssuesToClose.length > 0 && !pairedIssueCloseCapacityAvailable) {
    return skip(
      "kept_open",
      "implemented-on-main paired closeout exceeds the remaining close or processed-item limit",
    );
  }
  for (const liveIssue of linkedIssuesToClose) {
    if (!pairedIssueMarkdown(liveIssue.item.number)) continue;
    if (pairedIssueDurableReviewCommentUpdatedAt(liveIssue.item.number)) continue;
    deferPairedIssueForThisRun(liveIssue.item.number);
    return skip(
      "kept_open",
      "implemented-on-main paired closeout requires an exact current durable review comment for the linked issue report",
    );
  }
  if (
    linkedIssuesToClose.length > 0 &&
    (applyKind !== "all" || !canStartPairedIssueClose(linkedIssuesToClose[0]!.item.number, "issue"))
  ) {
    return skip(
      "kept_open",
      "implemented-on-main paired closeout requires an eligible, independently reviewed linked issue in an all-items apply run",
    );
  }
  for (const liveIssue of linkedIssuesToClose) {
    const pairedIssueProvenanceBlock = pairedIssueCanonicalProvenanceBlock(liveIssue.item.number);
    if (pairedIssueProvenanceBlock) return skip("kept_open", pairedIssueProvenanceBlock);
    const pairedMarkdown = pairedIssueMarkdown(liveIssue.item.number);
    if (!pairedMarkdown) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires an independently reviewed linked issue report",
      );
    }
    const pairedDurableReviewUpdatedAt = pairedIssueDurableReviewCommentUpdatedAt(
      liveIssue.item.number,
    );
    if (!pairedDurableReviewUpdatedAt) {
      deferPairedIssueForThisRun(liveIssue.item.number);
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires an exact current durable review comment for the linked issue report",
      );
    }
    if (
      pairedIssueReviewUpdatedAt(liveIssue.item.number) !== liveIssue.item.updatedAt &&
      pairedDurableReviewUpdatedAt !== liveIssue.item.updatedAt
    ) {
      deferPairedIssueForThisRun(liveIssue.item.number);
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires the linked issue to remain unchanged since its independent review",
      );
    }
    const issueValidation = validateReportClose(
      dependencies,
      {
        repo,
        kind: liveIssue.item.kind,
        labels: liveIssue.item.labels,
        authorAssociation: liveIssue.item.authorAssociation,
      },
      pairedMarkdown,
      linkedIssueCloseReason,
      { requireCloseComment: true },
    );
    if (!issueValidation.ok) return skip("kept_open", issueValidation.reason);
    if (liveIssue.item.locked) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires the linked issue to remain unlocked and unchanged since review",
      );
    }
  }
  logProgress(`closing #${number}`);
  let closeAppliedComment: CloseAppliedCommentResult | null = null;
  if (dryRun) {
    const finalImplementationProvenanceBlock = implementedOnMainPullRequestProvenanceApplyBlock(
      getMarkdown(),
      item,
      closeReason,
    );
    if (finalImplementationProvenanceBlock) {
      return skip("kept_open", finalImplementationProvenanceBlock);
    }
    closeAppliedComment =
      item.kind === "pull_request" && closeReason !== "oversized_pull_request"
        ? ensureCloseAppliedComment({
            number,
            closeReason,
            markdown: getMarkdown(),
            itemUrl: item.url,
            dryRun,
          })
        : null;
    let stop = onClosed(
      {
        number,
        action: "closed",
        reason: [
          `dry-run: would close as ${closeReasonText(closeReason)}`,
          closeAppliedComment?.reason,
        ]
          .filter(Boolean)
          .join("; "),
      },
      true,
    );
    for (const liveIssue of linkedIssuesToClose) {
      archivePairedIssue(liveIssue.item.number);
      stop =
        onPairedIssueClosed(
          {
            number: liveIssue.item.number,
            action: "closed",
            reason: `dry-run: would close as ${closeReasonText(linkedIssueCloseReason)}`,
          },
          true,
        ) || stop;
    }
    return stop ? "stop" : "next";
  }

  const preCloseMutationLeaseBlockReason = currentApplyMutationLeaseBlockReason();
  if (preCloseMutationLeaseBlockReason) return skipLease(preCloseMutationLeaseBlockReason);
  ensureRuntimeDelayFits(closeDelayMs, "before close");
  const preNoteBlock = currentTerminalCloseBlock();
  if (preNoteBlock)
    return skip(preNoteBlock.actionTaken, preNoteBlock.reason, false, {
      closePolicyHoldVerified: preNoteBlock.closePolicyHoldVerified === true,
    });
  try {
    closeAppliedComment =
      item.kind === "pull_request" && closeReason !== "oversized_pull_request"
        ? ensureCloseAppliedComment({
            number,
            closeReason,
            markdown: getMarkdown(),
            itemUrl: item.url,
            dryRun,
          })
        : null;
  } catch (error) {
    if (isGitHubRequiresAuthenticationError(error)) {
      return skip(
        "skipped_comment_auth",
        "GitHub rejected closeout evidence comment write with Requires authentication",
      );
    }
    if (isLockedConversationCommentError(error)) {
      return skip(
        "skipped_locked_conversation",
        "conversation was locked while recording closeout evidence",
        true,
      );
    }
    throw error;
  }
  if (
    /^(?:posted|updated) close-applied comment$/.test(closeAppliedComment?.reason ?? "") ||
    implementationBasedPrClose
  ) {
    // Bind the final close to an immediate structural receipt. This admits
    // verified automation mutations while still rejecting source or human
    // activity drift, including when a matching closeout marker preexisted.
    if (
      !rememberSelfMutationUpdatedAt({
        ownedWriteUpdatedAt: closeAppliedComment?.ownedWriteUpdatedAt,
        postReviewActivityStartedAtMs: closeoutActivityBaselineMs,
        requiresReviewedPrActivityCursor: implementationBasedPrClose,
      })
    ) {
      return markChangedSinceReview({
        reason: "closeout evidence freshness receipt could not be recorded",
      })
        ? "stop"
        : "next";
    }
  }
  const finalFreshnessBlock = postProofFreshnessBlock({ force: implementationBasedPrClose });
  if (finalFreshnessBlock) return markChangedSinceReview(finalFreshnessBlock) ? "stop" : "next";
  const finalCoveringPrFreshnessBlock = postProofCoveringPrFreshnessBlock();
  if (finalCoveringPrFreshnessBlock) {
    return skip(finalCoveringPrFreshnessBlock.actionTaken, finalCoveringPrFreshnessBlock.reason);
  }
  if (implementationBasedPrClose) {
    // Preserve the archive label after an uncertain close for maintainer triage.
    // The earlier check avoids unnecessary apply work; this one closes the race with the mutation.
    const finalImplementationProvenanceBlock = implementedOnMainPullRequestProvenanceApplyBlock(
      getMarkdown(),
      item,
      closeReason,
    );
    if (finalImplementationProvenanceBlock) {
      return skip("kept_open", finalImplementationProvenanceBlock);
    }
  }
  if (closeReason === "unsponsored_feature_request") {
    const needsIdeaArchiveLabel = !item.labels.map(normalizeLabelName).includes(IDEA_ARCHIVE_LABEL);
    ensureIdeaArchiveLabel(recordMutation);
    if (needsIdeaArchiveLabel) {
      addIssueLabel(number, IDEA_ARCHIVE_LABEL, recordMutation);
      item.labels.push(IDEA_ARCHIVE_LABEL);
      setMarkdown(replaceFrontMatterValue(getMarkdown(), "labels", JSON.stringify(item.labels)));
    }
  }
  const postNoteBlock = currentTerminalCloseBlock();
  if (postNoteBlock)
    return skip(postNoteBlock.actionTaken, postNoteBlock.reason, false, {
      closePolicyHoldVerified: postNoteBlock.closePolicyHoldVerified === true,
    });
  const finalCloseMutationLeaseBlockReason = currentApplyMutationLeaseBlockReason();
  if (finalCloseMutationLeaseBlockReason) return skipLease(finalCloseMutationLeaseBlockReason);
  const pairedIssuesReadyToClose: Array<{
    number: number;
    reason: string;
    reviewedAtMs: number;
    sourceSnapshot: string;
  }> = [];
  for (const liveIssue of linkedIssuesToClose) {
    // Take the source snapshot before the live timestamp check. An edit before
    // the timestamp check changes updated_at; one after it changes this
    // snapshot, so neither can be hidden by the later bot comment.
    const preCommentIssueSource = pairedIssueSourceSnapshot(liveIssue.item.number);
    if (!preCommentIssueSource) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout could not preserve the linked issue source snapshot before final verification",
      );
    }
    const currentLinkedIssue = fetchItem(liveIssue.item.number, { bypassGenerationCache: true });
    if (
      currentLinkedIssue.state !== "open" ||
      currentLinkedIssue.item.kind !== "issue" ||
      currentLinkedIssue.item.updatedAt !== liveIssue.item.updatedAt ||
      currentLinkedIssue.item.locked
    ) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires the linked issue to remain unlocked and unchanged through final verification",
      );
    }
    const pairedMarkdown = pairedIssueMarkdown(currentLinkedIssue.item.number);
    if (!pairedMarkdown) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires an independently reviewed linked issue report",
      );
    }
    const pairedReviewedAtMs = Date.parse(frontMatterValue(pairedMarkdown, "reviewed_at") ?? "");
    if (!Number.isFinite(pairedReviewedAtMs) || pairedReviewedAtMs > Date.now()) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires a current independently reviewed linked issue timestamp",
      );
    }
    let issueCommentReason: string;
    try {
      issueCommentReason = withPairedIssueMutationLease(
        currentLinkedIssue.item.number,
        () =>
          ensureCloseAppliedComment({
            number: currentLinkedIssue.item.number,
            closeReason: linkedIssueCloseReason,
            markdown: getMarkdown(),
            itemUrl: currentLinkedIssue.item.url,
            dryRun,
          }).reason,
      );
    } catch (error) {
      if (isGitHubRequiresAuthenticationError(error)) {
        return skip(
          "skipped_comment_auth",
          "GitHub rejected linked-issue closeout evidence comment write with Requires authentication",
        );
      }
      if (isLockedConversationCommentError(error)) {
        return skip(
          "skipped_locked_conversation",
          "linked issue conversation was locked while recording closeout evidence",
          true,
        );
      }
      throw error;
    }
    const postCommentLinkedIssue = fetchItem(currentLinkedIssue.item.number, {
      bypassGenerationCache: true,
    });
    const postCommentIssueSource = pairedIssueSourceSnapshot(currentLinkedIssue.item.number);
    const postCommentIssueActivity = pairedIssueRecentNonSelfCommentBlockReasonSafe(
      currentLinkedIssue.item.number,
      pairedReviewedAtMs,
    );
    const postCommentIssueValidation = validateReportClose(
      dependencies,
      {
        repo,
        kind: postCommentLinkedIssue.item.kind,
        labels: postCommentLinkedIssue.item.labels,
        authorAssociation: postCommentLinkedIssue.item.authorAssociation,
      },
      pairedMarkdown,
      linkedIssueCloseReason,
      { requireCloseComment: true },
    );
    if (
      postCommentLinkedIssue.state !== "open" ||
      postCommentLinkedIssue.item.kind !== "issue" ||
      postCommentLinkedIssue.item.locked ||
      postCommentIssueSource !== preCommentIssueSource ||
      postCommentIssueActivity ||
      !postCommentIssueValidation.ok
    ) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires the linked issue source to remain unchanged, unlocked, and free of new human activity through final verification",
      );
    }
    const finalLinkedIssue = fetchItem(currentLinkedIssue.item.number, {
      bypassGenerationCache: true,
    });
    const finalLinkedIssueSource = pairedIssueSourceSnapshot(currentLinkedIssue.item.number);
    const finalLinkedIssueActivity = pairedIssueRecentNonSelfCommentBlockReasonSafe(
      currentLinkedIssue.item.number,
      pairedReviewedAtMs,
    );
    if (
      finalLinkedIssue.state !== "open" ||
      finalLinkedIssue.item.kind !== "issue" ||
      finalLinkedIssue.item.locked ||
      finalLinkedIssueSource !== preCommentIssueSource ||
      finalLinkedIssueActivity
    ) {
      return skip(
        "kept_open",
        "implemented-on-main paired closeout requires the linked issue to remain unchanged after recording closeout evidence",
      );
    }
    pairedIssuesReadyToClose.push({
      number: finalLinkedIssue.item.number,
      reason: [closeReasonText(linkedIssueCloseReason), issueCommentReason]
        .filter(Boolean)
        .join("; "),
      reviewedAtMs: pairedReviewedAtMs,
      sourceSnapshot: preCommentIssueSource,
    });
  }
  const postPairedCloseMutationLeaseBlockReason = currentApplyMutationLeaseBlockReason();
  if (postPairedCloseMutationLeaseBlockReason)
    return skipLease(postPairedCloseMutationLeaseBlockReason);
  const postPairedCoveringFreshnessBlock = postProofCoveringPrFreshnessBlock();
  if (postPairedCoveringFreshnessBlock) {
    return skip(
      postPairedCoveringFreshnessBlock.actionTaken,
      postPairedCoveringFreshnessBlock.reason,
    );
  }
  const postPairedFreshnessBlock = postProofFreshnessBlock();
  if (postPairedFreshnessBlock)
    return markChangedSinceReview(postPairedFreshnessBlock) ? "stop" : "next";
  let pairedStop = false;
  for (const pairedIssue of pairedIssuesReadyToClose) {
    const preClosePairedIssue = fetchItem(pairedIssue.number, { bypassGenerationCache: true });
    const preClosePairedIssueSource = pairedIssueSourceSnapshot(pairedIssue.number);
    const preClosePairedIssueActivity = pairedIssueRecentNonSelfCommentBlockReasonSafe(
      pairedIssue.number,
      pairedIssue.reviewedAtMs,
    );
    const finalPairedIssue = fetchItem(pairedIssue.number, { bypassGenerationCache: true });
    const finalPairedIssueSource = pairedIssueSourceSnapshot(pairedIssue.number);
    const finalPairedIssueActivity = pairedIssueRecentNonSelfCommentBlockReasonSafe(
      pairedIssue.number,
      pairedIssue.reviewedAtMs,
    );
    if (
      preClosePairedIssue.state !== "open" ||
      preClosePairedIssue.item.kind !== "issue" ||
      preClosePairedIssue.item.locked ||
      preClosePairedIssueSource !== pairedIssue.sourceSnapshot ||
      preClosePairedIssueActivity ||
      finalPairedIssue.state !== "open" ||
      finalPairedIssue.item.kind !== "issue" ||
      finalPairedIssue.item.locked ||
      finalPairedIssueSource !== preClosePairedIssueSource ||
      finalPairedIssueActivity
    ) {
      return skip(
        "kept_open",
        `implemented-on-main paired closeout requires linked issue #${pairedIssue.number} to remain unchanged, unlocked, and free of new activity before closing the parent PR`,
      );
    }
    const finalProvenanceRevoked = new Error("final canonical provenance revoked");
    let finalProvenanceBlock: string | null = null;
    try {
      withPairedIssueMutationLease(
        pairedIssue.number,
        () => {
          const postLeasePairedIssue = fetchItem(pairedIssue.number, {
            bypassGenerationCache: true,
          });
          const postLeasePairedIssueSource = pairedIssueSourceSnapshot(pairedIssue.number);
          const postLeasePairedIssueActivity = pairedIssueRecentNonSelfCommentBlockReasonSafe(
            pairedIssue.number,
            pairedIssue.reviewedAtMs,
          );
          if (
            postLeasePairedIssue.state !== "open" ||
            postLeasePairedIssue.item.kind !== "issue" ||
            postLeasePairedIssue.item.locked ||
            postLeasePairedIssueSource !== preClosePairedIssueSource ||
            postLeasePairedIssueActivity
          ) {
            finalProvenanceBlock = `implemented-on-main paired closeout requires linked issue #${pairedIssue.number} to remain unchanged, unlocked, and free of new activity after acquiring its mutation lease`;
            throw finalProvenanceRevoked;
          }
          finalProvenanceBlock = implementedOnMainPullRequestProvenanceApplyBlock(
            getMarkdown(),
            item,
            closeReason,
            pairedIssue.number,
          );
          if (finalProvenanceBlock) throw finalProvenanceRevoked;
          closeItem({
            number: pairedIssue.number,
            kind: "issue",
            reason: linkedIssueCloseReason,
          });
        },
        {
          onOperationCompleted: () => {
            archivePairedIssue(pairedIssue.number);
            pairedStop ||= onPairedIssueClosed(
              { number: pairedIssue.number, action: "closed", reason: pairedIssue.reason },
              false,
            );
            logProgress(`linked issue #${pairedIssue.number}: ${pairedIssue.reason}`);
          },
        },
      );
    } catch (error) {
      if (error !== finalProvenanceRevoked) throw error;
      deferPairedIssueForThisRun(pairedIssue.number);
      return skip(
        "kept_open",
        finalProvenanceBlock ??
          "implemented-on-main close could not revalidate current GitHub provenance",
      );
    }
  }
  let stop = false;
  let finalParentGuardFlow: ApplyCloseFlow | null = null;
  const finalAfterPairedCloseFreshnessBlock = postProofFreshnessBlock();
  if (finalAfterPairedCloseFreshnessBlock) {
    finalParentGuardFlow = markChangedSinceReview(finalAfterPairedCloseFreshnessBlock)
      ? "stop"
      : "next";
  } else {
    const finalAfterPairedCloseCoveringFreshnessBlock = postProofCoveringPrFreshnessBlock();
    if (finalAfterPairedCloseCoveringFreshnessBlock) {
      finalParentGuardFlow = skip(
        finalAfterPairedCloseCoveringFreshnessBlock.actionTaken,
        finalAfterPairedCloseCoveringFreshnessBlock.reason,
      );
    } else {
      const finalParentMutationLeaseBlockReason = currentApplyMutationLeaseBlockReason();
      if (finalParentMutationLeaseBlockReason) {
        finalParentGuardFlow = skipLease(finalParentMutationLeaseBlockReason);
      } else {
        if (closeReason === "oversized_pull_request") {
          let block: string | null;
          try {
            block = oversizedPullRequestLiveBlockReason(
              parseOversizedPullRequestEvidence(
                frontMatterValue(getMarkdown(), "oversized_pull_request"),
              ),
              ghJson(["api", `repos/${repo}/pulls/${number}`]),
            );
          } catch (error) {
            block = `oversized PR final revalidation failed: ${error instanceof Error ? error.message : String(error)}`;
          }
          if (block) return skip("kept_open", block);
          const activityBlock = options.oversizedActivityBlock
            ? options.oversizedActivityBlock()
            : "missing metadata activity receipt";
          if (activityBlock) return skip("kept_open", activityBlock);
        }
        closeItem({ number, kind: item.kind, reason: closeReason });
        let markdown = replaceSectionValue(
          getMarkdown(),
          REVIEW_SECTIONS.closeComment,
          reviewComment,
        );
        markdown = replaceFrontMatterValue(markdown, "close_comment_sha256", sha256(reviewComment));
        markdown = replaceFrontMatterValue(markdown, "action_taken", "closed");
        markdown = replaceFrontMatterValue(markdown, "applied_at", new Date().toISOString());
        markdown = replaceFrontMatterValue(markdown, "apply_checked_at", new Date().toISOString());
        setMarkdown(markdown);
        archiveClosed(markdown);
        stop = onClosed(
          {
            number,
            action: "closed",
            reason: [closeReasonText(closeReason), closeAppliedComment?.reason]
              .filter(Boolean)
              .join("; "),
            ...(emitEventApplyProof ? { terminalStateVerified: true } : {}),
          },
          false,
        );
        if (
          closeReason === "oversized_pull_request" ||
          closeReason === "author_pr_budget_exceeded"
        ) {
          options.finalizeCloseNotice?.();
        }
      }
    }
  }
  if (finalParentGuardFlow) return pairedStop ? "stop" : finalParentGuardFlow;
  let postCloseRuntimeYieldReason: string | null = null;
  try {
    ensureRuntimeDelayFits(closeDelayMs, "before close delay");
    sleepMs(closeDelayMs);
  } catch (error) {
    if (!(error instanceof GitHubRuntimeBudgetError)) throw error;
    postCloseRuntimeYieldReason = error.reason;
  }

  if (postCloseRuntimeYieldReason) {
    runtimeBudget.onYield?.(postCloseRuntimeYieldReason, false);
    return "yield";
  }
  return stop || pairedStop ? "stop" : "next";
}
