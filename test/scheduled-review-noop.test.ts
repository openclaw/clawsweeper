import assert from "node:assert/strict";
import test from "node:test";
import { classifyScheduledReviewNoop } from "../dist/scheduled-review-noop.js";
import { reviewVersionMarkerFromReport } from "../dist/clawsweeper-review-comment-automation.js";
import { itemSourceRevisionSha256 } from "../dist/clawsweeper-source-revision.js";

const issue = {
  number: 41,
  title: "Unchanged issue",
  body: "Original body",
  state: "open",
  locked: false,
  updated_at: "2026-08-09T21:12:38Z",
  labels: [
    { name: "status: ready for maintainer look" },
    { name: "mantis: telegram-visible-proof" },
  ],
};
function fixture(overrides: Record<string, unknown> = {}, reporter = "reporter") {
  const humanComments = [
    {
      id: 1,
      user: { login: reporter },
      body: "Human evidence",
      created_at: "2026-08-09T19:00:00Z",
      updated_at: "2026-08-09T19:00:00Z",
    },
  ];
  const revision = itemSourceRevisionSha256(issue, humanComments);
  const botComment = {
    id: 2,
    user: { login: "clawsweeper[bot]" },
    body: `Review unchanged\n\n<!-- clawsweeper-review-version item=41 reviewed_at=2026-08-09T21:12:33Z sha=na source_revision=${revision} lease_owner=old lease_comment_id=2 v=1 -->\n\n<!-- clawsweeper-review item=41 -->`,
    created_at: "2026-08-09T20:00:00Z",
    updated_at: "2026-08-09T21:12:33Z",
  };
  return {
    decision: { sourceAction: "scheduled_hot_intake", sourceUpdatedAt: issue.updated_at },
    issue,
    comments: [...humanComments, botComment],
    ...overrides,
  };
}

test("claim-time classifier accepts trusted owned activity through timestamp settling", () => {
  assert.deepEqual(classifyScheduledReviewNoop(fixture()), {
    noop: true,
    reason: "trusted_owned_activity_only",
  });
  const boundaryIssue = { ...issue, updated_at: "2026-08-09T21:13:03Z" };
  const boundary = fixture({
    issue: boundaryIssue,
    decision: { sourceAction: "scheduled_hot_intake", sourceUpdatedAt: boundaryIssue.updated_at },
  });
  assert.equal(classifyScheduledReviewNoop(boundary).noop, true);
  const outsideIssue = { ...issue, updated_at: "2026-08-09T21:13:04Z" };
  const outside = fixture({
    issue: outsideIssue,
    decision: { sourceAction: "scheduled_hot_intake", sourceUpdatedAt: outsideIssue.updated_at },
  });
  assert.equal(classifyScheduledReviewNoop(outside).noop, false);
});
test("claim-time classifier recognizes owned activity when a commenter login has capitals", () => {
  // Production: esp-openclaw-node#67 (commenter DonnieFi) and clawhub#3439 (MoltyCel) got a
  // full review every hour. The guard recomputed the revision with lowercased logins, so it
  // never matched the revision the review comment recorded.
  assert.deepEqual(classifyScheduledReviewNoop(fixture({}, "DonnieFi")), {
    noop: true,
    reason: "trusted_owned_activity_only",
  });
});
test("claim-time classifier preserves human and mixed source changes", () => {
  const current = fixture();
  assert.equal(
    classifyScheduledReviewNoop({
      ...current,
      comments: [
        ...current.comments,
        {
          id: 3,
          user: { login: "maintainer" },
          body: "New human evidence",
          updated_at: "2026-08-09T21:12:35Z",
        },
      ],
    }).noop,
    false,
  );
});
test("claim-time classifier preserves protected and human-owned label changes", () => {
  for (const label of [
    "proof: override",
    "clawsweeper:human-review",
    "clawsweeper:manual-only",
    "clawsweeper:bulk-filed",
    "release-blocker",
  ]) {
    const current = fixture();
    const changedIssue = { ...current.issue, labels: [...current.issue.labels, { name: label }] };
    assert.equal(
      classifyScheduledReviewNoop({ ...current, issue: changedIssue }).noop,
      false,
      label,
    );
  }
});
test("claim-time classifier checks a fresh issue answer across queued timestamp drift", (t) => {
  const current = fixture();
  const queued = {
    ...current,
    decision: { ...current.decision, sourceUpdatedAt: "2026-08-09T21:09:00Z" },
  };
  let now = Date.parse("2026-08-09T21:19:00Z");
  t.mock.method(Date, "now", () => now);
  assert.equal(classifyScheduledReviewNoop(queued).noop, true);
  assert.equal(
    classifyScheduledReviewNoop({ ...queued, issue: { ...issue, body: "New evidence" } }).noop,
    false,
  );
  now = Date.parse("2026-08-10T21:19:00Z");
  assert.equal(classifyScheduledReviewNoop(queued).noop, false);
  assert.equal(
    classifyScheduledReviewNoop({ ...current, comments: current.comments.slice(0, 1) }).noop,
    false,
  );
});

