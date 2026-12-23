import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createApplyLeaseGuards } from "../dist/clawsweeper-apply-lease-guards.js";
import { shouldSyncReviewComment } from "../dist/clawsweeper-record-metadata.js";
import * as publication from "../dist/clawsweeper-review-comment-publication.js";
import * as state from "../dist/clawsweeper-review-comment-state.js";
import { closeAppliedCommentMarker } from "../dist/clawsweeper-review-comment-identity.js";
import {
  freshDedicatedReviewStartLeases,
  postReviewStartStatusComment,
  deleteOwnedDedicatedReviewStartLease,
  ReviewLeaseSupersededError,
} from "../dist/clawsweeper-review-comment-leases.js";
import {
  isBackgroundReviewDecision,
  backgroundReviewFromEnv,
} from "../dist/clawsweeper-review-lease.js";
import { clearInPlaceReviewStartStatus } from "../dist/review-comment-markers.js";
import {
  reviewAutomationMarkersFromReport,
  reviewVersionMarkerFromReport,
} from "../dist/clawsweeper-review-comment-automation.js";
import {
  freshExactHeadReviewStartLease,
  isTrustedReviewStartStatusComment,
  parseTrustedAutomation,
} from "../dist/repair/comment-router/admission.js";
import { manualPublicationOwnerFromEnv } from "../dist/manual-publication-authority.js";
import {
  reviewReportFrontMatter,
  withMockGh,
  withReviewRecord,
  item,
  mockCommandBinEnv,
} from "./helpers.ts";
import { ReviewRecordFormatError } from "../dist/review-record.js";
import { repositoryProfileFor, withTargetProfile } from "../dist/repository-profiles.js";
import { withGitHubRun, withGitHubRuntimeBudget } from "../dist/clawsweeper-github-runtime.js";

const itemNumber = 120232;
const headSha = "522ac4a03828a827c5c266194459d995b9982ff9";
const reviewMarker = `<!-- clawsweeper-review item=${itemNumber} -->`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const markedReviewBody = (body: string) => `${body.trimEnd()}\n\n${reviewMarker}`;

function durableReviewComment(options: {
  id: number;
  reviewedAt: string;
  updatedAt: string;
  leaseCommentId?: number;
  state?: "ready" | "blocked" | "needs-changes";
  author?: string;
}): Record<string, unknown> {
  return {
    id: options.id,
    created_at: options.updatedAt,
    updated_at: options.updatedAt,
    user: { login: options.author ?? "clawsweeper[bot]" },
    body: [
      "Codex review: durable state fixture.",
      `<!-- clawsweeper-verdict:needs-human item=${itemNumber} sha=${headSha} confidence=high updated_at=${options.updatedAt} reviewed_at=${options.reviewedAt} -->`,
      `<!-- clawsweeper-review-state:${options.state ?? "ready"} item=${itemNumber} sha=${headSha} v=1 -->`,
      `<!-- clawsweeper-review-version item=${itemNumber} reviewed_at=${options.reviewedAt} sha=${headSha} source_revision=${"a".repeat(64)} lease_owner=fixture lease_comment_id=${options.leaseCommentId ?? options.id} v=1 -->`,
      reviewMarker,
    ].join("\n\n"),
  };
}

interface GitHubFixtureState {
  comments: Record<string, unknown>[];
  calls: string[][];
  reads: number;
  payloads: string[];
  response?: Record<string, unknown> | "empty" | "lost";
  preserveComments?: boolean;
  updatedAt?: string;
  nextId?: number;
  sanitize?: boolean;
  queueHttpStatus?: number;
}

