import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReviewRecord } from "./helpers.ts";

import { shouldPlanItem } from "../dist/clawsweeper-item-policy.js";
import { createReviewPlanning } from "../dist/clawsweeper-review-planning.js";

const repo = "openclaw/openclaw";

function listItem(number: number, locked: boolean, pullRequest = false) {
  return {
    number,
    title: `Item ${number}`,
    html_url: `https://github.com/${repo}/issues/${number}`,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-09-09T02:17:31Z",
    author_association: "NONE",
    user: { login: "reporter" },
    labels: [],
    pull_request: pullRequest ? { url: "pull" } : null,
    locked,
  };
}

function planning(listings: string[][], extra: ReturnType<typeof listItem>[] = []) {
  const page = [
    ...extra,
    listItem(56312, true),
    listItem(56313, false),
    listItem(119055, true, true),
    { ...listItem(56314, false), author_association: "MEMBER" },
    { ...listItem(56315, false, true), labels: [" Maintainer "] },
    {
      ...listItem(56316, false, true),
      author_association: "OWNER",
      labels: ["clawsweeper:automerge"],
    },
  ];
  return createReviewPlanning({
    maxPlanShardCount: 8,
    targetRepo: () => repo,
    ghJson: () => {
      throw new Error("planning must not read single items");
    },
    ghJsonLinesPage: (path: string, jq: string) => {
      listings.push([path, jq]);
      return { items: structuredClone(page), nextPath: null };
    },
    fetchReviewedPrActivityCursor: () => null,
    ghPaged: () => [],
    githubCount: () => null,
    itemSourceRevisionSha256: () => "",
    normalizeAuthorAssociation: (value: unknown) => String(value ?? "NONE"),
    shouldPlanItem,
    failedReviewRetryStatePath: () => "",
    readFailedReviewRetryState: () => null,
    failedReviewRetryMarkdownWithState: (markdown: string) => markdown,
    repoRelativePath: (path: string) => path,
    dashboardClosedAt: () => undefined,
  } as never);
}

test("scheduled planning excludes locked and maintainer items regardless of automation labels", () => {
  for (const hotIntake of [false, true]) {
    const listings: string[][] = [];
    const plan = planning(listings).planCandidates({
      batchSize: 50,
      maxPages: 2,
      shardCount: 1,
      itemsDir: "/nonexistent",
      reviewPolicy: "policy",
      hotIntake,
      minimumActiveShards: 38,
    });
    assert.deepEqual(
      plan.candidates
        .map((item: { number: number }) => item.number)
        .sort((a: number, b: number) => a - b),
      [56313],
      `${hotIntake ? "hot" : "normal"} planning skips locked items`,
    );
    assert.equal(plan.dueBacklog, 1);
    assert.ok(listings.length > 0);
    // The skip depends on the open-item projection carrying the lock bit.
    for (const args of listings) assert.match(String(args.at(-1)), /,locked\}$/);
  }

  const selected = planning([]).selectCandidates({
    batchSize: 50,
    maxPages: 2,
    shardIndex: 0,
    shardCount: 1,
    itemsDir: "/nonexistent",
    reviewPolicy: "policy",
  });
  assert.deepEqual(
    selected.candidates
      .map((item: { number: number }) => item.number)
      .sort((a: number, b: number) => a - b),
    [56313],
  );
});

test("only reviewed legacy maintainer issues enter ordinary scheduled selection", (t) => {
  const itemsDir = mkdtempSync(join(tmpdir(), "legacy-reviewed-issues-"));
  t.after(() => rmSync(itemsDir, { recursive: true, force: true }));
  const extra = [
    { ...listItem(56317, false), labels: ["maintainer"] },
    { ...listItem(56318, false), labels: ["maintainer", "no-stale"] },
    { ...listItem(56319, false), author_association: "MEMBER" },
    { ...listItem(56320, false), labels: ["maintainer"], assignees: [{ login: "owner" }] },
    { ...listItem(56321, false), author_association: "MEMBER", created_at: "" },
    { ...listItem(56322, false), assignees: [{ login: "owner" }] }, // ordinary assigned
    listItem(56323, false), // ordinary unassigned
    { ...listItem(56324, false), labels: ["maintainer"], assignees: [{ login: "owner" }] }, // first review
    { ...listItem(56325, false, true), labels: ["maintainer"], assignees: [{ login: "owner" }] },
    {
      ...listItem(56326, false),
      labels: ["maintainer", "impact:security"],
      assignees: [{ login: "owner" }],
    },
  ];
  for (const number of [
    56312, 56314, 56315, 56317, 56318, 56319, 56320, 56321, 56322, 56323, 56325, 56326,
  ]) {
    const kind = [56315, 56325].includes(number) ? "pull_request" : "issue";
    writeFileSync(
      join(itemsDir, number + ".md"),
      withReviewRecord(
        [
          "---",
          "repository: " + repo,
          "number: " + number,
          "type: " + kind,
          "reviewed_at: 2026-08-01T00:00:00Z",
          "local_checkout_access: verified",
          "local_checkout_access_source: runner_preflight_v1",
          "review_status: " + (number === 56319 ? "failed" : "complete"),
          "---",
          "",
        ].join("\n"),
      ),
    );
  }
  const planner = planning([], extra);
  const options = {
    itemsDir,
    batchSize: 50,
    shardCount: 1,
    shardIndex: 0,
    maxPages: 2,
    reviewPolicy: "policy",
  };
  for (const hotIntake of [false, true]) {
    for (const result of [
      planner.planCandidates({ ...options, hotIntake }),
      planner.selectCandidates({ ...options, hotIntake }),
    ]) {
      assert.deepEqual(
        result.candidates.map((i) => i.number).sort(),
        [56313, 56314, 56317, 56320, 56322, 56323],
      );
    }
  }
  assert.equal(planner.planCandidates({ ...options, batchSize: 1 }).candidates.length, 1);
});
