import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import type { TestContext } from "node:test";
import { keylessCommentRouter } from "./helpers/keyless-comment-router.ts";

import {
  EXACT_REVIEW_COMMAND_RECEIPT_RETENTION_MS,
  ExactReviewCommandIntakeStore,
} from "../dashboard/exact-review-command-intake.ts";
import {
  convergeCommandAcknowledgement,
  type ExactReviewQueueState,
} from "../dashboard/exact-review-queue.ts";
import {
  directReReviewIntake,
  validateDirectReReviewIntake,
} from "../src/repair/direct-re-review-admission.ts";
import { exactReviewSourceRevisionMaterial } from "../dashboard/exact-review-source-revision.ts";
import {
  assert,
  commandAcknowledgementState,
  ExactReviewQueue,
  ExactReviewLifecycleProjectionStore,
  MemoryKv,
  MemoryDurableNamespace,
  MemoryDurableStorage,
  stateAppendQueueRequest,
  test,
  worker,
} from "./dashboard-worker-harness.ts";

const COMMAND_BODY = "@clawsweeper re-review\n\nPlease check the current head.";
const COMMAND_UPDATED_AT = "2026-08-12T16:25:26Z";
const COMMAND_COMMENT_ID = 9_001;
const ITEM_NUMBER = 42;
const HEAD_SHA = "a".repeat(40);
const REVIEW_SOURCE = {
  number: ITEM_NUMBER,
  title: "Controlled intake item",
  body: "Controlled body",
  labels: [],
  locked: false,
  base: { sha: "b".repeat(40) },
  draft: false,
};

test("command intake migrations, watermarks, receipts, and revisions stay idempotent", () => {
  const storage = new MemoryDurableStorage();
  const store = new ExactReviewCommandIntakeStore(storage);
  store.ensureSchemaSync();
  const first = intakeFixture({ updatedAt: "2026-08-12T16:25:26Z", body: COMMAND_BODY });
  const second = intakeFixture({
    updatedAt: "2026-08-12T16:25:27Z",
    body: `${COMMAND_BODY}\nOne more detail.`,
  });
  const now = Date.parse("2026-08-12T16:30:00Z");

  assert.deepEqual(store.admit(first, now), {
    accepted: true,
    deduped: false,
    commandVersionId: first.commandVersionId,
  });
  assert.deepEqual(store.admit(first, now + 1), {
    accepted: true,
    deduped: true,
    commandVersionId: first.commandVersionId,
  });
  assert.equal(store.admit(second, now + 2)?.accepted, true);
  assert.deepEqual(
    store.due(now + 2).map((record) => record.intake.commandVersionId),
    [second.commandVersionId],
  );
  assert.equal(receiptOutcome(storage, first.commandVersionId), "superseded");
  assert.equal(receiptOutcome(storage, second.commandVersionId), "pending");

  const due = store.due(now + 2)[0]!;
  store.defer(due, now + 2, "rate_limited");
  const nextAttemptAt = store.nextAttemptAt();
  assert.ok(nextAttemptAt !== null && nextAttemptAt >= now + 2 + 15_000);
  assert.ok(nextAttemptAt !== null && nextAttemptAt <= now + 2 + 15 * 60_000);
  assert.equal(store.allocateItemRevision("openclaw/openclaw#42", 1, 0, 0), 1);
  assert.equal(store.allocateItemRevision("openclaw/openclaw#42", 1, 0, 0), 2);
  assert.deepEqual(
    Array.from(
      storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('exact_review_command_intakes', 'exact_review_command_receipts', 'exact_review_command_watermarks', 'exact_review_item_revisions') ORDER BY name",
      ),
      (row) => row.name,
    ),
    [
      "exact_review_command_intakes",
      "exact_review_command_receipts",
      "exact_review_command_watermarks",
      "exact_review_item_revisions",
    ],
  );
});

test("command receipt pruning keeps pending and newer terminal receipts at the retention boundary", () => {
  const storage = new MemoryDurableStorage();
  const store = new ExactReviewCommandIntakeStore(storage);
  store.ensureSchemaSync();
  const now = Date.parse("2026-08-12T16:30:00Z");
  const cutoff = now - EXACT_REVIEW_COMMAND_RECEIPT_RETENTION_MS;
  for (const outcome of ["pending", "completed", "rejected", "superseded"]) {
    for (const offset of [-1, 0, 1]) {
      storage.sql.exec(
        `INSERT INTO exact_review_command_receipts
           (command_version_id, source_comment_key, outcome, observed_at)
         VALUES (?, ?, ?, ?)`,
        `${outcome}:${offset}`,
        "openclaw/openclaw:9001",
        outcome,
        cutoff + offset,
      );
    }
  }

  store.pruneTerminalReceipts(now);
  assert.deepEqual(
    Array.from(
      storage.sql.exec(
        "SELECT command_version_id FROM exact_review_command_receipts ORDER BY command_version_id",
      ),
      (row) => row.command_version_id,
    ),
    ["completed:1", "pending:-1", "pending:0", "pending:1", "rejected:1", "superseded:1"],
  );
  // Repeated pruning does not defer cleanup of a newly expired receipt.
  store.pruneTerminalReceipts(now + 1);
  assert.deepEqual(
    Array.from(
      storage.sql.exec(
        "SELECT command_version_id FROM exact_review_command_receipts ORDER BY command_version_id",
      ),
      (row) => row.command_version_id,
    ),
    ["pending:-1", "pending:0", "pending:1"],
  );
});

test("signed command intake rejects nonpublic visibility before storing command content", async () => {
  for (const outcome of ["terminal", "retryable"] as const) {
    const storage = new MemoryDurableStorage();
    const retryAt = Date.now() + 60_000;
    let probes = 0;
    const queue = new ExactReviewQueue(
      { storage },
      {
        hostedPublicTargetProbe: async () => {
          probes += 1;
          return { outcome, retryAt };
        },
      },
    );
    const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
    const body = JSON.stringify(intake);
    const secret = "synthetic-intake-proof";
    const response = await worker.fetch(
      new Request("https://clawsweeper.openclaw.ai/internal/exact-review/command-intake", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-clawsweeper-exact-review-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
        },
        body,
      }),
      {
        CLAWSWEEPER_WEBHOOK_SECRET: secret,
        EXACT_REVIEW_QUEUE: new MemoryDurableNamespace(queue),
      },
    );
    assert.equal(response.status, outcome === "terminal" ? 422 : 503);
    assert.equal(probes, 1);
    if (outcome === "retryable") assert.ok(Number(response.headers.get("retry-after")) > 0);
    for (const table of [
      "exact_review_command_intakes",
      "exact_review_command_receipts",
      "exact_review_command_watermarks",
      "exact_review_item_revisions",
    ]) {
      assert.equal(
        Number(Array.from(storage.sql.exec(`SELECT COUNT(*) AS count FROM ${table}`))[0]?.count),
        0,
        table,
      );
    }
    assert.equal(await storage.getAlarm(), null);
  }
});

