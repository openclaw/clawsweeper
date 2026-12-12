import assert from "node:assert/strict";
import test from "node:test";
import { readCommitChecks, readRequiredChecks } from "../dist/github-commit-checks.js";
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
const run = {
  id: 1,
  name: "build",
  head_sha: head,
  app: { id: 7, slug: "github-actions" },
  check_suite: { id: 10 },
  status: "completed",
  conclusion: "failure",
};
const workflow = {
  id: 11,
  workflow_id: 3,
  node_id: "workflow",
  run_attempt: 1,
  check_suite_id: 10,
  head_sha: head,
  path: "policy/checks/.github/workflows/required.yml@main",
  event: "pull_request",
  status: "completed",
  conclusion: "failure",
  pull_requests: [{ number: 123, base: { ref: "main" }, head: { sha: head } }],
};
function required({
  native = [],
  latest = [run],
  workflows = [workflow],
  workflowCount = workflows.length,
  attemptJobs = [],
  graphqlErrorOnPage = -1,
  pullRequest = { headRefOid: head, baseRefName: "main" },
  classicChecks = [],
  sourceRepo = "policy/checks",
  fileSha = head,
  workflowChanged = false,
  rules = [],
  nativePages = [{ nodes: native, pageInfo: { hasNextPage: false } }],
} = {}) {
  let page = 0;
  return readRequiredChecks("target/repo", head, {
    branch: "main",
    pullNumber: 123,
    read: (path) => {
      if (path.includes("/rules/")) return rules;
      if (path.includes("/compare/"))
        return { status: "ahead", merge_base_commit: { sha: fileSha } };
      if (path.includes("/contents/"))
        return { sha: workflowChanged && path.endsWith(head) ? "new" : "original" };
      if (path === `repos/${sourceRepo}/commits/main`) return { sha: head };
      if (path === "repositories/7")
        return { id: 7, full_name: sourceRepo, default_branch: "main" };
      if (path === "apps/verified") return { id: 7, html_url: "https://github.com/apps/verified" };
      if (path === "apps/other") return { id: 8, html_url: "https://github.com/apps/other" };
      if (path.includes("/attempts/"))
        return { total_count: attemptJobs.length, jobs: attemptJobs };
      if (path.includes(`/actions/runs?head_sha=${head}&`))
        return path.endsWith("page=1")
          ? { total_count: workflowCount, workflow_runs: workflows }
          : null;
      if (path.includes("/check-runs")) {
        const runs = latest.filter((run) => path.includes(`/check-suites/${run.check_suite.id}/`));
        return { total_count: runs.length, check_runs: runs };
      }
      throw new Error(`unexpected required-check read: ${path}`);
    },
    readGraphql: (query) => {
      if (query.includes("... on WorkflowRun")) {
        const path = ".github/workflows/required.yml";
        const file = {
          path,
          repositoryName: sourceRepo,
          repositoryFileUrl: `https://github.com/${sourceRepo}/blob/${fileSha}/${path}`,
        };
        return { data: { node: { databaseId: workflow.id, file } } };
      }
      const ref = {
        branchProtectionRule: {
          requiresStatusChecks: classicChecks.length > 0,
          requiredStatusChecks: classicChecks,
        },
      };
      const object = {
        oid: head,
        statusCheckRollup: nativePages ? { contexts: nativePages[page++] } : null,
      };
      return {
        ...(page - 1 === graphqlErrorOnPage ? { errors: [{ message: "unavailable field" }] } : {}),
        data: { repository: { ref, object, pullRequest } },
      };
    },
  });
}

const nativeRun = {
  databaseId: 1,
  name: "build",
  isRequired: true,
  checkSuite: {
    databaseId: 10,
    app: { databaseId: 7, slug: "github-actions" },
    commit: { oid: head },
  },
};
const nativeStatus = { id: "status-node", context: "gate", state: "FAILURE", isRequired: true };

