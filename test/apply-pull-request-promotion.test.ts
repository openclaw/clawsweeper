import assert from "node:assert/strict";
import test from "node:test";

import { promoteApplyPullRequest } from "../dist/clawsweeper-apply-pull-request-promotion.js";
import { item, workPlanCandidateReport } from "./helpers.ts";

const cases = [
  { name: "an unguarded PR", overrides: {}, promoted: true },
  {
    name: "a protected label",
    overrides: { labels: ["merge-risk: 🚨 security-boundary"] },
    promoted: false,
  },
  { name: "a maintainer author", overrides: { authorAssociation: "MEMBER" }, promoted: false },
];

for (const { name, overrides, promoted } of cases) {
  test(`close promotion ${promoted ? "replaces" : "keeps"} the finished review for ${name}`, () => {
    const markdown = workPlanCandidateReport({ type: "pull_request" });
    const result = promoteApplyPullRequest(
      {
        authorPrBudgetAgeSkipReason: () => "too young",
        authorPrBudgetPromotion: () => null,
        closeReasonEnabled: () => true,
        itemSnapshotHash: () => "hash",
        livePullRequestHasNoDiff: () => false,
        pullRequestClosePromotion: () => ({ closeReason: "low_signal_unmergeable_pr" }),
        upgradeNoDiffPullRequestReport: (report: string) => report,
        upgradePullRequestClosePromotionReport: () => "close report",
      } as never,
      {
        action: "kept_open",
        applyCloseReasons: null,
        closeReason: undefined,
        currentItemContext: () => ({}),
        decision: "keep_open",
        isCloseProposal: false,
        item: item({ kind: "pull_request", ...overrides }),
        markdown,
        resetCoverageProof: () => {},
        staleMinAgeDays: 60,
        state: "open",
      } as never,
    );
    assert.equal(result.isCloseProposal, promoted);
    assert.equal(result.markdown, promoted ? "close report" : markdown);
  });
}
