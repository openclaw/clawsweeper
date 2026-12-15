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
  id: "CR_kwDOQb6kR88AAAAi_FCHbg",
  name: "gate",
  isRequired: true,
  status: "COMPLETED",
  conclusion: "FAILURE",
  checkSuite: {
    id: "CS_kwDOQb6kR88AAAAb7BIg0w",
    app: { databaseId: 7 },
    commit: { oid: head },
    workflowRun: {
      id: "WFR_kwLOQb6kR88AAAAKUKf_iw",
      runAttempt: 2,
      workflow: { id: "W_kwDOQb6kR84Mgm2e" },
    },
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
  {
    merge = null,
    app = 7,
    issuer = 7,
    fail = false,
    classic = undefined,
    missingRef = false,
    nullRollup = false,
    fieldError = false,
    fieldErrorPath = undefined as string[] | undefined,
    jobs = {},
  } = {},
) {
  let i = 0;
  return readRequiredChecks("target/repo", head, {
    pullNumber: 123,
    branch: "main",
    read(path) {
      if (path.startsWith("repos/target/repo/actions/jobs/")) return jobs[path] ?? null;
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
      if (i) assert.ok(query.includes(`after: "page-${i}"`));
      const nodes = pages[i++];
      const contexts = {
        nodes,
        pageInfo: { hasNextPage: i < pages.length, endCursor: `page-${i}` },
      };
      return {
        ...(fieldError
          ? {
              errors: [
                {
                  message: "rollup unavailable",
                  ...(fieldErrorPath ? { path: fieldErrorPath } : {}),
                },
              ],
            }
          : {}),
        data: {
          repository: {
            ref: missingRef ? null : { branchProtectionRule: classic ?? null },
            pullRequest: {
              headRefOid: head,
              baseRefName: "main",
              baseRefOid: "b".repeat(40),
              potentialMergeCommit: merge,
            },
            object: { oid: head, statusCheckRollup: nullRollup ? null : { contexts } },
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
    ["status:status", `check-run:${job.id}`],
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
    checks([[job, { ...job, id: "different-check-run" }]]),
    checks([[{ ...job, conclusion: null }]]),
  ]) {
    assert.equal(r.complete, false);
    assert.deepEqual(
      r.attempts.map((a) => a.failed),
      [null],
    );
  }
});
test("verified per-job attempts select newer reruns without hiding tied jobs", () => {
  const url = "https://github.com/target/repo/actions/runs/44302860171";
  const suite = {
    ...job.checkSuite,
    workflowRun: { ...job.checkSuite.workflowRun, url },
  };
  const older = { ...job, checkSuite: suite, detailsUrl: `${url}/job/1` };
  const newer = {
    ...older,
    id: "CR_newer",
    status: "IN_PROGRESS",
    conclusion: null,
    detailsUrl: `${url}/job/2`,
  };
  const jobs = Object.fromEntries(
    [older, newer].map((row, index) => [
      `repos/target/repo/actions/jobs/${index + 1}`,
      {
        node_id: row.id,
        name: row.name,
        head_sha: head,
        html_url: row.detailsUrl,
        run_url: "https://api.github.com/repos/target/repo/actions/runs/44302860171",
        run_attempt: index + 1,
        status: row.status.toLowerCase(),
        conclusion: row.conclusion?.toLowerCase() ?? null,
      },
    ]),
  );
  let version;
  for (const pages of [[[older], [newer]], [[newer], [older]], [[older, newer, older]]]) {
    const result = checks(pages, { jobs });
    assert.equal(result.complete, true);
    assert.deepEqual(
      result.attempts.map(({ id, failed }) => ({ id, failed })),
      [{ id: "check-run:CR_newer", failed: false }],
    );
    assert.equal(result.attempts[0].pending, true);
    version ??= result.attempts[0].version;
    assert.equal(result.attempts[0].version, version);
  }
  const unresolved = { ...status, context: "unrelated", state: "EXPECTED" };
  for (const order of [
    [unresolved, older, newer],
    [unresolved, newer, older],
    [older, unresolved, newer],
    [newer, unresolved, older],
    [older, newer, unresolved],
    [newer, older, unresolved],
  ]) {
    const result = checks(
      order.map((row) => [row]),
      { jobs },
    );
    assert.equal(result.complete, false);
    assert.equal(result.attempts.find((row) => row.name === "gate")?.id, "check-run:CR_newer");
    assert.equal(result.attempts.find((row) => row.name === "gate")?.failed, false);
    assert.deepEqual(
      requiredCheckSummary({ headSha: head, requiredChecks: result }, head).blockers,
      [
        { name: "unrelated", failed: null },
        { name: "gate", failed: null, conclusion: "pending" },
      ],
    );
  }
  for (const pages of [
    [[older], [newer]],
    [[newer], [older]],
  ]) {
    for (const result of [
      checks([...pages, undefined], { jobs }),
      checks(pages, {
        jobs,
        fieldError: true,
        fieldErrorPath: ["repository", "object", "statusCheckRollup", "contexts"],
      }),
    ]) {
      assert.equal(result.complete, false);
      assert.deepEqual(
        result.attempts.map(({ id, failed }) => ({ id, failed })),
        [{ id: `check-run:${older.id}`, failed: true }],
      );
      const summary = requiredCheckSummary({ headSha: head, requiredChecks: result }, head);
      assert.deepEqual(summary.blockers, [
        { name: "gate", failed: null },
        { name: "the required check list", failed: null },
      ]);
    }
  }
  const sibling = { ...older, id: "CR_sibling", detailsUrl: `${url}/job/3` };
  const tiedJobs = {
    ...jobs,
    "repos/target/repo/actions/jobs/3": {
      ...jobs["repos/target/repo/actions/jobs/1"],
      node_id: sibling.id,
      html_url: sibling.detailsUrl,
    },
  };
  for (const order of [
    [older, sibling, newer],
    [older, newer, sibling],
    [sibling, older, newer],
    [sibling, newer, older],
    [newer, older, sibling],
    [newer, sibling, older],
  ]) {
    const result = checks(
      order.map((row) => [row]),
      { jobs: tiedJobs },
    );
    assert.equal(result.complete, false);
    assert.deepEqual(
      result.attempts.map(({ failed }) => failed),
      [null],
    );
  }
  for (const evidence of [
    {},
    {
      ...jobs,
      "repos/target/repo/actions/jobs/2": {
        ...jobs["repos/target/repo/actions/jobs/2"],
        run_attempt: 1,
      },
    },
    {
      ...jobs,
      "repos/target/repo/actions/jobs/2": {
        ...jobs["repos/target/repo/actions/jobs/2"],
        head_sha: "c".repeat(40),
      },
    },
  ]) {
    const result = checks([[older, newer]], { jobs: evidence });
    assert.equal(result.complete, false);
    assert.deepEqual(
      result.attempts.map(({ failed }) => failed),
      [null],
    );
  }
});

test("opaque check identities retain failures and keep missing evidence unresolved", () => {
  const result = checks([[job]]);
  assert.equal(result.complete, true);
  assert.equal(result.attempts[0].id, `check-run:${job.id}`);
  assert.equal(result.attempts[0].failed, true);
  assert.ok(result.attempts[0].key.includes(job.checkSuite.workflowRun.workflow.id));
  assert.ok(result.attempts[0].version.includes(job.checkSuite.workflowRun.id));
  for (const incomplete of [
    { ...job, id: null },
    { ...job, checkSuite: { ...job.checkSuite, id: null } },
    { ...job, checkSuite: { ...job.checkSuite, app: null } },
  ]) {
    const state = checks([[incomplete]]);
    assert.equal(state.complete, false);
    assert.ok(state.attempts.some((attempt) => attempt.failed === null));
  }
  const nonActions = checks([[{ ...job, checkSuite: { ...job.checkSuite, workflowRun: null } }]]);
  assert.equal(nonActions.complete, true);
  assert.equal(nonActions.attempts[0].failed, true);
});
test("only verified test merge results displace head failures", () => {
  const merge = {
    oid: "c".repeat(40),
    parents: { totalCount: 2, nodes: [{ oid: "b".repeat(40) }, { oid: head }] },
    statusCheckRollup: {
      contexts: { nodes: [{ ...status, state: "PENDING" }], pageInfo: { hasNextPage: false } },
    },
  };
  const headError = checks([[job]], {
    merge,
    fieldError: true,
    fieldErrorPath: ["repository", "object", "statusCheckRollup"],
  });
  assert.equal(headError.complete, true);
  assert.equal(headError.attempts[0].failed, false);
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

test("an unreadable continuation preserves verified test-merge failures", () => {
  const merge = "c".repeat(40);
  for (const nextOid of [null, "d".repeat(40)]) {
    let page = 0;
    const result = readRequiredChecks("target/repo", head, {
      branch: "main",
      pullNumber: 123,
      read: () => [],
      readGraphql(query) {
        if (page++) {
          assert.ok(query.includes(merge));
          return { data: { repository: { object: nextOid === null ? null : { oid: nextOid } } } };
        }
        return {
          data: {
            repository: {
              pullRequest: {
                headRefOid: head,
                baseRefName: "main",
                baseRefOid: "b".repeat(40),
                potentialMergeCommit: {
                  oid: merge,
                  parents: { totalCount: 2, nodes: [{ oid: "b".repeat(40) }, { oid: head }] },
                  statusCheckRollup: {
                    contexts: {
                      nodes: [status],
                      pageInfo: { hasNextPage: true, endCursor: "next" },
                    },
                  },
                },
              },
              object: { oid: head, statusCheckRollup: null },
            },
          },
        };
      },
    });
    assert.equal(result.complete, false);
    assert.equal(
      result.attempts.find((attempt) => attempt.name === "gate")?.failed,
      nextOid === null ? true : null,
    );
    if (nextOid === null) {
      assert.equal(result.mergeSha, merge);
      const summary = requiredCheckSummary({ headSha: head, requiredChecks: result }, head);
      assert.ok(summary.blockers.some((blocker) => blocker.failed === true));
      assert.ok(summary.blockers.some((blocker) => blocker.failed === null));
    } else {
      assert.equal(result.baseSha, "b".repeat(40));
      assert.equal(result.mergeSha, null);
    }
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
  assert.equal(result("PENDING").attempts[0].pending, true);
  assert.equal(result("SUCCESS").attempts[0].pending, undefined);
  assert.equal(result("EXPECTED").attempts[0].failed, null);
});

test("failed required results remain held even when labeled historical", () => {
  const requiredChecks = checks([[job]]);
  assert.equal(requiredChecks.complete, true);
  assert.equal(requiredChecks.attempts[0].failed, true);
  const expected = [{ name: "gate", failed: true }];
  assert.deepEqual(
    requiredCheckSummary({ headSha: head, requiredChecks }, head).blockers,
    expected,
  );
  const historical = {
    ...requiredChecks,
    attempts: requiredChecks.attempts.map((attempt) => ({ ...attempt, historical: true })),
  };
  assert.deepEqual(
    requiredCheckSummary({ headSha: head, requiredChecks: historical }, head).blockers,
    expected,
  );
});

test("an explicit empty rollup is complete only without missing requirements or read errors", () => {
  const empty = { nullRollup: true, classic: { requiresStatusChecks: false } };
  assert.equal(checks([[]], empty).complete, true);
  assert.equal(checks([[]], { ...empty, classic: null }).complete, true);
  assert.equal(checks([[]], { ...empty, missingRef: true }).complete, false);
  assert.deepEqual(checks([[]], empty).attempts, []);
  assert.equal(checks([[]], { ...empty, fieldError: true }).complete, false);
  assert.equal(checks([[]], { nullRollup: true }).complete, false);
  assert.equal(
    checks([[]], {
      nullRollup: true,
      classic: { requiresStatusChecks: true, requiredStatusChecks: null },
    }).complete,
    false,
  );
});
