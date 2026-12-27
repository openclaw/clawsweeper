import assert from "node:assert/strict";
import test from "node:test";
import { prepareDirectPublicationPayload } from "../dist/repair/exact-review-direct-publication.js";
import { prepareStateMutationPlan } from "../dist/repair/state-publication-mutation.js";
import type { ExactReviewQueueState } from "../dashboard/exact-review-queue.ts";
import {
  exactReviewParkedOperatorEligible,
  exactReviewQueueBayProjectionFromStats,
  exactReviewQueueStats as queueCensus,
} from "../dashboard/exact-review-read-model.ts";
import { publicExactReviewQueueProjection } from "../dashboard/worker.ts";
import {
  createExactReviewAdmissionHarness,
  deadLetterFingerprint,
  jsonResponse,
  leasedExactReviewPublicationItem,
  withExactReviewAdmissionHarness,
} from "./dashboard-worker-harness.ts";

const repo = "openclaw/openclaw";
const headA = "a".repeat(40);
const headB = "b".repeat(40);
type Harness = ReturnType<typeof createExactReviewAdmissionHarness>;
let runCounter = 80_000;

function decision(number: number, sourceAction: string, overrides: Record<string, unknown> = {}) {
  return {
    targetRepo: repo,
    targetBranch: "main",
    itemNumber: number,
    itemKind: "issue",
    sourceEvent: "issues",
    sourceAction,
    supersedesInProgress: false,
    ...overrides,
  };
}

function pullDecision(
  number: number,
  sourceAction: string,
  overrides: Record<string, unknown> = {},
) {
  return decision(number, sourceAction, {
    itemKind: "pull_request",
    sourceEvent: "pull_request",
    ...overrides,
  });
}

