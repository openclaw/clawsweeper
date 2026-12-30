import { previousReviewForRender } from "./clawsweeper-review-comment-state.js";
import { CLAWSWEEPER_APP_BOT_LOGINS } from "./clawsweeper-bot-identity.js";
import {
  NEEDS_MAINTAINER_REVIEW_LABEL,
  NEEDS_PRODUCT_DECISION_LABEL,
} from "./repair/exact-review-guard-labels.js";
import { GitHubRateLimitError, isGitHubNotFoundError } from "./github-retry.js";
import { GitHubRuntimeBudgetError } from "./clawsweeper-github-runtime.js";
import {
  ABANDONED_PR_MIN_INACTIVE_DAYS,
  DAY_MS,
  ISSUE_REPORTER_WORK_LABELS,
  LOW_SIGNAL_UNMERGEABLE_PR_MIN_INACTIVE_DAYS,
  MAINTAINER_HANDOFF,
  NO_STALE_LABEL,
  PR_AUTO_CLOSE_EXEMPT_LABELS,
  PR_STATUS_LABELS,
  STALE_INSUFFICIENT_INFO_MIN_INACTIVE_DAYS,
  STALE_VERSION_BUG_MIN_INACTIVE_DAYS,
  STALLED_UNPROVEN_PR_MIN_INACTIVE_DAYS,
  STALLED_UNPROVEN_PROOF_STATUSES,
} from "./clawsweeper-policy.js";
import type {
  ApplyCloseGuardBlock,
  CloseReason,
  Item,
  PullRequestLiveActivity,
} from "./clawsweeper-types.js";
import { isMaintainerAuthorAssociation, normalizeLabelName } from "./clawsweeper-item-policy.js";
import { quoteGitHubSearchTerm } from "./clawsweeper-related-context.js";
import { asRecord, login, nonBlankStringOrUndefined } from "./value-coerce.js";
import { isOlderThanDays } from "./iso-time.js";
import { reportReviewDecision } from "./report-review-decision.js";
import { githubHumanContentEditTimes } from "./github-content-edits.js";
import { readCommitChecks } from "./github-commit-checks.js";

export function rethrowApplyReadLimit(error: unknown): void {
  if (error instanceof GitHubRateLimitError || error instanceof GitHubRuntimeBudgetError)
    throw error;
}