function withPublicationFixture(
  comments: Record<string, unknown>[],
  run: (fixture: {
    read: () => GitHubFixtureState;
    update: (changes: Partial<GitHubFixtureState>) => void;
  }) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-publication-"));
  const path = join(root, "github.json");
  writeFileSync(path, JSON.stringify({ comments, calls: [], reads: 0, payloads: [] }));
  const read = (): GitHubFixtureState => JSON.parse(readFileSync(path, "utf8"));
  const update = (changes: Partial<GitHubFixtureState>) =>
    writeFileSync(path, JSON.stringify({ ...read(), ...changes }));
  const script = `
const { readFileSync, writeFileSync } = require("node:fs");
const file = ${JSON.stringify(path)};
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const rawRead = args.includes("--url");
if (rawRead) {
  state.reads++;
  const url = new URL(args[args.indexOf("--url") + 1]);
  const parts = url.pathname.split("/");
  const id = parts.at(-2) === "comments" ? parts.at(-1) : undefined;
  console.log("HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" + JSON.stringify(id ? state.comments.find(comment => comment.id === Number(id)) ?? null : state.comments));
  writeFileSync(file, JSON.stringify(state));
  process.exit(0);
}
const slash = String.fromCharCode(92);
const output = value => console.log(JSON.stringify(value, (_key, value) =>
  state.sanitize && typeof value === "string" ? value.replaceAll(slash + "u001b", slash + "^[").replaceAll(String.fromCharCode(27), "^[") : value));
if (args.includes("--method") && args[args.indexOf("--method") + 1] === "DELETE") {
  state.calls.push(args);
  state.comments = state.comments.filter(comment => comment.id !== Number(args[1].split("/").at(-1)));
} else if (args.includes("--input")) {
  state.calls.push(args);
  state.payloads.push(args[args.indexOf("--input") + 1]);
  const body = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8")).body;
  const patch = args[args.indexOf("--method") + 1] === "PATCH";
  const id = patch ? Number(args[1].split("/").at(-1)) : (state.nextId ?? 100);
  const previous = state.comments.find(comment => comment.id === id);
  const comment = { ...previous, id, user: { login: "clawsweeper[bot]" }, body, updated_at: state.updatedAt ?? "2026-08-08T00:01:00Z" };
  if (!state.preserveComments) state.comments = [...state.comments.filter(entry => entry.id !== id), comment];
  if (state.response === "lost") process.exitCode = 1;
  else if (state.response !== "empty") output(state.response ?? comment);
} else {
  if (args[0] !== "api" || !args[1].includes("/comments")) throw new Error("unexpected gh args: " + JSON.stringify(args));
  state.reads++;
  output([state.comments]);
}
writeFileSync(file, JSON.stringify(state));
`;
  try {
    const previous = {
      CURL_BIN: process.env.CURL_BIN,
      CURL_BIN_ARGS: process.env.CURL_BIN_ARGS,
      GH_TOKEN: process.env.GH_TOKEN,
      PATH: process.env.PATH,
    };
    const curlPath = join(root, "curl.js");
    writeFileSync(curlPath, script);
    writeFileSync(
      join(root, "curl"),
      `#!${process.execPath}\nprocess.stdout.write(String(JSON.parse(require("node:fs").readFileSync(${JSON.stringify(path)}, "utf8")).queueHttpStatus ?? 200));\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${root}:${process.env.PATH}`;
    Object.assign(process.env, mockCommandBinEnv("curl", curlPath));
    process.env.GH_TOKEN ??= "fixture-only";
    try {
      withTargetProfile(repositoryProfileFor("openclaw/openclaw"), () =>
        withGitHubRun(() => withMockGh(root, script, () => run({ read, update }))),
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    for (const payload of read().payloads) {
      rmSync(payload, { force: true });
      rmSync(payload.replace(/\.json$/, ".md"), { force: true });
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const previousReview = () =>
  durableReviewComment({
    id: 20,
    reviewedAt: "2026-08-07T16:00:00Z",
    updatedAt: "2026-08-07T16:01:00Z",
  });

const queueAuthority = {
  queueUrl: "https://queue.example.invalid",
  itemKey: `openclaw/openclaw#${itemNumber}`,
  leaseId: "fixture-lease",
  leaseRevision: 1,
  claimGeneration: 1,
  runId: "12345",
  runAttempt: 1,
  sourceHeadSha: headSha,
};
const startOptions = () => ({
  item: { ...item({ number: itemNumber }), kind: "pull_request" as const },
  headSha,
  reviewTimeoutMs: 60_000,
  position: 1,
  total: 1,
  shardIndex: 0,
  shardCount: 1,
});

test("background re-review starts and releases its lease by editing the durable review", () => {
  const previous = previousReview();
  withPublicationFixture([previous], (fixture) => {
    const result = postReviewStartStatusComment(
      { ...startOptions(), queueAuthority, backgroundReview: true },
      () => headSha,
    );
    assert.equal(result.status, "posted");
    if (result.status !== "posted") return;
    assert.equal(result.lease.commentId, previous.id);
    assert.equal(fixture.read().comments.length, 1);
    const leased = fixture.read().comments[0]!;
    assert.equal(clearInPlaceReviewStartStatus(String(leased.body), itemNumber), previous.body);
    assert.equal(
      state.durableReviewVersion(leased, itemNumber)?.reviewedAt,
      "2026-08-07T16:00:00Z",
    );
    const parsed = freshExactHeadReviewStartLease({
      comments: [leased],
      itemNumber,
      headSha,
      trustedAuthors: new Set(["clawsweeper[bot]"]),
    });
    assert.equal(parsed?.owner, result.lease.owner);
    assert.equal(parsed?.commentId, previous.id);
    assert.equal(
      isTrustedReviewStartStatusComment({
        comment: leased,
        trustedAuthors: new Set(["clawsweeper[bot]"]),
      }),
      true,
    );
    assert.equal(
      parseTrustedAutomation(leased, { trustedAuthors: new Set(["clawsweeper[bot]"]) }),
      null,
    );
    assert.equal(
      deleteOwnedDedicatedReviewStartLease(itemNumber, { ...result.lease, owner: "wrong-owner" }),
      false,
    );
    assert.equal(deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease), true);
    assert.equal(fixture.read().comments[0]!.body, previous.body);
    assert.deepEqual(
      fixture.read().calls.map((call) => call[call.indexOf("--method") + 1]),
      ["PATCH", "PATCH"],
    );
  });
});

test("quiet acquisition and owned cleanup preserve literal escapes and controls losslessly", () => {
  const previous = previousReview();
  previous.body = String(previous.body).replace(
    "Codex review:",
    "Codex review: literal \\u001b and control \u001b; café 🦞",
  );
  withPublicationFixture([previous], (fixture) => {
    fixture.update({ sanitize: true });
    assert.notEqual(state.issueReviewComment(itemNumber)?.body, previous.body);
    const result = postReviewStartStatusComment(
      { ...startOptions(), queueAuthority, backgroundReview: true },
      () => headSha,
    );
    assert.equal(result.status, "posted");
    if (result.status !== "posted") return;
    assert.equal(
      clearInPlaceReviewStartStatus(String(fixture.read().comments[0]!.body)),
      previous.body,
    );
    assert.equal(
      deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease, { throwOnError: true }),
      true,
    );
    assert.equal(fixture.read().comments[0]!.body, previous.body);
  });
});

function applyGuardsForFixture(lease: { owner: string; commentId: number; headSha: string }) {
  let active: { itemNumber: number; lease: typeof lease } | null = null;
  return createApplyLeaseGuards({
    canonicalBoundStaleReviewReason: () => null,
    closeDelayMs: 0,
    currentReviewActivityBlock: () => null,
    dryRun: false,
    getActiveApplyMutationLease: () => active,
    setActiveApplyMutationLease: (value) => {
      active = value;
    },
    ghJson: () => ({ state: "open", head: { sha: headSha } }),
    GitHubRuntimeBudgetError: class extends Error {},
    initialReviewHeadSha: headSha,
    issueReviewCommentState: state.issueReviewCommentState,
    item: startOptions().item,
    liveIssueSourceRevision: () => headSha,
    markdownBeforeApplyDecisionMutations: "",
    number: itemNumber,
    PATCHABLE_REVIEW_COMMENT_AUTHORS: new Set(["clawsweeper[bot]"]),
    postReviewStartStatusComment: () => {
      throw new Error("must adopt existing lease");
    },
    reportReviewRevision: headSha,
    requiresApplyMutationLease: true,
    shouldPreserveReviewStartLease: () => false,
    targetRepo: () => "openclaw/openclaw",
  } as Parameters<typeof createApplyLeaseGuards>[0]);
}

for (const oversized of [false, true]) {
  test(`adopted in-place apply lock survives ${oversized ? "bounded fallback" : "completed review"} publication and subsequent mutation guards`, () => {
    withPublicationFixture([previousReview()], (fixture) => {
      const result = postReviewStartStatusComment(
        { ...startOptions(), queueAuthority, backgroundReview: true },
        () => headSha,
      );
      assert.equal(result.status, "posted");
      if (result.status !== "posted") return;
      const guards = applyGuardsForFixture(result.lease);
      assert.equal(guards.acquireApplyMutationLease(guards.refreshReviewStartLeaseState()), null);
      const completed = String(
        durableReviewComment({
          id: 20,
          reviewedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }).body,
      );
      const publish = () =>
        publication.upsertReviewComment(
          itemNumber,
          oversized ? "x".repeat(70_000) + completed : completed,
          state.issueReviewComment(itemNumber),
          undefined,
          { preserveReviewStartLease: result.lease },
        );
      if (oversized) assert.throws(publish, publication.DurableReviewPublicationBlockedError);
      else publish();
      assert.equal(
        guards.currentApplyMutationLeaseBlockReason(),
        null,
        "post-publication label guard",
      );
      assert.equal(guards.currentApplyMutationLeaseBlockReason(), null, "close guard");
      assert.equal(
        state.commentBodyMatches(
          fixture.read().comments[0],
          oversized
            ? clearInPlaceReviewStartStatus(String(fixture.read().comments[0]!.body))
            : completed,
        ),
        true,
      );
      assert.equal(
        deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease, { throwOnError: true }),
        true,
      );
      assert.equal(
        String(fixture.read().comments[0]!.body).includes("clawsweeper-review-status:started"),
        false,
      );
      assert.equal(
        fixture.read().calls.some((call) => call.includes("POST") || call.includes("DELETE")),
        false,
      );
    });
  });
}

for (const separateFirst of [true, false]) {
  test(`separate lease 1000 fences in-place lease 42 (${separateFirst ? "separate listed first" : "in-place listed first"})`, () => {
    const previous = { ...previousReview(), id: 42 };
    withPublicationFixture([previous], (fixture) => {
      const result = postReviewStartStatusComment(
        { ...startOptions(), queueAuthority, backgroundReview: true },
        () => headSha,
      );
      assert.equal(result.status, "posted");
      if (result.status !== "posted") return;
      const guards = applyGuardsForFixture(result.lease);
      assert.equal(guards.acquireApplyMutationLease(guards.refreshReviewStartLeaseState()), null);
      const separate = {
        id: 1000,
        user: { login: "clawsweeper[bot]" },
        body: state.renderReviewStartStatusComment({
          number: itemNumber,
          kind: "pull_request",
          title: "contender",
          headSha,
          startedAt: new Date().toISOString(),
          leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          leaseOwner: "uncoordinated",
        }),
      };
      const combined = fixture.read().comments[0]!;
      const comments = separateFirst ? [separate, combined] : [combined, separate];
      fixture.update({ comments });
      assert.equal(
        freshDedicatedReviewStartLeases({ comments, itemNumber, headSha, nowMs: Date.now() })[0]!
          .commentId,
        1000,
      );
      assert.match(guards.currentApplyMutationLeaseBlockReason()!, /no longer the elected/);
      assert.equal(deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease), true);
      assert.equal(
        fixture.read().comments.find((comment) => comment.id === 1000)?.body,
        separate.body,
      );
      assert.equal(
        fixture.read().comments.find((comment) => comment.id === 42)?.body,
        previous.body,
      );
    });
  });
}

test("quiet reservation fits exactly at the UTF-8 limit and falls back one byte above it", () => {
  const previousRunId = process.env.GITHUB_RUN_ID;
  const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ID = "12345";
  process.env.GITHUB_RUN_ATTEMPT = "1";
  try {
    const options = {
      ...startOptions(),
      startedAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + 660_000).toISOString(),
      leaseOwner: "github-run-12345-1",
      number: itemNumber,
      kind: "pull_request" as const,
      title: "fixture",
    };
    const base = String(previousReview().body);
    const overhead = Buffer.byteLength(
      state.withQuietReviewStartStatusLease(base, options),
      "utf8",
    );
    for (const extra of [0, 1]) {
      const previous = {
        ...previousReview(),
        body:
          "é" +
          "x".repeat(publication.DURABLE_REVIEW_COMMENT_MAX_BYTES - overhead - 2 + extra) +
          base,
      };
      withPublicationFixture([previous], (fixture) => {
        const result = postReviewStartStatusComment(
          { ...startOptions(), queueAuthority, backgroundReview: true },
          () => headSha,
        );
        assert.equal(result.status, "posted");
        assert.equal(fixture.read().calls[0]!.includes(extra === 0 ? "PATCH" : "POST"), true);
        if (extra) assert.equal(fixture.read().comments[0]!.body, previous.body);
        else
          assert.equal(
            Buffer.byteLength(String(fixture.read().comments[0]!.body)),
            publication.DURABLE_REVIEW_COMMENT_MAX_BYTES,
          );
      });
    }
  } finally {
    if (previousRunId === undefined) delete process.env.GITHUB_RUN_ID;
    else process.env.GITHUB_RUN_ID = previousRunId;
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
});

test("completed background re-review replaces the in-place lease without another comment", () => {
  withPublicationFixture([previousReview()], (fixture) => {
    const result = postReviewStartStatusComment(
      { ...startOptions(), queueAuthority, backgroundReview: true },
      () => headSha,
    );
    assert.equal(result.status, "posted");
    if (result.status !== "posted") return;
    const completed = durableReviewComment({
      id: 20,
      reviewedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    publication.upsertReviewComment(
      itemNumber,
      String(completed.body),
      state.issueReviewComment(itemNumber),
    );
    assert.equal(deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease), false);
    assert.equal(fixture.read().comments.length, 1);
    assert.equal(fixture.read().comments[0]!.body, completed.body);
    assert.deepEqual(
      fixture.read().calls.map((call) => call[call.indexOf("--method") + 1]),
      ["PATCH", "PATCH"],
    );
  });
});

test("background issue re-review supports source revisions and legacy unversioned durable reviews", () => {
  const revision = "a".repeat(64);
  const previous = {
    id: 20,
    user: { login: "clawsweeper[bot]" },
    body: `Codex review: keeping this issue open.\n\n${reviewMarker}`,
  };
  withPublicationFixture([previous], (fixture) => {
    const result = postReviewStartStatusComment(
      {
        ...startOptions(),
        item: { ...item({ number: itemNumber }), kind: "issue" },
        headSha: revision,
        queueAuthority: { ...queueAuthority, sourceHeadSha: null },
        backgroundReview: true,
      },
      () => revision,
    );
    assert.equal(result.status, "posted");
    if (result.status !== "posted") return;
    assert.equal(result.lease.commentId, 20);
    assert.equal(result.lease.headSha, revision);
    assert.equal(clearInPlaceReviewStartStatus(String(result.lease.comment?.body)), previous.body);
    assert.deepEqual(
      fixture.read().calls.map((call) => call[call.indexOf("--method") + 1]),
      ["PATCH"],
    );
  });
});

test("apply can release the new comment even when the next read runs out of time", (t) => {
  withPublicationFixture([], (fixture) => {
    const startedAtMs = Date.now();
    t.mock.method(Date, "now", () => startedAtMs + (fixture.read().calls.length ? 27_000 : 0));
    const budget = { startedAtMs, maxRuntimeMs: 30_000 };
    const posted = withGitHubRuntimeBudget({ ...budget, leaseCleanupReserveMs: 3_000 }, () =>
      postReviewStartStatusComment({ ...startOptions(), purpose: "apply" }, () => headSha),
    );
    assert.equal(posted.status, "posted");
    if (posted.status !== "posted") return;
    withGitHubRuntimeBudget(budget, () =>
      deleteOwnedDedicatedReviewStartLease(itemNumber, posted.lease),
    );
    assert.deepEqual(fixture.read().comments, []);
  });
});

test("apply releases its temporary comment when the POST response is lost at cutoff", (t) => {
  withPublicationFixture([previousReview()], (fixture) => {
    fixture.update({ response: "lost" });
    const startedAtMs = Date.now();
    const budget = { startedAtMs, maxRuntimeMs: 30_000 };
    t.mock.method(Date, "now", () => startedAtMs + (fixture.read().calls.length ? 27_000 : 0));
    assert.throws(
      () =>
        withGitHubRuntimeBudget({ ...budget, leaseCleanupReserveMs: 3_000 }, () =>
          postReviewStartStatusComment(
            { ...startOptions(), purpose: "apply", leaseCleanupBudget: budget },
            () => headSha,
          ),
        ),
      /max runtime 30000ms reached/,
    );
    assert.deepEqual(fixture.read().comments, [previousReview()]);
  });
});

test("first, explicit, apply, and uncoordinated reviews keep the dedicated POST lease", () => {
  for (const scenario of ["first", "explicit", "apply", "uncoordinated"] as const) {
    withPublicationFixture(scenario === "first" ? [] : [previousReview()], (fixture) => {
      const result = postReviewStartStatusComment(
        {
          ...startOptions(),
          ...(scenario !== "uncoordinated" ? { queueAuthority } : {}),
          backgroundReview: scenario !== "explicit",
          ...(scenario === "apply" ? { purpose: "apply" as const } : {}),
        },
        () => headSha,
      );
      assert.equal(result.status, "posted", scenario);
      assert.equal(
        fixture.read().calls[0]![fixture.read().calls[0]!.indexOf("--method") + 1],
        "POST",
        scenario,
      );
      assert.match(String(fixture.read().comments.at(-1)!.body), /clawsweeper-review-lease item=/);
    });
  }
});

test("quiet reservation refuses lost queue authority before touching the durable review", () => {
  withPublicationFixture([previousReview()], (fixture) => {
    fixture.update({ queueHttpStatus: 409 });
    assert.throws(
      () =>
        postReviewStartStatusComment(
          { ...startOptions(), queueAuthority, backgroundReview: true },
          () => headSha,
        ),
      ReviewLeaseSupersededError,
    );
    assert.deepEqual(fixture.read().calls, []);
  });
});

test("background classification keeps manual and command requests explicit", () => {
  for (const sourceAction of [
    "scheduled_hot_intake",
    "scheduled_normal_backfill",
    "source_drift_requeue",
    "review_placeholder_recovery",
    "edited",
  ]) {
    assert.equal(isBackgroundReviewDecision({ sourceAction }), true);
    assert.equal(
      isBackgroundReviewDecision({ sourceAction, commandStatusMarker: "command" }),
      false,
    );
    assert.equal(isBackgroundReviewDecision({ sourceAction, sourceCommentId: 123 }), false);
  }
  for (const sourceAction of [
    "manual_explicit_review",
    "command_re_review",
    "unknown",
    "command_proof_result",
  ]) {
    assert.equal(isBackgroundReviewDecision({ sourceAction }), false);
  }
});

test("reservation classifies the claimed decision, with unknown context remaining explicit", () => {
  const env = {
    EXACT_REVIEW_DECISION: JSON.stringify({ sourceAction: "scheduled_normal_backfill" }),
  };
  assert.equal(backgroundReviewFromEnv(env), true);
  assert.equal(backgroundReviewFromEnv({ ...env, COMMAND_STATUS_MARKER: "command" }), false);
  assert.equal(
    backgroundReviewFromEnv({
      EXACT_REVIEW_DECISION: JSON.stringify({ sourceAction: "manual_explicit_review" }),
    }),
    false,
  );
  assert.equal(backgroundReviewFromEnv({}), false);
});

test("literal escape examples recover exact publication bytes through lossless readback", () => {
  const selected = previousReview();
  const body = markedReviewBody(String.raw`Codex review: keep the example \u001b intact.`);
  withPublicationFixture([], (fixture) => {
    fixture.update({ sanitize: true });
    assert.equal(publication.upsertReviewComment(itemNumber, body, selected).body, body);
    assert.equal(fixture.read().calls.length, 1);
    assert.equal(fixture.read().reads, 1);
    assert.equal(fixture.read().comments[0]!.body, body);
  });
});

test("manual publication owner metadata requires actual producer or batch claim identifiers", () => {
  const run = { GITHUB_RUN_ID: "1074", GITHUB_RUN_ATTEMPT: "2" };
  assert.deepEqual(
    manualPublicationOwnerFromEnv({ ...run, EXACT_REVIEW_LEASE_ID: "claimed-lease" }),
    { leaseId: "claimed-lease", runId: "1074", runAttempt: 2 },
  );
  assert.deepEqual(
    manualPublicationOwnerFromEnv({
      ...run,
      EXACT_REVIEW_BATCH_ID: "claimed-batch",
      EXACT_REVIEW_BATCH_LEASE_OWNER: "claimed-worker",
    }),
    { batchId: "claimed-batch", leaseOwner: "claimed-worker", runId: "1074", runAttempt: 2 },
  );
  for (const invalid of [
    {
      ...run,
      EXACT_REVIEW_ITEM_KEY: "openclaw/openclaw#74",
      EXACT_REVIEW_LEASE_REVISION: "1",
      EXACT_REVIEW_CLAIM_GENERATION: "1",
    },
    { ...run, EXACT_REVIEW_LEASE_ID: "old-producer", EXACT_REVIEW_BATCH_ID: "incomplete-batch" },
    { EXACT_REVIEW_LEASE_ID: "claimed-lease", GITHUB_RUN_ID: "1074" },
    { ...run, EXACT_REVIEW_LEASE_ID: "claimed-lease", GITHUB_RUN_ATTEMPT: "0" },
  ])
    assert.throws(() => manualPublicationOwnerFromEnv(invalid), /manual publication requires/);
});

test("canonical lease expiry releases admission without rewriting surrounding bytes", () => {
  const expiresAt = "2026-09-02T21:41:00.000Z";
  const queuedAt = "2026-09-02T21:23:00.000Z";
  const body = `Review started.  \r\n\r\n<!-- clawsweeper-review-status:started item=${itemNumber} sha=${headSha} started_at=2026-09-02T21:00:00.000Z lease_expires_at=${expiresAt} owner=worker-1 v=1 -->\r\n<!-- clawsweeper-review-lease item=${itemNumber} -->\r\n`;
  const rewritten = state.expireReviewStartStatusLease(body, queuedAt);
  assert.equal(rewritten, body.replace(expiresAt, queuedAt));
  const options = {
    itemNumber,
    headSha,
    trustedAuthors: new Set(["clawsweeper[bot]"]),
    nowMs: Date.parse(queuedAt) + 1,
    comments: [{ body, user: { login: "clawsweeper[bot]" } }],
  };
  assert.ok(freshExactHeadReviewStartLease(options));
  options.comments[0]!.body = rewritten;
  assert.equal(freshExactHeadReviewStartLease(options), null);
  for (const noncanonical of [
    "No marker.  \r\n",
    "<!-- clawsweeper-review-status:started item=1 lease_expires_at=later -->\nVisible text",
    "```\n<!-- clawsweeper-review-status:started item=1 lease_expires_at=later -->\n```",
    "<!-- clawsweeper-review-status:started item=1 lease_expires_at=later -->\n<!-- clawsweeper-review-lease item=2 -->",
  ])
    assert.equal(state.expireReviewStartStatusLease(noncanonical, queuedAt), noncanonical);
});

test("close-applied evidence uses typed fixing PR metadata and rejects legacy records", () => {
  const legacy = reviewReportFrontMatter({
    type: "pull_request",
    number: String(itemNumber),
    fixed_pr_url: "https://github.com/openclaw/openclaw/pull/11",
    fixed_pr_number: "11",
  });
  const options = {
    number: itemNumber,
    closeReason: "implemented_on_main" as const,
    itemUrl: "https://github.com/openclaw/openclaw/pull/120232",
  };
  const publishedBody = (markdown: string): string => {
    let body = "";
    withPublicationFixture([], (fixture) => {
      publication.ensureCloseAppliedComment({ ...options, markdown, dryRun: false });
      body = String(fixture.read().comments[0]!.body);
    });
    return body;
  };
  assert.throws(() => publishedBody(legacy), ReviewRecordFormatError);
  const typed = withReviewRecord(legacy, {
    decision: "close",
    closeReason: "implemented_on_main",
  }).replace(/^review_record: (.+)$/m, (_line, value) => {
    const record = JSON.parse(value);
    record.decision.fixedPullRequest = {
      repo: "openclaw/openclaw",
      number: 22,
      url: "https://github.com/openclaw/openclaw/pull/22",
      title: "Fix the reported behavior",
      sha: null,
      confidence: "high",
      source: "GitHub closing PR reference",
      mergedAt: "2026-09-01T00:00:00Z",
    };
    return `review_record: ${JSON.stringify(record)}`;
  });
  assert.ok(
    publishedBody(typed).includes("[fix PR #22](https://github.com/openclaw/openclaw/pull/22)"),
  );
  assert.throws(
    () => publishedBody(typed.replace(/^review_record: \{/m, "review_record: {broken")),
    ReviewRecordFormatError,
  );
});

test("closeout comments retain only verified write timestamps", () => {
  const options = {
    number: itemNumber,
    closeReason: "duplicate_or_superseded" as const,
    markdown: withReviewRecord(
      reviewReportFrontMatter({ type: "pull_request", number: String(itemNumber) }),
      { decision: "close", closeReason: "duplicate_or_superseded" },
    ),
    itemUrl: `https://github.com/openclaw/openclaw/pull/${itemNumber}`,
    dryRun: false,
  };
  const previous = {
    id: 20,
    user: { login: "clawsweeper[bot]" },
    body: `Old closeout evidence.\n${closeAppliedCommentMarker(itemNumber)}`,
  };
  let body = "";
  for (const method of ["POST", "PATCH"]) {
    withPublicationFixture(method === "PATCH" ? [previous] : [], (fixture) => {
      assert.deepEqual(publication.ensureCloseAppliedComment(options), {
        reason:
          method === "PATCH" ? "updated close-applied comment" : "posted close-applied comment",
        ownedWriteUpdatedAt: "2026-08-08T00:01:00Z",
      });
      const call = fixture.read().calls[0]!;
      assert.equal(call[call.indexOf("--method") + 1], method);
      body = String(fixture.read().comments[0]!.body);
      assert.deepEqual(publication.ensureCloseAppliedComment(options), {
        reason: "matching ClawSweeper close-applied comment already exists",
      });
      assert.equal(fixture.read().calls.length, 1);
    });
  }
  withPublicationFixture([], (fixture) => {
    assert.deepEqual(publication.ensureCloseAppliedComment({ ...options, dryRun: true }), {
      reason: "dry-run: would post close-applied comment",
    });
    assert.equal(fixture.read().calls.length, 0);
  });
  const receipt = {
    id: previous.id,
    user: previous.user,
    body,
    updated_at: "2026-08-08T00:01:00Z",
  };
  for (const response of [
    "empty" as const,
    { ...receipt, id: 21 },
    { ...receipt, user: { login: "contributor" } },
    { ...receipt, body: "Different evidence." },
    { ...receipt, updated_at: undefined, created_at: "2026-08-07T00:01:00Z" },
    { ...receipt, updated_at: "not-a-time", created_at: "2026-08-07T00:01:00Z" },
  ]) {
    withPublicationFixture([previous], (fixture) => {
      fixture.update({ response });
      assert.deepEqual(publication.ensureCloseAppliedComment(options), {
        reason: "updated close-applied comment",
      });
      assert.equal(fixture.read().calls.length, 1);
    });
  }
});

test("an unchanged exact-head re-review refreshes its durable comment once", () => {
  const existing = durableReviewComment({
    id: 20,
    reviewedAt: "2026-09-08T17:51:38Z",
    updatedAt: "2026-09-08T17:52:00Z",
  });
  const reviewedAt = "2026-09-09T20:00:00Z";
  const body = String(
    durableReviewComment({
      id: 20,
      reviewedAt,
      updatedAt: "2026-09-08T17:52:00Z",
      leaseCommentId: 21,
    }).body,
  );
  withPublicationFixture([existing], (fixture) => {
    const shouldSync = (candidate: string) => {
      const current = fixture.read().comments[0]!;
      return shouldSyncReviewComment({
        syncCommentsOnly: false,
        isCloseProposal: false,
        commentSyncMinAgeDays: 7,
        reviewCommentSyncedAt: String(current.updated_at),
        reviewedAt,
        hasExistingReviewComment: true,
        needsReviewCommentBodySync: !state.commentBodyMatches(current, candidate),
        needsReviewCommentHashSync: !state.reviewCommentHashMatches(
          current,
          candidate,
          sha256(String(current.body)),
          sha256(candidate),
        ),
        needsReviewCommentReferenceSync: false,
      });
    };
    assert.equal(shouldSync(body), true);
    fixture.update({ updatedAt: "2026-09-09T20:01:00Z" });
    const published = publication.upsertReviewComment(itemNumber, body);
    const calls = fixture.read().calls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![1], "repos/openclaw/openclaw/issues/comments/20");
    assert.equal(calls[0]![calls[0]!.indexOf("--method") + 1], "PATCH");
    const identity = state.durableReviewCausalIdentityFromBody(String(published.body), itemNumber);
    assert.equal(identity?.reviewedAt, reviewedAt);
    assert.equal(identity?.headSha, headSha);
    assert.equal(shouldSync(body), false);
    assert.equal(shouldSync(body.replace("lease_comment_id=21", "lease_comment_id=22")), false);
  });
});

test("review version timestamps round-trip through the durable parser", () => {
  const report = [
    "---",
    "type: pull_request",
    `number: ${itemNumber}`,
    `pull_head_sha: ${headSha}`,
    "reviewed_at: 2026-08-08T20:00:00+02:00",
    `item_source_revision: ${"a".repeat(64)}`,
    "review_lease_owner: fixture",
    "review_lease_comment_id: 20",
    "---",
    "Review",
    "",
  ].join("\n");
  const versionMarker = reviewVersionMarkerFromReport(report);
  const parsed = state.durableReviewCausalIdentityFromBody(
    [
      versionMarker,
      `<!-- clawsweeper-review-state:ready item=${itemNumber} sha=${headSha} v=1 -->`,
      reviewMarker,
    ].join("\n\n"),
    itemNumber,
  );
  assert.match(versionMarker, /\breviewed_at=2026-08-08T18:00:00\.000Z\b/);
  assert.equal(parsed?.reviewedAt, "2026-08-08T18:00:00.000Z");
  const restricted = report.replace("---\n", "---\npublication_policy: record_comment_only\n");
  assert.equal(reviewAutomationMarkersFromReport(restricted), "");
  assert.equal(reviewVersionMarkerFromReport(restricted), versionMarker);
});

test("oversized publication refuses suppressed markers and otherwise verifies a bounded blocked receipt", () => {
  const existing = previousReview();
  const oversized = [
    "Codex review: ready for maintainer look.",
    "x".repeat(70_000),
    `<!-- clawsweeper-verdict:needs-human item=${itemNumber} sha=${headSha} confidence=high updated_at=2026-08-07T16:01:00Z reviewed_at=2026-08-07T18:00:00+02:00 diagnostic=${"y".repeat(70_000)} -->`,
    `<!-- clawsweeper-review-state:ready item=${itemNumber} sha=${headSha} v=1 -->`,
    `<!-- clawsweeper-review-version item=${itemNumber} reviewed_at=2026-08-07T18:00:00+02:00 sha=${headSha} source_revision=${"a".repeat(64)} lease_owner=fixture lease_comment_id=20 v=1 -->`,
    reviewMarker,
  ].join("\n\n");
  withPublicationFixture([existing], (fixture) => {
    assert.throws(
      () =>
        publication.upsertReviewComment(itemNumber, oversized, existing, undefined, {
          suppressAutomationMarkers: true,
        }),
      /marker-suppressed publication cannot emit a fallback/,
    );
    assert.equal(fixture.read().calls.length, 0);
    assert.deepEqual(fixture.read().comments, [existing]);
    assert.throws(
      () => publication.upsertReviewComment(itemNumber, oversized, existing),
      (error) => {
        assert.ok(error instanceof publication.DurableReviewPublicationBlockedError);
        assert.match(error.message, /published a blocked fallback and kept the item open/);
        assert.equal(error.syncedComment.id, 20);
        const body = String(fixture.read().comments[0]!.body);
        assert.equal(error.publishedBody, body);
        assert.ok(Buffer.byteLength(body, "utf8") <= 60 * 1024);
        assert.match(body, /Codex review: publication failed closed\./);
        assert.match(body, /## Before merge[\s\S]*- \[ \]/);
        assert.match(body, /clawsweeper-verdict:needs-human/);
        assert.match(body, /clawsweeper-review-state:blocked/);
        assert.doesNotMatch(body, /clawsweeper-review-state:ready|y{100}|z{100}/);
        assert.match(body, /\breviewed_at=2026-08-07T16:00:00\.000Z\b/);
        assert.doesNotMatch(body, /reviewed_at=2026-08-07T18:00:00[+_]02:00/);
        assert.equal((body.match(/<!-- clawsweeper-review-state:/g) ?? []).length, 1);
        assert.equal((body.match(/<!-- clawsweeper-review-version\b/g) ?? []).length, 1);
        assert.ok(body.trimEnd().endsWith(reviewMarker));
        return true;
      },
    );
    assert.equal(fixture.read().calls.length, 1);
  });
});

test("malformed oversized fallback creates a new comment without borrowing an older identity", () => {
  for (const version of [
    "",
    `<!-- clawsweeper-review-version item=${itemNumber} reviewed_at=2026-08-07T14:00:00Z sha=${"b".repeat(40)} v=1 -->`,
  ]) {
    const older = durableReviewComment({
      id: 10,
      reviewedAt: "2026-08-07T15:00:00Z",
      updatedAt: "2026-08-07T15:01:00Z",
    });
    const current = previousReview();
    withPublicationFixture([older, current], (fixture) => {
      const oversized = [
        "Codex review: ready for maintainer look.",
        "x".repeat(70_000),
        `<!-- clawsweeper-verdict:needs-human item=${itemNumber} sha=${headSha} confidence=high reviewed_at=unknown -->`,
        version,
        reviewMarker,
      ]
        .filter(Boolean)
        .join("\n\n");
      assert.throws(
        () => publication.upsertReviewComment(itemNumber, oversized, current),
        publication.DurableReviewPublicationBlockedError,
      );
      const published = fixture.read().comments.find((comment) => comment.id === 100)!;
      assert.ok(fixture.read().calls[0]!.includes("POST"));
      assert.equal(
        state.durableReviewCausalIdentityFromBody(String(published.body), itemNumber),
        null,
      );
      assert.match(String(published.body), /Codex review: publication failed closed\./);
      assert.doesNotMatch(
        String(published.body),
        /clawsweeper-review-state:|clawsweeper-review-version/,
      );
      assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
    });
  }
});

test("identity-less fallback requires a complete causally newer review", () => {
  const selected = {
    id: 20,
    created_at: "2026-08-07T16:00:00Z",
    updated_at: "2026-08-07T16:00:00Z",
    user: { login: "clawsweeper[bot]" },
    body: markedReviewBody("Codex review: incomplete durable state."),
  };
  const older = durableReviewComment({
    id: 10,
    reviewedAt: "2026-08-07T15:00:00Z",
    updatedAt: "2026-08-07T15:01:00Z",
  });
  withPublicationFixture([older, selected], (fixture) => {
    assert.throws(
      () =>
        publication.upsertReviewComment(
          itemNumber,
          markedReviewBody(
            `${"x".repeat(70_000)}\n<!-- clawsweeper-verdict:needs-human item=${itemNumber} sha=${headSha} reviewed_at=unknown -->`,
          ),
          selected,
        ),
      publication.DurableReviewPublicationBlockedError,
    );
    const blocked = fixture.read().comments.find((comment) => comment.id === 100)!;
    assert.equal(state.durableReviewCausalIdentityFromBody(String(blocked.body), itemNumber), null);
    assert.doesNotMatch(String(blocked.body), /clawsweeper-review-state:/);
    assert.match(fixture.read().calls[0]![1]!, /issues\/120232\/comments$/);
    const fresh = durableReviewComment({
      id: 120,
      reviewedAt: "2026-08-07T16:04:00Z",
      updatedAt: "2026-08-07T16:05:00Z",
      leaseCommentId: 120,
    });
    const body = String(fresh.body);
    for (const malformed of [
      body.replace(/<!-- clawsweeper-review-state:[^>]+-->\n\n/, ""),
      body.replace(`sha=${headSha} v=1 -->`, `sha=${"b".repeat(40)} v=1 -->`),
      body.replace(
        `reviewed_at=2026-08-07T16:04:00Z sha=${headSha}`,
        "reviewed_at=2026-08-07T16:04:00Z sha=na",
      ),
      body.replace("clawsweeper-review-state:ready", "clawsweeper-review-state:unknown"),
      body.replace("lease_owner=fixture", "lease_owner=unknown"),
    ]) {
      fixture.update({ comments: [older, blocked, { ...fresh, body: malformed }] });
      assert.equal(state.durableReviewCausalIdentityFromBody(malformed, itemNumber), null);
      assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
      assert.throws(
        () => publication.upsertReviewComment(itemNumber, malformed, blocked),
        /fresh review lease is required/,
      );
      assert.equal(fixture.read().calls.length, 1);
    }
    fixture.update({
      comments: [
        older,
        blocked,
        durableReviewComment({
          id: 110,
          reviewedAt: "2026-08-08T23:00:00Z",
          updatedAt: "2026-08-08T23:01:00Z",
          leaseCommentId: 90,
        }),
      ],
    });
    assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
    const synced = publication.upsertReviewComment(itemNumber, body, blocked);
    assert.equal(synced.id, 100);
    assert.match(fixture.read().calls[1]![1]!, /issues\/comments\/100$/);
    assert.equal(
      state.durableReviewCausalIdentityFromBody(String(synced.body), itemNumber)?.leaseCommentId,
      120,
    );
    assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
  });
});

test("newest durable comment wins over older trusted duplicates and spoofed newer comments", () => {
  const older = durableReviewComment({
    id: 10,
    reviewedAt: "2026-08-07T15:00:00Z",
    updatedAt: "2026-08-07T16:10:00Z",
  });
  const newer = durableReviewComment({
    id: 20,
    reviewedAt: "2026-08-07T16:00:00Z",
    updatedAt: "2026-08-07T16:05:00Z",
    state: "blocked",
  });
  const spoof = durableReviewComment({
    id: 30,
    reviewedAt: "2026-08-07T17:00:00Z",
    updatedAt: "2026-08-07T17:00:00Z",
    author: "reviewer",
  });
  withPublicationFixture([older, spoof, newer], () =>
    assert.equal(state.issueReviewComment(itemNumber)?.id, 20),
  );
});

test("active legacy leases on non-canonical duplicates block workflow acquisition", () => {
  const canonical = previousReview();
  const legacy = durableReviewComment({
    id: 10,
    reviewedAt: "2026-08-07T15:00:00Z",
    updatedAt: "2026-08-07T15:01:00Z",
  });
  legacy.body = String(legacy.body).replace(
    reviewMarker,
    `<!-- clawsweeper-review-status:started item=${itemNumber} sha=${headSha} started_at=${new Date(Date.now() - 60_000).toISOString()} lease_expires_at=${new Date(Date.now() + 600_000).toISOString()} owner=legacy-worker v=1 -->\n\n${reviewMarker}`,
  );
  withPublicationFixture(
    [{ ...legacy, id: 5, user: { login: "reviewer" } }, legacy, canonical],
    (fixture) => {
      const snapshot = state.issueReviewCommentState(itemNumber);
      assert.equal(snapshot.reviewComment?.id, 20);
      assert.deepEqual(
        snapshot.leaseComments.map((comment) => comment.id),
        [10],
      );
      const result = postReviewStartStatusComment({
        item: { ...item({ number: itemNumber }), kind: "pull_request" },
        headSha,
        reviewTimeoutMs: 60_000,
        position: 1,
        total: 1,
        shardIndex: 0,
        shardCount: 1,
      });
      assert.equal(result.status, "held");
      assert.equal(result.didMutate, false);
      assert.equal(fixture.read().calls.length, 0);
    },
  );
});

test("mutation fallback verifies the exact trusted comment identity", () => {
  const older = durableReviewComment({
    id: 10,
    reviewedAt: "2026-08-07T15:00:00Z",
    updatedAt: "2026-08-07T16:10:00Z",
  });
  const selected = durableReviewComment({
    id: 20,
    reviewedAt: "2026-08-07T16:00:00Z",
    updatedAt: "2026-08-07T16:20:00Z",
    state: "blocked",
  });
  const contributor = durableReviewComment({
    id: 30,
    reviewedAt: "2026-08-07T17:00:00Z",
    updatedAt: "2026-08-07T16:30:00Z",
    author: "reviewer",
  });
  const body = String(
    durableReviewComment({
      id: 99,
      reviewedAt: "2026-08-07T17:00:00Z",
      updatedAt: "2026-08-07T17:01:00Z",
      state: "needs-changes",
    }).body,
  );
  withPublicationFixture([older, contributor, selected], (fixture) => {
    assert.equal(state.issueReviewComment(itemNumber)?.id, 20);
    fixture.update({
      comments: [{ ...older, body }, selected, { ...contributor, body }],
      response: "empty",
      preserveComments: true,
    });
    assert.throws(
      () => publication.upsertReviewComment(itemNumber, body, selected),
      /did not verify target comment 20/,
    );
    assert.match(fixture.read().calls[0]![1]!, /issues\/comments\/20$/);
    fixture.update({ comments: [older, selected, contributor], response: selected });
    assert.throws(
      () => publication.upsertReviewComment(itemNumber, body, selected),
      /did not verify target comment 20/,
    );
    assert.match(fixture.read().calls[1]![1]!, /issues\/comments\/20$/);
    fixture.update({
      comments: [
        { ...older, body },
        { ...selected, body },
        { ...contributor, body },
      ],
      response: "empty",
    });
    assert.equal(publication.upsertReviewComment(itemNumber, body, contributor).id, 20);
    assert.match(fixture.read().calls[2]![1]!, /issues\/120232\/comments$/);
  });
});

test("an issue review with a newer owned lease clears an identity-less fallback", () => {
  const blocked = {
    id: 100,
    user: { login: "clawsweeper[bot]" },
    body: markedReviewBody("Codex review: publication failed closed."),
  };
  const issueReview = (leaseCommentId: number, reviewedAt: string) => {
    const review = durableReviewComment({
      id: 120,
      leaseCommentId,
      reviewedAt,
      updatedAt: reviewedAt,
    });
    return {
      ...review,
      body: String(review.body)
        .replace(/<!-- clawsweeper-review-state:[^>]+-->\n\n/, "")
        .replaceAll(`sha=${headSha}`, "sha=na"),
    };
  };
  const fresh = issueReview(120, "2026-08-08T12:00:00Z");
  const old = issueReview(90, "2026-08-09T12:00:00Z");
  withPublicationFixture([blocked, old], (fixture) => {
    assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
    for (const invalid of [
      old.body,
      fresh.body.replace("lease_owner=fixture", "lease_owner=unknown"),
      fresh.body.replace(`source_revision=${"a".repeat(64)}`, "source_revision=unknown"),
      fresh.body.replaceAll("sha=na", "sha=unknown"),
      fresh.body.replace(
        reviewMarker,
        `<!-- clawsweeper-review-state:ready item=${itemNumber} sha=${headSha} v=1 -->\n\n${reviewMarker}`,
      ),
    ])
      assert.throws(
        () => publication.upsertReviewComment(itemNumber, invalid, blocked),
        /fresh review lease is required/,
      );
    assert.equal(fixture.read().calls.length, 0);
    const published = publication.upsertReviewComment(itemNumber, fresh.body, blocked);
    assert.equal(published.id, 100);
    assert.equal(fixture.read().calls.length, 1);
    assert.ok(fixture.read().calls[0]!.includes("PATCH"));
    assert.match(fixture.read().calls[0]![1]!, /issues\/comments\/100$/);
    const identity = state.durableReviewCausalIdentityFromBody(String(published.body), itemNumber);
    assert.equal(identity?.headSha, null);
    assert.equal(identity?.state, null);
    assert.equal(identity?.leaseCommentId, 120);
    assert.equal(state.issueReviewComment(itemNumber)?.id, 100);
  });
});

test("publication requires exact trusted receipts with one scoped readback recovery", () => {
  const selected = previousReview();
  const body = String(
    durableReviewComment({
      id: 120,
      reviewedAt: "2026-08-08T12:00:00Z",
      updatedAt: "2026-08-08T12:01:00Z",
    }).body,
  );
  const receipt = { ...selected, body };
  withPublicationFixture([], (fixture) => {
    for (const response of [
      { ...receipt, id: -1 },
      { ...receipt, id: 0 },
      { ...receipt, id: Number.MAX_SAFE_INTEGER + 1 },
      { ...receipt, id: 21 },
      { ...receipt, user: { login: "contributor" } },
      { ...receipt, body: body + "\n" },
      {
        ...receipt,
        body: body.replace("reviewed_at=2026-08-08T12:00:00Z", "reviewed_at=2026-08-08T13:00:00Z"),
      },
    ]) {
      fixture.update({ comments: [], preserveComments: true, response });
      assert.throws(
        () => publication.upsertReviewComment(itemNumber, body, selected),
        /did not verify target comment 20/,
      );
    }
    fixture.update({ comments: [receipt], calls: [], reads: 0, response: "empty" });
    assert.equal(publication.upsertReviewComment(itemNumber, body, selected).id, 20);
    assert.equal(fixture.read().calls.length, 1);
    assert.equal(fixture.read().reads, 1);
  });
});

test("scheduled read-only cleanup preserves a security hold added during its owned lease", () => {
  const previous = previousReview();
  withPublicationFixture([previous], (fixture) => {
    const result = postReviewStartStatusComment(startOptions());
    assert.equal(result.status, "posted");
    if (result.status !== "posted") return;
    const marker = `<!-- clawsweeper-security:security-sensitive item=${itemNumber} sha=${headSha} -->`;
    const addHold = (body: string) => body.replace("Codex review:", marker + "\n\nCodex review:");
    fixture.update({
      comments: fixture.read().comments.map((comment) => ({
        ...comment,
        body: addHold(String(comment.body)),
      })),
    });
    const saved = process.env.EXACT_REVIEW_DECISION;
    process.env.EXACT_REVIEW_DECISION = JSON.stringify({
      targetRepo: "openclaw/openclaw",
      sourceAction: "scheduled_normal_backfill",
      publicationPolicy: "record_comment_only",
    });
    try {
      assert.equal(deleteOwnedDedicatedReviewStartLease(itemNumber, result.lease), true);
      assert.equal(fixture.read().comments[0]?.body, addHold(String(previous.body)));
    } finally {
      if (saved === undefined) delete process.env.EXACT_REVIEW_DECISION;
      else process.env.EXACT_REVIEW_DECISION = saved;
    }
  });
});
