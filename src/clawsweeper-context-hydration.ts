import { isFailedCheckRun, requiredCheckFailures } from "./required-check-readiness.js";
import { reviewBodyWithoutPreflight } from "./review-preflight-body.js";
import { AgentInputScanError } from "./agent-input-scan.js";
import { GitHubOperationDeadlineError } from "./clawsweeper-github-runtime.js";
import { ghJson, ghJsonEach, ghJsonOnce } from "./clawsweeper-github-execution.js";
import { COMMIT_CHECKS_PAGE_SIZE, readCommitChecks } from "./github-commit-checks.js";
import { targetProfile, targetRepo } from "./repository-profiles.js";
import { fetchIssueReviewComments } from "./clawsweeper-review-comment-state.js";
import { isSafeGitBranchName } from "./clawsweeper-review-core.js";
import { ReviewSourcePreparationError } from "./review-source-preparation.js";
import { validationRecoveryRequired } from "./validation-recovery.js";
import { BULK_FILED_LABEL } from "./repair/exact-review-guard-labels.js";
import {
  BULK_FILER_SEARCH_TIMEOUT_MS,
  BULK_FILER_UNCOUNTED_ISSUE_RATING_LABELS,
  DAY_MS,
  DEFAULT_AUTHOR_PR_BUDGET_MAX_CLOSES_PER_RUN,
  DEFAULT_BULK_FILER_THRESHOLD,
  DEFAULT_BULK_FILER_WINDOW_DAYS,
  GOOD_FIRST_ISSUE_LABEL,
} from "./clawsweeper-policy.js";
import { quoteGitHubSearchTerm } from "./clawsweeper-related-context.js";
import {
  ensurePullRequestReviewHead,
  ensureReviewTreeCommit,
  githubReviewBlobSizes,
  hydratePullRequestReviewBlobs,
  hydratePullRequestReviewHistory,
  materializePullRequestReviewTree as materializeReviewTree,
  removePullRequestReviewTree,
} from "./clawsweeper-review-blobs.js";
import {
  CLAWSWEEPER_BOT_AUTHORS,
  filterReviewComments,
  latestClawSweeperReview,
  latestClawSweeperReviewFromHydration,
  previousClawSweeperReviewFromComment,
  previousClawSweeperReviewDigest,
  timestampValueMs,
} from "./clawsweeper-review-comments.js";
import { reviewCommentBodyDigest } from "./clawsweeper-source-revision.js";
import { truncateText } from "./clawsweeper-text.js";
import { compactPrimaryBody } from "./clawsweeper-primary-body.js";
import type {
  BulkFilerDetectionOptions,
  BulkFilerDetectionResult,
  BulkFilerRepositoryPermissionCache,
  ClosingPullRequestReference,
  ContextHydration,
  GoodFirstIssueHumanLabelState,
  Item,
  ItemKind,
  PreviousClawSweeperReview,
} from "./clawsweeper-types.js";
import { isGitHubNotFoundError } from "./github-retry.js";
import { compareCodeUnits, stableJson } from "./stable-json.js";
import { asRecord, login, nonBlankStringOrUndefined } from "./value-coerce.js";
import { frontMatterValue, replaceFrontMatterValue } from "./report-front-matter.js";
import {
  isAutomationReportAuthor,
  isBulkFilerExemptAuthorAssociation,
  labelNames,
  normalizeAuthorAssociation,
  normalizeLabelName,
} from "./clawsweeper-item-policy.js";
import { authorPrBudget, positiveIntegerEnv } from "./policy-flags.js";

export function reviewBlobMetadataArgs(query: string): string[] {
  return ["api", "graphql", "-f", `query=${query}`, "--jq", ".data.repository"];
}

function compactMappedSlice<T>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => unknown,
): unknown[] {
  return compactMappedWindow(items, items.length, limit, mapper);
}

function compactMappedWindow<T>(
  items: readonly T[],
  total: number,
  limit: number,
  mapper: (item: T) => unknown,
): unknown[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  const boundedTotal = Math.max(0, Math.floor(total));
  if (boundedTotal <= boundedLimit && items.length <= boundedLimit) return items.map(mapper);
  if (boundedLimit === 0) {
    return boundedTotal > 0
      ? [{ omitted: boundedTotal, note: "middle entries omitted from prompt context" }]
      : [];
  }
  const keepStart = Math.floor(boundedLimit / 2);
  const keepEnd = Math.max(0, boundedLimit - keepStart);
  const retained =
    items.length > boundedLimit && boundedTotal === items.length
      ? items
      : items.slice(0, boundedLimit);
  const retainedStart = retained.slice(0, keepStart);
  const retainedEnd =
    keepEnd > 0 ? retained.slice(Math.max(keepStart, retained.length - keepEnd)) : [];
  const omitted = Math.max(0, boundedTotal - retainedStart.length - retainedEnd.length);
  return [
    ...retainedStart.map(mapper),
    ...(omitted > 0 ? [{ omitted, note: "middle entries omitted from prompt context" }] : []),
    ...retainedEnd.map(mapper),
  ];
}

