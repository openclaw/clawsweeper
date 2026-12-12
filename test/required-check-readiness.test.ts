import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { eventApplyAction } from "../src/repair/event-apply-proof.ts";
import { retainRequiredChecks } from "../dist/required-check-readiness.js";
import { createApplyReviewGuards } from "../dist/clawsweeper-apply-review-guards.js";
import { markdownFor } from "../dist/clawsweeper-report-document.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { withQuietReviewStartStatusLease } from "../dist/clawsweeper-review-comment-state.js";
import { renderReviewStartStatusComment } from "../dist/clawsweeper.js";
import { frontMatterStringArray, replaceFrontMatterValue } from "../dist/report-front-matter.js";
import { pullRequestReviewReadinessFromReport } from "../dist/clawsweeper-report-comment-helpers.js";
import { readReviewRecord } from "../dist/review-record.js";
import {
  emptyReviewedPrActivityCursor,
  item,
  markedReviewCommentForTest,
  promotionGhMock,
  pullRequestProofReport,
  readText,
  runApplyDecisionsForTest,
  withApplyTestWorkspace,
  withMockGh,
} from "./helpers.ts";

const subject = item({ kind: "pull_request" });
const head = "a".repeat(40);
const failed = {
  id: "check-run:1",
  key: "build",
  name: "build",
  url: null,
  failed: true,
  version: "1",
};
const pending = { ...failed, failed: false, version: "2" };
const drift = "required checks changed since review";
const ready = readReviewRecord(
  pullRequestProofReport({
    author: "contributor",
    association: "CONTRIBUTOR",
    status: "sufficient",
    decision: { nextStep: { kind: "none", text: "" }, localCheckoutAccess: "verified" },
  }),
).decision;

function checks(attempts = [failed], complete = true) {
  return { headSha: head, requiredChecks: { attempts, complete } };
}
function report(pullChecks, decision = {}, source = {}) {
  return markdownFor({
    item: subject,
    context: {
      issue: {},
      comments: [],
      timeline: [],
      pullRequest: {
        head: { sha: source.targetDir ? pullChecks.headSha : head },
        base: { sha: source.baseSha ?? source.git?.mainSha },
      },
      pullChecks,
      pullReviewActivityCursor: emptyReviewedPrActivityCursor,
    },
    decision: { ...ready, ...decision },
    git: { mainSha: head, latestRelease: null },
    ...source,
    action: { actionTaken: "kept_open", closeComment: "" },
    reviewMode: "propose",
    snapshotHash: "fixture",
    contentDigest: "fixture",
    reviewPolicy: "fixture",
    runtime: { model: "fixture", reasoningEffort: "none" },
    reviewLeaseOwner: "fixture",
    reviewLeaseCommentId: 1,
  });
}
const pass = (markdown) =>
  renderReviewCommentFromReport(markdown, "none").includes("clawsweeper-verdict:pass");

function staleReason(markdown, pullChecks, baseSha, published) {
  const guards = createApplyReviewGuards(
    { staleReviewCommentSyncReason: () => null, staleCanonicalPullRequestNumber: () => null },
    {
      item: subject,
      number: subject.number,
      markdownBeforeApplyDecisionMutations: markdown,
      getState: () => ({ markdown }),
      currentItemContext: () => ({ pullChecks }),
      currentPullChecks: () => pullChecks,
    },
  );
  const pull = baseSha ? { base: { sha: baseSha } } : undefined;
  const reason = guards.canonicalBoundStaleReviewReason(markdown, published, undefined, pull);
  return published ? Boolean(guards.prepareRequiredCheckRetraction(reason, published)) : reason;
}

test("only current required failures and unreadable required results hold a passing review", () => {
  const unknown = checks([{ ...failed, failed: null, version: "unresolved" }], false);
  for (const [snapshot, expected] of [
    [checks(), false],
    [unknown, false],
    [checks([pending]), true],
    [{ ...checks(), headSha: "b".repeat(40) }, true],
  ]) {
    assert.equal(pass(report(snapshot)), expected);
  }
  const recovered = checks([pending], false);
  for (const [before, after, expected] of [
    [checks([pending]), checks([], false), drift],
    [checks([pending]), checks([]), null],
    [checks(), checks([], false), null],
    [checks(), checks([]), drift],
    [unknown, recovered, drift],
    [unknown, checks([{ ...pending, key: "another workflow" }], false), null],
  ]) {
    assert.equal(staleReason(report(before), after), expected);
  }
});

