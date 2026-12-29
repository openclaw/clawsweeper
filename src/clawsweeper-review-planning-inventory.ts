import { DAY_MS, FRESH_DAYS } from "./clawsweeper-policy.js";
import type {
  DueCandidate,
  ExistingReviewIndex,
  GitHubIssueListItem,
  Item,
  OpenItemCounts,
  RepoOpenCountsQuery,
} from "./clawsweeper-types.js";
import {
  dueOnlyForActivitySinceReview,
  hasReviewPolicyMismatch,
  nextReviewDueAtMs,
  reviewPriority,
  reviewedAtMs,
  schedulerBucket,
  shouldReviewItem,
} from "./scheduler-policy.js";
import type { ReviewPlanningDependencies } from "./clawsweeper-review-planning-dependencies.js";
import {
  generationReadKey,
  type LiveReadGeneration,
  type LiveReadOptions,
} from "./live-read-generation.js";
import {
  githubReadModelItemObject,
  githubReadModelRequestSync,
  usableGithubReadModelResponse,
} from "./github-webhook-read-model-client.js";
import { indexedExistingReview } from "./clawsweeper-record-metadata.js";
import { assertGitHubItemIdentity, GitHubItemMovedError } from "./github-item-identity.js";
import { trustedOwnedActivityOnly } from "./scheduled-review-noop.js";

