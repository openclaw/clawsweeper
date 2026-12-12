import type { CreateApplyDecisionWorkflowDependencies } from "./clawsweeper-apply-dependencies.js";
import type {
  Item,
  ItemContext,
  PrStatusLabelKind,
  StalePullRequestReviewHead,
} from "./clawsweeper-types.js";
import { frontMatterValue, replaceFrontMatterValue } from "./report-front-matter.js";
import { reportReviewDecision } from "./report-review-decision.js";
import { prStatusLabelForKind, prStatusLabelKindFromReport } from "./clawsweeper-label-policy.js";

type ApplyPullRequestLabelDependencies = Pick<
  CreateApplyDecisionWorkflowDependencies,
  | "removeIssueLabel"
  | "syncFeatureShowcaseLabel"
  | "syncPrRatingLabel"
  | "syncPrStatusLabel"
  | "syncRealBehaviorProofMediaLabels"
  | "syncRealBehaviorProofSufficientLabel"
  | "syncStalePullRequestReviewLabels"
>;

interface ApplyPullRequestLabelOptions {
  currentItemContext: () => ItemContext;
  dryRun: boolean;
  item: Item;
  labelSyncFreshEnough: () => boolean;
  markdown: string;
  number: number;
  onMutation: (parentEventId?: string | null) => void;
  staleReviewHead: StalePullRequestReviewHead | null;
}

export function syncApplyPullRequestLabels(
  dependencies: ApplyPullRequestLabelDependencies,
  options: ApplyPullRequestLabelOptions,
): {
  changed: boolean;
  currentPrStatusKind: PrStatusLabelKind | null;
  labels: string[];
  markdown: string;
} {
  const {
    syncFeatureShowcaseLabel,
    syncPrRatingLabel,
    syncPrStatusLabel,
    syncRealBehaviorProofMediaLabels,
    syncRealBehaviorProofSufficientLabel,
    syncStalePullRequestReviewLabels,
  } = dependencies;
  const {
    currentItemContext,
    dryRun,
    item,
    labelSyncFreshEnough,
    number,
    onMutation,
    staleReviewHead,
  } = options;
  let { markdown } = options;
  let labels = item.labels;
  let changed = false;
  let currentPrStatusKind: PrStatusLabelKind | null = null;
  const applyLabels = (result: { labels: string[]; changed: boolean }): void => {
    item.labels = result.labels;
    labels = result.labels;
    changed ||= result.changed;
  };

  if (staleReviewHead?.retraction) {
    const ready = prStatusLabelForKind("ready_for_maintainer_look").name;
    if (labels.includes(ready)) {
      if (!dryRun) dependencies.removeIssueLabel(number, ready, onMutation);
      applyLabels({ labels: labels.filter((label) => label !== ready), changed: true });
    }
    return { changed, currentPrStatusKind, labels, markdown };
  }
  if (staleReviewHead) {
    applyLabels(syncStalePullRequestReviewLabels({ number, labels, dryRun, onMutation }));
    markdown = replaceFrontMatterValue(
      markdown,
      "current_pull_head_sha",
      staleReviewHead.liveHeadSha,
    );
    return { changed, currentPrStatusKind, labels, markdown };
  }
  if (!labelSyncFreshEnough()) {
    return { changed, currentPrStatusKind, labels, markdown };
  }

  const decision = reportReviewDecision(markdown);
  const proof = decision.hostProof;
  applyLabels(syncRealBehaviorProofSufficientLabel({ number, labels, proof, dryRun, onMutation }));

  applyLabels(syncRealBehaviorProofMediaLabels({ number, labels, proof, dryRun, onMutation }));

  applyLabels(
    syncPrRatingLabel({
      number,
      labels,
      rating: decision.prRating,
      reviewFailed: frontMatterValue(markdown, "review_status") === "failed",
      dryRun,
      onMutation,
    }),
  );

  applyLabels(
    syncFeatureShowcaseLabel({
      number,
      labels,
      isPullRequest: true,
      itemCategory: decision.itemCategory,
      requiresNewFeature: decision.requiresNewFeature,
      showcase: decision.featureShowcase,
      securityReview: decision.securityReview,
      overallCorrectness: decision.overallCorrectness,
      dryRun,
      onMutation,
    }),
  );

  currentPrStatusKind = prStatusLabelKindFromReport(markdown, currentItemContext(), labels);
  applyLabels(
    syncPrStatusLabel({ number, labels, statusKind: currentPrStatusKind, dryRun, onMutation }),
  );

  return { changed, currentPrStatusKind, labels, markdown };
}
