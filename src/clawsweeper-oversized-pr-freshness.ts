import type { AcquiredReviewStartLease } from "./clawsweeper-types.js";
import { expiredReviewStartStatusLeases } from "./repair/comment-router/admission.js";
import { clearInPlaceReviewStartStatus } from "./review-comment-markers.js";
import { prStatusLabelForKind } from "./clawsweeper-label-policy.js";
import { OWNED_LEASE_RELEASE_RECEIPT_WINDOW_MS } from "./clawsweeper-apply-source-freshness.js";
import { sha256 } from "./content-hash.js";
import { GitHubRuntimeBudgetError } from "./clawsweeper-github-runtime.js";
import { labelNames } from "./clawsweeper-item-policy.js";
import { oversizedPullRequestMetadata } from "./clawsweeper-oversized-pr-policy.js";
import { GitHubRateLimitError } from "./github-retry.js";
import { compareCodeUnits, stableJson } from "./stable-json.js";
import { asRecord, stringOrEmpty } from "./value-coerce.js";

export interface OversizedPrSourceSnapshot {
  fingerprint: string;
  updatedAt: string;
  observedAt: string;
  comments: number;
  reviewComments: number;
}

export interface OversizedPrActivityReceipt {
  sourceFingerprint: string;
  activityFingerprint: string;
  ownedCommentId: number | null;
  ownedCommentFingerprint: string | null;
  applyLease?: { id: number; updatedAt: string; fingerprint: string };
  ownedLabelRemoval?: { label: string; startedAt: number; event?: Record<string, unknown> };
}

const hash = (value: unknown) => sha256(stableJson(value));
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const timestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function oversizedPrSourceSnapshot(
  pull: Record<string, unknown>,
  observedAt?: string,
): OversizedPrSourceSnapshot | null {
  const { head, complete } = oversizedPullRequestMetadata(pull);
  if (
    !complete ||
    !timestamp(pull.updated_at) ||
    !count(pull.comments) ||
    !count(pull.review_comments) ||
    typeof pull.title !== "string" ||
    !(typeof pull.body === "string" || pull.body === null)
  )
    return null;
  return {
    fingerprint: hash({
      head,
      additions: pull.additions,
      deletions: pull.deletions,
      changedFiles: pull.changed_files,
      state: pull.state,
      locked: pull.locked === true,
      title: pull.title,
      body: pull.body ?? "",
      labels: labelNames(pull.labels).sort(),
      draft: pull.draft === true,
      baseRef: stringOrEmpty(asRecord(pull.base).ref),
      assignees: pull.assignees ?? [],
      milestone: pull.milestone ?? null,
      requestedReviewers: pull.requested_reviewers ?? [],
      requestedTeams: pull.requested_teams ?? [],
    }),
    updatedAt: pull.updated_at,
    observedAt: timestamp(observedAt) ? observedAt : pull.updated_at,
    comments: pull.comments,
    reviewComments: pull.review_comments,
  };
}

function jsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return asRecord(value);
}

export function pendingOversizedLabelRemoval(value: unknown) {
  const receipt = jsonRecord(value);
  const removal = asRecord(receipt.ownedLabelRemoval);
  return count(receipt.ownedCommentId) &&
    digest(receipt.ownedCommentFingerprint) &&
    digest(receipt.sourceFingerprint) &&
    digest(receipt.activityFingerprint) &&
    removal.label === prStatusLabelForKind("ready_for_maintainer_look").name &&
    count(removal.startedAt) &&
    removal.event === undefined
    ? receipt
    : null;
}

export function parseOversizedPrSourceSnapshot(value: unknown): OversizedPrSourceSnapshot | null {
  const source = jsonRecord(value);
  return digest(source.fingerprint) &&
    timestamp(source.updatedAt) &&
    timestamp(source.observedAt) &&
    count(source.comments) &&
    count(source.reviewComments)
    ? {
        fingerprint: source.fingerprint,
        updatedAt: source.updatedAt,
        observedAt: source.observedAt,
        comments: source.comments,
        reviewComments: source.reviewComments,
      }
    : null;
}

