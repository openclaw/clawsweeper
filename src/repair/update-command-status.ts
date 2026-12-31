#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { runCommand } from "./command-runner.js";
import { appendFileSync } from "node:fs";
import { ghJsonWithRetry, ghPagedWithRetry, ghText } from "./github-cli.js";
import { isLockedConversationCommentError } from "../github-retry.js";
import type { JsonValue, LooseRecord } from "./json-types.js";
import { repoRoot } from "./paths.js";
import { terminalCommandStatusFence } from "./terminal-command-status-fence.js";
import { DEFAULT_TRUSTED_BOTS } from "./config.js";
import { previousReviewStatus } from "../clawsweeper-markdown.js";
import {
  durableReviewVersion,
  selectIssueReviewComment,
} from "../clawsweeper-review-comment-state.js";
import { REPLACED_REVIEW_DETAIL } from "./comment-command-text.js";
import { isAllowedMutationActor } from "./comment-router/admission.js";
import {
  commaSet,
  commentBodySha256,
  issueNumberFromUrl,
  writePayload,
} from "./comment-router-utils.js";
import {
  flushCommandActionEvents,
  recordCommandLifecycleFailure,
  recordCommandProgress,
  runCommandLifecycleMutation,
  type CommandLifecycleInput,
} from "./command-action-ledger.js";
import {
  COMMAND_PROGRESS_START as PROGRESS_START,
  compareCommentsByCreatedAt,
  legacyCommandCommentId,
  selectCommandAckKeeper,
  statusMarkerDiffersFromRequested,
} from "./command-ack-convergence.js";
import {
  commandAckCommentIds,
  commandAckMarkerFromBody,
  commandResponseMarkersInBody,
  commandStatusMarkerFromBody,
  commandStatusMarkersInBody,
  hasCommandAckMarker,
  parseCommandStatusMarker,
} from "./markers.js";
import { commandReviewStartLeaseCommentMarker } from "../review-comment-markers.js";

const PROGRESS_END = "<!-- clawsweeper-command-progress:end -->";
// The 120-minute job reserves at most 56 minutes for review work. The remaining
// 64 minutes cover setup before the reservation and finalization afterward. The
// workflow refreshes this lease when reservation begins.
const COMMAND_REVIEW_LEASE_MS = 64 * 60_000;

type Options = {
  repo: string;
  itemNumber: string;
  marker: string;
  statusCommentId: number | null;
  trustedBots: Set<string>;
  state: string;
  detail: string;
  runUrl: string;
  waitMs: number;
  requireMutation: boolean;
  refuseTerminalState: boolean;
  requireQueueAuthorityFence: boolean;
  lockedConversationTerminalSkip: boolean;
  verifyTerminalStatusReceipt: boolean;
  requireTerminalFinalizationFence: boolean;
};

type CommandStatusUpdateOutcome =
  | "completed"
  | "unchanged"
  | "skipped"
  | "locked_conversation"
  | "missing_status_comment"
  | "terminal_state"
  | "queue_superseded";

type TerminalStatusReceipt = {
  commandCommentId: number;
  completionCommentId: number;
};

type CommandStatusUpdateResult = {
  outcome: CommandStatusUpdateOutcome;
  statusCommentId?: number;
  terminalStatusReceipt?: TerminalStatusReceipt;
  terminalStatusCompletedAt?: string;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseOptions(process.argv.slice(2));
  await runCommandStatusUpdate(options);
}