test("admitted public commands recheck visibility before consuming credentials", async () => {
  const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
  const request = () =>
    new Request("https://clawsweeper-exact-review-queue/command-intake", {
      method: "POST",
      body: JSON.stringify(intake),
    });

  const terminalStorage = new MemoryDurableStorage();
  let terminalPublic = true;
  const terminalQueue = new ExactReviewQueue(
    { storage: terminalStorage },
    { hostedPublicTargetProbe: async () => (terminalPublic ? "public" : "terminal") },
  );
  const terminalAccepted = await terminalQueue.fetch(request());
  assert.equal(terminalAccepted.status, 202);
  assert.equal((await terminalAccepted.json()).accepted, true);
  assert.equal(commandReceiptOutcome(terminalStorage), "pending");
  terminalPublic = false;
  await terminalQueue.alarm();
  assert.equal(commandReceipt(terminalStorage)?.outcome, "rejected");
  assert.equal(commandReceipt(terminalStorage)?.detail, "private_target_unsupported");
  terminalPublic = true;
  const terminalRedelivery = await terminalQueue.fetch(request());
  assert.equal(terminalRedelivery.status, 202);
  assert.deepEqual(await terminalRedelivery.json(), {
    ok: true,
    accepted: false,
    reason: "private_target_unsupported",
    command_version_id: intake.commandVersionId,
  });

  const transientStorage = new MemoryDurableStorage();
  let transientPublic = true;
  let probes = 0;
  const transientQueue = new ExactReviewQueue(
    { storage: transientStorage },
    {
      hostedPublicTargetProbe: async () => {
        probes += 1;
        return transientPublic ? "public" : "retryable";
      },
    },
  );
  const transientAccepted = await transientQueue.fetch(request());
  assert.equal(transientAccepted.status, 202);
  assert.equal((await transientAccepted.json()).accepted, true);
  transientPublic = false;
  for (let attempts = 1; attempts < 16; attempts += 1) {
    transientStorage.sql.exec(
      "UPDATE exact_review_command_intakes SET next_attempt_at = 0 WHERE command_version_id = ?",
      intake.commandVersionId,
    );
    await transientQueue.alarm();
    assert.equal(commandReceiptOutcome(transientStorage), "pending");
    assert.equal(commandIntakeAttempts(transientStorage, intake.commandVersionId), attempts);
  }
  transientStorage.sql.exec(
    "UPDATE exact_review_command_intakes SET next_attempt_at = 0 WHERE command_version_id = ?",
    intake.commandVersionId,
  );
  await transientQueue.alarm();
  assert.equal(probes, 17);
  assert.equal(commandReceipt(transientStorage)?.outcome, "rejected");
  assert.equal(commandReceipt(transientStorage)?.detail, "target_visibility_unverified_exhausted");
  assert.equal(commandIntakeRecord(transientStorage, intake.commandVersionId), null);
  transientPublic = true;
  const transientRedelivery = await transientQueue.fetch(request());
  assert.equal(transientRedelivery.status, 202);
  assert.deepEqual(await transientRedelivery.json(), {
    ok: true,
    accepted: false,
    reason: "target_visibility_unverified_exhausted",
    command_version_id: intake.commandVersionId,
  });
});

test("command intake accepts a hosted target while raw.githubusercontent.com is down", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 503 });
  try {
    const storage = new MemoryDurableStorage();
    const queue = new ExactReviewQueue(
      { storage },
      { hostedTargetPredicate: undefined, hostedPublicTargetProbe: async () => "public" },
    );
    const submit = (targetRepo: string) =>
      queue.fetch(
        new Request("https://clawsweeper-exact-review-queue/command-intake", {
          method: "POST",
          body: JSON.stringify(
            intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY, targetRepo }),
          ),
        }),
      );
    const accepted = await submit("openclaw/openclaw");
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).accepted, true);
    for (const denied of ["openclaw/clawsweeper-state", "outside/public-repo"]) {
      assert.equal((await submit(denied)).status, 422, denied);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("command intake rejects an ineligible hosted target before durable intake", async () => {
  const storage = new MemoryDurableStorage();
  let visibilityProbes = 0;
  const queue = new ExactReviewQueue(
    { storage },
    {
      hostedTargetPredicate: () => false,
      hostedPublicTargetProbe: async () => {
        visibilityProbes += 1;
        return "public";
      },
    },
  );
  const intake = intakeFixture({
    updatedAt: COMMAND_UPDATED_AT,
    body: COMMAND_BODY,
    targetRepo: "outside/public-repo",
  });
  const response = await queue.fetch(
    new Request("https://clawsweeper-exact-review-queue/command-intake", {
      method: "POST",
      body: JSON.stringify(intake),
    }),
  );

  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: "private_target_unsupported" });
  assert.equal(visibilityProbes, 0);
  assert.equal(
    Number(
      Array.from(storage.sql.exec("SELECT COUNT(*) AS count FROM exact_review_command_intakes"))[0]
        ?.count ?? 0,
    ),
    0,
  );
  assert.equal(
    Number(
      Array.from(storage.sql.exec("SELECT COUNT(*) AS count FROM exact_review_command_receipts"))[0]
        ?.count ?? 0,
    ),
    0,
  );
});

test("Worker forwards its eligibility fact without a second queue lookup", async () => {
  const storage = new MemoryDurableStorage();
  const queue = new ExactReviewQueue(
    { storage },
    {
      hostedTargetPredicate: () => {
        throw new Error("queue repeated hosted target eligibility lookup");
      },
    },
  );
  const namespace = new MemoryDurableNamespace(queue);
  const intake = intakeFixture({
    updatedAt: COMMAND_UPDATED_AT,
    body: COMMAND_BODY,
    targetRepo: "partner/configured-repo",
  });
  const body = JSON.stringify(intake);
  const secret = "prepared-hosted-target-secret";
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  let workerEligibilityChecks = 0;

  const response = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/internal/exact-review/command-intake", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-clawsweeper-exact-review-signature": signature,
      },
      body,
    }),
    {
      CLAWSWEEPER_WEBHOOK_SECRET: secret,
      EXACT_REVIEW_QUEUE: namespace,
      hostedTargetPredicate: () => {
        workerEligibilityChecks += 1;
        return true;
      },
    },
  );

  assert.equal(response.status, 202);
  assert.equal((await response.json()).accepted, true);
  assert.equal(workerEligibilityChecks, 1);
  assert.equal(
    Number(
      Array.from(storage.sql.exec("SELECT COUNT(*) AS count FROM exact_review_command_intakes"))[0]
        ?.count ?? 0,
    ),
    1,
  );
});

test("a verified same-timestamp edit fences an older receipt before enqueue effects", () => {
  const storage = new MemoryDurableStorage();
  const store = new ExactReviewCommandIntakeStore(storage);
  store.ensureSchemaSync();
  const now = Date.parse("2026-08-12T16:30:00Z");
  const first = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
  const edited = intakeFixture({
    updatedAt: COMMAND_UPDATED_AT,
    body: `${COMMAND_BODY}\nEdited in the same timestamp tick.`,
  });
  assert.equal(store.admit(first, now)?.accepted, true);
  const firstRecord = store.due(now)[0]!;
  assert.equal(store.markVerified(firstRecord, now + 1), true);
  const verifiedFirst = {
    ...first.decision,
    sourceCommentVerified: true as const,
    sourceHeadSha: HEAD_SHA,
    sourceHeadVerified: true as const,
    sourceAuthoritySeq: 1,
  };
  store.advance(first.commandVersionId, "enqueue_pending", now + 1, verifiedFirst);
  assert.equal(store.admit(edited, now + 2)?.accepted, true);
  const editedRecord = store
    .due(now + 2)
    .find((record) => record.intake.commandVersionId === edited.commandVersionId)!;
  assert.equal(store.markVerified(editedRecord, now + 3), true);

  assert.equal(receiptOutcome(storage, first.commandVersionId), "superseded");
  assert.equal(store.isCurrent({ ...firstRecord, stage: "enqueue_pending" }), false);
  assert.deepEqual(
    store.due(now + 3).map((record) => record.intake.commandVersionId),
    [edited.commandVersionId],
  );
});