function commentIdentity(value: Record<string, unknown>): unknown {
  return {
    id: value.id,
    body: value.body ?? "",
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    author: asRecord(value.user).login,
    association: value.author_association ?? "",
  };
}

function activityIdentity(entry: Record<string, unknown>, timeline: boolean): string | null {
  if (count(entry.id)) return stableJson({ event: entry.event ?? "", id: entry.id });
  if (!timeline || typeof entry.event !== "string") return null;
  if (typeof entry.sha === "string" || typeof entry.node_id === "string")
    return stableJson({ event: entry.event, sha: entry.sha ?? null, node: entry.node_id ?? null });
  if (entry.event !== "cross-referenced" || !timestamp(entry.created_at)) return null;
  const source = asRecord(entry.source),
    issue = asRecord(source.issue),
    actor = asRecord(entry.actor);
  const issueIdentity = count(issue.id)
    ? issue.id
    : typeof issue.node_id === "string"
      ? issue.node_id
      : typeof issue.html_url === "string"
        ? issue.html_url
        : null;
  return source.type === "issue" && issueIdentity !== null
    ? stableJson({
        event: entry.event,
        createdAt: entry.created_at,
        actor: actor.id ?? actor.login ?? null,
        source: issueIdentity,
      })
    : null;
}

class ActivityWindowFullError extends Error {}

