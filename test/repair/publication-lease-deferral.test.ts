import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { renderReviewStartStatusComment } from "../../dist/clawsweeper.js";
import { renderReviewCommentFromReport } from "../../dist/clawsweeper-report-comment-presentation.js";
import { createApplyGuardActivity } from "../../dist/clawsweeper-apply-guard-activity.js";
import { parseReviewHistory } from "../../dist/review-history.js";
import { reviewStartLeaseOwner } from "../../dist/clawsweeper-review-comment-leases.js";
import {
  durableReviewCausalIdentity,
  previousReviewForRender,
} from "../../dist/clawsweeper-review-comment-state.js";
import { itemSourceRevisionSha256 } from "../../dist/clawsweeper-source-revision.js";
import { createReviewedPrActivityCursor } from "../../dist/review-activity-cursor.js";
import { stableJson } from "../../dist/stable-json.js";
import {
  canonicalPullRequestClusterForTest,
  markedReviewCommentForTest,
  reportFrontMatter,
  reportWithSyncedReviewComment,
  withReviewRecord,
  withMockGh,
} from "../helpers.ts";

for (const batch of [false, true]) {
  for (const verified of [false, true]) {
    test(`publisher preserves ${verified ? "verified" : "unverified"} lease evidence in ${batch ? "batch" : "direct"} mode`, () => {
      const root = mkdtempSync(join(tmpdir(), "publication-lease-deferral-"));
      try {
        const artifacts = join(root, "artifacts/event");
        const code = join(root, "code");
        const output = join(root, "github-output");
        const mutation = join(root, "batch.json");
        const retryAt = new Date(Date.now() + 30 * 60_000).toISOString();
        mkdirSync(artifacts, { recursive: true });
        mkdirSync(join(code, "dist"), { recursive: true });
        writeFileSync(join(code, "package.json"), '{"type":"commonjs"}');
        writeFileSync(
          join(artifacts, "74.md"),
          "---\nnumber: 74\nrepository: openclaw/openclaw\ntype: issue\nreviewed_at: 2026-09-07T00:00:00Z\ndecision: keep_open\n---\nReport\n",
        );
        // Feed the real publisher its child's structured proof result; the child
        // fixture performs no GitHub mutation or canonical state publication.
        writeFileSync(
          join(code, "dist/clawsweeper.js"),
          `
const fs = require("node:fs");
const path = require("node:path");
const [command, ...args] = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
if (command === "apply-artifacts") {
  fs.mkdirSync(value("--items-dir"), { recursive: true });
  fs.copyFileSync(path.join(value("--artifact-dir"), "74.md"), path.join(value("--items-dir"), "74.md"));
} else if (command === "apply-decisions") {
  fs.mkdirSync(path.dirname(value("--report-path")), { recursive: true });
  fs.writeFileSync(value("--report-path"), JSON.stringify([{
    number: 74,
    action: "kept_open",
    reason: "same-revision review is active",
    activeReviewLeaseVerified: ${verified},
    activeReviewLeaseExpiresAt: ${JSON.stringify(retryAt)}
  }]));
} else throw new Error("unexpected fixture command: " + command);
`,
        );
        const result = spawnSync(
          process.execPath,
          [resolve("dist/repair/publish-event-result.js")],
          {
            env: {
              PATH: process.env.PATH,
              TARGET_REPO: "openclaw/openclaw",
              ITEM_NUMBER: "74",
              EXACT_REVIEW_WORK_ROOT: root,
              CLAWSWEEPER_CODE_ROOT: code,
              EXACT_EVENT_PUBLICATION: "true",
              GITHUB_OUTPUT: output,
              ...(batch ? { EXACT_REVIEW_BATCH_MUTATION_OUTPUT: mutation } : {}),
            },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        assert.equal(result.status, verified ? 0 : 1, result.stdout + result.stderr);
        const outputs = readFileSync(output, "utf8");
        assert.match(
          outputs,
          verified
            ? /^completion_kind=retryable_failure$/m
            : /^completion_kind=permanent_failure$/m,
        );
        assert.match(
          outputs,
          verified ? /^reason_code=review_lease_active$/m : /^reason_code=unknown_failure$/m,
        );
        if (verified) assert.ok(outputs.includes("retry_at=" + retryAt));
        else assert.doesNotMatch(outputs, /^retry_at=/m);
        if (batch) {
          const outcome = JSON.parse(readFileSync(mutation, "utf8"));
          if (verified)
            assert.deepEqual(outcome, {
              kind: "retryable_failure",
              reasonCode: "review_lease_active",
              retryAt,
            });
          else {
            assert.equal(outcome.kind, "permanent_failure");
            assert.equal(outcome.reasonCode, "unknown_failure");
            assert.equal(outcome.retryAt, undefined);
          }
          assert.equal(outcome.plan, undefined);
        } else assert.equal(existsSync(mutation), false);
        assert.equal(
          existsSync(join(root, ".artifacts/event-record-snapshot/candidate/items/74.md")),
          true,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

test("guarded, closed and drifted publications release the producer's review banner", (t) => {
  const root = mkdtempSync(join(tmpdir(), "guarded-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifacts = join(root, "artifacts/event");
  const code = join(root, "code");
  mkdirSync(artifacts, { recursive: true });
  mkdirSync(join(code, "dist"), { recursive: true });
  writeFileSync(join(code, "package.json"), '{"type":"commonjs"}');
  const number = "129388";
  const repo = "openclaw/openclaw";
  const owner = "github-run-46053739737-1";
  const commentId = "5442236054";
  const itemKey = `${repo}#${number}`;
  writeFileSync(
    join(artifacts, `${number}.md`),
    [
      "---",
      `number: ${number}`,
      `repository: ${repo}`,
      "type: pull_request",
      "reviewed_at: 2026-11-27T19:02:28Z",
      "item_updated_at: 2026-11-27T19:02:23Z",
      "pull_head_sha: " + "a".repeat(40),
      "item_source_revision: " + "b".repeat(64),
      `review_lease_owner: ${owner}`,
      `review_lease_comment_id: ${commentId}`,
      "action_taken: proposed_close",
      "decision: close",
      "---",
      "Oversized PR",
      "",
    ].join("\n"),
  );
  // Replay the apply outcome from the recovery run through the production publisher.
  writeFileSync(
    join(code, "dist/clawsweeper.js"),
    `
const fs = require("node:fs");
const path = require("node:path");
const [command, ...args] = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const report = ${JSON.stringify(number + ".md")};
if (command === "apply-artifacts") {
  fs.mkdirSync(value("--items-dir"), { recursive: true });
  fs.copyFileSync(path.join(value("--artifact-dir"), report), path.join(value("--items-dir"), report));
} else if (command === "apply-decisions") {
  const item = path.join(value("--items-dir"), report);
  const closed = process.env.ITEM_CLOSED === "true";
  const drifted = process.env.SOURCE_DRIFTED === "true";
  const action = drifted ? "skipped_changed_since_review" : closed ? "skipped_already_closed" : "skipped_protected_label";
  fs.writeFileSync(item, fs.readFileSync(item, "utf8").replace("action_taken: proposed_close", "action_taken: " + action));
  if (closed) {
    fs.mkdirSync(value("--closed-dir"), { recursive: true });
    fs.renameSync(item, path.join(value("--closed-dir"), report));
  }
  fs.mkdirSync(path.dirname(value("--report-path")), { recursive: true });
  fs.writeFileSync(value("--report-path"), JSON.stringify([{ number: ${number}, action, guardedOpenStateVerified: !closed && !drifted, terminalStateVerified: closed, sourceDriftVerified: drifted, reason: drifted ? "PR body changed since context capture" : "" }]));
} else if (command === "expire-review-lease") {
  fs.writeFileSync("released.json", JSON.stringify(args));
  if (process.env.CLEANUP_ERROR) throw new Error(process.env.CLEANUP_ERROR);
} else throw new Error("unexpected command: " + command);
`,
  );
  const publish = (cleanupError = "", closed = false, drifted = false) => {
    rmSync(join(root, "records"), { recursive: true, force: true });
    return spawnSync(process.execPath, [resolve("dist/repair/publish-event-result.js")], {
      env: {
        ITEM_CLOSED: String(closed),
        SOURCE_DRIFTED: String(drifted),
        CLEANUP_ERROR: cleanupError,
        PATH: process.env.PATH,
        TARGET_REPO: repo,
        ITEM_NUMBER: number,
        EXACT_REVIEW_WORK_ROOT: root,
        CLAWSWEEPER_CODE_ROOT: code,
        EXACT_EVENT_PUBLICATION: "true",
        EXACT_REVIEW_BATCH_MUTATION_OUTPUT: join(root, "outcome.json"),
        EXACT_REVIEW_BATCH_ITEM_KEY: itemKey,
        EXACT_REVIEW_BATCH_REVISION: "699",
        EXACT_REVIEW_BATCH_CLAIM_GENERATION: "1",
      },
      encoding: "utf8",
    });
  };
  const result = publish();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    JSON.parse(readFileSync(join(root, "outcome.json"), "utf8")).disposition.guardedOpenAction,
    "skipped_protected_label",
  );
  assert.ok(
    existsSync(join(root, "released.json")),
    "the guarded publication left the start banner on the old verdict",
  );
  assert.deepEqual(JSON.parse(readFileSync(join(root, "released.json"), "utf8")), [
    "--repo",
    repo,
    "--item-number",
    number,
    "--comment-id",
    commentId,
    "--release-owner",
    owner,
  ]);
  rmSync(join(root, "released.json"));
  const closed = publish("", true);
  assert.equal(closed.status, 0, closed.stderr);
  assert.ok(existsSync(join(root, "released.json")), "closed PR kept its review lease");
  rmSync(join(root, "released.json"));
  // The requeued review must not wait for this finished run's lease to expire.
  const drifted = publish("", false, true);
  assert.equal(drifted.status, 0, drifted.stdout + drifted.stderr);
  assert.equal(
    JSON.parse(readFileSync(join(root, "outcome.json"), "utf8")).disposition.requeueLatestExpected,
    true,
  );
  assert.ok(
    existsSync(join(root, "released.json")),
    "the drifted publication kept the lease that blocks its replacement review",
  );
  assert.deepEqual(JSON.parse(readFileSync(join(root, "released.json"), "utf8")), [
    "--repo",
    repo,
    "--item-number",
    number,
    "--comment-id",
    commentId,
    "--release-owner",
    owner,
  ]);
  for (const terminalSkip of ["GitHub API HTTP 404;", "HTTP 403: conversation is locked"]) {
    const skipped = publish(terminalSkip);
    assert.equal(skipped.status, 0, skipped.stderr);
  }
  const transient = publish("HTTP 503 Service Unavailable");
  assert.notEqual(transient.status, 0);
  assert.equal(
    JSON.parse(readFileSync(join(root, "outcome.json"), "utf8")).reasonCode,
    "github_transient",
  );
});

for (const scenario of [
  "ready",
  "needs proof",
  "newer verdict",
  "cleanup failure",
  "history",
  "description",
  "description newer verdict",
  "pre-label assignment",
  "native activity",
  "intake-only native activity",
  "carried history",
  "previous head assignment",
  "same head handback",
  "close proposal",
  "duplicate close proposal",
  "resolved conflict close proposal",
] as const) {
  test(`publisher retracts labels left by a PR head change during apply: ${scenario}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "publication-stale-labels-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const artifacts = join(root, "artifacts/event");
    mkdirSync(artifacts, { recursive: true });
    const number = 42;
    const sameHeadHandback = scenario === "same head handback";
    const duplicateClose = scenario === "duplicate close proposal";
    const resolvedConflict = scenario === "resolved conflict close proposal";
    const closeProposal = scenario === "close proposal" || duplicateClose || resolvedConflict;
    const repo = "openclaw/openclaw";
    const canonicalUrl = `https://github.com/${repo}/pull/${number + 1}`;
    const closeReason = duplicateClose
      ? "duplicate_or_superseded"
      : resolvedConflict
        ? "low_signal_unmergeable_pr"
        : "incoherent";
    const previousHeadAssignment = scenario === "previous head assignment";
    const carriedHistory = scenario === "carried history" || previousHeadAssignment;
    const missingProof = scenario === "needs proof" || carriedHistory || sameHeadHandback;
    const intakeOnly = scenario === "intake-only native activity";
    const head = (carriedHistory ? "b" : "a").repeat(40);
    const descriptionDrift = scenario.startsWith("description");
    const newerVerdict = scenario.endsWith("newer verdict");
    const preLabelDrift = scenario === "pre-label assignment";
    const nativeActivityOnly =
      scenario === "native activity" || intakeOnly || carriedHistory || sameHeadHandback;
    const nextHead =
      descriptionDrift || preLabelDrift || nativeActivityOnly ? head : "b".repeat(40);
    const initialLabels = [
      "human-label",
      "P2",
      ...(intakeOnly ? ["clawsweeper:intake:bug"] : []),
      ...(previousHeadAssignment || sameHeadHandback
        ? ["status: ⏳ waiting on maintainer", "proof: sufficient", "rating: 🦞 diamond lobster"]
        : []),
      ...(preLabelDrift || intakeOnly
        ? [
            "proof: sufficient",
            "rating: 🦞 diamond lobster",
            "status: 👀 ready for maintainer look",
          ]
        : []),
    ];
    const source = { title: "Review publication", body: "", labels: ["human-label", "P2"] };
    const nextDescription = "Updated description after review labels were accepted.";
    const sourceRevision = itemSourceRevisionSha256(source, [], "pull_request");
    const nextSourceRevision = itemSourceRevisionSha256(
      { ...source, body: nextDescription },
      [],
      "pull_request",
    );
    const reviewedAt = new Date(Date.now() - 120_000).toISOString();
    const headActivityAt = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const nativeReview = {
      id: 17,
      state: "COMMENTED",
      commit_id: nextHead,
      user: { login: "native-reviewer" },
      submitted_at: new Date(Date.parse(reviewedAt) + 60_000).toISOString(),
    };
    const owner = "fixture-review";
    const leaseId = 100;
    const statePath = join(root, "github.json");
    const report = withReviewRecord(
      reportFrontMatter({
        repository: repo,
        type: "pull_request",
        number,
        title: "Review publication",
        url: `https://example.test/${repo}/pull/42`,
        review_status: "complete",
        local_checkout_access: "verified",
        author: "contributor",
        author_association: "CONTRIBUTOR",
        labels: JSON.stringify(initialLabels),
        reviewed_at: reviewedAt,
        item_updated_at: reviewedAt,
        item_snapshot_hash: "snapshot-a",
        ...(descriptionDrift || preLabelDrift ? { item_source_revision: sourceRevision } : {}),
        ...(preLabelDrift
          ? {
              review_timeline_revision: createHash("sha256").update("[]").digest("hex"),
              review_human_activity_revision: createHash("sha256")
                .update(stableJson({ source: sourceRevision, timeline: [] }))
                .digest("hex"),
            }
          : {}),
        ...(closeProposal
          ? { decision: "close", close_reason: closeReason, action_taken: "proposed_close" }
          : {}),
        pull_head_sha: head,
        review_lease_owner: owner,
        review_lease_comment_id: String(leaseId),
      }),
      {
        decision: closeProposal ? "close" : "keep_open",
        closeReason: closeProposal ? closeReason : "none",
        ...(closeProposal
          ? {
              closeComment: duplicateClose
                ? `The canonical change is maintained in ${canonicalUrl}.`
                : resolvedConflict
                  ? "The useful docs note belongs in a narrow PR; this conflicted branch is mostly unrelated reference churn."
                  : "The reviewed change is too unclear to act on.",
            }
          : {}),
        ...(duplicateClose
          ? { rootCauseCluster: JSON.parse(canonicalPullRequestClusterForTest(canonicalUrl)) }
          : {}),
        triagePriority: "none",
        nextStep: { kind: "none", text: "" },
        realBehaviorProof: missingProof
          ? {
              status: "missing",
              evidenceKind: "none",
              needsContributorAction: true,
              summary: "The runtime proof is missing.",
            }
          : {
              status: "sufficient",
              evidenceKind: "terminal",
              needsContributorAction: false,
              summary: "The real runtime transcript demonstrates the change.",
            },
        prRating: {
          overallTier: resolvedConflict ? "F" : "A",
          proofTier: "A",
          patchTier: resolvedConflict ? "F" : "A",
          summary: resolvedConflict ? "Low-signal conflicted branch." : "Verified behavior.",
          nextSteps: [],
        },
        overallCorrectness: "patch is correct",
        overallConfidenceScore: 0.9,
      },
    );
    writeFileSync(join(artifacts, number + ".md"), report);
    const replacementReport = report
      .replace(head, nextHead)
      .replace(
        /^review_activity_cursor: .+$/m,
        "review_activity_cursor: " +
          createReviewedPrActivityCursor({
            reviews: scenario === "ready" || nativeActivityOnly ? [nativeReview] : [],
            inlineComments: [],
            reviewThreads: [],
          }),
      )
      .replace(
        "item_source_revision: " + sourceRevision,
        "item_source_revision: " + nextSourceRevision,
      )
      .replace("review_lease_owner: " + owner, "review_lease_owner: replacement-review")
      .replace("review_lease_comment_id: 100", "review_lease_comment_id: 500")
      .replace("reviewed_at: " + reviewedAt, "reviewed_at: " + new Date().toISOString());
    const newerBody = reportWithSyncedReviewComment(replacementReport, number).comment;
    const lease = {
      id: leaseId,
      user: { login: "clawsweeper[bot]", type: "Bot" },
      html_url: "https://example.test/lease",
      created_at: reviewedAt,
      updated_at: reviewedAt,
      body: renderReviewStartStatusComment({
        number,
        kind: "pull_request",
        title: "Review publication",
        headSha: head,
        startedAt: reviewedAt,
        leaseExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
        leaseOwner: owner,
      }),
    };
    const previousReport = report
      .replace(reviewedAt, new Date(Date.parse(reviewedAt) - 120_000).toISOString())
      .replace("review_lease_owner: " + owner, "review_lease_owner: prior-review")
      .replace("review_lease_comment_id: 100", "review_lease_comment_id: 75");
    const originHead = "a".repeat(40);
    const originReviewedAt = new Date(Date.parse(reviewedAt) - 240_000).toISOString();
    const originBody =
      carriedHistory || sameHeadHandback
        ? reportWithSyncedReviewComment(
            withReviewRecord(
              previousReport
                .replace(head, originHead)
                .replace(
                  new Date(Date.parse(reviewedAt) - 120_000).toISOString(),
                  originReviewedAt,
                ),
              {
                decision: "keep_open",
                closeReason: "none",
                nextStep: { kind: "maintainer", text: "Verify the product direction." },
                realBehaviorProof: {
                  status: "sufficient",
                  evidenceKind: "terminal",
                  needsContributorAction: false,
                  summary: "The real runtime transcript demonstrates the change.",
                },
                overallCorrectness: "patch is correct",
              },
            ),
            number,
          ).comment
        : undefined;
    const origin = originBody ? { user: lease.user, body: originBody } : undefined;
    const previousBody =
      (previousHeadAssignment || sameHeadHandback) && originBody
        ? originBody
        : markedReviewCommentForTest(
            number,
            renderReviewCommentFromReport(previousReport, "none", {
              previousReviewIdentity: previousReviewForRender(origin, number),
              previousReviewCommentBody:
                originBody ??
                reportWithSyncedReviewComment(
                  previousReport
                    .replace(head, "c".repeat(40))
                    .replace(
                      new Date(Date.parse(reviewedAt) - 120_000).toISOString(),
                      new Date(Date.parse(reviewedAt) - 240_000).toISOString(),
                    ),
                  number,
                ).comment,
              prStatusKind: carriedHistory ? "needs_proof" : "ready_for_maintainer_look",
            }),
          );
    const carriedHandoff = {
      sha: originHead,
      reviewedAt: originReviewedAt,
      kind: "waiting_on_maintainer",
    };
    if (sameHeadHandback) {
      assert.equal(durableReviewCausalIdentity(origin, number)?.assignedToMaintainer, true);
      assert.equal(durableReviewCausalIdentity(origin, number)?.headSha, head);
    }
    if (carriedHistory) {
      assert.equal(durableReviewCausalIdentity(origin, number)?.assignedToMaintainer, true);
      const previousIdentity = previousReviewForRender(
        { user: lease.user, body: previousBody },
        number,
      );
      if (previousHeadAssignment) {
        assert.equal(previousIdentity?.headSha, originHead);
        assert.equal(previousIdentity?.assignedToMaintainer, true);
        assert.equal(previousIdentity?.priorHead, undefined);
      } else {
        assert.deepEqual(previousIdentity?.priorHead, carriedHandoff);
      }
    }
    writeFileSync(
      statePath,
      JSON.stringify({
        head,
        state: "open",
        canonicalReads: 0,
        closeAttempts: 0,
        labels: initialLabels,
        timeline: preLabelDrift
          ? [
              {
                id: 98,
                event: "assigned",
                actor: { login: "maintainer" },
                assignee: { login: "triager" },
                created_at: new Date(Date.parse(reviewedAt) + 30_000).toISOString(),
              },
            ]
          : sameHeadHandback
            ? [
                {
                  event: "labeled",
                  label: { name: "status: ⏳ waiting on maintainer" },
                  actor: { login: "clawsweeper[bot]", type: "Bot" },
                  created_at: originReviewedAt,
                },
              ]
            : resolvedConflict
              ? [
                  {
                    event: "head_ref_force_pushed",
                    commit_id: head,
                    actor: { login: "contributor" },
                    created_at: headActivityAt,
                  },
                ]
              : [],
        mutations: [],
        comments: [
          lease,
          ...(scenario === "history" ||
          carriedHistory ||
          sameHeadHandback ||
          preLabelDrift ||
          intakeOnly
            ? [
                {
                  ...lease,
                  id: 300,
                  body: previousBody,
                  created_at: new Date(Date.parse(reviewedAt) - 120_000).toISOString(),
                  updated_at: new Date(Date.parse(reviewedAt) - 120_000).toISOString(),
                },
              ]
            : []),
        ],
      }),
    );
    const transport = `
const fs = require("node:fs");
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const raw = process.argv.slice(2);
const losslessRead = raw.includes("--url");
const args = losslessRead ? ["api", new URL(raw[raw.indexOf("--url") + 1]).pathname.slice(1)] : raw[0] === "--repo" ? raw.slice(2) : raw;
const endpoint = args[1] === "-i" ? args[2] : args[1];
const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
const response = (value, status = 200) => console.log((losslessRead ? "HTTP/1.1 " + status + "\\r\\nContent-Type: application/json\\r\\n\\r\\n" : "") + JSON.stringify(value));
const comments = state.comments;
const item = { number: 42, title: "Review publication", body: state.body ?? "", state: state.state, locked: false,
  created_at: "2026-04-01T00:00:00Z", updated_at: ${JSON.stringify(reviewedAt)}, author_association: "CONTRIBUTOR",
  user: { login: "contributor" }, labels: state.labels, comments: comments.length, pull_request: {},
  html_url: ${JSON.stringify(`https://example.test/${repo}/pull/42`)}, head: { sha: state.head, ref: "branch", repo: { full_name: "fork/repo" } },
  base: { sha: "c".repeat(40), ref: "main", repo: { full_name: ${JSON.stringify(repo)} } }, changed_files: 1,
  commits: 1, review_comments: 0, additions: 1, deletions: 1, draft: false, mergeable: !(${resolvedConflict} && state.head === ${JSON.stringify(head)}),
  mergeable_state: ${resolvedConflict} && state.head === ${JSON.stringify(head)} ? "dirty" : "clean" };
if (args.includes("close") || (method === "PATCH" && /\\/(issues|pulls)\\/42$/.test(endpoint))) {
  state.closeAttempts++; save(); throw new Error("unexpected close mutation");
} else if (${duplicateClose} && /\\/pulls\\/43$/.test(endpoint)) {
  state.canonicalReads++; save();
  response({ ...item, number: 43, title: "Canonical change", body: "Carries the same change.",
    html_url: ${JSON.stringify(canonicalUrl)}, state: "open", merged_at: null,
    labels: ["proof: sufficient"], head: { ...item.head, sha: "d".repeat(40) } });
} else if (args[0] === "issue" && args[1] === "edit") {
  const add = args.includes("--add-label") ? args[args.indexOf("--add-label")+1].split(",") : [];
  const remove = args.includes("--remove-label") ? args[args.indexOf("--remove-label")+1].split(",") : [];
  if (${sameHeadHandback}) for (const [event, names] of [["unlabeled", remove], ["labeled", add]]) {
    for (const name of names) state.timeline.push({ event, label: { name },
      actor: { login: "clawsweeper[bot]", type: "Bot" }, created_at: new Date().toISOString() });
  }
  state.labels = [...new Set([...state.labels.filter(label => !remove.includes(label)), ...add])];
  state.mutations.push({ kind: "labels", add, remove, labels: state.labels });
  if (add.length || (${intakeOnly} && remove.includes("clawsweeper:intake:bug"))) {
    state.head = ${JSON.stringify(nextHead)};
    if (${resolvedConflict}) state.timeline.push({ event: "head_ref_force_pushed", commit_id: state.head, actor: { login: "contributor" }, created_at: new Date().toISOString() });
    if (${scenario === "ready" || nativeActivityOnly}) state.reviews = [${JSON.stringify(nativeReview)}];
    if (${descriptionDrift}) state.body = ${JSON.stringify(nextDescription)};
    if (${newerVerdict}) {
      comments.push({ id: 300, body: ${JSON.stringify(newerBody)}, user: { login: "clawsweeper[bot]", type: "Bot" },
        html_url: "https://example.test/openclaw/openclaw/pull/42#issuecomment-300", created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    }
  }
  save(); console.log("");
} else if (args[0] === "label") { console.log(""); }
else if (/issues\\/comments\\/\\d+$/.test(endpoint)) {
  const id = Number(endpoint.split("/").pop());
  let comment = comments.find(c => c.id === id);
  if (method === "DELETE") { state.comments = comments.filter(c => c.id !== id); save(); console.log(""); }
  else if (method === "PATCH") {
    comment.body = JSON.parse(fs.readFileSync(args[args.indexOf("--input")+1],"utf8")).body;
    state.mutations.push({kind:"comment",body:comment.body}); save(); response(comment);
  } else if (comment) response(comment);
  else if (losslessRead) response({ message: "Not Found" }, 404);
  else { console.error("HTTP 404: Not Found"); process.exit(1); }
} else if (/issues\\/42\\/comments(?:\\?|$)/.test(endpoint)) {
  if (method === "POST") {
    const body = JSON.parse(fs.readFileSync(args[args.indexOf("--input")+1],"utf8")).body;
    if (${scenario === "cleanup failure"} && body.includes("stale review; fresh review needed")) {
      state.mutations.push({kind:"cleanup-failure"}); save();
      console.error("HTTP 500: Internal Server Error"); process.exit(1);
    }
    const comment = { id: 200 + state.mutations.length, body, user: {login:"clawsweeper[bot]",type:"Bot"}, html_url:"https://example.test/comment",
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    comments.push(comment); state.mutations.push({kind:"comment",body}); save(); response(comment);
  } else response(args.includes("--slurp") || args.includes("--paginate") ? [comments] : comments);
} else if (/\\/(issues|pulls)\\/42$/.test(endpoint)) response(item);
else if (/\\/pulls\\/42\\/reviews(?:\\?|$)/.test(endpoint)) response(args.includes("--slurp") || args.includes("--paginate") ? [state.reviews ?? []] : state.reviews ?? []);
else if (/timeline/.test(endpoint) && args.includes("-i")) console.log("HTTP/2 200\\n\\n" + JSON.stringify(state.timeline ?? []));
else if (/timeline/.test(endpoint)) response(args.includes("--slurp") || args.includes("--paginate") ? [state.timeline ?? []] : state.timeline ?? []);
else if (/\\/(timeline|reviews|files|commits|comments)(?:\\?|$)/.test(endpoint)) response(args.includes("--slurp") || args.includes("--paginate") ? [[]] : []);
else if (${resolvedConflict} && /actions\\/runs/.test(endpoint)) response({total_count:0,workflow_runs:[]});
else if (/check-runs/.test(endpoint)) response({total_count:0,check_runs:[]});
else if (/\\/status(?:\\?|$)/.test(endpoint)) response({state:"success",total_count:0,statuses:[]});
else if (/labels\\?/.test(endpoint)) response([[]]);
else throw new Error("unexpected transport request: " + JSON.stringify(args));
`;
    const publish = () =>
      withMockGh(root, transport, () => {
        const result = spawnSync(
          process.execPath,
          [resolve("dist/repair/publish-event-result.js")],
          {
            env: {
              ...process.env,
              TARGET_REPO: repo,
              ITEM_NUMBER: String(number),
              GH_HOST: "github.localhost",
              GH_CONFIG_DIR: join(root, "gh-config"),
              GH_TOKEN: "fixture-token",
              CLAWSWEEPER_GH_RETRY_ATTEMPTS: "2",
              CURL_BIN: process.execPath,
              CURL_BIN_ARGS: JSON.stringify([join(root, "bin/gh.cjs")]),
              EXACT_REVIEW_WORK_ROOT: root,
              CLAWSWEEPER_CODE_ROOT: process.cwd(),
              EXACT_EVENT_PUBLICATION: "true",
              REVIEW_ONLY:
                scenario === "history" || carriedHistory || sameHeadHandback || closeProposal
                  ? "false"
                  : "true",
              EXACT_REVIEW_BATCH_MUTATION_OUTPUT: join(root, "result.json"),
              EXACT_REVIEW_BATCH_ITEM_KEY: `${repo}#42`,
              EXACT_REVIEW_BATCH_REVISION: "1",
              EXACT_REVIEW_BATCH_CLAIM_GENERATION: "1",
            },
            encoding: "utf8",
            timeout: 120_000,
          },
        );
        assert.equal(result.status, 0, result.stdout + result.stderr);
        if (scenario === "cleanup failure") {
          assert.match(
            result.stderr,
            /Stale review cleanup failed.*preserving source-drift handoff/,
          );
        }
      });
    publish();
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    if (scenario === "ready") {
      assert.deepEqual(state.reviews, [nativeReview]);
      assert.equal(state.head, nextHead);
    }
    const expectedLabel = missingProof ? "status: 📣 needs proof" : "proof: sufficient";
    if (!preLabelDrift && !intakeOnly) {
      assert.ok(state.mutations.some((m) => m.kind === "labels" && m.add.includes(expectedLabel)));
    }
    assert.equal(
      JSON.parse(readFileSync(join(root, "result.json"), "utf8")).disposition.requeueLatestExpected,
      true,
    );
    assert.ok(
      !state.comments.some((c) => c.id === leaseId),
      "finished producer lease must be released",
    );
    assert.ok(
      !state.comments.some((c) => reviewStartLeaseOwner(c) === owner),
      "no moved producer lease may remain",
    );
    if (intakeOnly) {
      assert.deepEqual(state.reviews, [nativeReview]);
      assert.equal(state.head, head);
      assert.equal(state.body ?? "", "");
      assert.deepEqual(
        state.mutations.find((m) => m.kind === "labels"),
        {
          kind: "labels",
          add: [],
          remove: ["clawsweeper:intake:bug"],
          labels: initialLabels.filter((label) => label !== "clawsweeper:intake:bug"),
        },
      );
      assert.deepEqual(
        state.labels,
        initialLabels.filter((label) => label !== "clawsweeper:intake:bug"),
      );
      assert.equal(state.comments.find((c) => c.id === 300)?.body, previousBody);
      assert.equal(state.mutations.filter((m) => m.kind === "labels").length, 1);
      return;
    }
    if (preLabelDrift) {
      assert.deepEqual(state.labels, initialLabels);
      assert.equal(state.comments.find((c) => c.id === 300)?.body, previousBody);
      assert.equal(state.mutations.filter((m) => m.kind === "labels").length, 0);
      return;
    }
    if (scenario === "cleanup failure") {
      assert.ok(state.mutations.some((m) => m.kind === "cleanup-failure"));
      assert.ok(
        state.labels.includes(expectedLabel),
        "failed comment write must not remove labels first",
      );
      return;
    }
    if (newerVerdict) {
      assert.ok(state.labels.includes(expectedLabel));
      assert.equal(state.comments.find((c) => c.id === 300)?.body, newerBody);
      assert.equal(state.mutations.filter((m) => m.kind === "labels").length, 1);
      return;
    }
    if (closeProposal) {
      assert.equal(state.state, "open");
      assert.equal(state.closeAttempts, 0);
      if (duplicateClose) assert.ok(state.canonicalReads > 0);
      if (resolvedConflict) {
        assert.equal(state.head, nextHead);
        assert.ok(
          state.mutations.some(
            (m) => m.kind === "labels" && m.add.some((label) => label.startsWith("rating: ")),
          ),
        );
      }
    }
    assert.deepEqual(state.labels.sort(), ["P2", "human-label"]);
    assert.ok(state.comments.some((c) => /stale review; fresh review needed/.test(c.body)));
    assert.ok(!state.comments.some((c) => /clawsweeper-verdict:/.test(c.body)));
    const staleBody =
      state.comments.find((c) => /stale review; fresh review needed/.test(c.body))?.body ?? "";
    assert.match(staleBody, /was interrupted/);
    if (closeProposal) {
      const noticeIndex = state.mutations.findIndex(
        (mutation) =>
          mutation.kind === "comment" &&
          mutation.body.includes("stale review; fresh review needed"),
      );
      const removalIndex = state.mutations.findIndex(
        (mutation) => mutation.kind === "labels" && mutation.remove.includes(expectedLabel),
      );
      assert.ok(noticeIndex >= 0 && removalIndex > noticeIndex);
    }
    if (nativeActivityOnly) {
      assert.equal(state.head, head);
      assert.equal(state.body ?? "", "");
      assert.deepEqual(state.reviews, [nativeReview]);
      assert.doesNotMatch(staleBody, /(?:content|description|title) changed|changed to head/);
    }
    if (descriptionDrift) {
      assert.equal(state.head, head);
      assert.equal(state.body, nextDescription);
      assert.match(staleBody, /interrupted before publication finished/);
      assert.doesNotMatch(staleBody, /changed to head/);
    }
    assert.match(staleBody, /retry.*current head/);
    assert.doesNotMatch(staleBody, /latest durable/);
    assert.doesNotMatch(staleBody, /will retry.*No new review request is needed/);
    assert.match(staleBody, /(?:if|while|unless).*retry|retry.*(?:if|while|unless)/i);
    assert.match(staleBody, /@clawsweeper re-review/);
    if (scenario === "history") {
      const history = parseReviewHistory(staleBody);
      assert.equal(history.totalCompletedCycles, 2);
      assert.ok(history.cycles.some((cycle) => cycle.sha === head));
      assert.ok(history.cycles.some((cycle) => cycle.sha === "c".repeat(40)));
      assert.match(staleBody, /prior_handoff=ready_for_maintainer_look/);
    }
    const handbackAfterCleanup = sameHeadHandback
      ? previousReviewForRender(
          state.comments.find((c) => c.id === 300),
          number,
        )
      : null;
    if (sameHeadHandback) {
      const staleComment = state.comments.find((comment) => comment.id === 300);
      assert.equal(handbackAfterCleanup?.state, null);
      assert.equal(handbackAfterCleanup?.assignedToMaintainer, undefined);
      assert.deepEqual(handbackAfterCleanup?.handback, {
        kind: "waiting_on_maintainer",
        reviewedAt: originReviewedAt,
      });
      const handoffBlock = (timeline = state.timeline, comments = state.comments) =>
        createApplyGuardActivity({
          targetRepo: () => repo,
          ghJson: ([, path]: string[]) =>
            path.includes("actions/runs?") ? { workflow_runs: [] } : { head: { sha: head } },
          ghPaged: (path: string) => (path.endsWith("/timeline") ? timeline : comments),
        } as never).inactivityHandoffBlock(
          { number, kind: "pull_request", labels: state.labels },
          30,
          "low_signal_unmergeable_pr",
        );
      const withoutMatchingRemoval = state.timeline.filter(
        (event) =>
          event.event !== "unlabeled" || event.label?.name !== "status: ⏳ waiting on maintainer",
      );
      assert.equal(handoffBlock(withoutMatchingRemoval), null);
      const untrusted = { ...staleComment, user: { login: "contributor", type: "User" } };
      assert.equal(previousReviewForRender(untrusted, number), null);
      assert.equal(handoffBlock(state.timeline, [untrusted]), null);
      const liveStaleGuard = handoffBlock();
      assert.equal(liveStaleGuard?.closePolicyHoldVerified, true);
      assert.match(liveStaleGuard?.reason ?? "", /30 days since removal/);
    }
    const carriedAfterCleanup = carriedHistory
      ? previousReviewForRender(
          state.comments.find((c) => c.id === 300),
          number,
        )
      : null;
    if (scenario === "ready" || scenario === "history" || carriedHistory || sameHeadHandback) {
      state.comments.push({
        ...lease,
        id: 500,
        body: renderReviewStartStatusComment({
          number,
          kind: "pull_request",
          title: "Review publication",
          headSha: nextHead,
          startedAt: reviewedAt,
          leaseExpiresAt: new Date(Date.now() + 1_800_000).toISOString(),
          leaseOwner: "replacement-review",
        }),
      });
      writeFileSync(statePath, JSON.stringify(state));
      writeFileSync(join(artifacts, number + ".md"), replacementReport);
      publish();
      const replacement = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(replacement.labels.includes("proof: sufficient"), !missingProof);
      assert.ok(
        replacement.labels.includes(
          missingProof ? "status: 📣 needs proof" : "status: 👀 ready for maintainer look",
        ),
      );
      assert.ok(replacement.labels.includes("human-label"));
      if (carriedHistory) {
        const completed = replacement.comments.find((c) => c.id === 300);
        assert.equal(
          parseReviewHistory(completed?.body ?? "").totalCompletedCycles,
          previousHeadAssignment ? 1 : 2,
        );
        assert.deepEqual(
          {
            afterCleanup: carriedAfterCleanup?.priorHead ?? null,
            afterReplacement: previousReviewForRender(completed, number)?.priorHead ?? null,
            replacementState: durableReviewCausalIdentity(completed, number)?.state,
          },
          {
            afterCleanup: carriedHandoff,
            afterReplacement: carriedHandoff,
            replacementState: "needs-changes",
          },
        );
      }
      if (sameHeadHandback) {
        const completed = replacement.comments.find((c) => c.id === 300);
        const guard = createApplyGuardActivity({
          targetRepo: () => "example/project",
          ghJson: ([, path]: string[]) =>
            path.includes("actions/runs?") ? { workflow_runs: [] } : { head: { sha: head } },
          ghPaged: (path: string) =>
            path.endsWith("/timeline") ? replacement.timeline : replacement.comments,
        } as never).inactivityHandoffBlock(
          { number, kind: "pull_request", labels: replacement.labels },
          30,
          "low_signal_unmergeable_pr",
        );
        const handback = { kind: "waiting_on_maintainer", reviewedAt: originReviewedAt };
        assert.equal(
          durableReviewCausalIdentity(completed, number)?.assignedToMaintainer,
          undefined,
        );
        assert.deepEqual(
          {
            afterCleanup: handbackAfterCleanup?.handback ?? null,
            afterReplacement: durableReviewCausalIdentity(completed, number)?.handback ?? null,
            graceVerified: guard?.closePolicyHoldVerified ?? false,
          },
          { afterCleanup: handback, afterReplacement: handback, graceVerified: true },
        );
        assert.match(completed.body, / handback=waiting_on_maintainer handoff_reviewed_at=/);
        assert.match(guard?.reason ?? "", /30 days since removal/);
      }
      if (scenario === "history") {
        assert.equal(
          parseReviewHistory(replacement.comments.find((c) => c.id === 300)?.body ?? "")
            .totalCompletedCycles,
          2,
        );
      }
      assert.ok(
        replacement.comments.some(
          (c) => c.body.includes(nextHead) && !c.body.includes("stale review; fresh review needed"),
        ),
      );
    }
  });
}
