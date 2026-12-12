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
  graphqlErrorOnPage,
  pullRequest = { headRefOid: head, baseRefName: "main" },
  classicChecks = [],
  sourceRepo = "policy/checks",
  fileSha = head,
  workflowChanged = false,
  suiteSha,
  suitePulls = [],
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
      if (path.includes("/contents/.github?ref="))
        return [
          {
            type: "dir",
            path: ".github/workflows",
            sha: workflowChanged && path.endsWith(head) ? "new" : "original",
          },
        ];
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
        const selected =
          workflows.find((r) => query.includes(JSON.stringify(r.node_id))) ?? workflow;
        const checkSuite = {
          databaseId: selected.check_suite_id,
          commit: {
            oid: selected.suiteSha ?? suiteSha ?? pullRequest.potentialMergeCommit?.oid ?? head,
          },
          matchingPullRequests: { totalCount: suitePulls.length, nodes: suitePulls },
        };
        return { data: { node: { databaseId: selected.id, file, checkSuite } } };
      }
      const ref = {
        branchProtectionRule: {
          requiresStatusChecks: classicChecks.length > 0,
          requiredStatusChecks: classicChecks,
        },
      };
      const index = page++;
      const statusCheckRollup = nativePages ? { contexts: nativePages[index] } : null;
      const object = { oid: head, statusCheckRollup };
      return {
        ...(index === graphqlErrorOnPage ? { errors: [{ message: "unavailable field" }] } : {}),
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
const outcome = (options) => required(options).attempts[0].failed;
const states = (options) => required(options).attempts.map((a) => a.failed);
const nativeStatus = { id: "status-node", context: "gate", state: "FAILURE", isRequired: true };

test("native requiredness and suite latest state distinguish failures, retries and unknown evidence", () => {
  const newer = { ...workflow, node_id: "newer", id: 12, check_suite_id: 20 };
  const manual = { ...newer, event: "workflow_dispatch" };
  const native = [nativeRun];
  const interrupted = { ...run, conclusion: "timed_out" };
  assert.equal(outcome({ native, latest: [interrupted], workflows: [workflow, manual] }), true);
  assert.equal(outcome({ native, workflows: [workflow, { ...newer, status: "queued" }] }), null);
  assert.equal(outcome({ native, workflows: [workflow, newer] }), null);
  assert.equal(
    outcome({ native, workflows: [{ ...workflow, event: "push", pull_requests: [] }] }),
    true,
  );
  const replacement = {
    native,
    workflows: [workflow, newer],
    attemptJobs: [{ ...run, id: 2, run_id: newer.id, conclusion: "success" }],
  };
  assert.equal(outcome(replacement), false);
  assert.equal(outcome({ ...replacement, suiteSha: "c".repeat(40) }), true);
  assert.equal(outcome({ native, workflows: [workflow, { ...newer, pull_requests: [] }] }), null);
  assert.deepEqual(required({ native: [{ ...nativeRun, isRequired: false }] }).attempts, []);
  assert.equal(outcome({ native, latest: [{ ...run, head_sha: "other" }] }), null);
  assert.equal(outcome({ native, workflowCount: 2 }), null);
  const partial = required({
    native: [nativeRun],
    workflowCount: 2,
    latest: [{ ...run, id: 2, status: "queued", conclusion: null }],
  });
  assert.deepEqual([partial.complete, partial.attempts[0].failed], [false, false]);
  assert.equal(outcome({ native, latest: [] }), null);
  const next = { ...nativeRun, checkSuite: { ...nativeRun.checkSuite, databaseId: 20 } };
  const latest = [
    run,
    { ...run, id: 2, check_suite: { id: 20 }, status: "queued", conclusion: null },
  ];
  assert.deepEqual(states({ native: [nativeRun, next], latest, workflows: [workflow, manual] }), [
    true,
  ]);
  assert.deepEqual(states({ native: [nativeRun, next], workflows: [workflow], workflowCount: 2 }), [
    null,
  ]);
  for (const [pull_requests, failed] of [
    [workflow.pull_requests, false],
    [[], null],
    [[{ number: 456 }], true],
  ]) {
    const workflows = [workflow, { ...newer, pull_requests }];
    assert.deepEqual(states({ native: [nativeRun, next], latest, workflows }), [failed]);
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
  const fork = { ...workflow, pull_requests: [] };
  const suitePulls = [
    { ...pullRequest, number: 123, repository: { nameWithOwner: "target/repo" } },
  ];
  assert.deepEqual(
    states({
      native,
      pullRequest,
      rules: [...policy(), ...policy()],
      workflows: [fork],
      suitePulls,
    }),
    [true, true],
  );
  const unreadable = {
    ...pullRequest,
    potentialMergeCommit: { ...potentialMergeCommit, statusCheckRollup: null },
  };
  assert.equal(outcome({ native, pullRequest: unreadable, graphqlErrorOnPage: 0 }), null);
  assert.equal(outcome({ native, pullRequest: unreadable }), false);
  assert.deepEqual(states({ pullRequest, rules: policy(), suiteSha: "d".repeat(40) }), [
    true,
    null,
  ]);
  parents.nodes[0].oid = head;
  assert.deepEqual(states({ native: [nativeStatus], pullRequest }), [null]);
  contexts.nodes = [];
  assert.equal(outcome({ native, pullRequest }), false);
  pullRequest.baseRefName = "other";
  assert.deepEqual(required({ native, pullRequest }), { complete: false, attempts: [] });
  assert.equal(required({ nativePages: null }).complete, true);
  assert.equal(required({ nativePages: null, graphqlErrorOnPage: 0 }).complete, false);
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
    const latest = [{ ...run, app: { id: 8 } }];
    const { attempts } = required({ rules, native, latest });
    assert.deepEqual(
      attempts.map(({ name, failed }) => [name, failed]),
      [["build", null]],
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
    assert.deepEqual(
      states({ rules, classicChecks, native: [status] }),
      unresolved ? [false, null] : [false],
    );
    const pinned = { rules, native: [{ ...status, state: "FAILURE" }] };
    const { attempts } = required(pinned);
    assert.deepEqual(
      attempts.map((a) => [a.failed, a.issuerAppId]),
      unresolved ? [[null, undefined]] : [[true, 7]],
    );
  }
  const foreign = { ...workflow, pull_requests: [{ number: 456 }] };
  assert.deepEqual(states({ rules, native: [nativeRun], workflows: [foreign] }), [null]);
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
    const workflows = [{ ...rerun, status }];
    assert.equal(outcome({ native: [nativeRun], workflows, attemptJobs }), expected);
  }
  const targetUrl = "https://github.com/target/repo/actions/runs/11";
  const status = { ...nativeStatus, targetUrl, description: "Gate failed" };
  for (const execution of [
    rerun,
    { ...workflow, event: "workflow_dispatch" },
    { ...workflow, pull_requests: [{ number: 456 }] },
  ]) {
    const [gate] = required({
      native: [status, nativeRun],
      workflows: [{ ...execution, status: "completed" }],
      attemptJobs: [{ ...run, run_id: 11 }],
    }).attempts;
    assert.deepEqual([gate.failed, gate.failedJobIds], [true, undefined]);
  }
  const [linked] = required({
    native: [status, nativeRun],
    workflows: [{ ...workflow, event: "pull_request_review" }],
    attemptJobs: [{ ...run, run_id: 11 }],
  }).attempts;
  assert.deepEqual(linked.failedJobIds, [run.id]);
  const cancelled = required({ native: [nativeRun], latest: [{ ...run, conclusion: "cancelled" }] })
    .attempts[0];
  assert.deepEqual([cancelled.failed, cancelled.conclusion], [true, "cancelled"]);
});

test("workflow-only rules require exact source, head and PR, and use the newest associated attempt", () => {
  const rules = policy({ ref: "main" });
  const local = { ...workflow, path: ".github/workflows/required.yml@main", conclusion: "success" };
  const sourceRepo = "target/repo";
  assert.equal(outcome({ rules, workflows: [local], sourceRepo }), false);
  assert.equal(outcome({ rules, workflows: [local] }), null);
  const qualified = { ...workflow, path: workflow.path.replace("@main", "@refs/heads/main") };
  assert.equal(outcome({ rules: policy(), workflows: [qualified] }), true);
  for (const changes of [
    { head_sha: "b".repeat(40) },
    { path: "other/path@main" },
    { event: "workflow_dispatch" },
  ]) {
    assert.equal(outcome({ rules, workflows: [{ ...workflow, ...changes }] }), null);
  }
  for (const path of [".github/workflows/required.yml", local.path]) {
    const advanced = {
      rules,
      workflows: [{ ...local, path }],
      sourceRepo,
      fileSha: "b".repeat(40),
    };
    assert.equal(outcome(advanced), false);
    assert.equal(outcome({ ...advanced, workflowChanged: true }), null);
  }
  const success = {
    ...workflow,
    id: 12,
    node_id: "second",
    check_suite_id: 20,
    conclusion: "success",
  };
  const other = { ...success, pull_requests: [{ number: 124 }] };
  const review = { ...success, event: "pull_request_review" };
  const stale = { ...success, suiteSha: "c".repeat(40) };
  for (const newer of [other, review, stale]) {
    assert.equal(outcome({ rules, workflows: [workflow, newer] }), true);
  }
  const pinned = [workflow, stale].map((run) => ({
    ...run,
    path: run.path.replace("@main", "@" + head),
  }));
  assert.equal(outcome({ rules: policy({ sha: head }), workflows: pinned }), true);
  for (const workflows of [
    [{ ...workflow, pull_requests: [] }],
    [workflow, { ...other, pull_requests: [] }],
  ]) {
    const unknown = required({ rules, workflows });
    assert.equal(unknown.complete, false);
    assert.equal(unknown.attempts[0].failed, null);
  }
  const fork = { rules, workflows: [{ ...workflow, pull_requests: [] }] };
  const pull = {
    number: 123,
    headRefOid: head,
    baseRefName: "main",
    repository: { nameWithOwner: "target/repo" },
  };
  const lone = { native: [nativeRun], workflows: fork.workflows };
  assert.equal(outcome(lone), null);
  assert.equal(outcome({ ...lone, suitePulls: [pull] }), true);
  assert.equal(outcome({ ...fork, suitePulls: [pull] }), true);
  assert.equal(outcome({ ...fork, suitePulls: [pull, { ...pull, number: 124 }] }), null);
  const retry = { ...workflow, run_attempt: 2, status: "queued" };
  assert.equal(outcome({ rules, workflows: [workflow, retry] }), false);
});