test("durable command intake survives target throttling before queue admission", async (t) => {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());

  await assert.rejects(
    mainEquivalentOldCommandPath(fixture.origin),
    /old command dispatch failed: 403/,
  );
  assert.equal(fixture.acknowledgements.length, 1);
  assert.equal(fixture.durableIntakes, 0);

  fixture.acknowledgements.length = 0;
  const storage = new MemoryDurableStorage();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const env = {
    GITHUB_API_URL: fixture.origin,
    CLAWSWEEPER_WEBHOOK_SECRET: "command-intake-test-secret",
    CLAWSWEEPER_APP_CLIENT_ID: "Iv23command-intake-test",
    CLAWSWEEPER_APP_PRIVATE_KEY: privateKey,
    EXACT_REVIEW_DISPATCH_DEBOUNCE_MS: "0",
  };
  const queue = new ExactReviewQueue({ storage }, env);
  const namespace = new MemoryDurableNamespace(queue);
  const payload = commandWebhookPayload();
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET)
    .update(body)
    .digest("hex")}`;

  const accepted = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "delivery-command-1",
        "x-hub-signature-256": signature,
      },
      body,
    }),
    { ...env, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), {
    ok: true,
    accepted: true,
    deduped: false,
    command_version_id: commandVersionId(),
  });
  assert.equal(fixture.acknowledgements.length, 0);

  fixture.throttleSourceComment = true;
  await queue.alarm();
  assert.equal(fixture.sourceCommentReads, 1);
  assert.equal(fixture.acknowledgements.length, 0);
  assert.equal(commandReceiptOutcome(storage), "pending");

  const deferred = Array.from(
    storage.sql.exec(
      "SELECT next_attempt_at FROM exact_review_command_intakes WHERE command_version_id = ?",
      commandVersionId(),
    ),
  )[0];
  const throttledState = (await storage.get("exact-review-queue")) as {
    dispatcher?: { githubCredentialCircuits?: Record<string, { retryAt: number }> };
  };
  const targetCircuit =
    throttledState.dispatcher?.githubCredentialCircuits?.["target_app:openclaw"];
  assert.ok(targetCircuit);
  assert.ok(Number(deferred?.next_attempt_at) > targetCircuit.retryAt);
  assert.ok(Number(deferred?.next_attempt_at) <= targetCircuit.retryAt + 30_000);

  fixture.throttleSourceComment = false;
  storage.sql.exec("UPDATE exact_review_command_intakes SET next_attempt_at = 0");
  const state = (await storage.get("exact-review-queue")) as {
    dispatcher?: { githubCredentialCircuits?: Record<string, { retryAt: number }> };
  };
  for (const circuit of Object.values(state.dispatcher?.githubCredentialCircuits || {})) {
    circuit.retryAt = 0;
  }
  await storage.put("exact-review-queue", state);
  await queue.alarm();

  const queued = (await storage.get("exact-review-queue")) as {
    items: Record<string, { decision: Record<string, unknown> }>;
  };
  const item = queued.items[`openclaw/openclaw#${ITEM_NUMBER}`];
  assert.ok(item, JSON.stringify({ queued, receipt: commandReceipt(storage) }));
  assert.equal(item.decision.sourceDeliveryId, commandVersionId());
  assert.equal(item.decision.sourceHeadSha, HEAD_SHA);
  assert.equal(item.decision.sourceCommentVerified, true);
  assert.equal(item.decision.sourceBaseSha, REVIEW_SOURCE.base.sha);
  assert.equal(item.decision.sourceIsDraft, false);
  assert.equal(
    item.decision.sourceContentRevision,
    createHash("sha256")
      .update(JSON.stringify(exactReviewSourceRevisionMaterial(REVIEW_SOURCE)))
      .digest("hex"),
  );
  assert.equal(commandReceiptOutcome(storage), "completed");
  assert.equal(fixture.acknowledgements.length, 1);
  assert.match(
    fixture.acknowledgements[0]!.body,
    /clawsweeper-command-status:42:re_review:command-/,
  );
  assert.equal(fixture.reactions, 1);

  const redelivery = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "delivery-command-1-redelivery",
        "x-hub-signature-256": signature,
      },
      body,
    }),
    { ...env, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(redelivery.status, 202);
  assert.equal((await redelivery.json()).deduped, true);
  assert.equal(fixture.acknowledgements.length, 1);
});

async function startCommandIntakeFixture(t: TestContext) {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());
  const storage = new MemoryDurableStorage();
  const statusStore = new MemoryKv();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const env = {
    GITHUB_API_URL: fixture.origin,
    CLAWSWEEPER_WEBHOOK_SECRET: "bay-journey-command-intake-test-secret",
    CLAWSWEEPER_APP_CLIENT_ID: "Iv23bay-journey-command-intake-test",
    CLAWSWEEPER_APP_PRIVATE_KEY: privateKey,
    EXACT_REVIEW_DISPATCH_DEBOUNCE_MS: "0",
    STATUS_STORE: statusStore,
  };
  const queue = new ExactReviewQueue({ storage }, env);
  return { fixture, storage, env, queue };
}

test("edits with the same review focus keep the original re-review and its receipt", async (t) => {
  const { fixture: github, storage, queue } = await startCommandIntakeFixture(t);
  const submit = async (body: string, updatedAt: string) => {
    github.sourceCommentBody = body;
    github.sourceCommentUpdatedAt = updatedAt;
    const intake = intakeFixture({ body, updatedAt });
    const response = await queue.fetch(stateAppendQueueRequest("/command-intake", intake));
    assert.equal(response.status, 202);
    await queue.alarm();
    return intake.decision;
  };
  const command = "@clawsweeper re-review";
  const original = await submit(command + "\n", COMMAND_UPDATED_AT);
  const [receipt] = github.acknowledgements;

  await submit(command, "2026-08-12T16:25:45Z");
  await submit(command, "2026-08-12T16:25:46Z");
  await submit(`Corrected commit.\n\n${command}`, "2026-08-12T16:25:47Z");
  const focus = command + " check retries";
  github.permissionStatus = 403;
  await submit(focus, "2026-08-12T16:25:48Z");
  github.permissionStatus = 200;
  assert.deepEqual(github.acknowledgements, [receipt]);
  const state = (await storage.get("exact-review-queue")) as ExactReviewQueueState;
  const queued = state.items["openclaw/openclaw#42"];
  assert.equal(queued.decision.sourceDeliveryId, original.sourceDeliveryId);

  github.failAcknowledgement = true;
  const changed = await submit(focus, "2026-08-12T16:26:00Z");
  assert.deepEqual(github.acknowledgements, [receipt]);
  github.failAcknowledgement = false;
  await submit(`Updated context.\n\n${focus}\n`, "2026-08-12T16:26:10Z");
  await queue.alarm();
  assert.deepEqual(
    github.acknowledgements.map((ack) => ack.body.split("\n")[1]),
    [original.commandStatusMarker, changed.commandStatusMarker],
  );
  const restored = await submit(command, "2026-08-12T16:26:15Z");
  assert.ok(github.acknowledgements.some((ack) => ack.body.includes(restored.commandStatusMarker)));

  github.permissionStatus = 403;
  const legacy = await submit(focus, "2026-08-12T16:26:20Z");
  storage.sql.exec(
    "UPDATE exact_review_command_receipts SET detail = NULL WHERE command_version_id = ?",
    legacy.sourceDeliveryId,
  );
  github.permissionStatus = 200;
  const next = await submit(focus, "2026-08-12T16:26:25Z");
  assert.ok(github.acknowledgements.some((ack) => ack.body.includes(next.commandStatusMarker)));
});

