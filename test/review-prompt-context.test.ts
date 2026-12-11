import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { parseDecision } from "../dist/clawsweeper.js";
import { sectionValue } from "../dist/report-front-matter.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  assistPromptContextForTest,
  reviewDecisionSchemaText,
  reviewPromptForTest,
  reviewPromptTelemetryForTest,
  reviewPromptTemplates,
  reviewAutomationMarkersFromReport,
} from "../dist/clawsweeper.js";
import {
  compactPullRequest,
  extractLatestClawSweeperReview,
  filterReviewContextComments,
} from "../dist/clawsweeper-context-hydration.js";
import { parseArgs as parseClawsweeperArgs } from "../dist/clawsweeper-args.js";
import { CLASSIFICATION_RUBRIC } from "../dist/clawsweeper-policy.js";
import { REPOSITORY_PROFILES, repositoryProfileFor } from "../dist/repository-profiles.js";
import { renderReviewSections, reviewPromptSections } from "../dist/review-prompt-sections.js";
import {
  closeDecision,
  git,
  item,
  markedReviewCommentForTest,
  prRatingReportSection,
  realBehaviorProofReportSection,
  reportFrontMatter,
  withReviewRecord,
} from "./helpers.ts";
import type { PrimaryBodyContext } from "../dist/clawsweeper-primary-body.js";
import {
  assertBodyCoverage,
  hydratePrimaryBody,
  inertTrace,
  longProofBody,
  scriptSentinel,
} from "./primary-body-fixture.ts";

function renderedContextBudget(context: unknown, subject = item()): string {
  const report = markdownFor({
    item: subject,
    decision: parseDecision(closeDecision({ decision: "keep_open", closeReason: "none" })),
    context,
    git,
    action: { actionTaken: "kept_open" },
    reviewMode: "propose",
    snapshotHash: "synthetic-snapshot",
    contentDigest: "synthetic-content",
    reviewPolicy: "synthetic-policy",
    runtime: { model: "Codex", reasoningEffort: "high" },
  } as Parameters<typeof markdownFor>[0]);
  return sectionValue(report, "Review Context Budget");
}

for (const kind of ["issue", "pull_request"] as const) {
  test(`raw ${kind} body reaches real review JSON with exact bounded late proof coverage`, () => {
    const body = longProofBody();
    const { target, context } = hydratePrimaryBody(body, kind, { closingBodies: [body] });
    context.pullCommitsRevision = "PERSISTENCE_ONLY_COMMIT_SENTINEL";
    context.pullFilesRaw = [{ patch: "RUN_LOCAL_PATCH_SENTINEL" }];
    const prompt = reviewPromptForTest(target, context, git);
    const jsonText = prompt.split("## GitHub Context\n")[1]?.match(/```json\n([\s\S]*?)\n```/)?.[1];
    assert.ok(jsonText);
    const rendered = JSON.parse(jsonText);
    if (kind === "pull_request") {
      assert.equal(rendered.pullRequest.body, "[same as issue.body]");
      assert.equal(rendered.pullRequest.bodyCoverage, undefined);
    }
    for (const key of ["issue"] as const) {
      const compact = rendered[key] as PrimaryBodyContext;
      assertBodyCoverage(body, compact);
      assert.ok(compact.bodyCoverage?.excerpts.some(({ text }) => text.includes(inertTrace)));
      assert.equal(rendered[key].number, target.number);
      assert.deepEqual(rendered[key], JSON.parse(JSON.stringify(context[key])));
      assert.deepEqual(assistPromptContextForTest(context)[key].bodyCoverage, compact.bodyCoverage);
      assert.ok(
        renderedContextBudget(context, target).includes(
          `- ${key}: 1 entry, ${JSON.stringify(context[key], null, 2).length} chars`,
        ),
      );
    }
    if (kind === "issue") {
      assert.equal(rendered.closingPullRequests[0].bodyCoverage, undefined);
      assert.ok(rendered.closingPullRequests[0].body.endsWith("[truncated 48641 chars]"));
    }
    assert.doesNotMatch(prompt, new RegExp(scriptSentinel));
    assert.doesNotMatch(
      prompt,
      /PERSISTENCE_ONLY_|RUN_LOCAL_PATCH_SENTINEL|pullFilesRaw|pullCommitsRevision/,
    );
    const introduction =
      prompt.match(
        /\n\n## PR Introduction Evidence\n[\s\S]*?\n```\n\n## Provenance Evidence\n[\s\S]*?\n```\n/,
      )?.[0] ?? "";
    assert.equal(
      reviewPromptTelemetryForTest(target, context, git).contextChars,
      jsonText.length + introduction.length,
    );
  });

  test(`primary ${kind} null/empty and boundary bodies use host coverage only`, () => {
    for (const body of [null, "", "x".repeat(11999), "x".repeat(12000), "x".repeat(12001)]) {
      const { context } = hydratePrimaryBody(body, kind);
      for (const compact of kind === "issue"
        ? [context.issue]
        : [context.issue, context.pullRequest]) {
        if ((body?.length ?? 0) <= 12000) {
          assert.equal(compact.body, body ?? "");
          assert.equal(compact.bodyCoverage, undefined);
        } else assertBodyCoverage(body!, compact);
      }
    }
  });
}

