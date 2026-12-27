import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  durableReviewCausalIdentity,
  previousReviewForRender,
} from "../dist/clawsweeper-review-comment-state.js";
import { stalePullRequestReviewComment } from "../dist/clawsweeper-review-comment-identity.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { createApplyGuardActivity } from "../dist/clawsweeper-apply-guard-activity.js";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import { reviewAutomationMarkersFromReport } from "../dist/clawsweeper-review-comment-automation.js";
import {
  markedReviewCommentForTest,
  reviewReportFrontMatter,
  withReviewRecord,
  reportWithSyncedReviewComment,
  runApplyDecisionsForTest,
  tmpPrefix,
  withMockGh,
  workPlanCandidateReport,
} from "./helpers.ts";

test("independent decisions and approvals keep their owner alongside a required check", () => {
  const maintainerDecision = {
    required: true,
    kind: "product_direction",
    question: "Which policy?",
    rationale: "An owner must decide.",
    options: [
      { title: "Keep", body: "Keep the current policy.", recommended: true },
      { title: "Change", body: "Change the current policy.", recommended: false },
    ],
    likelyOwner: { person: "@owner", reason: "Owns the policy.", confidence: "high" },
  };
  for (const failed of [true, null])
    for (const kind of ["decision", "maintainer", "none", "required"]) {
      const nextStep = {
        kind: kind === "decision" ? "none" : kind,
        text: ["decision", "none"].includes(kind) ? "" : "Confirm the behavior.",
      };
      const report = withReviewRecord(
        reviewReportFrontMatter({
          number: 321,
          type: "pull_request",
          review_status: "complete",
          pull_head_sha: "a".repeat(40),
          next_step: JSON.stringify(nextStep),
          reviewed_required_checks: JSON.stringify([{ name: "build", failed }]),
        }),
        {
          decision: "keep_open",
          closeReason: "none",
          overallCorrectness: "patch is correct",
          nextStep,
          ...(kind === "decision" ? { maintainerDecision } : {}),
        },
      );
      const status = prStatusLabelKindFromReport(report, { comments: [], timeline: [] }, []);
      assert.equal(
        status,
        kind === "none"
          ? null
          : kind === "required"
            ? "waiting_on_author"
            : "waiting_on_maintainer",
        kind,
      );
      const markers = reviewAutomationMarkersFromReport(report);
      assert.match(markers, /clawsweeper-review-state:blocked/);
      assert.equal(
        markers.includes("handoff=waiting_on_maintainer"),
        status === "waiting_on_maintainer",
      );
    }
});

