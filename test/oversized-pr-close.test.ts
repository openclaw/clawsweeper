import { parseDecision } from "../dist/clawsweeper.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  evaluateOversizedPullRequest,
  maxPrChangedLines,
  oversizedPullRequestDecision,
  oversizedPullRequestComment,
  parseOversizedPullRequestEvidence,
} from "../dist/clawsweeper-oversized-pr-policy.js";
import { ALLOWED_REASONS } from "../dist/clawsweeper-policy.js";
import { closeReasonsArg, closeReasonEnabled } from "../dist/clawsweeper-item-policy.js";
import { PR_AUTO_CLOSE_EXEMPT_LABEL_NAMES } from "../dist/repair/exact-review-guard-labels.js";
import {
  closeDecision,
  promotionGhMock,
  runApplyDecisionsForTest,
  withApplyTestWorkspace,
  withMockGh,
} from "./helpers.ts";
import {
  DEFERRED_CONTINUATION_SCENARIOS,
  PENDING_TRANSFER_SCENARIOS,
  deferredContinuationClaim,
  pendingTransferClaim,
  type DeferredContinuationScenario,
} from "./exact-review-deferred-publication-fixture.ts";

const size = {
  additions: 45791,
  deletions: 120895,
  changedFiles: 2747,
  threshold: 50000,
  head: "b".repeat(40),
};
const pull = {
  number: 141913,
  title: "Synthetic size policy PR",
  body: "Synthetic size policy body",
  comments: 0,
  review_comments: 0,
  state: "open",
  locked: false,
  additions: size.additions,
  deletions: size.deletions,
  changed_files: size.changedFiles,
  head: { sha: size.head },
  base: { ref: "main", sha: "a".repeat(40) },
  user: { login: "synthetic-owner" },
  author_association: "OWNER",
  draft: true,
  created_at: "2026-02-01T00:00:00Z",
  updated_at: "2026-05-01T00:00:00Z",
  labels: ["status: 👀 ready for maintainer look", "bug"],
};

test("oversized PR predicate boundaries, missing metadata, exemptions and threshold configuration", () => {
  for (const total of [49999, 50000, 50001]) {
    assert.equal(
      evaluateOversizedPullRequest({ ...size, additions: total, deletions: 0 }).admitted,
      total <= 50000,
    );
  }
  for (const key of ["additions", "deletions", "changedFiles", "head"]) {
    assert.equal(evaluateOversizedPullRequest({ ...size, [key]: undefined }).admitted, true);
  }
  for (const label of [...PR_AUTO_CLOSE_EXEMPT_LABEL_NAMES, "size: accepted-large"]) {
    assert.equal(
      evaluateOversizedPullRequest({ ...size, labels: [{ name: ` ${label.toUpperCase()} ` }] })
        .admitted,
      true,
    );
  }
  for (const invalid of [undefined, "", "0", "-1", "1.5", "NaN", "1e5", "9007199254740992"]) {
    assert.equal(maxPrChangedLines({ CLAWSWEEPER_MAX_PR_CHANGED_LINES: invalid }), 50000);
  }
  assert.equal(maxPrChangedLines({ CLAWSWEEPER_MAX_PR_CHANGED_LINES: "12345" }), 12345);
  assert.equal(evaluateOversizedPullRequest({ ...size, threshold: 200000 }).admitted, true);
  assert.equal(ALLOWED_REASONS.has("oversized_pull_request"), true);
  assert.equal(closeReasonEnabled("oversized_pull_request", closeReasonsArg("all")), true);
  // The host synthesizes oversized closes; the model cannot choose this reason.
  const schema = JSON.parse(readFileSync("schema/clawsweeper-decision.schema.json", "utf8"));
  assert.ok(!schema.properties.closeReason.enum.includes("oversized_pull_request"));
  const storedDecision = closeDecision({
    closeReason: "oversized_pull_request",
    nextStep: { kind: "none", text: "" },
  });
  assert.equal(
    parseDecision(JSON.parse(JSON.stringify(storedDecision))).closeReason,
    "oversized_pull_request",
  );
  for (const threshold of [undefined, null, 0, -1, "50000", 1.5]) {
    assert.equal(parseOversizedPullRequestEvidence({ ...size, threshold }), null);
  }
  const decision = oversizedPullRequestDecision(size);
  assert.deepEqual(
    parseOversizedPullRequestEvidence(JSON.stringify(decision.oversizedPullRequest)),
    size,
  );
  assert.equal(decision.localCheckoutAccess, undefined);
  assert.ok(oversizedPullRequestComment(size).split(/\s+/).length <= 120);
  assert.match(
    decision.closeComment,
    /166,686 lines \(45,791 added, 120,895 removed\) across 2,747 files/,
  );
});

