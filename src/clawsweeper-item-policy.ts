import { SECURITY_BOUNDARY_MERGE_RISK_LABEL } from "./repair/exact-review-guard-labels.js";
import { SCHEDULED_ADVISORY_LABELS } from "./scheduled-advisory-policy.js";
import { stringArg } from "./clawsweeper-args.js";
import {
  ALLOWED_REASONS,
  APPLY_PROTECTED_LABELS,
  AUTHOR_PR_BUDGET_MIN_AGE_DAYS,
  DAY_MS,
  OBSOLETE_FIX_PR_MIN_AGE_DAYS,
  PROTECTED_LABELS,
  STALE_VERSION_BUG_MIN_AGE_DAYS,
  UNCONFIRMED_PRODUCT_DIRECTION_MIN_AGE_DAYS,
  UNCONFIRMED_PRODUCT_DIRECTION_MIN_INACTIVE_DAYS,
  UNSPONSORED_FEATURE_MIN_AGE_DAYS,
} from "./clawsweeper-policy.js";
import type { ApplyCloseGuardBlock, ApplyKind, CloseReason, Item } from "./clawsweeper-types.js";
import { asRecord } from "./value-coerce.js";
import { isOlderThanDays, isOlderThanMs } from "./iso-time.js";
import { isSecurityLabel } from "./repair/security-signals.js";
import {
  isMaintainerAuthorAssociation,
  isMaintainerRepositoryPermission,
  normalizeAuthorAssociation,
  requiresMaintainerReviewRequest,
} from "./maintainer-review-policy.js";
export {
  isMaintainerAuthorAssociation,
  normalizeAuthorAssociation,
} from "./maintainer-review-policy.js";

// Owners and members can legitimately file coordinated issue batches; outside
// collaborators still remain subject to bulk-filer policy.
const BULK_FILER_EXEMPT_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

const WRITE_ACCESS_REPOSITORY_PERMISSIONS = new Set(["admin", "maintain", "write"]);

export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((label) => {
      if (typeof label === "string") return label;
      const name = asRecord(label).name;
      return typeof name === "string" ? name : null;
    })
    .filter((name): name is string => Boolean(name));
}

export function isAutomationReportAuthor(author: string | undefined): boolean {
  return Boolean(author && (/\[bot\]$/i.test(author) || author.startsWith("app/")));
}

export function usesContributorProofPolicy(
  author: string | undefined,
  authorAssociation: unknown,
  localRange = false,
): boolean {
  // Local Git display names are not GitHub identities and cannot grant bot exemptions.
  return (
    localRange ||
    (!isMaintainerAuthorAssociation(authorAssociation) && !isAutomationReportAuthor(author))
  );
}

export function lockedConversationApplyReason(
  item: Pick<Item, "activeLockReason" | "locked">,
): string | null {
  if (!item.locked) return null;
  return `conversation is locked${item.activeLockReason ? ` (${item.activeLockReason})` : ""}`;
}

export function isBulkFilerExemptAuthorAssociation(value: unknown): boolean {
  return BULK_FILER_EXEMPT_AUTHOR_ASSOCIATIONS.has(normalizeAuthorAssociation(value));
}

export function isBulkFilerExemptRepositoryPermission(value: unknown): boolean {
  return isMaintainerRepositoryPermission(value);
}

export function isWriteAccessRepositoryPermission(value: unknown): boolean {
  return (
    typeof value === "string" && WRITE_ACCESS_REPOSITORY_PERMISSIONS.has(value.trim().toLowerCase())
  );
}

export function isMaintainerAuthored(item: Pick<Item, "authorAssociation">): boolean {
  return isMaintainerAuthorAssociation(item.authorAssociation);
}

export function isVerifiedFixedCloseReason(reason: unknown): boolean {
  return reason === "implemented_on_main";
}

export function normalizeLabelName(label: string): string {
  return label.trim().toLowerCase();
}

export function normalizedLabelSet(labels: readonly string[]): Set<string> {
  return new Set(labels.map(normalizeLabelName));
}

export function hasNormalizedLabel(labels: readonly string[], label: string): boolean {
  return normalizedLabelSet(labels).has(normalizeLabelName(label));
}