test("a leased same-head replacement preserves the original handback without renewing it", () => {
  const sha = "a".repeat(40);
  const wait = "status: ⏳ waiting on maintainer";
  const ago = (n: number) => new Date(Date.now() - n * 86400000).toISOString();
  const render = (
    kind: string,
    at: string,
    lease: number,
    previous?: Record<string, unknown>,
    labels: string[] = [],
    head = sha,
    priorLabelEvents: unknown[] = [],
    failedCheck = false,
  ) => {
    const proofDecision = kind === "proof-decision" || kind === "author-proof";
    const nextStep =
      proofDecision || kind === "none"
        ? { kind: "none", text: "" }
        : { kind, text: "Verify this behavior." };
    const report = withReviewRecord(
      reviewReportFrontMatter({
        number: 321,
        type: "pull_request",
        review_status: "complete",
        reviewed_at: at,
        ...(proofDecision ? { author_association: "CONTRIBUTOR" } : {}),
        pull_head_sha: head,
        review_lease_comment_id: lease,
        ...(failedCheck
          ? { reviewed_required_checks: JSON.stringify([{ name: "build", failed: true }]) }
          : {}),
        next_step: JSON.stringify(nextStep),
      }),
      {
        decision: "keep_open",
        closeReason: "none",
        overallCorrectness: "patch is correct",
        nextStep,
        ...(proofDecision
          ? {
              realBehaviorProof: {
                status: "insufficient",
                evidenceKind: "not_applicable",
                needsContributorAction: kind === "author-proof",
                summary:
                  kind === "author-proof"
                    ? "Show the runtime behavior."
                    : "Maintainer proof decision required.",
              },
            }
          : {}),
      },
    );
    const body = renderReviewCommentFromReport(report, "none", {
      previousReviewIdentity: previousReviewForRender(previous, 321),
      priorLabelEvents,
      previousLabels: labels,
      prStatusKind: prStatusLabelKindFromReport(report, { comments: [], timeline: [] }, []),
    });
    return {
      user: { type: "Bot", login: "clawsweeper[bot]" },
      body: markedReviewCommentForTest(321, body),
    };
  };
  const assigned = ago(80);
  const prior = render("maintainer", assigned, 8);
  const removedBeforeReplacement = render("required", ago(1), 13, prior, []);
  const decision = render("proof-decision", ago(1), 14, prior, [wait]);
  const proofLabel = "status: needs maintainer proof decision";
  const first = render("proof-decision", assigned, 15);
  assert.doesNotMatch(first.body, / handoff_since=/);
  let confirmed = first;
  for (let i = 0; i < 10; i++) {
    confirmed = render("proof-decision", ago(70 - i), 16 + i, confirmed, [proofLabel]);
    assert.ok(
      confirmed.body.includes(
        " handoff=needs_maintainer_proof_decision handoff_since=" + assigned + " hold=proof",
      ),
    );
  }
  const newHead = render("proof-decision", ago(45), 30, confirmed, [proofLabel], "b".repeat(40));
  const generic = {
    ...confirmed,
    body: confirmed.body.replace(/ handoff=needs_maintainer_proof_decision handoff_since=\S+/, ""),
  };
  const readded = render("proof-decision", ago(45), 31, confirmed, [proofLabel], sha, [
    { event: "unlabeled", label: proofLabel, createdAt: ago(54) },
    { event: "labeled", label: proofLabel, createdAt: ago(53) },
  ]);
  const pushedHead = "b".repeat(40);
  const cleanup = (review: Record<string, unknown>) => ({
    user: prior.user,
    body: markedReviewCommentForTest(
      321,
      stalePullRequestReviewComment({
        number: 321,
        stale: { reportHeadSha: sha, liveHeadSha: pushedHead, reason: "head changed" },
        previousReviewCommentBody: String(review.body),
        previousReviewIdentity: previousReviewForRender(review, 321),
      }),
    ),
  });
  const stale = cleanup(prior);
  assert.equal(durableReviewCausalIdentity(stale, 321), null);
  assert.doesNotMatch(stale.body, /clawsweeper-(verdict|review-state|review-version)[: ]/);
  const afterCleanup = render("required", ago(10), 100, stale, [], pushedHead);
  const proofReturn = render("author-proof", ago(10), 106, stale, [], pushedHead, [], true);
  const proofOnly = render("author-proof", ago(9), 108, proofReturn, [], pushedHead);
  assert.deepEqual(durableReviewCausalIdentity(proofOnly, 321)?.priorHead, {
    kind: "waiting_on_maintainer",
    sha,
    reviewedAt: assigned,
  });
  assert.match(proofOnly.body, /clawsweeper-verdict:needs-human .* hold=proof findings=0/);
  assert.match(proofOnly.body, /Blocked before merge/);
  assert.match(proofReturn.body, /Add real behavior proof/);
  assert.match(proofReturn.body, /build did not pass/);
  assert.match(proofReturn.body, /Blocked before merge/);
  assert.match(proofReturn.body, /clawsweeper-verdict:needs-human .* hold=blocked findings=0/);
  assert.doesNotMatch(proofReturn.body, /clawsweeper-verdict:pass | handoff=/);
  assert.deepEqual(durableReviewCausalIdentity(proofReturn, 321)?.priorHead, {
    kind: "waiting_on_maintainer",
    sha,
    reviewedAt: assigned,
  });
  const maintainerProof = render("proof-decision", ago(10), 107, stale, [], pushedHead, [], true);
  assert.equal(durableReviewCausalIdentity(maintainerProof, 321)?.priorHead, undefined);
  assert.equal(
    durableReviewCausalIdentity(maintainerProof, 321)?.handoff,
    "needs_maintainer_proof_decision",
  );
  const mixed = render("required", ago(10), 103, stale, [], pushedHead, [], true);
  assert.match(mixed.body, /Required check/);
  assert.match(mixed.body, /clawsweeper-verdict:needs-human .* hold=blocked /);
  assert.doesNotMatch(mixed.body, /clawsweeper-verdict:pass /);
  assert.match(mixed.body, /^Codex review: needs changes/);
  assert.match(mixed.body, /Blocked before merge/);
  assert.match(mixed.body, /build did not pass/);
  const repeatedMixed = render("required", ago(9), 105, mixed, [], pushedHead, [], true);
  assert.deepEqual(durableReviewCausalIdentity(repeatedMixed, 321)?.priorHead, {
    kind: "waiting_on_maintainer",
    sha,
    reviewedAt: assigned,
  });
  assert.match(repeatedMixed.body, /build did not pass/);
  assert.deepEqual(durableReviewCausalIdentity(mixed, 321)?.priorHead, {
    kind: "waiting_on_maintainer",
    sha,
    reviewedAt: assigned,
  });
  const checkOnly = render("none", ago(10), 104, stale, [], pushedHead, [], true);
  assert.equal(durableReviewCausalIdentity(checkOnly, 321)?.state, "blocked");
  assert.equal(durableReviewCausalIdentity(checkOnly, 321)?.priorHead, undefined);
  assert.deepEqual(durableReviewCausalIdentity(afterCleanup, 321)?.priorHead, {
    kind: "waiting_on_maintainer",
    sha,
    reviewedAt: assigned,
  });
  assert.deepEqual(
    previousReviewForRender(cleanup(stale), 321),
    previousReviewForRender(stale, 321),
  );
  assert.equal(previousReviewForRender(stale, 322), null);
  assert.equal(previousReviewForRender({ ...stale, user: { login: "reporter" } }, 321), null);
  assert.equal(
    previousReviewForRender(
      {
        ...stale,
        body: stale.body.replace("prior_handoff=waiting_on_maintainer", "prior_handoff=unknown"),
      },
      321,
    ),
    null,
  );
  assert.equal(
    durableReviewCausalIdentity(render("required", ago(9), 101, stale, [], "c".repeat(40)), 321)
      ?.priorHead,
    undefined,
  );
  assert.equal(
    durableReviewCausalIdentity(render("maintainer", ago(9), 102, stale, [], pushedHead), 321)
      ?.priorHead,
    undefined,
  );
  assert.equal(previousReviewForRender(cleanup(generic), 321), null);
  assert.equal(
    previousReviewForRender(cleanup({ ...prior, user: { login: "reporter" } }), 321),
    null,
  );
  const legacy = {
    ...prior,
    body: prior.body
      .replace(" handoff=waiting_on_maintainer hold=blocked", " hold=maintainer_decision")
      .replace(" v=1 -->", " v=1 hold=maintainer_decision -->"),
  };
  assert.equal(durableReviewCausalIdentity(legacy, 321)?.handoff, "waiting_on_maintainer");
  let upgraded = legacy;
  for (let i = 0; i < 11; i++) {
    upgraded = render("required", ago(50 - i), 80 + i, upgraded, [], pushedHead);
    assert.deepEqual(durableReviewCausalIdentity(upgraded, 321)?.priorHead, {
      sha,
      reviewedAt: assigned,
      kind: "waiting_on_maintainer",
    });
  }
  const wrongLease = {
    ...legacy,
    body: legacy.body.replace("lease_comment_id=8 ", "lease_comment_id=88 "),
  };
  assert.equal(
    durableReviewCausalIdentity(render("required", ago(30), 92, wrongLease, [], pushedHead), 321)
      ?.priorHead,
    undefined,
  );
  let returned = render("required", ago(56), 41, confirmed, [proofLabel], pushedHead);
  const former = durableReviewCausalIdentity(confirmed, 321);
  for (let i = 0; i < 11; i++) {
    assert.ok(
      returned.body.includes(
        " prior_head=" +
          sha +
          " prior_head_reviewed_at=" +
          former?.reviewedAt +
          " prior_handoff=needs_maintainer_proof_decision -->",
      ),
    );
    returned = render("required", ago(55 - i), 42 + i, returned, [], pushedHead);
  }
  const kindless = {
    ...returned,
    body: returned.body.replace(" prior_handoff=needs_maintainer_proof_decision", ""),
  };
  assert.equal(durableReviewCausalIdentity(kindless, 321)?.state, "needs-changes");
  assert.equal(durableReviewCausalIdentity(kindless, 321)?.priorHead, undefined);
  for (const reset of [
    render("required", ago(30), 66, kindless, ["status: 👀 ready for maintainer look"], pushedHead),
    newHead,
    render("required", ago(30), 62, returned, [], "c".repeat(40)),
    render("maintainer", ago(30), 63, returned, [], pushedHead),
    render("required", ago(30), 64, generic, [], pushedHead),
    render("required", ago(30), 65, { ...confirmed, user: { login: "reporter" } }, [], pushedHead),
  ]) {
    assert.doesNotMatch(reset.body, / prior_head=/);
  }
  for (const reset of [
    decision,
    newHead,
    readded,
    render("proof-decision", ago(40), 32, generic, [proofLabel]),
    render("proof-decision", ago(40), 33, confirmed, []),
    render("maintainer", ago(40), 34, confirmed, [proofLabel]),
  ]) {
    assert.doesNotMatch(reset.body, / handoff_since=/);
  }
  assert.ok(
    render("maintainer", ago(40), 35, prior, [wait]).body.includes(
      " handoff=waiting_on_maintainer handoff_since=" + assigned + " hold=",
    ),
  );
  const verdict = decision.body
    .split("\n")
    .find((line) => line.startsWith("<!-- clawsweeper-verdict:"));
  assert.ok(
    verdict?.endsWith(
      " handback=waiting_on_maintainer handoff_reviewed_at=" +
        assigned +
        " handoff=needs_maintainer_proof_decision hold=proof findings=0 -->",
    ),
  );
  assert.equal(
    durableReviewCausalIdentity(decision, 321)?.handoff,
    "needs_maintainer_proof_decision",
  );
  const back = render("required", ago(2), 9, prior, [wait]);
  const current = render("required", ago(1), 10, back);
  assert.deepEqual(durableReviewCausalIdentity(current, 321)?.handback, {
    kind: "waiting_on_maintainer",
    reviewedAt: assigned,
  });
  assert.equal(
    durableReviewCausalIdentity(render("required", ago(1), 11, prior, [wait], "b".repeat(40)), 321)
      ?.handback,
    undefined,
  );
  assert.equal(
    durableReviewCausalIdentity(
      render("required", ago(1), 12, { ...prior, user: { login: "reporter" } }, [wait]),
      321,
    )?.handback,
    undefined,
  );
  const removal = { event: "unlabeled", label: { name: wait }, created_at: ago(2) };
  const history = [removal];
  const hold = (review = current, labels: string[] = []) =>
    createApplyGuardActivity({
      targetRepo: () => "example/project",
      ghJson: ([, path]: string[]) =>
        path.includes("actions/runs?") ? { workflow_runs: [] } : { head: { sha } },
      ghPaged: (path: string) => (path.endsWith("/timeline") ? history : [review]),
    } as never).inactivityHandoffBlock(
      { number: 321, kind: "pull_request", labels },
      30,
      "low_signal_unmergeable_pr",
    );
  assert.equal(hold()?.closePolicyHoldVerified, true);
  assert.equal(hold(removedBeforeReplacement)?.closePolicyHoldVerified, true);
  removal.created_at = ago(81);
  assert.equal(hold(removedBeforeReplacement), null);
  removal.created_at = ago(40);
  history.push({ ...removal, created_at: ago(1) });
  assert.equal(hold(), null);
  assert.equal(hold(removedBeforeReplacement), null);
  history.splice(1, 0, { ...removal, event: "labeled", created_at: ago(2) });
  assert.equal(hold(current, [wait]), null);
  history.pop();
  removal.created_at = ago(20);
  for (const review of [current, removedBeforeReplacement]) {
    assert.equal(hold(review, [wait])?.closePolicyHoldVerified, true);
    assert.match(hold(review, [wait])?.reason ?? "", /30 days since removal/);
  }
  const fresh = render("maintainer", ago(1), 77, current, [wait]);
  assert.match(hold(fresh, [wait])?.reason ?? "", /blocks inactivity auto-close/);
  removal.created_at = "";
  assert.equal(hold(current, [wait])?.closePolicyHoldVerified, undefined);
  assert.match(hold(current, [wait])?.reason ?? "", /cannot date/);
  history.length = 0;
  assert.equal(hold(current, [wait]), null);
});