test("backfill still owes policy refreshes and failed publications", (t) => {
  const current = fixture();
  t.mock.method(Date, "now", () => Date.parse("2026-08-09T21:19:00Z"));
  const decision = { ...current.decision, sourceAction: "scheduled_normal_backfill" };
  assert.equal(
    classifyScheduledReviewNoop({
      ...current,
      decision: { ...decision, policyRefreshFrom: "2026-08-09T21:12:33Z" },
    }).noop,
    false,
  );
  const bot = current.comments[1]!;
  current.comments.push({
    ...bot,
    id: 3,
    body: bot.body
      .replace("Review unchanged", "<!-- clawsweeper-verdict:needs-human item=41 -->")
      .replace("lease_comment_id=2", "lease_comment_id=3")
      .replace("21:12:33Z", "21:15:00Z"),
  });
  assert.equal(classifyScheduledReviewNoop({ ...current, decision }).noop, false);
});

test("scheduled issue reviews honor the requested branch and one-off instructions", (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-08-09T21:19:00Z"));
  const current = fixture();
  const decision = { ...current.decision, targetBranch: "master" };
  assert.equal(classifyScheduledReviewNoop({ ...current, decision }).noop, false);
  const bot = current.comments[1]!;
  const marker = reviewVersionMarkerFromReport(`---
number: 41
type: issue
reviewed_at: ${bot.updated_at}
item_source_revision: ${itemSourceRevisionSha256(issue, current.comments)}
target_branch: master
---`);
  bot.body = `${marker}\n\n<!-- clawsweeper-review item=41 -->`;
  assert.equal(classifyScheduledReviewNoop({ ...current, decision }).noop, true);
  assert.equal(
    classifyScheduledReviewNoop({
      ...current,
      decision: { ...decision, additionalPrompt: "Check the latest release" },
    }).noop,
    false,
  );
});

test("backfill uses the current publication when an older success still exists", (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-08-09T21:19:00Z"));
  const current = fixture();
  const decision = { sourceAction: "scheduled_normal_backfill" };
  const bot = current.comments[1]!;
  const failure = {
    ...bot,
    id: 3,
    body: "Codex review: publication failed closed.\n\n<!-- clawsweeper-review item=41 -->",
  };
  current.comments.push(failure);
  assert.equal(classifyScheduledReviewNoop({ ...current, decision }).noop, false);
  bot.body = bot.body.replace("lease_comment_id=2", "lease_comment_id=4");
  assert.equal(classifyScheduledReviewNoop({ ...current, decision }).noop, true);
});

test("claim-time classifier requires an exact durable pull request head", () => {
  const current = fixture();
  const pull = { ...current.issue, pull_request: { url: "https://api.github.test/pulls/41" } };
  const comments = current.comments.map((comment) =>
    comment.id === 2 ? { ...comment, body: comment.body.replace("sha=na", "sha=abc123") } : comment,
  );
  assert.equal(classifyScheduledReviewNoop({ ...current, issue: pull, comments }).noop, false);
  assert.equal(
    classifyScheduledReviewNoop({ ...current, issue: pull, comments, liveHeadSha: "def456" }).noop,
    false,
  );
  assert.equal(
    classifyScheduledReviewNoop({ ...current, issue: pull, comments, liveHeadSha: "abc123" }).noop,
    true,
  );
});

test("planner does not offer an issue whose only post-review activity is ClawSweeper's own write", async () => {
  // Production: clawhub issues were offered every ~15 minutes (scheduled no-op
  // runs) and fully re-reviewed every ~2 hours, because each review's own
  // comment edit and label sync moved updated_at past reviewed_at.
  const { createReviewPlanningInventory } =
    await import("../dist/clawsweeper-review-planning-inventory.js");
  const repo = "openclaw/clawhub";
  const { issue: liveIssue, comments } = fixture();
  const now = Date.parse("2026-08-09T22:30:00Z");
  const item = {
    repo,
    number: 41,
    kind: "issue",
    labels: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: liveIssue.updated_at,
  };
  const review = {
    reviewStatus: "complete",
    reviewedAt: "2026-08-09T21:12:33Z",
    itemUpdatedAt: "2026-08-09T21:12:20Z",
  };
  const index = { byKey: new Map([[`${repo}#41`, review]]) };
  const inventoryFor = (live: unknown, liveComments: unknown[]) => {
    const reads: string[] = [];
    const inventory = createReviewPlanningInventory({
      targetRepo: () => repo,
      ghJson: (args: string[]) => {
        reads.push(args[1]!);
        return args[1]!.includes("/comments") ? [liveComments] : live;
      },
      ghJsonLinesPage: () => ({ items: [], nextPath: null }),
      normalizeAuthorAssociation: () => "CONTRIBUTOR",
    } as never);
    return { inventory, reads };
  };

  const owned = inventoryFor(liveIssue, comments);
  assert.equal(owned.inventory.dueCandidate(item, "/nonexistent", now, undefined, index), null);
  assert.equal(owned.reads.length, 2);

  const human = {
    id: 3,
    user: { login: "reporter" },
    body: "Still broken on 2.1",
    created_at: "2026-08-09T21:12:38Z",
    updated_at: "2026-08-09T21:12:38Z",
  };
  const changed = inventoryFor(liveIssue, [...comments, human]);
  assert.equal(
    changed.inventory.dueCandidate(item, "/nonexistent", now, undefined, index)?.item.number,
    41,
  );

  // Normal cadence still applies: a week later the issue is offered without
  // any ownership read, so target-branch drift keeps being reviewed.
  const later = inventoryFor(liveIssue, comments);
  assert.equal(
    later.inventory.dueCandidate(item, "/nonexistent", now + 8 * 86_400_000, undefined, index)?.item
      .number,
    41,
  );
  assert.equal(later.reads.length, 0);
});