async function post(h: Harness, path: string, body: unknown) {
  const response = await h.queue.fetch(
    new Request(`https://queue${path}`, { method: "POST", body: JSON.stringify(body) }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function enqueue(h: Harness, deliveryId: string, value: Record<string, unknown>) {
  const { status, body } = await post(h, "/enqueue", { delivery_id: deliveryId, decision: value });
  assert.equal(status, 202, JSON.stringify(body));
  return body;
}

async function queueState(h: Harness) {
  return (await h.storage.get("exact-review-queue")) as ExactReviewQueueState;
}

async function stats(h: Harness) {
  const response = await h.queue.fetch(new Request("https://queue/stats"));
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, any>;
}

/** Dispatch and claim the item's current generation; returns its completion tuple. */
async function claimOnce(h: Harness, number: number) {
  const key = `${repo}#${number}`;
  await h.queue.alarm();
  const item = (await queueState(h)).items[key];
  assert.ok(item?.leaseId, `review generation for ${key} was dispatched`);
  const tuple = {
    item_key: key,
    lease_id: item.leaseId,
    lease_revision: item.leaseRevision,
    run_id: String(runCounter++),
    run_attempt: 1,
  };
  const claim = await post(h, "/claim", tuple);
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  return { ...tuple, claim_generation: claim.body.claim_generation as number };
}

/** The completion sweep.yml sends after the live check took the given no-op path. */
async function completeHeld(h: Harness, number: number, reviewHold: string) {
  const tuple = await claimOnce(h, number);
  return post(h, "/complete", { ...tuple, outcome: "success", review_hold: reviewHold });
}

function lockedIssueHarness(live: { locked: boolean; updatedAt: string }) {
  return createExactReviewAdmissionHarness(() =>
    jsonResponse({ state: "open", locked: live.locked, updated_at: live.updatedAt }),
  );
}

function pullHarness(live: { head: string; labels?: string[] }) {
  return createExactReviewAdmissionHarness(() =>
    jsonResponse({
      state: "open",
      title: "Oversized PR",
      body: "",
      locked: false,
      labels: live.labels ?? [],
      draft: true,
      head: { sha: live.head },
      base: { sha: "c".repeat(40) },
      updated_at: "2026-10-04T22:10:32Z",
    }),
  );
}

test("a locked issue's guarded no-op holds until an organic unlock", async () => {
  const live = { locked: true, updatedAt: "2026-09-09T02:17:31Z" };
  const h = lockedIssueHarness(live);
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 56312;
    const key = `${repo}#${number}`;
    const offer = (lane: string, delivery: string) =>
      enqueue(h, delivery, decision(number, lane, { sourceUpdatedAt: live.updatedAt }));

    assert.equal((await offer("scheduled_normal_backfill", "normal-1")).queued, true);
    const completed = await completeHeld(h, number, "locked_conversation");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.review_hold, "locked_conversation");
    const held = (await queueState(h)).items[key]!;
    assert.equal(held.state, "parked");
    assert.equal(held.parkedReason, "locked_conversation");
    assert.equal(held.leaseId, undefined);
    assert.equal(exactReviewParkedOperatorEligible(held), true);
    assert.equal(h.dispatched.length, 1);

    // Every later scheduled offer and automatic recovery dedupes: no claim.
    for (const [index, lane] of [
      "scheduled_normal_backfill",
      "scheduled_hot_intake",
      "scheduled_normal_backfill",
    ].entries()) {
      const repeat = await offer(lane, `repeat-${index}`);
      assert.deepEqual(
        { deduped: repeat.deduped, scope: repeat.dedupe_scope, reason: repeat.dedupe_reason },
        { deduped: true, scope: "scheduled_queue_item", reason: "locked_conversation" },
      );
      await h.queue.alarm();
    }
    const recovery = await enqueue(
      h,
      "shard-recovery",
      decision(number, "failed_review_shard_recovery"),
    );
    assert.deepEqual(
      { scope: recovery.dedupe_scope, reason: recovery.dedupe_reason },
      { scope: "review_hold", reason: "locked_conversation" },
    );
    await h.queue.alarm();
    assert.equal(h.dispatched.length, 1, "held item spends no further review runs");
    assert.equal((await queueState(h)).items[key]!.revision, held.revision);

    const snapshot = await stats(h);
    assert.equal(snapshot.lanes.review.parked, 1);
    assert.equal(snapshot.lanes.review.parked_reasons.locked_conversation, 1);
    const projected = publicExactReviewQueueProjection(snapshot, new Set([repo]));
    assert.equal(projected.collection.state, "complete");
    assert.equal(projected.lanes.review.parked_reasons.locked_conversation, 1);
    assert.equal(projected.lanes.review.parked_reasons.unknown, 0);
    // Bay keeps the completed lifecycle card instead of showing active work.
    const bay = exactReviewQueueBayProjectionFromStats(
      queueCensus({
        items: Object.fromEntries(
          Object.values((await queueState(h)).items).map((item) => [item.key, item]),
        ),
      }),
    );
    assert.equal(bay.complete, true);
    assert.equal(bay.total, 0);
    assert.equal(bay.stages?.repairing, 0);

    live.locked = false;
    live.updatedAt = "2026-10-05T00:00:00Z";
    const unlocked = await enqueue(
      h,
      "organic-unlocked",
      decision(number, "unlocked", { sourceUpdatedAt: live.updatedAt }),
    );
    assert.equal(unlocked.queued, true);
    const released = (await queueState(h)).items[key]!;
    assert.equal(released.state, "pending");
    assert.equal(released.parkedReason, undefined);
    assert.equal(released.decision.sourceAction, "unlocked");
    await h.queue.alarm();
    assert.equal(h.dispatched.length, 2, "the unlocked issue is reviewed again");
  });
});