async function updateCommandStatus(options: Options): Promise<CommandStatusUpdateResult> {
  const lifecycle = commandStatusLifecycle(options);
  const fenceAddress = { marker: options.marker, statusCommentId: options.statusCommentId };
  if (!options.marker && !options.statusCommentId) {
    recordCommandProgress(lifecycle, {
      state: options.state,
      status: "skipped",
      mutation: false,
    });
    if (options.requireMutation)
      throw new Error("command status mutation required but no address was provided");
    return { outcome: "skipped" };
  }
  validateRepo(options.repo);
  validateItemNumber(options.itemNumber);
  if (options.requireQueueAuthorityFence && !exactReviewQueueAuthorityFence(process.env)) {
    recordCommandProgress(lifecycle, {
      state: "superseded",
      status: "skipped",
      mutation: false,
    });
    return { outcome: "queue_superseded" };
  }
  let comment: LooseRecord | null;
  try {
    comment = await findCommandStatusComment(options);
  } catch (error) {
    if (
      options.requireTerminalFinalizationFence &&
      !(await terminalCommandStatusFence(fenceAddress))
    )
      return { outcome: "skipped" };
    if (!recordTerminalLockedConversationSkip(options, lifecycle, error)) throw error;
    return { outcome: "locked_conversation" };
  }
  // Lookup can await multiple GitHub pages. Re-fence only after those reads.
  if (
    options.requireTerminalFinalizationFence &&
    !(await terminalCommandStatusFence(fenceAddress))
  ) {
    recordCommandProgress(lifecycle, { state: "superseded", status: "skipped", mutation: false });
    return { outcome: "skipped" };
  }
  if (!comment?.id || typeof comment.body !== "string") {
    console.warn(`No command status comment found for ${options.repo}#${options.itemNumber}.`);
    if (options.requireMutation && options.verifyTerminalStatusReceipt) {
      // Terminal-acknowledgement finalization: the status comment was deleted
      // (or never existed), so there is nothing left to acknowledge. Surface a
      // dedicated outcome so the workflow can complete a durable skip instead
      // of requeueing the driver forever.
      console.warn("Command status update skipped because the command status comment is missing.");
      recordCommandProgress(lifecycle, {
        state: "missing_status_comment",
        status: "skipped",
        mutation: false,
      });
      return { outcome: "missing_status_comment" };
    }
    recordCommandProgress(lifecycle, {
      state: options.state,
      status: "skipped",
      mutation: false,
    });
    if (options.requireMutation)
      throw new Error("command status mutation required but no comment was found");
    return { outcome: "skipped" };
  }
  if (options.requireQueueAuthorityFence && !exactReviewQueueAuthorityFence(process.env)) {
    recordCommandProgress(lifecycle, {
      state: "superseded",
      status: "skipped",
      mutation: false,
    });
    return { outcome: "queue_superseded" };
  }
  const statusCommentId = Number(comment.id);
  const terminalStatusReceipt = verifiedTerminalStatusReceipt(comment, options);
  if (terminalStatusReceipt) {
    recordCommandProgress(lifecycle, {
      state: options.state,
      status: "unchanged",
      mutation: false,
    });
    return {
      outcome: options.refuseTerminalState ? "terminal_state" : "unchanged",
      statusCommentId,
      terminalStatusReceipt,
      terminalStatusCompletedAt: verifiedTerminalStatusCompletedAt(comment),
    };
  }
  if (options.refuseTerminalState) {
    const currentProgress =
      /<!--\s*clawsweeper-command-progress:start\s*-->([\s\S]*?)<!--\s*clawsweeper-command-progress:end\s*-->/i.exec(
        comment.body,
      )?.[1] ?? "";
    const currentState = /^- State:\s*(.+)$/im.exec(currentProgress)?.[1]?.trim();
    if (
      currentState &&
      !new Set(["Queued", "Waiting", "Review in progress", "Failed", "Interrupted"]).has(
        currentState,
      )
    ) {
      recordCommandProgress(lifecycle, {
        state: currentState,
        status: "unchanged",
        mutation: false,
      });
      return { outcome: "terminal_state", statusCommentId };
    }
  }
  const queueLease = (() => {
    if (!options.requireQueueAuthorityFence || options.state !== "Review in progress") {
      return undefined;
    }
    const startedAtMs = Date.now();
    return {
      itemNumber: Number(options.itemNumber),
      headSha: commandReviewLeaseHeadSha({
        repo: options.repo,
        itemNumber: Number(options.itemNumber),
        sourceHeadSha: process.env.EXACT_REVIEW_SOURCE_HEAD_SHA,
        sourceRevision: process.env.EXACT_REVIEW_SOURCE_REVISION,
        liveHeadSha: process.env.EXACT_REVIEW_LIVE_HEAD_SHA,
        marker: options.marker,
      }),
      owner: `github-run-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`,
      startedAt: new Date(startedAtMs).toISOString(),
      expiresAt: new Date(startedAtMs + COMMAND_REVIEW_LEASE_MS).toISOString(),
    };
  })();
  const body = mergeCommandProgressSection(comment.body, {
    ...options,
    newerReviewUrl: comment.newerReviewUrl,
    reviewLink: comment.reviewLink,
    ...(queueLease ? { queueLease } : {}),
  });
  if (body === comment.body) {
    recordCommandProgress(lifecycle, {
      state: options.state,
      status: "unchanged",
      mutation: false,
    });
    return { outcome: "unchanged", statusCommentId };
  }
  const payload = writePayload(repoRoot(), `command-status-progress-${comment.id}`, { body });
  let mutationResponse: string;
  try {
    mutationResponse = runCommandLifecycleMutation(lifecycle, {
      kind: "status_comment_update",
      identity: {
        repository: options.repo,
        commentId: comment.id,
        bodySha256: commentBodySha256(body),
      },
      component: "command_status",
      operation: () =>
        ghText(
          [
            "api",
            `repos/${options.repo}/issues/comments/${comment.id}`,
            "--method",
            "PATCH",
            "--input",
            payload,
          ],
          options.requireTerminalFinalizationFence ? { timeoutMs: 20_000 } : {},
        ),
    });
  } catch (error) {
    if (!recordTerminalLockedConversationSkip(options, lifecycle, error)) throw error;
    return { outcome: "locked_conversation" };
  }
  if (options.requireTerminalFinalizationFence)
    await terminalCommandStatusFence(fenceAddress, true);
  recordCommandProgress(lifecycle, {
    state: options.state,
    status: "completed",
    mutation: true,
  });
  const verifiedReceipt = verifiedTerminalStatusReceipt({ ...comment, body }, options);
  return {
    outcome: "completed",
    statusCommentId,
    ...(verifiedReceipt
      ? {
          terminalStatusReceipt: verifiedReceipt,
          terminalStatusCompletedAt: verifiedTerminalStatusCompletedAt(
            JSON.parse(mutationResponse),
          ),
        }
      : {}),
  };
}

