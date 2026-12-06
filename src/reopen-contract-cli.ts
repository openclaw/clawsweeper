import { pathToFileURL } from "node:url";
import {
  evaluateReopenContractReply,
  reopenContractForClose,
  type ReopenContract,
  type ReopenSourceMaterial,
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${evaluateReopenContractCli()}\n`);
}
