import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";

import { ACTION_EVENT_REASON_CODES, ACTION_EVENT_TYPES } from "../dist/action-ledger.js";
import {
  appendReopenContractComment,
  canonicalReopenContractJson,
  citedCommitIn,
  contractFromSealedComment,
  evaluateReopenContractReply,
  planReopenFromComments,
  reopenContractCommentDelivery,
  reopenMissingFactSentence,
  reopenContractDigest,
  reopenContractForClose,
  reopenContractSourceRevision,
  reopenSourceMaterialFromItem,
  renderReopenContractParagraph,
  versionTokenIn,
  type ReopenSourceMaterial,
} from "../dist/reopen-contract.js";
import { flattenGitHubPages, withReopenReceipt } from "../dist/reopen-contract-cli.js";
import {
  reopenContractEvaluateEnabled,
  reopenContractRenderEnabled,
} from "../dist/policy-flags.js";

const material: ReopenSourceMaterial = {
  version: 2,
  title: "Bug",
  body: "steps",
  locked: false,
  close_guard_labels: ["size: accepted-large", "maintainer"],
};

function contractFor(
  closeReason: Parameters<typeof reopenContractForClose>[0]["closeReason"],
  itemKind: "issue" | "pull_request" = "issue",
  fixedSha?: string,
) {
  return reopenContractForClose({
    repository: "openclaw/openclaw",
    number: 123,
    itemKind,
    closeReason,
    fixedSha,
    sealedAt: "2026-12-06T00:00:00.000Z",
    headSha: itemKind === "pull_request" ? "a".repeat(40) : null,
    sourceMaterial: material,
  });
}

test("none and a kind mismatch return no contract", () => {
  assert.equal(contractFor("none"), null);
  assert.equal(contractFor("stale_version_bug", "pull_request"), null);
  assert.equal(contractFor("oversized_pull_request", "issue"), null);
});

