#!/usr/bin/env node
import crypto from "node:crypto";
import { sha256 } from "../content-hash.js";
import http from "node:http";

import { CLAWSWEEPER_BOT_LOGINS } from "../clawsweeper-bot-identity.js";
import { repositoryProfileFor } from "../repository-profiles.js";
import {
  hostedTargetRetryableAdmission,
  probeHostedPublicTarget,
  type HostedTargetAdmission,
} from "../hosted-target-admission.js";
import { asJsonObject, type JsonValue, type LooseRecord } from "./json-types.js";
import {
  isAssistPublicationCommentBody,
  isProofNudgeCommentBody,
  parseCommand,
  reviewCommandAccess,
} from "./comment-router/admission.js";
import { staleClosedItemCommandReason } from "./comment-router-core.js";
import { adaptiveReviewBudgetForPullRequest } from "./adaptive-review-budget.js";
import {
  closeGuardRemovalRequestsReview,
  reviewSourceRevisionLabels,
} from "./exact-review-guard-labels.js";
import { commentBodySha256 } from "./comment-router-utils.js";
import {
  directReReviewAdditionalPrompt,
  reReviewContextFromClawSweeperComment,
} from "./comment-command-text.js";
import { directReReviewIntake } from "./direct-re-review-admission.js";
import { postExactReviewCommandIntake } from "./exact-review-command-queue.js";
import {
  compareCommandAckKeepPriority,
  isCommandAckStatusComment,
} from "./command-ack-convergence.js";
import { commandAckMarker } from "./markers.js";
import { requiresMaintainerReviewRequest } from "../maintainer-review-policy.js";

const DEFAULT_PORT = 8787;
export const WEBHOOK_MAX_BODY_BYTES = 2 * 1024 * 1024;
const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const REVIEW_REPO = "openclaw/clawsweeper";
const COMMAND_PATTERN =
  /(^|[ \t\r\n])@(?:clawsweeper|openclaw-clawsweeper)\b(?:\[bot\])?|(^|[ \t\r\n])\/(?:clawsweeper|review|re-review|rerun[ -]?review|status|explain|fix|build|implement|create[ -]?pr|fix[ -]?issue|autofix|auto[ -]?fix|automerge|auto[ -]?merge|approve|stop|autoclose)\b/i;
const ISSUE_ITEM_ACTIONS = new Set(["opened", "reopened", "edited", "unlocked", "unlabeled"]);
const PULL_ITEM_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
  "converted_to_draft",
  "edited",
  "unlocked",
  "unlabeled",
]);
const DEFAULT_FAST_ACK_SETTLE_DELAYS_MS = [250, 1500, 10_000];
const inFlightFastAcks = new Map<string, Promise<number>>();

type AcceptedIssueCommentWebhook = {
  accepted: true;
  type: "issue_comment";
  targetRepo: string;
  targetBranch: string;
  itemNumber: number;
  itemKind: "issue" | "pull_request";
  itemState: string;
  commentId: number;
  installationId: number;
  sourceAction: string;
  commentBody: string;
  commentAuthor: string;
  commentUrl: string;
  maintainerAuthorized: boolean;
  commentUpdatedAt?: string;
  commentBodySha256?: string;
};

type AcceptedItemWebhook = {
  accepted: true;
  type: "item";
  targetRepo: string;
  targetBranch: string;
  itemNumber: number;
  itemKind: "issue" | "pull_request";
  installationId: number;
  sourceEvent: "issues" | "pull_request";
  sourceAction: string;
  supersedesInProgress: boolean;
  sourceHeadSha?: string;
  sourceBaseSha?: string;
  sourceIsDraft?: boolean;
  sourceContentRevision?: string;
  sourceUpdatedAt?: string;
  codexTimeoutMs?: number;
  mediaProofTimeoutMs?: number;
};

type AcceptedWebhook = AcceptedIssueCommentWebhook | AcceptedItemWebhook;

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer();
}

