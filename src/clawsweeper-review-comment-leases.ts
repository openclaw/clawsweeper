import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  AcquiredReviewStartLease,
  ExactReviewQueueAuthority,
  GitHubRuntimeBudget,
  Item,
  ReviewStartStatusCommentOptions,
  ReviewStartStatusCommentResult,
} from "./clawsweeper-types.js";
import { UserFacingCommandError } from "./command.js";
import {
  expiredReviewStartStatusLeases,
  freshExactHeadReviewStartLease,
  supersededReviewStartStatusLeases,
} from "./repair/comment-router/admission.js";
import { GitHubRuntimeBudgetError, withGitHubRuntimeBudget } from "./clawsweeper-github-runtime.js";
import { ghObservedMutationCommand } from "./clawsweeper-github-execution.js";
import { heldReviewStartStatusCommentResult } from "./clawsweeper-review-lease.js";
import {
  clearInPlaceReviewStartStatus,
  hasReviewStartLeaseCommentMarker,
  trailingHtmlComments,
} from "./review-comment-markers.js";
import { reviewCommentMarker } from "./clawsweeper-review-comment-identity.js";
import { targetRepo } from "./repository-profiles.js";
import {
  renderReviewStartStatusComment,
  issueReviewCommentState,
  losslessReviewComment,
  commentId,
  commentBody,
  PATCHABLE_REVIEW_COMMENT_AUTHORS,
  canPatchReviewComment,
  durableReviewVersion,
  isCodexReviewCommentBody,
  withQuietReviewStartStatusLease,
  identitylessPublicationFallback,
} from "./clawsweeper-review-comment-state.js";
import {
  DURABLE_REVIEW_COMMENT_MAX_BYTES,
  writeCommentPayload,
  reviewCommentFromMutationResponse,
  upsertReviewComment,
} from "./clawsweeper-review-comment-publication.js";

export class ReviewLeaseSupersededError extends Error {
  constructor() {
    super("Exact-review queue authority is no longer active; completing as superseded.");
    this.name = "ReviewLeaseSupersededError";
  }
}
export function reviewStartLeaseOwner(comment: Record<string, unknown> | undefined): string | null {
  const body = commentBody(comment) ?? "";
  const match = (trailingHtmlComments(body).at(-2) ?? "").match(
    /^<!--\s*clawsweeper-review-status:started\b([^>]*)-->$/i,
  );
  return match?.[1]?.match(/\bowner=([^\s>]+)/i)?.[1] ?? null;
}

function newReviewStartLeaseOwner(): string {
  const runId = String(process.env.GITHUB_RUN_ID ?? "").trim();
  const runAttempt = String(process.env.GITHUB_RUN_ATTEMPT ?? "").trim();
  if (/^[1-9]\d*$/.test(runId) && /^[1-9]\d*$/.test(runAttempt)) {
    return `github-run-${runId}-${runAttempt}`;
  }
  return randomUUID();
}

export function exactReviewQueueAuthorityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ExactReviewQueueAuthority | null {
  const raw = {
    queueUrl: String(env.EXACT_REVIEW_QUEUE_URL ?? "")
      .trim()
      .replace(/\/$/, ""),
    itemKey: String(env.EXACT_REVIEW_ITEM_KEY ?? "").trim(),
    leaseId: String(env.EXACT_REVIEW_LEASE_ID ?? "").trim(),
    leaseRevision: String(env.EXACT_REVIEW_LEASE_REVISION ?? "").trim(),
    claimGeneration: String(env.EXACT_REVIEW_CLAIM_GENERATION ?? "").trim(),
    runId: String(env.GITHUB_RUN_ID ?? "").trim(),
    runAttempt: String(env.GITHUB_RUN_ATTEMPT ?? "").trim(),
    sourceHeadSha: String(env.EXACT_REVIEW_SOURCE_HEAD_SHA ?? "")
      .trim()
      .toLowerCase(),
  };
  if (
    ![raw.queueUrl, raw.itemKey, raw.leaseId, raw.leaseRevision, raw.claimGeneration].some(Boolean)
  ) {
    return null;
  }

  let queueUrl: URL;
  try {
    queueUrl = new URL(raw.queueUrl);
  } catch {
    throw new UserFacingCommandError("EXACT_REVIEW_QUEUE_URL must be an HTTP(S) URL.");
  }
  const leaseRevision = Number(raw.leaseRevision);
  const claimGeneration = Number(raw.claimGeneration);
  const runAttempt = Number(raw.runAttempt);
  if (
    !["http:", "https:"].includes(queueUrl.protocol) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/.test(raw.itemKey) ||
    !/^[A-Za-z0-9._:-]{1,200}$/.test(raw.leaseId) ||
    !Number.isSafeInteger(leaseRevision) ||
    leaseRevision < 1 ||
    !Number.isSafeInteger(claimGeneration) ||
    claimGeneration < 1 ||
    !/^[1-9]\d{0,29}$/.test(raw.runId) ||
    !Number.isSafeInteger(runAttempt) ||
    runAttempt < 1 ||
    (raw.sourceHeadSha !== "" && !/^[0-9a-f]{40}$/.test(raw.sourceHeadSha))
  ) {
    throw new UserFacingCommandError("Exact-review queue authority context is incomplete.");
  }
  return {
    queueUrl: queueUrl.toString().replace(/\/$/, ""),
    itemKey: raw.itemKey,
    leaseId: raw.leaseId,
    leaseRevision,
    claimGeneration,
    runId: raw.runId,
    runAttempt,
    sourceHeadSha: raw.sourceHeadSha || null,
  };
}

