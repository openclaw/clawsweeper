import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { requiredDocsSources } from "../dist/issue-docs-close-evidence.js";

import { parseDecision, validateCloseDecision } from "../dist/clawsweeper.js";
import { validateReportClose } from "../dist/clawsweeper-apply-close-decision.js";
import { writePreparedReviewReport } from "../dist/clawsweeper-review-item.js";
import { reviewActionForDecision } from "../dist/clawsweeper-review-action.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { reportFileName } from "../dist/clawsweeper-repository-paths.js";
import { frontMatterValue } from "../dist/report-front-matter.js";
import { executeApplyClose } from "../dist/clawsweeper-apply-close-execution.js";
import { replaceFrontMatterValue, reportWithoutReviewRecord } from "../dist/report-front-matter.js";
import type { Decision } from "../src/clawsweeper-types.ts";
import { closeDecision, git, implementedCloseReport, withReviewRecord } from "./helpers.ts";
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
  const unknownOwnership = withReviewRecord(report, {
    evidence: [{ ...closeDecision().evidence[0], repo: null }],
  });
  assert.deepEqual(validate(unknownOwnership).result, { ok: true });
  const canonical = {
    ...closeDecision().evidence[0],
    repo: null,
    file: "https://github.com/openclaw/openclaw/blob/abcdef1234567890/src/example.ts",
    sha: "https://github.com/openclaw/openclaw/commit/abcdef1234567890",
  };
  assert.deepEqual(validate(withReviewRecord(report, { evidence: [canonical] })).result, {
    ok: true,
  });
  for (const missing of [{ file: null }, { sha: null }]) {
    const missingSource = withReviewRecord(report, {
      evidence: [{ ...canonical, ...missing }],
    });
    assert.equal(validate(missingSource).result.ok, false);
  }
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