export function startServer() {
  const port = Number.parseInt(process.env.PORT ?? String(DEFAULT_PORT), 10) || DEFAULT_PORT;
  const server = http.createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.listen(port, () => {
    console.log(`[clawsweeper webhook] listening on :${port}`);
  });
}

async function handleRequest(request: http.IncomingMessage, response: http.ServerResponse) {
  if (request.method !== "POST" || request.url !== "/github/webhook") {
    response.writeHead(404).end("not found\n");
    return;
  }
  try {
    const body = await readBody(request);
    verifyGitHubSignature({
      secret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
      signature: String(request.headers["x-hub-signature-256"] ?? ""),
      body,
    });
    const event = String(request.headers["x-github-event"] ?? "");
    const payload = JSON.parse(body) as LooseRecord;
    const result = await handleGitHubWebhook({ event, payload });
    response.writeHead(result.statusCode, { "content-type": "application/json" });
    response.end(`${JSON.stringify(result.body)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[clawsweeper webhook] ${message}`);
    const retryable = /command intake failed \(HTTP (?:429|5\d\d)\)|aborted|timed out/i.test(
      message,
    );
    if (!request.readableEnded) response.setHeader("connection", "close");
    response.writeHead(retryable ? 503 : 400, { "content-type": "application/json" });
    response.end(
      `${JSON.stringify(retryable ? { ok: false, retryable: true } : { ok: false, error: message })}\n`,
    );
  }
}

export async function handleGitHubWebhook({
  event,
  payload,
}: {
  event: string;
  payload: LooseRecord;
}) {
  const decision = classifyWebhook({ event, payload });
  if (!decision.accepted) return { statusCode: 202, body: decision };
  const accepted = decision as AcceptedWebhook;
  const appJwt = createAppJwt();
  let reviewInstallationId = 0;
  let admission: HostedTargetAdmission;
  try {
    reviewInstallationId = await reviewRepoInstallationId({ appJwt });
    const metadataToken = await createInstallationToken({
      appJwt,
      installationId: reviewInstallationId,
      label: REVIEW_REPO,
      repositories: [repoName(REVIEW_REPO)],
      permissions: { metadata: "read" },
    });
    admission = await probeHostedPublicTarget(accepted.targetRepo, metadataToken, fetch);
  } catch (error) {
    admission = hostedTargetRetryableAdmission(error);
  }
  if (admission.outcome !== "public") return standaloneAdmissionResponse(admission);

  if (
    accepted.type === "issue_comment" &&
    accepted.itemState === "open" &&
    reReviewContextFromClawSweeperComment(accepted.commentBody) !== null
  ) {
    const intake = directReReviewIntake({
      targetRepo: accepted.targetRepo,
      targetBranch: accepted.targetBranch,
      itemNumber: accepted.itemNumber,
      itemKind: accepted.itemKind,
      installationId: accepted.installationId,
      sourceCommentId: accepted.commentId,
      sourceCommentUpdatedAt: accepted.commentUpdatedAt ?? "",
      commandBodyDigest: accepted.commentBodySha256 ?? "",
      commandOrigin: "hosted_webhook",
      additionalPrompt: directReReviewAdditionalPrompt({
        body: accepted.commentBody,
        maintainerAuthorized: accepted.maintainerAuthorized,
        author: accepted.commentAuthor,
        commentUrl: accepted.commentUrl,
      }),
    });
    const result = await postExactReviewCommandIntake({
      queueUrl:
        process.env.CLAWSWEEPER_EXACT_REVIEW_QUEUE_URL ||
        process.env.QUEUE_URL ||
        "https://clawsweeper.openclaw.ai",
      secret: process.env.CLAWSWEEPER_WEBHOOK_SECRET || "",
      intake,
    });
    return { statusCode: 202, body: { ok: true, ...result } };
  }

  const dispatchToken = await createReviewRepoDispatchToken({ appJwt, reviewInstallationId });

  if (accepted.type === "item") {
    await dispatchItemReview({ token: dispatchToken, accepted });
    return { statusCode: 202, body: { ok: true, dispatched: "clawsweeper_item" } };
  }

  const targetToken = await createInstallationToken({
    appJwt,
    installationId: accepted.installationId,
    label: accepted.targetRepo,
    repositories: [repoName(accepted.targetRepo)],
    permissions: {
      issues: "write",
      pull_requests: "write",
    },
  });
  let permission: unknown;
  try {
    permission = await githubFetch({
      token: targetToken,
      path: `/repos/${accepted.targetRepo}/collaborators/${encodeURIComponent(accepted.commentAuthor)}/permission`,
      method: "GET",
    });
  } catch {
    return {
      statusCode: 503,
      body: { ok: false, error: "requester_permission_unavailable", retryable: true },
    };
  }
  const now = Date.now();
  const access = reviewCommandAccess({
    repository: accepted.targetRepo,
    actor: accepted.commentAuthor,
    now,
    maxAgeMs: 0,
    repositoryPermission: {
      repository: accepted.targetRepo,
      actor: accepted.commentAuthor,
      value: permission,
      observedAt: new Date(now).toISOString(),
    },
  });
  if (!access.allowed)
    return {
      statusCode: 202,
      body: { ok: true, accepted: false, reason: "requester_not_authorized" },
    };
  const statusCommentId = await createFastAckCommentOnce({
    token: targetToken,
    repo: accepted.targetRepo,
    itemNumber: accepted.itemNumber,
    sourceCommentId: accepted.commentId,
  });
  await addReaction({
    token: targetToken,
    repo: accepted.targetRepo,
    commentId: accepted.commentId,
    content: "eyes",
  });
  await dispatchCommentRouter({
    token: dispatchToken,
    targetRepo: accepted.targetRepo,
    targetBranch: accepted.targetBranch,
    itemNumber: accepted.itemNumber,
    commentId: accepted.commentId,
    statusCommentId,
    sourceAction: accepted.sourceAction,
    ...(accepted.commentUpdatedAt ? { commentUpdatedAt: accepted.commentUpdatedAt } : {}),
    ...(accepted.commentBodySha256 ? { commentBodyDigest: accepted.commentBodySha256 } : {}),
  });
  settleFastAckComments({
    token: targetToken,
    repo: accepted.targetRepo,
    itemNumber: accepted.itemNumber,
    sourceCommentId: accepted.commentId,
    delaysMs: fastAckSettleDelaysMs(process.env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS),
  });
  return { statusCode: 202, body: { ok: true, status_comment_id: statusCommentId } };
}

