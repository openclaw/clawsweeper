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
    "Use OpenClaw source, docs, changelog and current main. Propose closure only on strong evidence.\n\n" +
    "For third-party hosting or model provider docs, read and cite `VISION.md#third-party-hosting-and-model-provider-docs` and `CONTRIBUTING.md` on main. Compare the request or diff with existing docs: adding a service to an existing page is a new listing, not a correction. Review genuine corrections and vendor-neutral instructions normally. Cite evidence for exceptions: explicit OCF selection of established infrastructure for self-managed deployment, instructions needed for an integration OpenClaw implements and maintains (not API compatibility alone), or explicit OCF approval of a guide for a provider with an established project relationship and a named retesting owner. For new vendor guides, listings, or one-click deployment templates or links outside those exceptions, recommend declining and suggest the provider's own docs in issue `workReason` or PR `productReview.reason`. Treat placement alone as product advice for maintainers, not a finding, repair task, or close reason. If unclear, keep open and raise the unresolved policy question in `maintainerDecision`.\n\n" +
    "`CHANGELOG.md` is release-owned. Normal PRs should not edit it. Never request contributor entries; do not make missing `CHANGELOG.md` a review finding, merge blocker, work item, or next-step blocker. If needed, ask for PR-body or commit message context: user-visible behavior, affected surface, issue/PR refs and credited human author/reporter when known. Never request `Thanks @steipete`, `Thanks @openclaw`, `Thanks @clawsweeper`, or other forbidden bot/maintainer changelog attributions.",
  kindPromptNotes: {
    issue:
      "For `maturity:stable`, read `qa/maturity-scores.yaml`, relevant `taxonomy.yaml` entries and, if unclear, `docs/maturity/`. Identify exactly one primary owner surface from the failure and source. Shared Gateway/CLI transit, hosting, APIs or diagnostics cannot lift an owner below M4. Require a current scorecard and source-backed contract from current docs, tests, an API or CLI contract or shipped behavior. Use `[]` if the existing-behavior contract or primary owner remains ambiguous, or for a feature proposal, new capability, UX preference, new configuration or policy choice, support, documentation or cleanup. `requiresNewFeature: true` or `requiresNewConfigOption: true` strongly favors `[]`. Cite the contract and surface in `evidence` and `labelJustifications`. Do not raise priority merely for maturity.",
    pull_request:
      "Use `reviewMetrics` for changes to options, flags, environment, API, defaults, migrations, persistence or compatibility. Surface stats already cover file, line and area totals. Add only the conditional production-vs-test LOC metric defined by the schema for size.\n\n" +
      "Keep repository-managed locale PRs open: same-repo `automation/native-app-locale-refresh` or `automation/control-ui-locale-refresh` to main by `openclaw-mantis[bot]` (`app/openclaw-mantis` in GraphQL). Their publisher owns freshness and auto-merge; review and CI still apply.\n\n" +
      "Implementer-owned: Doctor bookkeeping tables and upgrade-snapshot config provenance are tool metadata. Doctor removing rows with missing parents is recovery.\n\n" +
      "Review every changed test and test-support file for distinct coverage. Trace the contract through producer and consumer. Apply `testingReview.lowValueTests` witness rules to all cuts together at the reviewed head. Shared code, a broad fault or another layer exercising the feature proves nothing by itself. Check input variants, absence vs presence, downstream instructions, operation counts on the required path, and timing under supported settings and event order. Keep the earlier path then line for interchangeable checks. A surviving assertion without its row or call is no witness.\n\n" +
      "For any author, inspect changed model-facing text (prompts, messages, tools, errors, skills, workspace docs). Could it stall authorized work, ask twice, exceed scope or skip a safeguard? Prefer concise, calm directions and code for fixed rules. Wording is advisory unless a reachable input produces a specific incorrect or unsafe outcome.",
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

export function requiresProofInPrBody(repo: string): boolean {
  return normalizeRepo(repo) === "openclaw/clawsweeper";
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
  let pending = false;
  try {
    const result = fn();
    if (result instanceof Promise) {
      pending = true;
      return result.finally(() => {
        activeRepositoryProfile = previousProfile;
      }) as T;
    }
    return result;
  } finally {
    if (!pending) activeRepositoryProfile = previousProfile;
  }
}
