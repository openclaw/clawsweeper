import assert from "node:assert/strict";
import {
  applyClosedUnmergedCanonicalBlockedReport,
  staleCanonicalPullRequestNumber,
} from "../dist/clawsweeper-coverage-proof.js";
import { createApplyReviewGuards } from "../dist/clawsweeper-apply-review-guards.js";
import { isExactEventSourceRevisionChange } from "../dist/clawsweeper-source-revision.js";
import test from "node:test";
import { readCommitChecks } from "../dist/github-commit-checks.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  requiredCheckAttempts,
  requiredCheckFailures,
  verifyRetiredCheckFailures,
} from "../dist/required-check-readiness.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { readReviewRecord } from "../dist/review-record.js";
import { createReviewedPrActivityCursor } from "../dist/review-activity-cursor.js";
import { parseDecision, renderReviewStartStatusComment } from "../dist/clawsweeper.js";
import {
  closeDecision,
  item,
  reviewFinding,
  promotionGhMock,
  withMockGh,
  runApplyDecisionsForTest,
  readText,
} from "./helpers.ts";

const head = "a".repeat(40);
const failed = {
  id: 1,
  name: "required-build",
  appId: 15368,
  latestWorkflowSuite: true,
  headSha: head,
  startedAt: "2026-12-10T00:00:00Z",
  completedAt: "2026-12-10T00:01:00Z",
  status: "completed",
  conclusion: "failure",
  isRequired: true,
  failureDetails: { excerpt: "Build failed", truncated: false, annotationsComplete: true },
  url: "https://github.com/openclaw/openclaw/actions/runs/1",
};
const later = {
  ...failed,
  id: 2,
  startedAt: "2026-12-11T00:00:00Z",
  completedAt: "2026-12-11T00:01:00Z",
};

