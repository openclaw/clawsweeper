import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { startIntakeFixture } from "../helpers/command-intake-fixture.mjs";

import {
  adaptiveCodexTimeoutMsForTest,
  classifyItemWebhook,
  classifyIssueCommentWebhook,
  classifyWebhook,
  handleGitHubWebhook,
  renderFastAckComment,
  verifyGitHubSignature,
} from "../../dist/repair/comment-webhook.js";
import { REPOSITORY_PROFILES } from "../../dist/repository-profiles.js";

test("comment webhook accepts maintainer ClawSweeper commands", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw", default_branch: "trunk" },
      issue: { number: 71898 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper automerge",
        author_association: "MEMBER",
      },
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    type: "issue_comment",
    targetRepo: "openclaw/openclaw",
    targetBranch: "trunk",
    itemNumber: 71898,
    itemKind: "issue",
    itemState: "",
    commentId: 456,
    installationId: 123,
    sourceAction: "created",
    commentBody: "@clawsweeper automerge",
    commentAuthor: "",
    commentUrl: "",
    maintainerAuthorized: false,
  });
});

test("standalone routing requires live WRITE permission even for OWNER association", async () => {
  const restore = installWebhookAppCredentials();
  const previousFetch = globalThis.fetch;
  const previousDelays = process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS;
  process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS = "0";
  try {
    for (const [permissionStatus, permission, expectedStatus, accepted] of [
      [200, { permission: "read", role_name: "read", user: { login: "requester" } }, 202, false],
      [403, { message: "permission unavailable" }, 503, false],
      [200, { permission: "write", role_name: "write", user: { login: "requester" } }, 202, true],
    ] as const) {
      let permissionReads = 0;
      let mutations = 0;
      globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/repos/openclaw/clawsweeper/installation") return jsonResponse({ id: 999 });
        if (path.endsWith("/access_tokens")) return jsonResponse({ token: "synthetic-token" });
        if (path === "/repos/openclaw/openclaw")
          return jsonResponse({
            full_name: "openclaw/openclaw",
            private: false,
            visibility: "public",
          });
        if (path.endsWith("/collaborators/requester/permission")) {
          permissionReads += 1;
          return new Response(JSON.stringify(permission), { status: permissionStatus });
        }
        if (init?.method === "GET" && path.endsWith("/comments")) return jsonResponse([]);
        mutations += 1;
        return jsonResponse({ id: 1234 });
      };
      const result = await handleGitHubWebhook({
        event: "issue_comment",
        payload: {
          action: "created",
          repository: { full_name: "openclaw/openclaw", private: false },
          issue: { number: 42, state: "open" },
          installation: { id: 123 },
          comment: {
            id: 456,
            body: "@clawsweeper stop",
            author_association: "OWNER",
            user: { login: "requester" },
          },
        },
      });
      assert.equal(result.statusCode, expectedStatus);
      assert.equal(permissionReads, 1);
      assert.equal(
        mutations > 0,
        accepted,
        "no acknowledgement, reaction or dispatch before authorization",
      );
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDelays === undefined) delete process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS;
    else process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS = previousDelays;
    restore();
  }
});

test("comment webhook ignores ClawSweeper proof-nudge comments", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw", default_branch: "main" },
      issue: { number: 86422 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: [
          "@contributor thanks for the PR. ClawSweeper is still waiting on real behavior proof.",
          "",
          "Once proof is added, @clawsweeper re-review can check it.",
          "",
          '<!-- clawsweeper-proof-nudge item="86422" sha="abc123" at="2026-06-02T00:00:00.000Z" v="1" -->',
        ].join("\n"),
        author_association: "MEMBER",
        user: { login: "clawsweeper[bot]" },
      },
    },
  });

  assert.deepEqual(result, { accepted: false, reason: "proof nudge comment" });
});

test("comment webhook ignores command-bearing assist and visual publications before ack or dispatch", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    throw new Error("generated publications must not reach GitHub");
  };

  try {
    for (const body of [
      "@clawsweeper automerge\n<!-- clawsweeper-assist:stable-request -->",
      "/autoclose\n<!-- clawsweeper-visual -->",
    ]) {
      const result = await handleGitHubWebhook({
        event: "issue_comment",
        payload: {
          action: "created",
          repository: { full_name: "openclaw/openclaw", default_branch: "main" },
          issue: { number: 86422 },
          installation: { id: 123 },
          comment: {
            id: 456,
            body,
            author_association: "MEMBER",
            user: { login: "clawsweeper[bot]" },
          },
        },
      });

      assert.deepEqual(result, {
        statusCode: 202,
        body: { accepted: false, reason: "assist publication comment" },
      });
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("standalone webhook terminal admission blocks delayed private and missing targets", async () => {
  const restoreCredentials = installWebhookAppCredentials();
  const previousFetch = globalThis.fetch;
  let sideEffects = 0;

  try {
    globalThis.fetch = async () => {
      sideEffects += 1;
      throw new Error("ineligible targets must stop before GitHub access");
    };
    for (const payload of [
      commandWebhookPayload("@clawsweeper re-review", "not-a-repo"),
      {
        ...commandWebhookPayload("@clawsweeper re-review"),
        repository: {
          ...commandWebhookPayload("@clawsweeper re-review").repository,
          private: true,
        },
      },
    ]) {
      assert.deepEqual(
        await handleGitHubWebhook({
          event: "issue_comment",
          payload,
        }),
        {
          statusCode: 202,
          body: { accepted: false, reason: "repository not eligible" },
        },
      );
    }

    for (const liveResponse of [
      () =>
        jsonResponse({
          full_name: "openclaw/openclaw",
          private: true,
          visibility: "private",
        }),
      () => jsonResponse({}, { status: 404 }),
    ]) {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = String(init?.method ?? "GET").toUpperCase();
        if (url.pathname === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
          return jsonResponse({ id: 999 });
        }
        if (url.pathname === "/app/installations/999/access_tokens" && method === "POST") {
          assert.deepEqual(JSON.parse(String(init?.body ?? "{}")), {
            repositories: ["clawsweeper"],
            permissions: { metadata: "read" },
          });
          return jsonResponse({ token: "metadata-token" });
        }
        if (url.pathname === "/repos/openclaw/openclaw" && method === "GET") {
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer metadata-token");
          return liveResponse();
        }
        sideEffects += 1;
        throw new Error(`unexpected side effect ${method} ${url.pathname}`);
      }) as typeof fetch;

      for (const commandBody of ["@clawsweeper re-review", "@clawsweeper automerge"]) {
        const result = await handleGitHubWebhook({
          event: "issue_comment",
          payload: commandWebhookPayload(commandBody),
        });
        assert.deepEqual(result, {
          statusCode: 202,
          body: { ok: false, accepted: false, reason: "private_target_unsupported" },
        });
      }
    }
    assert.equal(sideEffects, 0);
  } finally {
    globalThis.fetch = previousFetch;
    restoreCredentials();
  }
});