function stalledUnprovenCloseReport(overrides = {}) {
  return `${workPlanCandidateReport(
    {
      repository: "openclaw/openclaw",
      type: "pull_request",
      decision: "close",
      action_taken: "proposed_close",
      close_reason: "stalled_unproven_pr",
      confidence: "high",
      work_candidate: "none",
      work_status: "none",
      item_snapshot_hash: "reviewed-snapshot",
      item_created_at: "2026-05-01T00:00:00Z",
      item_updated_at: "2026-05-01T00:00:00Z",
      author_association: "CONTRIBUTOR",
      item_category: "bug",
      ...overrides,
    },
    {
      itemCategory: "bug",
      realBehaviorProof: {
        status: "missing",
        evidenceKind: "not_applicable",
        needsContributorAction: true,
        summary: "The review asked for real behavior proof and none was supplied.",
      },
      prRating: {
        overallTier: "F",
        proofTier: "F",
        patchTier: "D",
        summary: "The patch is low quality and carries no real behavior proof.",
        nextSteps: ["Provide a live run, logs, or a reproducible validation transcript."],
      },
      closeComment:
        "ClawSweeper proposes closing this PR because the requested real-behavior proof never arrived.",
    },
  )}

## Evidence

- **proof status:** The review comment asked for real behavior proof and the PR still has none

## Real Behavior Proof

Status: missing
Evidence kind: not_applicable
Needs contributor action: true
Summary: The review asked for real behavior proof and none was supplied.

## PR Rating

Overall tier: F
Proof tier: F
Patch tier: D
Summary: The patch is low quality and carries no real behavior proof.
Next rank-up steps:
- Provide a live run, logs, or a reproducible validation transcript.

## Close Comment

ClawSweeper proposes closing this PR because the requested real-behavior proof never arrived.
`;
}

function abandonedCloseReport(overrides = {}) {
  return `${workPlanCandidateReport(
    {
      repository: "openclaw/openclaw",
      type: "pull_request",
      decision: "close",
      action_taken: "proposed_close",
      close_reason: "abandoned_pr",
      confidence: "high",
      work_candidate: "none",
      work_status: "none",
      item_snapshot_hash: "reviewed-snapshot",
      item_created_at: "2026-05-01T00:00:00Z",
      item_updated_at: "2026-05-01T00:00:00Z",
      author_association: "CONTRIBUTOR",
      item_category: "bug",
      ...overrides,
    },
    {
      itemCategory: "bug",
      realBehaviorProof: {
        status: "missing",
        evidenceKind: "not_applicable",
        needsContributorAction: true,
        summary: "The branch stalled before proof or fixes arrived.",
      },
      prRating: {
        overallTier: "D",
        proofTier: "F",
        patchTier: "D",
        summary: "The patch is stalled with failing checks and no author activity.",
        nextSteps: ["Rebase the branch and get checks green."],
      },
      closeComment:
        "ClawSweeper proposes closing this PR as abandoned after a long inactivity window.",
    },
  )}

## Evidence

- **inactivity:** The branch has no new commits and checks are failing on the live head

## Real Behavior Proof

Status: missing
Evidence kind: not_applicable
Needs contributor action: true
Summary: The branch stalled before proof or fixes arrived.

## PR Rating

Overall tier: D
Proof tier: F
Patch tier: D
Summary: The patch is stalled with failing checks and no author activity.
Next rank-up steps:
- Rebase the branch and get checks green.

## Close Comment

ClawSweeper proposes closing this PR as abandoned after a long inactivity window.
`;
}

