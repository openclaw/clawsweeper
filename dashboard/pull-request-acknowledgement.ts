import {
  AUTOMATIC_PR_RECEIPT,
  automaticReviewCompleteSection,
  automaticReviewStartSection,
  refreshLegacyReceiptIntro,
  REVIEW_PROGRESS_START,
  REVIEW_PROGRESS_END,
} from "../src/automatic-review-receipt.ts";
import {
  CLAWSWEEPER_APP_BOT_LOGINS,
  CLAWSWEEPER_BOT_LOGINS,
} from "../src/clawsweeper-bot-identity.ts";
import { MAINTAINER_REVIEW_REMINDER } from "../src/maintainer-review-policy.ts";

type GitHubJsonRequest = (options: {
  path: string;
  method?: string;
  body?: unknown;
  errorLabel: string;
}) => Promise<unknown>;

type PullRequestAcknowledgementOptions = {
  githubJson: GitHubJsonRequest;
  targetRepo: string;
  itemNumber: number;
  sourceAction: string;
  maintainerOptIn?: boolean;
};

const MAX_PULL_REQUEST_ACKNOWLEDGEMENT_PAGES = 10;
const inFlightPullRequestAcknowledgements = new Map<string, Promise<number | null>>();

export type PullRequestAcknowledgementResolution =
  | { outcome: "resolved"; commentId: number | null }
  | { outcome: "lookup_limit"; commentId: null };

class PullRequestAcknowledgementLookupLimitError extends Error {
  constructor() {
    super("pull_request_acknowledgement_lookup_limit_reached");
  }
}

export async function resolvePullRequestAcknowledgement(
  options: PullRequestAcknowledgementOptions,
): Promise<PullRequestAcknowledgementResolution> {
  const createsReceipt = ["opened", "ready_for_review"].includes(options.sourceAction);
  if (options.maintainerOptIn && !createsReceipt) return { outcome: "resolved", commentId: null };
  try {
    return {
      outcome: "resolved",
      commentId: createsReceipt
        ? await createPullRequestAcknowledgementOnce(options)
        : await prunePullRequestAcknowledgements(options),
    };
  } catch (error) {
    if (!(error instanceof PullRequestAcknowledgementLookupLimitError)) throw error;
    // A capped search cannot prove receipt absence or safely choose among
    // receipts. Treat it as unavailable without mutating comments; review
    // admission is intentionally allowed to continue.
    return { outcome: "lookup_limit", commentId: null };
  }
}

function ownedAcknowledgementBody(
  comment: Record<string, unknown>,
  targetRepo: string,
  itemNumber: number,
  commentId: number,
): string | null {
  const body = comment.body;
  if (
    comment.id !== commentId ||
    String(comment.issue_url).toLowerCase() !==
      `https://api.github.com/repos/${targetRepo.toLowerCase()}/issues/${itemNumber}` ||
    !CLAWSWEEPER_APP_BOT_LOGINS.has(String(objectValue(comment.user).login).toLowerCase()) ||
    typeof body !== "string" ||
    !new RegExp(
      `^<!-- clawsweeper-pr-ack:(?:opened|ready_for_review) item=${itemNumber} -->$`,
      "m",
    ).test(body) ||
    body.indexOf(REVIEW_PROGRESS_START) !== body.lastIndexOf(REVIEW_PROGRESS_START) ||
    body.indexOf(REVIEW_PROGRESS_END) !== body.lastIndexOf(REVIEW_PROGRESS_END)
  )
    return null;
  return body;
}

