import { parseTrustedAutomation } from "../dist/repair/comment-router/admission.js";
import { durableReviewCausalIdentityFromBody } from "../dist/clawsweeper-review-comment-state.js";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import {
  parseReviewHistory,
  renderReviewHistorySection,
  reviewHistoryCycleFromCommentBody,
} from "../dist/review-history.js";
import { reviewPolicyHash } from "../dist/clawsweeper-review-policy-hash.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  independentReviewModels,
  independentReviewConflicts,
  reduceIndependentReviews,
} from "../dist/independent-reviews.js";
import { reviewDecisionParser } from "../dist/clawsweeper-decision-parser.js";
import { codexFailureDecisionForTest } from "../dist/clawsweeper.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import {
  readReviewRecord,
  reviewRecordProblem,
  updateReviewRecordDecision,
} from "../dist/review-record.js";
import { pullRequestReviewReadinessFromReport } from "../dist/clawsweeper-report-comment-helpers.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { reviewStatusForDecision } from "../dist/clawsweeper-report-document.js";
import { frontMatterValue, replaceFrontMatterValue } from "../dist/report-front-matter.js";
import {
  changelogReviewDecision,
  item,
  reviewFinding,
  git,
  markedReviewCommentForTest,
} from "./helpers.ts";
import type { Decision } from "../src/clawsweeper-types.ts";
import type { IndependentReview } from "../src/independent-reviews.ts";

const snapshot = "a".repeat(64);
const neutral = () => codexFailureDecisionForTest(1, "Independent review projection");
const decision = (overrides = {}): Decision => ({
  ...reviewDecisionParser.parseDecision(
    changelogReviewDecision({
      reviewFindings: [],
      risks: [],
      overallCorrectness: "patch is correct",
      nextStep: { kind: "none", text: "" },
      workCandidate: "none",
      ...overrides,
    }),
  ),
  localCheckoutAccess: "verified",
});
const review = (reviewer: 1 | 2, d = decision()): IndependentReview => ({
  reviewer,
  requestedModel: "fixture",
  executionModel: "unverified",
  snapshotHash: snapshot,
  status: "complete",
  decision: d,
});
function report(d: Decision): string {
  return markdownFor({
    item: item({ kind: "pull_request", number: 42 }),
    context: {
      issue: {},
      comments: [],
      timeline: [],
      pullRequest: { head: { sha: "b".repeat(40) } },
    },
    decision: d,
    git,
    action: { actionTaken: "kept_open", closeComment: "" },
    reviewMode: "propose",
    snapshotHash: snapshot,
    contentDigest: "digest",
    reviewPolicy: "policy",
    runtime: { model: "fixture", reasoningEffort: "medium" },
    reviewLeaseOwner: "fixture",
    reviewLeaseCommentId: 1059,
  });
}

test("independent review opt-in requires two identifiers and rejects coordinator JSON", () => {
  assert.equal(independentReviewModels({ _: [] }), undefined);
  assert.deepEqual(independentReviewModels({ _: [], review_models: "a,b" }), ["a", "b"]);
  assert.deepEqual(independentReviewModels({ _: [], review_models: "a" }), ["a"]);
  for (const value of [true, "a,b,c", '{"reviewers":[],"coordinator":{}}', "a, b"]) {
    assert.throws(() => independentReviewModels({ _: [], review_models: value }), /one or two/);
  }
  assert.throws(
    () => independentReviewModels({ _: [], multi_review_config: "legacy.json" }),
    /unsupported/,
  );
});

