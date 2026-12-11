import { normalizeRepo, slugForRepo } from "./repository-identity.js";
export { normalizeRepo, slugForRepo } from "./repository-identity.js";
import { asRecord, requireRecord as record } from "./value-coerce.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { stringArg, type Args } from "./clawsweeper-args.js";
export type RepositoryItemKind = "issue" | "pull_request";
export type RepositoryPackageManager = "bun" | "pnpm" | "npm";

export type RepositoryCloseReason =
  | "implemented_on_main"
  | "mostly_implemented_on_main"
  | "cannot_reproduce"
  | "clawhub"
  | "duplicate_or_superseded"
  | "low_signal_unmergeable_pr"
  | "oversized_pull_request"
  | "stalled_unproven_pr"
  | "abandoned_pr"
  | "unconfirmed_product_direction"
  | "unsponsored_feature_request"
  | "author_pr_budget_exceeded"
  | "stale_version_bug"
  | "obsolete_fix_pr"
  | "not_actionable_in_repo"
  | "incoherent"
  | "stale_insufficient_info"
  | "none";

export interface RepositoryProfile {
  targetRepo: string;
  slug: string;
  displayName: string;
  checkoutDir: string;
  /** Unlisted local targets do not declare or install a package manager. */
  packageManager?: RepositoryPackageManager;
  docsUrl?: string;
  communityUrl?: string;
  promptNote: string;
  /** Repository policy that applies to one item kind only. */
  kindPromptNotes?: Partial<Record<RepositoryItemKind, string>>;
  /** Opt in only after accepting this repository's issue-rating stability. */
  bulkFilerExcludeHighRatedIssues?: boolean;
  applyCloseRules: Partial<Record<RepositoryItemKind, readonly RepositoryCloseReason[]>>;
}

interface TargetRepositoryConfig {
  schemaVersion: 1 | 2;
  repositories: readonly ConfiguredRepositoryProfile[];
  genericFallbacks: readonly GenericFallbackConfig[];
}

interface ConfiguredRepositoryProfile {
  targetRepo: string;
  displayName: string;
  checkoutDir: string;
  packageManager: RepositoryPackageManager;
  docsUrl?: string;
  communityUrl?: string;
  promptNote: string;
  applyCloseRules: Partial<Record<RepositoryItemKind, readonly RepositoryCloseReason[]>>;
}

interface GenericFallbackConfig {
  owner: string;
  denyRepositories: readonly string[];
  allowRepoNamePattern: RegExp;
  packageManager: RepositoryPackageManager;
  promptNote: string;
  applyCloseRules: Partial<Record<RepositoryItemKind, readonly RepositoryCloseReason[]>>;
}

const OPENCLAW_CLOSE_REASONS: readonly RepositoryCloseReason[] = [
  "implemented_on_main",
  "mostly_implemented_on_main",
  "cannot_reproduce",
  "clawhub",
  "duplicate_or_superseded",
  "low_signal_unmergeable_pr",
  "oversized_pull_request",
  "stalled_unproven_pr",
  "abandoned_pr",
  "unconfirmed_product_direction",
  "unsponsored_feature_request",
  "author_pr_budget_exceeded",
  "stale_version_bug",
  "obsolete_fix_pr",
  "not_actionable_in_repo",
  "incoherent",
  "stale_insufficient_info",
];

const ALL_CLOSE_REASONS: readonly RepositoryCloseReason[] = [...OPENCLAW_CLOSE_REASONS, "none"];
const CLOSE_REASON_SET = new Set<RepositoryCloseReason>(ALL_CLOSE_REASONS);
const ITEM_KIND_SET = new Set<RepositoryItemKind>(["issue", "pull_request"]);

export const DEFAULT_TARGET_REPO = "openclaw/openclaw";

