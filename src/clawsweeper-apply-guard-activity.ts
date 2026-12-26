import { isGitHubNotFoundError } from "./github-retry.js";
import {
  ABANDONED_PR_MIN_INACTIVE_DAYS,
  DAY_MS,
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

export function lowSignalUnmergeablePrAuthorActivityBlockReason(options: {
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
}): string | null {
  if (
    options.requireHeadActivityEvidence &&
    (options.headActivityAtMs === null || options.headActivityAtMs === undefined)
  ) {
    return "low_signal_unmergeable_pr requires dated activity evidence for the current head";
  }
  const latestActivityAtMs = latestPullRequestAuthorActivityAtMs(options);
  if (latestActivityAtMs === null) {
    return "low_signal_unmergeable_pr requires dated author and current-head activity evidence";
  }
  const now = options.now ?? Date.now();
  const configuredInactiveDays = Number.isFinite(options.staleMinAgeDays)
    ? Math.max(0, options.staleMinAgeDays)
    : LOW_SIGNAL_UNMERGEABLE_PR_MIN_INACTIVE_DAYS;
  const minimumInactiveDays = Math.max(
    LOW_SIGNAL_UNMERGEABLE_PR_MIN_INACTIVE_DAYS,
    configuredInactiveDays,
  );
  if (now - latestActivityAtMs <= minimumInactiveDays * DAY_MS) {
    return `low_signal_unmergeable_pr requires ${minimumInactiveDays} days without author comments or head activity`;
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
  low_signal_unmergeable_pr: LOW_SIGNAL_UNMERGEABLE_PR_MIN_INACTIVE_DAYS,
};

export function inactivityWindow(reason: CloseReason): number | undefined {
  return inactivityWindows[reason];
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
  ): string | null {
    const holds = new Set<string>([NO_STALE_LABEL, MAINTAINER_HANDOFF.name]);
    if (item.kind === "pull_request") {
      for (const status of PR_STATUS_LABELS) {
        if (
          status.kind === "ready_for_maintainer_look" ||
          status.kind === "needs_maintainer_proof_decision"
        ) {
          holds.add(status.name);
        }
      }
    }
    const active = item.labels.find((label) => holds.has(normalizeLabelName(label)));
    if (active) return `${active} blocks inactivity auto-close`;
    try {
      const timeline = ghPaged<unknown>(`repos/${targetRepo()}/issues/${item.number}/timeline`);
      for (const entry of timeline) {
        const event = asRecord(entry);
        if (event.event !== "unlabeled") continue;
        const name = asRecord(event.label).name;
        if (typeof name !== "string" || !holds.has(normalizeLabelName(name))) continue;
        if (!isOlderThanDays(nonBlankStringOrUndefined(event.created_at), days)) {
          return `inactivity requires ${days} days since removal of ${name}`;
        }
      }
      return null;
    } catch (error) {
      return (
        "cannot verify inactivity handoff history: " +
        (error instanceof Error ? error.message : String(error))
      );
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
  function pullRequestHeadActivity(
    number: number,
    pull: {
      created_at?: string;
      head?: { ref?: string; repo?: { full_name?: string; id?: unknown }; sha?: string };
    },
    timeline: readonly unknown[] | null = null,
    checkAuthorization = false,
  ): Pick<PullRequestLiveActivity, "headSha" | "headActivityAtMs" | "ciAuthorizationPending"> {
    const headSha = typeof pull.head?.sha === "string" ? pull.head.sha : "";
    const workflows = new Map<unknown, { created: number; needsApproval: boolean }>();
    let headActivityAtMs: number | null = null;
    const observe = (value: unknown): void => {
      const ms = Date.parse(typeof value === "string" ? value : "");
      if (Number.isFinite(ms) && (headActivityAtMs === null || ms > headActivityAtMs)) {
        headActivityAtMs = ms;
      }
    };
    if (headSha) {
      const sourceRuns = ghJson<{ workflow_runs?: unknown[]; total_count?: number }>([
        "api",
        `repos/${targetRepo()}/actions/runs?head_sha=${encodeURIComponent(headSha)}&event=pull_request&per_page=100`,
      ]);
      if (
        checkAuthorization &&
        (!Array.isArray(sourceRuns.workflow_runs) ||
          (sourceRuns.total_count ?? 0) > sourceRuns.workflow_runs.length)
      ) {
        throw new Error("current-head workflow run inventory is incomplete");
      }
      for (const run of sourceRuns.workflow_runs ?? []) {
        const record = asRecord(run);
        if (checkAuthorization && record.head_sha !== undefined && record.head_sha !== headSha)
          continue;
        const directlyAssociated = Array.isArray(record.pull_requests)
          ? record.pull_requests.some((pull) => Number(asRecord(pull).number) === number)
          : false;
        const runRepo = asRecord(record.head_repository);
        const pullCreatedAtMs = Date.parse(pull.created_at ?? "");
        const runCreatedAtMs = Date.parse(
          typeof record.created_at === "string" ? record.created_at : "",
        );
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
          observe(record.created_at);
          if (!checkAuthorization) continue;
          if (record.run_attempt === 1) observe(record.run_started_at);
          const workflow = record.workflow_id ?? record.path ?? record;
          const previous = workflows.get(workflow);
          const needsApproval = record.conclusion === "action_required";
          if (
            !previous ||
            runCreatedAtMs > previous.created ||
            (runCreatedAtMs === previous.created && needsApproval)
          ) {
            workflows.set(workflow, { created: runCreatedAtMs, needsApproval });
          }
        }
      }
      for (const event of timeline ?? headRefForcePushedEvents(number)) {
        const record = asRecord(event);
        const commitId =
          nonBlankStringOrUndefined(record.commitId) ?? nonBlankStringOrUndefined(record.commit_id);
        if (record.event === "head_ref_force_pushed" && commitId === headSha) {
          observe(nonBlankStringOrUndefined(record.createdAt) ?? record.created_at);
        }
      }
    }
    return {
      headSha,
      headActivityAtMs,
      ...([...workflows.values()].some((run) => run.needsApproval)
        ? { ciAuthorizationPending: true }
        : {}),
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
    pullRequestLiveActivity,
    defaultBranchPathMissing,
    authorOpenPullRequestCount,
  };
}

export type ApplyGuardActivity = ReturnType<typeof createApplyGuardActivity>;
