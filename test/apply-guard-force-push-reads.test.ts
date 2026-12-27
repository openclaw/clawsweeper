import assert from "node:assert/strict";
import test from "node:test";
import { createApplyGuardActivity } from "../dist/clawsweeper-apply-guard-activity.js";

test("reporter cleanup does not revive a handoff until a new pairing", () => {
  const wait = "status: ⏳ waiting on maintainer";
  const route = "clawsweeper:needs-product-decision";
  const ask = "clawsweeper:needs-info";
  const change = (event: string, name: string, days: number) => ({
    event,
    label: { name },
    created_at: new Date(Date.now() - days * 86400000).toISOString(),
  });
  const timeline = [change("labeled", ask, 1), change("unlabeled", ask, 0)];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: () => timeline,
    ghJson: () => assert.fail("unexpected PR read"),
  } as never);
  const check = () =>
    guard.inactivityHandoffBlock({ kind: "issue", number: 7, labels: [route, wait] }, 60);
  assert.match(check()?.reason ?? "", /reporter handback/);
  timeline[0] = change("labeled", ask, 80);
  assert.equal(check(), null);
  timeline.push(change("unlabeled", wait, 0), change("labeled", wait, 0));
  assert.match(check()?.reason ?? "", /blocks inactivity/);
});

const pull = { created_at: "2026-01-01T00:00:00Z", head: { sha: "head-sha", ref: "feature" } };

function guardWithForcePushPages(pages: Array<{ nodes: unknown[]; startCursor: string | null }>) {
  const graphqlReads: string[][] = [];
  const activity = createApplyGuardActivity({
    targetRepo: () => "openclaw/openclaw",
    ghPaged: () => {
      throw new Error("head activity must not read the REST timeline");
    },
    ghJson: (args: string[]) => {
      if (args[1]?.startsWith("repos/openclaw/openclaw/actions/runs?"))
        return { workflow_runs: [] };
      if (args[1] !== "graphql") throw new Error(`unexpected read ${args.join(" ")}`);
      graphqlReads.push(args);
      const page = pages[graphqlReads.length - 1]!;
      return {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: page.nodes,
                pageInfo: {
                  hasPreviousPage: page.startCursor !== null,
                  startCursor: page.startCursor,
                },
              },
            },
          },
        },
      };
    },
  } as never);
  return { activity, graphqlReads };
}

test("head activity pages back through force pushes to find the head's push", () => {
  // Newest page: later pushes to other commits; the head's push is one page older.
  const { activity, graphqlReads } = guardWithForcePushPages([
    {
      nodes: [{ createdAt: "2026-03-01T00:00:00Z", afterCommit: { oid: "other" } }],
      startCursor: "cursor-1",
    },
    {
      nodes: [
        { createdAt: "2026-02-03T00:00:00Z", afterCommit: { oid: "head-sha" } },
        // Commits GitHub no longer has resolve to null and never match the head.
        { createdAt: "2026-02-04T00:00:00Z", afterCommit: null },
      ],
      startCursor: null,
    },
  ]);
  assert.deepEqual(activity.pullRequestHeadActivity(7, pull), {
    headSha: "head-sha",
    headActivityAtMs: Date.parse("2026-02-03T00:00:00Z"),
  });
  assert.equal(graphqlReads.length, 2);
  assert.ok(graphqlReads[1]!.includes("before=cursor-1"));
  assert.ok(graphqlReads[0]!.includes("number=7"));
});

test("authorization evidence is bound to the live PR, workflow and head, not rerun time", () => {
  const created_at = "2026-01-02T00:00:00Z";
  const run_started_at = "2026-02-20T00:00:00Z";
  const source = {
    event: "pull_request",
    workflow_id: 1,
    id: 71,
    head_sha: "head-sha",
    pull_requests: [{ number: 7 }],
    created_at,
    run_started_at,
  };
  const approval = { ...source, conclusion: "action_required" };
  const activity = (runs: unknown[], total_count = runs.length) =>
    createApplyGuardActivity({
      targetRepo: () => "openclaw/openclaw",
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: runs, total_count };
        assert.match(path, /runs\/71\/jobs[?]filter=all/);
        const start = runs[0]?.run_attempt === 1 ? run_started_at : created_at;
        return {
          total_count: 1,
          jobs: [
            {
              run_id: 71,
              head_sha: "head-sha",
              started_at: start,
              steps: [{ status: "completed", conclusion: "success", started_at: start }],
            },
          ],
        };
      },
      ghPaged: () => assert.fail("unexpected read"),
    } as never).pullRequestHeadActivity(7, pull, [], true);
  assert.equal(activity([approval]).ciAuthorizationPending, true);
  assert.equal(activity([{ ...approval, head_sha: "old" }]).ciAuthorizationPending, undefined);
  assert.equal(
    activity([{ ...approval, pull_requests: [{ number: 8 }] }]).ciAuthorizationPending,
    undefined,
  );
  assert.equal(
    activity([{ ...source, run_attempt: 1 }]).headActivityAtMs,
    Date.parse(run_started_at),
  );
  assert.equal(activity([{ ...source, run_attempt: 2 }]).headActivityAtMs, Date.parse(created_at));
  assert.throws(() => activity([source], 2), /incomplete/);
});

