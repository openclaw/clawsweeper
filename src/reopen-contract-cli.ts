import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ACTION_EVENT_PHASE_TYPES } from "./action-ledger.js";
import {
  finishWorkflowMutationAttempt,
  flushWorkflowActionEvents,
  startWorkflowMutationAttempt,
  workflowActionEventsEnabled,
} from "./action-ledger-runtime.js";
import { CLAWSWEEPER_APP_BOT_LOGINS } from "./clawsweeper-bot-identity.js";
import {
  evaluateReopenContractReply,
  planReopenFromComments,
  reopenContractForClose,
  reopenMissingFactSentence,
  type ReopenContract,
  type ReopenPlan,
  type ReopenSourceMaterial,
  type ReopenThreadComment,
} from "./reopen-contract.js";
import type { CloseReason, ItemKind } from "./clawsweeper-types.js";

function readContract(raw: string): ReopenContract {
  const value = JSON.parse(raw) as ReopenContract;
  if (value?.version !== 1 || !Array.isArray(value.predicates)) {
    throw new Error("reopen contract JSON is not version 1");
  }
  return value;
}

export function evaluateReopenContractCli(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REOPEN_CONTRACT_JSON) {
    const contract = readContract(env.REOPEN_CONTRACT_JSON);
    const reply = env.REOPEN_CONTRACT_REPLY ?? "";
    return JSON.stringify(evaluateReopenContractReply(contract, reply));
  }
  const closeReason = env.REOPEN_CONTRACT_REASON as CloseReason | undefined;
  const itemKind = (env.REOPEN_CONTRACT_KIND ?? "issue") as ItemKind;
  if (!closeReason) throw new Error("set REOPEN_CONTRACT_JSON or REOPEN_CONTRACT_REASON");
  const material: ReopenSourceMaterial = {
    version: 2,
    title: env.REOPEN_CONTRACT_TITLE ?? "item",
    body: env.REOPEN_CONTRACT_BODY ?? "",
    locked: env.REOPEN_CONTRACT_LOCKED === "true",
    close_guard_labels: (env.REOPEN_CONTRACT_LABELS ?? "")
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean),
  };
  const contract = reopenContractForClose({
    repository: env.REOPEN_CONTRACT_REPOSITORY ?? "openclaw/openclaw",
    number: Number(env.REOPEN_CONTRACT_NUMBER ?? "1"),
    itemKind,
    closeReason,
    fixedSha: env.REOPEN_CONTRACT_FIXED_SHA,
    headSha: env.REOPEN_CONTRACT_HEAD_SHA,
    sealedAt: env.REOPEN_CONTRACT_SEALED_AT,
    sourceMaterial: material,
  });
  return JSON.stringify({
    contract,
    paragraph: contract ? undefined : null,
    reply: env.REOPEN_CONTRACT_REPLY
      ? contract
        ? evaluateReopenContractReply(contract, env.REOPEN_CONTRACT_REPLY)
        : null
      : null,
  });
}