export function protectedLabels(labels: readonly string[]): string[] {
  return labels
    .map((label) => normalizeLabelName(label))
    .filter(
      (label, index, normalized) =>
        (PROTECTED_LABELS.has(label) || isSecurityLabel(label)) &&
        normalized.indexOf(label) === index,
    );
}

export function isProtectedItem(item: Pick<Item, "labels">): boolean {
  return protectedLabels(item.labels).length > 0;
}

export function isOpenClawStalePr(
  item: Pick<Item, "kind" | "repo"> | undefined,
  reason: unknown,
): boolean {
  return (
    item?.repo === "openclaw/openclaw" &&
    item.kind === "pull_request" &&
    (reason === "abandoned_pr" || reason === "stalled_unproven_pr")
  );
}

export function applyBlockingProtectedLabels(
  labels: readonly string[],
  closeReason: unknown,
  item?: Pick<Item, "kind" | "repo">,
): string[] {
  const blocked = labels
    .map((label) => normalizeLabelName(label))
    .filter(
      (label, index, normalized) =>
        (APPLY_PROTECTED_LABELS.has(label) || isSecurityLabel(label)) &&
        !(label === SECURITY_BOUNDARY_MERGE_RISK_LABEL && isOpenClawStalePr(item, closeReason)) &&
        normalized.indexOf(label) === index,
    );
  if (!isVerifiedFixedCloseReason(closeReason) && closeReason !== "oversized_pull_request")
    return blocked;
  return blocked.filter((label) => label !== "maintainer");
}

export function applyProtectedLabelReason(
  labels: readonly string[],
  closeReason: unknown,
  item?: Pick<Item, "kind" | "repo">,
): string {
  return `protected label: ${applyBlockingProtectedLabels(labels, closeReason, item).join(", ")}`;
}

export function shouldPlanItem(
  item: Pick<Item, "authorAssociation" | "createdAt" | "labels">,
): boolean {
  return (
    !requiresMaintainerReviewRequest(item) &&
    protectedLabels(item.labels).every((label) => label === "maintainer")
  );
}

export function applyKindArg(value: string | boolean | string[] | undefined): ApplyKind {
  const kind = stringArg(value, "issue");
  if (kind === "issue" || kind === "pull_request" || kind === "all") return kind;
  throw new Error(`Invalid apply kind: ${kind}`);
}

export function closeReasonsArg(
  value: string | boolean | string[] | undefined,
): Set<CloseReason> | null {
  const raw = stringArg(value, "all").trim();
  if (!raw || raw === "all") return null;
  const reasons = new Set<CloseReason>();
  for (const part of raw.split(",")) {
    const reason = part.trim();
    if (!reason) continue;
    if (!ALLOWED_REASONS.has(reason as CloseReason)) {
      throw new Error(`Invalid apply close reason: ${reason}`);
    }
    reasons.add(reason as CloseReason);
  }
  return reasons.size ? reasons : null;
}

export function closeReasonFilterText(filter: ReadonlySet<CloseReason> | null): string {
  return filter ? [...filter].sort().join(",") : "all";
}

export function closeReasonEnabled(
  closeReason: CloseReason,
  filter: ReadonlySet<CloseReason> | null,
): boolean {
  return filter === null || filter.has(closeReason);
}

export function closeReasonApplyAgeSkipReason(
  item: Pick<Item, "createdAt">,
  closeReason: CloseReason,
  options: {
    minAgeMs: number;
    minAgeDescription: string;
    staleMinAgeDays: number;
    now?: number;
  },
): string | null {
  const now = options.now ?? Date.now();
  if (
    (closeReason === "stale_insufficient_info" || closeReason === "mostly_implemented_on_main") &&
    !isOlderThanDays(item.createdAt, options.staleMinAgeDays, now)
  ) {
    return `${closeReason} requires item older than ${options.staleMinAgeDays} days`;
  }
  if (!isOlderThanMs(item.createdAt, options.minAgeMs, now)) {
    return `created less than or equal to ${options.minAgeDescription} ago`;
  }
  return null;
}