export function classifyWebhook({ event, payload }: { event: string; payload: LooseRecord }) {
  const comment = classifyIssueCommentWebhook({ event, payload });
  if (comment.accepted || comment.reason !== "not issue_comment") return comment;
  return classifyItemWebhook({ event, payload });
}

export function classifyIssueCommentWebhook({
  event,
  payload,
}: {
  event: string;
  payload: LooseRecord;
}) {
  if (event !== "issue_comment") return { accepted: false, reason: "not issue_comment" };
  if (!["created", "edited"].includes(String(payload.action ?? ""))) {
    return { accepted: false, reason: "unsupported action" };
  }
  const comment = asJsonObject(payload.comment);
  const issue = asJsonObject(payload.issue);
  const repo = asJsonObject(payload.repository);
  if (isAssistPublicationCommentBody(String(comment.body ?? ""))) {
    return { accepted: false, reason: "assist publication comment" };
  }
  if (isProofNudgeCommentBody(String(comment.body ?? ""))) {
    return { accepted: false, reason: "proof nudge comment" };
  }
  if (!COMMAND_PATTERN.test(String(comment.body ?? ""))) {
    return { accepted: false, reason: "no ClawSweeper command" };
  }
  const parsedCommand = parseCommand(String(comment.body ?? ""));
  if (!parsedCommand) return { accepted: false, reason: "no routable ClawSweeper command" };
  const targetRepo = String(repo.full_name ?? "");
  const targetBranch = targetDefaultBranch(repo);
  if (!isEligibleRepositoryPayload(repo)) {
    return { accepted: false, reason: "repository not eligible" };
  }
  const staleReason = staleClosedItemCommandReason({
    command: {
      intent: parsedCommand?.intent,
      comment_created_at: comment.created_at,
      comment_updated_at: comment.updated_at,
    },
    issue,
    pull: issue.pull_request,
  });
  if (staleReason) return { accepted: false, reason: staleReason };
  const itemNumber = Number(issue.number);
  const commentId = Number(comment.id);
  const installationId = Number(asJsonObject(payload.installation).id);
  if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
    return { accepted: false, reason: "missing issue number" };
  }
  if (!Number.isInteger(commentId) || commentId <= 0) {
    return { accepted: false, reason: "missing comment id" };
  }
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return { accepted: false, reason: "missing installation id" };
  }
  const commentUpdatedAt = exactWebhookTimestamp(comment.updated_at);
  return {
    accepted: true,
    type: "issue_comment",
    targetRepo,
    targetBranch,
    itemNumber,
    itemKind: issue.pull_request ? "pull_request" : "issue",
    itemState: String(issue.state ?? "").toLowerCase(),
    commentId,
    installationId,
    sourceAction: String(payload.action ?? "created"),
    commentBody: String(comment.body ?? ""),
    commentAuthor: String(asJsonObject(comment.user).login ?? ""),
    commentUrl: String(comment.html_url ?? ""),
    maintainerAuthorized: false,
    ...(commentUpdatedAt
      ? {
          commentUpdatedAt,
          commentBodySha256: commentBodySha256(comment.body),
        }
      : {}),
  };
}

