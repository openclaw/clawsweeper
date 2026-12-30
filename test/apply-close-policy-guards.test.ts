import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createApplyGuards } from "../dist/clawsweeper-apply-guards.js";
import { createApplyCloseGuards } from "../dist/clawsweeper-apply-close-guards.js";
import {
  createApplyGuardActivity,
  inactivityWindow,
} from "../dist/clawsweeper-apply-guard-activity.js";
import {
  evaluateApplyClosePolicy,
  evaluateApplyCloseReasonPolicy,
  liveApplyCloseReasonPolicyBlock,
} from "../dist/clawsweeper-apply-close-policies.js";
import { LiveReadGeneration } from "../dist/live-read-generation.js";
import { GitHubRateLimitError } from "../dist/github-retry.js";
import { GitHubRuntimeBudgetError } from "../dist/clawsweeper-github-runtime.js";
import { GitcrawlContextNotPreparedError } from "../dist/gitcrawl-cluster-service.js";
import type { ReportEntry } from "../src/clawsweeper-types.ts";
import {
  implementedCloseReport,
  item,
  reviewReportFrontMatter,
  tmpPrefix,
  withReviewRecord,
} from "./helpers.ts";

const currentItem = {
  ...item(),
  number: 321,
  kind: "pull_request" as const,
  author: "reporter",
  authorAssociation: "CONTRIBUTOR",
};
test("inactivity windows restart on release, fail closed on missing history and exclude independent reasons", () => {
  const subject = {
    ...currentItem,
    kind: "issue",
    labels: ["clawsweeper:needs-product-decision"],
  } as const;
  let history: unknown[] | undefined;
  const guard = createApplyGuardActivity({
    ghJson: () => assert.fail("unexpected read"),
    targetRepo: () => currentItem.repo,
    ghPaged: () => {
      if (!history) throw new Error("history unavailable");
      return history;
    },
  } as never);
  assert.equal(inactivityWindow("implemented_on_main"), undefined);
  assert.equal(inactivityWindow("duplicate_or_superseded"), undefined);
  assert.equal(inactivityWindow("low_signal_unmergeable_pr"), 30);
  assert.equal(inactivityWindow("low_signal_unmergeable_pr", 60), 60);
  assert.equal(inactivityWindow("low_signal_unmergeable_pr", 10), 30);
  const unavailable = guard.inactivityHandoffBlock(subject, 60);
  assert.match(unavailable.reason, /history unavailable/);
  assert.equal(unavailable.closePolicyHoldVerified, undefined);
  const release = { event: "unlabeled", label: { name: "status: ⏳ waiting on maintainer" } };
  history = [release];
  const undated = guard.inactivityHandoffBlock(subject, 60);
  assert.match(undated.reason, /60 days/);
  assert.equal(undated.closePolicyHoldVerified, undefined);
  history = [{ ...release, created_at: new Date(Date.now() - 70 * 86400000).toISOString() }];
  assert.equal(
    guard.inactivityHandoffBlock(subject, inactivityWindow("stale_insufficient_info")),
    null,
  );
  const held = guard.inactivityHandoffBlock(subject, inactivityWindow("stale_version_bug"));
  assert.match(held.reason, /90 days/);
  assert.equal(held.closePolicyHoldVerified, true);
  assert.equal(guard.inactivityHandoffBlock({ ...subject, labels: [] }, 90), null);
  for (const request of ["clawsweeper:needs-info", "clawsweeper:needs-live-repro"]) {
    const labels = [...subject.labels, release.label.name, request];
    history = [
      {
        event: "labeled",
        label: { name: request },
        created_at: new Date(Date.now() - 86400000).toISOString(),
      },
    ];
    assert.equal(
      guard.inactivityHandoffBlock({ ...subject, labels }, 60)?.closePolicyHoldVerified,
      true,
    );
    assert.equal(
      guard.inactivityHandoffBlock({ ...subject, labels: [release.label.name, request] }, 60),
      null,
    );
    history = [{ event: "labeled", label: { name: request }, created_at: "2025-01-01T00:00:00Z" }];
    assert.equal(guard.inactivityHandoffBlock({ ...subject, labels }, 60), null);
  }
});
test("fresh issue handoffs block inactivity in every same-second label order", () => {
  const wait = "status: ⏳ waiting on maintainer";
  const ask = "clawsweeper:needs-info";
  const route = "clawsweeper:needs-maintainer-review";
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const at = ago(1);
  const change = (event: string, name: string, created_at = at) => ({
    event,
    label: { name },
    created_at,
  });
  for (const closeReason of ["stale_insufficient_info", "stale_version_bug"]) {
    const check = (labels: string[], timeline: ReturnType<typeof change>[]) => {
      const guard = createApplyGuardActivity({
        targetRepo: () => currentItem.repo,
        ghPaged: () => timeline,
        ghJson: () => assert.fail("unexpected PR read"),
      } as never);
      return evaluateApplyClosePolicy(
        { ...guard, closeReasonEnabled: () => true } as never,
        {
          item: { ...currentItem, kind: "issue", labels },
          number: currentItem.number,
          state: "open",
          phase: "before-canonical",
          isCloseProposal: true,
          closeReason,
          applyKind: "all",
          applyCloseReasons: null,
          syncCommentsOnly: false,
          comments: [],
          currentStaleVersionBugBlock: () => null,
          markdown: "",
        } as never,
      ).block;
    };
    for (const target of [route, "clawsweeper:needs-product-decision"]) {
      for (const request of [ask, "clawsweeper:needs-live-repro", "clawsweeper:queueable-fix"]) {
        const W = change("labeled", wait);
        const R = change("labeled", target);
        const C = change("unlabeled", request);
        for (const order of [
          [W, R, C],
          [R, W, C],
          [W, C, R],
          [R, C, W],
          [C, W, R],
          [C, R, W],
        ]) {
          const block = check([wait, target], [change("labeled", request, ago(150)), ...order]);
          assert.equal(
            block?.closePolicyHoldVerified,
            true,
            JSON.stringify({ closeReason, order }),
          );
          assert.equal(block.reason, wait + " blocks inactivity auto-close");
        }
      }
    }
    const clear = change("unlabeled", ask);
    const pair = [wait, route];
    assert.equal(
      check(pair, [change("labeled", ask, ago(150)), change("labeled", wait, ago(100)), clear]),
      null,
    );
    const original = change("labeled", ask, ago(150));
    const live = "clawsweeper:needs-live-repro";
    assert.equal(
      check(pair, [
        original,
        change("labeled", wait),
        change("labeled", live),
        clear,
        change("unlabeled", live),
      ]),
      null,
    );
    assert.equal(
      check(pair, [original, change("labeled", wait, ""), change("unlabeled", ask, "")]),
      null,
    );
    const handback = check(pair, [change("labeled", ask, ago(75)), clear]);
    if (closeReason === "stale_insufficient_info") assert.equal(handback, null);
    else assert.match(handback?.reason ?? "", /90 days since reporter handback/);
    const newer = check(pair, [change("labeled", wait), change("labeled", ask), clear]);
    assert.match(newer?.reason ?? "", /since reporter handback/);
  }
});