const requiredBuild = { name: "required-build", appId: 15368 };
const pending = {
  ...later,
  status: "queued",
  conclusion: null,
  startedAt: null,
  completedAt: null,
};
const drift = "required checks changed since review";
const status = (id, state, fields = {}) => ({
  id,
  context: "gate",
  state,
  createdAt: "2026-12-11T00:00:00Z",
  ...fields,
});
function checks(runs = [failed], fields = {}) {
  return {
    complete: true,
    headSha: head,
    requiredChecks: [requiredBuild],
    checkRuns: runs,
    statuses: [],
    requiredStatusesComplete: true,
    ...fields,
  };
}
const selectorCases = [
  { name: "omitted CI risk", runs: [failed], pass: false },
  {
    name: "confirmed check despite incomplete statuses",
    runs: [failed],
    complete: false,
    checkRunsComplete: true,
    statusesComplete: false,
    pass: false,
  },
  {
    name: "ruleset hold with unreadable classic authority",
    runs: [{ ...failed, requiredWorkflowEligible: true }],
    requirements: [{ name: "required-build", appId: 15368, ruleset: true }],
    pass: false,
  },
  {
    name: "same check matches two requirements",
    runs: [failed],
    requirements: [
      { name: "required-build", appId: 15368 },
      { name: "required-build", appId: null },
    ],
    pass: false,
  },
  {
    name: "last completed failure wins overlapping completed runs",
    runs: [
      { ...failed, completedAt: "2026-12-12T00:00:00Z" },
      { ...later, conclusion: "success" },
    ],
    pass: false,
  },
  {
    name: "newest pending attempt supersedes an overlapping completed failure",
    runs: [
      { ...failed, completedAt: "2026-12-12T00:00:00Z" },
      { ...later, status: "in_progress", conclusion: null, completedAt: null },
    ],
    pass: true,
  },
  { name: "completed timeout", runs: [{ ...failed, conclusion: "timed_out" }], pass: false },
  {
    name: "newer ineligible suite supersedes the failed suite",
    runs: [
      { ...failed, requiredWorkflowEligible: false, workflowId: 1 },
      { ...later, conclusion: "success", requiredWorkflowEligible: false, workflowId: 1 },
    ],
    requirements: [{ name: "required-build", appId: 15368, ruleset: true }],
    pass: true,
  },
  {
    name: "failed manual workflow ignored",
    runs: [
      { ...failed, conclusion: "success", requiredWorkflowEligible: true, workflowId: 1 },
      { ...later, requiredWorkflowEligible: false, workflowId: 1 },
    ],
    requirements: [{ name: "required-build", appId: 15368, ruleset: true }],
    pass: true,
  },
  {
    name: "action-required is not a failed execution",
    runs: [{ ...failed, conclusion: "action_required" }],
    pass: true,
  },
  {
    name: "pending latest attempt",
    runs: [failed, { ...later, status: "in_progress", conclusion: null, completedAt: null }],
    pass: true,
  },
  {
    name: "successful latest attempt",
    runs: [failed, { ...later, conclusion: "success" }],
    pass: true,
  },
  { name: "optional failure", runs: [failed], requirements: [], pass: true },
  { name: "unknown requirement", runs: [failed], requirements: undefined, pass: true },
  { name: "wrong check app", runs: [{ ...failed, appId: 7, isRequired: true }], pass: true },
  { name: "unknown check app", runs: [{ ...failed, appId: null }], pass: true },
  {
    name: "any-app requirement",
    runs: [{ ...failed, appId: 7 }],
    requirements: [{ name: "required-build", appId: null }],
    pass: false,
  },
  {
    name: "newer wrong-app success",
    runs: [failed, { ...later, appId: 7, conclusion: "success" }],
    pass: false,
  },
  { name: "other head", runs: [{ ...failed, headSha: "b".repeat(40) }], pass: true },
  { name: "incomplete attempts", runs: [failed], complete: false, pass: true },
  {
    name: "missing diagnostics for a confirmed failure",
    runs: [
      { ...failed, failureDetails: { excerpt: "", truncated: true, annotationsComplete: false } },
    ],
    pass: false,
  },
  {
    name: "required commit status despite unrelated missing app history",
    requirements: [
      { name: "required-gate", appId: null },
      { name: "different-context", appId: 15368 },
    ],
    historyComplete: false,
    runs: [],
    statuses: [
      {
        id: 3,
        appId: 15368,
        context: "required-gate",
        state: "failure",
        createdAt: "2026-12-10T00:00:00Z",
        isRequired: true,
      },
    ],
    pass: false,
  },
];
for (const scenario of selectorCases) {
  test(`required-check selection: ${scenario.name}`, () => {
    const value = checks(scenario.runs, {
      complete: scenario.complete ?? true,
      checkRunsComplete: scenario.checkRunsComplete,
      statusesComplete: scenario.statusesComplete,
      requiredChecks: Object.hasOwn(scenario, "requirements")
        ? scenario.requirements
        : [requiredBuild],
      statuses: scenario.statuses ?? [],
      requiredStatusesComplete: scenario.historyComplete ?? true,
    });
    assert.equal(requiredCheckFailures(value, head).length > 0, !scenario.pass);
  });
}