function compactIssue(value: unknown): unknown {
  const issue = asRecord(value);
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.html_url,
    author: login(issue.user),
    authorAssociation: normalizeAuthorAssociation(issue.author_association),
    labels: labelNames(issue.labels),
    comments: issue.comments,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    closedAt: issue.closed_at,
    body: truncateText(
      issue.pull_request && typeof issue.body === "string"
        ? reviewBodyWithoutPreflight(issue.body)
        : issue.body,
      12000,
    ),
  };
}

function compactComment(value: unknown): unknown {
  const comment = asRecord(value);
  return {
    id: comment.id,
    author: login(comment.user),
    authorAssociation: normalizeAuthorAssociation(comment.author_association),
    url: comment.html_url,
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    ...compactPrimaryBody(comment.body),
  };
}

function isClawSweeperComment(value: unknown): boolean {
  return CLAWSWEEPER_BOT_AUTHORS.has((login(asRecord(value).user) ?? "").toLowerCase());
}

const reviewCommentContext = {
  isClawSweeperComment,
  reviewCommentBodyDigest,
};

function filterReviewContextComments(
  comments: readonly unknown[],
  number: number,
): { included: unknown[]; filtered: number } {
  return filterReviewComments(comments, number, reviewCommentContext);
}

function extractLatestClawSweeperReview(
  comments: readonly unknown[],
  number: number,
): PreviousClawSweeperReview | null {
  return latestClawSweeperReview(comments, number, reviewCommentContext);
}

function extractClawSweeperReviewCommentBody(body: string): PreviousClawSweeperReview {
  return previousClawSweeperReviewFromComment({ body }, reviewCommentContext);
}

function extractLatestClawSweeperReviewFromHydration(
  commentsWindow: ContextHydration<unknown>,
  completeComments: readonly unknown[],
  number: number,
): PreviousClawSweeperReview | null {
  return latestClawSweeperReviewFromHydration(
    commentsWindow,
    completeComments,
    number,
    reviewCommentContext,
  );
}

function previousClawSweeperReviewDigestFromReport(markdown: string): string | null {
  const digest = frontMatterValue(markdown, "review_comment_sha256")?.trim().toLowerCase();
  return digest && /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}

function liveClawSweeperReviewDigest(number: number): string | null {
  return previousClawSweeperReviewDigest(
    extractLatestClawSweeperReview(fetchIssueReviewComments(number), number),
  );
}

function compactTimelineEvent(value: unknown): unknown {
  const event = asRecord(value);
  const sourceIssue = asRecord(asRecord(event.source).issue);
  return {
    id: event.id,
    event: event.event,
    createdAt: event.created_at,
    actor: login(event.actor),
    commitId: event.commit_id,
    label: asRecord(event.label).name,
    rename: event.rename,
    sourceIssue:
      Object.keys(sourceIssue).length > 0
        ? {
            number: sourceIssue.number,
            title: sourceIssue.title,
            url: sourceIssue.html_url,
            state: sourceIssue.state,
          }
        : undefined,
  };
}

function goodFirstIssueHumanLabelState(
  timeline: readonly unknown[],
): GoodFirstIssueHumanLabelState {
  const events = timeline
    .map((value) => {
      const event = asRecord(value);
      const labelValue = event.label;
      const label =
        typeof labelValue === "string"
          ? labelValue
          : (nonBlankStringOrUndefined(asRecord(labelValue).name) ?? "");
      const actorValue = event.actor;
      const actor = typeof actorValue === "string" ? actorValue : (login(actorValue) ?? "");
      return {
        event: nonBlankStringOrUndefined(event.event) ?? "",
        label: normalizeLabelName(label),
        actor: actor.toLowerCase(),
        createdAt:
          nonBlankStringOrUndefined(event.createdAt) ??
          nonBlankStringOrUndefined(event.created_at) ??
          "",
        id: Number(event.id ?? 0),
      };
    })
    .filter((event) => event.label === GOOD_FIRST_ISSUE_LABEL)
    .filter(
      (event) =>
        !isAutomationReportAuthor(event.actor) && !CLAWSWEEPER_BOT_AUTHORS.has(event.actor),
    )
    .sort(
      (left, right) =>
        timestampValueMs(left.createdAt) - timestampValueMs(right.createdAt) || left.id - right.id,
    );
  const latest = events.at(-1);
  if (latest?.event === "unlabeled") return "removed";
  if (latest?.event === "labeled") return "added";
  return "unknown";
}