test("only current paired issue and authenticated PR handoffs verify policy holds", () => {
  const sha = "a".repeat(40);
  const waiting = "status: ⏳ waiting on maintainer";
  const route = "clawsweeper:needs-product-decision";
  const author = "status: ⏳ waiting on author";
  const recent = new Date(Date.now() - 86400000).toISOString();
  const comment = {
    user: { login: "clawsweeper[bot]", type: "Bot" },
    body: [
      "<!-- clawsweeper-review-state:blocked item=321 sha=" +
        sha +
        " v=1 hold=maintainer_decision -->",
      "<!-- clawsweeper-review-version item=321 reviewed_at=2026-01-01T00:00:00Z sha=" +
        sha +
        " lease_owner=fixture lease_comment_id=8 v=1 -->",
      "<!-- clawsweeper-review item=321 -->",
    ].join("\n"),
  };
  let head = sha;
  let timeline: unknown[] = [];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/repo",
    ghJson: ([, path, ...args]: string[]) => {
      if (path === "graphql") {
        assert.ok(args.some((s) => s.includes("itemTypes:[LABELED_EVENT,UNLABELED_EVENT]")));
        return {
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes: timeline.map((e) => ({
                    ...e,
                    __typename: e.event === "labeled" ? "LabeledEvent" : "UnlabeledEvent",
                    createdAt: e.created_at,
                  })),
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          },
        };
      }
      return path.includes("actions/runs?") ? { workflow_runs: [] } : { head: { sha: head } };
    },
    ghPaged: (path: string) =>
      path.endsWith("/timeline") ? timeline : path.endsWith("/comments") ? [comment] : [],
  } as never);
  const hold = (labels: string[], kind = "pull_request") =>
    guard.inactivityHandoffBlock({ number: 321, labels, kind }, 60);
  assert.equal(hold([waiting], "issue"), null);
  assert.equal(hold([waiting, route], "issue")?.closePolicyHoldVerified, true);
  assert.equal(hold([waiting, route, "clawsweeper:needs-info"], "issue"), null);
  assert.equal(hold(["no-stale"], "issue")?.closePolicyHoldVerified, true);
  assert.equal(hold([waiting])?.closePolicyHoldVerified, true);
  const owned = comment.body;
  const generic = owned.replace(" hold=maintainer_decision", "");
  const failedActions = createApplyGuardActivity({
    targetRepo: () => "example/repo",
    ghJson: ([, path]: string[]) => {
      if (path.includes("actions/runs?"))
        return {
          workflow_runs: [
            {
              id: 7,
              workflow_id: 1,
              event: "pull_request",
              head_sha: sha,
              pull_requests: [{ number: 321 }],
              conclusion: "failure",
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
        };
      if (path.includes("/jobs?")) throw new Error("job history unavailable");
      return { head: { sha } };
    },
    ghPaged: (path: string) => (path.endsWith("/comments") ? [comment] : []),
  } as never);
  const independentlyHeld = () =>
    failedActions.inactivityHandoffBlock(
      { ...currentItem, labels: [waiting] },
      60,
      "low_signal_unmergeable_pr",
    );
  assert.equal(independentlyHeld()?.closePolicyHoldVerified, true);
  comment.body = generic;
  assert.equal(independentlyHeld()?.closePolicyHoldVerified, undefined);
  assert.match(independentlyHeld()?.reason ?? "", /job history unavailable/);
  comment.body = owned;
  const verdict =
    "<!-- clawsweeper-verdict:needs-human item=321 sha=" +
    sha +
    " reviewed_at=2026-01-01T00:00:00Z lease_owner=fixture lease_comment_id=8 handoff=needs_maintainer_proof_decision hold=proof findings=0 -->";
  comment.body = [
    verdict.replace(
      "handoff=needs_maintainer_proof_decision hold=proof",
      "hold=maintainer_decision",
    ),
    owned,
  ].join("\n");
  assert.equal(hold([waiting])?.closePolicyHoldVerified, true);
  comment.body = [verdict, generic].join("\n");
  assert.equal(hold(["status: needs maintainer proof decision"])?.closePolicyHoldVerified, true);
  assert.equal(hold([waiting]), null);
  comment.body = [verdict.replace("lease_comment_id=8", "lease_comment_id=9"), generic].join("\n");
  assert.equal(hold(["status: needs maintainer proof decision"]), null);
  comment.body = generic.replace("lease_comment_id=8", "lease_comment_id=10");
  assert.equal(hold([waiting]), null);
  assert.equal(hold(["status: needs maintainer proof decision"]), null);
  comment.body = owned;
  assert.equal(hold(["status: 👀 ready for maintainer look"]), null);
  head = "b".repeat(40);
  assert.equal(hold([waiting]), null);
  head = sha;
  comment.user.login = "contributor";
  assert.equal(hold([waiting]), null);
  comment.user.login = "clawsweeper[bot]";
  timeline = [{ event: "labeled", label: { name: author }, created_at: recent }];
  assert.match(hold([waiting, author])?.reason ?? "", /return to author/);
  timeline = [{ event: "unlabeled", label: { name: route }, created_at: recent }];
  assert.equal(hold([waiting], "issue")?.closePolicyHoldVerified, true);
});