function exactWebhookTimestamp(value: JsonValue) {
  const text = String(value ?? "").trim();
  return text && Number.isFinite(Date.parse(text)) ? text : null;
}

export function classifyItemWebhook({ event, payload }: { event: string; payload: LooseRecord }) {
  const action = String(payload.action ?? "");
  const repo = asJsonObject(payload.repository);
  if (!isEligibleRepositoryPayload(repo))
    return { accepted: false, reason: "repository not eligible" };
  const targetRepo = String(repo.full_name ?? "");
  const targetBranch = targetDefaultBranch(repo);
  const installationId = Number(asJsonObject(payload.installation).id);
  if (!Number.isInteger(installationId) || installationId <= 0) {
    return { accepted: false, reason: "missing installation id" };
  }

  if (event === "issues") {
    if (!ISSUE_ITEM_ACTIONS.has(action)) return { accepted: false, reason: "unsupported action" };
    if (action === "unlabeled" && !isReviewRequestingLabelRemoval(payload)) {
      return { accepted: false, reason: "unsupported action" };
    }
    const issue = asJsonObject(payload.issue);
    if (requiresMaintainerReviewRequest(issue)) {
      return { accepted: false, reason: "maintainer review requires an explicit request" };
    }
    const itemNumber = Number(issue.number);
    if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
      return { accepted: false, reason: "missing issue number" };
    }
    const sourceContentRevision = itemContentRevision(issue);
    const sourceUpdatedAt = exactWebhookTimestamp(issue.updated_at);
    return {
      accepted: true,
      type: "item",
      targetRepo,
      targetBranch,
      itemNumber,
      itemKind: "issue",
      installationId,
      sourceEvent: "issues",
      sourceAction: action,
      ...(sourceContentRevision ? { sourceContentRevision } : {}),
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      supersedesInProgress: ["edited", "unlocked", "unlabeled"].includes(action),
    };
  }

  if (event === "pull_request") {
    if (!PULL_ITEM_ACTIONS.has(action)) return { accepted: false, reason: "unsupported action" };
    if (action === "unlabeled" && !isReviewRequestingLabelRemoval(payload)) {
      return { accepted: false, reason: "unsupported action" };
    }
    const pull = asJsonObject(payload.pull_request);
    if (requiresMaintainerReviewRequest(pull)) {
      return { accepted: false, reason: "maintainer review requires an explicit request" };
    }
    const itemNumber = Number(pull.number);
    if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
      return { accepted: false, reason: "missing pull request number" };
    }
    const sourceHeadSha = String(asJsonObject(pull.head).sha ?? "")
      .trim()
      .toLowerCase();
    const sourceBaseSha = String(asJsonObject(pull.base).sha ?? "")
      .trim()
      .toLowerCase();
    const sourceContentRevision = itemContentRevision(pull);
    const sourceUpdatedAt = exactWebhookTimestamp(pull.updated_at);
    const reviewBudget = adaptiveReviewBudgetForPullRequest(pull);
    return {
      accepted: true,
      type: "item",
      targetRepo,
      targetBranch,
      itemNumber,
      itemKind: "pull_request",
      installationId,
      sourceEvent: "pull_request",
      sourceAction: action,
      ...(/^[0-9a-f]{40}$/.test(sourceHeadSha) ? { sourceHeadSha } : {}),
      ...(/^[0-9a-f]{40}$/.test(sourceBaseSha) ? { sourceBaseSha } : {}),
      ...(typeof pull.draft === "boolean" ? { sourceIsDraft: pull.draft } : {}),
      ...(sourceContentRevision ? { sourceContentRevision } : {}),
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      supersedesInProgress: [
        "edited",
        "synchronize",
        "ready_for_review",
        "unlocked",
        "unlabeled",
      ].includes(action),
      codexTimeoutMs: reviewBudget.codexTimeoutMs,
      mediaProofTimeoutMs: reviewBudget.mediaProofTimeoutMs,
    };
  }

  return { accepted: false, reason: "unsupported event" };
}

