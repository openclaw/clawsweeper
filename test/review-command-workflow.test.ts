import { readReviewRecord, updateReviewRecordDecision } from "../dist/review-record.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";
import { runAgentCheckoutInspection, runAgentProcess } from "../dist/agent-runner.js";
import { createReviewActionLedger } from "../dist/clawsweeper-review-ledger.js";
import { readAllSpooledActionEvents } from "../dist/action-ledger.js";
import { closeDecision, reviewFinding, withMockGh, withReviewRecord } from "./helpers.ts";
import { AgentInputScanError, agentInputScanFailureExitCode } from "../dist/agent-input-scan.js";
import { prepareOpenClawCodexSourceForReview } from "../dist/openclaw-codex-source.js";
import {
  reviewStatusForDecision,
  updateReviewStructuralFrontMatter,
} from "../dist/clawsweeper-report-document.js";
import { previousClawSweeperReviewFromComment } from "../dist/clawsweeper-review-comments.js";
import { hydratePullRequestReviewSource } from "../dist/clawsweeper-context-hydration.js";
import { withGitHubRun } from "../dist/clawsweeper-github-runtime.js";
import {
  materializePullRequestReviewTree,
  removePullRequestReviewTree,
  ReviewGitError,
} from "../dist/clawsweeper-review-blobs.js";
import { ReviewSourcePreparationError } from "../dist/review-source-preparation.js";
import { ValidationRecoveryRequiredError } from "../dist/validation-recovery.js";
import { reviewOutputItemBudget } from "../dist/review-output-policy.js";
import { serializeReviewPreflightPayload } from "../dist/review-preflight-contract.js";
import {
  withHostedPreflightSource,
  withLocalPreflightSource,
} from "../dist/review-preflight-display.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";

import { parseArgs } from "../dist/clawsweeper-args.js";
import {
  createReviewCommandWorkflow,
  localExactBootstrapReviewCommentBody,
  readLocalExactReviewHistory,
  withRunnerPreflightProvenance,
} from "../dist/clawsweeper-review-command-workflow.js";
import {
  isSuppliedReviewStartLease,
  reviewLeaseStillMatchesContext,
  suppliedReviewStartLeaseFromArgs,
} from "../dist/clawsweeper-review-lease.js";
import { PUBLIC_CODEX_MODEL } from "../dist/codex-env.js";
import { itemContentDigest } from "../dist/clawsweeper-source-revision.js";
import {
  createReviewStructuralRecord,
  type ReviewStructuralSnapshot,
} from "../dist/review-structural-cache.js";