test("a still-current assignment uses its first removal, not subsequent label churn", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const sha = "b".repeat(40);
  const waiting = "status: ⏳ waiting on maintainer";
  const change = (event: string, days: number, name = waiting) => ({
    event,
    label: { name },
    created_at: ago(days),
  });
  let assigned = ago(80);
  let timeline = [change("unlabeled", 40), change("labeled", 2), change("unlabeled", 1)];
  const guards = createApplyGuardActivity({
    targetRepo: () => "example/project",
    ghJson: ([, path, ...args]: string[]) => {
      if (path === "graphql") {
        assert.ok(args.some((s) => s.includes("itemTypes:[LABELED_EVENT,UNLABELED_EVENT]")));
        return {
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes: timeline.map((e) => ({
                    ...e,
                    __typename: e.event === "labeled" ? "LabeledEvent" : "UnlabeledEvent",
                    createdAt: e.created_at,
                  })),
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          },
        };
      }
      return path.includes("actions/runs?") ? { workflow_runs: [] } : { head: { sha } };
    },
    ghPaged: (path: string) =>
      path.endsWith("/timeline")
        ? timeline
        : [
            {
              user: { login: "clawsweeper[bot]", type: "Bot" },
              body: [
                `<!-- clawsweeper-review-state:blocked item=321 sha=${sha} v=1 hold=maintainer_decision -->`,
                `<!-- clawsweeper-review-version item=321 reviewed_at=${assigned} sha=${sha} lease_owner=fixture lease_comment_id=8 v=1 -->`,
                "<!-- clawsweeper-review item=321 -->",
              ].join("\n"),
            },
          ],
  } as never);
  for (const reason of [
    "abandoned_pr",
    "stalled_unproven_pr",
    "low_signal_unmergeable_pr",
  ] as const) {
    const check = (days = 30, labels: string[] = []) =>
      guards.inactivityHandoffBlock({ ...currentItem, labels }, days, reason);
    assigned = ago(80);
    timeline = [change("labeled", 80), change("unlabeled", 40)];
    assert.equal(check(), null);
    timeline.push(change("labeled", 1));
    assert.equal(check(30, [waiting]), null, reason + " cannot revive an expired assignment");
    assert.match(check(60, [waiting])?.reason ?? "", /since removal of/);
    assert.equal(check(30, [waiting, "no-stale"])?.closePolicyHoldVerified, true);
    assigned = ago(0.5);
    assert.match(check(30, [waiting])?.reason ?? "", /blocks inactivity auto-close/);
    assert.equal(check(30, [waiting])?.closePolicyHoldVerified, true);
    assigned = ago(80);
    timeline[1].created_at = "";
    assert.match(check(30, [waiting])?.reason ?? "", /cannot date/);
    assert.equal(check(30, [waiting])?.closePolicyHoldVerified, undefined);
    timeline = [change("unlabeled", 40), change("labeled", 2), change("unlabeled", 1)];
    assert.equal(check(), null, reason + " does not renew an expired release");
    assert.equal(check(60)?.closePolicyHoldVerified, true);
    assigned = ago(3);
    assert.equal(check()?.closePolicyHoldVerified, true);
    assigned = ago(0.5);
    assert.equal(check(), null);
    assigned = ago(80);
    timeline = [change("unlabeled", 90), change("unlabeled", 1)];
    assert.equal(check()?.closePolicyHoldVerified, true);
    timeline = [
      change("unlabeled", 40, "status: 👀 ready for maintainer look"),
      change("unlabeled", 1),
    ];
    assert.equal(check()?.closePolicyHoldVerified, true);
    timeline = [{ ...change("unlabeled", 40), created_at: "" }, change("unlabeled", 1)];
    assert.equal(check()?.closePolicyHoldVerified, undefined);
    assert.match(check()?.reason ?? "", /cannot date/);
  }
});