function stalledPrApplyGhMock(
  reviewComment: string,
  options: {
    labels?: string[];
    securityMarker?: boolean;
    mutationState?: string;
    labelAfterCloseout?: string;
    securityMarkerAfterCloseout?: boolean;
    draft?: boolean;
    headCommittedAt?: string;
    sourceRunCreatedAts?: string[];
    sourceRunConclusions?: string[];
    executions?: string[];
    sharedSource?: boolean;
    handoffReleasedAt?: string;
    sourceRunHeadBranch?: string;
    sourceRunPullNumber?: number;
    combinedStatusState?: string;
    checkRunConclusion?: string | null;
    checkRunStartedAt?: string;
    checkRunCompletedAt?: string;
    forcePushAt?: string;
    forcePushCommitId?: string;
    maintainerComment?: boolean;
    viewerDependentMaintainerComment?: boolean;
    tokenLogPath?: string;
    proofRequestedAt?: string;
    proofRequestedAgainAt?: string;
    humanCommentAt?: string;
    mergeable?: boolean | null;
    mergeableState?: string | null;
  } = {},
): string {
  const draft = options.draft === true;
  const headCommittedAt = options.headCommittedAt ?? "2026-05-01T00:00:00Z";
  const sourceRuns = (options.sourceRunCreatedAts ?? [headCommittedAt]).map(
    (created_at, index) => ({
      event: "pull_request",
      workflow_id: 7,
      id: index + 1,
      run_attempt: 1,
      head_sha: "head-sha",
      conclusion: options.sourceRunConclusions?.[index],
      ...(options.executions ? { status: "completed" } : {}),
      created_at,
      head_branch: options.sourceRunHeadBranch ?? "branch",
      head_repository: { full_name: "fork/openclaw", id: 99 },
      pull_requests:
        options.sourceRunPullNumber === undefined ? [] : [{ number: options.sourceRunPullNumber }],
    }),
  );
  const proofRequestedAt = options.proofRequestedAt ?? "2026-05-10T00:00:00Z";
  const combinedStatusState = options.combinedStatusState ?? "failure";
  const checkRunConclusion =
    options.checkRunConclusion === undefined ? "failure" : options.checkRunConclusion;
  const mergeable = options.mergeable === undefined ? true : options.mergeable;
  const mergeableState = options.mergeableState === undefined ? "clean" : options.mergeableState;
  const checkRunStartedAt = options.checkRunStartedAt ?? headCommittedAt;
  const checkRunCompletedAt = options.checkRunCompletedAt ?? checkRunStartedAt;
  const forcePushEvent = options.forcePushAt
    ? `,{
      event: "head_ref_force_pushed",
      commit_id: ${JSON.stringify(options.forcePushCommitId ?? "head-sha")},
      created_at: ${JSON.stringify(options.forcePushAt)}
    }`
    : "";
  const humanComment = options.humanCommentAt
    ? `,{
    id: 9902, node_id: "IC_9902", created_at: "2026-05-01T00:00:00Z",
    updated_at: ${JSON.stringify(options.humanCommentAt)},
    author_association: "CONTRIBUTOR", user: { login: "reporter", type: "User" },
    body: "I am working on the requested proof."
  }`
    : "";
  const newProofRequest = options.proofRequestedAgainAt
    ? `,{
    event: "labeled", label: { name: "triage: needs-real-behavior-proof" },
    created_at: ${JSON.stringify(options.proofRequestedAgainAt)}
  }`
    : "";
  const maintainerComment = options.maintainerComment
    ? `,{
      id: 9901,
      html_url: "https://github.com/openclaw/openclaw/pull/321#issuecomment-9901",
      created_at: "2026-05-11T00:00:00Z",
      updated_at: "2026-05-11T00:00:00Z",
      author_association: ${
        options.viewerDependentMaintainerComment
          ? 'process.env.GH_TOKEN === "target-app-token" ? "MEMBER" : "CONTRIBUTOR"'
          : '"MEMBER"'
      },
      user: { login: "maintainer" },
      body: "Taking a look at this branch."
    }`
    : "";
  return `
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === "--repo" ? rawArgs.slice(2) : rawArgs;
const path = args[1] || "";
const stateFile = ${JSON.stringify(options.mutationState ?? "")};
const fs = process.getBuiltinModule("node:fs");
const state = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile,"utf8")) : { closed: false, comments: [], writes: [] };
if (stateFile && args.join(" ") === "pr close 321") {
  if (state.closed || state.comments.length !== 1) throw Error("unexpected close order");
  state.closed = true; state.writes.push("close PR 321"); fs.writeFileSync(stateFile, JSON.stringify(state)); process.exit(0);
}
if (stateFile && args.includes("--method") && args[args.indexOf("--method")+1] !== "GET") {
  if (args[0] !== "api" || path !== "repos/openclaw/openclaw/issues/321/comments" || args[args.indexOf("--method")+1] !== "POST") throw Error("unexpected fixture write: " + args.join(" "));
  const {body} = JSON.parse(fs.readFileSync(args[args.indexOf("--input")+1],"utf8"));
  if (!body.includes("clawsweeper-close-applied")) throw Error("unexpected comment");
  const at = new Date().toISOString();
  const receipt = {id: 9911, node_id: "IC_9911", user:{login:"clawsweeper[bot]",type:"Bot"},author_association:"NONE",body,created_at:at,updated_at:at,html_url:"https://github.com/openclaw/openclaw/pull/321#issuecomment-9911"};
  state.comments.push(receipt);
  if (${JSON.stringify(options.securityMarkerAfterCloseout === true)}) state.comments.push({id:9399,node_id:"IC_9399",user:{login:"clawsweeper[bot]",type:"Bot"},created_at:at,updated_at:at,body:"<!-- clawsweeper-security:security-sensitive item=unknown sha=head-sha -->"});
  state.writes.push("closeout comment"); fs.writeFileSync(stateFile,JSON.stringify(state)); console.log(JSON.stringify(receipt)); process.exit(0);
}

${
  options.tokenLogPath
    ? `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(options.tokenLogPath)}, JSON.stringify({ path, token: process.env.GH_TOKEN, method: args.includes("--method") ? args[args.indexOf("--method") + 1] : null }) + "\\n");`
    : ""
}
if (args[0] === "api" && args[1] === "graphql") {
  const query = args.find(arg => arg.startsWith("query=")) || "";
  if (query.includes("itemTypes:[LABELED_EVENT,UNLABELED_EVENT]")) {
    const nodes = ${JSON.stringify([
      ...[proofRequestedAt, options.proofRequestedAgainAt].filter(Boolean).map((createdAt) => ({
        __typename: "LabeledEvent",
        createdAt,
        label: { name: "triage: needs-real-behavior-proof" },
      })),
      ...(options.handoffReleasedAt
        ? [
            {
              __typename: "UnlabeledEvent",
              createdAt: options.handoffReleasedAt,
              label: { name: "status: ⏳ waiting on maintainer" },
            },
          ]
        : []),
    ])};
    console.log(JSON.stringify({data:{repository:{pullRequest:{timelineItems:{nodes,pageInfo:{hasNextPage:false}}}}}}));
  } else if (query.includes("HEAD_REF_FORCE_PUSHED_EVENT")) {
    const nodes = [{ event: "none" }${forcePushEvent}]
      .filter(event => event.event === "head_ref_force_pushed")
      .map(event => ({ createdAt: event.created_at, afterCommit: { oid: event.commit_id } }));
    console.log(JSON.stringify({ data: { repository: { pullRequest: { timelineItems: {
      nodes, pageInfo: { hasPreviousPage: false, startCursor: null }
    } } } } }));
  } else if (query.includes("nodes(ids:")) {
    const ids = JSON.parse(query.split("nodes(ids:")[1].split(")")[0]);
    console.log(JSON.stringify({ data: { nodes: ids.map(id => {
      const at = id === "IC_9902" ? ${JSON.stringify(options.humanCommentAt ?? null)} : null;
      return { id, lastEditedAt: at, userContentEdits: { totalCount: at ? 1 : 0,
        nodes: at ? [{ id: "edit-human", editedAt: at, editor: { __typename: "User", id: 123 } }] : [],
        pageInfo: { hasNextPage: false, endCursor: null } } };
    }) } }));
  } else console.log(JSON.stringify({ data: { repository: { pullRequest: { id: "PR_321", lastEditedAt: null } } } }));
} else if (args[0] === "api" && args[1] === "-i" && /\\/issues\\/321\\/timeline(?:\\?|$)/.test(args[2] || "")) {
  console.log("HTTP/2 200\\n\\n[]");
} else if (args[0] === "api" && /\\/issues\\/321\\/comments(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify([[{
    id: 9321, node_id: "IC_9321",
    html_url: "https://github.com/openclaw/openclaw/pull/321#issuecomment-9321",
    created_at: "2026-05-10T00:00:00Z",
    updated_at: "2026-05-10T00:00:00Z",
    author_association: "NONE",
    user: { login: "clawsweeper[bot]", type: "Bot" },
    body: ${JSON.stringify(reviewComment)}
  },...state.comments${maintainerComment}${humanComment}${options.securityMarker ? `,{ id: 9399, user: { login: "clawsweeper[bot]", type: "Bot" }, body: "<!-- clawsweeper-security:security-sensitive item=321 sha=head-sha -->" }` : ""}]]));
} else if (args[0] === "api" && /\\/issues\\/321\\/timeline(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify([[{
    event: "labeled",
    label: { name: "triage: needs-real-behavior-proof" },
    created_at: ${JSON.stringify(proofRequestedAt)}
  }${forcePushEvent}${newProofRequest}, ...${JSON.stringify(options.handoffReleasedAt ? [{ event: "unlabeled", label: { name: "status: ⏳ waiting on maintainer" }, created_at: options.handoffReleasedAt, actor: { type: "Bot" } }] : [])}]]));
} else if (args[0] === "api" && /\\/issues\\/321$/.test(path)) {
  console.log(JSON.stringify({
    number: 321,
    title: "External stalled PR",
    html_url: "https://github.com/openclaw/openclaw/pull/321",
    body: "Fixes a small bug.",
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    closed_at: null,
    state: state.closed ? "closed" : "open",
    locked: false,
    active_lock_reason: null,
    author_association: "CONTRIBUTOR",
    user: { login: "reporter" },
    labels: [...${JSON.stringify((options.labels ?? []).map((name) => ({ name })))}, ...(state.comments.length && ${JSON.stringify(options.labelAfterCloseout ?? "")} ? [{name:${JSON.stringify(options.labelAfterCloseout ?? "")}}] : [])],
    assignees: [],
    comments: ${options.maintainerComment ? 2 : 1},
    pull_request: { url: "https://api.github.com/repos/openclaw/openclaw/pulls/321" }
  }));
} else if (args[0] === "issue" && args[1] === "view") {
  console.log(JSON.stringify({ closedByPullRequestsReferences: [] }));
} else if (args[0] === "api" && /\\/pulls\\/321$/.test(path)) {
  console.log(JSON.stringify({
    number: 321,
    title: "External stalled PR",
    html_url: "https://github.com/openclaw/openclaw/pull/321",
    state: state.closed ? "closed" : "open",
    draft: ${draft},
    mergeable: ${JSON.stringify(mergeable)},
    mergeable_state: ${JSON.stringify(mergeableState)},
    created_at: "2026-05-01T00:00:00Z",
    changed_files: 1,
    commits: 1,
    review_comments: 0,
    requested_reviewers: [],
    requested_teams: [],
    body: "Fixes a small bug.",
    head: { sha: "head-sha", ref: "branch", repo: { full_name: "fork/openclaw", id: 99 } },
    base: { sha: "base-sha", ref: "main", repo: { full_name: "openclaw/openclaw" } },
    user: { login: "reporter" }
  }));
} else if (args[0] === "api" && /\\/pulls\\/321\\/(files|commits|comments|reviews)(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify([[]]));
} else if (args[0] === "api" && /\\/actions\\/runs\\?/.test(path)) {
  console.log(JSON.stringify({ workflow_runs: ${JSON.stringify(sourceRuns)} }));
} else if(path === "repos/openclaw/openclaw/pulls?state=all&head=fork%3Abranch&per_page=100") {
  const head = {sha:"head-sha",ref:"branch",repo:{full_name:"fork/openclaw"}};
  const prs = [{number:321,head},...(${Boolean(options.sharedSource)} ? [{number:322,head,closed_at:"2026-06-01T00:00:00Z"}] : [])];
  console.log(JSON.stringify(args.includes("--slurp") ? [prs] : prs));
} else if(path.includes("/jobs?filter=all&")) {
  const run = ${JSON.stringify(sourceRuns)}.find(r=>path.includes("/runs/"+r.id+"/jobs?"));
  const execution = ${JSON.stringify(options.executions ?? [])}[run.id-1] ?? run.created_at;
  const retained = ["cancelled", "skipped", "undated"].includes(execution);
  const job = retained ? {status:"completed", conclusion:execution==="undated"?"cancelled":execution,steps:execution==="undated"?[{status:"completed",conclusion:"failure"}]:[]} : {started_at:execution,steps:[{status:"completed",conclusion:"failure",started_at:execution}]};
  console.log(JSON.stringify({total_count:1,jobs:[{run_id:run.id,head_sha:run.head_sha,...job}]}));
} else if (args[0] === "api" && /\\/commits\\/head-sha\\/status(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify({ state: ${JSON.stringify(combinedStatusState)}, total_count: 0, statuses: [] }));
} else if (args[0] === "api" && /\\/commits\\/head-sha\\/check-runs(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify({
    total_count: ${checkRunConclusion === null ? 0 : 1},
    check_runs: ${
      checkRunConclusion === null
        ? "[]"
        : `[{ conclusion: ${JSON.stringify(checkRunConclusion)}, started_at: ${JSON.stringify(checkRunStartedAt)}, completed_at: ${JSON.stringify(checkRunCompletedAt)} }]`
    }
  }));
} else if (args[0] === "api" && /\\/commits\\/head-sha(?:\\?|$)/.test(path)) {
  console.log(JSON.stringify({
    sha: "head-sha",
    commit: { committer: { date: ${JSON.stringify(headCommittedAt)} } }
  }));
} else if (args[0] === "label" || args[0] === "issue") {
  console.error("unexpected GitHub write", JSON.stringify(args));
  process.exit(1);
} else if (args[0] === "api" && args.includes("--method")) {
  console.error("unexpected GitHub write", JSON.stringify(args));
  process.exit(1);
} else {
  console.error("unexpected gh args", JSON.stringify(args));
  process.exit(1);
}
`;
}

