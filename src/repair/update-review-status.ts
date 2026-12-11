#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { ghJsonWithRetry, ghTextWithRetry } from "./github-cli.js";
import type { LooseRecord } from "./json-types.js";
import {
  terminalReviewFailureReason,
  type TerminalReviewFailureReason,
} from "../exact-review-failure-reason.js";
import { repoRoot } from "./paths.js";
import { CLAWSWEEPER_BOT_LOGINS } from "../clawsweeper-bot-identity.js";
import { isAllowedMutationActor } from "./comment-router/admission.js";
import { commaSet, issueNumberFromUrl, writePayload } from "./comment-router-utils.js";
import {
  automaticReviewCompleteSection,
  automaticReviewStartSection,
  refreshLegacyReceiptIntro,
  REVIEW_PROGRESS_START,
  REVIEW_PROGRESS_END,
} from "../automatic-review-receipt.js";

export type { TerminalReviewFailureReason } from "../exact-review-failure-reason.js";

type Options = {
  repo: string;
  itemNumber: number;
  statusCommentId: number;
  trustedBots: Set<string>;
  state: "reviewing" | "complete" | "closed" | "blocked";
  failureReason: TerminalReviewFailureReason | null;
  runUrl: string;
  heldBefore?: number;
  reviewHead?: string;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  await runReviewStatusUpdate(parseOptions(process.argv.slice(2)));
}

export function terminalReviewStatusCopy(reason: TerminalReviewFailureReason) {
  switch (reason) {
    case "staging_limit":
      return {
        reason:
          "This pull request is too large for automatic review. A maintainer needs to review it.",
        next: "",
      };
    case "findings":
      return {
        reason:
          "The input-safety check rejected material in this revision. No detected value, path, or scanner output is reproduced here.",
        next: "If this is a genuine credential, remove and rotate it. If it is an intentional test fixture, a maintainer must review and qualify it. Once resolved, request a fresh review.",
      };
    case "source_incompatible":
      return {
        reason:
          "ClawSweeper cannot prepare this revision for review: it has no valid exact Codex version pin, or its tracked files exceed the review checkout size limit.",
        next: "Fix the pin or shrink the tracked files, then update or rebase the revision and request a fresh review.",
      };
    default:
      return {
        reason:
          reason === "incomplete_source"
            ? "ClawSweeper could not verify the complete source for this revision."
            : "The input-safety check could not safely complete for this revision.",
        next: "Maintainers: inspect the linked workflow run and fix the failure, then request a fresh review or update the scanner policy as appropriate.",
      };
  }
}

export function renderReviewProgressSection(
  options: Pick<Options, "state" | "failureReason" | "runUrl">,
) {
  if (options.state === "reviewing") {
    return automaticReviewStartSection(options.runUrl);
  }
  if (options.state === "complete") {
    return automaticReviewCompleteSection(options.runUrl);
  }
  if (options.state === "closed") {
    return [
      REVIEW_PROGRESS_START,
      "### ClawSweeper review ended",
      "",
      "The pull request closed before ClawSweeper published a verdict for this run.",
      ...(options.runUrl ? ["", `[View the workflow run](${options.runUrl}).`] : []),
      REVIEW_PROGRESS_END,
    ].join("\n");
  }
  if (!options.failureReason) throw new Error("blocked review status requires a failure reason");
  const copy = terminalReviewStatusCopy(options.failureReason);
  return [
    REVIEW_PROGRESS_START,
    "### ClawSweeper review blocked",
    "",
    "Automated review did not run, so no review verdict was produced.",
    "",
    `**Reason:** ${copy.reason}`,
    "",
    options.failureReason === "source_incompatible"
      ? "ClawSweeper will not retry this unchanged revision."
      : "Automatic review is on hold, including after source changes.",
    ...(copy.next ? ["", `**Next step:** ${copy.next}`] : []),
    ...(options.runUrl ? ["", `[View the workflow run](${options.runUrl}).`] : []),
    REVIEW_PROGRESS_END,
  ].join("\n");
}

export function mergeReviewProgressSection(
  existingBody: string,
  options: Pick<Options, "state" | "failureReason" | "runUrl">,
) {
  const body = refreshLegacyReceiptIntro(existingBody);
  const section = renderReviewProgressSection(options);
  const start = body.indexOf(REVIEW_PROGRESS_START);
  const end = body.indexOf(REVIEW_PROGRESS_END);
  if (start >= 0 && end > start) {
    return `${body.slice(0, start).trimEnd()}\n\n${section}\n${body
      .slice(end + REVIEW_PROGRESS_END.length)
      .trimStart()}`.trimEnd();
  }
  return `${body.trimEnd()}\n\n${section}`;
}

