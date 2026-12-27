import { CLAWSWEEPER_APP_BOT_LOGINS } from "./clawsweeper-bot-identity.ts";

export const STALE_PR_ONLY = "scheduled_stale_pr_only";

// Descriptive labels may admit a scheduled review. Only the boundary label on its own
// can issue a scoped stale-PR report; the other advisory labels remain comment-only.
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

export function scheduledStalePrScope(
  repo: string,
  kind: string,
  labels: readonly string[],
): boolean {
  const normalized = labels.map((label) => label.trim().toLowerCase());
  return (
    repo === "openclaw/openclaw" &&
    kind === "pull_request" &&
    normalized.includes("merge-risk: 🚨 security-boundary") &&
    !normalized.some(
      (label) => label === "impact:security" || label === "security-sensitive-changed",
    )
  );
}

// Set by the queue after checking the prior canonical report; never a request.
export function isScheduledIssueRepeat(value: unknown, repo: string, number: number): boolean {
  if (!value || typeof value !== "object") return false;
  const decision = value as Record<string, unknown>;
  const producer =
    decision.sourceAction === "exact_review_artifact_publish"
      ? (decision.publication as { producerDecision?: Record<string, unknown> } | undefined)
          ?.producerDecision
      : decision;
  return (
    !!producer &&
    decision.targetRepo === repo &&
    decision.itemNumber === number &&
    decision.itemKind === "issue" &&
    decision.publicationPolicy === "record_comment_only" &&
    producer.targetRepo === repo &&
    producer.itemNumber === number &&
    producer.itemKind === "issue" &&
    producer.sourceEvent === "issues" &&
    producer.publicationPolicy === "record_comment_only" &&
    (producer.sourceAction === "scheduled_hot_intake" ||
      producer.sourceAction === "scheduled_normal_backfill") &&
    typeof producer.priorIssueReviewAt === "string" &&
    Number.isFinite(Date.parse(producer.priorIssueReviewAt))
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
    (decision.targetRepo === "openclaw/openclaw" ||
      isScheduledIssueRepeat(decision, String(decision.targetRepo), Number(decision.itemNumber))) &&
    (decision.publicationPolicy === "record_comment_only" ||
      (decision.publicationPolicy === STALE_PR_ONLY &&
        decision.itemKind === "pull_request" &&
        producer.itemKind === "pull_request")) &&
    producer.targetRepo === decision.targetRepo &&
    producer.publicationPolicy === decision.publicationPolicy &&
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
  return Boolean(scheduledSecurityHoldMarker(comments, number, headSha));
}

export function scheduledSecurityHoldMarker(
  comments: readonly unknown[],
  number: number,
  headSha?: string,
): string | undefined {
  for (const value of comments) {
    if (!value || typeof value !== "object") continue;
    const comment = value as { user?: { login?: string }; author?: string; body?: string };
    const author = (comment.user?.login ?? comment.author ?? "").toLowerCase();
    if (!CLAWSWEEPER_APP_BOT_LOGINS.has(author)) continue;
    const hold = [
      ...String(comment.body ?? "").matchAll(
        /<!--\s*clawsweeper-security:security-sensitive\b[^>]*-->/g,
      ),
    ].find(([marker]) => {
      const items = [...marker.matchAll(/\sitem=([^\s>]*)/g)];
      const shas = [...marker.matchAll(/\ssha=([^\s>]*)/g)];
      const item = items.length === 1 ? items[0]?.[1] : undefined;
      const sha = shas.length === 1 ? shas[0]?.[1] : undefined;
      if (
        item &&
        /^[1-9]\d*$/.test(item) &&
        Number.isSafeInteger(Number(item)) &&
        Number.isSafeInteger(number) &&
        number > 0 &&
        Number(item) !== number
      )
        return false;
      return !(
        sha &&
        headSha &&
        /^[a-f\d]{40}$/i.test(sha) &&
        /^[a-f\d]{40}$/i.test(headSha) &&
        sha.toLowerCase() !== headSha.toLowerCase()
      );
    });
    if (hold) return hold[0];
  }
  return undefined;
}