test("pending CI without a PR number requires a unique matching source", () => {
  const head = { ...pull.head, repo: { id: 42, full_name: "fork/project" } };
  const run = {
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: "2026-01-02T00:00:00Z",
    status: "action_required",
    workflow_id: 8,
    pull_requests: [],
  };
  const prs = [{ number: 7, head, closed_at: null as string | null }];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: (path: string) => {
      assert.equal(path, "repos/example/project/pulls?state=all&head=fork%3Afeature");
      return prs;
    },
    ghJson: ([, path]: string[]) => {
      assert.match(path, /actions\/runs[?]/);
      return { workflow_runs: [run] };
    },
  } as never);
  const activity = () => guard.pullRequestHeadActivity(7, { ...pull, head }, [], true);
  assert.equal(activity().ciAuthorizationPending, true);
  const other = { number: 8, head, closed_at: null as string | null };
  prs.push(other);
  assert.throws(activity, /uniquely identify/);
  other.closed_at = "2026-01-05T00:00:00Z";
  assert.throws(activity, /uniquely identify/);
  other.closed_at = "2025-12-01T00:00:00Z";
  assert.equal(activity().ciAuthorizationPending, true);
  other.closed_at = null;
  prs.shift();
  assert.throws(activity, /uniquely identify/);
});

test("a skipped ambiguous run cannot supersede an explicitly associated approval", () => {
  const head = { ...pull.head, repo: { id: 44, full_name: "fork/project" } };
  const approval = {
    id: 12,
    workflow_id: 8,
    head_sha: head.sha,
    event: "pull_request",
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: "2026-01-02T00:00:00Z",
    conclusion: "action_required",
    pull_requests: [{ number: 7 }],
  };
  const skipped = {
    ...approval,
    id: 13,
    created_at: "2026-01-03T00:00:00Z",
    conclusion: "skipped",
    pull_requests: [],
  };
  const prs = [
    { number: 7, head },
    { number: 8, head },
  ];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: () => prs,
    ghJson: () => ({ workflow_runs: [skipped, approval] }),
  } as never);
  const check = () => guard.pullRequestHeadActivity(7, { ...pull, head }, [], true);
  assert.equal(check().ciAuthorizationPending, true);
  prs.pop();
  assert.equal(check().ciAuthorizationPending, undefined);
});

test("only an ambiguous run still in contention can block a verified successor", () => {
  const head = { ...pull.head, repo: { id: 44, full_name: "fork/project" } };
  const pending = {
    id: 12,
    workflow_id: 8,
    head_sha: head.sha,
    event: "pull_request",
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: "2026-01-02T00:00:00Z",
    conclusion: "action_required",
    pull_requests: [],
  };
  const executed = {
    ...pending,
    id: 13,
    created_at: "2026-01-03T00:00:00Z",
    conclusion: "failure",
    pull_requests: [{ number: 7 }],
  };
  const started_at = "2026-01-04T00:00:00Z";
  const check = (workflow_runs: unknown[]) =>
    createApplyGuardActivity({
      targetRepo: () => "example/project",
      ghPaged: () => [
        { number: 7, head },
        { number: 8, head },
      ],
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs };
        assert.match(path, /runs\/13\/jobs[?]filter=all/);
        return {
          total_count: 1,
          jobs: [
            {
              run_id: 13,
              head_sha: head.sha,
              started_at,
              steps: [{ status: "completed", conclusion: "failure", started_at }],
            },
          ],
        };
      },
    } as never).pullRequestHeadActivity(7, { ...pull, head }, [], true);
  for (const runs of [
    [executed, pending],
    [pending, executed],
    [{ ...pending, created_at: executed.created_at }, executed],
  ]) {
    const result = check(runs);
    assert.equal(result.ciAuthorizationPending, undefined);
    assert.equal(result.firstStartAtMs, Date.parse(started_at));
  }
  const approval = { ...executed, conclusion: "action_required" };
  const newer = { ...pending, created_at: started_at };
  assert.throws(() => check([approval, newer]), /uniquely identify/);
  assert.equal(check([approval, { ...newer, workflow_id: 9 }]).ciAuthorizationPending, true);
  assert.throws(() => check([executed, { ...pending, workflow_id: 9 }]), /uniquely identify/);
  assert.throws(
    () => check([executed, { ...pending, created_at: started_at }]),
    /uniquely identify/,
  );
});

