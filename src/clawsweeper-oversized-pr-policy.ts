import type { OversizedPrSourceSnapshot } from "./clawsweeper-oversized-pr-freshness.js";
import { applyBlockingProtectedLabels, labelNames } from "./clawsweeper-item-policy.js";
import { emptyMaintainerDecision } from "./decision-packets.js";
import { envFlagEnabled } from "./policy-flags.js";
import {
  ACCEPTED_LARGE_LABEL,
  hasOversizedPullRequestExemption,
} from "./repair/exact-review-guard-labels.js";
import type { Decision, ItemContext } from "./clawsweeper-types.js";

export const DEFAULT_MAX_PR_CHANGED_LINES = 50_000;
export { ACCEPTED_LARGE_LABEL };

export interface OversizedPullRequestEvidence {
  additions: number;
  deletions: number;
  changedFiles: number;
  threshold: number;
  head: string;
}

export function maxPrChangedLines(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWSWEEPER_MAX_PR_CHANGED_LINES?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_PR_CHANGED_LINES;
}

export function oversizedPrCloseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagEnabled(env.CLAWSWEEPER_OVERSIZED_PR_CLOSE_ENABLED);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function evaluateOversizedPullRequest(options: {
  additions?: unknown;
  deletions?: unknown;
  changedFiles?: unknown;
  labels?: unknown;
  head?: unknown;
  threshold?: number;
}): { admitted: true } | { admitted: false; decision: OversizedPullRequestEvidence } {
  const { additions, deletions, changedFiles, head } = options;
  const threshold = options.threshold ?? DEFAULT_MAX_PR_CHANGED_LINES;
  if (hasOversizedPullRequestExemption(options.labels)) return { admitted: true };
  // Incomplete metadata is not evidence for a destructive policy decision.
  if (
    !count(additions) ||
    !count(deletions) ||
    !count(changedFiles) ||
    !Number.isSafeInteger(additions + deletions) ||
    !Number.isSafeInteger(threshold) ||
    threshold <= 0 ||
    typeof head !== "string" ||
    !/^[0-9a-f]{40}$/i.test(head) ||
    additions + deletions <= threshold
  ) {
    return { admitted: true };
  }
  return {
    admitted: false,
    decision: { additions, deletions, changedFiles, threshold, head: head.toLowerCase() },
  };
}

export function oversizedPullRequestAdmission(
  pull: Record<string, unknown>,
  threshold = maxPrChangedLines(),
) {
  return pull.state !== "open" || pull.locked === true
    ? ({ admitted: true } as const)
    : evaluateOversizedPullRequest({
        ...pull,
        changedFiles: pull.changed_files,
        head: (pull.head as { sha?: unknown } | undefined)?.sha,
        threshold,
      });
}

export function parseOversizedPullRequestEvidence(
  value: unknown,
): OversizedPullRequestEvidence | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const threshold = (value as Record<string, unknown>).threshold;
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || threshold <= 0)
    return null;
  const result = evaluateOversizedPullRequest(value);
  return result.admitted ? null : result.decision;
}

const oversizedPrNextSteps = `Start a fresh branch from the latest commit on this pull request's base branch. Open one or more focused pull requests against that same base. A maintainer can apply \`${ACCEPTED_LARGE_LABEL}\` to exempt a deliberately large change.`;

export function oversizedReviewSkipped(size: OversizedPullRequestEvidence): string {
  const total = (size.additions + size.deletions).toLocaleString("en-US");
  return `ClawSweeper skipped automatic review of \`${size.head.slice(0, 12)}\`. This pull request changes ${total} lines, above the ${size.threshold.toLocaleString("en-US")}-line review limit. Split it into smaller pull requests or ask a maintainer to apply \`${ACCEPTED_LARGE_LABEL}\` if it needs to stay together.`;
}

export function oversizedPullRequestComment(
  size: OversizedPullRequestEvidence,
  closed = true,
): string {
  const n = (value: number) => value.toLocaleString("en-US");
  return `ClawSweeper ${closed ? "closed" : "proposes closing"} this pull request because it changes ${n(size.additions + size.deletions)} lines (${n(size.additions)} added, ${n(size.deletions)} removed) across ${n(size.changedFiles)} files, above this repository's ${n(size.threshold)}-line limit for review. Changes this large cannot be reviewed safely or scanned within limits and usually indicate a stale branch merged against an old base. ${oversizedPrNextSteps}`;
}

export function oversizedPullRequestContext(pull: Record<string, unknown>): ItemContext {
  return {
    issue: pull,
    comments: [],
    timeline: [],
    pullRequest: { ...pull, changedFiles: pull.changed_files },
  };
}