/** A bounded activity receipt, independent of source-file hydration and model review. */
export function createOversizedPrFreshnessGuard(options: {
  repo: string;
  number: number;
  source: OversizedPrSourceSnapshot | null;
  priorReceipt?: unknown;
  reviewLeaseId?: number;
  activeLease?: () => AcquiredReviewStartLease | null;
  ownedComment?: Record<string, unknown>;
  ghJson: <T>(args: string[]) => T;
}) {
  type Capture = {
    pull: OversizedPrSourceSnapshot;
    labels: string[];
    streams: Record<string, unknown>[][];
  };
  let baseline: Capture | null = null;
  let ownedComment = options.ownedComment;
  let closed = false;
  let cached: { generation: number; reason: string | null; incomplete: boolean } | undefined;
  const prior = jsonRecord(options.priorReceipt);
  const priorRemoval = asRecord(prior.ownedLabelRemoval);
  const readyLabel = prStatusLabelForKind("ready_for_maintainer_look").name;
  let ownedLabelRemoval: OversizedPrActivityReceipt["ownedLabelRemoval"] =
    priorRemoval.label === readyLabel && count(priorRemoval.startedAt)
      ? {
          label: readyLabel,
          startedAt: priorRemoval.startedAt,
          ...(asRecord(priorRemoval.event).event === "unlabeled"
            ? { event: asRecord(priorRemoval.event) }
            : {}),
        }
      : undefined;
  const lease = asRecord(prior.applyLease);
  const priorLease =
    ownedLabelRemoval && count(lease.id) && timestamp(lease.updatedAt) && digest(lease.fingerprint)
      ? { id: lease.id, updatedAt: lease.updatedAt, fingerprint: lease.fingerprint }
      : undefined;
  const boundedList = (endpoint: string): Record<string, unknown>[] => {
    const items: Record<string, unknown>[] = [];
    const identities = new Set<string>();
    for (let page = 1; page <= 3; page++) {
      const batch = options.ghJson<unknown>(["api", `${endpoint}?per_page=100&page=${page}`]);
      if (!Array.isArray(batch)) throw new Error("activity response is incomplete or invalid");
      for (const entry of batch) {
        const identity = activityIdentity(asRecord(entry), endpoint.endsWith("/timeline"));
        if (!identity) throw new Error("activity response is incomplete or invalid");
        if (identities.has(identity)) throw new Error("activity pagination repeated an identity");
        identities.add(identity);
      }
      items.push(...batch);
      if (batch.length < 100) return items;
    }
    throw new ActivityWindowFullError("activity exceeds the bounded 300-entry window");
  };
  const capture = (): Capture => {
    const root = `repos/${options.repo}`;
    const rawPull = asRecord(options.ghJson(["api", `${root}/pulls/${options.number}`]));
    const pull = oversizedPrSourceSnapshot(rawPull);
    if (!pull) throw new Error("live PR metadata snapshot is incomplete");
    const comments = boundedList(`${root}/issues/${options.number}/comments`);
    const timeline = boundedList(`${root}/issues/${options.number}/timeline`);
    const inline = boundedList(`${root}/pulls/${options.number}/comments`);
    const reviews = boundedList(`${root}/pulls/${options.number}/reviews`);
    if (
      [...comments, ...inline].some(
        (entry) =>
          typeof entry.body !== "string" ||
          !timestamp(entry.created_at) ||
          !timestamp(entry.updated_at),
      ) ||
      reviews.some((entry) => !timestamp(entry.submitted_at)) ||
      timeline.some(
        (entry) =>
          entry.event !== "committed" &&
          ![entry.created_at, entry.updated_at, entry.submitted_at].some(timestamp),
      )
    ) {
      throw new Error("activity timestamps are incomplete");
    }
    if (comments.length !== pull.comments || inline.length !== pull.reviewComments)
      throw new Error("live PR activity counts changed during capture");
    const confirmed = oversizedPrSourceSnapshot(
      asRecord(options.ghJson(["api", `${root}/pulls/${options.number}`])),
    );
    if (!confirmed || stableJson(confirmed) !== stableJson(pull))
      throw new Error("PR metadata changed during activity capture");
    const author = stringOrEmpty(asRecord(ownedComment?.user).login);
    const labels = labelNames(rawPull.labels);
    const removal = ownedLabelRemoval;
    if (removal && !removal.event && labels.includes(removal.label) && timeline.length >= 299) {
      throw new ActivityWindowFullError(
        "label removal would fill the bounded 300-entry timeline window",
      );
    }
    if (removal && !labels.includes(removal.label)) {
      // Reconstruct the admitted labels and exclude only our exact timeline event.
      const matches = timeline.filter((entry) =>
        removal.event
          ? hash(entry) === hash(removal.event)
          : entry.event === "unlabeled" &&
            asRecord(entry.label).name === removal.label &&
            timestamp(entry.created_at) &&
            Date.parse(entry.created_at) >= Math.floor(removal.startedAt / 1000) * 1000 &&
            !baseline?.streams[1]!.some(
              (prior) => activityIdentity(prior, true) === activityIdentity(entry, true),
            ),
      );
      if (!matches.length) throw new Error("no unique receipt for the owned label removal");
      const actor = stringOrEmpty(asRecord(matches[0]!.actor).login);
      if (matches.length === 1 && !actor.trim())
        throw new Error("the label removal actor is incomplete");
      // A different actor is evidence of drift. Leave the live snapshot unchanged.
      if (matches.length !== 1 || !author || actor !== author)
        return { pull, labels, streams: [comments, timeline, inline, reviews] };
      removal.event = matches[0]!;
      timeline.splice(timeline.indexOf(removal.event), 1);
      pull.fingerprint = oversizedPrSourceSnapshot({
        ...rawPull,
        labels: [...labels, removal.label],
      })!.fingerprint;
    } else if (removal?.event) {
      throw new Error("the owned label removal changed or disappeared");
    }
    // A throttled worker may have completed the edit before losing readback.
    // Only the recorded lease or verified removal can explain that update.
    const retained = priorLease && comments.find((entry) => entry.id === priorLease.id);
    if (
      retained &&
      priorLease &&
      (baseline ||
        pull.updatedAt === priorLease.updatedAt ||
        pull.updatedAt === removal?.event?.created_at) &&
      hash(commentIdentity(retained)) === priorLease.fingerprint &&
      expiredReviewStartStatusLeases({
        comments: [retained],
        itemNumber: options.number,
        trustedAuthors: new Set([author.toLowerCase()]),
      }).length === 1
    ) {
      comments.splice(comments.indexOf(retained), 1);
      pull.comments--;
      const index = timeline.findIndex(
        (entry) => entry.event === "commented" && entry.id === retained.id,
      );
      if (index >= 0) timeline.splice(index, 1);
    }
    return { pull, labels, streams: [comments, timeline, inline, reviews] };
  };
  // The removal and its lease remain part of the receipt after confirmation.
  const leaseComment = (entry: Record<string, unknown>) =>
    count(entry.id) &&
    (entry.id === options.reviewLeaseId || entry.id === options.activeLease?.()?.commentId);
  const activityFingerprint = (current: Capture): string =>
    hash(
      current.streams.map((stream, index) =>
        stream
          .filter(
            (entry) =>
              !(
                ((ownedComment && entry.id === ownedComment.id) ||
                  (ownedLabelRemoval && leaseComment(entry))) &&
                (index === 0 || (index === 1 && entry.event === "commented"))
              ),
          )
          .map((entry) => (index === 0 ? commentIdentity(entry) : entry))
          .sort((left, right) => compareCodeUnits(stableJson(left), stableJson(right))),
      ),
    );
  const ownedCommentFingerprint = () => {
    if (!ownedComment) return null;
    // Releasing an in-place lease clears the status marker on the proposal itself.
    if (ownedLabelRemoval && ownedComment.id === options.reviewLeaseId) {
      const body = clearInPlaceReviewStartStatus(stringOrEmpty(ownedComment.body), options.number);
      return hash(commentIdentity({ ...ownedComment, body, updated_at: null }));
    }
    return hash(commentIdentity(ownedComment));
  };
  const ownCommentMatches = (current: Capture): boolean =>
    !ownedComment ||
    current.streams[0]!.some(
      (entry) =>
        entry.id === ownedComment!.id &&
        hash(commentIdentity(entry)) === hash(commentIdentity(ownedComment!)),
    );
  const checkCapture = (current: Capture): string | null => {
    const source = options.source;
    if (
      !source ||
      current.pull.fingerprint !== source.fingerprint ||
      current.pull.reviewComments !== source.reviewComments
    )
      return "oversized PR metadata changed since admission";
    if (!ownCommentMatches(current)) return "the owned size-policy comment changed or disappeared";
    if (!baseline) {
      const leaseId = priorLease?.id ?? options.reviewLeaseId;
      const lastWrite = Math.max(
        Date.parse(priorLease?.updatedAt ?? stringOrEmpty(ownedComment?.updated_at)),
        Date.parse(stringOrEmpty(ownedLabelRemoval?.event?.created_at)) || 0,
      );
      const released =
        ownedLabelRemoval &&
        leaseId &&
        ownedComment &&
        !current.streams[0]!.some((entry) => entry.id === leaseId) &&
        Date.parse(current.pull.updatedAt) >= lastWrite &&
        Date.parse(current.pull.updatedAt) - lastWrite <= OWNED_LEASE_RELEASE_RECEIPT_WINDOW_MS;
      const countDelta = current.pull.comments - source.comments;
      if (
        countDelta !== 0 &&
        !(released && countDelta === -1) &&
        !(
          countDelta === 1 &&
          ownedComment &&
          timestamp(ownedComment.created_at) &&
          Date.parse(ownedComment.created_at) >= Date.parse(source.updatedAt)
        )
      )
        return "PR comment activity changed since admission";
      if (
        !released &&
        current.pull.updatedAt !== source.updatedAt &&
        current.pull.updatedAt !== ownedComment?.updated_at &&
        current.pull.updatedAt !== ownedLabelRemoval?.event?.created_at
      ) {
        return "PR updated_at changed since admission";
      }
      // Include the observation second and clock slack because GitHub timestamps are coarse.
      const cutoff = Math.floor(Date.parse(source.observedAt) / 1000) * 1000 - 1000;
      if (
        options.priorReceipt === undefined &&
        ownedComment &&
        (countDelta !== 0 ||
          current.pull.updatedAt !== source.updatedAt ||
          (timestamp(ownedComment.updated_at) && Date.parse(ownedComment.updated_at) >= cutoff))
      ) {
        return "owned comment changed since admission without a persisted activity receipt";
      }
      if (current.streams[3]!.length > 0 && Date.parse(source.updatedAt) >= cutoff) {
        return "ambiguous PR timestamp cannot exclude review-summary edits";
      }
      if (
        current.streams.some((stream, index) =>
          stream.some((entry) => {
            if (
              ownedComment &&
              entry.id === ownedComment.id &&
              (index === 0 || (index === 1 && entry.event === "commented"))
            )
              return false;
            return [entry.created_at, entry.updated_at, entry.submitted_at].some(
              (value) => timestamp(value) && Date.parse(value) >= cutoff,
            );
          }),
        )
      )
        return "ambiguous or new PR activity at the admission observation boundary";
      if (
        options.priorReceipt !== undefined &&
        (prior.sourceFingerprint !== source.fingerprint ||
          prior.activityFingerprint !== activityFingerprint(current) ||
          prior.ownedCommentId !== (ownedComment?.id ?? null) ||
          prior.ownedCommentFingerprint !== ownedCommentFingerprint())
      )
        return "persisted PR activity receipt no longer matches";
      return null;
    }
    if (activityFingerprint(current) !== activityFingerprint(baseline))
      return "non-owned PR activity changed during apply";
    if (
      current.pull.updatedAt !== baseline.pull.updatedAt &&
      current.pull.updatedAt !== ownedComment?.updated_at &&
      current.pull.updatedAt !== ownedLabelRemoval?.event?.created_at &&
      !(
        ownedLabelRemoval &&
        current.streams[0]!.some(
          (entry) => leaseComment(entry) && entry.updated_at === current.pull.updatedAt,
        )
      )
    )
      return "PR updated_at changed beyond the owned comment write";
    return null;
  };
  const check = (generation: number, force = false): string | null => {
    if (closed) return null;
    if (!force && cached?.generation === generation) return cached.reason;
    let reason: string | null;
    let incomplete = false;
    try {
      const current = capture();
      reason = checkCapture(current);
      if (!reason && !baseline) baseline = current;
    } catch (error) {
      if (error instanceof GitHubRuntimeBudgetError || error instanceof GitHubRateLimitError)
        throw error;
      incomplete = !(error instanceof ActivityWindowFullError);
      reason = `oversized PR activity revalidation failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    cached = { generation, reason, incomplete };
    return reason;
  };
  return {
    check,
    needsLabelRetry(): boolean {
      // Retrying cannot resolve a full activity window or a confirmed source change.
      return Boolean(
        ownedLabelRemoval && !ownedLabelRemoval.event && (!cached?.reason || cached.incomplete),
      );
    },
    labels(): string[] {
      if (!baseline) throw new Error("PR activity has not been validated");
      return [...baseline.labels];
    },
    recordOwnComment(comment: Record<string, unknown>): void {
      ownedComment = comment;
      cached = undefined;
    },
    prepareOwnLabelRemoval(label: string, startedAt: number): void {
      ownedLabelRemoval = { label, startedAt };
      cached = undefined;
    },
    receipt(): OversizedPrActivityReceipt | null {
      const active = options.activeLease?.();
      const applyLease =
        active?.comment && timestamp(active.comment.updated_at)
          ? {
              id: active.commentId,
              updatedAt: active.comment.updated_at,
              fingerprint: hash(commentIdentity(active.comment)),
            }
          : priorLease;
      return baseline && options.source
        ? {
            sourceFingerprint: options.source.fingerprint,
            activityFingerprint: activityFingerprint(baseline),
            ownedCommentId: typeof ownedComment?.id === "number" ? ownedComment.id : null,
            ownedCommentFingerprint: ownedCommentFingerprint(),
            ...(ownedLabelRemoval && applyLease ? { applyLease } : {}),
            ...(ownedLabelRemoval ? { ownedLabelRemoval } : {}),
          }
        : null;
    },
    markClosed(): void {
      closed = true;
    },
  };
}