const CORE_OPENCLAW_PROFILE: RepositoryProfile = {
  targetRepo: DEFAULT_TARGET_REPO,
  bulkFilerExcludeHighRatedIssues: true,
  slug: "openclaw-openclaw",
  displayName: "OpenClaw",
  checkoutDir: "openclaw",
  packageManager: "pnpm",
  docsUrl: "https://docs.openclaw.ai",
  communityUrl: "https://clawhub.ai/",
  promptNote:
    "Use the OpenClaw source tree, docs, changelog, and current main branch. Close proposals may use the normal OpenClaw stale/duplicate/not-in-repo/implemented-on-main policy when evidence is strong.\n\n" +
    "`CHANGELOG.md` is release-owned. Normal PRs should not edit it. Do not request contributor changelog entries, and do not make missing `CHANGELOG.md` a review finding, merge blocker, work item, or next-step blocker. If release-note context is needed, ask for PR-body or commit message context: user-visible behavior, affected surface, issue/PR refs, and credited human author/reporter when known. Never request `Thanks @steipete`, `Thanks @openclaw`, `Thanks @clawsweeper`, or other forbidden bot/maintainer changelog attributions.",
  kindPromptNotes: {
    issue:
      "For `maturity:stable`, read the checked-out `qa/maturity-scores.yaml` and relevant `taxonomy.yaml` entries, and `docs/maturity/` when the owner or category is ambiguous; without a scorecard that establishes current maturity, use `[]`. Identify exactly one primary owner surface from the broken behavior and the source owner boundary. Shared Gateway/CLI transit, APIs, hosting, diagnostics, or plumbing do not qualify an issue whose primary owner is below M4. Select the label only when current docs, tests, an API or CLI contract, or established shipped behavior define the expected behavior and current-source evidence supports both that contract and the owner. Use `[]` for a feature proposal, new capability, UX preference, new configuration or policy choice, docs/support request, cleanup, or unclear report; `requiresNewFeature: true` or `requiresNewConfigOption: true` strongly means `[]`. If the existing-behavior contract or primary owner remains ambiguous, use `[]`. When selected, cite the contract and surface in `evidence` and `labelJustifications`; stable maturity does not raise priority automatically.",
    pull_request:
      "ClawSweeper renders deterministic PR surface stats separately. In Review metrics, do not repeat changed-file counts, total additions/deletions, or area totals: the production-vs-test LOC metric that the `reviewMetrics` description defines is the only size metric to add, and only when its conditions apply. Use Review metrics for new review-relevant facts, especially user-facing configuration additions, new flags/options/env vars, new protocol/API params, default changes, migrations, persisted settings, or compatibility paths.\n\n" +
      "Keep repository-managed locale PRs open: the canonical same-repository `automation/native-app-locale-refresh` and `automation/control-ui-locale-refresh` branches targeting main, authored by `openclaw-mantis[bot]` (`app/openclaw-mantis` in GraphQL), belong to their generated-PR publisher. That publisher owns freshness and auto-merge; continue normal review and CI requirements.\n\n" +
      "In implementer-owned decisions, OpenClaw tool-owned metadata includes Doctor bookkeeping tables and config provenance in an upgrade snapshot, and a Doctor repair that removes rows whose referenced parent is missing is a recovery repair.\n\n" +
      "Review every changed test and test-support file for possible cuts, including whole cases, table rows, assertions and capture calls across unit, integration and end-to-end tests. Start from the tested contract, its producer and its consumer. Inventory every distinct input, precondition and observation a proposed cut would remove. Compare against the actual remaining tests at the reviewed head. When either of two tests could go, keep the earlier path and then the earlier line within a file. Submit only the later removal and cite the surviving case in interchangeableWith. Check the surviving coverage after the chosen cuts together.\n\n" +
      "For each behavior, break just that input or outcome while leaving adjacent behavior intact. Shared code, one broad fault caught by both tests, or another layer exercising the same feature is insufficient. Check separately for supported input variants, presence versus absence, instructions sent to another component, and whether a counted operation still happens on the necessary path. For a timing claim inspect supported settings and event order. Record the specific fault, the exact surviving assertion and why it fails. Trace the test input through its row, setup and invocation to that assertion. Cite the ranges needed to keep that path live after the chosen cuts; an assertion left behind in an uncalled helper or table with the relevant row gone is no witness. Use null when the survivor could pass or you cannot establish it. Never treat a proposed future test as current coverage.\n\n" +
      "Recommend the broadest cut all the witnesses justify. If only part of a case is redundant, narrow the cut to those rows or assertions. Keep every check that lacks a witness. If a better boundary test is valuable, say what to add first and which fault it must catch while keeping the existing test. Test removal advice belongs only in testingReview.lowValueTests; do not repeat it in rank-up moves, findings or summaries. A withheld deletion does not lower the rating. Incidents: https://github.com/openclaw/openclaw/pull/205513 and https://github.com/openclaw/openclaw/pull/205514.\n\n" +
      'Review any added or edited non-deterministic wording that an agent or model can read anywhere in the diff: system, runtime, and subagent prompts; tool and parameter descriptions; tool errors or runtime notices returned to models; channel and plugin prompt hints; model profiles; bundled `SKILL.md` files; workspace `.md` templates; and docs pages agents consult (skip human-only UI copy that models do not read). Prefer deterministic code, tool policy, approval gates, or schema validation over prose band-aids. Flag harsh, scary, or trigger-happy wording (blanket prohibitions, stop-and-ask rules, or intimidating caveats that cause models to freeze, pre-refuse, or ask twice on work the user already requested); state target behavior calmly and reserve narrow guardrails for real ungated risks. Flag unnecessary, excessive, or duplicated wording that fails the deletion test or repeats another prompt layer, tool schema, or doc, and flag undisclosed wording edits smuggled into unrelated PRs. Maintainer authorship does not exempt model-facing wording from this review. When unresolved model-facing wording issues remain, add blocking `reviewFindings` naming the concrete agent failure mode and the deterministic code fix, cut, or calmer rewrite, and set `maintainerDecision` with `required: true` and `kind: "wording_change"` offering clear options to fix or trim the wording versus explicitly approving it with `/approve-wording-change`.',
  },
  applyCloseRules: {
    issue: OPENCLAW_CLOSE_REASONS.filter(
      (reason) => reason !== "author_pr_budget_exceeded" && reason !== "obsolete_fix_pr",
    ),
    pull_request: OPENCLAW_CLOSE_REASONS.filter(
      (reason) =>
        reason !== "stale_insufficient_info" &&
        reason !== "unsponsored_feature_request" &&
        reason !== "stale_version_bug",
    ),
  },
};

