import {
  LEGACY_FIXED_CLOSE_SKIP_ACTIONS,
  LIVE_RECHECK_CLOSE_GUARD_ACTIONS,
} from "./apply-close-actions.js";
import { CLAWSWEEPER_APP_BOT_LOGINS, CLAWSWEEPER_BOT_LOGINS } from "./clawsweeper-bot-identity.js";
import {
  DEFAULT_REVIEW_CODEX_TIMEOUT_MS,
  PAIR_BLOCKED_CLOSE_ACTIONS,
  REVIEW_START_STATUS_MARKER_PREFIX,
} from "./clawsweeper-policy.js";
import type {
  AcquiredReviewStartLease,
  CloseReason,
  ItemContext,
  PrHandback,
  PullRequestReviewMarkerState,
  ReviewCommentRenderOptions,
  ReviewStartStatusCommentOptions,
} from "./clawsweeper-types.js";
import {
  generationReadKey,
  type LiveReadGeneration,
  type LiveReadOptions,
} from "./live-read-generation.js";
import { normalizeRepo } from "./repository-profiles.js";
import {
  hasReviewStartLeaseCommentMarker,
  reviewStartLeaseCommentMarker,
  trailingHtmlComments,
  validReviewLeaseIdentity,
  clearInPlaceReviewStartStatus,
  OVERSIZED_REVIEW_STATUS,
  REVIEW_STARTED_STATUS,
} from "./review-comment-markers.js";
import { CODE_PASS_WITH_FAILED_CHECKS } from "./clawsweeper-markdown.js";
import { neutralizeReviewControlMarkers } from "./review-history.js";
import { targetRepo } from "./repository-profiles.js";
import { ghPaged } from "./clawsweeper-github-context.js";
import { ghJson } from "./clawsweeper-github-execution.js";
import { reviewCommentBodyDigest } from "./clawsweeper-source-revision.js";
import { parseGitHubItemRef } from "./clawsweeper-decision-parser.js";
import { asRecord } from "./value-coerce.js";

export function normalizeNoopReviewMarkerMetadata(body: string): string {
  // A completed re-review must publish its freshness even when the verdict is unchanged.
  return clearInPlaceReviewStartStatus(body).replace(
    /<!--\s+clawsweeper-(?:review-version|verdict:[^\s>]+|action:[^\s>]+|security:[^\s>]+)\b[^>]*-->/g,
    (marker) => marker.replace(/\s(?:updated_at|lease_owner|lease_comment_id)=[^\s>]+/g, ""),
  );
}
import {
  markerAttributeValue,
  pullHeadShaFromContext,
  reviewCommentMarker,
} from "./clawsweeper-review-comment-identity.js";
import { isIsoTimestamp, parseIsoMs } from "./iso-time.js";
import { reviewVersionFromTail } from "./review-version.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  pullHeadShaFromReport,
  reviewLeaseRevisionFromReport,
} from "./clawsweeper-record-metadata.js";

export function expireReviewStartStatusLease(
  body: string,
  expiresAt: string,
  itemNumber?: number,
): string {
  const trailing = trailingHtmlComments(body);
  const identity =
    /^<!--\s*clawsweeper-(?:review(?:-lease)?|command-review-lease)\s+item=([1-9]\d*)\s*-->$/i.exec(
      trailing.at(-1) ?? "",
    );
  const marker = trailing.at(-2) ?? "";
  if (
    !identity ||
    (itemNumber !== undefined && Number(identity[1]) !== itemNumber) ||
    !/^<!--\s*clawsweeper-review-status:started\b[^>]*-->$/i.test(marker) ||
    /\sitem=(\d+)(?=\s|-->)/.exec(marker)?.[1] !== identity[1]
  )
    return body;
  const rewritten = marker.replace(
    /(\slease_expires_at=)[^\s>]+/,
    (_match, prefix: string) => `${prefix}${expiresAt}`,
  );
  const offset = body.lastIndexOf(marker);
  return body.slice(0, offset) + rewritten + body.slice(offset + marker.length);
}

export function markedReviewCommentBody(number: number, body: string): string {
  return body.includes(reviewCommentMarker(number))
    ? body
    : `${body.trimEnd()}\n\n${reviewCommentMarker(number)}`;
}

function markedReviewStartLeaseCommentBody(number: number, body: string): string {
  const marker = reviewStartLeaseCommentMarker(number);
  return body.includes(marker) ? body : `${body.trimEnd()}\n\n${marker}`;
}

function reviewStartStatusCommentMarker(options: ReviewStartStatusCommentOptions): string {
  const startedAt = options.startedAt ?? new Date().toISOString();
  const startedAtMs = Date.parse(startedAt);
  const leaseExpiresAt =
    options.leaseExpiresAt ??
    new Date(
      (Number.isFinite(startedAtMs) ? startedAtMs : Date.now()) +
        DEFAULT_REVIEW_CODEX_TIMEOUT_MS +
        10 * 60 * 1000,
    ).toISOString();
  const attrs = [
    `item=${markerAttributeValue(String(options.number))}`,
    `sha=${markerAttributeValue(options.headSha ?? "na")}`,
    `started_at=${markerAttributeValue(startedAt)}`,
    `lease_expires_at=${markerAttributeValue(leaseExpiresAt)}`,
    ...(options.leaseOwner ? [`owner=${markerAttributeValue(options.leaseOwner)}`] : []),
    "v=1",
  ].join(" ");
  return `${REVIEW_START_STATUS_MARKER_PREFIX}:started ${attrs} -->`;
}

export function withReviewStartStatusLease(
  body: string,
  options: ReviewStartStatusCommentOptions,
): string {
  return withReviewStartStatusLeaseIdentity(body, options, reviewCommentMarker(options.number));
}

export function withQuietReviewStartStatusLease(
  body: string,
  options: ReviewStartStatusCommentOptions,
): string {
  const clean = markedReviewCommentBody(
    options.number,
    clearInPlaceReviewStartStatus(body, options.number),
  );
  const index = clean.lastIndexOf(reviewCommentMarker(options.number));
  const leased =
    clean.slice(0, index) + reviewStartStatusCommentMarker(options) + "\n\n" + clean.slice(index);
  const status = options.purpose === "oversized" ? OVERSIZED_REVIEW_STATUS : REVIEW_STARTED_STATUS;
  return `${status}\n\n${leased}`;
}