export function supersededAcknowledgementBody(
  comment: Record<string, unknown>,
  targetRepo: string,
  itemNumber: number,
  commentId: number,
  runUrl: string,
): string | null {
  const body = ownedAcknowledgementBody(comment, targetRepo, itemNumber, commentId);
  if (body === null) return null;
  const start = automaticReviewStartSection(runUrl);
  const complete = automaticReviewCompleteSection(runUrl);
  const generationFinished = body.includes(complete);
  if (!generationFinished && !body.includes(start)) return null;
  return refreshLegacyReceiptIntro(body).replace(
    generationFinished ? complete : start,
    [
      REVIEW_PROGRESS_START,
      "### ClawSweeper review superseded",
      "",
      generationFinished
        ? "ClawSweeper finished reviewing an earlier revision. A newer revision superseded that attempt."
        : "A newer revision replaced this review attempt before it published a verdict.",
      "",
      `[View the superseded run](${runUrl}).`,
      REVIEW_PROGRESS_END,
    ].join("\n"),
  );
}

export async function completedReviewHoldEdit(
  options: Pick<PullRequestAcknowledgementOptions, "githubJson" | "targetRepo" | "itemNumber">,
  reviewHeadSha: string,
  holdBefore: number,
  runUrl: string,
) {
  const comments = await listPullRequestAcknowledgements(options, null);
  const comment = comments.sort(compareAcknowledgementKeepPriority)[0];
  if (!comment || !(Date.parse(String(comment.updated_at)) < Math.floor(holdBefore / 1000) * 1000))
    return null;
  const id = Number(comment.id);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const body = ownedAcknowledgementBody(comment, options.targetRepo, options.itemNumber, id);
  if (!body) return null;
  const start = body.indexOf(REVIEW_PROGRESS_START);
  const heading = body.slice(start + REVIEW_PROGRESS_START.length);
  if (!/^\n### ClawSweeper review (?:blocked|started|interrupted)\n/.test(heading)) return null;
  const end = body.indexOf(REVIEW_PROGRESS_END);
  if (start < 0 || end < start) return null;
  const pull = objectValue(
    await options.githubJson({
      path: `/repos/${options.targetRepo}/pulls/${options.itemNumber}`,
      errorLabel: "completed review head",
    }),
  );
  if (
    (pull.state !== "open" && pull.state !== "closed") ||
    objectValue(pull.head).sha !== reviewHeadSha
  )
    return null;
  return {
    id,
    body: refreshLegacyReceiptIntro(
      body.slice(0, start) +
        automaticReviewCompleteSection(runUrl) +
        body.slice(end + REVIEW_PROGRESS_END.length),
    ),
  };
}

export async function settlePullRequestAcknowledgement(options: PullRequestAcknowledgementOptions) {
  await prunePullRequestAcknowledgements(
    options,
    options.maintainerOptIn ? null : 24 * 60 * 60 * 1000,
  );
}

async function createPullRequestAcknowledgementOnce(options: PullRequestAcknowledgementOptions) {
  const key = `${options.targetRepo.toLowerCase()}:${options.itemNumber}:${acknowledgementPrefix(options)}`;
  const pending = inFlightPullRequestAcknowledgements.get(key);
  if (pending) return pending;
  const next = createPullRequestAcknowledgement(options).finally(() => {
    inFlightPullRequestAcknowledgements.delete(key);
  });
  inFlightPullRequestAcknowledgements.set(key, next);
  return next;
}

async function createPullRequestAcknowledgement(options: PullRequestAcknowledgementOptions) {
  const existingId = await prunePullRequestAcknowledgements(options);
  if (existingId) return existingId;
  const marker = `<!-- ${acknowledgementPrefix(options)}${options.sourceAction} item=${options.itemNumber} -->`;
  const payload = objectValue(
    await options.githubJson({
      path: `/repos/${options.targetRepo}/issues/${options.itemNumber}/comments`,
      method: "POST",
      body: {
        body: options.maintainerOptIn
          ? `${marker}\n${MAINTAINER_REVIEW_REMINDER}`
          : `${marker}\n${AUTOMATIC_PR_RECEIPT}`,
      },
      errorLabel: "ClawSweeper ack comment",
    }),
  );
  return (await prunePullRequestAcknowledgements(options)) || Number(payload.id) || null;
}

async function prunePullRequestAcknowledgements(
  options: PullRequestAcknowledgementOptions,
  sinceMs: number | null = null,
) {
  const comments = await listPullRequestAcknowledgements(options, sinceMs);
  if (!comments.length) return null;
  const hasStatusComment = comments.some(isStatusBearingAcknowledgement);
  comments.sort(compareAcknowledgementKeepPriority);
  const keepId = Number(comments[0]?.id) || null;
  for (const comment of comments) {
    const id = Number(comment.id) || 0;
    if (id <= 0 || id === keepId) continue;
    if (hasStatusComment && isStatusBearingAcknowledgement(comment)) continue;
    await options
      .githubJson({
        path: `/repos/${options.targetRepo}/issues/comments/${id}`,
        method: "DELETE",
        errorLabel: "ClawSweeper duplicate ack cleanup",
      })
      .catch((error) => {
        if (!String((error as Error)?.message || "").includes("404")) throw error;
        return null;
      });
  }
  return keepId;
}

async function listPullRequestAcknowledgements(
  options: Omit<PullRequestAcknowledgementOptions, "sourceAction">,
  sinceMs: number | null,
) {
  const comments: Record<string, unknown>[] = [];
  const suffix = ` item=${options.itemNumber} -->`;
  const since =
    sinceMs === null
      ? ""
      : `&since=${encodeURIComponent(new Date(Date.now() - sinceMs).toISOString())}`;
  for (let page = 1; page <= MAX_PULL_REQUEST_ACKNOWLEDGEMENT_PAGES; page += 1) {
    const payload = await options.githubJson({
      path: `/repos/${options.targetRepo}/issues/${options.itemNumber}/comments?per_page=100&page=${page}${since}`,
      method: "GET",
      errorLabel: "ClawSweeper ack comment lookup",
    });
    if (!Array.isArray(payload)) throw new Error("invalid pull request acknowledgement page");
    const records = payload.map(objectValue);
    comments.push(
      ...records.filter((comment) => {
        const body = String(comment.body || "");
        const login = String(objectValue(comment.user).login || "")
          .trim()
          .toLowerCase();
        return (
          body.includes(acknowledgementPrefix(options)) &&
          body.includes(suffix) &&
          CLAWSWEEPER_BOT_LOGINS.has(login)
        );
      }),
    );
    if (records.length < 100) return comments;
  }
  throw new PullRequestAcknowledgementLookupLimitError();
}

function compareAcknowledgementKeepPriority(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
) {
  const leftStatus = isStatusBearingAcknowledgement(left) ? 1 : 0;
  const rightStatus = isStatusBearingAcknowledgement(right) ? 1 : 0;
  if (leftStatus !== rightStatus) return rightStatus - leftStatus;
  if (leftStatus > 0) {
    const leftUpdated = String(left.updated_at || left.created_at || "");
    const rightUpdated = String(right.updated_at || right.created_at || "");
    return (
      rightUpdated.localeCompare(leftUpdated) || (Number(right.id) || 0) - (Number(left.id) || 0)
    );
  }
  const leftCreated = String(left.created_at || "");
  const rightCreated = String(right.created_at || "");
  return (
    leftCreated.localeCompare(rightCreated) || (Number(left.id) || 0) - (Number(right.id) || 0)
  );
}

function isStatusBearingAcknowledgement(comment: Record<string, unknown>) {
  const body = String(comment.body || "");
  return (
    body.includes("clawsweeper-command-status:") ||
    body.includes("<!-- clawsweeper-command-progress:start -->") ||
    body.includes("<!-- clawsweeper-review-progress:start -->")
  );
}

function acknowledgementPrefix(
  options: Pick<PullRequestAcknowledgementOptions, "maintainerOptIn">,
) {
  return options.maintainerOptIn ? "clawsweeper-maintainer-opt-in:" : "clawsweeper-pr-ack:";
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