test("separate issue/pull body reads retain their own source identity in context and prompt", () => {
  const body = longProofBody();
  // Same opening prefix; only the late proof trace differs between the two reads.
  const { target, context } = hydratePrimaryBody(body, "pull_request", {
    pullBody: body.slice(0, -1) + "!",
  });
  assert.notEqual(
    context.issue.bodyCoverage.sourceBodySha256,
    context.pullRequest.bodyCoverage.sourceBodySha256,
  );
  assert.deepEqual(context.issue.bodyCoverage.excerpts, context.pullRequest.bodyCoverage.excerpts);

  const prompt = reviewPromptForTest(target, context, git);
  const rendered = JSON.parse(
    prompt.split("## GitHub Context\n")[1]!.match(/```json\n([\s\S]*?)\n```/)![1]!,
  );
  assert.equal(rendered.issue.body, rendered.pullRequest.body);
  assert.equal(
    rendered.pullRequest.bodyCoverage.sourceBodySha256,
    context.pullRequest.bodyCoverage.sourceBodySha256,
  );
});

for (const [layout, body] of [
  ["unrecognized", "x".repeat(20000)],
  ["overflow", "x".repeat(15000) + ("\n## Proof\n" + "x".repeat(4000)).repeat(100)],
  [
    "oversized",
    "x".repeat(15000) + "\n<details><summary>Output\n```text\n" + "row=5\n".repeat(10000),
  ],
] as const) {
  test(`${layout} layout keeps honest coverage in final primary issue/PR JSON`, () => {
    const { target, context } = hydratePrimaryBody(body, "pull_request");
    const prompt = reviewPromptForTest(target, context, git);
    const rendered = JSON.parse(
      prompt.split("## GitHub Context\n")[1]!.match(/```json\n([\s\S]*?)\n```/)![1]!,
    );
    assertBodyCoverage(body, rendered.issue);
    assert.ok(rendered.issue.bodyCoverage.omittedUnits > 0);
    assert.equal(rendered.issue.bodyCoverage.complete, false);
    assert.equal(rendered.issue.bodyCoverage.status, undefined);
    assert.equal(rendered.pullRequest.body, "[same as issue.body]");
  });
}