test("hosted durable command intake deduplicates redelivery and records canonical acknowledgement", async (t) => {
  const { fixture, storage, env, queue } = await startCommandIntakeFixture(t);
  const lifecycle = new ExactReviewLifecycleProjectionStore(storage);
  const namespace = new MemoryDurableNamespace(queue);
  const payload = commandWebhookPayload();
  const commandAt = new Date(Date.now() - 120_000).toISOString();
  payload.comment.created_at = commandAt;
  payload.comment.updated_at = commandAt;
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET)
    .update(body)
    .digest("hex")}`;
  const commandDeliveryId = "github-command-delivery-1";
  const { STATUS_STORE: _statusStore, ...envWithoutStatusStore } = env;

  const accepted = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": commandDeliveryId,
        "x-hub-signature-256": signature,
      },
      body,
    }),
    { ...envWithoutStatusStore, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(accepted.status, 202);
  const redelivery = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "github-command-delivery-1-redelivery",
        "x-hub-signature-256": signature,
      },
      body,
    }),
    { ...env, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(redelivery.status, 202);
  const redeliveryResult = await redelivery.json();
  assert.equal(redeliveryResult.deduped, true);
  const intake = directReReviewIntake({
    targetRepo: "openclaw/openclaw",
    targetBranch: "main",
    itemNumber: ITEM_NUMBER,
    itemKind: "pull_request",
    installationId: 123,
    sourceCommentId: COMMAND_COMMENT_ID,
    sourceCommentUpdatedAt: commandAt,
    commandBodyDigest: createHash("sha256").update(COMMAND_BODY).digest("hex"),
    commandOrigin: "hosted_webhook",
    additionalPrompt: "",
  });
  assert.equal(
    commandIntakeRecord(storage, intake.commandVersionId)?.intake.commandVersionId,
    intake.commandVersionId,
  );

  fixture.sourceCommentUpdatedAt = commandAt;
  await queue.alarm();
  await queue.alarm();
  const queueState = (await storage.get("exact-review-queue")) as {
    items: Record<string, { key: string; revision: number }>;
  };
  const item = queueState.items[`openclaw/openclaw#${ITEM_NUMBER}`];
  assert.ok(item);
  const identity = {
    canonicalTargetKey: `openclaw/openclaw#${ITEM_NUMBER}`,
    fenceKey: item.key,
    revision: item.revision,
  };
  const projection = lifecycle.read(
    identity.canonicalTargetKey,
    identity.fenceKey,
    identity.revision,
  );
  assert.equal(projection?.admission.sourceDeliveryId, intake.commandVersionId);
  const completionCommentId = 90_002;
  lifecycle.recordCanonicalReceipt({
    ...identity,
    outcome: "accepted",
    receiptId: "canonical:fixture",
    observedAt: Date.parse(commandAt) + 1,
  });
  lifecycle.recordRouterReceipt({
    ...identity,
    outcome: "durable",
    receiptId: "router:fixture",
    observedAt: Date.parse(commandAt) + 2,
  });
  lifecycle.recordTerminalDisposition({
    ...identity,
    kind: "review_completed_routed",
    observedAt: Date.parse(commandAt) + 3,
  });
  const authorized = lifecycle.authorizeCommandAcknowledgement({
    ...identity,
    statusMarker: intake.decision.commandStatusMarker,
    statusCommentId: projection?.admission.statusCommentId ?? null,
    observedAt: Date.parse(commandAt) + 4,
  });
  assert.equal(authorized.allowed, true);

  const completedAt = new Date(Date.now() - 60_000).toISOString();
  const acknowledgementBody = JSON.stringify({
    canonical_target_key: identity.canonicalTargetKey,
    fence_key: identity.fenceKey,
    revision: identity.revision,
    status_marker: intake.decision.commandStatusMarker,
    ...(projection?.admission.statusCommentId
      ? { status_comment_id: projection.admission.statusCommentId }
      : {}),
    command_comment_id: COMMAND_COMMENT_ID,
    completion_comment_id: completionCommentId,
    completed_at: completedAt,
    observed_at: Date.now(),
  });
  const acknowledgementSignature = `sha256=${createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET)
    .update(acknowledgementBody)
    .digest("hex")}`;
  const acknowledgement = await worker.fetch(
    new Request(
      "https://clawsweeper.openclaw.ai/internal/exact-review/lifecycle/command-ack/observed",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-clawsweeper-exact-review-signature": acknowledgementSignature,
        },
        body: acknowledgementBody,
      },
    ),
    { ...env, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(acknowledgement.status, 200);
  assert.equal((await acknowledgement.json()).accepted, true);

  const completionBody = JSON.stringify({
    action: "edited",
    repository: payload.repository,
    issue: payload.issue,
    comment: {
      id: completionCommentId,
      body: [
        `<!-- clawsweeper-command-ack:${COMMAND_COMMENT_ID} -->`,
        intake.decision.commandStatusMarker,
        "<!-- clawsweeper-command-progress:start -->",
        "- State: Complete",
        "<!-- clawsweeper-command-progress:end -->",
      ].join("\n"),
      created_at: completedAt,
      updated_at: completedAt,
      user: { login: "clawsweeper[bot]" },
    },
  });
  const completionSignature = `sha256=${createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET)
    .update(completionBody)
    .digest("hex")}`;
  const completion = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "github-completion-delivery-1",
        "x-hub-signature-256": completionSignature,
      },
      body: completionBody,
    }),
    { ...env, EXACT_REVIEW_QUEUE: namespace },
    {},
  );
  assert.equal(completion.status, 202);
  assert.deepEqual(await completion.json(), {
    ok: true,
    accepted: false,
    reason: "recorded lifecycle acknowledgement",
  });

  assert.equal(
    commandAcknowledgementState(
      lifecycle.read(identity.canonicalTargetKey, identity.fenceKey, identity.revision)!,
    ),
    "observed",
  );
});

test("resumed enqueue refreshes authority and context without revisiting accepted reviews", async (t) => {
  for (const scenario of ["write", "revoked", "edited", "self", "effects"] as const) {
    await t.test(scenario, async (t) => {
      const fixture = await startGithubLoopback();
      t.after(() => fixture.close());
      fixture.sourceAuthor = scenario === "self" ? "contributor" : "requester";
      fixture.sourceAssociation = "OWNER";
      fixture.repositoryRole = "maintain";
      fixture.failAcknowledgement = scenario === "effects";
      const storage = new MemoryDurableStorage();
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      const queue = new ExactReviewQueue(
        { storage },
        {
          GITHUB_API_URL: fixture.origin,
          CLAWSWEEPER_APP_CLIENT_ID: "Iv23authority-fixture",
          CLAWSWEEPER_APP_PRIVATE_KEY: privateKey,
          EXACT_REVIEW_DISPATCH_DEBOUNCE_MS: "0",
        },
      );
      const fetchQueue = queue.fetch.bind(queue);
      let attempts = 0;
      queue.fetch = async (request) => {
        if (new URL(request.url).pathname === "/enqueue") {
          attempts += 1;
          if (attempts === 1 && scenario !== "effects")
            throw new Error("controlled pre-enqueue deferral");
        }
        return fetchQueue(request);
      };
      const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
      const admitted = await queue.fetch(
        new Request("https://queue/command-intake", {
          method: "POST",
          body: JSON.stringify(intake),
        }),
      );
      assert.equal(admitted.status, 202);
      await queue.alarm();
      assert.equal(
        commandIntakeRecord(storage, intake.commandVersionId)?.stage,
        scenario === "effects" ? "effects_pending" : "enqueue_pending",
      );
      const readsBefore = fixture.sourceCommentReads;
      const permissionBefore = fixture.permissionReads;
      fixture.repositoryRole = "write";
      fixture.repositoryPermission =
        scenario === "revoked" || scenario === "effects" ? "read" : "write";
      if (scenario === "edited") fixture.sourceCommentBody += " edited";
      if (scenario === "self") fixture.permissionStatus = 403;
      fixture.failAcknowledgement = false;
      storage.sql.exec("UPDATE exact_review_command_intakes SET next_attempt_at = 0");
      await queue.alarm();
      if (scenario === "revoked" || scenario === "edited") {
        assert.equal(attempts, 1, "rejected before a second enqueue");
        assert.equal(commandReceiptOutcome(storage), "rejected");
        assert.equal(fixture.acknowledgements.length, 0);
      } else {
        assert.equal(commandReceiptOutcome(storage), "completed");
        assert.equal(fixture.acknowledgements.length, 1);
        const state = (await storage.get("exact-review-queue")) as {
          items: Record<string, { decision: { additionalPrompt: string } }>;
        };
        const prompt = state.items["openclaw/openclaw#42"].decision.additionalPrompt;
        if (scenario === "self") assert.equal(prompt, "");
        else assert.match(prompt, /Reviewer context/);
      }
      if (scenario === "effects") {
        assert.equal(attempts, 1, "accepted enqueue is not repeated");
        assert.equal(fixture.sourceCommentReads, readsBefore);
        assert.equal(fixture.permissionReads, permissionBefore);
      } else assert.equal(fixture.sourceCommentReads, readsBefore + 1);
    });
  }
});

