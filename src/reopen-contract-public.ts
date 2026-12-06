// The dashboard Worker imports this file. Keep it free of Node and policy imports.

const CLOSE_REASONS = [
  "implemented_on_main",
  "mostly_implemented_on_main",
  "cannot_reproduce",
  "clawhub",
  "duplicate_or_superseded",
  "low_signal_unmergeable_pr",
  "oversized_pull_request",
  "stalled_unproven_pr",
  "abandoned_pr",
  "unconfirmed_product_direction",
  "unsponsored_feature_request",
  "author_pr_budget_exceeded",
  "stale_version_bug",
  "obsolete_fix_pr",
  "not_actionable_in_repo",
  "incoherent",
  "stale_insufficient_info",
] as const;

function isPublicCloseReason(value: string): boolean {
  return (CLOSE_REASONS as readonly string[]).includes(value);
}

function publicCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Observer counts. Absent or malformed input returns null so the caller omits the field. */
export function publicReopenContractCounts(value: unknown): {
  revived: number;
  stayed: number;
  not_revivable: number;
  by_reason: Record<string, { revived: number; stayed: number; not_revivable: number }>;
} | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const revived = publicCount(source.revived);
  const stayed = publicCount(source.stayed);
  const notRevivable = publicCount(source.not_revivable);
  const reasons = source.by_reason;
  if (revived === null || stayed === null || notRevivable === null) return null;
  if (!reasons || typeof reasons !== "object" || Array.isArray(reasons)) return null;
  const byReason: Record<string, { revived: number; stayed: number; not_revivable: number }> = {};
  for (const [key, row] of Object.entries(reasons)) {
    if (!isPublicCloseReason(key) || !row || typeof row !== "object" || Array.isArray(row)) {
      return null;
    }
    const counts = row as Record<string, unknown>;
    const parsedRevived = publicCount(counts.revived);
    const parsedStayed = publicCount(counts.stayed);
    const parsedNotRevivable = publicCount(counts.not_revivable);
    if (parsedRevived === null || parsedStayed === null || parsedNotRevivable === null) return null;
    byReason[key] = {
      revived: parsedRevived,
      stayed: parsedStayed,
      not_revivable: parsedNotRevivable,
    };
  }
  return { revived, stayed, not_revivable: notRevivable, by_reason: byReason };
}

/** A closed-item comment with no bot author is the delivery the webhook may dispatch. */
export function reopenContractCommentDelivery(input: {
  event: string;
  action: string;
  state: string;
  author: string;
  authorType?: string | null;
  botLogins: readonly string[];
  evaluateEnabled: boolean;
}): boolean {
  if (!input.evaluateEnabled) return false;
  if (input.event !== "issue_comment") return false;
  if (input.action !== "created") return false;
  if (input.state !== "closed") return false;
  if (!input.author) return false;
  if (input.authorType?.toLowerCase() === "bot") return false;
  const author = input.author.toLowerCase();
  return !input.botLogins.some((login) => login.toLowerCase() === author);
}

export function reopenContractEvaluateEnabled(env: {
  CLAWSWEEPER_REOPEN_CONTRACT_EVALUATE_ENABLED?: unknown;
}): boolean {
  const value = env.CLAWSWEEPER_REOPEN_CONTRACT_EVALUATE_ENABLED;
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}