test("recent current-head force pushes survive unrelated CI ambiguity without confirming approval", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const push = { event: "head_ref_force_pushed", commit_id: head.sha, created_at: ago(1) };
  const approval = {
    id: 8,
    workflow_id: 2,
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: ago(0.5),
    status: "completed",
    conclusion: "action_required",
    pull_requests: [],
  };
  let timeline: unknown[] = [push];
  let inventory: { workflow_runs: unknown[]; total_count?: number } | Error | null = {
    workflow_runs: [approval],
  };
  let filteredReads = 0;
  const makeGuards = () =>
    createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: (path: string) =>
        path.includes("pulls?state=all")
          ? [
              { number: 321, head },
              { number: 322, head },
            ]
          : path.endsWith("/timeline")
            ? timeline
            : [],
      ghJson: ([, path, ...args]: string[]) => {
        if (path === "graphql") {
          assert.ok(args.some((s) => s.includes("itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]")));
          filteredReads += 1;
          return {
            data: {
              repository: {
                pullRequest: {
                  timelineItems: {
                    nodes: timeline.map((e) => ({
                      createdAt: e.created_at,
                      afterCommit: { oid: e.commit_id },
                    })),
                    pageInfo: { hasPreviousPage: false },
                  },
                },
              },
            },
          };
        }
        if (path.includes("actions/runs?")) {
          if (inventory instanceof Error) throw inventory;
          return inventory;
        }
        if (path.includes("/jobs?")) assert.fail("ambiguous approval must not read jobs");
        return {
          head,
          mergeable: false,
          mergeable_state: "dirty",
          created_at: ago(100),
          user: { login: "reporter" },
        };
      },
    } as never);
  const check = (days = 60) => {
    const guards = makeGuards();
    return {
      publication: guards.inactivityHandoffBlock(currentItem, days, "low_signal_unmergeable_pr"),
      live: guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, days),
    };
  };
  for (const events of [[push], [{ ...push, created_at: ago(40) }]]) {
    timeline = events;
    const result = check();
    assert.equal(result.publication, null);
    assert.equal(result.live?.verified, true);
    assert.match(result.live?.reason ?? "", /60 days without author comments or head activity/);
    assert.equal(filteredReads, 0, "reuse the supplied low-signal timeline");
  }
  for (const events of [
    [],
    [{ ...push, created_at: ago(61) }],
    [{ ...push, commit_id: "e".repeat(40) }],
    [{ ...push, created_at: "" }],
    [{ ...push, created_at: ago(-1) }],
  ]) {
    timeline = events;
    const result = check();
    assert.equal(result.publication?.closePolicyHoldVerified, undefined);
    assert.match(result.publication?.reason ?? "", /uniquely identify/);
    assert.equal(result.live?.verified, false);
    assert.match(result.live?.reason ?? "", /uniquely identify/);
  }
  timeline = [{ ...push, created_at: ago(40) }];
  assert.equal(check(30).live?.verified, false);
  timeline = [push];
  const activity = makeGuards().pullRequestHeadActivity(
    321,
    { head, created_at: ago(100) },
    null,
    true,
    {
      days: 60,
      lowSignal: true,
    },
  );
  assert.equal(activity.headActivityAtMs, Date.parse(push.created_at));
  assert.equal(activity.ciAuthorizationPending, undefined);
  assert.equal(activity.firstStartAtMs, undefined);
  assert.equal(filteredReads, 1, "use the bounded typed reader when no timeline is supplied");
  const skips = Array.from({ length: 100 }, (_, index) => ({
    ...approval,
    id: 100 + index,
    workflow_id: 200 + index,
    created_at: ago(80),
    conclusion: "skipped",
    pull_requests: [{ number: 321 }],
  }));
  for (const page of [
    { workflow_runs: skips, total_count: 100 },
    { workflow_runs: skips, total_count: 101 },
    { workflow_runs: [{ ...approval, pull_requests: [{ number: 321 }] }], total_count: 2 },
  ]) {
    inventory = page;
    const result = check();
    assert.equal(result.publication, null);
    assert.equal(result.live?.verified, true);
    assert.match(result.live?.reason ?? "", /60 days without author comments or head activity/);
    const activity = makeGuards().pullRequestHeadActivity(321, { head }, timeline, true, {
      days: 60,
      lowSignal: true,
    });
    assert.equal(activity.headActivityAtMs, Date.parse(push.created_at));
    assert.equal(activity.ciAuthorizationPending, undefined);
    assert.equal(activity.firstStartAtMs, undefined);
  }
  inventory = { workflow_runs: skips, total_count: 101 };
  for (const events of [
    [],
    [{ ...push, created_at: ago(61) }],
    [{ ...push, commit_id: "e".repeat(40) }],
    [{ ...push, created_at: "" }],
    [{ ...push, created_at: ago(-1) }],
  ]) {
    timeline = events;
    const result = check();
    assert.equal(result.publication?.closePolicyHoldVerified, undefined);
    assert.match(result.publication?.reason ?? "", /run inventory is incomplete/);
    assert.equal(result.live?.verified, false);
    assert.match(result.live?.reason ?? "", /run inventory is incomplete/);
  }
  const outage = new Error("run list unavailable");
  for (const failure of [outage, null]) {
    inventory = failure;
    timeline = [push];
    const result = check();
    assert.equal(result.publication, null);
    assert.equal(result.live?.verified, true);
    assert.match(result.live?.reason ?? "", /60 days without author comments or head activity/);
    const activity = makeGuards().pullRequestHeadActivity(321, { head }, null, true, {
      days: 60,
      lowSignal: true,
    });
    assert.deepEqual(activity, {
      headSha: head.sha,
      headActivityAtMs: Date.parse(push.created_at),
    });
    for (const events of [
      [],
      [{ ...push, created_at: ago(61) }],
      [{ ...push, created_at: "" }],
      [{ ...push, created_at: ago(-1) }],
      [{ ...push, commit_id: "e".repeat(40) }],
    ]) {
      timeline = events;
      const blocked = check();
      assert.equal(blocked.publication?.closePolicyHoldVerified, undefined);
      assert.equal(blocked.live?.verified, false);
      assert.match(
        blocked.publication?.reason ?? "",
        failure ? /run list unavailable/ : /inventory is incomplete/,
      );
    }
  }
  inventory = outage;
  timeline = [push];
  const read = makeGuards().pullRequestHeadActivity;
  assert.throws(
    () => read(321, { head }, timeline),
    (error) => error === outage,
  );
  assert.throws(
    () => read(321, { head }, timeline, true),
    (error) => error === outage,
  );
  assert.throws(
    () => read(321, { head }, timeline, true, { days: 30, lowSignal: false }),
    (error) => error === outage,
  );
  for (const error of [
    new GitHubRateLimitError(new Error("quota")),
    new GitHubRuntimeBudgetError("budget"),
  ]) {
    inventory = error;
    assert.throws(
      () => check(),
      (e) => e === error,
    );
    assert.throws(
      () => makeGuards().lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60),
      (e) => e === error,
    );
  }
});

test("policy receipts distinguish pending CI and recovered first attempts from incomplete reads", () => {
  const sha = "b".repeat(40);
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const run = {
    id: 17,
    workflow_id: 10,
    event: "pull_request",
    head_sha: sha,
    pull_requests: [{ number: 321 }],
    created_at: ago(90),
    run_started_at: ago(1),
    run_attempt: 2,
    conclusion: "failure",
  };
  const job = (attempt: number, at: string) => ({
    run_id: run.id,
    head_sha: sha,
    run_attempt: attempt,
    started_at: at,
    steps: [{ status: "completed", conclusion: "success", started_at: at }],
  });
  const first = job(1, ago(40));
  const jobs = [job(2, ago(1)), first];
  const guard = createApplyGuardActivity({
    targetRepo: () => "example/repo",
    ghPaged: () => [],
    ghJson: ([, path]: string[]) =>
      path.includes("/17/jobs?filter=all")
        ? { jobs, total_count: jobs.length }
        : path.includes("actions/runs?")
          ? { workflow_runs: [run] }
          : { head: { sha } },
  } as never);
  const check = (staleMinAgeDays: number) =>
    evaluateApplyCloseReasonPolicy(
      guard as never,
      {
        item: { ...currentItem, repo: "example/repo", labels: [] },
        number: 321,
        phase: "before-canonical",
        closeReason: "low_signal_unmergeable_pr",
        staleMinAgeDays,
      } as never,
    ).block;
  assert.equal(check(30), null);
  assert.equal(check(60)?.closePolicyHoldVerified, true);
  first.steps = [];
  assert.equal(check(30)?.closePolicyHoldVerified, true);
  run.run_attempt = 3;
  jobs.push(job(3, ago(0.5)));
  assert.equal(check(30)?.closePolicyHoldVerified, true);
  jobs.length = 0;
  assert.match(check(60)?.reason ?? "", /first CI execution/);
  assert.equal(check(60)?.closePolicyHoldVerified, undefined);
  run.conclusion = "action_required";
  assert.equal(check(30)?.closePolicyHoldVerified, true);
  run.created_at = "";
  assert.match(check(30)?.reason ?? "", /authorization evidence is incomplete/);
  assert.equal(check(30)?.closePolicyHoldVerified, undefined);
});
test("a verified approval takes precedence over unrelated unavailable job history", () => {
  const sha = "a".repeat(40);
  const run = {
    event: "pull_request",
    head_sha: sha,
    pull_requests: [{ number: 321 }],
    created_at: "2026-01-02T00:00:00Z",
    id: 7,
    workflow_id: 1,
    conclusion: "failure",
  };
  const approval = {
    ...run,
    id: 8,
    workflow_id: 2,
    created_at: "2026-01-01T00:00:00Z",
    conclusion: "action_required",
  };
  let jobs = 0;
  const check = (workflow_runs: unknown[]) =>
    createApplyGuardActivity({
      targetRepo: () => "example/project",
      ghPaged: () => [],
      ghJson: ([, path]: string[]) => {
        if (path.includes("/jobs?")) {
          jobs++;
          throw new Error("job history unavailable");
        }
        if (path.includes("actions/runs?")) return { workflow_runs };
        return { head: { sha, repo: { full_name: "fork/project" } } };
      },
    } as never).inactivityHandoffBlock(currentItem, 30, "low_signal_unmergeable_pr");
  for (const runs of [
    [run, approval],
    [approval, run],
  ]) {
    const hold = check(runs);
    assert.equal(hold?.closePolicyHoldVerified, true);
    assert.match(hold?.reason ?? "", /requires maintainer authorization/);
  }
  assert.equal(jobs, 0);
  const unknown = check([run]);
  assert.equal(jobs, 1);
  assert.match(unknown?.reason ?? "", /job history unavailable/);
  assert.equal(unknown?.closePolicyHoldVerified, undefined);
  assert.equal(check([run, { ...approval, created_at: "" }])?.closePolicyHoldVerified, undefined);
});

