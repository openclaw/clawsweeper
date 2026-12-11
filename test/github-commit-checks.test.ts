import assert from "node:assert/strict";
import test from "node:test";
import { readCommitChecks } from "../dist/github-commit-checks.js";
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
  rules = [],
  nativeComplete = true,
  rulesAvailable = true,
  checkFeedAvailable = true,
} = {}) {
  const read = (path) =>
    path.includes("/rules/")
      ? rulesAvailable
        ? rules
        : null
      : path === "repositories/7"
        ? { id: 7, full_name: "policy/checks" }
        : path.includes("/actions/runs?")
          ? { total_count: workflows.length, workflow_runs: workflows }
          : path.includes("/check-runs")
            ? { total_count: latest.length, check_runs: latest }
            : path.includes("/status?")
              ? { total_count: 0, statuses: [] }
              : null;
  return readCommitChecks({
    repository: "target/repo",
    sha: head,
    readPages: (paths) => paths.map((path) => (checkFeedAvailable ? read(path) : null)),
    requiredForBranch: {
      branch: "main",
      pullNumber: 123,
      read: (paths) => paths.map((path) => ({ ok: true, value: read(path) })),
      readGraphql: () => ({
        data: {
          repository: {
            object: {
              oid: head,
              statusCheckRollup: {
                contexts: { nodes: native, pageInfo: { hasNextPage: !nativeComplete } },
              },
            },
          },
        },
      }),
    },
  }).requiredChecks;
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
  for (const [node, latest, workflows, blocked] of [
    [nativeRun, [run], [workflow], true],
    [{ ...nativeRun, isRequired: false }, [run], [workflow], false],
    [{ ...nativeRun, isRequired: null }, [run], [workflow], false],
    [nativeRun, [{ ...run, id: 2, status: "queued", conclusion: null }], [workflow], false],
    [nativeRun, [{ ...run, conclusion: "success" }], [workflow], false],
    [nativeRun, [{ ...run, conclusion: "timed_out" }], [workflow], true],
    [nativeRun, [{ ...run, conclusion: "action_required" }], [workflow], false],
    [nativeRun, [{ ...run, head_sha: "b".repeat(40) }], [workflow], false],
    [nativeRun, [{ ...run, app: { id: 8 } }], [workflow], false],
    [nativeRun, [], [workflow], false],
    [nativeRun, [run], [workflow, { ...workflow, id: 12, check_suite_id: 20 }], false],
    [
      nativeRun,
      [run],
      [workflow, { ...workflow, id: 12, check_suite_id: 20, event: "workflow_dispatch" }],
      false,
    ],
  ]) {
    assert.equal(
      required({ native: [node], latest, workflows }).attempts.some((a) => a.failed),
      blocked,
    );
  }
  assert.equal(
    required({ native: [nativeStatus], checkFeedAvailable: false }).attempts[0].failed,
    true,
  );
  assert.equal(
    required({ native: [nativeStatus], nativeComplete: false }).attempts[0].failed,
    true,
  );
  assert.equal(required({ native: [], nativeComplete: false }).attempts.length, 0);
  assert.equal(
    required({ native: [{ ...nativeStatus, state: "PENDING" }] }).attempts[0].failed,
    false,
  );
});

test("native authority follows pagination rather than dropping required statuses after the first page", () => {
  let page = 0;
  const result = readCommitChecks({
    repository: "target/repo",
    sha: head,
    readPages: (paths) =>
      paths.map((path) =>
        path.includes("check-runs")
          ? { total_count: 0, check_runs: [] }
          : { total_count: 0, statuses: [] },
      ),
    requiredForBranch: {
      branch: "main",
      pullNumber: 123,
      read: (paths) => paths.map(() => ({ ok: true, value: [] })),
      readGraphql: () => ({
        data: {
          repository: {
            object: {
              oid: head,
              statusCheckRollup: {
                contexts:
                  ++page === 1
                    ? { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } }
                    : { nodes: [nativeStatus], pageInfo: { hasNextPage: false } },
              },
            },
          },
        },
      }),
    },
  });
  assert.equal(result.requiredChecks.attempts[0].failed, true);
});

test("workflow-only rules require exact source, head and PR, and use the newest associated attempt", () => {
  const rules = [
    {
      type: "workflows",
      parameters: {
        workflows: [{ repository_id: 7, path: ".github/workflows/required.yml", ref: "main" }],
      },
    },
  ];
  for (const [changes, blocked] of [
    [{}, true],
    [{ conclusion: "success" }, false],
    [{ status: "queued", conclusion: null }, false],
    [{ pull_requests: [] }, false],
    [{ head_sha: "b".repeat(40) }, false],
    [{ path: "other/path@main" }, false],
    [{ event: "workflow_dispatch" }, false],
  ]) {
    assert.equal(
      required({ rules, workflows: [{ ...workflow, ...changes }] }).attempts.some((a) => a.failed),
      blocked,
    );
  }
  const other = { ...workflow, id: 12, conclusion: "success", pull_requests: [{ number: 124 }] };
  assert.equal(required({ rules, workflows: [workflow, other] }).attempts[0].failed, true);
  for (const workflows of [
    [{ ...workflow, pull_requests: [] }],
    [workflow, { ...other, pull_requests: [] }],
  ]) {
    const unknown = required({ rules, workflows });
    assert.equal(unknown.complete, false);
    assert.deepEqual(unknown.attempts, []);
  }
  assert.equal(
    required({ rules, workflows: [workflow, { ...workflow, run_attempt: 2, status: "queued" }] })
      .attempts[0].failed,
    false,
  );
});