test("a partial same-head re-review keeps a known hold until the check is resolved", () => {
  const quote = "reviewed_required_checks: quoted example";
  const prior = report(checks(), { summary: "Review text.\n\n" + quote });
  assert.ok(prior.includes("\n" + quote));
  const missing = checks([], false);
  const proposed = report(checks(), { decision: "close", closeReason: "implemented_on_main" });
  assert.equal(pass(report(retainRequiredChecks(missing, head, proposed))), false);
  const held = report(retainRequiredChecks(missing, head, prior));
  assert.equal(pass(held), false);
  assert.equal(staleReason(held, checks([pending], false)), drift);
  assert.equal(pass(report(retainRequiredChecks(checks([]), head, prior))), true);
  assert.equal(retainRequiredChecks(missing, "b".repeat(40), prior), missing);
});

test("a canceled required check calls for a rerun", () => {
  const cancelled = report(checks([{ ...failed, conclusion: "cancelled" }]));
  assert.match(
    renderReviewCommentFromReport(cancelled, "none"),
    /Rerun the canceled required check build/,
  );
});

test("CI drift does not displace an independently blocked review", () => {
  const markdown = report(checks([pending]), {
    risks: ["Repair the independently observed data loss."],
  });
  assert.equal(staleReason(markdown, checks()), null);
  assert.equal(pass(report(retainRequiredChecks(checks([], false), head, markdown))), false);
});