const POLICY = "scheduled-cache-proof-policy";
const REPO = "openclaw/openclaw";
const ITEM_NUMBER = 1052;
const LEASE_OWNER = "github-run-123-1";
const LEASE_COMMENT_ID = 456;
const PRIOR_ACTIVITY_AT = "2026-08-07T10:00:00Z";
const RESERVED_AT = "2026-08-07T10:05:00Z";
const HELD_LEASE_EXPIRES_AT = "2026-08-07T11:00:00Z";
const REVIEWED_TARGET_SHA = "b".repeat(40);

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const reviewedUri = readFileSync("test/action-ledger-runtime.test.ts", "utf8")
  .match(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`]+/g)
  ?.find(
    (uri) => digest(uri) === "a728de5dbbef23b8aa5ef2d99060835f4f2fb5a0fa2abb9fe249d08aa09bd09e",
  );
assert.ok(reviewedUri);
const fixtureQuote = `Reference [fixture](${reviewedUri}). Changed [fixture](${reviewedUri}?unreviewed).`;

function structuralRecord(
  activityUpdatedAt: string,
  pull: ReviewStructuralSnapshot["pull"] = null,
) {
  const snapshot: ReviewStructuralSnapshot = {
    repo: REPO,
    number: ITEM_NUMBER,
    kind: pull ? "pull_request" : "issue",
    nodeId: "I_scheduled_cache_proof",
    author: "contributor",
    authorAssociation: "CONTRIBUTOR",
    titleDigest: digest("scheduled cache proof"),
    bodyDigest: digest("unchanged body"),
    state: "OPEN",
    locked: false,
    labels: ["bug"],
    labelsTruncated: false,
    activityUpdatedAt,
    comments: [],
    commentsTruncated: false,
    timeline: [],
    timelineTruncated: false,
    relationSensitive: false,
    targetHeadSha: "a".repeat(40),
    latestReleaseTag: "v1.0.0",
    latestReleaseSha: "a".repeat(40),
    pull,
  };
  const record = createReviewStructuralRecord(snapshot, {
    reviewPolicy: POLICY,
    reviewModel: PUBLIC_CODEX_MODEL,
  });
  assert.ok(record);
  return record;
}

test("exact local bootstrap rejects a same-number report from another repository", () => {
  const report = [
    "---",
    `number: ${ITEM_NUMBER}`,
    "repository: openclaw/clawsweeper",
    "review_status: complete",
    "---",
    "Foreign report",
  ].join("\n");
  let renderCalls = 0;
  const render = () => {
    renderCalls += 1;
    return "rendered review history";
  };

  assert.equal(
    localExactBootstrapReviewCommentBody(
      report,
      { repo: "openclaw/clawsweeper", number: ITEM_NUMBER },
      render,
    ),
    "rendered review history",
  );
  assert.equal(
    localExactBootstrapReviewCommentBody(
      report,
      { repo: "openclaw/openclaw", number: ITEM_NUMBER },
      render,
    ),
    "",
  );
  assert.equal(
    localExactBootstrapReviewCommentBody(
      report,
      { repo: "openclaw/clawsweeper", number: ITEM_NUMBER + 1 },
      render,
    ),
    "",
  );
  assert.equal(renderCalls, 1);
});

test("exact debug history falls back to matching reports but never to opted-out results", (t) => {
  const root = mkdtempSync(join(tmpdir(), "exact-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const item = { repo: "example/tool", number: 17, kind: "pull_request" };
  const history = join(root, "history.md");
  const report = join(root, "17.md");
  const load = () => readLocalExactReviewHistory(history, report, item, () => "from report");
  const legacy =
    "---\nrepository: example/tool\nnumber: 17\ntype: pull_request\nreview_status: complete\n---\n";
  assert.equal(load(), "");
  writeFileSync(report, legacy);
  assert.equal(load(), "from report");
  writeFileSync(history, "");
  assert.equal(load(), "from report");
  for (const rejected of [
    legacy.replace("complete", "failed"),
    legacy.replace("pull_request", "issue"),
    legacy.replace("number:", "local_history: disabled\nnumber:"),
  ]) {
    writeFileSync(report, rejected);
    assert.equal(load(), "");
  }
  writeFileSync(history, "earlier allowed review");
  assert.equal(load(), "earlier allowed review");
});

test("cache preflight promotes legacy carried reports to runner-owned provenance", () => {
  const legacy = "---\nreview_status: complete\nlocal_checkout_access: unverified\n---\nLegacy";

  const promoted = withRunnerPreflightProvenance(legacy);

  assert.match(promoted, /^local_checkout_access: verified$/m);
  assert.match(promoted, /^local_checkout_access_source: runner_preflight_v1$/m);
});

interface PublicationCacheCase {
  name: string;
  cachedPolicy: string;
  currentPolicy: "record_comment_only" | undefined;
  compatible: boolean;
  paired?: boolean;
}

const scheduledScenarios = [
  "structural-clean",
  "structural-refusal",
  "structural-exact-refusal",
  "structural-pr-checkout-recovery",
  "content-refusal",
  "content-exact-refusal",
  "changed-pr-refusal",
  "changed-pr-exact-refusal",
  "changed-pr-exact-incomplete-refusal",
  "changed-pr-exact-invalid-base-refusal",
  "changed-pr-exact-missing-head-refusal",
  "changed-pr-exact-blob-metadata-failure",
  "changed-pr-exact-preparation-failure",
  "changed-pr-exact-checkout-unavailable",
  "changed-pr-codex-failure",
  "changed-pr-exact-codex-failure",
  "changed-pr-exact-fetch-failure",
  "changed-pr-exact-native-checkout-failure",
  "changed-pr-exact-settlement-failure",
  "changed-pr-exact-source-incompatible",
  "changed-pr-clean",
  "changed-pr-proof-invalid-cursor",
  "changed-pr-proof-maintainer-change",
  "changed-pr-write-access",
  "changed-pr-partial-json-findings",
  "changed-pr-partial-json-incomplete-source",
  "changed-pr-partial-json-generic",
  "content-clean",
  "content-local-untimed",
  "content-held",
  "content-target-drift",
  "content-target-drift-expired",
  "fresh-refusal",
  "closed-before-selection",
  "closed-pinned-before-selection",
  "empty-batch-selection",
];

interface OutputBudgetCase {
  surface: "media" | "report" | "metadata" | "cumulative" | "history";
  retention: "none" | "summary" | "debug";
  localOnly: boolean;
}

function testScheduledCacheScenario(
  scenario: string,
  publicationCase?: PublicationCacheCase,
  outputCase?: OutputBudgetCase,
  preflightCase?: {
    local: boolean;
    noLocalHistory?: boolean;
    fallback?: "missing" | "empty" | "existing" | "opted-out";
    missing?: boolean;
    metadata?: boolean;
    stale?: boolean;
    hostedPrior?: boolean;
  },
) {
  const name = preflightCase
    ? `preflight display ${scenario} ${JSON.stringify(preflightCase)}`
    : outputCase
      ? `${scenario} ${outputCase.localOnly ? "local" : "hosted"} ${outputCase.retention} ${outputCase.surface} run admission`
      : publicationCase
        ? `${scenario} publication policy ${publicationCase.name}`
        : `scheduled ${scenario} preserves admission and terminal ledger classification`;
  test(name, async (t) => {
    const refuseScan = scenario.endsWith("refusal");
    const closedBeforeSelection = scenario.startsWith("closed-");
    const invalidProofPrior = scenario.startsWith("changed-pr-proof-");
    const proofMaintainerChange = scenario === "changed-pr-proof-maintainer-change";
    const writeAccessAuthor = scenario === "changed-pr-write-access";
    const sourceIncompatible = scenario.endsWith("source-incompatible");
    const codexFailure = scenario.endsWith("codex-failure") || sourceIncompatible;
    const exactFailure = scenario.includes("exact");
    const invalidBase = scenario.endsWith("invalid-base-refusal");
    const missingHead = scenario.endsWith("missing-head-refusal");
    const earlyScanRefusal = invalidBase || missingHead;
    const incompleteSource = scenario.includes("incomplete") || earlyScanRefusal;
    const preparationFailure = scenario.endsWith("preparation-failure");
    const fetchFailure = scenario.endsWith("fetch-failure");
    const blobMetadataFailure = scenario.endsWith("blob-metadata-failure");
    const nativeCheckoutFailure = scenario.endsWith("native-checkout-failure");
    const settlementFailure = scenario.endsWith("settlement-failure");
    const checkoutUnavailable = scenario.endsWith("checkout-unavailable");
    const cacheRecovery = scenario === "structural-pr-checkout-recovery";
    const partialJsonFailure = scenario.startsWith("changed-pr-partial-json-")
      ? scenario.slice("changed-pr-partial-json-".length)
      : null;
    const changedPr = scenario.startsWith("changed-pr-");
    const isPullRequest = changedPr || cacheRecovery || Boolean(preflightCase);
    const fresh = scenario.startsWith("fresh-") || changedPr;
    const publicationCacheMiss = publicationCase?.compatible === false;
    const contentPath = scenario.startsWith("content-");
    const hydrated =
      fresh ||
      contentPath ||
      cacheRecovery ||
      publicationCacheMiss ||
      Boolean(preflightCase?.local);
    const untimed = scenario === "content-local-untimed";
    const heldElsewhere = scenario === "content-held";
    // Only the target branch moved since the last full issue review.
    const targetDrift = scenario.startsWith("content-target-drift");
    const targetDriftExpired = scenario === "content-target-drift-expired";
    if (refuseScan && !earlyScanRefusal) useFakeScanner(t, "process.exit(183);");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "clawsweeper-scheduled-cache-")));
    const artifactDir = join(root, "artifacts");
    const itemsDir = join(root, "items");
    const target = join(root, "target");
    const recovery = Object.assign(
      new ValidationRecoveryRequiredError("unsettled Git", undefined, [target]),
      { code: "EPROCESSSETTLEMENT" },
    );
    const unsettled = new ReviewGitError(
      "review_commit_fetch_failed",
      Object.assign(new Error("unsettled fixture", { cause: recovery }), { error: recovery }),
    );
    mkdirSync(target);
    const mediaCase = outputCase?.surface === "media";
    const cumulativeCase = outputCase?.surface === "cumulative";
    const twoItems =
      partialJsonFailure || mediaCase || cumulativeCase || scenario === "empty-batch-selection";
    const oversized =
      outputCase?.surface === "report"
        ? "x".repeat((outputCase.retention === "debug" ? 64 : 16) * 1024 * 1024 + 1)
        : cumulativeCase
          ? "x".repeat(9 * 1024 * 1024)
          : "";
    const mediaCalls = join(root, "media-calls");
    const tools = join(root, "tools");
    if (mediaCase) {
      mkdirSync(tools);
      writeFileSync(join(tools, "package.json"), '{"type":"commonjs"}');
      const tool = `#!${process.execPath}
const fs = require("node:fs");
const name = require("node:path").basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(mediaCalls)}, name + "\\n");
if (name === "ffprobe") process.stdout.write("{}");
else {
  const path = name === "curl" ? args[args.indexOf("--output") + 1] : args.at(-1);
  const bytes = Number(args[args.indexOf(name === "curl" ? "--max-filesize" : "-fs") + 1]);
  fs.writeFileSync(path, "");
  fs.truncateSync(path, bytes);
}
`;
      for (const name of ["curl", "ffprobe", "ffmpeg"]) {
        writeFileSync(join(tools, name), tool, { mode: 0o700 });
      }
      if (outputCase.retention === "debug") {
        mkdirSync(artifactDir);
        const item = reviewOutputItemBudget("debug", 2);
        const reserved =
          2 *
            (item.schemaFileBytes +
              item.promptFileBytes +
              item.resultFileBytes +
              item.streamFileBytes * 2) +
          item.metadataBytes +
          item.reportsBytes;
        const existing = join(artifactDir, "existing");
        writeFileSync(existing, "");
        truncateSync(existing, 1024 * 1024 * 1024 - reserved - 100);
      }
    }
    const historyPath = join(artifactDir, `history-${ITEM_NUMBER}.md`);
    if (outputCase?.surface === "history") {
      mkdirSync(artifactDir);
      writeFileSync(historyPath, "prior history");
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: target, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Cache fixture");
    git("config", "user.email", "cache@example.invalid");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(target, "value.ts"), "const value = 1;\n");
    const localIssue = !isPullRequest && (untimed || outputCase?.localOnly);
    if (localIssue) {
      writeFileSync(join(target, "AGENTS.md"), "selected issue policy");
      writeFileSync(join(target, ".gitignore"), "AGENTS.override.md\n");
      writeFileSync(join(target, "AGENTS.override.md"), "caller only");
    }
    git("add", ".");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");
    writeFileSync(join(target, "value.ts"), "const value = 2; // sensitive-comment-marker\n");
    if (localIssue) writeFileSync(join(target, "AGENTS.md"), "different branch policy");
    git("add", ".");
    git("commit", "-qm", "change");
    const headSha = git("rev-parse", "HEAD");
    const callerWorktrees = localIssue ? git("worktree", "list", "--porcelain") : undefined;
    const assertIssueCheckout = (dir: string) => {
      assert.notEqual(dir, target);
      assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), "selected issue policy");
      assert.equal(existsSync(join(dir, "AGENTS.override.md")), false);
    };
    const preflightPull = {
      number: ITEM_NUMBER,
      state: "open",
      additions: preflightCase?.metadata ? 50_001 : 1,
      deletions: 1,
      changed_files: 1,
      base: { sha: baseSha, repo: { full_name: REPO } },
      head: { sha: headSha, repo: { full_name: "fork-owner/project" } },
      body: preflightCase?.missing
        ? "No advisory"
        : serializeReviewPreflightPayload({
            v: 1,
            repo: REPO,
            base: baseSha,
            head: preflightCase?.stale ? baseSha : headSha,
            tool: { name: "private-tool", version: "private-version" },
            completion: "failed",
            summary: "private-advisory-marker",
          }),
    };
    if (fetchFailure) git("remote", "add", "origin", join(root, "unavailable.git"));
    if (blobMetadataFailure) {
      const blob = git("rev-parse", `${headSha}:value.ts`);
      rmSync(join(target, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    }
    const pull = isPullRequest
      ? {
          headSha,
          baseSha,
          draft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          additions: 1,
          deletions: 1,
          changedFiles: 1,
          commitCount: 1,
          checksDigest: digest("checks"),
          reviews: [],
          reviewsTruncated: false,
          reviewThreads: [],
          reviewThreadsTruncated: false,
        }
      : null;
    const priorRecord = structuralRecord(PRIOR_ACTIVITY_AT, pull);
    const currentRecord = structuralRecord(RESERVED_AT, pull);
    const patch = "@@ -1 +1 @@\n-const value = 1;\n+const value = 2; // sensitive-comment-marker";
    const context = {
      issue: {
        updatedAt: RESERVED_AT,
        body: mediaCase ? "https://example.test/proof.mp4" : fixtureQuote,
      },
      sourceRevision: priorRecord.sourceRevision,
      comments: [],
      timeline: [],
      timelineRevision: "timeline",
      structuralItemStateDigest: currentRecord.itemStateDigest,
      previousClawSweeperReview: { verdictDigest: digest("previous") },
      ...(isPullRequest
        ? {
            pullRequest: {
              head: { sha: headSha },
              base: { sha: baseSha, ref: "main" },
              body: "body",
              draft: false,
              mergeable: "MERGEABLE",
              mergeableState: "CLEAN",
              additions: 1,
              deletions: 1,
              changedFiles: 1,
            },
            pullFiles: [
              {
                filename: "value.ts",
                status: "modified",
                additions: 1,
                deletions: 1,
                patch,
                baseMode: "100644",
                headMode: "100644",
                baseType: "blob",
                headType: "blob",
                treeModesComplete: true,
              },
            ],
            pullCommits: [],
            pullCommitsRevision: digest("commits"),
            pullReviewComments: [],
            pullReviewCommentsRevision: "reviews",
            pullChecks: {
              complete: true,
              checkRuns: [],
              statuses: [],
              checkRunsTruncated: false,
              statusesTruncated: false,
            },
            counts: {
              comments: 0,
              commentsTruncated: false,
              timeline: 0,
              timelineTruncated: false,
              pullFiles: 1,
              pullFilesHydrated: 1,
              pullFilesTruncated: false,
              pullCommits: 1,
              pullCommitsHydrated: 1,
              pullCommitsTruncated: false,
              pullReviewComments: 0,
              pullReviewCommentsTruncated: false,
            },
          }
        : {}),
    };
    const item = {
      repo: REPO,
      number: ITEM_NUMBER,
      kind: isPullRequest ? ("pull_request" as const) : ("issue" as const),
      title:
        outputCase?.surface === "metadata"
          ? "x".repeat(4 * 1024 * 1024 + 1)
          : `Scheduled cache proof. ${fixtureQuote}`,
      url: `https://github.com/${REPO}/issues/${ITEM_NUMBER}`,
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: PRIOR_ACTIVITY_AT,
      author: "contributor",
      authorAssociation: "CONTRIBUTOR",
      labels: proofMaintainerChange ? ["bug", "maintainer"] : ["bug"],
    };
    const leaseComment = {
      id: LEASE_COMMENT_ID,
      created_at: RESERVED_AT,
      updated_at: RESERVED_AT,
    };
    const activityCursor =
      scenario === "changed-pr-proof-invalid-cursor"
        ? "unusable-cursor"
        : `v2:0:${digest("activity")}`;
    let priorMarkdown = withReviewRecord(
      `---\nrepository: ${REPO}\nnumber: ${ITEM_NUMBER}\ntype: ${item.kind}\n${preflightCase ? `pull_head_sha: ${headSha}\n` : ""}${targetDrift ? `main_sha: ${REVIEWED_TARGET_SHA}\nreview_structural_target_head_sha: ${REVIEWED_TARGET_SHA}\n` : ""}${publicationCase?.cachedPolicy ?? ""}decision: keep_open\nreview_status: complete\nreview_activity_cursor: ${activityCursor}\n---\nCached review\n${oversized}`,
      {
        decision: "keep_open",
        closeReason: "none",
        summary: "Cached review",
      },
    );
    if (publicationCase?.paired) {
      const ambientModel = process.env.CLAWSWEEPER_OPENCLAW_MODEL;
      delete process.env.CLAWSWEEPER_OPENCLAW_MODEL;
      t.after(() => {
        if (ambientModel === undefined) delete process.env.CLAWSWEEPER_OPENCLAW_MODEL;
        else process.env.CLAWSWEEPER_OPENCLAW_MODEL = ambientModel;
      });
      const original = readReviewRecord(priorMarkdown)!.decision;
      priorMarkdown = updateReviewRecordDecision(priorMarkdown, () => ({
        independentReviews: ([1, 2] as const).map((reviewer) => ({
          reviewer,
          requestedModel: "openclaw/github-copilot/fixture",
          executionModel: "unverified",
          snapshotHash: "a".repeat(64),
          status: "complete",
          decision: original,
        })),
      }));
      assert.equal(readReviewRecord(priorMarkdown)!.decision.independentReviews?.length, 2);
    }
    if (preflightCase)
      priorMarkdown = (
        preflightCase.hostedPrior ? withHostedPreflightSource : withLocalPreflightSource
      )(priorMarkdown, {
        repo: REPO,
        number: ITEM_NUMBER,
        targetDir: target,
        pull: {
          ...preflightPull,
          body: serializeReviewPreflightPayload({
            v: 1,
            repo: REPO,
            base: baseSha,
            head: headSha,
            tool: { name: "old", version: "1" },
            completion: "complete",
            summary: "old summary",
          }),
        },
      });
    if (publicationCase) {
      mkdirSync(itemsDir);
      writeFileSync(join(itemsDir, `${ITEM_NUMBER}.md`), priorMarkdown);
    }
    const fallback = preflightCase?.fallback;
    const recovered =
      "Codex review: needs changes before merge.\n## Findings\n- [P2] Earlier finding\n<!-- clawsweeper-verdict:local sha=" +
      baseSha +
      " reviewed_at=2026-01-01T00:00:00Z -->";
    if (fallback) {
      mkdirSync(artifactDir);
      const prior = priorMarkdown.replace(headSha, baseSha);
      writeFileSync(
        join(artifactDir, String(ITEM_NUMBER) + ".md"),
        fallback === "opted-out" ? prior.replace("---", "---\nlocal_history: disabled") : prior,
      );
      if (fallback === "empty") writeFileSync(historyPath, "");
      if (fallback === "existing") writeFileSync(historyPath, recovered + "\nExisting detail");
    }
    let hydrationCalls = 0;
    let generationCalls = 0;
    let startCommentCalls = 0;
    let structuralFetches = 0;
    let cachedCompletions = 0;
    let checkoutInspectionCalls = 0;
    let inspectedPrompt = "";
    let reviewTreeAttempts = 0;
    let reviewTreeCleanupCalls = 0;
    const privateReviewRoots = new Set<string>();
    const blobMetadataRequests = join(root, "blob-metadata-requests.jsonl");
    let earlyHydrationError: unknown;
    let activeReviewMutationRunner = null;

    const oldEnv = { ...process.env };
    Object.assign(process.env, {
      ...(mediaCase ? { PATH: `${tools}:${oldEnv.PATH}` } : {}),
      CLAWSWEEPER_ACTION_LEDGER_FORCE: "1",
      CLAWSWEEPER_ACTION_LEDGER_PARTITION_DATE: "2026-08-28",
      CLAWSWEEPER_ACTION_LEDGER_DISABLED: "0",
      CLAWSWEEPER_CRABFLEET_AGENT_TOKEN: "",
      GITHUB_REPOSITORY: REPO,
      GITHUB_WORKFLOW: "fixture",
      GITHUB_WORKFLOW_REF: "",
      GITHUB_RUN_ID: "100",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_JOB: "review",
      GITHUB_SHA: headSha,
      EXACT_REVIEW_DECISION: publicationCase?.currentPolicy
        ? JSON.stringify({
            sourceAction: "manual_explicit_review",
            publicationPolicy: publicationCase.currentPolicy,
          })
        : "",
      EXACT_REVIEW_ITEM_KEY: exactFailure ? `${REPO}#${ITEM_NUMBER}` : "",
      EXACT_REVIEW_SOURCE_HEAD_SHA: isPullRequest ? "f".repeat(40) : priorRecord.sourceRevision,
    });
    t.after(() => {
      for (const key of Object.keys(process.env)) {
        if (!(key in oldEnv)) delete process.env[key];
      }
      Object.assign(process.env, oldEnv);
    });
    const ledgerOwner = createReviewActionLedger({
      root,
      targetRepo: () => REPO,
      repoRelativePath: () => `records/openclaw-openclaw/items/${ITEM_NUMBER}.md`,
      isRuntimeBudgetError: () => false,
    });
    const providerCalls = join(root, "provider-calls");
    const provider = join(root, "codex");
    writeFileSync(
      provider,
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(providerCalls)}, 'called'); process.exit(86);`,
      { mode: 0o700 },
    );

    const dependencies = {
      readLocalReviewSettings: (
        _source: string,
        _workspace: string,
        _model: string,
        auth?: { preserveCodexAuth?: boolean | undefined },
      ) => {
        assert.deepEqual(auth, { preserveCodexAuth: true });
        return {
          fallbacks: [],
          model: outputCase?.localOnly ? "project-fixture" : null,
          localCodexEnv: { CODEX_BIN: provider, CODEX_HOME: target },
        };
      },
      ghJson: () => (preflightCase ? preflightPull : {}),
      get activeReviewMutationRunner() {
        return activeReviewMutationRunner;
      },
      set activeReviewMutationRunner(value: unknown) {
        activeReviewMutationRunner = value;
      },
      ...ledgerOwner,
      actionLedgerItemKey: (value: { repo: string; number: number }) =>
        `${value.repo}#${value.number}`,
      bulkFilerPolicyInvalidatesCachedReview: () => false,
      bulkFilerRepositoryPermission: () =>
        proofMaintainerChange ? "maintain" : writeAccessAuthor ? "write" : null,
      buildLocalRangeReview: () => {
        throw new Error("local range must not run");
      },
      collectItemContext: async () => {
        hydrationCalls += 1;
        if (!hydrated) throw new Error("scheduled structural cache hit must not hydrate");
        if (cacheRecovery) assert.equal(reviewTreeAttempts, 1);
        if (fetchFailure || blobMetadataFailure || earlyScanRefusal || cacheRecovery) {
          const ghScript = `const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(blobMetadataRequests)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("fixture blob metadata is unavailable\\n");
process.exitCode = 1;
`;
          try {
            withMockGh(root, ghScript, () =>
              withGitHubRun(() =>
                hydratePullRequestReviewSource({
                  itemNumber: ITEM_NUMBER,
                  targetDir: target,
                  pullRequest: {
                    base: {
                      ref: "main",
                      sha: invalidBase ? "invalid" : fetchFailure ? "e".repeat(40) : baseSha,
                    },
                    head: missingHead ? {} : { sha: headSha },
                  },
                }),
              ),
            );
          } catch (error) {
            earlyHydrationError = error;
            throw error;
          }
        }
        return context;
      },
      completePullChecksContext: (checks) => checks?.complete === true,
      commentId: (comment: Record<string, unknown> | undefined) =>
        typeof comment?.id === "number" ? comment.id : null,
      DEFAULT_PLAN_BATCH_SIZE: 3,
      defaultItemsDir: () => itemsDir,
      defaultLocalRangeArtifactDir: () => artifactDir,
      defaultReviewArtifactDir: () => artifactDir,
      deleteOwnedDedicatedReviewStartLease: () => {
        throw new Error("the workflow-supplied lease is externally owned");
      },
      detectBulkFiler: () => ({ context: null, labelPending: false, labelApplied: false }),
      displayPath: (value: string) => value,
      ensureDir: (path: string) => mkdirSync(path, { recursive: true }),
      existingReview: () => ({
        path: join(itemsDir, `${ITEM_NUMBER}.md`),
        markdown: priorMarkdown,
        reviewedAt: PRIOR_ACTIVITY_AT,
        itemUpdatedAt: PRIOR_ACTIVITY_AT,
        automationItemUpdatedAt: undefined,
        reviewCommentSyncedAt: "2026-08-07T10:01:00Z",
        labelsSyncedAt: "2026-08-07T10:02:00Z",
        decision: "keep_open",
        reviewStatus: "complete",
        reviewPolicy: POLICY,
        reviewModel: PUBLIC_CODEX_MODEL,
        itemSourceRevision: priorRecord.sourceRevision,
        contentDigest: fresh
          ? digest("old-content")
          : targetDrift
            ? itemContentDigest(item, context, {
                mainSha: REVIEWED_TARGET_SHA,
                releaseStateComplete: true,
                latestRelease: null,
              })
            : digest("content"),
        lastFullReviewAt: new Date(
          Date.now() - (targetDriftExpired ? 25 * 60 * 60_000 : 60_000),
        ).toISOString(),
        lastFullReviewDecision: "keep_open",
        structuralRecord: (fresh || contentPath) && !cacheRecovery ? null : priorRecord,
      }),
      fetchReviewStructuralRecord: async ({ onPullIdentity }) => {
        structuralFetches += 1;
        if (pull) onPullIdentity?.({ baseSha: baseSha, headSha, trustBase: true });
        return currentRecord;
      },
      finishReviewActionLedgerItem: (options: { completionReason?: string }) => {
        if (options.completionReason?.endsWith("_cache")) cachedCompletions += 1;
        return ledgerOwner.finishReviewActionLedgerItem(options);
      },
      freshDedicatedReviewStartLeases: (options: { headSha: string }) => {
        assert.equal(options.headSha, isPullRequest ? headSha : priorRecord.sourceRevision);
        const supplied = {
          comment: leaseComment,
          startedAt: RESERVED_AT,
          expiresAt: "2026-08-07T11:05:00Z",
          owner: LEASE_OWNER,
          commentId: LEASE_COMMENT_ID,
        };
        if (!heldElsewhere) return [supplied];
        // A lower server comment id wins the election over the supplied lease.
        const winnerId = LEASE_COMMENT_ID - 1;
        return [
          {
            comment: { ...leaseComment, id: winnerId },
            startedAt: RESERVED_AT,
            expiresAt: HELD_LEASE_EXPIRES_AT,
            owner: "github-run-122-1",
            commentId: winnerId,
          },
          supplied,
        ];
      },
      gitInfo: () => ({
        mainSha: localIssue ? baseSha : headSha,
        releaseStateComplete: true,
        latestRelease: null,
      }),
      isBulkFilerExemptAuthorAssociation: () => false,
      isBulkFilerExemptRepositoryPermission: () => false,
      issueReviewCommentState: () => ({
        comments: [leaseComment],
        reviewComment: undefined,
        leaseComment,
        leaseComments: [leaseComment],
        dedicatedLeaseComment: leaseComment,
        dedicatedLeaseComments: [leaseComment],
      }),
      isSuppliedReviewStartLease,
      reviewLeaseStillMatchesContext,
      liveClawSweeperReviewDigest: () => digest("previous"),
      itemContentDigest: targetDrift
        ? itemContentDigest
        : () => (changedPr ? digest("different-content") : digest("content")),
      extractLatestClawSweeperReview: () => context.previousClawSweeperReview,
      extractClawSweeperReviewCommentBody: (body: string) =>
        previousClawSweeperReviewFromComment(
          { body },
          { isClawSweeperComment: () => true, reviewCommentBodyDigest: digest },
        ),
      fetchIssueReviewComments: () => [],
      pullHeadShaFromContext: (value) => value.pullRequest?.head.sha ?? null,
      reviewStructuralPullStateFromContext: () => pull,
      materializePullRequestReviewTree: ({ worktreeDir }) => {
        privateReviewRoots.add(dirname(worktreeDir));
        reviewTreeAttempts += 1;
        if (settlementFailure) {
          mkdirSync(worktreeDir);
          throw unsettled;
        }
        if (checkoutUnavailable || (cacheRecovery && reviewTreeAttempts === 1)) return false;
        if (cacheRecovery) assert.equal(hydrationCalls, 1);
        if (nativeCheckoutFailure) {
          const commonGitDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
          writeFileSync(join(commonGitDir, "worktrees"), "block Git worktree bookkeeping");
          return materializePullRequestReviewTree({
            targetDir: target,
            worktreeDir,
            itemNumber: ITEM_NUMBER,
            headSha,
          });
        }
        return materializePullRequestReviewTree({
          targetDir: target,
          worktreeDir,
          itemNumber: ITEM_NUMBER,
          headSha,
        });
      },
      removePullRequestReviewTree: (options) => {
        reviewTreeCleanupCalls += 1;
        return removePullRequestReviewTree(options);
      },
      localExactReviewItem: () => false,
      localExactReviewHistoryPath: (directory, _repo, number) =>
        join(directory, `history-${number}.md`),
      makeTreeReadOnly: () => [],
      postReviewStartStatusComment: () => {
        startCommentCalls += 1;
        throw new Error("scheduled delivery must not post a second lease");
      },
      previousClawSweeperReviewDigestFromReport: () => digest("previous"),
      renderReviewCommentFromReport: () =>
        fallback
          ? recovered
          : outputCase?.surface === "history"
            ? "x".repeat(4 * 1024 * 1024 + 1)
            : "rendered review history",
      repoFromArgs: () => ({ owner: "openclaw", repo: "openclaw" }),
      reportFileName: (_repo, number) => `${number}.md`,
      reportReviewFindings: () => [],
      resolveReviewCheckout: () => ({ openclawDir: target }),
      restoreTreeModes: () => undefined,
      reviewCodexForcedLoginMethod: () => "chatgpt",
      reviewMutationRunner: () => null,
      reviewPolicyHash: () => POLICY,
      runReviewCheckoutInspection: (options) => {
        checkoutInspectionCalls += 1;
        assert.deepEqual(
          options.localCodexEnv,
          options.preserveCodexAuth ? { CODEX_BIN: provider, CODEX_HOME: target } : undefined,
        );
        assert.equal(options.scanSource.sourceCheckout, target);
        if (localIssue) assertIssueCheckout(options.openclawDir);
        if (untimed) assert.ok(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0);
        inspectedPrompt = options.initialPrompt;
        if (refuseScan)
          return runAgentCheckoutInspection({
            cwd: options.openclawDir,
            env: { ...process.env, CODEX_BIN: provider },
            scanSource: options.scanSource,
            initialPrompt: options.initialPrompt,
            timeoutMs: options.timeoutMs,
          });
        return { status: 0, signal: null, stdout: "", stderr: "" };
      },
      prepareMediaProofArtifacts: () => ({ manifestPath: null, summaryPath: null, artifacts: [] }),
      reviewEnvironment: () => ({ GH_TOKEN: "synthetic-inspection-token" }),
      buildReviewPrompt: (_item, reviewContext, _git, _additionalPrompt, runtimeHints) => {
        if (preflightCase)
          assert.doesNotMatch(JSON.stringify(reviewContext), /private-advisory-marker/);
        assert.equal(runtimeHints.hasGitHubToken, true);
        if (publicationCacheMiss)
          assert.deepEqual(reviewContext.previousClawSweeperReview, {
            verdictDigest: digest("previous"),
          });
        return { text: "Review the current item." };
      },
      itemSnapshotHash: () => digest("snapshot"),
      codexReviewFailureRetryable: (error: unknown) =>
        !(error instanceof AgentInputScanError) && !sourceIncompatible,
      codexReviewFailure: () => {
        if (codexFailure || preparationFailure || checkoutUnavailable)
          return {
            decision: closeDecision({
              decision: "keep_open",
              closeReason: "none",
              summary: "Codex review failed: source preparation.",
              localCheckoutAccess: "unverified",
            }),
            logKind: "codex_execution",
          };
        throw new Error("scan refusal must not become a decision");
      },
      runCodex: ({
        item: reviewItem,
        localReview,
        localModel,
        sourceCheckout,
        openclawDir,
        reviewTreeRoot,
        reviewEnv,
        extraCodexConfig,
        prompt,
        reasoningEffort,
        serviceTier,
      }) => {
        assert.equal(
          prompt?.text,
          "Review the current item.",
          "workflow supplies the runtime prompt; media fallback is unreachable",
        );
        assert.equal(sourceCheckout, target);
        assert.equal(reviewEnv.GH_TOKEN, "synthetic-inspection-token");
        if (localIssue) {
          if (outputCase?.localOnly) assert.equal(localModel, "project-fixture");
          assertIssueCheckout(openclawDir);
          assert.equal(reviewTreeRoot, realpathSync(dirname(openclawDir)));
        }
        // Every author gets one profile: hosted runs default to high reasoning on
        // standard service; local runs keep the local medium profile.
        const localRun = Boolean(
          preflightCase?.local || outputCase?.localOnly || (!outputCase && partialJsonFailure),
        );
        assert.equal(reviewEnv.CODEX_BIN, localRun ? provider : undefined);
        assert.equal(reviewEnv.CODEX_HOME, localRun ? target : undefined);
        assert.equal(localReview, localRun);
        assert.equal(extraCodexConfig?.includes("project_doc_max_bytes=0"), localRun);
        assert.equal(reasoningEffort, localRun ? "medium" : "high");
        assert.equal(serviceTier, "");
        if (writeAccessAuthor) {
          // Write access is not maintainer authorship.
          assert.equal(reviewItem.authorAssociation, "CONTRIBUTOR");
        }
        generationCalls += 1;
        if (isPullRequest) {
          assert.equal(reviewTreeRoot, realpathSync(dirname(openclawDir)));
          assert.notEqual(reviewTreeRoot, join(artifactDir, "review-trees"));
          const sibling = join(reviewTreeRoot, "codex");
          if (!existsSync(sibling)) symlinkSync(target, sibling);
          privateReviewRoots.add(reviewTreeRoot);
        }
        if (cacheRecovery) {
          assert.equal(
            execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: openclawDir,
              encoding: "utf8",
            }).trim(),
            headSha,
          );
        }
        if (preparationFailure) {
          prepareOpenClawCodexSourceForReview({
            targetRepo: REPO,
            reviewDir: openclawDir,
            reviewTreeRoot,
            env: { CLAWSWEEPER_OPENCLAW_CODEX_SETUP_SCRIPT: "fixture-setup" },
          });
        }
        if (codexFailure) {
          throw Object.assign(new Error("Codex source preparation failed"), {
            diagnosticStage: "source_preparation",
            diagnosticReason: sourceIncompatible ? "source_incompatible" : "setup_script_failed",
          });
        }
        if (fresh && refuseScan)
          return runAgentProcess({
            label: "fresh-review",
            cwd: target,
            prompt: "Review the current item.",
            scanSource: incompleteSource
              ? { kind: "committed", baseSha, headSha: "f".repeat(40) }
              : { kind: "prompt" },
            model: "internal",
            env: { ...process.env, CODEX_BIN: provider },
            timeoutMs: 30_000,
          });
        if (partialJsonFailure && reviewItem.number === ITEM_NUMBER + 1) {
          if (partialJsonFailure === "findings") throw new AgentInputScanError("findings");
          if (partialJsonFailure === "incomplete-source") {
            throw new AgentInputScanError("incomplete_source");
          }
          throw new Error("generic second-item failure");
        }
        assert.ok(
          fresh || isPullRequest || publicationCacheMiss || targetDriftExpired,
          "compatible unchanged input must use the cache",
        );
        return closeDecision({
          decision: "keep_open",
          closeReason: "none",
          localCheckoutAccess: "verified",
          ...(invalidProofPrior
            ? {
                reviewFindings: [
                  reviewFinding({
                    title: "New code blocker",
                    priority: 1,
                    file: "value.ts",
                    lineStart: 1,
                    lineEnd: 1,
                  }),
                ],
              }
            : {}),
        });
      },
      attachFixedPullRequest: (decision, _item, _context, previousMarkdown) => {
        if (publicationCacheMiss) assert.equal(previousMarkdown, priorMarkdown);
        return decision;
      },
      verifyRegressionProvenance: (decision) => decision,
      reviewActionForDecision: () => ({ actionTaken: "none" }),
      markdownFor: ({ item: reviewItem, decision }) =>
        withReviewRecord(
          `---\nrepository: ${reviewItem.repo}\nnumber: ${reviewItem.number}\ntype: ${reviewItem.kind}\n${preflightCase ? `pull_head_sha: ${headSha}\n` : ""}review_status: ${reviewStatusForDecision(decision)}\ndecision: ${decision.decision}\n---\nFresh Codex review\n${decision.reviewFindings.map((finding) => finding.title).join("\n")}\n${oversized}`,
          decision,
        ),
      selectCandidates: () => ({
        candidates:
          closedBeforeSelection || scenario === "empty-batch-selection"
            ? []
            : twoItems
              ? [
                  { ...item },
                  {
                    ...item,
                    number: ITEM_NUMBER + 1,
                    url: `https://github.com/${REPO}/pull/${ITEM_NUMBER + 1}`,
                  },
                ]
              : [{ ...item }],
        scannedPages: 1,
      }),
      suppliedReviewStartLeaseFromArgs,
      targetRepo: () => REPO,
      updateBulkFilerDetectedFrontMatter: (markdown: string) => markdown,
      updateReviewStructuralFrontMatter: targetDrift
        ? updateReviewStructuralFrontMatter
        : (markdown: string) => markdown,
    } as never;

    try {
      const { reviewCommand } = createReviewCommandWorkflow(dependencies);
      const execute = () => {
        if (untimed) {
          return reviewCommand(
            parseArgs([
              "--target-repo",
              REPO,
              "--items-dir",
              itemsDir,
              "--local-only",
              "--artifact-dir",
              artifactDir,
              "--codex-timeout-ms",
              "0",
            ]),
          );
        }
        const commonArgs = [
          "--target-repo",
          REPO,
          "--items-dir",
          itemsDir,
          "--item-numbers",
          twoItems ? `${ITEM_NUMBER},${ITEM_NUMBER + 1}` : String(ITEM_NUMBER),
          "--readonly-openclaw",
          ...(scenario === "closed-pinned-before-selection"
            ? ["--expected-source-revision", "c".repeat(64)]
            : []),
        ];
        return reviewCommand(
          parseArgs(
            preflightCase
              ? [
                  ...commonArgs,
                  "--artifact-dir",
                  artifactDir,
                  "--skip-start-comment",
                  ...(preflightCase.noLocalHistory ? ["--no-local-history"] : []),
                  ...(preflightCase.local
                    ? ["--local-only"]
                    : [
                        "--review-lease-owner",
                        LEASE_OWNER,
                        "--review-lease-comment-id",
                        String(LEASE_COMMENT_ID),
                      ]),
                  "--review-source-action",
                  "scheduled_normal_backfill",
                ]
              : outputCase
                ? [
                    ...commonArgs,
                    ...(outputCase.retention === "none" ? [] : ["--artifact-dir", artifactDir]),
                    "--output-retention",
                    outputCase.retention,
                    "--skip-start-comment",
                    ...(outputCase.localOnly ? ["--local-only"] : []),
                    ...(!outputCase.localOnly && !fresh
                      ? ["--review-source-action", "scheduled_normal_backfill"]
                      : []),
                    ...(cumulativeCase ? ["--result-format", "json"] : []),
                    ...(mediaCase || outputCase.localOnly
                      ? []
                      : [
                          "--review-lease-owner",
                          LEASE_OWNER,
                          "--review-lease-comment-id",
                          String(LEASE_COMMENT_ID),
                        ]),
                  ]
                : partialJsonFailure
                  ? [...commonArgs, "--local-only", "--result-format", "json"]
                  : [
                      ...commonArgs,
                      "--artifact-dir",
                      artifactDir,
                      "--skip-start-comment",
                      "--review-lease-owner",
                      LEASE_OWNER,
                      "--review-lease-comment-id",
                      String(LEASE_COMMENT_ID),
                      "--review-source-action",
                      "scheduled_normal_backfill",
                    ],
          ),
        );
      };

      if (outputCase) {
        if (cumulativeCase) {
          const stdout: string[] = [];
          const priorLog = console.log;
          const priorError = console.error;
          const priorExitCode = process.exitCode;
          console.log = (value?: unknown) => stdout.push(String(value));
          console.error = () => {};
          process.exitCode = undefined;
          try {
            await execute();
            assert.equal(process.exitCode, 1);
            assert.equal(generationCalls, 2);
            assert.equal(stdout.length, 1);
            const result = JSON.parse(stdout[0]!);
            assert.equal(result.status, "failed");
            assert.equal(result.retention, "none");
            assert.equal(result.reports.length, 1);
            assert.equal(result.reports[0].item_number, ITEM_NUMBER);
            assert.ok(Buffer.byteLength(result.reports[0].report) < 16 * 1024 * 1024);
          } finally {
            console.log = priorLog;
            console.error = priorError;
            process.exitCode = priorExitCode;
          }
        } else if (outputCase.surface === "history") {
          await assert.rejects(execute, /metadata exceeded/);
          assert.equal(readFileSync(historyPath, "utf8"), "prior history");
        } else if (mediaCase) {
          await execute();
          assert.equal(generationCalls, 2);
          const calls = readFileSync(mediaCalls, "utf8").trim().split("\n");
          assert.deepEqual(
            calls,
            outputCase.retention === "debug"
              ? ["curl", "ffprobe", "ffmpeg"]
              : ["curl", "ffprobe", "ffmpeg", "curl", "ffprobe", "ffmpeg"],
          );
          if (outputCase.retention === "debug") {
            assert.match(
              readFileSync(
                join(
                  artifactDir,
                  "codex",
                  "proof-scratch",
                  String(ITEM_NUMBER + 1),
                  "media-proof-summary.md",
                ),
                "utf8",
              ),
              /exhausted/,
            );
          } else if (outputCase.retention === "summary") {
            assert.equal(existsSync(join(artifactDir, "codex")), false);
          }
        } else {
          await assert.rejects(execute, /(?:metadata|report).*exceeded.*byte limit/);
          assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
          assert.equal(generationCalls, outputCase.surface === "metadata" || !fresh ? 0 : 1);
          if (!fresh) {
            assert.equal(hydrationCalls, contentPath ? 1 : 0);
            assert.equal(checkoutInspectionCalls, 1);
          }
          if (outputCase.surface === "metadata") {
            assert.equal(existsSync(join(artifactDir, "selection.json")), false);
          }
        }
        return;
      }

      if (partialJsonFailure) {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const priorLog = console.log;
        const priorError = console.error;
        const priorExitCode = process.exitCode;
        console.log = (value?: unknown) => stdout.push(String(value));
        console.error = (value?: unknown) => stderr.push(String(value));
        process.exitCode = undefined;
        try {
          await execute();
          const expectedExit =
            partialJsonFailure === "findings"
              ? 79
              : partialJsonFailure === "incomplete-source"
                ? 78
                : 1;
          assert.equal(process.exitCode, expectedExit);
          assert.equal(stdout.length, 1, stdout.join("\n"));
          const result = JSON.parse(stdout[0]!);
          assert.equal(result.status, "failed");
          assert.equal(result.retention, "none");
          assert.match(
            result.reports.find(
              (report: { item_number?: number }) => report.item_number === ITEM_NUMBER,
            )?.report ?? "",
            /Fresh Codex review/,
          );
          assert.equal(stdout[0]!.includes("[review]"), false);
          assert.ok(stderr.length > 0);
        } finally {
          console.log = priorLog;
          console.error = priorError;
          process.exitCode = priorExitCode;
        }
        return;
      }

      if (refuseScan) {
        const reason = incompleteSource ? "incomplete_source" : "scanner_failed";
        await assert.rejects(execute, (error) => {
          assert.ok(error instanceof AgentInputScanError);
          assert.equal(error.reason, reason);
          assert.equal(agentInputScanFailureExitCode(error), incompleteSource ? 78 : null);
          if (earlyScanRefusal) {
            assert.equal(error, earlyHydrationError);
            assert.equal(error.reviewedHeadSha, missingHead ? "" : headSha);
          }
          return true;
        });
        assert.equal(checkoutInspectionCalls, fresh ? 0 : 1);
        assert.equal(hydrationCalls, hydrated ? 1 : 0);
        assert.equal(existsSync(providerCalls), false);
        const terminal = readAllSpooledActionEvents(root).filter(
          (event) => event.action.status === "failed",
        );
        assert.equal(terminal.length, 3);
        assert.ok(terminal.every((event) => event.action.retryable === false));
        assert.equal(cachedCompletions, 0);
        assert.equal(generationCalls, fresh && !earlyScanRefusal ? 1 : 0);
        assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
        assert.equal(existsSync(join(artifactDir, "failure-diagnostics")), exactFailure);
        if (exactFailure) {
          const manifest = JSON.parse(
            readFileSync(join(artifactDir, "failure-diagnostics", "manifest.json"), "utf8"),
          );
          assert.deepEqual(manifest.failure, {
            stage: "agent_input_scan",
            reason_code: reason,
            ...(!incompleteSource
              ? { scan: { kind: "native_contract", reason: "invalid_stdout" } }
              : {}),
          });
          assert.equal(manifest.retryable, false);
          assert.equal(manifest.process.workflow_exit, incompleteSource ? 78 : 1);
          assert.equal(
            manifest.source.sha,
            missingHead ? null : isPullRequest ? headSha : priorRecord.sourceRevision,
            "observed source identity must replace the stale dispatch head, including missing heads",
          );
        }
        return;
      }
      if (settlementFailure) {
        await assert.rejects(execute, (error) => error === unsettled);
        assert.equal(reviewTreeAttempts, 1);
        assert.equal(reviewTreeCleanupCalls, 0);
        assert.equal(generationCalls, 0);
        assert.equal(checkoutInspectionCalls, 0);
        assert.equal(existsSync(providerCalls), false);
        assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
        const manifest = JSON.parse(
          readFileSync(join(artifactDir, "failure-diagnostics", "manifest.json"), "utf8"),
        );
        assert.equal(manifest.process.error_code, "EPROCESSSETTLEMENT");
        return;
      }
      if (fetchFailure || nativeCheckoutFailure || blobMetadataFailure || checkoutUnavailable) {
        const reason = fetchFailure
          ? "review_commit_fetch_failed"
          : nativeCheckoutFailure
            ? "review_checkout_failed"
            : blobMetadataFailure
              ? "review_blob_metadata_unavailable"
              : "review_checkout_unavailable";
        const nativeFailure = fetchFailure || nativeCheckoutFailure;
        await assert.rejects(execute, (error) => {
          assert.ok(error instanceof ReviewSourcePreparationError);
          assert.equal(error.diagnosticReason, reason);
          assert.equal(error instanceof ReviewGitError, nativeFailure);
          if (fetchFailure || blobMetadataFailure) {
            assert.equal(error, earlyHydrationError);
            assert.equal(error.reviewedHeadSha, headSha);
          }
          if (nativeFailure) assert.equal(error.message, "Review source preparation failed.");
          return true;
        });
        assert.equal(generationCalls, 0);
        assert.equal(checkoutInspectionCalls, 0);
        assert.equal(hydrationCalls, 1);
        const blobMetadataCalls = existsSync(blobMetadataRequests)
          ? readFileSync(blobMetadataRequests, "utf8").trim().split("\n").length
          : 0;
        assert.equal(blobMetadataCalls, blobMetadataFailure ? 1 : 0);
        assert.equal(cachedCompletions, 0);
        assert.equal(existsSync(providerCalls), false);
        assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
        assert.equal(reviewTreeCleanupCalls, nativeCheckoutFailure || checkoutUnavailable ? 1 : 0);
        const output = join(artifactDir, "failure-diagnostics");
        const manifest = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
        assert.deepEqual(manifest.failure, {
          stage: "source_preparation",
          reason_code: reason,
          ...(fetchFailure
            ? {
                acquisition: {
                  phase: "base",
                  requested_sha: "e".repeat(40),
                  source: "pin",
                  commit: "missing",
                  history: "complete",
                },
              }
            : {}),
        });
        assert.equal(
          manifest.source.sha,
          headSha,
          "the observed PR head replaces the stale dispatch head and fetched base",
        );
        if (nativeFailure) {
          assert.ok(Number.isInteger(manifest.process.status) && manifest.process.status > 0);
          const detail = readFileSync(join(output, "stderr.tail.txt"), "utf8");
          if (fetchFailure) assert.match(detail, /REDACTED/);
          // Git versions report either a relative or an absolute worktree path.
          // Exact environment-value redaction can also replace its prefix.
          if (nativeCheckoutFailure) assert.match(detail, /Not a directory/);
          assert.equal(detail.includes(root), false);
        } else {
          assert.equal(manifest.process.status, null);
        }
        assert.equal(manifest.process.signal, null);
        assert.equal(manifest.process.error_code, null);
        assert.equal(manifest.retryable, true);
        assert.equal(manifest.process.workflow_exit, 1);
        const terminal = readAllSpooledActionEvents(root).filter(
          (event) => event.action.status === "failed",
        );
        assert.equal(terminal.length, 3);
        assert.ok(terminal.every((event) => event.action.retryable === true));
        return;
      }
      if (codexFailure || preparationFailure) {
        await assert.rejects(execute, /Codex failed/);
        if (fallback) {
          const prior = readLocalExactReviewHistory(
            historyPath,
            join(artifactDir, String(ITEM_NUMBER) + ".md"),
            item,
            () => assert.fail("failed report must not seed history"),
          );
          assert.equal(
            prior,
            fallback === "opted-out"
              ? ""
              : fallback === "existing"
                ? recovered + "\nExisting detail"
                : recovered,
          );
          assert.ok(!prior.includes(headSha));
        }
        assert.equal(generationCalls, 1);
        assert.equal(reviewTreeCleanupCalls, 1);
        assert.equal(existsSync(providerCalls), false);
        assert.match(
          readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
          /^review_status: failed$/m,
        );
        assert.equal(existsSync(join(artifactDir, "failure-diagnostics")), exactFailure);
        if (exactFailure) {
          const manifest = JSON.parse(
            readFileSync(join(artifactDir, "failure-diagnostics", "manifest.json"), "utf8"),
          );
          assert.equal(manifest.retryable, !sourceIncompatible);
          assert.equal(manifest.source.sha, headSha);
          assert.equal(manifest.classification, "source_preparation");
          assert.deepEqual(manifest.failure, {
            stage: "source_preparation",
            reason_code: sourceIncompatible
              ? "source_incompatible"
              : preparationFailure
                ? "configuration_missing"
                : "setup_script_failed",
          });
        }
        return;
      }
      if (heldElsewhere) {
        await execute();
        // Another worker holds the elected lease. The workflow retries when that lease expires.
        assert.deepEqual(
          JSON.parse(readFileSync(join(artifactDir, "coordination-held.json"), "utf8")),
          { retry_at: HELD_LEASE_EXPIRES_AT },
        );
        assert.equal(generationCalls, 0);
        assert.equal(cachedCompletions, 0);
        assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
        return;
      }
      if (scenario === "empty-batch-selection") {
        await assert.rejects(execute, /A supplied review lease requires exactly one selected item/);
        assert.equal(generationCalls, 0);
        return;
      }
      await execute();

      if (preflightCase) {
        const report = readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8");
        if (preflightCase.local) {
          if (preflightCase.noLocalHistory) {
            assert.match(report, /^local_history: disabled$/m);
            assert.equal(existsSync(historyPath), false);
            assert.equal(
              localExactBootstrapReviewCommentBody(report, item, () =>
                assert.fail("opted-out report rendered"),
              ),
              "",
            );
          }
          assert.match(report, preflightCase.missing ? /Source unknown\./ : /Source matches\./);
          assert.equal(report.match(/## Local preflight source/g)?.length, 1);
          assert.doesNotMatch(report, /## Preflight source/);
        } else {
          assert.doesNotMatch(report, /## Local preflight source/);
          const comment = renderReviewCommentFromReport(report, "none");
          if (preflightCase.metadata) {
            assert.doesNotMatch(report, /## Preflight source/);
            assert.doesNotMatch(comment, /### Preflight source/);
          } else {
            const state = preflightCase.missing
              ? "unknown"
              : preflightCase.stale
                ? "stale"
                : "matches";
            assert.match(report, new RegExp(`Source ${state}\\.`));
            assert.equal(report.match(/## Preflight source/g)?.length, 1);
            assert.match(comment, new RegExp(`### Preflight source\\n\\nSource ${state}\\.`));
            assert.match(comment, /Completion is self-reported/);
            assert.doesNotMatch(comment, /private-advisory-marker|private-tool|private-version/);
          }
        }
        assert.doesNotMatch(report, /private-advisory-marker|private-tool|private-version/);
        assert.equal(generationCalls, fresh && !preflightCase.metadata ? 1 : 0);
        assert.equal(
          hydrationCalls,
          preflightCase.metadata ? 0 : preflightCase.local || hydrated ? 1 : 0,
        );
        if (preflightCase.local)
          assert.equal(structuralFetches, 0, "local-only cannot enter hosted structural probes");
        assert.equal(startCommentCalls, 0);
        assert.equal(existsSync(providerCalls), false);
        return;
      }

      if (closedBeforeSelection) {
        assert.equal(generationCalls, 0);
        assert.equal(hydrationCalls, 0);
        assert.equal(startCommentCalls, 0);
        assert.equal(existsSync(join(artifactDir, `${ITEM_NUMBER}.md`)), false);
        assert.equal(existsSync(join(artifactDir, "failure-diagnostics")), false);
        const metrics = JSON.parse(
          readFileSync(join(artifactDir, "review-cache-metrics.json"), "utf8"),
        );
        assert.equal(metrics.candidates, 0);
        assert.equal(metrics.completed, 0);
        return;
      }

      if (publicationCase) {
        assert.equal(readFileSync(join(itemsDir, `${ITEM_NUMBER}.md`), "utf8"), priorMarkdown);
        const report = readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8");
        if (publicationCase.currentPolicy)
          assert.match(report, /^publication_policy: record_comment_only$/m);
        else assert.doesNotMatch(report, /^publication_policy:/m);
        assert.equal(startCommentCalls, 0);
        if (publicationCacheMiss) {
          assert.equal(hydrationCalls, 1);
          assert.equal(generationCalls, 1);
          assert.equal(cachedCompletions, 0);
          assert.equal(checkoutInspectionCalls, 0);
          assert.match(report, /Fresh Codex review/);
          assert.doesNotMatch(report, /Cached review|^review_cache_hit: true$/m);
          const metrics = JSON.parse(
            readFileSync(join(artifactDir, "review-cache-metrics.json"), "utf8"),
          );
          assert.equal(metrics.structural_cache_hits, 0);
          assert.equal(metrics.content_cache_hits, 0);
          assert.equal(metrics.hydrations, 1);
          return;
        }
        assert.match(report, /Cached review/);
      }

      if (targetDriftExpired) {
        assert.equal(hydrationCalls, 1);
        assert.equal(generationCalls, 1);
        assert.equal(cachedCompletions, 0);
        assert.match(
          readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
          /Fresh Codex review/,
        );
        const metrics = JSON.parse(
          readFileSync(join(artifactDir, "review-cache-metrics.json"), "utf8"),
        );
        assert.equal(metrics.content_cache_hits, 0);
        return;
      }
      if (isPullRequest) {
        assert.equal(hydrationCalls, 1);
        assert.equal(generationCalls, 1);
        assert.equal(cachedCompletions, 0);
        if (invalidProofPrior) {
          assert.doesNotMatch(
            readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
            /command_proof_only|Cached review/,
          );
          assert.match(
            readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
            /New code blocker/,
          );
        }
        assert.match(
          readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
          /Fresh Codex review/,
        );
        assert.match(
          readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
          /^review_status: complete$/m,
        );
        assert.equal(existsSync(join(artifactDir, "failure-diagnostics")), false);
        assert.equal(existsSync(join(artifactDir, "review-trees", String(ITEM_NUMBER))), false);
        if (cacheRecovery) {
          assert.equal(reviewTreeAttempts, 2);
          assert.equal(reviewTreeCleanupCalls, 2);
          assert.equal(checkoutInspectionCalls, 0);
          assert.ok(structuralFetches >= 2);
          const metrics = JSON.parse(
            readFileSync(join(artifactDir, "review-cache-metrics.json"), "utf8"),
          );
          assert.equal(metrics.structural_cache_hits, 0);
          assert.equal(metrics.content_cache_hits, 0);
          assert.equal(metrics.hydrations, 1);
        }
        return;
      }
      assert.equal(hydrationCalls, hydrated ? 1 : 0);
      assert.equal(generationCalls, 0);
      assert.equal(startCommentCalls, 0);
      if (untimed) {
        assert.equal(checkoutInspectionCalls, 1);
        assert.match(
          readFileSync(join(artifactDir, `${ITEM_NUMBER}.md`), "utf8"),
          /^local_checkout_access: verified$/m,
        );
        return;
      }
      assert.ok(structuralFetches >= 2);
      assert.equal(cachedCompletions, 1);
      assert.equal(checkoutInspectionCalls, 1);
      const inspectedContext = JSON.parse(inspectedPrompt);
      if (hydrated && isPullRequest) {
        assert.equal(inspectedContext.pullFiles[0].filename, "value.ts");
        assert.equal(Object.hasOwn(inspectedContext.pullFiles[0], "patch"), false);
        assert.equal(context.pullFiles?.[0]?.patch, patch);
      }
      assert.equal(
        hydrated ? inspectedContext.issue.body : inspectedContext.title,
        hydrated ? fixtureQuote : `Scheduled cache proof. ${fixtureQuote}`,
      );
      assert.equal(context.issue.body, fixtureQuote);
      assert.equal(item.title, `Scheduled cache proof. ${fixtureQuote}`);
      const carriedReportPath = join(artifactDir, `${ITEM_NUMBER}.md`);
      assert.equal(existsSync(carriedReportPath), true);
      const carriedReport = readFileSync(carriedReportPath, "utf8");
      assert.match(carriedReport, /^local_checkout_access: verified$/m);
      if (targetDrift) {
        // The carried verdict still names the target commit that was actually reviewed,
        // and its structural anchor cannot let the 14-day structural stage reuse it.
        assert.match(carriedReport, new RegExp(`^main_sha: ${REVIEWED_TARGET_SHA}$`, "m"));
        assert.match(
          carriedReport,
          new RegExp(`^review_structural_target_head_sha: ${REVIEWED_TARGET_SHA}$`, "m"),
        );
      }
      assert.match(carriedReport, /^local_checkout_access_source: runner_preflight_v1$/m);
      assert.match(carriedReport, new RegExp(`^review_lease_owner: ${LEASE_OWNER}$`, "m"));
      assert.match(
        carriedReport,
        new RegExp(`^review_lease_comment_id: ${LEASE_COMMENT_ID}$`, "m"),
      );
      const metrics = JSON.parse(
        readFileSync(join(artifactDir, "review-cache-metrics.json"), "utf8"),
      );
      assert.equal(metrics.structural_cache_hits, hydrated ? 0 : 1);
      assert.equal(metrics.content_cache_hits, hydrated ? 1 : 0);
      assert.equal(metrics.hydrations, hydrated ? 1 : 0);
    } finally {
      try {
        for (const privateRoot of privateReviewRoots) {
          assert.equal(
            existsSync(privateRoot),
            settlementFailure,
            "only uncertain acquisition retains its private sibling root",
          );
        }
        assert.equal(existsSync(join(target, "value.ts")), true, "sibling target remains intact");
        if (localIssue) {
          assert.equal(git("worktree", "list", "--porcelain"), callerWorktrees);
          assert.equal(readFileSync(join(target, "AGENTS.override.md"), "utf8"), "caller only");
        }
      } finally {
        if (settlementFailure)
          for (const privateRoot of privateReviewRoots)
            rmSync(dirname(privateRoot), { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
}

for (const scenario of scheduledScenarios) testScheduledCacheScenario(scenario);

for (const scenario of ["changed-pr-clean", "structural-clean", "content-clean"]) {
  testScheduledCacheScenario(scenario, undefined, undefined, { local: true });
  testScheduledCacheScenario(scenario, undefined, undefined, { local: true, missing: true });
  testScheduledCacheScenario(scenario, undefined, undefined, { local: false });
  testScheduledCacheScenario(scenario, undefined, undefined, {
    local: false,
    missing: true,
    hostedPrior: true,
  });
  testScheduledCacheScenario(scenario, undefined, undefined, {
    local: false,
    stale: true,
    hostedPrior: true,
  });
  testScheduledCacheScenario(scenario, undefined, undefined, { local: true, hostedPrior: true });
}
for (const fallback of ["missing", "empty", "existing", "opted-out"] as const) {
  testScheduledCacheScenario("changed-pr-codex-failure", undefined, undefined, {
    local: true,
    fallback,
  });
}
testScheduledCacheScenario("changed-pr-clean", undefined, undefined, {
  local: true,
  noLocalHistory: true,
});
testScheduledCacheScenario("changed-pr-clean", undefined, undefined, {
  local: true,
  metadata: true,
});
testScheduledCacheScenario("changed-pr-clean", undefined, undefined, {
  local: false,
  metadata: true,
});

for (const retention of ["none", "summary", "debug"] as const) {
  testScheduledCacheScenario("changed-pr-clean", undefined, {
    surface: "media",
    retention,
    localOnly: true,
  });
  testScheduledCacheScenario("changed-pr-clean", undefined, {
    surface: "report",
    retention,
    localOnly: true,
  });
}
testScheduledCacheScenario("changed-pr-clean", undefined, {
  surface: "cumulative",
  retention: "none",
  localOnly: true,
});
testScheduledCacheScenario("fresh-issue-clean", undefined, {
  surface: "report",
  retention: "none",
  localOnly: true,
});
testScheduledCacheScenario("changed-pr-clean", undefined, {
  surface: "history",
  retention: "debug",
  localOnly: true,
});
for (const scenario of ["structural-clean", "content-clean", "changed-pr-clean"]) {
  testScheduledCacheScenario(scenario, undefined, {
    surface: "report",
    retention: "debug",
    localOnly: false,
  });
}
testScheduledCacheScenario("changed-pr-clean", undefined, {
  surface: "metadata",
  retention: "debug",
  localOnly: false,
});

for (const path of ["structural-clean", "content-clean"]) {
  for (const currentPolicy of [undefined, "record_comment_only"] as const) {
    for (const cached of [
      { name: "ordinary", header: "" },
      { name: "restricted", header: "publication_policy: record_comment_only\n" },
      { name: "unknown", header: "publication_policy: future_policy\n" },
      {
        name: "ambiguous",
        header:
          "publication_policy: record_comment_only\npublication_policy: record_comment_only\n",
      },
    ]) {
      const current = currentPolicy ? "restricted" : "ordinary";
      testScheduledCacheScenario(path, {
        name: `${cached.name} to ${current}`,
        cachedPolicy: cached.header,
        currentPolicy,
        compatible: cached.name === current,
      });
    }
  }
}

for (const path of ["structural-clean", "content-clean"]) {
  testScheduledCacheScenario(path, {
    name: "stored explicit OpenClaw pair bypasses cache with ambient model unset",
    cachedPolicy: "",
    currentPolicy: undefined,
    compatible: false,
    paired: true,
  });
}
