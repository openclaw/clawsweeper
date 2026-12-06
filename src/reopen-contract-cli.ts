import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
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
  if (plan.action === "reopen") {
    const path = item.pull_request ? `pulls/${number}` : `issues/${number}`;
    ghJson(["api", "--method", "PATCH", `repos/${repo}/${path}`, "-f", "state=open"], token);
  }
  if (plan.action === "miss") {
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
    );
  }
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = process.argv.includes("--apply")
    ? applyReopenContractFromGitHub()
    : evaluateReopenContractCli();
  process.stdout.write(`${typeof plan === "string" ? plan : JSON.stringify(plan)}\n`);
}