for (const kind of ["issue", "pull_request"] as const) {
  test(`a skipped maintainer ${kind} holds through scheduled and recovery offers`, async () => {
    const h = pullHarness({ head: headA });
    await withExactReviewAdmissionHarness(h, async () => {
      const number = 171259;
      const key = `${repo}#${number}`;
      const makeDecision = kind === "issue" ? decision : pullDecision;
      await enqueue(h, "initial", makeDecision(number, "scheduled_hot_intake"));
      const tuple = await claimOnce(h, number);
      const completed = await post(h, "/complete", {
        ...tuple,
        outcome: "success",
        lifecycle_terminal_disposition: "policy_noop",
        review_hold: "maintainer_request_required",
      });
      assert.equal(completed.status, 200, JSON.stringify(completed.body));
      assert.equal(completed.body.review_hold, "maintainer_request_required");
      assert.equal((await queueState(h)).items[key]!.state, "parked");
      for (const lane of [
        "scheduled_hot_intake",
        "scheduled_normal_backfill",
        "failed_review_shard_recovery",
      ]) {
        const repeat = await enqueue(h, lane, makeDecision(number, lane));
        assert.equal(repeat.deduped, true);
        assert.equal(repeat.dedupe_reason, "maintainer_request_required");
        await h.queue.alarm();
      }
      assert.equal(h.dispatched.length, 1, "no additional run is dispatched");
      const snapshot = await stats(h);
      const projected = publicExactReviewQueueProjection(snapshot, new Set([repo]));
      assert.equal(projected.lanes.review.parked_reasons.maintainer_request_required, 1);
      assert.equal(projected.lanes.review.parked_reasons.unknown, 0);
      const bay = exactReviewQueueBayProjectionFromStats(
        queueCensus({ items: (await queueState(h)).items }),
      );
      assert.equal(bay.total, 0, "a skipped review is not active work");

      const requested = await enqueue(
        h,
        "requested",
        makeDecision(number, "re_review", {
          commandStatusMarker: `<!-- clawsweeper-command-status:${number}:re_review:token -->`,
        }),
      );
      assert.equal(requested.queued, true);
      const requestTuple = await claimOnce(h, number);
      const commandCompletion = await post(h, "/complete", {
        ...requestTuple,
        outcome: "success",
        review_hold: "maintainer_request_required",
      });
      assert.equal(commandCompletion.status, 200);
      assert.equal(
        commandCompletion.body.review_hold,
        undefined,
        "command work cannot inherit the hold",
      );
      assert.equal(h.dispatched.length, 2);
    });
  });
}

test("automatic work by a private org member is held before dispatch", async () => {
  // GitHub shows a private org member to the App as CONTRIBUTOR; repository
  // permission decides, as in the runner admission check.
  const authors: Record<number, string> = { 172600: "private-member", 172601: "outside-author" };
  const permissionReads: string[] = [];
  const h = createExactReviewAdmissionHarness(
    (_targetRepo, itemNumber) =>
      jsonResponse({
        state: "open",
        title: "A PR",
        body: "",
        locked: false,
        labels: [],
        draft: false,
        author_association: "CONTRIBUTOR",
        user: { login: authors[itemNumber] },
        head: { sha: headA },
        base: { sha: headB },
        updated_at: "2026-10-14T22:37:43Z",
      }),
    {
      maxConcurrent: "2",
      targetPermission: (_targetRepo, author) => {
        permissionReads.push(author);
        return jsonResponse({ permission: author === "private-member" ? "admin" : "read" });
      },
    },
  );
  await withExactReviewAdmissionHarness(h, async () => {
    await enqueue(h, "member-opened", pullDecision(172600, "opened"));
    await enqueue(h, "outside-opened", pullDecision(172601, "opened"));
    await h.queue.alarm();
    assert.deepEqual(
      h.dispatched.map((payload) => payload.client_payload.item_number),
      [172601],
    );
    const held = (await queueState(h)).items[`${repo}#172600`]!;
    assert.equal(held.state, "parked");
    assert.equal(held.parkedReason, "maintainer_request_required");
    const repeat = await enqueue(
      h,
      "member-scheduled",
      pullDecision(172600, "scheduled_hot_intake"),
    );
    assert.equal(repeat.dedupe_reason, "maintainer_request_required");
    await h.queue.alarm();
    assert.equal(h.dispatched.length, 1);
    assert.deepEqual(permissionReads.sort(), ["outside-author", "private-member"]);
  });
});