const TARGET_REPOSITORY_CONFIG = readTargetRepositoryConfig();

export const REPOSITORY_PROFILES: RepositoryProfile[] = [
  CORE_OPENCLAW_PROFILE,
  ...TARGET_REPOSITORY_CONFIG.repositories.map(configuredRepositoryProfile),
];

export function repositoryProfileFor(targetRepo: string): RepositoryProfile {
  const normalized = normalizeRepo(targetRepo);
  const profile = configuredRepositoryProfileFor(normalized);
  if (profile) return profile;

  const fallback = fallbackRepositoryProfile(normalized);
  if (fallback) return fallback;

  throw new Error(
    `Unsupported target repo: ${targetRepo}. Known repos: ${REPOSITORY_PROFILES.map((candidate) => candidate.targetRepo).join(", ")}. Generic fallbacks: ${fallbackDescription()}`,
  );
}

export function configuredRepositoryProfileFor(targetRepo: string): RepositoryProfile | undefined {
  const normalized = normalizeRepo(targetRepo);
  return REPOSITORY_PROFILES.find(
    (candidate) => normalizeRepo(candidate.targetRepo) === normalized,
  );
}

export function localRepositoryProfileFor(targetRepo: string): RepositoryProfile {
  const normalized = repoValue(targetRepo, "Local target repo");
  const profile =
    configuredRepositoryProfileFor(normalized) ?? fallbackRepositoryProfile(normalized);
  // Local review may reuse repository guidance, but never hosted close authority.
  if (profile) return { ...profile, applyCloseRules: {} };
  const repoName = normalized.split("/")[1]!;
  return {
    targetRepo: normalized,
    slug: slugForRepo(normalized),
    displayName: repoName,
    checkoutDir: repoName,
    promptNote:
      "Review the local checkout using its own AGENTS.md, documentation, tests, and Git history. No hosted repository policy or close authority is configured for this local target.",
    applyCloseRules: {},
  };
}

