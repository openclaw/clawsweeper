import { reviewBodyWithoutPreflight } from "./review-preflight-body.js";
import { sha256 } from "./content-hash.js";
import { stableJson } from "./stable-json.js";
import { primaryBodySourceSha256 } from "./clawsweeper-primary-body.js";
import { reviewPullChecksDigestParts } from "./review-checks-digest.js";
import { reviewStructuralItemStateDigest } from "./review-structural-cache.js";
import {
  isIgnorableReviewSourceRevisionLabel,
  reviewSourceRevisionLabels,
} from "./repair/exact-review-guard-labels.js";
import type { GitInfo, Item, ItemContext } from "./clawsweeper-types.js";
import { asRecord, login, nonBlankStringOrUndefined } from "./value-coerce.js";
import { CLAWSWEEPER_BOT_AUTHORS, isClawSweeperComment } from "./clawsweeper-review-comments.js";
import { normalizeAuthorAssociation, normalizeLabelName } from "./clawsweeper-item-policy.js";
import { githubCount } from "./clawsweeper-github-context.js";
import { pullHeadShaFromContext } from "./clawsweeper-review-comment-identity.js";

export function reviewCommentBodyDigest(body: string): string {
  return sha256(body.trim());
}

export function itemSnapshotHash(item: Item, context: ItemContext): string {
  const snapshotItem = {
    repo: item.repo,
    number: item.number,
    kind: item.kind,
    title: item.title,
    url: item.url,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    author: item.author,
    labels: item.labels,
  };
  return sha256(stableJson({ item: snapshotItem, context }));
}

export function itemSourceRevisionSha256(
  issue: unknown,
  comments: unknown[] = [],
  kind?: Item["kind"],
): string {
  const source = asRecord(issue);
  const snapshot = {
    title: sourceRevisionScalar(source.title),
    body:
      kind === "pull_request" || (kind === undefined && source.pull_request)
        ? reviewBodyWithoutPreflight(sourceRevisionScalar(source.body))
        : sourceRevisionScalar(source.body),
    labels: revisionLabels(source.labels),
    comments: comments
      .map(asRecord)
      .filter((comment) => !isClawSweeperComment(comment))
      .map((comment) => ({
        id: sourceRevisionScalar(comment.id),
        author: sourceRevisionScalar(login(comment.user) ?? comment.author),
        body: sourceRevisionScalar(comment.body),
        updated_at: sourceRevisionScalar(
          comment.updated_at ?? comment.updatedAt ?? comment.created_at,
        ),
      }))
      .sort((left, right) =>
        `${left.id}:${left.updated_at}`.localeCompare(`${right.id}:${right.updated_at}`),
      ),
  };
  return sha256(JSON.stringify(snapshot));
}

export function hydratedReviewStructuralItemStateDigest(
  issue: unknown,
  comments: readonly unknown[],
  kind?: Item["kind"],
): string | undefined {
  const source = asRecord(issue);
  const title = sourceRevisionScalar(source.title);
  const body =
    kind === "pull_request" || (kind === undefined && source.pull_request)
      ? reviewBodyWithoutPreflight(sourceRevisionScalar(source.body))
      : sourceRevisionScalar(source.body);
  const author = login(source.user);
  const authorAssociation = normalizeAuthorAssociation(
    nonBlankStringOrUndefined(source.author_association),
  );
  const state = nonBlankStringOrUndefined(source.state);
  if (!author || !authorAssociation || !state || typeof source.locked !== "boolean") {
    return undefined;
  }
  return (
    reviewStructuralItemStateDigest({
      titleDigest: sha256(title),
      bodyDigest: sha256(body),
      state,
      locked: source.locked,
      author,
      authorAssociation,
      labels: revisionLabels(source.labels),
      comments: comments
        .map(asRecord)
        .filter((comment) => !isClawSweeperComment(comment))
        .map((comment) => ({
          updatedAt: sourceRevisionScalar(
            comment.updated_at ?? comment.updatedAt ?? comment.created_at,
          ),
          author: login(comment.user) ?? nonBlankStringOrUndefined(comment.author) ?? null,
          authorAssociation:
            normalizeAuthorAssociation(
              nonBlankStringOrUndefined(comment.author_association ?? comment.authorAssociation),
            ) ?? null,
          bodyDigest: sha256(sourceRevisionScalar(comment.body)),
        })),
    }) ?? undefined
  );
}