test("low-signal publication counts skipped activity only for the verified PR", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const skipped = {
    id: 8,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: ago(1),
    conclusion: "skipped",
    pull_requests: [],
  };
  const old = {
    ...skipped,
    id: 7,
    workflow_id: 2,
    created_at: ago(75),
    pull_requests: [{ number: 321 }],
  };
  const check = (shared: boolean, runs: unknown[]) =>
    createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: (path: string) =>
        path.includes("pulls?state=all")
          ? [{ number: 321, head }, ...(shared ? [{ number: 322, head }] : [])]
          : [],
      ghJson: ([, path]: string[]) =>
        path.includes("actions/runs?")
          ? { workflow_runs: runs }
          : {
              head,
              mergeable: false,
              mergeable_state: "dirty",
              created_at: ago(100),
              user: { login: "reporter" },
            },
    } as never).lowSignalUnmergeablePrApplyBlockReasonSafe(321, 30);
  assert.equal(check(true, [old, skipped]), null);
  assert.equal(check(true, [skipped])?.verified, false);
  assert.equal(check(false, [old, skipped])?.verified, true);
  assert.equal(check(true, [{ ...skipped, pull_requests: [{ number: 321 }] }])?.verified, true);
});

test("an empty cancellation does not erase an attributed skip on the same workflow", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const skip = {
    id: 7,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: ago(1),
    status: "completed",
    conclusion: "skipped",
    pull_requests: [{ number: 321 }],
  };
  const cancelled = { ...skip, id: 8, created_at: ago(0.5), conclusion: "cancelled" };
  const check = (runs: unknown[], shared = false) =>
    createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: (path: string) => {
        if (path.endsWith("/timeline"))
          return [{ event: "head_ref_force_pushed", commit_id: head.sha, created_at: ago(95) }];
        if (path.includes("pulls?state=all"))
          return [{ number: 321, head }, ...(shared ? [{ number: 322, head }] : [])];
        return [];
      },
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: runs };
        if (path.includes("/runs/8/jobs?")) return { total_count: 0, jobs: [] };
        return {
          head,
          mergeable: false,
          mergeable_state: "dirty",
          created_at: ago(100),
          user: { login: "reporter" },
        };
      },
    } as never).lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60);
  const unnumbered = { ...skip, pull_requests: [] };
  assert.equal(check([cancelled]), null);
  assert.equal(check([cancelled, unnumbered], true), null);
  assert.equal(check([skip, cancelled])?.verified, true);
  assert.equal(check([cancelled, unnumbered])?.verified, true);
  assert.equal(check([cancelled, { ...skip, created_at: ago(70) }]), null);
});

test("low-signal holds retain verified skip activity without certifying an ambiguous approval", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const skip = {
    id: 7,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: ago(1),
    status: "completed",
    conclusion: "skipped",
    pull_requests: [{ number: 321 }],
  };
  const approval = {
    ...skip,
    id: 8,
    workflow_id: 2,
    created_at: ago(0.5),
    conclusion: "action_required",
    pull_requests: [],
  };
  const check = (runs: unknown[], days = 60) => {
    const guards = createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: (path: string) =>
        path.includes("pulls?state=all")
          ? [
              { number: 321, head },
              { number: 322, head },
            ]
          : [],
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: runs };
        if (path.includes("/jobs?")) throw new Error("job history unavailable");
        return {
          head,
          mergeable: false,
          mergeable_state: "dirty",
          created_at: ago(100),
          user: { login: "reporter" },
        };
      },
    } as never);
    return {
      publication: guards.inactivityHandoffBlock(currentItem, days, "low_signal_unmergeable_pr"),
      live: guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, days),
    };
  };
  for (const other of [
    [],
    [{ ...skip, created_at: ago(61) }],
    [{ ...skip, pull_requests: [] }],
    [{ ...skip, head_sha: "e".repeat(40) }],
    [{ ...skip, pull_requests: [{ number: 322 }] }],
    [{ ...skip, created_at: ago(-1) }],
    [{ ...skip, conclusion: "failure" }],
  ]) {
    const { publication, live } = check([approval, ...other]);
    assert.equal(publication?.closePolicyHoldVerified, undefined);
    assert.match(publication?.reason ?? "", /uniquely identify/);
    assert.equal(live?.verified, false);
    assert.match(live?.reason ?? "", /uniquely identify/);
  }
  const older = { ...skip, created_at: ago(40) };
  assert.equal(check([older, approval], 30).live?.verified, false);
  for (const runs of [
    [skip, approval],
    [approval, skip],
    [older, approval],
    [skip, { ...approval, id: 9, conclusion: "failure", pull_requests: [{ number: 321 }] }],
  ]) {
    const { publication, live } = check(runs);
    assert.equal(live?.verified, true);
    assert.match(live?.reason ?? "", /60 days without author comments or head activity/);
    assert.equal(publication, null);
  }
});