function compactPullRequest(value: unknown): unknown {
  const pull = asRecord(value);
  const head = asRecord(pull.head);
  const base = asRecord(pull.base);
  return {
    number: pull.number,
    title: pull.title,
    url: pull.html_url,
    state: pull.state,
    draft: pull.draft,
    merged: pull.merged,
    mergedAt: pull.merged_at,
    mergeCommitSha: pull.merge_commit_sha,
    mergeable: pull.mergeable,
    mergeableState: pull.mergeable_state,
    author: login(pull.user),
    head: {
      ref: head.ref,
      sha: head.sha,
    },
    base: {
      ref: base.ref,
      sha: base.sha,
      defaultBranch: asRecord(base.repo).default_branch,
    },
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    createdAt: pull.created_at,
    updatedAt: pull.updated_at,
    body: truncateText(
      typeof pull.body === "string" ? reviewBodyWithoutPreflight(pull.body) : pull.body,
      12000,
    ),
  };
}

function compactCheckRun(value: unknown, limit: number | undefined): unknown {
  const check = asRecord(value);
  let failureDetails: unknown = null;
  if (limit !== undefined && isFailedCheckRun(check)) {
    const output = asRecord(check.output);
    const annotations = Array.isArray(check.annotations)
      ? check.annotations.map((value) => {
          const annotation = asRecord(value);
          return {
            path: annotation.path,
            line: annotation.start_line,
            level: annotation.annotation_level,
            message: annotation.message,
          };
        })
      : null;
    const outputText = JSON.stringify({
      title: output.title ?? null,
      summary: output.summary ?? null,
      text: output.text ?? null,
    });
    const annotationText = JSON.stringify({ annotations });
    const outputLimit = annotations?.length ? Math.floor(limit / 2) : limit;
    const excerpt =
      outputText.slice(0, outputLimit) +
      annotationText.slice(0, Math.max(0, limit - Math.min(outputText.length, outputLimit)));
    failureDetails = {
      excerpt,
      truncated: excerpt.length !== outputText.length + annotationText.length,
      annotationsComplete: check.annotationsComplete === true || output.annotations_count === 0,
    };
  }
  return {
    name: check.name ?? null,
    status: check.status ?? null,
    conclusion: check.conclusion ?? null,
    app: asRecord(check.app).slug ?? null,
    appId: asRecord(check.app).id ?? null,
    id: check.id ?? null,
    headSha: check.head_sha ?? null,
    checkSuiteId: asRecord(check.check_suite).id ?? null,
    workflowId: check.workflowId ?? null,
    requiredWorkflowEligible: check.requiredWorkflowEligible ?? null,
    latestWorkflowSuite: check.latestWorkflowSuite ?? null,
    latestAttemptInSuite: check.latestAttemptInSuite ?? null,
    startedAt: check.started_at ?? null,
    completedAt: check.completed_at ?? null,
    url: check.html_url ?? check.details_url ?? null,
    isRequired: check.isRequired ?? null,
    failureDetails,
  };
}

function compactCommitStatus(value: unknown): unknown {
  const status = asRecord(value);
  return {
    context: status.context ?? null,
    state: status.state ?? null,
    description: status.description ?? null,
    id: status.id ?? null,
    createdAt: status.created_at ?? null,
    updatedAt: status.updated_at ?? null,
    url: status.target_url ?? null,
    isRequired: status.isRequired ?? null,
    appId: status.sourceAppId ?? null,
    appUrl: status.sourceAppUrl ?? null,
  };
}