export function unconfirmedProductDirectionAgeBlock(
  item: Pick<Item, "createdAt">,
  reviewedUpdatedAt: string | undefined,
  reviewedAt: string | undefined,
  now = Date.now(),
): ApplyCloseGuardBlock | null {
  const createdAtMs = Date.parse(item.createdAt);
  if (!isOlderThanDays(item.createdAt, UNCONFIRMED_PRODUCT_DIRECTION_MIN_AGE_DAYS, now)) {
    return {
      reason: `unconfirmed_product_direction requires PR older than ${UNCONFIRMED_PRODUCT_DIRECTION_MIN_AGE_DAYS} days`,
      ...(Number.isFinite(createdAtMs) && createdAtMs <= now
        ? { closePolicyHoldVerified: true as const }
        : {}),
    };
  }
  const sourceUpdatedAtMs = Date.parse(reviewedUpdatedAt ?? "");
  const reviewedAtMs = Date.parse(reviewedAt ?? "");
  if (
    !Number.isFinite(sourceUpdatedAtMs) ||
    !Number.isFinite(reviewedAtMs) ||
    reviewedAtMs - sourceUpdatedAtMs <= UNCONFIRMED_PRODUCT_DIRECTION_MIN_INACTIVE_DAYS * DAY_MS
  ) {
    // Missing or contradictory dates are evidence gaps, not confirmed activity.
    const datesConfirmed =
      Number.isFinite(sourceUpdatedAtMs) &&
      Number.isFinite(reviewedAtMs) &&
      createdAtMs <= sourceUpdatedAtMs &&
      sourceUpdatedAtMs <= reviewedAtMs &&
      reviewedAtMs <= now;
    return datesConfirmed
      ? {
          reason: `unconfirmed_product_direction requires ${UNCONFIRMED_PRODUCT_DIRECTION_MIN_INACTIVE_DAYS} days without source activity before review`,
          closePolicyHoldVerified: true,
        }
      : {
          reason:
            "unconfirmed_product_direction requires consistent source and review dates to confirm inactivity",
        };
  }
  return null;
}

export function unsponsoredFeatureAgeSkipReason(
  item: Pick<Item, "createdAt">,
  now = Date.now(),
): string | null {
  if (!isOlderThanDays(item.createdAt, UNSPONSORED_FEATURE_MIN_AGE_DAYS, now)) {
    return `unsponsored_feature_request requires issue older than ${UNSPONSORED_FEATURE_MIN_AGE_DAYS} days`;
  }
  return null;
}

export function authorPrBudgetAgeSkipReason(
  item: Pick<Item, "createdAt">,
  now = Date.now(),
): string | null {
  if (!isOlderThanDays(item.createdAt, AUTHOR_PR_BUDGET_MIN_AGE_DAYS, now)) {
    return `author_pr_budget_exceeded requires PR older than ${AUTHOR_PR_BUDGET_MIN_AGE_DAYS} days`;
  }
  return null;
}

export function staleVersionBugAgeSkipReason(
  item: Pick<Item, "createdAt">,
  now = Date.now(),
): string | null {
  if (!isOlderThanDays(item.createdAt, STALE_VERSION_BUG_MIN_AGE_DAYS, now)) {
    return `stale_version_bug requires issue older than ${STALE_VERSION_BUG_MIN_AGE_DAYS} days`;
  }
  return null;
}

export function obsoleteFixPrAgeSkipReason(
  item: Pick<Item, "createdAt">,
  now = Date.now(),
): string | null {
  if (!isOlderThanDays(item.createdAt, OBSOLETE_FIX_PR_MIN_AGE_DAYS, now)) {
    return `obsolete_fix_pr requires PR older than ${OBSOLETE_FIX_PR_MIN_AGE_DAYS} days`;
  }
  return null;
}

export function scheduledAdvisoryLabelHold(labels: readonly string[]): string | undefined {
  return (
    labels
      .map(normalizeLabelName)
      .find((label) =>
        [
          "p0",
          "no-stale",
          "clawsweeper:manual-only",
          "clawsweeper:human-review",
          "clawsweeper:autogenerated",
        ].includes(label),
      ) ??
    protectedLabels(labels).find(
      (label) => label !== "maintainer" && !SCHEDULED_ADVISORY_LABELS.has(label),
    )
  );
}
