import {
  oversizedPrCloseEnabled,
  oversizedPullRequestLiveBlock,
  parseOversizedPullRequestEvidence,
} from "./clawsweeper-oversized-pr-policy.js";
import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import { GitHubRuntimeBudgetError } from "./clawsweeper-github-runtime.js";
import { GitHubRateLimitError } from "./github-retry.js";
import {
  unconfirmedProductDirectionCloseEnabled,
  unsponsoredFeatureCloseEnabled,
} from "./policy-flags.js";
import { repositoryManagedPullRequestCloseReason } from "./repository-profiles.js";
import { STALE_INSUFFICIENT_INFO_MIN_INACTIVE_DAYS } from "./clawsweeper-policy.js";
import type {
  ApplyCloseGuardBlock,
  ApplyKind,
  AuthorPrBudgetApplyGate,
  CloseReason,
  Item,
} from "./clawsweeper-types.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  inactivityWindow,
  issueRecentHumanCommentBlockFromComments,
} from "./clawsweeper-apply-guard-activity.js";

type ApplyClosePolicyDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "abandonedPrApplyBlockReasonSafe"
  | "applyAuthorPrBudgetStateToReport"
  | "closeReasonEnabled"
  | "ghJson"
  | "inactivityHandoffBlock"
  | "issueRecentHumanCommentBlockSafe"
  | "stalledUnprovenPrApplyBlockReasonSafe"
  | "unconfirmedProductDirectionApplyBlockSafe"
  | "unsponsoredFeatureApplyBlockSafe"
>;

interface ApplyClosePolicyOptions {
  applyCloseReasons: ReadonlySet<CloseReason> | null;
  applyKind: ApplyKind;
  closeReason: CloseReason | undefined;
  comments?: readonly unknown[];
  currentAuthorPrBudgetApplyGate: () => AuthorPrBudgetApplyGate;
  currentObsoleteFixPrBlock: () => ApplyCloseGuardBlock | null;
  currentStaleVersionBugBlock: () => ApplyCloseGuardBlock | null;
  isCloseProposal: boolean;
  item: Item;
  markdown: string;
  number: number;
  phase: "before-canonical" | "after-canonical";
  state: string;
  staleMinAgeDays: number;
  storedUpdatedAt: string | undefined;
  syncCommentsOnly: boolean;
}

type ApplyCloseReasonPolicyOptions = Omit<
  ApplyClosePolicyOptions,
  "applyCloseReasons" | "applyKind" | "isCloseProposal" | "state" | "syncCommentsOnly"
> & { closeReason: CloseReason };

function inactivityPublicationBlock(
  dependencies: ApplyClosePolicyDependencies,
  { closeReason, item, phase, staleMinAgeDays }: ApplyCloseReasonPolicyOptions,
) {
  if (phase !== "before-canonical") return null;
  const days = inactivityWindow(closeReason, staleMinAgeDays);
  if (days === undefined) return null;
  const hold = dependencies.inactivityHandoffBlock(item, days, closeReason);
  return hold ? { ...hold, preserveOriginalAction: false } : null;
}