test("only a retirement citation for the exact failure and fetched policy clears the hold", () => {
  withApplyTestWorkspace(join(tmpdir(), "check-policy-"), ({ root }) => {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const policy = "The test-line allocation requirement was retired.";
    git("init", "-q");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    const commit = (line, file = "policy.md") => {
      writeFileSync(join(root, file), line ? line + "\n" : "");
      git("add", file);
      git("commit", "-qm", "policy");
      return git("rev-parse", "HEAD");
    };
    const active = "A test-line allocation record is required.";
    const reviewed = commit("steps:\n" + active);
    const sha = commit(policy);
    const diagnostic = "Missing test-line allocation record";
    const job = {
      name: "build",
      id: 1,
      headSha: reviewed,
      status: "completed",
      conclusion: "failure",
      checkSuiteId: 9,
      failureDetails: { messages: [diagnostic] },
    };
    const snapshot = { ...checks(), headSha: reviewed, complete: true, checkRuns: [job] };
    const evidence = {
      repo: subject.repo,
      label: `Retired ${failed.id}`,
      detail: policy + " The check reported: " + diagnostic,
      file: "policy.md",
      line: 1,
      command: null,
      sha,
    };
    const policyReport = (checks, claim = evidence, mainSha = sha) =>
      report(checks, { evidence: [claim] }, { git: { mainSha }, targetDir: root });
    const verdict = (checkRuns, claim) => pass(policyReport({ ...snapshot, checkRuns }, claim));
    for (const [change, expected] of [
      [{}, true],
      [{ detail: "Invented quotation" }, false],
      [{ label: "Retired check-run:2" }, false],
      [{ sha: head }, false],
    ]) {
      assert.equal(verdict([job], { ...evidence, ...change }), expected);
    }
    const otherBase = { git: { mainSha: sha }, baseSha: reviewed, targetDir: root };
    assert.equal(pass(report(snapshot, { evidence: [evidence] }, otherBase)), false);
    const partial = { complete: false, checkRunsTruncated: true };
    assert.equal(pass(policyReport({ ...snapshot, ...partial })), true);
    const silent = { ...job, failureDetails: { messages: [] } };
    assert.equal(verdict([silent, { ...job, id: 2 }], evidence), false);
    const other = {
      ...job,
      id: 2,
      name: "unit",
      failureDetails: { messages: ["Parser regression"] },
    };
    assert.equal(verdict([job, other], evidence), true);
    const status = {
      ...failed,
      name: "gate",
      id: "status:external",
      url: "https://ci.example.org/build",
    };
    const claim = { ...evidence, label: `Retired ${status.id}` };
    const policyReview = (description) =>
      policyReport({ ...checks([{ ...status, description }]), headSha: reviewed }, claim);
    assert.equal(pass(policyReview(diagnostic)), true);
    assert.equal(pass(policyReview("Parser regression")), false);
    const url = `https://github.com/${subject.repo}/actions/runs/900`;
    const linked = (description) => ({
      ...checks([{ ...status, url, description, failedJobIds: [job.id] }]),
      headSha: reviewed,
      complete: true,
      checkRuns: [{ ...job, url }],
    });
    const foreign = {
      ...status,
      description: diagnostic,
      url: "https://github.com/other/ci/actions/runs/900",
    };
    assert.equal(pass(policyReport({ ...checks([foreign]), headSha: reviewed }, claim)), false);
    const gate = linked(diagnostic);
    assert.equal(pass(policyReport({ ...gate, ...partial }, claim)), false);
    const mixed = {
      ...gate,
      requiredChecks: checks([{ ...status, url, description: diagnostic, failedJobIds: [1, 2] }])
        .requiredChecks,
      checkRuns: [...gate.checkRuns, { ...other, url }],
    };
    assert.equal(pass(policyReport({ ...mixed, checkRuns: gate.checkRuns }, claim)), false);
    assert.equal(
      pass(policyReport(mixed, { ...claim, detail: claim.detail + "; Parser regression" })),
      false,
    );
    const workflow = {
      ...snapshot,
      ...checks([{ ...failed, id: "workflow-run:900", url, failedJobIds: [1, 2] }]),
      headSha: reviewed,
      checkRuns: [
        { ...job, url },
        { ...job, url, id: 2 },
      ],
    };
    const jobs = [evidence, { ...evidence, label: "Retired check-run:2" }];
    const workflowPass = (evidence) =>
      pass(report(workflow, { evidence }, { git: { mainSha: sha }, targetDir: root }));
    assert.equal(workflowPass(jobs), true);
    assert.equal(workflowPass([evidence]), false);
    const exempt = policyReport(gate, claim);
    assert.equal(pass(exempt), true);
    assert.equal(staleReason(exempt, gate, sha), null);
    assert.equal(staleReason(exempt, gate, reviewed), drift);
    assert.equal(staleReason(exempt, mixed, sha), drift);
    const publishedReview = (markdown) => ({
      user: { login: "clawsweeper[bot]" },
      body: markedReviewCommentForTest(
        subject.number,
        renderReviewCommentFromReport(markdown, "none"),
      ),
    });
    const published = publishedReview(exempt);
    assert.equal(staleReason(exempt, gate, reviewed, published), false);
    assert.equal(staleReason(exempt, mixed, reviewed, published), true);
    const jobExemption = policyReport(snapshot);
    const fallback = {
      ...checks([{ ...failed, key: failed.id, failed: null, version: "unresolved" }], false),
      headSha: reviewed,
    };
    assert.equal(staleReason(jobExemption, fallback, sha), drift);
    assert.equal(staleReason(jobExemption, fallback, sha, publishedReview(jobExemption)), false);
    const passing = policyReport({ ...checks([pending]), headSha: reviewed });
    assert.equal(staleReason(passing, fallback, sha), drift);
    assert.equal(staleReason(passing, fallback, sha, publishedReview(passing)), false);
    const missing = { ...status, failed: null, id: status.key, version: "unresolved" };
    for (const incomplete of [
      { ...gate, ...partial },
      { ...checks([missing], false), headSha: reviewed },
    ]) {
      assert.equal(staleReason(exempt, incomplete, sha), drift);
      assert.equal(staleReason(exempt, incomplete, sha, published), false);
    }
    const uncertain = checks([{ ...missing, key: "other", version: "unverified-merge" }], false);
    const merge = { ...uncertain, headSha: reviewed };
    assert.equal(staleReason(exempt, merge, sha), drift);
    assert.equal(staleReason(exempt, merge, sha, published), false);
    assert.equal(staleReason(exempt, mixed, sha, published), true);
    assert.equal(pass(policyReport(linked("Service unavailable"), claim)), false);
    assert.equal(pass(policyReport(linked(null), claim)), false);
    git("checkout", "--quiet", "--detach", reviewed);
    const deleted = commit("");
    const deletion = {
      ...evidence,
      line: 2,
      sha: deleted,
      detail: active + " was removed. " + diagnostic,
    };
    git("checkout", "--quiet", "--detach", reviewed);
    const unrelated = commit("steps:", "other-workflow.yml");
    const assess = (headSha, claim) => {
      const current = { ...snapshot, headSha, checkRuns: [{ ...job, headSha }] };
      return pass(policyReport(current, claim, claim.sha));
    };
    assert.equal(assess(unrelated, deletion), true);
    assert.equal(assess(unrelated, { ...deletion, sha }), true);
    git("checkout", "--quiet", "--detach", reviewed);
    assert.equal(assess(commit(active, "CHANGELOG.md"), deletion), true);
    git("checkout", "--quiet", "--detach", reviewed);
    const reintroduced = commit(active, "new-policy.md");
    assert.equal(assess(reintroduced, deletion), false);
    assert.equal(assess(reintroduced, evidence), false);
    git("checkout", "--quiet", "--detach", reviewed);
    const exception = commit("steps:\n" + policy + "\n" + active);
    assert.equal(assess(reviewed, { ...evidence, line: 2, sha: exception }), true);
    git("checkout", "--quiet", "--detach", sha);
    assert.equal(assess(commit(active), evidence), false);
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const original = ".github/workflows/ci.yml";
    const step = "- run: node check.mjs";
    const build =
      "on: pull_request\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      " + step;
    const renamed = ".github/workflows/renamed.yml";
    commit(build.replace("build:", "docs:"), renamed);
    const from = commit(build, original);
    const removed = commit("", original);
    git("checkout", "--quiet", "--detach", from);
    const moved = commit(build, ".github/workflows/build.yml");
    const removedStep = {
      ...deletion,
      file: original,
      sha: removed,
      line: 6,
      detail: step + " " + diagnostic,
    };
    assert.equal(assess(moved, removedStep), false);
    const aggregate = (headSha) =>
      pass(
        report(
          {
            ...mixed,
            headSha,
            checkRuns: [job, { ...job, id: 2, name: "lint" }].map((row) => ({
              ...row,
              headSha,
              url,
            })),
          },
          { evidence: [claim, evidence, jobs[1]].map(({ label }) => ({ ...removedStep, label })) },
          { git: { mainSha: removed }, targetDir: root },
        ),
      );
    assert.equal(aggregate(from), true);
    assert.equal(aggregate(moved), false);
    git("checkout", "--quiet", "--detach", from);
    const quoted = build.replace(step, '- run: "node check.mjs"');
    assert.equal(aggregate(commit(quoted, ".github/workflows/build.yml")), false);
    git("checkout", "--quiet", "--detach", from);
    const docs =
      build.replace(step, "- run: node test.mjs") +
      "\n" +
      build.slice(build.indexOf("  build:")).replace("build:", "docs:");
    assert.equal(aggregate(commit(docs, ".github/workflows/docs.yml")), true);
    assert.equal(aggregate(commit(build, renamed)), false);
  });
});

