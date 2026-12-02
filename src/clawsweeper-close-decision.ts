import type { RequiredDocsSources } from "./issue-docs-close-evidence.js";
import {
  parseOversizedPullRequestEvidence,
  ACCEPTED_LARGE_LABEL,
} from "./clawsweeper-oversized-pr-policy.js";
import {
  ALLOWED_REASONS,
  PR_AUTO_CLOSE_EXEMPT_LABELS,
  STALLED_UNPROVEN_PROOF_STATUSES,
  isGitHubVerifiedFixedPullRequestSource,
  requiresMaintainerProductClose,
} from "./clawsweeper-policy.js";
import {
  isAutoCloseAllowed,
  repositoryProfileFor,
  type RepositoryProfile,
} from "./repository-profiles.js";
import { closeReasonItemKindError } from "./clawsweeper-close-reasons.js";
import type { ActionTaken, CloseReason, Decision, Item } from "./clawsweeper-types.js";
import { NEEDS_SECURITY_REVIEW_LABEL } from "./repair/exact-review-guard-labels.js";
import { isIsoTimestamp } from "./iso-time.js";
import { docsPageUrl } from "./clawsweeper-links.js";
import {
  applyBlockingProtectedLabels,
  applyProtectedLabelReason,
  isMaintainerAuthorAssociation,
  normalizeLabelName,
  protectedLabels,
} from "./clawsweeper-item-policy.js";
import {
  prAutoCloseExemptDecisionReason,
  prAutoCloseExemptLabel,
} from "./clawsweeper-apply-guard-activity.js";

export function hasUsableCloseComment(closeComment: string): boolean {
  const trimmed = closeComment.trim();
  return Boolean(trimmed) && trimmed !== "_No close comment posted._";
}

function hasImplementationSourceEvidence(decision: Decision): boolean {
  return decision.evidence.some(
    (entry) => Boolean(entry.file?.trim()) && Boolean(entry.sha?.trim()),
  );
}

function hasValidFixedAt(decision: Decision): boolean {
  const value = decision.fixedAt?.trim();
  return Boolean(value && isIsoTimestamp(value, { allowOffset: true }));
}

function verifiedImplementationPullRequestBlockReason(
  item: Pick<Item, "repo"> & Partial<Pick<Item, "number">>,
  decision: Decision,
): string | null {
  const pull = decision.fixedPullRequest;
  const repo = item.repo;
  if (!pull || pull.confidence !== "high") {
    return "implemented-on-main close requires a GitHub-verified fixing pull request";
  }
  if (pull.repo !== repo) {
    return "implemented-on-main fixing pull request must be in the reviewed repository";
  }
  if (item.number === pull.number) {
    return "implemented-on-main fixing pull request cannot be the pull request being closed";
  }
  if (!pull.mergedAt || !isGitHubVerifiedFixedPullRequestSource(pull.source)) {
    return "implemented-on-main fixing pull request must be GitHub-verified and merged";
  }
  if (pull.url !== `https://github.com/${repo}/pull/${pull.number}`) {
    return "implemented-on-main fixing pull request URL does not match its GitHub identity";
  }
  return null;
}

function canClose(decision: Decision): boolean {
  return (
    decision.decision === "close" &&
    decision.confidence === "high" &&
    ALLOWED_REASONS.has(decision.closeReason)
  );
}

function unconfirmedProductDirectionDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
  decision: Decision,
): string | null {
  if (!item.authorAssociation) return "unconfirmed_product_direction requires author association";
  if (isMaintainerAuthorAssociation(item.authorAssociation)) {
    return "unconfirmed_product_direction cannot close maintainer-authored pull requests";
  }
  const exemptLabel = item.labels
    .map(normalizeLabelName)
    .find((label) => PR_AUTO_CLOSE_EXEMPT_LABELS.has(label));
  if (exemptLabel) return `${exemptLabel} exempts this PR from product-direction auto-close`;
  if (decision.itemCategory !== "feature") {
    return "unconfirmed_product_direction requires feature item category";
  }
  if (!decision.requiresProductDecision) {
    return "unconfirmed_product_direction requires a product decision";
  }
  if (!decision.requiresNewFeature && !decision.requiresNewConfigOption) {
    return "unconfirmed_product_direction requires new feature or config surface";
  }
  if (decision.securityReview.status !== "cleared" || decision.securityReview.concerns.length > 0) {
    return "unconfirmed_product_direction requires a cleared security review";
  }
  if (decision.overallCorrectness !== "patch is correct" || decision.reviewFindings.length > 0) {
    return "unconfirmed_product_direction requires a correct patch with no review findings";
  }
  if (!["sufficient", "override"].includes(decision.realBehaviorProof.status)) {
    return "unconfirmed_product_direction requires sufficient real behavior proof";
  }
  if (!["S", "A", "B", "C"].includes(decision.prRating.overallTier)) {
    return "unconfirmed_product_direction requires a quality-ready PR rating";
  }
  return null;
}