function pullChecksContext(
  number: number,
  headSha: string,
  baseRef?: string,
  includeFailureDetails = true,
): unknown {
  try {
    // Keep independent successful feeds when another read is unavailable.
    const readPages = (paths: string[]): unknown[] =>
      ghJsonEach<unknown>(paths.map((path) => ["api", path])).map((read, index) => {
        if (!read.ok) {
          console.error(`[review] check-feed=unavailable #${number}: ${paths[index]}`);
          return null;
        }
        return read.value;
      });
    const checks = readCommitChecks({
      repository: targetRepo(),
      sha: headSha,
      readPages,
      ...(baseRef
        ? {
            requiredForBranch: {
              branch: baseRef,
              pullNumber: number,
              read: (paths: string[]) => ghJsonEach<unknown>(paths.map((path) => ["api", path])),
            },
          }
        : {}),
    });
    const context = {
      complete: checks.complete,
      checkRunsComplete: checks.checkRunsComplete,
      statusesComplete: checks.statusesComplete,
      headSha,
      requiredChecks: checks.requiredChecks ?? [],
      requiredWorkflows: checks.requiredWorkflows,
      requiredWorkflowRuns: checks.requiredWorkflowRuns,
      rulesetChecksComplete: checks.rulesetChecksComplete ?? false,
      classicChecksComplete: checks.classicChecksComplete ?? false,
      combinedStatuses: (checks.combinedStatuses ?? [])
        .map(compactCommitStatus)
        .sort((left, right) => compareCodeUnits(stableJson(left), stableJson(right))),
      requiredStatusesComplete: checks.requiredStatusesComplete ?? false,
      checkRuns: checks.checkRuns.map((check) => compactCheckRun(check, undefined)),
      checkRunsTruncated: !checks.checkRunsComplete,
      statuses: checks.statuses
        .map(compactCommitStatus)
        .sort((left, right) => compareCodeUnits(stableJson(left), stableJson(right))),
      statusesTruncated: !checks.statusesComplete || checks.requiredStatusesComplete === false,
    };
    const currentFailures = requiredCheckFailures(context, headSha);
    let diagnosticRuns = checks.checkRuns;
    if (includeFailureDetails && checks.checkRuns.some(isFailedCheckRun)) {
      const latest = readCommitChecks({
        repository: targetRepo(),
        sha: headSha,
        readPages,
        includeStatuses: false,
      });
      if (latest.checkRunsComplete) {
        const ids = new Set([
          ...latest.checkRuns.map((run) => `check-run:${String(run.id)}`),
          ...currentFailures.map((failure) => failure.id),
        ]);
        diagnosticRuns = checks.checkRuns.filter((run) => ids.has(`check-run:${String(run.id)}`));
      }
      if (currentFailures.length > 0) {
        const failed = diagnosticRuns.filter(
          (run) =>
            isFailedCheckRun(run) &&
            Number.isSafeInteger(run.id) &&
            Number(asRecord(run.output).annotations_count) > 0,
        );
        const reads = ghJsonEach<unknown>(
          failed.map((run) => [
            "api",
            `repos/${targetRepo()}/check-runs/${Number(run.id)}/annotations?per_page=${COMMIT_CHECKS_PAGE_SIZE}`,
          ]),
        );
        failed.forEach((run, index) => {
          const read = reads[index];
          const annotations = read?.ok && Array.isArray(read.value) ? read.value : null;
          run.annotations = annotations;
          run.annotationsComplete =
            annotations !== null && annotations.length === asRecord(run.output).annotations_count;
        });
      }
    }
    // Order by code unit, not locale collation: these feed pullChecksDigest, and
    // localeCompare returns 0 for distinct strings, which would leave GitHub's
    // arbitrary response order in the digest.
    const perFailure = Math.floor(
      12000 / Math.max(1, diagnosticRuns.filter(isFailedCheckRun).length),
    );
    context.checkRuns = checks.checkRuns
      .map((check) =>
        compactCheckRun(
          check,
          includeFailureDetails && diagnosticRuns.includes(check) ? perFailure : undefined,
        ),
      )
      .sort((left, right) => compareCodeUnits(stableJson(left), stableJson(right)));
    return context;
  } catch (error) {
    console.error(
      `[review] ${new Date().toISOString()} check-state=unavailable #${number}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {
      complete: false,
      checkRuns: [],
      checkRunsTruncated: true,
      statuses: [],
      statusesTruncated: true,
    };
  }
}

function completePullChecksContext(value: unknown): boolean {
  const checks = asRecord(value);
  return (
    checks.complete === true &&
    checks.checkRunsTruncated !== true &&
    checks.statusesTruncated !== true &&
    Array.isArray(checks.checkRuns) &&
    Array.isArray(checks.statuses)
  );
}

function closingPullRequestReferenceTarget(
  reference: unknown,
  fallbackRepo = targetRepo(),
): ClosingPullRequestReference | null {
  const record = asRecord(reference);
  const number = record.number;
  if (typeof number !== "number" || !Number.isInteger(number)) return null;

  const repository = asRecord(record.repository);
  const owner = asRecord(repository.owner).login;
  const name = repository.name;
  const repo =
    typeof owner === "string" && typeof name === "string" ? `${owner}/${name}` : fallbackRepo;
  return { repo, number };
}

function closingPullRequestReferencesForIssue(number: number): ClosingPullRequestReference[] {
  const issue = ghJson<unknown>([
    "issue",
    "view",
    String(number),
    "--repo",
    targetRepo(),
    "--json",
    "closedByPullRequestsReferences",
  ]);
  const references = asRecord(issue).closedByPullRequestsReferences;
  if (!Array.isArray(references)) return [];
  return references
    .map((reference) => closingPullRequestReferenceTarget(reference))
    .filter((reference): reference is ClosingPullRequestReference => reference !== null);
}

function closingPullRequestsForIssue(number: number): unknown[] {
  const pullRequests: unknown[] = [];
  for (const reference of closingPullRequestReferencesForIssue(number)) {
    try {
      const pull = asRecord(
        ghJson<unknown>([
          "api",
          `repos/${reference.repo}/pulls/${reference.number}`,
          "--jq",
          "{number,title,state,html_url,body,user:{login:.user.login},merged:.merged,merged_at:.merged_at,merge_commit_sha:.merge_commit_sha,head:{ref:.head.ref,sha:.head.sha},base:{ref:.base.ref,sha:.base.sha}}",
        ]),
      );
      pullRequests.push({ ...pull, repo: reference.repo });
    } catch (error) {
      if (!isGitHubNotFoundError(error)) throw error;
      console.error(
        `Skipping missing closing PR ${reference.repo}#${reference.number} for #${number}`,
      );
    }
  }
  return pullRequests;
}