// This function runs inside the fixture's gh subprocess. All writes go to the test workspace.
function checkApi({ phase, number, summary, boundary, writes, head, labels, report }) {
  const fs = require("node:fs");
  const args = process.argv.slice(2);
  const route = args[1] ?? "";
  const method = args[args.indexOf("--method") + 1];
  if (phase === "cleanup" && method === "POST" && route.endsWith("/comments"))
    fs.writeFileSync(boundary, "publishing");
  if (phase === "published" && fs.existsSync(report.comment) && !fs.existsSync(report.afterPatch))
    fs.copyFileSync(report.path, report.afterPatch);
  function reply(value) {
    console.log(JSON.stringify(value));
    process.exit(0);
  }
  if (route === "graphql" && args.some((arg) => arg.includes("statusCheckRollup"))) {
    let failure = phase === "early" || phase === "published" || fs.existsSync(boundary);
    // upsertReviewComment stages its payload before the final mutation guard.
    if ((phase === "recovery" || phase === "labels") && !failure && fs.existsSync(".artifacts")) {
      failure = fs.readdirSync(".artifacts").some((name) => {
        if (!name.startsWith(`comment-${number}-`) || !name.endsWith(".json")) return false;
        const body = fs.readFileSync(".artifacts/" + name, "utf8");
        return body.includes(summary) && body.includes("clawsweeper-verdict:pass");
      });
      if (phase === "recovery" && failure) fs.writeFileSync(boundary, "staged pass");
    }
    const nodes = [
      { id: "build", context: "build", state: failure ? "FAILURE" : "PENDING", isRequired: true },
    ];
    if (phase === "published" && fs.existsSync(report.comment)) nodes.length = 0;
    const pullRequest = { headRefOid: head, baseRefName: "main" };
    const contexts = { nodes, pageInfo: { hasNextPage: false } };
    const object = { oid: head, statusCheckRollup: { contexts } };
    reply({ data: { repository: { pullRequest, object } } });
  }
  if (route.includes("/rules/branches/")) reply([]);
  if (route.endsWith("/labels?per_page=100")) {
    if (phase === "labels") fs.writeFileSync(boundary, "preparing publication");
    const current = labels.map((name) => ({ name }));
    reply(args.includes("--slurp") ? [current] : current);
  }
  const mutation =
    args.includes("--method") || ["edit", "close", "create", "delete", "comment"].includes(args[1]);
  if (
    phase !== "published" &&
    phase !== "cleanup" &&
    mutation &&
    !(method === "DELETE" && route.endsWith("/issues/comments/1"))
  ) {
    fs.appendFileSync(writes, JSON.stringify(args) + "\n");
    throw new Error("Unexpected publication write");
  }
}