interface ApplyReportEntry {
  number: number;
  action: string;
  reason: string;
}

function runStalledPrApply(options: {
  report: string;
  closeReason: string;
  ghOptions?: Parameters<typeof stalledPrApplyGhMock>[1];
  dryRun?: boolean;
}): { entries: ApplyReportEntry[]; itemMarkdown: string; closedExists: boolean; writes: string[] } {
  const root = mkdtempSync(tmpPrefix);
  try {
    const itemsDir = join(root, "items");
    const closedDir = join(root, "closed");
    const plansDir = join(root, "plans");
    const reportPath = join(root, "apply-report.json");
    const itemPath = join(itemsDir, "321.md");
    mkdirSync(itemsDir, { recursive: true });
    mkdirSync(plansDir, { recursive: true });
    const synced = reportWithSyncedReviewComment(options.report, 321, options.closeReason);
    writeFileSync(itemPath, synced.report, "utf8");

    const mutationState = join(root, "mutation-state.json");
    withMockGh(
      root,
      stalledPrApplyGhMock(synced.comment, {
        ...options.ghOptions,
        ...(options.dryRun === false ? { mutationState } : {}),
      }),
      () => {
        runApplyDecisionsForTest({
          itemsDir,
          closedDir,
          plansDir,
          reportPath,
          extraArgs: [
            "--target-repo",
            "openclaw/openclaw",
            "--apply-kind",
            "pull_request",
            "--item-number",
            "321",
            "--processed-limit",
            "1",
            "--skip-dashboard",
            ...(options.dryRun === false ? [] : ["--dry-run"]),
          ],
        });
      },
    );

    return {
      entries: JSON.parse(readFileSync(reportPath, "utf8")) as ApplyReportEntry[],
      itemMarkdown: existsSync(itemPath) ? readFileSync(itemPath, "utf8") : "",
      closedExists: existsSync(join(closedDir, "321.md")),
      writes: existsSync(mutationState)
        ? JSON.parse(readFileSync(mutationState, "utf8")).writes
        : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("apply dry-run closes an idle unproven low-rated PR", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.action, "closed");
  assert.match(
    result.entries[0]?.reason ?? "",
    /would close as stalled PR without requested real-behavior proof/,
  );
});

test("stalled-unproven apply keeps a draft PR open for the abandoned policy", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: { draft: true },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "draft PR is handled by the abandoned-PR policy, not stalled-unproven",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("stalled-unproven apply keeps a reused old head SHA open after fresh source activity", () => {
  const recentSourceRunAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      headCommittedAt: "2025-01-01T00:00:00Z",
      sourceRunCreatedAts: ["2026-05-01T00:00:00Z", recentSourceRunAt],
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires 14 days without source activity on the current head",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("stalled-unproven apply keeps a reused old head SHA open after a force push", () => {
  const recentForcePushAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      headCommittedAt: "2025-01-01T00:00:00Z",
      sourceRunCreatedAts: ["2026-05-01T00:00:00Z"],
      forcePushAt: recentForcePushAt,
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires 14 days without source activity on the current head",
    },
  ]);
});