test("version token matches a sentence and rejects a fourth component", () => {
  assert.equal(versionTokenIn("on 1.2.3."), "1.2.3");
  assert.equal(versionTokenIn("v2026.4.9."), "v2026.4.9");
  assert.equal(versionTokenIn("1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(versionTokenIn("1.2.3-rc1"), "1.2.3-rc1");
  assert.equal(versionTokenIn("12"), null);
  assert.equal(versionTokenIn("1.2.3.4"), null);
  assert.equal(versionTokenIn("1.2.3+build"), null);
});

test("source hash drops the accepted-large label and keeps maintainer", () => {
  const kept = reopenContractSourceRevision(material, ["size: accepted-large"]);
  const withLabel = reopenContractSourceRevision(material, []);
  const withoutMaintainer = reopenContractSourceRevision(
    { ...material, close_guard_labels: ["size: accepted-large"] },
    ["size: accepted-large"],
  );
  assert.notEqual(kept, withLabel);
  assert.notEqual(kept, withoutMaintainer);
});

test("stale version and cited commit contracts match the host rules", () => {
  const stale = contractFor("stale_version_bug");
  assert.ok(stale);
  assert.equal(stale.mode, "satisfiable");
  assert.deepEqual(
    evaluateReopenContractReply(stale, "Still happens on 1.2.3. Steps: open the page."),
    { outcome: "needs_model", predicates: ["reproduction_present"] },
  );
  assert.deepEqual(evaluateReopenContractReply(stale, "no version here"), {
    outcome: "miss",
    missing: ["version_string"],
  });
  assert.match(renderReopenContractParagraph(stale), /does not reopen this item/);
  assert.equal(reopenMissingFactSentence(["version_string"]).includes("version_string"), false);
  const sha = "ab".repeat(20);
  const cited = contractFor("implemented_on_main", "pull_request", sha);
  assert.ok(cited);
  assert.equal(citedCommitIn(`landed in ${sha}`, sha), true);
  assert.deepEqual(evaluateReopenContractReply(cited, `see ${sha}`), {
    outcome: "needs_model",
    predicates: ["fix_challenge_present"],
  });
  assert.deepEqual(evaluateReopenContractReply(cited, "the bug is still there"), {
    outcome: "miss",
    missing: ["cited_commit_sha"],
  });
  assert.match(renderReopenContractParagraph(cited), /does not reopen this item/);
  assert.equal(renderReopenContractParagraph(cited).includes("To reopen it"), false);
});

test("unsatisfiable closes say a reply will not reopen them", () => {
  for (const reason of ["cannot_reproduce", "abandoned_pr", "author_pr_budget_exceeded"] as const) {
    const contract = contractFor(reason, reason === "cannot_reproduce" ? "issue" : "pull_request");
    assert.ok(contract);
    assert.equal(contract.mode, "unsatisfiable");
    assert.equal(evaluateReopenContractReply(contract, "1.2.3 and steps").outcome, "unsatisfiable");
    assert.match(renderReopenContractParagraph(contract), /will not reopen/i);
  }
});

test("oversized revival is the label, and a comment is not a miss", () => {
  const contract = contractFor("oversized_pull_request", "pull_request");
  assert.ok(contract);
  assert.equal(evaluateReopenContractReply(contract, "please reopen").outcome, "label_only");
  assert.match(renderReopenContractParagraph(contract), /size: accepted-large/);
  assert.doesNotMatch(renderReopenContractParagraph(contract), /reopens only when/);
  const sealed = appendReopenContractComment("proposal", contract);
  assert.ok(sealed);
  assert.match(sealed, new RegExp(`sha256=${reopenContractDigest(contract)}`));
});

test("quoting the cited commit does not reopen the item", () => {
  const sha = "ab".repeat(20);
  const contract = contractFor("implemented_on_main", "pull_request", sha);
  assert.ok(contract);
  const sealed = appendReopenContractComment("Closed because the fix is on main.", contract);
  assert.ok(sealed);
  const plan = planReopenFromComments({
    comments: [
      { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-06T00:00:00.000Z" },
      { id: 2, body: `The commit is ${sha}.`, login: "ada", createdAt: "2026-12-06T01:00:00.000Z" },
    ],
    replyId: 2,
    botLogins: ["clawsweeper[bot]"],
    state: "closed",
  });
  assert.deepEqual(plan, { action: "needs_model", predicates: ["fix_challenge_present"] });
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-06T00:00:00.000Z" },
        {
          id: 2,
          body: `The commit is ${sha}.\n\n@clawsweeper review`,
          login: "ada",
          createdAt: "2026-12-06T01:00:00.000Z",
        },
      ],
      replyId: 2,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
    }),
    { action: "needs_model", predicates: ["fix_challenge_present"] },
  );
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper", createdAt: "2026-12-06T00:00:00.000Z" },
        {
          id: 2,
          body: `The commit is ${sha}.`,
          login: "ada",
          createdAt: "2026-12-06T01:00:00.000Z",
        },
      ],
      replyId: 2,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
    }),
    { action: "ignore", reason: "no_contract" },
  );
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-06T00:00:00.000Z" },
        { id: 2, body: "thanks", login: "ada", createdAt: "2026-12-06T01:00:00.000Z" },
        {
          id: 3,
          body: `The commit is ${sha}.`,
          login: "ada",
          createdAt: "2026-12-06T02:00:00.000Z",
        },
      ],
      replyId: 3,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
    }),
    { action: "ignore", reason: "later_reply" },
  );
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-01T00:00:00.000Z" },
        { id: 2, body: "earlier discussion", login: "ada", createdAt: "2026-12-02T00:00:00.000Z" },
        {
          id: 3,
          body: `The commit is ${sha}.`,
          login: "ada",
          createdAt: "2026-12-06T01:00:00.000Z",
        },
      ],
      replyId: 3,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
    }),
    { action: "needs_model", predicates: ["fix_challenge_present"] },
  );
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-01T00:00:00.000Z" },
        {
          id: 2,
          body: "workflow note",
          login: "github-actions[bot]",
          authorType: "Bot",
          createdAt: "2026-12-06T00:30:00.000Z",
        },
        {
          id: 3,
          body: `The commit is ${sha}.`,
          login: "ada",
          createdAt: "2026-12-06T01:00:00.000Z",
        },
      ],
      replyId: 3,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
    }),
    { action: "needs_model", predicates: ["fix_challenge_present"] },
  );
  assert.deepEqual(
    planReopenFromComments({
      comments: [
        { id: 1, body: sealed, login: "clawsweeper[bot]", createdAt: "2026-12-06T00:00:00.000Z" },
        { id: 2, body: "thanks", login: "ada", createdAt: "2026-12-06T01:00:00.000Z" },
      ],
      replyId: 2,
      botLogins: ["clawsweeper[bot]"],
      state: "closed",
      locked: true,
    }),
    { action: "ignore", reason: "locked" },
  );
});

test("canonical JSON is stable and the flags default off", () => {
  const contract = contractFor("stale_insufficient_info");
  assert.ok(contract);
  assert.equal(canonicalReopenContractJson(contract), canonicalReopenContractJson(contract));
  assert.equal(reopenContractRenderEnabled({}), false);
  assert.equal(reopenContractEvaluateEnabled({}), false);
  assert.equal(
    reopenContractRenderEnabled({ CLAWSWEEPER_REOPEN_CONTRACT_RENDER_ENABLED: "true" }),
    true,
  );
  assert.equal(ACTION_EVENT_TYPES.applyReopenContract, "apply.reopen_contract");
  assert.equal(ACTION_EVENT_TYPES.commandReopenContract, "command.reopen_contract");
  assert.equal(ACTION_EVENT_REASON_CODES.reopenContractMatched, "reopen_contract_matched");
});