function withReviewStartStatusLeaseIdentity(
  body: string,
  options: ReviewStartStatusCommentOptions,
  reviewMarker: string,
): string {
  const reviewMarkerIndex = body.lastIndexOf(reviewMarker);
  const hasTrailingReviewMarker =
    reviewMarkerIndex >= 0 && !body.slice(reviewMarkerIndex + reviewMarker.length).trim();
  const prefix = (hasTrailingReviewMarker ? body.slice(0, reviewMarkerIndex) : body)
    .trimEnd()
    .replace(/\n*<!--\s*clawsweeper-review-status:started\b[^>]*-->\s*$/i, "")
    .trimEnd();
  return [prefix, reviewStartStatusCommentMarker(options), reviewMarker]
    .filter(Boolean)
    .join("\n\n");
}

export function shouldPreserveReviewStartLease(options: {
  currentHeadSha: string;
  reportHeadSha: string | undefined;
  reportLeaseOwner: string | undefined;
  reportLeaseCommentId: string | undefined;
  leaseOwner: string | null;
  leaseCommentId: number | null;
}): boolean {
  const currentHeadSha = options.currentHeadSha.trim().toLowerCase();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(currentHeadSha)) return true;
  const reportHeadSha = options.reportHeadSha?.trim().toLowerCase();
  if (reportHeadSha !== currentHeadSha) return true;
  const reportLeaseOwner = options.reportLeaseOwner?.trim();
  if (!options.leaseOwner || !reportLeaseOwner || reportLeaseOwner !== options.leaseOwner) {
    return true;
  }
  if (options.leaseCommentId === null) return true;
  const reportLeaseCommentId = Number(options.reportLeaseCommentId);
  return !Number.isInteger(reportLeaseCommentId) || reportLeaseCommentId !== options.leaseCommentId;
}

export function renderReviewStartStatusComment(
  options: ReviewStartStatusCommentOptions,
  acknowledgementCommentId = "",
): string {
  const purpose = options.purpose ?? "review";
  if (purpose === "oversized") {
    return markedReviewStartLeaseCommentBody(
      options.number,
      `${OVERSIZED_REVIEW_STATUS}\n\n${reviewStartStatusCommentMarker(options)}`,
    );
  }
  if (purpose === "review" && /^[1-9]\d*$/.test(acknowledgementCommentId)) {
    return markedReviewStartLeaseCommentBody(
      options.number,
      [
        `[View current review status](https://github.com/${targetRepo()}/pull/${options.number}#issuecomment-${acknowledgementCommentId}).`,
        "<details><summary>Review start event</summary>",
        REVIEW_STARTED_STATUS,
        "</details>",
        reviewStartStatusCommentMarker(options),
      ].join("\n\n"),
    );
  }
  const subject = options.kind === "pull_request" ? "pull request" : "issue";
  const progress =
    Number.isInteger(options.position) && Number.isInteger(options.total)
      ? ` This is item ${options.position}/${options.total} in the current shard.`
      : "";
  const shard =
    Number.isInteger(options.shardIndex) && Number.isInteger(options.shardCount)
      ? ` Shard ${options.shardIndex}/${options.shardCount}.`
      : "";
  const title = neutralizeReviewControlMarkers(options.title.trim());
  const heading =
    purpose === "apply"
      ? title
        ? `I am applying the reviewed decision for this ${subject}: ${title}`
        : `I am applying the reviewed decision for this ${subject}.`
      : title
        ? `I am starting a fresh review of this ${subject}: ${title}`
        : `I am starting a fresh review of this ${subject}.`;
  const body = [
    purpose === "apply"
      ? "ClawSweeper status: applying reviewed decision."
      : "ClawSweeper status: review started.",
    "",
    `${heading}${progress}${shard}`,
    "",
    purpose === "apply"
      ? "This transient lease prevents a newer review from overlapping label, comment, or close mutations."
      : "This temporary status tracks the active review worker. The completed review will appear in the durable ClawSweeper review comment.",
    "",
    "Crustacean status: shell secured, claws on keyboard, evidence pebbles being sorted.",
    "",
    reviewStartStatusCommentMarker(options),
  ].join("\n");
  return markedReviewStartLeaseCommentBody(options.number, body);
}

export function isCodexReviewCommentBody(body: string): boolean {
  return (
    body.startsWith(CODE_PASS_WITH_FAILED_CHECKS) ||
    body.includes("Codex review:") ||
    body.includes("Codex review notes:") ||
    body.includes("Codex Review notes:") ||
    body.includes("Codex automated review:") ||
    body.includes("after Codex review.") ||
    body.includes("after Codex automated review.")
  );
}

export function fetchIssueReviewComments(number: number): Record<string, unknown>[] {
  return ghPaged<unknown>(`repos/${targetRepo()}/issues/${number}/comments`).map(asRecord);
}

function hasExactDurableReviewMarker(number: number, comment: Record<string, unknown>): boolean {
  const body = commentBody(comment);
  return Boolean(body && body.trimEnd().endsWith(reviewCommentMarker(number)));
}

function newestReviewComment(
  number: number,
  comments: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  return [...comments].sort((left, right) => {
    const leftReviewedAt = parseIsoMs(durableReviewVersion(left, number)?.reviewedAt) ?? -1;
    const rightReviewedAt = parseIsoMs(durableReviewVersion(right, number)?.reviewedAt) ?? -1;
    if (leftReviewedAt !== rightReviewedAt) return rightReviewedAt - leftReviewedAt;
    const leftUpdatedAt = parseIsoMs(commentUpdatedAt(left)) ?? -1;
    const rightUpdatedAt = parseIsoMs(commentUpdatedAt(right)) ?? -1;
    if (leftUpdatedAt !== rightUpdatedAt) return rightUpdatedAt - leftUpdatedAt;
    const leftId = commentId(left) ?? -1;
    const rightId = commentId(right) ?? -1;
    if (leftId !== rightId) return rightId - leftId;
    return reviewCommentBodyDigest(commentBody(right) ?? "").localeCompare(
      reviewCommentBodyDigest(commentBody(left) ?? ""),
    );
  })[0];
}