function reviewFor(pullChecks, overrides = {}, source?: { dir: string; sha: string }) {
  const subject = item({ kind: "pull_request" });
  const decision = parseDecision(
    closeDecision({
      decision: "keep_open",
      closeReason: "none",
      risks: [],
      nextStep: { kind: "none", text: "" },
      overallCorrectness: "patch is correct",
      reviewFindings: [reviewFinding({ title: "Non-blocking advice", priority: 3 })],
      retiredCheckFailures: [],
      productReview: {
        kind: "bug_fix",
        userProblem: "A demonstrated defect.",
        fixScope: "complete",
        worthIt: "yes",
        reason: "The repair is worthwhile.",
      },
      realBehaviorProof: {
        status: "sufficient",
        evidenceKind: "terminal",
        needsContributorAction: false,
        summary: "Captured runtime proof.",
        dataModelCompatibility: "not_applicable",
      },
      prRating: {
        proofTier: "A",
        patchTier: "B",
        overallTier: "B",
        summary: "Supported repair.",
        nextSteps: [],
      },
      ...overrides,
    }),
  );
  decision.localCheckoutAccess = "verified";
  if (source)
    decision.verifiedRetiredCheckFailures = verifyRetiredCheckFailures(
      decision.retiredCheckFailures,
      source.dir,
      source.sha,
      head,
    );
  const context = {
    issue: {},
    comments: [],
    timeline: [],
    pullRequest: { head: { sha: head } },
    pullReviewActivityCursor: createReviewedPrActivityCursor({
      reviews: [],
      inlineComments: [],
      reviewThreads: [],
    }),
    pullChecks,
  };
  const report = markdownFor({
    item: subject,
    decision,
    context,
    git: { mainSha: source?.sha ?? "c".repeat(40), latestRelease: null },
    action: { actionTaken: "kept_open", closeComment: "" },
    reviewMode: "propose",
    snapshotHash: "fixture",
    contentDigest: "fixture",
    reviewPolicy: "fixture",
    runtime: { model: "fixture", reasoningEffort: "none" },
    reviewLeaseOwner: "fixture",
    reviewLeaseCommentId: 1,
  });
  const stored = readReviewRecord(report)!.decision;
  assert.deepEqual(stored.reviewFindings, decision.reviewFindings);
  assert.equal(stored.overallCorrectness, decision.overallCorrectness);
  assert.deepEqual(stored.prRating, decision.prRating);
  assert.equal(stored.retiredCheckFailures, undefined);
  assert.equal(stored.verifiedRetiredCheckFailures, undefined);
  const comment = renderReviewCommentFromReport(report, "none");
  return {
    subject,
    decision,
    context,
    report,
    stored,
    comment,
    pass: comment.includes("clawsweeper-verdict:pass"),
  };
}
function guardFor(review, currentPullChecks = () => review.context.pullChecks) {
  return createApplyReviewGuards(
    {
      staleReviewCommentSyncReason: () => null,
      staleCanonicalPullRequestNumber: () => null,
    } as never,
    {
      item: review.subject,
      currentItemContext: () => review.context,
      currentPullChecks,
      getState: () => ({ markdown: review.report }),
    } as never,
  );
}

test("report readiness preserves review judgments and deduplicates shared CI holds", () => {
  const blocked = reviewFor(
    checks([failed], { requiredChecks: [requiredBuild, { ...requiredBuild, appId: null }] }),
  );
  assert.equal(blocked.pass, false);
  assert.equal(blocked.stored.risks.length, 1);
  assert.match(blocked.comment, /clawsweeper-review-state:blocked/);
  assert.equal(guardFor(blocked).canonicalBoundStaleReviewReason(blocked.report, undefined), null);
  const ready = reviewFor(checks([failed, pending]));
  assert.equal(ready.pass, true);
  assert.equal(ready.stored.risks.length, 0);
  assert.match(ready.comment, /clawsweeper-review-state:ready/);
});

const workflowRule = { repository_id: 7, path: ".github/workflows/required.yml", ref: "main" };
const workflowRun = {
  id: 11,
  run_attempt: 1,
  check_suite_id: 101,
  head_sha: head,
  path: "policy/checks/.github/workflows/required.yml@main",
  event: "pull_request",
  status: "completed",
  conclusion: "failure",
  html_url: "https://github.com/target/repo/actions/runs/11",
  pull_requests: [{ number: 123, base: { ref: "main" }, head: { sha: head } }],
};
function workflowChecks(runs = [workflowRun], rules = [workflowRule]) {
  const read = (path: string) => {
    if (path.includes("/rules/branches/"))
      return [{ type: "workflows", parameters: { workflows: rules } }];
    if (path.includes("/protection/")) return { checks: [] };
    if (path === "repositories/7") return { id: 7, full_name: "policy/checks" };
    if (path.includes("/actions/runs?")) return { total_count: runs.length, workflow_runs: runs };
    if (path.includes("/check-runs?"))
      return {
        total_count: 1,
        check_runs: [
          { id: 99, name: "optional failed job", status: "completed", conclusion: "failure" },
        ],
      };
    if (path.includes("/status?")) return { total_count: 0, statuses: [] };
    throw new Error(`Unexpected workflow read: ${path}`);
  };
  return {
    ...readCommitChecks({
      repository: "target/repo",
      sha: head,
      readPages: (paths) => paths.map(read),
      requiredForBranch: {
        branch: "main",
        pullNumber: 123,
        read: (paths) => paths.map((path) => ({ ok: true, value: read(path) })),
      },
    }),
    headSha: head,
  };
}