function assertExactReviewQueueAuthority(authority: ExactReviewQueueAuthority): void {
  const payload = JSON.stringify({
    item_key: authority.itemKey,
    lease_id: authority.leaseId,
    lease_revision: authority.leaseRevision,
    claim_generation: authority.claimGeneration,
    run_id: authority.runId,
    run_attempt: authority.runAttempt,
    ...(authority.sourceHeadSha ? { source_head_sha: authority.sourceHeadSha } : {}),
  });
  const result = spawnSync(
    "curl",
    [
      "--silent",
      "--show-error",
      "--connect-timeout",
      "5",
      "--max-time",
      "20",
      "--output",
      "/dev/null",
      "--write-out",
      "%{http_code}",
      "--request",
      "POST",
      "--header",
      "content-type: application/json",
      "--data-binary",
      payload,
      `${authority.queueUrl}/internal/exact-review/heartbeat`,
    ],
    { encoding: "utf8" },
  );
  const httpStatus = result.stdout?.trim();
  if (result.status === 0 && httpStatus === "200") return;
  if (result.status === 0 && httpStatus === "409") throw new ReviewLeaseSupersededError();
  throw new Error(
    `exact-review queue authority unavailable (${result.status === 0 ? `HTTP ${httpStatus}` : "transport failure"}); retry required`,
  );
}

export function freshDedicatedReviewStartLeases(options: {
  comments: Record<string, unknown>[];
  itemNumber: number;
  headSha: string;
  nowMs: number;
}): Array<{
  comment: Record<string, unknown>;
  startedAt: string;
  expiresAt: string;
  owner: string | null;
  commentId: number | null;
}> {
  const trustedAuthors = new Set(
    [...PATCHABLE_REVIEW_COMMENT_AUTHORS].map((author) => author.toLowerCase()),
  );
  return options.comments
    .map((comment) => {
      const lease = freshExactHeadReviewStartLease({
        comments: [comment],
        itemNumber: options.itemNumber,
        headSha: options.headSha,
        trustedAuthors,
        nowMs: options.nowMs,
      });
      return lease ? { comment, ...lease } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left, right) => {
      if (left.commentId === right.commentId) return 0;
      const winner = freshExactHeadReviewStartLease({
        comments: [left.comment, right.comment],
        itemNumber: options.itemNumber,
        headSha: options.headSha,
        trustedAuthors,
        nowMs: options.nowMs,
      });
      return winner?.commentId === commentId(left.comment) ? -1 : 1;
    });
}