test("native requiredness and suite latest state distinguish failures, retries and unknown evidence", () => {
  const manual = { ...workflow, id: 12, check_suite_id: 20, event: "workflow_dispatch" };
  const interrupted = { ...run, conclusion: "timed_out" };
  assert.equal(
    required({ native: [nativeRun], latest: [interrupted], workflows: [workflow, manual] })
      .attempts[0].failed,
    true,
  );
  assert.deepEqual(required({ native: [{ ...nativeRun, isRequired: false }] }).attempts, []);
  assert.equal(
    required({ native: [nativeRun], latest: [{ ...run, head_sha: "other" }] }).attempts[0].failed,
    null,
  );
  const partial = required({
    native: [nativeRun],
    workflowCount: 2,
    latest: [{ ...run, id: 2, status: "queued", conclusion: null }],
  });
  assert.deepEqual([partial.complete, partial.attempts[0].failed], [false, false]);
  assert.equal(required({ native: [nativeRun], latest: [] }).attempts[0].failed, null);
  const newer = { ...workflow, id: 12, check_suite_id: 20 };
  const next = { ...nativeRun, checkSuite: { ...nativeRun.checkSuite, databaseId: 20 } };
  const latest = [
    run,
    { ...run, id: 2, check_suite: { id: 20 }, status: "queued", conclusion: null },
  ];
  for (const [pull_requests, failed] of [
    [workflow.pull_requests, false],
    [[{ number: 456 }], true],
  ]) {
    assert.equal(
      required({
        native: [nativeRun, next],
        latest,
        workflows: [workflow, { ...newer, pull_requests }],
      }).attempts.some((attempt) => attempt.failed),
      failed,
    );
  }
});

const policy = (ref = {}) => [
  {
    type: "workflows",
    parameters: {
      workflows: [{ repository_id: 7, path: ".github/workflows/required.yml", ...ref }],
    },
  },
];

test("a test merge with results takes precedence over checks on the branch", () => {
  const baseRefOid = "b".repeat(40);
  const contexts = { nodes: [nativeStatus], pageInfo: { hasNextPage: false } };
  const parents = { totalCount: 2, nodes: [{ oid: baseRefOid }, { oid: head }] };
  const potentialMergeCommit = { oid: "c".repeat(40), parents, statusCheckRollup: { contexts } };
  const pullRequest = { headRefOid: head, baseRefOid, baseRefName: "main", potentialMergeCommit };
  const native = [{ ...nativeStatus, state: "SUCCESS" }];
  const rules = policy();
  assert.deepEqual(
    required({ native, pullRequest, rules }).attempts.map((a) => a.failed),
    [true, true],
  );
  contexts.nodes = [];
  assert.equal(required({ native, pullRequest }).attempts[0].failed, false);
  pullRequest.baseRefName = "other";
  assert.deepEqual(required({ native, pullRequest }), { complete: false, attempts: [] });
  assert.equal(required({ nativePages: null }).complete, true);
});

test("a configured context stays unresolved until its required source is observed", () => {
  const rules = [
    {
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "build", integration_id: 7 }] },
    },
  ];
  const otherApp = {
    ...nativeRun,
    checkSuite: { ...nativeRun.checkSuite, app: { databaseId: 8, slug: "another-app" } },
  };
  for (const native of [[], [{ ...nativeRun, isRequired: null }], [otherApp]]) {
    assert.ok(
      required({ rules, native }).attempts.some(
        (result) => result.name === "build" && result.failed === null,
      ),
    );
  }
  const classicChecks = [{ context: "build", app: null }];
  for (const [slug, unresolved] of [
    ["verified", false],
    ["other", true],
  ]) {
    const status = {
      ...nativeStatus,
      context: "build",
      state: "PENDING",
      creator: { __typename: "Bot", url: "https://github.com/apps/" + slug },
    };
    const states = required({ rules, classicChecks, native: [status] }).attempts.map(
      (a) => a.failed,
    );
    assert.deepEqual(states, unresolved ? [false, null] : [false]);
    const pinned = required({ rules, native: [{ ...status, state: "FAILURE" }] });
    assert.deepEqual(
      pinned.attempts.map((a) => a.failed),
      unresolved ? [null] : [true],
    );
  }
  const foreign = { ...workflow, pull_requests: [{ number: 456 }] };
  assert.equal(
    required({ rules, native: [nativeRun], workflows: [foreign] }).attempts[0].failed,
    true,
  );
  const pages = [
    { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } },
    { nodes: [nativeRun], pageInfo: { hasNextPage: false } },
  ];
  const seen = required({
    rules,
    nativePages: pages,
    graphqlErrorOnPage: 0,
    latest: [{ ...run, status: "queued", conclusion: null }],
  });
  assert.deepEqual([seen.complete, seen.attempts.map((a) => a.failed)], [false, [false]]);
});