function newestCausalReviewComment(
  number: number,
  comments: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  const causalReviews = comments
    .map((comment) => ({
      comment,
      identity: durableReviewCausalIdentity(comment, number),
    }))
    .filter(
      (
        candidate,
      ): candidate is {
        comment: Record<string, unknown>;
        identity: NonNullable<ReturnType<typeof durableReviewCausalIdentity>>;
      } => candidate.identity !== null,
    );
  const latestLeaseCommentId = causalReviews.reduce(
    (latest, candidate) => Math.max(latest, candidate.identity.leaseCommentId),
    -1,
  );
  const elected = newestReviewComment(
    number,
    causalReviews
      .filter((candidate) => candidate.identity.leaseCommentId === latestLeaseCommentId)
      .map((candidate) => candidate.comment),
  );
  // Quiet reviews reuse the durable id. A strictly later completed cycle on
  // that id can supersede the former POST lease, even though its id is lower.
  const inPlace = causalReviews.filter(
    ({ comment, identity }) => identity.leaseCommentId === commentId(comment),
  );
  return newestReviewComment(
    number,
    [elected, ...inPlace.map(({ comment }) => comment)].filter(
      (comment): comment is Record<string, unknown> => comment !== undefined,
    ),
  );
}

function canonicalMarkedReviewComment(
  number: number,
  comments: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  const fallback = comments
    .filter((comment) => identitylessPublicationFallback(number, comment))
    .sort((left, right) => (commentId(right) ?? -1) - (commentId(left) ?? -1))[0];
  if (!fallback) {
    return newestCausalReviewComment(number, comments) ?? newestReviewComment(number, comments);
  }
  const fallbackCommentId = commentId(fallback);
  if (fallbackCommentId === null) return fallback;
  const supersedingReviews = comments.filter((comment) => {
    const identity = durableReviewCausalIdentity(comment, number);
    return identity !== null && identity.leaseCommentId > fallbackCommentId;
  });
  // Every review lease POST gets a fresh monotonic GitHub comment id. Only
  // a complete review causally started after this POST may clear the veto.
  return newestCausalReviewComment(number, supersedingReviews) ?? fallback;
}

export function selectIssueReviewComment(
  number: number,
  comments: Record<string, unknown>[],
  fallbackBodies: readonly string[] = [],
): Record<string, unknown> | undefined {
  const markedComments = comments.filter((candidate) =>
    hasExactDurableReviewMarker(number, candidate),
  );
  const patchableMarked = canonicalMarkedReviewComment(
    number,
    markedComments.filter(canPatchReviewComment),
  );
  if (patchableMarked) return patchableMarked;
  const marked = newestReviewComment(number, markedComments);
  if (marked) return marked;
  const exactBodies = new Set(fallbackBodies.map((body) => body.trim()).filter(Boolean));
  const exactComments = comments.filter((candidate) => {
    const body = candidate.body;
    return typeof body === "string" && exactBodies.has(body.trim());
  });
  const patchableExact = newestReviewComment(number, exactComments.filter(canPatchReviewComment));
  if (patchableExact) return patchableExact;
  const exact = newestReviewComment(number, exactComments);
  if (exact) return exact;
  const codexComments = comments.filter((candidate) => {
    const body = candidate.body;
    return typeof body === "string" && isCodexReviewCommentBody(body);
  });
  return (
    newestReviewComment(number, codexComments.filter(canPatchReviewComment)) ??
    newestReviewComment(number, codexComments)
  );
}

function selectDedicatedReviewStartLeaseComment(
  number: number,
  comments: Record<string, unknown>[],
): Record<string, unknown> | undefined {
  return selectDedicatedReviewStartLeaseComments(number, comments)[0];
}

function selectDedicatedReviewStartLeaseComments(
  number: number,
  comments: Record<string, unknown>[],
): Record<string, unknown>[] {
  return comments.filter(
    (candidate) =>
      canPatchReviewComment(candidate) &&
      hasReviewStartLeaseCommentMarker(commentBody(candidate) ?? "", number),
  );
}

function selectLegacyReviewStartLeaseComments(
  number: number,
  comments: Record<string, unknown>[],
): Record<string, unknown>[] {
  return comments.filter((candidate) => {
    const body = commentBody(candidate);
    return Boolean(
      canPatchReviewComment(candidate) &&
      hasExactDurableReviewMarker(number, candidate) &&
      body &&
      /<!--\s*clawsweeper-review-status:started\b/i.test(body),
    );
  });
}

export function issueReviewCommentState(
  number: number,
  fallbackBodies: readonly string[] = [],
  options: LiveReadOptions & { liveReadGeneration?: LiveReadGeneration } = {},
): {
  comments: Record<string, unknown>[];
  reviewComment: Record<string, unknown> | undefined;
  leaseComment: Record<string, unknown> | undefined;
  leaseComments: Record<string, unknown>[];
  dedicatedLeaseComment: Record<string, unknown> | undefined;
  dedicatedLeaseComments: Record<string, unknown>[];
} {
  const commentsPath = `repos/${targetRepo()}/issues/${number}/comments`;
  const comments = options.liveReadGeneration
    ? options.liveReadGeneration
        .read(
          generationReadKey("paged", [commentsPath]),
          () => ghPaged<unknown>(commentsPath),
          options,
        )
        .map(asRecord)
    : fetchIssueReviewComments(number);
  const reviewComment = selectIssueReviewComment(number, comments, fallbackBodies);
  const dedicatedLeaseComments = selectDedicatedReviewStartLeaseComments(number, comments);
  const dedicatedLeaseComment = selectDedicatedReviewStartLeaseComment(number, comments);
  const legacyLeaseComments = selectLegacyReviewStartLeaseComments(number, comments);
  const leaseComments = [
    ...dedicatedLeaseComments,
    ...legacyLeaseComments.filter((comment) => !dedicatedLeaseComments.includes(comment)),
  ];
  return {
    comments,
    reviewComment,
    leaseComment: leaseComments[0],
    leaseComments,
    dedicatedLeaseComment,
    dedicatedLeaseComments,
  };
}