test("standalone webhook retryable admission defers without intake or target effects", async () => {
  const restoreCredentials = installWebhookAppCredentials();
  const previousFetch = globalThis.fetch;
  let sideEffects = 0;

  try {
    for (const liveResult of [
      jsonResponse({}, { status: 403 }),
      jsonResponse({}, { status: 429, headers: { "retry-after": "60" } }),
      jsonResponse({}, { status: 503 }),
      new Error("network unavailable"),
    ]) {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = String(init?.method ?? "GET").toUpperCase();
        if (url.pathname === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
          return jsonResponse({ id: 999 });
        }
        if (url.pathname === "/app/installations/999/access_tokens" && method === "POST") {
          assert.deepEqual(JSON.parse(String(init?.body ?? "{}")), {
            repositories: ["clawsweeper"],
            permissions: { metadata: "read" },
          });
          return jsonResponse({ token: "metadata-token" });
        }
        if (url.pathname === "/repos/openclaw/openclaw" && method === "GET") {
          if (liveResult instanceof Error) throw liveResult;
          return liveResult;
        }
        sideEffects += 1;
        throw new Error(`unexpected side effect ${method} ${url.pathname}`);
      }) as typeof fetch;

      for (const commandBody of ["@clawsweeper re-review", "@clawsweeper automerge"]) {
        const result = await handleGitHubWebhook({
          event: "issue_comment",
          payload: commandWebhookPayload(commandBody),
        });
        assert.deepEqual(result, {
          statusCode: 503,
          body: { ok: false, error: "target_visibility_unverified", retryable: true },
        });
      }
    }
    assert.equal(sideEffects, 0);
  } finally {
    globalThis.fetch = previousFetch;
    restoreCredentials();
  }
});

test("standalone webhook admits public targets before durable command intake", async () => {
  const restoreCredentials = installWebhookAppCredentials();
  const previousFetch = globalThis.fetch;
  const previousQueueUrl = process.env.CLAWSWEEPER_EXACT_REVIEW_QUEUE_URL;
  const previousWebhookSecret = process.env.CLAWSWEEPER_WEBHOOK_SECRET;
  let intakeRequests = 0;
  process.env.CLAWSWEEPER_EXACT_REVIEW_QUEUE_URL = "https://queue.example.invalid";
  process.env.CLAWSWEEPER_WEBHOOK_SECRET = "command-intake-secret";

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
      return jsonResponse({ id: 999 });
    }
    if (url.pathname === "/app/installations/999/access_tokens" && method === "POST") {
      assert.deepEqual(JSON.parse(String(init?.body ?? "{}")), {
        repositories: ["clawsweeper"],
        permissions: { metadata: "read" },
      });
      return jsonResponse({ token: "metadata-token" });
    }
    if (url.pathname === "/repos/openclaw/openclaw" && method === "GET") {
      return jsonResponse({
        full_name: "openclaw/openclaw",
        private: false,
        visibility: "public",
      });
    }
    if (url.origin === "https://queue.example.invalid" && method === "POST") {
      intakeRequests += 1;
      return jsonResponse({
        ok: true,
        accepted: true,
        deduped: false,
        command_version_id: "openclaw/openclaw#71898:456:v1",
      });
    }
    throw new Error(`unexpected fetch ${method} ${url.pathname}`);
  }) as typeof fetch;

  try {
    const result = await handleGitHubWebhook({
      event: "issue_comment",
      payload: commandWebhookPayload("@clawsweeper re-review"),
    });
    assert.deepEqual(result, {
      statusCode: 202,
      body: {
        ok: true,
        kind: "accepted",
        deduped: false,
        commandVersionId: "openclaw/openclaw#71898:456:v1",
      },
    });
    assert.equal(intakeRequests, 1);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv("CLAWSWEEPER_EXACT_REVIEW_QUEUE_URL", previousQueueUrl);
    restoreEnv("CLAWSWEEPER_WEBHOOK_SECRET", previousWebhookSecret);
    restoreCredentials();
  }
});

test("comment webhook rejects inline ClawSweeper mentions before visible ack", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw", default_branch: "main" },
      issue: { number: 87801 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "the closed PR 87835 was closed as already implemented by PR 87890 @clawsweeper re-review and if necessary close this issue",
        author_association: "MEMBER",
      },
    },
  });

  assert.deepEqual(result, { accepted: false, reason: "no routable ClawSweeper command" });
});

test("comment webhook accepts ClawSweeper mention commands on their own line", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw", default_branch: "main" },
      issue: { number: 87801 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "The issue may already be fixed.\n@clawsweeper re-review based on the latest comments\nThanks.",
        author_association: "MEMBER",
      },
    },
  });

  assert.equal(result.accepted, true);
});

test("comment webhook classification does not authorize contributor commands", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw" },
      issue: { number: 71898 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper automerge",
        author_association: "CONTRIBUTOR",
      },
    },
  });

  assert.equal(result.accepted, true);
  if (result.accepted) assert.equal(result.maintainerAuthorized, false);
});

