import { frontMatterValue } from "./report-front-matter.ts";
import { reportAllowsAutomation } from "./manual-publication-policy.ts";
import { effectiveReviewStatus } from "./review-completion.ts";

export type PendingCommentSync = { number: number; head: string; delivery: string };

export function isPendingCommentSync(value: unknown): value is PendingCommentSync {
  if (!value || typeof value !== "object") return false;
  const { number, head, delivery } = value as Record<string, unknown>;
  return (
    typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof head === "string" &&
    /^[a-f0-9]{40}$/.test(head) &&
    typeof delivery === "string" &&
    delivery.length > 0 &&
    delivery.length <= 200
  );
}

export const INITIAL_PR_REVIEW_QUIET_MS = 10 * 60_000;
export const INITIAL_MAINTAINER_PR_REVIEW_QUIET_MS = 60_000;

export function isCompletedPullRequestReview(markdown: string): boolean {
  return (
    frontMatterValue(markdown, "type") === "pull_request" &&
    effectiveReviewStatus(markdown) === "complete" &&
    Number.isFinite(Date.parse(frontMatterValue(markdown, "reviewed_at") ?? ""))
  );
}

export function publishedKeepOpenPullHead(markdown: string): string | undefined {
  const sha = frontMatterValue(markdown, "pull_head_sha");
  return sha &&
    /^[0-9a-f]{40}$/.test(sha) &&
    isCompletedPullRequestReview(markdown) &&
    frontMatterValue(markdown, "decision") === "keep_open" &&
    Number(frontMatterValue(markdown, "review_comment_id")) > 0 &&
    reportAllowsAutomation(markdown)
    ? sha
    : undefined;
}