test("evaluation stays off until the flag is on, including for a closed-item reply", () => {
  assert.equal(
    reopenContractCommentDelivery({
      event: "issue_comment",
      action: "created",
      state: "closed",
      author: "ada",
      botLogins: ["clawsweeper[bot]"],
      evaluateEnabled: false,
    }),
    false,
  );
  assert.equal(
    reopenContractCommentDelivery({
      event: "issue_comment",
      action: "created",
      state: "closed",
      author: "ada",
      botLogins: ["clawsweeper[bot]"],
      evaluateEnabled: true,
    }),
    true,
  );
  assert.equal(
    reopenContractCommentDelivery({
      event: "issue_comment",
      action: "edited",
      state: "closed",
      author: "ada",
      botLogins: ["clawsweeper[bot]"],
      evaluateEnabled: true,
    }),
    false,
  );
  assert.equal(
    reopenContractCommentDelivery({
      event: "issue_comment",
      action: "created",
      state: "closed",
      author: "github-actions[bot]",
      authorType: "Bot",
      botLogins: ["clawsweeper[bot]"],
      evaluateEnabled: true,
    }),
    false,
  );
  assert.deepEqual(flattenGitHubPages([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]), [
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
});

test("sealing keeps the durable review marker at the end", () => {
  const contract = contractFor("implemented_on_main", "pull_request", "a".repeat(40));
  assert.ok(contract);
  const body = [
    "Codex review: blocked.",
    "",
    "<!-- clawsweeper-review-version item=123 v=1 reviewed_at=2026-12-06T00:00:00.000Z sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
    "<!-- clawsweeper-review item=123 -->",
    "",
  ].join("\n");
  const sealed = appendReopenContractComment(body, contract);
  assert.ok(sealed);
  assert.equal(sealed.trimEnd().endsWith("<!-- clawsweeper-review item=123 -->"), true);
  assert.ok(
    sealed.indexOf("```reopen_contract") <
      sealed.lastIndexOf("<!-- clawsweeper-review item=123 -->"),
  );
  assert.equal(contractFromSealedComment(sealed)?.closeReason, "implemented_on_main");
});

test("a forced ledger records the reopen attempt before the write", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "reopen-ledger-")));
  try {
    let wrote = false;
    const output = withReopenReceipt(
      {
        root,
        env: {
          CLAWSWEEPER_ACTION_LEDGER_FORCE: "1",
          CLAWSWEEPER_ACTION_LEDGER_INVOCATION: "reopen-0",
          CLAWSWEEPER_ACTION_LEDGER_PARTITION_DATE: "2026-12-06",
          GITHUB_ACTION: "apply",
          GITHUB_JOB: "reopen-contract",
          GITHUB_REPOSITORY: "openclaw/clawsweeper",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_RUN_ID: "100",
          GITHUB_SHA: "abc123",
          GITHUB_WORKFLOW: "Reopen contract",
          GITHUB_WORKFLOW_REF:
            "openclaw/clawsweeper/.github/workflows/reopen-contract.yml@refs/heads/main",
        },
        repository: "openclaw/openclaw",
        number: 7,
        commentId: 9,
        kind: "issue",
        slot: "reopen",
      },
      () => {
        wrote = true;
        return "patched";
      },
    );
    assert.equal(output, "patched");
    assert.equal(wrote, true);
    const receipts = fs
      .readdirSync(root, { recursive: true })
      .map((name) => String(name))
      .filter((name) => name.endsWith(".json"));
    const text = receipts.map((name) => fs.readFileSync(path.join(root, name), "utf8")).join("\n");
    assert.match(text, /command\.reopen_contract/);
    assert.match(text, /mutation_attempted/);
    assert.match(text, /mutation_accepted/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a live item builds source material", () => {
  const built = reopenSourceMaterialFromItem({
    title: "Bug",
    body: null,
    locked: false,
    labels: [{ name: "maintainer" }, { name: "status: ready" }],
  });
  assert.deepEqual(built?.close_guard_labels, ["maintainer"]);
});

test("the reopen workflow can read the Actions run for the ledger", () => {
  const workflow = parseYaml(fs.readFileSync(".github/workflows/reopen-contract.yml", "utf8")) as {
    permissions?: { contents?: string; actions?: string };
  };
  assert.equal(workflow.permissions?.contents, "read");
  assert.equal(workflow.permissions?.actions, "read");
});
