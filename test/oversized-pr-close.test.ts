import { parseDecision } from "../dist/clawsweeper.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  "exact-close-request-continuation",
  "exact-close-finished-request",
  ...heldScenarios.map((scenario) => `exact-close-held-${scenario}`),
  ...PENDING_TRANSFER_SCENARIOS.map((scenario) => `exact-close-pending-${scenario}`),
  "durable-missing-lease",
  "durable-reserved-lease",
  "under-limit",
  "exempt",
  "head-drift",
  "late-under-limit",
  "late-exempt",
  "late-body",
  "late-human-comment",
  "proposal-only",
  "failed-label-guard",
  "failed-label-readback",
  "throttled-label-guard",
  "throttled-proposal-read",
  "close-error",
  "notice-error",
] as const) {
  test(`built review and apply size policy: ${scenario}`, () => {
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
      const cursor = join(workspace.root, "cursor.json");
      const labelState = join(workspace.root, `label-state-${pull.number}.json`);
      const firstRead = scenario === "throttled-proposal-read";
      const guardFailure = firstRead || scenario.endsWith("label-guard");
      const pending = guardFailure || scenario === "failed-label-readback";
      const publishOnly = pending || scenario === "proposal-only";
      const observations = join(workspace.root, "throttles.jsonl");
      const previousObservations = process.env.CLAWSWEEPER_GITHUB_RATE_LIMIT_OBSERVATION_PATH;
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
        const live = {
          number: pull.number,
          title: pull.title,
          body: pull.body,
          draft: pull.draft,
          trackCommentActivity: true,
          trackLabelActivity: true,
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
        };
        let mock = promotionGhMock(live);
        if (pending) {
          process.env.CLAWSWEEPER_GITHUB_RATE_LIMIT_OBSERVATION_PATH = observations;
          const failure = scenario.startsWith("throttled-")
            ? "gh: API rate limit exceeded; retry-after: 60 (HTTP 403)"
            : "synthetic label readback failure";
          mock = `{
            const fs = require("node:fs");
            if (process.argv.includes("repos/openclaw/openclaw/${firstRead ? "issues" : "pulls"}/${pull.number}") &&
                fs.existsSync(${JSON.stringify(join(workspace.root, `comment-state-${pull.number}.json`))}) &&
                (${guardFailure} || fs.existsSync(${JSON.stringify(labelState)}))) {
              console.error(${JSON.stringify(failure)});
              process.exit(1);
            }
          }
${mock}`;
        }
        if (exactDecisions[scenario]) {
          process.env.EXACT_REVIEW_DECISION = JSON.stringify(exactDecisions[scenario]);
        }
        const apply = (gh = mock) =>
          withMockGh(workspace.root, gh, () =>
            runApplyDecisionsForTest({
              ...workspace,
              targetRepo: "openclaw/openclaw",
              extraArgs: [
                "--apply-kind",
                "all",
                "--processed-limit",
                publishOnly ? "1" : "3",
                "--cursor-trace",
                cursor,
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
                ...(firstRead || scenario.startsWith("exact-close")
                  ? ["--exact-event-publication"]
                  : []),
              ],
            }),
          );
        if (scenario === "close-error") assert.throws(apply);
        else apply();
        const result = existsSync(workspace.reportPath)
          ? JSON.parse(readFileSync(workspace.reportPath, "utf8"))
          : [];
        if (existsSync(commandLog))
          assert.doesNotMatch(
            readFileSync(commandLog, "utf8"),
            /\/pulls\/141913\/(files|commits)|check-runs|git\/blobs/,
          );
        if (publishOnly) {
          const saved = readFileSync(report, "utf8");
          const items = result.filter((entry: any) => entry.number === pull.number);
          assert.equal(items.length, 1);
          assert.equal(items[0].durableReviewSynced, true);
          const records = join(workspace.root, "records/openclaw-openclaw/items");
          mkdirSync(records, { recursive: true });
          const selected = () => {
            writeFileSync(join(records, `${pull.number}.md`), readFileSync(report));
            return execFileSync(
              process.execPath,
              [
                resolve("dist/repair/workflow-utils.js"),
                "proposed-item-numbers",
                "--target-repo",
                "openclaw/openclaw",
              ],
              { cwd: workspace.root, encoding: "utf8" },
            );
          };
          assert.equal(selected(), pending ? String(pull.number) : "");
          if (pending) {
            assert.equal(
              items[0].action,
              scenario.startsWith("throttled-") ? "skipped_runtime_budget" : "kept_open",
            );
            assert.doesNotMatch(saved, /^labels_synced_at:/m);
            assert.deepEqual(JSON.parse(readFileSync(cursor, "utf8")).examined_item_numbers, []);
            assert.equal(existsSync(labelState), !guardFailure);
            if (scenario.startsWith("throttled-")) {
              // The read was throttled. The undispatched edit must not record a second throttle.
              assert.equal(readFileSync(observations, "utf8").trim().split("\n").length, 1);
            } else assert.equal(items[0].commentMutationOccurred, true);
            if (scenario === "failed-label-guard") {
              rmSync(join(workspace.root, `comment-read-${pull.number}`), { force: true });
              for (const change of [
                { pullAfterCommentRead: { head: {} } },
                { pullAfterCommentWrite: { additions: null } },
                { headSha: "" },
              ]) {
                apply(promotionGhMock({ ...live, ...change }));
                assert.equal(selected(), String(pull.number));
                assert.deepEqual(
                  JSON.parse(readFileSync(cursor, "utf8")).examined_item_numbers,
                  [],
                );
                assert.equal(existsSync(labelState), false);
              }
              for (const change of [
                { headSha: "c".repeat(40) },
                { labels: [...pull.labels, "size: accepted-large"] },
                { additions: 1, deletions: 0 },
              ]) {
                writeFileSync(report, saved);
                apply(promotionGhMock({ ...live, ...change }));
                assert.equal(selected(), "");
                assert.equal(existsSync(labelState), false);
              }
            }
          } else {
            assert.equal(items[0].action, "review_comment_synced");
            assert.match(saved, /^labels_synced_at:/m);
            assert.deepEqual(JSON.parse(saved.match(/^labels: (.+)$/m)![1]!), ["bug"]);
            assert.deepEqual(JSON.parse(readFileSync(labelState, "utf8")).labels, ["bug"]);
          }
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
        if (
          scenario === "close" ||
          scenario === "exact-close" ||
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
          if (!publishOnly && scenario !== "close-error")
            assert.equal(existsSync(labelState), false);
          if (publishOnly || scenario.startsWith("late-") || scenario === "close-error") {
            assert.match(readFileSync(report, "utf8"), /oversized_activity_receipt: /);
            assert.equal(
              mutations
                .split("\n")
                .filter((line) => line.includes("comments") && line.includes("POST")).length,
              1,
              mutations,
            );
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
        if (previousObservations === undefined)
          delete process.env.CLAWSWEEPER_GITHUB_RATE_LIMIT_OBSERVATION_PATH;
        else process.env.CLAWSWEEPER_GITHUB_RATE_LIMIT_OBSERVATION_PATH = previousObservations;
        if (previousGate === undefined) delete process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED;
        else process.env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED = previousGate;
        if (previousDecision === undefined) delete process.env.EXACT_REVIEW_DECISION;
        else process.env.EXACT_REVIEW_DECISION = previousDecision;
      }
    });
  });
}