test("an older-head dead letter on a maintainer PR recovers into the maintainer hold", async () => {
  // Production: openclaw/openclaw-enterprise#856 kept a workflow-cancelled
  // older-head dead letter open forever. Supersession needed a review at the
  // live head, which a maintainer-authored PR gets only on explicit request.
  const number = 172700;
  const key = `${repo}#${number}`;
  const h = createExactReviewAdmissionHarness(() =>
    jsonResponse({
      state: "open",
      title: "A PR",
      body: "",
      locked: false,
      labels: [],
      draft: false,
      author_association: "MEMBER",
      user: { login: "member" },
      created_at: "2026-10-01T00:00:00Z",
      head: { sha: headB },
      base: { sha: "c".repeat(40) },
      updated_at: "2026-10-07T02:00:00Z",
    }),
  );
  await withExactReviewAdmissionHarness(h, async () => {
    const publication = leasedExactReviewPublicationItem(number, `${number}0`);
    const producer = pullDecision(number, "synchronize", { sourceHeadSha: headA });
    Object.assign(publication.decision.publication.producerDecision, producer);
    Object.assign(publication.decision, { itemKind: "pull_request", sourceEvent: "pull_request" });
    Object.assign(publication, { attempts: 2, publicationFailureAttempts: 2 });
    await h.storage.put("exact-review-queue", {
      deliveries: {},
      items: { [publication.key]: publication },
    });
    const failed = await post(h, "/complete", {
      lease_id: publication.leaseId,
      item_key: publication.key,
      lease_revision: publication.leaseRevision,
      claim_generation: publication.claimGeneration,
      run_id: publication.claimedRunId,
      run_attempt: publication.claimedRunAttempt,
      outcome: "failure",
      completion_kind: "permanent_failure",
      reason_code: "invalid_artifact",
    });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    const listed = await post(h, "/dead-letters/list", { limit: 10 });
    const id = listed.body.dead_letters[0].dead_letter_id as string;
    const recovered = await post(h, "/dead-letters/recover-fresh", {
      ids: [id],
      idempotency_key: `operator:${number}`,
      inventory_fingerprint: deadLetterFingerprint([id]),
      recovery_aliases: [{ id, aliases: [key] }],
      recovery_targets: [{ id, target: key, source_head_sha: headB }],
    });
    assert.equal(recovered.body.recovered, 1, JSON.stringify(recovered.body));
    assert.deepEqual((await post(h, "/dead-letters/list", { limit: 10 })).body.dead_letters, []);

    await h.queue.alarm();
    const held = (await queueState(h)).items[key]!;
    assert.equal(held.state, "parked");
    assert.equal(held.parkedReason, "maintainer_request_required");
    assert.equal(held.decision.sourceHeadSha, headB);
    assert.equal(h.dispatched.length, 0);
  });
});

test("a maintainer hold is released once the live item no longer requires a request", async () => {
  const live = { created_at: "2026-10-01T00:00:00Z" };
  const h = createExactReviewAdmissionHarness(() =>
    jsonResponse({
      state: "open",
      title: "A PR",
      body: "",
      locked: false,
      labels: [],
      draft: false,
      author_association: "MEMBER",
      user: { login: "member" },
      created_at: live.created_at,
      head: { sha: headA },
      base: { sha: headB },
      updated_at: "2026-10-15T04:52:26Z",
    }),
  );
  const realNow = Date.now;
  let now = Date.parse("2026-10-15T05:00:00Z");
  Date.now = () => now;
  try {
    await withExactReviewAdmissionHarness(h, async () => {
      const key = `${repo}#172813`;
      await enqueue(h, "member-ready", pullDecision(172813, "ready_for_review"));
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key]!.parkedReason, "maintainer_request_required");
      // The periodic parked check keeps a hold that still applies.
      now += 6 * 60_000;
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key]!.state, "parked");
      assert.equal(h.dispatched.length, 0);
      // A rule change (here, the item counts as created after the cutover) releases it.
      live.created_at = "2026-10-15T04:52:06Z";
      now += 6 * 60_000;
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key]!.state, "pending");
      await h.queue.alarm();
      assert.deepEqual(
        h.dispatched.map((payload) => payload.client_payload.item_number),
        [172813],
      );
    });
  } finally {
    Date.now = realNow;
  }
});