test("same-actor batch throttling preserves independently verified self-review", async (t) => {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());
  fixture.isPullRequest = false;
  fixture.permissionStatus = 403;
  fixture.permissionResponse = { message: "API rate limit exceeded" };
  fixture.extraSourceComments.push({
    ...commandWebhookPayload().comment,
    id: COMMAND_COMMENT_ID + 1,
    body: "@clawsweeper help",
    issue_url: `https://api.github.com/repos/openclaw/openclaw/issues/${ITEM_NUMBER}`,
  });
  const router = keylessCommentRouter(fixture.origin);
  t.after(() => router.close());
  const report = await router.run(
    { target_repo: "openclaw/openclaw", comment_id: COMMAND_COMMENT_ID, item_number: ITEM_NUMBER },
    {
      execute: false,
      commentIds: [COMMAND_COMMENT_ID, COMMAND_COMMENT_ID + 1],
    },
  );
  assert.equal(report.status, "deferred");
  assert.equal(report.operator_skip.reason, "github_throttled");
  const review = report.commands.find((command) => command.intent === "re_review");
  const help = report.commands.find((command) => command.intent === "help");
  assert.equal(review.status, "ready");
  assert.equal(review.author_readonly_authorized, true);
  assert.equal(review.maintainer_authorized, false);
  assert.equal(help.status, "waiting");
  assert.deepEqual(fixture.labelWrites, []);
});

test("direct admission rejects OWNER with unknown, mismatched or contradictory permission", async (t) => {
  for (const value of [
    { permission: "write" },
    { permission: "write", role_name: "maintain", user: { login: "other" } },
    { permission: "read", role_name: "admin", user: { login: "requester" } },
  ]) {
    const fixture = await startGithubLoopback();
    t.after(() => fixture.close());
    fixture.sourceAuthor = "requester";
    fixture.sourceAssociation = "OWNER";
    fixture.permissionResponse = value;
    const storage = new MemoryDurableStorage();
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const queue = new ExactReviewQueue(
      { storage },
      {
        GITHUB_API_URL: fixture.origin,
        CLAWSWEEPER_APP_CLIENT_ID: "Iv23authority-fixture",
        CLAWSWEEPER_APP_PRIVATE_KEY: privateKey,
      },
    );
    const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
    await queue.fetch(
      new Request("https://queue/command-intake", { method: "POST", body: JSON.stringify(intake) }),
    );
    await queue.alarm();
    assert.equal(commandReceipt(storage)?.detail, "requester_not_authorized");
    assert.equal(fixture.acknowledgements.length, 0);
    assert.equal(
      ((await storage.get("exact-review-queue")) as { items?: Record<string, unknown> })?.items?.[
        "openclaw/openclaw#42"
      ],
      undefined,
    );
  }
});

test("command acknowledgement ignores forged markers and paginates to the trusted receipt", async (t) => {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());
  const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
  const ackMarker = `<!-- clawsweeper-command-ack:${COMMAND_COMMENT_ID} -->`;
  fixture.seedAcknowledgement({
    id: 30_000,
    body: `${ackMarker}\n${intake.decision.commandStatusMarker}`,
    login: "contributor",
  });
  for (let index = 0; index < 99; index += 1) {
    fixture.seedAcknowledgement({
      id: 31_000 + index,
      body: `unrelated comment ${index}`,
      login: "contributor",
    });
  }
  fixture.seedAcknowledgement({
    id: 40_000,
    body: `${ackMarker}\n${intake.decision.commandStatusMarker}\nExact review queued.`,
    login: "clawsweeper[bot]",
  });

  const result = await convergeCommandAcknowledgement({
    env: { GITHUB_API_URL: fixture.origin },
    token: Promise.resolve("loopback-token"),
    decision: intake.decision,
    sourceCommentId: COMMAND_COMMENT_ID,
  });

  assert.equal(result, 40_000);
  assert.equal(fixture.acknowledgements.length, 101);
  assert.equal(
    fixture.acknowledgements.some((comment) => comment.id === 30_000),
    true,
  );
});

test("a new re-review removes only the bot's finished re-review comments", async (t) => {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());
  const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
  const bot = "clawsweeper[bot]";
  const progress = (command: number, state: string, item = ITEM_NUMBER) =>
    [
      `<!-- clawsweeper-command-ack:${command} -->`,
      `<!-- clawsweeper-command-status:${item}:re_review:command-${command} -->`,
      "<!-- clawsweeper-command-progress:start -->",
      "Re-review progress:",
      `- State: ${state}`,
      "<!-- clawsweeper-command-progress:end -->",
    ].join("\n");
  const review = `Codex review: passed.\n\n<!-- clawsweeper-review item=${ITEM_NUMBER} -->`;
  for (const [id, body, login] of [
    [101, review, bot],
    [102, progress(1, "Complete"), bot],
    [103, progress(2, "Superseded"), bot],
    [104, progress(3, "Review in progress"), bot],
    [105, progress(4, "Failed"), bot],
    [106, progress(5, "Complete"), "contributor"],
    [107, progress(6, "Complete", ITEM_NUMBER + 1), bot],
  ] as const) {
    fixture.seedAcknowledgement({ id, body, login });
  }

  const current = await convergeCommandAcknowledgement({
    env: { GITHUB_API_URL: fixture.origin },
    token: Promise.resolve("loopback-token"),
    decision: intake.decision,
    sourceCommentId: COMMAND_COMMENT_ID,
  });

  assert.deepEqual(
    fixture.acknowledgements.map((comment) => comment.id),
    [101, 104, 105, 106, 107, current],
  );
});

async function mainEquivalentOldCommandPath(origin: string) {
  const acknowledgement = await fetch(
    `${origin}/repos/openclaw/openclaw/issues/${ITEM_NUMBER}/comments`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "<!-- clawsweeper-command-ack:9001 -->\nrouter queued" }),
    },
  );
  assert.equal(acknowledgement.status, 201);
  const dispatch = await fetch(`${origin}/repos/openclaw/clawsweeper/dispatches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event_type: "clawsweeper_comment" }),
  });
  if (!dispatch.ok) throw new Error(`old command dispatch failed: ${dispatch.status}`);
}

function commandWebhookPayload() {
  return {
    action: "created",
    repository: {
      full_name: "openclaw/openclaw",
      default_branch: "main",
      private: false,
      archived: false,
      fork: false,
      has_issues: true,
    },
    installation: { id: 123 },
    issue: {
      number: ITEM_NUMBER,
      state: "open",
      user: { login: "contributor" },
      pull_request: { url: `https://api.github.com/repos/openclaw/openclaw/pulls/${ITEM_NUMBER}` },
    },
    comment: {
      id: COMMAND_COMMENT_ID,
      body: COMMAND_BODY,
      author_association: "CONTRIBUTOR",
      user: { login: "contributor" },
      created_at: COMMAND_UPDATED_AT,
      updated_at: COMMAND_UPDATED_AT,
      html_url: `https://github.com/openclaw/openclaw/pull/${ITEM_NUMBER}#issuecomment-${COMMAND_COMMENT_ID}`,
    },
  };
}

function commandVersionId() {
  const bodyDigest = createHash("sha256").update(COMMAND_BODY).digest("hex");
  return `command-${COMMAND_COMMENT_ID}-${Date.parse(COMMAND_UPDATED_AT).toString(36)}-${bodyDigest}`;
}