function sourceRevisionScalar(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function revisionLabels(labels: unknown): string[] {
  return reviewSourceRevisionLabels(labels);
}

export function isIgnorableSourceRevisionLabel(label: string) {
  return isIgnorableReviewSourceRevisionLabel(normalizeLabelName(label));
}

const ISSUE_SOURCE_DRIFT_REASON_PREFIX = "live issue source revision ";

export function issueSourceDriftReason(liveRevision: string, reviewedRevision: string): string {
  return `${ISSUE_SOURCE_DRIFT_REASON_PREFIX}${liveRevision || "unknown"} differs from reviewed revision ${reviewedRevision}`;
}

export function isIssueSourceDriftReason(reason: string | undefined): boolean {
  return reason?.startsWith(ISSUE_SOURCE_DRIFT_REASON_PREFIX) === true;
}

export function isExactEventSourceRevisionChange(itemKind: Item["kind"], reason: string): boolean {
  if (itemKind === "pull_request") {
    return (
      reason.startsWith("PR head changed since context capture") ||
      reason === "PR body changed since context capture" ||
      reason === "PR head changed while holding the apply mutation lease"
    );
  }
  return (
    reason.startsWith("issue source revision changed since context capture") ||
    isIssueSourceDriftReason(reason) ||
    reason === "issue source revision changed while holding the apply mutation lease"
  );
}

function reviewCommentDigestParts(entries: unknown): unknown {
  if (!Array.isArray(entries)) return null;
  return entries
    .map(asRecord)
    .filter(
      (entry) =>
        typeof entry.author !== "string" ||
        !CLAWSWEEPER_BOT_AUTHORS.has(entry.author.toLowerCase()),
    )
    .map((entry) => {
      const omitted = githubCount(entry.omitted);
      if (omitted !== null) return { omitted };
      return {
        id: entry.id ?? null,
        author: entry.author ?? null,
        authorAssociation: entry.authorAssociation ?? null,
        body: entry.body ?? null,
        ...(Object.hasOwn(entry, "bodyCoverage")
          ? { sourceBodySha256: primaryBodySourceSha256(entry) }
          : {}),
      };
    });
}

export function reviewCommentContentRevision(entries: readonly unknown[]): string {
  return sha256(stableJson(reviewCommentDigestParts(entries)));
}

export function pullCommitContentRevision(entries: readonly unknown[]): string | null {
  const identities = [];
  for (const value of entries) {
    const commit = asRecord(value);
    const commitInfo = asRecord(commit.commit);
    const message =
      typeof commitInfo.message === "string"
        ? commitInfo.message
        : typeof commit.message === "string"
          ? commit.message
          : null;
    if (message === null) return null;
    const author =
      typeof commit.author === "string"
        ? commit.author
        : login(commit.author) ||
          nonBlankStringOrUndefined(asRecord(commitInfo.author).name) ||
          null;
    identities.push({ author, message });
  }
  return sha256(stableJson(identities));
}

export function reviewTimelineDigestParts(entries: unknown): unknown {
  if (!Array.isArray(entries)) return null;
  return entries
    .map(asRecord)
    .filter((entry) => {
      const actor = typeof entry.actor === "string" ? entry.actor.toLowerCase() : "";
      if (actor && CLAWSWEEPER_BOT_AUTHORS.has(actor)) return false;
      const label = typeof entry.label === "string" ? normalizeLabelName(entry.label) : "";
      return !label || !isIgnorableSourceRevisionLabel(label);
    })
    .map((entry) => ({
      id: entry.id ?? null,
      event: entry.event ?? null,
      actor: entry.actor ?? null,
      commitId: entry.commitId ?? null,
      label: entry.label ?? null,
      rename: entry.rename ?? null,
      sourceIssue: entry.sourceIssue ?? null,
    }));
}

export function itemContentDigest(item: Item, context: ItemContext, git?: GitInfo): string {
  const isPull = item.kind === "pull_request";
  const pull = asRecord(context.pullRequest);
  const base = asRecord(pull.base);
  const baseSha = typeof base.sha === "string" ? base.sha : null;
  return sha256(
    stableJson({
      kind: item.kind,
      source: context.sourceRevision ?? null,
      timeline: context.timelineRevision ?? reviewTimelineDigestParts(context.timeline),
      relations: {
        closingPullRequests: context.closingPullRequests ?? null,
        referencingMergedPullRequests: context.referencingMergedPullRequests ?? null,
        relatedItems: context.relatedItems ?? null,
      },
      latestRelease: git?.latestRelease
        ? { tagName: git.latestRelease.tagName ?? null, sha: git.latestRelease.sha ?? null }
        : null,
      releaseStateComplete: git?.releaseStateComplete ?? false,
      targetMainSha: isPull ? null : (git?.mainSha ?? null),
      headSha: isPull ? pullHeadShaFromContext(context) : null,
      baseSha: isPull ? baseSha : null,
      pullState: isPull
        ? {
            draft: pull.draft ?? null,
            mergeable: pull.mergeable ?? null,
            mergeableState: pull.mergeableState ?? null,
            additions: pull.additions ?? null,
            deletions: pull.deletions ?? null,
            changedFiles: pull.changedFiles ?? null,
          }
        : null,
      diff: isPull ? (context.pullFiles ?? null) : null,
      commits: isPull ? (context.pullCommitsRevision ?? context.pullCommits ?? null) : null,
      reviewComments: isPull
        ? (context.pullReviewCommentsRevision ??
          reviewCommentDigestParts(context.pullReviewComments))
        : null,
      checks: isPull ? reviewPullChecksDigestParts(context.pullChecks ?? null) : null,
    }),
  );
}
