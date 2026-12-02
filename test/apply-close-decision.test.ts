import assert from "node:assert/strict";
import test from "node:test";

import { validateCloseDecision } from "../dist/clawsweeper.js";
import { linkedDocsPages as linkedPages } from "../dist/clawsweeper-links.js";
import { repositoryProfileFor } from "../dist/repository-profiles.js";
import { validateReportClose } from "../dist/clawsweeper-apply-close-decision.js";
import { executeApplyClose } from "../dist/clawsweeper-apply-close-execution.js";
import { replaceFrontMatterValue, reportWithoutReviewRecord } from "../dist/report-front-matter.js";
import type { Decision } from "../src/clawsweeper-types.ts";
import { implementedCloseReport, withReviewRecord } from "./helpers.ts";

const issue = { repo: "openclaw/clawsweeper", kind: "issue" as const, labels: [] };

function validate(markdown: string) {
  const validated: Decision[] = [];
  const result = validateReportClose(
    {
      validateCloseDecision: (item, decision, options) => {
        validated.push(decision);
        return validateCloseDecision(item, decision, options);
      },
    },
    issue,
    markdown,
    "implemented_on_main",
    { requireCloseComment: true },
  );
  return { result, decision: validated[0] };
}

test("the apply validates the close from the review record", () => {
  const report = withReviewRecord(implementedCloseReport(), {
    summary: "The record summary.",
    closeComment: "",
  });
  const { result, decision } = validate(report);
  assert.deepEqual(result, { ok: true });
  assert.equal(decision?.summary, "The record summary.");
  assert.deepEqual(
    decision?.evidence.map((entry) => entry.label),
    ["implementation", "git history provenance", "release provenance"],
  );
  assert.equal(
    decision?.closeComment,
    "Closing this because the requested behavior is already on main.",
  );
});

test("the record decides the close when the report text disagrees", () => {
  const report = withReviewRecord(implementedCloseReport(), { fixedSha: null });
  const { result } = validate(report);
  assert.deepEqual(result, {
    ok: false,
    actionTaken: "skipped_invalid_decision",
    reason: "implemented_on_main requires fixedSha",
  });
});

test("a main-only close checks the source of a docs page the issue links", () => {
  const linkedDocsPages = ["https://docs.openclaw.ai/concepts/memory-provenance"];
  const report = replaceFrontMatterValue(
    withReviewRecord(implementedCloseReport(), { fixedRelease: null }),
    "linked_docs_pages",
    JSON.stringify(linkedDocsPages),
  );
  const decision = validate(report).decision!;
  const docs = { ...decision.evidence[0]!, file: "docs/concepts/memory-provenance.md" };
  const item = { ...issue, repo: "openclaw/openclaw" };
  assert.deepEqual(
    validateReportClose({ validateCloseDecision }, item, report, "implemented_on_main", {
      requireCloseComment: true,
    }),
    {
      ok: false,
      actionTaken: "kept_open",
      reason: "main-only fix needs evidence from the source of the docs page the issue links",
    },
  );
  const withDocs = { ...decision, evidence: [...decision.evidence, docs] };
  assert.equal(validateCloseDecision(item, withDocs, { linkedDocsPages }).ok, true);
  const twoPages = [...linkedDocsPages, "https://docs.openclaw.ai/concepts/memory"];
  assert.equal(validateCloseDecision(item, withDocs, { linkedDocsPages: twoPages }).ok, false);
  assert.deepEqual(
    linkedPages(
      "**https://DOCS.openclaw.ai/concepts/memory-provenance#x** https://docs.openclaw.ai/llms.txt (https://docs.openclaw.ai/reference/AGENTS.default)",
      repositoryProfileFor("openclaw/openclaw"),
    ),
    [...linkedDocsPages, "https://docs.openclaw.ai/reference/AGENTS.default"],
  );
  const unchecked = report.replace(/^linked_docs_pages: .*\n/m, "");
  assert.equal(validate(unchecked).result.actionTaken, "skipped_changed_since_review");
});

test("apply execution honors a recorded unresolved-security veto", () => {
  const report = withReviewRecord(implementedCloseReport(), {
    securityReview: { status: "needs_attention", summary: "Moderation required.", concerns: [] },
  });
  const skips: unknown[] = [];
  const flow = executeApplyClose(
    {
      closeReasonEnabled: () => true,
      implementedOnMainPullRequestProvenanceApplyBlock: () => null,
      validateCloseDecision,
    } as never,
    {
      item: issue,
      repo: issue.repo,
      number: 42,
      applyKind: "all",
      closeReason: "implemented_on_main",
      requiredMaintainerDecision: null,
      closeLimitReached: false,
      getMarkdown: () => report,
      isRetryableSkippedClose: false,
      markApplySkipped: (action: string, reason: string) => {
        skips.push({ action, reason });
        return false;
      },
    } as never,
  );
  assert.equal(flow, "next");
  assert.deepEqual(skips, [
    {
      action: "kept_open",
      reason: "security review requires human moderation before automatic close",
    },
  ]);
});

test("a report without a review record blocks the close and asks for a fresh review", () => {
  const { result, decision } = validate(reportWithoutReviewRecord(implementedCloseReport()));
  assert.deepEqual(result, {
    ok: false,
    actionTaken: "skipped_changed_since_review",
    reason: "review_record: missing record; fresh review required",
  });
  assert.equal(decision, undefined);
});

test("a review record that does not read blocks the close and asks for a fresh review", () => {
  const report = withReviewRecord(implementedCloseReport()).replace(
    /^review_record: \{/m,
    "review_record: {broken",
  );
  const { result, decision } = validate(report);
  assert.deepEqual(result, {
    ok: false,
    actionTaken: "skipped_changed_since_review",
    reason: "review_record: the value is not JSON; fresh review required",
  });
  assert.equal(decision, undefined);
});

test("a maintainer proof override label replaces the reviewed proof", () => {
  const report = replaceFrontMatterValue(
    withReviewRecord(implementedCloseReport()),
    "labels",
    JSON.stringify(["proof: override"]),
  );
  assert.equal(validate(report).decision?.realBehaviorProof.status, "override");
});