test("new organic input releases a maintainer hold and is not lost during completion", async () => {
  const live = { head: headA, labels: [] as string[] };
  const h = pullHarness(live);
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 171204;
    const key = `${repo}#${number}`;
    await enqueue(h, "initial", pullDecision(number, "scheduled_hot_intake"));
    await completeHeld(h, number, "maintainer_request_required");
    live.labels = ["clawsweeper:autofix"];
    const source = {
      sourceHeadSha: headA,
      sourceHeadVerified: true,
      sourceAuthoritySeq: 2,
      sourceUpdatedAt: "2030-01-01T00:00:00Z",
    };
    const optedIn = await enqueue(
      h,
      "opted-in",
      pullDecision(number, "labeled", { ...source, supersedesInProgress: true }),
    );
    assert.equal(optedIn.queued, true);
    assert.equal((await queueState(h)).items[key]!.parkedReason, undefined);
    const tuple = await claimOnce(h, number);
    await enqueue(
      h,
      "edited",
      pullDecision(number, "edited", {
        ...source,
        sourceAuthoritySeq: 3,
        sourceUpdatedAt: "2030-01-01T00:01:00Z",
      }),
    );
    const completed = await post(h, "/complete", {
      ...tuple,
      outcome: "success",
      review_hold: "maintainer_request_required",
    });
    assert.equal(completed.status, 200);
    assert.notEqual((await queueState(h)).items[key]?.parkedReason, "maintainer_request_required");
  });
});

test("an oversized PR holds on its head until a push or reconciliation releases it", async () => {
  const live = { head: headA };
  const h = pullHarness(live);
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 119055;
    const key = `${repo}#${number}`;
    const offer = (lane: string, delivery: string) =>
      enqueue(h, delivery, pullDecision(number, lane, { sourceUpdatedAt: "2026-10-04T22:10:32Z" }));

    assert.equal((await offer("scheduled_hot_intake", "hot-1")).queued, true);
    const completed = await completeHeld(h, number, "oversized_pull_request");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    const held = (await queueState(h)).items[key]!;
    assert.equal(held.parkedReason, "oversized_pull_request");
    assert.equal(held.decision.sourceHeadSha, headA, "the hold pins the scheduled-bound head");

    // ClawSweeper's own lease-comment writes move updated_at; scheduled
    // offers carrying that newer timestamp still dedupe.
    for (const [index, lane] of ["scheduled_normal_backfill", "scheduled_hot_intake"].entries()) {
      const repeat = await enqueue(
        h,
        `repeat-${index}`,
        pullDecision(number, lane, { sourceUpdatedAt: `2026-10-04T22:2${index}:00Z` }),
      );
      assert.equal(repeat.dedupe_reason, "oversized_pull_request");
    }
    await h.queue.alarm();
    assert.equal(h.dispatched.length, 1);

    // Unchanged source identity is not recoverable by the parked reconciler.
    const listed = await post(h, "/parked-reviews/list", { limit: 10 });
    const row = listed.body.parked_reviews.find(
      (entry: { item_key: string }) => entry.item_key === key,
    );
    assert.equal(row.parked_reason, "oversized_pull_request");
    const unchanged = await post(h, "/parked-reviews/recover-fresh", {
      idempotency_key: "unchanged",
      items: [row],
    });
    assert.equal(unchanged.body.unchanged, 1);

    // A pushed head makes the parked terminal check drop the stale hold.
    live.head = headB;
    const state = await queueState(h);
    state.items[key]!.parkedTerminalCheckedAt = 0;
    await h.storage.put("exact-review-queue", state);
    await h.queue.alarm();
    assert.equal((await queueState(h)).items[key], undefined);
    assert.equal((await offer("scheduled_hot_intake", "hot-after-push")).queued, true);
  });
});