export function issueReviewComment(
  number: number,
  fallbackBodies: readonly string[] = [],
): Record<string, unknown> | undefined {
  return issueReviewCommentState(number, fallbackBodies).reviewComment;
}

// Preservation needs the same raw transport as publication receipts: gh's display
// sanitizer can change literal Unicode escapes as well as control characters.
export function losslessReviewComment(id: number): Record<string, unknown> | undefined {
  const comment = asRecord(
    ghJson<unknown>(["api", `repos/${targetRepo()}/issues/comments/${id}`], {
      losslessJson: true,
    }),
  );
  return commentId(comment) === id && canPatchReviewComment(comment) ? comment : undefined;
}

export function issueReviewCommentWithBody(
  number: number,
  body: string,
  expectedId?: number,
): Record<string, unknown> | undefined {
  if (!body.trim()) return undefined;
  // gh sanitizes even literal Unicode escapes inside JSON. A receipt needs
  // original bytes; PATCH already knows the identity, so avoid a full list read.
  if (expectedId !== undefined) {
    const comment = losslessReviewComment(expectedId);
    return isReviewPublicationReceipt(comment, body, expectedId) ? comment : undefined;
  }
  const comments: Record<string, unknown>[] = [];
  for (let page = 1; ; page += 1) {
    const entries = ghJson<unknown>(
      ["api", `repos/${targetRepo()}/issues/${number}/comments?per_page=100&page=${page}`],
      { losslessJson: true },
    );
    if (!Array.isArray(entries)) throw new Error("invalid review comment list response");
    comments.push(...entries.map(asRecord));
    if (entries.length < 100) break;
  }
  const trustedExactComments = comments.filter((candidate) =>
    isReviewPublicationReceipt(candidate, body),
  );
  // POST recovery elects the newest trusted exact comment.
  return newestReviewComment(number, trustedExactComments);
}

export function isReviewPublicationReceipt(
  comment: Record<string, unknown> | undefined,
  body: string,
  expectedId?: number,
): comment is Record<string, unknown> {
  const id = commentId(comment);
  return (
    id !== null &&
    Number.isSafeInteger(id) &&
    id > 0 &&
    (expectedId === undefined || id === expectedId) &&
    canPatchReviewComment(comment) &&
    comment?.body === body
  );
}

export function commentUpdatedAt(comment: Record<string, unknown> | undefined): string | undefined {
  const updatedAt = comment?.updated_at;
  if (typeof updatedAt === "string") return updatedAt;
  const createdAt = comment?.created_at;
  return typeof createdAt === "string" ? createdAt : undefined;
}

export function commentId(comment: Record<string, unknown> | undefined): number | null {
  const id = comment?.id;
  return typeof id === "number" && Number.isInteger(id) ? id : null;
}

export function commentUrl(comment: Record<string, unknown> | undefined): string | null {
  const url = comment?.html_url;
  return typeof url === "string" ? url : null;
}

export function commentBody(comment: Record<string, unknown> | undefined): string | undefined {
  const body = comment?.body;
  return typeof body === "string" ? body : undefined;
}

function newestReviewMarkerAttribute(
  comment: Record<string, unknown> | undefined,
  number: number,
  attribute: "reviewed_at" | "sha",
): string | undefined {
  if (!canPatchReviewComment(comment)) return undefined;
  const body = commentBody(comment);
  if (!body) return undefined;
  const reviewMarker = reviewCommentMarker(number);
  const reviewMarkerIndex = body.lastIndexOf(reviewMarker);
  if (reviewMarkerIndex < 0) return undefined;
  if (body.slice(reviewMarkerIndex + reviewMarker.length).trim() !== "") return undefined;
  const markerComments = trailingHtmlComments(body.slice(0, reviewMarkerIndex));
  const markerPattern = /^<!--\s+clawsweeper-verdict:[^\s>]+\b([^>]*)-->$/;
  let lastValue: string | undefined;
  for (const markerComment of markerComments) {
    const match = markerComment.match(markerPattern);
    if (!match) continue;
    const attributes = match[1] ?? "";
    if (!new RegExp(`\\bitem=${number}\\b`).test(attributes)) continue;
    const value = attributes.match(new RegExp(`\\b${attribute}=([^\\s>]+)`))?.[1];
    if (!value || value === "unknown") continue;
    lastValue = value;
  }
  return lastValue;
}

function durableReviewVersionFromBody(body: string, number: number) {
  const identity = reviewCommentMarker(number);
  const identityIndex = body.lastIndexOf(identity);
  if (identityIndex < 0 || body.slice(identityIndex + identity.length).trim()) return null;
  return reviewVersionFromTail(body.slice(0, identityIndex), number);
}

export function durableReviewVersion(
  comment: Record<string, unknown> | undefined,
  number: number,
): ReturnType<typeof durableReviewVersionFromBody> {
  if (!canPatchReviewComment(comment)) return null;
  const body = commentBody(comment);
  return body ? durableReviewVersionFromBody(body, number) : null;
}

