import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import { trimMiddle } from "./clawsweeper-text.js";
import type { AcquiredReviewStartLease, Item } from "./clawsweeper-types.js";
import { GitHubRateLimitError } from "./github-retry.js";
import { freshExactHeadReviewStartLease } from "./repair/comment-router/admission.js";
import { generationReadKey, type LiveReadGeneration } from "./live-read-generation.js";
import { asRecord } from "./value-coerce.js";
import { frontMatterValue } from "./report-front-matter.js";
import { reviewLeaseRevisionFromReport } from "./clawsweeper-record-metadata.js";
import { sha256 } from "./content-hash.js";
import { reviewBodyWithoutPreflight } from "./review-preflight-body.js";

export const PULL_CLOSED_DURING_APPLY = "pull request closed during apply";
class PullChangedDuringApply extends Error {}

type ActiveApplyMutationLease = { itemNumber: number; lease: AcquiredReviewStartLease } | null;

type ReadinessCheck = (
  pull: Record<string, unknown>,
  comment: Record<string, unknown> | undefined,
) => string | null;

type ApplyLeaseGuardDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "ghJson"
  | "GitHubRuntimeBudgetError"
  | "issueReviewCommentState"
  | "liveIssueSourceRevision"
  | "PATCHABLE_REVIEW_COMMENT_AUTHORS"
  | "postReviewStartStatusComment"
  | "shouldPreserveReviewStartLease"
  | "targetRepo"
> & {
  canonicalBoundStaleReviewReason: (
    markdown: string,
    comment: Record<string, unknown> | undefined,
    liveLease?: AcquiredReviewStartLease | null,
  ) => string | null;
  closeDelayMs: number;
  currentReviewActivityBlock: () => string | null;
  dryRun: boolean;
  getActiveApplyMutationLease: () => ActiveApplyMutationLease;
  expectedPullState?: () => string;
  initialReviewHeadSha: string;
  initialPullBodySha256?: string | null;
  item: Item;
  liveReadGeneration?: LiveReadGeneration;
  markdownBeforeApplyDecisionMutations: string;
  number: number;
  reportReviewRevision: string | null;
  requiresApplyMutationLease: boolean;
  /** Post apply's own lease at the first item write instead of before the decision. */
  deferLeasePost?: boolean;
  setActiveApplyMutationLease: (lease: ActiveApplyMutationLease) => void;
};