test("direct publication holds an oversized diff through edits until a push", async () => {
  const live = { head: headA };
  const h = pullHarness(live);
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 119056;
    const key = `${repo}#${number}`;
    const edit = (seq: number, digest: string) =>
      pullDecision(number, "edited", {
        sourceHeadSha: live.head,
        sourceBaseSha: "c".repeat(40),
        sourceHeadVerified: true,
        sourceIsDraft: true,
        sourceContentRevision: digest.repeat(64),
        sourceAuthoritySeq: seq,
        supersedesInProgress: true,
      });
    await enqueue(h, "original", edit(1, "a"));
    const tuple = await claimOnce(h, number);
    const revision = tuple.lease_revision!;
    const content = `---\npull_head_sha: ${headA}\nclose_reason: oversized_pull_request\n---\n`;
    const payload = prepareDirectPublicationPayload({
      revision,
      sourceSha: "e".repeat(40),
      lifecycle: { kind: "guarded_open" },
      plan: prepareStateMutationPlan({
        identity: { itemKey: key, revision, claimGeneration: tuple.claim_generation },
        operations: [{ path: `records/openclaw-openclaw/items/${number}.md`, content }],
      }),
    });
    const publication = await post(h, "/publication-results", payload);
    assert.equal(publication.body.accepted, true, JSON.stringify(publication.body));
    const completed = await post(h, "/complete", {
      ...tuple,
      outcome: "success",
      completion_kind: "published",
      reason_code: "publication_applied",
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    for (const seq of [2, 3]) {
      const digest = seq === 2 ? "b" : "a";
      const response = await enqueue(h, `edit-${seq}`, edit(seq, digest));
      assert.equal(response.dedupe_reason, "oversized_pull_request");
      const held = (await queueState(h)).items[key]!;
      assert.equal(held.decision.sourceContentRevision, digest.repeat(64));
    }
    live.head = headB;
    const synchronize = await enqueue(h, "synchronize", {
      ...edit(4, "a"),
      sourceAction: "synchronize",
      sourceUpdatedAt: "2026-10-05T00:00:00Z",
    });
    assert.equal(synchronize.queued, true);
    const released = (await queueState(h)).items[key]!;
    assert.equal(released.state, "pending");
    assert.equal(released.decision.sourceHeadSha, headB);
    await completeHeld(h, number, "oversized_pull_request");
    const exempt = await enqueue(h, "exempt", { ...edit(5, "c"), sourceSizeExempt: true });
    assert.equal(exempt.queued, true);
  });
});