test("stalled-unproven apply ignores later check reruns after old source activity", () => {
  const recentCheckAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      sourceRunCreatedAts: ["2026-05-01T00:00:00Z"],
      checkRunStartedAt: recentCheckAt,
      checkRunCompletedAt: recentCheckAt,
    },
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.action, "closed");
});

test("stalled-unproven apply keeps a PR open without a source workflow run", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      sourceRunCreatedAts: [],
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires 14 days without source activity on the current head",
    },
  ]);
});

test("stalled-unproven apply ignores a source run for another PR sharing the head SHA", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      sourceRunCreatedAts: ["2026-05-01T00:00:00Z"],
      sourceRunHeadBranch: "other-branch",
      sourceRunPullNumber: 999,
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires 14 days without source activity on the current head",
    },
  ]);
});

test("stalled-unproven apply ignores a same-branch source run from before this PR opened", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      sourceRunCreatedAts: ["2026-04-01T00:00:00Z"],
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires 14 days without source activity on the current head",
    },
  ]);
});

test("stalled-unproven apply keeps a PR open when the proof request is too fresh", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: {
      proofRequestedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "stalled_unproven_pr requires the proof request to be visible for 14 days",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("a renewed proof request starts a fresh response window", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: { proofRequestedAgainAt: new Date().toISOString() },
  });
  assert.equal(result.entries[0]?.action, "kept_open");
  assert.match(result.entries[0]?.reason ?? "", /proof request to be visible for 14 days/);
});