function openClosingPullRequestApplyReason(
  pullRequests: readonly unknown[],
  canPairClose?: (number: number, repo?: string) => boolean,
): string | null {
  const openPulls = pullRequests
    .map(asRecord)
    .filter((pull) => typeof pull.state === "string" && pull.state.toLowerCase() === "open")
    .map((pull) => ({
      number: typeof pull.number === "number" ? pull.number : null,
      repo: typeof pull.repo === "string" ? pull.repo : undefined,
      title: typeof pull.title === "string" ? pull.title : "",
    }))
    .filter(
      (pull): pull is { number: number; repo: string | undefined; title: string } =>
        pull.number !== null,
    )
    .filter((pull) => !canPairClose?.(pull.number, pull.repo));
  const first = openPulls[0];
  if (!first) return null;
  const suffix = openPulls.length > 1 ? ` and ${openPulls.length - 1} other open PR(s)` : "";
  return `open PR #${first.number}${first.title ? ` (${first.title})` : ""} is a closing reference${suffix}`;
}

function authorPrBudgetMaxClosesPerRun(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveIntegerEnv(
    env.CLAWSWEEPER_AUTHOR_PR_BUDGET_MAX_CLOSES_PER_RUN,
    DEFAULT_AUTHOR_PR_BUDGET_MAX_CLOSES_PER_RUN,
  );
}

function bulkFilerThreshold(env: Record<string, string | undefined> = process.env): number {
  return positiveIntegerEnv(env.CLAWSWEEPER_BULK_FILER_THRESHOLD, DEFAULT_BULK_FILER_THRESHOLD);
}

function bulkFilerWindowDays(env: Record<string, string | undefined> = process.env): number {
  return positiveIntegerEnv(env.CLAWSWEEPER_BULK_FILER_WINDOW_DAYS, DEFAULT_BULK_FILER_WINDOW_DAYS);
}

function detectBulkFiler(options: BulkFilerDetectionOptions): BulkFilerDetectionResult {
  if (options.item.kind !== "issue" || !options.item.author.trim()) {
    return { context: null, labelPending: false, labelApplied: false };
  }
  if (isBulkFilerExemptAuthorAssociation(options.item.authorAssociation)) {
    return { context: null, labelPending: false, labelApplied: false };
  }
  const windowDays = bulkFilerWindowDays(options.env);
  const windowStartMs = options.now - windowDays * DAY_MS;
  const itemCreatedAtMs = Date.parse(options.item.createdAt);
  if (!Number.isFinite(itemCreatedAtMs) || itemCreatedAtMs <= windowStartMs) {
    return { context: null, labelPending: false, labelApplied: false };
  }
  const threshold = bulkFilerThreshold(options.env);
  // Count the window that ends when this issue was filed, so a later burst cannot
  // retroactively label an issue that was filed below the threshold.
  const windowStart = new Date(itemCreatedAtMs - windowDays * DAY_MS).toISOString();
  const windowEnd = new Date(itemCreatedAtMs).toISOString();
  const cacheKey = `${options.item.author.trim().toLowerCase()}\n${windowEnd}`;
  let issueCount = options.cache.get(cacheKey);
  if (!options.cache.has(cacheKey)) {
    try {
      const searchedCount = options.searchCount({
        author: options.item.author,
        windowStart,
        windowEnd,
      });
      if (!Number.isInteger(searchedCount) || searchedCount < 0) {
        throw new Error("GitHub bulk-filer search omitted a valid total_count");
      }
      issueCount = searchedCount;
    } catch (error) {
      issueCount = null;
      options.onSearchError?.(error);
    }
    options.cache.set(cacheKey, issueCount ?? null);
  }
  if (issueCount === undefined || issueCount === null) {
    return { context: null, labelPending: false, labelApplied: false };
  }
  if (issueCount < threshold) {
    return { context: null, labelPending: false, labelApplied: false, belowThreshold: true };
  }
  const alreadyLabeled = options.item.labels.some(
    (label) => label.toLowerCase() === BULK_FILED_LABEL,
  );
  return {
    context: {
      detected: true,
      issueCount,
      threshold,
      windowDays,
      windowStart,
      label: BULK_FILED_LABEL,
    },
    labelPending: !alreadyLabeled,
    labelApplied: false,
  };
}