function itemContentRevision(item: LooseRecord) {
  const revisionMaterial = sourceRevisionMaterial(item);
  if (!revisionMaterial) return null;
  return sha256(JSON.stringify(revisionMaterial));
}

function sourceRevisionMaterial(source: LooseRecord) {
  if (
    typeof source.title !== "string" ||
    (source.body !== null && typeof source.body !== "string") ||
    typeof source.locked !== "boolean" ||
    !Array.isArray(source.labels)
  ) {
    return null;
  }
  return {
    version: 2,
    title: source.title,
    body: source.body || "",
    locked: source.locked,
    close_guard_labels: reviewSourceRevisionLabels(source.labels, {
      preserveAutomationModeLabels: true,
    }),
  };
}

function isReviewRequestingLabelRemoval(payload: LooseRecord) {
  return closeGuardRemovalRequestsReview(
    asJsonObject(payload.label).name,
    isClawsweeperWebhookSender(asJsonObject(payload.sender)),
  );
}

export function adaptiveCodexTimeoutMsForTest(pull: LooseRecord) {
  return adaptiveReviewBudgetForPullRequest(pull).codexTimeoutMs;
}

function isEligibleRepositoryPayload(repo: LooseRecord) {
  const targetRepo = String(repo.full_name ?? "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepo)) return false;
  if (Boolean(repo.private) || Boolean(repo.archived) || Boolean(repo.fork)) return false;
  if (repo.has_issues === false) return false;
  try {
    repositoryProfileFor(targetRepo);
    return true;
  } catch {
    return false;
  }
}

function targetDefaultBranch(repo: LooseRecord) {
  const branch = String(repo.default_branch ?? "main").trim() || "main";
  return /^[A-Za-z0-9_./-]+$/.test(branch) ? branch : "main";
}

// REST gives the App login with the "[bot]" suffix. Do not match the plain
// "clawsweeper" login here, because the caller deletes the comments it finds.
function isClawsweeperWebhookSender(sender: LooseRecord) {
  const login = normalizedLogin(sender.login);
  return login.endsWith("[bot]") && CLAWSWEEPER_BOT_LOGINS.has(login);
}

function normalizedLogin(value: JsonValue) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

export function renderFastAckComment(sourceCommentId: number) {
  return [
    commandAckMarker(sourceCommentId),
    "🦞👀",
    "ClawSweeper picked this up.",
    "",
    "Command router queued. I will update this comment with the next step.",
  ].join("\n");
}

export function verifyGitHubSignature({
  secret,
  signature,
  body,
}: {
  secret: string;
  signature: string;
  body: string;
}) {
  if (!secret) throw new Error("CLAWSWEEPER_WEBHOOK_SECRET is required");
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
  const actual = String(signature ?? "");
  if (
    expected.length !== actual.length ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
  ) {
    throw new Error("invalid GitHub webhook signature");
  }
}

async function createInstallationToken({
  appJwt,
  installationId,
  label,
  repositories,
  permissions,
}: {
  appJwt: string;
  installationId: number;
  label: string;
  repositories: string[];
  permissions: LooseRecord;
}) {
  const response = await githubFetch({
    token: appJwt,
    path: `/app/installations/${installationId}/access_tokens`,
    method: "POST",
    body: {
      repositories: repositories.filter(Boolean),
      permissions,
    },
    authScheme: "Bearer",
  });
  const token = String(response.token ?? "");
  if (!token) throw new Error(`installation token response missing token for ${label}`);
  return token;
}

async function reviewRepoInstallationId({ appJwt }: { appJwt: string }) {
  const installation = await githubFetch({
    token: appJwt,
    path: `/repos/${REVIEW_REPO}/installation`,
    method: "GET",
    authScheme: "Bearer",
  });
  const installationId = Number(installation.id);
  if (!Number.isInteger(installationId) || installationId <= 0) {
    throw new Error(`review repo installation response missing id for ${REVIEW_REPO}`);
  }
  return installationId;
}

async function createReviewRepoDispatchToken({
  appJwt,
  reviewInstallationId,
}: {
  appJwt: string;
  reviewInstallationId: number;
}) {
  return createInstallationToken({
    appJwt,
    installationId: reviewInstallationId,
    label: REVIEW_REPO,
    repositories: [repoName(REVIEW_REPO)],
    permissions: {
      contents: "write",
    },
  });
}

function standaloneAdmissionResponse(admission: HostedTargetAdmission) {
  return admission.outcome === "terminal"
    ? {
        statusCode: 202,
        body: { ok: false, accepted: false, reason: "private_target_unsupported" },
      }
    : {
        statusCode: 503,
        body: { ok: false, error: "target_visibility_unverified", retryable: true },
      };
}

function createAppJwt() {
  const appIssuer = process.env.CLAWSWEEPER_APP_ID || process.env.CLAWSWEEPER_APP_CLIENT_ID;
  const privateKey = normalizePrivateKey(process.env.CLAWSWEEPER_APP_PRIVATE_KEY ?? "");
  if (!appIssuer || !privateKey)
    throw new Error("GitHub App id/client id and private key are required");
  return signAppJwt({ issuer: appIssuer, privateKey });
}

function signAppJwt({ issuer, privateKey }: { issuer: string; privateKey: string }) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: issuer }));
  const input = `${header}.${payload}`;
  const signature = crypto.createSign("RSA-SHA256").update(input).sign(privateKey);
  return `${input}.${base64Url(signature)}`;
}