async function runReviewStatusUpdate(options: Options) {
  let state = options.state;
  if (state === "reviewing" || state === "complete") {
    const pull = ghJsonWithRetry<{ state: string; head?: { sha?: string } }>([
      "api",
      `repos/${options.repo}/pulls/${options.itemNumber}`,
    ]);
    if (options.reviewHead && pull.head?.sha !== options.reviewHead) return;
    if (pull.state === "closed") {
      if (options.heldBefore === undefined) state = "closed";
    } else if (pull.state !== "open") throw new Error("could not verify pull request state");
  }
  const comment = fetchReviewAcknowledgement(options);
  if (options.heldBefore !== undefined) {
    const updated = Date.parse(String(comment.updated_at));
    // GitHub comment timestamps have second precision. An edit in the same
    // second as the request cannot be identified as the older hold.
    if (
      !(updated < Math.floor(options.heldBefore / 1000) * 1000) ||
      !String(comment.body).includes(REVIEW_PROGRESS_START + "\n### ClawSweeper review blocked\n")
    )
      return;
  }
  const body = mergeReviewProgressSection(String(comment.body), { ...options, state });
  const updated =
    body === comment.body
      ? comment
      : JSON.parse(
          ghTextWithRetry([
            "api",
            `repos/${options.repo}/issues/comments/${options.statusCommentId}`,
            "--method",
            "PATCH",
            "--input",
            writePayload(repoRoot(), `review-status-${options.statusCommentId}`, { body }),
          ]),
        );
  const commentId = Number(updated.id);
  const completedAt = String(updated.updated_at || "").trim();
  if (!reviewStatusMutationReceiptIsValid(updated, options.statusCommentId, body)) {
    throw new Error("review status mutation could not be verified");
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        "review_status_verified=true",
        `review_status_comment_id=${commentId}`,
        `review_status_completed_at=${new Date(Date.parse(completedAt)).toISOString()}`,
        "",
      ].join("\n"),
    );
  }
}

export function reviewStatusMutationReceiptIsValid(
  updated: LooseRecord,
  expectedCommentId: number,
  expectedBody: string,
) {
  return (
    Number(updated.id) === expectedCommentId &&
    Number.isFinite(Date.parse(String(updated.updated_at || "").trim())) &&
    updated.body === expectedBody
  );
}

function fetchReviewAcknowledgement(options: Options): LooseRecord {
  const comment = ghJsonWithRetry<LooseRecord>([
    "api",
    `repos/${options.repo}/issues/comments/${options.statusCommentId}`,
  ]);
  if (
    !isAllowedMutationActor(comment.user?.login, options.trustedBots) ||
    issueNumberFromUrl(comment.issue_url) !== options.itemNumber ||
    typeof comment.body !== "string" ||
    !new RegExp(`<!--\\s*clawsweeper-pr-ack:[^>]+\\s+item=${options.itemNumber}\\s*-->`).test(
      comment.body,
    )
  ) {
    throw new Error("review acknowledgement comment is missing or untrusted");
  }
  return comment;
}

export function parseOptions(argv: string[]): Options {
  const args: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (!arg.startsWith("--")) continue;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      args[arg.slice(2)] = "true";
      continue;
    }
    args[arg.slice(2)] = next;
    index += 1;
  }
  const repo = args.repo ?? process.env.TARGET_REPO ?? "";
  const itemNumber = Number(args["item-number"] ?? process.env.ITEM_NUMBER);
  const statusCommentId = Number(args["status-comment-id"] ?? process.env.STATUS_COMMENT_ID);
  const state = args.state ?? process.env.REVIEW_STATUS_STATE ?? "";
  const rawFailureReason = args["failure-reason"] ?? process.env.REVIEW_FAILURE_REASON ?? "";
  const failureReason = terminalReviewFailureReason(rawFailureReason);
  const runUrl = args["run-url"] ?? process.env.RUN_URL ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("invalid repository");
  if (!Number.isSafeInteger(itemNumber) || itemNumber < 1) throw new Error("invalid item number");
  if (!Number.isSafeInteger(statusCommentId) || statusCommentId < 1) {
    throw new Error("invalid review acknowledgement comment id");
  }
  if (state !== "reviewing" && state !== "complete" && state !== "closed" && state !== "blocked") {
    throw new Error("invalid review status state");
  }
  if ((state === "blocked") !== Boolean(failureReason)) {
    throw new Error("review failure reason does not match status state");
  }
  if (
    runUrl &&
    !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[1-9]\d*$/.test(
      runUrl,
    )
  ) {
    throw new Error("invalid workflow run URL");
  }
  const heldBefore = args["held-before"] === undefined ? undefined : Number(args["held-before"]);
  const reviewHead = args["review-head"];
  if (heldBefore !== undefined || reviewHead !== undefined) {
    if (
      state !== "complete" ||
      !Number.isSafeInteger(heldBefore) ||
      !(Number(heldBefore) > 0) ||
      !/^[0-9a-f]{40}$/.test(reviewHead ?? "")
    )
      throw new Error("invalid completed review hold boundary");
  }
  return {
    ...(heldBefore !== undefined && reviewHead ? { heldBefore, reviewHead } : {}),
    repo,
    itemNumber,
    statusCommentId,
    trustedBots: commaSet(
      args["trusted-bots"] ??
        process.env.CLAWSWEEPER_TRUSTED_BOTS ??
        [...CLAWSWEEPER_BOT_LOGINS].join(","),
    ),
    state,
    failureReason,
    runUrl,
  };
}