test("comment webhook accepts author read-only re-review commands", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw" },
      issue: { number: 76991, user: { login: "nickmopen" } },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper Re-run",
        author_association: "CONTRIBUTOR",
        user: { login: "NickMOpen" },
      },
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    type: "issue_comment",
    targetRepo: "openclaw/openclaw",
    targetBranch: "main",
    itemNumber: 76991,
    itemKind: "issue",
    itemState: "",
    commentId: 456,
    installationId: 123,
    sourceAction: "created",
    commentBody: "@clawsweeper Re-run",
    commentAuthor: "NickMOpen",
    commentUrl: "",
    maintainerAuthorized: false,
  });
});

test("comment webhook rejects stale re-review commands on closed PRs before fast ack", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "edited",
      repository: { full_name: "openclaw/openclaw" },
      issue: {
        number: 76991,
        state: "closed",
        closed_at: "2026-05-19T05:02:03Z",
        pull_request: {},
      },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper re-review",
        created_at: "2026-05-18T19:30:48Z",
        updated_at: "2026-05-23T18:14:04Z",
        author_association: "MEMBER",
        user: { login: "user" },
      },
    },
  });

  assert.deepEqual(result, {
    accepted: false,
    reason: "PR closed after this re_review command",
  });
});

test("comment webhook still accepts post-close re-review commands for router response", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw" },
      issue: {
        number: 76991,
        state: "closed",
        closed_at: "2026-05-19T05:02:03Z",
        pull_request: {},
      },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper re-review",
        created_at: "2026-05-19T05:03:00Z",
        updated_at: "2026-05-19T05:03:00Z",
        author_association: "MEMBER",
        user: { login: "user" },
      },
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    type: "issue_comment",
    targetRepo: "openclaw/openclaw",
    targetBranch: "main",
    itemNumber: 76991,
    itemKind: "pull_request",
    itemState: "closed",
    commentId: 456,
    installationId: 123,
    sourceAction: "created",
    commentBody: "@clawsweeper re-review",
    commentAuthor: "user",
    commentUrl: "",
    maintainerAuthorized: false,
    commentUpdatedAt: "2026-05-19T05:03:00Z",
    commentBodySha256: crypto.createHash("sha256").update("@clawsweeper re-review").digest("hex"),
  });
});

test("comment webhook rejects malformed and unconfigured repository commands before probing", () => {
  for (const targetRepo of ["not-a-repo", "other-owner/public-repo"]) {
    const result = classifyIssueCommentWebhook({
      event: "issue_comment",
      payload: {
        action: "created",
        repository: {
          full_name: targetRepo,
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        issue: { number: 1 },
        installation: { id: 123 },
        comment: { id: 456, body: "/clawsweeper status", author_association: "MEMBER" },
      },
    });

    assert.deepEqual(result, { accepted: false, reason: "repository not eligible" }, targetRepo);
  }
});

test("comment webhook accepts an explicitly configured external-owner repository", () => {
  const profile = {
    ...REPOSITORY_PROFILES[0]!,
    targetRepo: "partner/configured-repo",
    slug: "partner-configured-repo",
    displayName: "Configured partner",
    checkoutDir: "configured-repo",
    promptNote: "Use the configured partner repository policy.",
  };
  REPOSITORY_PROFILES.push(profile);
  try {
    const result = classifyIssueCommentWebhook({
      event: "issue_comment",
      payload: {
        action: "created",
        repository: {
          full_name: "partner/configured-repo",
          default_branch: "main",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        issue: { number: 7, state: "open" },
        installation: { id: 123 },
        comment: {
          id: 456,
          body: "@clawsweeper re-review",
          author_association: "MEMBER",
        },
      },
    });

    assert.equal(result.accepted, true);
    assert.equal("targetRepo" in result ? result.targetRepo : "", "partner/configured-repo");
  } finally {
    REPOSITORY_PROFILES.splice(REPOSITORY_PROFILES.indexOf(profile), 1);
  }
});

test("comment webhook defers non-author re-review authority to live verification", () => {
  const result = classifyIssueCommentWebhook({
    event: "issue_comment",
    payload: {
      action: "created",
      repository: { full_name: "openclaw/openclaw" },
      issue: { number: 76991, user: { login: "nickmopen" } },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper re-run",
        author_association: "CONTRIBUTOR",
        user: { login: "somebody-else" },
      },
    },
  });

  assert.equal(result.accepted, true);
  if (result.accepted) assert.equal(result.maintainerAuthorized, false);
});

test("automatic maintainer item webhooks require a review request regardless of automation labels", () => {
  for (const event of ["issues", "pull_request"]) {
    for (const [association, labels, accepted] of [
      ["MEMBER", [], false],
      ["COLLABORATOR", [], false],
      ["OWNER", [], false],
      ["CONTRIBUTOR", [{ name: "Maintainer" }], false],
      ["MEMBER", [{ name: "clawsweeper:autofix" }], false],
      ["MEMBER", [{ name: "clawsweeper:automerge" }], false],
      ["CONTRIBUTOR", [], true],
    ] as const) {
      const result = classifyItemWebhook({
        event,
        payload: {
          action: "opened",
          repository: { full_name: "openclaw/fs-safe", default_branch: "main", private: false },
          installation: { id: 123 },
          sender: { login: "maintainer" },
          [event === "issues" ? "issue" : "pull_request"]: {
            number: 42,
            author_association: association,
            labels: [...labels],
          },
        },
      });
      assert.equal(result.accepted, accepted, `${event}: ${association} ${JSON.stringify(labels)}`);
    }
  }
});

test("webhook accepts eligible issue events for public OpenClaw repositories", () => {
  const result = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "opened",
      repository: {
        full_name: "openclaw/fs-safe",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: { number: 597, updated_at: "2026-07-26T08:45:00Z" },
      installation: { id: 123 },
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    type: "item",
    targetRepo: "openclaw/fs-safe",
    targetBranch: "main",
    itemNumber: 597,
    itemKind: "issue",
    installationId: 123,
    sourceEvent: "issues",
    sourceAction: "opened",
    sourceUpdatedAt: "2026-07-26T08:45:00Z",
    supersedesInProgress: false,
  });
});