test("a named Actions rerun supersedes the old result only when its attempt identifies the job", () => {
  const rerun = { ...workflow, run_attempt: 2, status: "queued" };
  const queued = {
    ...run,
    id: 2,
    run_id: workflow.id,
    run_attempt: 2,
    status: "queued",
    conclusion: null,
  };
  for (const [status, attemptJobs, expected] of [
    ["queued", [], null],
    ["in_progress", [queued], false],
    ["completed", [{ ...run, run_id: workflow.id, conclusion: "success" }], false],
    ["completed", [{ ...queued, run_attempt: 1 }], null],
    ["completed", [{ ...queued, name: "another job" }], true],
  ]) {
    assert.equal(
      required({ native: [nativeRun], workflows: [{ ...rerun, status }], attemptJobs }).attempts[0]
        .failed,
      expected,
    );
  }
  const cancelled = required({ native: [nativeRun], latest: [{ ...run, conclusion: "cancelled" }] })
    .attempts[0];
  assert.deepEqual([cancelled.failed, cancelled.conclusion], [true, "cancelled"]);
});

test("workflow-only rules require exact source, head and PR, and use the newest associated attempt", () => {
  const rules = policy({ ref: "main" });
  const local = { ...workflow, path: ".github/workflows/required.yml@main", conclusion: "success" };
  assert.equal(
    required({ rules, workflows: [local], sourceRepo: "target/repo" }).attempts[0].failed,
    false,
  );
  assert.equal(required({ rules, workflows: [local] }).attempts[0].failed, null);
  assert.equal(
    required({
      rules: policy(),
      workflows: [{ ...workflow, path: workflow.path.replace("@main", "@refs/heads/main") }],
    }).attempts[0].failed,
    true,
  );
  for (const changes of [
    { head_sha: "b".repeat(40) },
    { path: "other/path@main" },
    { event: "workflow_dispatch" },
  ]) {
    const result = required({ rules, workflows: [{ ...workflow, ...changes }] });
    assert.equal(result.attempts[0].failed, null);
  }
  for (const path of [".github/workflows/required.yml", local.path]) {
    const advanced = {
      rules,
      workflows: [{ ...local, path }],
      sourceRepo: "target/repo",
      fileSha: "b".repeat(40),
    };
    assert.equal(required(advanced).attempts[0].failed, false);
    assert.equal(required({ ...advanced, workflowChanged: true }).attempts[0].failed, null);
  }
  const other = { ...workflow, id: 12, conclusion: "success", pull_requests: [{ number: 124 }] };
  assert.equal(required({ rules, workflows: [workflow, other] }).attempts[0].failed, true);
  for (const workflows of [
    [{ ...workflow, pull_requests: [] }],
    [workflow, { ...other, pull_requests: [] }],
  ]) {
    const unknown = required({ rules, workflows });
    assert.equal(unknown.complete, false);
    assert.equal(unknown.attempts[0].failed, null);
  }
  assert.equal(
    required({ rules, workflows: [workflow, { ...workflow, run_attempt: 2, status: "queued" }] })
      .attempts[0].failed,
    false,
  );
});