test("workflow-only requirements gate aggregate failures and refresh their existing report", () => {
  const unrelated = {
    ...workflowRun,
    id: 100,
    path: "other/repo/.github/workflows/required.yml@main",
  };
  for (const [fields, pass] of [
    [{}, false],
    [{ conclusion: "timed_out" }, false],
    [{ conclusion: "success" }, true],
    [{ status: "queued", conclusion: null }, true],
    [{ event: "merge_group" }, false],
    [{ event: "pull_request_target" }, false],
    [{ event: "workflow_dispatch" }, true],
    [{ head_sha: "b".repeat(40) }, true],
    [{ pull_requests: [] }, true],
    [{ pull_requests: [{ number: 123, base: { ref: "other" }, head: { sha: head } }] }, true],
    [{ path: ".github/workflows/required.yml" }, true],
    [{ path: "policy/checks/.github/workflows/required.yml@other" }, true],
  ] as const) {
    const review = reviewFor(workflowChecks([{ ...workflowRun, ...fields }, unrelated]));
    assert.equal(review.pass, pass, JSON.stringify(fields));
    assert.equal(review.stored.risks.length, pass ? 0 : 1);
    assert.equal(guardFor(review).canonicalBoundStaleReviewReason(review.report, undefined), null);
  }
  const foreignSuccess = {
    ...workflowRun,
    id: 12,
    conclusion: "success",
    pull_requests: [{ number: 124, base: { ref: "other" }, head: { sha: head } }],
  };
  assert.equal(reviewFor(workflowChecks([workflowRun, foreignSuccess])).pass, false);
  const blocked = reviewFor(workflowChecks());
  for (const next of [
    workflowChecks([
      workflowRun,
      { ...workflowRun, run_attempt: 2, status: "queued", conclusion: null },
    ]),
    workflowChecks([workflowRun, { ...workflowRun, id: 12, conclusion: "success" }]),
    ...["failure", "success", null].map((conclusion) =>
      workflowChecks([
        workflowRun,
        {
          ...workflowRun,
          id: 12,
          status: conclusion ? "completed" : "queued",
          conclusion,
          pull_requests: [],
        },
      ]),
    ),
    workflowChecks([workflowRun, { ...workflowRun, id: 12, pull_requests: [{ number: 123 }] }]),
    workflowChecks([], []),
  ]) {
    assert.equal(reviewFor(next).pass, true);
    blocked.context.pullChecks = next;
    assert.equal(
      guardFor(blocked).canonicalBoundStaleReviewReason(blocked.report, undefined),
      drift,
    );
  }
  const pending = reviewFor(
    workflowChecks([{ ...workflowRun, status: "in_progress", conclusion: null }]),
  );
  pending.context.pullChecks = workflowChecks();
  assert.equal(guardFor(pending).canonicalBoundStaleReviewReason(pending.report, undefined), drift);
});