for (const closeReason of ["stalled_unproven_pr", "abandoned_pr"] as const) {
  test(`${closeReason} preserves an ordinary author's recent edited reply`, () => {
    const result = runStalledPrApply({
      report:
        closeReason === "abandoned_pr" ? abandonedCloseReport() : stalledUnprovenCloseReport(),
      closeReason,
      ghOptions: { humanCommentAt: new Date().toISOString() },
    });
    assert.equal(result.entries[0]?.action, "kept_open");
    assert.match(result.entries[0]?.reason ?? "", /human edit activity/);
    assert.equal(result.closedExists, false);
  });
}

test("stalled-unproven apply keeps a PR open when a maintainer commented", () => {
  const result = runStalledPrApply({
    report: stalledUnprovenCloseReport(),
    closeReason: "stalled_unproven_pr",
    ghOptions: { maintainerComment: true },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "maintainer issue comment blocks inactivity auto-close",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("public publication reads cannot hide maintainer identity from destructive close guards", () => {
  const fixtureEnv = {
    EXACT_EVENT_PUBLICATION: "true",
    GH_TOKEN: "target-app-token",
    REPO_TOKEN: "workflow-public-token",
  };
  const previous = Object.fromEntries(
    [...Object.keys(fixtureEnv), "GH_HOST"].map((key) => [key, process.env[key]]),
  );
  const logRoot = mkdtempSync(tmpPrefix);
  const tokenLogPath = join(logRoot, "github-token-calls.jsonl");
  Object.assign(process.env, fixtureEnv);
  delete process.env.GH_HOST;

  try {
    const result = runStalledPrApply({
      report: stalledUnprovenCloseReport(),
      closeReason: "stalled_unproven_pr",
      ghOptions: {
        maintainerComment: true,
        viewerDependentMaintainerComment: true,
        tokenLogPath,
      },
    });
    assert.deepEqual(result.entries, [
      {
        number: 321,
        action: "kept_open",
        reason: "maintainer issue comment blocks inactivity auto-close",
      },
    ]);
    assert.equal(result.closedExists, false);

    const calls = readFileSync(tokenLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { path: string; token: string; method: string | null });
    assert.ok(
      calls.some((call) => call.token === "workflow-public-token" && call.method === null),
      "ordinary publication reads did not use the workflow token",
    );
    assert.ok(
      calls.some(
        (call) =>
          /\/issues\/321\/comments(?:\?|$)/.test(call.path) &&
          call.token === "target-app-token" &&
          call.method === "GET",
      ),
      "destructive engagement guards did not preserve the App-authoritative maintainer identity",
    );
    assert.ok(
      calls.some(
        (call) =>
          call.path.endsWith("/issues/321") &&
          call.token === "target-app-token" &&
          call.method === "GET",
      ),
      "destructive engagement guards did not preserve App-authoritative issue metadata",
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test("abandonment respects the latest first execution regardless of run creation order", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  for (const reverse of [true, false]) {
    const ordered = (values: string[]) => (reverse ? values.reverse() : values);
    const check = (days: number) =>
      runStalledPrApply({
        report: abandonedCloseReport(),
        closeReason: "abandoned_pr",
        ghOptions: {
          sourceRunPullNumber: 321,
          sourceRunCreatedAts: ordered([ago(90), ago(50)]),
          sourceRunConclusions: ["failure", "failure"],
          executions: ordered([ago(days), ago(40)]),
        },
      }).entries[0];
    const recent = check(1);
    assert.equal(recent?.action, "kept_open");
    assert.match(recent?.reason ?? "", /30 days since first CI execution/);
    assert.equal(check(45)?.action, "closed");
  }
});
test("abandonment distinguishes terminal unstarted jobs from missing execution dates", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  for (const execution of ["cancelled", "skipped", "undated"]) {
    const result = runStalledPrApply({
      report: abandonedCloseReport(),
      closeReason: "abandoned_pr",
      ghOptions: {
        sourceRunPullNumber: 321,
        sourceRunCreatedAts: [ago(50), ago(1)],
        sourceRunConclusions: ["failure", "cancelled"],
        executions: [ago(45), execution],
      },
    });
    assert.equal(
      result.entries[0]?.action,
      execution === "undated" ? "kept_open" : "closed",
      execution,
    );
    if (execution === "undated")
      assert.match(result.entries[0]?.reason ?? "", /first CI execution is unavailable/);
  }
});
test("apply dry-run closes an abandoned PR with failing checks", () => {
  const result = runStalledPrApply({
    report: abandonedCloseReport(),
    closeReason: "abandoned_pr",
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0]?.action, "closed");
  assert.match(result.entries[0]?.reason ?? "", /would close as abandoned inactive PR/);
});

test("abandoned apply keeps a PR open when source activity is recent", () => {
  const recentSourceRunAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const result = runStalledPrApply({
    report: abandonedCloseReport(),
    closeReason: "abandoned_pr",
    ghOptions: { sourceRunCreatedAts: [recentSourceRunAt] },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason: "abandoned_pr requires 30 days without source activity on the current head",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("abandoned apply keeps a live healthy PR open", () => {
  const result = runStalledPrApply({
    report: abandonedCloseReport(),
    closeReason: "abandoned_pr",
    ghOptions: { combinedStatusState: "success", checkRunConclusion: "success" },
  });
  assert.deepEqual(result.entries, [
    {
      number: 321,
      action: "kept_open",
      reason:
        "live PR is not draft, waiting-on-author, failing checks, or merge-conflicted; abandonment is not confirmed",
    },
  ]);
  assert.equal(result.closedExists, false);
});

test("abandoned apply treats a merge-conflicted head as stalled", () => {
  const result = runStalledPrApply({
    report: abandonedCloseReport(),
    closeReason: "abandoned_pr",
    ghOptions: {
      combinedStatusState: "success",
      checkRunConclusion: "success",
      mergeable: false,
      mergeableState: "dirty",
    },
  });
  assert.equal(result.entries[0]?.action, "closed");
});

test("abandoned apply keeps unknown mergeability open when no other stalled state exists", () => {
  const result = runStalledPrApply({
    report: abandonedCloseReport(),
    closeReason: "abandoned_pr",
    ghOptions: {
      combinedStatusState: "success",
      checkRunConclusion: "success",
      mergeable: null,
      mergeableState: "unknown",
    },
  });
  assert.match(result.entries[0]?.reason ?? "", /not draft.*merge-conflicted/);
  assert.equal(result.closedExists, false);
});

test("removed PR statuses require matching leased ownership before the removal", () => {
  const sha = "b".repeat(40);
  const waiting = "status: ⏳ waiting on maintainer";
  const recent = new Date(Date.now() - 86400000).toISOString();
  const event = { __typename: "UnlabeledEvent", label: { name: waiting }, createdAt: recent };
  const review = (head: string, hold: string, at = "2026-01-01T00:00:00Z") => ({
    user: { login: "clawsweeper[bot]", type: "Bot" },
    body: [
      `<!-- clawsweeper-review-state:blocked item=321 sha=${head} v=1${hold} -->`,
      `<!-- clawsweeper-review-version item=321 reviewed_at=${at} sha=${head} lease_owner=fixture lease_comment_id=8 v=1 -->`,
      "<!-- clawsweeper-review item=321 -->",
    ].join("\n"),
  });
  const decision = " hold=maintainer_decision";
  let comments = [review(sha, decision)];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/repo",
    ghJson: ([, path]: string[]) =>
      path === "graphql"
        ? {
            data: {
              repository: {
                pullRequest: {
                  timelineItems: { nodes: [event], pageInfo: { hasNextPage: false } },
                },
              },
            },
          }
        : path.includes("actions/runs?")
          ? { workflow_runs: [] }
          : { head: { sha } },
    ghPaged: () => comments,
  } as never);
  for (const reason of ["abandoned_pr", "stalled_unproven_pr"] as const) {
    const check = () =>
      guard.inactivityHandoffBlock({ kind: "pull_request", number: 321, labels: [] }, 30, reason);
    event.label.name = waiting;
    comments = [review(sha, decision)];
    assert.equal(check()?.closePolicyHoldVerified, true);
    for (const stale of [
      review("a".repeat(40), decision),
      review(sha, ""),
      review(sha, decision, new Date().toISOString()),
    ]) {
      comments = [stale];
      assert.equal(check(), null);
    }
    comments = [];
    assert.equal(check(), null);
    event.label.name = "no-stale";
    assert.equal(check()?.closePolicyHoldVerified, true);
  }
});

const boundary = "merge-risk: 🚨 security-boundary";
for (const [reason, makeReport] of [
  ["abandoned_pr", abandonedCloseReport],
  ["stalled_unproven_pr", stalledUnprovenCloseReport],
] as const) {
  test(reason + ": maintainer handoffs and CI authorization stop stale closure", () => {
    for (const ghOptions of [
      { labels: ["status: 👀 ready for maintainer look"] },
      { labels: ["status: ⏳ waiting on maintainer"] },
      { labels: ["status: needs maintainer proof decision"] },
      { labels: ["no-stale"] },
      { sourceRunConclusions: ["action_required"] },
      { handoffReleasedAt: new Date().toISOString(), labels: ["status: ⏳ waiting on author"] },
    ]) {
      const result = runStalledPrApply({ report: makeReport(), closeReason: reason, ghOptions });
      assert.equal(result.entries[0]?.action, "kept_open", JSON.stringify(result.entries));
      assert.match(result.entries[0]?.reason ?? "", /inactivity|maintainer authorization/);
    }
  });
  test(reason + ": ambiguous fork authorization does not certify a hold", () => {
    const result = runStalledPrApply({
      report: makeReport(),
      closeReason: reason,
      ghOptions: { sharedSource: true, sourceRunConclusions: ["action_required"] },
    });
    assert.equal(result.entries[0]?.action, "kept_open");
    assert.match(result.entries[0]?.reason ?? "", /does not uniquely identify/);
    assert.equal(result.closedExists, false);
  });
  test(
    reason + ": superseded authorization and expired handoff do not excuse author failures",
    () => {
      const result = runStalledPrApply({
        report: makeReport(),
        closeReason: reason,
        ghOptions: {
          handoffReleasedAt: "2026-05-03T00:00:00Z",
          sourceRunCreatedAts: ["2026-05-04T00:00:00Z", "2026-05-02T00:00:00Z"],
          sourceRunConclusions: ["failure", "action_required"],
        },
      });
      assert.equal(result.entries[0]?.action, "closed", JSON.stringify(result.entries));
    },
  );
  test(`${reason}: the boundary label alone does not veto the ordinary apply decision`, () => {
    for (const { policy, labels } of [
      { policy: undefined, labels: [] },
      { policy: undefined, labels: [boundary] },
      { policy: "scheduled_stale_pr_only", labels: [boundary] },
    ]) {
      const result = runStalledPrApply({
        report: makeReport(policy ? { publication_policy: policy } : {}),
        closeReason: reason,
        ghOptions: { labels },
      });
      assert.equal(result.entries[0]?.action, "closed", JSON.stringify(result.entries));
    }
  });
  test(`${reason}: a current security hold, a second protected label, or a recent reply keeps the PR open`, () => {
    for (const ghOptions of [
      { labels: [boundary], securityMarker: true },
      { labels: [boundary, "security-sensitive-changed"] },
      { labels: [boundary], humanCommentAt: new Date().toISOString() },
    ]) {
      const result = runStalledPrApply({
        report: makeReport({
          publication_policy: "scheduled_stale_pr_only",
          pull_head_sha: "head-sha",
        }),
        closeReason: reason,
        ghOptions,
        dryRun: false,
      });
      assert.deepEqual(result.writes, []);
      assert.notEqual(result.entries[0]?.action, "closed", JSON.stringify(result));
      assert.equal(result.closedExists, false);
    }
  });
  test(`${reason}: background apply records the closeout, closes the fixture PR, and archives its record`, () => {
    const result = runStalledPrApply({
      report: makeReport({
        publication_policy: "scheduled_stale_pr_only",
        pull_head_sha: "head-sha",
      }),
      closeReason: reason,
      ghOptions: { labels: [boundary] },
      dryRun: false,
    });
    assert.equal(result.entries[0]?.action, "closed", JSON.stringify(result.entries));
    assert.deepEqual(result.writes, ["closeout comment", "close PR 321"]);
    assert.equal(result.closedExists, true);
  });
  test(`${reason}: a hold added after the closeout comment prevents the close write`, () => {
    for (const lateHold of [
      { labelAfterCloseout: "security" },
      { labelAfterCloseout: "status: 👀 ready for maintainer look" },
      { labelAfterCloseout: "no-stale" },
      { securityMarkerAfterCloseout: true },
    ]) {
      const result = runStalledPrApply({
        report: makeReport({
          publication_policy: "scheduled_stale_pr_only",
          pull_head_sha: "head-sha",
        }),
        closeReason: reason,
        ghOptions: { labels: [boundary], ...lateHold },
        dryRun: false,
      });
      assert.notEqual(result.entries[0]?.action, "closed", JSON.stringify(result.entries));
      assert.deepEqual(result.writes, ["closeout comment"]);
      assert.equal(result.closedExists, false);
    }
  });
  test(`${reason}: comment-only records never grant stale close authority`, () => {
    assert.equal(
      runStalledPrApply({
        report: makeReport({ publication_policy: "record_comment_only" }),
        closeReason: reason,
        ghOptions: { labels: [boundary] },
      }).entries.length,
      0,
    );
  });
}
