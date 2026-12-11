import assert from "node:assert/strict";
import {
  applyClosedUnmergedCanonicalBlockedReport,
  staleCanonicalPullRequestNumber,
} from "../dist/clawsweeper-coverage-proof.js";
import { createApplyReviewGuards } from "../dist/clawsweeper-apply-review-guards.js";
import { isExactEventSourceRevisionChange } from "../dist/clawsweeper-source-revision.js";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyRetiredCheckFailures } from "../dist/required-check-readiness.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { readReviewRecord } from "../dist/review-record.js";
import { replaceFrontMatterValue } from "../dist/report-front-matter.js";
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
  id: "check-run:1",
  key: "required-build",
  name: "required-build",
  failed: true,
  version: "1",
  url: "https://github.com/openclaw/openclaw/actions/runs/1",
};
const pending = { ...failed, failed: false, version: "pending" };
const drift = "required checks changed since review";
function checks(attempts = [failed], complete = true) {
  return { headSha: head, requiredChecks: { attempts, complete }, checkRuns: [], statuses: [] };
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

test("confirmed failures use existing blocked readiness without changing source judgments", () => {
  for (const [attempts, pass] of [
    [[failed], false],
    [[pending], true],
    [[], true],
  ]) {
    const review = reviewFor(checks(attempts));
    assert.equal(review.pass, pass);
    assert.equal(review.stored.risks.length, pass ? 0 : 1);
    assert.match(
      review.comment,
      pass ? /clawsweeper-review-state:ready/ : /clawsweeper-review-state:blocked/,
    );
  }
  assert.equal(reviewFor({ ...checks(), headSha: "b".repeat(40) }).pass, true);
});

test("publication refreshes new failures and confirmed replacements, not unknown or pending-only changes", () => {
  for (const risks of [[], ["Existing non-CI hold."]]) {
    const review = reviewFor(checks([pending]), { risks });
    const guard = guardFor(review, () => checks());
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), null);
    assert.equal(
      guard.canonicalBoundStaleReviewReason(review.report, undefined, undefined, true),
      drift,
    );
  }
  const review = reviewFor(checks()),
    guard = guardFor(review);
  for (const [next, expected] of [
    [checks(), null],
    [checks([pending]), drift],
    [checks([]), drift],
    [checks([], false), null],
    [checks([{ ...failed, version: "retry" }]), drift],
  ]) {
    review.context.pullChecks = next;
    assert.equal(guard.canonicalBoundStaleReviewReason(review.report, undefined), expected);
  }
  assert.equal(isExactEventSourceRevisionChange("pull_request", drift), true);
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
  const policy =
    "The build gate remains required; its test-line allocation requirement was retired.";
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
  assert.ok(valid);
  const guard = guardFor(valid);
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), null);
  valid.context.pullChecks = checks([{ ...failed, version: "retried" }]);
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), drift);
  valid.context.pullChecks = checks([pending]);
  assert.equal(guard.canonicalBoundStaleReviewReason(valid.report, undefined), null);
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
  const { report, subject } = reviewFor(checks([pending]));
  const dirs = Object.fromEntries(
    ["items", "closed", "plans"].map((name) => {
      const dir = join(checkout, name);
      mkdirSync(dir);
      return [name, dir];
    }),
  );
  const reportPath = join(checkout, "apply-report.json");
  for (const [late, recovery] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    const labels = recovery ? ["clawsweeper-recovery-stuck"] : [];
    writeFileSync(
      join(dirs.items, subject.number + ".md"),
      replaceFrontMatterValue(report, "labels", JSON.stringify(labels)),
    );
    const scenario = `${late}-${recovery}`;
    const readsPath = join(checkout, "check-reads-" + scenario);
    const boundaryPath = join(checkout, "publication-boundary-" + scenario);
    const unexpectedWrites = join(checkout, "unexpected-writes-" + scenario);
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
if(${recovery}&&route.startsWith("repos/${subject.repo}/issues/${subject.number}/comments?")&&fs.existsSync(file)&&Number(fs.readFileSync(file,"utf8"))>=2&&!fs.existsSync(boundary))fs.writeFileSync(boundary,fs.readFileSync(file,"utf8"));
let data;
if(route==="graphql" && args.some(arg=>arg.startsWith("query=") && arg.includes("statusCheckRollup"))) {
 const reads=fs.existsSync(file)?Number(fs.readFileSync(file,"utf8"))+1:1;fs.writeFileSync(file,String(reads));
 const pending=${late}&&!fs.existsSync(boundary);
 data={data:{repository:{object:{oid:"${head}",statusCheckRollup:{contexts:{nodes:[{id:"fresh-status",context:"required-build",state:pending?"PENDING":"FAILURE",isRequired:true}],pageInfo:{hasNextPage:false}}}}}}};
}
else if(route.includes("/rules/branches/"))data=[];
else if(route.includes("/check-runs"))data={total_count:0,check_runs:[]};
else if(route.includes("/status"))data={total_count:0,statuses:[]};
else if(route.endsWith("/labels?per_page=100")){if(!${recovery})fs.writeFileSync(boundary,fs.readFileSync(file,"utf8"));data=[${JSON.stringify(labels.map((name) => ({ name })))}];}
if(data!==undefined){console.log(JSON.stringify(data));process.exit(0);}
}
` +
      promotionGhMock({
        number: subject.number,
        title: subject.title,
        itemUpdatedAt: subject.updatedAt,
        headSha: head,
        labels,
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
    assert.equal(
      result.action,
      "skipped_changed_since_review",
      JSON.stringify({ late, recovery, result }),
    );
    assert.equal(result.reason, "required checks changed since review");
    assert.equal(result.sourceDriftVerified, true);
    if (late) {
      assert.ok(
        Number(readText(boundaryPath)) > 0,
        "apply must reach post-preflight publication preparation",
      );
      assert.ok(
        Number(readText(readsPath)) > Number(readText(boundaryPath)),
        "the write guard must refresh checks after publication preparation",
      );
    }
  }
});
