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

test("required checks preserve app-scoped history and exclude manual workflows", () => {
  const sha = "a".repeat(40);
  const actions = {
    id: 15368,
    slug: "github-actions",
    html_url: "https://github.com/apps/github-actions",
  };
  const other = { id: 7, slug: "other", html_url: "https://github.com/apps/other" };
  const status = (id, state, app) => ({
    id,
    node_id: state,
    context: "ci/build",
    state,
    creator: { type: "Bot", html_url: app.html_url },
  });
  const check = (id, name, app, conclusion, suite?) => ({
    id,
    name,
    app,
    status: "completed",
    conclusion,
    ...(suite === undefined ? {} : { check_suite: { id: suite } }),
  });
  const workflow = (id, workflow_id, check_suite_id, event) => ({
    id,
    workflow_id,
    check_suite_id,
    event,
    head_sha: sha,
  });
  const failure = status(1, "failure", actions);
  const success = status(2, "success", other);
  const checks = readCommitChecks({
    repository: "openclaw/openclaw",
    sha,
    readPages: (paths) =>
      paths.map((path) => {
        if (!path.includes("/check-runs")) return { total_count: 1, statuses: [success] };
        const runs = [
          check(10, "gate", actions, "failure", 100),
          check(11, "gate", actions, "success", 101),
          check(13, "legacy", actions, "failure", 200),
          check(12, "unbound", other, "failure"),
        ];
        const selected = path.includes("filter=all") ? runs : runs.filter((run) => run.id !== 10);
        return { total_count: selected.length, check_runs: selected };
      }),
    requiredForBranch: {
      branch: "main",
      read: (paths) =>
        paths.map((path) => ({
          ok: true,
          value:
            path.includes("/rules/") &&
            (new URL("https://api.github.com/" + path).searchParams.get("page") ?? "1") === "1"
              ? Array.from({ length: 100 }, () => ({ type: "creation" }))
              : path.includes("/rules/")
                ? [
                    {
                      type: "required_status_checks",
                      parameters: {
                        required_status_checks: [
                          { context: "gate", integration_id: 15368 },
                          { context: "unbound" },
                          { context: "CI/Build", integration_id: 15368 },
                        ],
                      },
                    },
                  ]
                : path.includes("/protection/")
                  ? { checks: [{ context: "legacy", app_id: 15368 }] }
                  : path.includes("/statuses?")
                    ? [success, failure]
                    : path.includes("/actions/runs?")
                      ? {
                          total_count: 4,
                          workflow_runs: [
                            workflow(3, 2, 200, "push"),
                            workflow(4, 2, 201, "push"),
                            workflow(1, 1, 100, "pull_request"),
                            workflow(2, 1, 101, "workflow_dispatch"),
                          ],
                        }
                      : null,
        })),
    },
  });
  assert.equal(checks.complete, true);
  assert.equal(checks.requiredStatusesComplete, true);
  assert.equal(checks.statuses.find((status) => status.id === 1)?.isRequired, true);
  assert.equal(checks.statuses.find((status) => status.id === 2)?.isRequired, false);
  assert.equal(checks.checkRuns.find((run) => run.id === 10)?.isRequired, false);
  assert.equal(checks.checkRuns.find((run) => run.id === 11)?.isRequired, false);
  assert.equal(checks.checkRuns.find((run) => run.id === 12)?.isRequired, true);
  assert.equal(checks.checkRuns.find((run) => run.id === 13)?.isRequired, false);
});