test("retirement claims use one verified source fixture and remain attempt/requirement bound", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "required-check-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  const policy = "The allocation requirement was retired; current checks do not require it.";
  git("init", "-q");
  writeFileSync(join(dir, "policy.md"), policy + "\n");
  git("add", "policy.md");
  git("commit", "-qm", "fixture");
  const source = { dir, sha: git("rev-parse", "HEAD") };
  const claim = {
    checkId: "check-run:1",
    reason: "Fetched main removed the allocation requirement; this PR does not reintroduce it.",
    headSha: head,
    source: { sha: source.sha, file: "policy.md", line: 1, quote: policy },
  };
  const cases = [
    ["verified retirement", {}, true],
    ["unverified source", { source: { ...claim.source, quote: "Invented source" } }, false],
    ["stale retirement head", { headSha: "b".repeat(40) }, false],
    ["different attempt", { checkId: "check-run:2" }, false],
  ] as const;
  let valid;
  for (const [name, overrides, pass] of cases) {
    const review = reviewFor(
      checks(),
      { retiredCheckFailures: [{ ...claim, ...overrides }] },
      source,
    );
    assert.equal(review.pass, pass, name);
    assert.equal(review.stored.risks.length, pass ? 0 : 1, name);
    if (pass) valid = review;
  }
  const retiredWorkflow = reviewFor(
    workflowChecks(),
    {
      retiredCheckFailures: [{ ...claim, checkId: "workflow-run:11" }],
    },
    source,
  );
  assert.equal(retiredWorkflow.pass, true);
  assert.equal(
    guardFor(retiredWorkflow).canonicalBoundStaleReviewReason(retiredWorkflow.report, undefined),
    null,
  );
  retiredWorkflow.context.pullChecks = workflowChecks([{ ...workflowRun, run_attempt: 2 }]);
  assert.equal(
    guardFor(retiredWorkflow).canonicalBoundStaleReviewReason(retiredWorkflow.report, undefined),
    drift,
  );
  assert.ok(valid);
  const guard = guardFor(valid);
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), null);
  valid.context.pullChecks.requiredChecks = [{ ...requiredBuild, appId: null }];
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), drift);
  valid.context.pullChecks.requiredChecks = [requiredBuild];
  valid.context.pullChecks.checkRuns = [{ ...failed, completedAt: "2026-12-11T00:01:00Z" }];
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), drift);
  valid.context.pullChecks.checkRuns = [{ ...failed, id: 999 }];
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), drift);
  valid.context.pullChecks.checkRuns = [pending];
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), null);
});

test("fresh required failures refresh both ready and already-held reviews", () => {
  for (const risks of [[], ["An existing non-CI hold."]]) {
    const review = reviewFor(checks([failed, pending]), { risks });
    assert.equal(review.pass, risks.length === 0);
    let freshChecks = review.context.pullChecks;
    let freshReads = 0;
    const guard = guardFor(review, () => {
      freshReads += 1;
      return freshChecks;
    });
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
    freshChecks = checks([{ ...failed, id: 999 }]);
    const lease = { owner: "fixture", commentId: 1, headSha: head };
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined, lease), null);
    assert.equal(freshReads, 0);
    assert.equal(
      guard.canonicalBoundStaleReviewReason(review.report, undefined, lease, true),
      drift,
    );
    assert.equal(freshReads, 1);
    review.context.pullChecks = freshChecks;
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), drift);
    review.context.pullChecks = checks([pending]);
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
  }
  assert.equal(isExactEventSourceRevisionChange("pull_request", drift), true);
});

test("stored CI holds refresh only for confirmed replacements or supersession", () => {
  const review = reviewFor(checks()),
    guard = guardFor(review);
  assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
  for (const [run, expected] of [
    [{ ...failed, id: 999 }, drift],
    [pending, drift],
    [{ ...later, conclusion: "success" }, drift],
    [{ ...failed, latestWorkflowSuite: false }, drift],
    [{ ...failed, latestWorkflowSuite: null }, null],
  ]) {
    review.context.pullChecks.checkRuns = [run];
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), expected);
  }
  review.context.pullChecks.checkRuns = [
    { ...failed, checkSuiteId: 44, latestAttemptInSuite: false },
    { ...pending, checkSuiteId: 44, latestAttemptInSuite: true },
  ];
  assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), drift);
  for (const run of review.context.pullChecks.checkRuns) run.latestAttemptInSuite = null;
  assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
});