export function unsponsoredFeatureDecisionBlockReason(
  item: Pick<Item, "kind" | "labels">,
  decision: Pick<Decision, "itemCategory" | "maintainerDecision" | "requiresProductDecision">,
): string | null {
  const kindError = closeReasonItemKindError("unsponsored_feature_request", item.kind);
  if (kindError) return kindError;
  if (decision.itemCategory !== "feature") {
    return "unsponsored_feature_request requires feature item category";
  }
  if (!decision.requiresProductDecision) {
    return "unsponsored_feature_request requires a product decision";
  }
  if (
    decision.maintainerDecision.required !== true ||
    decision.maintainerDecision.kind !== "product_direction"
  ) {
    return "unsponsored_feature_request requires a product-direction maintainer decision";
  }
  const securityLabel = item.labels
    .map(normalizeLabelName)
    .find((label) => label === "impact:security" || label === NEEDS_SECURITY_REVIEW_LABEL);
  if (securityLabel) {
    return `${securityLabel} blocks unsponsored feature auto-close`;
  }
  return null;
}

const STALLED_UNPROVEN_RATING_TIERS = new Set(["D", "F"]);

function externalPrCloseDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
  closeReason: CloseReason,
  exemptText: string,
): string | null {
  if (!item.authorAssociation) return `${closeReason} requires author association`;
  if (isMaintainerAuthorAssociation(item.authorAssociation)) {
    return `${closeReason} cannot close maintainer-authored pull requests`;
  }
  const exemptLabel = prAutoCloseExemptLabel(item.labels);
  if (exemptLabel) return `${exemptLabel} exempts this PR from ${exemptText}`;
  return null;
}

function stalledUnprovenPrDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
  decision: Decision,
): string | null {
  const externalBlock = externalPrCloseDecisionBlockReason(
    item,
    "stalled_unproven_pr",
    "stalled-unproven auto-close",
  );
  if (externalBlock) return externalBlock;
  if (!STALLED_UNPROVEN_PROOF_STATUSES.has(decision.realBehaviorProof.status)) {
    return "stalled_unproven_pr requires missing, mock-only, or insufficient real behavior proof";
  }
  if (!STALLED_UNPROVEN_RATING_TIERS.has(decision.prRating.overallTier)) {
    return "stalled_unproven_pr requires a D or F overall PR rating";
  }
  return null;
}

function abandonedPrDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
  decision: Decision,
): string | null {
  const externalBlock = externalPrCloseDecisionBlockReason(
    item,
    "abandoned_pr",
    "abandoned-PR auto-close",
  );
  if (externalBlock) return externalBlock;
  if (
    ["S", "A", "B"].includes(decision.prRating.overallTier) &&
    ["sufficient", "override"].includes(decision.realBehaviorProof.status)
  ) {
    return "abandoned_pr cannot close a high-quality proven pull request";
  }
  return null;
}

function authorPrBudgetDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
  decision: Decision,
): string | null {
  const externalBlock = externalPrCloseDecisionBlockReason(
    item,
    "author_pr_budget_exceeded",
    "author-budget auto-close",
  );
  if (externalBlock) return externalBlock;
  if (
    ["S", "A", "B"].includes(decision.prRating.overallTier) &&
    ["sufficient", "override"].includes(decision.realBehaviorProof.status)
  ) {
    return "author_pr_budget_exceeded cannot close a high-quality proven pull request";
  }
  if (
    !["D", "F"].includes(decision.prRating.overallTier) &&
    !STALLED_UNPROVEN_PROOF_STATUSES.has(decision.realBehaviorProof.status)
  ) {
    return "author_pr_budget_exceeded requires a D/F rating or missing, mock-only, or insufficient real behavior proof";
  }
  return null;
}

