import assert from "node:assert/strict";
import test from "node:test";
import {
  readCommitChecks,
  readRequiredChecks,
  requiredCheckSummary,
} from "../dist/github-commit-checks.js";
import { createApplyGuardActivity } from "../dist/clawsweeper-apply-guard-activity.js";

// openclaw/openclaw PR heads routinely carry 100-250 check runs (#194898 had 231).
function fakeChecks(total: number, latest: { index: number; completedAt: string }) {
  const runs = Array.from({ length: total }, (_, index) => ({
    name: `check-${index}`,
    conclusion: "success",
    completed_at: index === latest.index ? latest.completedAt : "2026-01-01T00:00:00Z",
  }));
  return (path: string): unknown => {
    const page = Number(new URL(`https://x/${path}`).searchParams.get("page") ?? "1");
    if (path.includes("/check-runs")) {
      return { total_count: total, check_runs: runs.slice((page - 1) * 100, page * 100) };
    }
    if (path.includes("/status")) return { state: "success", total_count: 0, statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: [] };
    throw new Error(`unexpected ${path}`);
  };
}

test("commit checks read every page of check runs", () => {
  const read = fakeChecks(231, { index: 230, completedAt: "2026-11-01T00:00:00Z" });
  const requested: string[] = [];
  const checks = readCommitChecks({
    repository: "openclaw/openclaw",
    sha: "a".repeat(40),
    readPages: (paths) => {
      requested.push(...paths);
      return paths.map(read);
    },
  });
  assert.equal(checks.complete, true);
  assert.equal(checks.checkRuns.length, 231);
  assert.equal(requested.filter((path) => path.includes("/check-runs")).length, 3);
});

test("commit checks report an inconsistent page set as incomplete", () => {
  const checks = readCommitChecks({
    repository: "openclaw/openclaw",
    sha: "a".repeat(40),
    readPages: (paths) =>
      paths.map((path) =>
        path.includes("/check-runs")
          ? {
              total_count: 150,
              check_runs: path.includes("page=1") ? Array.from({ length: 100 }, () => ({})) : [],
            }
          : { state: "success", total_count: 0, statuses: [] },
      ),
  });
  assert.equal(checks.complete, false);
});

test("close guards see check activity beyond the first page of check runs", () => {
  // Before: only the first 100 runs were read, so a recent run on page 3 was
  // invisible and a PR with fresh CI activity could be treated as inactive.
  const recent = "2026-11-07T00:00:00Z";
  const read = fakeChecks(231, { index: 230, completedAt: recent });
  const activity = createApplyGuardActivity({
    targetRepo: () => "openclaw/openclaw",
    ghPaged: () => [],
    ghJson: (args: string[]) => {
      const path = args[1]!;
      if (path === "repos/openclaw/openclaw/pulls/7") {
        return { state: "open", head: { sha: "head-sha" }, created_at: "2026-01-01T00:00:00Z" };
      }
      if (path === "graphql") {
        return {
          data: {
            repository: {
              pullRequest: { timelineItems: { nodes: [], pageInfo: { hasPreviousPage: false } } },
            },
          },
        };
      }
      return read(path);
    },
  } as never);
  const live = activity.pullRequestLiveActivity(7);
  assert.equal(live.headStatusActivityAtMs, Date.parse(recent));
});