test("positive requirement removal uses the recorded policy layer", () => {
  for (const ruleset of [false, true]) {
    const review = reviewFor(
        checks([{ ...failed, requiredWorkflowEligible: true }], {
          requiredChecks: [{ ...requiredBuild, ...(ruleset ? { ruleset: true } : {}) }],
        }),
      ),
      guard = guardFor(review);
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
    review.context.pullChecks.requiredChecks = [];
    review.context.pullChecks.rulesetChecksComplete = false;
    review.context.pullChecks.classicChecksComplete = false;
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
    review.context.pullChecks[ruleset ? "rulesetChecksComplete" : "classicChecksComplete"] = true;
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), drift);
  }
});

test("unchanged classic and ruleset results do not cause a publication loop", () => {
  const review = reviewFor(
    checks(
      [
        { ...failed, workflowId: 7, requiredWorkflowEligible: true, latestWorkflowSuite: false },
        {
          ...later,
          conclusion: "success",
          workflowId: 7,
          requiredWorkflowEligible: false,
          latestWorkflowSuite: true,
        },
      ],
      { requiredChecks: [{ ...requiredBuild, ruleset: true }, requiredBuild] },
    ),
  );
  assert.equal(review.pass, false);
  assert.equal(guardFor(review).canonicalBoundStaleReviewReason(review.report, undefined), null);
});

test("verified canonical corrections and durable successors take precedence over CI", () => {
  const { report, context, subject } = reviewFor(checks([pending]));
  let state = { markdown: report, staleCanonicalCommentSyncPending: false };
  let sameCanonical = true;
  let hasSuccessor = true;
  const block = {
    kind: "closed_unmerged",
    number: 400,
    reason: "The canonical PR is closed without merge.",
  };
  const successorResults: Array<Record<string, unknown>> = [];
  const successor = createApplyReviewGuards(
    {
      staleReviewCommentSyncReason: () => (hasSuccessor ? "verified successor" : null),
      newerDurableReviewTupleVerified: () => hasSuccessor,
      staleCanonicalPullRequestNumber,
      canonicalPullRequestCommentSyncBlock: () => block,
      applyClosedUnmergedCanonicalBlockedReport,
      reviewCommentHasCloseVerdictForCanonical: (_comment, _number, _reason, canonical) =>
        sameCanonical && canonical === 400,
      isExactEventSourceRevisionChange,
    } as never,
    {
      item: subject,
      number: subject.number,
      currentItemContext: () => context,
      currentPullChecks: () => {
        if (hasSuccessor) throw new Error("a verified successor must win before CI reads");
        return checks([failed]);
      },
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      liveState: "open",
      dryRun: true,
      emitEventApplyProof: true,
      exactEventPublication: true,
      markdownBeforeApplyDecisionMutations: report,
      results: successorResults,
      getProcessedCount: () => 0,
      setProcessedCount: () => {},
      processedLimit: 1,
      maybeLogProgress: () => {},
      markApplySkipped: () => {
        throw new Error("do not requeue an already superseded review");
      },
    } as never,
  );
  const successorReason = successor.canonicalBoundStaleReviewReason(
    report,
    undefined,
    {
      owner: "fixture",
      commentId: 1,
      headSha: head,
    },
    true,
  );
  assert.equal(successorReason, "verified successor");
  successor.recordRefreshedReviewStaleReason(successorReason!, undefined);
  assert.equal(successorResults[0]?.action, "skipped_stale_review_comment_sync");
  assert.equal(successorResults[0]?.newerReviewTupleVerified, true);
  assert.equal(successorResults[0]?.sourceDriftVerified, undefined);
  state = {
    markdown: applyClosedUnmergedCanonicalBlockedReport(
      report,
      { actionTaken: "kept_open", reason: block.reason },
      400,
    ),
    staleCanonicalCommentSyncPending: true,
  };
  assert.deepEqual(successor.applyCanonicalCommentSyncGuard(true), {
    skipCurrentItem: false,
    stopApply: false,
  });
  assert.equal(
    successor.canonicalBoundStaleReviewReason(state.markdown, undefined, undefined, true),
    null,
  );
  assert.doesNotMatch(
    renderReviewCommentFromReport(state.markdown, "none"),
    /clawsweeper-verdict:pass/,
  );
  sameCanonical = false;
  assert.equal(
    successor.canonicalBoundStaleReviewReason(state.markdown, undefined, undefined, true),
    "verified successor",
  );
  hasSuccessor = false;
  sameCanonical = true;
  assert.equal(
    successor.canonicalBoundStaleReviewReason(state.markdown, undefined, undefined, true),
    null,
  );
  sameCanonical = false;
  assert.match(
    successor.canonicalBoundStaleReviewReason(state.markdown, undefined, undefined, true)!,
    /not bound to stored canonical PR/,
  );
});