test("fallback issue events carry the hosted source revision material", () => {
  const title = "Keep issue retry identity aligned";
  const body = "The issue body is unchanged across routes.";
  const result = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "edited",
      repository: {
        full_name: "openclaw/fs-safe",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: {
        number: 598,
        title,
        body,
        locked: false,
        labels: [
          { name: "security" },
          { name: "bug" },
          { name: "clawsweeper:automerge" },
          { name: "status: 📣 needs proof" },
        ],
        updated_at: "2026-07-26T08:50:00Z",
      },
      installation: { id: 123 },
    },
  });

  assert.equal(result.accepted, true);
  if (!result.accepted || result.type !== "item") return;
  assert.equal(
    result.sourceContentRevision,
    crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          version: 2,
          title,
          body,
          locked: false,
          close_guard_labels: ["bug", "clawsweeper:automerge", "security"],
        }),
      )
      .digest("hex"),
  );
  assert.equal(result.sourceUpdatedAt, "2026-07-26T08:50:00Z");
});

test("webhook accepts eligible pull request events for configured steipete repositories", () => {
  const result = classifyWebhook({
    event: "pull_request",
    payload: {
      action: "synchronize",
      repository: {
        full_name: "steipete/camsnap",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      pull_request: { number: 42, head: { sha: "a".repeat(40) } },
      installation: { id: 456 },
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    type: "item",
    targetRepo: "steipete/camsnap",
    targetBranch: "main",
    itemNumber: 42,
    itemKind: "pull_request",
    installationId: 456,
    sourceEvent: "pull_request",
    sourceAction: "synchronize",
    sourceHeadSha: "a".repeat(40),
    supersedesInProgress: true,
    codexTimeoutMs: 600_000,
    mediaProofTimeoutMs: 0,
  });
});

test("fallback PR lifecycle events carry the hosted source revision material", () => {
  const title = "Keep lifecycle identity aligned";
  const body = "Same content across a synchronize event.";
  const result = classifyWebhook({
    event: "pull_request",
    payload: {
      action: "synchronize",
      repository: {
        full_name: "openclaw/openclaw",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      pull_request: {
        number: 858,
        head: { sha: "a".repeat(40) },
        base: { sha: "b".repeat(40) },
        draft: false,
        title,
        body,
        locked: false,
        labels: [
          { name: "security" },
          { name: "bug" },
          { name: "clawsweeper:autofix" },
          { name: "rating: 🦪 silver shellfish" },
        ],
        updated_at: "2026-07-26T09:05:00Z",
      },
      installation: { id: 456 },
    },
  });

  assert.equal(result.accepted, true);
  if (!result.accepted || result.type !== "item") return;
  assert.equal(
    result.sourceContentRevision,
    crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          version: 2,
          title,
          body,
          locked: false,
          close_guard_labels: ["bug", "clawsweeper:autofix", "security"],
        }),
      )
      .digest("hex"),
  );
});

test("webhook carries the semantic tuple through edited pull request fallback intake", () => {
  const title = "Clarify the review request";
  const body = "The revised context is ready for review.";
  const result = classifyWebhook({
    event: "pull_request",
    payload: {
      action: "edited",
      repository: {
        full_name: "openclaw/openclaw",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      pull_request: {
        number: 857,
        head: { sha: "a".repeat(40) },
        base: { sha: "b".repeat(40) },
        draft: false,
        title,
        body,
        locked: false,
        labels: [],
        updated_at: "2026-07-26T09:00:00Z",
      },
      installation: { id: 456 },
    },
  });

  assert.equal(result.accepted, true);
  if (!result.accepted || result.type !== "item") return;
  assert.equal(result.sourceBaseSha, "b".repeat(40));
  assert.equal(result.sourceIsDraft, false);
  assert.equal(result.sourceUpdatedAt, "2026-07-26T09:00:00Z");
  assert.equal(
    result.sourceContentRevision,
    crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          version: 2,
          title,
          body,
          locked: false,
          close_guard_labels: [],
        }),
      )
      .digest("hex"),
  );
});

test("adaptive Codex timeout preserves the default for small non-media PRs", () => {
  assert.equal(
    adaptiveCodexTimeoutMsForTest({
      changed_files: 4,
      additions: 120,
      deletions: 30,
      body: "Small cleanup without proof assets.",
    }),
    600_000,
  );
});

test("adaptive Codex timeout scales for large PRs", () => {
  assert.equal(
    adaptiveCodexTimeoutMsForTest({
      changed_files: 71,
      additions: 4176,
      deletions: 0,
      body: [
        "Proof:",
        "https://uploads.example.invalid/proof-a.mov",
        "https://uploads.example.invalid/proof-b.mp4.",
      ].join("\n"),
    }),
    1_268_800,
  );
});

test("adaptive Codex timeout stays capped separately from media preprocessing", () => {
  assert.equal(
    adaptiveCodexTimeoutMsForTest({
      changed_files: 1000,
      additions: 50_000,
      deletions: 10_000,
      body: [
        "https://uploads.example.invalid/one.mov",
        "https://uploads.example.invalid/two.mp4",
        "https://uploads.example.invalid/three.webm",
        "https://uploads.example.invalid/four.mkv",
        "https://uploads.example.invalid/five.avi",
      ].join("\n"),
    }),
    1_500_000,
  );
});