test("reducer is deterministic by reviewer identity and never synthesizes prose or close/work authority", () => {
  const first = review(
    1,
    decision({
      summary: "First  opinion.\nKeep this spacing.",
      decision: "close",
      closeReason: "cannot_reproduce",
    }),
  );
  const second = review(2, decision({ summary: "Different recommendation; not a consensus." }));
  const original = JSON.stringify([first, second]);
  const aggregate = reduceIndependentReviews([first, second], snapshot, neutral());
  assert.deepEqual(aggregate, reduceIndependentReviews([second, first], snapshot, neutral()));
  assert.equal(JSON.stringify([first, second]), original);
  assert.equal(aggregate.decision, "keep_open");
  assert.equal(aggregate.closeReason, "none");
  assert.equal(aggregate.workCandidate, "none");
  assert.equal(aggregate.autoImplementationCandidate, "none");
  assert.equal(aggregate.independentReviews[0].decision.summary, first.decision.summary);
  assert.ok(independentReviewConflicts([first, second]).includes("decision"));
  assert.equal(aggregate.nextStep.kind, "required");
  const stored = readReviewRecord(report(aggregate)).decision;
  assert.deepEqual(stored, aggregate);
  const comment = renderReviewCommentFromReport(report(aggregate), "none");
  assert.match(comment, /## Reviewer 1/);
  assert.match(comment, /## Reviewer 2/);
  assert.match(comment, /decision: Reviewer 1 = "close"; Reviewer 2 = "keep_open"/);
  assert.match(comment, /Executed model: unverified/);
});

test("upgrade-only paired records retain both originals across ordinary record updates", () => {
  const ordinary = decision({ summary: "Pre-pair ordinary review" });
  const previousReport = report(ordinary);
  const reviews = [
    review(1, decision({ summary: "First original.\nKeep exact spacing." })),
    review(2, decision({ summary: "Different second original." })),
  ];
  const aggregate = reduceIndependentReviews(reviews, snapshot, neutral());
  const pairedReport = report(aggregate);
  for (const markdown of [previousReport, pairedReport]) {
    assert.equal(JSON.parse(frontMatterValue(markdown, "review_record")!).version, 1);
  }
  assert.deepEqual(readReviewRecord(previousReport)!.decision, ordinary);
  assert.equal(Object.hasOwn(ordinary, "independentReviews"), false);
  const updated = updateReviewRecordDecision(pairedReport, () => ({
    summary: "Updated aggregate only",
  }));
  assert.equal(readReviewRecord(updated)!.decision.summary, "Updated aggregate only");
  assert.deepEqual(readReviewRecord(updated)!.decision.independentReviews, reviews);
  assert.deepEqual(readReviewRecord(pairedReport)!.decision, aggregate);
  const unsupportedVersion = replaceFrontMatterValue(
    pairedReport,
    "review_record",
    JSON.stringify({ version: 2, decision: aggregate }),
  );
  assert.throws(() => readReviewRecord(unsupportedVersion), /unknown version/);
  assert.deepEqual(readReviewRecord(previousReport)!.decision, ordinary);
});

test("all independent blockers, holds and duplicate findings survive record and ordinary policies", () => {
  const finding = reviewFinding({ priority: 1, title: "Distinct defect", body: "Fix the defect." });
  const first = review(
    1,
    decision({
      reviewFindings: [finding],
      risks: ["First risk"],
      nextStep: { kind: "maintainer", text: "Owner must decide direction." },
    }),
  );
  const second = review(
    2,
    decision({
      reviewFindings: [finding],
      risks: ["Second risk"],
      productReview: {
        kind: "feature",
        userProblem: "Optional feature",
        fixScope: "not_applicable",
        worthIt: "no",
        reason: "Do not land this scope.",
      },
    }),
  );
  const aggregate = reduceIndependentReviews([first, second], snapshot, neutral());
  assert.equal(aggregate.reviewFindings.length, 2);
  assert.deepEqual(aggregate.reviewFindings, [finding, finding]);
  assert.deepEqual(aggregate.risks, ["First risk", "Second risk"]);
  const readiness = pullRequestReviewReadinessFromReport(report(aggregate));
  assert.notEqual(readiness.state, "ready");
  for (const reviewer of [1, 2])
    assert.ok(
      readiness.items.some((item) =>
        item.label.startsWith(`Reviewer ${reviewer}: Distinct defect`),
      ),
    );
  assert.ok(readiness.items.some((item) => item.detail.includes("Owner must decide")));
  assert.ok(readiness.items.some((item) => item.detail.includes("Do not land")));
});

test("missing, failed, stale, duplicate or unverified required reviews cannot complete", () => {
  const first = review(1),
    second = review(2);
  for (const reviews of [
    [],
    [first],
    [first, first],
    [first, { ...second, status: "failed" }],
    [first, { ...second, snapshotHash: "b".repeat(64) }],
    [first, { ...second, decision: { ...second.decision, localCheckoutAccess: "unverified" } }],
  ]) {
    const aggregate = reduceIndependentReviews(reviews, snapshot, neutral());
    assert.equal(reviewStatusForDecision(aggregate), "failed");
    assert.equal(aggregate.confidence, "low");
    assert.equal(aggregate.realBehaviorProof.status, "insufficient");
    assert.equal(aggregate.nextStep.kind, "required");
  }
  const valid = reduceIndependentReviews([first, second], snapshot, neutral());
  const corrupt = {
    ...valid,
    independentReviews: [
      { ...first, decision: { ...first.decision, surprise: "invalid" } },
      second,
    ],
  };
  assert.match(
    reviewRecordProblem(corrupt, { repo: "openclaw/openclaw", number: 42, kind: "pull_request" }),
    /unexpected/,
  );
  assert.throws(
    () =>
      readReviewRecord(
        replaceFrontMatterValue(
          report(valid),
          "review_record",
          JSON.stringify({ version: 1, decision: corrupt }),
        ),
      ),
    /unexpected/,
  );
});

test("typed labels, proof and ratings use conservative policies without widening schema limits", () => {
  const first = review(
    1,
    decision({
      triagePriority: "P1",
      labelJustifications: [{ label: "P1", reason: "Urgent" }],
      realBehaviorProof: {
        status: "missing",
        summary: "Missing a live run.",
        evidenceKind: "none",
        needsContributorAction: true,
        dataModelCompatibility: "insufficient",
      },
      prRating: {
        proofTier: "F",
        patchTier: "D",
        overallTier: "F",
        summary: "Blocked",
        nextSteps: ["Demonstrate runtime"],
      },
    }),
  );
  const second = review(2);
  const aggregate = reduceIndependentReviews([first, second], snapshot, neutral());
  assert.equal(aggregate.triagePriority, "P1");
  assert.equal(aggregate.realBehaviorProof.status, "missing");
  assert.equal(aggregate.realBehaviorProof.needsContributorAction, true);
  assert.equal(aggregate.realBehaviorProof.dataModelCompatibility, "insufficient");
  assert.equal(aggregate.prRating.overallTier, "NA"); // Unknown is never upgraded to an invented rating.
  assert.equal(
    reviewRecordProblem(aggregate, { repo: "openclaw/openclaw", number: 42, kind: "pull_request" }),
    null,
  );
});

test("label union overflow is held without weakening the three-label schema", () => {
  const a = review(1),
    b = review(2);
  a.decision.impactLabels = ["impact:data-loss", "impact:security", "impact:crash-loop"];
  b.decision.impactLabels = ["impact:message-loss"];
  a.decision.maturityLabels = ["maturity:stable"];
  for (const r of [a, b])
    r.decision.labelJustifications = [
      { label: "P2", reason: "Normal priority" },
      ...r.decision.impactLabels.map((label) => ({ label, reason: "Independent assessment" })),
      ...r.decision.maturityLabels.map((label) => ({ label, reason: "Stable" })),
    ];
  const aggregate = reduceIndependentReviews([a, b], snapshot, neutral());
  assert.deepEqual(aggregate.impactLabels, []);
  assert.deepEqual(aggregate.maturityLabels, []);
  assert.match(aggregate.nextStep.text, /label schema capacity/);
  assert.equal(aggregate.independentReviews[0].decision.impactLabels.length, 3);
  assert.equal(aggregate.independentReviews[1].decision.impactLabels.length, 1);
  assert.equal(
    reviewRecordProblem(aggregate, { repo: "openclaw/openclaw", number: 42, kind: "pull_request" }),
    null,
  );
});

test("single-review policy hash is stable while opt-in pairs are distinct", () => {
  const dependencies = {
    reviewPromptTemplates: () => ({
      core: "core",
      issue: "issue",
      pull_request: "pull",
      closeReasons: "close",
    }),
    reviewDecisionSchemaText: () => "schema",
  };
  const single = reviewPolicyHash({}, dependencies);
  assert.equal(single, reviewPolicyHash({ model: "other" }, dependencies));
  const pair = reviewPolicyHash({ reviewModels: ["a", "b"] }, dependencies);
  assert.notEqual(single, pair);
  assert.equal(pair, reviewPolicyHash({ reviewModels: ["a", "b"], runner: "codex" }, dependencies));
  assert.notEqual(
    pair,
    reviewPolicyHash({ reviewModels: ["a", "b"], runner: "openclaw" }, dependencies),
  );
  assert.notEqual(pair, reviewPolicyHash({ reviewModels: ["b", "a"] }, dependencies));
});

test("distinct maintainer decisions stay intact and both hold readiness", () => {
  const a = review(1),
    b = review(2);
  for (const r of [a, b])
    r.decision.maintainerDecision = {
      required: true,
      kind: "product_direction",
      question: `Question from ${r.reviewer}?`,
      rationale: `Original rationale ${r.reviewer}`,
      options: [
        { title: "Keep", body: "Keep this direction", recommended: true },
        { title: "Decline", body: "Decline this direction", recommended: false },
      ],
      likelyOwner: { person: "@maintainer", reason: "Product owner", confidence: "high" },
    };
  const aggregate = reduceIndependentReviews([a, b], snapshot, neutral());
  const markdown = report(aggregate);
  assert.equal(pullRequestReviewReadinessFromReport(markdown).state, "awaiting-maintainer");
  const stored = readReviewRecord(markdown).decision;
  assert.deepEqual(
    stored.independentReviews.map((r) => r.decision.maintainerDecision),
    [a.decision.maintainerDecision, b.decision.maintainerDecision],
  );
  const comment = renderReviewCommentFromReport(markdown, "none");
  assert.match(comment, /Question from 1/);
  assert.match(comment, /Question from 2/);
});

test("typed reconciliation keeps contributor status routing", () => {
  const first = review(
    1,
    decision({ triagePriority: "P1", labelJustifications: [{ label: "P1", reason: "Urgent" }] }),
  );
  const markdown = report(reduceIndependentReviews([first, review(2)], snapshot, neutral()));
  const readiness = pullRequestReviewReadinessFromReport(markdown);
  assert.equal(readiness.state, "needs-changes");
  assert.equal(
    prStatusLabelKindFromReport(markdown, { comments: [], timeline: [] }, []),
    "waiting_on_author",
  );
});

test("paired re-reviews retain one history ledger and one completed cycle per pair", () => {
  const previous =
    renderReviewCommentFromReport(
      replaceFrontMatterValue(report(decision()), "reviewed_at", "2026-11-01T00:00:00Z"),
      "none",
    ) +
    "\n\n" +
    renderReviewHistorySection({
      cycles: [
        {
          reviewedAt: "2026-10-01T00:00:00Z",
          sha: "c".repeat(40),
          verdict: "prior verdict",
          findings: ["Prior finding"],
        },
      ],
      totalCompletedCycles: 1,
    });
  const aggregate = reduceIndependentReviews([review(1), review(2)], snapshot, neutral());
  const current = renderReviewCommentFromReport(
    replaceFrontMatterValue(report(aggregate), "reviewed_at", "2026-11-02T00:00:00Z"),
    "none",
    { previousReviewCommentBody: previous },
  );
  assert.equal(parseReviewHistory(current).totalCompletedCycles, 2);
  assert.equal((current.match(/<!-- clawsweeper-review-history /g) ?? []).length, 1);
  assert.match(
    reviewHistoryCycleFromCommentBody(current).verdict,
    /two independent reviews complete/,
  );
  const next = renderReviewCommentFromReport(
    replaceFrontMatterValue(report(aggregate), "reviewed_at", "2026-11-03T00:00:00Z"),
    "none",
    { previousReviewCommentBody: current },
  );
  assert.equal(parseReviewHistory(next).totalCompletedCycles, 3);
  assert.equal((next.match(/<!-- clawsweeper-review-history /g) ?? []).length, 1);
});

test("independent review readiness preserves every current next-step hold", () => {
  const a = review(1, {
    ...decision(),
    nextStep: [
      { kind: "required", text: "Repair the first runtime defect." },
      { kind: "author_hold", text: "Wait for the second runtime proof." },
    ],
  });
  const b = review(2);
  const aggregate = reduceIndependentReviews([a, b], snapshot, neutral());
  const readiness = pullRequestReviewReadinessFromReport(report(aggregate));
  assert.notEqual(readiness.state, "ready");
  assert.ok(readiness.items.some((entry) => entry.detail.includes("first runtime defect")));
  assert.ok(readiness.items.some((entry) => entry.detail.includes("second runtime proof")));
});

test("paired history round-trips both attributed findings for hosted and item-zero local reviews", () => {
  const aggregate = reduceIndependentReviews(
    [
      review(
        1,
        decision({ reviewFindings: [reviewFinding({ title: "First defect", priority: 1 })] }),
      ),
      review(
        2,
        decision({ reviewFindings: [reviewFinding({ title: "Second defect", priority: 2 })] }),
      ),
    ],
    snapshot,
    neutral(),
  );
  for (const destination of ["publication", "local-history"] as const) {
    let markdown = report(aggregate);
    if (destination === "local-history") {
      markdown = replaceFrontMatterValue(markdown, "number", "0");
    }
    const first = renderReviewCommentFromReport(
      replaceFrontMatterValue(markdown, "reviewed_at", "2026-11-01T00:00:00Z"),
      "none",
      { destination },
    );
    const cycle = reviewHistoryCycleFromCommentBody(first);
    assert.equal(cycle?.sha, "b".repeat(40));
    assert.equal(Date.parse(cycle!.reviewedAt), Date.parse("2026-11-01T00:00:00Z"));
    assert.match(cycle!.verdict, /two independent reviews complete/);
    assert.deepEqual(cycle!.findings, [
      "[P1] Reviewer 1: First defect",
      "[P2] Reviewer 2: Second defect",
    ]);
    assert.match(first, /## Reviewer 1/);
    assert.match(first, /## Reviewer 2/);
    if (destination === "local-history") {
      assert.equal((first.match(/<!-- clawsweeper-verdict:local /g) ?? []).length, 1);
      assert.doesNotMatch(
        first,
        /<!-- clawsweeper-(?:review-state:|review-version |verdict:(?!local))/,
      );
    }
    const second = renderReviewCommentFromReport(
      replaceFrontMatterValue(markdown, "reviewed_at", "2026-11-02T00:00:00Z"),
      "none",
      { destination, previousReviewCommentBody: first },
    );
    const history = parseReviewHistory(second);
    assert.equal(history.totalCompletedCycles, 1);
    assert.deepEqual(history.cycles, [cycle]);
  }
});

test("paired publication preserves handback without routing trusted automation", () => {
  const aggregate = reduceIndependentReviews(
    [review(1, decision({ reviewFindings: [reviewFinding({ priority: 1 })] })), review(2)],
    snapshot,
    neutral(),
  );
  const markdown = replaceFrontMatterValue(
    report(aggregate),
    "reviewed_at",
    "2026-11-02T00:00:00Z",
  );
  const body = renderReviewCommentFromReport(markdown, "none", {
    previousReviewIdentity: {
      headSha: "b".repeat(40),
      reviewedAt: "2026-11-01T00:00:00.000Z",
      state: "ready",
      assignedToMaintainer: true,
    },
    prStatusKind: "waiting_on_author",
  });
  assert.match(
    body,
    /handback=ready_for_maintainer_look handoff_reviewed_at=2026-11-01T00:00:00.000Z/,
  );
  const subject = 42;
  const protectedPair = reduceIndependentReviews(
    [
      review(
        1,
        decision({
          securityReview: {
            status: "needs_attention",
            summary: "Ownership requires review.",
            concerns: [
              {
                title: "Ownership boundary",
                body: "Restore the authorization guard.",
                severity: "high",
                confidenceScore: 0.9,
                file: "src/retry.ts",
                line: 12,
              },
            ],
          },
        }),
      ),
      review(2),
    ],
    snapshot,
    neutral(),
  );
  const protectedBody = renderReviewCommentFromReport(report(protectedPair), "none");
  assert.match(protectedBody, /<!-- clawsweeper-security:security-sensitive /);
  assert.match(protectedBody, /<!-- clawsweeper-verdict:advisory /);
  const markedBody = markedReviewCommentForTest(subject, body);
  assert.match(markedBody, /<!-- clawsweeper-verdict:advisory /);
  assert.equal(
    parseTrustedAutomation(
      { user: { login: "clawsweeper" }, body: markedBody },
      { trustedAuthors: new Set(["clawsweeper"]) },
    ),
    null,
  );
  assert.deepEqual(
    durableReviewCausalIdentityFromBody(markedReviewCommentForTest(subject, body), subject)
      ?.handback,
    { kind: "ready_for_maintainer_look", reviewedAt: "2026-11-01T00:00:00.000Z" },
  );
  const unchanged = renderReviewCommentFromReport(markdown, "none", {
    previousReviewIdentity: {
      headSha: "c".repeat(40),
      reviewedAt: "2026-11-01T00:00:00.000Z",
      state: "ready",
      assignedToMaintainer: true,
    },
    prStatusKind: "waiting_on_author",
  });
  assert.doesNotMatch(unchanged, / handback=/);
});

test("oversized paired publication retains attributed findings below 60 KiB and full stored originals", () => {
  const reviews = ([1, 2] as const).map((reviewer) =>
    review(
      reviewer,
      decision({
        nextStep: { kind: "required", text: `Verify reviewer ${reviewer} evidence.` },
        summary: `Original reviewer ${reviewer}: ` + "🦞".repeat(18_000),
        reviewFindings: [
          reviewFinding({
            title: `Distinct reviewer ${reviewer} defect`,
            body: "Actionable finding.",
          }),
        ],
      }),
    ),
  );
  const aggregate = reduceIndependentReviews(reviews, snapshot, neutral());
  const markdown = report(aggregate);
  const original = JSON.stringify(readReviewRecord(markdown)!.decision);
  for (const destination of ["publication", "local-history"] as const) {
    const comment = renderReviewCommentFromReport(markdown, "none", { destination });
    assert.ok(Buffer.byteLength(markedReviewCommentForTest(42, comment), "utf8") < 60 * 1024);
    assert.match(comment, /## Reviewer 1/);
    assert.match(comment, /## Reviewer 2/);
    for (const review of reviews)
      assert.ok(
        comment.includes(
          `Requested model: ${review.requestedModel}. Executed model: unverified. Status: ${review.status}.`,
        ),
      );
    assert.match(comment, /Verify reviewer 1 evidence/);
    assert.match(comment, /Verify reviewer 2 evidence/);
    assert.match(comment, /Distinct reviewer 1 defect/);
    assert.match(comment, /Distinct reviewer 2 defect/);
    assert.match(comment, /full original retained in the stored review record/);
    assert.doesNotMatch(comment, /\uFFFD/);
    const previousBody =
      destination === "publication" ? markedReviewCommentForTest(42, comment) : comment;
    const cycle = reviewHistoryCycleFromCommentBody(previousBody);
    assert.ok(cycle?.findings.some((title) => title.includes("Distinct reviewer 1 defect")));
    assert.ok(cycle?.findings.some((title) => title.includes("Distinct reviewer 2 defect")));
    const next = renderReviewCommentFromReport(
      replaceFrontMatterValue(markdown, "reviewed_at", "2026-12-30T12:00:00.000Z"),
      "none",
      { destination, previousReviewCommentBody: previousBody },
    );
    assert.equal(parseReviewHistory(next).totalCompletedCycles, 1);
    assert.ok(Buffer.byteLength(markedReviewCommentForTest(42, next), "utf8") < 60 * 1024);
  }
  assert.equal(JSON.stringify(readReviewRecord(markdown)!.decision), original);
  assert.deepEqual(readReviewRecord(markdown)!.decision.independentReviews, reviews);
});

test("either reviewer can require authority proof on the aggregate", () => {
  const second = review(2);
  second.decision.realBehaviorProof.summary = "Authority-chain proof required: verify delivery.";
  const result = reduceIndependentReviews([review(1), second], snapshot, neutral());
  assert.match(result.realBehaviorProof.summary, /^Authority-chain proof required:/);
});