export function staleVersionBugDecisionBlockReason(
  item: Pick<Item, "kind" | "labels">,
  decision: Pick<Decision, "itemCategory">,
): string | null {
  const kindError = closeReasonItemKindError("stale_version_bug", item.kind);
  if (kindError) return kindError;
  if (decision.itemCategory !== "bug") return "stale_version_bug requires bug item category";
  const securityLabel = protectedLabels(item.labels)[0];
  if (securityLabel) return `${securityLabel} blocks stale-version bug auto-close`;
  return null;
}

function obsoleteFixPrDecisionBlockReason(
  item: Pick<Item, "kind" | "labels"> & Partial<Pick<Item, "authorAssociation">>,
): string | null {
  return externalPrCloseDecisionBlockReason(item, "obsolete_fix_pr", "obsolete-fix auto-close");
}

export function validateCloseDecision(
  item: Pick<Item, "kind" | "labels" | "repo"> & Partial<Pick<Item, "authorAssociation">>,
  decision: Decision,
  options: {
    requireCloseComment?: boolean;
    profile?: RepositoryProfile;
    requiredDocsSources?: RequiredDocsSources;
    reviewedMainSha?: string;
  } = {},
): { ok: true } | { ok: false; actionTaken: ActionTaken; reason: string } {
  const requireCloseComment = options.requireCloseComment !== false;
  const profile = options.profile ?? repositoryProfileFor(item.repo);
  if (decision.decision !== "close") {
    return {
      ok: false,
      actionTaken: "kept_open",
      reason: "not a close decision",
    };
  }
  if (
    decision.securityReview.status === "needs_attention" ||
    decision.securityReview.concerns.length > 0
  ) {
    return {
      ok: false,
      actionTaken: "kept_open",
      reason: "security review requires human moderation before automatic close",
    };
  }
  if (applyBlockingProtectedLabels(item.labels, decision.closeReason).length > 0) {
    return {
      ok: false,
      actionTaken: "skipped_protected_label",
      reason: applyProtectedLabelReason(item.labels, decision.closeReason),
    };
  }
  if (!canClose(decision)) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: "close decision is not high-confidence with an allowed close reason",
    };
  }
  if (!isAutoCloseAllowed(profile, item.kind, decision.closeReason)) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: `${decision.closeReason} is not allowed for ${profile.targetRepo} ${item.kind} apply policy`,
    };
  }
  if (
    requiresMaintainerProductClose(decision.closeReason) &&
    (!decision.maintainerDecision.required ||
      decision.maintainerDecision.kind !== "product_direction")
  ) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason:
        "product-scope close proposal requires an outstanding product-direction maintainer decision",
    };
  }
  const kindError = closeReasonItemKindError(decision.closeReason, item.kind);
  if (kindError) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: kindError,
    };
  }
  if (decision.closeReason === "oversized_pull_request") {
    if (!parseOversizedPullRequestEvidence(decision.oversizedPullRequest)) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: "oversized PR close requires complete GitHub size and head evidence",
      };
    }
    if (item.labels.some((label) => label.trim().toLowerCase() === ACCEPTED_LARGE_LABEL)) {
      return {
        ok: false,
        actionTaken: "skipped_close_exempt_label",
        reason: "maintainer accepted large PR",
      };
    }
  }
  const closeExemptReason = prAutoCloseExemptDecisionReason(item, decision.closeReason);
  if (closeExemptReason) {
    return {
      ok: false,
      actionTaken: "skipped_close_exempt_label",
      reason: closeExemptReason,
    };
  }
  if (decision.closeReason === "unconfirmed_product_direction") {
    const productDirectionBlock = unconfirmedProductDirectionDecisionBlockReason(item, decision);
    if (productDirectionBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: productDirectionBlock,
      };
    }
  }
  if (decision.closeReason === "unsponsored_feature_request") {
    const unsponsoredFeatureBlock = unsponsoredFeatureDecisionBlockReason(item, decision);
    if (unsponsoredFeatureBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: unsponsoredFeatureBlock,
      };
    }
  }
  if (decision.closeReason === "stalled_unproven_pr") {
    const stalledUnprovenBlock = stalledUnprovenPrDecisionBlockReason(item, decision);
    if (stalledUnprovenBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: stalledUnprovenBlock,
      };
    }
  }
  if (decision.closeReason === "abandoned_pr") {
    const abandonedBlock = abandonedPrDecisionBlockReason(item, decision);
    if (abandonedBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: abandonedBlock,
      };
    }
  }
  if (decision.closeReason === "author_pr_budget_exceeded") {
    const authorBudgetBlock = authorPrBudgetDecisionBlockReason(item, decision);
    if (authorBudgetBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: authorBudgetBlock,
      };
    }
  }
  if (decision.closeReason === "stale_version_bug") {
    const staleVersionBlock = staleVersionBugDecisionBlockReason(item, decision);
    if (staleVersionBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: staleVersionBlock,
      };
    }
  }
  if (decision.closeReason === "obsolete_fix_pr") {
    const obsoleteFixBlock = obsoleteFixPrDecisionBlockReason(item);
    if (obsoleteFixBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: obsoleteFixBlock,
      };
    }
  }
  if (!decision.summary.trim()) {
    return { ok: false, actionTaken: "skipped_invalid_decision", reason: "missing summary" };
  }
  if (requireCloseComment && !hasUsableCloseComment(decision.closeComment)) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: "missing close comment",
    };
  }
  if (decision.evidence.length === 0) {
    return { ok: false, actionTaken: "skipped_invalid_decision", reason: "missing evidence" };
  }
  if (
    isImplementationCloseReason(decision.closeReason) &&
    !hasImplementationSourceEvidence(decision)
  ) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: `${decision.closeReason} requires evidence with file and sha`,
    };
  }
  if (item.kind === "pull_request" && isImplementationCloseReason(decision.closeReason)) {
    const implementationPullRequestBlock = verifiedImplementationPullRequestBlockReason(
      item,
      decision,
    );
    if (implementationPullRequestBlock) {
      return {
        ok: false,
        actionTaken: "skipped_invalid_decision",
        reason: implementationPullRequestBlock,
      };
    }
  }
  if (isImplementationCloseReason(decision.closeReason) && !decision.fixedSha?.trim()) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: `${decision.closeReason} requires fixedSha`,
    };
  }
  if (
    isImplementationCloseReason(decision.closeReason) &&
    decision.fixedAt &&
    !hasValidFixedAt(decision)
  ) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: `${decision.closeReason} fixedAt must be an ISO timestamp`,
    };
  }
  if (
    isImplementationCloseReason(decision.closeReason) &&
    !decision.fixedRelease?.trim() &&
    !hasValidFixedAt(decision)
  ) {
    return {
      ok: false,
      actionTaken: "skipped_invalid_decision",
      reason: `${decision.closeReason} requires fixedRelease or fixedAt`,
    };
  }
  const requiredDocsSources = options.requiredDocsSources ?? {};
  if (
    item.kind === "issue" &&
    isImplementationCloseReason(decision.closeReason) &&
    !decision.fixedRelease?.trim() &&
    Object.entries(requiredDocsSources).some(
      ([page, file]) =>
        !decision.evidence.some(
          (entry) =>
            entry.repo === item.repo &&
            file &&
            entry.file === file &&
            entry.sha &&
            /^[a-f0-9]{40}$/.test(entry.sha) &&
            entry.sha === options.reviewedMainSha &&
            docsPageUrl(entry.file, entry.repo, profile) === page,
        ),
    )
  ) {
    return {
      ok: false,
      actionTaken: "kept_open",
      reason:
        "main-only fix needs evidence from the reported docs page at the reviewed main commit",
    };
  }
  return { ok: true };
}

export function isImplementationCloseReason(reason: CloseReason): boolean {
  return reason === "implemented_on_main" || reason === "mostly_implemented_on_main";
}
