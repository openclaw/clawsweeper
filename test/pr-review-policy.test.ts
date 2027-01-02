import assert from "node:assert/strict";
import test from "node:test";
import { isCompletedPullRequestReview } from "../src/pr-review-policy.ts";
import {
  ExactReviewDirectPublicationStore,
  validateCanonicalRecordTupleMutation,
  validateDirectPublicationPlan,
  type DirectPublicationLifecycleKind,
} from "../dashboard/exact-review-direct-publication.ts";
import {
  buildExactReviewQueueRequest,
  createExactReviewAdmissionHarness,
  jsonResponse,
  MemoryDurableStorage,
  withExactReviewAdmissionHarness,
} from "./dashboard-worker-harness.ts";
import {
  EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER,
  type ExactReviewQueueState,
} from "../dashboard/exact-review-queue.ts";
import { createReviewPlanningInventory } from "../dist/clawsweeper-review-planning-inventory.js";
import type { ExistingReview, Item } from "../src/clawsweeper-types.ts";

const repo = "openclaw/gogcli";
const key = `${repo}#42`;
const start = Date.parse("2030-01-01T00:00:00Z");
const minute = 60_000;
const report = (status = "complete", kind = "pull_request") =>
  `---\ntype: ${kind}\nreview_status: ${status}\nreviewed_at: 2030-01-01T00:00:00Z\nlocal_checkout_access: verified\nlocal_checkout_access_source: runner_preflight_v1\n---\nReview.\n`;

async function publish(
  storage: MemoryDurableStorage,
  revision: number,
  content: string | null,
  lifecycle: DirectPublicationLifecycleKind = "router",
  targetRepo = repo,
  number = 42,
) {
  const store = new ExactReviewDirectPublicationStore(storage);
  store.ensureSchemaSync();
  const key = `${targetRepo}#${number}`;
  const plan = await validateDirectPublicationPlan({
    canonicalTargetKey: key,
    fenceKey: key,
    revision,
    identity: { canonicalTargetKey: key, fenceKey: key, revision, claimGeneration: 1 },
    operations: [
      {
        path: `records/${targetRepo.replace("/", "-")}/items/${number}.md`,
        mode: "100644",
        deleted: content === null,
        bytes: content === null ? 0 : Buffer.byteLength(content),
        ...(content === null ? {} : { contentBase64: Buffer.from(content).toString("base64") }),
      },
    ],
    totalBytes: content === null ? 0 : Buffer.byteLength(content),
    lifecycle: { kind: lifecycle },
  });
  assert.equal(store.accept(plan, Date.now()).outcome, "accepted");
  return store;
}

test("only a verified completed PR answer consumes the automatic review", () => {
  assert.equal(isCompletedPullRequestReview(report()), true);
  assert.equal(isCompletedPullRequestReview(report("failed")), false);
  assert.equal(isCompletedPullRequestReview(report("complete", "issue")), false);
  assert.equal(
    isCompletedPullRequestReview(report().replace("runner_preflight_v1", "unknown")),
    false,
  );
  assert.equal(
    isCompletedPullRequestReview(report().replace("2030-01-01T00:00:00Z", "unknown")),
    false,
  );
});

test("scheduler offers changed complete-looking reports so the durable queue can decide eligibility", () => {
  const inventory = createReviewPlanningInventory({ targetRepo: () => repo } as never);
  const item = {
    repo,
    number: 42,
    kind: "pull_request",
    labels: [],
    updatedAt: new Date(start).toISOString(),
  } as unknown as Item;
  const review = {
    reviewStatus: "complete",
    reviewedAt: "2026-01-01T00:00:00Z",
    reviewPolicy: "old-policy",
  } as ExistingReview;
  const index = { byKey: new Map([[key, review]]) };
  assert.equal(
    inventory.dueCandidate(item, "/nonexistent", start, "new-policy", index)?.item.number,
    42,
  );
  assert.equal(
    inventory.reviewBackfillCandidate(item, "/nonexistent", start, "new-policy", 0, index),
    null,
  );
});