function intakeFixture(options: { updatedAt: string; body: string; targetRepo?: string }) {
  return directReReviewIntake({
    targetRepo: options.targetRepo ?? "openclaw/openclaw",
    targetBranch: "main",
    itemNumber: ITEM_NUMBER,
    itemKind: "pull_request",
    installationId: 123,
    sourceCommentId: COMMAND_COMMENT_ID,
    sourceCommentUpdatedAt: options.updatedAt,
    commandBodyDigest: createHash("sha256").update(options.body).digest("hex"),
    commandOrigin: "hosted_webhook",
    additionalPrompt: "",
  });
}

function commandReceiptOutcome(storage: MemoryDurableStorage) {
  return commandReceipt(storage)?.outcome;
}

function commandReceipt(storage: MemoryDurableStorage) {
  const row = Array.from(
    storage.sql.exec(
      "SELECT outcome, detail FROM exact_review_command_receipts WHERE command_version_id = ?",
      commandVersionId(),
    ),
  )[0];
  return row;
}

function commandIntakeRecord(storage: MemoryDurableStorage, commandVersion: string) {
  const row = Array.from(
    storage.sql.exec(
      "SELECT record_json FROM exact_review_command_intakes WHERE command_version_id = ?",
      commandVersion,
    ),
  )[0] as { record_json?: string } | undefined;
  return row?.record_json ? JSON.parse(row.record_json) : null;
}

function commandIntakeAttempts(storage: MemoryDurableStorage, commandVersion: string) {
  return Number(commandIntakeRecord(storage, commandVersion)?.attempts);
}

function receiptOutcome(storage: MemoryDurableStorage, commandVersion: string) {
  return Array.from(
    storage.sql.exec(
      "SELECT outcome FROM exact_review_command_receipts WHERE command_version_id = ?",
      commandVersion,
    ),
  )[0]?.outcome;
}