export function repositoryProfileForSlug(slug: string): RepositoryProfile | undefined {
  return REPOSITORY_PROFILES.find((candidate) => candidate.slug === slug);
}

export function isAutoCloseAllowed(
  profile: RepositoryProfile,
  kind: RepositoryItemKind,
  reason: RepositoryCloseReason,
): boolean {
  return Boolean(profile.applyCloseRules[kind]?.includes(reason));
}

export function repositoryManagedPullRequestCloseReason(
  item: { repo: string; kind: RepositoryItemKind; author: string },
  readPullRequest: () => unknown,
): string | null {
  if (
    normalizeRepo(item.repo) !== DEFAULT_TARGET_REPO ||
    item.kind !== "pull_request" ||
    !["openclaw-mantis[bot]", "app/openclaw-mantis"].includes(item.author.toLowerCase())
  )
    return null;
  const pull = asRecord(readPullRequest());
  const head = asRecord(pull.head);
  const base = asRecord(pull.base);
  if (
    asRecord(pull.user).login !== "openclaw-mantis[bot]" ||
    asRecord(head.repo).full_name !== DEFAULT_TARGET_REPO ||
    asRecord(base.repo).full_name !== DEFAULT_TARGET_REPO ||
    base.ref !== "main" ||
    typeof head.ref !== "string" ||
    !["automation/native-app-locale-refresh", "automation/control-ui-locale-refresh"].includes(
      head.ref,
    )
  )
    return null;
  // This withholds close authority only; the publisher owns freshness and auto-merge.
  return "repository-managed locale PR: leave reconciliation and auto-merge to its publisher";
}

function configuredRepositoryProfile(profile: ConfiguredRepositoryProfile): RepositoryProfile {
  const targetRepo = normalizeRepo(profile.targetRepo);
  const result: RepositoryProfile = {
    targetRepo,
    slug: slugForRepo(targetRepo),
    displayName: profile.displayName,
    checkoutDir: profile.checkoutDir,
    packageManager: profile.packageManager,
    promptNote: profile.promptNote,
    applyCloseRules: profile.applyCloseRules,
  };
  if (profile.docsUrl) result.docsUrl = profile.docsUrl;
  if (profile.communityUrl) result.communityUrl = profile.communityUrl;
  return result;
}

function fallbackRepositoryProfile(normalizedTargetRepo: string): RepositoryProfile | undefined {
  const [owner, repoName] = normalizedTargetRepo.split("/");
  if (!owner || !repoName) return undefined;

  const fallback = genericFallbackConfigFor(normalizedTargetRepo);
  if (!fallback) return undefined;

  const result: RepositoryProfile = {
    targetRepo: normalizedTargetRepo,
    slug: slugForRepo(normalizedTargetRepo),
    displayName: repoName,
    checkoutDir: repoName,
    packageManager: fallback.packageManager,
    promptNote: fallback.promptNote
      .replaceAll("{target_repo}", normalizedTargetRepo)
      .replaceAll("{repo_name}", repoName),
    applyCloseRules: fallback.applyCloseRules,
  };
  return result;
}