test("hot intake does not re-offer a cadence-due issue whose only activity is ClawSweeper's own write", async () => {
  // Production: esp-openclaw-node#92 reached queue revision 364. It was due on its normal
  // cadence, so the activity-only planner check never ran, and every hot pass offered it.
  // Each offer ended as a trusted_owned_activity_only no-op that recorded nothing.
  const { createReviewPlanningInventory } =
    await import("../dist/clawsweeper-review-planning-inventory.js");
  const { createReviewPlanningHotIntake } =
    await import("../dist/clawsweeper-review-planning-hot-intake.js");
  const repo = "openclaw/esp-openclaw-node";
  const { issue: liveIssue, comments } = fixture({}, "DonnieFi");
  const now = Date.parse("2026-08-20T00:00:00Z");
  const item = {
    repo,
    number: 41,
    kind: "issue",
    labels: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: liveIssue.updated_at,
  };
  const review = { reviewStatus: "complete", reviewedAt: "2026-08-09T21:12:33Z" };
  const hotIntakeFor = (liveComments: unknown[]) => {
    const dependencies = {
      targetRepo: () => repo,
      ghJson: (args: string[]) => (args[1]!.includes("/comments") ? [liveComments] : liveIssue),
      ghJsonLinesPage: () => ({ items: [], nextPath: null }),
      normalizeAuthorAssociation: () => "CONTRIBUTOR",
    } as never;
    const inventory = createReviewPlanningInventory(dependencies);
    return createReviewPlanningHotIntake({ ...(dependencies as object), ...inventory } as never);
  };

  const owned = hotIntakeFor(comments);
  assert.equal(owned.shouldSkipScheduledHotIntakeExactReview(item, review, now, undefined), true);

  const human = {
    id: 3,
    user: { login: "DonnieFi" },
    body: "Still broken on 2.1",
    created_at: "2026-08-09T21:12:38Z",
    updated_at: "2026-08-09T21:12:38Z",
  };
  const changed = hotIntakeFor([...comments, human]);
  assert.equal(
    changed.shouldSkipScheduledHotIntakeExactReview(item, review, now, undefined),
    false,
  );

  // Production: esp-openclaw-node#92 and clawscan#69 kept getting hot offers after #2209
  // because their reviews predate the current review policy. The claim-time no-op ignores
  // policy, so each offer was a no-op and the policy re-review never happened.
  const stalePolicy = { ...review, reviewPolicy: "old-policy" };
  assert.equal(
    owned.shouldSkipScheduledHotIntakeExactReview(item, stalePolicy, now, "new-policy"),
    true,
  );
  assert.equal(
    changed.shouldSkipScheduledHotIntakeExactReview(item, stalePolicy, now, "new-policy"),
    false,
  );
  // Backfill still offers it, so the policy re-review happens there as a real review.
  const backfill = createReviewPlanningInventory({
    targetRepo: () => repo,
    ghJson: (args: string[]) => (args[1]!.includes("/comments") ? [comments] : liveIssue),
    ghJsonLinesPage: () => ({ items: [], nextPath: null }),
    normalizeAuthorAssociation: () => "CONTRIBUTOR",
  } as never);
  const index = { byKey: new Map([[`${repo}#41`, stalePolicy]]) };
  const candidate = backfill.dueCandidate(item, "/nonexistent", now, "new-policy", index);
  assert.equal(candidate?.item.number, 41);
  assert.equal(candidate?.item.policyRefreshFrom, review.reviewedAt);

  // Never reviewed: a hot offer stays eligible without any ownership read.
  assert.equal(owned.shouldSkipScheduledHotIntakeExactReview(item, null, now, undefined), false);
});