export function isFresh(
  review: { reviewedAt: string | undefined; reviewStatus: string | undefined } | null,
): boolean {
  if (review?.reviewStatus !== "complete") return false;
  if (!review?.reviewedAt) return false;
  const reviewedAt = Date.parse(review.reviewedAt);
  if (!Number.isFinite(reviewedAt)) return false;
  return Date.now() - reviewedAt < FRESH_DAYS * DAY_MS;
}
export function createReviewPlanningInventory(dependencies: ReviewPlanningDependencies) {
  const { targetRepo, ghJson, ghJsonLinesPage, normalizeAuthorAssociation } = dependencies;
  const readModelRequest = dependencies.githubReadModelRequestSync ?? githubReadModelRequestSync;

  function isCurrentForCadence(options: {
    reviewedAt: string | undefined;
    reviewStatus: string | undefined;
    cadenceMs: number;
    now: number;
  }): boolean {
    if (options.reviewStatus !== "complete") return false;
    if (!options.reviewedAt) return false;
    const reviewedAt = Date.parse(options.reviewedAt);
    if (!Number.isFinite(reviewedAt)) return false;
    return options.now - reviewedAt < options.cadenceMs;
  }
  function dueCandidate(
    item: Item,
    itemsDir: string,
    now = Date.now(),
    reviewPolicy?: string,
    reviewIndex?: ExistingReviewIndex,
    coverageTrackedItemIds?: ReadonlySet<number>,
  ): DueCandidate | null {
    // Only the durable queue knows whether an answer was actually completed.
    // Keep nominations from stale reports so scheduled recovery remains reachable.
    const review = indexedExistingReview(item, itemsDir, reviewIndex);
    const coverageTracked = coverageTrackedItemIds
      ? coverageTrackedItemIds.has(item.number)
      : review !== null;
    if (coverageTracked && !shouldReviewItem(item, review, now, reviewPolicy)) return null;
    if (
      coverageTracked &&
      item.kind === "issue" &&
      dueOnlyForActivitySinceReview(item, review, now, reviewPolicy) &&
      issueActivityIsOwnedReviewWrite(item)
    ) {
      return null;
    }
    return {
      item:
        item.kind === "issue" && review?.reviewedAt && hasReviewPolicyMismatch(review, reviewPolicy)
          ? { ...item, policyRefreshFrom: review.reviewedAt }
          : item,
      review,
      coverageTracked,
      priority: reviewPriority(item, review, now, reviewPolicy),
      reviewedAt: reviewedAtMs(review) ?? 0,
      nextDueAt: coverageTracked ? nextReviewDueAtMs(item, review, now, reviewPolicy) : 0,
      bucket: schedulerBucket(item, review, now),
    };
  }
  // ClawSweeper's own review writes (comment edits, label sync) move
  // updated_at after the review. Do not offer another review for that alone;
  // the same durable-source check already makes such runs scheduled no-ops.
  function issueActivityIsOwnedReviewWrite(item: Item): boolean {
    try {
      const issue = ghJson<unknown>(["api", `repos/${targetRepo()}/issues/${item.number}`]);
      const pages = ghJson<unknown[]>([
        "api",
        `repos/${targetRepo()}/issues/${item.number}/comments?per_page=100`,
        "--paginate",
        "--slurp",
      ]);
      const live = issue && typeof issue === "object" ? (issue as { updated_at?: unknown }) : {};
      return (
        live.updated_at === item.updatedAt &&
        trustedOwnedActivityOnly({ issue, comments: Array.isArray(pages) ? pages.flat() : [] })
      );
    } catch {
      return false;
    }
  }
  function reviewBackfillCandidate(
    item: Item,
    itemsDir: string,
    now = Date.now(),
    reviewPolicy?: string,
    minReviewAgeMs = 0,
    reviewIndex?: ExistingReviewIndex,
  ): DueCandidate | null {
    const review = indexedExistingReview(item, itemsDir, reviewIndex);
    if (!review || hasReviewPolicyMismatch(review, reviewPolicy)) return null;
    const reviewedAt = reviewedAtMs(review);
    if (reviewedAt === null) return null;
    if (now - reviewedAt < minReviewAgeMs) return null;
    if (shouldReviewItem(item, review, now, reviewPolicy)) return null;
    return {
      item,
      review,
      priority: reviewPriority(item, review, now, reviewPolicy),
      reviewedAt,
      nextDueAt: nextReviewDueAtMs(item, review, now, reviewPolicy),
      bucket: schedulerBucket(item, review, now),
    };
  }
  /**
   * Open items one page at a time, following GitHub's cursor link. Numbered
   * pages stop at 10,000 rows (HTTP 422 at page 100), which a large repository
   * passes; the generator stops at the last page or when the caller breaks.
   */
  function* openItemPages(
    sort: "created" | "updated" = "created",
    direction: "asc" | "desc" = "asc",
  ): Generator<{ items: Item[]; last: boolean }> {
    let path: string | null =
      `repos/${targetRepo()}/issues?state=open&sort=${sort}&direction=${direction}&per_page=100`;
    while (path) {
      const page: { items: GitHubIssueListItem[]; nextPath: string | null } = ghJsonLinesPage(
        path,
        ".[] | {number,title,html_url,created_at,updated_at,author_association,user:{login:.user.login},labels:[.labels[].name],pull_request:(.pull_request // null),assignees,locked}",
      );
      const last = page.nextPath === null || page.items.length < 100;
      yield { items: openItemsFromPage(page.items), last };
      if (last) return;
      path = page.nextPath;
    }
  }
  function openItemsFromPage(items: GitHubIssueListItem[]): Item[] {
    return items
      .map((item) => ({
        repo: targetRepo(),
        number: item.number,
        kind: item.pull_request ? ("pull_request" as const) : ("issue" as const),
        title: item.title,
        url: item.html_url,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        author: item.user?.login ?? "unknown",
        authorAssociation: normalizeAuthorAssociation(item.author_association),
        labels: item.labels ?? [],
        assignees: (item.assignees ?? []).map((assignee) => assignee.login ?? "unknown"),
        locked: item.locked === true,
      }))
      .sort((a, b) => a.number - b.number);
  }
  function fetchOpenItems(maxPages: number): {
    items: Item[];
    pagesScanned: number;
    complete: boolean;
  } {
    const items: Item[] = [];
    let pagesScanned = 0;
    if (maxPages < 1) return { items, pagesScanned, complete: false };
    for (const page of openItemPages()) {
      pagesScanned += 1;
      items.push(...page.items);
      if (page.last) return { items, pagesScanned, complete: true };
      if (pagesScanned >= maxPages) break;
    }
    return { items, pagesScanned, complete: false };
  }
  function fetchHotIntakeItems(maxPages: number): { items: Item[]; pagesScanned: number } {
    const byNumber = new Map<number, Item>();
    let pagesScanned = 0;
    for (const sort of ["created", "updated"] as const) {
      if (maxPages < 1) break;
      let page = 0;
      for (const { items } of openItemPages(sort, "desc")) {
        page += 1;
        pagesScanned = Math.max(pagesScanned, page);
        for (const item of items) byNumber.set(item.number, item);
        if (page >= maxPages) break;
      }
    }
    return {
      items: [...byNumber.values()].sort(
        (left, right) =>
          Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.number - left.number,
      ),
      pagesScanned,
    };
  }
  function fetchOpenItemNumbers(maxPages: number): { numbers: Set<number>; pagesScanned: number } {
    const result = fetchOpenItems(maxPages);
    if (!result.complete) {
      throw new Error(
        `Open item scan reached max_pages=${maxPages} before the final page; refusing to reconcile folders from a partial scan.`,
      );
    }
    return {
      numbers: new Set(result.items.map((item) => item.number)),
      pagesScanned: result.pagesScanned,
    };
  }
  function fetchItem(
    number: number,
    options: LiveReadOptions & { liveReadGeneration?: LiveReadGeneration } = {},
  ): { item: Item; state: string } {
    const args = ["api", `repos/${targetRepo()}/issues/${number}`];
    const readIssue = () => {
      const issue = ghJson<
        GitHubIssueListItem & {
          active_lock_reason?: string | null;
          locked?: boolean;
          state?: string;
        }
      >(args);
      assertGitHubItemIdentity(issue, targetRepo(), number);
      return issue;
    };
    const issue = (() => {
      if (options.liveReadGeneration) {
        return options.liveReadGeneration.read(generationReadKey("json", args), readIssue, options);
      }
      if (!options.bypassGenerationCache) {
        const snapshot = readModelRequest("item", {
          repository: targetRepo(),
          number,
        });
        if (
          usableGithubReadModelResponse(snapshot, "review_planning_item", "issues_or_pull_requests")
        ) {
          const value = snapshot.item;
          if (value && typeof value === "object" && !Array.isArray(value)) {
            const cached = value as GitHubIssueListItem & {
              active_lock_reason?: string | null;
              locked?: boolean;
              state?: string;
            };
            try {
              assertGitHubItemIdentity(cached, targetRepo(), number);
              return cached;
            } catch (error) {
              if (!(error instanceof GitHubItemMovedError)) throw error;
              // Older redirected reads could cache a destination under the old
              // repository. Re-read this key before it can affect another item.
            }
          }
        }
      }
      const live = readIssue();
      if (!options.bypassGenerationCache) {
        const object = githubReadModelItemObject(
          targetRepo(),
          live as unknown as Record<string, unknown>,
        );
        if (object) {
          readModelRequest("repair", {
            repository: targetRepo(),
            repair_kind: "items",
            objects: [object],
          });
        }
      }
      return live;
    })();
    assertGitHubItemIdentity(issue, targetRepo(), number);
    const labels = (issue.labels ?? []).flatMap((label: unknown) => {
      if (typeof label === "string") return [label];
      if (!label || typeof label !== "object" || Array.isArray(label)) return [];
      const name = (label as { name?: unknown }).name;
      return typeof name === "string" ? [name] : [];
    });
    return {
      item: {
        repo: targetRepo(),
        number: issue.number,
        kind: issue.pull_request ? "pull_request" : "issue",
        title: issue.title,
        url: issue.html_url,
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
        closedAt: issue.closed_at,
        author: issue.user?.login ?? "unknown",
        authorAssociation: normalizeAuthorAssociation(issue.author_association),
        labels,
        assignees: (issue.assignees ?? []).map((assignee) => assignee.login ?? "unknown"),
        locked: issue.locked === true,
        activeLockReason: issue.active_lock_reason ?? null,
      },
      state: issue.state ?? "unknown",
    };
  }
  function fetchOpenItemCounts(): OpenItemCounts {
    const [owner, name] = targetRepo().split("/");
    if (!owner || !name) throw new Error(`Invalid target repo: ${targetRepo()}`);
    const result = ghJson<RepoOpenCountsQuery>([
      "api",
      "graphql",
      "-f",
      `query=query { repository(owner: "${owner}", name: "${name}") { issues(states: OPEN) { totalCount } pullRequests(states: OPEN) { totalCount } } }`,
    ]);
    const repository = result.data?.repository;
    const issues = repository?.issues?.totalCount ?? 0;
    const pullRequests = repository?.pullRequests?.totalCount ?? 0;
    return {
      issues,
      pullRequests,
      total: issues + pullRequests,
    };
  }

  return {
    isFresh,
    isCurrentForCadence,
    dueCandidate,
    issueActivityIsOwnedReviewWrite,
    reviewBackfillCandidate,
    openItemPages,
    fetchOpenItems,
    fetchHotIntakeItems,
    fetchOpenItemNumbers,
    fetchItem,
    fetchOpenItemCounts,
  };
}