// The verified request a maintainer comment admits, as the queue's in-place
// source-drift requeue carries it, and as a requeue that found no queued request.
const requestContinuation = {
  sourceAction: "source_drift_requeue",
  supersedesInProgress: true,
  commandStatusMarker: `<!-- clawsweeper-command-status:${pull.number}:re_review:command-1 -->`,
  sourceCommentId: 1,
  sourceCommentUpdatedAt: "2026-05-01T00:00:00Z",
  commandBodyDigest: "a".repeat(64),
  commandOrigin: "hosted_webhook",
  sourceCommentVerified: true,
};
const { sourceCommentVerified: _verified, ...finishedRequestRequeue } = requestContinuation;
const exactDecisions: Record<string, unknown> = {
  "exact-close-request-continuation": requestContinuation,
  "exact-close-finished-request": finishedRequestRequeue,
};
// The decision the real queue hands the review job after a deferred publisher's
// source-drift requeue: open while the request's publication is held, and the
// stripped copies once it was answered, replaced, or its lease was lost.
const heldScenarios = Object.keys(
  DEFERRED_CONTINUATION_SCENARIOS,
) as DeferredContinuationScenario[];
for (const scenario of heldScenarios) {
  exactDecisions[`exact-close-held-${scenario}`] = (
    await deferredContinuationClaim(scenario, pull.number)
  ).claimed;
}
const revokedHeldScenarios = heldScenarios
  .filter((scenario) => scenario !== "open")
  .map((scenario) => `exact-close-held-${scenario}`);
// The same requeue meeting an organic review already pending for the item: the
// review takes over a current request, and stays organic for every other case.
for (const scenario of PENDING_TRANSFER_SCENARIOS) {
  exactDecisions[`exact-close-pending-${scenario}`] = (
    await pendingTransferClaim(scenario, pull.number)
  ).claimed;
}
const revokedPendingScenarios = PENDING_TRANSFER_SCENARIOS.filter(
  (scenario) => scenario !== "open",
).map((scenario) => `exact-close-pending-${scenario}`);

