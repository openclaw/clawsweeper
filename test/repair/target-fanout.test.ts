import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AuditWaveState } from "../../src/audit-wave-state.ts";

import {
  SCHEDULED_REVIEW_PLAN_BATCH_SIZE,
  admitSelectedRepositories,
  allocateReviewCandidateCapacity,
  defaultLimit,
  dispatchAuditWaves,
  fetchFanoutCursor,
  filterEligibleRepositories,
  loadFanoutCursor,
  loadEligibleRepositories,
  persistFanoutCursorFailOpen,
  planReviewFanout,
  publishReviewCoverageInventory,
  putFanoutCursor,
  renderFleetReviewCoverage,
  reviewCoverageInventorySnapshot,
  loadReviewCoverageInventory,
  reviewPlanningRepositories,
  repositoriesWithOpenItems,
  selectRepositories,
  summarizeFleetReviewCoverage,
  type InventoryConfig,
  type ListedRepository,
} from "../../dist/repair/target-fanout.js";
import { mockGhBinEnv } from "../helpers.ts";

const config: InventoryConfig = {
  owners: ["openclaw", "steipete"],
  denyRepositories: ["openclaw/clawsweeper-state"],
  hostedTargetPolicy: {
    configuredRepositories: ["partner/configured-repo"],
    genericFallbacks: [
      {
        owner: "openclaw",
        denyRepositories: ["openclaw/clawsweeper-state", "openclaw/.github"],
        allowRepoNamePattern: /^[A-Za-z0-9_.-]+$/,
      },
      {
        owner: "steipete",
        denyRepositories: [],
        allowRepoNamePattern: /^[A-Za-z0-9_.-]+$/,
      },
    ],
  },
  includePrivate: false,
  includeArchived: false,
  includeForks: false,
  requireIssues: true,
};

const auditTargets = Array.from({ length: 12 }, (_, index) => ({
  targetRepo: `synthetic/audit-${index + 1}`,
  defaultBranch: "main",
  visibility: "PUBLIC",
}));

test("target fanout defaults match the scheduled cursor batch sizes", () => {
  assert.equal(defaultLimit("hot-intake"), "20");
  assert.equal(defaultLimit("normal-review"), "12");
  assert.equal(defaultLimit("audit"), "12");
});