test("pull request webhooks dispatch adaptive Codex timeout payload", async () => {
  const previousFetch = globalThis.fetch;
  const previousAppId = process.env.CLAWSWEEPER_APP_ID;
  const previousClientId = process.env.CLAWSWEEPER_APP_CLIENT_ID;
  const previousPrivateKey = process.env.CLAWSWEEPER_APP_PRIVATE_KEY;
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  let dispatchedBody: Record<string, unknown> | undefined;
  process.env.CLAWSWEEPER_APP_ID = "12345";
  delete process.env.CLAWSWEEPER_APP_CLIENT_ID;
  process.env.CLAWSWEEPER_APP_PRIVATE_KEY = privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = `${url.pathname}${url.search}`;
    if (path === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
      return jsonResponse({ id: 999 });
    }
    if (path === "/app/installations/999/access_tokens" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        token: body.permissions?.metadata === "read" ? "metadata-token" : "dispatch-token",
      });
    }
    if (path === "/repos/openclaw/openclaw" && method === "GET") {
      return jsonResponse({
        full_name: "openclaw/openclaw",
        private: false,
        visibility: "public",
      });
    }
    if (path === "/repos/openclaw/clawsweeper/dispatches" && method === "POST") {
      dispatchedBody = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({});
    }
    throw new Error(`unexpected fetch ${method} ${path}`);
  }) as typeof fetch;

  try {
    const result = await handleGitHubWebhook({
      event: "pull_request",
      payload: {
        action: "edited",
        repository: {
          full_name: "openclaw/openclaw",
          default_branch: "main",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        pull_request: {
          number: 91093,
          head: { sha: "b".repeat(40) },
          base: { sha: "c".repeat(40) },
          draft: false,
          title: "Add direct fallback semantic ingress coverage",
          locked: false,
          labels: [],
          changed_files: 71,
          additions: 4176,
          deletions: 0,
          body: [
            "Proof:",
            "https://uploads.example.invalid/proof-a.mov",
            "https://uploads.example.invalid/proof-b.mp4",
          ].join("\n"),
          updated_at: "2026-07-26T09:00:00Z",
        },
        installation: { id: 123 },
      },
    });

    assert.deepEqual(result, {
      statusCode: 202,
      body: { ok: true, dispatched: "clawsweeper_item" },
    });
    assert.equal(dispatchedBody?.event_type, "clawsweeper_item");
    const clientPayload = dispatchedBody?.client_payload as Record<string, unknown>;
    const queueClaim = clientPayload.queue_claim as Record<string, unknown>;
    assert.ok(Object.keys(clientPayload).length <= 10, JSON.stringify(clientPayload));
    assert.equal(queueClaim.codex_timeout_ms, 1_268_800);
    assert.equal(queueClaim.media_proof_timeout_ms, 240_000);
    assert.equal(clientPayload.source_head_sha, undefined);
    assert.equal(queueClaim.source_head_sha, "b".repeat(40));
    assert.equal(queueClaim.source_base_sha, "c".repeat(40));
    assert.equal(queueClaim.source_is_draft, false);
    assert.equal(
      queueClaim.source_content_revision,
      crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            version: 2,
            title: "Add direct fallback semantic ingress coverage",
            body: [
              "Proof:",
              "https://uploads.example.invalid/proof-a.mov",
              "https://uploads.example.invalid/proof-b.mp4",
            ].join("\n"),
            locked: false,
            close_guard_labels: [],
          }),
        )
        .digest("hex"),
    );
    assert.equal(queueClaim.source_updated_at, "2026-07-26T09:00:00Z");
    assert.equal(queueClaim.installation_id, 123);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv("CLAWSWEEPER_APP_ID", previousAppId);
    restoreEnv("CLAWSWEEPER_APP_CLIENT_ID", previousClientId);
    restoreEnv("CLAWSWEEPER_APP_PRIVATE_KEY", previousPrivateKey);
  }
});

test("webhook preserves valid repository default branch for item dispatch", () => {
  const result = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "opened",
      repository: {
        full_name: "openclaw/fs-safe",
        default_branch: "trunk",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: { number: 597 },
      installation: { id: 123 },
    },
  });

  assert.equal(result.accepted, true);
  assert.equal(result.targetBranch, "trunk");
});

test("webhook falls back to main for invalid repository default branch", () => {
  const result = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "opened",
      repository: {
        full_name: "openclaw/fs-safe",
        default_branch: "bad branch",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: { number: 597 },
      installation: { id: 123 },
    },
  });

  assert.equal(result.accepted, true);
  assert.equal(result.targetBranch, "main");
});

test("webhook rejects private target repositories and accepts generic public repositories", () => {
  const privateResult = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "opened",
      repository: {
        full_name: "steipete/private-tool",
        private: true,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: { number: 1 },
      installation: { id: 456 },
    },
  });
  assert.deepEqual(privateResult, { accepted: false, reason: "repository not eligible" });

  const publicResult = classifyItemWebhook({
    event: "issues",
    payload: {
      action: "opened",
      repository: {
        full_name: "openclaw/example-tool",
        private: false,
        archived: false,
        fork: false,
        has_issues: true,
      },
      issue: { number: 1 },
      installation: { id: 456 },
    },
  });
  assert.equal(publicResult.accepted, true);
});