for (const scenario of [
  "disabled",
  "comments-only",
  "reason-disabled",
  "missing-metadata",
  "dry-run",
  "close",
  "exact-close",
  "exact-close-existing-proposal",
  "exact-close-existing-proposal-close-quota",
  "exact-close-interrupted-removal",
  "exact-close-request-continuation",
  "exact-close-finished-request",
  ...heldScenarios.map((scenario) => `exact-close-held-${scenario}`),
  ...PENDING_TRANSFER_SCENARIOS.map((scenario) => `exact-close-pending-${scenario}`),
  "durable-missing-lease",
  "durable-reserved-lease",
  "under-limit",
  "issue-only-raised-limit",
  "issue-only-rate-limit",
  "pending-removal-retry",
  "exempt",
  "head-drift",
  "late-under-limit",
  "late-exempt",
  "late-body",
  "late-human-comment",
  "close-error",
  "stale-label-readback",
  "failed-label-readback",
  "failed-label-guard",
  "failed-label-auth",
  "failed-label-permission",
  "failed-label-budget",
  "failed-label-readback-budget",
  "confirmed-label-receipt",
  "failed-label-readback-rate-limit",
  "failed-label-metadata-sync-rate-limit",
  "failed-proposal-readback-rate-limit",
  "failed-final-readback-rate-limit",
  "failed-final-metadata-rate-limit",
  "notice-error",
] as const) {
  test(`built review and apply size policy: ${scenario}`, () => {
    const cleanupFailure =
      scenario.endsWith("label-readback") ||
      scenario.startsWith("failed-label-") ||
      scenario === "failed-proposal-readback-rate-limit" ||
      scenario === "failed-final-readback-rate-limit" ||
      scenario === "failed-final-metadata-rate-limit";
    const labelBudget = scenario.endsWith("-budget") || scenario.endsWith("-rate-limit");
    const closeQuota = scenario === "exact-close-existing-proposal-close-quota";
    const metadataOnlySync = scenario === "failed-label-metadata-sync-rate-limit";
    const confirmedReceipt = scenario === "confirmed-label-receipt";
    const unconfirmedRemoval =
      scenario === "failed-label-guard" ||
      scenario === "failed-label-readback" ||
      scenario === "stale-label-readback";
    const pendingRetry = scenario === "pending-removal-retry";
    withApplyTestWorkspace(join(process.env.TMPDIR || "/tmp", "oversized-pr-"), (workspace) => {
      const admissionPath = join(workspace.root, "admission.json");
      const reservedAt = new Date(Date.now() - 10_000).toISOString();
      const lease = {
        id: 5602217053,
        body: `Review started.\n\n<!-- clawsweeper-review-status:started item=${pull.number} sha=${size.head} started_at=${reservedAt} lease_expires_at=${new Date(Date.now() + 600_000).toISOString()} owner=reserved v=1 -->\n<!-- clawsweeper-review-lease item=${pull.number} -->`,
        user: { login: "clawsweeper[bot]" },
        created_at: reservedAt,
        updated_at: reservedAt,
      };
      writeFileSync(
        admissionPath,
        JSON.stringify({
          repo: "openclaw/openclaw",
          pull: {
            ...pull,
            comments:
              scenario === "durable-reserved-lease"
                ? 2
                : scenario === "durable-missing-lease"
                  ? 1
                  : 0,
            updated_at: scenario === "durable-reserved-lease" ? reservedAt : pull.updated_at,
          },
          observedAt: new Date().toISOString(),
        }),
      );
      const calls = join(workspace.root, "calls.log");
      const commandLog = join(workspace.root, "commands.log");
      writeFileSync(commandLog, "");
      const previousLimit = process.env.CLAWSWEEPER_MAX_PR_CHANGED_LINES;
      const previousGate = process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED;
      const previousDecision = process.env.EXACT_REVIEW_DECISION;
      process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED =
        scenario === "disabled" || scenario === "missing-metadata" ? "false" : "true";
      try {
        withMockGh(
          workspace.root,
          'throw new Error("review must not call GitHub after admission handoff")',
          () => {
            execFileSync(
              process.execPath,
              [
                "dist/clawsweeper.js",
                "review",
                "--target-repo",
                "openclaw/openclaw",
                "--item-number",
                String(pull.number),
                "--pr-admission-file",
                admissionPath,
                "--artifact-dir",
                workspace.itemsDir,
                "--skip-start-comment",
                ...(scenario === "durable-reserved-lease"
                  ? ["--review-lease-owner", "reserved", "--review-lease-comment-id", "5602217053"]
                  : []),
              ],
              { stdio: "pipe" },
            );
          },
        );
        const report = join(workspace.itemsDir, `${pull.number}.md`);
        const markdown = readFileSync(report, "utf8");
        assert.match(markdown, /action_taken: proposed_close/);
        assert.match(markdown, /review_model: none/);
        assert.match(markdown, /local_checkout_access: unverified/);
        assert.match(markdown, /oversized_pull_request: /);
        if (scenario === "missing-metadata") {
          writeFileSync(report, markdown.replace(/^oversized_pull_request: .*\n/m, ""));
        }
        let mock = promotionGhMock({
          number: pull.number,
          title: pull.title,
          body: pull.body,
          draft: pull.draft,
          trackCommentActivity: true,
          trackLabelActivity: scenario !== "stale-label-readback",
          itemUpdatedAt: scenario === "durable-reserved-lease" ? reservedAt : pull.updated_at,
          comment: "",
          comments: scenario.startsWith("durable-")
            ? [
                {
                  id: 9000 + pull.number,
                  body: `Prior durable review\n\n<!-- clawsweeper-review-version item=${pull.number} reviewed_at=2026-05-01T00:00:00Z sha=${size.head} source_revision=${"a".repeat(64)} lease_owner=previous lease_comment_id=5602217052 v=1 -->\n\n<!-- clawsweeper-review item=${pull.number} -->`,
                  user: { login: "clawsweeper[bot]" },
                  created_at: "2026-05-01T00:00:00Z",
                  updated_at: "2026-05-01T00:00:00Z",
                },
                ...(scenario === "durable-reserved-lease" ? [lease] : []),
              ]
            : [],
          commentsAfterCommentWrite:
            scenario === "late-human-comment"
              ? [
                  {
                    id: 777,
                    body: "Human follow-up",
                    user: { login: "human" },
                    created_at: "2026-05-01T02:00:00Z",
                    updated_at: "2026-05-01T02:00:00Z",
                  },
                ]
              : undefined,
          labels: scenario === "exempt" ? ["size: accepted-large"] : pull.labels,
          authorAssociation: "OWNER",
          headSha: scenario === "head-drift" ? "c".repeat(40) : size.head,
          changedFiles: size.changedFiles,
          additions: scenario === "under-limit" ? 49999 : size.additions,
          deletions: scenario === "under-limit" ? 0 : size.deletions,
          pullAfterCommentWrite:
            scenario === "late-body"
              ? { body: "Human edited the PR body" }
              : scenario === "late-under-limit"
                ? { additions: 49999, deletions: 0 }
                : scenario === "late-exempt"
                  ? { labels: ["size: accepted-large"] }
                  : {},
          commandLogPath: commandLog,
          commentWriteLogPath: calls,
          commentWriteErrorAfterClose:
            scenario === "notice-error" ? "synthetic notice update rejection" : "",
          closeCommandLogPath: calls,
          closeCommandError: scenario === "close-error" ? "synthetic close rejection" : "",
        });
        if (
          scenario === "failed-label-auth" ||
          scenario === "failed-label-permission" ||
          scenario === "failed-label-budget" ||
          metadataOnlySync
        ) {
          mock = `{
            if (process.argv.includes("--remove-label")) {
              console.error(${JSON.stringify(
                metadataOnlySync
                  ? "gh: API rate limit exceeded; retry-after: 60 (HTTP 403)"
                  : labelBudget
                    ? "gh: Bad gateway (HTTP 502)"
                    : scenario === "failed-label-permission"
                      ? "gh: Resource not accessible by integration (HTTP 403)"
                      : "gh: Requires authentication (HTTP 401)",
              )});
              process.exit(1);
            }
          }
${mock}`;
        }
        if (
          scenario === "failed-label-readback-budget" ||
          confirmedReceipt ||
          scenario === "failed-label-readback-rate-limit"
        ) {
          const endpoint = confirmedReceipt ? "issues" : "pulls";
          mock = `{
            const fs = require("node:fs");
            if (fs.existsSync(${JSON.stringify(commandLog)}) &&
                fs.readFileSync(${JSON.stringify(commandLog)}, "utf8").includes("--remove-label") &&
                process.argv.includes("repos/openclaw/openclaw/${endpoint}/${pull.number}")) {
              console.error(${JSON.stringify(
                scenario === "failed-label-readback-rate-limit"
                  ? "gh: API rate limit exceeded; retry-after: 60 (HTTP 403)"
                  : "gh: Bad gateway (HTTP 502)",
              )});
              process.exit(1);
            }
          }
${mock}`;
        }
        if (
          scenario === "failed-proposal-readback-rate-limit" ||
          scenario === "failed-final-readback-rate-limit" ||
          scenario === "failed-final-metadata-rate-limit"
        ) {
          const marker = scenario.startsWith("failed-final-")
            ? "^labels_synced_at:"
            : '"ownedCommentId":\\d+';
          const endpoint =
            scenario === "failed-final-readback-rate-limit"
              ? `issues/${pull.number}/timeline`
              : `pulls/${pull.number}`;
          mock = `{
            const fs = require("node:fs");
            if (new RegExp(${JSON.stringify(marker)}, "m").test(fs.readFileSync(${JSON.stringify(report)}, "utf8")) &&
                process.argv.some((arg) => arg.startsWith("repos/openclaw/openclaw/${endpoint}"))) {
              console.error("gh: API rate limit exceeded; retry-after: 60 (HTTP 403)");
              process.exit(1);
            }
          }
${mock}`;
        }
        if (scenario === "failed-label-readback" || scenario === "failed-label-guard") {
          const failurePath = scenario === "failed-label-guard" ? report : commandLog;
          const failureMarker =
            scenario === "failed-label-guard" ? '"ownedLabelRemoval":' : "--remove-label";
          mock = `{
            const fs = require("node:fs");
            if (fs.existsSync(${JSON.stringify(failurePath)}) &&
                fs.readFileSync(${JSON.stringify(failurePath)}, "utf8").includes(${JSON.stringify(failureMarker)}) &&
                process.argv.includes("repos/openclaw/openclaw/pulls/${pull.number}")) {
              console.error("synthetic label readback failure");
              process.exit(1);
            }
          }
${mock}`;
        }
        if (scenario === "exact-close" || scenario === "exact-close-interrupted-removal") {
          if (scenario === "exact-close")
            writeFileSync(join(workspace.root, "stale-initial-labels"), "pending");
          mock = `{
            const fs = require("node:fs");
            const staleRead = ${JSON.stringify(join(workspace.root, "stale-initial-labels"))};
            if (fs.existsSync(staleRead) &&
                process.argv.includes("repos/openclaw/openclaw/issues/${pull.number}")) {
              fs.unlinkSync(staleRead);
              const log = console.log;
              console.log = (value) => log(JSON.stringify({
                ...JSON.parse(value), labels: ${JSON.stringify(scenario === "exact-close" ? ["bug"] : pull.labels)},
              }));
            }
          }
${mock}`;
        }
        if (pendingRetry) {
          mock = `{
            if (process.argv.some((arg) => arg.includes("/issues/${pull.number}/timeline"))) {
              const log = console.log;
              console.log = (value) => log(JSON.stringify(JSON.parse(value).filter((entry) => entry.event !== "unlabeled")));
            }
          }
${mock}`;
        }
        if (scenario === "issue-only-rate-limit") {
          mock = `{
            const fs = require("node:fs");
            const headRead = ${JSON.stringify(join(workspace.root, "initial-head-read"))};
            if (process.argv.includes("repos/openclaw/openclaw/pulls/${pull.number}")) {
              if (fs.existsSync(headRead)) {
                console.error("gh: API rate limit exceeded; retry-after: 60 (HTTP 403)");
                process.exit(1);
              }
              fs.writeFileSync(headRead, "head lookup completed");
            }
          }
${mock}`;
        }
        if (exactDecisions[scenario]) {
          process.env.EXACT_REVIEW_DECISION = JSON.stringify(exactDecisions[scenario]);
        }
        withMockGh(workspace.root, mock, () => {
          if (scenario === "issue-only-raised-limit")
            process.env.CLAWSWEEPER_MAX_PR_CHANGED_LINES = "200000";
          const apply = (extraArgs: string[] = []) =>
            runApplyDecisionsForTest({
              ...workspace,
              targetRepo: "openclaw/openclaw",
              extraArgs: [
                "--apply-kind",
                scenario.startsWith("issue-only-") ? "issue" : "all",
                "--processed-limit",
                "3",
                ...(scenario === "dry-run" ? ["--dry-run"] : []),
                "--event-apply-proof",
                ...(scenario === "comments-only" ? ["--sync-comments-only"] : []),
                ...(scenario === "reason-disabled"
                  ? ["--apply-close-reasons", "duplicate_or_superseded"]
                  : []),
                "--skip-dashboard",
                "--item-number",
                String(pull.number),
                "--min-age-minutes",
                "0",
                ...(scenario.startsWith("exact-close") ? ["--exact-event-publication"] : []),
                ...(labelBudget || confirmedReceipt ? ["--max-runtime-ms", "15000"] : []),
                ...(labelBudget || closeQuota || unconfirmedRemoval || pendingRetry
                  ? ["--cursor-trace", join(workspace.root, "cursor.json")]
                  : []),
                ...extraArgs,
              ],
            });
          if (
            scenario === "exact-close-existing-proposal" ||
            closeQuota ||
            scenario === "exact-close-interrupted-removal"
          ) {
            apply(["--processed-limit", "1"]);
            assert.ok(
              existsSync(report),
              "the published proposal stays open at the processed limit",
            );
            const saved = readFileSync(report, "utf8");
            const receipt = JSON.parse(saved.match(/^oversized_activity_receipt: (.+)$/m)![1]!);
            if (scenario === "exact-close-existing-proposal" || closeQuota) {
              // Recreate a proposal published before readiness cleanup was implemented.
              delete receipt.ownedLabelRemoval;
              unlinkSync(join(workspace.root, `label-state-${pull.number}.json`));
            } else {
              // Recreate the persisted pre-write intent after the write but before readback.
              delete receipt.ownedLabelRemoval.event;
              writeFileSync(join(workspace.root, "stale-initial-labels"), "pending");
            }
            writeFileSync(
              report,
              saved
                .replace(
                  /^oversized_activity_receipt: .+$/m,
                  "oversized_activity_receipt: " + JSON.stringify(receipt),
                )
                .replace(/^labels: .+$/m, "labels: " + JSON.stringify(pull.labels))
                .replace(/^(labels_synced_at|automation_item_updated_at): .*\n/gm, ""),
            );
          }
          if (metadataOnlySync) {
            apply(["--processed-limit", "1"]);
            const saved = readFileSync(report, "utf8");
            assert.match(saved, /^review_comment_sha256:/m);
            writeFileSync(
              report,
              saved.replace(
                /^review_comment_sha256: .+$/m,
                `review_comment_sha256: "${"0".repeat(64)}"`,
              ),
            );
            writeFileSync(calls, "");
            writeFileSync(commandLog, "");
          }
          if (pendingRetry) apply(["--processed-limit", "1"]);
          if (scenario === "close-error") assert.throws(apply);
          else if (closeQuota) apply(["--limit", "0"]);
          else
            apply(
              (cleanupFailure || confirmedReceipt || pendingRetry) &&
                !scenario.startsWith("failed-final-")
                ? ["--processed-limit", "1"]
                : [],
            );
        });
        const result = existsSync(workspace.reportPath)
          ? JSON.parse(readFileSync(workspace.reportPath, "utf8"))
          : [];
        if (existsSync(commandLog))
          assert.doesNotMatch(
            readFileSync(commandLog, "utf8"),
            /\/pulls\/141913\/(files|commits)|check-runs|git\/blobs/,
          );
        if (cleanupFailure) {
          const saved = readFileSync(report, "utf8");
          const itemResults = result.filter((entry: any) => entry.number === pull.number);
          assert.equal(
            itemResults.length,
            1,
            "the published proposal consumes only one processed slot",
          );
          if (!labelBudget) assert.equal(result.length, 1);
          assert.deepEqual(
            JSON.parse(saved.match(/^labels: (.+)$/m)![1]!),
            scenario.startsWith("failed-final-") ? ["bug"] : pull.labels,
          );
          if (scenario.startsWith("failed-final-")) assert.match(saved, /^labels_synced_at:/m);
          else assert.doesNotMatch(saved, /^labels_synced_at:/m);
          assert.equal(itemResults[0].action, labelBudget ? "skipped_runtime_budget" : "kept_open");
          if (labelBudget || unconfirmedRemoval) {
            assert.deepEqual(
              JSON.parse(readFileSync(join(workspace.root, "cursor.json"), "utf8"))
                .examined_item_numbers,
              [],
            );
          } else assert.match(itemResults[0].reason, /label removal|revalidation failed/);
          if (labelBudget) {
            assert.match(
              itemResults[0].reason,
              metadataOnlySync
                ? /recorded existing durable comment metadata/
                : /updated durable Codex review comment/,
            );
            if (metadataOnlySync) assert.equal(itemResults[0].commentMutationOccurred, undefined);
          } else assert.equal(itemResults[0].commentMutationOccurred, true);
          assert.equal(itemResults[0].durableReviewSynced, true);
          assert.match(saved, /review_comment_id:/);
        }
        if (pendingRetry || scenario === "issue-only-rate-limit") {
          const itemResults = result.filter((entry: any) => entry.number === pull.number);
          assert.equal(itemResults.length, 1);
          assert.equal(
            itemResults[0].action,
            pendingRetry ? "kept_open" : "skipped_runtime_budget",
          );
          assert.deepEqual(
            JSON.parse(readFileSync(join(workspace.root, "cursor.json"), "utf8"))
              .examined_item_numbers,
            [],
          );
          if (pendingRetry) {
            const receipt = JSON.parse(
              readFileSync(report, "utf8").match(/^oversized_activity_receipt: (.+)$/m)![1]!,
            );
            assert.equal(receipt.ownedLabelRemoval.event, undefined);
          }
        }
        if (confirmedReceipt) {
          const saved = readFileSync(report, "utf8");
          assert.equal(result.length, 1);
          assert.equal(result[0].action, "review_comment_synced");
          assert.deepEqual(JSON.parse(saved.match(/^labels: (.+)$/m)![1]!), ["bug"]);
          assert.match(saved, /^labels_synced_at:/m);
          const receipt = JSON.parse(saved.match(/^oversized_activity_receipt: (.+)$/m)![1]!);
          assert.equal(receipt.ownedLabelRemoval.event.event, "unlabeled");
        }
        if (closeQuota) {
          assert.deepEqual(
            JSON.parse(
              readFileSync(join(workspace.root, `label-state-${pull.number}.json`), "utf8"),
            ).labels,
            ["bug"],
          );
          assert.equal(result.length, 1, "label-only cleanup must appear once in the apply result");
          assert.equal(result[0].action, "kept_open");
          assert.deepEqual(
            JSON.parse(readFileSync(join(workspace.root, "cursor.json"), "utf8"))
              .examined_item_numbers,
            [],
            "the pending close must be retried next cycle after label-only cleanup",
          );
        }
        if (scenario === "durable-missing-lease") {
          assert.ok(
            result.some(
              (entry: any) =>
                entry.action === "skipped_stale_review_comment_sync" &&
                /no durable lease identity/.test(entry.reason),
            ),
            JSON.stringify(result),
          );
        }
        if (
          ["disabled", "comments-only", "reason-disabled", "dry-run", "missing-metadata"].includes(
            scenario,
          )
        ) {
          assert.equal(result.length, 1);
          assert.equal(
            result[0].oversizedClosePolicyDeferred,
            scenario === "disabled"
              ? "close_gate_disabled"
              : scenario === "comments-only"
                ? "comments_only"
                : scenario === "reason-disabled"
                  ? "close_reason_disabled"
                  : undefined,
          );
          assert.match(readFileSync(report, "utf8"), /action_taken: proposed_close/);
          assert.equal(result[0].durableReviewSynced, undefined);
          assert.equal(result[0].commentMutationOccurred, undefined);
        }
        const mutations = existsSync(calls) ? readFileSync(calls, "utf8") : "";
        if (["dry-run", "comments-only", "disabled", "reason-disabled"].includes(scenario)) {
          assert.doesNotMatch(readFileSync(commandLog, "utf8"), /--remove-label/);
        }
        if (scenario === "issue-only-raised-limit") {
          const labelsPath = join(workspace.root, `label-state-${pull.number}.json`);
          assert.deepEqual(
            existsSync(labelsPath)
              ? JSON.parse(readFileSync(labelsPath, "utf8")).labels
              : pull.labels,
            pull.labels,
            "an obsolete oversized proposal must retain readiness under the raised live limit",
          );
        }
        if (scenario === "failed-label-guard" || scenario.startsWith("late-"))
          assert.doesNotMatch(readFileSync(commandLog, "utf8"), /--remove-label/);
        if (
          scenario === "close" ||
          scenario === "exact-close" ||
          scenario === "exact-close-existing-proposal" ||
          scenario === "exact-close-interrupted-removal" ||
          scenario === "exact-close-request-continuation" ||
          scenario === "exact-close-held-open" ||
          scenario === "exact-close-pending-open" ||
          scenario === "notice-error" ||
          scenario === "durable-reserved-lease"
        ) {
          assert.ok(
            existsSync(join(workspace.closedDir, `${pull.number}.md`)),
            JSON.stringify(result) + mutations,
          );
          assert.equal(existsSync(report), false);
          const currentComment = JSON.parse(
            readFileSync(join(workspace.root, `comment-state-${pull.number}.json`), "utf8"),
          );
          assert.match(
            currentComment.body,
            scenario === "notice-error"
              ? /ClawSweeper proposes closing this pull request/
              : /ClawSweeper closed this pull request/,
          );
          assert.doesNotMatch(currentComment.body, /did not apply/);
          const closedReport = readFileSync(join(workspace.closedDir, `${pull.number}.md`), "utf8");
          assert.deepEqual(JSON.parse(closedReport.match(/^labels: (.+)$/m)![1]!), ["bug"]);
          assert.deepEqual(
            JSON.parse(
              readFileSync(join(workspace.root, `label-state-${pull.number}.json`), "utf8"),
            ).labels,
            ["bug"],
          );
          assert.equal(
            mutations.split("\n").filter((line) => line.includes("pr close")).length,
            1,
            mutations,
          );
          assert.equal(
            mutations
              .split("\n")
              .filter((line) => line.includes("comments") && line.includes("POST")).length,
            scenario === "durable-reserved-lease" ? 0 : 1,
            mutations,
          );
        } else {
          assert.ok(existsSync(report), JSON.stringify(result));
          assert.equal(existsSync(join(workspace.closedDir, `${pull.number}.md`)), false);
          if (
            scenario.startsWith("late-") ||
            scenario === "close-error" ||
            cleanupFailure ||
            closeQuota ||
            confirmedReceipt ||
            pendingRetry
          ) {
            assert.match(readFileSync(report, "utf8"), /oversized_activity_receipt: /);
            assert.equal(
              mutations
                .split("\n")
                .filter((line) => line.includes("comments") && line.includes("POST")).length,
              metadataOnlySync ? 0 : 1,
              mutations,
            );
            if (metadataOnlySync) assert.doesNotMatch(mutations, /comments.*(?:POST|PATCH)/);
            if (scenario !== "close-error") assert.doesNotMatch(mutations, /pr close/);
            const currentComment = JSON.parse(
              readFileSync(join(workspace.root, `comment-state-${pull.number}.json`), "utf8"),
            );
            assert.match(currentComment.body, /ClawSweeper proposes closing this pull request/);
            assert.doesNotMatch(currentComment.body, /ClawSweeper closed this pull request/);
          } else assert.equal(mutations, "");
          if (
            scenario === "exact-close-finished-request" ||
            revokedHeldScenarios.includes(scenario) ||
            revokedPendingScenarios.includes(scenario)
          ) {
            assert.deepEqual(
              result.map((entry: any) => entry.action),
              ["skipped_maintainer_authored"],
            );
          }
          assert.match(readFileSync(report, "utf8"), /decision: close/);
        }
      } finally {
        if (previousLimit === undefined) delete process.env.CLAWSWEEPER_MAX_PR_CHANGED_LINES;
        else process.env.CLAWSWEEPER_MAX_PR_CHANGED_LINES = previousLimit;
        if (previousGate === undefined) delete process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED;
        else process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED = previousGate;
        if (previousDecision === undefined) delete process.env.EXACT_REVIEW_DECISION;
        else process.env.EXACT_REVIEW_DECISION = previousDecision;
      }
    });
  });
}