export function durableReviewCausalIdentityFromBody(
  body: string,
  number: number,
): {
  reviewedAt: string;
  headSha: string | null;
  sourceRevision: string | null;
  leaseOwner: string;
  leaseCommentId: number;
  state: PullRequestReviewMarkerState | null;
  handoff?: "waiting_on_maintainer" | "needs_maintainer_proof_decision";
  handoffSince?: string;
  assignedToMaintainer?: true;
  priorHead?: PrHandback & { sha: string };
  handback?: PrHandback;
} | null {
  const identity = reviewCommentMarker(number);
  const identityIndex = body.lastIndexOf(identity);
  if (identityIndex < 0 || body.slice(identityIndex + identity.length).trim()) return null;
  const markers = trailingHtmlComments(body.slice(0, identityIndex));
  const versionMarkers = markers.filter((marker) =>
    /^<!--\s+clawsweeper-review-version\b/.test(marker),
  );
  const stateMarkers = markers.filter((marker) => /^<!--\s+clawsweeper-review-state:/.test(marker));
  if (versionMarkers.length !== 1 || stateMarkers.length > 1) return null;

  const version = durableReviewVersionFromBody(body, number);
  const leaseOwner = version?.leaseOwner?.trim() ?? "";
  const leaseCommentId = version?.leaseCommentId ?? "";
  if (!version || !validReviewLeaseIdentity(leaseOwner, leaseCommentId)) return null;
  const versionHead = versionMarkers[0]?.match(/\bsha=([^\s>]+)/)?.[1];
  // Issue reviews already use a source revision and sha=na, without a PR state marker.
  if (
    versionHead === "na" &&
    stateMarkers.length === 0 &&
    /^[0-9a-f]{64}$/i.test(version.sourceRevision ?? "")
  ) {
    return {
      ...version,
      headSha: null,
      leaseOwner,
      leaseCommentId: Number(leaseCommentId),
      state: null,
    };
  }
  const stateMatch = stateMarkers[0]?.match(
    /^<!--\s+clawsweeper-review-state:([^\s>]+)\b([^>]*)-->$/,
  );
  if (!stateMatch) return null;
  const state = stateMatch[1];
  // The v1 contract: three states, fail closed on anything else. Additive attributes
  // such as `hold=` are ignored here, so a newer producer stays readable.
  if (state !== "ready" && state !== "blocked" && state !== "needs-changes") return null;
  const stateAttributes = stateMatch[2] ?? "";
  const stateAttribute = (name: string) =>
    stateAttributes.match(new RegExp(`\\b${name}=([^\\s>]+)`))?.[1] ?? null;
  const stateHeadSha = stateAttribute("sha")?.toLowerCase() ?? "";
  const versionHeadSha = version.headSha?.toLowerCase() ?? "";
  if (
    Number(stateAttribute("item")) !== number ||
    stateAttribute("v") !== "1" ||
    !/^[0-9a-f]{40}$/.test(stateHeadSha) ||
    !/^[0-9a-f]{40}$/.test(versionHeadSha) ||
    stateHeadSha !== versionHeadSha
  ) {
    return null;
  }
  const verdicts = markers.filter((marker) => marker.startsWith("<!-- clawsweeper-verdict:"));
  const verdict = verdicts.length === 1 ? verdicts[0] : undefined;
  const attr = (key: string) =>
    verdict
      ?.split(" ")
      .find((field) => field.startsWith(key + "="))
      ?.slice(key.length + 1);
  const sameReview =
    attr("item") === String(number) &&
    attr("sha") === versionHeadSha &&
    attr("reviewed_at") === version.reviewedAt &&
    attr("lease_owner") === leaseOwner &&
    attr("lease_comment_id") === leaseCommentId;
  const advisory = verdict?.startsWith("<!-- clawsweeper-verdict:advisory ");
  const matchingVerdict =
    sameReview && (advisory || verdict?.startsWith("<!-- clawsweeper-verdict:needs-human "));
  const released = sameReview ? attr("handback") : undefined;
  const since = attr("handoff_reviewed_at");
  const handback: PrHandback | undefined =
    (released === "ready_for_maintainer_look" ||
      released === "waiting_on_maintainer" ||
      released === "needs_maintainer_proof_decision") &&
    since &&
    Date.parse(since) <= Date.parse(version.reviewedAt)
      ? { kind: released, reviewedAt: since }
      : undefined;
  const legacyDecision =
    stateAttribute("hold") === "maintainer_decision" &&
    (verdicts.length === 0 || (matchingVerdict && attr("hold") === "maintainer_decision"));
  const handoff = legacyDecision
    ? "waiting_on_maintainer"
    : matchingVerdict
      ? attr("handoff")
      : null;
  const assigned = attr("handoff_since") ?? version.reviewedAt;
  const priorSha = attr("prior_head");
  const priorAt = attr("prior_head_reviewed_at");
  const priorKind = attr("prior_handoff");
  const boundVerdict =
    sameReview && attr("source_revision") === (version.sourceRevision ?? "unknown");
  const priorHead: (PrHandback & { sha: string }) | undefined =
    state === "needs-changes" &&
    boundVerdict &&
    (priorKind === "ready_for_maintainer_look" ||
      priorKind === "waiting_on_maintainer" ||
      priorKind === "needs_maintainer_proof_decision") &&
    verdict?.match(
      /^<!-- clawsweeper-verdict:(needs-changes|needs-human|human-review|advisory) /,
    ) &&
    priorSha &&
    /^[0-9a-f]{40}$/.test(priorSha) &&
    priorSha !== versionHeadSha &&
    priorAt &&
    isIsoTimestamp(priorAt, { allowOffset: false }) &&
    Date.parse(priorAt) < Date.parse(version.reviewedAt)
      ? { sha: priorSha, reviewedAt: priorAt, kind: priorKind }
      : undefined;
  const typedAssignment =
    state === "blocked" &&
    matchingVerdict &&
    boundVerdict &&
    (handoff === "waiting_on_maintainer" || handoff === "needs_maintainer_proof_decision") &&
    attr("handoff") === handoff &&
    ["proof", "blocked", "maintainer_decision"].includes(attr("hold") ?? "");
  const assignedToMaintainer =
    typedAssignment ||
    (state === "ready" &&
      boundVerdict &&
      (advisory || verdict?.startsWith("<!-- clawsweeper-verdict:pass ")));
  const legacyAssignment =
    state === "blocked" && legacyDecision && (verdicts.length === 0 || boundVerdict);
  const validSince =
    isIsoTimestamp(assigned, { allowOffset: false }) &&
    Date.parse(assigned) <= Date.parse(version.reviewedAt);
  return {
    ...(assignedToMaintainer || legacyAssignment ? { assignedToMaintainer: true } : {}),
    ...(assignedToMaintainer && validSince ? { handoffSince: assigned } : {}),
    ...(priorHead ? { priorHead } : {}),
    ...(handback ? { handback } : {}),
    ...(state === "blocked" &&
    (handoff === "waiting_on_maintainer" || handoff === "needs_maintainer_proof_decision")
      ? { handoff }
      : {}),
    reviewedAt: version.reviewedAt,
    headSha: versionHeadSha,
    sourceRevision: version.sourceRevision,
    leaseOwner,
    leaseCommentId: Number(leaseCommentId),
    state,
  };
}