export function postReviewStartStatusComment(
  options: {
    item: Item;
    headSha?: string;
    reviewTimeoutMs: number;
    position: number;
    total: number;
    shardIndex: number;
    shardCount: number;
    purpose?: ReviewStartStatusCommentOptions["purpose"];
    leaseCleanupBudget?: GitHubRuntimeBudget;
    queueAuthority?: ExactReviewQueueAuthority | null;
    allowSupersededLeaseCleanup?: boolean;
    backgroundReview?: boolean;
  },
  readLiveReviewRevision: (item: Item) => string,
): ReviewStartStatusCommentResult {
  const startedAtMs = Date.now();
  const leaseOwner = newReviewStartLeaseOwner();
  const leaseOptions: ReviewStartStatusCommentOptions = {
    number: options.item.number,
    kind: options.item.kind,
    title: options.item.title,
    ...(options.headSha ? { headSha: options.headSha } : {}),
    startedAt: new Date(startedAtMs).toISOString(),
    leaseExpiresAt: new Date(startedAtMs + options.reviewTimeoutMs + 10 * 60 * 1000).toISOString(),
    leaseOwner,
    position: options.position,
    total: options.total,
    shardIndex: options.shardIndex,
    shardCount: options.shardCount,
    purpose: options.purpose ?? "review",
  };
  const normalizedHead = String(options.headSha ?? "")
    .trim()
    .toLowerCase();
  // Reject a stale queue owner before public comments or expired-lease cleanup.
  if (options.queueAuthority) assertExactReviewQueueAuthority(options.queueAuthority);
  const initialState = issueReviewCommentState(options.item.number);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(normalizedHead)) {
    throw new Error(
      `cannot acquire a review lease without the current item revision for #${options.item.number}`,
    );
  }
  const initialLease = freshDedicatedReviewStartLeases({
    comments: initialState.leaseComments,
    itemNumber: options.item.number,
    headSha: normalizedHead,
    nowMs: startedAtMs,
  })[0];
  if (initialLease) {
    const id = commentId(initialLease.comment);
    if (options.queueAuthority && initialLease.owner === leaseOwner && id !== null) {
      const acquired = { owner: leaseOwner, commentId: id, headSha: normalizedHead };
      confirmQueueAuthority(acquired);
      return {
        status: "posted",
        lease: { ...acquired, comment: initialLease.comment },
        didMutate: true,
      };
    }
    return heldReviewStartStatusCommentResult(initialLease.expiresAt, false);
  }
  reapExpiredDedicatedReviewStartLeases(
    options.item.number,
    initialState.dedicatedLeaseComments,
    startedAtMs,
  );
  let durable = initialState.reviewComment;
  // Queue ownership serializes updates to an existing id; uncoordinated
  // callers still need a fresh server id for the competing-POST election.
  let quiet =
    (options.purpose === "oversized" ||
      (options.backgroundReview && options.purpose !== "apply")) &&
    options.queueAuthority &&
    canPatchReviewComment(durable) &&
    (commentId(durable) ?? 0) > 0 &&
    (durableReviewVersion(durable, options.item.number) !== null ||
      isCodexReviewCommentBody(commentBody(durable) ?? "")) &&
    !identitylessPublicationFallback(options.item.number, durable);
  let body = renderReviewStartStatusComment(
    leaseOptions,
    process.env.REVIEW_ACKNOWLEDGEMENT_COMMENT_ID,
  );
  if (quiet) {
    durable = losslessReviewComment(commentId(durable)!);
    // Revalidate the raw GET, including a lease installed since the list read.
    if (
      !durable ||
      !(
        durableReviewVersion(durable, options.item.number) !== null ||
        isCodexReviewCommentBody(commentBody(durable)!)
      ) ||
      identitylessPublicationFallback(options.item.number, durable)
    ) {
      throw new Error("durable review changed before in-place lease acquisition; retry required");
    }
    const competing = freshDedicatedReviewStartLeases({
      comments: [durable],
      itemNumber: options.item.number,
      headSha: normalizedHead,
      nowMs: Date.now(),
    })[0];
    if (competing) return heldReviewStartStatusCommentResult(competing.expiresAt, false);
    const combined = withQuietReviewStartStatusLease(commentBody(durable)!, leaseOptions);
    quiet = Buffer.byteLength(combined, "utf8") <= DURABLE_REVIEW_COMMENT_MAX_BYTES;
    if (quiet) {
      body = combined;
      assertExactReviewQueueAuthority(options.queueAuthority!);
    }
  }
  let created: Record<string, unknown> | undefined;
  if (quiet) {
    created = upsertReviewComment(options.item.number, body, durable, undefined, {
      suppressAutomationMarkers: true,
    });
  } else {
    // Other callers need distinct server ids for their competing-POST election.
    const createArgs = [
      "api",
      `repos/${targetRepo()}/issues/${options.item.number}/comments`,
      "--method",
      "POST",
      "--input",
      writeCommentPayload(options.item.number, body),
    ];
    try {
      created = reviewCommentFromMutationResponse(
        ghObservedMutationCommand({
          identity: `review_lease_post:${options.item.number}:${leaseOwner}`,
          args: createArgs,
        }),
        createArgs,
      );
    } catch (error) {
      if (error instanceof GitHubRuntimeBudgetError && options.leaseCleanupBudget) {
        const number = options.item.number;
        try {
          withGitHubRuntimeBudget(options.leaseCleanupBudget, () => {
            const matching = issueReviewCommentState(number).dedicatedLeaseComments.find(
              (comment) => commentBody(comment) === body,
            );
            const id = commentId(matching);
            if (matching && id !== null) {
              const lease = { owner: leaseOwner, commentId: id };
              deleteOwnedReviewStartPlaceholder(number, lease, matching);
            }
          });
        } catch (cleanupError) {
          console.error(`[apply] lease cleanup failed for #${number}: ${String(cleanupError)}`);
        }
      }
      throw error;
    }
  }
  const createdCommentId = commentId(created);
  if (createdCommentId === null) {
    throw new Error(
      `could not identify the created review lease comment for #${options.item.number}; retry required`,
    );
  }
  const acquired = { owner: leaseOwner, commentId: createdCommentId, headSha: normalizedHead };
  if (options.purpose === "apply" && !options.queueAuthority && created) {
    return { status: "posted", lease: { ...acquired, comment: created }, didMutate: true };
  }
  const confirmedState = issueReviewCommentState(options.item.number);
  const confirmed = freshDedicatedReviewStartLeases({
    comments: confirmedState.leaseComments,
    itemNumber: options.item.number,
    headSha: normalizedHead,
    nowMs: Date.now(),
  });
  if (confirmed.length === 0) {
    deleteOwnedDedicatedReviewStartLease(options.item.number, acquired);
    throw new Error(
      `could not confirm the review lease comment for #${options.item.number}; retry required`,
    );
  }
  const winner = confirmed[0];
  if (!winner) {
    deleteOwnedDedicatedReviewStartLease(options.item.number, acquired);
    throw new Error(
      `could not identify the winning review lease for #${options.item.number}; retry required`,
    );
  }
  if (
    commentId(winner.comment) !== createdCommentId ||
    reviewStartLeaseOwner(winner.comment) !== leaseOwner
  ) {
    deleteOwnedDedicatedReviewStartLease(options.item.number, acquired);
    return heldReviewStartStatusCommentResult(winner.expiresAt, true);
  }
  if (options.queueAuthority) {
    const authoritativeHead = confirmQueueAuthority(acquired);
    // The candidate snapshot predates both authority checks. A newer worker
    // cannot be selected by a stale caller: if its lease is already present,
    // the live revision/queue tuple has moved; if it starts later, it is absent
    // from this immutable snapshot.
    if (options.allowSupersededLeaseCleanup) {
      reapSupersededDedicatedReviewStartLeases(
        options.item.number,
        confirmedState.dedicatedLeaseComments,
        normalizedHead,
        authoritativeHead,
      );
    } else if (
      readLiveReviewRevision(
        options.item.kind === "pull_request"
          ? options.item
          : { ...options.item, kind: "pull_request" },
      ) !== normalizedHead
    ) {
      deleteOwnedDedicatedReviewStartLease(options.item.number, acquired);
      throw new Error(
        `review revision changed while reserving #${options.item.number}; retry required`,
      );
    }
  }
  return {
    status: "posted",
    lease: { ...acquired, comment: winner.comment },
    didMutate: true,
  };

  function confirmQueueAuthority(lease: AcquiredReviewStartLease): string {
    const authoritativeHead = readLiveReviewRevision(options.item);
    try {
      if (authoritativeHead !== normalizedHead) throw new ReviewLeaseSupersededError();
      assertExactReviewQueueAuthority(options.queueAuthority!);
    } catch (error) {
      // Keep our lease on transport failure so this run retries the check,
      // not the public POST. A definitive loss of ownership releases it.
      if (error instanceof ReviewLeaseSupersededError) {
        deleteOwnedDedicatedReviewStartLease(options.item.number, lease);
      }
      throw error;
    }
    return authoritativeHead;
  }
}