function updateBulkFilerDetectedFrontMatter(
  markdown: string,
  detection: BulkFilerDetectionResult,
): string {
  return replaceFrontMatterValue(
    replaceFrontMatterValue(
      markdown,
      "bulk_filer_detected",
      String(detection.context?.detected === true),
    ),
    "bulk_filer_below_threshold",
    String(detection.belowThreshold === true),
  );
}

function bulkFilerPolicyInvalidatesCachedReview(
  markdown: string | null,
  exemptionApplied: boolean,
  belowThreshold = false,
): boolean {
  if (markdown === null) return false;
  if (!exemptionApplied) {
    // A report decided under bulk suppression is stale once the issue's own
    // filing window is confirmed below the threshold.
    return (
      belowThreshold &&
      /^true$/i.test(frontMatterValue(markdown, "last_full_review_bulk_filer_detected") ?? "")
    );
  }
  // Legacy reports predate this field. Refresh them once rather than preserving
  // a possibly bulk-filer-suppressed cached verdict under the new exemption.
  return !/^false$/i.test(frontMatterValue(markdown, "last_full_review_bulk_filer_detected") ?? "");
}

function bulkFilerIssueSearchQuery(author: string, windowStart: string, windowEnd: string): string {
  // GitHub search ranges include both ends; start 1 ms later to keep the window start exclusive.
  const rangeStart = new Date(Date.parse(windowStart) + 1).toISOString();
  return [
    `repo:${targetRepo()}`,
    "type:issue",
    `author:${quoteGitHubSearchTerm(author)}`,
    `created:${rangeStart}..${windowEnd}`,
    // Completed reports are excluded everywhere. Rating exclusions require the
    // repository profile opt-in; ClawHub and generic targets remain completed-only.
    "-reason:completed",
    ...(targetProfile().bulkFilerExcludeHighRatedIssues === true
      ? BULK_FILER_UNCOUNTED_ISSUE_RATING_LABELS.map(
          (label) => "-label:" + quoteGitHubSearchTerm(label),
        )
      : []),
  ].join(" ");
}

function authorIssueCountInBulkFilerWindow(
  author: string,
  windowStart: string,
  windowEnd: string,
): number {
  const query = bulkFilerIssueSearchQuery(author, windowStart, windowEnd);
  const result = ghJsonOnce<{ total_count?: number; incomplete_results?: boolean }>(
    ["api", "search/issues", "--method", "GET", "-f", `q=${query}`, "-f", "per_page=1"],
    BULK_FILER_SEARCH_TIMEOUT_MS,
  );
  if (result.incomplete_results === true) {
    throw new Error("GitHub bulk-filer search returned incomplete results");
  }
  if (!Number.isInteger(result.total_count) || Number(result.total_count) < 0) {
    throw new Error("GitHub bulk-filer search omitted a valid total_count");
  }
  return Number(result.total_count);
}

function bulkFilerRepositoryPermission(
  author: string,
  cache: BulkFilerRepositoryPermissionCache,
): string | null {
  const normalizedAuthor = author.trim().toLowerCase();
  if (!normalizedAuthor) return null;
  if (cache.has(normalizedAuthor)) return cache.get(normalizedAuthor) ?? null;
  let permission: string | null = null;
  try {
    const result = ghJson<{
      permission?: unknown;
      role_name?: unknown;
      user?: { role_name?: unknown };
    }>([
      "api",
      `repos/${targetRepo()}/collaborators/${encodeURIComponent(normalizedAuthor)}/permission`,
    ]);
    const roleName = result.role_name ?? result.user?.role_name;
    permission =
      typeof roleName === "string"
        ? roleName.toLowerCase()
        : typeof result.permission === "string"
          ? result.permission.toLowerCase()
          : null;
  } catch {
    // A read-token lookup failure must not broaden the exemption.
    permission = null;
  }
  cache.set(normalizedAuthor, permission);
  return permission;
}