async function createFastAckComment({
  token,
  repo,
  itemNumber,
  sourceCommentId,
}: {
  token: string;
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
}) {
  const existingId = await pruneFastAckComments({ token, repo, itemNumber, sourceCommentId });
  if (existingId) return existingId;
  const response = await githubFetch({
    token,
    path: `/repos/${repo}/issues/${itemNumber}/comments`,
    method: "POST",
    body: { body: renderFastAckComment(sourceCommentId) },
  });
  const id = Number(response.id);
  if (!Number.isInteger(id) || id <= 0) throw new Error("fast ack comment response missing id");
  return (await pruneFastAckComments({ token, repo, itemNumber, sourceCommentId })) ?? id;
}

function settleFastAckComments({
  token,
  repo,
  itemNumber,
  sourceCommentId,
  delaysMs = DEFAULT_FAST_ACK_SETTLE_DELAYS_MS,
}: {
  token: string;
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
  delaysMs?: number[];
}) {
  const cleanup = async () => {
    for (const delayMs of delaysMs) {
      await sleep(delayMs);
      await pruneFastAckComments({ token, repo, itemNumber, sourceCommentId });
    }
  };
  void cleanup().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[clawsweeper webhook] fast ack cleanup failed: ${message}`);
  });
}

function fastAckSettleDelaysMs(value: string | undefined) {
  const delays = String(value ?? "")
    .split(",")
    .map((entry) => Number.parseInt(entry.trim(), 10))
    .filter((delay) => Number.isFinite(delay) && delay >= 0);
  return delays.length > 0 ? delays : DEFAULT_FAST_ACK_SETTLE_DELAYS_MS;
}

async function createFastAckCommentOnce({
  token,
  repo,
  itemNumber,
  sourceCommentId,
}: {
  token: string;
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
}) {
  const key = fastAckKey({ repo, itemNumber, sourceCommentId });
  const pending = inFlightFastAcks.get(key);
  if (pending) return pending;
  const next = createFastAckComment({ token, repo, itemNumber, sourceCommentId }).finally(() => {
    inFlightFastAcks.delete(key);
  });
  inFlightFastAcks.set(key, next);
  return next;
}

function fastAckKey({
  repo,
  itemNumber,
  sourceCommentId,
}: {
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
}) {
  return `${repo.toLowerCase()}:${itemNumber}:${sourceCommentId}`;
}

function sleep(delayMs: number) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

async function pruneFastAckComments({
  token,
  repo,
  itemNumber,
  sourceCommentId,
}: {
  token: string;
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
}) {
  const comments = await listFastAckComments({ token, repo, itemNumber, sourceCommentId });
  if (comments.length === 0) return null;
  const hasStatusComment = comments.some(isCommandAckStatusComment);
  comments.sort(compareCommandAckKeepPriority);
  const keepId = Number(comments[0]?.id) || null;
  for (const comment of comments) {
    const id = Number(comment.id) || 0;
    if (id <= 0 || id === keepId) continue;
    if (hasStatusComment && isCommandAckStatusComment(comment)) continue;
    await githubFetch({
      token,
      path: `/repos/${repo}/issues/comments/${id}`,
      method: "DELETE",
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("404")) throw error;
    });
  }
  return keepId;
}

async function listFastAckComments({
  token,
  repo,
  itemNumber,
  sourceCommentId,
}: {
  token: string;
  repo: string;
  itemNumber: number;
  sourceCommentId: number;
}) {
  const comments: LooseRecord[] = [];
  const marker = commandAckMarker(sourceCommentId);
  const since = encodeURIComponent(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  for (let page = 1; page <= 5; page += 1) {
    const response = await githubFetch({
      token,
      path: `/repos/${repo}/issues/${itemNumber}/comments?per_page=100&page=${page}&since=${since}`,
      method: "GET",
    });
    if (!Array.isArray(response)) return comments;
    for (const comment of response) {
      const record = asJsonObject(comment);
      if (
        String(record.body ?? "").includes(marker) &&
        isClawsweeperWebhookSender(asJsonObject(record.user))
      ) {
        comments.push(record);
      }
    }
    if (response.length < 100) return comments;
  }
  return comments;
}

async function addReaction({
  token,
  repo,
  commentId,
  content,
}: {
  token: string;
  repo: string;
  commentId: number;
  content: string;
}) {
  try {
    await githubFetch({
      token,
      path: `/repos/${repo}/issues/comments/${commentId}/reactions`,
      method: "POST",
      body: { content },
    });
  } catch (error) {
    if (!/\b422\b|already exists/i.test(String(error))) {
      console.warn(`[clawsweeper webhook] comment reaction failed: ${String(error)}`);
    }
  }
}

async function dispatchItemReview({
  token,
  accepted,
}: {
  token: string;
  accepted: AcceptedItemWebhook;
}) {
  await githubFetch({
    token,
    path: `/repos/${REVIEW_REPO}/dispatches`,
    method: "POST",
    body: {
      event_type: "clawsweeper_item",
      client_payload: {
        target_repo: accepted.targetRepo,
        target_branch: accepted.targetBranch,
        item_number: accepted.itemNumber,
        item_kind: accepted.itemKind,
        source_event: accepted.sourceEvent,
        source_action: accepted.sourceAction,
        supersedes_in_progress: accepted.supersedesInProgress,
        queue_claim: {
          ...(accepted.sourceHeadSha ? { source_head_sha: accepted.sourceHeadSha } : {}),
          ...(accepted.sourceBaseSha ? { source_base_sha: accepted.sourceBaseSha } : {}),
          ...(typeof accepted.sourceIsDraft === "boolean"
            ? { source_is_draft: accepted.sourceIsDraft }
            : {}),
          ...(accepted.sourceContentRevision
            ? { source_content_revision: accepted.sourceContentRevision }
            : {}),
          ...(accepted.sourceUpdatedAt ? { source_updated_at: accepted.sourceUpdatedAt } : {}),
          installation_id: accepted.installationId,
          ...(accepted.codexTimeoutMs ? { codex_timeout_ms: accepted.codexTimeoutMs } : {}),
          ...(accepted.mediaProofTimeoutMs
            ? { media_proof_timeout_ms: accepted.mediaProofTimeoutMs }
            : {}),
        },
      },
    },
  });
}

async function dispatchCommentRouter({
  token,
  targetRepo,
  targetBranch,
  itemNumber,
  commentId,
  statusCommentId,
  sourceAction,
  commentUpdatedAt,
  commentBodyDigest,
}: {
  token: string;
  targetRepo: string;
  targetBranch: string;
  itemNumber: number;
  commentId: number;
  statusCommentId: number;
  sourceAction: string;
  commentUpdatedAt?: string;
  commentBodyDigest?: string;
}) {
  await githubFetch({
    token,
    path: `/repos/${REVIEW_REPO}/dispatches`,
    method: "POST",
    body: {
      event_type: "clawsweeper_comment",
      client_payload: {
        target_repo: targetRepo,
        target_branch: targetBranch,
        item_number: itemNumber,
        comment_id: commentId,
        status_comment_id: statusCommentId,
        source_event: "issue_comment",
        source_action: sourceAction,
        comment_event_auth: "github_webhook_v1",
        ...(commentUpdatedAt ? { comment_updated_at: commentUpdatedAt } : {}),
        ...(commentBodyDigest ? { comment_body_sha256: commentBodyDigest } : {}),
      },
    },
  });
}

async function githubFetch({
  token,
  path,
  method,
  body,
  authScheme = "token",
}: {
  token: string;
  path: string;
  method: string;
  body?: JsonValue;
  authScheme?: "token" | "Bearer";
}) {
  const init: RequestInit = {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `${authScheme} ${token}`,
      "content-type": "application/json",
      "user-agent": "clawsweeper-comment-webhook",
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`https://api.github.com${path}`, init);
  const text = await response.text();
  if (!response.ok)
    throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${text}`);
  return text ? (JSON.parse(text) as LooseRecord) : {};
}

export async function readBody(request: http.IncomingMessage) {
  if (Number(request.headers["content-length"]) > WEBHOOK_MAX_BODY_BYTES) {
    throw new Error(`request body exceeds ${WEBHOOK_MAX_BODY_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let received = 0;
  // Let the HTTP response finish before Node closes an oversized request's connection.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const next = Buffer.from(chunk);
    received += next.length;
    if (received > WEBHOOK_MAX_BODY_BYTES) {
      throw new Error(`request body exceeds ${WEBHOOK_MAX_BODY_BYTES} bytes`);
    }
    chunks.push(next);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function normalizePrivateKey(value: string) {
  return value.trim().replace(/\\n/g, "\n");
}

function base64Url(value: string | Buffer) {
  return Buffer.from(value).toString("base64url");
}

function repoName(targetRepo: string) {
  return targetRepo.split("/")[1] ?? "";
}
