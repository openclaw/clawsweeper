import assert from "node:assert/strict";
import test from "node:test";

import { executeApplyClose } from "../dist/clawsweeper-apply-close-execution.js";
import { createApplyGuardActivity } from "../dist/clawsweeper-apply-guard-activity.js";
import { createApplyLeaseGuards } from "../dist/clawsweeper-apply-lease-guards.js";
import { renderReviewStartStatusComment } from "../dist/clawsweeper.js";
import { primaryBodySourceSha256 } from "../dist/clawsweeper-primary-body.js";
import { isExactEventSourceRevisionChange } from "../dist/clawsweeper-source-revision.js";
import { reviewReportFrontMatter, withReviewRecord } from "./helpers.ts";

const headSha = "a".repeat(40);
const leaseOwner = "exact-pr-42";
const lease = { owner: leaseOwner, commentId: 700042, headSha };
const startedAt = new Date().toISOString();
const leaseComment = {
  id: lease.commentId,
  user: { login: "clawsweeper[bot]" },
  created_at: startedAt,
  updated_at: startedAt,
  body: renderReviewStartStatusComment({
    number: 42,
    kind: "pull_request",
    title: "Lease guard proof",
    headSha,
    startedAt,
    leaseExpiresAt: new Date(Date.parse(startedAt) + 10 * 60_000).toISOString(),
    leaseOwner,
    purpose: "apply",
  }),
};

function leaseGuards(
  calls: string[],
  activityBlock: string | null = null,
  pull = (): { state?: string; body?: string } => ({}),
) {
  return createApplyLeaseGuards({
    canonicalBoundStaleReviewReason: () => {
      calls.push("canonical");
      return null;
    },
    closeDelayMs: 0,
    currentReviewActivityBlock: () => {
      calls.push("activity");
      return activityBlock;
    },
    dryRun: false,
    getActiveApplyMutationLease: () => ({ itemNumber: 42, lease }),
    ghJson: () => {
      calls.push("pull");
      return { state: "open", head: { sha: headSha }, body: "Reviewed description.", ...pull() };
    },
    GitHubRuntimeBudgetError: class extends Error {},
    initialReviewHeadSha: headSha,
    initialPullBodySha256: primaryBodySourceSha256({ body: "Reviewed description." }),
    issueReviewCommentState: () => {
      calls.push("comments");
      return { comments: [leaseComment], leaseComments: [leaseComment] };
    },
    item: { kind: "pull_request" },
    liveIssueSourceRevision: () => headSha,
    markdownBeforeApplyDecisionMutations: "",
    number: 42,
    PATCHABLE_REVIEW_COMMENT_AUTHORS: new Set(["clawsweeper[bot]"]),
    postReviewStartStatusComment: () => ({ status: "posted", lease }),
    reportReviewRevision: headSha,
    requiresApplyMutationLease: true,
    setActiveApplyMutationLease: () => undefined,
    shouldPreserveReviewStartLease: () => false,
    targetRepo: () => "openclaw/openclaw",
  } as unknown as Parameters<typeof createApplyLeaseGuards>[0]);
}

test("a same-head merge during review context loading blocks a held-lease mutation", () => {
  const calls: string[] = [];
  const guards = leaseGuards(calls, null, () => ({
    state: calls.includes("canonical") ? "closed" : "open",
  }));
  assert.equal(guards.currentApplyMutationLeaseBlockReason(), "pull request closed during apply");
  assert.deepEqual(calls, ["activity", "pull", "comments", "canonical", "pull"]);
});

test("same-head body edits block publication and request a fresh review", () => {
  let body = "Reviewed description.";
  const guards = leaseGuards([], null, () => ({ body }));
  assert.equal(guards.currentApplyMutationLeaseBlockReason(), null);
  body = "Updated description.";
  const reason = guards.currentApplyMutationLeaseBlockReason();
  assert.ok(reason);
  assert.equal(isExactEventSourceRevisionChange("pull_request", reason), true);
  assert.equal(guards.refreshReviewStartLeaseState().blockReason, reason);
});

test("review-activity drift still blocks before any lease read", () => {
  const calls: string[] = [];
  assert.equal(
    leaseGuards(
      calls,
      "pull request review activity changed since review",
    ).currentApplyMutationLeaseBlockReason(),
    "pull request review activity changed since review",
  );
  assert.deepEqual(calls, ["activity"]);
});

test("lease acquisition keeps its own review-activity barrier", () => {
  const calls: string[] = [];
  let missing = false;
  const guards = leaseGuards(calls, null, () => (missing ? { state: "open", head: {} } : {}));
  const reserved = guards.refreshReviewStartLeaseState();
  assert.equal(reserved.lease?.commentId, lease.commentId);
  calls.length = 0;
  assert.equal(guards.acquireApplyMutationLease(reserved), null);
  assert.deepEqual(calls, ["activity", "pull", "comments", "canonical", "pull"]);
  missing = true;
  assert.equal(guards.refreshReviewStartLeaseState().incomplete, true);
  assert.equal(guards.acquireApplyMutationLease(reserved)?.incomplete, true);
});