export function durableReviewCausalIdentity(
  comment: Record<string, unknown> | undefined,
  number: number,
): ReturnType<typeof durableReviewCausalIdentityFromBody> {
  if (!canPatchReviewComment(comment)) return null;
  const body = commentBody(comment);
  return body ? durableReviewCausalIdentityFromBody(body, number) : null;
}

export function previousReviewForRender(
  comment: Record<string, unknown> | undefined,
  number: number,
): NonNullable<ReviewCommentRenderOptions["previousReviewIdentity"]> | null {
  const current = durableReviewCausalIdentity(comment, number);
  if (current || !comment || !CLAWSWEEPER_APP_BOT_LOGINS.has(commentAuthorLogin(comment) ?? ""))
    return current;
  const body = clearInPlaceReviewStartStatus(commentBody(comment) ?? "", number).trimEnd();
  const identity = reviewCommentMarker(number);
  if (
    !body.startsWith("Codex review: stale review; fresh review needed.") ||
    !body.endsWith(identity)
  )
    return null;
  const markers = trailingHtmlComments(body.slice(0, -identity.length));
  if (markers.length !== 1) return null;
  const match =
    /^<!-- clawsweeper-review-status:stale item=([1-9]\d*) reviewed_sha=([a-f0-9]{40}) current_sha=([a-f0-9]{40}) reason=stale_head prior_head_reviewed_at=(\S+) prior_handoff=(\w+) -->$/.exec(
      markers[0] ?? "",
    );
  if (!match || Number(match[1]) !== number) return null;
  const [, , sha, headSha, reviewedAt, kind] = match;
  if (
    !sha ||
    !headSha ||
    !reviewedAt ||
    !isIsoTimestamp(reviewedAt, { allowOffset: false }) ||
    (kind !== "ready_for_maintainer_look" &&
      kind !== "waiting_on_maintainer" &&
      kind !== "needs_maintainer_proof_decision")
  )
    return null;
  return {
    state: null,
    headSha,
    reviewedAt,
    ...(sha === headSha
      ? { handback: { kind, reviewedAt } }
      : { priorHead: { sha, kind, reviewedAt } }),
  };
}

export function identitylessPublicationFallback(
  number: number,
  comment: Record<string, unknown> | undefined,
): boolean {
  const body = commentBody(comment);
  if (!comment || !canPatchReviewComment(comment) || !body) return false;
  return (
    body.trimStart().startsWith("Codex review: publication failed closed.") &&
    hasExactDurableReviewMarker(number, comment) &&
    !durableReviewCausalIdentityFromBody(body, number)
  );
}

export function reviewCommentHasCloseVerdictForCanonical(
  comment: Record<string, unknown> | undefined,
  number: number,
  reason: CloseReason,
  canonicalNumber: number,
): boolean {
  if (!canPatchReviewComment(comment)) return false;
  const body = commentBody(comment);
  if (!body) return false;
  const reviewMarker = reviewCommentMarker(number);
  const reviewMarkerIndex = body.lastIndexOf(reviewMarker);
  if (reviewMarkerIndex < 0) return false;
  if (body.slice(reviewMarkerIndex + reviewMarker.length).trim() !== "") return false;
  const markerComments = trailingHtmlComments(body.slice(0, reviewMarkerIndex));
  const verdictPattern = /^<!--\s+clawsweeper-verdict:([^\s>]+)\b([^>]*)-->$/;
  let latestVerdict: { verdict: string; reason: string | undefined } | undefined;
  for (const markerComment of markerComments) {
    const match = markerComment.match(verdictPattern);
    if (!match) continue;
    const attributes = match[2] ?? "";
    if (!new RegExp(`\\bitem=${number}\\b`).test(attributes)) continue;
    latestVerdict = {
      verdict: match[1] ?? "",
      reason: attributes.match(/\breason=([^\s>]+)/)?.[1],
    };
  }
  // The comment binds to a canonical PR only through the rendered
  // `Canonical:` line of the typed root-cause cluster, never through prose.
  const explicitCanonicalRefs = [...body.matchAll(/^Canonical:\s+(\S+)\s*$/gm)];
  const canonicalNumbers = new Set<number>();
  for (const match of explicitCanonicalRefs) {
    try {
      const parsed = parseGitHubItemRef(
        match[1] ?? "",
        "durable review comment root-cause canonical",
      );
      // The explicit public canonical is authoritative; never reinterpret a member PR as it.
      if (parsed.kind !== "pull_request") return false;
      if (normalizeRepo(parsed.repo) !== normalizeRepo(targetRepo())) return false;
      canonicalNumbers.add(parsed.number);
    } catch {
      return false;
    }
  }
  if (canonicalNumbers.size !== 1) return false;
  const commentCanonicalNumber = [...canonicalNumbers][0];
  return (
    latestVerdict?.verdict === "close" &&
    latestVerdict.reason === reason &&
    commentCanonicalNumber === canonicalNumber
  );
}