test("early and late CI changes return actual source-drift receipts without publication writes", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "required-check-apply-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const { report, subject } = reviewFor(checks([failed, pending]));
  const dirs = Object.fromEntries(
    ["items", "closed", "plans"].map((name) => {
      const dir = join(checkout, name);
      mkdirSync(dir);
      return [name, dir];
    }),
  );
  const reportPath = join(checkout, "apply-report.json");
  for (const late of [false, true]) {
    writeFileSync(join(dirs.items, subject.number + ".md"), report);
    const readsPath = join(checkout, late ? "late-check-reads" : "early-check-reads");
    const boundaryPath = join(checkout, "publication-boundary");
    const unexpectedWrites = join(checkout, "unexpected-writes-" + late);
    const comments = late
      ? [
          {
            id: 1,
            user: { login: "clawsweeper[bot]" },
            created_at: subject.updatedAt,
            updated_at: subject.updatedAt,
            body: renderReviewStartStatusComment({
              number: subject.number,
              kind: "pull_request",
              title: subject.title,
              headSha: head,
              startedAt: new Date(Date.now() - 10000).toISOString(),
              leaseExpiresAt: new Date(Date.now() + 300000).toISOString(),
              leaseOwner: "fixture",
            }),
          },
        ]
      : [];

    const mock =
      `
{
const raw=process.argv.slice(2);const args=raw[0]==="--repo"?raw.slice(2):raw;const route=args[1]??"";
const fs=require("node:fs"),file=${JSON.stringify(readsPath)},boundary=${JSON.stringify(boundaryPath)};
const method=args.includes("--method")?args[args.indexOf("--method")+1]:args.includes("-X")?args[args.indexOf("-X")+1]:null;
if(method||args[0]==="label"||["edit","close","comment","create","delete"].includes(args[1])){
 if(${late}&&method==="DELETE"&&route==="repos/${subject.repo}/issues/comments/1"){console.log("");process.exit(0);}
 fs.appendFileSync(${JSON.stringify(unexpectedWrites)},JSON.stringify(args)+"\\n");
 throw new Error("source-drift proof must not publish");
}
let data;
if(route.includes("/rules/branches/"))data=[];
else if(route.includes("/protection/required_status_checks"))data={checks:[{context:"required-build",app_id:null}]};
else if(route.includes("/check-runs")) {
 const reads=fs.existsSync(file)?Number(fs.readFileSync(file,"utf8"))+1:1;fs.writeFileSync(file,String(reads));
 const pending=${late}&&!fs.existsSync(boundary);
 data={total_count:1,check_runs:[{id:999,name:"required-build",status:pending?"in_progress":"completed",conclusion:pending?null:"failure",head_sha:"${head}",started_at:"2026-12-10T00:00:00Z",app:{id:7,slug:"fixture-app"}}]};
}
else if(route.includes("/status"))data={total_count:0,statuses:[]};
else if(route.endsWith("/labels?per_page=100")){fs.writeFileSync(boundary,fs.readFileSync(file,"utf8"));data=[[]];}
if(data!==undefined){console.log(JSON.stringify(data));process.exit(0);}
}
` +
      promotionGhMock({
        number: subject.number,
        title: subject.title,
        itemUpdatedAt: subject.updatedAt,
        headSha: head,
        labels: [],
        comment: "",
        comments,
      });
    withMockGh(checkout, mock, () =>
      runApplyDecisionsForTest({
        targetRepo: subject.repo,
        itemsDir: dirs.items,
        closedDir: dirs.closed,
        plansDir: dirs.plans,
        reportPath,
        extraArgs: [
          ...(late ? [] : ["--dry-run"]),
          "--sync-comments-only",
          "--item-number",
          String(subject.number),
          "--comment-sync-min-age-days",
          "0",
          "--event-apply-proof",
          "--exact-event-publication",
        ],
      }),
    );
    assert.equal(
      existsSync(unexpectedWrites),
      false,
      existsSync(unexpectedWrites) ? readText(unexpectedWrites) : "no unexpected writes",
    );
    const [result] = JSON.parse(readText(reportPath));
    assert.equal(result.action, "skipped_changed_since_review", JSON.stringify({ late, result }));
    assert.equal(result.reason, "required checks changed since review");
    assert.equal(result.sourceDriftVerified, true);
    if (late) {
      assert.ok(
        Number(readText(boundaryPath)) > 0,
        "apply must reach post-lease label publication",
      );
      assert.ok(
        Number(readText(readsPath)) > Number(readText(boundaryPath)),
        "the write guard must refresh checks after publication preparation",
      );
    }
  }
});