const head = "a".repeat(40);
const job = {
  databaseId: 1,
  name: "gate",
  isRequired: true,
  status: "COMPLETED",
  conclusion: "FAILURE",
  checkSuite: {
    databaseId: 10,
    app: { databaseId: 7 },
    commit: { oid: head },
    workflowRun: { databaseId: 11, runAttempt: 2, workflow: { databaseId: 3 } },
  },
};
const status = {
  context: "gate",
  id: "status",
  isRequired: true,
  state: "FAILURE",
  creator: { __typename: "Bot", url: "https://github.com/apps/ci" },
};
function checks(
  pages,
  { merge = null, app = 7, issuer = 7, fail = false, classic = undefined } = {},
) {
  let i = 0;
  return readRequiredChecks("target/repo", head, {
    pullNumber: 123,
    branch: "main",
    read(path) {
      if (path === "apps/ci") return issuer ? { id: issuer, html_url: status.creator.url } : null;
      if (classic !== undefined) return [];
      assert.match(path, /rules\/branches\/main/);
      return [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "gate", integration_id: app }] },
        },
      ];
    },
    readGraphql(query) {
      if (fail) throw Error("unavailable");
      if (i) assert.ok(query.includes('after: "next"'));
      const nodes = pages[i++];
      const contexts = { nodes, pageInfo: { hasNextPage: i < pages.length, endCursor: "next" } };
      return {
        data: {
          repository: {
            ref: { branchProtectionRule: classic },
            pullRequest: {
              headRefOid: head,
              baseRefName: "main",
              baseRefOid: "b".repeat(40),
              potentialMergeCommit: merge,
            },
            object: { oid: head, statusCheckRollup: { contexts } },
          },
        },
      };
    },
  });
}
test("required results follow the paginated PR rollup even without fork associations", () => {
  const result = checks([[{ ...job, isRequired: false }, status], [job]]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.attempts.filter((a) => a.failed).map((a) => a.id),
    ["status:status", "check-run:1"],
  );
  const truncated = checks([[{ ...job, conclusion: "SUCCESS" }], undefined]);
  assert.equal(truncated.complete, false);
  const partial = checks([[job, status]], { issuer: null });
  assert.equal(partial.complete, false);
  assert.deepEqual(
    partial.attempts.map((a) => a.failed),
    [null, true],
  );
  assert.equal(checks([[job, status]], { issuer: 8 }).complete, true);
  for (const r of [
    checks([[job, status]], { app: 8 }),
    checks([[job]], { fail: true }),
    checks([[job, { ...job, databaseId: 2 }]]),
    checks([[{ ...job, conclusion: null }]]),
  ]) {
    assert.equal(r.complete, false);
    assert.deepEqual(
      r.attempts.map((a) => a.failed),
      [null],
    );
  }
});
test("only verified test merge results displace head failures", () => {
  const merge = {
    oid: "c".repeat(40),
    parents: { totalCount: 2, nodes: [{ oid: "b".repeat(40) }, { oid: head }] },
    statusCheckRollup: {
      contexts: { nodes: [{ ...status, state: "PENDING" }], pageInfo: { hasNextPage: false } },
    },
  };
  for (const [potential, expected] of [
    [merge, false],
    [{ ...merge, parents: null }, null],
    [{ ...merge, statusCheckRollup: null }, true],
  ]) {
    assert.deepEqual(
      checks([[job]], { merge: potential }).attempts.map((a) => a.failed),
      [expected],
    );
  }
});

test("a null classic requirement list is incomplete", () => {
  const result = (requiredStatusChecks) =>
    checks([[]], { classic: { requiresStatusChecks: true, requiredStatusChecks } });
  assert.equal(result([]).complete, true);
  assert.equal(result(null).complete, false);
});
test("an expected required status has no reported result", () => {
  const result = (state) => checks([[{ ...status, state }]]);
  assert.equal(result("PENDING").attempts[0].failed, false);
  assert.equal(result("EXPECTED").attempts[0].failed, null);
});

