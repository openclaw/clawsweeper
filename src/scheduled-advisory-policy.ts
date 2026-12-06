import { CLAWSWEEPER_APP_BOT_LOGINS } from "./clawsweeper-bot-identity.ts";

// This is a review-admission exception, never a close/repair/merge exemption.
export const SCHEDULED_ADVISORY_LABELS = new Set<string>([
  "impact:security",
  "security-sensitive-changed",
  "merge-risk: 🚨 security-boundary",
]);

export function hasScheduledAdvisoryLabel(repo: string, labels: readonly string[]): boolean {
  return (
    repo === "openclaw/openclaw" &&
    labels.some((label) => SCHEDULED_ADVISORY_LABELS.has(label.trim().toLowerCase()))
  );
}

export function isScheduledReadOnlyDecision(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value as Record<string, unknown>;
  // Deferred publication carries the immutable reviewed decision inside its
  // envelope. It must keep the scheduled holds as well as the report policy.
  const publication = decision.publication as { producerDecision?: unknown } | undefined;
  const source =
    decision.sourceAction === "exact_review_artifact_publish"
      ? publication?.producerDecision
      : decision;
  if (!source || typeof source !== "object" || Array.isArray(source)) return false;
  const producer = source as Record<string, unknown>;
  return (
    decision.targetRepo === "openclaw/openclaw" &&
    decision.publicationPolicy === "record_comment_only" &&
    producer.targetRepo === decision.targetRepo &&
    producer.publicationPolicy === "record_comment_only" &&
    ["scheduled_hot_intake", "scheduled_normal_backfill"].includes(String(producer.sourceAction))
  );
}

// A label is descriptive; a trusted finding is an independent hold. Missing
// marker identity stays held rather than allowing an automatic replacement.
export function hasScheduledSecurityHold(
  comments: readonly unknown[],
  number: number,
  headSha?: string,
): boolean {
  return comments.some((value) => {
    if (!value || typeof value !== "object") return false;
    const comment = value as { user?: { login?: string }; author?: string; body?: string };
    const author = (comment.user?.login ?? comment.author ?? "").toLowerCase();
    if (!CLAWSWEEPER_APP_BOT_LOGINS.has(author)) return false;
    return [
      ...String(comment.body ?? "").matchAll(
        /<!--\s*clawsweeper-security:security-sensitive\b[^>]*-->/g,
      ),
    ].some(([marker]) => {
      const item = marker.match(/\bitem=([^\s>]+)/)?.[1];
      const sha = marker.match(/\bsha=([^\s>]+)/)?.[1];
      return (
        (!item || item === String(number)) &&
        (!headSha || !sha || sha === "unknown" || sha.toLowerCase() === headSha.toLowerCase())
      );
    });
  });
}