export function readInactivityTimeline(read: () => unknown[]) {
  try {
    return { timeline: read(), error: null };
  } catch (error) {
    rethrowApplyReadLimit(error);
    return { timeline: [], error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export function maintainerAssociatedEntries(entries: readonly unknown[]): unknown[] {
  return entries.filter((entry) =>
    isMaintainerAuthorAssociation(asRecord(entry).author_association),
  );
}

export function recentHumanActivityBlockReason(
  entries: readonly unknown[],
  days: number,
  now = Date.now(),
): string | null {
  for (const entry of entries) {
    const record = asRecord(entry);
    const actor = asRecord(record.user ?? record.actor);
    if (actor.type === "Bot") continue;
    // Creation belongs to the author; edits require their own attributed history.
    if (!login(actor)) return "PR human activity identity is unavailable";
    const timestamp = Date.parse(
      nonBlankStringOrUndefined(record.submitted_at ?? record.createdAt ?? record.created_at) ?? "",
    );
    if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp <= days * DAY_MS) {
      return `PR has human comment, review, or edit activity within the last ${days} days`;
    }
  }
  return null;
}

export function lowSignalUnmergeablePrConflictBlockReason(pullValue: unknown): string | null {
  const pull = asRecord(pullValue);
  const mergeableState = (
    nonBlankStringOrUndefined(pull.mergeableState) ??
    nonBlankStringOrUndefined(pull.mergeable_state) ??
    "unknown"
  ).toLowerCase();
  if (pull.mergeable === false && mergeableState === "dirty") return null;
  const mergeable = typeof pull.mergeable === "boolean" ? String(pull.mergeable) : "unknown";
  return `low_signal_unmergeable_pr requires a live merge conflict; GitHub reports mergeable=${mergeable}, mergeable_state=${mergeableState}`;
}

function githubActivityTimestampMs(value: unknown): number | null {
  const record = asRecord(value);
  for (const candidate of [
    record.updatedAt,
    record.updated_at,
    record.submitted_at,
    record.createdAt,
    record.created_at,
  ]) {
    const timestamp = Date.parse(typeof candidate === "string" ? candidate : "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return null;
}

function githubActivityLogin(value: unknown): string {
  const record = asRecord(value);
  return (
    nonBlankStringOrUndefined(record.author) ??
    login(record.user) ??
    nonBlankStringOrUndefined(record.actor) ??
    login(record.actor) ??
    ""
  )
    .trim()
    .toLowerCase();
}

function latestPullRequestAuthorActivityAtMs(options: {
  author: string;
  createdAt: string;
  comments?: readonly unknown[];
  reviews?: readonly unknown[];
  inlineComments?: readonly unknown[];
  timeline?: readonly unknown[];
  headActivityAtMs?: number | null;
}): number | null {
  const author = options.author.trim().toLowerCase();
  if (!author) return null;
  let latest = Date.parse(options.createdAt);
  if (!Number.isFinite(latest)) latest = Number.NEGATIVE_INFINITY;
  const observe = (value: unknown): void => {
    if (githubActivityLogin(value) !== author) return;
    const timestamp = githubActivityTimestampMs(value);
    if (timestamp !== null && timestamp > latest) latest = timestamp;
  };
  options.comments?.forEach(observe);
  options.reviews?.forEach(observe);
  options.inlineComments?.forEach(observe);
  for (const event of options.timeline ?? []) {
    const record = asRecord(event);
    const eventName = nonBlankStringOrUndefined(record.event) ?? "";
    const commitId =
      nonBlankStringOrUndefined(record.commitId) ?? nonBlankStringOrUndefined(record.commit_id);
    if (
      eventName === "commented" ||
      eventName === "committed" ||
      eventName === "head_ref_force_pushed" ||
      eventName === "head_ref_restored" ||
      Boolean(commitId)
    ) {
      observe(event);
    }
  }
  if (options.headActivityAtMs !== null && options.headActivityAtMs !== undefined) {
    latest = Math.max(latest, options.headActivityAtMs);
  }
  return Number.isFinite(latest) ? latest : null;
}

export function lowSignalUnmergeablePrAuthorActivityBlock(options: {
  author: string;
  createdAt: string;
  comments?: readonly unknown[];
  reviews?: readonly unknown[];
  inlineComments?: readonly unknown[];
  timeline?: readonly unknown[];
  headActivityAtMs?: number | null;
  staleMinAgeDays: number;
  requireHeadActivityEvidence?: boolean;
  now?: number;
}): { reason: string; verified: boolean } | null {
  if (
    options.requireHeadActivityEvidence &&
    (options.headActivityAtMs === null || options.headActivityAtMs === undefined)
  ) {
    return {
      reason: "low_signal_unmergeable_pr requires dated activity evidence for the current head",
      verified: false,
    };
  }
  const latestActivityAtMs = latestPullRequestAuthorActivityAtMs(options);
  if (latestActivityAtMs === null) {
    return {
      reason: "low_signal_unmergeable_pr requires dated author and current-head activity evidence",
      verified: false,
    };
  }
  const now = options.now ?? Date.now();
  const minimumInactiveDays = lowSignalWindow(options.staleMinAgeDays);
  if (now - latestActivityAtMs <= minimumInactiveDays * DAY_MS) {
    return {
      reason: `low_signal_unmergeable_pr requires ${minimumInactiveDays} days without author comments or head activity`,
      verified: true,
    };
  }
  return null;
}

export function issueRecentHumanCommentBlockFromComments(
  comments: readonly unknown[],
  days: number,
  now = Date.now(),
): ApplyCloseGuardBlock | null {
  for (const comment of comments) {
    const record = asRecord(comment);
    if (asRecord(record.user).type === "Bot") continue;
    const createdAt = typeof record.created_at === "string" ? record.created_at : "";
    if (!isOlderThanDays(createdAt, days, now)) {
      return {
        reason: `issue has a non-bot comment within the last ${days} days`,
        ...(Number.isFinite(Date.parse(createdAt)) && asRecord(record.user).type === "User"
          ? { closePolicyHoldVerified: true as const }
          : {}),
      };
    }
  }
  return null;
}

export function prAutoCloseExemptLabel(labels: readonly string[]): string | undefined {
  return labels.map(normalizeLabelName).find((label) => PR_AUTO_CLOSE_EXEMPT_LABELS.has(label));
}

export function prAutoCloseExemptDecisionReason(
  item: Pick<Item, "kind" | "labels">,
  closeReason: CloseReason | undefined,
): string | null {
  if (item.kind !== "pull_request") return null;
  const exemptLabel = prAutoCloseExemptLabel(item.labels);
  if (!exemptLabel) return null;
  if (closeReason === "unconfirmed_product_direction") {
    return `${exemptLabel} exempts this PR from product-direction auto-close`;
  }
  if (closeReason === "stalled_unproven_pr") {
    return `${exemptLabel} exempts this PR from stalled-unproven auto-close`;
  }
  if (closeReason === "abandoned_pr") {
    return `${exemptLabel} exempts this PR from abandoned-PR auto-close`;
  }
  if (closeReason === "author_pr_budget_exceeded") {
    return `${exemptLabel} exempts this PR from author-budget auto-close`;
  }
  if (closeReason === "obsolete_fix_pr") {
    return `${exemptLabel} exempts this PR from obsolete-fix auto-close`;
  }
  return null;
}

export function isWorkflowOrCiPath(path: string): boolean {
  const normalized = path.toLowerCase();
  return (
    normalized.startsWith(".github/workflows/") ||
    normalized.startsWith(".github/actions/") ||
    normalized.startsWith(".circleci/") ||
    normalized.startsWith(".buildkite/") ||
    normalized.startsWith("ci/") ||
    normalized === ".gitlab-ci.yml" ||
    normalized === "azure-pipelines.yml" ||
    normalized === "jenkinsfile"
  );
}

function githubContentsPath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export function authorPrBudgetSignalBlockReason(markdown: string): string | null {
  const { hostProof: proof, prRating: rating } = reportReviewDecision(markdown);
  if (
    ["S", "A", "B"].includes(rating.overallTier) &&
    ["sufficient", "override"].includes(proof.status)
  ) {
    return "author_pr_budget_exceeded cannot close a high-quality proven pull request";
  }
  if (
    !["D", "F"].includes(rating.overallTier) &&
    !STALLED_UNPROVEN_PROOF_STATUSES.has(proof.status)
  ) {
    return "author_pr_budget_exceeded requires a D/F rating or missing, mock-only, or insufficient real behavior proof";
  }
  return null;
}

const FAILING_CHECK_RUN_CONCLUSIONS = new Set(["failure", "timed_out"]);

const inactivityWindows: Partial<Record<CloseReason, number>> = {
  stale_insufficient_info: STALE_INSUFFICIENT_INFO_MIN_INACTIVE_DAYS,
  stale_version_bug: STALE_VERSION_BUG_MIN_INACTIVE_DAYS,
  stalled_unproven_pr: STALLED_UNPROVEN_PR_MIN_INACTIVE_DAYS,
  abandoned_pr: ABANDONED_PR_MIN_INACTIVE_DAYS,
};

export function lowSignalWindow(days: number): number {
  return Math.max(LOW_SIGNAL_UNMERGEABLE_PR_MIN_INACTIVE_DAYS, Number.isFinite(days) ? days : 0);
}

export function inactivityWindow(reason: CloseReason, staleMinAgeDays = 0): number | undefined {
  return reason === "low_signal_unmergeable_pr"
    ? lowSignalWindow(staleMinAgeDays)
    : inactivityWindows[reason];
}

// Guard reads go through this context. The apply guards give it a memo cache.
export interface GuardReads {
  ghJson: <T>(args: string[]) => T;
  ghPaged: <T>(path: string) => T[];
  targetRepo: () => string;
}

export type PullRequestHeadActivityReader = (
  number: number,
  pull: {
    created_at?: string;
    head?: { ref?: string; repo?: { full_name?: string; id?: unknown }; sha?: string };
  },
  timeline?: unknown[],
) => Pick<PullRequestLiveActivity, "headSha" | "headActivityAtMs">;

export function createApplyGuardActivity({ ghJson, ghPaged, targetRepo }: GuardReads) {
  function inactivityHandoffBlock(
    item: Pick<Item, "kind" | "number" | "labels">,
    days: number,
    reason?: CloseReason,
  ): ApplyCloseGuardBlock | null {
    const verified = (reason: string): ApplyCloseGuardBlock => ({
      reason,
      closePolicyHoldVerified: true,
    });
    const labels = new Set(item.labels.map(normalizeLabelName));
    if (labels.has(NO_STALE_LABEL)) return verified("no-stale blocks inactivity auto-close");
    const isPr = item.kind === "pull_request";
    const waiting = MAINTAINER_HANDOFF.name;
    const statuses = PR_STATUS_LABELS.filter(
      ({ kind }) =>
        kind === "ready_for_maintainer_look" ||
        kind === "needs_maintainer_proof_decision" ||
        kind === "waiting_on_maintainer",
    );
    const holds = new Set<string>([NO_STALE_LABEL, waiting]);
    if (isPr) for (const status of statuses) holds.add(status.name);
    const path = "repos/" + targetRepo();
    const issue = path + "/issues/" + item.number;
    try {
      const { timeline, error: timelineError } = readInactivityTimeline(() =>
        isPr && reason !== "low_signal_unmergeable_pr"
          ? pullLabelEvents(item.number)
          : ghPaged<unknown>(issue + "/timeline"),
      );
      if (!isPr && timelineError) throw timelineError;
      const changes = timeline.map(asRecord).flatMap((event) => {
        const name = asRecord(event.label).name;
        if (typeof name !== "string" || (event.event !== "labeled" && event.event !== "unlabeled"))
          return [];
        return [
          {
            name: normalizeLabelName(name),
            added: event.event === "labeled",
            at: nonBlankStringOrUndefined(event.created_at),
          },
        ];
      });
      const releaseBlock = (change: (typeof changes)[number]) => {
        const reason = `inactivity requires ${days} days since ${change.added ? "reporter handback via " : "removal of "}${change.name}`;
        return change.at && Date.parse(change.at) <= Date.now() ? verified(reason) : { reason };
      };
      const exemption = changes.findLast(
        (change) =>
          !change.added && change.name === NO_STALE_LABEL && !isOlderThanDays(change.at, days),
      );
      if (exemption) return releaseBlock(exemption);
      if (!isPr) {
        const routes = [NEEDS_MAINTAINER_REVIEW_LABEL, NEEDS_PRODUCT_DECISION_LABEL];
        const state = new Set(labels);
        for (const { added, name } of changes.toReversed()) {
          if (added) state.delete(name);
          else state.add(name);
        }
        const paired = () => state.has(waiting) && routes.some((route) => state.has(route));
        const reporterWork = () => ISSUE_REPORTER_WORK_LABELS.some((name) => state.has(name));
        let held = paired() && !reporterWork();
        let pendingPairAt: string | undefined;
        let release: (typeof changes)[number] | undefined;
        for (const change of changes) {
          const wasPaired = paired();
          if (change.added) state.add(change.name);
          else state.delete(change.name);
          if (!paired() || (change.added && ISSUE_REPORTER_WORK_LABELS.includes(change.name))) {
            if (held) release = change;
            held = false;
            pendingPairAt = undefined;
          } else if (!wasPaired || (pendingPairAt && pendingPairAt === change.at)) {
            held = !reporterWork();
            pendingPairAt =
              !held && change.at && Number.isFinite(Date.parse(change.at)) ? change.at : undefined;
          }
        }
        if (held && labels.has(waiting) && routes.some((route) => labels.has(route)))
          return verified(waiting + " blocks inactivity auto-close");
        return release && !isOlderThanDays(release.at, days) ? releaseBlock(release) : null;
      }
      const pull = ghJson<Parameters<typeof pullRequestHeadActivity>[1]>([
        "api",
        path + "/pulls/" + item.number,
      ]);
      const headSha = pull.head?.sha;
      let unavailable: ApplyCloseGuardBlock | null = null;
      try {
        const activity = pullRequestHeadActivity(item.number, pull, timeline, true, {
          days,
          lowSignal: reason === "low_signal_unmergeable_pr",
        });
        if (activity.ciAuthorizationPending)
          return verified("current-head CI requires maintainer authorization");
        if (
          activity.firstStartAtMs !== undefined &&
          Date.now() - activity.firstStartAtMs <= days * DAY_MS
        ) {
          return verified("inactivity requires " + days + " days since first CI execution");
        }
      } catch (error) {
        rethrowApplyReadLimit(error);
        unavailable = {
          reason:
            "cannot verify inactivity handoff history: " +
            (error instanceof Error ? error.message : String(error)),
        };
      }
      if (timelineError) throw timelineError;
      const active = statuses.filter((status) => labels.has(status.name));
      const removals = changes.filter(
        (change) =>
          !change.added &&
          holds.has(change.name) &&
          change.name !== NO_STALE_LABEL &&
          !isOlderThanDays(change.at, days),
      );
      if (!active.length && !removals.length) return unavailable;
      if (!/^[a-f0-9]{40}$/i.test(headSha ?? ""))
        return { reason: "cannot verify inactivity handoff head" };
      const comments = ghPaged<Record<string, unknown>>(issue + "/comments");
      const latest = comments
        .filter(
          (comment) =>
            CLAWSWEEPER_APP_BOT_LOGINS.has(login(comment.user)?.toLowerCase() ?? "") &&
            typeof comment.body === "string" &&
            (comment.body.includes("<!-- clawsweeper-review-state:") ||
              comment.body.includes("<!-- clawsweeper-review-status:stale ")),
        )
        .sort(
          (a, b) =>
            (githubActivityTimestampMs(b) ?? 0) - (githubActivityTimestampMs(a) ?? 0) ||
            Number(b.id) - Number(a.id),
        )[0];
      const review = previousReviewForRender(latest, item.number);
      if (!review || review.headSha !== headSha) return unavailable;
      const status = statuses.find((s) =>
        s.kind === "ready_for_maintainer_look"
          ? review.state === "ready"
          : review.state === "blocked" && review.handoff === s.kind,
      );
      const firstRemoval = (name: string, assignedAt: number) =>
        changes.find(
          (change) =>
            !change.added &&
            change.name === name &&
            (!change.at ||
              !Number.isFinite(Date.parse(change.at)) ||
              Date.parse(change.at) >= assignedAt),
        );
      const removalBlock = (removal: (typeof changes)[number]) => {
        if (!removal.at || !Number.isFinite(Date.parse(removal.at)))
          return { reason: "cannot date inactivity handoff removal" };
        return !isOlderThanDays(removal.at, days) ? releaseBlock(removal) : null;
      };
      let fallback = unavailable;
      if (review.handback) {
        const prior = statuses.find((s) => s.kind === review.handback?.kind);
        const released = prior && firstRemoval(prior.name, Date.parse(review.handback.reviewedAt));
        const block = released && removalBlock(released);
        if (block) fallback = block;
      }
      if (!status) return fallback;
      const reviewedAt = Date.parse(review.reviewedAt);
      const removal = firstRemoval(status.name, reviewedAt);
      if (removal) return removalBlock(removal) ?? fallback;
      if (active.length !== 1 || !labels.has(status.name)) return fallback;
      const authorWork = PR_STATUS_LABELS.filter((s) => !holds.has(s.name) && labels.has(s.name));
      for (const authorStatus of authorWork) {
        const added = timeline
          .map(asRecord)
          .findLast((e) => e.event === "labeled" && asRecord(e.label).name === authorStatus.name);
        const at = githubActivityTimestampMs(added);
        if (!at) return fallback;
        if (at > reviewedAt)
          return Date.now() - at <= days * DAY_MS
            ? verified("inactivity requires " + days + " days since return to author")
            : fallback;
      }
      const reviews = ghPaged<Record<string, unknown>>(path + "/pulls/" + item.number + "/reviews");
      if (
        reviews.some(
          (r) =>
            r.state === "CHANGES_REQUESTED" &&
            r.commit_id === headSha &&
            isMaintainerAuthorAssociation(r.author_association) &&
            (githubActivityTimestampMs(r) ?? 0) > reviewedAt,
        )
      )
        return fallback;
      return verified(status.name + " blocks inactivity auto-close");
    } catch (error) {
      rethrowApplyReadLimit(error);
      return {
        reason:
          "cannot verify inactivity handoff history: " +
          (error instanceof Error ? error.message : String(error)),
      };
    }
  }
  function issueRecentHumanCommentBlock(number: number, days: number): ApplyCloseGuardBlock | null {
    return issueRecentHumanCommentBlockFromComments(
      ghPaged<unknown>(`repos/${targetRepo()}/issues/${number}/comments`),
      days,
    );
  }
  function issueRecentHumanCommentBlockSafe(
    number: number,
    days: number,
  ): ApplyCloseGuardBlock | null {
    try {
      return issueRecentHumanCommentBlock(number, days);
    } catch (error) {
      return {
        reason: `issue comment activity check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  function pullRequestHumanEngagementBlockReason(
    number: number,
    known?: {
      assignees?: unknown[];
      requestedReviewers?: unknown[];
      requestedTeams?: unknown[];
    },
    inactiveDays?: number,
  ): string | null {
    const issue = known
      ? { assignees: known.assignees }
      : ghJson<{ assignees?: unknown[] }>([
          "api",
          `repos/${targetRepo()}/issues/${number}`,
          "--jq",
          "{assignees:[.assignees[]? | {login:.login}]}",
        ]);
    if ((issue.assignees ?? []).length > 0) return "assigned PR has active human signal";

    const pull = known
      ? {
          requested_reviewers: known.requestedReviewers,
          requested_teams: known.requestedTeams,
        }
      : ghJson<{ requested_reviewers?: unknown[]; requested_teams?: unknown[] }>([
          "api",
          `repos/${targetRepo()}/pulls/${number}`,
          "--jq",
          "{requested_reviewers:[.requested_reviewers[]? | {login:.login}],requested_teams:[.requested_teams[]? | {slug:.slug}]}",
        ]);
    if ((pull.requested_reviewers ?? []).length > 0 || (pull.requested_teams ?? []).length > 0) {
      return "requested reviewers or teams indicate active review signal";
    }

    const comments = ghPaged<unknown>(`repos/${targetRepo()}/issues/${number}/comments`);
    const maintainerComments = maintainerAssociatedEntries(comments);
    if (maintainerComments.length > 0)
      return "maintainer issue comment blocks inactivity auto-close";

    const reviews = ghPaged<unknown>(`repos/${targetRepo()}/pulls/${number}/reviews`);
    const maintainerReviews = maintainerAssociatedEntries(reviews);
    if (maintainerReviews.length > 0) return "maintainer PR review blocks inactivity auto-close";

    const inlineComments = ghPaged<unknown>(`repos/${targetRepo()}/pulls/${number}/comments`);
    const maintainerInlineComments = maintainerAssociatedEntries(inlineComments);
    if (maintainerInlineComments.length > 0) {
      return "maintainer inline review comment blocks inactivity auto-close";
    }
    if (inactiveDays !== undefined) {
      const block = recentHumanActivityBlockReason(
        [...comments, ...reviews, ...inlineComments],
        inactiveDays,
      );
      if (block) return block;
      const [owner, name] = targetRepo().split("/");
      const response = asRecord(
        ghJson<unknown>([
          "api",
          "graphql",
          "-f",
          "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id lastEditedAt}}}",
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${number}`,
        ]),
      );
      const edited = asRecord(asRecord(asRecord(response.data).repository).pullRequest);
      if (!("lastEditedAt" in edited)) return "PR body edit activity is unavailable";
      // Reviews lack REST edit metadata. Bot content also needs history when its
      // timestamps match: a human can edit a receipt within the creation second.
      const needsHistory = (value: unknown): boolean => {
        const record = asRecord(value);
        const actor = asRecord(record.user);
        return (
          actor.type === "Bot" ||
          (login(actor) ?? "").endsWith("[bot]") ||
          record.updated_at !== record.created_at
        );
      };
      const ids = [
        ...(edited.lastEditedAt === null ? [] : [nonBlankStringOrUndefined(edited.id) ?? ""]),
        ...[
          ...comments.filter(needsHistory),
          ...reviews,
          ...inlineComments.filter(needsHistory),
        ].map((entry) => nonBlankStringOrUndefined(asRecord(entry).node_id) ?? ""),
      ];
      try {
        if (
          githubHumanContentEditTimes(ghJson, ids).some(
            (at) => Date.now() - at <= inactiveDays * DAY_MS,
          )
        ) {
          return `PR has human edit activity within the last ${inactiveDays} days`;
        }
      } catch (error) {
        return `PR attributed edit activity is unavailable: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return null;
  }
  function pullLabelEvents(number: number): unknown[] {
    const [owner, name] = targetRepo().split("/");
    const events: unknown[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = ghJson<{
        data?: {
          repository?: {
            pullRequest?: {
              timelineItems?: {
                nodes?: unknown[];
                pageInfo?: { hasNextPage?: boolean; endCursor?: string };
              };
            };
          };
        };
        errors?: unknown[];
      }>([
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
        ...(after ? ["-f", `after=${after}`] : []),
        "-f",
        "query=query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(itemTypes:[LABELED_EVENT,UNLABELED_EVENT],first:100,after:$after){nodes{__typename ...on LabeledEvent{createdAt label{name}} ...on UnlabeledEvent{createdAt label{name}}} pageInfo{hasNextPage endCursor}}}}}",
      ]);
      const connection = response.data?.repository?.pullRequest?.timelineItems;
      if (
        response.errors?.length ||
        !Array.isArray(connection?.nodes) ||
        typeof connection.pageInfo?.hasNextPage !== "boolean"
      )
        throw new Error("PR label history unavailable");
      for (const node of connection.nodes) {
        const entry = asRecord(node);
        if (
          (entry.__typename !== "LabeledEvent" && entry.__typename !== "UnlabeledEvent") ||
          typeof asRecord(entry.label).name !== "string"
        )
          throw new Error("PR label event unavailable");
        events.push({
          event: entry.__typename === "LabeledEvent" ? "labeled" : "unlabeled",
          label: entry.label,
          created_at: entry.createdAt,
        });
      }
      if (!connection.pageInfo.hasNextPage) return events;
      after = nonBlankStringOrUndefined(connection.pageInfo.endCursor);
      if (!after) break;
    }
    throw new Error("PR label history exceeds the read bound");
  }
  // Only force-push events matter here. The REST timeline returns every
  // event (megabytes on a busy PR), so read just this type over GraphQL.
  function headRefForcePushedEvents(number: number): unknown[] {
    const [owner, name] = targetRepo().split("/");
    const events: unknown[] = [];
    let before: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const connection = asRecord(
        asRecord(
          asRecord(
            asRecord(
              ghJson<unknown>([
                "api",
                "graphql",
                "-f",
                `owner=${owner}`,
                "-f",
                `name=${name}`,
                "-F",
                `number=${number}`,
                ...(before ? ["-f", `before=${before}`] : []),
                "-f",
                "query=query($owner:String!,$name:String!,$number:Int!,$before:String){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT],last:100,before:$before){nodes{...on HeadRefForcePushedEvent{createdAt afterCommit{oid}}} pageInfo{hasPreviousPage startCursor}}}}}",
              ]),
            ).data,
          ).repository,
        ).pullRequest,
      ).timelineItems;
      const connectionRecord = asRecord(connection);
      if (!Array.isArray(connectionRecord.nodes)) {
        throw new Error(`force-push timeline unavailable for #${number}`);
      }
      for (const node of connectionRecord.nodes) {
        const record = asRecord(node);
        events.push({
          event: "head_ref_force_pushed",
          commit_id: asRecord(record.afterCommit).oid,
          created_at: record.createdAt,
        });
      }
      const pageInfo = asRecord(connectionRecord.pageInfo);
      if (pageInfo.hasPreviousPage !== true) return events;
      before = nonBlankStringOrUndefined(pageInfo.startCursor) ?? null;
      if (!before) break;
    }
    throw new Error(`force-push timeline for #${number} exceeds the read bound`);
  }
  function firstExecution(
    run: Record<string, unknown>,
    headSha: string,
    created: number,
  ): number | undefined | null {
    const id = Number(run.id);
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      run.head_sha !== headSha ||
      !Number.isFinite(created)
    )
      throw new Error("CI execution identity is incomplete");
    let earliest: number | undefined;
    let unexecuted = run.status === "completed" && run.conclusion === "cancelled";
    let count = 0;
    for (let page = 1; page <= 10; page++) {
      const response = ghJson<{ jobs?: unknown[]; total_count?: number }>([
        "api",
        `repos/${targetRepo()}/actions/runs/${id}/jobs?filter=all&per_page=100&page=${page}`,
      ]);
      if (!Array.isArray(response.jobs) || typeof response.total_count !== "number")
        throw new Error("CI job history unavailable");
      for (const job of response.jobs) {
        const entry = asRecord(job);
        if (entry.run_id !== id || entry.head_sha !== headSha)
          throw new Error("CI job identity changed");
        unexecuted &&=
          entry.status === "completed" &&
          (entry.conclusion === "cancelled" || entry.conclusion === "skipped") &&
          Array.isArray(entry.steps) &&
          entry.steps.every((step) => {
            const s = asRecord(step);
            return (s.conclusion === "skipped" || s.conclusion === "cancelled") && !s.started_at;
          });
        const start = Date.parse(nonBlankStringOrUndefined(entry.started_at) ?? "");
        if (
          !Array.isArray(entry.steps) ||
          !entry.steps.some((step) => {
            const s = asRecord(step);
            const stepStart = Date.parse(nonBlankStringOrUndefined(s.started_at) ?? "");
            return (
              s.status === "completed" &&
              (s.conclusion === "success" ||
                s.conclusion === "failure" ||
                s.conclusion === "cancelled") &&
              stepStart >= start &&
              stepStart <= Date.now()
            );
          })
        )
          continue;
        if (start >= created && start <= Date.now()) earliest = Math.min(earliest ?? start, start);
      }
      count += response.jobs.length;
      if (count === response.total_count) return unexecuted ? null : earliest;
      if (response.jobs.length < 100) break;
    }
    throw new Error("CI job history incomplete");
  }

  function pullRequestHeadActivity(
    number: number,
    pull: {
      created_at?: string;
      head?: { ref?: string; repo?: { full_name?: string; id?: unknown }; sha?: string };
    },
    timeline: readonly unknown[] | null = null,
    checkAuthorization = false,
    window?: { days: number; lowSignal: boolean },
  ): Pick<PullRequestLiveActivity, "headSha" | "headActivityAtMs" | "ciAuthorizationPending"> & {
    firstStartAtMs?: number;
  } {
    let firstStartAtMs: number | undefined;
    let latestSkipAtMs: number | undefined;
    const headSha = typeof pull.head?.sha === "string" ? pull.head.sha : "";
    const decided = new Set<unknown>();
    const approvals = new Set<unknown>();
    const executionCandidates: { created: number; run: Record<string, unknown> }[] = [];
    const ambiguous = new Map<unknown, Error>();
    let headActivityAtMs: number | null = null;
    const observe = (value: unknown): void => {
      const ms = Date.parse(typeof value === "string" ? value : "");
      if (Number.isFinite(ms) && (headActivityAtMs === null || ms > headActivityAtMs)) {
        headActivityAtMs = ms;
      }
    };
    if (headSha) {
      const runListPath = `repos/${targetRepo()}/actions/runs?head_sha=${encodeURIComponent(headSha)}&event=pull_request&per_page=100`;
      let sourceRuns: { workflow_runs?: unknown[]; total_count?: number };
      let inventoryError: Error | undefined;
      try {
        sourceRuns = ghJson(["api", runListPath]);
      } catch (error) {
        rethrowApplyReadLimit(error);
        if (!checkAuthorization || !window?.lowSignal) throw error;
        inventoryError = error instanceof Error ? error : new Error(String(error));
        sourceRuns = {};
      }
      const incompleteInventory =
        checkAuthorization &&
        (!Array.isArray(sourceRuns?.workflow_runs) ||
          (sourceRuns.total_count ?? 0) > sourceRuns.workflow_runs.length);
      const runs = (incompleteInventory ? [] : (sourceRuns.workflow_runs ?? [])).map((value) => {
        const record = asRecord(value);
        return {
          record,
          created: Date.parse(nonBlankStringOrUndefined(record.created_at) ?? ""),
          needsApproval:
            record.conclusion === "action_required" || record.status === "action_required",
        };
      });
      if (checkAuthorization) {
        runs.sort(
          (a, b) =>
            (b.created || 0) - (a.created || 0) ||
            Number(b.record.id ?? 0) - Number(a.record.id ?? 0) ||
            Number(b.needsApproval) - Number(a.needsApproval),
        );
      }
      for (const { record, created: runCreatedAtMs, needsApproval } of runs) {
        if (checkAuthorization && record.head_sha !== undefined && record.head_sha !== headSha)
          continue;
        const directlyAssociated = Array.isArray(record.pull_requests)
          ? record.pull_requests.some((pull) => Number(asRecord(pull).number) === number)
          : false;
        const runRepo = asRecord(record.head_repository);
        const pullCreatedAtMs = Date.parse(pull.created_at ?? "");
        const sameSourceBranch =
          typeof pull.head?.ref === "string" &&
          record.head_branch === pull.head.ref &&
          ((Number.isFinite(Number(pull.head.repo?.id)) &&
            Number(pull.head.repo?.id) === Number(runRepo.id)) ||
            (typeof pull.head.repo?.full_name === "string" &&
              runRepo.full_name === pull.head.repo.full_name)) &&
          Number.isFinite(pullCreatedAtMs) &&
          Number.isFinite(runCreatedAtMs) &&
          runCreatedAtMs >= pullCreatedAtMs;
        if (
          record.event === "pull_request" &&
          (directlyAssociated ||
            (sameSourceBranch &&
              (!checkAuthorization ||
                !Array.isArray(record.pull_requests) ||
                record.pull_requests.length === 0)))
        ) {
          const terminalCancellation =
            !needsApproval && record.status === "completed" && record.conclusion === "cancelled";
          const sourceRepo =
            pull.head?.repo?.full_name ?? nonBlankStringOrUndefined(runRepo.full_name);
          const forkCancellation =
            terminalCancellation && sourceRepo?.toLowerCase() !== targetRepo().toLowerCase();
          if (!checkAuthorization) {
            if (!forkCancellation) observe(record.created_at);
            continue;
          }
          const workflow = record.workflow_id ?? record.path ?? record;
          if (decided.has(workflow)) {
            if (
              !Number.isFinite(runCreatedAtMs) &&
              (needsApproval || record.conclusion === "skipped")
            ) {
              approvals.delete(workflow);
              ambiguous.set(
                workflow,
                new Error("current-head CI authorization evidence is incomplete"),
              );
            }
            if (needsApproval) continue;
          }
          if (
            !directlyAssociated &&
            !needsApproval &&
            record.id === undefined &&
            record.run_attempt === undefined
          )
            continue;
          try {
            if (!directlyAssociated) {
              const source = pull.head?.repo?.full_name;
              const ref = pull.head?.ref;
              if (!source || !ref) {
                if (record.conclusion === "skipped" && !needsApproval) continue;
                throw new Error("CI source is unconfirmed");
              }
              const head = encodeURIComponent(source.split("/")[0] + ":" + ref);
              const matches = ghPaged<unknown>(
                `repos/${targetRepo()}/pulls?state=all&head=${head}`,
              );
              const candidates = matches.map(asRecord).filter((pr) => {
                const opened = Date.parse(nonBlankStringOrUndefined(pr.created_at) ?? "");
                const closed = Date.parse(nonBlankStringOrUndefined(pr.closed_at) ?? "");
                return !(opened > runCreatedAtMs || closed < runCreatedAtMs);
              });
              const only = asRecord(candidates[0]);
              const candidate = asRecord(only.head);
              if (
                candidates.length !== 1 ||
                only.number !== number ||
                candidate.sha !== headSha ||
                candidate.ref !== ref ||
                asRecord(candidate.repo).full_name !== source
              ) {
                if (record.conclusion === "skipped" && !needsApproval) continue;
                throw new Error("CI source does not uniquely identify this pull request");
              }
            }
          } catch (error) {
            rethrowApplyReadLimit(error);
            if (record.conclusion === "skipped" && !needsApproval) continue;
            if (!decided.has(workflow)) {
              ambiguous.set(workflow, error instanceof Error ? error : new Error(String(error)));
              decided.add(workflow);
            }
            continue;
          }
          if (needsApproval || record.conclusion === "skipped") {
            if (
              !Number.isFinite(runCreatedAtMs) ||
              runCreatedAtMs > Date.now() ||
              record.head_sha !== headSha
            ) {
              if (needsApproval) {
                ambiguous.set(
                  workflow,
                  new Error("current-head CI authorization evidence is incomplete"),
                );
                decided.add(workflow);
              }
              continue;
            }
            if (needsApproval) approvals.add(workflow);
            else latestSkipAtMs = Math.max(latestSkipAtMs ?? runCreatedAtMs, runCreatedAtMs);
          } else if (
            sourceRepo?.toLowerCase() !== targetRepo().toLowerCase() &&
            (record.id !== undefined || record.run_attempt !== undefined)
          ) {
            executionCandidates.push({ created: runCreatedAtMs, run: record });
          }
          if (!forkCancellation) observe(record.created_at);
          decided.add(workflow);
        }
      }
      if (approvals.size) return { headSha, headActivityAtMs, ciAuthorizationPending: true };
      let executionError = incompleteInventory
        ? (inventoryError ?? new Error("current-head workflow run inventory is incomplete"))
        : ambiguous.values().next().value;
      let latestExecution: number | undefined;
      for (const { created, run } of executionCandidates) {
        try {
          if (!Number.isFinite(created) || created > Date.now() || run.head_sha !== headSha)
            throw new Error("current-head CI authorization evidence is incomplete");
          const at = firstExecution(run, headSha, created);
          if (at === null) continue;
          if (at === undefined) throw new Error("first CI execution is unavailable");
          latestExecution = Math.max(latestExecution ?? at, at);
          observe(new Date(at).toISOString());
          if (at > created || run.conclusion === "cancelled")
            firstStartAtMs = Math.max(firstStartAtMs ?? 0, at);
        } catch (error) {
          rethrowApplyReadLimit(error);
          executionError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      let latestForcePushAtMs: number | undefined;
      for (const event of timeline ?? headRefForcePushedEvents(number)) {
        const record = asRecord(event);
        const commitId =
          nonBlankStringOrUndefined(record.commitId) ?? nonBlankStringOrUndefined(record.commit_id);
        if (record.event === "head_ref_force_pushed" && commitId === headSha) {
          const at = nonBlankStringOrUndefined(record.createdAt) ?? record.created_at;
          const ms = Date.parse(typeof at === "string" ? at : "");
          if (Number.isFinite(ms) && ms <= Date.now()) {
            latestForcePushAtMs = Math.max(latestForcePushAtMs ?? ms, ms);
            observe(at);
          }
        }
      }
      if (executionError) {
        if (!window) throw executionError;
        const cutoff = Date.now() - window.days * DAY_MS;
        if (latestExecution !== undefined && latestExecution >= cutoff) {
          firstStartAtMs = latestExecution;
        } else if (
          !window.lowSignal ||
          Math.max(latestSkipAtMs ?? -Infinity, latestForcePushAtMs ?? -Infinity) < cutoff
        ) {
          throw executionError;
        }
      }
    }
    return {
      headSha,
      headActivityAtMs,
      ...(firstStartAtMs !== undefined ? { firstStartAtMs } : {}),
    };
  }
  function pullRequestLiveActivity(
    number: number,
    checkAuthorization = false,
  ): PullRequestLiveActivity {
    const pull = ghJson<{
      created_at?: string;
      draft?: boolean;
      state?: string;
      changed_files?: number;
      mergeable?: boolean | null;
      mergeable_state?: string | null;
      requested_reviewers?: unknown[];
      requested_teams?: unknown[];
      head?: { ref?: string; repo?: { full_name?: string; id?: unknown }; sha?: string };
    }>(["api", `repos/${targetRepo()}/pulls/${number}`]);
    const { headSha, headActivityAtMs, ciAuthorizationPending } = pullRequestHeadActivity(
      number,
      pull,
      null,
      checkAuthorization,
    );
    let headChecksFailing = false;
    let headStatusActivityAtMs: number | null = null;
    const observeStatusActivity = (value: unknown): void => {
      const record = asRecord(value);
      for (const candidate of [
        record.completed_at,
        record.started_at,
        record.updated_at,
        record.created_at,
      ]) {
        const timestamp = Date.parse(typeof candidate === "string" ? candidate : "");
        if (
          Number.isFinite(timestamp) &&
          (headStatusActivityAtMs === null || timestamp > headStatusActivityAtMs)
        ) {
          headStatusActivityAtMs = timestamp;
        }
      }
    };
    if (headSha) {
      // Every check run counts: a recent run on a later page is still activity.
      const checks = readCommitChecks({
        repository: targetRepo(),
        sha: headSha,
        readPages: (paths) => paths.map((path) => ghJson<unknown>(["api", path])),
      });
      if (!checks.complete) {
        throw new Error("current-head check runs and statuses are incomplete");
      }
      if (checks.combinedState === "failure" || checks.combinedState === "error") {
        headChecksFailing = true;
      }
      for (const status of checks.statuses) observeStatusActivity(status);
      for (const record of checks.checkRuns) {
        observeStatusActivity(record);
        if (
          typeof record.conclusion === "string" &&
          FAILING_CHECK_RUN_CONCLUSIONS.has(record.conclusion)
        ) {
          headChecksFailing = true;
        }
      }
    }
    const headConflicted = pull.mergeable === false || pull.mergeable_state === "dirty";
    return {
      state: pull.state ?? "",
      createdAt: pull.created_at ?? "",
      draft: pull.draft === true,
      headSha,
      changedFiles: Number.isInteger(pull.changed_files) ? Number(pull.changed_files) : null,
      requestedReviewers: pull.requested_reviewers ?? [],
      requestedTeams: pull.requested_teams ?? [],
      headActivityAtMs,
      headStatusActivityAtMs,
      headChecksFailing,
      ciAuthorizationPending: ciAuthorizationPending === true,
      headConflicted,
    };
  }
  function defaultBranchPathMissing(path: string, defaultBranch: string): boolean {
    try {
      ghJson<unknown>([
        "api",
        `repos/${targetRepo()}/contents/${githubContentsPath(path)}?ref=${encodeURIComponent(defaultBranch)}`,
      ]);
      return false;
    } catch (error) {
      if (isGitHubNotFoundError(error)) return true;
      throw error;
    }
  }
  function authorOpenPullRequestCount(author: string): number {
    const query = [
      `repo:${targetRepo()}`,
      "is:pr",
      "is:open",
      `author:${quoteGitHubSearchTerm(author)}`,
    ].join(" ");
    const result = ghJson<{ total_count?: number; incomplete_results?: boolean }>([
      "api",
      "search/issues",
      "--method",
      "GET",
      "-f",
      `q=${query}`,
      "-f",
      "per_page=1",
    ]);
    if (result.incomplete_results === true) {
      throw new Error("GitHub author open-PR search returned incomplete results");
    }
    if (!Number.isInteger(result.total_count) || Number(result.total_count) < 0) {
      throw new Error("GitHub author open-PR search omitted a valid total_count");
    }
    return Number(result.total_count);
  }

  return {
    inactivityHandoffBlock,
    issueRecentHumanCommentBlock,
    issueRecentHumanCommentBlockSafe,
    pullRequestHumanEngagementBlockReason,
    pullRequestHeadActivity,
    pullLabelEvents,
    pullRequestLiveActivity,
    defaultBranchPathMissing,
    authorOpenPullRequestCount,
  };
}

export type ApplyGuardActivity = ReturnType<typeof createApplyGuardActivity>;