// Unknown dependencies fail the test, so the close path uses only the listed fakes.
function strict<T extends object>(label: string, values: T): T {
  return new Proxy(values, {
    get(target, key) {
      if (key in target) return Reflect.get(target, key);
      return () => {
        throw new Error(`unexpected ${label}: ${String(key)}`);
      };
    },
  });
}

test("apply does not close an item after it loses its lease or is locked during close execution", () => {
  function run(lostAfterChecks: number, locked: boolean, missing?: "labels" | "history") {
    const { inactivityHandoffBlock } = createApplyGuardActivity({
      targetRepo: () => "openclaw/openclaw",
      ghJson: () => assert.fail("unexpected PR read"),
      ghPaged: (path: string) => {
        assert.equal(path, "repos/openclaw/openclaw/issues/42/timeline");
        if (missing === "history") throw new Error("history unavailable");
        return [];
      },
    });
    const closed: number[] = [];
    const leaseSkips: string[] = [];
    const skips: string[] = [];
    let leaseChecks = 0;
    let markdown = withReviewRecord(
      reviewReportFrontMatter({
        number: 42,
        type: "issue",
        item_updated_at: "2026-05-01T00:00:00Z",
      }),
      { decision: "close", closeReason: "stale_insufficient_info", closeComment: "Closing." },
    );
    executeApplyClose(
      strict("dependency", {
        closeReasonEnabled: () => true,
        ghJson: () => ({
          body: "Please help with this issue.",
          locked,
          ...(missing === "labels" ? {} : { labels: [] }),
        }),
        inactivityHandoffBlock,
        fetchIssueReviewComments: () => [],
        implementedOnMainPullRequestProvenanceApplyBlock: () => null,
        validateCloseDecision: () => ({ ok: true }),
        closeReasonApplyAgeSkipReason: () => null,
        issueRecentHumanCommentBlockSafe: () => null,
        normalizeLabelName: (label: string) => label,
        resetGuardReadCache: () => undefined,
        withGuardReadOptions: (_options: unknown, run: () => unknown) => run(),
        closeItem: ({ number }: { number: number }) => closed.push(number),
        ensureRuntimeDelayFits: () => undefined,
        sleepMs: () => undefined,
      }) as never,
      strict("option", {
        applyCloseReasons: null,
        applyKind: "all",
        closeReason: "stale_insufficient_info",
        closeLimitReached: false,
        requiredMaintainerDecision: null,
        item: {
          kind: "issue",
          number: 42,
          labels: [],
          repo: "openclaw/openclaw",
          authorAssociation: "NONE",
        },
        number: 42,
        repo: "openclaw/openclaw",
        dryRun: false,
        isRetryableSkippedClose: false,
        getMarkdown: () => markdown,
        setMarkdown: (value: string) => (markdown = value),
        itemsDir: "items",
        closedDir: "closed",
        minAgeMs: 0,
        minAgeDescription: "0 minutes",
        staleMinAgeDays: 60,
        closeDelayMs: 0,
        reviewComment: "Closing.",
        emitEventApplyProof: false,
        postProofCoveringPrFreshnessBlock: () => null,
        postProofFreshnessBlock: () => null,
        currentSameAuthorPairBlockReason: () => null,
        currentObsoleteFixPrBlock: () => null,
        currentStaleVersionBugBlock: () => null,
        currentAuthorPrBudgetApplyGate: () => ({ block: null }),
        setCloseMutationPolicyGuard: () => undefined,
        currentApplyMutationLeaseBlockReason: () =>
          ++leaseChecks > lostAfterChecks ? "apply mutation lease is not held" : null,
        recordReviewLeaseSkip: (reason: string) => (leaseSkips.push(reason), false),
        markApplySkipped: (action: string) => skips.push(action),
        archiveClosed: () => undefined,
        onClosed: () => false,
        logProgress: () => undefined,
      }) as never,
    );
    return { closed, leaseSkips, skips };
  }
  for (const [name, lostAfterChecks, expectedClosed, locked] of [
    ["lease held", Infinity, [42], false],
    ["lease lost after the first check", 1, [], false],
    // Issues get no closeout comment, so the close guard's live read is the only lock check.
    ["issue locked after review", Infinity, [], true],
  ] as const) {
    const { closed, leaseSkips, skips } = run(lostAfterChecks, locked);
    assert.deepEqual(closed, expectedClosed, name);
    assert.deepEqual(
      leaseSkips,
      expectedClosed.length || locked ? [] : ["apply mutation lease is not held"],
      name,
    );
    assert.deepEqual(skips, locked ? ["skipped_locked_conversation"] : [], name);
  }
  for (const missing of ["labels", "history"] as const) {
    assert.deepEqual(
      run(Infinity, false, missing),
      { closed: [], leaseSkips: [], skips: ["kept_open"] },
      missing,
    );
  }
});