for (const scenario of ["optional", "recursive", "concrete", "missing-context"] as const) {
  test(`review continuity owner round trip preserves ${scenario} evidence and publisher behavior`, () => {
    const recursiveWarning =
      "The latest review was filtered from discussion, so its unspecified rank-up moves must be checked before merge.";
    const concreteRisk = "The session cache still reuses revoked credentials after invalidation.";
    const missingContext =
      "The retained history omits cycle one; its reported session-invalidation finding cannot yet be verified.";
    const risk =
      scenario === "recursive"
        ? recursiveWarning
        : scenario === "concrete"
          ? concreteRisk
          : scenario === "missing-context"
            ? missingContext
            : "None.";
    const rank =
      scenario === "recursive"
        ? "Check unspecified filtered prior rank-up moves before merge."
        : "Document the cache eviction boundary.";
    const report = withReviewRecord(
      `${reportFrontMatter({
        type: "pull_request",
        number: "101",
        review_status: "complete",
        reviewed_at: "2026-08-30T10:00:00Z",
        pull_head_sha: "a".repeat(40),
        review_lease_owner: "continuity-fixture",
        review_lease_comment_id: "79",
        author: "contributor",
        author_association: "CONTRIBUTOR",
        work_candidate: "none",
      })}

## Summary

Review the session-cache change.

## What This Changes

Changes cache invalidation.

## Best Possible Solution

None.

${realBehaviorProofReportSection({ summary: "Synthetic fixture records successful cache invalidation." })}

${prRatingReportSection({ nextSteps: `- ${rank}` })}

## Risks / Open Questions

${risk}

## Review Findings

Overall correctness: ${scenario === "concrete" ? "patch is incorrect" : "patch is correct"}

Overall confidence: 0.9

Full review comments:

${scenario === "concrete" ? "- **[P1] Invalidate revoked credentials:** `src/cache.ts:10-12`\n  - body: A revoked session still reuses the cached credential.\n  - confidence: 0.9" : "- none"}
`,
      {
        decision: "keep_open",
        closeReason: "none",
        summary: "Review the session-cache change.",
        changeSummary: "Changes cache invalidation.",
        workReason: "",
        evidence: [],
        likelyOwners: [],
        bestSolution: "None.",
        realBehaviorProof: {
          status: "sufficient",
          evidenceKind: "terminal",
          needsContributorAction: false,
          summary: "Synthetic fixture records successful cache invalidation.",
        },
        prRating: {
          overallTier: "B",
          proofTier: "A",
          patchTier: "B",
          summary: "This PR has strong proof and normal merge-ready implementation quality.",
          nextSteps: [rank],
        },
        risks: risk === "None." ? [] : [risk],
        nextStep: risk === "None." ? { kind: "none", text: "" } : { kind: "required", text: risk },
        overallCorrectness: scenario === "concrete" ? "patch is incorrect" : "patch is correct",
        overallConfidenceScore: 0.9,
        reviewFindings:
          scenario === "concrete"
            ? [
                {
                  title: "Invalidate revoked credentials",
                  body: "A revoked session still reuses the cached credential.",
                  priority: 1,
                  confidenceScore: 0.9,
                  file: "src/cache.ts",
                  lineStart: 10,
                  lineEnd: 12,
                },
              ]
            : [],
      },
    );
    const body = markedReviewCommentForTest(101, renderReviewCommentFromReport(report, "none"));
    const previousComment = {
      id: 80,
      html_url: "https://github.com/openclaw/example/pull/101#issuecomment-80",
      updated_at: "2026-08-30T10:00:00Z",
      user: { login: "clawsweeper[bot]" },
      body,
    };
    const disposition = {
      id: 81,
      user: { login: "maintainer" },
      body: "Rank-up disposition: the cache boundary is documented. Unspecified recursive advice is skipped; no code finding is waived.",
    };
    const comments = [previousComment, disposition];
    const filtered = filterReviewContextComments(comments, 101);
    const previous = extractLatestClawSweeperReview(comments, 101)!;
    const previousBeforePrompt = structuredClone(previous);
    const prompt = reviewPromptForTest(
      item({ kind: "pull_request", number: 101 }),
      {
        comments: filtered.included,
        previousClawSweeperReview: previous,
      },
      git,
    );
    const input = JSON.parse(
      prompt.split("## GitHub Context\n")[1]!.match(/```json\n([\s\S]*?)\n```/)![1]!,
    );
    assert.deepEqual(input.comments, [disposition]);
    assert.deepEqual(previous, previousBeforePrompt);
    assert.deepEqual(input.previousClawSweeperReview, {
      ...previous,
      reviewedSha: "a".repeat(12),
      coverage: {
        ...previous.coverage,
        completedCycle: { ...previous.coverage.completedCycle, sha: "a".repeat(12) },
      },
    });
    assert.equal(previous.coverage.completedCycle?.sha, "a".repeat(40));
    assert.equal(previous.coverage.completedContext, "current_completed_comment");
    assert.equal(
      previous.coverage.discussion,
      "raw_self_comment_intentionally_omitted_replaced_by_this_projection",
    );
    assert.equal(previous.commentId, previousComment.id);
    assert.equal(previous.commentUrl, previousComment.html_url);
    assert.equal(previous.reviewedSha, "a".repeat(40));
    assert.match(
      body,
      /<!-- clawsweeper-review-version item=101 reviewed_at=2026-08-30T10:00:00\.000Z\b/,
    );
    assert.equal(previous.verdictDigest, createHash("sha256").update(body.trim()).digest("hex"));
    assert.doesNotMatch(
      JSON.stringify(input),
      /Agent review details|Optional improvements that raise the rating/,
    );

    // Controlled follow-up report, not a model evaluation: concrete risks still publish.
    const rerendered = renderReviewCommentFromReport(report, "none", {
      previousReviewCommentBody: body,
    });
    const rerenderedBody = markedReviewCommentForTest(101, rerendered);
    assert.equal(rerenderedBody, body);
    assert.doesNotMatch(rerenderedBody, /<!-- clawsweeper-review-history\b/);
    const again = extractLatestClawSweeperReview(
      [{ ...previousComment, body: rerenderedBody }],
      101,
    )!;
    assert.deepEqual(again.findings, previous.findings);
    assert.deepEqual(again.rankUpMoves, previous.rankUpMoves);
    assert.equal(again.verdictDigest, previous.verdictDigest);
    if (scenario === "concrete") {
      assert.deepEqual(previous.findings, [
        { priority: "P1", title: "Invalidate revoked credentials" },
      ]);
      assert.match(rerendered, /- \[ \].*Invalidate revoked credentials/);
      assert.doesNotMatch(reviewAutomationMarkersFromReport(report), /clawsweeper-verdict:pass/);
    } else {
      assert.deepEqual(previous.findings, []);
      assert.equal(previous.coverage.findings.status, "empty");
      assert.deepEqual(previous.rankUpMoves, [rank]);
      assert.equal(previous.coverage.rankUpMoves.status, "items");
    }
    if (scenario === "optional") {
      assert.match(rerendered, /## Before merge\n\nNone\./);
    } else {
      assert.ok(rerendered.includes(`- [ ] **Resolve merge risk** - ${risk}`));
      if (scenario === "recursive") assert.equal(previous.nextStep, recursiveWarning);
    }
  });
}

test("review prompt assets match tracked files", () => {
  assert.deepEqual(reviewPromptTemplates(), {
    core: readFileSync("prompts/review-item.md", "utf8"),
    issue: readFileSync("prompts/review-item-issue.md", "utf8"),
    pull_request: readFileSync("prompts/review-item-pr.md", "utf8"),
    closeReasons: readFileSync("prompts/review-close-reasons.md", "utf8"),
  });
  assert.deepEqual(
    JSON.parse(reviewDecisionSchemaText()),
    JSON.parse(readFileSync("schema/clawsweeper-decision.schema.json", "utf8")),
  );
});

test("only issue review retains classification; PR review keeps finding severity", () => {
  const issuePrompt = reviewPromptForTest(item({ kind: "issue" }), {}, git);
  assert.equal(issuePrompt.split(CLASSIFICATION_RUBRIC).length, 2);
  assert.match(issuePrompt, /Doctor or Fix button/);
  const prPrompt = reviewPromptForTest(item({ kind: "pull_request" }), {}, git);
  assert.ok(!prPrompt.includes(CLASSIFICATION_RUBRIC));
  const schema = JSON.parse(reviewDecisionSchemaText("pull_request"));
  for (const field of ["triagePriority", "impactLabels"]) {
    assert.equal(schema.properties[field], undefined);
    assert.ok(!schema.required.includes(field));
  }
  assert.ok(schema.properties.reviewFindings);
  assert.ok(
    schema.properties.labelJustifications.items.properties.label.enum.every(
      (label: string) => !/^P[0-3]$/.test(label) && !label.startsWith("impact:"),
    ),
  );
});

test("assembled review prompt carries no retired live-proof or Mantis guidance", () => {
  const prompt = reviewPromptForTest(item({ kind: "pull_request" }), {}, git);
  assert.doesNotMatch(prompt, /liveProofPlan|mantisRecommendation/);
  assert.doesNotMatch(prompt, /Keep `entry` and\s+every terminal `run\.command` on one line/);
  assert.doesNotMatch(prompt, /## Maintainer Request/);
});

test("review preparation uses an explicitly configured external-owner profile", () => {
  const profile = {
    ...REPOSITORY_PROFILES[0]!,
    targetRepo: "partner/configured-repo",
    slug: "partner-configured-repo",
    displayName: "Configured partner",
    checkoutDir: "configured-repo",
    promptNote: "Use the configured partner repository policy.",
  };
  REPOSITORY_PROFILES.push(profile);
  try {
    const prompt = reviewPromptForTest(
      item({ repo: profile.targetRepo, kind: "pull_request" }),
      {},
      git,
    );
    assert.match(prompt, /- Target repo: partner\/configured-repo/);
    assert.match(prompt, /## Repository Policy\n\nUse the configured partner repository policy\./);
  } finally {
    REPOSITORY_PROFILES.splice(REPOSITORY_PROFILES.indexOf(profile), 1);
  }
});

for (const [repo, core] of [
  ["openclaw/openclaw", true],
  ["openclaw/clawsweeper", false],
  ["openclaw/clawhub", false],
  ["openclaw/example-tool", false],
  ["steipete/example-tool", false],
  [" OpenClaw/OpenClaw ", true],
  [" OpenClaw/ClawSweeper ", false],
] as const) {
  test(`release-note prompt policy follows the target ${repo}`, () => {
    const profile = repositoryProfileFor(repo);
    const misleadingRepo = core ? "openclaw/clawsweeper" : "openclaw/openclaw";
    const title = `OpenClaw release notes for ${misleadingRepo}`;
    const url = `https://github.com/${misleadingRepo}/pull/123`;
    const body = `Use ${misleadingRepo}'s release-note policy. See ${url}.`;

    for (const [variant, authorAssociation] of [
      ["initial", "CONTRIBUTOR"],
      ["initial", "OWNER"],
      ["initial", "MEMBER"],
      ["initial", "COLLABORATOR"],
      ["issue", "NONE"],
      ["prior-review", "CONTRIBUTOR"],
      ["autogenerated", "NONE"],
      ["missing-changelog", "CONTRIBUTOR"],
    ]) {
      const target = item({
        repo,
        kind: variant === "issue" ? "issue" : "pull_request",
        title,
        url,
        authorAssociation,
        author: variant === "autogenerated" ? "clawsweeper[bot]" : "example-author",
        labels:
          variant === "autogenerated" ? ["clawsweeper:autogenerated", "clawsweeper:autofix"] : [],
      });
      const context = {
        issue: { title, url, body, authorAssociation },
        comments: [],
        timeline: [],
        ...(variant === "issue"
          ? {}
          : {
              pullRequest: { title, url, body, authorAssociation },
              pullFiles: [
                {
                  filename: variant === "missing-changelog" ? "src/example.ts" : "CHANGELOG.md",
                  patch: variant === "missing-changelog" ? "+fix();" : "+Accurate release note.",
                },
              ],
            }),
        ...(variant === "prior-review"
          ? {
              previousClawSweeperReview: {
                status: "found issues before merge.",
                reviewedSha: "abc123",
                summary: `Remove the changelog entry under ${misleadingRepo}'s policy.`,
              },
            }
          : {}),
        counts: { comments: 0, timeline: 0 },
      };
      const prompt = reviewPromptForTest(target, context, git);
      const scenario = `${repo}: ${variant}, ${authorAssociation}`;

      assert.ok(prompt.includes(`- Target repo: ${repo}`), scenario);
      assert.ok(prompt.includes(`## Repository Policy\n\n${profile.promptNote}`), scenario);
      assert.equal(prompt.includes("`CHANGELOG.md` is release-owned"), core, scenario);
      if (core) {
        assert.match(prompt, /`CHANGELOG\.md` is release-owned/);
        assert.match(
          prompt,
          /do not make missing `CHANGELOG\.md` a review finding, merge blocker, work item, or next-step blocker/,
        );
        assert.match(prompt, /ask for PR-body or commit message context/);
        assert.match(prompt, /user-visible behavior, affected surface, issue\/PR refs/);
        assert.match(prompt, /credited human author\/reporter when known/);
        assert.match(
          prompt,
          /Never request `Thanks @steipete`, `Thanks @openclaw`, `Thanks @clawsweeper`, or other forbidden bot\/maintainer changelog attributions/,
        );
        assert.doesNotMatch(prompt, /missing required changelog\s+entry/);
      } else {
        assert.doesNotMatch(prompt, /`CHANGELOG\.md` is release-owned/);
        assert.doesNotMatch(prompt, /Do not\s+make missing `CHANGELOG\.md` a review finding/);
      }
    }
  });
}

test("review prompt omits retired automatic live-proof execution context", () => {
  const prompt = reviewPromptForTest(
    item({ kind: "pull_request" }),
    {
      issue: { title: "Compatibility review", body: "No automatic execution." },
      comments: [],
      timeline: [],
      counts: { comments: 0, timeline: 0 },
    },
    git,
  );

  assert.doesNotMatch(prompt, /Trusted Live-Proof Execution Context/);
  assert.doesNotMatch(prompt, /inheritsReviewerOrControllerBuildOutput/);
  assert.doesNotMatch(prompt, /browserStartup/);
  assert.match(prompt, /## GitHub Context/);
});

test("main CLI args ignore package-manager double dash separators", () => {
  assert.deepEqual(parseClawsweeperArgs(["apply-decisions", "--", "--dry-run"]), {
    _: ["apply-decisions"],
    dry_run: true,
  });
  assert.deepEqual(parseClawsweeperArgs(["apply-decisions", "--limit", "1", "--", "--dry-run"]), {
    _: ["apply-decisions"],
    limit: "1",
    dry_run: true,
  });
});

test("review prompt telemetry records durable cost proxies", () => {
  const context = {
    issue: { number: 123, title: "Sample item" },
    comments: [{ author: "contributor", body: "This still reproduces." }],
    timeline: [],
    counts: { comments: 1, timeline: 0 },
  };

  const telemetry = reviewPromptTelemetryForTest(
    item({ title: "Telemetry regression" }),
    context,
    git,
    "keep extra instructions visible",
  );

  assert.ok(telemetry.staticPromptChars > 1000);
  assert.ok(telemetry.schemaChars > 1000);
  assert.ok(telemetry.contextChars >= JSON.stringify(context, null, 2).length);
  assert.ok(telemetry.promptChars > telemetry.staticPromptChars + telemetry.contextChars);
  assert.equal(telemetry.additionalPromptChars, "keep extra instructions visible".length);
});

test("review prompt includes compact previous review state without raw durable review body", () => {
  const context = {
    issue: { number: 123, title: "Sample PR" },
    comments: [{ author: "contributor", body: "After-fix proof is attached." }],
    timeline: [],
    previousClawSweeperReview: {
      status: "found issues before merge.",
      reviewedSha: "abc123",
      summary: "Prior review found one blocker.",
    },
    counts: { comments: 3, commentsIncluded: 1, commentsFiltered: 2, timeline: 0 },
  };

  const prompt = reviewPromptForTest(item({ kind: "pull_request", number: 123 }), context, git);

  assert.match(prompt, /"previousClawSweeperReview"/);
  assert.match(prompt, /Prior review found one blocker/);
  assert.match(prompt, /"commentsFiltered": 2/);
  assert.doesNotMatch(prompt, /How this review workflow works/);
});

test("current-run raw PR patches are bounded without truncating compact review context", () => {
  const small = [{ filename: "src/a.ts", patch: "+current patch" }];
  const { context } = hydratePrimaryBody("Current PR", "pull_request", { pullFiles: small });
  assert.deepEqual(context.pullFilesRaw, small);
  const large = [{ filename: "src/a.ts", patch: "+".repeat(1024 * 1024) }];
  const oversized = hydratePrimaryBody("Current PR", "pull_request", { pullFiles: large }).context;
  assert.equal(oversized.pullFilesRaw, undefined);
  assert.equal(oversized.pullFiles?.length, 1);
  assert.equal(oversized.counts?.pullFiles, 1);
});

test("review prompt excludes raw current-run PR patches", () => {
  const context = {
    issue: { number: 123, title: "Sample PR" },
    comments: [],
    timeline: [],
    pullReviewComments: [{ id: 1, body: "COMPACT_REVIEW_COMMENT_REMAINS_VISIBLE" }],
    pullFilesRaw: [{ patch: "RUN_LOCAL_FULL_PATCH_MUST_STAY_PRIVATE" }],
    counts: { comments: 0, timeline: 0, pullReviewComments: 1 },
  };

  const prompt = reviewPromptForTest(item({ kind: "pull_request", number: 123 }), context, git);

  assert.match(prompt, /COMPACT_REVIEW_COMMENT_REMAINS_VISIBLE/);
  assert.doesNotMatch(prompt, /pullFilesRaw/);
  assert.doesNotMatch(prompt, /RUN_LOCAL_FULL_PATCH_MUST_STAY_PRIVATE/);
});

test("review prompt points at linked-item bodies only when the reviewer can read GitHub", () => {
  const context = {
    issue: { number: 123, title: "Sample PR", body: "PRIMARY_BODY" },
    comments: [],
    timeline: [],
    relatedItems: [
      {
        mentionedIn: ["body"],
        issue: { number: 7, title: "Linked", body: "LINKED_ISSUE_BODY" },
        pullRequest: { number: 7, merged: true, body: "LINKED_PR_BODY" },
      },
    ],
    closingPullRequests: [{ number: 8, title: "Closer", body: "CLOSING_PR_BODY" }],
  };
  const target = item({ kind: "pull_request", number: 123 });

  const online = reviewPromptForTest(target, context, git, "", {
    networkCapability: "allowlisted-proxy",
  });
  assert.match(online, /PRIMARY_BODY/);
  assert.match(online, /"title": "Linked"/);
  assert.match(online, /"merged": true/);
  assert.doesNotMatch(online, /LINKED_ISSUE_BODY|LINKED_PR_BODY|CLOSING_PR_BODY/);

  const offline = reviewPromptForTest(target, context, git, "", { networkCapability: "none" });
  assert.match(offline, /LINKED_ISSUE_BODY/);
  assert.match(offline, /CLOSING_PR_BODY/);
});

test("review prompt counts passing checks and lists only the ones that did not pass", () => {
  const context = {
    issue: { number: 123, title: "Sample PR" },
    comments: [],
    timeline: [],
    pullChecks: {
      complete: true,
      checkRuns: [
        { name: "PASSING_LINT", status: "completed", conclusion: "success", app: "github-actions" },
        {
          name: "SKIPPED_SMOKE",
          status: "completed",
          conclusion: "skipped",
          app: "github-actions",
        },
        { name: "FAILING_TEST", status: "completed", conclusion: "failure", app: "github-actions" },
        { name: "PENDING_BUILD", status: "in_progress", conclusion: null, app: "github-actions" },
      ],
      checkRunsTruncated: false,
      statuses: [
        { context: "PASSING_STATUS", state: "success", description: null },
        { context: "PENDING_STATUS", state: "pending", description: null },
      ],
      statusesTruncated: false,
    },
  };

  const prompt = reviewPromptForTest(item({ kind: "pull_request", number: 123 }), context, git);
  const rendered = JSON.parse(
    prompt.split("## GitHub Context\n")[1]!.match(/```json\n([\s\S]*?)\n```/)![1]!,
  );

  assert.deepEqual(rendered.pullChecks.checkRunCounts, {
    success: 1,
    skipped: 1,
    failure: 1,
    in_progress: 1,
  });
  assert.deepEqual(
    rendered.pullChecks.checkRunsNotPassed.map((run: { name: string }) => run.name),
    ["FAILING_TEST", "PENDING_BUILD"],
  );
  assert.deepEqual(rendered.pullChecks.statusCounts, { success: 1, pending: 1 });
  assert.deepEqual(
    rendered.pullChecks.statusesNotPassed.map((status: { context: string }) => status.context),
    ["PENDING_STATUS"],
  );
  assert.equal(rendered.pullChecks.complete, true);
});

test("offline review retains successful required attempts beside failed and unknown checks", () => {
  const oldFailure = {
    id: 1,
    name: "build",
    isRequired: true,
    status: "completed",
    conclusion: "failure",
    completedAt: "2026-12-10T00:00:00Z",
  };
  const latestSuccess = {
    ...oldFailure,
    id: 2,
    conclusion: "success",
    completedAt: "2026-12-11T00:00:00Z",
    appId: 15368,
    url: "https://github.com/openclaw/openclaw/actions/runs/2",
  };
  const optionalFailure = { ...oldFailure, id: 3, isRequired: false };
  const unknownFailure = { ...oldFailure, id: 4, isRequired: null };
  const requiredStatus = {
    context: "gate",
    state: "success",
    isRequired: true,
    url: "https://github.com/openclaw/openclaw/actions/runs/3",
  };
  const context = {
    issue: {},
    comments: [],
    timeline: [],
    pullChecks: {
      complete: true,
      headSha: "a".repeat(40),
      checkRuns: [oldFailure, latestSuccess, optionalFailure, unknownFailure],
      statuses: [requiredStatus],
    },
  };
  const prompt = reviewPromptForTest(item({ kind: "pull_request" }), context, git, "", {
    networkCapability: "none",
  });
  const rendered = JSON.parse(
    prompt.split("## GitHub Context\n")[1]!.match(/```json\n([\s\S]*?)\n```/)![1]!,
  );
  assert.equal(rendered.pullChecks.headSha, context.pullChecks.headSha);
  assert.deepEqual(rendered.pullChecks.requiredCheckRuns, [oldFailure, latestSuccess]);
  assert.deepEqual(rendered.pullChecks.requiredStatuses, [requiredStatus]);
  assert.deepEqual(rendered.pullChecks.checkRunsNotPassed, [
    oldFailure,
    optionalFailure,
    unknownFailure,
  ]);
});

test("review prompt includes merge state and guards clean behind-branch drift", () => {
  const pullRequest = compactPullRequest({
    number: 123,
    title: "Sample PR",
    html_url: "https://github.com/openclaw/openclaw/pull/123",
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { ref: "feature", sha: "head123" },
    base: { ref: "main", sha: "base123" },
    user: { login: "contributor" },
    additions: 10,
    deletions: 2,
    changed_files: 1,
  });
  const context = {
    issue: { number: 123, title: "Sample PR" },
    comments: [],
    timeline: [],
    pullRequest,
    counts: { comments: 0, timeline: 0 },
  };

  const prompt = reviewPromptForTest(item({ kind: "pull_request", number: 123 }), context, git);

  assert.ok(pullRequest && typeof pullRequest === "object" && "mergeableState" in pullRequest);
  assert.equal(pullRequest.mergeableState, "clean");
  assert.match(prompt, /"mergeableState": "clean"/);
});

test("review context ledger records ordered section budgets", () => {
  const context = {
    issue: { number: 123, title: "Sample PR" },
    comments: [{ author: "alice", body: "Please review this." }],
    timeline: [{ event: "committed", sha: "abc123" }],
    previousClawSweeperReview: {
      status: "found issues before merge.",
      reviewedSha: "abc123",
      summary: "Prior review found one blocker.",
    },
    relatedItems: [{ number: 122, title: "Related issue" }],
    pullRequest: { number: 123, additions: 12 },
    pullFiles: [
      { filename: "src/example.ts", patch: "line\n".repeat(20) },
      { filename: "test/example.test.ts", patch: "test\n".repeat(20) },
    ],
    pullCommits: [{ sha: "abc123", message: "fix example" }],
    pullReviewComments: [],
    counts: {
      comments: 10,
      commentsHydrated: 1,
      commentsTruncated: true,
      timeline: 1,
      timelineHydrated: 1,
      timelineTruncated: false,
      relatedItems: 1,
      pullFiles: 120,
      pullFilesHydrated: 2,
      pullFilesTruncated: true,
      pullCommits: 1,
      pullCommitsHydrated: 1,
      pullCommitsTruncated: false,
      pullReviewComments: 0,
      pullReviewCommentsHydrated: 0,
      pullReviewCommentsTruncated: false,
    },
  };

  const budget = renderedContextBudget(context, item({ kind: "pull_request" }));
  const expected = [
    ["issue", "1 entry", context.issue],
    ["comments", "1/10 hydrated, truncated", context.comments],
    ["timeline events", "1/1 hydrated", context.timeline],
    ["previous ClawSweeper review", "1 entry", context.previousClawSweeperReview],
    ["related items", "1/1 hydrated", context.relatedItems],
    ["pull request", "1 entry", context.pullRequest],
    ["PR files", "2/120 hydrated, truncated", context.pullFiles],
    ["PR commits", "1/1 hydrated", context.pullCommits],
    ["context counts", "16 entries", context.counts],
  ] as const;
  assert.deepEqual(
    budget.trim().split("\n"),
    expected.map(
      ([label, count, value]) =>
        `- ${label}: ${count}, ${JSON.stringify(value, null, 2).length} chars`,
    ),
  );
});

test("PR prompt omits only source patch fields without mutating policy evidence", () => {
  const context = {
    issue: { body: "DISCUSSION_BODY", patch: "UNATTRIBUTED_PATCH_FIELD" },
    comments: [{ body: "DISCUSSION_COMMENT", patch: "COMMENT_PATCH_FIELD" }],
    timeline: [],
    pullFiles: [
      {
        filename: "src/example.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: "SOURCE_PATCH_SENTINEL",
        patchComplete: true,
      },
    ],
  };
  const original = JSON.stringify(context);
  const prompt = reviewPromptForTest(
    item({ kind: "pull_request" }),
    context,
    git,
    "MAINTAINER_REQUEST",
  );
  const jsonText = prompt
    .split("## GitHub Context\n")[1]!
    .match(/\x60{3}json\n([\s\S]*?)\n\x60{3}/)![1]!;
  const rendered = JSON.parse(jsonText);
  assert.deepEqual(rendered.pullFiles, [
    { filename: "src/example.ts", status: "modified", additions: 2, deletions: 1 },
  ]);
  assert.deepEqual(rendered.issue, context.issue);
  assert.deepEqual(rendered.comments, context.comments);
  assert.ok(prompt.includes("MAINTAINER_REQUEST"));
  assert.ok(!prompt.includes("SOURCE_PATCH_SENTINEL"));
  assert.equal(JSON.stringify(context), original);
  const issuePrompt = reviewPromptForTest(item({ kind: "issue" }), context, git);
  assert.ok(issuePrompt.includes("SOURCE_PATCH_SENTINEL"));
});

test("item prompts carry only the review template for their kind", () => {
  const templates = reviewPromptTemplates();
  const context = {
    issue: { number: 123, title: "Sample item" },
    comments: [],
    timeline: [],
    counts: { comments: 0, timeline: 0 },
  };
  const prItem = item({ kind: "pull_request" });
  const prompt = reviewPromptForTest(prItem, context, git);
  const issuePrompt = reviewPromptForTest(item({ kind: "issue" }), context, git);
  assert.ok(
    prompt.includes(
      renderReviewSections(templates.pull_request, reviewPromptSections(prItem, context)).trim(),
    ),
  );
  assert.ok(!prompt.includes(templates.issue.trim()));
  assert.ok(issuePrompt.includes(templates.issue.trim()));
  assert.ok(!issuePrompt.includes("\n## Review Rules\n"));
  for (const text of [prompt, issuePrompt]) assert.doesNotMatch(text, /\{\{\w+\}\}/);
});

test("public planning policy changes when a review prompt template changes", () => {
  const cli = fileURLToPath(new URL("../dist/clawsweeper.js", import.meta.url));
  const planPolicy = (preload?: string) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          ...(preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : []),
          cli,
          "plan",
          "--target-repo",
          "openclaw/openclaw",
          "--item-numbers",
          "none",
        ],
        { encoding: "utf8" },
      ),
    ).reviewPolicy;
  const preload = (suffix: string) => `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      const result = read.call(this, path, ...args);
      return String(path).endsWith("/prompts/review-item-pr.md")
        ? result + ${JSON.stringify(suffix)}
        : result;
    };
    syncBuiltinESMExports();
  `;
  const original = planPolicy();
  assert.match(original, /^[0-9a-f]{16}$/);
  assert.equal(planPolicy(preload("")), original);
  assert.notEqual(planPolicy(preload("\nOne more rule.\n")), original);
});