test("explicit required-check absence completes rule authority, unlike ambiguous errors", () => {
  for (const [message, complete] of [
    ["gh: Branch not protected (HTTP 404)", true],
    ["gh: Required status checks not enabled (HTTP 404)", true],
    ["gh: Required status checks not enabled (HTTP 403)", false],
    ["gh: Not Found (HTTP 404)", false],
    ["gh: Resource not accessible by integration (HTTP 403)", false],
  ] as const) {
    const result = readCommitChecks({
      repository: "openclaw/openclaw",
      sha: "a".repeat(40),
      readPages: (paths) =>
        paths.map((path) =>
          path.includes("/check-runs")
            ? { total_count: 0, check_runs: [] }
            : { total_count: 0, statuses: [] },
        ),
      requiredForBranch: {
        branch: "main",
        read: (paths) =>
          paths.map((path) =>
            path.includes("/rules/")
              ? { ok: true, value: [] }
              : { ok: false, error: new Error(message) },
          ),
      },
    });
    assert.equal(result.classicChecksComplete, complete, message);
  }
});

test("ruleset authority remains complete when classic protection is unreadable", () => {
  const result = readCommitChecks({
    repository: "openclaw/openclaw",
    sha: "a".repeat(40),
    readPages: (paths) =>
      paths.map((path) =>
        path.includes("/check-runs")
          ? { total_count: 0, check_runs: [] }
          : { total_count: 0, statuses: [] },
      ),
    requiredForBranch: {
      branch: "main",
      read: (paths) =>
        paths.map((path) =>
          path.includes("/rules/")
            ? { ok: true, value: [] }
            : { ok: false, error: new Error("gh: Not Found (HTTP 404)") },
        ),
    },
  });
  assert.equal(result.rulesetChecksComplete, true);
  assert.equal(result.classicChecksComplete, false);
});

test("unresolved App metadata is read once per snapshot without resolving its issuer", () => {
  let appReads = 0;
  const rows = [3, 2, 1].map((id) => ({
    id,
    node_id: "status-" + id,
    context: "gate",
    state: "failure",
    created_at: "2026-12-11T00:00:0" + id + "Z",
    creator: { type: "Bot", html_url: "https://github.com/apps/unresolved" },
  }));
  const result = readCommitChecks({
    repository: "openclaw/openclaw",
    sha: "a".repeat(40),
    readPages: (paths) =>
      paths.map((path) =>
        path.includes("/check-runs")
          ? { total_count: 0, check_runs: [] }
          : { total_count: 1, statuses: [rows[0]] },
      ),
    requiredForBranch: {
      branch: "main",
      read: (paths) =>
        paths.map((path) => {
          if (path.startsWith("apps/")) {
            appReads += 1;
            return { ok: false, error: new Error("gh: Not Found (HTTP 404)") };
          }
          return {
            ok: true,
            value: path.includes("/rules/")
              ? []
              : path.includes("/protection/")
                ? { checks: [{ context: "gate", app_id: 15368 }] }
                : rows,
          };
        }),
    },
  });
  assert.equal(appReads, 1);
  assert.ok(
    result.statuses.every((status) => status.sourceAppId === null && status.isRequired === null),
  );
});

test("classic required sources are not inferred from bare context names", () => {
  for (const [protection, complete, required] of [
    [{ contexts: ["gate"] }, false, null],
    [{ checks: [{ context: "gate" }] }, false, null],
    [{ checks: [{ context: "gate", app_id: null }] }, true, true],
    [{ checks: [{ context: "gate", app_id: 7 }] }, true, false],
    [{ checks: [{ context: "gate", app_id: 9 }] }, true, true],
  ] as const) {
    const result = readCommitChecks({
      repository: "target/repo",
      sha: "a".repeat(40),
      readPages: (paths) =>
        paths.map((path) =>
          path.includes("/check-runs")
            ? {
                total_count: 1,
                check_runs: [
                  {
                    id: 1,
                    name: "gate",
                    status: "completed",
                    conclusion: "failure",
                    app: { id: 9, slug: "other-app" },
                  },
                ],
              }
            : { total_count: 0, statuses: [] },
        ),
      requiredForBranch: {
        branch: "main",
        read: (paths) =>
          paths.map((path) => ({
            ok: true,
            value: path.includes("/protection/") ? protection : [],
          })),
      },
    });
    assert.equal(result.classicChecksComplete, complete);
    assert.equal(result.checkRuns[0]?.isRequired, required);
  }
});