test("audit fanout plans standalone audit dispatches with only the target input", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-audit-dispatch-"));
  const ghPath = join(root, "gh.js");
  const preloadPath = join(root, "fetch-preload.cjs");
  try {
    writeFileSync(
      ghPath,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "api" && args.includes("/installation/repositories?per_page=100")) {
  console.log(JSON.stringify({full_name:"openclaw/clawhub",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"}));
} else {
  throw new Error("unexpected gh command " + JSON.stringify(args));
}
`,
    );
    chmodSync(ghPath, 0o755);
    writeFileSync(
      preloadPath,
      `globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.hostname === "api.github.com" && url.pathname === "/repos/openclaw/clawhub") {
    return Response.json({full_name:"openclaw/clawhub",private:false,visibility:"public"});
  }
  if (url.hostname === "cursor.invalid") {
    return Response.json({ok:true,mode:"audit",next_cursor:0,revision:0,updated_at:null,audit_batch:null});
  }
  throw new Error("unexpected fetch " + String(input));
};
`,
    );
    for (const workflowArgs of [[], ["--workflow", "audit.yml"]]) {
      const output = execFileSync(
        process.execPath,
        [
          "--require",
          preloadPath,
          "dist/repair/target-fanout.js",
          "plan",
          "--mode",
          "audit",
          "--owners",
          "openclaw",
          "--repo",
          "openclaw/clawsweeper",
          "--ref",
          "audit-ref",
          "--cursor-store-url",
          "https://cursor.invalid",
          ...workflowArgs,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ...mockGhBinEnv(ghPath),
            GITHUB_ACTIONS: "true",
            CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "inventory-openclaw",
            CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
            CLAWSWEEPER_WEBHOOK_SECRET: "cursor-secret",
          },
        },
      );
      const plan = JSON.parse(output) as { commands: string[][] };
      assert.deepEqual(plan.commands, [
        [
          "api",
          "repos/openclaw/clawsweeper/actions/workflows/audit.yml/dispatches",
          "--method",
          "POST",
          "-H",
          "X-GitHub-Api-Version: 2022-11-28",
          "-f",
          "ref=audit-ref",
          "-F",
          "return_run_details=true",
          "-f",
          "inputs[target_repo]=openclaw/clawhub",
        ],
      ]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("audit waves retain queued slots and drain failures before dispatching all twelve targets", async () => {
  let dispatched = 0;
  let polls = 0;
  let active = 0;
  let peak = 0;
  const completed: string[] = [];
  await dispatchAuditWaves(auditTargets, {
    dispatchRepo: "openclaw/clawsweeper",
    commandForTarget: (target) => [target.targetRepo],
    persist: async () => {},
    wait: async () => {
      polls++;
    },
    run: (args) => {
      if (args[0] !== "run") {
        if (dispatched % 3 === 0) assert.equal(active, 0);
        active++;
        peak = Math.max(peak, active);
        return JSON.stringify({ workflow_run_id: ++dispatched });
      }
      assert.deepEqual(args.slice(3), [
        "--repo",
        "openclaw/clawsweeper",
        "--json",
        "databaseId,status,conclusion",
      ]);
      const terminal = polls % 3 === 0;
      if (terminal) {
        active--;
        completed.push(args[2]);
      }
      return JSON.stringify({
        databaseId: Number(args[2]),
        status: terminal ? "completed" : polls % 3 === 1 ? "queued" : "in_progress",
        conclusion: terminal ? ["success", "failure", "cancelled"][Number(args[2]) % 3] : null,
      });
    },
  });
  assert.equal(dispatched, 12);
  assert.equal(completed.length, 12);
  assert.equal(peak, 3);
});

test("audit waves stop on unknown dispatch or run state without admitting another wave", async () => {
  for (const scenario of ["missing-id", "lookup-failed", "mismatched-id", "timeout"]) {
    let dispatched = 0;
    let clock = 0;
    await assert.rejects(
      dispatchAuditWaves(auditTargets, {
        dispatchRepo: "openclaw/clawsweeper",
        commandForTarget: () => ["dispatch"],
        persist: async () => {},
        retryWait: async () => {},
        wait: async () => {
          clock += 10;
        },
        now: () => clock,
        waveTimeoutMs: 10,
        run: (args) => {
          if (args[0] === "dispatch") {
            dispatched++;
            return JSON.stringify(scenario === "missing-id" ? {} : { workflow_run_id: dispatched });
          }
          if (scenario === "lookup-failed") throw new Error("lookup failed");
          return JSON.stringify({
            databaseId: scenario === "mismatched-id" ? 999 : Number(args[2]),
            status: "in_progress",
          });
        },
      }),
    );
    assert.ok(dispatched <= 3, scenario);
  }
});

test("scheduled fanout retains a bounded fallback when queue capacity is unavailable", () => {
  assert.equal(SCHEDULED_REVIEW_PLAN_BATCH_SIZE, 50);
});

test("normal fanout prioritizes repositories with untracked live items and skips empty repos", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-planning-inventory-"));
  const repositories = [
    { targetRepo: "openclaw/empty", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/huge", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/tracked", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "steipete/small", defaultBranch: "main", visibility: "PUBLIC" },
  ];
  try {
    const hugeItems = join(root, "openclaw-huge", "items");
    const trackedItems = join(root, "openclaw-tracked", "items");
    mkdirSync(hugeItems, { recursive: true });
    mkdirSync(trackedItems, { recursive: true });
    writeFileSync(join(hugeItems, "1.md"), "---\nreview_status: complete\n---\n");
    writeFileSync(join(trackedItems, "1.md"), "---\nreview_status: complete\n---\n");
    writeFileSync(join(trackedItems, "2.md"), "---\nreview_status: complete\n---\n");

    assert.deepEqual(
      reviewPlanningRepositories({
        repositories,
        recordsRoot: root,
        openCounts: new Map([
          ["openclaw/empty", { issues: 0, pullRequests: 0 }],
          ["openclaw/huge", { issues: 100, pullRequests: 1 }],
          ["openclaw/tracked", { issues: 1, pullRequests: 1 }],
          ["steipete/small", { issues: 1, pullRequests: 0 }],
        ]),
      }),
      [
        {
          ...repositories[1],
          openItems: 101,
          trackedRecords: 1,
          untrackedOpen: 100,
        },
        {
          ...repositories[3],
          openItems: 1,
          trackedRecords: 0,
          untrackedOpen: 1,
        },
        {
          ...repositories[2],
          openItems: 2,
          trackedRecords: 2,
          untrackedOpen: 0,
        },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review fanout gives a single repository enough candidates to saturate free capacity", () => {
  const huge = planningRepository("openclaw/openclaw", 3_084);
  const plan = planReviewFanout([huge], {
    limit: 12,
    cursor: 0,
    candidateCapacity: 128,
  });

  assert.equal(plan.repositories.length, 1);
  assert.equal(plan.repositories[0]?.targetRepo, huge.targetRepo);
  assert.equal(plan.repositories[0]?.candidateCapacity, 128);
  assert.deepEqual(allocateReviewCandidateCapacity([huge], 128), new Map([[huge.targetRepo, 128]]));
});

test("review planning counts canonical coverage instead of legacy report files", () => {
  const repositories = [
    {
      targetRepo: "openclaw/openclaw",
      defaultBranch: "main",
      visibility: "PUBLIC",
    },
  ];
  const planned = reviewPlanningRepositories({
    repositories,
    openCounts: new Map([["openclaw/openclaw", { issues: 3_000, pullRequests: 20 }]]),
    coverageTrackedCounts: new Map([["openclaw-openclaw", 20]]),
  });

  assert.deepEqual(planned, [
    {
      ...repositories[0],
      openItems: 3_020,
      trackedRecords: 20,
      untrackedOpen: 3_000,
    },
  ]);
});

test("dominant review backlog stays hot while all other 137 repositories rotate without starvation", () => {
  const dominant = planningRepository("openclaw/openclaw", 3_084);
  const small = Array.from({ length: 137 }, (_, index) =>
    planningRepository(`openclaw/small-${String(index).padStart(3, "0")}`, 1),
  );
  const repositories = [dominant, ...small];
  const seenSmall = new Set<string>();
  let cursor = 0;
  const cyclesNeeded = Math.ceil(small.length / (Number(defaultLimit("normal-review")) - 1));

  for (let cycle = 0; cycle < cyclesNeeded; cycle += 1) {
    const plan = planReviewFanout(repositories, {
      limit: Number(defaultLimit("normal-review")),
      cursor,
      candidateCapacity: 128,
    });
    cursor = plan.cursor;
    const dominantDispatch = plan.repositories.find(
      (repository) => repository.targetRepo === dominant.targetRepo,
    );
    assert.ok(dominantDispatch);
    assert.equal(dominantDispatch.candidateCapacity, 117);
    for (const repository of plan.repositories) {
      if (repository.targetRepo === dominant.targetRepo) continue;
      seenSmall.add(repository.targetRepo);
      assert.equal(repository.candidateCapacity, 1);
    }
    assert.equal(
      plan.repositories.reduce((total, repository) => total + repository.candidateCapacity, 0),
      128,
    );
  }

  assert.equal(cyclesNeeded, 13);
  assert.equal(seenSmall.size, 137);
  assert.ok(cyclesNeeded < 7 * 24, "the hourly cursor covers every small repo within a week");
});

test("hot fanout drops repositories with no live open items before cursor selection", () => {
  const repositories = [
    { targetRepo: "openclaw/empty", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/live", defaultBranch: "main", visibility: "PUBLIC" },
  ];
  assert.deepEqual(
    repositoriesWithOpenItems(
      repositories,
      new Map([
        ["openclaw/empty", { issues: 0, pullRequests: 0 }],
        ["openclaw/live", { issues: 1, pullRequests: 0 }],
      ]),
    ),
    [repositories[1]],
  );
});

test("target fanout summarizes trailing weekly coverage from canonical open records", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-coverage-"));
  const now = Date.parse("2026-07-29T12:00:00Z");
  const repositories = [
    { targetRepo: "openclaw/a", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "steipete/b", defaultBranch: "main", visibility: "PUBLIC" },
  ];
  try {
    const aItems = join(root, "openclaw-a", "items");
    const bItems = join(root, "steipete-b", "items");
    mkdirSync(aItems, { recursive: true });
    mkdirSync(bItems, { recursive: true });
    writeFileSync(
      join(aItems, "1.md"),
      "---\ntype: issue\nlocal_checkout_access: verified\nlocal_checkout_access_source: runner_preflight_v1\nreview_status: complete\nreviewed_at: 2026-07-28T12:00:00Z\n---\n",
    );
    writeFileSync(
      join(aItems, "2.md"),
      "---\ntype: issue\nlocal_checkout_access: verified\nlocal_checkout_access_source: runner_preflight_v1\nreview_status: complete\nreviewed_at: 2026-07-20T12:00:00Z\n---\n",
    );
    writeFileSync(
      join(bItems, "3.md"),
      "---\nreview_status: failed\nreviewed_at: 2026-07-29T11:00:00Z\n---\n",
    );
    const coverage = summarizeFleetReviewCoverage({
      repositories,
      openCounts: new Map([
        ["openclaw/a", { issues: 2, pullRequests: 1 }],
        ["steipete/b", { issues: 0, pullRequests: 1 }],
      ]),
      windowDays: 7,
      recordsRoot: root,
      now,
      inventory: {
        generated_at: new Date(now).toISOString(),
        repositories: [
          {
            repo: "openclaw/a",
            repo_slug: "openclaw-a",
            open_issues: 2,
            open_pull_requests: 1,
            complete: true,
            items: [1, 2, 4].map((number) => ({
              number,
              kind: number === 4 ? ("pull_request" as const) : ("issue" as const),
              updated_at: "2026-07-19T12:00:00Z",
              labels: [],
              ...(number === 4 ? { head_sha: "a".repeat(40) } : {}),
            })),
          },
          {
            repo: "steipete/b",
            repo_slug: "steipete-b",
            open_issues: 0,
            open_pull_requests: 1,
            complete: true,
            items: [
              {
                number: 3,
                kind: "pull_request",
                updated_at: new Date(now).toISOString(),
                head_sha: "a".repeat(40),
                labels: [],
              },
            ],
          },
        ],
      },
    });

    assert.deepEqual(coverage, {
      generatedAt: "2026-07-29T12:00:00.000Z",
      windowDays: 7,
      repositoryCount: 2,
      repositoriesWithOpenItems: 2,
      openIssues: 2,
      openPullRequests: 2,
      openTotal: 4,
      openCountsKnown: true,
      scannedOpenRecords: 1,
      remainingOpenItems: 3,
      coveragePercent: 25,
      coverageStatus: "complete",
      requiredItemsPerHourWithHeadroom: (4 / 168) * 1.3,
    });
    assert.match(renderFleetReviewCoverage(coverage), /Items scanned in trailing 7 days \| 1/);
    assert.match(renderFleetReviewCoverage(coverage), /Trailing coverage \| 25\.0%/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("target fanout coverage ignores review metadata inside a fenced report sample", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-coverage-"));
  try {
    const items = join(root, "openclaw-a", "items");
    mkdirSync(items, { recursive: true });
    writeFileSync(
      join(items, "1.md"),
      [
        "---",
        "number: 1",
        "---",
        "",
        "```yaml",
        "review_status: complete",
        "reviewed_at: 2026-07-28T12:00:00Z",
        "```",
        "",
      ].join("\n"),
    );
    const coverage = summarizeFleetReviewCoverage({
      repositories: [{ targetRepo: "openclaw/a", defaultBranch: "main", visibility: "PUBLIC" }],
      openCounts: new Map([["openclaw/a", { issues: 1, pullRequests: 0 }]]),
      windowDays: 7,
      recordsRoot: root,
      now: Date.parse("2026-07-29T12:00:00Z"),
    });
    assert.equal(coverage.scannedOpenRecords, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("coverage batches first pages so more than 25 small repositories remain observable", () => {
  const repositories = Array.from({ length: 31 }, (_, index) => ({
    targetRepo: `sample/repo${index}`,
    defaultBranch: "main",
    visibility: "PUBLIC",
  }));
  let requests = 0;
  const snapshot = loadReviewCoverageInventory(
    repositories,
    new Map(repositories.map((repo) => [repo.targetRepo, { issues: 1, pullRequests: 0 }])),
    Date.parse("2026-10-15T12:00:00Z"),
    (query) => {
      requests++;
      const aliases = [...query.matchAll(/r(\d+):repository/g)].map((match) => "r" + match[1]);
      return {
        data: Object.fromEntries(
          aliases.map((alias) => [
            alias,
            {
              issues: {
                totalCount: 1,
                nodes: [
                  {
                    number: 1,
                    updatedAt: "2026-10-15T00:00:00Z",
                    timelineItems: { nodes: [] },
                    labels: { nodes: [], pageInfo: { hasNextPage: false } },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          ]),
        ),
      };
    },
  );
  assert.equal(requests, 4);
  assert.ok(snapshot.repositories.every((repo) => repo.complete && repo.items?.length === 1));
});

test("target fanout collects a complete paginated live-open census", () => {
  const repository = { targetRepo: "sample/repo", defaultBranch: "main", visibility: "PUBLIC" };
  const queries: string[] = [];
  const node = (number: number) => ({
    number,
    updatedAt: "2026-10-15T00:00:00Z",
    timelineItems: { nodes: [] },
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  const result = loadReviewCoverageInventory(
    [repository],
    new Map([["sample/repo", { issues: 2, pullRequests: 0 }]]),
    Date.parse("2026-10-15T12:00:00Z"),
    (query) => {
      queries.push(query);
      const connection = query.includes("pullRequests(") ? "pullRequests" : "issues";
      const second = query.includes('after:"page2"');
      return {
        data: {
          repository: {
            [connection]: {
              totalCount: connection === "issues" ? 2 : 0,
              nodes: connection === "pullRequests" ? [] : [node(second ? 2 : 1)],
              pageInfo: { hasNextPage: connection === "issues" && !second, endCursor: "page2" },
            },
          },
        },
      };
    },
  );
  assert.equal(queries.length, 2);
  assert.equal(result.repositories[0]!.complete, true);
  assert.deepEqual(
    result.repositories[0]!.items!.map((item) => item.number),
    [1, 2],
  );
});

test("target fanout marks a changing or truncated census unknown", () => {
  const repository = { targetRepo: "sample/repo", defaultBranch: "main", visibility: "PUBLIC" };
  for (const page of [
    { totalCount: 2, nodes: [], pageInfo: { hasNextPage: false } },
    {
      totalCount: 1,
      nodes: [
        {
          number: 1,
          updatedAt: "2026-10-15T00:00:00Z",
          labels: { nodes: [], pageInfo: { hasNextPage: true } },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  ]) {
    const result = loadReviewCoverageInventory(
      [repository],
      new Map([["sample/repo", { issues: 1, pullRequests: 0 }]]),
      0,
      () => ({ data: { repository: { issues: page } } }),
    );
    assert.equal(result.repositories[0]!.complete, false);
    assert.deepEqual(result.repositories[0]!.items, []);
  }
});

test("target fanout publishes signed live open counts for dashboard coverage", async () => {
  const now = Date.parse("2026-07-29T12:00:00Z");
  const repositories = [
    { targetRepo: "openclaw/openclaw", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "steipete/tool", defaultBranch: "main", visibility: "PUBLIC" },
  ];
  const snapshot = reviewCoverageInventorySnapshot(
    repositories,
    new Map([
      ["openclaw/openclaw", { issues: 3596, pullRequests: 2319 }],
      ["steipete/tool", { issues: 2, pullRequests: 1 }],
    ]),
    now,
  );
  assert.deepEqual(snapshot, {
    generated_at: "2026-07-29T12:00:00.000Z",
    repositories: [
      {
        repo: "openclaw/openclaw",
        repo_slug: "openclaw-openclaw",
        open_issues: 3596,
        open_pull_requests: 2319,
        counts_observed_at: "2026-07-29T12:00:00.000Z",
        observation_scope: "eligible",
        visibility: "public",
      },
      {
        repo: "steipete/tool",
        repo_slug: "steipete-tool",
        open_issues: 2,
        open_pull_requests: 1,
        counts_observed_at: "2026-07-29T12:00:00.000Z",
        observation_scope: "eligible",
        visibility: "public",
      },
    ],
  });

  const requests: Array<{ body: string; signature: string }> = [];
  const waits: number[] = [];
  await publishReviewCoverageInventory({
    baseUrl: "https://queue.example/",
    webhookSecret: "coverage-secret",
    snapshot,
    attempts: 2,
    fetchImpl: async (_input, init) => {
      const body = String(init?.body ?? "");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({
        body,
        signature: String(headers["x-clawsweeper-exact-review-signature"]),
      });
      return requests.length === 1
        ? Response.json({ error: "busy" }, { status: 503 })
        : Response.json({ ok: true }, { status: 202 });
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(waits, [5_000]);
  assert.equal(requests[0]?.body, JSON.stringify(snapshot));
  assert.equal(
    requests[0]?.signature,
    `sha256=${createHmac("sha256", "coverage-secret").update(JSON.stringify(snapshot)).digest("hex")}`,
  );
});

test("target fanout filters eligible repositories conservatively", () => {
  const repositories: ListedRepository[] = [
    repo("openclaw/openclaw"),
    repo("openclaw/generic-public"),
    repo("openclaw/clawsweeper-state"),
    repo("openclaw/archived", { isArchived: true }),
    repo("openclaw/forked", { isFork: true }),
    repo("openclaw/no-issues", { hasIssuesEnabled: false }),
    repo("openclaw/empty", { defaultBranch: "" }),
    repo("steipete/private-tool", { visibility: "PRIVATE" }),
    repo("steipete/internal-tool", { visibility: "INTERNAL" }),
    repo("partner/configured-repo"),
    repo("outside/repo"),
  ];

  assert.deepEqual(filterEligibleRepositories(repositories, config), [
    { targetRepo: "openclaw/generic-public", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/openclaw", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "partner/configured-repo", defaultBranch: "main", visibility: "PUBLIC" },
  ]);
});

test("target fanout owner overrides stay within configured inventory", async () => {
  await assert.rejects(
    loadEligibleRepositories(config, ["outside"]),
    /target fanout owner is not configured: outside/,
  );
});

test("target fanout rejects outside repositories before visibility probes", async () => {
  let probes = 0;
  assert.deepEqual(
    await admitSelectedRepositories(
      [{ targetRepo: "outside/repo", defaultBranch: "main", visibility: "PUBLIC" }],
      {
        policy: config.hostedTargetPolicy,
        token: "central-metadata",
        reader: async () => {
          probes += 1;
          return Response.json({
            full_name: "outside/repo",
            private: false,
            visibility: "public",
          });
        },
      },
    ),
    [],
  );
  assert.equal(probes, 0);
});

test("target fanout omits terminal selected targets after central public probe", async () => {
  const repositories = [
    { targetRepo: "openclaw/public-tool", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/private-tool", defaultBranch: "main", visibility: "PUBLIC" },
  ];
  const admitted = await admitSelectedRepositories(repositories, {
    policy: config.hostedTargetPolicy,
    token: "central-metadata",
    reader: async (input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer central-metadata");
      const repoName = new URL(String(input)).pathname.split("/").slice(2).join("/");
      return Response.json({
        full_name: repoName,
        private: repoName === "openclaw/private-tool",
        visibility: repoName === "openclaw/private-tool" ? "private" : "public",
      });
    },
  });

  assert.deepEqual(admitted, [repositories[0]]);
});

test("target fanout aborts selected retryable targets before dispatch", async () => {
  await assert.rejects(
    admitSelectedRepositories(
      [{ targetRepo: "openclaw/retry-later", defaultBranch: "main", visibility: "PUBLIC" }],
      {
        policy: config.hostedTargetPolicy,
        token: "central-metadata",
        reader: async () => Response.json({}, { status: 503 }),
      },
    ),
    /target fanout visibility probe is retryable for openclaw\/retry-later; no dispatches were sent and the cursor was not advanced/,
  );
});

test("target fanout skips owner inventory without tokens in Actions", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawsweeper-fanout-"));
  const logPath = join(dir, "gh.log");
  const ghPath = join(dir, "gh.js");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, ghToken: process.env.GH_TOKEN || ""}) + "\\n");
process.exit(2);
`,
  );
  chmodSync(ghPath, 0o755);

  const output = execFileSync(
    process.execPath,
    [
      "dist/repair/target-fanout.js",
      "--mode",
      "hot-intake",
      "--limit",
      "2",
      "--repo",
      "openclaw/clawsweeper",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        ...mockGhBinEnv(ghPath),
        CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
        CLAWSWEEPER_WEBHOOK_SECRET: "cursor-secret",
      },
    },
  );

  const summary = JSON.parse(output) as { dispatched: string[]; total: number };
  assert.equal(summary.total, 0);
  assert.deepEqual(summary.dispatched, []);
  assert.equal(existsSync(logPath) ? readFileSync(logPath, "utf8") : "", "");
});

test("target fanout dispatches generic public inventory after central visibility probes", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawsweeper-fanout-"));
  const logPath = join(dir, "gh.log");
  const fetchLogPath = join(dir, "fetch.log");
  const ghPath = join(dir, "gh.js");
  const preloadPath = join(dir, "fetch-preload.cjs");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, ghToken: process.env.GH_TOKEN || ""}) + "\\n");
if (args[0] === "api" && args.includes("/installation/repositories?per_page=100")) {
  const repositories = process.env.GH_TOKEN === "inventory-openclaw" ? [
      {full_name:"openclaw/clawhub",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"},
      {full_name:"openclaw/example-tool",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"trunk"},
      {full_name:"openclaw/private-tool",archived:false,disabled:false,fork:false,has_issues:true,visibility:"private",default_branch:"main"},
      {full_name:"outside/inaccessible",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"}
  ] : [
    {full_name:"steipete/camsnap",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"master"}
  ];
  process.stdout.write(repositories.map((repository) => JSON.stringify(repository)).join("\\n"));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(JSON.stringify({data:{
    r0:{issues:{totalCount:1},pullRequests:{totalCount:0}},
    r1:{issues:{totalCount:1},pullRequests:{totalCount:0}},
    r2:{issues:{totalCount:0},pullRequests:{totalCount:0}}
  }}));
  process.exit(0);
}
if (args[0] === "api" && args[1].endsWith("/dispatches")) process.exit(0);
process.exit(2);
`,
  );
  chmodSync(ghPath, 0o755);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  fs.appendFileSync(${JSON.stringify(fetchLogPath)}, JSON.stringify({url:String(input), authorization:new Headers(init && init.headers).get("authorization") || ""}) + "\\n");
  if (url.hostname === "api.github.com" && url.pathname.startsWith("/repos/")) {
    const target = url.pathname.split("/").slice(2).join("/");
    return Response.json({full_name:target,private:false,visibility:"public"});
  }
  throw new Error("unexpected fetch " + String(input));
};
`,
  );

  const output = execFileSync(
    process.execPath,
    [
      "--require",
      preloadPath,
      "dist/repair/target-fanout.js",
      "--mode",
      "hot-intake",
      "--limit",
      "2",
      "--repo",
      "openclaw/clawsweeper",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        ...mockGhBinEnv(ghPath),
        CLAWSWEEPER_DISPATCH_TOKEN: "dispatch-token",
        CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "inventory-openclaw",
        CLAWSWEEPER_INVENTORY_TOKEN_STEIPETE: "inventory-steipete",
        CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
      },
    },
  );

  const summary = JSON.parse(output) as { dispatched: string[]; total: number };
  assert.equal(summary.total, 2);
  assert.deepEqual(summary.dispatched, ["openclaw/clawhub", "openclaw/example-tool"]);
  const calls = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; ghToken: string });
  assert.deepEqual(
    calls
      .filter(
        (call) =>
          call.args[0] === "api" && call.args.includes("/installation/repositories?per_page=100"),
      )
      .map((call) => call.ghToken),
    ["inventory-openclaw", "inventory-steipete"],
  );
  assert.equal(
    calls.some((call) => call.args[0] === "repo" && call.args[1] === "list"),
    false,
  );
  assert.deepEqual(
    calls
      .filter((call) => call.args[0] === "api" && call.args[1]?.endsWith("/dispatches"))
      .map((call) => [call.args.join(" "), call.ghToken]),
    [
      [
        "api repos/openclaw/clawsweeper/dispatches -f event_type=clawsweeper_target_sweep -f client_payload[target_repo]=openclaw/clawhub -f client_payload[target_branch]=main -f client_payload[hot_intake]=true -f client_payload[batch_size]=50 -f client_payload[shard_count]=1",
        "dispatch-token",
      ],
      [
        "api repos/openclaw/clawsweeper/dispatches -f event_type=clawsweeper_target_sweep -f client_payload[target_repo]=openclaw/example-tool -f client_payload[target_branch]=trunk -f client_payload[hot_intake]=true -f client_payload[batch_size]=50 -f client_payload[shard_count]=1",
        "dispatch-token",
      ],
    ],
  );
  assert.deepEqual(
    readFileSync(fetchLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { url: string; authorization: string }),
    [
      {
        url: "https://api.github.com/repos/openclaw/clawhub",
        authorization: "Bearer central-metadata",
      },
      {
        url: "https://api.github.com/repos/openclaw/example-tool",
        authorization: "Bearer central-metadata",
      },
    ],
  );
});

test("target fanout retryable probe exits before dispatch or cursor advancement", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawsweeper-fanout-"));
  const logPath = join(dir, "gh.log");
  const fetchLogPath = join(dir, "fetch.log");
  const ghPath = join(dir, "gh.js");
  const preloadPath = join(dir, "fetch-preload.cjs");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, ghToken: process.env.GH_TOKEN || ""}) + "\\n");
if (args[0] === "api" && args.includes("/installation/repositories?per_page=100")) {
  process.stdout.write(JSON.stringify(
    {full_name:"openclaw/retry-later",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"}
  ));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(JSON.stringify({data:{r0:{issues:{totalCount:1},pullRequests:{totalCount:0}}}}));
  process.exit(0);
}
if (args[0] === "api" && args[1].endsWith("/dispatches")) process.exit(0);
process.exit(2);
`,
  );
  chmodSync(ghPath, 0o755);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = String((init && init.method) || "GET");
  fs.appendFileSync(${JSON.stringify(fetchLogPath)}, JSON.stringify({method,url:String(input),authorization:new Headers(init && init.headers).get("authorization") || ""}) + "\\n");
  if (url.pathname === "/internal/state/cursors/hot-intake") {
    return Response.json({ok:true,mode:"hot-intake",next_cursor:0,revision:0,updated_at:null});
  }
  if (url.hostname === "api.github.com" && url.pathname === "/repos/openclaw/retry-later") {
    return Response.json({error:"busy"}, {status:503});
  }
  throw new Error("unexpected fetch " + String(input));
};
`,
  );

  const result = spawnSync(
    process.execPath,
    [
      "--require",
      preloadPath,
      "dist/repair/target-fanout.js",
      "--mode",
      "hot-intake",
      "--limit",
      "1",
      "--cursor-store-url",
      "https://queue.example",
      "--repo",
      "openclaw/clawsweeper",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        ...mockGhBinEnv(ghPath),
        CLAWSWEEPER_DISPATCH_TOKEN: "dispatch-token",
        CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "inventory-openclaw",
        CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
        CLAWSWEEPER_WEBHOOK_SECRET: "cursor-secret",
      },
    },
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /retryable for openclaw\/retry-later/);
  const calls = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[] });
  assert.equal(
    calls.some((call) => call.args[1]?.endsWith("/dispatches")),
    false,
  );
  const fetches = readFileSync(fetchLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { method: string; url: string; authorization: string });
  assert.equal(
    fetches.some((call) => call.method === "PUT"),
    false,
  );
  assert.deepEqual(
    fetches.map((call) => [new URL(call.url).pathname, call.authorization]),
    [
      ["/internal/state/cursors/hot-intake", ""],
      ["/repos/openclaw/retry-later", "Bearer central-metadata"],
    ],
  );
});

test("target fanout never probes with the dispatch token in Actions", async () => {
  const names = [
    "GITHUB_ACTIONS",
    "CLAWSWEEPER_DISPATCH_TOKEN",
    "CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN",
    "CLAWSWEEPER_PUBLIC_INVENTORY_TOKEN",
    "CLAWSWEEPER_TARGET_METADATA_TOKEN",
  ];
  const previous = names.map((name) => process.env[name]);
  // Only the explicit metadata token may probe; the retired variable name grants nothing.
  const values = ["true", "dispatch-token", undefined, undefined, "retired-metadata"];
  names.forEach((name, index) => {
    if (values[index] === undefined) delete process.env[name];
    else process.env[name] = values[index];
  });
  let probes = 0;
  try {
    await assert.rejects(
      admitSelectedRepositories(
        [{ targetRepo: "openclaw/clawhub", defaultBranch: "main", visibility: "PUBLIC" }],
        {
          policy: config.hostedTargetPolicy,
          reader: async () => {
            probes += 1;
            return Response.json({ full_name: "openclaw/clawhub", visibility: "public" });
          },
        },
      ),
      /retryable for openclaw\/clawhub/,
    );
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
  assert.equal(probes, 0);
});

test("target fanout selection advances cursor with wraparound", () => {
  const repositories = [
    { targetRepo: "openclaw/a", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/b", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/c", defaultBranch: "main", visibility: "PUBLIC" },
  ];

  assert.deepEqual(selectRepositories(repositories, { limit: 2, cursor: 2 }), {
    repositories: [repositories[2], repositories[0]],
    cursor: 1,
    total: 3,
  });
});

test("target fanout advances across canonical cursor-store cycles", async () => {
  let stored = { next_cursor: 0, revision: 0, updated_at: null as string | null };
  const requests: Array<{ method: string; body: string; signature: string }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const method = String(init?.method || "GET");
    const body = String(init?.body || "");
    const signature = new Headers(init?.headers).get("x-clawsweeper-exact-review-signature")!;
    requests.push({ method, body, signature });
    if (method === "PUT") {
      const update = JSON.parse(body) as { next_cursor: number; expected_revision: number };
      assert.equal(update.expected_revision, stored.revision);
      stored = {
        next_cursor: update.next_cursor,
        revision: stored.revision + 1,
        updated_at: "2026-07-30T12:00:00.000Z",
      };
    }
    return Response.json({ ok: true, mode: "hot-intake", ...stored });
  };
  const store = {
    baseUrl: "https://queue.example",
    webhookSecret: "cursor-secret",
    mode: "hot-intake" as const,
    fetchImpl,
  };
  const repositories = [
    { targetRepo: "openclaw/a", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/b", defaultBranch: "main", visibility: "PUBLIC" },
    { targetRepo: "openclaw/c", defaultBranch: "main", visibility: "PUBLIC" },
  ];

  const firstCursor = await fetchFanoutCursor(store);
  const first = selectRepositories(repositories, { limit: 2, cursor: firstCursor.nextCursor });
  assert.deepEqual(first.repositories, [repositories[0], repositories[1]]);
  assert.equal((await putFanoutCursor(store, first.cursor, firstCursor.revision)).revision, 1);

  const secondCursor = await fetchFanoutCursor(store);
  const second = selectRepositories(repositories, { limit: 2, cursor: secondCursor.nextCursor });
  assert.deepEqual(second.repositories, [repositories[2], repositories[0]]);
  assert.equal((await putFanoutCursor(store, second.cursor, secondCursor.revision)).revision, 2);
  assert.deepEqual(stored, {
    next_cursor: 1,
    revision: 2,
    updated_at: "2026-07-30T12:00:00.000Z",
  });
  for (const request of requests) {
    assert.equal(
      request.signature,
      `sha256=${createHmac("sha256", "cursor-secret").update(request.body).digest("hex")}`,
    );
  }
});

test("target fanout cursor-store outage fails open", async () => {
  const warnings: string[] = [];
  const originalError = console.error;
  console.error = (...values) => warnings.push(values.join(" "));
  try {
    const store = {
      baseUrl: "unavailable",
      webhookSecret: "cursor-secret",
      mode: "normal-review" as const,
    };
    assert.deepEqual(await loadFanoutCursor(store), {
      mode: "normal-review",
      nextCursor: 0,
      revision: 0,
      updatedAt: null,
      loaded: false,
    });
    assert.equal(await persistFanoutCursorFailOpen(store, 12, 0), false);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /continuing dispatch from cursor 0/);
    assert.match(warnings[1]!, /dispatched work remains valid/);
  } finally {
    console.error = originalError;
  }
});

test("normal target fanout dispatches even when canonical storage is unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawsweeper-fanout-"));
  const logPath = join(dir, "gh.log");
  const fetchLogPath = join(dir, "fetch.log");
  const ghPath = join(dir, "gh.js");
  const preloadPath = join(dir, "fetch-preload.cjs");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, ghToken: process.env.GH_TOKEN || ""}) + "\\n");
if (args[0] === "api" && args.includes("/installation/repositories?per_page=100")) {
  const repository = process.env.GH_TOKEN === "inventory-openclaw"
    ? {full_name:"openclaw/clawhub",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"}
    : {full_name:"steipete/camsnap",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"master"};
  process.stdout.write(JSON.stringify(repository));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(JSON.stringify({data:{
    r0:{issues:{totalCount:1},pullRequests:{totalCount:0}},
    r1:{issues:{totalCount:1},pullRequests:{totalCount:0}}
  }}));
  process.exit(0);
}
if ((args[0] === "workflow" && args[1] === "run") || (args[0] === "api" && args[1].endsWith("/dispatches"))) process.exit(0);
process.exit(2);
`,
  );
  chmodSync(ghPath, 0o755);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  fs.appendFileSync(${JSON.stringify(fetchLogPath)}, JSON.stringify({url:String(input), authorization:new Headers(init && init.headers).get("authorization") || ""}) + "\\n");
  if (url.hostname === "api.github.com" && url.pathname.startsWith("/repos/")) {
    const target = url.pathname.split("/").slice(2).join("/");
    return Response.json({full_name:target,private:false,visibility:"public"});
  }
  throw new Error("unexpected fetch " + String(input));
};
`,
  );

  const output = execFileSync(
    process.execPath,
    [
      "--require",
      preloadPath,
      "dist/repair/target-fanout.js",
      "--mode",
      "normal-review",
      "--limit",
      "2",
      "--cursor-store-url",
      "unavailable",
      "--publish-url",
      "unavailable",
      "--repo",
      "openclaw/clawsweeper",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        ...mockGhBinEnv(ghPath),
        GH_TOKEN: "workflow-token",
        CLAWSWEEPER_DISPATCH_TOKEN: "dispatch-token",
        CLAWSWEEPER_WEBHOOK_SECRET: "cursor-secret",
        CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "inventory-openclaw",
        CLAWSWEEPER_INVENTORY_TOKEN_STEIPETE: "inventory-steipete",
        CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
      },
    },
  );

  const summary = JSON.parse(output) as {
    dispatched: string[];
    next_cursor: number;
    cursor_persisted: boolean;
    review_candidate_capacity: number;
    candidate_batches: Record<string, number>;
  };
  assert.deepEqual(summary.dispatched, ["steipete/camsnap", "openclaw/clawhub"]);
  assert.equal(summary.next_cursor, 0);
  assert.equal(summary.cursor_persisted, false);
  assert.equal(summary.review_candidate_capacity, 100);
  assert.deepEqual(summary.candidate_batches, {
    "steipete/camsnap": 1,
    "openclaw/clawhub": 1,
  });

  const calls = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; ghToken: string });
  assert.deepEqual(
    calls
      .filter(
        (call) =>
          call.args[0] === "api" && call.args.includes("/installation/repositories?per_page=100"),
      )
      .map((call) => call.ghToken),
    ["inventory-openclaw", "inventory-steipete"],
  );
  assert.deepEqual(
    calls
      .filter((call) => call.args[0] === "api" && call.args[1]?.endsWith("/dispatches"))
      .map((call) => call.ghToken),
    ["dispatch-token", "dispatch-token"],
  );
  assert.deepEqual(
    calls
      .filter((call) => call.args[0] === "api" && call.args[1]?.endsWith("/dispatches"))
      .map((call) => call.args.join(" ")),
    [
      "api repos/openclaw/clawsweeper/dispatches -f event_type=clawsweeper_target_sweep -f client_payload[target_repo]=steipete/camsnap -f client_payload[target_branch]=master -f client_payload[hot_intake]=false -f client_payload[batch_size]=1 -f client_payload[shard_count]=1",
      "api repos/openclaw/clawsweeper/dispatches -f event_type=clawsweeper_target_sweep -f client_payload[target_repo]=openclaw/clawhub -f client_payload[target_branch]=main -f client_payload[hot_intake]=false -f client_payload[batch_size]=1 -f client_payload[shard_count]=1",
    ],
  );
  assert.deepEqual(
    readFileSync(fetchLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { url: string; authorization: string }),
    [
      {
        url: "https://api.github.com/repos/steipete/camsnap",
        authorization: "Bearer central-metadata",
      },
      {
        url: "https://api.github.com/repos/openclaw/clawhub",
        authorization: "Bearer central-metadata",
      },
    ],
  );
});

test("target fanout dry-run does not persist its selected cursor", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawsweeper-fanout-"));
  const logPath = join(dir, "gh.log");
  const fetchLogPath = join(dir, "fetch.log");
  const ghPath = join(dir, "gh.js");
  const preloadPath = join(dir, "fetch-preload.cjs");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args.includes("/installation/repositories?per_page=100")) {
  process.stdout.write([
    {full_name:"openclaw/clawhub",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"},
    {full_name:"openclaw/fs-safe",archived:false,disabled:false,fork:false,has_issues:true,visibility:"public",default_branch:"main"}
  ].map((repository) => JSON.stringify(repository)).join("\\n"));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(JSON.stringify({data:{
    r0:{issues:{totalCount:1},pullRequests:{totalCount:0}},
    r1:{issues:{totalCount:0},pullRequests:{totalCount:0}}
  }}));
  process.exit(0);
}
if ((args[0] === "workflow" && args[1] === "run") || (args[0] === "api" && args[1].endsWith("/dispatches"))) process.exit(0);
process.exit(2);
`,
  );
  chmodSync(ghPath, 0o755);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  fs.appendFileSync(${JSON.stringify(fetchLogPath)}, JSON.stringify({url:String(input), authorization:new Headers(init && init.headers).get("authorization") || ""}) + "\\n");
  if (url.hostname === "api.github.com" && url.pathname.startsWith("/repos/")) {
    const target = url.pathname.split("/").slice(2).join("/");
    return Response.json({full_name:target,private:false,visibility:"public"});
  }
  throw new Error("unexpected fetch " + String(input));
};
`,
  );

  const output = execFileSync(
    process.execPath,
    [
      "--require",
      preloadPath,
      "dist/repair/target-fanout.js",
      "--mode",
      "hot-intake",
      "--limit",
      "1",
      "--cursor-store-url",
      "unavailable",
      "--dry-run",
      "--owners",
      "openclaw",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        ...mockGhBinEnv(ghPath),
        CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "inventory-openclaw",
        CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN: "central-metadata",
      },
    },
  );

  const summary = JSON.parse(output.slice(output.indexOf("{\n"))) as {
    dispatched: string[];
    cursor_persisted: boolean;
  };
  assert.deepEqual(summary.dispatched, ["openclaw/clawhub"]);
  assert.equal(summary.cursor_persisted, false);
  const calls = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(calls.filter((call) => call[0] === "api" && call[1] === "graphql").length, 1);
  assert.equal(calls.filter((call) => call[1]?.endsWith("/dispatches")).length, 0);
  assert.match(readFileSync(fetchLogPath, "utf8"), /Bearer central-metadata/);
});

function repo(nameWithOwner: string, overrides: Partial<ListedRepository> = {}): ListedRepository {
  return {
    nameWithOwner,
    isArchived: false,
    isDisabled: false,
    isFork: false,
    hasIssuesEnabled: true,
    visibility: "PUBLIC",
    defaultBranch: "main",
    ...overrides,
  };
}

function planningRepository(targetRepo: string, untrackedOpen: number) {
  return {
    targetRepo,
    defaultBranch: "main",
    visibility: "PUBLIC",
    openItems: untrackedOpen,
    trackedRecords: 0,
    untrackedOpen,
  };
}

test("audit timeout persists nine targets and resumes after three real children drain", async () => {
  const root = mkdtempSync(join(tmpdir(), "audit-wave-resume-"));
  const statePath = join(root, "cursor-batch.json");
  const children = new Map<string, ReturnType<typeof spawn>>();
  const active = new Set<string>();
  const dispatched: string[] = [];
  let peak = 0;
  let resuming = false;
  let resumedPolls = 0;
  let clock = 0;
  const persist = async (state: AuditWaveState | null) => {
    writeFileSync(statePath, JSON.stringify(state));
  };
  const options = {
    dispatchRepo: "synthetic/audits",
    commandForTarget: (target: (typeof auditTargets)[number]) => [target.targetRepo],
    persist,
    wait: async () => {
      clock += 10;
      await delay(20);
    },
    run: (args: readonly string[]) => {
      if (args[0] !== "run") {
        assert.equal(active.size < 3, true);
        if (resuming)
          assert.ok(resumedPolls >= 3, "saved children must be polled before any new dispatch");
        const id = String(dispatched.length + 1);
        dispatched.push(args[0]);
        active.add(id);
        peak = Math.max(peak, active.size);
        const receipt = join(root, `${id}.json`);
        children.set(
          id,
          spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
          import { existsSync, writeFileSync } from "node:fs";
          const timer = setInterval(() => {
            if (!existsSync(process.argv[1])) return;
            clearInterval(timer);
            writeFileSync(process.argv[2], JSON.stringify({databaseId: Number(process.argv[3]), status: "completed", conclusion: "success"}));
          }, 20);
        `,
              join(root, "release"),
              receipt,
              id,
            ],
            { stdio: "ignore" },
          ),
        );
        return JSON.stringify({ workflow_run_id: Number(id) });
      }
      if (resuming) resumedPolls++;
      const id = args[2];
      const child = children.get(id);
      assert.ok(child, `unknown audit run ${id}`);
      if (child.exitCode === null && child.signalCode === null)
        return JSON.stringify({ databaseId: Number(id), status: "in_progress" });
      assert.equal(
        child.exitCode,
        0,
        `audit run ${id} exited with ${child.signalCode ?? child.exitCode}`,
      );
      active.delete(id);
      return readFileSync(join(root, `${id}.json`), "utf8");
    },
  };
  try {
    await assert.rejects(
      dispatchAuditWaves(auditTargets, {
        ...options,
        now: () => clock,
        waveTimeoutMs: 15,
      }),
      /timed out/,
    );
    const saved: AuditWaveState = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(saved.remainingTargets, auditTargets.slice(3));
    assert.deepEqual(saved.outstandingRunIds, ["1", "2", "3"]);
    assert.equal(saved.dispatchingTarget, null);
    assert.equal(active.size, 3);
    resuming = true;
    await dispatchAuditWaves(saved.remainingTargets, {
      ...options,
      state: saved,
      wait: async () => {
        // Leave earlier children running through one complete resumed poll.
        if (resumedPolls >= 3) writeFileSync(join(root, "release"), "go");
        await delay(20);
      },
      waveTimeoutMs: 10_000,
    });
    assert.deepEqual(
      dispatched,
      auditTargets.map((target) => target.targetRepo),
    );
    assert.equal(peak, 3);
    assert.equal(active.size, 0);
    assert.ok(
      [...children.values()].every((child) => child.exitCode === 0),
      "audit children are still running after their receipts were consumed",
    );
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")), null);
  } finally {
    try {
      // An assertion can fail while a fixture is still waiting for release.
      // Let it finish writing its receipt and exit before removing its workspace.
      writeFileSync(join(root, "release"), "go");
      await Promise.all(
        [...children.values()].map((child) =>
          child.exitCode === null && child.signalCode === null ? once(child, "close") : undefined,
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("audit lookup errors retry with bounded backoff and retain progress when exhausted", async () => {
  for (const failures of [2, 3]) {
    let saved: AuditWaveState | null = null;
    let lookups = 0;
    const backoffs: number[] = [];
    const work = dispatchAuditWaves(auditTargets, {
      dispatchRepo: "synthetic/audits",
      commandForTarget: (target) => [target.targetRepo],
      persist: async (state) => {
        saved = structuredClone(state);
      },
      wait: async () => {},
      retryWait: async (ms) => {
        backoffs.push(ms);
      },
      run: (args) => {
        if (args[0] !== "run")
          return JSON.stringify({ workflow_run_id: Number(args[0].split("-").at(-1)) });
        if (++lookups <= failures) throw new Error("temporary history error");
        return JSON.stringify({
          databaseId: Number(args[2]),
          status: "completed",
          conclusion: "success",
        });
      },
    });
    if (failures === 3) {
      await assert.rejects(work, /temporary history error/);
      assert.deepEqual(saved!.remainingTargets, auditTargets.slice(3));
      assert.deepEqual(saved!.outstandingRunIds, ["1", "2", "3"]);
    } else {
      await work;
      assert.equal(saved, null);
    }
    assert.deepEqual(backoffs, [1_000, 2_000]);
  }
});

test("audit dispatch uncertainty and unavailable persistence cannot admit fresh work", async () => {
  let saved: AuditWaveState | null = null;
  let calls = 0;
  const options = {
    dispatchRepo: "synthetic/audits",
    commandForTarget: () => ["dispatch"],
    persist: async (state: AuditWaveState | null) => {
      saved = structuredClone(state);
    },
    run: () => {
      calls++;
      return "{}";
    },
  };
  await assert.rejects(dispatchAuditWaves(auditTargets, options), /missing run id/);
  assert.equal(saved!.dispatchingTarget, auditTargets[0].targetRepo);
  await assert.rejects(
    dispatchAuditWaves(auditTargets, { ...options, state: saved! }),
    /receipt unresolved/,
  );
  await assert.rejects(
    dispatchAuditWaves(auditTargets, {
      ...options,
      persist: async () => {
        throw new Error("state unavailable");
      },
    }),
    /state unavailable/,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    loadFanoutCursor({
      baseUrl: "https://synthetic.invalid",
      webhookSecret: "fixture",
      mode: "audit",
      attempts: 1,
      fetchImpl: async () => {
        throw new Error("state unavailable");
      },
    }),
    /state unavailable/,
  );
});

function auditRun(id: number, title: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    display_title: title,
    status: "completed",
    actor: { login: "github-actions[bot]" },
    ...overrides,
  };
}

function lostReceiptHarness(
  listing: { total_count: number; workflow_runs: Record<string, unknown>[] },
  target = auditTargets[0].targetRepo,
) {
  const dispatched: string[] = [];
  const lookups: string[][] = [];
  const drained: string[] = [];
  const saves: (AuditWaveState | null)[] = [];
  const work = (receiptRecordedAt: string | null = "2026-12-01T06:40:00.500Z") =>
    dispatchAuditWaves(auditTargets, {
      dispatchRepo: "synthetic/audits",
      workflow: "audit.yml",
      receiptRecordedAt,
      state: {
        remainingTargets: [...auditTargets],
        outstandingRunIds: [],
        dispatchingTarget: target,
      },
      commandForTarget: (entry) => ["dispatch", entry.targetRepo],
      persist: async (state) => {
        saves.push(structuredClone(state));
      },
      wait: async () => {},
      run: (args) => {
        if (args[0] === "dispatch") {
          dispatched.push(args[1]!);
          return JSON.stringify({ workflow_run_id: 100 + dispatched.length });
        }
        if (args[0] === "api") {
          lookups.push([...args]);
          return JSON.stringify(listing);
        }
        drained.push(args[2]!);
        return JSON.stringify({
          databaseId: Number(args[2]),
          status: "completed",
          conclusion: "success",
        });
      },
    });
  return { work, dispatched, lookups, drained, saves };
}

test("a lost audit receipt redispatches its target when GitHub created no run", async () => {
  const harness = lostReceiptHarness({
    total_count: 3,
    workflow_runs: [
      auditRun(7, "Audit synthetic/unrelated"),
      auditRun(8, `Audit ${auditTargets[0].targetRepo}`, { actor: { login: "operator" } }),
      auditRun(9, "Audit ClawSweeper state"),
    ],
  });
  await harness.work();
  assert.deepEqual(
    harness.dispatched,
    auditTargets.map((target) => target.targetRepo),
  );
  for (const id of ["7", "8", "9"]) assert.equal(harness.drained.includes(id), false);
  assert.deepEqual(harness.lookups, [
    [
      "api",
      "repos/synthetic/audits/actions/workflows/audit.yml/runs",
      "--method",
      "GET",
      "-f",
      "event=workflow_dispatch",
      "-f",
      "created=>=2026-12-01T06:39:00Z",
      "-F",
      "per_page=100",
    ],
  ]);
  assert.equal(harness.saves.at(-1), null);
});

test("a lost audit receipt adopts the created run and drains it before new dispatches", async () => {
  const target = auditTargets[0].targetRepo;
  const harness = lostReceiptHarness({
    total_count: 2,
    workflow_runs: [
      auditRun(7, "Audit synthetic/unrelated"),
      auditRun(42, `Audit ${target}`, { status: "in_progress" }),
    ],
  });
  await harness.work();
  assert.deepEqual(harness.saves[0], {
    remainingTargets: auditTargets.slice(1),
    outstandingRunIds: ["42"],
    dispatchingTarget: null,
  });
  assert.equal(harness.drained[0], "42");
  assert.deepEqual(
    harness.dispatched,
    auditTargets.slice(1).map((entry) => entry.targetRepo),
  );
});

test("a lost audit receipt stays unresolved when the listing cannot settle it", async () => {
  const truncated = lostReceiptHarness({ total_count: 101, workflow_runs: [] });
  await assert.rejects(truncated.work(), /receipt unresolved/);
  const undated = lostReceiptHarness({ total_count: 0, workflow_runs: [] });
  await assert.rejects(undated.work(null), /receipt unresolved/);
  const untitled = lostReceiptHarness({
    total_count: 1,
    workflow_runs: [auditRun(9, "Audit ClawSweeper state", { status: "in_progress" })],
  });
  await assert.rejects(untitled.work(), /receipt unresolved/);
  for (const harness of [truncated, undated, untitled]) {
    assert.deepEqual(harness.dispatched, []);
    assert.deepEqual(harness.saves, []);
  }
});

test("audit fanout requires batch-aware storage before advancing the cursor", async () => {
  await assert.rejects(
    loadFanoutCursor({
      baseUrl: "https://synthetic.invalid",
      webhookSecret: "fixture",
      mode: "audit",
      attempts: 1,
      fetchImpl: async () =>
        Response.json({
          ok: true,
          mode: "audit",
          next_cursor: 0,
          revision: 0,
          updated_at: null,
        }),
    }),
    /does not support resumable batches/,
  );
});

test("scheduled inventory forwards default and configured GitHub CLI budgets", async (t) => {
  const original = process.env;
  const timeouts: unknown[] = [];
  t.mock.method(childProcess, "spawnSync", (_file, _args, options) => {
    timeouts.push(options.timeout);
    return {
      status: 0,
      signal: null,
      stderr: "",
      stdout: JSON.stringify({
        full_name: "openclaw/clawhub",
        has_issues: true,
        visibility: "public",
        default_branch: "main",
      }),
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    process.env = original;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  process.env = {
    ...original,
    GH_BIN: process.execPath,
    GH_BIN_ARGS: "[]",
    CLAWSWEEPER_INVENTORY_TOKEN_OPENCLAW: "synthetic-inventory-token",
  };
  delete process.env.CLAWSWEEPER_NETWORK_COMMAND_TIMEOUT_MS;
  delete process.env.CLAWSWEEPER_GH_COMMAND_TIMEOUT_MS;
  for (const budget of [undefined, "90000"]) {
    if (budget) process.env.CLAWSWEEPER_GH_COMMAND_TIMEOUT_MS = budget;
    assert.deepEqual(await loadEligibleRepositories(config, ["openclaw"]), [
      { targetRepo: "openclaw/clawhub", defaultBranch: "main", visibility: "PUBLIC" },
    ]);
  }
  assert.deepEqual(timeouts, [120_000, 90_000]);
});