function normalizeAuthorLogin(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function relatedCounterpartInfo(value: unknown): {
  number: number | null;
  kind: ItemKind | null;
  author: string | null;
  state: string;
  title: string;
} {
  const record = asRecord(value);
  const localReport = asRecord(record.localReport);
  if (Object.keys(localReport).length > 0) {
    const kind =
      localReport.kind === "issue" || localReport.kind === "pull_request" ? localReport.kind : null;
    return {
      number: typeof localReport.number === "number" ? localReport.number : null,
      kind,
      author: normalizeAuthorLogin(localReport.author),
      state: localReport.location === "items" ? "open" : "closed",
      title: typeof localReport.title === "string" ? localReport.title : "",
    };
  }

  const issue = asRecord(record.issue);
  const pullRequest = asRecord(record.pullRequest);
  const isPullRequest = Object.keys(pullRequest).length > 0;
  const state = isPullRequest ? pullRequest.state : issue.state;
  return {
    number: typeof issue.number === "number" ? issue.number : null,
    kind: isPullRequest ? "pull_request" : "issue",
    author: normalizeAuthorLogin(isPullRequest ? pullRequest.author : issue.author),
    state: typeof state === "string" ? state.toLowerCase() : "",
    title: typeof issue.title === "string" ? issue.title : "",
  };
}

function itemKindLabel(kind: ItemKind): string {
  return kind === "pull_request" ? "PR" : "issue";
}

function pairCloseKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

function sameAuthorCounterpartApplyReason(
  item: Pick<Item, "number" | "kind" | "author">,
  relatedItems: readonly unknown[],
  canPairClose?: (number: number, kind: ItemKind) => boolean,
  refreshCounterpart?: (number: number) => {
    item: Pick<Item, "number" | "kind" | "author" | "title">;
    state: string;
  },
): string | null {
  const itemAuthor = normalizeAuthorLogin(item.author);
  if (!itemAuthor) return null;
  const checked = new Set<number>();
  for (const relatedItem of relatedItems) {
    const related = relatedCounterpartInfo(relatedItem);
    if (related.number === null || related.number === item.number) continue;
    if (!related.kind || related.kind === item.kind) continue;
    if (related.author !== itemAuthor) continue;
    if (refreshCounterpart) {
      if (checked.has(related.number)) continue;
      checked.add(related.number);
      try {
        const refreshed = refreshCounterpart(related.number);
        if (
          refreshed.item.number !== related.number ||
          refreshed.item.kind !== related.kind ||
          normalizeAuthorLogin(refreshed.item.author) !== itemAuthor
        ) {
          return `same-author pair #${related.number} could not be revalidated: counterpart identity changed`;
        }
        related.state = refreshed.state;
        related.title = refreshed.item.title;
      } catch (error) {
        return `same-author pair #${related.number} could not be revalidated: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (related.state !== "open" && related.state !== "closed") {
        return `same-author pair #${related.number} could not be revalidated: state is ${related.state || "unknown"}`;
      }
    }
    if (related.state !== "open") continue;
    if (canPairClose?.(related.number, related.kind)) continue;
    return `open ${itemKindLabel(related.kind)} #${related.number}${related.title ? ` (${related.title})` : ""} by the same author is paired with this ${itemKindLabel(item.kind)}`;
  }
  return null;
}

function compactPullFile(value: unknown): unknown {
  const file = asRecord(value);
  return {
    filename: file.filename,
    previous_filename: file.previous_filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    patch: truncateText(file.patch, 2000),
  };
}

function hydratePullRequestReviewSource(options: {
  itemNumber: number;
  pullRequest: unknown;
  targetDir: string;
}): void {
  const pull = asRecord(options.pullRequest);
  const base = asRecord(pull.base);
  const head = asRecord(pull.head);
  const baseSha = nonBlankStringOrUndefined(base.sha) ?? "";
  const headSha = nonBlankStringOrUndefined(head.sha) ?? "";
  const baseRef = nonBlankStringOrUndefined(base.ref) ?? "";
  try {
    if (
      ![baseSha, headSha].every((sha) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) ||
      !isSafeGitBranchName(baseRef)
    ) {
      throw new AgentInputScanError("incomplete_source");
    }
    if (
      !ensureReviewTreeCommit({
        targetDir: options.targetDir,
        sha: baseSha,
        sourceRef: `refs/heads/${baseRef}`,
        destinationRef: `refs/clawsweeper/review-cache/base-${options.itemNumber}`,
        phase: "base",
      }) ||
      !ensurePullRequestReviewHead({
        targetDir: options.targetDir,
        itemNumber: options.itemNumber,
        headSha,
      })
    ) {
      throw new ReviewSourcePreparationError(
        "review_commits_unavailable",
        "Could not prepare the pinned review commits.",
      );
    }
    const testMergeSha =
      pull.merged === false && pull.state === "open"
        ? nonBlankStringOrUndefined(pull.merge_commit_sha)
        : undefined;
    const mergeBaseSha = hydratePullRequestReviewHistory({
      targetDir: options.targetDir,
      baseSha,
      headSha,
      itemNumber: options.itemNumber,
      ...(testMergeSha ? { testMergeSha } : {}),
    });
    if (!mergeBaseSha) {
      throw new ReviewSourcePreparationError(
        "review_history_unavailable",
        "Could not establish complete review ancestry.",
      );
    }
    const hydrateBlobs = (revision: string) =>
      hydratePullRequestReviewBlobs({
        targetDir: options.targetDir,
        baseSha: revision,
        headSha,
        resolveBlobSizes: (objectIds, deadlineAt) => {
          try {
            return githubReviewBlobSizes({
              repository: targetRepo(),
              objectIds,
              request: (query) => ghJson(reviewBlobMetadataArgs(query), { deadlineAt }),
            });
          } catch (error) {
            if (error instanceof GitHubOperationDeadlineError) {
              throw new AgentInputScanError("deadline");
            }
            throw error;
          }
        },
      });
    hydrateBlobs(mergeBaseSha);
    if (baseSha !== mergeBaseSha) {
      try {
        hydrateBlobs(baseSha);
      } catch (error) {
        // Optional evidence cannot make an unsettled Git workspace reusable.
        if (validationRecoveryRequired(error)) throw error;
        if (
          !(error instanceof AgentInputScanError) &&
          !(error instanceof ReviewSourcePreparationError)
        ) {
          throw error;
        }
        // Admission scans the introduced delta. Optional endpoint evidence reads
        // names only; unavailable base-only blobs must not block a clean PR.
        console.warn("Optional pinned-base comparison blobs could not be prepared.");
      }
    }
  } catch (error) {
    if (error instanceof ReviewSourcePreparationError || error instanceof AgentInputScanError) {
      // Hydration can fail before context reaches the caller. Keep its observed
      // PR head without replacing the failure class or scanner refusal code.
      error.reviewedHeadSha = headSha;
    }
    throw error;
  }
}

function compactPullFilePaths(value: unknown): string[] {
  const file = asRecord(value);
  return [file.filename, file.previous_filename].filter(
    (path): path is string => typeof path === "string" && path.length > 0,
  );
}

function compactPullCommit(value: unknown): unknown {
  const commit = asRecord(value);
  const commitInfo = asRecord(commit.commit);
  return {
    sha: commit.sha,
    author: login(commit.author),
    message: truncateText(commitInfo.message, 1000),
  };
}

export { authorPrBudget, ensurePullRequestReviewHead, removePullRequestReviewTree };

export function materializePullRequestReviewTree(
  options: Parameters<typeof materializeReviewTree>[0],
) {
  return materializeReviewTree({
    ...options,
    resolveBlobSizes: (objectIds, timeoutMs) =>
      githubReviewBlobSizes({
        repository: targetRepo(),
        objectIds,
        request: (query) => ghJsonOnce(reviewBlobMetadataArgs(query), timeoutMs),
      }),
  });
}

export {
  authorIssueCountInBulkFilerWindow,
  authorPrBudgetMaxClosesPerRun,
  bulkFilerIssueSearchQuery,
  bulkFilerPolicyInvalidatesCachedReview,
  bulkFilerRepositoryPermission,
  bulkFilerThreshold,
  bulkFilerWindowDays,
  closingPullRequestReferenceTarget,
  closingPullRequestsForIssue,
  compactComment,
  compactIssue,
  compactMappedSlice,
  compactMappedWindow,
  compactPullCommit,
  compactPullFile,
  compactPullFilePaths,
  compactPullRequest,
  compactTimelineEvent,
  completePullChecksContext,
  detectBulkFiler,
  extractLatestClawSweeperReview,
  extractClawSweeperReviewCommentBody,
  extractLatestClawSweeperReviewFromHydration,
  filterReviewContextComments,
  goodFirstIssueHumanLabelState,
  isClawSweeperComment,
  liveClawSweeperReviewDigest,
  openClosingPullRequestApplyReason,
  pairCloseKey,
  previousClawSweeperReviewDigestFromReport,
  pullChecksContext,
  sameAuthorCounterpartApplyReason,
  hydratePullRequestReviewSource,
  updateBulkFilerDetectedFrontMatter,
};
