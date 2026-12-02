import assert from "node:assert/strict";
import test from "node:test";

import { validateCloseDecision } from "../dist/clawsweeper.js";
import { validateReportClose } from "../dist/clawsweeper-apply-close-decision.js";
import { executeApplyClose } from "../dist/clawsweeper-apply-close-execution.js";
import { replaceFrontMatterValue, reportWithoutReviewRecord } from "../dist/report-front-matter.js";
import type { Decision } from "../src/clawsweeper-types.ts";
import { closeDecision, implementedCloseReport, withReviewRecord } from "./helpers.ts";
import { hydratePrimaryBody } from "./primary-body-fixture.ts";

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

test("issue hydration captures linked docs pages before the diagnostic log is shortened", () => {
  const body =
    "diagnostic message\n".repeat(1100) +
    "\n## Evidence\n**http://DOCS.openclaw.ai/concepts/memory-provenance#x** https://docs.openclaw.ai/llms.txt (https://docs.openclaw.ai/reference/AGENTS.default)";
  const { context } = hydratePrimaryBody(body, "issue");
  assert.ok(!context.issue.body.includes("memory-provenance"));
  assert.deepEqual(context.linkedDocsPages, [
    "https://docs.openclaw.ai/concepts/memory-provenance",
    "https://docs.openclaw.ai/reference/AGENTS.default",
  ]);
});

test("main-only closes need current evidence for the reported procedure, not background links", () => {
  const page = "https://docs.openclaw.ai/concepts/memory-provenance";
  const background = "https://docs.openclaw.ai/install";
  const sha = "b".repeat(40);
  const item = { ...issue, repo: "openclaw/openclaw" };
  const raw = implementedCloseReport({
    repository: item.repo,
    main_sha: sha,
    required_docs_pages: JSON.stringify([page]),
  });
  const citation = { repo: item.repo, file: "docs/concepts/memory-provenance.md", sha };
  const check = (changes = {}, pages = [page]) =>
    validateReportClose(
      { validateCloseDecision },
      item,
      withReviewRecord(replaceFrontMatterValue(raw, "required_docs_pages", JSON.stringify(pages)), {
        fixedRelease: null,
        incidentalDocsPages: [background],
        evidence: [{ ...closeDecision().evidence[0], ...citation, ...changes }],
      }),
      "implemented_on_main",
      { requireCloseComment: false },
    );
  assert.deepEqual(check(), { ok: true });
  assert.equal(check({}, [page, background]).actionTaken, "kept_open");
  for (const change of [
    { repo: null },
    { repo: "other/repo" },
    { sha: "main" },
    { sha: sha.slice(0, 7) },
    { sha: "a".repeat(40) },
    { file: "docs/install.md" },
  ]) {
    assert.equal(check(change).actionTaken, "kept_open");
  }
  for (const repo of [item.repo, "openclaw/clawsweeper", "openclaw/clawhub"]) {
    const legacy = withReviewRecord(implementedCloseReport({ repository: repo })).replace(
      /^required_docs_pages: .*\n/m,
      "",
    );
    const result = validateReportClose(
      { validateCloseDecision },
      { ...item, repo },
      legacy,
      "implemented_on_main",
      { requireCloseComment: false },
    );
    assert.equal(
      result.ok ? "ok" : result.actionTaken,
      repo === item.repo ? "skipped_changed_since_review" : "ok",
    );
  }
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