// The caller supplies the current comment read from GitHub. Command acknowledgements
// and completed review comments have their own lifetimes.
export function deleteOwnedReviewStartPlaceholder(
  itemNumber: number,
  lease: Pick<AcquiredReviewStartLease, "commentId" | "owner">,
  comment: Record<string, unknown>,
): boolean {
  const body = commentBody(comment) ?? "";
  if (
    commentId(comment) !== lease.commentId ||
    reviewStartLeaseOwner(comment) !== lease.owner ||
    /<!--\s*clawsweeper-command-(?:ack|status):/i.test(body)
  )
    return false;
  if (!hasReviewStartLeaseCommentMarker(body, itemNumber)) return false;
  if (body.trimEnd().endsWith(reviewCommentMarker(itemNumber))) return false;
  ghObservedMutationCommand({
    identity: `review_lease_delete:${itemNumber}:${lease.commentId}`,
    args: ["api", `repos/${targetRepo()}/issues/comments/${lease.commentId}`, "--method", "DELETE"],
  });
  return true;
}

export function deleteOwnedDedicatedReviewStartLease(
  itemNumber: number,
  lease: AcquiredReviewStartLease,
  options: { throwOnError?: boolean } = {},
): boolean {
  try {
    let matching = issueReviewCommentState(itemNumber).leaseComments.find(
      (comment) =>
        commentId(comment) === lease.commentId &&
        reviewStartLeaseOwner(comment) === lease.owner &&
        (commentBody(comment) ?? "").includes(`sha=${lease.headSha}`),
    );
    if (!matching) return false;
    if (/<!--\s*clawsweeper-command-(?:ack|status):/i.test(commentBody(matching) ?? "")) {
      return false;
    }
    if (
      clearInPlaceReviewStartStatus(commentBody(matching)!, itemNumber) !== commentBody(matching)
    ) {
      matching = losslessReviewComment(lease.commentId);
      if (
        !matching ||
        reviewStartLeaseOwner(matching) !== lease.owner ||
        !(commentBody(matching) ?? "").includes(`sha=${lease.headSha}`)
      )
        return false;
    }
    const body = commentBody(matching)!;
    const cleared = clearInPlaceReviewStartStatus(body, itemNumber);
    if (cleared !== body) {
      upsertReviewComment(
        itemNumber,
        cleared,
        matching,
        `review_lease_release:${itemNumber}:${lease.commentId}`,
        { suppressAutomationMarkers: true },
      );
      return true;
    }
    return deleteOwnedReviewStartPlaceholder(itemNumber, lease, matching);
  } catch (error) {
    if (options.throwOnError) throw error;
    console.error(
      `[review] could not delete owned review lease comment ${lease.commentId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

function reapExpiredDedicatedReviewStartLeases(
  itemNumber: number,
  dedicatedLeaseComments: Record<string, unknown>[],
  nowMs: number,
): void {
  const expired = expiredReviewStartStatusLeases({
    comments: dedicatedLeaseComments,
    itemNumber,
    trustedAuthors: new Set(
      [...PATCHABLE_REVIEW_COMMENT_AUTHORS].map((author) => author.toLowerCase()),
    ),
    nowMs,
  });
  for (const lease of expired) {
    const leaseComment = dedicatedLeaseComments.find(
      (comment) => commentId(comment) === lease.commentId,
    );
    if ((commentBody(leaseComment) ?? "").trimEnd().endsWith(reviewCommentMarker(itemNumber)))
      continue;
    if (/<!--\s*clawsweeper-command-(?:ack|status):/i.test(commentBody(leaseComment) ?? "")) {
      continue;
    }
    try {
      ghObservedMutationCommand({
        identity: `review_lease_reap:${itemNumber}:${lease.commentId}`,
        args: [
          "api",
          `repos/${targetRepo()}/issues/comments/${lease.commentId}`,
          "--method",
          "DELETE",
        ],
      });
      console.error(
        `[review] reaped expired review lease comment ${lease.commentId} for #${itemNumber} (lease expired ${lease.expiresAt})`,
      );
    } catch (error) {
      // A failed reap must never block acquiring the new lease.
      console.error(
        `[review] could not reap expired review lease comment ${lease.commentId} for #${itemNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function reapSupersededDedicatedReviewStartLeases(
  itemNumber: number,
  dedicatedLeaseComments: Record<string, unknown>[],
  currentHeadSha: string,
  authoritativeHeadSha: string,
): void {
  const superseded = supersededReviewStartStatusLeases({
    comments: dedicatedLeaseComments,
    itemNumber,
    headSha: currentHeadSha,
    authoritativeHeadSha,
    trustedAuthors: new Set(
      [...PATCHABLE_REVIEW_COMMENT_AUTHORS].map((author) => author.toLowerCase()),
    ),
  });
  for (const lease of superseded) {
    const leaseComment = dedicatedLeaseComments.find(
      (comment) => commentId(comment) === lease.commentId,
    );
    if ((commentBody(leaseComment) ?? "").trimEnd().endsWith(reviewCommentMarker(itemNumber)))
      continue;
    if (/<!--\s*clawsweeper-command-(?:ack|status):/i.test(commentBody(leaseComment) ?? "")) {
      continue;
    }
    try {
      ghObservedMutationCommand({
        identity: `review_lease_supersede:${itemNumber}:${lease.commentId}`,
        args: [
          "api",
          `repos/${targetRepo()}/issues/comments/${lease.commentId}`,
          "--method",
          "DELETE",
        ],
      });
      console.error(
        `[review] deleted superseded review lease comment ${lease.commentId} for #${itemNumber} (reviewed head ${lease.headSha}, current head ${currentHeadSha})`,
      );
    } catch (error) {
      // A failed cleanup must never block the current revision from acquiring its lease.
      console.error(
        `[review] could not delete superseded review lease comment ${lease.commentId} for #${itemNumber}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