test("an associated skip supersedes an approval but not a delayed first execution", () => {
  const head = { ...pull.head, repo: { full_name: "fork/project" } };
  const ago = (days: number) => new Date(Date.now() - 86400000 * days).toISOString();
  const run = {
    event: "pull_request",
    id: 20,
    workflow_id: 7,
    head_sha: head.sha,
    created_at: ago(70),
    pull_requests: [{ number: 7 }],
    conclusion: "failure",
  };
  const skip = { ...run, id: 21, created_at: ago(65), conclusion: "skipped" };
  const started_at = ago(1);
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: () => assert.fail("unexpected read"),
    ghJson: ([, path]: string[]) => {
      if (path.includes("actions/runs?")) return { workflow_runs: [skip, run] };
      assert.ok(path.includes("runs/20/jobs?filter=all"));
      return {
        total_count: 1,
        jobs: [
          {
            run_id: 20,
            head_sha: head.sha,
            started_at,
            steps: [{ status: "completed", conclusion: "failure", started_at }],
          },
        ],
      };
    },
  } as never);
  const check = () => guard.pullRequestHeadActivity(7, { ...pull, head }, [], true);
  assert.equal(check().firstStartAtMs, Date.parse(started_at));
  run.conclusion = "action_required";
  assert.equal(check().ciAuthorizationPending, undefined);
  assert.equal(check().firstStartAtMs, undefined);
});
test("only a complete terminal fork cancellation can lack jobs without losing earlier execution", () => {
  const head = { ...pull.head, repo: { full_name: "fork/project" } };
  const cancelled = {
    event: "pull_request",
    head_sha: head.sha,
    workflow_id: 9,
    id: 31,
    created_at: "2026-01-05T00:00:00Z",
    status: "completed",
    conclusion: "cancelled",
    pull_requests: [{ number: 7 }],
  };
  const prior = { ...cancelled, id: 30, created_at: "2026-01-02T00:00:00Z", conclusion: "failure" };
  const started_at = "2026-02-10T00:00:00Z";
  const executed = {
    run_id: 30,
    head_sha: head.sha,
    started_at,
    steps: [{ started_at, status: "completed", conclusion: "failure" }],
  };
  const check = (jobs: unknown, workflow_runs = [cancelled]) =>
    createApplyGuardActivity({
      targetRepo: () => "example/project",
      ghPaged: () => assert.fail("unexpected lookup"),
      ghJson: ([, path]: string[]) =>
        path.includes("actions/runs?")
          ? { workflow_runs }
          : path.includes("runs/30/jobs?")
            ? { total_count: 1, jobs: [executed] }
            : jobs,
    } as never).pullRequestHeadActivity(7, { ...pull, head }, [], true);
  const empty = { total_count: 0, jobs: [] };
  const unstarted = {
    run_id: 31,
    head_sha: head.sha,
    status: "completed",
    conclusion: "cancelled",
    steps: [],
  };
  const skipped = {
    ...unstarted,
    conclusion: "skipped",
    steps: [{ status: "completed", conclusion: "skipped", started_at: null }],
  };
  assert.equal(check({ total_count: 2, jobs: [unstarted, skipped] }).headActivityAtMs, null);
  assert.throws(() => check({ total_count: 2, jobs: [unstarted] }), /history incomplete/);
  assert.throws(
    () => check({ total_count: 1, jobs: [{ ...unstarted, steps: undefined }] }),
    /first CI execution/,
  );
  assert.throws(
    () =>
      check({
        total_count: 1,
        jobs: [{ ...unstarted, steps: [{ status: "completed", conclusion: "failure" }] }],
      }),
    /first CI execution/,
  );
  assert.equal(check(empty).firstStartAtMs, undefined);
  assert.equal(check(empty).headActivityAtMs, null);
  const recent = { ...cancelled, created_at: new Date(Date.now() - 86400000).toISOString() };
  assert.equal(check(empty, [prior, recent]).headActivityAtMs, Date.parse(started_at));
  assert.equal(check(empty, [recent, prior]).headActivityAtMs, Date.parse(started_at));
  const immediate = {
    ...executed,
    run_id: 31,
    started_at: recent.created_at,
    steps: [{ ...executed.steps[0], started_at: recent.created_at }],
  };
  const ran = check({ total_count: 1, jobs: [immediate] }, [recent]);
  assert.equal(ran.headActivityAtMs, Date.parse(recent.created_at));
  assert.equal(ran.firstStartAtMs, Date.parse(recent.created_at));
  const interrupted = {
    ...executed,
    run_id: 31,
    steps: [
      {
        status: "completed",
        conclusion: "cancelled",
        started_at,
        completed_at: "2026-02-10T00:01:00Z",
      },
    ],
  };
  const interruptedActivity = check({ total_count: 1, jobs: [interrupted] });
  assert.equal(interruptedActivity.headActivityAtMs, Date.parse(started_at));
  assert.equal(interruptedActivity.firstStartAtMs, Date.parse(started_at));
  for (const step of [
    { status: "completed", conclusion: "cancelled" },
    { status: "completed", conclusion: "skipped", started_at },
    { status: "completed", conclusion: "cancelled", started_at: "2026-01-01T00:00:00Z" },
  ]) {
    assert.throws(
      () => check({ total_count: 1, jobs: [{ ...interrupted, steps: [step] }] }),
      /first CI execution/,
    );
  }
  assert.equal(check(empty, [prior, cancelled]).firstStartAtMs, Date.parse(started_at));
  assert.equal(
    check({ total_count: 1, jobs: [{ ...executed, run_id: 31 }] }).firstStartAtMs,
    Date.parse(started_at),
  );
  assert.throws(() => check({}), /history unavailable/);
  assert.throws(() => check({ total_count: 1, jobs: [] }), /history incomplete/);
  assert.throws(
    () => check(empty, [{ ...cancelled, status: "in_progress" }]),
    /first CI execution/,
  );
  assert.throws(
    () => check(empty, [{ ...cancelled, conclusion: "failure" }]),
    /first CI execution/,
  );
});
test("same-repository cancellation does not require jobs, but explicit approval still blocks", () => {
  const head = { ...pull.head, repo: { full_name: "example/project" } };
  const run = {
    id: 44,
    head_sha: head.sha,
    workflow_id: 7,
    event: "pull_request",
    pull_requests: [{ number: 7 }],
    created_at: pull.created_at,
    conclusion: "cancelled",
  };
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: () => assert.fail("unexpected lookup"),
    ghJson: ([, path]: string[]) => {
      assert.match(path, /actions\/runs[?]/);
      return { workflow_runs: [run] };
    },
  } as never);
  const activity = () => guard.pullRequestHeadActivity(7, { ...pull, head }, [], true);
  assert.equal(activity().ciAuthorizationPending, undefined);
  assert.equal(activity().firstStartAtMs, undefined);
  run.conclusion = "action_required";
  assert.equal(activity().ciAuthorizationPending, true);
});