function genericFallbackConfigFor(normalizedTargetRepo: string): GenericFallbackConfig | undefined {
  const [owner, repoName] = normalizedTargetRepo.split("/");
  if (!owner || !repoName) return undefined;
  const fallback = TARGET_REPOSITORY_CONFIG.genericFallbacks.find(
    (candidate) => candidate.owner === owner,
  );
  if (!fallback) return undefined;
  if (fallback.denyRepositories.includes(normalizedTargetRepo)) return undefined;
  if (!fallback.allowRepoNamePattern.test(repoName)) return undefined;
  return fallback;
}

function fallbackDescription(): string {
  if (TARGET_REPOSITORY_CONFIG.genericFallbacks.length === 0) return "disabled";
  return TARGET_REPOSITORY_CONFIG.genericFallbacks
    .map((fallback) => {
      const denied =
        fallback.denyRepositories.length === 0
          ? ""
          : ` except ${fallback.denyRepositories.join(", ")}`;
      return `${fallback.owner}/*${denied}`;
    })
    .join(", ");
}

function readTargetRepositoryConfig(
  filePath = join(repoRoot(), "config", "target-repositories.json"),
): TargetRepositoryConfig {
  if (!existsSync(filePath)) return { schemaVersion: 1, repositories: [], genericFallbacks: [] };
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  return validateTargetRepositoryConfig(parsed);
}

function validateTargetRepositoryConfig(value: unknown): TargetRepositoryConfig {
  const config = record(value, "target repository config");
  const schemaVersion = numberValue(config.schema_version, "schema_version");
  if (schemaVersion !== 1 && schemaVersion !== 2)
    throw new Error(`Unsupported target repository config schema: ${schemaVersion}`);
  const repositories = arrayValue(config.repositories, "repositories").map((entry, index) =>
    validateConfiguredRepositoryProfile(entry, `repositories[${index}]`),
  );
  const genericFallbacks =
    config.generic_fallbacks !== undefined
      ? arrayValue(config.generic_fallbacks, "generic_fallbacks").map((entry, index) =>
          validateGenericFallbackConfig(entry, `generic_fallbacks[${index}]`),
        )
      : [];
  const result: TargetRepositoryConfig = {
    schemaVersion: schemaVersion as 1 | 2,
    repositories,
    genericFallbacks,
  };
  if (config.openclaw_fallback !== undefined) {
    result.genericFallbacks = [
      ...result.genericFallbacks,
      validateGenericFallbackConfig(config.openclaw_fallback, "openclaw_fallback"),
    ];
  }
  return result;
}

function validateConfiguredRepositoryProfile(
  value: unknown,
  label: string,
): ConfiguredRepositoryProfile {
  const profile = record(value, label);
  const result: ConfiguredRepositoryProfile = {
    targetRepo: repoValue(profile.target_repo, `${label}.target_repo`),
    displayName: stringValue(profile.display_name, `${label}.display_name`),
    checkoutDir: pathSegmentValue(profile.checkout_dir, `${label}.checkout_dir`),
    packageManager: packageManagerValue(profile.package_manager, `${label}.package_manager`),
    promptNote: stringValue(profile.prompt_note, `${label}.prompt_note`),
    applyCloseRules: closeRulesValue(profile.apply_close_rules, `${label}.apply_close_rules`),
  };
  if (profile.docs_url !== undefined) {
    result.docsUrl = stringValue(profile.docs_url, `${label}.docs_url`);
  }
  if (profile.community_url !== undefined) {
    result.communityUrl = stringValue(profile.community_url, `${label}.community_url`);
  }
  return result;
}