export function evaluateApplyCloseReasonPolicy(
  dependencies: ApplyClosePolicyDependencies,
  options: ApplyCloseReasonPolicyOptions,
) {
  const blocked = (
    reason: string,
    preserveOriginalAction = false,
    closePolicyHoldVerified?: true,
  ) => ({
    authorPrBudgetGate: undefined,
    block: {
      reason,
      preserveOriginalAction,
      ...(closePolicyHoldVerified ? { closePolicyHoldVerified } : {}),
    },
  });
  const allowed = (authorPrBudgetGate?: AuthorPrBudgetApplyGate) => ({
    authorPrBudgetGate,
    block: null,
  });
  const { closeReason, phase } = options;
  const managedReason = repositoryManagedPullRequestCloseReason(options.item, () =>
    dependencies.ghJson(["api", `repos/${options.item.repo}/pulls/${options.number}`]),
  );
  if (managedReason) return blocked(managedReason);

  if (phase === "before-canonical") {
    const hold = inactivityPublicationBlock(dependencies, options);
    if (hold) return { authorPrBudgetGate: undefined, block: hold };
    switch (closeReason) {
      case "oversized_pull_request": {
        if (!oversizedPrCloseEnabled())
          return blocked("oversized PR close policy is disabled", true);
        let block;
        try {
          block = oversizedPullRequestLiveBlock(
            parseOversizedPullRequestEvidence(
              frontMatterValue(options.markdown, "oversized_pull_request"),
            ),
            dependencies.ghJson(["api", `repos/${options.item.repo}/pulls/${options.number}`]),
          );
        } catch (error) {
          if (error instanceof GitHubRuntimeBudgetError || error instanceof GitHubRateLimitError)
            throw error;
          block = {
            reason: `oversized PR live revalidation failed: ${error instanceof Error ? error.message : String(error)}`,
            retryLabelRemoval: true,
          };
        }
        return block
          ? { authorPrBudgetGate: undefined, block: { ...block, preserveOriginalAction: true } }
          : allowed();
      }
      case "author_pr_budget_exceeded": {
        const gate = options.currentAuthorPrBudgetApplyGate();
        return gate.allowed ? allowed(gate) : blocked(gate.reason);
      }
      case "unsponsored_feature_request": {
        if (!unsponsoredFeatureCloseEnabled()) {
          return blocked("unsponsored feature-request apply policy is disabled", true);
        }
        const block = dependencies.unsponsoredFeatureApplyBlockSafe(options.number, options.item);
        return block ? blocked(block.reason, false, block.closePolicyHoldVerified) : allowed();
      }
      case "stale_version_bug": {
        const block = options.currentStaleVersionBugBlock();
        return block ? blocked(block.reason, false, block.closePolicyHoldVerified) : allowed();
      }
      case "obsolete_fix_pr": {
        const block = options.currentObsoleteFixPrBlock();
        return block ? blocked(block.reason, false, block.closePolicyHoldVerified) : allowed();
      }
      case "stale_insufficient_info": {
        const block =
          options.comments === undefined
            ? dependencies.issueRecentHumanCommentBlockSafe(
                options.number,
                STALE_INSUFFICIENT_INFO_MIN_INACTIVE_DAYS,
              )
            : issueRecentHumanCommentBlockFromComments(
                options.comments,
                STALE_INSUFFICIENT_INFO_MIN_INACTIVE_DAYS,
              );
        return block ? blocked(block.reason, false, block.closePolicyHoldVerified) : allowed();
      }
      default:
        return allowed();
    }
  }

  switch (closeReason) {
    case "unconfirmed_product_direction": {
      if (!unconfirmedProductDirectionCloseEnabled()) {
        return blocked("unconfirmed product-direction apply policy is disabled", true);
      }
      const block = dependencies.unconfirmedProductDirectionApplyBlockSafe(
        options.number,
        options.item,
        options.storedUpdatedAt,
        frontMatterValue(options.markdown, "reviewed_at"),
      );
      return block ? blocked(block.reason, false, block.closePolicyHoldVerified) : allowed();
    }
    case "stalled_unproven_pr": {
      const reason = dependencies.stalledUnprovenPrApplyBlockReasonSafe(
        options.number,
        options.item,
      );
      return reason ? blocked(reason) : allowed();
    }
    case "abandoned_pr": {
      const reason = dependencies.abandonedPrApplyBlockReasonSafe(options.number, options.item);
      return reason ? blocked(reason) : allowed();
    }
    default:
      return allowed();
  }
}

export function evaluateApplyClosePolicy(
  dependencies: ApplyClosePolicyDependencies,
  options: ApplyClosePolicyOptions,
): {
  block:
    | (ApplyCloseGuardBlock & { preserveOriginalAction: boolean; retryLabelRemoval?: boolean })
    | null;
  markdown: string;
} {
  const {
    applyCloseReasons,
    applyKind,
    closeReason,
    isCloseProposal,
    item,
    state,
    syncCommentsOnly,
  } = options;
  let { markdown } = options;
  const allowed = () => ({ block: null, markdown });

  if (state !== "open" || !isCloseProposal || !closeReason) return allowed();
  if (
    syncCommentsOnly ||
    (applyKind !== "all" && item.kind !== applyKind) ||
    !dependencies.closeReasonEnabled(closeReason, applyCloseReasons)
  ) {
    return {
      block: inactivityPublicationBlock(dependencies, { ...options, closeReason }),
      markdown,
    };
  }

  const policy = evaluateApplyCloseReasonPolicy(dependencies, { ...options, closeReason });
  if (policy.block) return { block: policy.block, markdown };
  if (policy.authorPrBudgetGate?.allowed) {
    markdown = dependencies.applyAuthorPrBudgetStateToReport(
      markdown,
      policy.authorPrBudgetGate.state,
    );
  }
  return allowed();
}

export function liveApplyCloseReasonPolicyBlock(
  dependencies: ApplyClosePolicyDependencies &
    Pick<CreateApplyDecisionWorkflowDependencies, "resetGuardReadCache" | "withGuardReadOptions">,
  options: Omit<ApplyCloseReasonPolicyOptions, "phase">,
): (ApplyCloseGuardBlock & { preserveOriginalAction: boolean }) | null {
  dependencies.resetGuardReadCache();
  return dependencies.withGuardReadOptions({ bypassGenerationCache: true }, () => {
    for (const phase of ["before-canonical", "after-canonical"] as const) {
      const result = evaluateApplyCloseReasonPolicy(dependencies, { ...options, phase });
      if (result.block) return result.block;
    }
    return null;
  });
}