test("an attributed first execution can settle a hold despite unrelated workflow ambiguity", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const run = {
    id: 7,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    head_branch: head.ref,
    head_repository: head.repo,
    created_at: ago(90),
    conclusion: "failure",
    pull_requests: [{ number: 321 }],
  };
  const approval = {
    ...run,
    id: 8,
    workflow_id: 2,
    created_at: ago(80),
    conclusion: "action_required",
    pull_requests: [],
  };
  for (const started_at of [ago(1), ago(70)]) {
    const guards = createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: (path: string) =>
        path.includes("pulls?state=all")
          ? [
              { number: 321, head },
              { number: 322, head },
            ]
          : [],
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: [run, approval] };
        if (path.includes("/runs/7/jobs?"))
          return {
            total_count: 1,
            jobs: [
              {
                run_id: 7,
                head_sha: head.sha,
                started_at,
                steps: [{ status: "completed", conclusion: "failure", started_at }],
              },
            ],
          };
        return {
          head,
          created_at: ago(100),
          mergeable: false,
          mergeable_state: "dirty",
          user: { login: "reporter" },
        };
      },
    } as never);
    const block = guards.inactivityHandoffBlock(currentItem, 60, "low_signal_unmergeable_pr");
    const recent = Date.parse(started_at) > Date.parse(ago(60));
    assert.equal(block?.closePolicyHoldVerified, recent ? true : undefined);
    assert.match(
      block?.reason ?? "",
      recent ? /60 days since first CI execution/ : /uniquely identify/,
    );
    assert.equal(guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified, recent);
  }
});

test("approval is independent of unavailable PR label history but not typed read limits", () => {
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const approval = {
    id: 7,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    created_at: "2026-02-01T00:00:00Z",
    conclusion: "action_required",
    pull_requests: [{ number: 321 }],
  };
  for (const reason of [
    "abandoned_pr",
    "stalled_unproven_pr",
    "low_signal_unmergeable_pr",
  ] as const) {
    const check = (workflow_runs: unknown[], failure = new Error("labels unavailable")) => {
      const read = (path: string) => {
        if (path === "graphql" || path.endsWith("/timeline")) throw failure;
        if (path.includes("actions/runs?")) return { workflow_runs };
        if (path.endsWith("/pulls/321"))
          return {
            head,
            created_at: "2026-01-01T00:00:00Z",
            mergeable: false,
            mergeable_state: "dirty",
          };
        return [];
      };
      return createApplyGuards({
        targetRepo: () => "example/project",
        ghPaged: read,
        ghJson: ([, path]: string[]) => read(path),
      } as never);
    };
    const block = (runs: unknown[], error?: Error) =>
      check(runs, error).inactivityHandoffBlock(currentItem, inactivityWindow(reason)!, reason);
    assert.match(block([])?.reason ?? "", /labels unavailable/);
    assert.equal(block([])?.closePolicyHoldVerified, undefined);
    assert.equal(
      block([{ ...approval, head_sha: "a".repeat(40) }])?.closePolicyHoldVerified,
      undefined,
    );
    for (const error of [
      new GitHubRateLimitError(new Error("rate limited")),
      new GitHubRuntimeBudgetError("budget reached"),
    ])
      assert.throws(
        () => block([approval], error),
        (e) => e === error,
      );
    assert.equal(block([approval])?.closePolicyHoldVerified, true);
    assert.match(block([approval])?.reason ?? "", /requires maintainer authorization/);
    if (reason === "low_signal_unmergeable_pr") {
      assert.equal(
        check([approval]).lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified,
        true,
      );
      assert.equal(check([]).lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified, false);
    }
  }
});

test("verified execution survives an independent job read failure only within the inactivity window", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const run = {
    id: 7,
    workflow_id: 1,
    event: "pull_request",
    head_sha: head.sha,
    created_at: ago(90),
    conclusion: "failure",
    pull_requests: [{ number: 321 }],
  };
  for (const offset of [80, 95, 40]) {
    const other = { ...run, id: 8, workflow_id: 2, created_at: ago(offset) };
    const started_at = ago(40);
    const observed = offset === 40 ? { ...run, created_at: started_at } : run;
    const guards = createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: () => [],
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: [observed, other] };
        if (path.includes("runs/8/jobs?")) throw new Error("unavailable second job inventory");
        if (path.includes("runs/7/jobs?"))
          return {
            total_count: 1,
            jobs: [
              {
                run_id: 7,
                head_sha: head.sha,
                started_at,
                steps: [{ status: "completed", conclusion: "failure", started_at }],
              },
            ],
          };
        return {
          head,
          mergeable: false,
          mergeable_state: "dirty",
          created_at: ago(100),
          user: { login: "reporter" },
        };
      },
    } as never);
    const check = (days: number) =>
      guards.inactivityHandoffBlock(currentItem, days, "low_signal_unmergeable_pr");
    assert.match(check(30)?.reason ?? "", /unavailable second job inventory/);
    assert.equal(check(30)?.closePolicyHoldVerified, undefined);
    assert.equal(guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 30)?.verified, false);
    assert.equal(check(60)?.closePolicyHoldVerified, true);
    assert.match(check(60)?.reason ?? "", /60 days since first CI execution/);
    assert.equal(guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified, true);
  }
});

test("low-signal rechecks keep verified canceled execution dates but not empty cancellations", () => {
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  const head = { sha: "b".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const run = {
    id: 72,
    workflow_id: 4,
    event: "pull_request",
    head_sha: head.sha,
    created_at: ago(90),
    pull_requests: [{ number: 321 }],
    status: "completed",
    conclusion: "cancelled",
  };
  const check = (started_at: string | null) => {
    const jobs = started_at
      ? [
          {
            run_id: 72,
            head_sha: head.sha,
            started_at,
            steps: [{ status: "completed", conclusion: "success", started_at }],
          },
        ]
      : [];
    const guards = createApplyGuards({
      targetRepo: () => "example/project",
      ghPaged: () => [],
      ghJson: ([, path]: string[]) => {
        if (path.includes("actions/runs?")) return { workflow_runs: [run] };
        if (path.includes("/jobs?")) return { total_count: jobs.length, jobs };
        return {
          mergeable: false,
          mergeable_state: "dirty",
          head,
          user: { login: "reporter" },
          created_at: ago(100),
        };
      },
    } as never);
    return guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60);
  };
  assert.equal(check(ago(70)), null);
  assert.equal(check(ago(1))?.verified, true);
  assert.equal(check(null)?.verified, false);
});