test("webhook requeues unlocked and close-guard removal events", () => {
  const closeGuardLabels = [
    "security",
    "beta-blocker",
    "release-blocker",
    "maintainer",
    "clawsweeper:human-review",
    "clawsweeper:manual-only",
    "clawsweeper:automerge",
    "clawsweeper:autofix",
  ];
  const cases = [
    { event: "issues", action: "unlocked" },
    { event: "pull_request", action: "unlocked" },
    ...closeGuardLabels.flatMap((name) => [
      { event: "issues", action: "unlabeled", label: { name } },
      { event: "pull_request", action: "unlabeled", label: { name } },
    ]),
  ];
  for (const [index, { event, action, label }] of cases.entries()) {
    const itemNumber = 76990 + index;
    const result = classifyItemWebhook({
      event,
      payload: {
        action,
        repository: {
          full_name: "openclaw/fs-safe",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        ...(event === "issues"
          ? { issue: { number: itemNumber } }
          : { pull_request: { number: itemNumber } }),
        ...(label ? { label } : {}),
        installation: { id: 123 },
      },
    });

    assert.equal(result.accepted, true);
    assert.equal(result.sourceAction, action);
    assert.equal(result.supersedesInProgress, true);
  }
});

test("webhook ignores ClawSweeper removing its own merge-risk label", () => {
  const classify = (event: string, login: string, name: string) =>
    classifyItemWebhook({
      event,
      payload: {
        action: "unlabeled",
        repository: {
          full_name: "openclaw/fs-safe",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        ...(event === "issues" ? { issue: { number: 640 } } : { pull_request: { number: 640 } }),
        label: { name },
        sender: { login },
        installation: { id: 123 },
      },
    });
  const mergeRisk = "merge-risk: 🚨 security-boundary";
  for (const event of ["issues", "pull_request"]) {
    for (const login of ["clawsweeper[bot]", "openclaw-clawsweeper[bot]"]) {
      assert.deepEqual(classify(event, login, mergeRisk), {
        accepted: false,
        reason: "unsupported action",
      });
      assert.equal(classify(event, login, "clawsweeper:automerge").accepted, true);
    }
    assert.equal(classify(event, "maintainer", mergeRisk).accepted, true);
    assert.equal(classify(event, "clawsweeper", mergeRisk).accepted, true);
  }
});

test("webhook rejects label additions and unrelated removals from exact-review intake", () => {
  for (const [event, payload] of [
    [
      "pull_request",
      {
        action: "labeled",
        repository: {
          full_name: "openclaw/openclaw",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        pull_request: { number: 76992 },
        installation: { id: 123 },
        sender: { login: "openclaw-clawsweeper[bot]" },
      },
    ],
    [
      "issues",
      {
        action: "unlabeled",
        repository: {
          full_name: "openclaw/fs-safe",
          private: false,
          archived: false,
          fork: false,
          has_issues: true,
        },
        issue: { number: 597 },
        label: { name: "clawsweeper:queueable-fix" },
        installation: { id: 123 },
        sender: { login: "steipete" },
      },
    ],
  ] as const) {
    assert.deepEqual(classifyItemWebhook({ event, payload }), {
      accepted: false,
      reason: "unsupported action",
    });
  }
});

test("fast ack comment carries source comment marker", () => {
  const body = renderFastAckComment(456);

  assert.match(body, /clawsweeper-command-ack:456/);
  assert.match(body, /ClawSweeper picked this up/);
});

test("concurrent duplicate command webhooks converge on one fast ack comment", async () => {
  const previousFetch = globalThis.fetch;
  const previousAppId = process.env.CLAWSWEEPER_APP_ID;
  const previousClientId = process.env.CLAWSWEEPER_APP_CLIENT_ID;
  const previousPrivateKey = process.env.CLAWSWEEPER_APP_PRIVATE_KEY;
  const previousSettleDelays = process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS;
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const comments: Array<{ id: number; body: string; created_at: string; user: { login: string } }> =
    [];
  let nextCommentId = 9001;
  let fastAckPosts = 0;
  let reactions = 0;
  let dispatches = 0;
  const dispatchBodies: Array<Record<string, unknown>> = [];
  process.env.CLAWSWEEPER_APP_ID = "12345";
  delete process.env.CLAWSWEEPER_APP_CLIENT_ID;
  process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS = "0";
  process.env.CLAWSWEEPER_APP_PRIVATE_KEY = privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = `${url.pathname}${url.search}`;
    if (path === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
      return jsonResponse({ id: 999 });
    }
    if (path === "/app/installations/999/access_tokens" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        token: body.permissions?.metadata === "read" ? "metadata-token" : "dispatch-token",
      });
    }
    if (path === "/repos/openclaw/openclaw" && method === "GET") {
      return jsonResponse({
        full_name: "openclaw/openclaw",
        private: false,
        visibility: "public",
      });
    }
    if (path === "/app/installations/123/access_tokens" && method === "POST") {
      return jsonResponse({ token: "target-token" });
    }
    if (
      path.startsWith("/repos/openclaw/openclaw/collaborators/") &&
      path.endsWith("/permission")
    ) {
      return jsonResponse({
        permission: "write",
        role_name: "maintain",
        user: { login: decodeURIComponent(path.split("/").at(-2)!) },
      });
    }
    if (path.startsWith("/repos/openclaw/openclaw/issues/71898/comments?") && method === "GET") {
      return jsonResponse([...comments]);
    }
    if (path === "/repos/openclaw/openclaw/issues/71898/comments" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      fastAckPosts += 1;
      const comment = {
        id: nextCommentId++,
        body: String(body.body ?? ""),
        created_at: `2026-05-28T13:00:0${fastAckPosts}Z`,
        user: { login: "clawsweeper[bot]" },
      };
      comments.push(comment);
      return jsonResponse(comment);
    }
    if (path === "/repos/openclaw/openclaw/issues/comments/456/reactions" && method === "POST") {
      reactions += 1;
      return jsonResponse({ id: 1 });
    }
    if (path === "/repos/openclaw/clawsweeper/dispatches" && method === "POST") {
      dispatches += 1;
      dispatchBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResponse({});
    }
    if (path.startsWith("/repos/openclaw/openclaw/issues/comments/") && method === "DELETE") {
      const id = Number(path.split("/").pop());
      const index = comments.findIndex((comment) => comment.id === id);
      if (index >= 0) comments.splice(index, 1);
      return jsonResponse({});
    }
    throw new Error(`unexpected fetch ${method} ${path}`);
  }) as typeof fetch;

  try {
    const payload = {
      action: "created",
      repository: { full_name: "openclaw/openclaw" },
      issue: { number: 71898 },
      installation: { id: 123 },
      comment: {
        id: 456,
        body: "@clawsweeper re-review",
        updated_at: "2026-07-12T20:00:00Z",
        author_association: "MEMBER",
        user: { login: "user" },
      },
    };
    const [left, right] = await Promise.all([
      handleGitHubWebhook({ event: "issue_comment", payload }),
      handleGitHubWebhook({ event: "issue_comment", payload }),
    ]);

    assert.deepEqual(left, { statusCode: 202, body: { ok: true, status_comment_id: 9001 } });
    assert.deepEqual(right, { statusCode: 202, body: { ok: true, status_comment_id: 9001 } });
    assert.equal(fastAckPosts, 1);
    assert.equal(reactions, 2);
    assert.equal(dispatches, 2);
    assert.deepEqual(
      dispatchBodies.map((body) => body.client_payload),
      Array.from({ length: 2 }, () => ({
        target_repo: "openclaw/openclaw",
        target_branch: "main",
        item_number: 71898,
        comment_id: 456,
        status_comment_id: 9001,
        source_event: "issue_comment",
        source_action: "created",
        comment_event_auth: "github_webhook_v1",
        comment_updated_at: "2026-07-12T20:00:00Z",
        comment_body_sha256: crypto
          .createHash("sha256")
          .update("@clawsweeper re-review")
          .digest("hex"),
      })),
    );
    assert.ok(
      dispatchBodies.every(
        (body) => Object.keys(body.client_payload as Record<string, unknown>).length <= 10,
      ),
    );
    assert.equal(comments.length, 1);
    assert.match(comments[0]?.body ?? "", /clawsweeper-command-ack:456/);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv("CLAWSWEEPER_APP_ID", previousAppId);
    restoreEnv("CLAWSWEEPER_APP_CLIENT_ID", previousClientId);
    restoreEnv("CLAWSWEEPER_APP_PRIVATE_KEY", previousPrivateKey);
    restoreEnv("CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS", previousSettleDelays);
  }
});