test("a shared replacement keeps every required source binding", () => {
  const attempts = requiredCheckAttempts(
    checks([], {
      requiredChecks: [
        { name: "gate", appId: 15368 },
        { name: "gate", appId: null },
      ],
      statuses: [
        status(3, "success", { appId: 15368, createdAt: "2026-12-11T03:00:00Z" }),
        status(2, "failure", { appId: 7, createdAt: "2026-12-11T02:00:00Z" }),
      ],
    }),
    head,
  );
  assert.equal(new Set(attempts.map((attempt) => attempt.key)).size, 2);
  assert.ok(attempts.every((attempt) => attempt.id === "status:3" && !attempt.failed));
});

test("a combined any-source failure survives incomplete app-bound history", () => {
  const current = requiredCheckAttempts(
    checks([], {
      requiredStatusesComplete: false,
      requiredChecks: [
        { name: "gate", appId: null },
        { name: "gate", appId: 15368, ruleset: true },
      ],
      combinedStatuses: [status(4, "failure")],
    }),
    head,
  );
  assert.equal(current.length, 1);
  assert.equal(current[0].id, "status:4");
  assert.equal(current[0].failed, true);
});

test("a confirmed required status survives an incomplete check-run feed", () => {
  const attempts = requiredCheckAttempts(
    checks([], {
      complete: false,
      checkRunsComplete: false,
      statusesComplete: true,
      requiredChecks: [{ name: "gate", appId: null }],
      combinedStatuses: [status(7, "failure")],
    }),
    head,
  );
  assert.equal(attempts[0]?.id, "status:7");
  assert.equal(attempts[0]?.failed, true);
});

test("duplicate retirement IDs are rejected before source verification", () => {
  const entry = {
    checkId: "check-run:1",
    reason: "retired",
    headSha: head,
    source: { sha: "b".repeat(40), file: "policy.md", line: 1, quote: "retired" },
  };
  assert.throws(
    () =>
      parseDecision(
        closeDecision({
          retiredCheckFailures: [
            entry,
            { ...entry, source: { ...entry.source, quote: "incorrect" } },
          ],
        }),
      ),
    /distinct observed failure/,
  );
});

test("a distinguishable different issuer cannot mask the pinned App failure", () => {
  for (const [extra, blocked] of [
    [{ appUrl: "https://github.com/apps/different" }, true],
    [{}, false],
  ] as const) {
    const attempts = requiredCheckAttempts(
      checks([], {
        requiredChecks: [
          { name: "gate", appId: 15368, appUrls: ["https://github.com/apps/github-actions"] },
        ],
        statuses: [
          status(1, "failure", { appId: 15368, createdAt: "2026-12-10T00:00:00Z" }),
          status(2, "success", { appId: null, ...extra }),
        ],
      }),
      head,
    );
    assert.equal(
      attempts.some((attempt) => attempt.failed),
      blocked,
    );
  }
});