test("handoff reads preserve the typed retry error at each boundary", () => {
  const head = { sha: "e".repeat(40), ref: "feature", repo: { full_name: "fork/project" } };
  const run = {
    id: 33,
    workflow_id: 1,
    head_sha: head.sha,
    event: "pull_request",
    head_branch: head.ref,
    head_repository: head.repo,
    pull_requests: [],
    created_at: "2026-03-01T00:00:00Z",
    conclusion: "failure",
  };
  for (const error of [
    new GitHubRateLimitError(new Error("rate limited until 2027-01-01T00:00:00Z")),
    new GitHubRuntimeBudgetError("budget reached"),
  ]) {
    for (const endpoint of ["/timeline", "actions/runs?", "pulls?state=all", "/jobs?"]) {
      const read = (path: string) => {
        if (path.includes(endpoint)) throw error;
        if (path.includes("actions/runs?")) return { workflow_runs: [run] };
        if (path.includes("pulls?state=all")) return [{ number: 321, head }];
        if (path.endsWith("/pulls/321"))
          return {
            head,
            created_at: "2026-01-01T00:00:00Z",
            mergeable: false,
            mergeable_state: "dirty",
          };
        return [];
      };
      const guards = createApplyGuards({
        targetRepo: () => "example/project",
        ghPaged: read,
        ghJson: ([, path]: string[]) => read(path),
      } as never);
      assert.throws(
        () => guards.inactivityHandoffBlock(currentItem, 60, "low_signal_unmergeable_pr"),
        (e) => e === error,
        endpoint,
      );
      assert.throws(
        () => guards.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60),
        (e) => e === error,
        endpoint,
      );
    }
  }
});

test("fresh low-signal Actions failures do not verify a hold", () => {
  const head = { sha: "a".repeat(40), repo: { full_name: "fork/project" }, ref: "feature" };
  const run = {
    id: 71,
    head_sha: head.sha,
    event: "pull_request",
    created_at: "2026-01-01T00:00:00Z",
    pull_requests: [{ number: 321 }],
    conclusion: "failure",
    workflow_id: 3,
  };
  let failed = false;
  const guard = createApplyGuards({
    targetRepo: () => "example/project",
    ghPaged: () => [],
    ghJson: ([, path]: string[]) => {
      if (path.includes("/jobs?")) {
        if (failed) throw new Error("job history unavailable");
        return {
          total_count: 1,
          jobs: [
            {
              run_id: 71,
              head_sha: head.sha,
              started_at: run.created_at,
              steps: [{ status: "completed", conclusion: "failure", started_at: run.created_at }],
            },
          ],
        };
      }
      if (path.includes("/actions/runs?")) return { workflow_runs: [run] };
      return { head, mergeable: false, mergeable_state: "dirty" };
    },
  } as never);
  const check = () => guard.inactivityHandoffBlock(currentItem, 60, "low_signal_unmergeable_pr");
  assert.equal(check(), null);
  failed = true;
  guard.resetGuardReadCache();
  const block = guard.withGuardReadOptions({ bypassGenerationCache: true }, check);
  assert.match(block.reason, /job history unavailable/);
  assert.equal(block.closePolicyHoldVerified, undefined);
  const unavailable = createApplyGuards({
    targetRepo: () => "example/project",
    ghPaged: () => [],
    ghJson: () => {
      throw new Error("unavailable");
    },
  });
  assert.equal(unavailable.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified, false);
  const unknownConflict = createApplyGuards({
    targetRepo: () => "example/project",
    ghPaged: () => [],
    ghJson: () => ({ mergeable: null, mergeable_state: "unknown" }),
  } as never);
  assert.equal(
    unknownConflict.lowSignalUnmergeablePrApplyBlockReasonSafe(321, 60)?.verified,
    false,
  );
});

