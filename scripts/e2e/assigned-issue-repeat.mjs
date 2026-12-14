// Scenario for the isolated manual-review-publication driver. Only the previous
// review and model verdict are fixtures; the new claim and receipts must be real.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  implementedCloseReport,
  reportWithSyncedReviewComment,
  workPlanCandidateReport,
} from "../../test/helpers.ts";

export async function proveAssignedIssue({
  assignedFirst,
  admissionStep,
  source,
  root,
  repo,
  command,
  post,
  wait,
  items,
  comments,
  dispatches,
  trace,
  observations,
  reviewedRecord,
  directStep,
  baseUrl,
  secret,
}) {
  const number = 74;
  const item = items.get(number);
  item.author_association = "MEMBER";
  item.assignees = [{ login: "fixture-owner" }];
  const before = structuredClone(item);
  const slug = repo.replace("/", "-");
  const itemsDir = join(root, "items");
  mkdirSync(itemsDir);
  const at = "2026-08-01T00:00:00Z";
  const priorCommentId = 9000 + number;
  if (!assignedFirst) {
    const prior = reportWithSyncedReviewComment(
      workPlanCandidateReport({
        repository: repo,
        number,
        type: "issue",
        reviewed_at: at,
        review_status: "complete",
      }),
      number,
    );
    comments.get(number).push({
      id: priorCommentId,
      user: { login: "clawsweeper[bot]", type: "Bot" },
      body: prior.comment,
      created_at: at,
      updated_at: at,
      html_url: item.html_url + "#issuecomment-" + priorCommentId,
      issue_url: "https://api.github.com/repos/" + repo + "/issues/" + number,
    });
    writeFileSync(join(itemsDir, number + ".md"), prior.report);
    await post("state/records/tuples", {
      deliveryId: "seed-prior-issue",
      key: slug + "/" + number,
      operations: ["items", "closed", "plans", "decision-packets"].map((section) => ({
        path: `records/${slug}/${section}/${number}.${section === "decision-packets" ? "json" : "md"}`,
        expectedDigest: null,
        ...(section === "items"
          ? { contentBase64: Buffer.from(prior.report).toString("base64") }
          : {}),
      })),
    });
  }
  const planFile = join(root, "plan.json");
  for (const hot of [true, false]) {
    const plan = await command(process.execPath, [
      join(source, "dist/clawsweeper.js"),
      "plan",
      "--target-repo",
      repo,
      "--items-dir",
      itemsDir,
      "--max-pages",
      "2",
      "--batch-size",
      "1",
      "--shard-count",
      "1",
      ...(hot ? ["--hot-intake"] : []),
    ]);
    assert.deepEqual(
      JSON.parse(plan.stdout).candidates.map((i) => i.number),
      assignedFirst ? [] : [number],
    );
    writeFileSync(planFile, plan.stdout);
  }
  if (assignedFirst) {
    mkdirSync(join(root, ".artifacts"));
    cpSync(join(source, "dist"), join(root, "dist"), { recursive: true });
    for (const name of ["config", "node_modules"])
      symlinkSync(join(source, name), join(root, name));
    const admission = await command(
      "bash",
      ["-c", admissionStep.run],
      {
        TARGET_REPO: repo,
        TARGET_BRANCH: "main",
        ITEM_NUMBER: "",
        ITEM_NUMBERS: String(number),
        GITHUB_RUN_ID: "1074",
        CODEX_TIMEOUT_MS: "1200000",
      },
      root,
    );
    assert.equal(JSON.parse(admission.stdout).accepted, 1);
  } else {
    await command(process.execPath, [
      join(source, "dist/repair/scheduled-review-enqueue.js"),
      "--plan",
      planFile,
      "--lane",
      "normal_backfill",
      "--target-repo",
      repo,
      "--target-branch",
      "main",
      "--delivery-prefix",
      "scheduled-assigned-proof",
      "--queue-url",
      "https://manual-queue.invalid",
    ]);
  }
  for (let i = 0; !dispatches.length && i < 90; i++) await wait(1000);
  assert.deepEqual(
    dispatches.map((d) => d.item_number),
    [number],
  );
  const record = await reviewedRecord(number, undefined, implementedCloseReport);
  assert.equal(
    record.claimDecision.sourceAction,
    assignedFirst ? "manual_explicit_review" : "scheduled_normal_backfill",
  );
  assert.equal(record.claimDecision.priorIssueReviewAt, assignedFirst ? undefined : at);
  if (!assignedFirst) assert.equal(record.lease.commentId, priorCommentId);
  const { env, work, tuple } = record;
  const result = await command("bash", ["-c", directStep.run], env, source);
  const mutation = JSON.parse(readFileSync(env.EXACT_REVIEW_BATCH_MUTATION_OUTPUT, "utf8"));
  assert.equal(mutation.kind, "eligible", result.stderr + JSON.stringify(mutation));
  assert.equal(comments.get(number).length, 1);
  const { id, body } = comments.get(number)[0];
  if (assignedFirst) assert.notEqual(id, record.lease.commentId);
  else assert.equal(id, priorCommentId);
  assert.match(body, /already implemented/i);
  assert.match(body, /clawsweeper-review-version/);
  assert.ok(body.includes(record.reviewedAt));
  const canonicalOutput = join(work, "canonical.txt");
  const commit = () =>
    command(process.execPath, [join(source, "dist/repair/exact-review-direct-publication.js")], {
      ...env,
      EXACT_REVIEW_DIRECT_MUTATION_OUTPUT: env.EXACT_REVIEW_BATCH_MUTATION_OUTPUT,
      EXACT_REVIEW_DIRECT_REVISION: String(tuple.lease_revision),
      EXACT_REVIEW_DIRECT_SOURCE_ACTION: record.claimDecision.sourceAction,
      GITHUB_OUTPUT: canonicalOutput,
    });
  await commit();
  await commit(); // Replay the same durable handoff, not a second review.
  const receipts = trace
    .filter(
      (e) => e.path === "/queue/internal/exact-review/publication-results" && e.status === 202,
    )
    .map((e) => JSON.parse(e.response));
  assert.deepEqual(
    receipts.map((r) => [r.accepted, r.deduped, r.superseded]),
    [
      [true, false, false],
      [false, true, false],
    ],
  );
  assert.doesNotMatch(body, /<!-- clawsweeper-(?:action|verdict):/);
  writeFileSync(join(root, "../assigned-comment.md"), body);
  assert.match(readFileSync(canonicalOutput, "utf8"), /^accepted=true$/m);
  const response = await fetch(`${baseUrl}/queue/internal/state/records/${slug}/items/${number}`, {
    headers: {
      "x-clawsweeper-exact-review-signature":
        "sha256=" + createHmac("sha256", secret).update("").digest("hex"),
    },
  });
  assert.equal(response.status, 200);
  const canonical = (await response.json()).content;
  for (const line of [
    "publication_policy: record_comment_only",
    "close_reason: implemented_on_main",
    `reviewed_at: ${record.reviewedAt}`,
    `review_comment_id: ${id}`,
  ])
    assert.ok(canonical.split("\n").includes(line), line);
  writeFileSync(join(itemsDir, number + ".md"), canonical);
  const applied = await command(
    process.execPath,
    [
      join(source, "dist/clawsweeper.js"),
      "apply-decisions",
      "--target-repo",
      repo,
      "--skip-dashboard",
      "--item-number",
      String(number),
      "--items-dir",
      itemsDir,
      "--closed-dir",
      join(root, "closed"),
      "--apply-report",
      join(root, "apply.json"),
    ],
    {},
    root,
  );
  assert.deepEqual(JSON.parse(applied.stdout), []);
  assert.deepEqual(item, before);
  assert.deepEqual(
    comments.get(number).map((c) => [c.id, c.body]),
    [[id, body]],
  );
  const targetWrites = trace.filter(
    (e) => e.path?.startsWith("/repos/" + repo + "/") && e.method !== "GET",
  );
  assert.ok(targetWrites.length > 0);
  if (assignedFirst) {
    const issueComments = `/repos/${repo}/issues/${number}/comments`;
    assert.deepEqual(
      targetWrites.map(({ method, path }) => [method, path]),
      [
        ["POST", issueComments], // first-review lease
        ["POST", issueComments], // durable verdict
        ["DELETE", `/repos/${repo}/issues/comments/${record.lease.commentId}`],
      ],
    );
  } else {
    assert.ok(
      targetWrites.every(
        (e) => e.method === "PATCH" && e.path === `/repos/${repo}/issues/comments/${id}`,
      ),
    );
  }
  assert.deepEqual(
    dispatches.map((d) => d.item_number),
    [number],
  );
  assert.ok(!trace.some((e) => e.forbidden));
  observations.push({
    scenario: assignedFirst
      ? "explicit batch publishes first assigned issue verdict"
      : "assigned fixed-on-main issue remains open",
    number,
    id,
    priorReviewedAt: record.claimDecision.priorIssueReviewAt ?? null,
    reviewedAt: record.reviewedAt,
    targetWrites,
    canonicalReplay: true,
    backgroundApply: true,
  });
}