test("saved reviews preserve raw source eligibility and complete docs exemptions", (t) => {
  const output = mkdtempSync(join(tmpdir(), "source-record-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pages = [
    "https://docs.openclaw.ai/concepts/memory-provenance",
    "https://docs.openclaw.ai/reference/AGENTS.default",
  ];
  const body =
    "## Evidence\n**http://DOCS.openclaw.ai/concepts/memory-provenance#x** https://docs.openclaw.ai/llms.txt |https://docs.openclaw.ai/reference/AGENTS.default|";
  for (const [prefix, citation, hasSha] of [
    ["", "relative", true],
    ["diagnostic message\n".repeat(1100), "relative", true],
    ["", "canonical", false],
    ["", "unavailable", false],
    ["", "unavailable", true],
    ["", "required-docs", true],
  ] as const) {
    const requiredDocs = citation === "required-docs";
    const requiredPage = "https://docs.openclaw.ai/pr-review-comments";
    const sourceFile = requiredDocs
      ? "docs/pr-review-comments.md"
      : "src/clawsweeper-close-decision.ts";
    const { target, context } = hydratePrimaryBody(
      prefix + (requiredDocs ? requiredPage : body),
      "issue",
    );
    assert.deepEqual(context.linkedDocsPages, requiredDocs ? [requiredPage] : pages);
    const sourceUrl = `https://github.com/${target.repo}/blob/${sourceSha}/${sourceFile}`;
    const evidence = {
      ...closeDecision().evidence[0],
      ...(requiredDocs ? { line: 0 } : {}),
      file:
        citation === "relative" || requiredDocs
          ? sourceFile
          : citation === "canonical"
            ? sourceUrl
            : `https://github.com/${target.repo}/blob/${sourceSha}/src/missing.ts`,
      sha: hasSha ? sourceSha : null,
    };
    const { action, reportPath, reportMarkdown } = writePreparedReviewReport(
      {
        item: target,
        context,
        decision: parseDecision(
          closeDecision({
            incidentalDocsPages: requiredDocs ? [] : pages,
            fixedSha: sourceSha,
            evidence: [evidence],
          }),
          target,
        ),
        git: { ...git, mainSha: sourceSha },
        artifactDir: output,
        targetDir: ".",
        runtime: { model: "test", reasoningEffort: "none" },
        snapshotHash: "sample",
        contentDigest: "sample",
        reviewPolicy: "sample",
        structuralRecord: null,
        localRange: false,
        itemLocalReviewHistoryPath: null,
        previousLocalReviewCommentBody: "",
        metadataBytes: 0,
        writeOutputReport(_item, path, markdown) {
          writeFileSync(path, markdown);
        },
        writeOutputMetadata() {},
      },
      {
        reviewActionForDecision,
        markdownFor,
        reportFileName,
        renderReviewCommentFromReport,
      },
    );
    const saved = readFileSync(reportPath, "utf8");
    assert.equal(saved, reportMarkdown);
    const record = JSON.parse(frontMatterValue(saved, "review_record")!).decision;
    assert.deepEqual(
      record.evidence[0],
      citation === "unavailable" ? { ...evidence, repo: null, file: "src/missing.ts" } : evidence,
    );
    assert.equal(
      action.actionTaken,
      !hasSha ? "skipped_invalid_decision" : prefix ? "kept_open" : "proposed_close",
    );
    assert.equal(
      validateReportClose({ validateCloseDecision }, target, saved, "implemented_on_main", {
        requireCloseComment: false,
      }).ok,
      hasSha && !prefix,
    );
    const links = new MarkdownIt()
      .parse(renderReviewCommentFromReport(saved, "implemented_on_main"), {})
      .flatMap((token) => token.children ?? [])
      .filter((token) => token.type === "link_open")
      .map((token) => token.attrGet("href"));
    assert.equal(links.includes(`${sourceUrl}#L12`), citation !== "unavailable" && !requiredDocs);
    assert.equal(
      links.some((link) => link?.includes("/src/missing.ts")),
      false,
    );
    assert.ok(
      !Object.hasOwn(
        JSON.parse(frontMatterValue(reportMarkdown, "review_record")!).decision,
        "incidentalDocsPages",
      ),
    );
    const sources = JSON.parse(frontMatterValue(saved, "required_docs_sources")!);
    assert.deepEqual(Object.keys(sources), requiredDocs ? [requiredPage] : prefix ? pages : []);
    if (requiredDocs) {
      assert.equal(sources[requiredPage], sourceFile);
      assert.equal(
        links.some((link) => link === requiredPage),
        false,
      );
    }
  }
});

test("main-only closes need current evidence for the reported procedure, not background links", () => {
  const page = "https://docs.openclaw.ai/concepts/memory-provenance";
  const background = "https://docs.openclaw.ai/install";
  const sha = "b".repeat(40);
  const item = { ...issue, repo: "openclaw/openclaw" };
  const raw = implementedCloseReport({
    repository: item.repo,
    main_sha: sha,
    required_docs_sources: JSON.stringify({ [page]: "docs/concepts/memory-provenance.md" }),
  });
  const citation = { repo: item.repo, file: "docs/concepts/memory-provenance.md", sha };
  const check = (changes = {}) =>
    validateReportClose(
      { validateCloseDecision },
      item,
      withReviewRecord(raw, {
        fixedRelease: null,
        incidentalDocsPages: [background],
        evidence: [{ ...closeDecision().evidence[0], ...citation, ...changes }],
      }),
      "implemented_on_main",
      { requireCloseComment: false },
    );
  for (const digest of [sha, sha.toUpperCase(), sha.slice(0, 20) + sha.slice(20).toUpperCase()]) {
    assert.deepEqual(check({ sha: digest }), { ok: true });
  }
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
      /^required_docs_sources: .*\n/m,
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

test("only a tracked regular docs file at the pinned commit satisfies a page citation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "docs-tree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "commit.gpgSign", "false");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "guide.md"), "Follow these steps.");
  git("add", "docs/guide.md");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "guide");
  const sha = git("rev-parse", "HEAD"),
    treeSha = git("rev-parse", "HEAD^{tree}"),
    blobSha = git("rev-parse", "HEAD:docs/guide.md"),
    page = "https://docs.openclaw.ai/guide",
    repo = "openclaw/openclaw";
  const context = { issue: { body: page }, linkedDocsPages: [page], comments: [], timeline: [] };
  for (const file of ["docs/guide.md", "docs/guide.mdx"]) {
    const decision = parseDecision(
      closeDecision({
        evidence: [{ ...closeDecision().evidence[0], repo, sha: sha.toUpperCase(), file }],
      }),
    );
    assert.deepEqual(requiredDocsSources(context, decision, repo, sha, root), {
      [page]: file.endsWith(".md") ? file : null,
    });
  }
  for (const mode of ["100755", "120000"]) {
    git("update-index", "--cacheinfo", `${mode},${blobSha},docs/guide.md`);
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", mode);
    const commit = git("rev-parse", "HEAD");
    const decision = parseDecision(
      closeDecision({
        evidence: [{ ...closeDecision().evidence[0], repo, sha: commit, file: "docs/guide.md" }],
      }),
    );
    assert.deepEqual(requiredDocsSources(context, decision, repo, commit, root), {
      [page]: mode === "100755" ? "docs/guide.md" : null,
    });
  }
  const decision = parseDecision(
    closeDecision({
      evidence: [{ ...closeDecision().evidence[0], repo, sha: treeSha, file: "docs/guide.md" }],
    }),
  );
  assert.deepEqual(requiredDocsSources(context, decision, repo, treeSha, root), { [page]: null });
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