export function createApplyLeaseGuards({
  canonicalBoundStaleReviewReason,
  closeDelayMs,
  currentReviewActivityBlock,
  dryRun,
  getActiveApplyMutationLease,
  ghJson,
  GitHubRuntimeBudgetError,
  expectedPullState = () => "open",
  initialReviewHeadSha,
  initialPullBodySha256,
  issueReviewCommentState,
  item,
  liveReadGeneration,
  liveIssueSourceRevision,
  markdownBeforeApplyDecisionMutations,
  number,
  PATCHABLE_REVIEW_COMMENT_AUTHORS,
  postReviewStartStatusComment,
  reportReviewRevision,
  requiresApplyMutationLease,
  deferLeasePost = false,
  setActiveApplyMutationLease,
  shouldPreserveReviewStartLease,
  targetRepo,
}: ApplyLeaseGuardDependencies) {
  const reviewStartLeaseStateForComments = (
    leaseComments: Record<string, unknown>[],
    reviewComment: Record<string, unknown> | undefined,
    headSha: string,
    held?: AcquiredReviewStartLease,
  ) => {
    const lease = freshExactHeadReviewStartLease({
      comments: leaseComments,
      itemNumber: number,
      headSha,
      trustedAuthors: new Set(
        [...PATCHABLE_REVIEW_COMMENT_AUTHORS].map((author) => author.toLowerCase()),
      ),
    });
    const preserve = Boolean(
      !held &&
      lease &&
      shouldPreserveReviewStartLease({
        currentHeadSha: headSha,
        reportHeadSha:
          reviewLeaseRevisionFromReport(markdownBeforeApplyDecisionMutations) ?? undefined,
        reportLeaseOwner: frontMatterValue(
          markdownBeforeApplyDecisionMutations,
          "review_lease_owner",
        ),
        reportLeaseCommentId: frontMatterValue(
          markdownBeforeApplyDecisionMutations,
          "review_lease_comment_id",
        ),
        leaseOwner: lease.owner,
        leaseCommentId: lease.commentId,
      }),
    );
    // A matching report tuple deliberately returns `preserve: false`: the exact publisher
    // adopts that completed review lease as its mutation lock. Any different or incomplete
    // live lease remains preserved and blocks the older artifact.
    return {
      comment: reviewComment,
      currentLease:
        lease?.owner && lease.commentId !== null
          ? { owner: lease.owner, commentId: lease.commentId, headSha }
          : null,
      leaseComments,
      headSha,
      lease,
      preserve,
      blockReason:
        held &&
        (lease?.owner !== held.owner ||
          lease.commentId !== held.commentId ||
          held.headSha !== headSha)
          ? `apply mutation lease ${held.commentId} is no longer the elected ${item.kind === "pull_request" ? "same-head" : "same-revision"} lease`
          : null,
    };
  };

  const fetchLiveReviewRevision = () => {
    if (item.kind !== "pull_request") {
      const sha = liveIssueSourceRevision(
        number,
        liveReadGeneration
          ? { liveReadGeneration, bypassGenerationCache: true }
          : { bypassGenerationCache: true },
      );
      return { sha, pull: undefined };
    }
    const args = ["api", `repos/${targetRepo()}/pulls/${number}`];
    const pull = asRecord(
      liveReadGeneration
        ? liveReadGeneration.read(generationReadKey("json", args), () => ghJson<unknown>(args), {
            bypassGenerationCache: true,
          })
        : ghJson<unknown>(args),
    );
    const expected = expectedPullState();
    if (expected === "open" && pull.state === "closed")
      throw new PullChangedDuringApply(PULL_CLOSED_DURING_APPLY);
    if (pull.state !== expected) {
      throw new Error(`expected PR to be ${expected}, live state is ${String(pull.state)}`);
    }
    if (
      expected === "open" &&
      initialPullBodySha256 &&
      sha256(typeof pull.body === "string" ? reviewBodyWithoutPreflight(pull.body) : "") !==
        initialPullBodySha256
    ) {
      throw new PullChangedDuringApply("PR body changed since context capture");
    }
    const sha = asRecord(pull.head).sha;
    if (typeof sha !== "string" || !sha.trim()) throw new Error("live PR head SHA unavailable");
    return { sha: sha.trim().toLowerCase(), pull };
  };

  const readLeaseState = (
    held?: AcquiredReviewStartLease,
    reviewActivityChecked = false,
    checkReadiness?: ReadinessCheck,
  ) => {
    const blocked = {
      comment: undefined,
      comments: [] as Record<string, unknown>[],
      leaseComments: [],
      headSha: "",
      lease: null,
      currentLease: null,
      preserve: false,
      incomplete: false,
    };
    try {
      if (held && !reviewActivityChecked) {
        const blockReason = currentReviewActivityBlock();
        if (blockReason) return { ...blocked, blockReason };
      }
      const { sha: before, pull } = fetchLiveReviewRevision();
      const {
        reviewComment: comment,
        comments,
        leaseComments,
      } = issueReviewCommentState(
        number,
        [],
        liveReadGeneration
          ? { liveReadGeneration, bypassGenerationCache: true }
          : { bypassGenerationCache: true },
      );
      // Loading uncached review context can take long enough for the PR to merge.
      let staleReason = held
        ? (canonicalBoundStaleReviewReason(markdownBeforeApplyDecisionMutations, comment, held) ??
          (checkReadiness && pull ? checkReadiness(pull, comment) : null))
        : null;
      const { sha: headSha, pull: after } = fetchLiveReviewRevision();
      const incomplete = !before || !headSha;
      const changed = incomplete || before !== headSha || headSha !== initialReviewHeadSha;
      const issueDrift =
        item.kind === "issue" &&
        (held ? reportReviewRevision !== null : Boolean(reportReviewRevision)) &&
        headSha !== reportReviewRevision;
      if (changed || issueDrift) {
        const subject = item.kind === "pull_request" ? "PR head" : "issue source revision";
        return {
          ...blocked,
          comment,
          comments,
          leaseComments,
          headSha,
          incomplete,
          blockReason: held
            ? `${subject} changed while holding the apply mutation lease`
            : changed
              ? `${subject} changed since context capture or during the apply-time review lease check; next apply will retry`
              : `live issue source revision ${headSha} differs from reviewed revision ${reportReviewRevision}`,
        };
      }
      const state = reviewStartLeaseStateForComments(leaseComments, comment, headSha, held);
      if (checkReadiness && pull) {
        const beforeBase = asRecord(pull.base);
        const afterBase = asRecord(after?.base);
        if (!beforeBase.ref || !afterBase.ref || !beforeBase.sha || !afterBase.sha)
          staleReason = "PR revision unavailable";
        else if (beforeBase.ref !== afterBase.ref || beforeBase.sha !== afterBase.sha)
          staleReason = "PR base or evaluated revision changed since review";
        else if (pull.merge_commit_sha !== after?.merge_commit_sha)
          staleReason =
            pull.merge_commit_sha && after?.merge_commit_sha
              ? "PR base or evaluated revision changed since review"
              : "PR revision unavailable";
      }
      return {
        ...state,
        comments,
        incomplete: false,
        blockReason: state.blockReason ?? staleReason,
      };
    } catch (error) {
      if (error instanceof GitHubRuntimeBudgetError || error instanceof GitHubRateLimitError)
        throw error;
      const detail = trimMiddle(
        (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " "),
        180,
      );
      const check = held ? "apply mutation lease verification" : "apply-time review lease check";
      return {
        ...blocked,
        incomplete: !(error instanceof PullChangedDuringApply),
        blockReason:
          error instanceof PullChangedDuringApply
            ? error.message
            : `${check} failed; next apply will retry: ${detail}`,
      };
    }
  };

  const refreshReviewStartLeaseState = () => readLeaseState();
  const activateApplyMutationLease = (lease: AcquiredReviewStartLease) => {
    setActiveApplyMutationLease({ itemNumber: number, lease });
    const { blockReason, incomplete } = readLeaseState(lease);
    return blockReason ? { blockReason, incomplete } : null;
  };

  // Posting apply's own lease comment is deferred until the first item write: deleting it
  // later moves the item's updated_at with no live trace, and GitHub reads back the old
  // value right after the delete, so a visit that writes nothing must not post one.
  // openclaw/openclaw#196836 was re-reviewed hourly because every kept_open visit did.
  let deferredLeaseHeadSha: string | null = null;
  const acquireApplyMutationLease = (
    leaseState: ReturnType<typeof refreshReviewStartLeaseState>,
  ) => {
    if (dryRun || !requiresApplyMutationLease) return null;
    if (leaseState.lease && !leaseState.preserve) {
      const { owner, commentId } = leaseState.lease;
      if (!owner || commentId === null) {
        return {
          blockReason: "matching review lease lacks a server-confirmed owner and comment id",
          incomplete: false,
        };
      }
      return activateApplyMutationLease({ owner, commentId, headSha: leaseState.headSha });
    }
    if (deferLeasePost) {
      deferredLeaseHeadSha = leaseState.headSha;
      return null;
    }
    return postApplyMutationLease(leaseState.headSha);
  };

  const postApplyMutationLease = (headSha: string) => {
    const posted = postReviewStartStatusComment({
      item,
      headSha,
      reviewTimeoutMs: Math.max(5 * 60 * 1000, closeDelayMs + 60 * 1000),
      position: 1,
      total: 1,
      shardIndex: 1,
      shardCount: 1,
      purpose: "apply",
    });
    if (posted.status !== "posted") {
      return {
        blockReason: `${item.kind === "pull_request" ? "same-head" : "same-revision"} ClawSweeper lease was acquired concurrently`,
        incomplete: false,
      };
    }
    return activateApplyMutationLease(posted.lease);
  };

  const currentApplyMutationLeaseBlockReason = (checkReadiness?: ReadinessCheck): string | null => {
    const reviewActivityBlock = currentReviewActivityBlock();
    if (reviewActivityBlock) return reviewActivityBlock;
    if (dryRun || !requiresApplyMutationLease) return null;
    const active = getActiveApplyMutationLease();
    // A deferred lease is posted by the mutation runner right before the first write.
    if ((!active || active.itemNumber !== number) && deferredLeaseHeadSha !== null) return null;
    if (!active || active.itemNumber !== number) return "apply mutation lease is not held";
    // The live two-read activity barrier above already ran for this boundary;
    // repeating it back to back would only add two GraphQL round trips.
    return readLeaseState(active.lease, true, checkReadiness).blockReason;
  };

  const postDeferredApplyMutationLease = (): string | null => {
    if (deferredLeaseHeadSha === null) return null;
    const headSha = deferredLeaseHeadSha;
    deferredLeaseHeadSha = null;
    return postApplyMutationLease(headSha)?.blockReason ?? null;
  };

  return {
    acquireApplyMutationLease,
    currentApplyMutationLeaseBlockReason,
    postDeferredApplyMutationLease,
    refreshReviewStartLeaseState,
  };
}