export async function runCommandStatusUpdate(options: Options) {
  let commandError: unknown = null;
  let outcome: CommandStatusUpdateOutcome | null = null;
  let terminalStatusReceipt: TerminalStatusReceipt | undefined;
  let terminalStatusCompletedAt: string | undefined;
  let statusCommentId: number | undefined;
  try {
    const result = await updateCommandStatus(options);
    outcome = result.outcome;
    statusCommentId = result.statusCommentId;
    terminalStatusReceipt = result.terminalStatusReceipt;
    terminalStatusCompletedAt = result.terminalStatusCompletedAt;
  } catch (error) {
    commandError = error;
    recordCommandLifecycleFailure(commandStatusLifecycle(options), {
      component: "command_status",
      error,
    });
  }
  try {
    await flushCommandActionEvents();
  } catch (error) {
    if (commandError) {
      console.error(
        `[action-ledger] failed to finalize command status receipts: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } else {
      commandError = error;
    }
  }
  if (!commandError && outcome === "locked_conversation" && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "locked_conversation=true\n");
  }
  if (!commandError && outcome === "missing_status_comment" && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "missing_status_comment=true\n");
  }
  if (!commandError && outcome === "terminal_state" && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "terminal_state=true\n");
  }
  if (!commandError && outcome === "queue_superseded" && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "queue_superseded=true\n");
  }
  if (!commandError && statusCommentId && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `status_comment_id=${statusCommentId}\n`);
  }
  if (!commandError && terminalStatusReceipt && process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        "terminal_status_verified=true",
        `command_comment_id=${terminalStatusReceipt.commandCommentId}`,
        `completion_comment_id=${terminalStatusReceipt.completionCommentId}`,
        `completion_completed_at=${terminalStatusCompletedAt}`,
        "",
      ].join("\n"),
    );
  }
  if (commandError) throw commandError;
}

function verifiedTerminalStatusCompletedAt(comment: LooseRecord): string {
  const completedAt = String(comment.updated_at ?? "").trim();
  if (!completedAt || !Number.isFinite(Date.parse(completedAt))) {
    throw new Error("verified terminal status comment has no valid update timestamp");
  }
  return completedAt;
}

export function terminalLockedConversationSkip(
  options: Pick<Options, "lockedConversationTerminalSkip">,
  error: unknown,
) {
  return options.lockedConversationTerminalSkip && isLockedConversationCommentError(error);
}

function recordTerminalLockedConversationSkip(
  options: Options,
  lifecycle: CommandLifecycleInput,
  error: unknown,
) {
  if (!terminalLockedConversationSkip(options, error)) return false;
  console.warn("Command status update skipped because the conversation is locked.");
  recordCommandProgress(lifecycle, {
    state: "locked_conversation",
    status: "skipped",
    mutation: false,
  });
  return true;
}

function commandStatusLifecycle(options: Options): CommandLifecycleInput {
  return {
    repository: options.repo,
    number: Number(options.itemNumber),
    operationKey: `command-status:${
      options.marker || options.statusCommentId || `${options.repo}#${options.itemNumber}`
    }`,
  };
}

async function findCommandStatusComment(options: Options): Promise<LooseRecord | null> {
  const deadline = Date.now() + Math.max(0, options.waitMs);
  const replaced = options.state === "Superseded" && options.detail === REPLACED_REVIEW_DETAIL;
  while (true) {
    const exact = fetchExactStatusComment(options);
    if (
      exact &&
      !replaced &&
      !commandAckMarkerFromBody(exact.body) &&
      !statusMarkerDiffersFromRequested(exact.body, options.marker)
    ) {
      return exact;
    }
    let comments: LooseRecord[];
    try {
      comments = ghPagedWithRetry<LooseRecord>(
        `repos/${options.repo}/issues/${options.itemNumber}/comments?per_page=100`,
        { attempts: 3 },
      );
    } catch (error) {
      if (exact && !statusMarkerDiffersFromRequested(exact.body, options.marker)) return exact;
      throw error;
    }
    const match = selectCommandStatusComment(comments, options);
    if (match) {
      if (
        options.statusCommentId &&
        Number(match.id) !== options.statusCommentId &&
        (!exact || statusMarkerDiffersFromRequested(exact.body, options.marker))
      ) {
        options.statusCommentId = Number(match.id);
      }
      return replaced
        ? { ...match, newerReviewUrl: newerReviewUrl(comments, match, options) }
        : { ...match, reviewLink: reviewLink(comments, match, options) };
    }
    if (exact && !statusMarkerDiffersFromRequested(exact.body, options.marker)) return exact;
    if (Date.now() >= deadline) break;
    await sleep(5000);
  }
  return null;
}

function reviewLink(comments: LooseRecord[], current: LooseRecord, options: Options) {
  const itemNumber = Number(options.itemNumber);
  const review = selectIssueReviewComment(
    itemNumber,
    comments.filter((comment) => isTrustedStatusComment(comment, options.trustedBots)),
  ) as LooseRecord | undefined;
  const version = durableReviewVersion(review, itemNumber);
  if (!review?.html_url || !version) return undefined;
  const label =
    Number(version.leaseCommentId) === Number(current.id) ? "Review" : "Previous review";
  const verdict = previousReviewStatus(review.body).replace(/\.$/, "") || "open";
  return `- ${label}: [${verdict}](${review.html_url})`;
}

function newerReviewUrl(comments: LooseRecord[], current: LooseRecord, options: Options) {
  const currentMarker = commandStatusMarkerFromBody(current.body);
  let newestLeaseId = 0;
  let url: string | undefined;
  for (const comment of comments) {
    if (!isTrustedStatusComment(comment, options.trustedBots)) continue;
    const version = durableReviewVersion(comment, Number(options.itemNumber));
    const marker = commandStatusMarkerFromBody(comment.body);
    const status = parseCommandStatusMarker(marker);
    const progress =
      marker !== currentMarker &&
      status?.issueNumber === options.itemNumber &&
      status.intent === "re_review" &&
      (comment.body.includes(PROGRESS_START) ||
        (hasCommandAckMarker(comment.body) && !commandResponseMarkersInBody(comment.body).length));
    const leaseId = Number(version?.leaseCommentId ?? (progress ? comment.id : 0));
    if (
      leaseId > Number(current.id) &&
      (leaseId > newestLeaseId || (leaseId === newestLeaseId && version))
    ) {
      newestLeaseId = leaseId;
      url = comment.html_url;
    }
  }
  return url;
}

function fetchExactStatusComment(
  options: Pick<Options, "repo" | "itemNumber" | "statusCommentId" | "trustedBots">,
) {
  if (!options.statusCommentId) return null;
  try {
    const comment = ghJsonWithRetry<LooseRecord>(
      ["api", `repos/${options.repo}/issues/comments/${options.statusCommentId}`],
      { attempts: 3 },
    );
    if (!isTrustedStatusComment(comment, options.trustedBots)) return null;
    if (issueNumberFromUrl(comment.issue_url) !== Number(options.itemNumber)) return null;
    return comment;
  } catch {
    return null;
  }
}

export function selectCommandStatusComment(
  comments: LooseRecord[],
  options: Pick<Options, "marker" | "statusCommentId" | "trustedBots">,
) {
  if (options.statusCommentId) {
    const exact = comments.find(
      (comment) =>
        Number(comment.id ?? 0) === options.statusCommentId &&
        isTrustedStatusComment(comment, options.trustedBots),
    );
    if (exact) {
      const match = matchingAckCommentForStatus(comments, exact, options);
      if (match) return match;
      if (!statusMarkerDiffersFromRequested(exact.body, options.marker)) return exact;
    }
  }
  if (!options.marker) return null;
  return (
    comments
      .filter(
        (comment) =>
          isTrustedStatusComment(comment, options.trustedBots) &&
          typeof comment.body === "string" &&
          comment.body.includes(options.marker),
      )
      .at(-1) ?? null
  );
}

function matchingAckCommentForStatus(
  comments: LooseRecord[],
  exact: LooseRecord,
  options: Pick<Options, "marker" | "trustedBots">,
) {
  const ackMarker = commandAckMarkerFromBody(exact.body);
  if (!ackMarker) return null;
  const matching = commandAckComments(comments, ackMarker, options.trustedBots);
  const sameStatus = options.marker
    ? matching.filter((comment) => String(comment.body ?? "").includes(options.marker))
    : [];
  if (sameStatus.length > 0) return selectCommandAckKeeper(sameStatus);
  if (matching.some((comment) => commandStatusMarkerFromBody(comment.body))) return null;
  return selectCommandAckKeeper(matching);
}

function commandAckComments(comments: LooseRecord[], marker: string, trustedBots: Set<string>) {
  return comments
    .filter(
      (comment) =>
        isTrustedStatusComment(comment, trustedBots) &&
        typeof comment.body === "string" &&
        commandAckMarkerFromBody(comment.body) === marker,
    )
    .sort(compareCommentsByCreatedAt);
}

// A queued review may bind its source only when claimed. Prefer that claimed
// source, then the admission live head; the status marker is a fallback when
// the live read did not supply a head.
export function commandReviewLeaseHeadSha(input: {
  repo: string;
  itemNumber: number;
  sourceHeadSha?: string | undefined;
  sourceRevision?: string | undefined;
  liveHeadSha?: string | undefined;
  marker?: string | undefined;
}): string {
  const normalize = (value: string | undefined) =>
    String(value ?? "")
      .trim()
      .toLowerCase();
  const markerStatus = parseCommandStatusMarker(String(input.marker ?? "").trim(), {
    ignoreCase: true,
  });
  const markerHead =
    markerStatus && /^[0-9a-f]{40}$/i.test(markerStatus.revision) ? markerStatus : null;
  const headSha =
    normalize(input.sourceHeadSha) ||
    normalize(input.sourceRevision) ||
    normalize(input.liveHeadSha) ||
    (markerHead && Number(markerHead.issueNumber) === input.itemNumber
      ? normalize(markerHead.revision)
      : "");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) {
    throw new Error(
      `queue-owned command review lease for ${input.repo}#${input.itemNumber} has no valid head SHA ` +
        "(checked the claimed decision, the admission live head, and the command status marker)",
    );
  }
  return headSha;
}

export function mergeCommandProgressSection(
  body: string,
  options: Pick<Options, "state" | "detail" | "runUrl"> & {
    newerReviewUrl?: string;
    reviewLink?: string;
    verifyTerminalStatusReceipt?: boolean;
    queueLease?: {
      itemNumber: number;
      headSha: string;
      owner: string;
      startedAt: string;
      expiresAt: string;
    };
  },
) {
  const sourceBody = body
    // Retire the intake sentence only in the bot acknowledgement header.
    // A quotation or note elsewhere in the comment belongs to its author.
    .replace(
      /^(<!-- clawsweeper-command-ack:\d+ -->(?:\r?\n<!-- clawsweeper-command-status:[^>\r\n]+-->)?(?:\r?\n🦞👀)?)\r?\nExact review queued\.(?=\r?\n|$)/,
      "$1",
    )
    .replace(
      /\n*<!--\s*clawsweeper-review-status:started\b[^>]*-->\s*<!--\s*clawsweeper-command-review-lease\s+item=[1-9]\d*\s*-->\s*$/i,
      options.state === "Waiting for publication" ? "$&" : "",
    )
    .trimEnd();
  const section = renderCommandProgressSection(options);
  const start = sourceBody.indexOf(PROGRESS_START);
  const end = sourceBody.indexOf(PROGRESS_END);
  let merged: string;
  if (start >= 0 && end > start) {
    merged = `${sourceBody.slice(0, start).trimEnd()}\n\n${section}\n${sourceBody.slice(end + PROGRESS_END.length).trimStart()}`;
  } else {
    merged = `${sourceBody.trimEnd()}\n\n${section}`;
  }
  if (!options.queueLease) return merged;
  const lease = options.queueLease;
  if (
    !Number.isInteger(lease.itemNumber) ||
    lease.itemNumber < 1 ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(lease.headSha) ||
    !/^[A-Za-z0-9._-]{1,200}$/.test(lease.owner)
  ) {
    throw new Error("invalid queue-owned command review lease");
  }
  return `${merged.trimEnd()}\n\n<!-- clawsweeper-review-status:started item=${lease.itemNumber} sha=${lease.headSha} started_at=${lease.startedAt} lease_expires_at=${lease.expiresAt} owner=${lease.owner} v=1 -->\n${commandReviewStartLeaseCommentMarker(lease.itemNumber)}`;
}

export function verifiedTerminalStatusReceipt(
  comment: Pick<LooseRecord, "id" | "body">,
  options: Pick<
    Options,
    "verifyTerminalStatusReceipt" | "marker" | "statusCommentId" | "state" | "detail"
  >,
): TerminalStatusReceipt | null {
  if (!options.verifyTerminalStatusReceipt || (!options.marker && !options.statusCommentId))
    return null;
  const completionCommentId = Number(comment.id);
  const commandCommentIds = commandAckCommentIds(comment.body);
  const statusMarkers = commandStatusMarkersInBody(comment.body);
  if (
    !Number.isSafeInteger(completionCommentId) ||
    !terminalProgressMatches(comment.body, options)
  ) {
    return null;
  }
  if (options.marker) {
    if (statusMarkers.length !== 1 || statusMarkers[0] !== options.marker) {
      return null;
    }
    const commandCommentId =
      commandCommentIds.length === 1
        ? commandCommentIds[0]!
        : commandCommentIds.length === 0 &&
            !hasCommandAckMarker(comment.body) &&
            (options.statusCommentId === null || completionCommentId === options.statusCommentId)
          ? (legacyCommandCommentId(comment.body, options.marker) ??
            syntheticLegacyCommandCommentId(comment.body, options.marker, completionCommentId))
          : null;
    return commandCommentId === null ? null : { commandCommentId, completionCommentId };
  }
  const statusCommentId = options.statusCommentId;
  if (
    statusCommentId === null ||
    !Number.isSafeInteger(statusCommentId) ||
    statusCommentId < 1 ||
    completionCommentId !== statusCommentId ||
    commandCommentIds.length !== 1 ||
    statusMarkers.length !== 0
  ) {
    return null;
  }
  return { commandCommentId: commandCommentIds[0]!, completionCommentId };
}

function terminalProgressMatches(body: JsonValue, options: Pick<Options, "state" | "detail">) {
  const progressBlocks = Array.from(
    String(body ?? "").matchAll(
      /<!--\s*clawsweeper-command-progress:start\s*-->([\s\S]*?)<!--\s*clawsweeper-command-progress:end\s*-->/gi,
    ),
  );
  if (progressBlocks.length !== 1) return false;
  const lines = progressBlocks[0]![1]!.split(/\r?\n/).map((line) => line.trimEnd());
  const stateLines = lines.filter((line) => line.startsWith("- State: "));
  const detailLines = lines.filter((line) => line.startsWith("- Detail: "));
  return (
    stateLines.length === 1 &&
    detailLines.length === 1 &&
    stateLines[0] === `- State: ${options.state}` &&
    detailLines[0] === `- Detail: ${options.detail}`
  );
}

function syntheticLegacyCommandCommentId(
  body: JsonValue,
  statusMarker: string,
  completionCommentId: number,
) {
  const status = parseCommandStatusMarker(statusMarker);
  if (!status) return null;
  if (commandResponseMarkersInBody(body).length !== 1) return null;
  const syntheticCommands = Array.from(
    String(body ?? "").matchAll(
      /<!--\s*clawsweeper-command:repair-loop-label-sweep:(autofix|automerge):(\d+):(autofix|automerge):([^:\s>]+)\s*-->/g,
    ),
  );
  if (
    syntheticCommands.length !== 1 ||
    syntheticCommands[0]![1] !== status.intent ||
    syntheticCommands[0]![2] !== status.issueNumber ||
    syntheticCommands[0]![3] !== status.intent ||
    syntheticCommands[0]![4] !== status.revision
  ) {
    return null;
  }
  return completionCommentId;
}

function renderCommandProgressSection(
  options: Pick<Options, "state" | "detail" | "runUrl"> & {
    newerReviewUrl?: string;
    reviewLink?: string;
  },
) {
  const lines = [
    PROGRESS_START,
    "Re-review progress:",
    `- State: ${options.state === "Waiting for publication" ? "Waiting" : options.state}`,
    `- Detail: ${options.detail}`,
  ];
  if (options.reviewLink) lines.push(options.reviewLink);
  if (options.newerReviewUrl) lines.push(`- [View the newer review](${options.newerReviewUrl})`);
  if (options.runUrl) lines.push(`- Run: ${options.runUrl}`);
  lines.push(`- Updated: ${new Date().toISOString()}`, PROGRESS_END);
  return lines.join("\n");
}

export function parseOptions(argv: string[]): Options {
  const args: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = "true";
      continue;
    }
    args[key] = next;
    index += 1;
  }
  return {
    repo: args.repo ?? process.env.TARGET_REPO ?? "",
    itemNumber: args["item-number"] ?? process.env.ITEM_NUMBER ?? "",
    marker: args.marker ?? process.env.COMMAND_STATUS_MARKER ?? "",
    statusCommentId: optionalNumber(args["status-comment-id"] ?? process.env.STATUS_COMMENT_ID),
    trustedBots: commaSet(
      args["trusted-bots"] ??
        process.env.CLAWSWEEPER_TRUSTED_BOTS ??
        DEFAULT_TRUSTED_BOTS.join(","),
    ),
    state: args.state ?? process.env.COMMAND_STATUS_STATE ?? "",
    detail: args.detail ?? process.env.COMMAND_STATUS_DETAIL ?? "",
    runUrl: args["run-url"] ?? process.env.RUN_URL ?? "",
    waitMs: Number.parseInt(args["wait-ms"] ?? process.env.COMMAND_STATUS_WAIT_MS ?? "0", 10) || 0,
    requireMutation:
      (args["require-mutation"] ?? process.env.COMMAND_STATUS_REQUIRE_MUTATION ?? "") === "true",
    refuseTerminalState:
      (args["refuse-terminal-state"] ?? process.env.COMMAND_STATUS_REFUSE_TERMINAL_STATE ?? "") ===
      "true",
    requireQueueAuthorityFence:
      (args["require-queue-authority-fence"] ??
        process.env.COMMAND_STATUS_REQUIRE_QUEUE_AUTHORITY_FENCE ??
        "") === "true",
    lockedConversationTerminalSkip:
      (args["locked-conversation-terminal-skip"] ??
        process.env.COMMAND_STATUS_LOCKED_CONVERSATION_TERMINAL_SKIP ??
        "") === "true",
    requireTerminalFinalizationFence:
      (args["require-terminal-finalization-fence"] ??
        process.env.COMMAND_STATUS_REQUIRE_TERMINAL_FENCE ??
        "") === "true",
    verifyTerminalStatusReceipt:
      (args["verify-terminal-status-receipt"] ??
        process.env.COMMAND_STATUS_VERIFY_TERMINAL_RECEIPT ??
        "") === "true",
  };
}

