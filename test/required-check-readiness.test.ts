import assert from "node:assert/strict";
import { createApplyReviewGuards } from "../dist/clawsweeper-apply-review-guards.js";
import { isExactEventSourceRevisionChange } from "../dist/clawsweeper-source-revision.js";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  requiredCheckAttempts,
  verifyRetiredCheckFailures,
} from "../dist/required-check-readiness.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { readReviewRecord } from "../dist/review-record.js";
import { createReviewedPrActivityCursorV2 } from "../dist/review-activity-cursor.js";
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
const scenarios = [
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
    name: "layered workflow requirements",
    runs: [
      { ...failed, workflowId: 7, requiredWorkflowEligible: true, latestWorkflowSuite: false },
      {
        ...later,
        conclusion: "success",
        workflowId: 7,
        requiredWorkflowEligible: false,
        latestWorkflowSuite: true,
      },
    ],
    requirements: [
      { name: "required-build", appId: 15368, ruleset: true },
      { name: "required-build", appId: 15368 },
    ],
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
    name: "existing non-CI hold",
    runs: [{ ...failed, status: "in_progress", conclusion: null }],
    extraRisk: true,
    pass: false,
  },
  { name: "completed timeout", runs: [{ ...failed, conclusion: "timed_out" }], pass: false },
  {
    name: "manual workflow ignored",
    runs: [
      { ...failed, requiredWorkflowEligible: true, workflowId: 1 },
      { ...later, conclusion: "success", requiredWorkflowEligible: false, workflowId: 1 },
    ],
    requirements: [{ name: "required-build", appId: 15368, ruleset: true }],
    pass: false,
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
    name: "retired requirement",
    runs: [failed],
    exceptions: [
      {
        checkId: "check-run:1",
        reason: "Fetched main removed the allocation requirement; this PR does not reintroduce it.",
      },
    ],
    pass: true,
  },
  {
    name: "unverified retirement claim",
    runs: [failed],
    exceptions: [
      { checkId: "check-run:1", reason: "The model claims retirement without matching source." },
    ],
    quote: "Invented source",
    pass: false,
  },
  {
    name: "stale retirement head",
    runs: [failed],
    exceptions: [{ checkId: "check-run:1", reason: "Retired for another head." }],
    retirementHead: "b".repeat(40),
    pass: false,
  },
  {
    name: "missing diagnostics for a confirmed failure",
    runs: [
      { ...failed, failureDetails: { excerpt: "", truncated: true, annotationsComplete: false } },
    ],
    pass: false,
  },
  {
    name: "exception for a different attempt",
    runs: [failed],
    exceptions: [
      {
        checkId: "check-run:2",
        reason: "This exception is for another attempt.",
      },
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
for (const scenario of scenarios) {
  test(`publication readiness preserves findings with ${scenario.name}`, (t) => {
    const checkout = mkdtempSync(join(tmpdir(), "required-check-source-"));
    t.after(() => rmSync(checkout, { recursive: true, force: true }));
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        },
      }).trim();
    git("init", "-q");
    const policy = "The allocation requirement was retired; current checks do not require it.";
    writeFileSync(join(checkout, "policy.md"), policy + "\n");
    git("add", "policy.md");
    git("commit", "-qm", "fixture");
    const main = git("rev-parse", "HEAD");
    const subject = item({ kind: "pull_request" });
    const finding = reviewFinding({ title: "Non-blocking advice", priority: 3 });
    const decision = parseDecision(
      closeDecision({
        decision: "keep_open",
        closeReason: "none",
        risks: scenario.extraRisk ? ["An existing non-CI hold."] : [],
        nextStep: { kind: "none", text: "" },
        overallCorrectness: "patch is correct",
        reviewFindings: [finding],
        retiredCheckFailures: (scenario.exceptions ?? []).map((entry) => ({
          ...entry,
          headSha: scenario.retirementHead ?? head,
          source: { sha: main, file: "policy.md", line: 1, quote: scenario.quote ?? policy },
        })),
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
      }),
    );
    decision.localCheckoutAccess = "verified";
    decision.verifiedRetiredCheckFailures = verifyRetiredCheckFailures(
      decision.retiredCheckFailures,
      checkout,
      main,
      head,
    );
    const context = {
      issue: {},
      comments: [],
      timeline: [],
      pullRequest: { head: { sha: head } },
      pullReviewActivityCursor: createReviewedPrActivityCursorV2({
        reviews: [],
        inlineComments: [],
        reviewThreads: [],
      }),
      pullChecks: {
        complete: scenario.complete ?? true,
        checkRunsComplete: scenario.checkRunsComplete,
        statusesComplete: scenario.statusesComplete,
        headSha: head,
        requiredChecks: Object.hasOwn(scenario, "requirements")
          ? scenario.requirements
          : [
              { name: "required-build", appId: 15368 },
              { name: "required-gate", appId: 15368 },
            ],
        checkRuns: scenario.runs,
        statuses: scenario.statuses ?? [],
        requiredStatusesComplete: scenario.historyComplete ?? true,
      },
    };
    const report = markdownFor({
      item: subject,
      decision,
      context,
      git: { mainSha: main, latestRelease: null },
      action: { actionTaken: "kept_open", closeComment: "" },
      reviewMode: "propose",
      snapshotHash: "fixture",
      contentDigest: "fixture",
      reviewPolicy: "fixture",
      runtime: { model: "fixture", reasoningEffort: "none" },
      reviewLeaseOwner: "fixture",
      reviewLeaseCommentId: 1,
    });
    const comment = renderReviewCommentFromReport(report, "none");
    assert.equal(comment.includes("clawsweeper-verdict:pass"), scenario.pass);
    const stored = readReviewRecord(report)!.decision;
    assert.deepEqual(stored.reviewFindings, decision.reviewFindings);
    assert.equal(stored.overallCorrectness, "patch is correct");
    assert.deepEqual(stored.prRating, decision.prRating);
    assert.equal(stored.retiredCheckFailures, undefined);
    assert.equal(stored.verifiedRetiredCheckFailures, undefined);
    assert.equal(stored.risks.length, scenario.pass ? 0 : 1);
    let freshChecks: unknown = context.pullChecks;
    const guard = createApplyReviewGuards(
      {
        staleReviewCommentSyncReason: () => null,
        staleCanonicalPullRequestNumber: () => null,
      } as never,
      {
        item: subject,
        currentItemContext: () => context,
        currentPullChecks: () => freshChecks,
        getState: () => ({ markdown: report }),
      } as never,
    );
    assert.equal(guard.canonicalBoundStaleReviewReason(report, undefined), null);
    if (scenario.name === "ruleset hold with unreadable classic authority") {
      context.pullChecks.requiredChecks = [];
      context.pullChecks.requiredChecksComplete = false;
      context.pullChecks.rulesetChecksComplete = true;
      context.pullChecks.classicChecksComplete = false;
      assert.equal(
        guard.canonicalBoundStaleReviewReason(report, undefined),
        "required checks changed since review",
      );
    }
    if (
      [
        "pending latest attempt",
        "retired requirement",
        "omitted CI risk",
        "existing non-CI hold",
      ].includes(scenario.name)
    ) {
      if (scenario.name === "pending latest attempt") {
        freshChecks = { ...context.pullChecks, checkRuns: [{ ...failed, id: 999 }] };
        assert.equal(
          guard.canonicalBoundStaleReviewReason(report, undefined, {
            owner: "fixture",
            commentId: 1,
            headSha: head,
          }),
          "required checks changed since review",
        );
        freshChecks = context.pullChecks;
      }
      if (scenario.name === "retired requirement") {
        context.pullChecks.requiredChecks = [{ name: "required-build", appId: null }];
        assert.equal(
          guard.canonicalBoundStaleReviewReason(report, undefined),
          "required checks changed since review",
        );
        context.pullChecks.requiredChecks = [{ name: "required-build", appId: 15368 }];
        context.pullChecks.checkRuns = [{ ...failed, completedAt: "2026-12-11T00:01:00Z" }];
        assert.equal(
          guard.canonicalBoundStaleReviewReason(report, undefined),
          "required checks changed since review",
        );
      }
      context.pullChecks.checkRuns = [{ ...failed, id: 999 }];
      const reason = guard.canonicalBoundStaleReviewReason(report, undefined);
      assert.equal(reason, "required checks changed since review");
      assert.equal(isExactEventSourceRevisionChange("pull_request", reason!), true);
      context.pullChecks.checkRuns = [
        {
          ...failed,
          id: 999,
          status: "queued",
          conclusion: null,
          startedAt: null,
          completedAt: null,
        },
      ];
      assert.equal(
        guard.canonicalBoundStaleReviewReason(report, undefined),
        scenario.name === "omitted CI risk" ? "required checks changed since review" : null,
      );
      if (scenario.name === "omitted CI risk") {
        context.pullChecks.checkRuns = [{ ...failed, latestWorkflowSuite: false }];
        assert.equal(
          guard.canonicalBoundStaleReviewReason(report, undefined),
          "required checks changed since review",
        );
        context.pullChecks.checkRuns = [{ ...failed, latestWorkflowSuite: null }];
        assert.equal(guard.canonicalBoundStaleReviewReason(report, undefined), null);
        context.pullChecks.requiredChecks = [];
        context.pullChecks.requiredChecksComplete = false;
        context.pullChecks.classicChecksComplete = false;
        assert.equal(guard.canonicalBoundStaleReviewReason(report, undefined), null);
        context.pullChecks.requiredChecksComplete = false;
        context.pullChecks.classicChecksComplete = true;
        assert.equal(
          guard.canonicalBoundStaleReviewReason(report, undefined),
          "required checks changed since review",
        );
      }
      if (scenario.name === "pending latest attempt") {
        const successorResults: Array<Record<string, unknown>> = [];
        const successor = createApplyReviewGuards(
          {
            staleReviewCommentSyncReason: () => "verified successor",
            newerDurableReviewTupleVerified: () => true,
            staleCanonicalPullRequestNumber: () => null,
            isExactEventSourceRevisionChange,
          } as never,
          {
            item: subject,
            number: subject.number,
            currentItemContext: () => context,
            currentPullChecks: () => {
              throw new Error("a verified successor must win before CI reads");
            },
            getState: () => ({ markdown: report, staleCanonicalCommentSyncPending: false }),
            setState: () => {},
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
        const successorReason = successor.canonicalBoundStaleReviewReason(report, undefined, {
          owner: "fixture",
          commentId: 1,
          headSha: head,
        });
        assert.equal(successorReason, "verified successor");
        successor.recordRefreshedReviewStaleReason(successorReason!, undefined);
        assert.equal(successorResults[0]?.action, "skipped_stale_review_comment_sync");
        assert.equal(successorResults[0]?.newerReviewTupleVerified, true);
        assert.equal(successorResults[0]?.sourceDriftVerified, undefined);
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
if(args.includes("--method")||args.includes("-X"))throw new Error("source-drift proof must not mutate");
let data;
if(route.includes("/rules/branches/"))data=[];
else if(route.includes("/protection/required_status_checks"))data={checks:[{context:"required-build",app_id:null}]};
else if(route.includes("/check-runs")) {
 const fs=require("node:fs"),file=${JSON.stringify(readsPath)};
 const reads=fs.existsSync(file)?Number(fs.readFileSync(file,"utf8"))+1:1;fs.writeFileSync(file,String(reads));
 const pending=${late}&&reads===1;
 data={total_count:1,check_runs:[{id:999,name:"required-build",status:pending?"in_progress":"completed",conclusion:pending?null:"failure",head_sha:"${head}",started_at:"2026-12-10T00:00:00Z",app:{id:7,slug:"fixture-app"}}]};
}
else if(route.includes("/status"))data={total_count:0,statuses:[]};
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
          const [result] = JSON.parse(readText(reportPath));
          assert.equal(result.action, "skipped_changed_since_review");
          assert.equal(result.reason, "required checks changed since review");
          assert.equal(result.sourceDriftVerified, true);
          if (late)
            assert.ok(
              Number(readText(readsPath)) >= 2,
              "the final guard must refresh the cached pending check",
            );
        }
      }
    }
  });
}