for (const kind of ["issue", "pull_request"] as const) {
  test(`a scheduled ${kind} skipped for a security finding holds until new input`, async () => {
    const live = { head: headA };
    const h = pullHarness(live);
    await withExactReviewAdmissionHarness(h, async () => {
      const number = kind === "issue" ? 127090 : 127091;
      const key = `${repo}#${number}`;
      const makeDecision = kind === "issue" ? decision : pullDecision;
      await enqueue(h, "hot-1", makeDecision(number, "scheduled_hot_intake"));
      const tuple = await claimOnce(h, number);
      const completed = await post(h, "/complete", {
        ...tuple,
        outcome: "success",
        lifecycle_terminal_disposition: "policy_noop",
        review_hold: "security_review_hold",
      });
      assert.equal(completed.status, 200, JSON.stringify(completed.body));
      assert.equal(completed.body.review_hold, "security_review_hold");
      const held = (await queueState(h)).items[key]!;
      assert.equal(held.state, "parked");
      assert.equal(held.parkedReason, "security_review_hold");
      if (kind === "pull_request") assert.equal(held.decision.sourceHeadSha, headA);

      for (const lane of [
        "scheduled_hot_intake",
        "scheduled_normal_backfill",
        "failed_review_shard_recovery",
      ]) {
        const repeat = await enqueue(h, `repeat-${lane}`, makeDecision(number, lane));
        assert.equal(repeat.deduped, true);
        assert.equal(repeat.dedupe_reason, "security_review_hold");
        await h.queue.alarm();
      }
      assert.equal(h.dispatched.length, 1, "scheduled offers claim no further runs");
      const projected = publicExactReviewQueueProjection(await stats(h), new Set([repo]));
      assert.equal(projected.lanes.review.parked_reasons.security_review_hold, 1);
      assert.equal(projected.lanes.review.parked_reasons.unknown, 0);

      // New input releases the hold: a pushed head for a PR, an edit for an issue.
      if (kind === "pull_request") live.head = headB;
      const organic = await enqueue(
        h,
        "organic",
        kind === "pull_request"
          ? pullDecision(number, "synchronize", {
              supersedesInProgress: true,
              sourceHeadSha: headB,
              sourceHeadVerified: true,
              sourceAuthoritySeq: 2,
              sourceUpdatedAt: "2026-12-12T00:00:00Z",
            })
          : decision(number, "edited", { supersedesInProgress: true }),
      );
      assert.equal(organic.queued, true);
      const released = (await queueState(h)).items[key]!;
      assert.equal(released.state, "pending");
      assert.equal(released.parkedReason, undefined);
    });
  });
}

test("a security hold never holds command work", async () => {
  const h = pullHarness({ head: headA });
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 135522;
    await enqueue(
      h,
      "command",
      pullDecision(number, "re_review", {
        commandStatusMarker: `<!-- clawsweeper-command-status:${number}:re_review:token -->`,
      }),
    );
    const completed = await completeHeld(h, number, "security_review_hold");
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.review_hold, undefined);
    assert.notEqual(
      (await queueState(h)).items[`${repo}#${number}`]?.parkedReason,
      "security_review_hold",
    );
  });
});