export function staleReviewCommentSyncReason(
  markdown: string,
  existingReviewComment: Record<string, unknown> | undefined,
  number: number,
  context?: ItemContext,
  liveLease?: AcquiredReviewStartLease | null,
): string | null {
  // Comment updated_at can move for command/status edits; only review markers prove verdict freshness.
  const liveVersion = durableReviewVersion(existingReviewComment, number);
  const itemKind = frontMatterValue(markdown, "type");
  const liveReviewedAt =
    liveVersion?.reviewedAt ??
    (itemKind === "pull_request"
      ? newestReviewMarkerAttribute(existingReviewComment, number, "reviewed_at")
      : undefined);
  const liveReviewedSha =
    liveVersion?.headSha ??
    (itemKind === "pull_request"
      ? newestReviewMarkerAttribute(existingReviewComment, number, "sha")
      : undefined);
  const reportReviewedAt = frontMatterValue(markdown, "reviewed_at");
  const liveReviewedAtMs = parseIsoMs(liveReviewedAt);
  const reportReviewedAtMs = parseIsoMs(reportReviewedAt);
  if (liveReviewedAtMs === null) return null;
  const reportLeaseOwner = frontMatterValue(markdown, "review_lease_owner");
  const reportLeaseCommentId = frontMatterValue(markdown, "review_lease_comment_id");
  if (
    liveVersion?.leaseOwner &&
    liveVersion.leaseOwner !== "unknown" &&
    liveVersion.leaseOwner === reportLeaseOwner &&
    liveVersion.leaseCommentId === reportLeaseCommentId
  ) {
    return null;
  }
  const liveLeaseCommentId = Number(liveVersion?.leaseCommentId);
  const reportLeaseCommentIdNumber = Number(reportLeaseCommentId);
  if (
    liveLeaseCommentId === commentId(existingReviewComment) &&
    (reportReviewedAtMs === null || liveReviewedAtMs > reportReviewedAtMs)
  ) {
    return "live durable in-place review is newer than the local report";
  }
  const reportRevision = reviewLeaseRevisionFromReport(markdown);
  const liveRevision =
    itemKind === "pull_request" ? liveVersion?.headSha : liveVersion?.sourceRevision;
  const inPlaceMarkers = trailingHtmlComments(commentBody(existingReviewComment) ?? "");
  const inPlaceStart = inPlaceMarkers.at(-2) ?? "";
  const startAttribute = (name: string) =>
    inPlaceStart.match(new RegExp(`\\b${name}=([^\\s>]+)`))?.[1];
  const inPlaceStartedAt = parseIsoMs(startAttribute("started_at"));
  if (
    reportRevision &&
    commentId(existingReviewComment) === reportLeaseCommentIdNumber &&
    /^<!--\s*clawsweeper-review-status:started\b/.test(inPlaceStart) &&
    startAttribute("item") === String(number) &&
    startAttribute("v") === "1" &&
    startAttribute("owner") === reportLeaseOwner &&
    startAttribute("sha") === reportRevision &&
    inPlaceStartedAt !== null &&
    inPlaceStartedAt > liveReviewedAtMs &&
    reportReviewedAtMs !== null &&
    reportReviewedAtMs >= inPlaceStartedAt
  )
    return null;
  if (
    liveRevision &&
    reportRevision &&
    liveRevision === reportRevision &&
    Number.isInteger(liveLeaseCommentId) &&
    liveLeaseCommentId > 0
  ) {
    if (!Number.isInteger(reportLeaseCommentIdNumber) || reportLeaseCommentIdNumber <= 0) {
      return `live durable review tuple has lease comment ${liveLeaseCommentId}, but the local report has no durable lease identity`;
    }
    // Queued commands reuse status comments across owners. Equal ids and clocks
    // cannot prove ordering alone: only the freshly elected original report lease
    // may replace the older review; a newly acquired mutation lease cannot qualify.
    if (
      liveLeaseCommentId === reportLeaseCommentIdNumber &&
      validReviewLeaseIdentity(liveVersion?.leaseOwner, liveVersion?.leaseCommentId) &&
      validReviewLeaseIdentity(reportLeaseOwner, reportLeaseCommentId) &&
      liveVersion?.leaseOwner !== reportLeaseOwner &&
      liveLease &&
      liveLease.owner === reportLeaseOwner &&
      liveLease.commentId === reportLeaseCommentIdNumber &&
      liveLease.headSha === reportRevision &&
      reportReviewedAtMs !== null &&
      reportReviewedAtMs > liveReviewedAtMs
    ) {
      return null;
    }
    if (liveLeaseCommentId >= reportLeaseCommentIdNumber) {
      return `live durable review tuple is newer than the local report: comment lease=${liveLeaseCommentId}, report lease=${reportLeaseCommentIdNumber}`;
    }
    // GitHub comment ids are monotonic. A report from a later lease may replace an older durable
    // marker even when worker clocks make reviewed_at ordering ambiguous.
    return null;
  }
  if (itemKind !== "pull_request") {
    if (reportReviewedAtMs !== null && liveReviewedAtMs > reportReviewedAtMs) {
      return `live durable review comment is newer than the local report: comment reviewed_at=${liveReviewedAt}, report reviewed_at=${reportReviewedAt}`;
    }
    const liveCommentUpdatedAtMs = parseIsoMs(commentUpdatedAt(existingReviewComment));
    if (
      reportReviewedAtMs !== null &&
      liveCommentUpdatedAtMs !== null &&
      liveCommentUpdatedAtMs > reportReviewedAtMs &&
      liveReviewedAtMs !== reportReviewedAtMs &&
      (!liveRevision || !reportRevision || liveRevision === reportRevision)
    ) {
      return `live durable review comment was published after the local report: comment updated_at=${commentUpdatedAt(existingReviewComment)}, report reviewed_at=${reportReviewedAt}`;
    }
    return null;
  }
  const currentHeadSha = context ? pullHeadShaFromContext(context) : null;
  const reportHeadSha = pullHeadShaFromReport(markdown);
  if (!liveReviewedSha || !currentHeadSha) return null;
  // Trust a newer comment when it matches the live head, or when the live API still reports the
  // report's head and may be lagging the comment. Otherwise the newer comment is stale too.
  if (liveReviewedSha !== currentHeadSha && currentHeadSha !== reportHeadSha) return null;
  if (
    liveReviewedSha === currentHeadSha &&
    (!reportHeadSha || reportHeadSha !== liveReviewedSha || reportReviewedAtMs === null)
  ) {
    return `live durable review comment is newer than the local report: comment reviewed_at=${liveReviewedAt}, report reviewed_at=${reportReviewedAt ?? "missing"}; comment head=${liveReviewedSha}, report head=${reportHeadSha ?? "missing"}`;
  }
  if (reportReviewedAtMs === null) return null;
  if (liveReviewedAtMs <= reportReviewedAtMs) return null;
  return `live durable review comment is newer than the local report: comment reviewed_at=${liveReviewedAt}, report reviewed_at=${reportReviewedAt}`;
}