function validateGenericFallbackConfig(value: unknown, label: string): GenericFallbackConfig {
  const fallback = record(value, label);
  const pattern = stringValue(fallback.allow_repo_name_pattern, `${label}.allow_repo_name_pattern`);
  const result: GenericFallbackConfig = {
    owner: stringValue(fallback.owner, `${label}.owner`).toLowerCase(),
    denyRepositories: arrayValue(fallback.deny_repositories, `${label}.deny_repositories`).map(
      (entry, index) => normalizeRepo(repoValue(entry, `${label}.deny_repositories[${index}]`)),
    ),
    allowRepoNamePattern: new RegExp(pattern),
    packageManager: packageManagerValue(fallback.package_manager, `${label}.package_manager`),
    promptNote: stringValue(fallback.prompt_note, `${label}.prompt_note`),
    applyCloseRules: closeRulesValue(fallback.apply_close_rules, `${label}.apply_close_rules`),
  };
  return result;
}

function closeRulesValue(
  value: unknown,
  label: string,
): Partial<Record<RepositoryItemKind, readonly RepositoryCloseReason[]>> {
  const rules = record(value, label);
  const result: Partial<Record<RepositoryItemKind, RepositoryCloseReason[]>> = {};
  for (const [kind, reasons] of Object.entries(rules)) {
    if (!ITEM_KIND_SET.has(kind as RepositoryItemKind)) {
      throw new Error(`${label}.${kind} has unsupported item kind`);
    }
    result[kind as RepositoryItemKind] = arrayValue(reasons, `${label}.${kind}`).map(
      (reason, index) => closeReasonValue(reason, `${label}.${kind}[${index}]`),
    );
  }
  return result;
}

function closeReasonValue(value: unknown, label: string): RepositoryCloseReason {
  const reason = stringValue(value, label) as RepositoryCloseReason;
  if (!CLOSE_REASON_SET.has(reason))
    throw new Error(`${label} has unsupported close reason: ${reason}`);
  return reason;
}

function repoValue(value: unknown, label: string): string {
  const repo = normalizeRepo(stringValue(value, label));
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) throw new Error(`${label} must be owner/repo`);
  return repo;
}

function pathSegmentValue(value: unknown, label: string): string {
  const segment = stringValue(value, label);
  if (!/^[A-Za-z0-9_.-]+$/.test(segment)) throw new Error(`${label} must be a safe path segment`);
  return segment;
}

function packageManagerValue(value: unknown, label: string): RepositoryPackageManager {
  const packageManager = value === undefined ? "pnpm" : stringValue(value, label).toLowerCase();
  if (packageManager !== "bun" && packageManager !== "pnpm" && packageManager !== "npm") {
    throw new Error(`${label} must be bun, pnpm, or npm`);
  }
  return packageManager;
}

// Profile strings reject whitespace-only text without trimming accepted values.
function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`${label} must be a string`);
  return value;
}

function numberValue(value: unknown, label: string): number {
  if (typeof value !== "number") throw new Error(`${label} must be a number`);
  return value;
}

function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function repoRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}
let activeRepositoryProfile: RepositoryProfile | undefined;

export function targetProfile(): RepositoryProfile {
  return (activeRepositoryProfile ??= repositoryProfileFor(
    process.env.CLAWSWEEPER_TARGET_REPO ?? DEFAULT_TARGET_REPO,
  ));
}

export function targetRepo(): string {
  return targetProfile().targetRepo;
}

export function setTargetRepo(repo: string): RepositoryProfile {
  activeRepositoryProfile = repositoryProfileFor(repo);
  return activeRepositoryProfile;
}

export function repoFromArgs(args: Args): RepositoryProfile {
  return setTargetRepo(
    stringArg(
      args.target_repo,
      process.env.CLAWSWEEPER_TARGET_REPO ?? process.env.TARGET_REPO ?? DEFAULT_TARGET_REPO,
    ),
  );
}

export function withTargetProfile<T>(profile: RepositoryProfile, fn: () => T): T {
  const previousProfile = activeRepositoryProfile;
  activeRepositoryProfile = profile;
  try {
    return fn();
  } finally {
    activeRepositoryProfile = previousProfile;
  }
}