test("holds retain live-bound PRs but not command work or input that arrived during the lease", async () => {
  const live = { locked: true, updatedAt: "2026-09-09T02:17:31Z" };
  const h = lockedIssueHarness(live);
  await withExactReviewAdmissionHarness(h, async () => {
    const command = 40088;
    await enqueue(
      h,
      "command",
      decision(command, "re_review", {
        commandStatusMarker: `<!-- clawsweeper-command-status:${command}:re_review:token -->`,
      }),
    );
    const commandCompletion = await completeHeld(h, command, "locked_conversation");
    assert.equal(commandCompletion.status, 200, JSON.stringify(commandCompletion.body));
    assert.equal(commandCompletion.body.review_hold, undefined);
    assert.notEqual(
      (await queueState(h)).items[`${repo}#${command}`]?.parkedReason,
      "locked_conversation",
      "command context keeps its own lifecycle",
    );

    const unpinned = 38283;
    await enqueue(h, "unpinned", pullDecision(unpinned, "opened"));
    const unpinnedCompletion = await completeHeld(h, unpinned, "oversized_pull_request");
    assert.equal(unpinnedCompletion.status, 200, JSON.stringify(unpinnedCompletion.body));
    const bound = (await queueState(h)).items[`${repo}#${unpinned}`]!;
    assert.equal(bound.decision.sourceHeadSha, headA);
    assert.equal(bound.parkedReason, "oversized_pull_request");

    const raced = 84599;
    await enqueue(h, "raced", decision(raced, "scheduled_normal_backfill"));
    const tuple = await claimOnce(h, raced);
    await enqueue(h, "raced-edit", decision(raced, "edited", { supersedesInProgress: false }));
    const completed = await post(h, "/complete", {
      ...tuple,
      outcome: "success",
      review_hold: "locked_conversation",
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.notEqual(
      (await queueState(h)).items[`${repo}#${raced}`]?.parkedReason,
      "locked_conversation",
      "an edit during the lease is a real change",
    );
  });
});

test("completion rejects malformed or non-terminal holds", async () => {
  const h = lockedIssueHarness({ locked: true, updatedAt: "2026-09-09T02:17:31Z" });
  await withExactReviewAdmissionHarness(h, async () => {
    const number = 101716;
    await enqueue(h, "normal", decision(number, "scheduled_normal_backfill"));
    const tuple = await claimOnce(h, number);
    for (const [body, error] of [
      [{ outcome: "success", review_hold: "closed" }, "invalid_review_hold"],
      [
        { outcome: "failure", review_hold: "locked_conversation" },
        "review_hold_without_terminal_success",
      ],
      [
        { outcome: "success", requeue_latest: true, review_hold: "locked_conversation" },
        "review_hold_without_terminal_success",
      ],
    ] as const) {
      const rejected = await post(h, "/complete", { ...tuple, ...body });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error, error);
    }
    const accepted = await post(h, "/complete", {
      ...tuple,
      outcome: "success",
      review_hold: "locked_conversation",
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  });
});

test("a canonical completed issue review retires only the maintainer park; a fresh scheduled offer owns the review", async () => {
  const number = 172814;
  const key = repo + "#" + number;
  const h = createExactReviewAdmissionHarness(() =>
    jsonResponse({
      number,
      state: "open",
      locked: false,
      labels: ["maintainer"],
      assignees: [{ login: "owner" }],
      created_at: "2026-10-01T00:00:00Z",
    }),
  );
  const realNow = Date.now;
  let now = Date.parse("2026-12-11T05:00:00Z");
  Date.now = () => now;
  try {
    await withExactReviewAdmissionHarness(h, async () => {
      const forged = await post(h, "/enqueue", {
        delivery_id: "forged",
        decision: decision(number, "scheduled_normal_backfill", {
          priorIssueReviewAt: "2026-10-02T00:00:00Z",
          publicationPolicy: "record_comment_only",
        }),
      });
      assert.equal(forged.status, 400);
      await enqueue(h, "opened", decision(number, "opened"));
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key]?.parkedReason, "maintainer_request_required");
      now += 6 * 60_000;
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key]?.state, "parked");
      const report = [
        "---",
        "repository: " + repo,
        "number: " + number,
        "type: issue",
        "reviewed_at: 2026-10-02T00:00:00Z",
        "review_status: complete",
        "local_checkout_access: verified",
        "local_checkout_access_source: runner_preflight_v1",
        "decision: keep_open",
        "---",
        "",
      ].join("\n");
      const recorded = await post(h, "/records/tuples", {
        deliveryId: "tuple-legacy-issue",
        key: "openclaw-openclaw/" + number,
        operations: ["items", "closed", "plans", "decision-packets"].map((section) => ({
          path:
            "records/openclaw-openclaw/" +
            section +
            "/" +
            number +
            (section === "decision-packets" ? ".json" : ".md"),
          expectedDigest: null,
          ...(section === "items" ? { contentBase64: Buffer.from(report).toString("base64") } : {}),
        })),
      });
      assert.equal(recorded.status, 202, JSON.stringify(recorded.body));
      now += 6 * 60_000;
      await h.queue.alarm();
      assert.equal((await queueState(h)).items[key], undefined);
      assert.equal(h.dispatched.length, 0, "retiring the obsolete hold is not a dispatch");
      assert.equal(
        (await enqueue(h, "fresh", decision(number, "scheduled_normal_backfill"))).queued,
        true,
      );
      const tuple = await claimOnce(h, number);
      const item = (await queueState(h)).items[key]!;
      assert.equal(item.leaseDecision?.publicationPolicy, "record_comment_only");
      assert.equal(item.leaseDecision?.priorIssueReviewAt, "2026-10-02T00:00:00Z");
      assert.ok(tuple.claim_generation);
    });
  } finally {
    Date.now = realNow;
  }
});