async function startGithubLoopback() {
  const acknowledgements: Array<{
    id: number;
    body: string;
    created_at: string;
    issue_url: string;
    user: { login: string };
  }> = [];
  let nextCommentId = 20_000;
  const state = {
    acknowledgements,
    durableIntakes: 0,
    throttleSourceComment: false,
    sourceCommentReads: 0,
    sourceCommentUpdatedAt: COMMAND_UPDATED_AT,
    sourceCommentBody: COMMAND_BODY,
    sourceAssociation: "CONTRIBUTOR",
    sourceAuthor: "contributor",
    repositoryPermission: "write",
    repositoryRole: "write",
    permissionResponse: undefined as unknown,
    permissionStatus: 200,
    permissionSequence: [] as unknown[],
    extraSourceComments: [] as Record<string, unknown>[],
    permissionReads: 0,
    isPullRequest: true,
    labels: [] as string[],
    labelWrites: [] as string[],
    defaultBranch: "main",
    dispatches: [] as Record<string, unknown>[],
    failAcknowledgement: false,
    failLabelAdd: false,
    reactions: 0,
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const body = await readJson(request);
    const extraComment = state.extraSourceComments.find(
      (comment) => url.pathname === `/repos/openclaw/openclaw/issues/comments/${comment.id}`,
    );
    if (extraComment) return sendJson(response, 200, extraComment);
    if (url.pathname === `/repos/openclaw/openclaw/issues/comments/${COMMAND_COMMENT_ID}`) {
      state.sourceCommentReads += 1;
      if (state.throttleSourceComment) {
        response.writeHead(403, {
          "content-type": "application/json",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
        });
        response.end(JSON.stringify({ message: "API rate limit exceeded for installation" }));
        return;
      }
      return sendJson(response, 200, {
        id: COMMAND_COMMENT_ID,
        ...commandWebhookPayload().comment,
        body: state.sourceCommentBody,
        author_association: state.sourceAssociation,
        user: { login: state.sourceAuthor },
        updated_at: state.sourceCommentUpdatedAt,
        issue_url: `https://api.github.com/repos/openclaw/openclaw/issues/${ITEM_NUMBER}`,
      });
    }
    if (url.pathname === `/repos/openclaw/openclaw/issues/${ITEM_NUMBER}`) {
      const { pull_request, ...issue } = commandWebhookPayload().issue;
      return sendJson(response, 200, {
        ...issue,
        title: "Controlled command item",
        body: "Controlled command body",
        labels: state.labels.map((name) => ({ name })),
        ...(state.isPullRequest ? { pull_request } : {}),
      });
    }
    if (
      url.pathname === `/repos/openclaw/openclaw/collaborators/${state.sourceAuthor}/permission`
    ) {
      state.permissionReads += 1;
      return sendJson(
        response,
        state.permissionStatus,
        state.permissionSequence.shift() ??
          state.permissionResponse ?? {
            permission: state.repositoryPermission,
            role_name:
              state.repositoryPermission === "write"
                ? state.repositoryRole
                : state.repositoryPermission,
            user: { login: state.sourceAuthor },
          },
      );
    }
    if (url.pathname === "/user") {
      return sendJson(response, 200, { login: "clawsweeper[bot]" });
    }
    if (url.pathname === "/repos/openclaw/openclaw/labels" && request.method === "POST") {
      return sendJson(response, 201, { name: body.name });
    }
    const labelPath = `/repos/openclaw/openclaw/issues/${ITEM_NUMBER}/labels`;
    if (url.pathname === labelPath && request.method === "POST") {
      if (state.failLabelAdd)
        return sendJson(response, 403, { message: "Resource not accessible by integration" });
      for (const label of body.labels as string[]) {
        state.labelWrites.push(`add:${label}`);
        if (!state.labels.includes(label)) state.labels.push(label);
      }
      return sendJson(
        response,
        200,
        state.labels.map((name) => ({ name })),
      );
    }
    if (url.pathname.startsWith(`${labelPath}/`) && request.method === "DELETE") {
      const label = decodeURIComponent(url.pathname.slice(labelPath.length + 1));
      state.labelWrites.push(`remove:${label}`);
      state.labels = state.labels.filter((name) => name !== label);
      return sendJson(
        response,
        200,
        state.labels.map((name) => ({ name })),
      );
    }
    if (url.pathname === `/repos/openclaw/openclaw/pulls/${ITEM_NUMBER}`) {
      return sendJson(response, 200, {
        ...REVIEW_SOURCE,
        user: { login: "contributor" },
        state: "open",
        updated_at: COMMAND_UPDATED_AT,
        head: { sha: HEAD_SHA },
      });
    }
    if (url.pathname === "/repos/openclaw/openclaw/installation") {
      return sendJson(response, 200, { id: 123 });
    }
    if (url.pathname === "/repos/openclaw/clawsweeper/installation") {
      return sendJson(response, 200, { id: 777 });
    }
    if (url.pathname === "/repos/openclaw/openclaw") {
      return sendJson(response, 200, {
        ...commandWebhookPayload().repository,
        default_branch: state.defaultBranch,
        visibility: "public",
      });
    }
    if (/^\/app\/installations\/(?:123|777)\/access_tokens$/.test(url.pathname)) {
      return sendJson(response, 201, { token: "loopback-token" });
    }
    if (url.pathname === `/repos/openclaw/openclaw/issues/${ITEM_NUMBER}/comments`) {
      if (request.method === "GET") {
        const page = Math.max(1, Number(url.searchParams.get("page") || 1));
        const perPage = Math.max(1, Number(url.searchParams.get("per_page") || 100));
        return sendJson(
          response,
          200,
          acknowledgements.slice((page - 1) * perPage, page * perPage),
        );
      }
      if (request.method === "POST") {
        if (state.failAcknowledgement) return sendJson(response, 403, { message: "locked" });
        const comment = {
          id: nextCommentId++,
          body: String(body.body || ""),
          created_at: new Date().toISOString(),
          issue_url: `https://api.github.com/repos/openclaw/openclaw/issues/${ITEM_NUMBER}`,
          user: { login: "clawsweeper[bot]" },
        };
        acknowledgements.push(comment);
        return sendJson(response, 201, comment);
      }
    }
    const acknowledgement = url.pathname.match(
      /^\/repos\/openclaw\/openclaw\/issues\/comments\/(\d+)$/,
    );
    if (acknowledgement) {
      const id = Number(acknowledgement[1]);
      const index = acknowledgements.findIndex((comment) => comment.id === id);
      if (request.method === "PATCH" && index >= 0) {
        acknowledgements[index] = { ...acknowledgements[index]!, body: String(body.body || "") };
        return sendJson(response, 200, acknowledgements[index]);
      }
      if (request.method === "DELETE" && index >= 0) {
        acknowledgements.splice(index, 1);
        response.writeHead(204).end();
        return;
      }
    }
    if (
      url.pathname === `/repos/openclaw/openclaw/issues/comments/${COMMAND_COMMENT_ID}/reactions`
    ) {
      state.reactions += 1;
      return sendJson(response, 201, { id: state.reactions, content: "eyes" });
    }
    if (url.pathname === "/repos/openclaw/clawsweeper/actions/workflows/sweep.yml") {
      return sendJson(response, 200, { state: "active" });
    }
    if (url.pathname === "/repos/openclaw/clawsweeper/dispatches") {
      state.dispatches.push(body);
      if (request.headers.authorization) {
        response.writeHead(204).end();
      } else {
        sendJson(response, 403, { message: "API rate limit exceeded for installation" });
      }
      return;
    }
    sendJson(response, 404, { message: `unhandled ${request.method} ${url.pathname}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return Object.assign(state, {
    origin: `http://127.0.0.1:${address.port}`,
    seedAcknowledgement: (comment: { id: number; body: string; login: string }) => {
      acknowledgements.push({
        id: comment.id,
        body: comment.body,
        created_at: new Date(comment.id).toISOString(),
        issue_url: `https://api.github.com/repos/openclaw/openclaw/issues/${ITEM_NUMBER}`,
        user: { login: comment.login },
      });
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  });
}

async function readJson(request: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString("utf8");
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

function sendJson(response: http.ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

test("command clients cannot provide server-derived review source identity", () => {
  const intake = intakeFixture({ updatedAt: COMMAND_UPDATED_AT, body: COMMAND_BODY });
  for (const [field, value] of [
    ["sourceContentRevision", "a".repeat(64)],
    ["sourceBaseSha", "b".repeat(40)],
    ["sourceIsDraft", false],
  ]) {
    assert.equal(
      validateDirectReReviewIntake({
        ...intake,
        decision: { ...intake.decision, [String(field)]: value },
      }),
      null,
    );
  }
});

test("keyless OIDC comment intake uses live authority and coalesces with the App webhook", async (t) => {
  const fixture = await startGithubLoopback();
  t.after(() => fixture.close());
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const storage = new MemoryDurableStorage();
  const env = {
    GITHUB_API_URL: fixture.origin,
    CLAWSWEEPER_WEBHOOK_SECRET: "synthetic-keyless-proof",
    CLAWSWEEPER_APP_CLIENT_ID: "synthetic-keyless-app",
    CLAWSWEEPER_APP_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS: "0",
    EXACT_REVIEW_DISPATCH_DEBOUNCE_MS: "0",
  };
  const queue = new ExactReviewQueue({ storage }, env);
  const bindings = { ...env, EXACT_REVIEW_QUEUE: new MemoryDurableNamespace(queue) };
  const endpoint = "https://clawsweeper.openclaw.ai/github/target-dispatch";
  const workflow = "openclaw/openclaw/.github/workflows/clawsweeper-dispatch.yml@refs/heads/main";
  const now = Math.floor(Date.now() / 1000);
  const token = (overrides: Record<string, unknown> = {}) => {
    const encoded = [
      { alg: "RS256", kid: "keyless-proof" },
      {
        iss: "https://token.actions.githubusercontent.com",
        aud: endpoint,
        repository: "openclaw/openclaw",
        repository_id: "4242",
        event_name: "issue_comment",
        ref: "refs/heads/main",
        workflow_ref: workflow,
        job_workflow_ref: workflow,
        run_id: "777",
        run_attempt: "1",
        iat: now,
        nbf: now,
        exp: now + 300,
        ...overrides,
      },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    return (
      encoded + "." + sign("RSA-SHA256", Buffer.from(encoded), privateKey).toString("base64url")
    );
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    if (String(input) === "https://token.actions.githubusercontent.com/.well-known/jwks") {
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "keyless-proof", alg: "RS256" }],
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
  const payload = {
    target_repo: "openclaw/openclaw",
    item_number: ITEM_NUMBER,
    comment_id: COMMAND_COMMENT_ID,
    source_event: "issue_comment",
    source_action: "created",
  };
  const post = (claims = {}, extra = {}) =>
    worker.fetch(
      new Request(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token(claims)}` },
        body: JSON.stringify({ ...payload, ...extra }),
      }),
      bindings,
      ctx,
    );
  for (const [claims, extra, expected] of [
    [{}, { target_repo: "openclaw/other" }, 403],
    [{ workflow_ref: workflow.replace("clawsweeper-dispatch", "other") }, {}, 401],
    [
      {
        ref: "refs/heads/release",
        workflow_ref: workflow.replace(/main$/, "release"),
        job_workflow_ref: workflow.replace(/main$/, "release"),
      },
      {},
      403,
    ],
    [{ event_name: "issues" }, {}, 403],
    [{}, { author_association: "OWNER" }, 400],
    [{}, { body: "@clawsweeper fix", author: "owner" }, 400],
    [{}, { item_number: 43 }, 403],
  ] as const) {
    const response = await post(claims, extra);
    assert.equal(
      response.status,
      expected,
      JSON.stringify({ claims, extra, body: await response.json() }),
    );
  }
  assert.equal(fixture.acknowledgements.length, 0);
  const admitted = await post();
  assert.equal(admitted.status, 202);
  assert.equal((await admitted.json()).deduped, false);
  assert.equal(fixture.acknowledgements.length, 0, "durable admission precedes acknowledgement");
  const body = JSON.stringify(commandWebhookPayload());
  const signature =
    "sha256=" + createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET).update(body).digest("hex");
  const duplicate = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "issue_comment",
        "x-github-delivery": "keyless-app-duplicate",
        "x-hub-signature-256": signature,
      },
      body,
    }),
    bindings,
    {},
  );
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).deduped, true);
  await queue.alarm();
  const state = (await storage.get("exact-review-queue")) as {
    items: Record<string, { decision: Record<string, unknown> }>;
  };
  assert.equal(state.items["openclaw/openclaw#42"].decision.sourceCommentVerified, true);
  assert.equal(state.items["openclaw/openclaw#42"].decision.sourceDeliveryId, commandVersionId());
  assert.equal(fixture.acknowledgements.length, 1);
  assert.equal(fixture.reactions, 1);
  assert.equal((await (await post()).json()).deduped, true);

  fixture.sourceCommentBody = `${COMMAND_BODY}\nUpdated in the same timestamp tick.`;
  const editedBody = JSON.stringify({
    ...commandWebhookPayload(),
    comment: {
      ...commandWebhookPayload().comment,
      body: fixture.sourceCommentBody,
    },
  });
  const editedSignature =
    "sha256=" +
    createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET).update(editedBody).digest("hex");
  const appFirst = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "issue_comment",
        "x-github-delivery": "keyless-app-first",
        "x-hub-signature-256": editedSignature,
      },
      body: editedBody,
    }),
    bindings,
    ctx,
  );
  assert.equal((await appFirst.json()).deduped, false);
  assert.equal(
    (await (await post()).json()).deduped,
    true,
    "App-first command edit coalesces by body digest",
  );

  // Non-review commands use the same live permission evidence, never association.
  fixture.sourceCommentBody = "@clawsweeper status";
  fixture.sourceAssociation = "OWNER";
  const routed = await post();
  assert.equal(routed.status, 202);
  assert.equal(fixture.dispatches.length, 1);
  assert.equal(fixture.acknowledgements.length, 1, "reuse the existing command acknowledgement");
  const routedPayload = fixture.dispatches[0]!.client_payload as Record<string, unknown>;
  assert.equal(routedPayload.comment_event_auth, "github_webhook_v1");
  assert.equal(
    routedPayload.comment_body_sha256,
    createHash("sha256").update(fixture.sourceCommentBody).digest("hex"),
  );
  fixture.sourceAssociation = "NONE";
  fixture.repositoryPermission = "read";
  assert.equal((await (await post()).json()).accepted, false);
  assert.equal(fixture.dispatches.length, 1);
  fixture.sourceAssociation = "OWNER";
  fixture.repositoryPermission = "write";
  fixture.sourceCommentBody = "ordinary comment";
  assert.equal((await (await post()).json()).accepted, false);
  fixture.sourceCommentBody = "@clawsweeper fix";
  fixture.failAcknowledgement = true;
  fixture.acknowledgements.length = 0;
  assert.equal((await post()).status, 202);
  assert.equal(fixture.acknowledgements.length, 0);
  assert.equal(fixture.dispatches.length, 2, "failed acknowledgement cannot block the router");
  assert.equal(
    (fixture.dispatches[1]!.client_payload as Record<string, unknown>).status_comment_id,
    null,
  );

  // Follow the OIDC-produced payload through the actual asynchronous router.
  fixture.failAcknowledgement = false;
  fixture.sourceCommentBody = "@clawsweeper stop";
  fixture.sourceAuthor = "collaborator";
  fixture.sourceAssociation = "COLLABORATOR";
  fixture.isPullRequest = false;
  fixture.labels = ["clawsweeper:autofix", "clawsweeper:automerge"];
  const allowedRouter = keylessCommentRouter(fixture.origin);
  t.after(() => allowedRouter.close());
  assert.equal((await post()).status, 202);
  const stopPayload = fixture.dispatches.at(-1)!.client_payload as Record<string, unknown>;
  // A failed hold write keeps the old labels, sends no reply, and leaves the command retryable.
  fixture.failLabelAdd = true;
  const acknowledgementsBeforeStop = fixture.acknowledgements.length;
  await assert.rejects(allowedRouter.run(stopPayload), /HTTP 403/);
  assert.deepEqual(fixture.labels, ["clawsweeper:autofix", "clawsweeper:automerge"]);
  assert.deepEqual(fixture.labelWrites, []);
  assert.equal(fixture.acknowledgements.length, acknowledgementsBeforeStop);
  fixture.failLabelAdd = false;
  const allowed = await allowedRouter.run(stopPayload);
  assert.equal(allowed.commands[0].status, "executed");
  assert.equal(allowed.commands[0].author_repository_permission, "write");
  assert.deepEqual(fixture.labels, ["clawsweeper:human-review"]);
  assert.deepEqual(fixture.labelWrites, [
    "add:clawsweeper:human-review",
    "remove:clawsweeper:automerge",
    "remove:clawsweeper:autofix",
  ]);
  const writesAfterAllowed = fixture.labelWrites.length;
  const appStopBody = JSON.stringify({
    ...commandWebhookPayload(),
    issue: { number: ITEM_NUMBER, state: "open", user: { login: "contributor" } },
    comment: {
      ...commandWebhookPayload().comment,
      body: fixture.sourceCommentBody,
      user: { login: fixture.sourceAuthor },
      author_association: fixture.sourceAssociation,
    },
  });
  const appStop = await worker.fetch(
    new Request("https://clawsweeper.openclaw.ai/github/webhook", {
      method: "POST",
      headers: {
        "x-github-event": "issue_comment",
        "x-github-delivery": "keyless-stop-app-duplicate",
        "x-hub-signature-256":
          "sha256=" +
          createHmac("sha256", env.CLAWSWEEPER_WEBHOOK_SECRET).update(appStopBody).digest("hex"),
      },
      body: appStopBody,
    }),
    bindings,
    ctx,
  );
  assert.equal(appStop.status, 202);
  const appStopPayload = fixture.dispatches.at(-1)!.client_payload as Record<string, unknown>;
  assert.equal(appStopPayload.comment_body_sha256, stopPayload.comment_body_sha256);
  await allowedRouter.run(appStopPayload);
  assert.equal(fixture.labelWrites.length, writesAfterAllowed, "App-route replay is coalesced");

  const revokedRouter = keylessCommentRouter(fixture.origin);
  t.after(() => revokedRouter.close());
  fixture.labels = ["clawsweeper:autofix", "clawsweeper:automerge"];
  fixture.sourceCommentUpdatedAt = "2026-08-12T16:26:26Z";
  assert.equal((await post()).status, 202);
  const delayedPayload = fixture.dispatches.at(-1)!.client_payload as Record<string, unknown>;
  // Worker accepted the collaborator; revoke before the queued job starts.
  fixture.repositoryPermission = "read";
  const permissionReadsBefore = fixture.permissionReads;
  for (const attempt of ["delayed delivery", "retry"]) {
    const revoked = await revokedRouter.run(delayedPayload);
    assert.equal(revoked.commands[0].status, "ignored", attempt);
    assert.equal(revoked.commands[0].author_repository_permission, "read", attempt);
    assert.equal(revoked.commands[0].maintainer_authorized, false, attempt);
    assert.equal(revoked.commands[0].author_readonly_authorized, false, attempt);
    assert.equal(fixture.labelWrites.length, writesAfterAllowed, attempt);
    assert.deepEqual(fixture.labels, ["clawsweeper:autofix", "clawsweeper:automerge"], attempt);
  }
  assert.equal(fixture.permissionReads - permissionReadsBefore, 2);
  // Revoke at each actual effect boundary; label writes never retry blindly.
  for (const beforeRemove of [false, true]) {
    const router = keylessCommentRouter(fixture.origin);
    t.after(() => router.close());
    fixture.repositoryPermission = "write";
    fixture.repositoryRole = "maintain";
    fixture.sourceCommentUpdatedAt = beforeRemove ? "2026-08-12T16:28:26Z" : "2026-08-12T16:27:26Z";
    const permitted = {
      permission: "write",
      role_name: "maintain",
      user: { login: fixture.sourceAuthor },
    };
    const revoked = {
      permission: "read",
      role_name: "read",
      user: { login: fixture.sourceAuthor },
    };
    assert.equal((await post()).status, 202);
    const payload = fixture.dispatches.at(-1)!.client_payload as Record<string, unknown>;
    fixture.permissionSequence = beforeRemove
      ? [permitted, permitted, permitted, revoked]
      : [permitted, revoked];
    const result = await router.run(payload);
    assert.equal(result.commands[0].status, "ignored");
    assert.equal(result.commands[0].maintainer_authorized, false);
    assert.deepEqual(
      fixture.labelWrites.slice(writesAfterAllowed),
      beforeRemove ? ["add:clawsweeper:human-review"] : [],
    );
    assert.deepEqual(
      fixture.labels,
      beforeRemove
        ? ["clawsweeper:autofix", "clawsweeper:automerge", "clawsweeper:human-review"]
        : ["clawsweeper:autofix", "clawsweeper:automerge"],
    );
    assert.equal(
      fixture.permissionSequence.length,
      0,
      "fresh evidence consumed at the exact attempted effect",
    );
  }
  await Promise.all(pending);
  console.log(
    JSON.stringify({
      proof: "keyless-comment-intake",
      oidc: "locally signed RS256 + test JWKS",
      liveCommentReads: fixture.sourceCommentReads,
      crossRouteDeduped: true,
      verifiedQueueItem: "openclaw/openclaw#42",
      reviewAcknowledgements: 1,
      reviewReactions: 1,
      authority: "live GitHub comment",
      schemaChanges: false,
      routerAllowedStop: "labels removed and human-review added",
      routerAllowedReplay: "coalesced",
      routerRevokedNonAuthor: "delayed delivery and retry ignored; zero label writes",
    }),
  );
});