test("comment webhook settles duplicate fast ack comments after dispatch", async () => {
  const previousFetch = globalThis.fetch;
  const previousAppId = process.env.CLAWSWEEPER_APP_ID;
  const previousClientId = process.env.CLAWSWEEPER_APP_CLIENT_ID;
  const previousPrivateKey = process.env.CLAWSWEEPER_APP_PRIVATE_KEY;
  const previousSettleDelays = process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS;
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  let commentLookups = 0;
  let deletedAck = 0;
  let resolveDeleted: (() => void) | undefined;
  const deleted = new Promise<void>((resolve) => {
    resolveDeleted = resolve;
  });
  process.env.CLAWSWEEPER_APP_ID = "12345";
  delete process.env.CLAWSWEEPER_APP_CLIENT_ID;
  process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS = "0";
  process.env.CLAWSWEEPER_APP_PRIVATE_KEY = privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = `${url.pathname}${url.search}`;
    if (path === "/repos/openclaw/clawsweeper/installation" && method === "GET") {
      return jsonResponse({ id: 999 });
    }
    if (path === "/app/installations/999/access_tokens" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return jsonResponse({
        token: body.permissions?.metadata === "read" ? "metadata-token" : "dispatch-token",
      });
    }
    if (path === "/repos/openclaw/openclaw" && method === "GET") {
      return jsonResponse({
        full_name: "openclaw/openclaw",
        private: false,
        visibility: "public",
      });
    }
    if (path === "/app/installations/123/access_tokens" && method === "POST") {
      return jsonResponse({ token: "target-token" });
    }
    if (
      path.startsWith("/repos/openclaw/openclaw/collaborators/") &&
      path.endsWith("/permission")
    ) {
      return jsonResponse({
        permission: "write",
        role_name: "maintain",
        user: { login: decodeURIComponent(path.split("/").at(-2)!) },
      });
    }
    if (path.startsWith("/repos/openclaw/openclaw/issues/71898/comments?") && method === "GET") {
      commentLookups += 1;
      if (commentLookups === 1) {
        return jsonResponse([
          {
            id: 9001,
            body: "<!-- clawsweeper-command-ack:456 -->\nClawSweeper picked this up.",
            created_at: "2026-05-28T13:00:00Z",
            user: { login: "clawsweeper[bot]" },
          },
        ]);
      }
      return jsonResponse([
        {
          id: 9001,
          body: "<!-- clawsweeper-command-ack:456 -->\nClawSweeper picked this up.",
          created_at: "2026-05-28T13:00:00Z",
          user: { login: "clawsweeper[bot]" },
        },
        {
          id: 9002,
          body: [
            "<!-- clawsweeper-command-status:71898:re_review:abc123 -->",
            "<!-- clawsweeper-command-ack:456 -->",
            "ClawSweeper re-review requested.",
            "<!-- clawsweeper-command-progress:start -->",
            "Re-review progress:",
            "- State: In progress",
            "<!-- clawsweeper-command-progress:end -->",
          ].join("\n"),
          created_at: "2026-05-28T13:00:01Z",
          updated_at: "2026-05-28T13:00:02Z",
          user: { login: "clawsweeper[bot]" },
        },
      ]);
    }
    if (path === "/repos/openclaw/openclaw/issues/comments/456/reactions" && method === "POST") {
      return jsonResponse({ id: 1 });
    }
    if (path === "/repos/openclaw/clawsweeper/dispatches" && method === "POST") {
      return jsonResponse({});
    }
    if (path === "/repos/openclaw/openclaw/issues/comments/9001" && method === "DELETE") {
      deletedAck = 9001;
      resolveDeleted?.();
      return jsonResponse({});
    }
    throw new Error(`unexpected fetch ${method} ${path}`);
  }) as typeof fetch;

  try {
    const result = await handleGitHubWebhook({
      event: "issue_comment",
      payload: {
        action: "created",
        repository: { full_name: "openclaw/openclaw" },
        issue: { number: 71898 },
        installation: { id: 123 },
        comment: {
          id: 456,
          body: "@clawsweeper re-review",
          author_association: "MEMBER",
          user: { login: "user" },
        },
      },
    });

    assert.deepEqual(result, { statusCode: 202, body: { ok: true, status_comment_id: 9001 } });
    await deleted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(commentLookups, 2);
    assert.equal(deletedAck, 9001);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv("CLAWSWEEPER_APP_ID", previousAppId);
    restoreEnv("CLAWSWEEPER_APP_CLIENT_ID", previousClientId);
    restoreEnv("CLAWSWEEPER_APP_PRIVATE_KEY", previousPrivateKey);
    restoreEnv("CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS", previousSettleDelays);
  }
});

