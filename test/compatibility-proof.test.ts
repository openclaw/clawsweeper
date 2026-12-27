import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import assert from "node:assert/strict";
import test from "node:test";
import { parseDecision, reviewAutomationMarkersFromReport } from "../dist/clawsweeper.js";
import { prStatusLabelKindFromReport } from "../dist/clawsweeper-label-policy.js";
import {
  compatibilityField,
  compatibilityReport as legacyCompatibilityReport,
  generatedCompatibilityReport,
  neutralCompatibility,
} from "./compatibility-proof-fixture.ts";
import { closeDecision, reviewFinding, withReviewRecord } from "./helpers.ts";
import {
  buildDecisionPacketFromReport,
  emptyMaintainerDecision,
} from "../dist/decision-packets.js";

function compatibilityReport(
  options: Parameters<typeof legacyCompatibilityReport>[0] = {},
  decision: Record<string, unknown> = {},
): string {
  const metadata = options.metadata ?? {};
  return withReviewRecord(legacyCompatibilityReport(options), {
    decision: "keep_open",
    closeReason: "none",
    summary: "Synthetic stored-data compatibility assessment.",
    overallCorrectness: "patch is correct",
    nextStep: { kind: "none", text: "" },
    realBehaviorProof: {
      status: metadata.real_behavior_proof_status ?? "sufficient",
      evidenceKind: "terminal",
      needsContributorAction: metadata.real_behavior_proof_needs_contributor_action === "true",
      summary: options.summary ?? "Existing database upgrade compatibility was verified.",
      dataModelCompatibility: options.compatibility ?? "not_applicable",
    },
    ...decision,
  });
}
test("accepted persistent-state design needs no landing sign-off but still needs compatibility proof", () => {
  // Faithful review facts from https://github.com/openclaw/openclaw/pull/166060.
  for (const compatibility of ["sufficient", "insufficient"] as const) {
    const report = generatedCompatibilityReport(compatibility, {
      changeSummary: "Persist pending-slot reservations for parallel worktree creation.",
      workReason: "The final merge is left to the maintainer.",
      bestSolution: "Use the recorded maintainer-approved coordination design.",
      maintainerDecision: emptyMaintainerDecision(),
      nextStep: { kind: "none", text: "" },
      reviewFindings: [],
    });
    const comment = renderReviewCommentFromReport(report, "none");
    assert.equal(buildDecisionPacketFromReport(report), null);
    assert.doesNotMatch(
      comment,
      /## Decision needed|Resolve maintainer decision|Complete next step/,
    );
    assert.doesNotMatch(comment, /## Findings\n\nNone\./);
    assertHold(report, compatibility === "insufficient");
    assert.equal(comment.includes("`proof: sufficient`"), compatibility === "sufficient");
    if (compatibility === "sufficient") {
      assert.match(comment, /## Before merge\s+None\./);
    }
  }
});

test("sufficient compatibility preserves an undecided plugin API direction", () => {
  const report = generatedCompatibilityReport("sufficient", {
    maintainerDecision: {
      required: true,
      kind: "product_direction",
      question: "Should plugins retain the old API or adopt the replacement contract?",
      rationale: "Both contracts are viable and no maintainer has selected a direction.",
      options: [
        {
          title: "Retain the API",
          body: "Preserve existing plugin compatibility.",
          recommended: true,
        },
        {
          title: "Replace the API",
          body: "Adopt the documented intentional break.",
          recommended: false,
        },
      ],
      likelyOwner: { person: "unknown" },
    },
  });
  assert.equal(buildDecisionPacketFromReport(report)?.options.length, 2);
  assert.deepEqual(buildDecisionPacketFromReport(report)?.likelyOwner, {
    person: "unknown",
    reason: "Suggested for follow-up; no historical authorship or introduction is verified.",
    confidence: "low",
  });
  const comment = renderReviewCommentFromReport(report, "none");
  assert.match(comment, /## Decision needed/);
  assert.match(comment, /⏳ \*\*Ready, awaiting maintainer decision\*\*/);
  assert.doesNotMatch(comment, /Resolve maintainer decision/);
  assert.doesNotMatch(reviewAutomationMarkersFromReport(report), /clawsweeper-verdict:pass/);
});

test("the contributor can submit runtime and stored-data evidence together without clearing either gate", () => {
  const summary = "Attach the redacted stable-to-candidate Linux capture.";
  const report = compatibilityReport({
    summary,
    compatibility: "insufficient",
    metadata: {
      real_behavior_proof_status: "sufficient",
      real_behavior_proof_needs_contributor_action: "true",
    },
  });
  const comment = renderReviewCommentFromReport(report, "none", {
    previousLabels: ["proof: sufficient"],
  });
  assert.match(comment, /- remove `proof: sufficient`:/);
  assert.doesNotMatch(comment, /- `proof: sufficient`:/);
  assert.match(comment, /Blocked before merge - 1 item remains/);
  const [checkbox] = comment.match(/^- \[ \] .+$/gm) ?? [];
  assert.ok(checkbox?.includes(summary) && checkbox.includes("existing data"));
  assert.equal(
    prStatusLabelKindFromReport(report, { comments: [], timeline: [] }, []),
    "needs_proof",
  );
});

const upgradeAction = "Add data-model compatibility proof";
const upgradeDetail =
  "The review found that existing stored data may not work after upgrade. Show that existing data still loads and works with this change.";
const upgradeBeforeMerge = "Add data-model compatibility proof before merge";
const separateRepair =
  "Add data-model compatibility proof before merge and fix concurrent save retries.";
for (const { name, nextSteps, decision } of [
  { name: "no step", nextSteps: [] },
  { name: "the compatibility title", nextSteps: [upgradeAction] },
  { name: "the compatibility title with a merge deadline", nextSteps: [upgradeBeforeMerge] },
  { name: "the compatibility detail", nextSteps: [upgradeDetail] },
  {
    name: "the full compatibility checkbox as a queued correction",
    nextSteps: [`${upgradeAction}: ${upgradeDetail}`],
    decision: {
      overallCorrectness: "patch is incorrect",
      workCandidate: "queue_fix_pr",
      workReason: "Supply the missing upgrade run.",
    },
  },
  { name: "the deadline and a separate repair", nextSteps: [upgradeBeforeMerge, separateRepair] },
]) {
  test(`a low patch grade with ${name} routes upgrade proof once to the author`, () => {
    const report = generatedCompatibilityReport("insufficient", {
      ...decision,
      prRating: {
        proofTier: "C",
        patchTier: "D",
        overallTier: "D",
        summary: "Existing data still needs an upgrade run.",
        nextSteps,
      },
    });
    const comment = renderReviewCommentFromReport(report, "none");
    assert.match(comment, /- \[ \] \*\*Add data-model compatibility proof\*\*/);
    if (nextSteps.includes(separateRepair)) {
      assert.match(comment, /Blocked before merge - 2 items remain/);
      assert.ok(comment.includes(`- [ ] **Improve patch quality** - ${separateRepair}`));
    } else {
      assert.match(comment, /Blocked before merge - 1 item remains/);
    }
    assert.equal(
      prStatusLabelKindFromReport(report, { comments: [], timeline: [] }, []),
      "waiting_on_author",
    );
  });
}

function assertHold(report: string, held: boolean) {
  const comment = renderReviewCommentFromReport(report, "none");
  assert.equal(comment.includes("Add data-model compatibility proof"), held);
  assert.equal(
    reviewAutomationMarkersFromReport(report).includes("clawsweeper-verdict:pass"),
    !held,
  );
}

for (const compatibility of [undefined, "sufficient", "not_applicable"]) {
  test(`only the model's insufficient assessment holds merge: ${compatibility}`, () => {
    assertHold(compatibilityReport({ compatibility }), false);
  });
}

test("historical invalid compatibility reports require a fresh typed review", () => {
  const report = legacyCompatibilityReport({ compatibility: "invalid" });
  assert.throws(() => renderReviewCommentFromReport(report, "none"), /missing record/);
  assert.throws(() => reviewAutomationMarkersFromReport(report), /missing record/);
});

for (const metadata of [
  { labels: '["clawsweeper:automerge","proof: override"]' },
  { author_association: "MEMBER" },
  { author_association: "NONE", author: "synthetic[bot]" },
  {
    real_behavior_proof_status: "not_applicable",
    real_behavior_proof_needs_contributor_action: "false",
  },
]) {
  test(`general proof exemption cannot waive compatibility: ${JSON.stringify(metadata)}`, () => {
    const exempt = {
      real_behavior_proof_status: "missing",
      real_behavior_proof_needs_contributor_action: "true",
      ...metadata,
    };
    assertHold(compatibilityReport({ compatibility: "insufficient", metadata: exempt }), true);
    assertHold(
      compatibilityReport({
        compatibility: "sufficient",
        summary: neutralCompatibility,
        metadata: exempt,
      }),
      false,
    );
  });
}

test("sufficient compatibility cannot clear unrelated findings", () => {
  const report = compatibilityReport(
    { compatibility: "sufficient" },
    {
      reviewFindings: [
        reviewFinding({
          title: "Separate defect",
          body: "A distinct actionable defect remains.",
          priority: 2,
          file: "src/runtime.ts",
          lineStart: 1,
          lineEnd: 1,
        }),
      ],
    },
  );
  assert.doesNotMatch(
    renderReviewCommentFromReport(report, "none"),
    /Add data-model compatibility proof/,
  );
  assert.doesNotMatch(reviewAutomationMarkersFromReport(report), /clawsweeper-verdict:pass/);
});

test("sufficient compatibility cannot clear required general proof", () => {
  const report = compatibilityReport({
    compatibility: "sufficient",
    metadata: {
      real_behavior_proof_status: "missing",
      real_behavior_proof_needs_contributor_action: "true",
    },
  });
  assert.doesNotMatch(
    renderReviewCommentFromReport(report, "none"),
    /Add data-model compatibility proof/,
  );
  assert.doesNotMatch(reviewAutomationMarkersFromReport(report), /clawsweeper-verdict:pass/);
});

test("decision parser and canonical report writer preserve the dedicated assessment", () => {
  for (const compatibility of ["sufficient", "insufficient", "not_applicable"] as const) {
    const report = generatedCompatibilityReport(compatibility);
    assert.match(report, new RegExp(`^${compatibilityField}: ${compatibility}$`, "m"));
    assertHold(report, compatibility === "insufficient");
  }
  assert.throws(
    () =>
      parseDecision(
        closeDecision({
          realBehaviorProof: {
            status: "sufficient",
            summary: "Synthetic proof.",
            evidenceKind: "terminal",
            needsContributorAction: false,
            dataModelCompatibility: "unknown",
          },
        }),
      ),
    /dataModelCompatibility/,
  );
});
