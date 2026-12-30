import { parseIsoMs } from "./iso-time.js";
import { trailingHtmlComments } from "./review-comment-markers.js";

export function reviewVersionFromTail(
  body: string,
  number?: number,
): {
  reviewedAt: string;
  headSha: string | null;
  targetBranch?: string;
  sourceRevision: string | null;
  leaseOwner: string | null;
  leaseCommentId: string | null;
} | null {
  for (const markerComment of trailingHtmlComments(body).reverse()) {
    const match = markerComment.match(/^<!--\s+clawsweeper-review-version\b([^>]*)-->$/);
    if (!match) continue;
    const attributes = match[1] ?? "";
    const attribute = (name: string) =>
      attributes.match(new RegExp(`\\b${name}=([^\\s>]+)`))?.[1] ?? null;
    const item = Number(attribute("item"));
    if (
      !Number.isSafeInteger(item) ||
      item <= 0 ||
      (number !== undefined && item !== number) ||
      attribute("v") !== "1"
    )
      continue;
    const reviewedAt = attribute("reviewed_at");
    if (!reviewedAt || parseIsoMs(reviewedAt) === null) continue;
    const headSha = attribute("sha");
    const sourceRevision = attribute("source_revision");
    const targetBranch = attribute("target_branch");
    return {
      reviewedAt,
      ...(targetBranch ? { targetBranch } : {}),
      headSha: headSha && headSha !== "na" && headSha !== "unknown" ? headSha : null,
      sourceRevision: sourceRevision && sourceRevision !== "unknown" ? sourceRevision : null,
      leaseOwner: attribute("lease_owner"),
      leaseCommentId: attribute("lease_comment_id"),
    };
  }
  return null;
}
