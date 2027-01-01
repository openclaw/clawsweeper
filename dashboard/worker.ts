import { CENSUS, CENSUS_PATHS, censusSignatureInput } from "../src/review-coverage-census.ts";
import { publicWarningEvidence } from "./exact-review-warning-evidence.ts";
import { publicTimestamp } from "./public-timestamp.ts";
import { writeReviewUsage } from "./review-usage.ts";
import { isReviewUsageRecord } from "../src/review-usage-contract.ts";
import { requiresMaintainerReviewRequest } from "../src/maintainer-review-policy.ts";
import { requiresVerifiedMaintainerReviewRequest } from "./maintainer-author.ts";
import {
  publicBayActivityKind,
  normalizePublicBayActivityKind,
  type PublicBayActivityKind,
} from "./bay-activity-kind.ts";
import {
  normalizePublicReviewFailure,
  type PublicReviewFailure,
} from "../src/review-failure-explanation.ts";
import { MAX_TRIAGE_ITEMS_PER_VIEW, publicTriageProjection } from "./public-triage.ts";
import { githubEtagCacheShard } from "./github-etag-cache.ts";
import {
  CLAWSWEEPER_APP_BOT_LOGINS,
  CLAWSWEEPER_BOT_LOGINS,
} from "../src/clawsweeper-bot-identity.ts";
export { GithubEtagCache } from "./github-etag-cache.ts";
import {
  commandTextForClawSweeperFastAck,
  directReReviewAdditionalPrompt,
  isClawSweeperReReviewCommandText,
  reReviewContextFromClawSweeperComment,
} from "../src/repair/comment-command-text.ts";
import {
  authenticateTargetDispatchToken,
  TARGET_DISPATCH_MAX_BODY_BYTES,
  targetDispatchQueueIntake,
  targetDispatchCommentIntake,
  type TargetDispatchIdentity,
} from "./target-dispatch-ingress.ts";
import { legacyCommandCommentId } from "../src/repair/command-ack-convergence.ts";
import { commandAckMarker } from "../src/repair/markers.ts";
import { directReReviewIntake } from "../src/repair/direct-re-review-admission.ts";
import { reviewCommandAccess } from "../src/repair/comment-router/admission.ts";
import {
  closeGuardRemovalRequestsReview,
  hasOversizedPullRequestExemption,
} from "../src/repair/exact-review-guard-labels.ts";
import { sha256Hex } from "./exact-review-direct-publication.ts";
import { exactReviewSourceRevisionMaterial } from "./exact-review-source-revision.ts";
import {
  resolvePullRequestAcknowledgement,
  settlePullRequestAcknowledgement,
} from "./pull-request-acknowledgement.ts";
import {
  GITHUB_ETAG_CACHE_MAX_BODY_BYTES,
  githubEtagCacheKey,
  githubEtagCacheRequestBody,
} from "../src/github-etag-cache-contract.ts";
import {
  issueTriagePageConfig,
  prProofTriagePageConfig,
  triageHtml,
  type DashboardEnv,
} from "./dashboard-pages.ts";
import { dashboardSiteResponse, isDashboardSitePath } from "./dashboard-site.ts";
import { summarizeDashboardHealth } from "./dashboard-health.ts";
import {
  createGithubAppTokenFor,
  githubAppTokenRequest,
  githubApiUrl,
  githubAppCredentials,
  GitHubRequestError,
  githubResponseRateLimited,
  githubAppInstallationId as typedGithubAppInstallationId,
  githubAppJson,
  githubAppInstallationIdAsPlainError as githubAppInstallationId,
  signGithubAppJwt,
} from "./github-api.ts";
import {
  HEALTH_HISTORY_RETENTION_DAYS,
  HEALTH_HISTORY_SAMPLE_MS,
  OPERATIONAL_QUEUE_DEGRADED_MS,
  exactReviewHistorySample,
  mergeHealthHistorySample,
  normalizeHealthHistorySample,
  stateWriterHistorySample,
  summarizeOperationalHealth,
} from "./operational-health.ts";
import {
  EXACT_REVIEW_QUEUE_NAME,
  EXACT_REVIEW_RECONCILE_CONCURRENCY,
  EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER,
  HOSTED_TARGET_ELIGIBILITY_HEADER,
  exactReviewActionsReadToken,
  exactReviewClaimedRuns,
  exactReviewRepositoryToken,
  exactReviewRequestedRuns,
  exactReviewTerminalRun,
  exactReviewTerminalRuns,
  exactReviewTerminalRunsFromBatch,
  hostedTargetProbeResponse,
  hostedTargetRetryableAdmission,
  normalizeHostedTargetAdmission,
  type DurableObjectNamespace,
  type DurableObjectStub,
  type ExactReviewClaimedRun,
  type ExactReviewCompletionOutcome,
  type ExactReviewDecision,
  type ExactReviewIngress,
  type HostedTargetAdmission,
  probeHostedPublicTarget,
} from "./exact-review-queue.ts";
import { hostedTargetEligibility } from "./hosted-target-eligibility.ts";
import {
  EXACT_REVIEW_QUEUE_TRACE_HEADER,
  exactReviewQueueEndpointTemplate,
  newExactReviewQueueTraceId,
} from "./exact-review-queue-observability.ts";
import {
  APPLY_OBSERVABILITY_IN_PROGRESS_MAX_SILENCE_MS,
  APPLY_OBSERVABILITY_RANGES,
  APPLY_OBSERVABILITY_RETENTION_MS,
  isCurrentApplyObservabilityEvent,
  normalizeApplyObservabilityEvent,
  summarizeApplyObservability,
} from "./apply-observability.ts";
import {
  publicApplyObservabilityProjection,
  publicGithubEgressObservabilityProjection,
  publicRecentDurablePublicationEventsProjection,
  publicReviewCoverageProjection,
  privateReviewCoverageProjection,
  publicReviewObservabilityProjection,
} from "./public-observability.ts";
import {
  STATE_BLOB_OPERATIONS,
  handleStateBlobRequest,
  type StateBlobOperation,
} from "./state-blobs.ts";
import {
  handleSnapshotUpload,
  cleanupSnapshotUpload,
  SNAPSHOT_UPLOAD_SESSION_PREFIX,
  SNAPSHOT_UPLOAD_JSON_MAX_BYTES,
  SNAPSHOT_UPLOAD_OPERATIONS,
  validateSnapshotUploadIssuedAt,
  type SnapshotUploadOperation,
} from "./record-snapshot-uploads.ts";
import {
  githubWebhookReadModelDeliveryFromWebhook,
  type GithubWebhookReadModelDelivery,
} from "./github-webhook-read-model.ts";

export {
  ExactReviewQueue,
  exactReviewEffectiveLeaseExpiresAt,
  exactReviewJitteredDelayMs,
  exactReviewPublicationCapacity,
  exactReviewPublicationCapacityForState,
  exactReviewQueueAdmittedItems,
  exactReviewQueueCapacity,
  exactReviewQueueNextWakeAt,
} from "./exact-review-queue.ts";

const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const QUEUED_RUN_STATUSES = new Set(["queued", "waiting", "requested", "pending"]);
type DashboardContext = { waitUntil?: (promise: Promise<unknown>) => void };
type GithubJsonReader = (
  path: string,
  options?: { fresh: boolean },
) => ReturnType<typeof githubJson>;
type StoredValue = {
  value: string;
  expires_at?: number;
  cleanup_attempts?: number;
  cleanup_retry_at?: number;
};
const SNAPSHOT_CLEANUP_MAX_ATTEMPTS = 8;
type GithubWebhookDeliveryHeaders = {
  readonly event: string;
  readonly deliveryId: string | null;
  readonly signature: string;
};
type GithubWebhookRepositoryPayload = {
  readonly full_name?: unknown;
  readonly default_branch?: unknown;
  readonly private?: unknown;
  readonly archived?: unknown;
  readonly fork?: unknown;
  readonly has_issues?: unknown;
};
type GithubWebhookInstallationPayload = { readonly id?: unknown };
type GithubWebhookLabelPayload = { readonly name?: unknown };
type GithubWebhookUserPayload = { readonly login?: unknown };
type GithubWebhookIssuePayload = {
  readonly number?: unknown;
  readonly user?: GithubWebhookUserPayload | null;
  readonly state?: unknown;
  readonly pull_request?: unknown;
  readonly updated_at?: unknown;
};
type GithubWebhookCommentPayload = {
  readonly id?: unknown;
  readonly body?: unknown;
  readonly author_association?: unknown;
  readonly user?: GithubWebhookUserPayload | null;
  readonly created_at?: unknown;
  readonly updated_at?: unknown;
  readonly html_url?: unknown;
};
type GithubWebhookPullRequestPayload = {
  readonly number?: unknown;
  readonly head?: { readonly sha?: unknown } | null;
  readonly base?: { readonly sha?: unknown } | null;
  readonly draft?: unknown;
  readonly title?: unknown;
  readonly body?: unknown;
  readonly updated_at?: unknown;
};
type GithubWebhookReviewPayload = {
  readonly id?: unknown;
  readonly submitted_at?: unknown;
  readonly updated_at?: unknown;
};
type GithubWebhookWorkflowObjectPayload = {
  readonly id?: unknown;
  readonly run_id?: unknown;
  readonly run_attempt?: unknown;
  readonly created_at?: unknown;
  readonly started_at?: unknown;
  readonly completed_at?: unknown;
  readonly updated_at?: unknown;
};
type GithubWebhookBasePayload = {
  readonly action?: unknown;
  readonly repository?: GithubWebhookRepositoryPayload | null;
  readonly installation?: GithubWebhookInstallationPayload | null;
  readonly label?: GithubWebhookLabelPayload | null;
  readonly sender?: { readonly login?: unknown } | null;
};
type GithubIssueCommentWebhookPayload = GithubWebhookBasePayload & {
  readonly comment?: GithubWebhookCommentPayload | null;
  readonly issue?: GithubWebhookIssuePayload | null;
};
type GithubIssueWebhookPayload = GithubWebhookBasePayload & {
  readonly issue?: GithubWebhookIssuePayload | null;
};
type GithubPullRequestWebhookPayload = GithubWebhookBasePayload & {
  readonly pull_request?: GithubWebhookPullRequestPayload | null;
};
type GithubPullRequestReviewWebhookPayload = GithubPullRequestWebhookPayload & {
  readonly review?: GithubWebhookReviewPayload | null;
};
type GithubPullRequestReviewCommentWebhookPayload = GithubPullRequestWebhookPayload & {
  readonly comment?: GithubWebhookCommentPayload | null;
};
type GithubWorkflowRunWebhookPayload = GithubWebhookBasePayload & {
  readonly workflow_run?: GithubWebhookWorkflowObjectPayload | null;
};
type GithubWorkflowJobWebhookPayload = GithubWebhookBasePayload & {
  readonly workflow_job?: GithubWebhookWorkflowObjectPayload | null;
  readonly workflow_run?: GithubWebhookWorkflowObjectPayload | null;
};
type GithubCheckRunWebhookPayload = GithubWebhookBasePayload & {
  readonly check_run?: GithubWebhookWorkflowObjectPayload | null;
};
type GithubCheckSuiteWebhookPayload = GithubWebhookBasePayload & {
  readonly check_suite?: GithubWebhookWorkflowObjectPayload | null;
};
type GithubWebhookPayload = GithubIssueCommentWebhookPayload &
  GithubIssueWebhookPayload &
  GithubPullRequestReviewWebhookPayload &
  GithubPullRequestReviewCommentWebhookPayload &
  GithubWorkflowRunWebhookPayload &
  GithubWorkflowJobWebhookPayload &
  GithubCheckRunWebhookPayload &
  GithubCheckSuiteWebhookPayload;
type GithubWebhookClassifierRuntimeInput = {
  readonly event: string;
  readonly payload: GithubWebhookPayload;
  readonly hostedTargetEligible?: boolean;
};

export type GithubWebhookClassifierInput<Event extends string = string> =
  (Event extends "issue_comment"
    ? { readonly event: Event; readonly payload: GithubIssueCommentWebhookPayload }
    : Event extends "issues"
      ? { readonly event: Event; readonly payload: GithubIssueWebhookPayload }
      : Event extends "pull_request"
        ? { readonly event: Event; readonly payload: GithubPullRequestWebhookPayload }
        : Event extends "pull_request_review"
          ? { readonly event: Event; readonly payload: GithubPullRequestReviewWebhookPayload }
          : Event extends "pull_request_review_comment"
            ? {
                readonly event: Event;
                readonly payload: GithubPullRequestReviewCommentWebhookPayload;
              }
            : Event extends "workflow_run"
              ? { readonly event: Event; readonly payload: GithubWorkflowRunWebhookPayload }
              : Event extends "workflow_job"
                ? { readonly event: Event; readonly payload: GithubWorkflowJobWebhookPayload }
                : Event extends "check_run"
                  ? { readonly event: Event; readonly payload: GithubCheckRunWebhookPayload }
                  : Event extends "check_suite"
                    ? { readonly event: Event; readonly payload: GithubCheckSuiteWebhookPayload }
                    : { readonly event: Event; readonly payload: GithubWebhookBasePayload }) & {
    readonly hostedTargetEligible?: boolean;
  };

type GithubWebhookRejectedClassification = {
  readonly accepted: false;
  readonly reason: string;
};
export type GithubWebhookIssueCommentClassification = {
  readonly accepted: true;
  readonly type: "issue_comment";
  readonly targetRepo: string;
  readonly targetBranch: string;
  readonly itemNumber: number;
  readonly itemKind: "issue" | "pull_request";
  readonly itemState: string;
  readonly commentId: number;
  readonly installationId: number;
  readonly sourceAction: string;
  readonly commentUpdatedAt?: string;
  readonly commentBody?: string;
  readonly commentAuthor: string;
  readonly commentUrl: string;
  readonly maintainerAuthorized: boolean;
};
type GithubWebhookIssueClassification = ExactReviewDecision & {
  readonly accepted: true;
  readonly type: "item";
  readonly installationId: number;
  readonly itemKind: "issue";
  readonly sourceEvent: "issues";
};
type GithubWebhookPullRequestClassification = ExactReviewDecision & {
  readonly accepted: true;
  readonly type: "item";
  readonly installationId: number;
  readonly itemKind: "pull_request";
  readonly sourceEvent: "pull_request";
};
type GithubWebhookActivityClassification = {
  readonly accepted: true;
  readonly type: "activity";
  readonly sourceEvent:
    | "issue_comment"
    | "issues"
    | "pull_request"
    | "pull_request_review"
    | "pull_request_review_comment"
    | "workflow_run"
    | "workflow_job"
    | "check_run"
    | "check_suite";
  readonly sourceAction: string;
};
export type GithubWebhookClassification =
  | GithubWebhookRejectedClassification
  | GithubWebhookIssueCommentClassification
  | GithubWebhookIssueClassification
  | GithubWebhookPullRequestClassification
  | GithubWebhookActivityClassification;
type WorkflowRunSummary = {
  id: number | string;
  name?: string;
  display_title?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
  run_attempt?: number;
};

declare global {
  interface CacheStorage {
    default: Cache;
  }
}
const ACTIVE_RUN_STATUS_FILTERS = ["in_progress", "queued", "waiting", "requested", "pending"];
const ACTIVE_RUN_PAGE_LIMIT = 3;
const AGED_RUN_CUTOFF_MARGIN_MS = 5 * 60_000;
const GITHUB_ETAG_CACHE_TIMEOUT_MS = 1_000;
const TERMINAL_BAD_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
const EVENT_LIMIT = 200;
const EVENT_STORE_TTL_SECONDS = 7 * 24 * 60 * 60;
const BAY_TIMING_MAX_SAMPLE_MS = 24 * 60 * 60 * 1000;
const RECENT_CLOSED_LIMIT = 8;
const CLOSED_STATS_HOURS = 24;
const CLOSED_STATS_PAGE_LIMIT = 10;
const GITHUB_TIMEOUT_MS = 4500;
const DEFAULT_STALE_QUEUED_WORKFLOW_MS = 6 * 60 * 60 * 1000;
const HEALTH_HISTORY_TTL_SECONDS = (HEALTH_HISTORY_RETENTION_DAYS + 1) * 24 * 60 * 60;
const HEALTH_HISTORY_KEY_PREFIX = "health-history:";
const APPLY_OBSERVABILITY_KEY_PREFIX = "apply-observability:";
const APPLY_OBSERVABILITY_BUCKET_KEY_PREFIX = `${APPLY_OBSERVABILITY_KEY_PREFIX}day:`;
const APPLY_OBSERVABILITY_LEGACY_LIMIT = 5_000;
const CLAWSWEEPER_REVIEW_REPO = "openclaw/clawsweeper";
const CLAWSWEEPER_STATE_REPO = "openclaw/clawsweeper-state";
const CLAWSWEEPER_STATE_REF = "state";
const CLAWSWEEPER_ISSUE_ITEM_ACTIONS = new Set([
  "opened",
  "reopened",
  "edited",
  "unlocked",
  "unlabeled",
]);
const GITHUB_ISSUE_LIFECYCLE_ACTIONS = new Set([
  "opened",
  "edited",
  "deleted",
  "transferred",
  "pinned",
  "unpinned",
  "closed",
  "reopened",
  "assigned",
  "unassigned",
  "labeled",
  "unlabeled",
  "locked",
  "unlocked",
  "milestoned",
  "demilestoned",
  "typed",
  "untyped",
]);
const CLAWSWEEPER_PULL_ITEM_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
  "converted_to_draft",
  "edited",
  "unlocked",
  "unlabeled",
]);
const GITHUB_PULL_REQUEST_LIFECYCLE_ACTIONS = new Set([
  ...CLAWSWEEPER_PULL_ITEM_ACTIONS,
  "closed",
  "assigned",
  "unassigned",
  "labeled",
  "locked",
  "milestoned",
  "demilestoned",
  "review_requested",
  "review_request_removed",
  "auto_merge_enabled",
  "auto_merge_disabled",
]);
const DEFAULT_FAST_ACK_SETTLE_DELAYS_MS = [250, 1500, 10_000];
const MAX_FAST_ACK_COMMENT_PAGES = 10;

class FastAckLookupLimitError extends Error {
  constructor() {
    super("fast_ack_lookup_limit_reached");
  }
}
const inFlightFastAcks = new Map();
const CLAWSWEEPER_WEBHOOK_DENY_REPOS = new Set(["openclaw/clawsweeper-state", "openclaw/.github"]);
const OPTIONAL_SECTION_TIMEOUT_MS = 6000;
// Record the failing owner before projection; upstream messages can contain
// private routes and must never enter the public status cache.
const PUBLIC_STATUS_TELEMETRY_ERRORS = new Set([
  "completed_workflow_runs_unavailable",
  "active_runs_unavailable",
  "active_jobs_unavailable",
  "worker_health_unavailable",
  "pipeline_unavailable",
  "apply_health_unavailable",
  "recent_closed_unavailable",
  "events_unavailable",
]);
const PUBLIC_STATUS_TELEMETRY_CAUSES = new Set([
  "timeout",
  "network",
  "rate_limited",
  "invalid_json",
]);

function publicStatusTelemetryError(value: unknown): string {
  if (typeof value !== "string" || value.length > 96) return "telemetry_unavailable";
  const [section, cause, extra] = value.split(":");
  return PUBLIC_STATUS_TELEMETRY_ERRORS.has(section) &&
    extra === undefined &&
    (cause === undefined ||
      PUBLIC_STATUS_TELEMETRY_CAUSES.has(cause) ||
      /^http_[45]\d{2}$/.test(cause) ||
      (section === "active_runs_unavailable" && cause === "census_incomplete"))
    ? value
    : "telemetry_unavailable";
}

function statusTelemetryError(section: string, error: unknown): string {
  // Cached errors are already closed codes. Never recover a cause from an
  // upstream message: paths, credentials and response text must stay private.
  if (typeof error === "string" && error.split(":", 1)[0] === section) {
    if (publicStatusTelemetryError(error) === error) return error;
  }
  const cause =
    error instanceof GitHubRequestError
      ? error.timedOut
        ? "timeout"
        : error.rateLimited
          ? "rate_limited"
          : error.status !== undefined
            ? `http_${error.status}`
            : "network"
      : error instanceof DOMException && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof SyntaxError
          ? "invalid_json"
          : null;
  const code = cause ? `${section}:${cause}` : section;
  return publicStatusTelemetryError(code) === code ? code : section;
}
const STALE_CACHE_TTL_SECONDS = 900;
const CI_STATUS_TTL_SECONDS = 7200;
const WORKER_JOB_CACHE_TTL_SECONDS = 60;
const WORKER_JOB_IDLE_CACHE_TTL_SECONDS = 10;
// A finished attempt's jobs never change. Keep them past the window in which the
// attempt can stay in the worker-health sample, so a refresh reads only new runs
// and one that hits its deadline still leaves progress for the next.
const WORKER_JOB_TERMINAL_CACHE_TTL_SECONDS = 3600;
const WORKER_JOB_PAGE_LIMIT = 3;
const DEFAULT_WORKER_JOB_FETCH_CONCURRENCY = 12;
const RECENT_WORKER_HEALTH_RUN_LIMIT = 40;
const WORKER_HEALTH_CACHE_TTL_SECONDS = 120;
// Forty terminal runs fit in two default fetch waves within the bounded
// worker-health section budget on ordinary uncached reads.
const MAX_WORKER_HEALTH_FETCH_CONCURRENCY = 20;
const DEFAULT_WORKER_HEALTH_FETCH_CONCURRENCY = MAX_WORKER_HEALTH_FETCH_CONCURRENCY;
const MAX_WORKER_HEALTH_SECTION_TIMEOUT_MS = OPTIONAL_SECTION_TIMEOUT_MS * 2;
const MIN_WORKER_HEALTH_SECTION_TIMEOUT_MS = 25;

function workerHealthFetchConcurrency(env) {
  return Math.min(
    MAX_WORKER_HEALTH_FETCH_CONCURRENCY,
    Math.max(
      1,
      Math.floor(
        numberFrom(env.WORKER_HEALTH_FETCH_CONCURRENCY, DEFAULT_WORKER_HEALTH_FETCH_CONCURRENCY),
      ),
    ),
  );
}

export function workerHealthSectionTimeoutMs(
  fetchConcurrency = DEFAULT_WORKER_HEALTH_FETCH_CONCURRENCY,
  requestedMaximumMs = MAX_WORKER_HEALTH_SECTION_TIMEOUT_MS,
) {
  const concurrency = Math.max(1, Math.floor(Number(fetchConcurrency) || 1));
  const waves = Math.ceil(RECENT_WORKER_HEALTH_RUN_LIMIT / concurrency);
  const requested = Math.floor(Number(requestedMaximumMs));
  const maximum = Math.max(
    MIN_WORKER_HEALTH_SECTION_TIMEOUT_MS,
    Math.min(
      MAX_WORKER_HEALTH_SECTION_TIMEOUT_MS,
      Number.isFinite(requested) ? requested : MAX_WORKER_HEALTH_SECTION_TIMEOUT_MS,
    ),
  );
  // Worker health is optional status telemetry. Keep its complete 40-run tide
  // sample, but never let paginated GitHub reads consume the whole cache-miss
  // response budget. Per-request aborts continue independently underneath.
  return Math.min(
    maximum,
    waves * WORKER_JOB_PAGE_LIMIT * GITHUB_TIMEOUT_MS + OPTIONAL_SECTION_TIMEOUT_MS,
  );
}
const WORKER_TARGET_CACHE_TTL_SECONDS = 900;
const WORKER_TARGET_BATCH_SIZE = 50;
const RECENT_CLOSED_CACHE_TTL_SECONDS = 300;
const DEFAULT_WORKER_DETAIL_RUN_LIMIT = 32;
const SUPPORT_WORKFLOW_NAMES = new Set([
  "CI",
  "CodeQL",
  "ClawSweeper Live Dashboard",
  "ClawSweeper Live Dashboard CI Status",
  "github activity to openclaw",
  "spam comment intake",
]);
const TRIAGE_CACHE_TTL_SECONDS = 120;
const DEFAULT_TRIAGE_ITEMS_PER_VIEW = 500;
const DEFAULT_PR_PROOF_ITEMS_PER_VIEW = 500;
const TRIAGE_SEARCH_PAGE_SIZE = 100;
const TRIAGE_FOCUSED_FALLBACK_ITEMS_PER_VIEW = 100;
const TRIAGE_LABEL_PREFIX = "clawsweeper:";
const GITHUB_APP_TOKEN_REFRESH_SKEW_MS = 120_000;
const GITHUB_APP_TOKEN_DEFAULT_TTL_MS = 50 * 60_000;
const PR_PROOF_LABEL_NAMES = [
  "triage: needs-real-behavior-proof",
  "triage: mock-only-proof",
  "proof: sufficient",
  "proof: override",
];
const TRIAGE_VIEWS = [
  {
    id: "clawsweeper",
    title: "ClawSweeper",
    description: "Open issues carrying any ClawSweeper label.",
    anyLabels: "discovered",
  },
  {
    id: "ready-candidates",
    title: "Ready candidates",
    description: "Queueable fixes without a no-new-fix-pr blocker.",
    allLabels: ["clawsweeper:queueable-fix"],
    withoutLabels: ["clawsweeper:no-new-fix-pr"],
  },
  {
    id: "queueable-blocked",
    title: "Queueable but blocked",
    description: "Queueable-looking fixes where ClawSweeper also recommends no new fix PR.",
    allLabels: ["clawsweeper:queueable-fix", "clawsweeper:no-new-fix-pr"],
  },
  {
    id: "already-has-pr",
    title: "Already has PR",
    description: "Issues where ClawSweeper found an open linked pull request.",
    allLabels: ["clawsweeper:linked-pr-open"],
  },
  {
    id: "needs-info",
    title: "Needs info",
    description: "Issues needing reporter details before ClawSweeper can verify behavior.",
    allLabels: ["clawsweeper:needs-info"],
  },
  {
    id: "needs-maintainer-review",
    title: "Needs maintainer review",
    description: "Issues where a human maintainer decision is the next useful step.",
    allLabels: ["clawsweeper:needs-maintainer-review"],
  },
  {
    id: "product-security",
    title: "Product or security",
    description: "Issues needing product, behavior, or security-sensitive review.",
    anyLabels: ["clawsweeper:needs-product-decision", "clawsweeper:needs-security-review"],
  },
  {
    id: "needs-live-repro",
    title: "Needs live repro",
    description:
      "Issues where source evidence exists but live validation would improve confidence.",
    allLabels: ["clawsweeper:needs-live-repro"],
  },
];
const PR_PROOF_VIEWS = [
  {
    id: "proof-triage",
    title: "Proof triage",
    description: "Open pull requests carrying proof or proof-triage labels.",
    anyLabels: "proof",
    itemLimit: 100,
  },
  {
    id: "needs-proof",
    title: "Needs proof",
    description: "Open PRs where real behavior proof is still requested.",
    allLabels: ["triage: needs-real-behavior-proof"],
    itemLimit: 100,
  },
  {
    id: "missing-proof",
    title: "Needs proof review",
    description: "Proof is requested, but ClawSweeper has not marked it sufficient or overridden.",
    allLabels: ["triage: needs-real-behavior-proof"],
    withoutLabels: ["proof: sufficient", "proof: override"],
  },
  {
    id: "sufficient-proof",
    title: "Proof sufficient",
    description: "ClawSweeper judged the real behavior proof sufficient.",
    allLabels: ["proof: sufficient"],
    itemLimit: 100,
  },
  {
    id: "mock-only-proof",
    title: "Mock-only proof",
    description: "Proof appears to rely only on tests, mocks, snapshots, lint, typecheck, or CI.",
    allLabels: ["triage: mock-only-proof"],
    itemLimit: 100,
  },
  {
    id: "sufficient-with-need-label",
    title: "Sufficient + needs label",
    description:
      "PRs that have sufficient proof but still carry the needs-real-behavior-proof label.",
    allLabels: ["triage: needs-real-behavior-proof", "proof: sufficient"],
    itemLimit: 100,
  },
];

// Only settled tokens are shared across requests. Workers cancels a request's
// I/O when that request ends, so an in-flight mint shared with a later request
// can never settle and stalls every caller until its deadline. In-flight mints
// are deduplicated only within one status collection, which owns their I/O.
const githubAppTokenCache = new Map<string, { token: string; expiresAtMs: number }>();
let statusRefresh: { key: string; promise: ReturnType<typeof refreshStatusCaches> } | null = null;
// The body can fail after headers resolve. Retain its actual request signal
// without keeping completed responses alive or confusing collection cancellation.
const githubResponseSignals = new WeakMap<Response, AbortSignal | undefined>();
export const STATUS_REFRESH_TIMEOUT_MS = 18_000;
type StatusCollectionPhase = "cache" | "refresh" | "github" | "github_auth" | "queue" | "store";

// Only a cloned status env owns this lifetime. Keep the closed scope attached:
// a late continuation must not become an unbounded ordinary helper call.
const statusCollections = new WeakMap<object, StatusCollection>();

class StatusCollection {
  readonly controller = new AbortController();
  readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly cancelled: Promise<never>;
  private readonly pending = new Map<StatusCollectionPhase, number>();
  readonly githubAppTokenMints = new Map<string, Promise<string>>();

  constructor(deadline = Date.now() + STATUS_REFRESH_TIMEOUT_MS) {
    this.deadline = deadline;
    this.cancelled = new Promise((_, reject) => {
      this.controller.signal.addEventListener(
        "abort",
        () => reject(this.controller.signal.reason),
        {
          once: true,
        },
      );
    });
    this.cancelled.catch(() => undefined);
    this.timer = setTimeout(() => this.expire(), Math.max(0, deadline - Date.now()));
  }

  private expire() {
    if (this.controller.signal.aborted) return;
    console.warn("status_refresh_deadline", { pending_phases: [...this.pending.keys()].sort() });
    this.controller.abort(new Error("status refresh deadline"));
  }

  check() {
    if (Date.now() >= this.deadline) this.expire();
    this.controller.signal.throwIfAborted();
  }

  async run<T>(phase: StatusCollectionPhase, operation: () => Promise<T>): Promise<T> {
    this.check();
    this.pending.set(phase, (this.pending.get(phase) || 0) + 1);
    try {
      const result = await Promise.race([operation(), this.cancelled]);
      this.check();
      return result;
    } finally {
      const count = (this.pending.get(phase) || 1) - 1;
      if (count) this.pending.set(phase, count);
      else this.pending.delete(phase);
    }
  }

  close() {
    clearTimeout(this.timer);
    this.controller.abort(new Error("status refresh closed"));
  }
}

function statusCollectionEnv(env, collection: StatusCollection) {
  const scoped = { ...env };
  statusCollections.set(scoped, collection);
  return scoped;
}

function statusOperation<T>(
  env,
  phase: StatusCollectionPhase,
  operation: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const collection = statusCollections.get(env);
  return collection
    ? collection.run(phase, () => operation(collection.controller.signal))
    : operation();
}

function statusRequestSignal(env, signal?: AbortSignal): AbortSignal | undefined {
  const collection = statusCollections.get(env);
  if (!collection) return signal;
  collection.check();
  return signal
    ? AbortSignal.any([collection.controller.signal, signal])
    : collection.controller.signal;
}

export class StatusStore {
  private storage;
  private state;
  private env;

  constructor(state, env = {}) {
    this.storage = state.storage;
    this.state = state;
    this.env = env;
    const removeRetiredBayState = () =>
      Promise.all([
        this.storage.delete("openclaw-bay:terminal-state:v1"),
        this.storage.delete("openclaw-bay:journey-state:v1"),
      ]);
    if (typeof state.blockConcurrencyWhile === "function") {
      state.blockConcurrencyWhile(removeRetiredBayState);
    } else {
      void removeRetiredBayState();
    }
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    const key = decodeURIComponent(url.pathname.slice(1));
    if (!key) return new Response("missing key", { status: 400 });

    if (
      request.method === "POST" &&
      /^snapshot-upload\/(start|manifest|complete|abort)$/.test(key)
    ) {
      const operation = key.slice("snapshot-upload/".length) as SnapshotUploadOperation;
      const body = (await request.json()) as Record<string, unknown>;
      return this.state.blockConcurrencyWhile(async () => {
        if (operation === "start") await this.cleanupExpired(true);
        return handleSnapshotUpload(
          this.env.STATE_SNAPSHOTS,
          {
            read: async (entryKey) => (await this.storage.get(entryKey))?.value ?? null,
            write: async (entryKey, value, ttl) => {
              const expires_at = Date.now() + ttl * 1000;
              await this.storage.put(entryKey, { value, expires_at });
              await this.scheduleCleanup(expires_at);
            },
          },
          operation,
          body,
          (snapshot) => snapshotDescriptorRequest(this.env, "register", snapshot),
          (snapshot) => snapshotDescriptorRequest(this.env, "discard", snapshot),
        );
      });
    }

    if (request.method === "GET" && key === "apply-observability") {
      return json(await this.summarizeApplyObservability(url));
    }

    if (request.method === "GET") {
      const stored = (await this.storage.get(key)) as StoredValue | undefined;
      if (!stored) return new Response(null, { status: 404 });
      if (stored.expires_at && stored.expires_at <= Date.now()) {
        // Session expiry owns R2 cleanup; reads must leave that receipt for the alarm.
        if (!key.startsWith(SNAPSHOT_UPLOAD_SESSION_PREFIX)) await this.storage.delete(key);
        return new Response(null, { status: 404 });
      }
      return new Response(stored.value);
    }

    if (request.method === "PUT") {
      const stored = (await request.json()) as StoredValue;
      if (typeof stored?.value !== "string") return new Response("invalid value", { status: 400 });
      if (key.startsWith("snapshot:bay-scope:v2:")) {
        const now = Date.now();
        const incomingAt = statusPublicationTime(stored.value, now);
        if (incomingAt === null) return new Response("invalid snapshot", { status: 400 });
        // Collection completion releases its isolate before publication finishes.
        // Fence delayed arrivals at the shared SQLite owner, without holding network work.
        const accepted = this.storage.transactionSync(() => {
          const current = this.storage.kv.get(key) as StoredValue | undefined;
          const currentAt =
            current && (!current.expires_at || current.expires_at > now)
              ? statusPublicationTime(current.value, now)
              : null;
          if (currentAt !== null && incomingAt <= currentAt) return false;
          this.storage.kv.put(key, stored);
          return true;
        });
        if (accepted && stored.expires_at) await this.scheduleCleanup(stored.expires_at);
        return new Response(null, {
          status: 204,
          headers: { "X-ClawSweeper-Snapshot": accepted ? "accepted" : "retained" },
        });
      }
      await this.storage.put(key, stored);
      if (stored.expires_at) await this.scheduleCleanup(stored.expires_at);
      return new Response(null, { status: 204 });
    }

    if (request.method === "POST" && key === "events") {
      const body = await request.json();
      const current = (await this.storage.get("events")) as StoredValue | undefined;
      const currentValue =
        current?.value && (!current.expires_at || current.expires_at > Date.now())
          ? current.value
          : null;
      const parsed = currentValue ? JSON.parse(currentValue) : [];
      const events = [body.event, ...(Array.isArray(parsed) ? parsed : [])].slice(
        0,
        numberFrom(body.limit, EVENT_LIMIT),
      );
      const expiresAt = Date.now() + numberFrom(body.ttl_seconds, EVENT_STORE_TTL_SECONDS) * 1000;
      await this.storage.put("events", {
        value: JSON.stringify(events),
        expires_at: expiresAt,
      });
      await this.scheduleCleanup(expiresAt);
      return json({ ok: true });
    }

    if (request.method === "POST" && key === "apply-observability") {
      const event = normalizeApplyObservabilityEvent((await request.json()).event);
      if (!event) return new Response("invalid apply observability event", { status: 400 });
      const expiresAt = Date.parse(event.occurred_at) + APPLY_OBSERVABILITY_RETENTION_MS;
      if (expiresAt <= Date.now()) return json({ ok: true, expired: true });
      const bucketKey = applyObservabilityBucketKey(event);
      const current = (await this.storage.get(bucketKey)) as StoredValue | undefined;
      const events = mergeApplyObservabilityBucket(current, event);
      const bucketExpiresAt = Math.max(
        ...events.map(
          (storedEvent) => Date.parse(storedEvent.occurred_at) + APPLY_OBSERVABILITY_RETENTION_MS,
        ),
      );
      await this.storage.put(bucketKey, {
        value: JSON.stringify(events),
        expires_at: bucketExpiresAt,
      });
      await this.scheduleCleanup(bucketExpiresAt);
      return json({ ok: true });
    }

    if (request.method === "POST" && key === "health-history") {
      const body = await request.json();
      const sample = normalizeHealthHistorySample(body?.sample);
      if (!sample) return new Response("invalid health sample", { status: 400 });
      const bucketKey = `${HEALTH_HISTORY_KEY_PREFIX}${sample.at.slice(0, 10)}`;
      const current = (await this.storage.get(bucketKey)) as StoredValue | undefined;
      let currentSamples = [];
      try {
        currentSamples = current?.value ? JSON.parse(current.value) : [];
      } catch {
        currentSamples = [];
      }
      const samples = mergeHealthHistorySample(currentSamples, sample);
      const expiresAt = Date.now() + HEALTH_HISTORY_TTL_SECONDS * 1000;
      await this.storage.put(bucketKey, {
        value: JSON.stringify(samples),
        expires_at: expiresAt,
      });
      await this.scheduleCleanup(expiresAt);
      return json({ ok: true, samples: samples.length });
    }

    return new Response("method not allowed", { status: 405 });
  }

  async alarm() {
    if (this.env.STATE_SNAPSHOTS) {
      return this.state.blockConcurrencyWhile(() => this.cleanupExpired());
    }
    return this.cleanupExpired();
  }

  private async cleanupExpired(uploadTriggered = false) {
    const now = Date.now();
    const entries = (await this.storage.list()) as Map<string, StoredValue>;
    const expired = [];
    const retainedSessions: string[] = [];
    let nextExpiration = Number.POSITIVE_INFINITY;
    for (const [key, stored] of entries) {
      if (!stored?.expires_at) continue;
      if (stored.expires_at <= now) {
        if (
          key.startsWith(SNAPSHOT_UPLOAD_SESSION_PREFIX) &&
          !key.slice(SNAPSHOT_UPLOAD_SESSION_PREFIX.length).includes("/")
        ) {
          const attempts = stored.cleanup_attempts ?? 0;
          if (
            !uploadTriggered &&
            (attempts >= SNAPSHOT_CLEANUP_MAX_ATTEMPTS || (stored.cleanup_retry_at ?? 0) > now)
          ) {
            retainedSessions.push(key);
            if (attempts < SNAPSHOT_CLEANUP_MAX_ATTEMPTS)
              nextExpiration = Math.min(nextExpiration, stored.cleanup_retry_at!);
            continue;
          }
          try {
            await cleanupSnapshotUpload(this.env.STATE_SNAPSHOTS, stored.value, (snapshot) =>
              snapshotDescriptorRequest(this.env, "discard", snapshot),
            );
          } catch {
            const nextAttempts = Math.min(attempts + 1, SNAPSHOT_CLEANUP_MAX_ATTEMPTS);
            const retryAt = now + Math.min(60_000 * 2 ** attempts, 3_600_000);
            await this.storage.put(key, {
              ...stored,
              cleanup_attempts: nextAttempts,
              cleanup_retry_at: retryAt,
            });
            retainedSessions.push(key);
            if (nextAttempts < SNAPSHOT_CLEANUP_MAX_ATTEMPTS)
              nextExpiration = Math.min(nextExpiration, retryAt);
            else if (attempts < SNAPSHOT_CLEANUP_MAX_ATTEMPTS)
              console.warn("snapshot_cleanup_retries_exhausted");
            continue;
          }
        }
        expired.push(key);
      } else nextExpiration = Math.min(nextExpiration, stored.expires_at);
    }
    await Promise.all(
      expired
        .filter((key) => !retainedSessions.some((session) => key.startsWith(`${session}/`)))
        .map((key) => this.storage.delete(key)),
    );
    await this.storage.deleteAlarm();
    if (Number.isFinite(nextExpiration)) await this.storage.setAlarm(nextExpiration);
  }

  private async scheduleCleanup(expiresAt: number) {
    const scheduled = await this.storage.getAlarm();
    if (scheduled === null || expiresAt < scheduled) await this.storage.setAlarm(expiresAt);
  }

  private async summarizeApplyObservability(url: URL) {
    const now = Date.now();
    const rangeValue = url.searchParams.get("range");
    const range = rangeValue === "6h" || rangeValue === "7d" ? rangeValue : "24h";
    const requestedRepo = url.searchParams.get("repo");
    const requiredRepositories = url.searchParams.getAll("required_repo");
    const optionalRepositories = url.searchParams.getAll("optional_repo");
    const readRepositories = requestedRepo
      ? [requestedRepo]
      : [...new Set([...requiredRepositories, ...optionalRepositories])];
    const bucketLookback = Math.max(
      APPLY_OBSERVABILITY_RANGES[range],
      APPLY_OBSERVABILITY_IN_PROGRESS_MAX_SILENCE_MS,
    );
    const bucketGroups = await Promise.all(
      healthHistoryDates(now - bucketLookback, now).flatMap((day) =>
        readRepositories.map(async (repo) => {
          const key = `${APPLY_OBSERVABILITY_BUCKET_KEY_PREFIX}${day}:${encodeURIComponent(repo)}`;
          const stored = (await this.storage.get(key)) as StoredValue | undefined;
          return stored ? new Map([[key, stored]]) : new Map<string, StoredValue>();
        }),
      ),
    );
    const legacyGroups = (await Promise.all(
      readRepositories.map((repo) =>
        this.storage.list({
          prefix: `${APPLY_OBSERVABILITY_KEY_PREFIX}${encodeURIComponent(repo)}:`,
          limit: APPLY_OBSERVABILITY_LEGACY_LIMIT,
          reverse: true,
        }),
      ),
    )) as Array<Map<string, StoredValue>>;
    const events = mergeStoredApplyObservabilityEvents(
      legacyGroups,
      bucketGroups as Array<Map<string, StoredValue>>,
      now,
    );
    const observedRepositories = new Set(
      events
        .filter((event) => isCurrentApplyObservabilityEvent(event, now))
        .map((event) => event.repo),
    );
    const repositories = [
      ...new Set([
        ...requiredRepositories,
        ...optionalRepositories.filter((repo) => observedRepositories.has(repo)),
      ]),
    ];
    return summarizeApplyObservability({
      events,
      range,
      repo: requestedRepo,
      repositories,
      now,
    });
  }
}

export default {
  async fetch(request: Request, env: DashboardEnv = {}, ctx?: DashboardContext) {
    const url = new URL(request.url);
    if (
      url.hostname.includes("-ingest.") &&
      url.pathname !== "/api/events" &&
      url.pathname !== "/api/health"
    ) {
      return json({ error: "not_found" }, 404);
    }
    if ((CENSUS_PATHS as readonly string[]).includes(url.pathname)) {
      const response =
        request.method !== "POST" || url.search
          ? json({ error: "invalid_coverage_checkpoint_request" }, 400)
          : await authenticatedCoverageCheckpoint(request, env);
      const headers = new Headers(response.headers);
      for (const key of [
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
      ])
        headers.delete(key);
      headers.set("cache-control", "private, no-store");
      return new Response(response.body, { status: response.status, headers });
    }
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
    if (url.pathname === "/api/health") {
      return json({
        ok: true,
        service: "clawsweeper-status",
        deployment_sha: nullableString(env.CLAWSWEEPER_DEPLOY_SHA),
      });
    }
    if (url.pathname === "/api/events" && request.method === "POST")
      return ingestEvent(request, env);
    if (url.pathname === "/github/webhook" && request.method === "GET")
      return json({ ok: true, service: "clawsweeper-github-webhook" });
    if (url.pathname === "/github/webhook" && request.method === "POST")
      return githubWebhook(request, env, ctx);
    if (url.pathname === "/github/target-dispatch" && request.method === "POST")
      return githubTargetDispatch(request, env, ctx);
    if (url.pathname === "/internal/exact-review/command-intake" && request.method === "POST")
      return authenticatedHostedTargetQueueRequest(request, env, "/command-intake");
    if (
      url.pathname === "/internal/exact-review/admission-capabilities" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/admission-capabilities");
    if (url.pathname === "/internal/exact-review/enqueue" && request.method === "POST")
      return authenticatedHostedTargetQueueRequest(request, env, "/enqueue");
    if (url.pathname === "/internal/exact-review/branch-authority" && request.method === "POST")
      return authenticatedHostedTargetQueueRequest(request, env, "/branch-authority");
    if (url.pathname === "/internal/exact-review/source-authority" && request.method === "POST")
      return authenticatedHostedTargetQueueRequest(request, env, "/source-authority");
    if (url.pathname === "/internal/review-coverage/build" && request.method === "POST")
      return authenticatedReviewCoverageBuildRead(request, env);
    if (url.pathname === "/internal/review-coverage/inventory" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/review-coverage/inventory");
    const operationalCursorPath =
      /^\/internal\/state\/cursors\/(hot-intake|normal-review|audit|review-placeholder-[a-f0-9]{16}-(?:open|closed))$/.exec(
        url.pathname,
      );
    if (operationalCursorPath && (request.method === "GET" || request.method === "PUT"))
      return authenticatedExactReviewQueueCursorRequest(
        request,
        env,
        url.pathname.slice("/internal/state".length),
      );
    const canonicalRecordPath =
      request.method === "GET"
        ? /^\/internal\/state\/records\/[^/]+\/(items|closed|plans|decision-packets)\/[1-9]\d*$/.exec(
            url.pathname,
          )
        : null;
    if (canonicalRecordPath)
      return authenticatedExactReviewQueueRead(
        request,
        env,
        url.pathname.slice("/internal/state".length),
        canonicalRecordPath[1] === "items",
      );
    if (
      url.pathname === "/internal/exact-review/canonical-bodies/maintenance" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/canonical-bodies/maintenance");
    if (
      url.pathname === "/internal/exact-review/read-model/compression" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/read-model/compression");
    if (url.pathname === "/internal/exact-review/storage-stats" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/storage/stats");
    if (url.pathname === "/internal/state/records/slugs" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/slugs");
    if (url.pathname === "/internal/state/records/list" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/list");
    if (url.pathname === "/internal/state/records/export" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/export");
    if (url.pathname === "/internal/state/records/tuples" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/tuples");
    if (url.pathname === "/internal/state/records/commits" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/commits");
    if (url.pathname === "/internal/state/records/snapshots/latest" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/snapshots/latest");
    if (url.pathname === "/internal/state/records/snapshots/trigger" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/snapshots/trigger");
    if (url.pathname === "/internal/state/records/snapshots/register" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/snapshots/register");
    if (
      url.pathname.startsWith("/internal/state/records/snapshots/upload/") &&
      request.method === "POST"
    ) {
      const operation = url.pathname.slice(
        "/internal/state/records/snapshots/upload/".length,
      ) as SnapshotUploadOperation;
      if (!SNAPSHOT_UPLOAD_OPERATIONS.includes(operation)) return json({ error: "not_found" }, 404);
      return authenticatedSnapshotUpload(request, env, operation);
    }
    if (url.pathname === "/internal/state/records/snapshots/chunk" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/records/snapshots/chunk");
    if (url.pathname.startsWith("/internal/state/blobs/") && request.method === "POST") {
      const operation = url.pathname.slice("/internal/state/blobs/".length);
      if (STATE_BLOB_OPERATIONS.includes(operation as StateBlobOperation)) {
        return authenticatedStateBlobRequest(request, env, operation as StateBlobOperation);
      }
      return json({ error: "not_found" }, 404);
    }
    if (url.pathname === "/internal/state-writer/acquire" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/state-writer/acquire");
    if (url.pathname === "/internal/state-writer/heartbeat" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/state-writer/heartbeat");
    if (url.pathname === "/internal/state-writer/release" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/state-writer/release");
    if (url.pathname === "/internal/exact-review/claim" && request.method === "POST")
      return exactReviewQueueRequest(env, "/claim", request);
    // Heartbeat authenticates by full lease tuple, matching /claim and /complete: the
    // tuple is a per-lease capability, so the shared webhook secret never has to enter
    // the review job that runs Codex over untrusted content.
    if (url.pathname === "/internal/exact-review/heartbeat" && request.method === "POST")
      return exactReviewQueueRequest(env, "/heartbeat", request);
    if (
      url.pathname === "/internal/exact-review/github-read-model/item" &&
      request.method === "POST"
    )
      return exactReviewQueueRequest(env, "/github-read-model/lease-item", request);
    if (
      url.pathname === "/internal/exact-review/state-writer-progress" &&
      request.method === "POST"
    )
      return exactReviewQueueRequest(env, "/state-writer-progress", request);
    if (url.pathname === "/internal/exact-review/complete" && request.method === "POST")
      return exactReviewQueueRequest(env, "/complete", request);
    if (
      url.pathname === "/internal/exact-review/terminal-finalization/attempt" &&
      request.method === "POST"
    )
      return exactReviewQueueRequest(env, "/terminal-finalization/attempt", request);
    if (
      url.pathname === "/internal/exact-review/terminal-finalization/retry" &&
      request.method === "POST"
    )
      return exactReviewQueueRequest(env, "/terminal-finalization/retry", request);
    if (
      url.pathname === "/internal/exact-review/terminal-finalization/skip" &&
      request.method === "POST"
    )
      return exactReviewQueueRequest(env, "/terminal-finalization/skip", request);
    if (url.pathname === "/internal/exact-review/claimed-runs" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/claimed-runs");
    if (url.pathname === "/internal/exact-review/dead-letters/list" && request.method === "POST")
      return authenticatedExactReviewOperatorRequest(request, env, "/dead-letters/list");
    if (
      url.pathname === "/internal/exact-review/lifecycle-audit/inventory" &&
      request.method === "POST"
    )
      return authenticatedExactReviewOperatorRequest(request, env, "/lifecycle-audit/inventory");
    if (url.pathname === "/internal/exact-review/dead-letters/replay" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/dead-letters/replay");
    if (
      url.pathname === "/internal/exact-review/dead-letters/recover-fresh" &&
      request.method === "POST"
    )
      return authenticatedExactReviewOperatorRequest(request, env, "/dead-letters/recover-fresh");
    if (url.pathname === "/internal/exact-review/dead-letters/resolve" && request.method === "POST")
      return authenticatedExactReviewOperatorRequest(request, env, "/dead-letters/resolve");
    if (url.pathname === "/internal/exact-review/parked-reviews/list" && request.method === "POST")
      return authenticatedExactReviewOperatorRequest(request, env, "/parked-reviews/list");
    if (url.pathname === "/internal/exact-review/review-failures/list" && request.method === "POST")
      return authenticatedExactReviewOperatorRequest(request, env, "/review-failures/list");
    if (
      url.pathname === "/internal/exact-review/parked-reviews/resolve" &&
      request.method === "POST"
    )
      return authenticatedExactReviewOperatorRequest(request, env, "/parked-reviews/resolve");
    if (
      url.pathname === "/internal/exact-review/parked-reviews/recover-fresh" &&
      request.method === "POST"
    )
      return authenticatedExactReviewOperatorRequest(request, env, "/parked-reviews/recover-fresh");
    if (url.pathname === "/internal/exact-review/publications/list" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/publications/list");
    if (
      url.pathname === "/internal/exact-review/publications/supersede" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publications/supersede");
    if (
      url.pathname === "/internal/exact-review/publications/reconcile" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publications/reconcile");
    if (url.pathname === "/internal/exact-review/publication-results" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/publication-results");
    if (
      url.pathname === "/internal/exact-review/publication-authority" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-authority");
    if (
      url.pathname === "/internal/exact-review/publication-batch-results" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-batch-results");
    // This is an automated cache data-plane operation, so it uses the scoped
    // publisher/webhook secret already present in the batch job. The operator
    // secret remains confined to human recovery and administrative reads.
    if (
      url.pathname === "/internal/exact-review/artifact-cache/receipt/lookup" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/artifact-cache/receipt/lookup");
    if (
      url.pathname === "/internal/exact-review/artifact-cache/receipt/store" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/artifact-cache/receipt/store");
    // Like the artifact cache, this automated data plane uses the publisher-scoped
    // webhook secret already present in publication jobs. The operator credential
    // remains reserved for human recovery and administrative access.
    if (
      url.pathname === "/internal/exact-review/github-etag-cache/lookup" &&
      request.method === "POST"
    )
      return authenticatedGithubEtagCacheRequest(request, env, "/github-etag-cache/lookup");
    if (
      url.pathname === "/internal/exact-review/github-etag-cache/store" &&
      request.method === "POST"
    )
      return authenticatedGithubEtagCacheRequest(request, env, "/github-etag-cache/store");
    if (
      url.pathname === "/internal/exact-review/github-etag-cache/confirm" &&
      request.method === "POST"
    )
      return authenticatedGithubEtagCacheRequest(request, env, "/github-etag-cache/confirm");
    const githubReadModelRoute =
      request.method === "POST"
        ? /^\/internal\/state\/github-read-model\/(item|comments|activity|workflows|repair|pending-comment-sync)$/.exec(
            url.pathname,
          )
        : null;
    if (githubReadModelRoute)
      return authenticatedExactReviewQueueRequest(
        request,
        env,
        `/github-read-model/${githubReadModelRoute[1]}`,
      );
    if (
      url.pathname === "/internal/exact-review/lifecycle/router-receipt" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/router-receipt");
    if (
      url.pathname === "/internal/exact-review/lifecycle/canonical-receipt" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/canonical-receipt");
    if (
      url.pathname === "/internal/exact-review/lifecycle/terminal-disposition" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/terminal-disposition");
    if (
      url.pathname === "/internal/exact-review/lifecycle/command-ack/attempt" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/command-ack/attempt");
    if (
      url.pathname === "/internal/exact-review/lifecycle/command-ack/failed" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/command-ack/failed");
    if (
      url.pathname === "/internal/exact-review/lifecycle/command-ack/observed" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/lifecycle/command-ack/observed");
    if (url.pathname === "/internal/exact-review/review-run-telemetry" && request.method === "POST")
      return authenticatedExactReviewQueueRequest(request, env, "/review-run-telemetry");
    if (url.pathname === "/internal/exact-review/review-usage" && request.method === "POST")
      return authenticatedReviewUsage(request, env);
    if (
      url.pathname === "/internal/exact-review/publication-batches/claim" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-batches/claim");
    if (
      url.pathname === "/internal/exact-review/publication-batches/fetch" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-batches/fetch");
    if (
      url.pathname === "/internal/exact-review/publication-batches/heartbeat" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-batches/heartbeat");
    if (
      url.pathname === "/internal/exact-review/publication-batches/complete" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/publication-batches/complete");
    if (
      url.pathname === "/internal/exact-review/github-egress-telemetry" &&
      request.method === "POST"
    )
      return authenticatedExactReviewQueueRequest(request, env, "/github-egress-telemetry");
    if (url.pathname === "/internal/apply-observability" && request.method === "POST")
      return authenticatedApplyObservability(request, env);
    if (url.pathname === "/internal/exact-review/reconcile" && request.method === "POST")
      return authenticatedExactReviewReconcile(request, env);
    if (url.pathname === "/api/exact-review-queue" && request.method === "GET")
      return publicExactReviewQueueJson(env);
    if (url.pathname === "/api/recent-durable-publication-events" && request.method === "GET")
      return publicRecentDurablePublicationEventsJson(env, url.searchParams);
    if (url.pathname === "/api/exact-review-queue/item" && request.method === "GET")
      return json(
        {
          error: "item_status_not_public",
          collection: { state: "unavailable", reason: "aggregate_only" },
        },
        410,
      );
    if (url.pathname === "/api/exact-review-queue/reviews" && request.method === "GET")
      return emptyPerItemReviewsJson();
    if (url.pathname === "/api/review-observability" && request.method === "GET")
      return publicReviewObservabilityJson(env, url.searchParams);
    if (url.pathname === "/api/github-egress-observability" && request.method === "GET")
      return publicGithubEgressObservabilityJson(env, url.searchParams);
    if (url.pathname === "/api/review-coverage" && request.method === "GET")
      return publicReviewCoverageJson(env);
    if (url.pathname === "/api/apply-observability" && request.method === "GET")
      return applyObservabilityJson(request, env);
    if (url.pathname === "/api/health-history" && request.method === "GET")
      return healthHistoryJson(request, env);
    if (url.pathname === "/api/status") return statusJson(request, env, ctx);
    if (url.pathname === "/api/triage") return triageJson(request, env, ctx);
    if (url.pathname === "/api/pr-proof-triage") return prProofTriageJson(request, env, ctx);
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      isDashboardSitePath(url.pathname)
    )
      return dashboardSiteResponse(request, env);
    if (url.pathname === "/triage" || url.pathname === "/triage.html")
      return html(triageHtml(issueTriagePageConfig()));
    if (url.pathname === "/pr-proof-triage" || url.pathname === "/pr-proof-triage.html")
      return html(triageHtml(prProofTriagePageConfig()));
    return json({ error: "not_found" }, 404);
  },
  async scheduled(_controller, env: DashboardEnv = {}, ctx?: DashboardContext) {
    const maintenance = recordScheduledHealthSample(env);
    if (ctx?.waitUntil) ctx.waitUntil(maintenance);
    else await maintenance;
  },
};

async function statusJson(request, env, ctx) {
  const collection = new StatusCollection();
  env = statusCollectionEnv(env, collection);
  let staleResponse: Response | null = null;
  try {
    const cache = caches.default;
    const publicBayScope = publicBayRepositoryScope(verifiedPublicBayRepositories(env));
    if (isDurableStatusStore(env.STATUS_STORE)) {
      const ttl = numberFrom(env.CACHE_TTL_SECONDS, 60);
      const staleTtl = numberFrom(env.STALE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS);
      const stored = await readCachedSnapshot(env, Math.max(ttl, staleTtl), publicBayScope);
      if (stored) {
        const state =
          Date.now() - Date.parse(stored.generated_at) <= ttl * 1000 ? "fresh" : "stale";
        const response = statusSnapshotResponse(
          publicStatusProjection(stored, verifiedPublicBayRepositories(env)),
          state,
          env,
        );
        if (state === "fresh") return response;
        staleResponse = response;
      }
    } else {
      const cached = await statusOperation(env, "cache", () =>
        cache.match(statusCacheRequest(request, "fresh", publicBayScope)),
      );
      if (cached) {
        return await statusOperation(env, "cache", () =>
          cachedStatusResponse(cached, "fresh", env),
        );
      }
      const stale = await statusOperation(env, "cache", () =>
        cache.match(statusCacheRequest(request, "stale", publicBayScope)),
      );
      if (stale) {
        staleResponse = await statusOperation(env, "cache", () =>
          cachedStatusResponse(stale, "stale", env),
        );
      }
    }
    if (staleResponse && ctx?.waitUntil) {
      refreshStatus(request, env, ctx, collection.deadline).catch(() => undefined);
      return staleResponse;
    }
    const refreshed = await statusOperation(env, "refresh", () =>
      refreshStatus(request, env, ctx, collection.deadline),
    );
    if (refreshed.looksEmpty && staleResponse) return staleResponse;
    return statusSnapshotResponse(refreshed.snapshot, "miss", env);
  } catch {
    return (
      staleResponse || statusSnapshotResponse(unavailablePublicStatusProjection(), "miss", env)
    );
  } finally {
    collection.close();
  }
}

async function healthHistoryJson(request: Request, env: DashboardEnv) {
  const requestedRange = new URL(request.url).searchParams.get("range");
  const range = requestedRange === "6h" || requestedRange === "7d" ? requestedRange : "24h";
  const rangeMs =
    range === "6h"
      ? 6 * 60 * 60 * 1000
      : range === "7d"
        ? 7 * 24 * 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
  const now = Date.now();
  const groups = await Promise.all(
    healthHistoryDates(now - rangeMs, now).map(async (day) => {
      if (!env.STATUS_STORE) return [];
      const text = await readStatusStoreText(
        env.STATUS_STORE,
        `${HEALTH_HISTORY_KEY_PREFIX}${day}`,
      );
      if (!text) return [];
      try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }),
  );
  const samplesBySlot = new Map<
    number,
    NonNullable<ReturnType<typeof normalizeHealthHistorySample>>
  >();
  for (const value of groups.flat()) {
    const sample = normalizeHealthHistorySample(value);
    if (!sample) continue;
    const at = Date.parse(sample.at);
    if (at < now - rangeMs || at > now) continue;
    const slot = Math.floor(at / HEALTH_HISTORY_SAMPLE_MS);
    const current = samplesBySlot.get(slot);
    if (!current || Date.parse(current.at) < at) samplesBySlot.set(slot, sample);
  }
  const sampleLimit = Math.ceil(rangeMs / HEALTH_HISTORY_SAMPLE_MS) + 1;
  const samples = [...samplesBySlot.values()]
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(-sampleLimit);
  const contract = publicHealthHistoryContract(range, samples, now);
  return cors(
    json({
      schema_version: 1,
      range,
      retention_days: HEALTH_HISTORY_RETENTION_DAYS,
      generated_at: new Date(now).toISOString(),
      coverage: contract.coverage,
      freshness: contract.freshness,
      samples,
    }),
  );
}

export function publicHealthHistoryContract(range, samples, now = Date.now()) {
  const rangeMs =
    range === "6h"
      ? 6 * 60 * 60 * 1000
      : range === "7d"
        ? 7 * 24 * 60 * 60 * 1000
        : range === "24h"
          ? 24 * 60 * 60 * 1000
          : 0;
  if (!rangeMs || !Number.isFinite(now)) {
    return {
      coverage: {
        state: "unavailable",
        expected_slots: null,
        observed_slots: null,
        usable_slots: null,
        failed_slots: null,
        missing_slots: null,
        coverage_percent: null,
        largest_gap_slots: null,
        largest_gap_ms: null,
        window_started_at: null,
        window_ended_at: null,
      },
      freshness: {
        state: "unavailable",
        latest_sample_at: null,
        age_ms: null,
        maximum_age_ms: 12 * 60_000,
      },
    };
  }
  const windowStartedAt = now - rangeMs;
  const firstExpectedSlot = Math.ceil(windowStartedAt / HEALTH_HISTORY_SAMPLE_MS);
  const lastExpectedSlot = Math.floor(now / HEALTH_HISTORY_SAMPLE_MS);
  const expectedSlots = Math.max(0, lastExpectedSlot - firstExpectedSlot + 1);
  const observed = new Map<number, { at: number; usable: boolean }>();
  for (const sample of Array.isArray(samples) ? samples : []) {
    const at = Date.parse(String(sample?.at || ""));
    if (!Number.isFinite(at)) continue;
    const collectionOk = sample?.exact_review?.collection_ok;
    if (typeof collectionOk !== "boolean") continue;
    const slot = Math.floor(at / HEALTH_HISTORY_SAMPLE_MS);
    if (slot < firstExpectedSlot || slot > lastExpectedSlot) continue;
    const current = observed.get(slot);
    if (!current || current.at < at) {
      observed.set(slot, {
        at,
        usable: collectionOk,
      });
    }
  }
  const usable = new Set<number>();
  let latestSampleAt: number | null = null;
  for (const [slot, sample] of observed) {
    if (!sample.usable) continue;
    usable.add(slot);
    latestSampleAt = Math.max(latestSampleAt ?? sample.at, sample.at);
  }
  let largestGapSlots = 0;
  let currentGapSlots = 0;
  for (let slot = firstExpectedSlot; slot <= lastExpectedSlot; slot += 1) {
    if (usable.has(slot)) currentGapSlots = 0;
    else {
      currentGapSlots += 1;
      largestGapSlots = Math.max(largestGapSlots, currentGapSlots);
    }
  }
  const observedSlots = observed.size;
  const usableSlots = usable.size;
  const failedSlots = observedSlots - usableSlots;
  const missingSlots = Math.max(0, expectedSlots - observedSlots);
  const freshnessMaximumAgeMs = 12 * 60_000;
  const ageMs = latestSampleAt === null ? null : Math.max(0, now - latestSampleAt);
  return {
    coverage: {
      state:
        latestSampleAt === null
          ? "unavailable"
          : usableSlots === expectedSlots
            ? "complete"
            : "partial",
      expected_slots: expectedSlots,
      observed_slots: observedSlots,
      usable_slots: usableSlots,
      failed_slots: failedSlots,
      missing_slots: missingSlots,
      coverage_percent:
        expectedSlots === 0 ? null : Math.round((usableSlots / expectedSlots) * 10_000) / 100,
      largest_gap_slots: largestGapSlots,
      largest_gap_ms: largestGapSlots * HEALTH_HISTORY_SAMPLE_MS,
      window_started_at: new Date(windowStartedAt).toISOString(),
      window_ended_at: new Date(now).toISOString(),
    },
    freshness: {
      state: ageMs === null ? "unavailable" : ageMs <= freshnessMaximumAgeMs ? "fresh" : "stale",
      latest_sample_at: latestSampleAt === null ? null : new Date(latestSampleAt).toISOString(),
      age_ms: ageMs,
      maximum_age_ms: freshnessMaximumAgeMs,
    },
  };
}

function healthHistoryDates(fromMs: number, toMs: number) {
  const dates = [];
  const cursor = new Date(fromMs);
  cursor.setUTCHours(0, 0, 0, 0);
  while (cursor.getTime() <= toMs) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function applyObservabilityBucketKey(event) {
  return `${APPLY_OBSERVABILITY_BUCKET_KEY_PREFIX}${event.occurred_at.slice(0, 10)}:${encodeURIComponent(event.repo)}`;
}

function applyObservabilityEventKey(event) {
  return `${event.repo}:${event.run_id}:${event.run_attempt}`;
}

function mergeApplyObservabilityBucket(
  current: StoredValue | undefined,
  incoming,
  now = Date.now(),
) {
  let parsed = [];
  try {
    parsed =
      current?.value && (!current.expires_at || current.expires_at > now)
        ? JSON.parse(current.value)
        : [];
  } catch {
    parsed = [];
  }
  const events = new Map();
  for (const value of Array.isArray(parsed) ? parsed : []) {
    const event = normalizeApplyObservabilityEvent(value, now);
    if (
      event &&
      event.repo === incoming.repo &&
      event.occurred_at.slice(0, 10) === incoming.occurred_at.slice(0, 10) &&
      Date.parse(event.occurred_at) + APPLY_OBSERVABILITY_RETENTION_MS > now
    ) {
      events.set(applyObservabilityEventKey(event), event);
    }
  }
  events.set(applyObservabilityEventKey(incoming), incoming);
  return [...events.values()].sort(
    (left, right) => Date.parse(left.occurred_at) - Date.parse(right.occurred_at),
  );
}

function mergeStoredApplyObservabilityEvents(
  legacyGroups: Array<Map<string, StoredValue>>,
  bucketGroups: Array<Map<string, StoredValue>>,
  now: number,
) {
  const events = new Map();
  const add = (value) => {
    const event = normalizeApplyObservabilityEvent(value, now);
    if (!event || Date.parse(event.occurred_at) + APPLY_OBSERVABILITY_RETENTION_MS <= now) return;
    const key = applyObservabilityEventKey(event);
    const current = events.get(key);
    if (!current || Date.parse(event.occurred_at) >= Date.parse(current.occurred_at)) {
      events.set(key, event);
    }
  };
  for (const group of legacyGroups) {
    for (const stored of group.values()) {
      if (stored.expires_at && stored.expires_at <= now) continue;
      try {
        add(JSON.parse(stored.value));
      } catch {
        // A malformed legacy observation must not hide healthy bucketed observations.
      }
    }
  }
  for (const group of bucketGroups) {
    for (const stored of group.values()) {
      if (stored.expires_at && stored.expires_at <= now) continue;
      try {
        const parsed = JSON.parse(stored.value);
        if (Array.isArray(parsed)) parsed.forEach(add);
      } catch {
        // A malformed isolated bucket must not hide the remaining observation history.
      }
    }
  }
  return [...events.values()].sort(
    (left, right) => Date.parse(left.occurred_at) - Date.parse(right.occurred_at),
  );
}

async function recordScheduledHealthSample(env) {
  const queueSnapshot = exactReviewQueueStatusSnapshot(env).catch(() => null);
  if (!env.STATUS_STORE) {
    await queueSnapshot;
    return;
  }
  // Current operational health still powers the anomaly alert in /api/status.
  // Its old chart history had no remaining consumer, so cron persists only the
  // exact-review queue snapshot and avoids a second GitHub Actions run scan.
  const queue = await queueSnapshot;
  await appendHealthHistorySample(env, {
    at: new Date().toISOString(),
    exact_review: exactReviewHistorySample(queue),
    state_writer: stateWriterHistorySample(objectValue(queue).state_writer),
  });
}

async function appendHealthHistorySample(env, sample) {
  const store = env.STATUS_STORE;
  if (!store) return;
  if (isDurableStatusStore(store)) {
    const response = await durableStatusStoreStub(store).fetch(
      new Request(statusStoreRequest("health-history", "POST"), {
        method: "POST",
        body: JSON.stringify({ sample }),
      }),
    );
    if (!response.ok) throw new Error(`health history write failed: ${response.status}`);
    return;
  }
  const key = `${HEALTH_HISTORY_KEY_PREFIX}${sample.at.slice(0, 10)}`;
  const text = await readStatusStoreText(store, key);
  let current = [];
  try {
    current = text ? JSON.parse(text) : [];
  } catch {
    current = [];
  }
  await writeStatusStoreText(
    store,
    key,
    JSON.stringify(mergeHealthHistorySample(current, sample)),
    HEALTH_HISTORY_TTL_SECONDS,
  );
}

const PUBLIC_STATUS_TEXT_VALUES = new Set([
  "active",
  "apply",
  "applying",
  "arriving",
  "all_clear",
  "amber",
  "assist",
  "automerge",
  "background-review",
  "cancelled",
  "closing",
  "complete",
  "congested",
  "critical",
  "commit-review",
  "completed",
  "completed_exact_review_lifecycles",
  "completed_review_journeys",
  "durable_exact_review_lifecycles",
  "verified_final_review_receipts",
  "degraded",
  "exact-review",
  "6h",
  "24h",
  "7d",
  "accepted",
  "deduped",
  "superseded",
  "fallback",
  "retryable",
  "permanent",
  "failure",
  "github-checks",
  "green",
  "healthy",
  "hot-review",
  "in_progress",
  "idle",
  "issue_to_pr",
  "job",
  "live",
  "neutral",
  "needs_attention",
  "other",
  "pending",
  "processed",
  "publishing",
  "pr_repair",
  "queued",
  "recovered",
  "repair",
  "repair_cluster",
  "repairing",
  "red",
  "requested",
  "reviewing",
  "running",
  "setting-up",
  "skipped",
  "skipped_changed_since_review",
  "stale",
  "stalled",
  "saturated",
  "success",
  "telemetry_unavailable",
  "timed_out",
  "unavailable",
  "unresolved",
  "unknown",
  "waiting",
  "warming",
  "workflow",
  "workflow-fallback",
  "malformed",
  "mixed",
  "observed",
  "queue_empty",
  "claim_stalled",
  "dispatcher_blocked",
  "dispatcher_paused",
  "dispatcher_retry_due",
  "claim_delayed",
  "handoff_current",
  "handoff_unknown",
  "capacity_unavailable",
  "capacity_available",
  "no_ready_backlog",
  "no_admissible_backlog",
  "dispatcher_inactive",
  "capacity_full_with_backlog",
  "repeated_failure_identity",
  "terminal_review_failure",
  "retryable_review_failure",
  "terminal_status_delivery_failed",
  "queue_telemetry_unavailable",
  "queue_handoff_stalled",
  "queue_handoff_degraded",
  "queue_handoff_unavailable",
  "scheduled_disposition_v1",
  "publication_critical",
  "publication_degraded",
  "publication_health_unavailable",
  "publication_dlq_open",
  "review_failures_repeated",
  "review_failures_recent",
  "review_failure_telemetry_unavailable",
  "review_status_delivery_failed",
  "review_retries_exhausted",
  "review_runaway",
  "review_runaway_telemetry_unavailable",
  "workflow_execution_stalled",
  "workflow_execution_degraded",
  "worker_failures_unresolved",
  "apply_health_attention",
  "automerge_attention",
]);

const PUBLIC_STATUS_TEXT_FIELDS = new Set([
  "conclusion",
  "completion_source",
  "enqueue_replay",
  "mode",
  "outcome",
  "reason",
  "sample_kind",
  "severity",
  "source",
  "stage",
  "state",
  "status",
  "terminal_outcome",
  "work_kind",
  "reasons",
]);

const PUBLIC_STATUS_TIME_FIELDS = new Set([
  "at",
  "completed_at",
  "ended_at",
  "generated_at",
  "observed_at",
  "oldest_at",
  "oldest_pending_at",
  "oldest_ready_at",
  "oldest_backoff_at",
  "oldest_dispatching_at",
  "oldest_leased_at",
  "next_attempt_at",
  "next_wake_at",
  "window_ended_at",
  "received_at",
  "since",
  "started_at",
  "updated_at",
  "first_seen_at",
  "last_seen_at",
]);

const PUBLIC_STATUS_COUNT_FIELDS = new Set([
  "schema_version",
  "applying",
  "arriving",
  "active_codex_jobs",
  "active",
  "active_intake_runs",
  "active_worker_runs",
  "active_workflow_runs",
  "action_records",
  "attempts",
  "available_slots",
  "automerge_samples",
  "bot_owned_proof_decisions_requested",
  "bot_owned_proof_dispatches",
  "budget_used_percent",
  "capacity",
  "cancelled_attempts",
  "closed",
  "comment_synced",
  "completed",
  "confirmed_proposal",
  "count",
  "dispatching",
  "error_rate_percent",
  "examined",
  "failed_review_retries",
  "failed_review_retry_exhaustions",
  "failed_attempts",
  "failed_recent_runs",
  "failing",
  "fallbacks",
  "guarded_retry",
  "inherited_label_cleanups",
  "inconsistent_or_stale",
  "issues",
  "leased",
  "measured_attempts",
  "oldest_queued_minutes",
  "oldest_running_minutes",
  "oldest_wedged_rerun_minutes",
  "oldest_zombie_queued_minutes",
  "pending",
  "pending_depth",
  "processed",
  "publishing",
  "promotion_cooldown_eligible",
  "promotion_eligible",
  "promotion_total",
  "cooldown_eligible_total",
  "proof_required",
  "prs",
  "queued_over_threshold",
  "queued_runs",
  "queued_workflow_runs",
  "recovered_failures",
  "recovery_rate_percent",
  "review_refresh",
  "repairing",
  "reviewing",
  "running_over_threshold",
  "running",
  "sample_limit",
  "sampled_runs",
  "setting_up",
  "samples",
  "self_heal_conflict_repairs",
  "support_queued_workflow_runs",
  "support_workflow_runs",
  "stalled_after_seconds",
  "successful_attempts",
  "skipped",
  "skipped_changed_since_review",
  "target_repository_count",
  "total",
  "unresolved_failures",
  "worker_budget",
  "worker_detail_fallbacks",
  "worker_detail_runs",
  "waiting",
  "window_minutes",
  "window_hours",
  "wedged_rerun_runs",
  "zombie_queued_runs",
  "apply_ready_count",
  "attention_count",
  "automerge_command_to_merge_ms",
  "average_duration_ms",
  "average_ms",
  "candidate_count",
  "completed_attempts",
  "duration_ms",
  "elapsed_ms",
  "error_count",
  "estimated_full_cycle_minutes",
  "failure_rate_percent",
  "generated_count",
  "longest_duration_ms",
  "maximum_age_ms",
  "median_ms",
  "journey_duration_ms",
  "bucket_minutes",
  "oldest_age_seconds",
  "oldest_dispatching_age_seconds",
  "oldest_leased_age_seconds",
  "oldest_pending_age_seconds",
  "omitted_count",
  "ready_pending",
  "admissible_pending",
  "scheduled_interval_minutes",
  "target_rate_per_hour",
  "max_concurrent",
  "total_count",
  "total_duration_ms",
  "ttl_seconds",
  "setting-up",
  "ready",
  "backoff",
  "parked",
  "oldest_ready_age_seconds",
  "oldest_backoff_age_seconds",
  "oldest_lease_age_seconds",
  "enqueued_total",
  "completed_total",
  "published_total",
  "superseded_total",
  "semantic_deduped_total",
  "retried_total",
  "dead_lettered_total",
  "refreshed_total",
  "shed_since_reset",
  "warning_after_seconds",
  "oldest_age_seconds",
  "scan_limit",
  "bucket_seconds",
  "bucket_count",
  "rows",
  "retention_seconds",
  "index",
  "dispatch_debounce",
  "dispatcher_backoff",
  "admission_retry",
  "coordination_retry",
  "throttle_retry",
  "review_retry",
  "publication_retry",
  "dead_letter_capacity",
  "dispatch_rejected",
  "review_retry_exhausted",
  "direct_publication",
  "source_drift_loop",
  "locked_conversation",
  "oversized_pull_request",
  "maintainer_request_required",
  "security_review_hold",
  "claim_timeout",
  "execution_timeout",
  "workflow_cancelled",
  "workflow_failed",
  "affected_targets",
  "retryable_attempts",
  "terminal_attempts",
  "terminal_status_observed",
  "terminal_status_failed",
  "repeated_identities",
  "agent_input_scan",
  "source_preparation",
  "provider_or_model",
  "workflow",
]);

// Every public status field is admitted by name and type. These container names are
// deliberately fixed: a legacy or malformed body cannot mint a new nested namespace
// merely by avoiding a denylisted word.
const PUBLIC_STATUS_CONTAINER_FIELDS = new Set([
  "root",
  "source",
  "fleet",
  "control_plane",
  "publishers",
  "reconcilers",
  "health",
  "operational_health",
  "averages",
  "workers",
  "automatic_work",
  "pipeline",
  "bay",
  "recent",
  "diagnostics",
  "dashboard_health",
  "progress",
  "steps",
  "timeline",
  "ci",
  "history",
  "points",
  "overall",
  "cluster_repair",
  "markers",
  "latest_runs",
  "active_intake_runs",
  "active_worker_runs",
  "apply_health",
  "items",
  "failures",
  "skip_reasons",
  "closure",
  "automerge",
  "automerge_reliability",
  "closed_items",
  "events",
  "closed_stats",
  "operation_counts",
  "comment_routers",
  "comment_sync",
  "reasons",
  "backoff_reasons",
  "parked_reasons",
  "recovery_reasons",
  "next_action_buckets",
  "next_actions",
  "cycle",
  "candidate_counts",
  "cursor",
  "exact_review_queue",
  "recent_durable_publication_events",
  "collection",
  "lanes",
  "review",
  "publication",
  "handoff_health",
  "review_failure_health",
  "by_stage",
  "phases",
  // Queue phase names are both scalar counters at the queue root and closed
  // aggregate objects under handoff_health.phases. Admit the object form so a
  // second public projection (fresh/cache/durable reuse) remains idempotent.
  "pending",
  "dispatching",
  "leased",
  "pressure",
  "scheduled_feed",
  "manual_publication",
  "bay_projection",
  "activity",
  "queue_stages",
  "live_stages",
  "legacy_batch_stages",
  "legacy_batch_active_overlaps",
  "queue_legacy_batch_stages",
  "live_legacy_batch_stages",
  "stages",
  "active_stages",
  "window",
  "direct",
  "batch",
  "counts",
  "buckets",
  "provenance",
]);

const PUBLIC_STATUS_BOOLEAN_FIELDS = new Set([
  "active_census_complete",
  "complete",
  "cursor_required",
  "is_codex_worker",
  "public_aggregate_only",
  "public_projection_complete",
  "recovered",
  "telemetry_complete",
  "workflow_run_census_complete",
  "durable_server_observed",
  "legacy_batch_path",
]);
const PUBLIC_BAY_STAGES = [
  "arriving",
  "setting-up",
  "reviewing",
  "publishing",
  "applying",
  "repairing",
] as const;
const PUBLIC_BAY_STAGE_SET = new Set<string>(PUBLIC_BAY_STAGES);

function publicBayStageCounts(value, strict = false) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = objectValue(value);
  const present = PUBLIC_BAY_STAGES.filter((stage) =>
    Object.prototype.hasOwnProperty.call(source, stage),
  );
  if (
    (strict && present.length !== PUBLIC_BAY_STAGES.length) ||
    (!strict && present.length === 0)
  ) {
    return null;
  }
  const counts = {} as Record<(typeof PUBLIC_BAY_STAGES)[number], number>;
  for (const stage of PUBLIC_BAY_STAGES) {
    const count = typeof source[stage] === "number" ? source[stage] : Number.NaN;
    if (strict && (!Number.isSafeInteger(count) || count < 0 || count > 10_000)) return null;
    counts[stage] = Number.isSafeInteger(count) && count >= 0 ? Math.min(count, 10_000) : 0;
  }
  return counts;
}

function emptyPublicBayStageCounts() {
  return Object.fromEntries(PUBLIC_BAY_STAGES.map((stage) => [stage, 0])) as Record<
    (typeof PUBLIC_BAY_STAGES)[number],
    number
  >;
}

const PUBLIC_BAY_QUEUE_REFERENCE_LIMIT = 24;
const PUBLIC_BAY_ACTIVITY_REFERENCE_LIMIT = 124;
const PUBLIC_BAY_ITEM_NUMBER_LIMIT = 1_000_000_000;
const PUBLIC_BAY_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PUBLIC_BAY_REFERENCE_SOURCES = new Set(["queue", "live"]);
const PUBLIC_BAY_ACTION_CONCLUSIONS = new Set([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "neutral",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);
const PUBLIC_BAY_STEP_KINDS = new Set([
  "setup",
  "checkout",
  "dependencies",
  "lease",
  "review",
  "proof",
  "test",
  "publish",
  "apply",
  "finalize",
  "cleanup",
  "workflow",
]);
const PUBLIC_BAY_ACTION_ID_LIMIT = 1_000_000_000_000_000;
const PUBLIC_BAY_ACTION_STEP_LIMIT = 100;
type PublicBayActionStep = {
  sequence: number;
  kind: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
};
type PublicBayAction = {
  repository: string;
  run_id: number;
  status: "queued" | "in_progress" | "completed";
  started_at: string | null;
  steps_complete: boolean;
  steps: PublicBayActionStep[];
  job_id?: number;
};
type PublicBayReference = {
  activity_kind?: PublicBayActivityKind;
  review_failure?: PublicReviewFailure;
  queue_disposition?: "parked_exhausted" | "parked" | "retry_scheduled";
  repository: string;
  item_number: number;
  stage: (typeof PUBLIC_BAY_STAGES)[number];
  source: "queue" | "live";
  legacy_batch_path: boolean;
  timing?: {
    kind: "queue" | "run";
    started_at: string;
  };
  action?: PublicBayAction;
};

function publicBayActionId(value) {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= PUBLIC_BAY_ACTION_ID_LIMIT
    ? value
    : null;
}

function publicBayActionStatus(value) {
  const status = String(value || "")
    .trim()
    .toLowerCase();
  if (["queued", "pending", "waiting", "requested"].includes(status)) return "queued" as const;
  if (["in_progress", "running"].includes(status)) return "in_progress" as const;
  if (status === "completed") return "completed" as const;
  return null;
}

function publicBayActionConclusion(value) {
  if (value === null || value === undefined || value === "") return null;
  const conclusion = String(value).trim().toLowerCase();
  return PUBLIC_BAY_ACTION_CONCLUSIONS.has(conclusion) ? conclusion : undefined;
}

function publicBayStepKind(value) {
  const name = String(value || "")
    .slice(0, 256)
    .trim()
    .toLowerCase();
  if (/post .*checkout|cleanup|clean up|tear down|stop (?:containers?|services?)/.test(name)) {
    return "cleanup";
  }
  if (/checkout|check out/.test(name)) return "checkout";
  if (/pnpm|npm|node|dependency|dependencies|install|hydrate|cache/.test(name)) {
    return "dependencies";
  }
  if (/claim|lease|admission|reserve/.test(name)) return "lease";
  if (/apply|merge|close|route|release/.test(name)) return "apply";
  if (/publish|upload|artifact|comment|report/.test(name)) return "publish";
  if (/final|complete|conclude|summary/.test(name)) return "finalize";
  if (/proof|verify|verification|attest/.test(name)) return "proof";
  if (/test|lint|format|build|check|validate/.test(name)) return "test";
  if (/review|codex|analyse|analyze|inspect/.test(name)) return "review";
  if (/setup|set up|prepare|initialize|initialise/.test(name)) return "setup";
  return "workflow";
}

function publicBayActionSteps(value) {
  if (value === undefined) return { complete: false, steps: [] as PublicBayActionStep[] };
  if (!Array.isArray(value) || value.length > PUBLIC_BAY_ACTION_STEP_LIMIT) {
    return { complete: false, steps: [] as PublicBayActionStep[] };
  }
  const steps: PublicBayActionStep[] = [];
  const seen = new Set<number>();
  for (const entry of value) {
    const step = objectValue(entry);
    const sequence = publicBayActionId(step.sequence ?? step.number);
    const status = publicBayActionStatus(step.status);
    const conclusion = publicBayActionConclusion(step.conclusion);
    const projectedKind = typeof step.kind === "string" ? step.kind : publicBayStepKind(step.name);
    if (
      sequence === null ||
      sequence > 1_000 ||
      seen.has(sequence) ||
      !status ||
      conclusion === undefined ||
      !PUBLIC_BAY_STEP_KINDS.has(projectedKind)
    ) {
      return { complete: false, steps: [] as PublicBayActionStep[] };
    }
    seen.add(sequence);
    steps.push({ sequence, kind: projectedKind, status, conclusion });
  }
  steps.sort((left, right) => left.sequence - right.sequence);
  return { complete: true, steps };
}

function publicBayProjectedAction(value, allowedRepositories: ReadonlySet<string>) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = objectValue(value);
  const repository = String(source.repository || "")
    .trim()
    .toLowerCase();
  const runId = publicBayActionId(source.run_id);
  const jobId = source.job_id === undefined ? undefined : publicBayActionId(source.job_id);
  const status = publicBayActionStatus(source.status);
  const startedAt = source.started_at === null ? null : publicTimestamp(source.started_at);
  const steps = publicBayActionSteps(source.steps);
  if (
    !PUBLIC_BAY_REPOSITORY_PATTERN.test(repository) ||
    !allowedRepositories.has(repository) ||
    runId === null ||
    jobId === null ||
    !status ||
    (source.started_at !== null && startedAt === null) ||
    typeof source.steps_complete !== "boolean" ||
    (source.steps_complete && !steps.complete) ||
    (!source.steps_complete && Array.isArray(source.steps) && source.steps.length > 0)
  ) {
    return null;
  }
  return {
    repository,
    run_id: runId,
    ...(jobId === undefined ? {} : { job_id: jobId }),
    status,
    started_at: startedAt,
    steps_complete: source.steps_complete && steps.complete,
    steps: source.steps_complete && steps.complete ? steps.steps : [],
  } satisfies PublicBayAction;
}

function githubActionUrl(value, kind: "run" | "job") {
  if (typeof value !== "string" || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "github.com" ||
      url.username ||
      url.password ||
      url.hash
    ) {
      return null;
    }
    if (kind === "run" && url.search) return null;
    if (kind === "job" && url.search && url.search !== "?check_suite_focus=true") return null;
    if (kind === "run") {
      const match = url.pathname.match(
        /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)\/?$/,
      );
      const id = match ? publicBayActionId(Number(match[3])) : null;
      return !match || id === null
        ? null
        : { repository: `${match[1]}/${match[2]}`.toLowerCase(), id };
    }
    const actionJob = url.pathname.match(
      /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)\/job\/(\d+)\/?$/,
    );
    if (actionJob) {
      const runId = publicBayActionId(Number(actionJob[3]));
      const id = publicBayActionId(Number(actionJob[4]));
      return runId === null || id === null
        ? null
        : {
            repository: `${actionJob[1]}/${actionJob[2]}`.toLowerCase(),
            run_id: runId,
            id,
          };
    }
    const legacyJob = url.pathname.match(
      /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/runs\/(\d+)\/?$/,
    );
    const id = legacyJob ? publicBayActionId(Number(legacyJob[3])) : null;
    return !legacyJob || id === null
      ? null
      : { repository: `${legacyJob[1]}/${legacyJob[2]}`.toLowerCase(), id };
  } catch {
    return null;
  }
}

function publicBayActionFromWorker(value, allowedRepositories: ReadonlySet<string>) {
  const source = objectValue(value);
  if (source.action !== undefined)
    return publicBayProjectedAction(source.action, allowedRepositories);
  const run = githubActionUrl(source.run_url, "run");
  const job = githubActionUrl(source.job_url, "job");
  const runId = publicBayActionId(source.run_id);
  const jobId = publicBayActionId(source.job_id ?? source.id);
  const repository = run?.repository || job?.repository || "";
  const status = publicBayActionStatus(source.status);
  const startedAt = publicTimestamp(source.started_at);
  if (
    !repository ||
    !allowedRepositories.has(repository) ||
    runId === null ||
    !status ||
    (source.started_at !== null && source.started_at !== undefined && startedAt === null) ||
    (run && (run.repository !== repository || run.id !== runId)) ||
    (job && job.repository !== repository) ||
    (job && "run_id" in job && job.run_id !== runId) ||
    (job && jobId !== null && job.id !== jobId) ||
    (!run && !job)
  ) {
    return null;
  }
  const steps = publicBayActionSteps(source.steps);
  return {
    repository,
    run_id: runId,
    ...(job ? { job_id: job.id } : {}),
    status,
    started_at: startedAt,
    steps_complete: steps.complete,
    steps: steps.complete ? steps.steps : [],
  } satisfies PublicBayAction;
}

function publicBayReference(
  value,
  allowedRepositories: ReadonlySet<string>,
  fallbackSource?: "queue" | "live",
) {
  const source = objectValue(value);
  const repository = typeof source.repository === "string" ? source.repository.trim() : "";
  const itemNumber = source.item_number;
  const stage = typeof source.stage === "string" ? source.stage : "";
  const referenceSource =
    typeof source.source === "string" && PUBLIC_BAY_REFERENCE_SOURCES.has(source.source)
      ? source.source
      : fallbackSource;
  const legacyBatchPath = source.legacy_batch_path;
  if (
    !PUBLIC_BAY_REPOSITORY_PATTERN.test(repository) ||
    typeof itemNumber !== "number" ||
    !Number.isSafeInteger(itemNumber) ||
    itemNumber <= 0 ||
    itemNumber > PUBLIC_BAY_ITEM_NUMBER_LIMIT ||
    !PUBLIC_BAY_STAGE_SET.has(stage) ||
    !referenceSource ||
    (legacyBatchPath !== undefined && typeof legacyBatchPath !== "boolean")
  ) {
    return null;
  }
  const canonicalRepository = repository.toLowerCase();
  if (!allowedRepositories.has(canonicalRepository)) return undefined;
  const action = publicBayProjectedAction(source.action, allowedRepositories);
  const disposition =
    referenceSource === "queue" &&
    ["parked_exhausted", "parked", "retry_scheduled"].includes(source.queue_disposition)
      ? (source.queue_disposition as PublicBayReference["queue_disposition"])
      : undefined;
  const reviewFailure =
    referenceSource === "queue" ? normalizePublicReviewFailure(source.review_failure) : null;
  const activityKind =
    referenceSource === "live" ? normalizePublicBayActivityKind(source.activity_kind) : undefined;
  const projectedTiming = objectValue(source.timing);
  const explicitTimingKind = String(projectedTiming.kind || "");
  const explicitTimingStartedAt = publicTimestamp(projectedTiming.started_at);
  const inferredQueueStartedAt =
    referenceSource === "queue" ? publicTimestamp(source.created_at) : null;
  const timing = projectedTiming.kind
    ? explicitTimingKind === (referenceSource === "queue" ? "queue" : "run") &&
      explicitTimingStartedAt
      ? { kind: explicitTimingKind as "queue" | "run", started_at: explicitTimingStartedAt }
      : null
    : inferredQueueStartedAt
      ? { kind: "queue" as const, started_at: inferredQueueStartedAt }
      : referenceSource === "live" && action?.started_at
        ? { kind: "run" as const, started_at: action.started_at }
        : undefined;
  if (timing === null) return null;
  return {
    repository: canonicalRepository,
    item_number: itemNumber,
    stage: stage as (typeof PUBLIC_BAY_STAGES)[number],
    source: referenceSource,
    ...(disposition ? { queue_disposition: disposition } : {}),
    ...(reviewFailure ? { review_failure: reviewFailure } : {}),
    ...(activityKind ? { activity_kind: activityKind } : {}),
    legacy_batch_path: legacyBatchPath === true,
    ...(timing ? { timing } : {}),
    ...(action ? { action } : {}),
  };
}

function publicBayReferences(
  value,
  limit,
  allowedRepositories: ReadonlySet<string>,
  fallbackSource?: "queue" | "live",
) {
  if (!Array.isArray(value) || value.length > limit) return [];
  const references: PublicBayReference[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const reference = publicBayReference(entry, allowedRepositories, fallbackSource);
    if (reference === null) return [];
    if (reference === undefined) continue;
    const key = `${reference.source}:${reference.legacy_batch_path ? "legacy" : "direct"}:${reference.repository}#${reference.item_number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(reference);
  }
  return references;
}

function publicBayActivity(value, allowedRepositories: ReadonlySet<string>) {
  const source = objectValue(value);
  if (source.complete !== true) {
    return {
      complete: false,
      queue_stages: null,
      live_stages: null,
      queue_legacy_batch_stages: null,
      live_legacy_batch_stages: null,
      total: null,
    };
  }
  const queueStages = publicBayStageCounts(source.queue_stages, true);
  const liveStages = publicBayStageCounts(source.live_stages, true);
  const queueLegacyBatchStages = Object.prototype.hasOwnProperty.call(
    source,
    "queue_legacy_batch_stages",
  )
    ? publicBayStageCounts(source.queue_legacy_batch_stages, true)
    : emptyPublicBayStageCounts();
  const liveLegacyBatchStages = Object.prototype.hasOwnProperty.call(
    source,
    "live_legacy_batch_stages",
  )
    ? publicBayStageCounts(source.live_legacy_batch_stages, true)
    : emptyPublicBayStageCounts();
  const total = typeof source.total === "number" ? source.total : Number.NaN;
  const expected =
    queueStages && liveStages
      ? PUBLIC_BAY_STAGES.reduce((sum, stage) => sum + queueStages[stage] + liveStages[stage], 0)
      : -1;
  if (
    !queueStages ||
    !liveStages ||
    !queueLegacyBatchStages ||
    !liveLegacyBatchStages ||
    !Number.isSafeInteger(total) ||
    total !== expected ||
    PUBLIC_BAY_STAGES.some(
      (stage) =>
        queueLegacyBatchStages[stage] > queueStages[stage] ||
        liveLegacyBatchStages[stage] > liveStages[stage],
    )
  ) {
    return {
      complete: false,
      queue_stages: null,
      live_stages: null,
      queue_legacy_batch_stages: null,
      live_legacy_batch_stages: null,
      total: null,
    };
  }
  const result = {
    complete: true,
    queue_stages: queueStages,
    live_stages: liveStages,
    queue_legacy_batch_stages: queueLegacyBatchStages,
    live_legacy_batch_stages: liveLegacyBatchStages,
    total,
  };
  const items = publicBayReferences(
    source.items,
    PUBLIC_BAY_ACTIVITY_REFERENCE_LIMIT,
    allowedRepositories,
  );
  return items.length ? { ...result, items } : result;
}

function publicBayProjectionValue(value, allowedRepositories: ReadonlySet<string> = new Set()) {
  const source = objectValue(value);
  const stages = publicBayStageCounts(source.stages, true);
  const legacyBatchStages = Object.prototype.hasOwnProperty.call(source, "legacy_batch_stages")
    ? publicBayStageCounts(source.legacy_batch_stages, true)
    : emptyPublicBayStageCounts();
  const sampleLimit = typeof source.sample_limit === "number" ? source.sample_limit : Number.NaN;
  const total = typeof source.total === "number" ? source.total : Number.NaN;
  const expectedTotal = stages
    ? PUBLIC_BAY_STAGES.reduce((sum, stage) => sum + stages[stage], 0)
    : -1;
  const complete =
    source.complete === true &&
    sampleLimit === 24 &&
    stages !== null &&
    legacyBatchStages !== null &&
    !PUBLIC_BAY_STAGES.some((stage) => legacyBatchStages[stage] > stages[stage]) &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    total <= 10_000 &&
    total === expectedTotal;
  const hasActivity = Object.prototype.hasOwnProperty.call(source, "activity");
  if (!complete) {
    return {
      complete: false,
      activity: {
        complete: false,
        queue_stages: null,
        live_stages: null,
        queue_legacy_batch_stages: null,
        live_legacy_batch_stages: null,
        total: null,
      },
    };
  }
  const result = {
    complete: true,
    sample_limit: sampleLimit,
    total,
    stages,
    legacy_batch_stages: legacyBatchStages,
    activity: hasActivity
      ? publicBayActivity(source.activity, allowedRepositories)
      : {
          complete: false,
          queue_stages: null,
          live_stages: null,
          queue_legacy_batch_stages: null,
          live_legacy_batch_stages: null,
          total: null,
        },
  };
  const items = publicBayReferences(
    source.items,
    PUBLIC_BAY_QUEUE_REFERENCE_LIMIT,
    allowedRepositories,
    "queue",
  );
  return items.length ? { ...result, items } : result;
}

function composePublicBayActivity(
  projection,
  activeTargets,
  allowedRepositories: ReadonlySet<string>,
) {
  if (objectValue(projection).complete !== true || !activeTargets.complete) {
    return {
      complete: false,
      queue_stages: null,
      live_stages: null,
      queue_legacy_batch_stages: null,
      live_legacy_batch_stages: null,
      total: null,
    };
  }
  const stages = publicBayStageCounts(objectValue(projection).stages, true);
  const overlaps = publicBayStageCounts(objectValue(projection).active_overlaps, true);
  const liveStages = publicBayStageCounts(activeTargets.stages, true);
  const legacyBatchStages =
    publicBayStageCounts(objectValue(projection).legacy_batch_stages, true) ??
    emptyPublicBayStageCounts();
  const legacyBatchOverlaps =
    publicBayStageCounts(objectValue(projection).legacy_batch_active_overlaps, true) ??
    emptyPublicBayStageCounts();
  const liveLegacyBatchStages = publicBayStageCounts(activeTargets.legacyBatchStages, true);
  if (!stages || !overlaps || !liveStages || !liveLegacyBatchStages) {
    return {
      complete: false,
      queue_stages: null,
      live_stages: null,
      queue_legacy_batch_stages: null,
      live_legacy_batch_stages: null,
      total: null,
    };
  }
  const queueStages = {} as Record<(typeof PUBLIC_BAY_STAGES)[number], number>;
  const queueLegacyBatchStages = {} as Record<(typeof PUBLIC_BAY_STAGES)[number], number>;
  for (const stage of PUBLIC_BAY_STAGES) {
    if (
      overlaps[stage] > stages[stage] ||
      legacyBatchOverlaps[stage] > legacyBatchStages[stage] ||
      legacyBatchStages[stage] > stages[stage] ||
      liveLegacyBatchStages[stage] > liveStages[stage]
    ) {
      return {
        complete: false,
        queue_stages: null,
        live_stages: null,
        queue_legacy_batch_stages: null,
        live_legacy_batch_stages: null,
        total: null,
      };
    }
    queueStages[stage] = stages[stage] - overlaps[stage];
    queueLegacyBatchStages[stage] = legacyBatchStages[stage] - legacyBatchOverlaps[stage];
  }
  const total = PUBLIC_BAY_STAGES.reduce(
    (sum, stage) => sum + queueStages[stage] + liveStages[stage],
    0,
  );
  const activeKeys = new Set(activeTargets.keys);
  const activeLegacyKeys = new Set(activeTargets.legacyKeys);
  const queueItems = publicBayReferences(
    objectValue(projection).items,
    PUBLIC_BAY_QUEUE_REFERENCE_LIMIT,
    allowedRepositories,
    "queue",
  ).filter((item) => {
    const itemKey = `${item.repository}#${item.item_number}`;
    return item.legacy_batch_path ? !activeLegacyKeys.has(itemKey) : !activeKeys.has(itemKey);
  });
  const liveItems = publicBayReferences(activeTargets.items, 100, allowedRepositories, "live");
  const items = [...liveItems, ...queueItems]
    .sort(
      (left, right) =>
        Number(left.legacy_batch_path) - Number(right.legacy_batch_path) ||
        Number(left.source === "queue") - Number(right.source === "queue"),
    )
    .slice(0, PUBLIC_BAY_ACTIVITY_REFERENCE_LIMIT);
  return {
    complete: true,
    queue_stages: queueStages,
    live_stages: liveStages,
    queue_legacy_batch_stages: queueLegacyBatchStages,
    live_legacy_batch_stages: liveLegacyBatchStages,
    total,
    ...(items.length ? { items } : {}),
  };
}

export function composePublicBayActivityForTest(projection, activeTargets) {
  return composePublicBayActivity(
    projection,
    activeTargets,
    new Set(["openclaw/openclaw", "openclaw/clawsweeper"]),
  );
}

function publicWorkerBayStage(value): (typeof PUBLIC_BAY_STAGES)[number] | undefined {
  const worker = objectValue(value);
  const boundedText = (input) =>
    String(input || "")
      .slice(0, 256)
      .trim()
      .toLowerCase();
  const status = boundedText(worker.status);
  const step = boundedText(worker.current_step);
  const existingStage = boundedText(worker.stage);
  const mode = boundedText(worker.mode);
  const name = boundedText(worker.name);
  const workflowTitle = boundedText(worker.workflow_title);
  const stepHistory = (Array.isArray(worker.steps) ? worker.steps : [])
    .slice(0, 100)
    .map((item) => boundedText(objectValue(item).name))
    .filter(Boolean)
    .join(" ");
  const hasClassifierText = Boolean(name || workflowTitle || step || stepHistory);
  if (!hasClassifierText && PUBLIC_BAY_STAGE_SET.has(existingStage)) {
    return existingStage as (typeof PUBLIC_BAY_STAGES)[number];
  }

  const publishingRun =
    /publish (?:exact )?review (?:artifacts?|batch)|claim durable exact review publication|claim one durable publication batch|finalize healthy members under a fenced heartbeat|apply review artifacts|publish review artifact action ledger|commit review records|publish event result and apply safe close|complete durable exact review publication/.test(
      [name, workflowTitle, stepHistory].join(" "),
    );
  if (publishingRun) {
    if (
      /finalize healthy members under a fenced heartbeat|sync selected review comments|dispatch selected safe close proposals to isolated apply|continue sweep|publish event result and apply safe close|queue deferred exact verdict router|queue fresh review after source drift|release terminal review leases|confirm terminal item remains closed|mark re-review complete|react to target item completion|release superseded or unsuccessful publisher-owned review lease|complete durable exact review publication|mark active lease retry waiting|fail unsuccessful exact review publication/.test(
        step,
      )
    ) {
      return "applying";
    }
    return "publishing";
  }
  if (["queued", "waiting", "requested", "pending"].includes(status)) return "arriving";
  if (
    /setup-state|state token|publish|route|queue deferred|release|confirm terminal|mark .* complete|commit .* ledger|retry waiting|react .* completion|fail unsuccessful|complete .* lease/.test(
      step,
    )
  ) {
    return "applying";
  }
  if (
    /set up job|setup-pnpm|setup-codex|checkout|check out|cache|claim .* lease|resolve .* payload|create target .* token|check live target|mark .* in progress|react .* review start/.test(
      step,
    )
  ) {
    return "setting-up";
  }
  if (/review|codex|inspect|analyse|analyze|assist/.test(step)) return "reviewing";
  if (/repair|fix|rebase|validat|test/.test(step)) return "repairing";
  if (/apply|publish|merge|close|comment|route|release|complete/.test(step)) return "applying";
  if (PUBLIC_BAY_STAGE_SET.has(existingStage)) {
    return existingStage as (typeof PUBLIC_BAY_STAGES)[number];
  }
  const fallback = `${existingStage} ${mode} ${name}`;
  if (/repair|fix|rebase/.test(fallback)) return "repairing";
  if (/apply|publish|merge|close|automerge/.test(fallback)) return "applying";
  if (/review|codex|assist/.test(fallback)) return "reviewing";
  return undefined;
}

function publicWorkerLegacyBatchPath(value): boolean {
  const worker = objectValue(value);
  const steps = Array.isArray(worker.steps) ? worker.steps.slice(0, 100) : [];
  const directLifecycleRecovery = steps
    .flatMap((value) => {
      const step = objectValue(value);
      const status = String(step.status || "").toLowerCase();
      const conclusion = String(step.conclusion || "").toLowerCase();
      return status === "completed" && conclusion === "success" ? [step.name] : [];
    })
    .some((name) => /replay committed direct lifecycle handoff/i.test(String(name || "")));
  if (directLifecycleRecovery) return false;
  const ranAutomaticProof = steps.some((value) => {
    const step = objectValue(value);
    const name = String(step.name || "")
      .slice(0, 256)
      .toLowerCase();
    const status = String(step.status || "").toLowerCase();
    const conclusion = String(step.conclusion || "").toLowerCase();
    return (
      /(?:inspect|execute|fold) (?:exact review |review |exact )?live proof|live-proof/.test(
        name,
      ) &&
      (status === "in_progress" || (status === "completed" && conclusion !== "skipped"))
    );
  });
  if (ranAutomaticProof) return true;
  const jobName = String(worker.name || worker.job_name || "")
    .slice(0, 256)
    .trim()
    .toLowerCase();
  const workflowTitle = String(worker.workflow_title || "")
    .slice(0, 256)
    .trim()
    .toLowerCase();
  return (
    /^review shard(?:\b|\s)/.test(jobName) ||
    jobName === "publish review artifacts" ||
    jobName === "publish exact review artifact" ||
    /publish exact review batch/.test(`${jobName} ${workflowTitle}`)
  );
}

export function publicWorkerLegacyBatchPathForTest(value): boolean {
  return publicWorkerLegacyBatchPath(value);
}

function publicWorkerTargetKeys(value) {
  const worker = objectValue(value);
  const hasNumberList = Object.prototype.hasOwnProperty.call(worker, "item_numbers");
  const hasScalarNumber =
    Object.prototype.hasOwnProperty.call(worker, "item_number") && worker.item_number !== null;
  if (!hasNumberList && !hasScalarNumber) return { complete: false, keys: [] as string[] };
  if (hasNumberList && !Array.isArray(worker.item_numbers)) {
    return { complete: false, keys: [] as string[] };
  }
  if (
    Object.prototype.hasOwnProperty.call(worker, "target_items") &&
    !Array.isArray(worker.target_items)
  ) {
    return { complete: false, keys: [] as string[] };
  }
  const listedNumbers = Array.isArray(worker.item_numbers) ? worker.item_numbers : [];
  const scalarNumber = hasScalarNumber ? worker.item_number : null;
  const targetItems = Array.isArray(worker.target_items) ? worker.target_items : [];
  if (listedNumbers.length > 100 || targetItems.length > 100) {
    return { complete: false, keys: [] as string[] };
  }
  if (
    listedNumbers.some(
      (number) => typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0,
    ) ||
    (hasScalarNumber &&
      (typeof scalarNumber !== "number" ||
        !Number.isSafeInteger(scalarNumber) ||
        Number(scalarNumber) <= 0))
  ) {
    return { complete: false, keys: [] as string[] };
  }
  if (
    hasScalarNumber &&
    hasNumberList &&
    (listedNumbers.length === 0 || !listedNumbers.includes(scalarNumber))
  ) {
    return { complete: false, keys: [] as string[] };
  }
  const numbers = hasNumberList ? listedNumbers : hasScalarNumber ? [scalarNumber as number] : [];
  if (targetItems.length > 0 && numbers.length === 0) {
    return { complete: false, keys: [] as string[] };
  }
  const workerRepository =
    worker.repository === null || worker.repository === undefined
      ? ""
      : String(worker.repository).trim();
  if (workerRepository && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(workerRepository)) {
    return { complete: false, keys: [] as string[] };
  }
  const targetByNumber = new Map<number, string>();
  for (const value of targetItems) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { complete: false, keys: [] as string[] };
    }
    const target = objectValue(value);
    const number = target.number;
    const repository = String(target.repository || "").trim();
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !numbers.includes(number) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      (workerRepository && repository.toLowerCase() !== workerRepository.toLowerCase())
    ) {
      return { complete: false, keys: [] as string[] };
    }
    const previous = targetByNumber.get(number);
    if (previous && previous.toLowerCase() !== repository.toLowerCase()) {
      return { complete: false, keys: [] as string[] };
    }
    targetByNumber.set(number, repository);
  }
  const keys = new Set<string>();
  for (const number of numbers) {
    const repository = workerRepository || targetByNumber.get(number) || "";
    if (!repository) return { complete: false, keys: [] as string[] };
    keys.add(`${repository.toLowerCase()}#${number}`);
  }
  return { complete: true, keys: [...keys] };
}

function publicBayActiveTargets(
  workers,
  producerComplete = false,
  allowedRepositories: ReadonlySet<string> = new Set(),
) {
  const workerList = Array.isArray(workers) ? workers : [];
  let complete = producerComplete === true && Array.isArray(workers) && workerList.length <= 100;
  const selected = new Map<
    string,
    {
      itemKey: string;
      stage: (typeof PUBLIC_BAY_STAGES)[number];
      startedAt: number;
      action: PublicBayAction | null;
      activityKind?: PublicBayActivityKind;
      legacyBatchPath: boolean;
    }
  >();
  for (const worker of workerList.slice(0, 100)) {
    if (!worker || typeof worker !== "object" || Array.isArray(worker)) {
      complete = false;
      continue;
    }
    const record = objectValue(worker);
    const targets = publicWorkerTargetKeys(record);
    if (!targets.complete) complete = false;
    const stage = publicWorkerBayStage(worker);
    if (!stage) {
      complete = false;
      continue;
    }
    const startedAt = Date.parse(String(record.started_at || ""));
    const action = publicBayActionFromWorker(record, allowedRepositories);
    const activityKind = publicBayActivityKind(record);
    const legacyBatchPath = publicWorkerLegacyBatchPath(record);
    if (!Number.isFinite(startedAt)) complete = false;
    for (const itemKey of targets.keys) {
      const pathKey = `${legacyBatchPath ? "legacy" : "direct"}:${itemKey}`;
      const previous = selected.get(pathKey);
      if (
        !previous ||
        startedAt > previous.startedAt ||
        (startedAt === previous.startedAt &&
          PUBLIC_BAY_STAGES.indexOf(stage as (typeof PUBLIC_BAY_STAGES)[number]) >
            PUBLIC_BAY_STAGES.indexOf(previous.stage as (typeof PUBLIC_BAY_STAGES)[number]))
      ) {
        selected.set(pathKey, {
          itemKey,
          stage,
          startedAt: Number.isFinite(startedAt) ? startedAt : 0,
          action,
          ...(activityKind ? { activityKind } : {}),
          legacyBatchPath,
        });
      }
    }
  }
  if (selected.size > 100) complete = false;
  const counts = Object.fromEntries(PUBLIC_BAY_STAGES.map((stage) => [stage, 0])) as Record<
    (typeof PUBLIC_BAY_STAGES)[number],
    number
  >;
  const legacyBatchStages = emptyPublicBayStageCounts();
  for (const { stage, legacyBatchPath } of selected.values()) {
    counts[stage] += 1;
    if (legacyBatchPath) legacyBatchStages[stage] += 1;
  }
  const selectedItems = [...selected.values()].slice(0, 100);
  const keys = [
    ...new Set(selectedItems.filter((item) => !item.legacyBatchPath).map((item) => item.itemKey)),
  ];
  const legacyKeys = [
    ...new Set(selectedItems.filter((item) => item.legacyBatchPath).map((item) => item.itemKey)),
  ];
  const items = selectedItems.flatMap((selectedItem) => {
    const match = selectedItem.itemKey.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
    if (!match) return [];
    return [
      {
        repository: match[1],
        item_number: Number(match[2]),
        stage: selectedItem.stage,
        source: "live" as const,
        ...(selectedItem.activityKind ? { activity_kind: selectedItem.activityKind } : {}),
        legacy_batch_path: selectedItem.legacyBatchPath,
        ...(selectedItem.action?.started_at
          ? { timing: { kind: "run" as const, started_at: selectedItem.action.started_at } }
          : {}),
        ...(selectedItem.action ? { action: selectedItem.action } : {}),
      },
    ];
  });
  return { complete, keys, legacyKeys, stages: counts, legacyBatchStages, items };
}

export function publicBayActiveTargetsForTest(workers) {
  return publicBayActiveTargets(
    workers,
    true,
    new Set(["openclaw/openclaw", "openclaw/clawsweeper"]),
  );
}

function unavailablePublicStatusProjection() {
  return {
    schema_version: 1,
    generated_at: "2020-01-01T00:00:00.000Z",
    public_projection_complete: false,
    source: { target_repository_count: 0 },
    fleet: {
      active_codex_jobs: 0,
      active_workflow_runs: 0,
      worker_budget: 0,
      budget_used_percent: 0,
    },
    workers: [],
    pipeline: [],
    bay: {},
    recent: {},
    operational_health: { status: "unknown" },
    diagnostics: { errors: ["telemetry_unavailable"], error_count: 1 },
    dashboard_health: { conclusion: "needs_attention", severity: "amber" },
  };
}

function verifiedPublicBayRepositories(env) {
  const repositories = String(env?.PUBLIC_BAY_REPOS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (
    repositories.length > 32 ||
    repositories.some((repository) => !PUBLIC_BAY_REPOSITORY_PATTERN.test(repository))
  ) {
    return new Set<string>();
  }
  return new Set<string>(repositories);
}

function publicBayRepositoryScope(allowedRepositories: ReadonlySet<string>) {
  return Array.from(allowedRepositories).sort().join(",");
}

export function publicStatusProjection(
  snapshot,
  allowedRepositories: ReadonlySet<string> = new Set(),
) {
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot) ||
    snapshot.schema_version !== 1 ||
    !publicTimestamp(snapshot.generated_at) ||
    snapshot.public_projection_complete === false ||
    !snapshot.fleet ||
    typeof snapshot.fleet !== "object" ||
    Array.isArray(snapshot.fleet) ||
    !Array.isArray(snapshot.workers) ||
    !Array.isArray(snapshot.pipeline) ||
    !snapshot.diagnostics ||
    typeof snapshot.diagnostics !== "object" ||
    Array.isArray(snapshot.diagnostics) ||
    !Array.isArray(snapshot.diagnostics.errors)
  ) {
    return unavailablePublicStatusProjection();
  }
  const source = objectValue(snapshot);
  const sourceWorkers = Array.isArray(source.workers) ? source.workers : null;
  const projectedWorkers = sourceWorkers?.slice(0, 100).map((worker) => {
    const stage = publicWorkerBayStage(worker);
    return { ...objectValue(worker), ...(stage ? { stage } : {}) };
  });
  const sourceBay = objectValue(source.bay);
  const derivedActiveTargets = publicBayActiveTargets(
    sourceWorkers || [],
    sourceBay.active_census_complete === true,
    allowedRepositories,
  );
  const suppliedActiveStages = publicBayStageCounts(sourceBay.active_stages, true);
  const currentProjectedCensus =
    source.public_projection_complete === true &&
    sourceBay.active_census_complete === true &&
    sourceWorkers !== null &&
    sourceWorkers.length <= 100 &&
    suppliedActiveStages !== null;
  const effectiveActiveCensusComplete = derivedActiveTargets.complete || currentProjectedCensus;
  const activeStages =
    (effectiveActiveCensusComplete ? suppliedActiveStages : null) ||
    (derivedActiveTargets.complete ? derivedActiveTargets.stages : emptyPublicBayStageCounts());
  const sourceExactReviewQueue = objectValue(source.exact_review_queue);
  const sourceBayProjection = objectValue(sourceExactReviewQueue.bay_projection);
  const hasExactReviewQueueObject =
    Boolean(source.exact_review_queue) &&
    typeof source.exact_review_queue === "object" &&
    !Array.isArray(source.exact_review_queue);
  const publicBayProjection = publicBayProjectionValue(sourceBayProjection, allowedRepositories);
  const projectionSource = {
    ...source,
    public_projection_complete: true,
    ...(projectedWorkers ? { workers: projectedWorkers } : {}),
    bay: {
      active_census_complete: effectiveActiveCensusComplete,
      active_stages: activeStages,
    },
    ...(hasExactReviewQueueObject
      ? {
          exact_review_queue: publicExactReviewQueueProjection(
            {
              ...sourceExactReviewQueue,
              bay_projection: publicBayProjection,
            },
            allowedRepositories,
          ),
        }
      : {}),
  };
  const sanitized = publicStatusValue(projectionSource, "root", 0);
  const document = objectValue(sanitized) || { schema_version: 1 };
  const diagnostics = objectValue(document.diagnostics) || {};
  const sourceDiagnostics = objectValue(projectionSource.diagnostics);
  const sourceErrors = Array.isArray(sourceDiagnostics.errors) ? sourceDiagnostics.errors : [];
  const retainedErrorCount = Number(sourceDiagnostics.error_count);
  const declaredErrorCount =
    Number.isSafeInteger(retainedErrorCount) && retainedErrorCount >= 0 && retainedErrorCount <= 20
      ? retainedErrorCount
      : 0;
  const errorCount = Math.max(declaredErrorCount, Math.min(sourceErrors.length, 20));
  document.diagnostics = {
    ...diagnostics,
    // Only producer-owned codes survive repeated projection and durable caching.
    errors: Array.from({ length: errorCount }, (_, index) =>
      publicStatusTelemetryError(sourceErrors[index]),
    ),
    error_count: errorCount,
  };
  if (hasExactReviewQueueObject) {
    // The dedicated queue projector owns its closed fields. A second generic
    // allowlist can drop reason counts and make a cached valid queue malformed.
    document.exact_review_queue = projectionSource.exact_review_queue;
  }
  if (Object.hasOwn(source, "recent_durable_publication_events")) {
    document.recent_durable_publication_events = publicRecentDurablePublicationEventsProjection(
      source.recent_durable_publication_events,
    );
  }
  return document;
}

function publicStatusValue(value, field, depth) {
  if (depth > 12) return undefined;
  if (value === null) {
    return PUBLIC_STATUS_COUNT_FIELDS.has(field) ||
      PUBLIC_STATUS_TEXT_FIELDS.has(field) ||
      PUBLIC_STATUS_TIME_FIELDS.has(field) ||
      PUBLIC_STATUS_CONTAINER_FIELDS.has(field)
      ? null
      : undefined;
  }
  if (typeof value === "boolean") {
    return PUBLIC_STATUS_BOOLEAN_FIELDS.has(field) ? value : undefined;
  }
  if (typeof value === "number") return publicStatusNumber(value, field);
  if (typeof value === "string") return publicStatusText(value, field);
  if (Array.isArray(value)) {
    if (!PUBLIC_STATUS_CONTAINER_FIELDS.has(field)) return undefined;
    return value
      .slice(0, 100)
      .map((entry) => publicStatusValue(entry, field, depth + 1))
      .filter(
        (entry) =>
          entry !== undefined &&
          !(
            field === "closed_items" &&
            entry !== null &&
            typeof entry === "object" &&
            !Array.isArray(entry) &&
            Object.keys(entry).length === 0
          ),
      );
  }
  if (!value || typeof value !== "object") return undefined;
  if (!PUBLIC_STATUS_CONTAINER_FIELDS.has(field)) return undefined;

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const next = publicStatusValue(entry, key, depth + 1);
    if (next !== undefined) result[key] = next;
  }
  return result;
}

function publicStatusNumber(value, field) {
  if (!PUBLIC_STATUS_COUNT_FIELDS.has(field) || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  if (field === "schema_version") return value === 1 ? 1 : undefined;
  if (field.endsWith("_percent")) return value <= 100 ? value : undefined;
  if (!Number.isSafeInteger(value)) return undefined;
  return value <= 1_000_000_000_000 ? value : undefined;
}

function publicStatusText(value, field) {
  const text = value.trim();
  if (PUBLIC_STATUS_TIME_FIELDS.has(field)) {
    return publicTimestamp(text) ?? undefined;
  }
  if (!PUBLIC_STATUS_TEXT_FIELDS.has(field)) return undefined;
  const normalized = text.toLowerCase();
  return PUBLIC_STATUS_TEXT_VALUES.has(normalized) ? normalized : undefined;
}

async function cachedStatusResponse(cached, cacheState, env) {
  let snapshot = null;
  try {
    snapshot = await cached.clone().json();
  } catch {
    snapshot = { schema_version: 1 };
  }
  return statusSnapshotResponse(snapshot, cacheState, env);
}

function statusSnapshotResponse(snapshot, cacheState, env) {
  const responseHeaders = new Headers();
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-clawsweeper-cache", cacheState);
  const projection = publicStatusProjection(snapshot, verifiedPublicBayRepositories(env));
  const freshness = publicStatusFreshness(
    projection.public_projection_complete === true ? snapshot : null,
    cacheState,
    numberFrom(env.CACHE_TTL_SECONDS, 60) * 1000,
  );
  return cors(
    new Response(JSON.stringify({ ...projection, freshness }, null, 2), {
      status: 200,
      headers: responseHeaders,
    }),
  );
}

export function publicStatusFreshness(
  snapshot,
  cacheState,
  maximumAgeMs = 60_000,
  now = Date.now(),
) {
  const generatedAt = publicTimestamp(snapshot?.generated_at);
  const boundedMaximumAgeMs =
    Number.isSafeInteger(maximumAgeMs) && maximumAgeMs > 0
      ? Math.min(maximumAgeMs, STALE_CACHE_TTL_SECONDS * 1000)
      : 60_000;
  if (!generatedAt || !Number.isFinite(now)) {
    return {
      state: "unavailable",
      cache_state: cacheState === "stale" || cacheState === "fresh" ? cacheState : "miss",
      generated_at: null,
      age_ms: null,
      maximum_age_ms: boundedMaximumAgeMs,
    };
  }
  const generatedAtMs = Date.parse(generatedAt);
  if (generatedAtMs > now) {
    return {
      state: "unavailable",
      cache_state: cacheState === "stale" || cacheState === "fresh" ? cacheState : "miss",
      generated_at: null,
      age_ms: null,
      maximum_age_ms: boundedMaximumAgeMs,
    };
  }
  const ageMs = now - generatedAtMs;
  return {
    state: cacheState === "stale" || ageMs > boundedMaximumAgeMs ? "stale" : "fresh",
    cache_state: cacheState === "stale" || cacheState === "fresh" ? cacheState : "miss",
    generated_at: generatedAt,
    age_ms: ageMs,
    maximum_age_ms: boundedMaximumAgeMs,
  };
}

function refreshStatus(request, env, ctx?: DashboardContext, deadline?: number) {
  const key = [
    new URL(request.url).origin,
    env.CLAWSWEEPER_REPO || "openclaw/clawsweeper",
    env.TARGET_REPOS || "openclaw/openclaw",
    env.PUBLIC_BAY_REPOS || "",
    env.CLAWSWEEPER_STATE_REPO || CLAWSWEEPER_STATE_REPO,
    env.WORKER_BUDGET || "",
    env.WORKER_DETAIL_RUN_LIMIT || "",
    env.INCLUDE_CI_STATUS || "",
    env.CACHE_TTL_SECONDS || "",
    env.STALE_CACHE_TTL_SECONDS || "",
  ].join("|");
  if (statusRefresh?.key === key) return statusRefresh.promise;

  // A follower may stop waiting independently; only this owner closes the
  // shared refresh. Its deadline includes the initiating request's cache reads.
  const collection = new StatusCollection(deadline);
  const scopedEnv = statusCollectionEnv(env, collection);
  const promise = collection
    .run("refresh", () => refreshStatusCaches(request, scopedEnv, ctx))
    .finally(() => collection.close());
  statusRefresh = { key, promise };
  const completed = promise
    .finally(() => {
      if (statusRefresh?.promise === promise) statusRefresh = null;
    })
    .catch(() => undefined);
  // The cold response can time out before this owner's timer. Keep its cleanup
  // alive so Workerd cannot leave a canceled promise in the single-flight slot.
  ctx?.waitUntil?.(completed);
  return promise;
}

async function refreshStatusCaches(request, env, ctx?: DashboardContext) {
  const ttl = numberFrom(env.CACHE_TTL_SECONDS, 60);
  const staleTtl = numberFrom(env.STALE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS);
  const allowedRepositories = verifiedPublicBayRepositories(env);
  const publicBayScope = publicBayRepositoryScope(allowedRepositories);
  const baseSnapshot = await statusSnapshot(env);
  // Queue stats and the GitHub-backed global lease are operational observations, not
  // request-specific data. Cache the composed document so a cache hit never waits on
  // those remote probes; the existing stale-while-revalidate path refreshes them safely.
  const snapshot = publicStatusProjection(
    await attachExactReviewQueueStatus(baseSnapshot, env),
    allowedRepositories,
  );
  statusCollections.get(env)?.check();
  const body = JSON.stringify(snapshot, null, 2);
  const hasErrors = Number(snapshot.diagnostics?.error_count || 0) > 0;
  const looksEmpty =
    snapshot.public_projection_complete !== true ||
    ((!Array.isArray(snapshot.pipeline) || snapshot.pipeline.length === 0) &&
      Number(snapshot.fleet?.active_workflow_runs || 0) === 0 &&
      hasErrors);
  // Final publication is best-effort and only uses a terminal, usable body.
  // Request cancellation must not leave process-global state blocking later writes.
  if (!looksEmpty) {
    // Edge caches cannot conditionally replace a body. A durable binding owns
    // both publication and reads, so an old edge PUT cannot bypass its fence.
    const writes = isDurableStatusStore(env.STATUS_STORE)
      ? [writeCachedStatusSnapshot(env.STATUS_STORE, body, publicBayScope)]
      : [
          caches.default.put(
            statusCacheRequest(request, "fresh", publicBayScope),
            new Response(body, {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": `public, max-age=${ttl}`,
              },
            }),
          ),
          caches.default.put(
            statusCacheRequest(request, "stale", publicBayScope),
            new Response(body, {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": `public, max-age=${staleTtl}`,
              },
            }),
          ),
        ];
    if (env.STATUS_STORE && !isDurableStatusStore(env.STATUS_STORE)) {
      writes.push(writeCachedStatusSnapshot(env.STATUS_STORE, body, publicBayScope));
    }
    const persistence = Promise.allSettled(writes);
    ctx?.waitUntil?.(persistence);
  }
  return { snapshot, body, looksEmpty };
}

function statusCacheRequest(request, bucket, publicBayScope) {
  const scope = publicBayScope ? encodeURIComponent(publicBayScope) : "_";
  return new Request(new URL(`/api/status-cache/v8/${scope}/${bucket}`, request.url).toString(), {
    method: "GET",
  });
}

async function triageJson(request, env, ctx) {
  return publicTriageJson({
    request,
    env,
    ctx,
    definitions: TRIAGE_VIEWS,
    snapshot: triageSnapshot,
    ttl: numberFrom(env.TRIAGE_CACHE_TTL_SECONDS, TRIAGE_CACHE_TTL_SECONDS),
    currentCacheRequest: triageCacheRequest,
    legacyCacheRequest: legacyTriageCacheRequest,
  });
}

function triageSnapshotLooksEmpty(snapshot) {
  const errors = snapshot?.diagnostics?.errors;
  const views = Array.isArray(snapshot?.views) ? snapshot.views : [];
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  const loadedItems = views.reduce(
    (total, view) => total + (Array.isArray(view.items) ? view.items.length : 0),
    0,
  );
  return !loadedItems && hasErrors;
}

function triageCacheRequest(request, bucket) {
  return new Request(new URL(`/api/triage-cache/v3/${bucket}`, request.url).toString(), {
    method: "GET",
  });
}

function legacyTriageCacheRequest(request, bucket) {
  return new Request(new URL(`/api/triage-cache/v2/${bucket}`, request.url).toString(), {
    method: "GET",
  });
}

async function prProofTriageJson(request, env, ctx) {
  return publicTriageJson({
    request,
    env,
    ctx,
    definitions: PR_PROOF_VIEWS,
    snapshot: prProofTriageSnapshot,
    ttl: numberFrom(env.PR_PROOF_TRIAGE_CACHE_TTL_SECONDS, TRIAGE_CACHE_TTL_SECONDS),
    currentCacheRequest: prProofTriageCacheRequest,
    legacyCacheRequest: legacyPrProofTriageCacheRequest,
  });
}

function prProofTriageCacheRequest(request, bucket) {
  return new Request(new URL(`/api/pr-proof-triage-cache/v2/${bucket}`, request.url).toString(), {
    method: "GET",
  });
}

function legacyPrProofTriageCacheRequest(request, bucket) {
  return new Request(new URL(`/api/pr-proof-triage-cache/v1/${bucket}`, request.url).toString(), {
    method: "GET",
  });
}

async function publicTriageJson({
  request,
  env,
  ctx,
  definitions,
  snapshot: collectSnapshot,
  ttl,
  currentCacheRequest,
  legacyCacheRequest,
}) {
  const staleTtl = numberFrom(env.STALE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS);
  const cache = caches.default;
  const fresh = await publicTriageCacheProjection(
    cache,
    request,
    "fresh",
    definitions,
    currentCacheRequest,
    legacyCacheRequest,
  );
  if (fresh) return publicTriageResponse(fresh, `public, max-age=${ttl}`);

  let source = null;
  try {
    source = await collectSnapshot(env);
  } catch {
    // Collection errors can contain source identity. The public fallback is fixed.
  }
  const projection = publicTriageProjection(source, definitions);
  const looksEmpty = !source || !projection.valid || triageSnapshotLooksEmpty(source);
  if (looksEmpty) {
    const stale = await publicTriageCacheProjection(
      cache,
      request,
      "stale",
      definitions,
      currentCacheRequest,
      legacyCacheRequest,
    );
    if (stale) return publicTriageResponse(stale, `public, max-age=${staleTtl}`);
  }
  if (!looksEmpty && projection.valid) {
    const body = JSON.stringify(projection.value, null, 2);
    ctx?.waitUntil?.(
      Promise.all([
        cache.put(
          currentCacheRequest(request, "fresh"),
          new Response(body, { headers: publicTriageHeaders(`public, max-age=${ttl}`) }),
        ),
        cache.put(
          currentCacheRequest(request, "stale"),
          new Response(body, { headers: publicTriageHeaders(`public, max-age=${staleTtl}`) }),
        ),
      ]),
    );
  }
  return publicTriageResponse(projection.value, "no-store");
}

async function publicTriageCacheProjection(
  cache,
  request,
  bucket,
  definitions,
  currentCacheRequest,
  legacyCacheRequest,
) {
  for (const cacheRequest of [currentCacheRequest, legacyCacheRequest]) {
    let cached = null;
    try {
      cached = await cache.match(cacheRequest(request, bucket));
    } catch {
      continue;
    }
    if (!cached) continue;
    const cachedValue = await cached.json().catch(() => null);
    const projection = publicTriageProjection(cachedValue, definitions);
    if (projection.valid) return projection.value;
  }
  return null;
}

function publicTriageHeaders(cacheControl) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl,
  };
}

function publicTriageResponse(value, cacheControl) {
  return cors(
    new Response(JSON.stringify(value, null, 2), {
      headers: publicTriageHeaders(cacheControl),
    }),
  );
}

async function ingestEvent(request, env) {
  const token = bearerToken(request);
  if (!env.INGEST_TOKEN || token !== env.INGEST_TOKEN) return json({ error: "unauthorized" }, 401);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "invalid_json" }, 400);
  const event = normalizeEvent(body);
  const writes = [
    prependStoredEvent(env, event),
    writeStoredJson(env, "latest-event", event, EVENT_STORE_TTL_SECONDS),
  ];
  const ci = normalizeCiStatus(body);
  if (ci) writes.push(writeCiStatus(env, ci));
  await Promise.all(writes);
  return json({ ok: true, event });
}

async function githubWebhook(request, env, ctx) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);

  const bodyText = await request.text();
  const deliveryHeaders: GithubWebhookDeliveryHeaders = {
    event: request.headers.get("x-github-event") || "",
    deliveryId: request.headers.get("x-github-delivery"),
    signature: request.headers.get("x-hub-signature-256") || "",
  };
  const signatureOk = await verifyGithubWebhookSignature({
    secret,
    signature: deliveryHeaders.signature,
    bodyText,
  });
  if (!signatureOk) return json({ error: "invalid_signature" }, 401);

  const event = deliveryHeaders.event;
  const payload = parseJsonObject(bodyText);
  if (!payload) return json({ error: "invalid_json" }, 400);
  if (event === "ping") {
    return json(
      {
        ok: true,
        event: "ping",
        delivery: deliveryHeaders.deliveryId || null,
      },
      202,
    );
  }

  const targetRepo = String(objectValue(payload.repository).full_name || "");
  const eligibility = await hostedTargetEligibility(env, targetRepo);
  if (eligibility.outcome === "terminal") {
    return json({ ok: true, accepted: false, reason: "target not eligible" }, 202);
  }
  if (eligibility.outcome === "retryable") {
    return hostedTargetProbeResponse({
      outcome: "retryable",
      ...(eligibility.retryAt ? { retryAt: eligibility.retryAt } : {}),
    });
  }

  const decision = classifyGithubWebhook({ event, payload, hostedTargetEligible: true });
  if (decision.accepted === false) {
    return json({ ok: true, accepted: false, reason: decision.reason }, 202);
  }

  const admission = await workerHostedTargetVisibilityAdmission(env, targetRepo);
  if (admission.outcome === "terminal") {
    return json({ ok: true, accepted: false, reason: "private target unsupported" }, 202);
  }
  if (admission.outcome === "retryable") {
    return hostedTargetProbeResponse(admission);
  }

  // Metadata classification must not inherit maintainer opt-in or full-review admission.
  // Only source-text lifecycle events are relevant; our own label writes cannot loop.
  if (
    event === "pull_request" &&
    decision.type === "item" &&
    ["opened", "reopened", "edited", "ready_for_review"].includes(decision.sourceAction)
  ) {
    const source = objectValue(payload.pull_request);
    const labels = Array.isArray(source.labels) ? source.labels : [];
    if (
      source.state === "open" &&
      source.locked !== true &&
      !labels.some((label) => /^p[0-3]$/i.test(String(objectValue(label).name || "")))
    ) {
      // Keep token acquisition and dispatch off the review/webhook critical path.
      const classificationDispatch = (async () => {
        try {
          const token = await githubAuthToken(env, {
            repos: [CLAWSWEEPER_REVIEW_REPO],
            permissions: { actions: "write" },
          });
          if (!token) throw new Error("PR classification dispatch credential unavailable");
          await githubTokenJson({
            env,
            token,
            method: "POST",
            path:
              "/repos/" +
              CLAWSWEEPER_REVIEW_REPO +
              "/actions/workflows/pr-classification.yml/dispatches",
            body: {
              ref: "main",
              inputs: { target_repo: targetRepo, item_number: String(decision.itemNumber) },
            },
            errorLabel: "PR classification dispatch",
          });
        } catch {
          // Classification is advisory; its failure must not change review admission.
          console.warn("PR classification dispatch unavailable; review admission is unchanged");
        }
      })();
      ctx?.waitUntil?.(classificationDispatch);
    }
  }

  const acknowledgement = lifecycleCommandAcknowledgementFromGithubWebhook({
    event,
    payload,
    env,
    hostedTargetEligible: true,
  });
  if (acknowledgement) {
    const acknowledgementResult = await recordLifecycleCommandAcknowledgement(env, acknowledgement);
    if ("admission" in acknowledgementResult) {
      return acknowledgementResult.admission.outcome === "terminal"
        ? json({ ok: true, accepted: false, reason: "private target unsupported" }, 202)
        : hostedTargetProbeResponse(acknowledgementResult.admission);
    }
    if (!acknowledgementResult.accepted) {
      return json(
        { ok: true, accepted: false, reason: "unmatched lifecycle acknowledgement" },
        202,
      );
    }
    return json({ ok: true, accepted: false, reason: "recorded lifecycle acknowledgement" }, 202);
  }

  let readModelMaterialized = false;
  if (deliveryHeaders.deliveryId) {
    const delivery = githubWebhookReadModelDeliveryFromWebhook({
      event,
      deliveryId: deliveryHeaders.deliveryId,
      receivedAt: new Date().toISOString(),
      payload,
    });
    if (delivery) {
      try {
        await materializeGithubWebhookReadModel(env, delivery);
        readModelMaterialized = true;
      } catch {
        console.warn(
          JSON.stringify({
            event: "github_read_model_ingest_failed",
            failure: "queue_unavailable",
          }),
        );
      }
    }
  }

  if (decision.type === "activity") {
    return json(
      {
        ok: true,
        accepted: true,
        materialized: readModelMaterialized,
        event: decision.sourceEvent,
        action: decision.sourceAction,
      },
      202,
    );
  }

  if ("type" in decision && decision.type === "item") {
    const source = objectValue(payload.pull_request || payload.issue);
    if (
      await requiresVerifiedMaintainerReviewRequest(decision.targetRepo, source, async (author) =>
        githubTokenJson({
          env,
          token: stringEnv(env.GITHUB_TOKEN) || (await authorPermissionToken(env, decision)),
          path: `/repos/${decision.targetRepo}/collaborators/${author}/permission`,
          body: undefined,
          errorLabel: "author repository permission",
        }),
      )
    ) {
      if (
        ["opened", "ready_for_review"].includes(decision.sourceAction) &&
        source.draft !== true &&
        source.locked !== true &&
        source.state !== "closed"
      ) {
        await acknowledgePullRequestReceipt({ env, ctx, decision, maintainerOptIn: true }).catch(
          () => {
            console.warn("ClawSweeper maintainer opt-in reminder unavailable");
          },
        );
      }
      return json(
        { ok: true, accepted: false, reason: "maintainer review requires an explicit request" },
        202,
      );
    }
    const deliveryId = deliveryHeaders.deliveryId || "";
    let itemDecision: ExactReviewDecision & { installationId: number } = decision;
    itemDecision = await withItemContentRevision({
      event,
      payload,
      decision: itemDecision,
    });
    const ingress = await exactReviewPullRequestIngress({
      event,
      payload,
      decision: itemDecision,
    });
    const sourceAuthority =
      itemDecision.itemKind === "pull_request"
        ? await reserveExactReviewSourceAuthority(env, {
            deliveryId,
            decision: itemDecision,
            ingress,
          })
        : null;
    if (itemDecision.itemKind === "pull_request" && sourceAuthority === null) {
      return json({ error: "exact_review_queue_not_configured" }, 503);
    }
    if (sourceAuthority && "admission" in sourceAuthority) {
      return sourceAuthority.admission.outcome === "terminal"
        ? json({ ok: true, accepted: false, reason: "private target unsupported" }, 202)
        : hostedTargetProbeResponse(sourceAuthority.admission);
    }
    if (sourceAuthority && "deduped" in sourceAuthority) {
      return json({
        ok: true,
        deduped: true,
        item_key: `${itemDecision.targetRepo}#${itemDecision.itemNumber}`,
      });
    }
    const sourceAuthoritySeq =
      sourceAuthority && "sourceAuthoritySeq" in sourceAuthority
        ? sourceAuthority.sourceAuthoritySeq
        : null;
    if (itemDecision.itemKind === "pull_request") {
      try {
        const reviewAcknowledgementCommentId = await acknowledgePullRequestReceipt({
          env,
          ctx,
          decision: itemDecision,
        });
        if (reviewAcknowledgementCommentId) {
          itemDecision = { ...itemDecision, reviewAcknowledgementCommentId };
        }
        await attachExactReviewSourceAuthorityAcknowledgement(env, {
          deliveryId,
          sourceAuthoritySeq: Number(sourceAuthoritySeq),
          commentId: reviewAcknowledgementCommentId,
        });
      } catch {
        console.error("ClawSweeper pull request fast ack failed");
        return json(
          {
            ok: true,
            accepted: true,
            deferred: true,
            reason: "pull request acknowledgement deferred",
          },
          202,
        );
      }
    }
    let exactReviewDecision: ExactReviewDecision | null;
    try {
      exactReviewDecision = await bindLivePullRequestHeadAuthority({
        env,
        decision: itemDecision,
        sourceAuthoritySeq,
      });
    } catch {
      return json(
        {
          ok: true,
          accepted: true,
          deferred: true,
          reason: "pull request head verification deferred",
        },
        202,
      );
    }
    if (!exactReviewDecision) {
      await completeExactReviewSourceAuthority(
        env,
        deliveryId,
        Number(sourceAuthoritySeq),
        "mismatch",
      ).catch(() => undefined);
      return json({ ok: true, accepted: false, reason: "stale pull request head" }, 202);
    }
    const queued = await enqueueExactReview({
      env,
      deliveryId,
      decision: exactReviewDecision,
      ingress,
    });
    if (!queued) return json({ error: "exact_review_queue_not_configured" }, 503);
    if (queued instanceof Response) return queued;
    if (sourceAuthoritySeq !== null) {
      await completeExactReviewSourceAuthority(
        env,
        deliveryId,
        sourceAuthoritySeq,
        "enqueued",
      ).catch(() => undefined);
    }
    return json({ ok: true, ...queued }, 202);
  }

  return handleGithubCommentCommand(env, ctx, decision, payload, deliveryHeaders.deliveryId);
}

// Shared by signed App webhooks and OIDC intake after its live GitHub hydration.
async function handleGithubCommentCommand(
  env,
  ctx,
  commentDecision: GithubWebhookIssueCommentClassification,
  payload: GithubWebhookPayload,
  sourceDeliveryId?: string | null,
) {
  if (
    commentDecision.itemState === "open" &&
    typeof commentDecision.commentBody === "string" &&
    commentDecision.commentUpdatedAt &&
    reReviewContextFromClawSweeperComment(commentDecision.commentBody) !== null
  ) {
    const intake = directReReviewIntake({
      targetRepo: commentDecision.targetRepo,
      targetBranch: commentDecision.targetBranch,
      itemNumber: commentDecision.itemNumber,
      itemKind: commentDecision.itemKind,
      installationId: commentDecision.installationId,
      sourceCommentId: commentDecision.commentId,
      sourceCommentUpdatedAt: commentDecision.commentUpdatedAt,
      commandBodyDigest: await sha256Text(commentDecision.commentBody),
      commandOrigin: "hosted_webhook",
      additionalPrompt: directReReviewAdditionalPrompt({
        body: commentDecision.commentBody,
        maintainerAuthorized: commentDecision.maintainerAuthorized,
        author: commentDecision.commentAuthor,
        commentUrl: commentDecision.commentUrl,
      }),
    });
    const queue = exactReviewQueueStub(env);
    if (!queue) return json({ error: "exact_review_queue_not_configured" }, 503);
    const { response: intakeResponse } = await exactReviewQueueFetch(
      queue,
      "/command-intake",
      new Request("https://clawsweeper-exact-review-queue/command-intake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(intake),
      }),
    );
    return intakeResponse;
  }

  const credentials = githubAppCredentials(env);
  if (!credentials) return json({ error: "github_app_not_configured" }, 503);

  const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
  const dispatchToken = await createGithubAppTokenFor({
    env,
    appJwt,
    installationId: await githubAppInstallationId(appJwt, CLAWSWEEPER_REVIEW_REPO, env),
    label: CLAWSWEEPER_REVIEW_REPO,
    repositories: [repoName(CLAWSWEEPER_REVIEW_REPO)],
    permissions: { contents: "write" },
  });

  const targetToken = await createGithubAppTokenFor({
    env,
    appJwt,
    installationId: commentDecision.installationId,
    label: commentDecision.targetRepo,
    repositories: [repoName(commentDecision.targetRepo)],
    permissions: {
      issues: "write",
      pull_requests: "write",
    },
  });
  const requester = commentDecision.commentAuthor;
  const permission = await githubTokenJson({
    env,
    token: targetToken,
    path: `/repos/${commentDecision.targetRepo}/collaborators/${encodeURIComponent(requester)}/permission`,
    method: "GET",
    body: undefined,
    errorLabel: "command requester repository permission",
  });
  const now = Date.now();
  const access = reviewCommandAccess({
    repository: commentDecision.targetRepo,
    actor: requester,
    now,
    maxAgeMs: 0,
    repositoryPermission: {
      repository: commentDecision.targetRepo,
      actor: requester,
      value: permission,
      observedAt: new Date(now).toISOString(),
    },
  });
  if (!access.allowed)
    return json({ ok: true, accepted: false, reason: "requester_not_authorized" }, 202);
  commentDecision = { ...commentDecision, maintainerAuthorized: access.allowed };
  const statusCommentId = commentDecision.maintainerAuthorized
    ? await createFastAckCommentOnce({
        env,
        token: targetToken,
        repo: commentDecision.targetRepo,
        itemNumber: commentDecision.itemNumber,
        sourceCommentId: commentDecision.commentId,
      }).catch(() => {
        console.warn("ClawSweeper queued command acknowledgement unavailable");
        return null;
      })
    : null;
  await addIssueCommentReaction({
    env,
    token: targetToken,
    repo: commentDecision.targetRepo,
    commentId: commentDecision.commentId,
    content: "eyes",
  });
  await dispatchClawsweeperComment({
    env,
    token: dispatchToken,
    decision: commentDecision,
    statusCommentId,
    sourceDeliveryId:
      isClawSweeperReReviewCommandText(
        commandTextForClawSweeperFastAck(String(commentDecision.commentBody || "")),
      ) &&
      exactWebhookTimestamp(
        String(payload.action || "") === "edited"
          ? payload.comment?.updated_at || payload.comment?.created_at
          : payload.comment?.created_at || payload.comment?.updated_at,
      )
        ? (sourceDeliveryId ?? undefined)
        : undefined,
  });
  settleFastAckComments({
    env,
    token: targetToken,
    repo: commentDecision.targetRepo,
    itemNumber: commentDecision.itemNumber,
    sourceCommentId: commentDecision.commentId,
    delaysMs: fastAckSettleDelaysMs(env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS),
    waitUntil: ctx?.waitUntil?.bind(ctx),
  });
  return json({ ok: true, status_comment_id: statusCommentId }, 202);
}

async function workerHostedTargetVisibilityAdmission(
  env: DashboardEnv,
  targetRepo: string,
): Promise<HostedTargetAdmission> {
  const injected = env.hostedPublicTargetProbe;
  if (typeof injected === "function") {
    return normalizeHostedTargetAdmission(await injected(targetRepo));
  }
  try {
    const token = await exactReviewRepositoryToken(env, { metadata: "read" });
    return probeHostedPublicTarget(targetRepo, token, fetch, {
      apiUrl: (path) => githubApiUrl(env, path),
    });
  } catch (error) {
    return hostedTargetRetryableAdmission(error);
  }
}

async function materializeGithubWebhookReadModel(
  env: DashboardEnv,
  delivery: GithubWebhookReadModelDelivery,
): Promise<void> {
  const response = await exactReviewQueueRequest(
    env,
    "/github-read-model/ingest",
    new Request("https://clawsweeper-exact-review-queue/github-read-model/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(delivery),
    }),
  );
  if (!response.ok) {
    throw new Error(`github read-model ingest returned ${response.status}`);
  }
}

function lifecycleCommandAcknowledgementFromGithubWebhook({
  event,
  payload,
  env,
  hostedTargetEligible = false,
}) {
  if (event !== "issue_comment" || String(payload?.action || "") !== "edited") return null;
  const comment = objectValue(payload?.comment);
  if (!clawsweeperBotLogins(env).has(normalizedLogin(objectValue(comment.user).login))) return null;
  const issue = objectValue(payload?.issue);
  const repo = objectValue(payload?.repository);
  if (!isEligibleGithubWebhookRepository(repo, hostedTargetEligible)) return null;
  const canonicalRepository = String(repo.full_name || "");
  const repository = canonicalRepository.toLowerCase();
  const number = Number(issue.number);
  const body = String(comment.body || "");
  const acknowledgement = body.match(/<!--\s*clawsweeper-command-ack:(\d+)\s*-->/i);
  const status = body.match(/<!--\s*clawsweeper-command-status:(\d+):([^:\s>]+):([^:\s>]+)\s*-->/i);
  const legacyCommand = status ? legacyCommandCommentId(body, status[0]) : null;
  const sourceCommentId = Number(acknowledgement?.[1] ?? legacyCommand ?? Number.NaN);
  const completedAt = exactWebhookTimestamp(comment.updated_at || comment.created_at);
  const progress =
    /<!--\s*clawsweeper-command-progress:start\s*-->([\s\S]*?)<!--\s*clawsweeper-command-progress:end\s*-->/i.exec(
      body,
    )?.[1];
  const completed =
    /^- State:\s*(?:Complete|Superseded)\s*$/im.test(progress || "") ||
    (/- State:\s*Failed\s*$/im.test(progress || "") &&
      /- Detail:\s*(?:The review artifact was captured, but durable publication ended in a terminal failure\.|Durable publication exhausted its retry budget and was retained for operator dead-letter recovery\.|The exact review reached a durable terminal failure and needs operator attention\.)\s*$/im.test(
        progress || "",
      ));
  if (
    !repository ||
    !Number.isInteger(number) ||
    number <= 0 ||
    !Number.isSafeInteger(sourceCommentId) ||
    sourceCommentId <= 0 ||
    (status && Number(status[1]) !== number) ||
    !completedAt ||
    !completed
  ) {
    return null;
  }
  return {
    repository,
    canonical_repository: canonicalRepository,
    number,
    source_comment_id: sourceCommentId,
    completed_at: completedAt,
    completion_kind: "final_command_status",
    completion_outcome: /^- State:\s*Failed\s*$/im.test(progress || "") ? "failure" : "success",
    completion_comment_id: Number(comment.id),
    status_marker: status?.[0] ?? null,
    ...(legacyCommand !== null ? { require_exact_status_comment: true } : {}),
  };
}

function classifyGithubWebhook<const Event extends string>(
  input: GithubWebhookClassifierInput<Event>,
): GithubWebhookClassification;
function classifyGithubWebhook({
  event,
  payload,
  hostedTargetEligible,
}: GithubWebhookClassifierRuntimeInput): GithubWebhookClassification {
  const comment = classifyGithubIssueCommentWebhook({ event, payload, hostedTargetEligible });
  if (comment.accepted === true) return comment;
  if (comment.reason !== "not issue_comment") return comment;
  const item = classifyGithubItemWebhook({ event, payload, hostedTargetEligible });
  if (item.accepted === true || item.reason !== "unsupported event") return item;
  if (
    new Set([
      "pull_request_review",
      "pull_request_review_comment",
      "workflow_run",
      "workflow_job",
      "check_run",
      "check_suite",
    ]).has(event) &&
    isEligibleGithubWebhookRepository(objectValue(payload.repository), hostedTargetEligible) &&
    String(payload.action || "")
  ) {
    return {
      accepted: true,
      type: "activity",
      sourceEvent: event as GithubWebhookActivityClassification["sourceEvent"],
      sourceAction: String(payload.action),
    };
  }
  return item;
}
export type GithubWebhookClassifier = typeof classifyGithubWebhook;

function classifyGithubIssueCommentWebhook({
  event,
  payload,
  hostedTargetEligible,
}: GithubWebhookClassifierRuntimeInput):
  | GithubWebhookRejectedClassification
  | GithubWebhookIssueCommentClassification
  | GithubWebhookActivityClassification {
  if (event !== "issue_comment") return { accepted: false, reason: "not issue_comment" };
  const action = String(payload.action || "");
  if (!["created", "edited", "deleted"].includes(action))
    return { accepted: false, reason: "unsupported action" };
  const comment = objectValue(payload.comment);
  const issue = objectValue(payload.issue);
  const repo = objectValue(payload.repository);
  if (!isEligibleGithubWebhookRepository(repo, hostedTargetEligible)) {
    return { accepted: false, reason: "repository not eligible" };
  }
  const itemNumber = Number(issue.number);
  const commentId = Number(comment.id);
  if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
    return { accepted: false, reason: "missing issue number" };
  }
  if (!Number.isInteger(commentId) || commentId <= 0) {
    return { accepted: false, reason: "missing comment id" };
  }
  const commandText = commandTextForClawSweeperFastAck(String(comment.body || ""));
  if (action === "deleted" || !commandText) {
    return {
      accepted: true,
      type: "activity",
      sourceEvent: "issue_comment",
      sourceAction: action,
    };
  }
  const targetRepo = String(repo.full_name || "");
  const targetBranch = targetDefaultBranch(repo);
  const installationId = Number(objectValue(payload.installation).id);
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
    itemState: String(issue.state || "").toLowerCase(),
    commentId,
    installationId,
    sourceAction: action,
    commentAuthor: String(objectValue(comment.user).login || ""),
    commentUrl: String(comment.html_url || ""),
    maintainerAuthorized: false,
    ...(commentUpdatedAt
      ? {
          commentUpdatedAt,
          commentBody: String(comment.body || ""),
        }
      : {}),
  };
}

function exactWebhookTimestamp(value: unknown): string | null {
  const text = String(value || "").trim();
  return text && Number.isFinite(Date.parse(text)) ? text : null;
}

async function withItemContentRevision({
  event,
  payload,
  decision,
}: {
  readonly event: string;
  readonly payload: GithubWebhookBasePayload & {
    readonly issue?: GithubWebhookIssuePayload | null;
    readonly pull_request?: GithubWebhookPullRequestPayload | null;
  };
  readonly decision: ExactReviewDecision & { readonly installationId: number };
}): Promise<ExactReviewDecision & { installationId: number }> {
  const source =
    event === "pull_request" && decision.itemKind === "pull_request"
      ? objectValue(payload.pull_request)
      : event === "issues" && decision.itemKind === "issue"
        ? objectValue(payload.issue)
        : null;
  const revisionMaterial = exactReviewSourceRevisionMaterial(source);
  if (!revisionMaterial) return decision;
  return {
    ...decision,
    sourceContentRevision: await sha256Text(JSON.stringify(revisionMaterial)),
  };
}

function classifyGithubItemWebhook({
  event,
  payload,
  hostedTargetEligible,
}: GithubWebhookClassifierRuntimeInput):
  | GithubWebhookRejectedClassification
  | GithubWebhookIssueClassification
  | GithubWebhookPullRequestClassification
  | GithubWebhookActivityClassification {
  const action = String(payload.action || "");
  const repo = objectValue(payload.repository);
  if (!isEligibleGithubWebhookRepository(repo, hostedTargetEligible)) {
    return { accepted: false, reason: "repository not eligible" };
  }
  const targetRepo = String(repo.full_name || "");
  const targetBranch = targetDefaultBranch(repo);
  const installationId = Number(objectValue(payload.installation).id);

  if (event === "issues") {
    if (!GITHUB_ISSUE_LIFECYCLE_ACTIONS.has(action)) {
      return { accepted: false, reason: "unsupported action" };
    }
    const itemNumber = Number(objectValue(payload.issue).number);
    if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
      return { accepted: false, reason: "missing issue number" };
    }
    if (
      !CLAWSWEEPER_ISSUE_ITEM_ACTIONS.has(action) ||
      (action === "unlabeled" && !isReviewRequestingLabelRemoval(payload))
    ) {
      return { accepted: true, type: "activity", sourceEvent: "issues", sourceAction: action };
    }
    if (!Number.isInteger(installationId) || installationId <= 0) {
      return { accepted: false, reason: "missing installation id" };
    }
    const sourceUpdatedAt = exactWebhookTimestamp(objectValue(payload.issue).updated_at);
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
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      supersedesInProgress: ["edited", "unlocked", "unlabeled"].includes(action),
    };
  }

  if (event === "pull_request") {
    if (!GITHUB_PULL_REQUEST_LIFECYCLE_ACTIONS.has(action)) {
      return { accepted: false, reason: "unsupported action" };
    }
    const pullRequest = objectValue(payload.pull_request);
    const itemNumber = Number(pullRequest.number);
    if (!Number.isInteger(itemNumber) || itemNumber <= 0) {
      return { accepted: false, reason: "missing pull request number" };
    }
    if (
      !CLAWSWEEPER_PULL_ITEM_ACTIONS.has(action) ||
      (action === "unlabeled" && !isReviewRequestingLabelRemoval(payload))
    ) {
      return {
        accepted: true,
        type: "activity",
        sourceEvent: "pull_request",
        sourceAction: action,
      };
    }
    if (!Number.isInteger(installationId) || installationId <= 0) {
      return { accepted: false, reason: "missing installation id" };
    }
    const sourceHeadSha = String(objectValue(pullRequest.head).sha || "")
      .trim()
      .toLowerCase();
    const sourceBaseSha = String(objectValue(pullRequest.base).sha || "")
      .trim()
      .toLowerCase();
    const sourceIsDraft = pullRequest.draft;
    const sourceUpdatedAt = exactWebhookTimestamp(pullRequest.updated_at);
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
      ...(typeof sourceIsDraft === "boolean" ? { sourceIsDraft } : {}),
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      supersedesInProgress: [
        "edited",
        "synchronize",
        "ready_for_review",
        "unlocked",
        "unlabeled",
      ].includes(action),
    };
  }

  return { accepted: false, reason: "unsupported event" };
}

async function authorPermissionToken(
  env: DashboardEnv,
  decision: ExactReviewDecision & { installationId: number },
): Promise<string> {
  const credentials = githubAppCredentials(env);
  if (!credentials || !Number.isInteger(decision.installationId) || decision.installationId <= 0) {
    throw new Error("GitHub App credentials are required to read author permission");
  }
  const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
  return createGithubAppTokenFor({
    env,
    appJwt,
    installationId: decision.installationId,
    label: decision.targetRepo,
    repositories: [repoName(decision.targetRepo)],
    permissions: { metadata: "read" },
  });
}

async function bindLivePullRequestHeadAuthority({
  env,
  decision,
  sourceAuthoritySeq,
}: {
  env: DashboardEnv;
  decision: ExactReviewDecision & { installationId?: number };
  sourceAuthoritySeq: number | null;
}): Promise<ExactReviewDecision | null> {
  if (decision.itemKind !== "pull_request") return decision;
  if (!Number.isSafeInteger(sourceAuthoritySeq) || Number(sourceAuthoritySeq) <= 0) {
    throw new Error("exact-review source authority unavailable");
  }
  const sourceHeadSha = String(decision.sourceHeadSha || "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sourceHeadSha)) return null;

  let token = stringEnv(env.GITHUB_TOKEN);
  if (!token) {
    const credentials = githubAppCredentials(env);
    if (
      !credentials ||
      !Number.isInteger(decision.installationId) ||
      decision.installationId! <= 0
    ) {
      throw new Error("GitHub App credentials are required to verify a pull request head");
    }
    const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
    token = await createGithubAppTokenFor({
      env,
      appJwt,
      installationId: decision.installationId!,
      label: decision.targetRepo,
      repositories: [repoName(decision.targetRepo)],
      permissions: { pull_requests: "read" },
    });
  }
  const pull = await githubTokenJson({
    env,
    token,
    path: `/repos/${decision.targetRepo}/pulls/${decision.itemNumber}`,
    body: undefined,
    errorLabel: "live pull request head",
  });
  const liveHeadSha = String(objectValue(objectValue(pull).head).sha || "")
    .trim()
    .toLowerCase();
  if (requiresMaintainerReviewRequest(objectValue(pull)) || liveHeadSha !== sourceHeadSha) {
    return null;
  }
  return {
    ...decision,
    sourceHeadVerified: true,
    sourceAuthoritySeq: Number(sourceAuthoritySeq),
    ...(hasOversizedPullRequestExemption(objectValue(pull).labels)
      ? { sourceSizeExempt: true }
      : {}),
  };
}

async function exactReviewPullRequestIngress({
  event,
  payload,
  decision,
}: {
  readonly event: string;
  readonly payload: GithubPullRequestWebhookPayload;
  readonly decision: ExactReviewDecision;
}): Promise<ExactReviewIngress | undefined> {
  if (event !== "pull_request" || decision.itemKind !== "pull_request") return undefined;
  const pullRequest = objectValue(payload.pull_request);
  const headSha = String(objectValue(pullRequest.head).sha || "")
    .trim()
    .toLowerCase();
  const updatedAt = String(pullRequest.updated_at || "").trim();
  if (!/^[0-9a-f]{40}$/.test(headSha) || !updatedAt) return undefined;
  return {
    route: "direct_webhook" as const,
    fingerprint: await sha256Text(
      JSON.stringify({
        version: 1,
        target_repo: decision.targetRepo.toLowerCase(),
        item_number: decision.itemNumber,
        action: decision.sourceAction,
        head_sha: headSha,
        updated_at: updatedAt,
        body: typeof pullRequest.body === "string" ? pullRequest.body : "",
        label: String(objectValue(payload.label).name || ""),
      }),
    ),
  } satisfies ExactReviewIngress;
}

function isReviewRequestingLabelRemoval(payload: GithubWebhookBasePayload) {
  // Webhook senders use the REST login. A bare "clawsweeper" is a user account.
  return closeGuardRemovalRequestsReview(
    objectValue(payload.label).name,
    CLAWSWEEPER_APP_BOT_LOGINS.has(normalizedLogin(objectValue(payload.sender).login)),
  );
}

function isEligibleGithubWebhookRepository(repo, hostedTargetEligible = false) {
  const targetRepo = String(repo.full_name || "").toLowerCase();
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(targetRepo)) return false;
  if (Boolean(repo.private) || Boolean(repo.archived) || Boolean(repo.fork)) return false;
  if (repo.has_issues === false) return false;
  if (CLAWSWEEPER_WEBHOOK_DENY_REPOS.has(targetRepo)) return false;
  if (hostedTargetEligible) return true;
  const [owner] = targetRepo.split("/");
  return owner === "openclaw" || owner === "steipete";
}

function targetDefaultBranch(repo) {
  const branch = String(repo.default_branch || "main").trim() || "main";
  return /^[A-Za-z0-9_./-]+$/.test(branch) ? branch : "main";
}

function isClawsweeperGithubWebhookSender(sender) {
  const login = normalizedLogin(sender.login);
  return CLAWSWEEPER_BOT_LOGINS.has(login);
}

function exactReviewQueueNamespace(env): DurableObjectNamespace | null {
  const namespace = env.EXACT_REVIEW_QUEUE as DurableObjectNamespace | undefined;
  if (
    !namespace ||
    typeof namespace.idFromName !== "function" ||
    typeof namespace.get !== "function"
  ) {
    return null;
  }
  return namespace;
}

function exactReviewQueueStub(env): DurableObjectStub | null {
  const namespace = exactReviewQueueNamespace(env);
  return namespace ? namespace.get(namespace.idFromName(EXACT_REVIEW_QUEUE_NAME)) : null;
}

async function recordLifecycleCommandAcknowledgement(env, completion) {
  const queue = exactReviewQueueStub(env);
  if (!queue) return { accepted: true };
  const observedAt = Date.parse(String(completion.completed_at || ""));
  const targetRepo = String(completion.canonical_repository ?? completion.repository);
  const { response } = await exactReviewQueueFetch(
    queue,
    "/lifecycle/command-ack/observed",
    new Request("https://clawsweeper-exact-review-queue/lifecycle/command-ack/observed", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOSTED_TARGET_ELIGIBILITY_HEADER]: targetRepo,
      },
      body: JSON.stringify({
        canonical_target_key: `${targetRepo}#${completion.number}`,
        status_marker: completion.status_marker,
        command_comment_id: completion.source_comment_id,
        completion_comment_id: completion.completion_comment_id,
        ...(completion.require_exact_status_comment ? { require_exact_status_comment: true } : {}),
        observed_at: Number.isFinite(observedAt) ? observedAt : Date.now(),
      }),
    }),
  );
  const admission = hostedTargetAdmissionFromQueueResponse(response);
  if (admission) return { admission };
  if (!response.ok) throw new Error("lifecycle acknowledgement receipt unavailable");
  const result = objectValue(await response.json());
  return {
    accepted: result.accepted !== false,
  };
}

function hostedTargetAdmissionFromQueueResponse(response: Response): HostedTargetAdmission | null {
  if (response.status === 422) return { outcome: "terminal" };
  if (response.status !== 503) return null;
  const retryAfterSeconds = Number(response.headers.get("retry-after"));
  return {
    outcome: "retryable",
    ...(Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? { retryAt: Date.now() + retryAfterSeconds * 1_000 }
      : {}),
  };
}

async function reserveExactReviewSourceAuthority(
  env,
  {
    deliveryId,
    decision,
    ingress,
  }: {
    deliveryId: string;
    decision: ExactReviewDecision & { installationId?: number };
    ingress?: ExactReviewIngress;
  },
): Promise<
  { deduped: true } | { sourceAuthoritySeq: number } | { admission: HostedTargetAdmission } | null
> {
  const queue = exactReviewQueueStub(env);
  if (!queue) return null;
  const { response } = await exactReviewQueueFetch(
    queue,
    "/source-authority",
    new Request("https://clawsweeper-exact-review-queue/source-authority", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [HOSTED_TARGET_ELIGIBILITY_HEADER]: decision.targetRepo,
      },
      body: JSON.stringify({
        delivery_id: deliveryId,
        decision,
        ...(ingress ? { ingress } : {}),
        installation_id: decision.installationId,
        review_acknowledgement_pending: true,
      }),
    }),
  );
  const admission = hostedTargetAdmissionFromQueueResponse(response);
  if (admission) return { admission };
  const body = objectValue(await response.json().catch(() => null));
  if (!response.ok) {
    throw new Error(String(body.error || "exact-review source authority unavailable"));
  }
  if (body.deduped === true) return { deduped: true as const };
  const sourceAuthoritySeq = Number(body.source_authority_seq);
  if (!Number.isSafeInteger(sourceAuthoritySeq) || sourceAuthoritySeq <= 0) {
    throw new Error("exact-review source authority unavailable");
  }
  return { sourceAuthoritySeq };
}

async function completeExactReviewSourceAuthority(
  env,
  deliveryId: string,
  sourceAuthoritySeq: number,
  disposition: "enqueued" | "mismatch",
) {
  const queue = exactReviewQueueStub(env);
  if (!queue) throw new Error("exact-review queue not configured");
  const { response } = await exactReviewQueueFetch(
    queue,
    "/source-authority/complete",
    new Request("https://clawsweeper-exact-review-queue/source-authority/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        delivery_id: deliveryId,
        source_authority_seq: sourceAuthoritySeq,
        disposition,
      }),
    }),
  );
  if (!response.ok) {
    const body = objectValue(await response.json().catch(() => null));
    throw new Error(String(body.error || "exact-review source authority completion failed"));
  }
}

async function attachExactReviewSourceAuthorityAcknowledgement(
  env,
  {
    deliveryId,
    sourceAuthoritySeq,
    commentId,
  }: { deliveryId: string; sourceAuthoritySeq: number; commentId: number | null },
) {
  const queue = exactReviewQueueStub(env);
  if (!queue) throw new Error("exact-review queue not configured");
  const { response } = await exactReviewQueueFetch(
    queue,
    "/source-authority/review-acknowledgement",
    new Request("https://clawsweeper-exact-review-queue/source-authority/review-acknowledgement", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        delivery_id: deliveryId,
        source_authority_seq: sourceAuthoritySeq,
        ...(commentId ? { comment_id: commentId } : {}),
      }),
    }),
  );
  if (!response.ok) {
    const body = objectValue(await response.json().catch(() => null));
    throw new Error(
      String(body.error || "exact-review source authority acknowledgement unavailable"),
    );
  }
}

async function exactReviewQueueFetch(
  queue: DurableObjectStub,
  path: string,
  request?: Request,
  service: "exact_review_queue" | "github_etag_cache" = "exact_review_queue",
  traceId = newExactReviewQueueTraceId(),
) {
  const body = request ? await request.text() : undefined;
  const endpoint = exactReviewQueueEndpointTemplate(path);
  const preparedHostedTarget = request?.headers.get(HOSTED_TARGET_ELIGIBILITY_HEADER);
  const authenticatedBodyFingerprint = request?.headers.get(
    EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER,
  );
  try {
    const headers = new Headers(body ? { "content-type": "application/json" } : undefined);
    headers.set(EXACT_REVIEW_QUEUE_TRACE_HEADER, traceId);
    if (preparedHostedTarget) {
      headers.set(HOSTED_TARGET_ELIGIBILITY_HEADER, preparedHostedTarget);
    }
    if (authenticatedBodyFingerprint) {
      headers.set(EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER, authenticatedBodyFingerprint);
    }
    const response = await queue.fetch(
      new Request(`https://clawsweeper-exact-review-queue${path}`, {
        method: request?.method || "GET",
        signal: request?.signal,
        headers,
        ...(body ? { body } : {}),
      }),
    );
    if (response.status < 500) return { response, malformedServerResponse: false };
    const responseBody = await response.clone().text();
    try {
      JSON.parse(responseBody);
      console.error(`${service}_structured_server_response`, {
        trace_id: traceId,
        endpoint,
        phase: "request",
        transport: "structured_5xx",
        upstream_status: response.status,
        failure_category: "structured_server_response",
      });
      return { response, malformedServerResponse: false };
    } catch {
      console.error(`${service}_malformed_server_response`, {
        trace_id: traceId,
        endpoint,
        phase: "request",
        transport: "non_json_5xx",
        upstream_status: response.status,
        failure_category: "malformed_server_response",
      });
      return { response, malformedServerResponse: true };
    }
  } catch (error) {
    console.error(`${service}_request_failed`, {
      trace_id: traceId,
      endpoint,
      phase: "request",
      transport: "throw",
      upstream_status: null,
      ...queuePlatformFailure(error),
    });
    throw error;
  }
}

function queuePlatformFailure(error: unknown) {
  const failure = objectValue(error);
  const remote = failure.remote === true;
  const retryable = failure.retryable === true;
  const overloaded = failure.overloaded === true;
  return {
    remote,
    retryable,
    overloaded,
    failure_category: overloaded
      ? "platform_overloaded"
      : retryable
        ? "platform_retryable"
        : remote
          ? "remote_exception"
          : "request_exception",
  };
}

async function exactReviewQueueRequest(env, path, request?: Request) {
  const maintenance =
    path === "/canonical-bodies/maintenance" || path === "/read-model/compression";
  const traceId = newExactReviewQueueTraceId();
  const respond = (response: Response) => {
    if (!maintenance) return response;
    const headers = new Headers(response.headers);
    headers.set(EXACT_REVIEW_QUEUE_TRACE_HEADER, traceId);
    return new Response(response.body, { status: response.status, headers });
  };
  const queue = exactReviewQueueStub(env);
  if (!queue) return respond(json({ error: "exact_review_queue_not_configured" }, 503));
  try {
    const { response, malformedServerResponse } = await statusOperation(env, "queue", (signal) =>
      exactReviewQueueFetch(
        queue,
        path,
        signal
          ? new Request(request || `https://clawsweeper-exact-review-queue${path}`, { signal })
          : request,
        "exact_review_queue",
        traceId,
      ),
    );
    return respond(
      malformedServerResponse
        ? json(
            {
              error: "exact_review_queue_unavailable",
              ...(maintenance ? { failure_category: "malformed_server_response" } : {}),
            },
            response.status,
          )
        : response,
    );
  } catch (error) {
    // Only the authenticated maintenance owner receives closed platform metadata.
    // Remote/retryable are observations, not instructions to retry a mutation.
    return respond(
      json(
        {
          error: "exact_review_queue_unavailable",
          ...(maintenance
            ? { failure_category: queuePlatformFailure(error).failure_category }
            : {}),
        },
        500,
      ),
    );
  }
}

const PUBLIC_QUEUE_COUNT_LIMIT = 1_000_000;
const PUBLIC_SCHEDULED_FEED_RATE_LIMIT = 2_000;
const PUBLIC_QUEUE_TOTAL_LIMIT = 1_000_000_000_000;
const PUBLIC_QUEUE_BACKOFF_REASONS = [
  "dispatch_debounce",
  "dispatcher_backoff",
  "admission_retry",
  "coordination_retry",
  "throttle_retry",
  "review_retry",
  "publication_retry",
] as const;
const PUBLIC_QUEUE_PARKED_REASONS = [
  "dead_letter_capacity",
  "dispatch_rejected",
  "review_retry_exhausted",
  "source_incompatible",
  "scanner_refused",
  "direct_publication",
  "stale_revision",
  "source_drift_loop",
  "locked_conversation",
  "oversized_pull_request",
  "maintainer_request_required",
  "security_review_hold",
  "unknown",
] as const;
const PUBLIC_QUEUE_SHED_REASONS = ["backpressure", "scheduled_rate", "unattributed"] as const;
const PUBLIC_RUNAWAY_SAMPLE_LIMIT = 5;
const PUBLIC_RUNAWAY_SOURCE_SAMPLE_LIMIT = 20;
const PUBLIC_RUNAWAY_ITEM_KEY_PATTERN = /^([a-z0-9_.-]+\/[a-z0-9_.-]+)#([1-9]\d{0,9})$/;
const PUBLIC_QUEUE_RECOVERY_REASONS = [
  "claim_timeout",
  "execution_timeout",
  "workflow_cancelled",
  "workflow_failed",
] as const;

function publicQueueCount(value, maximum = PUBLIC_QUEUE_COUNT_LIMIT) {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= maximum
    ? Number(value)
    : null;
}

function publicQueueTimestamp(value) {
  if (value === null || value === undefined) return null;
  return publicTimestamp(value);
}

function publicPublicationHandoff(value) {
  const source = objectValue(value);
  const observedAt = publicQueueTimestamp(source.observed_at);
  const samples = publicQueueCount(source.sample_count);
  const retained = publicQueueCount(source.retained_batches);
  const states = [
    "idle",
    "dispatching",
    "awaiting_claim",
    "claimed",
    "dispatch_failed",
    "reservation_expired",
  ];
  const ids = ["under_1m", "1m_to_5m", "5m_to_10m", "over_10m"];
  if (
    !observedAt ||
    samples === null ||
    retained === null ||
    samples > retained ||
    !states.includes(source.dispatch_state) ||
    !Array.isArray(source.delay_buckets) ||
    source.delay_buckets.length !== ids.length
  )
    return null;
  const buckets = source.delay_buckets.map((entry, index) => {
    const bucket = objectValue(entry);
    return bucket.id === ids[index] && publicQueueCount(bucket.count) !== null
      ? { id: ids[index], count: publicQueueCount(bucket.count)! }
      : null;
  });
  if (
    buckets.some((bucket) => bucket === null) ||
    buckets.reduce((sum, bucket) => sum + (bucket?.count ?? 0), 0) !== samples
  )
    return null;
  const first = publicQueueTimestamp(source.first_claim_at);
  const last = publicQueueTimestamp(source.last_claim_at);
  const wait =
    source.dispatch_wait_seconds === null ? null : publicQueueCount(source.dispatch_wait_seconds);
  if (
    (samples > 0 && (!first || !last || first > last || last > observedAt)) ||
    (samples === 0 && (first !== null || last !== null)) ||
    (source.dispatch_state === "awaiting_claim" ? wait === null : wait !== null)
  )
    return null;
  return {
    observed_at: observedAt,
    sample_count: samples,
    retained_batches: retained,
    first_claim_at: first,
    last_claim_at: last,
    dispatch_state: source.dispatch_state,
    dispatch_wait_seconds: wait,
    delay_buckets: buckets,
  };
}

// Scheduled admission balances carry organic debt down to -burst, so they may be negative.
function publicSignedQueueCount(value, maximum = PUBLIC_SCHEDULED_FEED_RATE_LIMIT) {
  return Number.isSafeInteger(value) && Math.abs(Number(value)) <= maximum ? Number(value) : null;
}

function publicScheduledFeedLane(value) {
  const source = objectValue(value);
  const targetRate = publicQueueCount(
    source.target_rate_per_hour,
    PUBLIC_SCHEDULED_FEED_RATE_LIMIT,
  );
  const burst = publicQueueCount(source.burst, PUBLIC_SCHEDULED_FEED_RATE_LIMIT);
  const tokenBalance = publicSignedQueueCount(source.token_balance);
  if (targetRate === null || burst === null || tokenBalance === null) return null;
  return { target_rate_per_hour: targetRate, burst, token_balance: tokenBalance };
}

function publicScheduledFeedLanes(value) {
  const source = objectValue(value);
  const hotIntake = publicScheduledFeedLane(source.hot_intake);
  const normalBackfill = publicScheduledFeedLane(source.normal_backfill);
  return hotIntake && normalBackfill
    ? { hot_intake: hotIntake, normal_backfill: normalBackfill }
    : null;
}

function publicQueueCounts(value, keys: readonly string[], maximum = PUBLIC_QUEUE_COUNT_LIMIT) {
  const source = objectValue(value);
  return Object.fromEntries(keys.map((key) => [key, publicQueueCount(source[key], maximum) ?? 0]));
}

function publicQueueReasonCounts(
  value,
  keys: readonly string[],
  aliases: Record<string, string> = {},
  foldUnknown = false,
) {
  const source = objectValue(value);
  const counts = Object.fromEntries(keys.map((key) => [key, 0]));
  let complete = true;
  for (const [rawReason, rawCount] of Object.entries(source)) {
    const count = publicQueueCount(rawCount);
    const reason = aliases[rawReason] || rawReason;
    const target = keys.includes(reason)
      ? reason
      : foldUnknown && keys.includes("unknown")
        ? "unknown"
        : null;
    if (count === null || target === null) {
      complete = false;
      continue;
    }
    const combined = counts[target] + count;
    if (combined > PUBLIC_QUEUE_COUNT_LIMIT) {
      complete = false;
      continue;
    }
    counts[target] = combined;
  }
  return { counts, complete };
}

function publicExactReviewQueueLane(value) {
  const source = objectValue(value);
  const counts = [
    "pending",
    "pending_depth",
    "shed_since_reset",
    "ready",
    "backoff",
    "dispatching",
    "leased",
    "parked",
    "capacity",
    "active",
    "available_slots",
    "oldest_pending_age_seconds",
    "oldest_ready_age_seconds",
    "oldest_backoff_age_seconds",
    "enqueued_total",
    "completed_total",
    "published_total",
    "superseded_total",
    "semantic_deduped_total",
    "retried_total",
    "dead_lettered_total",
    "refreshed_total",
  ];
  const result: Record<string, unknown> = {};
  for (const key of counts) {
    const count = publicQueueCount(
      source[key],
      key.endsWith("_total") ? PUBLIC_QUEUE_TOTAL_LIMIT : PUBLIC_QUEUE_COUNT_LIMIT,
    );
    if (count !== null) result[key] = count;
  }
  for (const key of [
    "oldest_pending_at",
    "oldest_ready_at",
    "oldest_backoff_at",
    "next_attempt_at",
  ]) {
    if (Object.prototype.hasOwnProperty.call(source, key))
      result[key] = publicQueueTimestamp(source[key]);
  }
  const backoffReasons = publicQueueReasonCounts(
    source.backoff_reasons,
    PUBLIC_QUEUE_BACKOFF_REASONS,
    { retry_backoff: "review_retry" },
  );
  const parkedReasons = publicQueueReasonCounts(
    source.parked_reasons,
    PUBLIC_QUEUE_PARKED_REASONS,
    {},
    true,
  );
  result.backoff_reasons = backoffReasons.counts;
  result.parked_reasons = parkedReasons.counts;
  // Only the review lane attributes sheds; the publication lane never sheds.
  if (Object.prototype.hasOwnProperty.call(source, "shed_reasons_since_reset")) {
    result.shed_reasons_since_reset = publicQueueCounts(
      source.shed_reasons_since_reset,
      PUBLIC_QUEUE_SHED_REASONS,
      PUBLIC_QUEUE_TOTAL_LIMIT,
    );
  }
  return { value: result, reasonsComplete: backoffReasons.complete && parkedReasons.complete };
}

function publicExactReviewQueueLaneComplete(source, projected, reasonsComplete) {
  const required = [
    "pending",
    "pending_depth",
    "shed_since_reset",
    "ready",
    "backoff",
    "dispatching",
    "leased",
    "parked",
    "capacity",
    "active",
    "available_slots",
  ];
  const counts = Object.fromEntries(required.map((key) => [key, publicQueueCount(source[key])]));
  if (required.some((key) => counts[key] === null) || !reasonsComplete) return false;
  const reasonTotal = (key) =>
    Object.values(objectValue(projected[key])).reduce<number>(
      (total, count) => total + Number(count),
      0,
    );
  return (
    counts.pending_depth === counts.pending &&
    counts.pending === counts.ready + counts.backoff &&
    counts.active === counts.dispatching + counts.leased &&
    counts.available_slots === Math.max(0, counts.capacity - counts.active) &&
    reasonTotal("backoff_reasons") === counts.backoff &&
    reasonTotal("parked_reasons") === counts.parked
  );
}

function publicExactReviewFailureHealth(value) {
  const source = objectValue(value);
  const status = String(source.status || "");
  const allowedReasons = [
    "repeated_failure_identity",
    "terminal_review_failure",
    "retryable_review_failure",
    "terminal_status_delivery_failed",
  ];
  const reasons = Array.isArray(source.reasons)
    ? [...new Set(source.reasons.map(String).filter((reason) => allowedReasons.includes(reason)))]
    : [];
  const countKeys = [
    "attempts",
    "affected_targets",
    "retryable_attempts",
    "terminal_attempts",
    "terminal_status_observed",
    "terminal_status_failed",
    "repeated_identities",
  ];
  const counts = Object.fromEntries(countKeys.map((key) => [key, publicQueueCount(source[key])]));
  const stageKeys = ["agent_input_scan", "source_preparation", "provider_or_model", "workflow"];
  const sourceStages = objectValue(source.by_stage);
  const byStage = Object.fromEntries(
    stageKeys.map((key) => [key, publicQueueCount(sourceStages[key])]),
  );
  const windowMinutes = publicQueueCount(source.window_minutes, 24 * 60);
  const firstSeenAt = publicQueueTimestamp(source.first_seen_at);
  const lastSeenAt = publicQueueTimestamp(source.last_seen_at);
  const complete =
    ["healthy", "degraded", "critical"].includes(status) &&
    countKeys.every((key) => counts[key] !== null) &&
    stageKeys.every((key) => byStage[key] !== null) &&
    windowMinutes !== null &&
    Number(counts.retryable_attempts) + Number(counts.terminal_attempts) ===
      Number(counts.attempts) &&
    Number(counts.terminal_status_observed) + Number(counts.terminal_status_failed) <=
      Number(counts.terminal_attempts) &&
    Object.values(byStage).reduce<number>((total, count) => total + Number(count), 0) ===
      Number(counts.attempts) &&
    (Number(counts.attempts) === 0
      ? firstSeenAt === null && lastSeenAt === null && status === "healthy"
      : firstSeenAt !== null && lastSeenAt !== null);
  return {
    complete,
    value: {
      status: complete ? status : "unknown",
      reasons: complete ? reasons : ["telemetry_unavailable"],
      window_minutes: windowMinutes,
      ...counts,
      first_seen_at: firstSeenAt,
      last_seen_at: lastSeenAt,
      by_stage: byStage,
    },
  };
}

// Optional and fail-closed to null: older snapshots without the field keep a
// complete queue projection. Samples are re-validated on every projection and
// keep only verified-public repository item keys.
function publicExactReviewRunawayHealth(value, allowedRepositories: ReadonlySet<string>) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const source = objectValue(value);
  const countingBasis = source.counting_basis;
  const status = String(source.status || "");
  const reason = source.reason ?? null;
  const windowHours = publicQueueCount(source.window_hours, 24 * 7);
  const threshold = publicQueueCount(source.threshold_reviews_per_day, 10_000);
  const runawayItems = publicQueueCount(source.runaway_items);
  const keys = source.sample_item_keys;
  const expectedReason =
    status === "degraded"
      ? "review_runaway"
      : status === "unknown"
        ? "telemetry_unavailable"
        : status === "healthy"
          ? null
          : undefined;
  if (
    (countingBasis !== undefined && countingBasis !== "claimed_review_runs") ||
    expectedReason === undefined ||
    reason !== expectedReason ||
    windowHours === null ||
    windowHours < 1 ||
    threshold === null ||
    threshold < 1 ||
    runawayItems === null ||
    (status === "degraded") !== runawayItems > 0 ||
    !Array.isArray(keys) ||
    keys.length > PUBLIC_RUNAWAY_SOURCE_SAMPLE_LIMIT
  ) {
    return null;
  }
  const sample: string[] = [];
  for (const entry of keys) {
    const match =
      typeof entry === "string" ? PUBLIC_RUNAWAY_ITEM_KEY_PATTERN.exec(entry.trim()) : null;
    if (!match) return null;
    const itemNumber = Number(match[2]);
    if (!allowedRepositories.has(match[1]) || itemNumber > PUBLIC_BAY_ITEM_NUMBER_LIMIT) continue;
    const itemKey = `${match[1]}#${itemNumber}`;
    if (!sample.includes(itemKey)) sample.push(itemKey);
    if (sample.length >= PUBLIC_RUNAWAY_SAMPLE_LIMIT) break;
  }
  return {
    ...(countingBasis === undefined ? {} : { counting_basis: countingBasis }),
    status,
    reason,
    window_hours: windowHours,
    threshold_reviews_per_day: threshold,
    runaway_items: runawayItems,
    sample_item_keys: sample,
  };
}

function publicExactReviewHandoff(value) {
  const source = objectValue(value);
  const status = String(source.status || "");
  const reason = String(source.reason || "");
  const phases = objectValue(source.phases);
  const result = {
    status: ["idle", "healthy", "degraded", "stalled"].includes(status) ? status : "unknown",
    reason: [
      "queue_empty",
      "claim_stalled",
      "dispatcher_blocked",
      "dispatcher_paused",
      "dispatcher_retry_due",
      "claim_delayed",
      "handoff_current",
    ].includes(reason)
      ? reason
      : "handoff_unknown",
    observed_at: publicQueueTimestamp(source.observed_at),
    recovery_reasons: publicQueueCounts(source.recovery_reasons, PUBLIC_QUEUE_RECOVERY_REASONS),
    phases: {},
  };
  for (const key of [
    "warning_after_seconds",
    "stalled_after_seconds",
    "capacity",
    "active",
    "available_slots",
    "pending_depth",
    "shed_since_reset",
  ]) {
    const count = publicQueueCount(source[key]);
    if (count !== null) result[key] = count;
  }
  for (const phase of ["pending", "dispatching", "leased"]) {
    const sourcePhase = objectValue(phases[phase]);
    result.phases[phase] = {
      count: publicQueueCount(sourcePhase.count) ?? 0,
      oldest_at: publicQueueTimestamp(sourcePhase.oldest_at),
      oldest_age_seconds: publicQueueCount(sourcePhase.oldest_age_seconds),
    };
  }
  return result;
}

function publicExactReviewPressure(value) {
  const source = objectValue(value);
  const status = String(source.status || "");
  const reason = String(source.reason || "");
  return {
    status: ["idle", "congested", "saturated", "unknown"].includes(status) ? status : "unknown",
    reason: [
      "capacity_unavailable",
      "capacity_available",
      "no_ready_backlog",
      "no_admissible_backlog",
      "dispatcher_inactive",
      "handoff_unknown",
      "capacity_full_with_backlog",
    ].includes(reason)
      ? reason
      : "handoff_unknown",
    capacity: publicQueueCount(source.capacity) ?? 0,
    active: publicQueueCount(source.active) ?? 0,
    pending: publicQueueCount(source.pending) ?? 0,
    ready_pending: publicQueueCount(source.ready_pending) ?? 0,
    admissible_pending: publicQueueCount(source.admissible_pending) ?? 0,
  };
}

export function publicExactReviewQueueProjection(
  value,
  allowedRepositories: ReadonlySet<string> = new Set(),
) {
  const source = objectValue(value);
  const sourceLanes = objectValue(source.lanes);
  const reviewLane = objectValue(sourceLanes.review);
  const publicationLane = objectValue(sourceLanes.publication);
  const projectedReviewLane = publicExactReviewQueueLane(reviewLane);
  const projectedPublicationLane = publicExactReviewQueueLane(publicationLane);
  const sourceHandoff = objectValue(source.handoff_health);
  const sourceHandoffPhases = objectValue(sourceHandoff.phases);
  const projectedHandoff = publicExactReviewHandoff(sourceHandoff);
  const sourcePressure = objectValue(source.pressure);
  const projectedPressure = publicExactReviewPressure(sourcePressure);
  const projectedReviewFailureHealth = publicExactReviewFailureHealth(source.review_failure_health);
  const scheduledFeed = objectValue(source.scheduled_feed);
  const scheduledTargetRate = publicQueueCount(
    scheduledFeed.target_rate_per_hour,
    PUBLIC_SCHEDULED_FEED_RATE_LIMIT,
  );
  const scheduledEnqueueReplay =
    scheduledFeed.enqueue_replay === "scheduled_disposition_v1" ? "scheduled_disposition_v1" : null;
  const scheduledMaxConcurrent = publicQueueCount(scheduledFeed.max_concurrent);
  const scheduledActive = publicQueueCount(scheduledFeed.active);
  const scheduledBurst = publicQueueCount(scheduledFeed.burst, PUBLIC_SCHEDULED_FEED_RATE_LIMIT);
  const scheduledTokenBalance = publicSignedQueueCount(scheduledFeed.token_balance);
  const scheduledThrottleObservedAt = publicQueueTimestamp(scheduledFeed.throttle_observed_at);
  const scheduledThrottleRecoveryAt = publicQueueTimestamp(scheduledFeed.throttle_recovery_at);
  const scheduledLanes = publicScheduledFeedLanes(scheduledFeed.lanes);
  const requiredCounts = [
    source.pending,
    source.ready_pending,
    source.admissible_pending,
    source.dispatching,
    source.leased,
    reviewLane.pending,
    reviewLane.capacity,
    reviewLane.active,
    publicationLane.pending,
    publicationLane.capacity,
    publicationLane.active,
  ];
  const topPending = publicQueueCount(source.pending);
  const topReady = publicQueueCount(source.ready_pending);
  const topAdmissible = publicQueueCount(source.admissible_pending);
  const topShed = publicQueueCount(source.shed_since_reset);
  const topDispatching = publicQueueCount(source.dispatching);
  const topLeased = publicQueueCount(source.leased);
  const reviewPending = publicQueueCount(reviewLane.pending);
  const reviewReady = publicQueueCount(reviewLane.ready);
  const reviewShed = publicQueueCount(reviewLane.shed_since_reset);
  const reviewDispatching = publicQueueCount(reviewLane.dispatching);
  const reviewLeased = publicQueueCount(reviewLane.leased);
  const reviewCapacity = publicQueueCount(reviewLane.capacity);
  const reviewActive = publicQueueCount(reviewLane.active);
  const reviewAvailable = publicQueueCount(reviewLane.available_slots);
  const handoffPending = publicQueueCount(objectValue(sourceHandoffPhases.pending).count);
  const handoffDispatching = publicQueueCount(objectValue(sourceHandoffPhases.dispatching).count);
  const handoffLeased = publicQueueCount(objectValue(sourceHandoffPhases.leased).count);
  const handoffCapacity = publicQueueCount(sourceHandoff.capacity);
  const handoffActive = publicQueueCount(sourceHandoff.active);
  const handoffAvailable = publicQueueCount(sourceHandoff.available_slots);
  const handoffPendingDepth = publicQueueCount(sourceHandoff.pending_depth);
  const handoffShed = publicQueueCount(sourceHandoff.shed_since_reset);
  const generatedAt = publicQueueTimestamp(source.generated_at);
  const handoffObservedAt = publicQueueTimestamp(sourceHandoff.observed_at);
  const pressureCapacity = publicQueueCount(sourcePressure.capacity);
  const pressureActive = publicQueueCount(sourcePressure.active);
  const pressurePending = publicQueueCount(sourcePressure.pending);
  const pressureReady = publicQueueCount(sourcePressure.ready_pending);
  const pressureAdmissible = publicQueueCount(sourcePressure.admissible_pending);
  const complete =
    generatedAt !== null &&
    handoffObservedAt === generatedAt &&
    requiredCounts.every((count) => publicQueueCount(count) !== null) &&
    publicExactReviewQueueLaneComplete(
      reviewLane,
      projectedReviewLane.value,
      projectedReviewLane.reasonsComplete,
    ) &&
    publicExactReviewQueueLaneComplete(
      publicationLane,
      projectedPublicationLane.value,
      projectedPublicationLane.reasonsComplete,
    ) &&
    topPending === reviewPending &&
    topReady === reviewReady &&
    topAdmissible !== null &&
    topReady !== null &&
    topAdmissible <= topReady &&
    topShed !== null &&
    topShed === reviewShed &&
    topShed === handoffShed &&
    topDispatching === reviewDispatching &&
    topLeased === reviewLeased &&
    handoffPending === topPending &&
    handoffPendingDepth === topPending &&
    handoffDispatching === topDispatching &&
    handoffLeased === topLeased &&
    handoffCapacity === reviewCapacity &&
    handoffActive === reviewActive &&
    handoffAvailable === reviewAvailable &&
    pressureCapacity === reviewCapacity &&
    pressureActive === reviewActive &&
    pressurePending === topPending &&
    pressureReady === topReady &&
    pressureAdmissible === topAdmissible &&
    projectedReviewFailureHealth.complete &&
    ["idle", "healthy", "degraded", "stalled"].includes(String(sourceHandoff.status || ""));
  const result = {
    collection: complete ? { state: "complete" } : { state: "unknown", reason: "malformed" },
    generated_at: publicQueueTimestamp(source.generated_at),
    pending: publicQueueCount(source.pending),
    ready_pending: publicQueueCount(source.ready_pending),
    admissible_pending: publicQueueCount(source.admissible_pending),
    shed_since_reset: publicQueueCount(source.shed_since_reset),
    dispatching: publicQueueCount(source.dispatching),
    leased: publicQueueCount(source.leased),
    oldest_pending_at: publicQueueTimestamp(source.oldest_pending_at),
    oldest_pending_age_seconds: publicQueueCount(source.oldest_pending_age_seconds),
    oldest_dispatching_at: publicQueueTimestamp(source.oldest_dispatching_at),
    oldest_dispatching_age_seconds: publicQueueCount(source.oldest_dispatching_age_seconds),
    oldest_leased_at: publicQueueTimestamp(source.oldest_leased_at),
    oldest_leased_age_seconds: publicQueueCount(source.oldest_leased_age_seconds),
    next_wake_at: publicQueueTimestamp(source.next_wake_at),
    handoff_health: projectedHandoff,
    pressure: projectedPressure,
    review_failure_health: projectedReviewFailureHealth.value,
    review_runaway_health: publicExactReviewRunawayHealth(
      source.review_runaway_health,
      allowedRepositories,
    ),
    warning_evidence: publicWarningEvidence(source.warning_evidence, allowedRepositories),
    publication_handoff: publicPublicationHandoff(source.publication_handoff),
    manual_publication:
      objectValue(source.manual_publication).policy === "record_comment_only"
        ? {
            policy: "record_comment_only",
            enabled: objectValue(source.manual_publication).enabled === true,
          }
        : null,
    scheduled_feed:
      scheduledTargetRate !== null && scheduledTargetRate > 0 && scheduledEnqueueReplay
        ? {
            target_rate_per_hour: scheduledTargetRate,
            enqueue_replay: scheduledEnqueueReplay,
            ...(scheduledMaxConcurrent !== null ? { max_concurrent: scheduledMaxConcurrent } : {}),
            ...(scheduledActive !== null ? { active: scheduledActive } : {}),
            ...(scheduledBurst !== null ? { burst: scheduledBurst } : {}),
            ...(scheduledTokenBalance !== null ? { token_balance: scheduledTokenBalance } : {}),
            ...(scheduledThrottleObservedAt && scheduledThrottleRecoveryAt
              ? {
                  throttle_observed_at: scheduledThrottleObservedAt,
                  throttle_recovery_at: scheduledThrottleRecoveryAt,
                }
              : {}),
            ...(scheduledLanes ? { lanes: scheduledLanes } : {}),
          }
        : null,
    lanes: {
      review: projectedReviewLane.value,
      publication: projectedPublicationLane.value,
    },
    bay_projection: publicBayProjectionValue(source.bay_projection, allowedRepositories),
  };
  return result;
}

async function publicExactReviewQueueJson(env) {
  try {
    const response = await exactReviewQueueRequest(env, "/stats");
    if (!response.ok) return json({ error: "exact_review_queue_unavailable" }, 503);
    const body = await response.json().catch(() => null);
    const projected = publicExactReviewQueueProjection(body, verifiedPublicBayRepositories(env));
    return json(projected, projected.collection.state === "complete" ? 200 : 503);
  } catch {
    return json({ error: "exact_review_queue_unavailable" }, 503);
  }
}

async function publicRecentDurablePublicationEventsJson(env, params: URLSearchParams) {
  const requestedWindow = params.get("window");
  const window = requestedWindow === "6h" || requestedWindow === "7d" ? requestedWindow : "24h";
  try {
    const response = await exactReviewQueueRequest(
      env,
      `/recent-durable-publication-events?window=${window}`,
    );
    if (!response.ok) return json({ recent_durable_publication_events: null });
    const body = objectValue(await response.json().catch(() => null));
    return json({
      recent_durable_publication_events: publicRecentDurablePublicationEventsProjection(
        body.recent_durable_publication_events,
      ),
    });
  } catch {
    return json({ recent_durable_publication_events: null });
  }
}

function publicReviewRange(params: URLSearchParams) {
  const value = params.get("range");
  return value === "6h" || value === "7d" ? value : "24h";
}

async function publicExactReviewProjectionJson(
  env,
  path: string,
  projector: (value: unknown) => unknown,
  unavailableError: string,
) {
  try {
    const response = await exactReviewQueueRequest(env, path);
    if (!response.ok) return json({ error: unavailableError }, 503);
    const projection = projector(await response.json().catch(() => null));
    return projection ? json(projection) : json({ error: unavailableError }, 503);
  } catch {
    return json({ error: unavailableError }, 503);
  }
}

async function publicReviewObservabilityJson(env, params: URLSearchParams) {
  const range = publicReviewRange(params);
  return publicExactReviewProjectionJson(
    env,
    `/review-observability?range=${range}&repo=all`,
    publicReviewObservabilityProjection,
    "review_observability_unavailable",
  );
}

async function authenticatedCoverageCheckpoint(request: Request, env) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!signature) return json({ error: "invalid_signature" }, 401);
  const body = await boundedTargetDispatchBody(request, CENSUS.wireBytes);
  if (body === null) return json({ error: "coverage_checkpoint_too_large" }, 413);
  const path = new URL(request.url).pathname;
  if (
    !(await verifyGithubWebhookSignature({
      bodyText: censusSignatureInput(path, body),
      signature,
      secret,
    }))
  )
    return json({ error: "invalid_signature" }, 401);
  return exactReviewQueueRequest(
    env,
    path.replace("/internal", ""),
    new Request("https://internal.invalid" + path.replace("/internal", ""), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
}

async function authenticatedReviewCoverageBuildRead(request: Request, env) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!signature) return json({ error: "invalid_signature" }, 401);
  const body = await boundedTargetDispatchBody(request, 128);
  if (body === null) return json({ error: "coverage_build_request_too_large" }, 413);
  if (
    !(await verifyGithubWebhookSignature({
      secret,
      signature,
      bodyText: "coverage-build-read-v1\nPOST\n/internal/review-coverage/build\n" + body,
    }))
  )
    return json({ error: "invalid_signature" }, 401);
  // Closed purpose on a fixed method/path; a signature over another request
  // never authorizes a mutation, arbitrary queue route or identifying query.
  if (body !== '{"purpose":"dashboard-site-coverage-v1"}' || new URL(request.url).search)
    return json({ error: "invalid_coverage_build_read" }, 400);
  try {
    const response = await exactReviewQueueRequest(env, "/review-coverage");
    const projection = response.ok
      ? privateReviewCoverageProjection(await response.json().catch(() => null))
      : null;
    if (!projection) return json({ error: "review_coverage_unavailable" }, 503);
    return new Response(JSON.stringify(projection), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
      },
    });
  } catch {
    return json({ error: "review_coverage_unavailable" }, 503);
  }
}

async function publicReviewCoverageJson(env) {
  return publicExactReviewProjectionJson(
    env,
    "/review-coverage",
    publicReviewCoverageProjection,
    "review_coverage_unavailable",
  );
}

async function publicGithubEgressObservabilityJson(env, params: URLSearchParams) {
  const requested = Number(params.get("hours") || 6);
  const hours = [0.25, 1, 6, 24, 168].includes(requested) ? requested : 6;
  return publicExactReviewProjectionJson(
    env,
    `/github-egress-observability?hours=${hours}`,
    publicGithubEgressObservabilityProjection,
    "github_egress_observability_unavailable",
  );
}

async function recentDurablePublicationEventsSnapshot(env, window = "24h") {
  const response = await exactReviewQueueRequest(
    env,
    `/recent-durable-publication-events?window=${encodeURIComponent(window)}`,
  );
  const body = objectValue(await response.json().catch(() => null));
  if (!response.ok)
    throw new Error(String(body.error || "recent durable publication events unavailable"));
  return body.recent_durable_publication_events ?? null;
}

export async function exactReviewQueueStatusSnapshot(
  env,
  options: {
    bayPriorityKeys?: string[];
    bayActiveKeys?: string[];
    bayActiveLegacyKeys?: string[];
  } = {},
) {
  if (!exactReviewQueueStub(env)) return null;
  const priorityKeys = [...new Set(options.bayPriorityKeys || [])]
    .filter((itemKey) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(itemKey))
    .slice(0, 40);
  const activeKeys = [...new Set(options.bayActiveKeys || [])]
    .filter((itemKey) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(itemKey))
    .slice(0, 100);
  const activeLegacyKeys = [...new Set(options.bayActiveLegacyKeys || [])]
    .filter((itemKey) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(itemKey))
    .slice(0, 100);
  const search = new URLSearchParams();
  for (const itemKey of priorityKeys) search.append("bay_priority_key", itemKey);
  for (const itemKey of activeKeys) search.append("bay_active_key", itemKey);
  for (const itemKey of activeLegacyKeys) search.append("bay_active_legacy_key", itemKey);
  const response = await exactReviewQueueRequest(
    env,
    `/stats${search.size ? `?${search.toString()}` : ""}`,
  );
  const body = objectValue(await response.json().catch(() => null));
  const health = objectValue(body.handoff_health);
  if (
    !response.ok ||
    !["idle", "healthy", "degraded", "stalled"].includes(String(health.status || ""))
  ) {
    throw new Error(String(body.error || "exact-review queue status unavailable"));
  }
  return body;
}

async function boundedTargetDispatchBody(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxBytes) return null;
      chunks.push(result.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function githubEtagCacheRequest(env, path: string, body: string, signal?: AbortSignal) {
  const namespace: DurableObjectNamespace | undefined = env.GITHUB_ETAG_CACHE;
  if (!namespace) return json({ error: "github_etag_cache_not_configured" }, 503);
  try {
    const shard = githubEtagCacheShard(parseJsonObject(body));
    const stub = namespace.get(namespace.idFromName(shard));
    const { response, malformedServerResponse } = await exactReviewQueueFetch(
      stub,
      path,
      new Request(`https://clawsweeper-etag-cache${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: statusRequestSignal(env, signal),
      }),
      "github_etag_cache",
    );
    return malformedServerResponse
      ? json({ error: "github_etag_cache_unavailable" }, response.status)
      : response;
  } catch {
    return json({ error: "github_etag_cache_unavailable" }, 503);
  }
}

async function authenticatedGithubEtagCacheRequest(request: Request, env, path: string) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  return githubEtagCacheRequest(env, path, body);
}

async function authenticatedExactReviewQueueRequest(request, env, path: string) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
}

async function authenticatedHostedTargetQueueRequest(request, env, path: string) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  return hostedTargetQueueRequest(env, path, body);
}

// Target dispatchers enqueue here with their workflow's OIDC identity instead of
// spending one ClawSweeper Actions relay run per `repository_dispatch`. Any
// non-2xx answer leaves delivery to the independent App webhook route.
async function githubTargetDispatch(request: Request, env, ctx) {
  const text = await boundedTargetDispatchBody(request, TARGET_DISPATCH_MAX_BODY_BYTES);
  if (text === null) return json({ error: "target_dispatch_too_large_or_invalid" }, 413);
  const authentication = await authenticateTargetDispatchToken(bearerToken(request));
  if (authentication.ok === false) {
    if (authentication.reason === "unavailable") {
      const response = json({ error: "target_dispatch_verifier_unavailable" }, 503);
      response.headers.set("retry-after", "30");
      return response;
    }
    return json({ error: "target_dispatch_not_authorized" }, 401);
  }
  const { identity } = authentication;
  const payload = parseJsonObject(text);
  if (identity.eventName === "issue_comment" || payload?.source_event === "issue_comment") {
    return githubTargetCommentDispatch(payload, identity, env, ctx);
  }
  const intake = targetDispatchQueueIntake(payload, identity);
  if ("error" in intake) return json({ error: intake.error }, intake.status);
  return hostedTargetQueueRequest(env, "/enqueue", JSON.stringify(intake.body));
}

async function githubTargetCommentDispatch(payload, identity: TargetDispatchIdentity, env, ctx) {
  const intake = targetDispatchCommentIntake(payload, identity);
  if (!intake.ok) return json({ error: intake.error }, intake.status);
  const eligibility = await hostedTargetEligibility(env, intake.targetRepo);
  if (eligibility.outcome !== "eligible") {
    if (eligibility.outcome === "terminal")
      return hostedTargetProbeResponse({ outcome: "terminal" });
    return hostedTargetProbeResponse({ outcome: "retryable" });
  }
  const admission = await workerHostedTargetVisibilityAdmission(env, intake.targetRepo);
  if (admission.outcome !== "public") return hostedTargetProbeResponse(admission);
  const credentials = githubAppCredentials(env);
  if (!credentials) return json({ error: "github_app_not_configured" }, 503);
  try {
    const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
    const installationId = await githubAppInstallationId(appJwt, intake.targetRepo, env);
    const token = await createGithubAppTokenFor({
      env,
      appJwt,
      installationId,
      label: intake.targetRepo,
      repositories: [repoName(intake.targetRepo)],
      permissions: { issues: "read", pull_requests: "read" },
    });
    const repository = await githubTokenJson({
      env,
      token,
      path: `/repos/${intake.targetRepo}`,
      body: undefined,
      errorLabel: "target dispatch repository",
    });
    if (
      String(repository.full_name || "").toLowerCase() !== intake.targetRepo.toLowerCase() ||
      !repository.default_branch ||
      identity.ref !== `refs/heads/${repository.default_branch}` ||
      repository.private !== false
    )
      return json({ error: "target_dispatch_identity_mismatch" }, 403);
    const comment = await githubTokenJson({
      env,
      token,
      path: `/repos/${intake.targetRepo}/issues/comments/${intake.commentId}`,
      body: undefined,
      errorLabel: "target dispatch live comment",
    });
    if (
      comment.id !== intake.commentId ||
      String(comment.issue_url || "").toLowerCase() !==
        `https://api.github.com/repos/${intake.targetRepo}/issues/${intake.itemNumber}`.toLowerCase() ||
      typeof comment.body !== "string" ||
      !exactWebhookTimestamp(comment.updated_at)
    )
      return json({ error: "target_dispatch_comment_mismatch" }, 403);
    const issue = await githubTokenJson({
      env,
      token,
      path: `/repos/${intake.targetRepo}/issues/${intake.itemNumber}`,
      body: undefined,
      errorLabel: "target dispatch live item",
    });
    if (issue.number !== intake.itemNumber)
      return json({ error: "target_dispatch_comment_mismatch" }, 403);
    const livePayload = {
      action: intake.sourceAction,
      repository,
      issue,
      comment,
      installation: { id: installationId },
    };
    const decision = classifyGithubIssueCommentWebhook({
      event: "issue_comment",
      payload: livePayload,
      hostedTargetEligible: true,
    });
    if (!decision.accepted || decision.type !== "issue_comment") {
      return json({ ok: true, accepted: false, reason: "not an authorized command" }, 202);
    }
    return await handleGithubCommentCommand(env, ctx, decision, livePayload);
  } catch {
    return json({ error: "target_dispatch_comment_unavailable" }, 503);
  }
}

async function hostedTargetQueueRequest(env, path: string, body: string) {
  // The queue trims the repository. Trim it here too, so that a padded slug gets
  // the same eligibility check before the header tells the queue it passed.
  const targetRepo = String(
    objectValue(objectValue(parseJsonObject(body)).decision).targetRepo || "",
  ).trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepo)) {
    const eligibility = await hostedTargetEligibility(env, targetRepo);
    if (eligibility.outcome === "terminal") {
      return hostedTargetProbeResponse({ outcome: "terminal" });
    }
    if (eligibility.outcome === "retryable") {
      return hostedTargetProbeResponse({
        outcome: "retryable",
        ...(eligibility.retryAt ? { retryAt: eligibility.retryAt } : {}),
      });
    }
  }
  const headers = new Headers({ "content-type": "application/json" });
  try {
    headers.set(HOSTED_TARGET_ELIGIBILITY_HEADER, targetRepo);
  } catch {
    // Headers rejects a value with CR, LF or NUL inside it, or with a character
    // above U+00FF. Such a value is not a repository slug. Send the request
    // without this header, and the queue rejects the decision with its own error.
  }
  if (path === "/enqueue") {
    headers.set(
      EXACT_REVIEW_AUTHENTICATED_BODY_FINGERPRINT_HEADER,
      await sha256Hex(new TextEncoder().encode(body)),
    );
  }
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, {
      method: "POST",
      headers,
      body,
    }),
  );
}

async function authenticatedExactReviewQueueRead(
  request,
  env,
  path: string,
  allowOperatorSecret: boolean,
) {
  const webhookSecret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  const operatorSecret = allowOperatorSecret ? stringEnv(env.EXACT_REVIEW_OPERATOR_SECRET) : "";
  if (!webhookSecret && !operatorSecret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  let authenticated = webhookSecret
    ? await verifyGithubWebhookSignature({ secret: webhookSecret, signature, bodyText: body })
    : false;
  // Reconciliation reads active items only; closed records, plans, and decision packets stay webhook-only.
  if (!authenticated && operatorSecret) {
    authenticated = await verifyGithubWebhookSignature({
      secret: operatorSecret,
      signature,
      bodyText: body,
    });
  }
  if (!authenticated) {
    return json({ error: "invalid_signature" }, 401);
  }
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, { method: "GET" }),
  );
}

async function authenticatedExactReviewQueueCursorRequest(request, env, path: string) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  const init: RequestInit = {
    method: request.method,
    headers: { "content-type": "application/json" },
  };
  if (request.method === "PUT") init.body = body;
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, init),
  );
}

async function authenticatedSnapshotUpload(
  request: Request,
  env: DashboardEnv,
  operation: SnapshotUploadOperation,
) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!signature) return json({ error: "invalid_signature" }, 401);
  if (Number(request.headers.get("content-length")) > SNAPSHOT_UPLOAD_JSON_MAX_BYTES)
    return json({ error: "snapshot_request_too_large" }, 413);
  const reader = request.body?.getReader();
  let size = 0;
  let bodyText = "";
  const decoder = new TextDecoder();
  if (reader) {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > SNAPSHOT_UPLOAD_JSON_MAX_BYTES) {
          await reader.cancel();
          return json({ error: "snapshot_request_too_large" }, 413);
        }
        bodyText += decoder.decode(next.value, { stream: true });
      }
      bodyText += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText })))
    return json({ error: "invalid_signature" }, 401);
  const body = parseJsonObject(bodyText);
  if (!body) return json({ error: "invalid_json" }, 400);
  if (body.operation !== operation) return json({ error: "upload_operation_mismatch" }, 400);
  try {
    validateSnapshotUploadIssuedAt(body.issuedAt);
  } catch {
    return json({ error: "upload_request_expired" }, 400);
  }
  if (!isDurableStatusStore(env.STATUS_STORE))
    return json({ error: "snapshot_upload_store_unavailable" }, 503);
  const store = durableStatusStoreStub(env.STATUS_STORE, "record-snapshot-uploads");
  if (operation !== "part") {
    return store.fetch(statusStoreRequest(`snapshot-upload/${operation}`, "POST"), {
      method: "POST",
      body: bodyText,
    });
  }
  return handleSnapshotUpload(
    env.STATE_SNAPSHOTS,
    {
      read: async (key) => {
        const response = await store.fetch(statusStoreRequest(key));
        if (response.status === 404) return null;
        if (!response.ok) throw new Error("snapshot_session_read_failed");
        return response.text();
      },
      write: async (key, value, ttl) => {
        const response = await store.fetch(statusStoreRequest(key, "PUT"), {
          method: "PUT",
          body: JSON.stringify({ value, expires_at: Date.now() + ttl * 1000 }),
        });
        if (!response.ok) throw new Error("snapshot_session_write_failed");
      },
    },
    operation,
    body,
    (snapshot) => snapshotDescriptorRequest(env, "register", snapshot),
    (snapshot) => snapshotDescriptorRequest(env, "discard", snapshot),
  );
}

function snapshotDescriptorRequest(env, operation: "register" | "discard", snapshot) {
  const path = `/records/snapshots/${operation}`;
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(snapshot),
    }),
  );
}

async function authenticatedStateBlobRequest(request, env, operation: StateBlobOperation) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const bodyText = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  const body = parseJsonObject(bodyText);
  if (!body) return json({ error: "invalid_json" }, 400);
  return handleStateBlobRequest(env.STATE_SNAPSHOTS, operation, body);
}

async function authenticatedExactReviewOperatorRequest(request, env, path: string) {
  const secret = stringEnv(env.EXACT_REVIEW_OPERATOR_SECRET);
  if (!secret) return json({ error: "operator_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  return exactReviewQueueRequest(
    env,
    path,
    new Request(`https://clawsweeper-exact-review-queue${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
}

async function authenticatedReviewUsage(request: Request, env: DashboardEnv): Promise<Response> {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return json({ error: "invalid_review_usage" }, 400);
  }
  if (!isReviewUsageRecord(payload)) return json({ error: "invalid_review_usage" }, 400);
  if (!env.REVIEW_USAGE) return json({ error: "review_usage_unconfigured" }, 503);
  writeReviewUsage(env.REVIEW_USAGE, payload);
  return json({ ok: true }, 202);
}

async function authenticatedApplyObservability(request, env) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  if (!isDurableStatusStore(env.STATUS_STORE))
    return json({ error: "apply_observability_not_configured" }, 503);
  const body = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText: body }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  return durableStatusStoreStub(env.STATUS_STORE).fetch(
    new Request(statusStoreRequest("apply-observability", "POST"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
}

async function applyObservabilityJson(request: Request, env: DashboardEnv) {
  const params = new URL(request.url).searchParams;
  const range = publicReviewRange(params);
  if (!isDurableStatusStore(env.STATUS_STORE)) {
    return json({ error: "apply_observability_not_configured" }, 503);
  }
  const requiredRepositories = String(env.APPLY_TARGET_REPOS || "openclaw/openclaw")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const optionalRepositories = String(env.APPLY_OPTIONAL_TARGET_REPOS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const storeUrl = new URL(statusStoreRequest("apply-observability").url);
  storeUrl.searchParams.set("range", range);
  requiredRepositories.forEach((value) => storeUrl.searchParams.append("required_repo", value));
  optionalRepositories.forEach((value) => storeUrl.searchParams.append("optional_repo", value));
  try {
    const response = await durableStatusStoreStub(env.STATUS_STORE).fetch(new Request(storeUrl));
    if (!response.ok) return json({ error: "apply_observability_unavailable" }, 503);
    const projection = publicApplyObservabilityProjection(await response.json().catch(() => null));
    return projection ? json(projection) : json({ error: "apply_observability_unavailable" }, 503);
  } catch {
    return json({ error: "apply_observability_unavailable" }, 503);
  }
}

async function authenticatedExactReviewReconcile(request, env) {
  const secret = stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET);
  if (!secret) return json({ error: "webhook_not_configured" }, 503);
  const bodyText = await request.text();
  const signature = request.headers.get("x-clawsweeper-exact-review-signature") || "";
  if (!(await verifyGithubWebhookSignature({ secret, signature, bodyText }))) {
    return json({ error: "invalid_signature" }, 401);
  }
  const body = parseJsonObject(bodyText);
  if (!body) return json({ error: "invalid_json" }, 400);
  if (Object.hasOwn(body, "terminal_runs")) {
    if (!exactReviewTerminalRuns(body.terminal_runs)) {
      return json({ error: "invalid_terminal_runs" }, 400);
    }
    return exactReviewQueueRequest(
      env,
      "/reconcile",
      new Request("https://clawsweeper-exact-review-queue/reconcile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runs: body.terminal_runs }),
      }),
    );
  }
  const requestedRuns = exactReviewRequestedRuns(body.runs ?? body.run_ids);
  if (!requestedRuns) return json({ error: "invalid_runs" }, 400);
  const includeAllClaimed = body.include_all_claimed === true;
  if (body.include_all_claimed !== undefined && typeof body.include_all_claimed !== "boolean") {
    return json({ error: "invalid_include_all_claimed" }, 400);
  }

  const claimedResponse = await exactReviewQueueRequest(
    env,
    "/claimed-runs",
    new Request("https://clawsweeper-exact-review-queue/claimed-runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runs: requestedRuns.map((run) => ({
          run_id: run.runId,
          ...(run.runAttempt ? { run_attempt: run.runAttempt } : {}),
        })),
        ...(includeAllClaimed ? { include_all_claimed: true } : {}),
      }),
    }),
  );
  if (!claimedResponse.ok) return json({ error: "exact_review_queue_unavailable" }, 503);
  const claimedBody = objectValue(await claimedResponse.json().catch(() => null));
  const claimedRuns = exactReviewClaimedRuns(claimedBody.runs);
  if (!claimedRuns) return json({ error: "exact_review_queue_unavailable" }, 503);
  const candidates: Array<ExactReviewClaimedRun & { requestedRunAttempt?: number }> = [];
  const candidateRequests = includeAllClaimed
    ? [...new Set(claimedRuns.map((claimed) => claimed.runId))].map((runId) => ({
        runId,
        runAttempt: undefined,
      }))
    : requestedRuns;
  for (const requested of candidateRequests) {
    const matches = claimedRuns.filter((claimed) => claimed.runId === requested.runId);
    if (matches.length !== 1) continue;
    candidates.push({
      ...matches[0],
      requestedRunAttempt: includeAllClaimed ? matches[0].runAttempt : requested.runAttempt,
    });
  }
  if (!candidates.length) {
    return json({
      ok: true,
      requested: requestedRuns.length,
      claimed: 0,
      terminal: 0,
      unavailable: 0,
      reconciled: 0,
      requeued: 0,
      completed: 0,
    });
  }

  let token: string;
  try {
    token = await exactReviewActionsReadToken(env);
  } catch {
    return json({ error: "github_run_status_unavailable" }, 502);
  }
  const checked = includeAllClaimed
    ? await exactReviewTerminalRunsFromBatch(token, candidates, env)
    : await mapWithConcurrency(
        candidates,
        EXACT_REVIEW_RECONCILE_CONCURRENCY,
        async (candidate) => {
          try {
            return await exactReviewTerminalRun(token, candidate, env);
          } catch {
            return undefined;
          }
        },
      );
  const unavailable = checked.filter((result) => result === undefined).length;
  const terminalRuns = checked.filter(
    (
      result,
    ): result is {
      run_id: string;
      run_attempt: number;
      claimed_run_attempt: number | null;
      claim_generation: number;
      outcome: ExactReviewCompletionOutcome;
    } => Boolean(result),
  );
  let reconciliation = { reconciled: 0, requeued: 0, completed: 0 };
  if (terminalRuns.length) {
    const response = await exactReviewQueueRequest(
      env,
      "/reconcile",
      new Request("https://clawsweeper-exact-review-queue/reconcile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runs: terminalRuns }),
      }),
    );
    if (!response.ok) return json({ error: "exact_review_reconcile_failed" }, 502);
    const result = objectValue(await response.json().catch(() => null));
    reconciliation = {
      reconciled: Number(result.reconciled) || 0,
      requeued: Number(result.requeued) || 0,
      completed: Number(result.completed) || 0,
    };
  }
  return json(
    {
      ok: unavailable === 0,
      requested: requestedRuns.length,
      claimed: candidates.length,
      terminal: terminalRuns.length,
      unavailable,
      ...reconciliation,
    },
    unavailable ? 502 : 200,
  );
}

async function enqueueExactReview({
  deliveryId,
  decision,
  ingress,
  env,
}: {
  deliveryId: string;
  decision: ExactReviewDecision;
  ingress?: ExactReviewIngress;
  env: DashboardEnv;
}) {
  const queue = exactReviewQueueStub(env);
  if (!queue) return null;
  const { response } = await exactReviewQueueFetch(
    queue,
    "/enqueue",
    new Request("https://clawsweeper-exact-review-queue/enqueue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delivery_id: deliveryId, decision, ...(ingress ? { ingress } : {}) }),
    }),
  );
  const body = objectValue(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
  if (response.status >= 500 && body.retryable === true) return response;
  if (!response.ok) throw new Error(String(body.error || "exact review queue rejected item"));
  return body;
}

async function acknowledgePullRequestReceipt({ env, ctx, decision, maintainerOptIn = false }) {
  if (decision.itemKind !== "pull_request" && !maintainerOptIn) return null;
  const credentials = githubAppCredentials(env);
  if (!credentials || !Number.isInteger(decision.installationId) || decision.installationId <= 0) {
    return null;
  }
  const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
  const token = await createGithubAppTokenFor({
    env,
    appJwt,
    installationId: decision.installationId,
    label: decision.targetRepo,
    repositories: [repoName(decision.targetRepo)],
    permissions: { issues: "write", pull_requests: "write" },
  });
  const createsReceipt = ["opened", "ready_for_review"].includes(decision.sourceAction);
  const acknowledgement = await resolvePullRequestAcknowledgement({
    githubJson: (request) =>
      githubTokenJson({
        env,
        token,
        path: request.path,
        method: request.method,
        body: request.body,
        errorLabel: request.errorLabel,
      }),
    targetRepo: decision.targetRepo,
    itemNumber: decision.itemNumber,
    sourceAction: decision.sourceAction,
    maintainerOptIn,
  });
  if (acknowledgement.outcome === "lookup_limit") {
    console.warn("ClawSweeper pull request acknowledgement lookup limit reached");
    return null;
  }
  if (createsReceipt) {
    const cleanup = async () => {
      for (const delayMs of fastAckSettleDelaysMs(env.CLAWSWEEPER_FAST_ACK_SETTLE_DELAYS_MS)) {
        await sleep(delayMs);
        await settlePullRequestAcknowledgement({
          githubJson: (request) =>
            githubTokenJson({
              env,
              token,
              path: request.path,
              method: request.method,
              body: request.body,
              errorLabel: request.errorLabel,
            }),
          targetRepo: decision.targetRepo,
          itemNumber: decision.itemNumber,
          sourceAction: decision.sourceAction,
          maintainerOptIn,
        });
      }
    };
    const promise = cleanup().catch(() => {
      console.error("ClawSweeper fast ack cleanup failed");
    });
    if (ctx?.waitUntil) ctx.waitUntil(promise);
  }
  return acknowledgement.commentId;
}

async function createFastAckComment({
  env,
  token,
  repo,
  itemNumber,
  sourceCommentId = undefined,
  ackMarker = commandAckMarker(sourceCommentId),
  ackMatch = undefined,
  ackBody = renderFastAckComment(sourceCommentId),
  sinceMs = 24 * 60 * 60 * 1000,
}) {
  const existingId = await pruneFastAckComments({
    env,
    token,
    repo,
    itemNumber,
    ackMarker,
    ackMatch,
    sinceMs,
  });
  if (existingId) return existingId;
  const payload = await githubTokenJson({
    env,
    token,
    path: `/repos/${repo}/issues/${itemNumber}/comments`,
    method: "POST",
    body: { body: ackBody },
    errorLabel: "ClawSweeper ack comment",
  });
  return (
    (await pruneFastAckComments({ env, token, repo, itemNumber, ackMarker, ackMatch, sinceMs })) ||
    Number(payload.id) ||
    null
  );
}

function settleFastAckComments({
  env,
  token,
  repo,
  itemNumber,
  sourceCommentId = undefined,
  ackMarker = commandAckMarker(sourceCommentId),
  ackMatch = undefined,
  sinceMs = 24 * 60 * 60 * 1000,
  delaysMs = DEFAULT_FAST_ACK_SETTLE_DELAYS_MS,
  waitUntil,
}) {
  const cleanup = async () => {
    for (const delayMs of delaysMs) {
      await sleep(delayMs);
      await pruneFastAckComments({
        env,
        token,
        repo,
        itemNumber,
        ackMarker,
        ackMatch,
        sinceMs,
      });
    }
  };
  const promise = cleanup().catch(() => {
    console.error("ClawSweeper fast ack cleanup failed");
  });
  if (waitUntil) waitUntil(promise);
}

function fastAckSettleDelaysMs(value) {
  const delays = String(value || "")
    .split(",")
    .map((entry) => Number.parseInt(entry.trim(), 10))
    .filter((delay) => Number.isFinite(delay) && delay >= 0);
  return delays.length > 0 ? delays : DEFAULT_FAST_ACK_SETTLE_DELAYS_MS;
}

async function createFastAckCommentOnce({
  env,
  token,
  repo,
  itemNumber,
  sourceCommentId = undefined,
  ackMarker = commandAckMarker(sourceCommentId),
  ackMatch = undefined,
  ackDedupeKey = ackMarker,
  ackBody = renderFastAckComment(sourceCommentId),
  sinceMs = 24 * 60 * 60 * 1000,
}) {
  const key = fastAckKey({ repo, itemNumber, ackMarker: ackDedupeKey });
  const pending = inFlightFastAcks.get(key);
  if (pending) return pending;
  const next = createFastAckComment({
    env,
    token,
    repo,
    itemNumber,
    ackMarker,
    ackMatch,
    ackBody,
    sinceMs,
  }).finally(() => {
    inFlightFastAcks.delete(key);
  });
  inFlightFastAcks.set(key, next);
  return next;
}

function fastAckKey({ repo, itemNumber, ackMarker }) {
  return `${String(repo).toLowerCase()}:${itemNumber}:${ackMarker}`;
}

function sleep(delayMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

async function pruneFastAckComments({
  env,
  token,
  repo,
  itemNumber,
  sourceCommentId = undefined,
  ackMarker = commandAckMarker(sourceCommentId),
  ackMatch = undefined,
  sinceMs = 24 * 60 * 60 * 1000,
}) {
  const comments = await listFastAckComments({
    env,
    token,
    repo,
    itemNumber,
    ackMarker,
    ackMatch,
    sinceMs,
  });
  if (!comments.length) return null;
  const hasStatusComment = comments.some(isStatusBearingFastAckComment);
  comments.sort(compareFastAckKeepPriority);
  const keepId = Number(objectValue(comments[0]).id) || null;
  for (const comment of comments) {
    const id = Number(objectValue(comment).id) || 0;
    if (id <= 0 || id === keepId) continue;
    if (hasStatusComment && isStatusBearingFastAckComment(comment)) continue;
    await githubTokenJson({
      env,
      token,
      path: `/repos/${repo}/issues/comments/${id}`,
      method: "DELETE",
      body: undefined,
      errorLabel: "ClawSweeper duplicate ack cleanup",
    }).catch((error) => {
      if (!String(error?.message || "").includes("404")) throw error;
      return null;
    });
  }
  return keepId;
}

function compareFastAckKeepPriority(left, right) {
  const leftStatus = isStatusBearingFastAckComment(left) ? 1 : 0;
  const rightStatus = isStatusBearingFastAckComment(right) ? 1 : 0;
  if (leftStatus !== rightStatus) return rightStatus - leftStatus;
  if (leftStatus > 0) return compareCommentsByUpdatedAtDesc(left, right);
  return compareCommentsByCreatedAt(left, right);
}

function isStatusBearingFastAckComment(comment) {
  const body = String(objectValue(comment).body || "");
  return (
    body.includes("clawsweeper-command-status:") ||
    body.includes("<!-- clawsweeper-command-progress:start -->") ||
    body.includes("<!-- clawsweeper-review-progress:start -->")
  );
}

function compareCommentsByUpdatedAtDesc(left, right) {
  const leftUpdated = String(objectValue(left).updated_at || objectValue(left).created_at || "");
  const rightUpdated = String(objectValue(right).updated_at || objectValue(right).created_at || "");
  return (
    rightUpdated.localeCompare(leftUpdated) ||
    (Number(objectValue(right).id) || 0) - (Number(objectValue(left).id) || 0)
  );
}

function compareCommentsByCreatedAt(left, right) {
  const leftCreated = String(objectValue(left).created_at || "");
  const rightCreated = String(objectValue(right).created_at || "");
  return (
    leftCreated.localeCompare(rightCreated) ||
    (Number(objectValue(left).id) || 0) - (Number(objectValue(right).id) || 0)
  );
}

async function listFastAckComments({
  env,
  token,
  repo,
  itemNumber,
  ackMarker,
  ackMatch = undefined,
  sinceMs = 24 * 60 * 60 * 1000,
}) {
  const comments = [];
  const matchesAckBody = ackMatch || ((body) => body.includes(ackMarker));
  const since =
    sinceMs === null
      ? ""
      : `&since=${encodeURIComponent(new Date(Date.now() - sinceMs).toISOString())}`;
  for (let page = 1; page <= MAX_FAST_ACK_COMMENT_PAGES; page += 1) {
    const payload = await githubTokenJson({
      env,
      token,
      path: `/repos/${repo}/issues/${itemNumber}/comments?per_page=100&page=${page}${since}`,
      method: "GET",
      body: undefined,
      errorLabel: "ClawSweeper ack comment lookup",
    });
    if (!Array.isArray(payload)) return comments;
    for (const comment of payload) {
      if (
        matchesAckBody(String(objectValue(comment).body || "")) &&
        isClawsweeperGithubWebhookSender(objectValue(objectValue(comment).user))
      ) {
        comments.push(comment);
      }
    }
    if (payload.length < 100) return comments;
  }
  throw new FastAckLookupLimitError();
}

function renderFastAckComment(sourceCommentId) {
  return [
    commandAckMarker(sourceCommentId),
    "🦞👀",
    "ClawSweeper picked this up.",
    "",
    "Command router queued. I will update this comment with the next step.",
  ].join("\n");
}

async function addIssueCommentReaction({ env, token, repo, commentId, content }) {
  await githubTokenJson({
    env,
    token,
    path: `/repos/${repo}/issues/comments/${commentId}/reactions`,
    method: "POST",
    body: { content },
    errorLabel: "ClawSweeper comment reaction",
  }).catch((error) => {
    if (!String(error.message || "").includes("422")) {
      console.error("ClawSweeper comment reaction failed");
    }
    return null;
  });
}

async function dispatchClawsweeperComment({
  env,
  token,
  decision,
  statusCommentId,
  sourceDeliveryId,
}: {
  readonly env: DashboardEnv;
  readonly token: string;
  readonly decision: GithubWebhookIssueCommentClassification;
  readonly statusCommentId: number | null;
  readonly sourceDeliveryId?: string;
}) {
  const exactVersion =
    decision.commentUpdatedAt && typeof decision.commentBody === "string"
      ? {
          comment_event_auth: "github_webhook_v1",
          comment_updated_at: decision.commentUpdatedAt,
          comment_body_sha256: await sha256Text(decision.commentBody),
        }
      : {};
  await githubTokenJson({
    env,
    token,
    path: `/repos/${CLAWSWEEPER_REVIEW_REPO}/dispatches`,
    method: "POST",
    body: {
      event_type: "clawsweeper_comment",
      client_payload: {
        target_repo: decision.targetRepo,
        target_branch: decision.targetBranch,
        item_number: decision.itemNumber,
        comment_id: decision.commentId,
        status_comment_id: statusCommentId,
        ...(sourceDeliveryId ? {} : { source_event: "issue_comment" }),
        source_action: decision.sourceAction,
        ...(sourceDeliveryId ? { source_delivery_id: sourceDeliveryId } : {}),
        ...exactVersion,
      },
    },
    errorLabel: "ClawSweeper comment dispatch",
  });
}

async function sha256Text(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hexEncode(new Uint8Array(digest));
}

async function githubTokenJson({
  env = {},
  token,
  path,
  method = "GET",
  body,
  errorLabel,
  apiVersion = "",
}) {
  const init: RequestInit = {
    method,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    headers: {
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "openclaw-clawsweeper-webhook",
      Authorization: `Bearer ${token}`,
      ...(apiVersion ? { "X-GitHub-Api-Version": apiVersion } : {}),
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(githubApiUrl(env, path), init);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `${errorLabel || "GitHub"} ${response.status}${text ? `: ${text.slice(0, 240)}` : ""}`,
    );
  }
  if (response.status === 204) return {};
  return response.json();
}

async function verifyGithubWebhookSignature({ secret, signature, bodyText }) {
  const actual = String(signature || "");
  if (!actual.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bodyText));
  const expected = `sha256=${hexEncode(new Uint8Array(digest))}`;
  return constantTimeEqual(expected, actual);
}

function parseJsonObject(text) {
  let value;
  try {
    value = JSON.parse(text || "null");
  } catch {
    return null;
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function objectValue(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizedLogin(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function repoName(repo) {
  return String(repo || "").split("/")[1] || "";
}

function hexEncode(bytes) {
  let result = "";
  for (let index = 0; index < bytes.length; index += 1) {
    result += bytes[index].toString(16).padStart(2, "0");
  }
  return result;
}

function constantTimeEqual(left, right) {
  const leftBytes = new TextEncoder().encode(String(left));
  const rightBytes = new TextEncoder().encode(String(right));
  let diff = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (leftBytes[index] || 0) ^ (rightBytes[index] || 0);
  }
  return diff === 0;
}

async function statusSnapshot(env) {
  const ttl = numberFrom(env.CACHE_TTL_SECONDS, 20);
  const allowedRepositories = verifiedPublicBayRepositories(env);
  const publicBayScope = publicBayRepositoryScope(allowedRepositories);
  const scopedCached = await readCachedSnapshot(env, ttl, publicBayScope);
  // Unscoped legacy entries are only used to retain the fail-closed response
  // for malformed documents; complete entries must have current scope provenance.
  const cached = scopedCached || (await readCachedSnapshot(env, ttl));
  const cachedProjection = cached ? publicStatusProjection(cached, allowedRepositories) : null;
  // A malformed durable document should fail closed without triggering a
  // costly background collection. A complete legacy document, however, must
  // be rebuilt before it can be copied into the current cache generation.
  if (cachedProjection?.public_projection_complete === false) return cachedProjection;
  if (scopedCached && scopedCached === cached) return cachedProjection;

  const github = createGithubJsonCache(env);
  const generatedAt = new Date().toISOString();
  const errors = [];
  const repo = env.CLAWSWEEPER_REPO || "openclaw/clawsweeper";
  const targetRepos = String(env.TARGET_REPOS || "openclaw/openclaw")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const budget = numberFrom(env.WORKER_BUDGET, 32);
  const activeRunErrors = [];
  // The status-filtered reads cover every run state. An unfiltered listing is
  // slow on this repository's run history and timed out the refresh deadline.
  const [completedRuns, activeRunCandidates] = await Promise.all([
    github(`/repos/${repo}/actions/runs?status=completed&per_page=100`).catch((error) => {
      errors.push(statusTelemetryError("completed_workflow_runs_unavailable", error));
      return null;
    }),
    activeWorkflowRunCandidates(env, repo, activeRunErrors, github),
  ]);
  errors.push(...activeRunErrors);
  // Reconcile observations before splitting lifecycle views, so a completion or
  // rerun retires stale rows everywhere. Feed position cannot establish recency.
  const workflowRuns = uniqueWorkflowRuns([
    ...activeRunCandidates,
    ...(Array.isArray(completedRuns?.workflow_runs) ? completedRuns.workflow_runs : []),
  ]);
  const completedWorkflowRuns = workflowRuns
    .filter((run) => run.status === "completed")
    .sort(newestWorkflowRunFirst);
  const activeRuns = workflowRuns.filter(isActiveWorkflowRun).sort(newestWorkflowRunFirst);
  const workerRuns = activeRuns.filter((run) => !isSupportWorkflowRun(run));
  const supportRuns = activeRuns.filter((run) => isSupportWorkflowRun(run));
  const controlPlane = controlPlaneSnapshot(activeRuns);
  const operationalHealth = summarizeOperationalHealth(
    workflowRuns.filter((run) => !isSupportWorkflowRun(run)),
    generatedAt,
    activeRunErrors.length === 0,
  );
  // Runs beside the sections below. Failed reads are not worth repeating here.
  const agedHealthRequest =
    activeRunErrors.length > 0 &&
    activeRunErrors.every((error) => error === "active_runs_unavailable:census_incomplete")
      ? agedRunHealth(repo, workflowRuns, github).catch(() => null)
      : Promise.resolve(null);
  const failedRuns = completedWorkflowRuns.filter(
    (run) =>
      run.status === "completed" &&
      !isSupportWorkflowRun(run) &&
      isCodexWorkflowFallback(run) &&
      TERMINAL_BAD_CONCLUSIONS.has(String(run.conclusion)),
  );
  const activeJobs = await activeWorkerSnapshot(
    env,
    repo,
    workerRuns,
    github,
    activeRunErrors.length === 0,
  );
  statusCollections.get(env)?.check();
  const [workerHealth, pipeline, applyHealth, closed, storedEvents] = await Promise.all([
    withTimeout(
      recentWorkerHealth(env, repo, completedWorkflowRuns, github),
      workerHealthSectionTimeoutMs(
        workerHealthFetchConcurrency(env),
        env.WORKER_HEALTH_SECTION_TIMEOUT_MS,
      ),
      "worker health",
    ).catch((error) => {
      errors.push(statusTelemetryError("worker_health_unavailable", error));
      return emptyWorkerHealth(generatedAt);
    }),
    withTimeout(
      pipelineItems(env, workerRuns.slice(0, 30), github),
      OPTIONAL_SECTION_TIMEOUT_MS,
      "pipeline",
    ).catch((error) => {
      errors.push(statusTelemetryError("pipeline_unavailable", error));
      return workerRuns.slice(0, 30).map((run) => classifyRun(run));
    }),
    withTimeout(
      applyHealthStatus(env, targetRepos, github),
      OPTIONAL_SECTION_TIMEOUT_MS,
      "apply health",
    ).catch((error) => {
      errors.push(statusTelemetryError("apply_health_unavailable", error));
      return emptyApplyHealthStatus(targetRepos);
    }),
    withTimeout(
      recentClawsweeperClosed(env, targetRepos, github),
      OPTIONAL_SECTION_TIMEOUT_MS,
      "recent closed",
    ).catch((error) => {
      errors.push(statusTelemetryError("recent_closed_unavailable", error));
      return { items: [], stats: emptyClosedStats(generatedAt) };
    }),
    readEvents(env).catch((error) => {
      errors.push(statusTelemetryError("events_unavailable", error));
      return [];
    }),
  ]);
  // The lookup started before these sections. Use it only if it is ready, so it
  // can never delay the snapshot.
  const agedHealth = await withTimeout(agedHealthRequest, 0, "aged run health").catch(() => null);
  errors.push(
    ...activeJobs.errors.map((error) => statusTelemetryError("active_jobs_unavailable", error)),
  );
  errors.push(
    ...workerHealth.errors.map((error) => statusTelemetryError("worker_health_unavailable", error)),
  );
  statusCollections.get(env)?.check();
  const { recent_attempts: _recentAttempts, ...publicWorkerHealth } = workerHealth;

  const snapshot = {
    schema_version: 1,
    generated_at: generatedAt,
    source: {
      target_repository_count: targetRepos.length,
    },
    fleet: {
      worker_budget: budget,
      active_workflow_runs: workerRuns.length,
      queued_workflow_runs: workerRuns.filter((run) => run.status !== "in_progress").length,
      support_workflow_runs: supportRuns.length,
      support_queued_workflow_runs: supportRuns.filter((run) => run.status !== "in_progress")
        .length,
      active_codex_jobs: activeJobs.count,
      failed_recent_runs: failedRuns.length,
      budget_used_percent: budget > 0 ? Math.round((activeJobs.count / budget) * 100) : 0,
      worker_detail_runs: activeJobs.detailRuns,
      worker_detail_fallbacks: activeJobs.fallbacks,
    },
    control_plane: controlPlane,
    health: publicWorkerHealth,
    operational_health: { ...operationalHealth, ...agedHealth },
    workers: activeJobs.workers,
    pipeline,
    bay: { active_census_complete: activeJobs.complete },
    recent: {
      apply_health: applyHealth,
      closed_items: closed.items,
      closed_stats: closed.stats,
      operation_counts: operationEventCounts(storedEvents),
      events: recentActivityEvents(storedEvents, closed.items),
      failed_runs: failedRuns.slice(0, 10).map((run) => workflowRunSummary(run)),
    },
    diagnostics: {
      active_job_sample: activeJobs.sample,
      github_rate: activeJobs.rate,
      errors: errors.slice(0, 20),
    },
  };
  return snapshot;
}

async function attachExactReviewQueueStatus(snapshot, env) {
  const diagnostics = objectValue(snapshot.diagnostics);
  const activeTargets = publicBayActiveTargets(
    snapshot.workers,
    objectValue(snapshot.bay).active_census_complete === true,
    verifiedPublicBayRepositories(env),
  );
  const activeKeys = activeTargets.keys;
  let recentDurablePublicationEvents = null;
  const exactReviewQueueRequest = withTimeout(
    exactReviewQueueStatusSnapshot(env, {
      bayActiveKeys: activeKeys,
      bayActiveLegacyKeys: activeTargets.legacyKeys,
    }),
    OPTIONAL_SECTION_TIMEOUT_MS,
    "exact-review queue",
  );
  const recentDurablePublicationEventsRequest = withTimeout(
    recentDurablePublicationEventsSnapshot(env),
    OPTIONAL_SECTION_TIMEOUT_MS,
    "recent durable publication events",
  );
  const [queueResult, eventsResult] = await Promise.allSettled([
    exactReviewQueueRequest,
    recentDurablePublicationEventsRequest,
  ]);
  const freshExactReviewQueue = queueResult.status === "fulfilled" ? queueResult.value : null;
  let exactReviewQueue = freshExactReviewQueue;
  if (eventsResult.status === "fulfilled") recentDurablePublicationEvents = eventsResult.value;
  const allowedRepositories = verifiedPublicBayRepositories(env);
  const staleStatusSnapshot =
    queueResult.status === "rejected"
      ? await readCachedSnapshot(
          env,
          numberFrom(env.STALE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS),
          publicBayRepositoryScope(allowedRepositories),
        )
      : null;
  const priorExactReviewQueue = objectValue(
    snapshot.exact_review_queue || staleStatusSnapshot?.exact_review_queue,
  );
  const projectedPriorExactReviewQueue = publicExactReviewQueueProjection(
    priorExactReviewQueue,
    allowedRepositories,
  );
  const priorQueueGeneratedAt = Date.parse(
    String(projectedPriorExactReviewQueue.generated_at || ""),
  );
  const priorQueueAgeMs = Date.now() - priorQueueGeneratedAt;
  const priorQueueIsFresh =
    Number.isFinite(priorQueueAgeMs) &&
    priorQueueAgeMs >= 0 &&
    priorQueueAgeMs <= numberFrom(env.STALE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS) * 1000;
  const priorProjection = objectValue(priorExactReviewQueue.bay_projection);
  const priorActivity = publicBayActivity(priorProjection.activity, allowedRepositories);
  const retainedPriorExactReviewQueue =
    queueResult.status === "rejected" &&
    priorQueueIsFresh &&
    projectedPriorExactReviewQueue.collection.state === "complete" &&
    projectedPriorExactReviewQueue.bay_projection.complete === true;
  if (retainedPriorExactReviewQueue) {
    // The optional queue probe can fail while its direct endpoint and the review
    // pipeline remain healthy. Retain the last internally consistent, public-only
    // queue document rather than caching a null projection that empties Overview.
    // Live activity is generation-coupled to the failed probe, so never preserve
    // a prior complete activity aggregate as current evidence.
    exactReviewQueue = {
      ...projectedPriorExactReviewQueue,
      bay_projection: {
        ...projectedPriorExactReviewQueue.bay_projection,
        activity: publicBayActivity(null, allowedRepositories),
      },
    };
  } else if (
    queueResult.status === "fulfilled" &&
    !activeTargets.complete &&
    priorActivity.complete
  ) {
    // A projected cache no longer has correlation keys. Keep its same-generation
    // queue/live aggregate intact instead of combining it with a newer queue census.
    exactReviewQueue = priorExactReviewQueue;
  } else if (exactReviewQueue) {
    const projection = objectValue(exactReviewQueue.bay_projection);
    projection.activity = composePublicBayActivity(projection, activeTargets, allowedRepositories);
  }
  const attached = {
    ...snapshot,
    exact_review_queue: exactReviewQueue,
    recent_durable_publication_events: recentDurablePublicationEvents,
    diagnostics: {
      ...diagnostics,
      // Optional section failures remain useful to the bounded health summary, but
      // rejection text is untrusted and can contain source-specific identifiers.
      exact_review_queue_error: queueResult.status === "rejected",
      recent_durable_publication_events_error: eventsResult.status === "rejected",
    },
  };
  const healthSnapshot = { ...attached, exact_review_queue: freshExactReviewQueue };
  return { ...attached, dashboard_health: summarizeDashboardHealth(healthSnapshot) };
}

async function triageSnapshot(env) {
  const generatedAt = new Date().toISOString();
  const errors = [];
  const repos = triageTargetRepos(env);
  const searchBudget = { remaining: triageSearchRequestBudget(env) };
  const itemLimit = triageItemsPerView(env, repos.length, searchBudget.remaining);
  const repoSnapshots = [];
  for (let index = 0; index < repos.length; index += 1) {
    const repo = repos[index];
    if (searchBudget.remaining < 1) {
      errors.push(`${repo} triage skipped: search budget exhausted before broad snapshot`);
      repoSnapshots.push(emptyTriageRepoSnapshot(repo));
      continue;
    }
    repoSnapshots.push(
      await triageSnapshotForRepo(
        env,
        repo,
        errors,
        itemLimit,
        searchBudget,
        repos.length - index - 1,
      ),
    );
  }
  const views = mergeTriageRepoViews(repoSnapshots, itemLimit);
  const counts = Object.fromEntries(views.map((view) => [view.id, view.total_count]));
  return {
    schema_version: 1,
    generated_at: generatedAt,
    source: {
      target_repositories: repos,
      label_prefix: TRIAGE_LABEL_PREFIX,
      item_limit_per_view: itemLimit,
      search_request_budget_remaining: searchBudget.remaining,
    },
    counts,
    views,
    diagnostics: {
      errors: errors.slice(0, 20),
    },
  };
}

async function prProofTriageSnapshot(env) {
  const generatedAt = new Date().toISOString();
  const errors = [];
  const repos = prProofTargetRepos(env);
  const itemLimit = prProofItemsPerView(env);
  const repoSnapshots = await Promise.all(
    repos.map((repo) => prProofSnapshotForRepo(env, repo, errors, itemLimit)),
  );
  const views = mergePrProofRepoViews(repoSnapshots, itemLimit);
  const counts = Object.fromEntries(views.map((view) => [view.id, view.total_count]));
  return {
    schema_version: 1,
    generated_at: generatedAt,
    source: {
      target_repositories: repos,
      labels: PR_PROOF_LABEL_NAMES,
      item_limit_per_view: itemLimit,
    },
    counts,
    views,
    diagnostics: {
      errors: errors.slice(0, 20),
    },
  };
}

function emptyTriageRepoSnapshot(repo) {
  return {
    repository: repo,
    labels: [],
    views: TRIAGE_VIEWS.map((view) => ({
      id: view.id,
      repository: repo,
      title: view.title,
      description: view.description,
      query: null,
      github_url: null,
      total_count: 0,
      items: [],
    })),
  };
}

async function triageSnapshotForRepo(
  env,
  repo,
  errors,
  itemLimit,
  searchBudget,
  remainingRepoCount,
) {
  const repoLabels = await repoClawsweeperLabels(env, repo).catch((error) => {
    errors.push(`${repo} labels: ${error.message}`);
    return [];
  });
  const discoveredLabels = repoLabels.map((label) => label.name);
  const rootView = await triageViewForRepo(
    env,
    repo,
    TRIAGE_VIEWS[0],
    discoveredLabels,
    errors,
    itemLimit,
  );
  if (rootView.query) {
    searchBudget.remaining -= rootView.search_failed
      ? triageSearchPageCount(itemLimit, itemLimit)
      : triageSearchPageCount(itemLimit, rootView.total_count);
  }
  const rootIsComplete = rootView.total_count <= rootView.items.length;
  const fallbackItemLimit = Math.min(itemLimit, TRIAGE_FOCUSED_FALLBACK_ITEMS_PER_VIEW);
  const reservedRootSearches = remainingRepoCount * triageSearchPageCount(itemLimit, itemLimit);
  const focusedViews = [];
  let budgetExhausted = false;
  for (const view of TRIAGE_VIEWS.slice(1)) {
    if (rootIsComplete) {
      focusedViews.push(
        triageViewFromItems(repo, view, discoveredLabels, rootView.items, itemLimit),
      );
      continue;
    }
    const query = triageSearchQuery(repo, view, discoveredLabels);
    if (query && searchBudget.remaining - reservedRootSearches >= 1) {
      searchBudget.remaining -= triageSearchPageCount(fallbackItemLimit, fallbackItemLimit);
      focusedViews.push(
        await triageViewForRepo(
          env,
          repo,
          view,
          discoveredLabels,
          errors,
          fallbackItemLimit,
          rootView.items,
          itemLimit,
        ),
      );
      continue;
    }
    if (query) budgetExhausted = true;
    focusedViews.push(triageViewFromItems(repo, view, discoveredLabels, rootView.items, itemLimit));
  }
  if (budgetExhausted) {
    errors.push(
      `${repo} focused triage fallback: search budget exhausted; using loaded broad rows`,
    );
  }
  const views = [rootView, ...focusedViews];
  return {
    repository: repo,
    labels: repoLabels,
    views,
  };
}

async function prProofSnapshotForRepo(env, repo, errors, itemLimit) {
  const repoLabels = await repoProofLabels(env, repo).catch((error) => {
    errors.push(`${repo} proof labels: ${error.message}`);
    return [];
  });
  const discoveredLabels = repoLabels.map((label) => label.name);
  const views = [];
  for (const view of PR_PROOF_VIEWS) {
    views.push(await prProofViewForRepo(env, repo, view, discoveredLabels, errors, itemLimit));
  }
  return {
    repository: repo,
    labels: repoLabels,
    views,
  };
}

function triageViewFromItems(repo, definition, discoveredLabels, sourceItems, itemLimit) {
  const query = triageSearchQuery(repo, definition, discoveredLabels);
  if (!query) {
    return {
      id: definition.id,
      repository: repo,
      title: definition.title,
      description: definition.description,
      query: null,
      github_url: null,
      item_limit: itemLimit,
      total_count: 0,
      items: [],
    };
  }
  const items = (sourceItems || [])
    .filter((item) => triageItemMatchesView(item, definition, discoveredLabels))
    .sort(newestTriageCreatedFirst)
    .slice(0, itemLimit);
  return {
    id: definition.id,
    repository: repo,
    title: definition.title,
    description: definition.description,
    query,
    github_url: githubSearchUrl(query),
    item_limit: itemLimit,
    total_count: items.length,
    items,
  };
}

function triageItemMatchesView(item, definition, discoveredLabels) {
  return labeledItemMatchesView(item, definition, discoveredLabels);
}

function labeledItemMatchesView(item, definition, discoveredLabels) {
  const labels = new Set((item.labels || []).map((label) => label.name.toLowerCase()));
  const available = new Set(discoveredLabels.map((label) => label.toLowerCase()));
  const allLabels = (definition.allLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  const withoutLabels = (definition.withoutLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  let anyLabels = [];
  if (definition.anyLabels === "discovered") {
    anyLabels = discoveredLabels;
  } else {
    anyLabels = (definition.anyLabels || []).filter((label) => available.has(label.toLowerCase()));
  }
  if ((definition.allLabels || []).length && allLabels.length !== definition.allLabels.length) {
    return false;
  }
  if (definition.anyLabels && anyLabels.length === 0) return false;
  if (allLabels.some((label) => !labels.has(label.toLowerCase()))) return false;
  if (withoutLabels.some((label) => labels.has(label.toLowerCase()))) return false;
  if (anyLabels.length && !anyLabels.some((label) => labels.has(label.toLowerCase()))) {
    return false;
  }
  return true;
}

function triageItemsPerView(env, repoCount = 1, searchBudget = triageSearchRequestBudget(env)) {
  const configured = Math.min(
    MAX_TRIAGE_ITEMS_PER_VIEW,
    Math.max(1, numberFrom(env.TRIAGE_ITEMS_PER_VIEW, DEFAULT_TRIAGE_ITEMS_PER_VIEW)),
  );
  const rootPagesPerRepo = Math.max(
    1,
    Math.floor(Math.max(1, searchBudget - 1) / Math.max(1, repoCount)),
  );
  return Math.min(configured, rootPagesPerRepo * TRIAGE_SEARCH_PAGE_SIZE);
}

function triageSearchRequestBudget(env) {
  return hasGithubAuth(env) ? 28 : 9;
}

function triageSearchPageCount(limit, totalCount) {
  return Math.ceil(Math.min(limit, Math.max(1, Number(totalCount || 0))) / TRIAGE_SEARCH_PAGE_SIZE);
}

function prProofItemsPerView(env) {
  return Math.min(
    MAX_TRIAGE_ITEMS_PER_VIEW,
    Math.max(1, numberFrom(env.PR_PROOF_ITEMS_PER_VIEW, DEFAULT_PR_PROOF_ITEMS_PER_VIEW)),
  );
}

function mergeTriageRepoViews(repoSnapshots, itemLimit) {
  return TRIAGE_VIEWS.map((definition) => {
    const repoViews = repoSnapshots.map((repo) =>
      repo.views.find((view) => view.id === definition.id),
    );
    const items = repoViews
      .flatMap((view) => view?.items || [])
      .sort(newestTriageCreatedFirst)
      .slice(0, itemLimit);
    const totalCount = repoViews.reduce((total, view) => total + (view?.total_count || 0), 0);
    const combinedQuery = combinedTriageSearchQuery(repoSnapshots, definition, repoViews);
    const viewItemLimit =
      Math.max(...repoViews.map((view) => view?.item_limit || 0).filter(Boolean)) || itemLimit;
    return {
      id: definition.id,
      title: definition.title,
      description: definition.description,
      total_count: totalCount,
      query: combinedQuery,
      github_url: combinedQuery ? githubSearchUrl(combinedQuery) : null,
      item_limit: viewItemLimit,
      items,
    };
  });
}

function mergePrProofRepoViews(repoSnapshots, itemLimit) {
  return PR_PROOF_VIEWS.map((definition) => {
    const repoViews = repoSnapshots.map((repo) =>
      repo.views.find((view) => view.id === definition.id),
    );
    const items = repoViews
      .flatMap((view) => view?.items || [])
      .sort(newestTriageCreatedFirst)
      .slice(0, itemLimit);
    const totalCount = repoViews.reduce((total, view) => total + (view?.total_count || 0), 0);
    const combinedQuery = combinedPrProofSearchQuery(repoSnapshots, definition, repoViews);
    const viewItemLimit =
      Math.max(...repoViews.map((view) => view?.item_limit || 0).filter(Boolean)) || itemLimit;
    return {
      id: definition.id,
      title: definition.title,
      description: definition.description,
      total_count: totalCount,
      query: combinedQuery,
      github_url: combinedQuery ? githubSearchUrl(combinedQuery) : null,
      item_limit: viewItemLimit,
      items,
    };
  });
}

function combinedTriageSearchQuery(repoSnapshots, definition, repoViews) {
  const repos = repoViews
    .filter((view) => view?.query)
    .map((view) => view.repository)
    .filter(Boolean);
  if (!repos.length) return null;
  const parts = [...repos.map((repo) => `repo:${repo}`), "is:issue", "is:open"];
  if (definition.anyLabels === "discovered") {
    const labels = [
      ...new Set(
        repoSnapshots
          .filter((repo) => repos.includes(repo.repository))
          .flatMap((repo) => repo.labels.map((label) => label.name)),
      ),
    ].sort();
    if (!labels.length) return null;
    parts.push(`label:${labels.map(quoteSearchValue).join(",")}`);
  } else if (definition.anyLabels?.length) {
    parts.push(`label:${definition.anyLabels.map(quoteSearchValue).join(",")}`);
  }
  for (const label of definition.allLabels || []) parts.push(`label:${quoteSearchValue(label)}`);
  for (const label of definition.withoutLabels || [])
    parts.push(`-label:${quoteSearchValue(label)}`);
  return parts.join(" ");
}

function combinedPrProofSearchQuery(repoSnapshots, definition, repoViews) {
  const repos = repoViews
    .filter((view) => view?.query)
    .map((view) => view.repository)
    .filter(Boolean);
  if (!repos.length) return null;
  const parts = [...repos.map((repo) => `repo:${repo}`), "is:pr", "is:open"];
  const availableLabels = [
    ...new Set(
      repoSnapshots
        .filter((repo) => repos.includes(repo.repository))
        .flatMap((repo) => repo.labels.map((label) => label.name)),
    ),
  ];
  appendProofSearchLabels(parts, definition, availableLabels);
  return parts.join(" ");
}

async function triageViewForRepo(
  env,
  repo,
  definition,
  discoveredLabels,
  errors,
  itemLimit,
  fallbackSourceItems = null,
  fallbackItemLimit = itemLimit,
) {
  const query = triageSearchQuery(repo, definition, discoveredLabels);
  if (!query) {
    return {
      id: definition.id,
      repository: repo,
      title: definition.title,
      description: definition.description,
      query: null,
      github_url: null,
      item_limit: itemLimit,
      total_count: 0,
      items: [],
    };
  }
  const search = await githubIssueSearch(env, query, itemLimit).catch((error) => {
    errors.push(`${repo} ${definition.id}: ${error.message}`);
    if (fallbackSourceItems) {
      return {
        ...triageViewFromItems(
          repo,
          definition,
          discoveredLabels,
          fallbackSourceItems,
          fallbackItemLimit,
        ),
        search_failed: true,
      };
    }
    return {
      id: definition.id,
      repository: repo,
      title: definition.title,
      description: definition.description,
      query,
      github_url: githubSearchUrl(query),
      item_limit: itemLimit,
      total_count: 0,
      items: [],
      search_failed: true,
    };
  });
  if (search.search_failed) return search;
  return {
    id: definition.id,
    repository: repo,
    title: definition.title,
    description: definition.description,
    query,
    github_url: githubSearchUrl(query),
    item_limit: itemLimit,
    total_count: search.total_count || 0,
    items: Array.isArray(search.items)
      ? search.items.map((issue) => normalizeTriageIssue(repo, issue))
      : [],
  };
}

async function prProofViewForRepo(env, repo, definition, discoveredLabels, errors, itemLimit) {
  const query = prProofSearchQuery(repo, definition, discoveredLabels);
  const viewItemLimit = Math.min(itemLimit, Math.max(1, definition.itemLimit || itemLimit));
  if (!query) {
    return {
      id: definition.id,
      repository: repo,
      title: definition.title,
      description: definition.description,
      query: null,
      github_url: null,
      item_limit: viewItemLimit,
      total_count: 0,
      items: [],
    };
  }
  const search = await githubIssueSearch(env, query, viewItemLimit).catch((error) => {
    errors.push(`${repo} ${definition.id}: ${error.message}`);
    return { total_count: 0, items: [] };
  });
  return {
    id: definition.id,
    repository: repo,
    title: definition.title,
    description: definition.description,
    query,
    github_url: githubSearchUrl(query),
    item_limit: viewItemLimit,
    total_count: search.total_count || 0,
    items: Array.isArray(search.items)
      ? search.items.map((issue) => normalizeProofPullRequest(repo, issue))
      : [],
  };
}

function triageSearchQuery(repo, definition, discoveredLabels) {
  const available = new Set(discoveredLabels.map((label) => label.toLowerCase()));
  const allLabels = (definition.allLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  const withoutLabels = (definition.withoutLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  let anyLabels = [];
  if (definition.anyLabels === "discovered") {
    anyLabels = discoveredLabels;
  } else {
    anyLabels = (definition.anyLabels || []).filter((label) => available.has(label.toLowerCase()));
  }
  if ((definition.allLabels || []).length && allLabels.length !== definition.allLabels.length) {
    return null;
  }
  if (definition.anyLabels && anyLabels.length === 0) return null;
  const parts = [`repo:${repo}`, "is:issue", "is:open"];
  if (anyLabels.length) parts.push(`label:${anyLabels.map(quoteSearchValue).join(",")}`);
  for (const label of allLabels) parts.push(`label:${quoteSearchValue(label)}`);
  for (const label of withoutLabels) parts.push(`-label:${quoteSearchValue(label)}`);
  return parts.join(" ");
}

function prProofSearchQuery(repo, definition, discoveredLabels) {
  const parts = [`repo:${repo}`, "is:pr", "is:open"];
  if (!appendProofSearchLabels(parts, definition, discoveredLabels)) return null;
  return parts.join(" ");
}

function appendProofSearchLabels(parts, definition, discoveredLabels) {
  const available = new Set(discoveredLabels.map((label) => label.toLowerCase()));
  const allLabels = (definition.allLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  const withoutLabels = (definition.withoutLabels || []).filter((label) =>
    available.has(label.toLowerCase()),
  );
  let anyLabels = [];
  if (definition.anyLabels === "proof") {
    anyLabels = PR_PROOF_LABEL_NAMES.filter((label) => available.has(label.toLowerCase()));
  } else {
    anyLabels = (definition.anyLabels || []).filter((label) => available.has(label.toLowerCase()));
  }
  if ((definition.allLabels || []).length && allLabels.length !== definition.allLabels.length) {
    return false;
  }
  if (definition.anyLabels && anyLabels.length === 0) return false;
  if (anyLabels.length) parts.push(`label:${anyLabels.map(quoteSearchValue).join(",")}`);
  for (const label of allLabels) parts.push(`label:${quoteSearchValue(label)}`);
  for (const label of withoutLabels) parts.push(`-label:${quoteSearchValue(label)}`);
  return true;
}

function newestTriageCreatedFirst(left, right) {
  const created = Date.parse(right?.created_at || "") - Date.parse(left?.created_at || "");
  if (Number.isFinite(created) && created !== 0) return created;
  const updated = Date.parse(right?.updated_at || "") - Date.parse(left?.updated_at || "");
  if (Number.isFinite(updated) && updated !== 0) return updated;
  const leftNumber = Number(left?.number);
  const rightNumber = Number(right?.number);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return rightNumber - leftNumber;
  }
  return 0;
}

async function repoClawsweeperLabels(env, repo) {
  const labels = [];
  for (let page = 1; page <= 4; page += 1) {
    const rows = await githubJson(env, `/repos/${repo}/labels?per_page=100&page=${page}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    labels.push(
      ...rows
        .filter((label) => String(label.name || "").startsWith(TRIAGE_LABEL_PREFIX))
        .map((label) => ({
          name: String(label.name || ""),
          color: String(label.color || ""),
          description: String(label.description || ""),
        })),
    );
    if (rows.length < 100) break;
  }
  return labels.sort((left, right) => left.name.localeCompare(right.name));
}

async function repoProofLabels(env, repo) {
  const names = new Set(PR_PROOF_LABEL_NAMES.map((label) => label.toLowerCase()));
  const labels = [];
  for (let page = 1; page <= 4; page += 1) {
    const rows = await githubJson(env, `/repos/${repo}/labels?per_page=100&page=${page}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    labels.push(
      ...rows
        .filter((label) => names.has(String(label.name || "").toLowerCase()))
        .map((label) => ({
          name: String(label.name || ""),
          color: String(label.color || ""),
          description: String(label.description || ""),
        })),
    );
    if (rows.length < 100) break;
  }
  return labels.sort((left, right) => left.name.localeCompare(right.name));
}

async function githubIssueSearch(env, query, perPage) {
  const limit = Math.min(MAX_TRIAGE_ITEMS_PER_VIEW, Math.max(1, perPage));
  const pageSize = Math.min(TRIAGE_SEARCH_PAGE_SIZE, limit);
  const firstPage = await githubIssueSearchPage(env, query, pageSize, 1);
  const totalCount = Number(firstPage?.total_count || 0);
  const items = Array.isArray(firstPage?.items) ? [...firstPage.items] : [];
  const wantedItems = Math.min(limit, totalCount || items.length);
  const pageCount = Math.ceil(wantedItems / pageSize);
  for (let page = 2; page <= pageCount; page += 1) {
    const nextPage = await githubIssueSearchPage(env, query, pageSize, page);
    if (!Array.isArray(nextPage?.items) || nextPage.items.length === 0) break;
    items.push(...nextPage.items);
  }
  return {
    ...firstPage,
    total_count: totalCount,
    items: items.slice(0, limit),
  };
}

async function githubIssueSearchPage(env, query, perPage, page) {
  return githubJson(
    env,
    `/search/issues?q=${encodeURIComponent(query)}&per_page=${perPage}&page=${page}&sort=created&order=desc`,
  );
}

function normalizeTriageIssue(repo, issue) {
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map((label) => ({
        name: String(label.name || ""),
        color: String(label.color || ""),
      }))
    : [];
  return {
    repository: repo,
    number: issue.number,
    title: issue.title || "",
    url: issue.html_url,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    comments: issue.comments || 0,
    author: issue.user?.login || null,
    assignees: Array.isArray(issue.assignees)
      ? issue.assignees.map((assignee) => assignee.login).filter(Boolean)
      : [],
    labels,
  };
}

function normalizeProofPullRequest(repo, issue) {
  const normalized = normalizeTriageIssue(repo, issue);
  return {
    ...normalized,
    proof_state: proofStateFromLabels(normalized.labels),
  };
}

function proofStateFromLabels(labels) {
  const names = new Set((labels || []).map((label) => label.name.toLowerCase()));
  const has = (name) => names.has(name);
  if (has("proof: override")) return "Override";
  if (has("proof: sufficient") && has("triage: needs-real-behavior-proof")) {
    return "Sufficient + needs label";
  }
  if (has("proof: sufficient")) return "Sufficient";
  if (has("triage: mock-only-proof")) return "Mock-only proof";
  if (has("triage: needs-real-behavior-proof")) return "Needs proof";
  return "";
}

function triageTargetRepos(env) {
  const configured = String(env.TRIAGE_TARGET_REPOS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (configured.length) return configured;
  const targetRepos = String(env.TARGET_REPOS || "openclaw/openclaw")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return targetRepos.length ? [targetRepos[0]] : ["openclaw/openclaw"];
}

function prProofTargetRepos(env) {
  const configured = String(env.PR_PROOF_TARGET_REPOS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (configured.length) return configured;
  return triageTargetRepos(env);
}

function quoteSearchValue(value) {
  return JSON.stringify(String(value));
}

function githubSearchUrl(query) {
  return `https://github.com/issues?q=${encodeURIComponent(query)}&s=created&o=desc`;
}

async function activeWorkerSnapshot(
  env,
  repo,
  runs,
  github: GithubJsonReader = (path) => githubJson(env, path),
  runCensusComplete = false,
) {
  const detailRunLimit = Math.max(
    1,
    numberFrom(env.WORKER_DETAIL_RUN_LIMIT, DEFAULT_WORKER_DETAIL_RUN_LIMIT),
  );
  const fetchConcurrency = Math.max(
    1,
    Math.floor(numberFrom(env.WORKER_JOB_FETCH_CONCURRENCY, DEFAULT_WORKER_JOB_FETCH_CONCURRENCY)),
  );
  const detailRuns: WorkflowRunSummary[] = runs.slice(0, detailRunLimit);
  const results = await mapWithConcurrency(
    detailRuns,
    fetchConcurrency,
    async (run) => {
      try {
        const jobSnapshot = await workflowJobsForRunSnapshot(env, repo, run, github);
        const jobs = jobSnapshot.jobs;
        const activeJobs = jobs.filter((job) => isActiveWorkflowJob(job));
        return {
          run,
          workers: activeJobs
            .filter((job) => isDashboardWorkerJob(job, run))
            .map((job) => normalizeWorkerJob(run, job)),
          codexWorkers: activeJobs.filter((job) => isCodexWorkerJob(job)).length,
          hasWorkerJobs: jobs.some((job) => isDashboardWorkerJob(job, run)),
          complete: jobSnapshot.complete,
          error: null,
        };
      } catch (error) {
        return {
          run,
          workers: [],
          codexWorkers: 0,
          hasWorkerJobs: false,
          complete: false,
          error: statusTelemetryError("active_jobs_unavailable", error),
        };
      }
    },
    statusRequestSignal(env),
  );
  const workers = [];
  const errors = [];
  let fallbacks = 0;
  let codexWorkers = 0;
  for (const result of results) {
    codexWorkers += result.codexWorkers;
    if (result.error) {
      errors.push(result.error);
      if (isCodexWorkflowFallback(result.run)) {
        workers.push(normalizeFallbackWorker(result.run));
        fallbacks += 1;
        codexWorkers += 1;
      }
      continue;
    }
    if (result.workers.length) {
      workers.push(...result.workers);
    } else if (!result.hasWorkerJobs && isCodexWorkflowFallback(result.run)) {
      workers.push(normalizeFallbackWorker(result.run));
      fallbacks += 1;
      codexWorkers += 1;
    }
  }
  for (const run of runs.slice(detailRunLimit)) {
    if (!isCodexWorkflowFallback(run)) continue;
    workers.push(normalizeFallbackWorker(run));
    fallbacks += 1;
    codexWorkers += 1;
  }
  workers.sort(
    (left, right) =>
      workerStatusRank(left.status) - workerStatusRank(right.status) ||
      laneRank(left.mode) - laneRank(right.mode) ||
      Date.parse(left.started_at || "") - Date.parse(right.started_at || ""),
  );
  await attachWorkerTargets(env, workers, errors);
  return {
    count: codexWorkers,
    workers,
    detailRuns: detailRuns.length,
    fallbacks,
    sample: workers.slice(0, 25).map((worker) => ({
      run_url: worker.run_url,
      run_title: worker.workflow_title,
      job: worker.name,
      status: worker.status,
      current_step: worker.current_step,
      started_at: worker.started_at,
    })),
    rate: null,
    complete:
      runCensusComplete === true &&
      detailRuns.length === runs.length &&
      results.every((result) => result.complete === true),
    errors,
  };
}

export function recentWorkerHealthRunSample(runs: WorkflowRunSummary[]) {
  return runs
    .filter(
      (run) =>
        run.status === "completed" && !isSupportWorkflowRun(run) && isCodexWorkflowFallback(run),
    )
    .sort(newestWorkflowRunFirst)
    .slice(0, RECENT_WORKER_HEALTH_RUN_LIMIT);
}

async function recentWorkerHealth(
  env,
  repo,
  runs: WorkflowRunSummary[],
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const cacheKey = `worker-health:v3:${String(repo || "").toLowerCase()}`;
  const completedRuns = recentWorkerHealthRunSample(runs);
  const sampleKey = JSON.stringify(
    completedRuns.map((run) => [String(run.id), run.run_attempt]).sort(),
  );
  const cached = await readStoredJson(env, cacheKey);
  // The repository slot may outlive a rerun. Reuse its aggregate only while
  // the selected completed attempts are unchanged, or old failures survive it.
  if (cached?.sample_key === sampleKey) return workerHealthStorageProjection(cached);

  const fetchConcurrency = workerHealthFetchConcurrency(env);
  const results = await mapWithConcurrency(
    completedRuns,
    fetchConcurrency,
    async (run) => {
      try {
        const jobSnapshot = await workflowJobsForRunSnapshot(env, repo, run, github);
        return {
          attempts: jobSnapshot.jobs
            .filter((job) => isCodexWorkerJob(job))
            .map((job) => workerHealthAttempt(run, job))
            .filter(Boolean),
          error: jobSnapshot.complete ? null : "worker_health_unavailable",
        };
      } catch (error) {
        return {
          attempts: [],
          error: statusTelemetryError("worker_health_unavailable", error),
        };
      }
    },
    statusRequestSignal(env),
  );
  const attempts = results.flatMap((result) => result.attempts);
  const successfulByKey = new Map();
  for (const attempt of attempts) {
    if (attempt.outcome !== "success") continue;
    const timestamp = Date.parse(attempt.started_at || "");
    const previous = successfulByKey.get(attempt.key) || 0;
    if (Number.isFinite(timestamp) && timestamp > previous) {
      successfulByKey.set(attempt.key, timestamp);
    }
  }
  const failures = attempts
    .filter((attempt) => attempt.outcome === "failure")
    .map((attempt) => {
      const successAt = successfulByKey.get(attempt.key) || 0;
      const failedAt = Date.parse(attempt.started_at || "");
      return {
        ...attempt,
        recovered: Number.isFinite(failedAt) && successAt > failedAt,
      };
    })
    .sort((left, right) => Date.parse(right.started_at || "") - Date.parse(left.started_at || ""));
  const successfulAttempts = attempts.filter((attempt) => attempt.outcome === "success").length;
  const cancelledAttempts = attempts.filter((attempt) => attempt.outcome === "cancelled").length;
  const measuredAttempts = successfulAttempts + failures.length;
  const recoveredFailures = failures.filter((failure) => failure.recovered).length;
  const health = {
    sampled_runs: completedRuns.length,
    attempts: measuredAttempts,
    successful_attempts: successfulAttempts,
    failed_attempts: failures.length,
    cancelled_attempts: cancelledAttempts,
    recovered_failures: recoveredFailures,
    unresolved_failures: failures.length - recoveredFailures,
    error_rate_percent: ratePercent(failures.length, measuredAttempts),
    recovery_rate_percent: failures.length ? ratePercent(recoveredFailures, failures.length) : null,
    recent_attempts: [...attempts]
      .sort(
        (left, right) =>
          Date.parse(right.completed_at || right.started_at || "") -
          Date.parse(left.completed_at || left.started_at || ""),
      )
      .slice(0, RECENT_WORKER_HEALTH_RUN_LIMIT * 2),
    failures: failures.slice(0, 10),
    errors: results.flatMap((result) => (result.error ? [result.error] : [])).slice(0, 10),
    updated_at: new Date().toISOString(),
  };
  await writeStoredJson(
    env,
    cacheKey,
    { ...workerHealthStorageProjection(health), sample_key: sampleKey },
    numberFrom(env.WORKER_HEALTH_CACHE_TTL_SECONDS, WORKER_HEALTH_CACHE_TTL_SECONDS),
  );
  return health;
}

function workerHealthStorageProjection(health) {
  return {
    sampled_runs: health.sampled_runs,
    attempts: health.attempts,
    successful_attempts: health.successful_attempts,
    failed_attempts: health.failed_attempts,
    cancelled_attempts: health.cancelled_attempts,
    recovered_failures: health.recovered_failures,
    unresolved_failures: health.unresolved_failures,
    error_rate_percent: health.error_rate_percent,
    recovery_rate_percent: health.recovery_rate_percent,
    // The per-attempt source records contain unbounded workflow metadata. Aggregate
    // it before durable caching; live callers retain it only long enough to update
    // the in-memory status projection for the current request.
    recent_attempts: [],
    failures: publicStatusValue(health.failures, "failures", 0),
    // A cached partial sample must retain the same failure signal as its first read.
    errors: health.errors
      .slice(0, 10)
      .map((error) => statusTelemetryError("worker_health_unavailable", error)),
    updated_at: health.updated_at,
  };
}

function emptyWorkerHealth(updatedAt) {
  return {
    sampled_runs: 0,
    attempts: 0,
    successful_attempts: 0,
    failed_attempts: 0,
    cancelled_attempts: 0,
    recovered_failures: 0,
    unresolved_failures: 0,
    error_rate_percent: 0,
    recovery_rate_percent: null,
    recent_attempts: [],
    failures: [],
    errors: [],
    updated_at: updatedAt,
  };
}

function boundedBayTimingDuration(startedAt, completedAt) {
  const started = Date.parse(String(startedAt || ""));
  const completed = Date.parse(String(completedAt || ""));
  const duration = completed - started;
  if (!Number.isFinite(started) || !Number.isFinite(completed) || duration < 0) return null;
  if (duration > BAY_TIMING_MAX_SAMPLE_MS) return null;
  return duration;
}

function workerHealthAttempt(run, job) {
  if (String(job?.status || "") !== "completed") return null;
  const runItem = classifyRun(run);
  const target = workerTargetFromJob(runItem, job?.name);
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const failedStep = steps.find((step) =>
    TERMINAL_BAD_CONCLUSIONS.has(String(step?.conclusion || "")),
  );
  const conclusion = String(failedStep?.conclusion || job?.conclusion || "");
  const outcome =
    conclusion === "cancelled"
      ? "cancelled"
      : failedStep || TERMINAL_BAD_CONCLUSIONS.has(conclusion)
        ? "failure"
        : conclusion === "success" || conclusion === "neutral"
          ? "success"
          : null;
  if (!outcome) return null;
  const jobConclusion = String(job?.conclusion || run?.conclusion || "");
  const terminalOutcome =
    jobConclusion === "cancelled"
      ? "cancelled"
      : TERMINAL_BAD_CONCLUSIONS.has(jobConclusion)
        ? "failure"
        : jobConclusion === "success" || jobConclusion === "neutral"
          ? "success"
          : null;
  const itemNumbers = [...target.itemNumbers].sort((left, right) => left - right);
  const targetKey =
    target.repository && itemNumbers.length
      ? `${String(target.repository).toLowerCase()}#${itemNumbers.join(",")}`
      : `${String(run.name || "").toLowerCase()}|${String(run.display_title || job?.name || "")
          .toLowerCase()
          .replace(/\[clawsweeper-recovery-attempt=\d+\]/g, "")
          .replace(/\s+/g, " ")
          .trim()}`;
  const startedAt = job?.started_at || run.created_at || null;
  const completedAt = job?.completed_at || run.updated_at || startedAt;
  const actionSteps =
    steps.length <= PUBLIC_BAY_ACTION_STEP_LIMIT
      ? steps.map((step, index) => ({
          number: step?.number ?? index + 1,
          name: String(step?.name || ""),
          status: String(step?.status || ""),
          conclusion: step?.conclusion ?? null,
        }))
      : undefined;
  return {
    key: targetKey,
    outcome,
    terminal_outcome: terminalOutcome,
    workflow_title: runItem.title,
    job_name: String(job?.name || runItem.title || "Codex worker"),
    repository: target.repository,
    item_numbers: itemNumbers,
    conclusion: conclusion || null,
    failed_step: failedStep ? String(failedStep.name || "Unknown step") : null,
    url: job?.html_url || run.html_url,
    run_id: run.id,
    job_id: job?.id || null,
    started_at: startedAt,
    completed_at: completedAt,
    steps: actionSteps,
    total_duration_ms: boundedBayTimingDuration(run.created_at || startedAt, completedAt),
  };
}

function ratePercent(numerator, denominator) {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : 0;
}

async function attachWorkerTargets(env, workers, errors) {
  statusCollections.get(env)?.check();
  const references = new Map();
  for (const worker of workers) {
    for (const number of worker.item_numbers || []) {
      if (!worker.repository || !Number.isInteger(number) || number <= 0) continue;
      const key = workerTargetKey(worker.repository, number);
      if (!references.has(key)) {
        references.set(key, {
          repository: worker.repository,
          number,
        });
      }
    }
  }
  if (!references.size) return;

  const targets = new Map();
  await Promise.all(
    [...references.keys()].map(async (key) => {
      const cached = await readStoredJson(env, `worker-target:${key}`);
      if (cached?.title) targets.set(key, cached);
    }),
  );

  statusCollections.get(env)?.check();
  const missingByRepository = new Map();
  for (const [key, reference] of references) {
    if (targets.has(key)) continue;
    const bucket = missingByRepository.get(reference.repository) || [];
    bucket.push(reference);
    missingByRepository.set(reference.repository, bucket);
  }

  if (missingByRepository.size && hasGithubAuth(env)) {
    await Promise.all(
      [...missingByRepository.entries()].flatMap(([repository, repoReferences]) =>
        chunk(repoReferences, WORKER_TARGET_BATCH_SIZE).map(async (batch) => {
          statusCollections.get(env)?.check();
          try {
            const fetched = await fetchWorkerTargetBatch(env, repository, batch);
            statusCollections.get(env)?.check();
            for (const target of fetched) {
              const key = workerTargetKey(target.repository, target.number);
              targets.set(key, target);
            }
            await Promise.all(
              fetched.map((target) =>
                writeStoredJson(
                  env,
                  `worker-target:${workerTargetKey(target.repository, target.number)}`,
                  target,
                  numberFrom(env.WORKER_TARGET_CACHE_TTL_SECONDS, WORKER_TARGET_CACHE_TTL_SECONDS),
                ),
              ),
            );
          } catch (error) {
            errors.push(statusTelemetryError("active_jobs_unavailable", error));
          }
        }),
      ),
    );
  }

  for (const worker of workers) {
    worker.target_items = (worker.item_numbers || [])
      .map((number) => targets.get(workerTargetKey(worker.repository, number)))
      .filter(Boolean);
  }
}

async function fetchWorkerTargetBatch(env, repository, references) {
  const [owner, name] = String(repository || "").split("/");
  if (!owner || !name || !references.length) return [];
  const aliases = references
    .map(
      (reference, index) => `
        target${index}: issueOrPullRequest(number: ${Number(reference.number)}) {
          __typename
          ... on Issue { title url }
          ... on PullRequest { title url }
        }`,
    )
    .join("\n");
  const data = await githubGraphql(
    env,
    `query WorkerTargetTitles($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        ${aliases}
      }
    }`,
    { owner, name },
  );
  const repo = data?.repository || {};
  return references.flatMap((reference, index) => {
    const item = repo[`target${index}`];
    if (!item?.title || !item?.url) return [];
    return [
      {
        repository,
        number: reference.number,
        title: String(item.title),
        url: String(item.url),
        type: item.__typename === "PullRequest" ? "pull_request" : "issue",
      },
    ];
  });
}

function workerTargetKey(repository, number) {
  return `${String(repository || "").toLowerCase()}#${number}`;
}

function chunk(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function mapWithConcurrency<Item, Result>(
  items: Item[],
  concurrency: number,
  mapper: (item: Item, index: number) => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result[]> {
  if (!items.length) return [];
  const results = Array.from({ length: items.length }) as Result[];
  let nextIndex = 0;
  const workerCount = Math.min(items.length, concurrency);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        signal?.throwIfAborted();
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await mapper(items[index], index);
      }
    }),
  );
  return results;
}

function boundedWorkflowJobCensus(
  value: unknown,
  run: WorkflowRunSummary,
  claimedComplete: boolean,
) {
  const source = Array.isArray(value) ? value : [];
  const limit = WORKER_JOB_PAGE_LIMIT * 100;
  const bounded = source.slice(0, limit);
  const seenJobIds = new Set<number>();
  const jobs = bounded.filter((job) => {
    if (job === null || typeof job !== "object" || Array.isArray(job)) return false;
    const record = objectValue(job);
    if (
      !Number.isSafeInteger(record.id) ||
      Number(record.id) <= 0 ||
      !Number.isSafeInteger(record.run_id) ||
      Number(record.run_id) !== Number(run.id) ||
      (record.run_attempt !== undefined && record.run_attempt !== run.run_attempt) ||
      seenJobIds.has(Number(record.id))
    ) {
      return false;
    }
    seenJobIds.add(Number(record.id));
    return true;
  });
  const bindingComplete = source.length <= limit && jobs.length === source.length;
  return { jobs, complete: claimedComplete === true && bindingComplete };
}

export async function workflowJobsForRunSnapshot(
  env,
  repo,
  run: WorkflowRunSummary,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  if (!Number.isSafeInteger(run.run_attempt) || Number(run.run_attempt) < 1) {
    throw new Error("Workflow run attempt unavailable");
  }
  const runId = run.id;
  // Reruns keep their run ID. Bind both caches and pagination to the selected
  // attempt so a prior terminal job or a newer rerun cannot replace its workers.
  const key = `workflow-jobs:${repo}:${runId}:${run.run_attempt}`;
  const cachedRecord = objectValue(await readStoredJson(env, key));
  if (
    cachedRecord.schema_version === 2 &&
    Array.isArray(cachedRecord.jobs) &&
    typeof cachedRecord.complete === "boolean"
  ) {
    const totalCount =
      Number.isSafeInteger(cachedRecord.total_count) && Number(cachedRecord.total_count) >= 0
        ? Number(cachedRecord.total_count)
        : null;
    return boundedWorkflowJobCensus(
      cachedRecord.jobs,
      run,
      cachedRecord.complete === true &&
        totalCount !== null &&
        cachedRecord.jobs.length === totalCount,
    );
  }
  const jobs = [];
  let complete = false;
  let expectedTotalCount: number | null = null;
  for (let page = 1; page <= WORKER_JOB_PAGE_LIMIT; page += 1) {
    const payload = await github(
      `/repos/${repo}/actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
    );
    if (!Array.isArray(payload?.jobs)) break;
    const pageJobs = payload.jobs;
    const totalCount = payload?.total_count;
    if (
      pageJobs.length > 100 ||
      !Number.isSafeInteger(totalCount) ||
      Number(totalCount) < 0 ||
      (expectedTotalCount !== null && Number(totalCount) !== expectedTotalCount)
    ) {
      break;
    }
    expectedTotalCount = Number(totalCount);
    jobs.push(...pageJobs);
    if (jobs.length === expectedTotalCount) {
      complete = true;
      break;
    }
    // A short page can precede more jobs; only an empty page stops progress.
    if (jobs.length > expectedTotalCount || pageJobs.length === 0) break;
  }
  const census = boundedWorkflowJobCensus(jobs, run, complete);
  const hasActiveWorker = census.jobs.some(
    (job) => isActiveWorkflowJob(job) && isDashboardWorkerJob(job, run),
  );
  // GitHub can report the run completed before its last job settles, so require both.
  const terminal =
    run.status === "completed" &&
    census.complete &&
    census.jobs.every((job) => job.status === "completed");
  await writeStoredJson(
    env,
    key,
    {
      schema_version: 2,
      complete: census.complete,
      total_count: expectedTotalCount,
      jobs: census.jobs,
    },
    terminal
      ? WORKER_JOB_TERMINAL_CACHE_TTL_SECONDS
      : hasActiveWorker
        ? numberFrom(env.WORKER_JOB_CACHE_TTL_SECONDS, WORKER_JOB_CACHE_TTL_SECONDS)
        : WORKER_JOB_IDLE_CACHE_TTL_SECONDS,
  );
  return census;
}

function isActiveWorkflowJob(job) {
  return ACTIVE_RUN_STATUSES.has(String(job?.status || ""));
}

function isCodexWorkerJob(job) {
  const name = String(job?.name || "");
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  if (steps.some((step) => /setup-codex/i.test(String(step?.name || "")))) return true;
  return /review shard|review, comment, and apply event item|review commit|plan and review cluster|execute and apply cluster actions|assist/i.test(
    name,
  );
}

function isExactReviewPublicationJob(job, run?: WorkflowRunSummary) {
  const name = String(job?.name || "");
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const workflow = `${run?.name || ""} ${run?.display_title || ""}`;
  return (
    /publish (?:exact )?review artifacts?/i.test(name) ||
    (/publish exact review batch/i.test(workflow) && /^publish$/i.test(name)) ||
    steps.some((step) =>
      /claim durable exact review publication|claim one durable publication batch|finalize healthy members under a fenced heartbeat|publish event result and apply safe close|complete durable exact review publication|apply review artifacts|publish review artifact action ledger|commit review records/i.test(
        String(step?.name || ""),
      ),
    )
  );
}

function isDashboardWorkerJob(job, run?: WorkflowRunSummary) {
  return isCodexWorkerJob(job) || isExactReviewPublicationJob(job, run);
}

function normalizeWorkerJob(run, job) {
  const runItem = classifyRun(run);
  const target = workerTargetFromJob(runItem, job.name);
  const mode = workerMode(runItem.mode, job.name);
  const steps = Array.isArray(job.steps)
    ? job.steps.map((step) => ({
        number: numberOrNull(step.number),
        name: String(step.name || "Unnamed step"),
        status: String(step.status || "unknown"),
        conclusion: nullableString(step.conclusion),
      }))
    : [];
  const current =
    steps.find((step) => step.status === "in_progress") ||
    steps.find((step) => QUEUED_RUN_STATUSES.has(step.status)) ||
    null;
  const completedSteps = steps.filter((step) => step.status === "completed").length;
  const startedAt = job.started_at || run.created_at || null;
  return {
    id: job.id,
    source: "job",
    is_codex_worker: isCodexWorkerJob(job),
    name: String(job.name || runItem.title || "Codex worker"),
    mode,
    stage: runItem.stage,
    status: String(job.status || run.status || "unknown"),
    conclusion: nullableString(job.conclusion),
    repository: target.repository,
    item_number: target.itemNumbers.length === 1 ? target.itemNumbers[0] : null,
    item_numbers: target.itemNumbers,
    workflow_title: runItem.title,
    run_id: run.id,
    run_url: run.html_url,
    job_url: job.html_url || run.html_url,
    started_at: startedAt,
    updated_at: run.updated_at || null,
    elapsed_ms: startedAt ? Math.max(0, Date.now() - Date.parse(startedAt)) : null,
    current_step: current?.name || workerStatusLabel(job.status, job.conclusion),
    progress: {
      completed: completedSteps,
      total: steps.length,
    },
    steps,
  };
}

function workerMode(runMode, jobName) {
  const name = String(jobName || "").toLowerCase();
  if (name.includes("assist")) return "assist";
  if (name.includes("review commit")) return "commit-review";
  return runMode;
}

function normalizeFallbackWorker(run) {
  const item = classifyRun(run);
  return {
    id: `run-${run.id}`,
    source: "workflow-fallback",
    is_codex_worker: true,
    name: item.title || item.workflow || "Codex worker",
    mode: item.mode,
    stage: item.stage,
    status: item.status,
    conclusion: item.conclusion,
    repository: item.repository,
    item_number: item.item_number,
    item_numbers: item.item_number ? [item.item_number] : [],
    workflow_title: item.title,
    run_id: item.id,
    run_url: item.run_url,
    job_url: item.run_url,
    started_at: item.started_at,
    updated_at: item.updated_at,
    elapsed_ms: item.elapsed_ms,
    current_step: item.stage,
    progress: {
      completed: 0,
      total: 0,
    },
    steps: [],
  };
}

function workerTargetFromJob(runItem, jobName) {
  const match = String(jobName || "").match(
    /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]+(?:,[0-9]+)*)/,
  );
  return {
    repository: match?.[1] || runItem.repository,
    itemNumbers: match?.[2]
      ? match[2]
          .split(",")
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value > 0)
      : runItem.item_number
        ? [runItem.item_number]
        : [],
  };
}

function workerStatusLabel(status, conclusion) {
  if (status === "completed") return conclusion || "completed";
  if (QUEUED_RUN_STATUSES.has(String(status || ""))) return "Waiting for runner";
  return status || "Starting";
}

function workerStatusRank(status) {
  if (status === "in_progress") return 0;
  if (QUEUED_RUN_STATUSES.has(String(status || ""))) return 1;
  return 2;
}

// GitHub counts runs from an index, then omits rows whose run already left the
// requested status, so a busy census often ends short of its own count. Delays
// and stalls depend only on older runs, which rarely change status. List those
// separately, and answer only when every one of them is accounted for.
async function agedRunHealth(repo: string, observedRuns, github: GithubJsonReader) {
  const now = Date.now();
  const cutoff = now - OPERATIONAL_QUEUE_DEGRADED_MS + AGED_RUN_CUTOFF_MARGIN_MS;
  const created = encodeURIComponent(`<=${new Date(cutoff).toISOString()}`);
  const lists = await Promise.all(
    ACTIVE_RUN_STATUS_FILTERS.map(async (status) => {
      const page = await github(
        `/repos/${repo}/actions/runs?status=${status}&per_page=100&created=${created}`,
      );
      const runs = page?.workflow_runs;
      const complete =
        Array.isArray(runs) &&
        runs.length === page.total_count &&
        new Set(runs.map((run) => run?.id)).size === runs.length &&
        runs.every(
          (run) =>
            Number.isSafeInteger(run?.id) &&
            run.status === status &&
            Number.isFinite(Date.parse(run.created_at)),
        );
      return complete ? runs : null;
    }),
  );
  if (lists.includes(null)) return null;
  const agedRuns = new Set(lists.flat());
  // The newest observation of each run wins, as in the other dashboard views.
  const runs = uniqueWorkflowRuns([...agedRuns, ...observedRuns]);
  // If that is an older active run missing from these lists, it changed between reads.
  const unexplained = runs.some(
    (run) =>
      ACTIVE_RUN_STATUSES.has(run?.status) &&
      !(Date.parse(run.created_at) > cutoff) &&
      !agedRuns.has(run),
  );
  if (unexplained) return null;
  const health = summarizeOperationalHealth(
    runs.filter((run) => !isSupportWorkflowRun(run)),
    new Date(now).toISOString(),
    true,
  );
  return {
    status: health.status,
    queued_over_threshold: health.queued_over_threshold,
    oldest_queued_minutes: health.oldest_queued_minutes,
    running_over_threshold: health.running_over_threshold,
    oldest_running_minutes: health.oldest_running_minutes,
  };
}

async function activeWorkflowRunCandidates(
  env,
  repo,
  errors,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const pages = await Promise.all(
    ACTIVE_RUN_STATUS_FILTERS.map(async (status) => {
      for (let attempt = 0; ; attempt += 1) {
        const workflowRuns = [];
        let expectedTotalCount: number | null = null;
        let complete = false;
        let changedDuringRead = false;
        // Include the oldest runs without allowing a large backlog to make the
        // status refresh unbounded. An unfinished census must remain unknown.
        for (let page = 1; page <= ACTIVE_RUN_PAGE_LIMIT; page += 1) {
          const runs = await github(
            `/repos/${repo}/actions/runs?status=${status}&per_page=100${page > 1 ? `&page=${page}` : ""}`,
            { fresh: attempt > 0 },
          ).catch((error) => {
            errors.push(statusTelemetryError("active_runs_unavailable", error));
            return undefined;
          });
          if (runs === undefined) return workflowRuns;
          if (!Array.isArray(runs?.workflow_runs) || runs.workflow_runs.length > 100) break;
          const totalCount = runs.total_count;
          if (totalCount !== undefined) {
            if (!Number.isSafeInteger(totalCount) || totalCount < 0) break;
            if (expectedTotalCount !== null && totalCount !== expectedTotalCount) {
              changedDuringRead = true;
              break;
            }
            expectedTotalCount = totalCount;
          }
          workflowRuns.push(...runs.workflow_runs);
          if (uniqueWorkflowRuns(workflowRuns).length !== workflowRuns.length) {
            changedDuringRead = true;
            break;
          }
          if (expectedTotalCount !== null && workflowRuns.length >= expectedTotalCount) {
            complete = workflowRuns.length === expectedTotalCount;
            changedDuringRead = !complete;
            break;
          }
          // GitHub can return a short page before the declared total is reached.
          if (
            runs.workflow_runs.length < 100 &&
            (expectedTotalCount === null || runs.workflow_runs.length === 0)
          ) {
            complete = expectedTotalCount === null;
            changedDuringRead = !complete;
            break;
          }
        }
        // Actions can change between pages, or even between its count and rows.
        // Rebuild that census once from fresh reads; never combine generations.
        if (changedDuringRead && attempt === 0) continue;
        if (!complete) errors.push("active_runs_unavailable:census_incomplete");
        return workflowRuns;
      }
    }),
  );
  return uniqueWorkflowRuns(pages.flat());
}

function isActiveWorkflowRun(run) {
  const status = String(run?.status || "");
  if (!ACTIVE_RUN_STATUSES.has(status)) return false;
  if (!QUEUED_RUN_STATUSES.has(status)) return true;
  const changedAt = Date.parse(String(run?.updated_at || run?.created_at || ""));
  if (!Number.isFinite(changedAt)) return true;
  return Date.now() - changedAt <= DEFAULT_STALE_QUEUED_WORKFLOW_MS;
}

function uniqueWorkflowRuns(runs) {
  const seen = new Map();
  for (const run of runs) {
    const key =
      run?.id ??
      run?.html_url ??
      `${run?.name || ""}:${run?.display_title || ""}:${run?.created_at || ""}`;
    if (!key) continue;
    const previous = seen.get(String(key));
    if (previous) {
      // A rerun keeps its ID but advances its attempt. Within that generation,
      // prefer the last update, then terminal state for equal-second timestamps.
      // Remaining ties retain the first feed's whole observation.
      const newer =
        (run?.run_attempt || 0) - (previous?.run_attempt || 0) ||
        (Date.parse(run?.updated_at || "") || 0) - (Date.parse(previous?.updated_at || "") || 0) ||
        Number(run?.status === "completed") - Number(previous?.status === "completed");
      if (newer <= 0) continue;
    }
    seen.set(String(key), run);
  }
  return [...seen.values()];
}

function isSupportWorkflowRun(run) {
  const name = String(run?.name || "").trim();
  if (SUPPORT_WORKFLOW_NAMES.has(name)) return true;
  const title = String(run?.display_title || "").trim();
  if (SUPPORT_WORKFLOW_NAMES.has(title)) return true;
  const lower = `${name} ${title}`.toLowerCase();
  return lower.includes("dashboard ci status") || lower.includes("github_activity");
}

function newestWorkflowRunFirst(left, right) {
  return Date.parse(right.created_at || "") - Date.parse(left.created_at || "");
}

async function pipelineItems(
  env,
  runs,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const items = [];
  const prCandidates = [];
  for (const run of runs) {
    const item = classifyRun(run);
    if (item.item_number && item.repository) prCandidates.push(item);
    items.push(item);
  }
  await attachStoredCiStatuses(env, prCandidates);
  if (env.INCLUDE_CI_STATUS === "1") {
    await Promise.all(
      prCandidates
        .filter((item) => !item.ci || item.ci.source === "workflow" || item.ci.state === "unknown")
        .slice(0, 4)
        .map((item) => attachCiStatus(env, item, github)),
    );
  }
  return items.sort(
    (left, right) =>
      laneRank(left.mode) - laneRank(right.mode) ||
      Date.parse(right.started_at || "") - Date.parse(left.started_at || ""),
  );
}

function classifyRun(run) {
  const title = String(run.display_title || run.name || "");
  const workflow = String(run.name || "");
  const extracted = title.match(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/);
  const lower = `${workflow} ${title}`.toLowerCase();
  let mode = "background-review";
  let stage = "running";
  if (lower.includes("review event item")) {
    mode = "exact-review";
    stage = "reviewing";
  } else if (lower.includes("apply clawsweeper closures")) {
    mode = "apply";
    stage = "closing";
  } else if (lower.includes("commit review")) {
    mode = "commit-review";
    stage = "reviewing";
  } else if (lower.includes("hot")) {
    mode = "hot-review";
    stage = "reviewing";
  }
  return {
    id: run.id,
    mode,
    stage,
    status: run.status,
    conclusion: run.conclusion,
    repository: extracted?.[1] || null,
    item_number: extracted?.[2] ? Number(extracted[2]) : null,
    title,
    workflow,
    run_url: run.html_url,
    started_at: run.created_at,
    updated_at: run.updated_at,
    elapsed_ms: Date.now() - Date.parse(run.created_at || new Date().toISOString()),
    ci: workflowRunCi(run),
  };
}

function workflowRunCi(run) {
  const status = String(run.status || "");
  const conclusion = String(run.conclusion || "");
  if (status === "completed") {
    return {
      state: TERMINAL_BAD_CONCLUSIONS.has(conclusion) ? "red" : "green",
      source: "workflow",
      label: conclusion || "completed",
      total: 1,
      failing: TERMINAL_BAD_CONCLUSIONS.has(conclusion) ? 1 : 0,
      pending: 0,
    };
  }
  return {
    state: "pending",
    source: "workflow",
    label: status || "running",
    total: 1,
    failing: 0,
    pending: 1,
  };
}

async function attachStoredCiStatuses(env, items) {
  if (!items.length) return;
  await Promise.all(
    items.map(async (item) => {
      const stored = await readCiStatus(env, item.repository, item.item_number);
      if (stored) item.ci = stored;
    }),
  );
}

async function attachCiStatus(
  env,
  item,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  try {
    const pr = await github(`/repos/${item.repository}/pulls/${item.item_number}`);
    if (!pr?.head?.sha) return;
    // A head can carry more than one page of check runs (openclaw PRs often
    // have 100-300), so read every page before counting failures.
    const checksPath = (page: number) =>
      `/repos/${item.repository}/commits/${pr.head.sha}/check-runs?per_page=100&page=${page}`;
    const first = await github(checksPath(1));
    const total = Number(first?.total_count);
    const pageCount =
      Number.isSafeInteger(total) && total > 100 ? Math.min(10, Math.ceil(total / 100)) : 1;
    const rest = await Promise.all(
      Array.from({ length: pageCount - 1 }, (_, index) => github(checksPath(index + 2))),
    );
    const runs = [first, ...rest].flatMap((page) =>
      Array.isArray(page?.check_runs) ? page.check_runs : [],
    );
    const failing = runs.filter(
      (check) =>
        check.status === "completed" &&
        !["success", "neutral", "skipped"].includes(String(check.conclusion)),
    );
    const pending = runs.filter((check) => check.status !== "completed");
    item.ci = {
      state: failing.length ? "red" : pending.length ? "pending" : "green",
      head_sha: pr.head.sha,
      total: runs.length,
      failing: failing.length,
      pending: pending.length,
      source: "live",
    };
  } catch (error) {
    if (!item.ci)
      item.ci = { state: "unknown", source: "live", error: String(error?.message || error) };
  }
}

async function applyHealthStatus(
  env,
  targetRepos,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const items = await Promise.all(
    targetRepos.map((targetRepo) => readApplyHealthMarker(env, targetRepo, github)),
  );
  const attention = items.filter((item) => applyHealthNeedsAttention(item.status));
  return {
    items,
    attention_count: attention.length,
    latest_attention_at: latestIso(attention.map((item) => item.updated_at)),
  };
}

async function readApplyHealthMarker(
  env,
  targetRepo,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const stateRepo = String(env.CLAWSWEEPER_STATE_REPO || CLAWSWEEPER_STATE_REPO);
  const stateRef = String(env.CLAWSWEEPER_STATE_REF || CLAWSWEEPER_STATE_REF);
  const repoSlug = String(targetRepo || "").replace(/\//g, "-");
  const statusPath = `results/sweep-status/${repoSlug}.json`;
  try {
    const content = await github(
      `/repos/${stateRepo}/contents/${githubPath(statusPath)}?ref=${encodeURIComponent(stateRef)}`,
    );
    const status = parseJsonObject(decodeGithubContent(content?.content)) || {};
    const health = objectValue(status.apply_health);
    const skipReasons = numericRecord(health.skip_reasons);
    const nextActions = applyHealthNextActions(health.next_actions);
    const cursor = objectValue(health.cursor);
    return {
      target_repo: nullableString(status.target_repo) || targetRepo,
      status_path: statusPath,
      state: nullableString(status.state),
      detail: nullableString(status.detail),
      run_url: nullableString(health.run_url) || nullableString(status.run_url),
      updated_at: nullableString(health.generated_at) || nullableString(status.updated_at),
      mode: nullableString(health.mode),
      status: nullableString(health.status) || "unavailable",
      summary: nullableString(health.summary),
      examined: optionalNumber(health.examined),
      action_records: numberOrNull(health.action_records),
      processed: numberOrNull(health.processed),
      processed_limit: numberOrNull(health.processed_limit),
      close_limit: numberOrNull(health.close_limit),
      closed: numberOrNull(health.closed),
      comment_synced: numberOrNull(health.comment_synced),
      skipped: numberOrNull(health.skipped),
      skip_reasons: skipReasons,
      cursor_required: health.cursor_required === true,
      lanes: applyHealthLanes(health.lanes),
      next_actions: nextActions,
      next_action_buckets: numericRecord(health.next_action_buckets),
      cycle: applyHealthCycle(health.cycle),
      attention_reasons: Array.isArray(health.attention_reasons)
        ? health.attention_reasons
            .map((reason) => String(reason))
            .filter(Boolean)
            .slice(0, 8)
        : [],
      cursor: cursor.next_after_number
        ? {
            next_after_number: numberOrNull(cursor.next_after_number),
            next_after_apply_checked_at: nullableString(cursor.next_after_apply_checked_at),
            updated_at: nullableString(cursor.updated_at),
          }
        : null,
    };
  } catch {
    return {
      target_repo: targetRepo,
      status_path: statusPath,
      state: null,
      detail: null,
      run_url: null,
      updated_at: null,
      mode: null,
      status: "unavailable",
      summary: null,
      processed: null,
      processed_limit: null,
      close_limit: null,
      closed: null,
      comment_synced: null,
      skipped: null,
      skip_reasons: {},
      cursor_required: false,
      lanes: emptyApplyHealthLanes(),
      next_actions: [],
      next_action_buckets: {},
      cycle: emptyApplyHealthCycle(),
      attention_reasons: [],
      cursor: null,
    };
  }
}

function emptyApplyHealthStatus(targetRepos) {
  return {
    items: targetRepos.map((targetRepo) => ({
      target_repo: targetRepo,
      status_path: `results/sweep-status/${String(targetRepo || "").replace(/\//g, "-")}.json`,
      status: "unavailable",
      updated_at: null,
      skip_reasons: {},
      cursor_required: false,
      lanes: emptyApplyHealthLanes(),
      next_actions: [],
      next_action_buckets: {},
      cycle: emptyApplyHealthCycle(),
      attention_reasons: [],
      cursor: null,
    })),
    attention_count: 0,
    latest_attention_at: null,
  };
}

function applyHealthNeedsAttention(status) {
  return ["attention", "blocked", "degraded", "failed", "needs_attention", "warning"].includes(
    String(status || "").toLowerCase(),
  );
}

function applyHealthLanes(value) {
  const source = objectValue(value);
  return {
    closure: applyHealthLane(source.closure),
    comment_sync: applyHealthLane(source.comment_sync),
  };
}

function emptyApplyHealthLanes() {
  return {
    closure: applyHealthLane(null),
    comment_sync: applyHealthLane(null),
  };
}

function applyHealthLane(value) {
  const source = objectValue(value);
  return {
    processed: numberOrNull(source.processed),
    closed: numberOrNull(source.closed),
    comment_synced: numberOrNull(source.comment_synced),
    skipped: numberOrNull(source.skipped),
    skip_reasons: numericRecord(source.skip_reasons),
  };
}

function applyHealthNextActions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      const source = objectValue(entry);
      const reason = nullableString(source.reason);
      if (!reason) return null;
      return {
        reason,
        count: numberOrNull(source.count),
        bucket: nullableString(source.bucket),
        owner: nullableString(source.owner),
        retryable: Boolean(source.retryable),
        label: nullableString(source.label),
        summary: nullableString(source.summary),
        next_step: nullableString(source.next_step),
      };
    })
    .filter(Boolean)
    .slice(0, 12);
}

function applyHealthCycle(value) {
  const source = objectValue(value);
  return {
    basis: nullableString(source.basis),
    apply_ready_count: optionalNumber(source.apply_ready_count),
    candidate_counts: applyHealthCandidateCounts(source.candidate_counts),
    window_size: optionalNumber(source.window_size),
    estimated_full_cycle_windows: optionalNumber(source.estimated_full_cycle_windows),
    estimated_full_cycle_minutes: optionalNumber(source.estimated_full_cycle_minutes),
    scheduled_interval_minutes: optionalNumber(source.scheduled_interval_minutes),
    label: nullableString(source.label),
  };
}

function emptyApplyHealthCycle() {
  return {
    basis: null,
    apply_ready_count: null,
    candidate_counts: null,
    window_size: null,
    estimated_full_cycle_windows: null,
    estimated_full_cycle_minutes: null,
    scheduled_interval_minutes: null,
    label: null,
  };
}
function applyHealthCandidateCounts(value) {
  const source = objectValue(value);
  const keys = [
    "confirmed_proposal",
    "guarded_retry",
    "proof_required",
    "promotion_total",
    "promotion_eligible",
    "promotion_cooldown_eligible",
    "cooldown_eligible_total",
    "inconsistent_or_stale",
  ];
  if (!keys.some((key) => Number.isFinite(Number(source[key])))) return null;
  return Object.fromEntries(keys.map((key) => [key, numberOrNull(source[key]) || 0]));
}
function latestIso(values) {
  const timestamps = values
    .map((value) => Date.parse(value || ""))
    .filter((value) => Number.isFinite(value));
  if (!timestamps.length) return null;
  return new Date(Math.max(...timestamps)).toISOString();
}

function numericRecord(value) {
  const record = objectValue(value);
  return Object.fromEntries(
    Object.entries(record)
      .map(([key, count]) => ({ key, count: numberOrNull(count) }))
      .filter((entry) => entry.count !== null && entry.count > 0)
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((entry) => [entry.key, entry.count]),
  );
}

function githubPath(value) {
  return String(value).split("/").map(encodeURIComponent).join("/");
}

function decodeGithubContent(value) {
  const binary = atob(String(value || "").replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder().decode(bytes);
}

async function recentClawsweeperClosed(
  env,
  repos,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const trustedBotLogins = clawsweeperBotLogins(env);
  const cacheKey = [
    "recent-closed",
    repos.map((repo) => String(repo).toLowerCase()).join(","),
    [...trustedBotLogins].sort().join(","),
  ].join(":");
  const cached = await readStoredJson(env, cacheKey);
  if (cached?.items && Array.isArray(cached.items) && cached?.stats) return cached;

  const since = new Date(Date.now() - CLOSED_STATS_HOURS * 60 * 60 * 1000).toISOString();
  const rows = await Promise.all(
    repos.map((repo) => recentClawsweeperClosedForRepo(env, repo, since, trustedBotLogins, github)),
  );
  const items = rows
    .flat()
    .sort((left, right) => Date.parse(right.closed_at || "") - Date.parse(left.closed_at || ""));
  const result = {
    items: items.slice(0, RECENT_CLOSED_LIMIT),
    stats: closedStats(items, since),
  };
  await writeStoredJson(
    env,
    cacheKey,
    result,
    numberFrom(env.RECENT_CLOSED_CACHE_TTL_SECONDS, RECENT_CLOSED_CACHE_TTL_SECONDS),
  ).catch(() => undefined);
  return result;
}

async function recentClawsweeperClosedForRepo(
  env,
  repo,
  since,
  trustedBotLogins,
  github: GithubJsonReader = (path) => githubJson(env, path),
) {
  const items = [];
  const firstPage = await github(closedIssuesPath(repo, since, 1)).catch(() => []);
  const pages = [Array.isArray(firstPage) ? firstPage : []];
  if (pages[0].length >= 100 && CLOSED_STATS_PAGE_LIMIT > 1) {
    const remainingPages = await Promise.all(
      Array.from({ length: CLOSED_STATS_PAGE_LIMIT - 1 }, (_, index) =>
        github(closedIssuesPath(repo, since, index + 2)).catch(() => []),
      ),
    );
    pages.push(...remainingPages.map((issues) => (Array.isArray(issues) ? issues : [])));
  }
  for (const issues of pages) {
    for (const item of issues) {
      if (!isClawsweeperClosedItem(item, since, trustedBotLogins)) continue;
      items.push({
        repository: repo,
        number: item.number,
        type: item.pull_request ? "PR" : "Issue",
        title: item.title || "",
        url: item.html_url,
        closed_at: item.closed_at,
        closed_by: item.closed_by?.login || null,
      });
    }
  }
  return items;
}

function closedIssuesPath(repo, since, page) {
  return `/repos/${repo}/issues?state=closed&sort=updated&direction=desc&since=${encodeURIComponent(
    since,
  )}&per_page=100&page=${page}`;
}

function isClawsweeperClosedItem(item, since, trustedBotLogins) {
  if (!item?.closed_at) return false;
  if (!trustedBotLogins.has(String(item.closed_by?.login || ""))) return false;
  return Date.parse(item.closed_at) >= Date.parse(since);
}

function recentActivityEvents(storedEvents, closedItems) {
  const rows = [];
  const seen = new Set();
  const storedCloseItemKeys = new Set();
  for (const event of Array.isArray(storedEvents) ? storedEvents : []) {
    const key = activityEventKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    const itemKey = activityItemKey(event);
    if (isStoredCloseEvent(event) && itemKey) storedCloseItemKeys.add(itemKey);
    rows.push(event);
  }
  for (const item of Array.isArray(closedItems) ? closedItems : []) {
    const itemKey = activityItemKey(item);
    if (itemKey && storedCloseItemKeys.has(itemKey)) continue;
    const event = activityEventFromClosedItem(item);
    const key = activityEventKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(event);
  }
  return rows
    .sort(
      (left, right) =>
        Date.parse(right.received_at || right.closed_at || "") -
        Date.parse(left.received_at || left.closed_at || ""),
    )
    .slice(0, 25);
}

function operationEventCounts(storedEvents) {
  const counts = {
    failed_review_retries: 0,
    failed_review_retry_exhaustions: 0,
    bot_owned_proof_decisions_requested: 0,
    bot_owned_proof_dispatches: 0,
  };
  for (const event of Array.isArray(storedEvents) ? storedEvents : []) {
    countOperationEvent(event, counts);
  }
  return counts;
}

function countOperationEvent(event, counts) {
  const key = [event.event_type, event.mode, event.stage, event.status]
    .map((value) =>
      String(value || "")
        .toLowerCase()
        .replaceAll("-", "_"),
    )
    .join(" ");
  if (
    key.includes("failed_review_retry_exhausted") ||
    key.includes("failed_review_retries_exhausted")
  ) {
    counts.failed_review_retry_exhaustions += 1;
  } else if (key.includes("failed_review_retry")) {
    counts.failed_review_retries += 1;
  }
  if (
    key.includes("bot_owned_proof_decision_requested") ||
    key.includes("maintainer_proof_decision_requested") ||
    key.includes("needs_maintainer_proof_decision") ||
    key.includes("bot_proof_decision_planned") ||
    key.includes("bot_proof_decision_posted")
  ) {
    counts.bot_owned_proof_decisions_requested += 1;
  }
  if (
    key.includes("bot_owned_proof_dispatched") ||
    key.includes("bot_owned_proof_capture_dispatched") ||
    key.includes("bot_proof_mantis_request_planned") ||
    key.includes("bot_proof_mantis_request_posted")
  ) {
    counts.bot_owned_proof_dispatches += 1;
  }
}

function activityEventFromClosedItem(item) {
  return {
    event_type: "clawsweeper.item_closed",
    mode: "closed",
    stage: item.type || "item",
    status: "closed",
    repository: item.repository,
    item_number: item.number,
    item_url: item.url,
    title: item.title,
    received_at: item.closed_at,
    source: "closed_items",
  };
}

function activityEventKey(event) {
  return [
    event.event_type || "",
    event.item_url || "",
    event.item_number || "",
    event.id || event.received_at || "",
  ].join(":");
}

function activityItemKey(event) {
  if (event.repository && event.item_number) return `${event.repository}#${event.item_number}`;
  const url = nullableString(event.item_url || event.url);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)(?:\/|$)/);
    return match ? `${match[1]}#${match[2]}` : null;
  } catch {
    return null;
  }
}

function isStoredCloseEvent(event) {
  return event.event_type === "clawsweeper.item_closed" && event.status === "executed";
}

function clawsweeperBotLogins(env) {
  const configured = String(env.CLAWSWEEPER_BOT_LOGINS || "")
    .split(",")
    .map((login) => login.trim())
    .filter(Boolean);
  return new Set(configured.length ? configured : CLAWSWEEPER_APP_BOT_LOGINS);
}

function closedStats(items, since) {
  const byRepo = {};
  let issues = 0;
  let prs = 0;
  for (const item of items) {
    const repoStats = byRepo[item.repository] || { total: 0, issues: 0, prs: 0 };
    repoStats.total += 1;
    if (item.type === "PR") {
      prs += 1;
      repoStats.prs += 1;
    } else {
      issues += 1;
      repoStats.issues += 1;
    }
    byRepo[item.repository] = repoStats;
  }
  return {
    window_hours: CLOSED_STATS_HOURS,
    since,
    total: items.length,
    issues,
    prs,
    by_repository: byRepo,
  };
}

function emptyClosedStats(generatedAt) {
  return {
    window_hours: CLOSED_STATS_HOURS,
    since: new Date(Date.parse(generatedAt) - CLOSED_STATS_HOURS * 60 * 60 * 1000).toISOString(),
    total: 0,
    issues: 0,
    prs: 0,
    by_repository: {},
  };
}

const STATUS_SNAPSHOT_KEY = "snapshot";
const STATUS_SNAPSHOT_BAY_SCOPE_KEY_PREFIX = "snapshot:bay-scope:v2:";

function cachedStatusSnapshotKey(publicBayScope) {
  return `${STATUS_SNAPSHOT_BAY_SCOPE_KEY_PREFIX}${
    publicBayScope ? encodeURIComponent(publicBayScope) : "_"
  }`;
}

function statusPublicationTime(body: string, now: number): number | null {
  try {
    const snapshot = JSON.parse(body);
    const at = Date.parse(snapshot?.generated_at);
    return snapshot?.schema_version === 1 &&
      snapshot.public_projection_complete === true &&
      Number.isFinite(at) &&
      at <= now + 60_000
      ? at
      : null;
  } catch {
    return null;
  }
}

async function writeCachedStatusSnapshot(store, body, publicBayScope) {
  await writeStatusStoreText(store, cachedStatusSnapshotKey(publicBayScope), body);
}

export async function readCachedSnapshot(env, ttlSeconds, expectedBayScope?: string) {
  if (!env.STATUS_STORE) return null;
  const key =
    expectedBayScope === undefined
      ? STATUS_SNAPSHOT_KEY
      : cachedStatusSnapshotKey(expectedBayScope);
  const text = await statusOperation(env, "store", (signal) =>
    readStatusStoreText(env.STATUS_STORE, key, signal),
  );
  if (!text) return null;
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot) ||
    snapshot.schema_version !== 1
  ) {
    return null;
  }
  const generatedAt = Date.parse(String(snapshot.generated_at || ""));
  const now = Date.now();
  if (
    !Number.isFinite(generatedAt) ||
    generatedAt > now + 60_000 ||
    now - generatedAt > Math.max(0, Number(ttlSeconds) || 0) * 1_000
  ) {
    return null;
  }
  return snapshot;
}

async function readEvents(env) {
  const parsed = await readStoredJson(env, "events");
  return Array.isArray(parsed) ? parsed : [];
}

async function writeCiStatus(env, ci) {
  await writeStoredJson(
    env,
    ciStatusKey(ci.repository, ci.item_number),
    ci,
    numberFrom(env.CI_STATUS_TTL_SECONDS, CI_STATUS_TTL_SECONDS),
  );
}

async function readCiStatus(env, repository, itemNumber) {
  if (!repository || !itemNumber) return null;
  const ci = await readStoredJson(env, ciStatusKey(repository, itemNumber));
  if (!ci) return null;
  if (
    Date.now() - Date.parse(ci.updated_at || ci.received_at || "") >
    numberFrom(env.CI_STATUS_TTL_SECONDS, CI_STATUS_TTL_SECONDS) * 1000
  ) {
    return null;
  }
  return ci;
}

function ciStatusKey(repository, itemNumber) {
  return `ci:${repository}#${itemNumber}`;
}

async function readStoredJson(env, key) {
  if (!env.STATUS_STORE) return null;
  const text = await statusOperation(env, "store", (signal) =>
    readStatusStoreText(env.STATUS_STORE, key, signal),
  );
  return text ? JSON.parse(text) : null;
}

async function writeStoredJson(
  env,
  key,
  value,
  ttlSeconds = numberFrom(env.STORE_CACHE_TTL_SECONDS, STALE_CACHE_TTL_SECONDS),
) {
  if (!env.STATUS_STORE) return;
  const body = JSON.stringify(value);
  await statusOperation(env, "store", (signal) =>
    writeStatusStoreText(env.STATUS_STORE, key, body, ttlSeconds, signal),
  );
}

async function prependStoredEvent(env, event) {
  const store = env.STATUS_STORE;
  if (isDurableStatusStore(store)) {
    const response = await durableStatusStoreStub(store).fetch(
      statusStoreRequest("events", "POST"),
      {
        method: "POST",
        body: JSON.stringify({
          event,
          limit: EVENT_LIMIT,
          ttl_seconds: EVENT_STORE_TTL_SECONDS,
        }),
      },
    );
    if (!response.ok) throw new Error(`status store event write failed: ${response.status}`);
    return;
  }
  const current = await readEvents(env);
  await writeStoredJson(
    env,
    "events",
    [event, ...current].slice(0, EVENT_LIMIT),
    EVENT_STORE_TTL_SECONDS,
  );
}

async function readStatusStoreText(store, key, signal?: AbortSignal) {
  if (!isDurableStatusStore(store)) return store.get(key);
  const response = await durableStatusStoreStub(store).fetch(statusStoreRequest(key), { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`status store read failed: ${response.status}`);
  return response.text();
}

async function writeStatusStoreText(store, key, value, ttlSeconds?, signal?: AbortSignal) {
  if (!isDurableStatusStore(store)) {
    return store.put(key, value, ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
  }
  const response = await durableStatusStoreStub(store).fetch(statusStoreRequest(key, "PUT"), {
    method: "PUT",
    signal,
    body: JSON.stringify({
      value,
      ...(ttlSeconds ? { expires_at: Date.now() + ttlSeconds * 1000 } : {}),
    }),
  });
  if (!response.ok) throw new Error(`status store write failed: ${response.status}`);
}

function isDurableStatusStore(store) {
  return Boolean(
    store && typeof store.idFromName === "function" && typeof store.get === "function",
  );
}

function durableStatusStoreStub(store, name = "global") {
  return store.get(store.idFromName(name));
}

function statusStoreRequest(key, method = "GET") {
  return new Request(`https://clawsweeper-status-store/${encodeURIComponent(key)}`, { method });
}

function createGithubJsonCache(env): GithubJsonReader {
  const cache = new Map<string, ReturnType<typeof githubJson>>();
  return (path: string, options) => {
    statusCollections.get(env)?.check();
    const key = String(path);
    let request = cache.get(key);
    if (!request || options?.fresh) {
      request = statusOperation(env, "github", () => githubJson(env, key));
      cache.set(key, request);
    }
    return request;
  };
}

async function githubJson(env, path) {
  const scope = githubReadScope(env, path);
  // A moving created cutoff never repeats, so caching it only evicts useful entries.
  const key = /[?&]created=/.test(path)
    ? null
    : githubEtagCacheKey({
        credentialPool: env.GITHUB_TOKEN ? "repository_actions" : "target_app",
        route: path,
        surface: "dashboard",
      });
  const requestBody = key ? githubEtagCacheRequestBody(key, "dashboard") : null;
  const etagBrokerEnabled = Boolean(
    requestBody && env.GITHUB_ETAG_CACHE && stringEnv(env.CLAWSWEEPER_WEBHOOK_SECRET),
  );
  let cachedEntry: Record<string, unknown> | null = null;
  if (etagBrokerEnabled && requestBody) {
    try {
      const lookup = await githubEtagCachePost(env, "lookup", requestBody);
      cachedEntry = lookup.hit === true ? objectValue(lookup.entry) : null;
    } catch {
      cachedEntry = null;
    }
  }
  const read = (etag: string) =>
    githubRequestWithAuth(env, scope, (token) => githubJsonResponse(env, path, token, etag));
  let response = await read(String(cachedEntry?.etag || ""));
  if (response.status === 304 && etagBrokerEnabled && requestBody && cachedEntry) {
    try {
      const confirmed = await githubEtagCachePost(env, "confirm", {
        ...requestBody,
        etag: String(cachedEntry.etag || ""),
        body_digest: String(cachedEntry.bodyDigest || ""),
      });
      const body = typeof confirmed.body === "string" ? confirmed.body : "";
      const entry = objectValue(confirmed.entry);
      if (
        confirmed.confirmed === true &&
        body &&
        entry.etag === cachedEntry.etag &&
        entry.bodyDigest === cachedEntry.bodyDigest &&
        (await sha256Utf8(body)) === cachedEntry.bodyDigest
      ) {
        return parseGithubJsonBody(body, path);
      }
    } catch {
      // The final guard may use a 304, but it never consumes an unconfirmed body.
    }
    response = await read("");
  }
  if (!response.ok) {
    throw new GitHubRequestError(
      `GitHub ${response.status} for ${path}`,
      response.status,
      false,
      githubResponseRateLimited(response, ""),
    );
  }
  const body = await response
    .text()
    .catch((error) => githubTransportFailure(env, error, githubResponseSignals.get(response)));
  if (etagBrokerEnabled && requestBody) {
    const etag = response.headers.get("etag") || "";
    const bodyBytes = new TextEncoder().encode(body).byteLength;
    await githubEtagCachePost(env, "store", {
      ...requestBody,
      etag,
      ...(bodyBytes > GITHUB_ETAG_CACHE_MAX_BODY_BYTES ? { body_bytes: bodyBytes } : { body }),
    }).catch(() => undefined);
  }
  return parseGithubJsonBody(body, path);
}

export const githubJsonForTest = githubJson;

async function githubJsonResponse(env, path, token: string, ifNoneMatch: string) {
  const url = githubApiUrl(env, path);
  const signal = statusRequestSignal(env, AbortSignal.timeout(GITHUB_TIMEOUT_MS));
  try {
    const response = await fetch(url, {
      signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "openclaw-clawsweeper-status",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
      },
    });
    githubResponseSignals.set(response, signal);
    return response;
  } catch (error) {
    return githubTransportFailure(env, error, signal);
  }
}

function githubTransportFailure(env, error: unknown, signal?: AbortSignal): never {
  if (statusCollections.get(env)?.controller.signal.aborted) throw error;
  throw new GitHubRequestError("GitHub request failed", undefined, signal?.aborted === true);
}

async function githubEtagCachePost(env, operation: "lookup" | "store" | "confirm", body) {
  const controller = new AbortController();
  try {
    // This cache is advisory. Its own request/body deadline must leave time
    // for the authoritative GitHub read and the rest of the status snapshot.
    return await withTimeout(
      statusOperation(env, "github", async () => {
        const response = await githubEtagCacheRequest(
          env,
          `/github-etag-cache/${operation}`,
          JSON.stringify(body),
          controller.signal,
        );
        const result = objectValue(await response.json().catch(() => null));
        if (!response.ok) throw new Error(String(result.error || "GitHub ETag cache unavailable"));
        return result;
      }),
      GITHUB_ETAG_CACHE_TIMEOUT_MS,
      "GitHub ETag cache",
    );
  } finally {
    controller.abort();
  }
}

function parseGithubJsonBody(body: string, path: string) {
  try {
    return JSON.parse(body);
  } catch {
    throw new SyntaxError(`GitHub returned invalid JSON for ${path}`);
  }
}

async function sha256Utf8(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function githubGraphql(env, query, variables) {
  const response = await githubRequestWithAuth(
    env,
    {
      repos: [`${variables.owner}/${variables.name}`],
      permissions: { issues: "read", pull_requests: "read" },
    },
    (token) => {
      if (!token) throw new Error("GitHub auth is required for GraphQL");
      return fetch(githubApiUrl(env, "/graphql"), {
        method: "POST",
        signal: statusRequestSignal(env, AbortSignal.timeout(OPTIONAL_SECTION_TIMEOUT_MS)),
        headers: {
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "openclaw-clawsweeper-status",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query, variables }),
      });
    },
  );
  if (!response.ok) {
    throw new GitHubRequestError(
      `GitHub GraphQL ${response.status}`,
      response.status,
      false,
      githubResponseRateLimited(response, ""),
    );
  }
  const payload = await response.json();
  if (Array.isArray(payload.errors) && payload.errors.length) {
    throw new Error(payload.errors.map((error) => error.message).join("; "));
  }
  return payload.data;
}

export const githubGraphqlForTest = githubGraphql;

async function githubRequestWithAuth(env, scope, request: (token: string) => Promise<Response>) {
  const tokenForScope = () =>
    statusOperation(env, "github_auth", () => githubAuthToken(env, scope));
  let token = await tokenForScope();
  let response = await request(token);
  if (response.status !== 401 || env.GITHUB_TOKEN || !token) return response;

  // A delayed 401 must not evict a replacement minted by another request.
  const evictRejectedToken = () => {
    for (const [key, entry] of githubAppTokenCache) {
      if (entry.token === token) githubAppTokenCache.delete(key);
    }
  };
  evictRejectedToken();
  await response.body?.cancel();
  token = await tokenForScope();
  response = await request(token);
  if (response.status === 401) evictRejectedToken();
  return response;
}

function hasGithubAuth(env) {
  return Boolean(env.GITHUB_TOKEN || githubAppCredentials(env));
}

function githubReadScope(env, path: string) {
  const match = /^\/repos\/([^/]+\/[^/]+)(?:\/([^/?]+))?/.exec(path);
  if (match) {
    const permission = /\/commits\/[^/]+\/check-runs(?:[/?]|$)/.test(path)
      ? "checks"
      : {
          actions: "actions",
          contents: "contents",
          pulls: "pull_requests",
          issues: "issues",
          labels: "issues",
          commits: "contents",
        }[match[2]] || "metadata";
    return { repos: [match[1]], permissions: { [permission]: "read" } };
  }
  const query = new URL(path, "https://api.github.com").searchParams.get("q") || "";
  // Search builders put scope first; quoted label text must not widen it.
  const repository = /^repo:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=\s|$)/.exec(query)?.[1];
  const itemKind = /^repo:\S+\s+is:(pr|issue)(?=\s|$)/.exec(query)?.[1];
  const permissions =
    itemKind === "pr"
      ? { pull_requests: "read" }
      : itemKind === "issue"
        ? { issues: "read" }
        : { issues: "read", pull_requests: "read" };
  return { repos: repository ? [repository] : triageTargetRepos(env), permissions };
}

async function githubAuthToken(env, scope) {
  if (env.GITHUB_TOKEN) return String(env.GITHUB_TOKEN);
  const credentials = githubAppCredentials(env);
  if (!credentials) return "";

  const now = Date.now();
  const owners = new Set(scope.repos.map((repo: string) => repo.split("/")[0].toLowerCase()));
  if (owners.size !== 1) throw new Error("GitHub App token repositories must share an owner");
  const request = githubAppTokenRequest(scope.repos.map(repoName), scope.permissions);
  const cacheKey = JSON.stringify([
    credentials.issuer,
    credentials.installationId,
    owners.values().next().value,
    githubApiUrl(env, "/"),
    request,
  ]);
  for (const [key, entry] of githubAppTokenCache) {
    if (entry.expiresAtMs - GITHUB_APP_TOKEN_REFRESH_SKEW_MS <= now)
      githubAppTokenCache.delete(key);
  }
  const cached = githubAppTokenCache.get(cacheKey);
  if (cached) return cached.token;

  const mints = statusCollections.get(env)?.githubAppTokenMints;
  const inFlight = mints?.get(cacheKey);
  if (inFlight) return inFlight;
  const promise = createGithubAppInstallationToken(env, credentials, scope.repos, request)
    .then((result) => {
      githubAppTokenCache.set(cacheKey, result);
      return result.token;
    })
    .finally(() => mints?.delete(cacheKey));
  mints?.set(cacheKey, promise);
  return promise;
}

async function createGithubAppInstallationToken(env, credentials, repos, request) {
  const appJwt = await signGithubAppJwt(credentials.issuer, credentials.privateKey);
  const installationId =
    credentials.installationId || (await typedGithubAppInstallationId(appJwt, repos[0], env));
  const payload = await githubAppJson(
    `/app/installations/${installationId}/access_tokens`,
    appJwt,
    {
      method: "POST",
      body: JSON.stringify(request),
      errorLabel: "GitHub App token",
    },
    env,
  );
  const token = String(payload.token || "");
  if (!token) throw new Error("GitHub App token response missing token");
  const expiresAtMs = payload.expires_at
    ? Date.parse(payload.expires_at)
    : Date.now() + GITHUB_APP_TOKEN_DEFAULT_TTL_MS;
  return { token, expiresAtMs };
}

function stringEnv(value) {
  const text = String(value || "").trim();
  return text ? text : "";
}

async function withTimeout(promise, timeoutMs, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`${label}: timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

function normalizeEvent(body) {
  const itemNumber = numberOrNull(body.item_number);
  const sourceItemNumber = numberOrNull(body.source_item_number);
  return {
    id: crypto.randomUUID(),
    received_at: new Date().toISOString(),
    event_type: stringField(body.event_type, "status.event"),
    mode: stringField(body.mode, "unknown"),
    stage: stringField(body.stage, "unknown"),
    status: stringField(body.status, "unknown"),
    repository: nullableString(body.repository),
    item_url: nullableString(body.item_url),
    run_url: nullableString(body.run_url),
    title: nullableString(body.title),
    ...(itemNumber === null ? {} : { item_number: itemNumber }),
    ...(sourceItemNumber === null ? {} : { source_item_number: sourceItemNumber }),
    source_item_url: nullableString(body.source_item_url),
    pr_url: nullableString(body.pr_url),
    work_kind: nullableString(body.work_kind),
    automatic: body.automatic === true || body.automatic === "true",
    cluster_id: nullableString(body.cluster_id),
    duration_ms: numberOrNull(body.duration_ms),
    note: nullableString(body.note),
  };
}

function normalizeCiStatus(body) {
  const ci =
    body.ci && typeof body.ci === "object"
      ? body.ci
      : body.event_type === "ci.status"
        ? body
        : null;
  if (!ci) return null;
  const repository = nullableString(ci.repository ?? body.repository);
  const itemNumber = numberOrNull(ci.item_number ?? body.item_number);
  if (!repository || !Number.isInteger(itemNumber) || itemNumber <= 0) return null;
  const state = normalizeCiState(ci.state ?? ci.status ?? body.status);
  return {
    state,
    source: stringField(ci.source ?? body.source, "stored"),
    label: nullableString(ci.label),
    repository,
    item_number: itemNumber,
    item_url:
      nullableString(ci.item_url ?? body.item_url) ||
      `https://github.com/${repository}/pull/${itemNumber}`,
    run_url: nullableString(ci.run_url ?? body.run_url),
    head_sha: nullableString(ci.head_sha ?? body.head_sha),
    total: Math.max(0, numberOrNull(ci.total) ?? 0),
    failing: Math.max(0, numberOrNull(ci.failing) ?? 0),
    pending: Math.max(0, numberOrNull(ci.pending) ?? 0),
    updated_at: nullableString(ci.updated_at) || new Date().toISOString(),
    received_at: new Date().toISOString(),
  };
}

function normalizeCiState(value) {
  const text = String(value ?? "")
    .trim()
    .toLowerCase();
  if (["green", "success", "passed", "pass"].includes(text)) return "green";
  if (
    [
      "red",
      "failure",
      "failed",
      "error",
      "timed_out",
      "action_required",
      "cancelled",
      "startup_failure",
    ].includes(text)
  )
    return "red";
  if (["pending", "queued", "waiting", "requested", "in_progress", "running"].includes(text))
    return "pending";
  return "unknown";
}

function workflowRunSummary(run) {
  return {
    id: run.id,
    workflow: run.name,
    title: run.display_title || run.name,
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    started_at: run.created_at,
    updated_at: run.updated_at,
  };
}

function isCodexWorkflowFallback(run) {
  const name = `${run?.name || ""} ${run?.display_title || ""}`;
  if (
    /repair comment router|clawsweeper_comment|@publish:|publish (?:exact )?review (?:artifacts?|batch)|exact.review publication|reconcile exact.review lease|sync codex review comments/i.test(
      name,
    )
  ) {
    return false;
  }
  return /review clawsweeper items|review hot (?:clawsweeper items|target repo)|review target repo|review event items?|review exact item|review scheduled (?:hot|normal) item|retry failed codex reviews|commit review|repair cluster|automerge repair|issue implementation|assist\b/i.test(
    name,
  );
}

function controlPlaneSnapshot(runs) {
  const snapshot = {
    publishers: { running: 0, waiting: 0 },
    comment_routers: { running: 0, waiting: 0 },
    reconcilers: { running: 0, waiting: 0 },
  };
  for (const run of runs) {
    const name = `${run?.name || ""} ${run?.display_title || ""}`;
    const lane =
      /@publish:|publish (?:exact )?review (?:artifacts?|batch)|exact.review publication/i.test(
        name,
      )
        ? snapshot.publishers
        : /repair comment router|clawsweeper_comment|sync codex review comments/i.test(name)
          ? snapshot.comment_routers
          : /reconcile exact.review lease/i.test(name)
            ? snapshot.reconcilers
            : null;
    if (!lane) continue;
    if (run.status === "in_progress") lane.running += 1;
    else lane.waiting += 1;
  }
  return snapshot;
}

function laneRank(mode) {
  return (
    {
      "exact-review": 2,
      "hot-review": 3,
      apply: 4,
      "commit-review": 5,
      "background-review": 6,
    }[mode] ?? 9
  );
}

function bearerToken(request) {
  const header = request.headers.get("authorization") || "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

function stringField(value, fallback) {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function nullableString(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  return numberOrNull(value);
}

function numberFrom(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function json(value, status = 200) {
  return cors(
    new Response(JSON.stringify(value, null, 2), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    }),
  );
}

function emptyPerItemReviewsJson() {
  return json({
    ok: true,
    collection: { state: "complete", scope: "aggregate_only" },
    reviews: [],
  });
}

function html(value) {
  return new Response(value, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function cors(response) {
  response.headers.set("access-control-allow-origin", "*");
  response.headers.set("access-control-allow-methods", "GET,POST,OPTIONS");
  response.headers.set("access-control-allow-headers", "authorization,content-type");
  return response;
}