for (const phase of ["early", "labels", "recovery", "cleanup", "published"]) {
  test(`required CI changes during ${phase} publication`, () => {
    withApplyTestWorkspace(join(tmpdir(), "required-sync-"), (w) => {
      const published = phase === "published";
      const labels = published
        ? ["status: 👀 ready for maintainer look"]
        : phase === "recovery" || phase === "cleanup"
          ? ["clawsweeper-recovery-stuck"]
          : [];
      const summary = `Required result for ${basename(w.root)}`;
      const markdown = report(checks([pending]), { changeSummary: summary });
      const stored = replaceFrontMatterValue(markdown, "labels", JSON.stringify(labels));
      const comment = (id, body) => ({
        id,
        body,
        user: { login: "clawsweeper[bot]", type: "Bot" },
        created_at: subject.updatedAt,
        updated_at: subject.updatedAt,
      });
      const comments = [];
      if (phase !== "early") {
        const lease = renderReviewStartStatusComment({
          number: subject.number,
          title: subject.title,
          kind: "pull_request",
          headSha: head,
          leaseOwner: "fixture",
          startedAt: new Date(Date.now() - 10000).toISOString(),
          leaseExpiresAt: new Date(Date.now() + 300000).toISOString(),
        });
        comments.push(comment(1, lease));
      }
      if (published) {
        const prior = markedReviewCommentForTest(
          subject.number,
          renderReviewCommentFromReport(markdown, "none"),
        );
        comments.push(comment(9000 + subject.number, prior));
        comments.push(
          comment(2, prior.replace(/reviewed_at=[^ ]+/g, "reviewed_at=2025-01-01T00:00:00.000Z")),
        );
      }
      const record = {
        path: join(w.itemsDir, subject.number + ".md"),
        comment: join(w.root, `comment-state-${subject.number}.json`),
        afterPatch: join(w.root, "after-patch.md"),
      };
      writeFileSync(record.path, stored);
      const inputs = {
        phase,
        summary,
        head,
        number: subject.number,
        boundary: join(w.root, "boundary"),
        writes: join(w.root, "writes"),
        report: record,
      };
      const trace = join(w.root, "requests");
      const gh = (labels) =>
        `(${checkApi.toString()})(${JSON.stringify({ ...inputs, labels })});\n` +
        promotionGhMock({
          number: subject.number,
          title: subject.title,
          headSha: head,
          itemUpdatedAt: subject.updatedAt,
          labels,
          comment: "",
          comments,
          reviews: published ? [{ id: 7, state: "APPROVED", user: { login: "maintainer" } }] : [],
          commandLogPath: trace,
        });
      const publish = (exact = !published) =>
        withMockGh(w.root, gh(existsSync(record.comment) ? [] : labels), () =>
          runApplyDecisionsForTest({
            ...w,
            targetRepo: subject.repo,
            extraArgs: [
              "--skip-dashboard",
              "--sync-comments-only",
              "--item-number",
              String(subject.number),
              "--comment-sync-min-age-days",
              "0",
              ...(exact ? ["--event-apply-proof", "--exact-event-publication"] : []),
              ...(phase === "early" ? ["--dry-run"] : []),
            ],
          }),
        );
      publish();
      if (published) {
        assert.ok(existsSync(record.comment), readText(w.reportPath));
        const written = JSON.parse(readText(record.comment));
        const { body: retracted, id } = written;
        assert.equal(id, 9000 + subject.number);
        assert.match(retracted, /reason=required_checks_changed/);
        for (const path of [record.afterPatch, record.path]) {
          assert.equal(pullRequestReviewReadinessFromReport(readText(path)).state, "blocked");
        }
        assert.doesNotMatch(retracted, /clawsweeper-verdict:pass/);
        assert.match(
          readText(trace),
          /--remove-label.*ready for maintainer look|DELETE.*ready%20for%20maintainer|ready%20for%20maintainer.*DELETE/,
        );
        // Lose local writeback while the retraction still carries an expired lease.
        const body = withQuietReviewStartStatusLease(retracted, {
          number: subject.number,
          headSha: head,
          leaseOwner: "fixture",
          startedAt: "2025-01-01T00:00:00Z",
          leaseExpiresAt: "2025-01-01T01:00:00Z",
        });
        writeFileSync(record.comment, JSON.stringify({ ...written, body }));
        writeFileSync(record.path, stored);
        writeFileSync(trace, "");
        publish();
        const recovered = readText(record.path);
        assert.equal(pullRequestReviewReadinessFromReport(recovered).state, "blocked");
        assert.deepEqual(frontMatterStringArray(recovered, "labels"), []);
        // A partial read must remember both the original check and the new status.
        for (const key of [pending.key, JSON.stringify(["status", "build"])]) {
          const partial = checks([{ ...pending, key }], false);
          assert.equal(pass(report(retainRequiredChecks(partial, head, recovered))), false);
        }
        publish();
        assert.equal(readText(record.path), recovered);
        assert.deepEqual(JSON.parse(readText(w.reportPath)), []);
        writeFileSync(record.comment, JSON.stringify(written));
        writeFileSync(record.path, stored);
        publish(true);
        assert.doesNotMatch(readText(trace), /"(?:PATCH|POST)"/);
      }
      const [result] = JSON.parse(readText(w.reportPath));
      assert.equal(existsSync(inputs.writes), false);
      if (published) {
        assert.equal(result.action, "review_comment_synced");
        assert.equal(result.durableReviewSynced, true);
        assert.equal(eventApplyAction(result).commentMutationOccurred, false);
        assert.equal(result.sourceDriftVerified, undefined);
        return;
      }
      if (phase === "recovery") assert.equal(readText(inputs.boundary), "staged pass");
      if (phase === "cleanup") {
        assert.equal(existsSync(inputs.boundary), true);
        assert.equal(result.durableReviewSynced, true, JSON.stringify(result));
        assert.match(result.reason, /cleared resolved review recovery label/);
        return;
      }
      assert.equal(result.action, "skipped_changed_since_review", JSON.stringify(result));
      assert.equal(result.reason, drift);
      assert.equal(result.sourceDriftVerified, true);
    });
  });
}