export function oversizedPullRequestDecision(
  size: OversizedPullRequestEvidence,
  source?: OversizedPrSourceSnapshot | null,
): Decision {
  const unassessed =
    "Not assessed: deterministic metadata-only size admission; no hydration, scanner, or model run.";
  return {
    decision: "close",
    closeReason: "oversized_pull_request",
    confidence: "high",
    oversizedPullRequest: size,
    ...(source ? { oversizedPullRequestSource: source } : {}),
    summary: `Pull request changes ${size.additions + size.deletions} lines, exceeding the ${size.threshold}-line review limit.`,
    changeSummary: unassessed,
    changeExample: { scenario: "", before: "", after: "" },
    systemContext: "",
    architectureDiagram: "",
    evidence: [
      {
        repo: null,
        label: "GitHub PR size metadata",
        detail: JSON.stringify(size),
        file: null,
        line: null,
        command: null,
        sha: size.head,
      },
    ],
    likelyOwners: [],
    risks: [],
    bestSolution: oversizedPrNextSteps,
    maintainerDecision: emptyMaintainerDecision(),
    triagePriority: "none",
    impactLabels: [],
    mergeRiskLabels: [],
    maturityLabels: [],
    mergeRiskOptions: [],
    reviewMetrics: [],
    labelJustifications: [],
    itemCategory: "unclear",
    reproductionStatus: "unclear",
    reproductionConfidence: "low",
    requiresNewFeature: false,
    requiresNewConfigOption: false,
    requiresProductDecision: false,
    reproductionAssessment: unassessed,
    solutionAssessment: unassessed,
    implementationComplexity: "not_applicable",
    autoImplementationCandidate: "none",
    rootCauseCluster: {
      confidence: "low",
      canonicalRef: null,
      currentItemRelationship: "independent",
      summary: unassessed,
      members: [],
    },
    agentsPolicyStatus: {
      found: false,
      readFully: false,
      applied: false,
      status: "unreadable_or_unclear",
      summary: unassessed,
    },
    productReview: {
      kind: "not_applicable",
      userProblem: "",
      fixScope: "not_applicable",
      worthIt: "not_applicable",
      reason: unassessed,
    },
    provenance: [],
    testingReview: {
      proofPath: "not_applicable",
      lowValueTests: [],
      missingE2e: "",
    },
    reviewFindings: [],
    securityReview: { status: "not_applicable", summary: unassessed, concerns: [] },
    realBehaviorProof: {
      status: "not_applicable",
      summary: unassessed,
      evidenceKind: "not_applicable",
      needsContributorAction: false,
    },
    prRating: {
      proofTier: "NA",
      patchTier: "NA",
      overallTier: "NA",
      summary: unassessed,
      nextSteps: [],
    },
    featureShowcase: { status: "none", reason: unassessed },
    overallCorrectness: "not a patch",
    overallConfidenceScore: 0,
    closeComment: oversizedPullRequestComment(size),
    workCandidate: "none",
    workConfidence: "low",
    workPriority: "low",
    workReason: unassessed,
    workPrompt: "",
    workClusterRefs: [],
    workValidation: [],
    workLikelyFiles: [],
  };
}

export function oversizedPullRequestMetadata(pull: Record<string, unknown>) {
  const sha = (pull.head as { sha?: unknown } | undefined)?.sha;
  const head = typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  const complete =
    head !== null &&
    (pull.state === "open" || pull.state === "closed") &&
    Array.isArray(pull.labels) &&
    count(pull.additions) &&
    count(pull.deletions) &&
    count(pull.changed_files) &&
    Number.isSafeInteger(pull.additions + pull.deletions);
  return { head, complete };
}

// A verified new head alone is sufficient to retire an obsolete edit.
export function oversizedPullRequestLiveBlock(
  size: OversizedPullRequestEvidence | null,
  pull: Record<string, unknown>,
) {
  const { head, complete } = oversizedPullRequestMetadata(pull);
  if (size && head && head.toLowerCase() !== size.head)
    return { reason: "PR head changed since oversized admission", retryLabelRemoval: false };
  if (!complete) return { reason: "live PR metadata is incomplete", retryLabelRemoval: true };
  const reason = oversizedPullRequestLiveBlockReason(size, pull);
  return reason ? { reason, retryLabelRemoval: false } : null;
}

export function oversizedPullRequestLiveBlockReason(
  size: OversizedPullRequestEvidence | null,
  pull: Record<string, unknown>,
): string | null {
  if (!size) return "oversized PR decision lacks complete size and head evidence";
  if (!oversizedPrCloseEnabled()) return "oversized PR close policy is disabled";
  if (
    !Array.isArray(pull.labels) ||
    applyBlockingProtectedLabels(labelNames(pull.labels), "oversized_pull_request").length > 0
  )
    return "live PR labels are unavailable or protected";
  const live = oversizedPullRequestAdmission(pull);
  if (live.admitted)
    return "live PR is closed, locked, exempt, under the size limit, or lacks size metadata";
  if (
    live.decision.head !== size.head ||
    live.decision.threshold !== size.threshold ||
    live.decision.additions !== size.additions ||
    live.decision.deletions !== size.deletions ||
    live.decision.changedFiles !== size.changedFiles
  )
    return "PR size, threshold, or head changed since admission";
  return null;
}