export function newerDurableReviewTupleVerified(
  markdown: string,
  existingReviewComment: Record<string, unknown> | undefined,
  number: number,
): boolean {
  // Superseding is terminal, so require the complete durable tuple rather
  // than a newer timestamp or comment body that could describe another review.
  const liveVersion = durableReviewVersion(existingReviewComment, number);
  const reportLeaseOwner = frontMatterValue(markdown, "review_lease_owner");
  const liveLeaseCommentId = Number(liveVersion?.leaseCommentId);
  const reportLeaseCommentId = Number(frontMatterValue(markdown, "review_lease_comment_id"));
  const reportRevision = reviewLeaseRevisionFromReport(markdown);
  const itemKind = frontMatterValue(markdown, "type");
  const liveRevision =
    itemKind === "pull_request" ? liveVersion?.headSha : liveVersion?.sourceRevision;
  return Boolean(
    liveVersion?.leaseOwner &&
    liveVersion.leaseOwner !== "unknown" &&
    reportLeaseOwner &&
    reportLeaseOwner !== "unknown" &&
    liveRevision &&
    reportRevision &&
    liveRevision === reportRevision &&
    Number.isSafeInteger(liveLeaseCommentId) &&
    liveLeaseCommentId > 0 &&
    Number.isSafeInteger(reportLeaseCommentId) &&
    reportLeaseCommentId > 0 &&
    (liveLeaseCommentId > reportLeaseCommentId ||
      ((liveLeaseCommentId === reportLeaseCommentId ||
        liveLeaseCommentId === commentId(existingReviewComment)) &&
        reusedLeaseReviewIsNewer(markdown, existingReviewComment, number))),
  );
}

function reusedLeaseReviewIsNewer(
  markdown: string,
  comment: Record<string, unknown> | undefined,
  number: number,
): boolean {
  // Command leases survive owner handoffs. For equal ids, use the canonical
  // selector's review-time ordering only after verifying the full source identity.
  // This acknowledges a completed successor; it never authorizes an overwrite.
  const live = durableReviewCausalIdentity(comment, number);
  const sourceRevision = frontMatterValue(markdown, "item_source_revision");
  const reportReviewedAt = parseIsoMs(frontMatterValue(markdown, "reviewed_at"));
  return Boolean(
    live &&
    validReviewLeaseIdentity(
      frontMatterValue(markdown, "review_lease_owner"),
      frontMatterValue(markdown, "review_lease_comment_id"),
    ) &&
    live.leaseOwner !== frontMatterValue(markdown, "review_lease_owner") &&
    /^[0-9a-f]{64}$/i.test(sourceRevision ?? "") &&
    live.sourceRevision === sourceRevision &&
    reportReviewedAt !== null &&
    (parseIsoMs(live.reviewedAt) ?? -1) > reportReviewedAt,
  );
}

const APPLY_SYNC_EQUIVALENT_CLOSE_MARKER_ACTIONS = new Set([
  "proposed_close",
  "kept_open",
  "skipped_pr_close_coverage_proof",
  "retry_pr_close_coverage_proof",
  ...LEGACY_FIXED_CLOSE_SKIP_ACTIONS,
  ...LIVE_RECHECK_CLOSE_GUARD_ACTIONS,
  ...PAIR_BLOCKED_CLOSE_ACTIONS,
]);

function normalizeApplySyncCloseMarkerAction(body: string): string {
  return body.replace(
    /(<!-- clawsweeper-(?:verdict:close|action:close-required)\b[^>]*\s)action_taken=([^\s>]+)(?=\s|-->)/g,
    (match, prefix: string, action: string) =>
      APPLY_SYNC_EQUIVALENT_CLOSE_MARKER_ACTIONS.has(action)
        ? `${prefix}action_taken=proposed_close`
        : match,
  );
}

export function commentBodyMatches(
  comment: Record<string, unknown> | undefined,
  body: string,
  options: { allowApplyCloseActionUpgrade?: boolean } = {},
): boolean {
  const actual = commentBody(comment)?.trim();
  const expected = body.trim();
  if (actual === expected) return true;
  if (!actual) return false;
  const normalizedActual = normalizeNoopReviewMarkerMetadata(actual);
  const normalizedExpected = normalizeNoopReviewMarkerMetadata(expected);
  if (normalizedActual === normalizedExpected) return true;
  if (!options.allowApplyCloseActionUpgrade) return false;
  return (
    normalizeApplySyncCloseMarkerAction(normalizedActual) ===
    normalizeApplySyncCloseMarkerAction(normalizedExpected)
  );
}

export function reviewCommentHashMatches(
  comment: Record<string, unknown> | undefined,
  body: string,
  storedHash: string | undefined,
  expectedHash: string,
  options: { allowApplyCloseActionUpgrade?: boolean } = {},
): boolean {
  if (storedHash === expectedHash) return true;
  if (!storedHash) return false;
  const actual = commentBody(comment)?.trim();
  if (!actual) return false;
  const normalizedActual = normalizeNoopReviewMarkerMetadata(actual);
  const normalizedExpected = normalizeNoopReviewMarkerMetadata(body.trim());
  const equivalent = options.allowApplyCloseActionUpgrade
    ? normalizeApplySyncCloseMarkerAction(normalizedActual) ===
      normalizeApplySyncCloseMarkerAction(normalizedExpected)
    : normalizedActual === normalizedExpected;
  if (!equivalent) return false;
  return storedHash === reviewCommentBodyDigest(actual);
}

export const PATCHABLE_REVIEW_COMMENT_AUTHORS = new Set(
  [...CLAWSWEEPER_BOT_LOGINS, process.env.CLAWSWEEPER_COMMENT_AUTHOR_LOGIN].filter(
    (login): login is string => typeof login === "string" && login.length > 0,
  ),
);

function commentAuthorLogin(comment: Record<string, unknown> | undefined): string | undefined {
  const user = comment?.user;
  if (!user || typeof user !== "object" || Array.isArray(user)) return undefined;
  const login = (user as Record<string, unknown>).login;
  return typeof login === "string" ? login : undefined;
}

export function canPatchReviewComment(comment: Record<string, unknown> | undefined): boolean {
  const login = commentAuthorLogin(comment);
  return Boolean(login && PATCHABLE_REVIEW_COMMENT_AUTHORS.has(login));
}