test("handoff reads only label events, paginates and fails closed on partial history", () => {
  const calls: string[][] = [];
  const fallbackReads: string[] = [];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghPaged: () => assert.fail("unexpected REST timeline"),
    ghJson: (args: string[]) => {
      if (args[1] !== "graphql") {
        fallbackReads.push(args[1]!);
        if (args[1] === "repos/example/project/pulls/7") return pull;
        assert.equal(
          args[1],
          "repos/example/project/actions/runs?head_sha=head-sha&event=pull_request&per_page=100",
        );
        return { workflow_runs: [] };
      }
      calls.push(args);
      assert.ok(args.some((a) => a.includes("itemTypes:[LABELED_EVENT,UNLABELED_EVENT]")));
      if (calls.length > 2) return { errors: [{ message: "unavailable" }] };
      const next = args.includes("after=next");
      return {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: next
                  ? [
                      {
                        __typename: "UnlabeledEvent",
                        createdAt: new Date().toISOString(),
                        label: { name: "no-stale" },
                      },
                    ]
                  : [],
                pageInfo: { hasNextPage: !next, endCursor: "next" },
              },
            },
          },
        },
      };
    },
  } as never);
  const check = () =>
    guard.inactivityHandoffBlock(
      { number: 7, kind: "pull_request", labels: [] },
      30,
      "abandoned_pr",
    );
  assert.equal(check()?.closePolicyHoldVerified, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(fallbackReads, []);
  const missing = check();
  assert.match(missing.reason, /history unavailable/);
  assert.equal(missing.closePolicyHoldVerified, undefined);
  assert.deepEqual(fallbackReads, [
    "repos/example/project/pulls/7",
    "repos/example/project/actions/runs?head_sha=head-sha&event=pull_request&per_page=100",
  ]);
});

test("head activity fails closed when force-push history exceeds its read bound", () => {
  const { activity } = guardWithForcePushPages(
    Array.from({ length: 11 }, (_, index) => ({ nodes: [], startCursor: `cursor-${index}` })),
  );
  assert.throws(() => activity.pullRequestHeadActivity(7, pull), /exceeds the read bound/);
});