export function exactReviewQueueAuthorityFence(
  env: NodeJS.ProcessEnv = process.env,
  execute: (file: string, args: string[], options: { maxBuffer: number }) => string = runCommand,
  phase: "status" | "review" = "status",
): boolean {
  const origin = new URL(env.QUEUE_URL || "");
  if (
    origin.username ||
    origin.password ||
    (origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
      ))
  ) {
    throw new Error("invalid exact-review queue fence origin");
  }
  const leaseRevision = Number(env.EXACT_REVIEW_LEASE_REVISION);
  const claimGeneration = Number(env.EXACT_REVIEW_CLAIM_GENERATION);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  const runId = env.GITHUB_RUN_ID || "";
  const sourceHeadSha = String(env.EXACT_REVIEW_SOURCE_HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (
    !env.EXACT_REVIEW_ITEM_KEY ||
    !env.EXACT_REVIEW_LEASE_ID ||
    !/^[1-9][0-9]*$/.test(runId) ||
    ![leaseRevision, claimGeneration, runAttempt].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    (sourceHeadSha && !/^[0-9a-f]{40}$/.test(sourceHeadSha))
  ) {
    throw new Error("missing exact-review queue fence tuple");
  }
  const payload = writePayload(repoRoot(), `command-status-fence-${runId}-${runAttempt}`, {
    item_key: env.EXACT_REVIEW_ITEM_KEY,
    lease_id: env.EXACT_REVIEW_LEASE_ID,
    lease_revision: leaseRevision,
    claim_generation: claimGeneration,
    run_id: runId,
    run_attempt: runAttempt,
    ...(sourceHeadSha ? { source_head_sha: sourceHeadSha } : {}),
    phase,
  });
  const output = execute(
    "bash",
    [
      "-c",
      'source "$1"; control_plane_curl --silent --show-error --connect-timeout 5 --max-time 20 --write-out "\\n%{http_code}" --request POST --header "content-type: application/json" --data-binary "@$2" "$3"',
      "_",
      `${repoRoot()}/scripts/control-plane-curl.sh`,
      payload,
      new URL("/internal/exact-review/heartbeat", origin).toString(),
    ],
    { maxBuffer: 1024 * 1024 },
  );
  const separator = output.lastIndexOf("\n");
  const status = Number(output.slice(separator + 1).trim());
  const result = JSON.parse(output.slice(0, separator) || "{}") as Record<string, JsonValue>;
  if (status === 409 && ["lease_superseded", "lease_not_active"].includes(String(result.error))) {
    return false;
  }
  if (status < 200 || status >= 300 || result.ok !== true) {
    throw new Error(`exact-review queue fence failed (HTTP ${status})`);
  }
  return true;
}

function validateRepo(repo: string) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`invalid repo: ${repo}`);
  }
}

function validateItemNumber(itemNumber: JsonValue) {
  if (!/^[0-9]+$/.test(String(itemNumber ?? ""))) {
    throw new Error(`invalid item number: ${itemNumber}`);
  }
}

function optionalNumber(value: JsonValue) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`invalid status comment id: ${value}`);
  }
  return number;
}

function isTrustedStatusComment(comment: LooseRecord, trustedBots: Set<string>) {
  return (
    isAllowedMutationActor(comment.user?.login, trustedBots) &&
    typeof comment.body === "string" &&
    !comment.body.includes("<!-- mantis-")
  );
}