test("only a recorded retirement on the evaluated target clears the aggregate", () => {
  const base = "b".repeat(40);
  const run = {
    id: 11,
    run_attempt: 2,
    check_suite_id: 10,
    workflow_id: 3,
    head_sha: head,
    repository: { full_name: "openclaw/openclaw" },
    event: "pull_request",
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "failure",
  };
  const gate = { ...job, name: "openclaw/ci-gate" };
  const jobs = [gate.name, "checks-fast-baseline-ratchets"].map((name, i) => ({
    name,
    id: i + 1,
    steps: [
      {
        name: i === 0 ? "Verify selected CI lanes" : "Run baseline ratchets",
        status: "completed",
        conclusion: "failure",
      },
    ],
    run_id: 11,
    run_attempt: 2,
    head_sha: head,
    status: "completed",
    conclusion: "failure",
  }));
  const checker = "scripts/check-test-lines-ratchet.mts";
  const exit = "Process completed with exit code 1.";
  const decision = "1d823ecb640480569c085fbe4706d194f4bd2001";
  for (const mode of [
    "retired",
    "unknown",
    "restored",
    "other failure",
    "failed cleanup",
    "extra exit",
    "missing page",
  ]) {
    const result = readRequiredChecks("openclaw/openclaw", head, {
      branch: "main",
      pullNumber: 123,
      readGraphql: () => ({
        data: {
          repository: {
            pullRequest: {
              headRefOid: head,
              baseRefOid: base,
              baseRefName: "main",
              potentialMergeCommit: null,
            },
            object: {
              oid: head,
              statusCheckRollup: { contexts: { nodes: [gate], pageInfo: { hasNextPage: false } } },
            },
          },
        },
      }),
      read(path) {
        if (path === "apps/github-actions")
          return { id: 7, html_url: "https://github.com/apps/github-actions" };
        if (path.includes("/rules/")) return [];
        if (path.endsWith("/runs/11")) return run;
        if (path.includes("/attempts/2/jobs")) {
          const rows = structuredClone(jobs);
          if (mode === "failed cleanup")
            rows[1].steps.push({
              name: "Post cleanup",
              status: "completed",
              conclusion: "failure",
            });
          if (mode === "retired" || mode === "missing page") {
            if (path.endsWith("&page=2"))
              return mode === "missing page" ? null : { total_count: 101, jobs: [rows[1]] };
            const passing = Array.from({ length: 99 }, (_, i) => ({
              ...rows[0],
              name: "build",
              id: i + 3,
              conclusion: "success",
              steps: [],
            }));
            return { total_count: 101, jobs: [rows[0], ...passing] };
          }
          return { total_count: 2, jobs: rows };
        }
        if (path.includes("/check-runs/")) {
          const id = path.includes("/check-runs/1") ? 1 : 2;
          const errors =
            id === 1
              ? ["checks-baseline-ratchets finished with failure (selected=true)"]
              : ["baseline-ratchets failed (exit 1)", "test-lines failed (exit 1)"];
          errors.push(exit);
          if (id === 1 && mode === "extra exit") errors.push(exit);
          if (id === 2 && mode === "other failure") errors.push("lint failed (exit 1)");
          if (path.includes("/annotations"))
            return errors.map((message) => ({ annotation_level: "failure", message }));
          return {
            ...jobs[id - 1],
            check_suite: { id: 10 },
            app: { id: 7 },
            output: { annotations_count: errors.length },
          };
        }
        if (path.includes("/commits?")) return mode === "unknown" ? [] : [{ sha: decision }];
        if (path.includes("/contents/scripts/")) return { sha: "same" };
        if (path.includes("/contents/package.json")) {
          const scripts = {
            "check:baseline-ratchets": "node scripts/ci-baseline-ratchets.mts",
            ...(path.endsWith(head) ? { "check:test-lines-ratchet": "node " + checker } : {}),
          };
          return {
            encoding: "base64",
            content: Buffer.from(JSON.stringify({ scripts })).toString("base64"),
          };
        }
        if (path.includes("/compare/"))
          return {
            base_commit: { sha: base },
            total_commits: 1,
            commits: [{ sha: head }],
            files: [{ filename: mode === "restored" ? checker : "src/index.ts" }],
          };
        throw Error(path);
      },
    });
    const snapshot = { headSha: head, requiredChecks: result };
    assert.equal(
      requiredCheckSummary(snapshot, head, base).blockers.length,
      mode === "retired" ? 0 : 1,
      mode,
    );
    assert.equal(requiredCheckSummary(snapshot, head, head).blockers.length, 1);
  }
});