test("webhook signature verification uses sha256 body hmac", () => {
  const secret = "test-secret";
  const body = JSON.stringify({ ok: true });
  const signature = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;

  assert.doesNotThrow(() => verifyGitHubSignature({ secret, signature, body }));
  assert.throws(
    () => verifyGitHubSignature({ secret, signature: "sha256=bad", body }),
    /invalid GitHub webhook signature/,
  );
});

test("webhook GitHub requests have a deadline through the response body", async (t) => {
  const previousFetch = globalThis.fetch;
  const previousTimeout = AbortSignal.timeout;
  for (const name of [
    "CLAWSWEEPER_APP_ID",
    "CLAWSWEEPER_APP_CLIENT_ID",
    "CLAWSWEEPER_APP_PRIVATE_KEY",
  ]) {
    const previous = process.env[name];
    t.after(() => restoreEnv(name, previous));
  }
  process.env.CLAWSWEEPER_APP_ID = "12345";
  delete process.env.CLAWSWEEPER_APP_CLIENT_ID;
  process.env.CLAWSWEEPER_APP_PRIVATE_KEY = crypto
    .generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs1", format: "pem" })
    .toString();

  let mode = "success";
  let calls = 0;
  let stalled = Promise.withResolvers<void>();
  let phaseTimedOut = false;
  const server = http.createServer((request, response) => {
    calls++;
    if (mode === "headers") {
      stalled.resolve();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    if (mode === "body") {
      response.write('{"id":');
      return;
    }
    response.end(
      JSON.stringify(
        request.url?.endsWith("/installation")
          ? { id: 999 }
          : request.url?.endsWith("/access_tokens")
            ? { token: "synthetic-token" }
            : request.url?.endsWith("/repos/openclaw/openclaw")
              ? {
                  full_name: "openclaw/openclaw",
                  private: false,
                  visibility: "public",
                }
              : {},
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    const response = await previousFetch(`http://127.0.0.1:${address.port}${url.pathname}`, init);
    if (mode === "body") stalled.resolve();
    return response;
  });
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms === 15_000 || ms === 20_000);
    if (mode === "success") return previousTimeout(2_000);
    // Exercise the real abort while headers or the response body are pending.
    // DNS/connection setup must not consume the 50ms reserved for that phase.
    const abort = new AbortController();
    void stalled.promise.then(() => {
      const deadline = previousTimeout(50);
      deadline.addEventListener(
        "abort",
        () => {
          phaseTimedOut = true;
          abort.abort(deadline.reason);
        },
        { once: true },
      );
    });
    return AbortSignal.any([abort.signal, previousTimeout(2_000)]);
  });

  for (mode of ["success", "headers", "body"]) {
    await t.test(mode, { timeout: 3_000 }, async () => {
      calls = 0;
      phaseTimedOut = false;
      stalled = Promise.withResolvers<void>();
      const result = handleGitHubWebhook({
        event: "pull_request",
        payload: {
          action: "opened",
          repository: {
            full_name: "openclaw/openclaw",
            default_branch: "main",
            private: false,
            archived: false,
            fork: false,
            has_issues: true,
          },
          pull_request: { number: 91095, head: { sha: "e".repeat(40) } },
          installation: { id: 123 },
        },
      });
      if (mode === "success") {
        assert.deepEqual(await result, {
          statusCode: 202,
          body: { ok: true, dispatched: "clawsweeper_item" },
        });
        assert.equal(calls, 5);
      } else {
        assert.deepEqual(await result, {
          statusCode: 503,
          body: { ok: false, error: "target_visibility_unverified", retryable: true },
        });
        assert.equal(calls, 1);
        assert.equal(phaseTimedOut, true, `the 50ms ${mode} deadline must fire`);
      }
    });
  }
});

test("standalone HTTP webhook preserves intake failure classification", async (t) => {
  const fixture = await startIntakeFixture(true);
  t.after(() => fixture.close());
  for (const status of [429, 503, 422]) {
    await fixture.setResponse(status, {
      error: "target_visibility_unverified",
      message: "synthetic-private-sentinel",
    });
    const response = await fixture.webhook();
    assert.equal(response.status, status === 422 ? 400 : 503);
    assert.deepEqual(
      await response.json(),
      status === 422
        ? {
            ok: false,
            error: "exact-review command intake failed (HTTP 422): target_visibility_unverified",
          }
        : { ok: false, retryable: true },
    );
    const requests = await fixture.requests();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/internal/exact-review/command-intake");
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].signed, true);
  }
  assert.doesNotMatch(fixture.stderr(), /synthetic-private-sentinel/);
});

function commandWebhookPayload(commandBody: string, targetRepo = "openclaw/openclaw") {
  return {
    action: "created",
    repository: {
      full_name: targetRepo,
      default_branch: "main",
      private: false,
      archived: false,
      fork: false,
      has_issues: true,
    },
    issue: {
      number: 71898,
      state: "open",
      pull_request: {},
      user: { login: "contributor" },
    },
    installation: { id: 123 },
    comment: {
      id: 456,
      body: commandBody,
      author_association: "MEMBER",
      updated_at: "2026-08-27T00:00:00Z",
      user: { login: "maintainer" },
    },
  };
}

function installWebhookAppCredentials() {
  const previousAppId = process.env.CLAWSWEEPER_APP_ID;
  const previousClientId = process.env.CLAWSWEEPER_APP_CLIENT_ID;
  const previousPrivateKey = process.env.CLAWSWEEPER_APP_PRIVATE_KEY;
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.CLAWSWEEPER_APP_ID = "12345";
  delete process.env.CLAWSWEEPER_APP_CLIENT_ID;
  process.env.CLAWSWEEPER_APP_PRIVATE_KEY = privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString();
  return () => {
    restoreEnv("CLAWSWEEPER_APP_ID", previousAppId);
    restoreEnv("CLAWSWEEPER_APP_CLIENT_ID", previousClientId);
    restoreEnv("CLAWSWEEPER_APP_PRIVATE_KEY", previousPrivateKey);
  };
}

function jsonResponse(value: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(value), {
    ...init,
    status: init.status ?? 200,
    headers: init.headers ?? { "content-type": "application/json" },
  });
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