test("a shared replacement keeps every required source binding", () => {
  const attempts = requiredCheckAttempts(
    {
      complete: true,
      headSha: head,
      requiredStatusesComplete: true,
      requiredChecks: [
        { name: "gate", appId: 15368 },
        { name: "gate", appId: null },
      ],
      checkRuns: [],
      statuses: [
        {
          id: 3,
          context: "gate",
          appId: 15368,
          state: "success",
          createdAt: "2026-12-11T03:00:00Z",
        },
        { id: 2, context: "gate", appId: 7, state: "failure", createdAt: "2026-12-11T02:00:00Z" },
      ],
    },
    head,
  );
  assert.equal(new Set(attempts.map((attempt) => attempt.key)).size, 2);
  assert.ok(attempts.every((attempt) => attempt.id === "status:3" && !attempt.failed));
});

test("a combined any-source failure survives incomplete app-bound history", () => {
  const current = requiredCheckAttempts(
    {
      complete: true,
      headSha: head,
      requiredStatusesComplete: false,
      requiredChecks: [
        { name: "gate", appId: null },
        { name: "gate", appId: 15368, ruleset: true },
      ],
      combinedStatuses: [
        { id: 4, context: "gate", state: "failure", createdAt: "2026-12-11T00:00:00Z" },
      ],
      statuses: [],
      checkRuns: [],
    },
    head,
  );
  assert.equal(current.length, 1);
  assert.equal(current[0].id, "status:4");
  assert.equal(current[0].failed, true);
});

test("a confirmed required status survives an incomplete check-run feed", () => {
  const attempts = requiredCheckAttempts(
    {
      complete: false,
      checkRunsComplete: false,
      statusesComplete: true,
      headSha: head,
      requiredChecks: [{ name: "gate", appId: null }],
      checkRuns: [],
      combinedStatuses: [
        { id: 7, context: "gate", state: "failure", createdAt: "2026-12-11T00:00:00Z" },
      ],
    },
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
      {
        complete: true,
        headSha: head,
        requiredStatusesComplete: true,
        requiredChecks: [
          { name: "gate", appId: 15368, appUrls: ["https://github.com/apps/github-actions"] },
        ],
        statuses: [
          {
            id: 1,
            context: "gate",
            appId: 15368,
            state: "failure",
            createdAt: "2026-12-10T00:00:00Z",
          },
          {
            id: 2,
            context: "gate",
            appId: null,
            state: "success",
            createdAt: "2026-12-11T00:00:00Z",
            ...extra,
          },
        ],
      },
      head,
    );
    assert.equal(
      attempts.some((attempt) => attempt.failed),
      blocked,
    );
  }
});