test("completed answer survives failed replacement, deletion, restart and legacy seeding", async () => {
  const storage = new MemoryDurableStorage();
  await publish(storage, 1, report());
  // Simulate an upgrade from canonical reports without the additive latch.
  storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
  await publish(storage, 2, report("failed"));
  await publish(storage, 3, null);
  const restarted = new ExactReviewDirectPublicationStore(storage);
  restarted.ensureSchemaSync();
  assert.equal(restarted.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
});

test("stale-source completion and failed attempts leave the first answer available", async () => {
  const storage = new MemoryDurableStorage();
  let store = await publish(storage, 1, report(), "requeue");
  assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
  store = await publish(storage, 2, report("failed"));
  assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
  store = await publish(storage, 3, report());
  assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
});

test("archive and reopen preserve completion provenance, including legacy records", async () => {
  for (const lifecycle of ["router", "requeue"] as const) {
    for (const legacy of [false, true]) {
      const storage = new MemoryDurableStorage();
      const store = await publish(storage, 1, report(), lifecycle);
      if (legacy) storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
      for (const section of ["closed", "items"] as const) {
        const content =
          section === "closed" ? report() : report().replace("complete", "stale_reopened");
        const mutation = await validateCanonicalRecordTupleMutation({
          deliveryId: `reconcile-${section}`,
          key: "openclaw-gogcli/42",
          operations: (["items", "closed", "plans", "decision-packets"] as const).map((part) => ({
            path: `records/openclaw-gogcli/${part}/42.${part === "decision-packets" ? "json" : "md"}`,
            expectedDigest: store.readCanonical("openclaw-gogcli", part, 42)?.digest ?? null,
            ...(part === section ? { contentBase64: Buffer.from(content).toString("base64") } : {}),
          })),
        });
        store.acceptCanonicalTupleMutation(mutation, Date.now());
        assert.equal(
          store.hasCompletedPullRequestReview("openclaw-gogcli", 42),
          lifecycle === "router",
        );
      }
      await publish(storage, 4, report());
      assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
    }
  }
});

test("legacy stale-source reports stay unanswered when their publication receipt is pruned", async () => {
  for (const pruneFirst of [false, true]) {
    const storage = new MemoryDurableStorage();
    const store = await publish(storage, 1, report(), "requeue");
    storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
    if (pruneFirst) store.pruneTerminalSync(Date.now() + 8 * 24 * 60 * minute);
    assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
    store.pruneTerminalSync(Date.now() + 8 * 24 * 60 * minute);
    assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
    await publish(storage, 2, report());
    assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
  }
});

test("pre-upgrade missing provenance and unverified reports do not consume the first answer", async () => {
  for (const lifecycle of ["router", "requeue"] as const) {
    const storage = new MemoryDurableStorage();
    await publish(storage, 1, report(), lifecycle);
    // State left by the old seven-day pruning implementation, before the
    // completion table existed. Do not run the candidate's preserving hook.
    storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
    storage.sql.exec("DELETE FROM exact_review_direct_publication_plans");
    const restarted = new ExactReviewDirectPublicationStore(storage);
    restarted.ensureSchemaSync();
    assert.equal(restarted.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
  }
  const storage = new MemoryDurableStorage();
  const store = await publish(storage, 1, report().replace("runner_preflight_v1", "unknown"));
  storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
  assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), false);
  await publish(storage, 2, report());
  assert.equal(store.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
});

test("first post-upgrade pruning records a valid legacy answer before deleting its receipt", async () => {
  const storage = new MemoryDurableStorage();
  await publish(storage, 1, report());
  storage.sql.exec("DELETE FROM exact_review_pull_request_answers");
  const upgraded = new ExactReviewDirectPublicationStore(storage);
  upgraded.ensureSchemaSync();
  upgraded.pruneTerminalSync(Date.now() + 8 * 24 * 60 * minute);
  assert.equal(upgraded.list().length, 0);
  assert.equal(upgraded.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
  await publish(storage, 2, report("failed"));
  assert.equal(upgraded.hasCompletedPullRequestReview("openclaw-gogcli", 42), true);
});

function pull() {
  return {
    state: "open",
    title: "A PR",
    body: "Original body",
    locked: false,
    labels: [] as string[],
    head: { sha: "a".repeat(40) },
    base: { sha: "b".repeat(40) },
    draft: false,
    updated_at: new Date(start).toISOString(),
  };
}

test("initial PRs, including automation-labeled PRs, wait ten quiet minutes and coalesce source changes", async () => {
  for (const labels of [[], ["clawsweeper:autofix"], ["clawsweeper:automerge"]]) {
    const live = pull();
    live.labels = labels;
    const h = createExactReviewAdmissionHarness(() => jsonResponse(live), {
      env: { EXACT_REVIEW_INITIAL_PR_QUIET_MS: String(10 * minute) },
    });
    const realNow = Date.now;
    let now = start;
    Date.now = () => now;
    await withExactReviewAdmissionHarness(h, async () => {
      try {
        const state = async () =>
          (await h.storage.get("exact-review-queue")) as ExactReviewQueueState;
        const enqueue = async (id: string, head = live.head.sha) => {
          const response = await h.queue.fetch(
            buildExactReviewQueueRequest(
              id,
              42,
              id === "open" ? "opened" : "synchronize",
              "pull_request",
              repo,
              {
                sourceHeadSha: head,
                sourceHeadVerified: true,
                sourceAuthoritySeq: now - start + 1,
                sourceUpdatedAt: new Date(now).toISOString(),
              },
            ),
          );
          assert.equal(response.status, 202);
        };
        await enqueue("open");
        await h.queue.alarm();
        assert.equal(h.dispatched.length, 0);
        assert.equal((await state()).items[key].nextAttemptAt, start + 10 * minute);
        now += 8 * minute;
        await enqueue("push-b", "c".repeat(40));
        now += minute;
        await enqueue("revert-a");
        await h.queue.alarm();
        assert.equal(h.dispatched.length, 0);
        assert.equal((await state()).items[key].nextAttemptAt, now + 10 * minute);
        now += 10 * minute;
        live.body = "Changed without a webhook";
        live.updated_at = new Date(now).toISOString();
        await h.queue.alarm();
        assert.equal(h.dispatched.length, 0);
        assert.equal((await state()).items[key].nextAttemptAt, now + 10 * minute);
        // A comment updates GitHub's broad timestamp but must not restart quiet.
        now += 10 * minute;
        live.updated_at = new Date(now).toISOString();
        await h.queue.alarm();
        assert.equal(h.dispatched.length, 1);
        assert.equal((await state()).items[key].leaseDecision?.sourceHeadSha, live.head.sha);
      } finally {
        Date.now = realNow;
      }
    });
  }
});

test("completed PR rejects webhook and scheduled repeats, even with automation labels, but allows explicit work", async (t) => {
  const observations: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (message: string, fact: Record<string, unknown>) => {
    if (message === "exact_review_queue_fact") observations.push(fact);
  });
  for (const action of [
    "synchronize",
    "scheduled_hot_intake",
    "scheduled_normal_backfill",
    "manual_explicit_review",
    "clawsweeper:autofix",
    "clawsweeper:automerge",
  ]) {
    const live = pull();
    if (action.startsWith("clawsweeper:")) live.labels = [action];
    const h = createExactReviewAdmissionHarness(() => jsonResponse(live), {
      env: { EXACT_REVIEW_MANUAL_PUBLICATION_ENABLED: "1" },
    });
    await withExactReviewAdmissionHarness(h, async () => {
      observations.length = 0;
      await publish(h.storage, 1, report());
      // Signed scheduled intake stores its disposition on the delivery receipt
      // so a lost response replays the same answer.
      const request = () => {
        const queued = buildExactReviewQueueRequest(
          `repeat-${action}`,
          42,
          action.startsWith("clawsweeper:") ? "synchronize" : action,
          "pull_request",
          repo,
          action === "manual_explicit_review" ? { publicationPolicy: "record_comment_only" } : {},
        );
        queued.headers.set(EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER, "f".repeat(64));
        return queued;
      };
      const response = await h.queue.fetch(request());
      assert.equal(response.status, 202);
      const body = (await response.json()) as { dedupe_reason?: string };
      if (action === "manual_explicit_review") {
        assert.equal(body.dedupe_reason, undefined);
      } else {
        assert.equal(body.dedupe_reason, "review_request_required");
        assert.equal(observations.at(-1)?.disposition, "deduped");
        const firstDeliveryHash = observations.at(-1)?.delivery_hash;
        const replay = (await (await h.queue.fetch(request())).json()) as {
          deduped?: boolean;
          dedupe_reason?: string;
        };
        assert.equal(replay.deduped, true);
        if (action.startsWith("scheduled_")) {
          assert.equal(replay.dedupe_reason, "review_request_required");
        }
        assert.equal(
          observations.at(-1)?.disposition,
          action.startsWith("scheduled_") ? "replayed" : "deduped",
        );
        assert.equal(observations.at(-1)?.delivery_hash, firstDeliveryHash);
        assert.equal(h.dispatched.length, 0);
      }
    });
  }
});

test("scheduled maintenance retries an interrupted push across pages without dispatching work", async () => {
  const target = "openclaw/openclaw",
    original = "a".repeat(40),
    pushed = "b".repeat(40);
  const content = report().replace(
    "type: pull_request",
    `type: pull_request\ndecision: keep_open\nreview_comment_id: 42\npull_head_sha: ${original}`,
  );
  const h = createExactReviewAdmissionHarness(() => jsonResponse(pull()));
  await withExactReviewAdmissionHarness(h, async () => {
    const pending = async (completed?: unknown, interrupted?: unknown) =>
      (
        await h.queue.fetch(
          new Request("https://queue/github-read-model/pending-comment-sync", {
            method: "POST",
            body: JSON.stringify({ repository: target, completed, interrupted }),
          }),
        )
      ).json();
    const synchronize = (number: number, head: string, delivery: string, sequence: number) =>
      h.queue.fetch(
        buildExactReviewQueueRequest(delivery, number, "synchronize", "pull_request", target, {
          sourceHeadSha: head,
          sourceHeadVerified: true,
          sourceAuthoritySeq: sequence,
        }),
      );
    for (const number of [41, 42]) await publish(h.storage, 1, content, "router", target, number);
    await synchronize(41, original, "same", 1);
    assert.deepEqual(await pending(), { ok: true, pending: [] });
    assert.equal(h.dispatched.length, 0);
    const first = { number: 41, head: pushed, delivery: "push-a" };
    const second = { number: 42, head: pushed, delivery: "push-b" };
    for (const { number, head, delivery } of [first, first, second]) {
      assert.equal((await synchronize(number, head, delivery, number === 41 ? 3 : 2)).status, 202);
    }
    const page = { ok: true, pending: [second, first] };
    assert.deepEqual(await pending(), page);
    for (let number = 43; number <= 81; number++) {
      await publish(h.storage, 1, content, "router", target, number);
      await synchronize(number, number === 81 ? pushed : original, "push-" + number, 1);
    }
    assert.deepEqual(await pending(), page);
    const last = { number: 81, head: pushed, delivery: "push-81" };
    await pending([second], first);
    assert.deepEqual(await pending(), { ok: true, pending: [first, last] });
    const next = { ...first, delivery: "new-push-a" };
    await synchronize(next.number, next.head, next.delivery, 4);
    await synchronize(first.number, "c".repeat(40), "late-a", 3);
    assert.deepEqual(await pending([first, last]), { ok: true });
    assert.deepEqual(await pending(), { ok: true, pending: [next] });
    await publish(
      h.storage,
      2,
      content.replace(
        "decision: keep_open",
        `decision: keep_open\ncurrent_pull_head_sha: ${pushed}`,
      ),
      "router",
      target,
      first.number,
    );
    assert.deepEqual(await pending(), { ok: true, pending: [] });
    assert.deepEqual(
      ((await h.storage.get("exact-review-queue")) as ExactReviewQueueState).items,
      {},
    );
    assert.deepEqual(h.dispatched, []);
  });
});

for (const scenario of ["partial page", "wrapped page", "deferred suffix"] as const) {
  test(`maintenance retains unfinished pushes after a ${scenario}`, async () => {
    const target = "openclaw/openclaw";
    const head = "b".repeat(40);
    const content = report().replace(
      "type: pull_request",
      `type: pull_request\ndecision: keep_open\nreview_comment_id: 42\npull_head_sha: ${"a".repeat(40)}`,
    );
    const h = createExactReviewAdmissionHarness(() => jsonResponse(pull()));
    await withExactReviewAdmissionHarness(h, async () => {
      const pending = async (completed?: unknown, interrupted?: unknown) =>
        (
          await h.queue.fetch(
            new Request("https://queue/github-read-model/pending-comment-sync", {
              method: "POST",
              body: JSON.stringify({ repository: target, completed, interrupted }),
            }),
          )
        ).json();
      const push = (number: number) =>
        h.queue.fetch(
          buildExactReviewQueueRequest(
            `push-${number}`,
            number,
            "synchronize",
            "pull_request",
            target,
            { sourceHeadSha: head, sourceHeadVerified: true, sourceAuthoritySeq: number },
          ),
        );
      const numbers =
        scenario === "partial page"
          ? Array.from({ length: 41 }, (_, index) => 100 + index)
          : [120, 121, 122, 140];
      for (const number of numbers) await publish(h.storage, 1, content, "router", target, number);
      let expected: number[];
      if (scenario === "partial page") {
        for (const number of numbers) await push(number);
        const first = await pending();
        assert.deepEqual(
          first.pending.map((entry: { number: number }) => entry.number),
          Array.from({ length: 40 }, (_, index) => 100 + index),
        );
        await pending(first.pending.slice(0, 4), first.pending[4]);
        expected = Array.from({ length: 37 }, (_, index) => 104 + index);
      } else {
        await h.storage.put("pending-comment-sync-cursor", "pending-comment-sync:139");
        for (const number of scenario === "wrapped page" ? [120, 121, 122] : [120, 140])
          await push(number);
        const first = await pending();
        assert.deepEqual(
          first.pending.map((entry: { number: number }) => entry.number),
          scenario === "wrapped page" ? [120, 121, 122] : [140],
        );
        if (scenario === "wrapped page") {
          await pending(first.pending.slice(0, 1), first.pending[1]);
          await push(140);
          expected = [121, 122, 140];
        } else {
          await pending([]);
          expected = [120, 140];
        }
      }
      const resumed = await pending();
      assert.deepEqual(
        resumed.pending.map((entry: { number: number }) => entry.number),
        expected,
      );
      await pending(resumed.pending);
      assert.deepEqual(await pending(), { ok: true, pending: [] });
      assert.deepEqual(h.dispatched, []);
    });
  });
}

test("queued automatic PR is suppressed if its first answer arrives before dispatch", async () => {
  const h = createExactReviewAdmissionHarness(() => jsonResponse(pull()));
  await withExactReviewAdmissionHarness(h, async () => {
    await h.queue.fetch(
      buildExactReviewQueueRequest("before-answer", 42, "opened", "pull_request", repo),
    );
    await publish(h.storage, 1, report());
    await h.queue.alarm();
    assert.equal(h.dispatched.length, 0);
    assert.equal(
      ((await h.storage.get("exact-review-queue")) as ExactReviewQueueState).items[key],
      undefined,
    );
  });
});

test("rejecting an answered automatic lease preserves a newer explicit request", async () => {
  const h = createExactReviewAdmissionHarness(() => jsonResponse(pull()));
  await withExactReviewAdmissionHarness(h, async () => {
    await h.queue.fetch(buildExactReviewQueueRequest("auto", 42, "opened", "pull_request", repo));
    await h.queue.alarm();
    const state = async () => (await h.storage.get("exact-review-queue")) as ExactReviewQueueState;
    const old = (await state()).items[key];
    assert.equal(old.state, "dispatching");
    const commandStatusMarker = "<!-- clawsweeper-command-status:42:re_review:requested -->";
    assert.equal(
      (
        await h.queue.fetch(
          buildExactReviewQueueRequest("requested", 42, "re_review", "pull_request", repo, {
            commandStatusMarker,
            statusCommentId: 9001,
          }),
        )
      ).status,
      202,
    );
    assert.ok((await state()).items[key].revision > old.revision);
    await publish(h.storage, 1, report());
    const claim = await h.queue.fetch(
      new Request("https://queue/claim", {
        method: "POST",
        body: JSON.stringify({
          item_key: key,
          lease_id: old.leaseId,
          lease_revision: old.leaseRevision,
          run_id: "100",
          run_attempt: 1,
        }),
      }),
    );
    assert.equal(claim.status, 409);
    assert.equal((await state()).items[key].state, "pending");
    assert.equal((await state()).items[key].decision.commandStatusMarker, commandStatusMarker);
    await h.queue.alarm();
    const next = (await state()).items[key];
    assert.equal(next.state, "dispatching");
    assert.notEqual(next.leaseId, old.leaseId);
    assert.equal(
      (
        await h.queue.fetch(
          new Request("https://queue/claim", {
            method: "POST",
            body: JSON.stringify({
              item_key: key,
              lease_id: next.leaseId,
              lease_revision: next.leaseRevision,
              run_id: "101",
              run_attempt: 1,
            }),
          }),
        )
      ).status,
      200,
    );
  });
});