const currentMarkdown = withReviewRecord(
  reviewReportFrontMatter({
    repository: currentItem.repo,
    number: currentItem.number,
    type: currentItem.kind,
    item_updated_at: currentItem.updatedAt,
  }),
  { decision: "close", closeReason: "implemented_on_main" },
);
function counterpartAdmission(
  closeReason: "implemented_on_main" | "stale_version_bug" | "stale_insufficient_info",
  changeAfterAdmission: "locked" | "closed" | "unknown" | null = null,
  prepared = true,
) {
  const root = mkdtempSync(tmpPrefix);
  try {
    const path = join(root, "320.md");
    const markdown = implementedCloseReport({
      repository: "openclaw/openclaw",
      number: 320,
      type: "issue",
      title: "Paired issue",
      author: "reporter",
      close_reason: closeReason,
      item_category: "bug",
      item_created_at: "2026-01-01T00:00:00Z",
      item_updated_at: "2026-01-01T00:00:00Z",
      review_comment_id: "320",
      review_comment_url: "https://github.com/openclaw/openclaw/issues/320#issuecomment-320",
    });
    writeFileSync(path, markdown, "utf8");
    const counterpartItem = { ...currentItem, number: 320, kind: "issue" as const };
    const fileEntries: ReportEntry[] = [];
    let liveLocked = false;
    let liveState = changeAfterAdmission === "closed" ? "closed" : "open";
    let reviewStateReads = 0;
    const guards = createApplyCloseGuards(
      {
        resetGuardReadCache: () => {},
        withGuardReadOptions: (_options, read) => read(),
        ghJson: () => ({}),
        applyBlockingProtectedLabels: () => [],
        closeReasonApplyAgeSkipReason: () => null,
        closeReasonEnabled: () => true,
        closingPullRequestsForIssue: () => [],
        collectItemContext: () => {
          if (!prepared) throw new GitcrawlContextNotPreparedError();
          return { relatedItems: [] };
        },
        commentBodyMatches: () => true,
        commentUpdatedAt: () => counterpartItem.updatedAt,
        duplicateCanonicalPullRequestBlockReason: () => null,
        fetchItem: () => ({ item: { ...counterpartItem, locked: liveLocked }, state: liveState }),
        isMaintainerAuthorAssociation: () => false,
        inactivityHandoffBlock: () => null,
        issueRecentHumanCommentBlockSafe: () => {
          throw new Error("counterpart policy must reuse the complete comment read");
        },
        issueReviewCommentState: () => {
          reviewStateReads += 1;
          return {
            comments: [{ user: { type: "User" }, created_at: new Date().toISOString() }],
            reviewComment: { updated_at: counterpartItem.updatedAt },
          };
        },
        isVerifiedFixedCloseReason: () => false,
        itemSnapshotHash: () => "reviewed-snapshot",
        markedReviewCommentBody: (_number: number, body: string) => body,
        normalizeAuthorAssociation: (value: unknown) => (typeof value === "string" ? value : ""),
        openClosingPullRequestApplyReason: () => null,
        renderReviewCommentFromReport: () => "review",
        reviewCommentBodyDigest: () => "digest",
        reviewCommentHashMatches: () => true,
        sameAuthorCounterpartApplyReason: () => null,
        staleVersionBugApplyBlockSafe: () =>
          closeReason === "stale_version_bug"
            ? { reason: "stale-version bug apply policy is disabled" }
            : null,
        validateCloseDecision: () => ({ ok: true }),
      } as never,
      {
        applyCloseReasons: null,
        applyKind: "all",
        canClosePairCounterpartInThisRun: () => false,
        closedDir: join(root, "closed"),
        commentSyncMinAgeDays: 0,
        currentCloseState: () => ({
          closedCount: 0,
          closeReason: "implemented_on_main",
          markdown: currentMarkdown,
          needsReviewCommentSync: false,
          processedCount: 0,
          storedUpdatedAt: currentItem.updatedAt,
        }),
        currentPrCloseCoverageProofGateBlock: () => null,
        fileEntries,
        isRetryableSkippedClose: false,
        item: currentItem,
        itemsDir: root,
        limit: 2,
        minAgeDescription: "0 days",
        minAgeMs: 0,
        number: currentItem.number,
        openReportEntry: (number) =>
          number === 320
            ? { name: "320.md", number: 320, path, repo: "openclaw/openclaw", markdown }
            : undefined,
        processedLimit: 2,
        repo: "openclaw/openclaw",
        requiredMaintainerDecision: null,
        staleMinAgeDays: 0,
      },
    );
    const admitted = guards.canStartSameAuthorPairCloseInThisRun(320, "issue");
    liveLocked = changeAfterAdmission === "locked";
    liveState =
      changeAfterAdmission === "closed" || changeAfterAdmission === "unknown"
        ? changeAfterAdmission
        : "open";
    const revalidated =
      !changeAfterAdmission || guards.canStartSameAuthorPairCloseInThisRun(320, "issue");
    return { admitted, fileEntries, revalidated, reviewStateReads };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
for (const closeReason of ["stale_version_bug", "stale_insufficient_info"] as const) {
  test(`same-author pair preflight blocks ${closeReason} counterpart policy`, () => {
    const r = counterpartAdmission(closeReason);
    assert.deepEqual([r.admitted, r.fileEntries.length, r.reviewStateReads], [false, 0, 1]);
  });
}
for (const change of ["locked", "closed", "unknown"] as const) {
  test(`same-author pair revalidation handles counterpart state ${change}`, () => {
    const { admitted, fileEntries, revalidated } = counterpartAdmission(
      "implemented_on_main",
      change,
    );
    assert.deepEqual([admitted, revalidated, fileEntries.length], [true, change === "closed", 1]);
  });
}

test("same-author pair holds when service context was not prepared for its counterpart", () => {
  const result = counterpartAdmission("implemented_on_main", null, false);
  assert.equal(result.admitted, false);
  assert.deepEqual(result.fileEntries, []);
});

test("filtered publication protects inactivity verdicts but not independent reasons", () => {
  const check = (closeReason: string, syncCommentsOnly: boolean) =>
    evaluateApplyClosePolicy(
      {
        closeReasonEnabled: () => false,
        inactivityHandoffBlock: () => ({ reason: "leased wait", closePolicyHoldVerified: true }),
      } as never,
      {
        closeReason,
        item: currentItem,
        state: "open",
        phase: "before-canonical",
        isCloseProposal: true,
        syncCommentsOnly,
        applyKind: "all",
        markdown: "review",
      } as never,
    ).block;
  for (const sync of [true, false]) {
    assert.equal(check("abandoned_pr", sync)?.closePolicyHoldVerified, true);
    assert.equal(check("implemented_on_main", sync), null);
  }
});

test("terminal reason policy bypasses an unchanged live-read generation", () => {
  const generation = new LiveReadGeneration();
  let options = {};
  let liveReason: string | null = null;
  let reads = 0;
  const readReason = () =>
    generation.read(
      "policy",
      () => {
        reads++;
        return liveReason ? { reason: liveReason } : null;
      },
      options,
    );
  const dependencies = {
    resetGuardReadCache: () => {},
    withGuardReadOptions: (next, read) => {
      const previous = options;
      options = next;
      try {
        return read();
      } finally {
        options = previous;
      }
    },
    closeReasonEnabled: () => true,
    inactivityHandoffBlock: () => null,
    ghJson: () => ({}),
  } as never;
  const policy = {
    closeReason: "stale_version_bug",
    currentStaleVersionBugBlock: readReason,
    item: currentItem,
    markdown: "",
    number: 321,
    storedUpdatedAt: currentItem.updatedAt,
  } as const;
  assert.equal(
    evaluateApplyClosePolicy(dependencies, {
      ...policy,
      phase: "before-canonical",
      applyCloseReasons: null,
      applyKind: "all",
      isCloseProposal: true,
      state: "open",
      syncCommentsOnly: false,
    } as never).block,
    null,
  );
  liveReason = "fresh policy drift";
  assert.equal(readReason(), null);
  assert.equal(
    liveApplyCloseReasonPolicyBlock(dependencies, policy as never)?.reason,
    "fresh policy drift",
  );
  assert.equal(reads, 2);
});

test("shared reason evaluation preserves repository-managed PR protection", () => {
  const managed = { ...currentItem, repo: "openclaw/openclaw", author: "openclaw-mantis[bot]" };
  const result = evaluateApplyCloseReasonPolicy(
    {
      ghJson: () => ({
        user: { login: managed.author },
        head: { ref: "automation/native-app-locale-refresh", repo: { full_name: managed.repo } },
        base: { ref: "main", repo: { full_name: managed.repo } },
      }),
    } as never,
    {
      item: managed,
      number: managed.number,
      closeReason: "implemented_on_main",
      phase: "before-canonical",
    } as never,
  );
  assert.match(result.block?.reason ?? "", /repository-managed locale PR/);
});