export function withReopenReceipt<T>(
  input: {
    root: string;
    env?: NodeJS.ProcessEnv;
    repository: string;
    number: number;
    commentId: number;
    kind: "issue" | "pull_request";
    slot: string;
  },
  write: () => T,
): T {
  const env = input.env ?? process.env;
  if (!workflowActionEventsEnabled(env)) return write();
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries({ ...env })) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const state = {
    index: 0,
    mutationAttemptCount: 0,
    startEventId: null,
    lastEventId: null,
    uncertainMutationObserved: false,
  };
  const context = {
    phase: ACTION_EVENT_PHASE_TYPES.commandReopenContract,
    operation: "reopen-contract",
    operationIdentity: {
      repository: input.repository,
      number: input.number,
      commentId: input.commentId,
      slot: input.slot,
    },
    component: "reopen-contract",
    subject: {
      repository: input.repository,
      kind: input.kind,
      number: input.number,
    },
    privacy: {
      classification: "internal" as const,
      redactionVersion: "1",
      fieldsDropped: ["body", "comment"],
    },
  };
  try {
    const attempt = startWorkflowMutationAttempt(input.root, state, input.slot, {
      ...context,
      slot: input.slot,
      phaseSeq: 1,
      idempotencyIdentity: context.operationIdentity,
    });
    if (!attempt.eventId) throw new Error("reopen receipt unavailable");
    try {
      const output = write();
      finishWorkflowMutationAttempt(input.root, attempt, "accepted", {
        ...context,
        slot: `${input.slot}-result`,
        phaseSeq: 2,
      });
      return output;
    } catch (error) {
      finishWorkflowMutationAttempt(input.root, attempt, "unknown", {
        ...context,
        slot: `${input.slot}-result`,
        phaseSeq: 2,
      });
      throw error;
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export function flattenGitHubPages(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  if (value.every((page) => Array.isArray(page))) return value.flat();
  return value;
}

function ghJson(args: string[], token: string): unknown {
  const result = spawnSync("gh", args, {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GH_TOKEN: token },
  });
  if (result.error || result.status !== 0) {
    throw new Error(result.stderr || result.error?.message || `gh exited ${result.status}`);
  }
  return JSON.parse(result.stdout || "null");
}

export function applyReopenContractFromGitHub(env: NodeJS.ProcessEnv = process.env): ReopenPlan {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const repo = env.TARGET_REPO;
  const number = env.ITEM_NUMBER;
  const commentId = Number(env.COMMENT_ID);
  if (!token || !repo || !number || !Number.isInteger(commentId)) {
    throw new Error("TARGET_REPO, ITEM_NUMBER, COMMENT_ID, and GH_TOKEN are required");
  }
  const item = ghJson(["api", `repos/${repo}/issues/${number}`], token) as {
    state?: string;
    locked?: boolean;
    pull_request?: { merged_at?: string | null };
  };
  const comments = flattenGitHubPages(
    ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments`], token),
  ) as Array<{ id?: number; body?: string; created_at?: string; user?: { login?: string } }>;
  const thread: ReopenThreadComment[] = comments.map((comment) => ({
    id: Number(comment.id),
    body: String(comment.body || ""),
    login: String(comment.user?.login || ""),
    createdAt: String(comment.created_at || ""),
  }));
  const plan = planReopenFromComments({
    comments: thread,
    replyId: commentId,
    botLogins: [...CLAWSWEEPER_APP_BOT_LOGINS],
    state: String(item.state || ""),
    merged: Boolean(item.pull_request?.merged_at),
    locked: item.locked === true,
  });
  const ledgerRoot = env.CLAWSWEEPER_ACTION_LEDGER_ROOT?.trim() || process.cwd();
  const kind = item.pull_request ? "pull_request" : "issue";
  if (plan.action === "reopen") {
    const path = item.pull_request ? `pulls/${number}` : `issues/${number}`;
    withReopenReceipt(
      {
        root: ledgerRoot,
        env,
        repository: repo,
        number: Number(number),
        commentId,
        kind,
        slot: "reopen",
      },
      () =>
        ghJson(["api", "--method", "PATCH", `repos/${repo}/${path}`, "-f", "state=open"], token),
    );
  }
  if (plan.action === "miss") {
    withReopenReceipt(
      {
        root: ledgerRoot,
        env,
        repository: repo,
        number: Number(number),
        commentId,
        kind,
        slot: "miss",
      },
      () =>
        ghJson(
          [
            "api",
            "--method",
            "POST",
            `repos/${repo}/issues/${number}/comments`,
            "-f",
            `body=${reopenMissingFactSentence(plan.missing)}`,
          ],
          token,
        ),
    );
  }
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes("--apply");
  const plan = apply ? applyReopenContractFromGitHub() : evaluateReopenContractCli();
  const finish = async () => {
    if (apply && workflowActionEventsEnabled()) {
      const root = process.env.CLAWSWEEPER_ACTION_LEDGER_ROOT?.trim() || process.cwd();
      await flushWorkflowActionEvents(root, { outputRoot: root });
    }
    process.stdout.write(`${typeof plan === "string" ? plan : JSON.stringify(plan)}\n`);
  };
  finish().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
