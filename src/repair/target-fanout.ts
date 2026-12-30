#!/usr/bin/env node
import {
  readPublicCoverageSummary,
  renderPublicCoverageSummary,
  type CoverageSummaryRead,
} from "./coverage-summary.js";
import { requireRecord as record, errorSummary as errorMessage } from "../value-coerce.js";
import { runCommand } from "./command-runner.js";
import { createHmac, createHash } from "node:crypto";
import {
  censusHttpControl,
  censusOperationalFailure,
  runReviewCoverageCensus,
  prepareCensusObservation,
  type PreparedCensusObservation,
} from "./review-coverage-census.js";
import { CENSUS } from "../review-coverage-census.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { AUTOMATION_LIMITS } from "../limits.js";
import { type AuditWaveState } from "../audit-wave-state.js";
import {
  fetchDurableCursor,
  putDurableCursor,
  type DurableCursorSnapshot,
  type DurableCursorStoreOptions,
} from "../durable-cursor-store.js";
import {
  hostedTargetPolicyFromRegistry,
  isHostedTargetEligible,
  probeHostedPublicTarget,
  type HostedTargetAdmission,
  type HostedTargetPolicy,
} from "../hosted-target-admission.js";
import { fetchExactReviewQueuePressure } from "../queue-pressure.js";
import {
  REVIEW_COVERAGE_INVENTORY_MAX_BYTES,
  REVIEW_COVERAGE_INVENTORY_MAX_ITEMS,
  reviewCoverageRecord,
  reviewCoverageRecordState,
  type ReviewCoverageOpenItem,
  type ReviewCoverageObservationScope,
  type ReviewCoverageInventorySnapshot,
} from "../review-coverage.js";
export type { ReviewCoverageInventorySnapshot } from "../review-coverage.js";
import { coverageTrackedCountsFromManifest } from "../review-coverage-manifest.js";
import { githubCommandTimeoutMs } from "./github-cli.js";
import { parseArgs, repoRoot } from "./lib.js";
import { CLOSE_PROTECTED_LABEL_NAMES } from "./exact-review-guard-labels.js";

export type FanoutMode = "hot-intake" | "normal-review" | "audit";

export interface InventoryConfig {
  owners: readonly string[];
  denyRepositories: readonly string[];
  hostedTargetPolicy: HostedTargetPolicy;
  includePrivate: boolean;
  includeArchived: boolean;
  includeForks: boolean;
  requireIssues: boolean;
}

export interface ListedRepository {
  nameWithOwner: string;
  isArchived: boolean;
  isDisabled: boolean;
  isFork: boolean;
  hasIssuesEnabled: boolean;
  visibility: string;
  defaultBranch: string;
}

export interface SelectedRepository {
  coverageScope?: ReviewCoverageObservationScope;
  targetRepo: string;
  defaultBranch: string;
  visibility: string;
}

export interface RepositoryOpenCounts {
  repositoryId?: string | undefined;
  issues: number;
  pullRequests: number;
  observedAt?: string;
  qualification?: "identity_scan_drifted";
}

export interface FleetReviewCoverage {
  generatedAt: string;
  windowDays: number;
  repositoryCount: number;
  repositoriesWithOpenItems: number;
  openIssues: number;
  openPullRequests: number;
  openTotal: number;
  openCountsKnown: boolean;
  scannedOpenRecords: number;
  remainingOpenItems: number;
  coveragePercent: number | null;
  coverageStatus: "complete" | "unknown";
  requiredItemsPerHourWithHeadroom: number;
}

export interface ReviewPlanningRepository extends SelectedRepository {
  openItems: number;
  trackedRecords: number;
  untrackedOpen: number;
}

interface SelectionResult<RepositoryT extends SelectedRepository = SelectedRepository> {
  repositories: RepositoryT[];
  cursor: number;
  total: number;
}

export interface ReviewFanoutRepository extends ReviewPlanningRepository {
  candidateCapacity: number;
}

export type FanoutCursorSnapshot = DurableCursorSnapshot<FanoutMode>;
export type FanoutCursorStoreOptions = DurableCursorStoreOptions<FanoutMode>;

interface FanoutOptions {
  mode: FanoutMode;
  limit: number;
  cursorStoreUrl: string;
  dispatchRepo: string;
  workflow: string;
  ref: string;
  dryRun: boolean;
  owners: readonly string[] | undefined;
}

interface InventoryAccess {
  env: NodeJS.ProcessEnv;
  kind: "installation" | "public";
}

const PUBLIC_INVENTORY_TOKEN = "__public__";
export const SCHEDULED_REVIEW_PLAN_BATCH_SIZE = 50;

export async function runTargetFanout(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  const mode = fanoutMode(stringArg(args.mode, "hot-intake"));
  const config = readInventoryConfig();
  const options: FanoutOptions = {
    mode,
    limit: positiveNumber(stringArg(args.limit, defaultLimit(mode)), "limit"),
    cursorStoreUrl: stringArg(
      args["cursor-store-url"],
      process.env.CLAWSWEEPER_CURSOR_STORE_URL ?? stringArg(args["publish-url"], ""),
    ),
    dispatchRepo: stringArg(args.repo, process.env.GITHUB_REPOSITORY ?? "openclaw/clawsweeper"),
    workflow: stringArg(args.workflow, "audit.yml"),
    ref: stringArg(args.ref, "main"),
    dryRun: Boolean(args["dry-run"]),
    owners: csvArg(args.owners),
  };

  const publishUrl = stringArg(args["publish-url"], "");
  const coverageProtocol = stringArg(args["coverage-protocol"], "v2");
  if (!["v1", "v2"].includes(coverageProtocol)) throw new Error("unsupported coverage protocol");
  let observation: PreparedCensusObservation | null = null;
  let observationFailure: { error: unknown } | undefined;
  const readCoverageCounts = async (
    repositories: readonly SelectedRepository[],
    waitForLease = false,
  ) => {
    if (publishUrl && coverageProtocol === "v2") {
      try {
        observation = await prepareCensusObservation({
          baseUrl: publishUrl,
          secret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
          ...(waitForLease ? { waitForLease: { sleep: delay } } : {}),
        });
      } catch (error) {
        observationFailure = { error };
      }
    }
    return loadRepositoryOpenCounts(repositories);
  };
  const publishCoverage = async (
    repositories: readonly SelectedRepository[],
    openCounts: ReadonlyMap<string, RepositoryOpenCounts>,
  ) => {
    if (coverageProtocol === "v1") {
      await publishReviewCoverageInventory({
        baseUrl: publishUrl,
        webhookSecret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
        snapshot: loadReviewCoverageInventory(repositories, openCounts, Date.now()),
      });
      return { protocol: "v1" };
    }
    if (observationFailure) throw observationFailure.error;
    const result = await runReviewCoverageCensus({
      observation,
      repositories: repositories.map((repo) => {
        const counts = openCounts.get(repo.targetRepo);
        if (!counts?.repositoryId || !counts.observedAt)
          throw new Error("coverage repository identity/counts unavailable");
        const scope = repo.coverageScope ?? "eligible";
        if (scope !== "eligible" && scope !== "observed")
          throw new Error("coverage scope unqualified");
        return {
          repo: repo.targetRepo.toLowerCase(),
          id: counts.repositoryId,
          revision: createHash("sha256")
            .update(
              JSON.stringify([
                CENSUS.policy,
                repo.targetRepo.toLowerCase(),
                scope,
                repo.visibility,
              ]),
            )
            .digest("hex"),
          scope,
          visibility:
            repo.visibility.toLowerCase() === "public" ? ("public" as const) : ("unknown" as const),
          issues: counts.issues,
          pulls: counts.pullRequests,
          countsAt: counts.observedAt,
        };
      }),
      control: censusHttpControl({
        baseUrl: publishUrl,
        secret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
      }),
      query: (query) =>
        JSON.parse(runGh(["api", "graphql", "-f", "query=" + query], publicInventoryEnv())),
      onDiagnostic: (d) =>
        console.warn(
          `[target-fanout] coverage census failure phase=${d.phase} category=${d.category}${d.operation ? ` operation=${d.operation} fault=${d.fault}` : ""}${d.readFault ? ` read_fault=${d.readFault}` : ""} queries=${d.queries} accepted=${d.accepted} failed=${d.failed}`,
        ),
    });
    return {
      protocol: "v2",
      queries: result.queries,
      accepted: result.accepted,
      failed: result.failed,
      observational: result.observational,
      capacityBlocked: result.capacityBlocked,
      metadataAccepted: result.metadataAccepted,
      stale: result.stale,
    };
  };
  if (args._[0] === "coverage") {
    const windowDays = positiveNumber(stringArg(args["window-days"], "7"), "window-days");
    if (publishUrl) {
      let collectionFailure: { error: unknown } | undefined;
      try {
        const repositories = await loadEligibleRepositories(config, options.owners);
        const openCounts = await readCoverageCounts(repositories, true);
        const progress = await publishCoverage(repositories, openCounts);
        console.error(JSON.stringify({ coverage_collection: progress }));
      } catch (error) {
        collectionFailure = { error };
        console.error(
          "[target-fanout] coverage_collection_unavailable: retaining failure after report: " +
            censusOperationalFailure(error),
        );
      }
      let summary: CoverageSummaryRead;
      try {
        summary = await readPublicCoverageSummary(publishUrl);
      } catch {
        summary = { available: false, reason: "unavailable" };
      }
      let reportFailure: { error: unknown } | undefined;
      try {
        process.stdout.write(
          renderPublicCoverageSummary(summary, windowDays, Date.now(), Boolean(collectionFailure)),
        );
      } catch (error) {
        reportFailure = { error };
      }
      // Reporting failures must never replace the original collection rejection.
      if (collectionFailure) throw collectionFailure.error;
      if (reportFailure) throw reportFailure.error;
      return;
    }
    const repositories = await loadEligibleRepositories(config, options.owners);
    const openCounts = await readCoverageCounts(repositories);
    const now = Date.now(),
      snapshot = loadReviewCoverageInventory(repositories, openCounts, now);
    process.stdout.write(
      renderFleetReviewCoverage(
        summarizeFleetReviewCoverage({
          repositories,
          openCounts,
          windowDays,
          now,
          inventory: snapshot,
        }),
      ),
    );
    return;
  }

  const repositories = await loadEligibleRepositories(config, options.owners);
  if (args._[0] === "list") {
    process.stdout.write(
      `${JSON.stringify({ total: repositories.length, repositories }, null, 2)}\n`,
    );
    return;
  }

  let planningRepositories: readonly SelectedRepository[] = repositories;
  let reviewCandidateCapacity: number | null = null;
  if (mode === "normal-review" || mode === "hot-intake") {
    const openCounts = await readCoverageCounts(repositories);
    if (publishUrl) {
      try {
        await publishCoverage(repositories, openCounts);
      } catch (error) {
        console.error(
          "[target-fanout] WARNING: live review inventory did not publish; continuing without blocking scheduled fanout work: " +
            censusOperationalFailure(error),
        );
      }
    }
    if (mode === "normal-review") {
      const coverageManifestPath = stringArg(args["coverage-tracked-items-manifest"], "");
      const coverageTrackedCounts = coverageManifestPath
        ? coverageTrackedCountsFromManifest(coverageManifestPath)
        : undefined;
      planningRepositories = reviewPlanningRepositories({
        repositories,
        openCounts,
        ...(coverageTrackedCounts ? { coverageTrackedCounts } : {}),
      });
    } else {
      planningRepositories = repositoriesWithOpenItems(repositories, openCounts);
    }
  }
  if (mode === "audit" && publishUrl) {
    try {
      await publishCoverage(repositories, await readCoverageCounts(repositories));
    } catch (error) {
      console.error(
        "[target-fanout] WARNING: live review inventory did not publish; continuing without blocking scheduled fanout work: " +
          censusOperationalFailure(error),
      );
    }
  }
  const cursorStore: FanoutCursorStoreOptions = {
    baseUrl: options.cursorStoreUrl,
    webhookSecret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
    mode,
  };
  const cursor = await loadFanoutCursor(cursorStore);
  let selection: SelectionResult;
  if (mode === "audit" && cursor.auditBatch) {
    selection = {
      repositories: cursor.auditBatch.remainingTargets,
      cursor: cursor.nextCursor,
      total: repositories.length,
    };
  } else if (mode === "normal-review") {
    const fallbackCapacity =
      SCHEDULED_REVIEW_PLAN_BATCH_SIZE * Math.min(options.limit, planningRepositories.length);
    const pressure = await fetchExactReviewQueuePressure({ queueUrl: options.cursorStoreUrl });
    reviewCandidateCapacity =
      pressure.ok && pressure.availableCandidateCapacity !== undefined
        ? pressure.availableCandidateCapacity
        : fallbackCapacity;
    selection = planReviewFanout(planningRepositories as readonly ReviewPlanningRepository[], {
      limit: options.limit,
      cursor: cursor.nextCursor,
      candidateCapacity: reviewCandidateCapacity,
    });
  } else {
    selection = selectRepositories(planningRepositories, {
      limit: options.limit,
      cursor: cursor.nextCursor,
    });
  }

  selection = {
    ...selection,
    repositories: await admitSelectedRepositories(selection.repositories, {
      policy: config.hostedTargetPolicy,
    }),
  };
  const commands = selection.repositories.map((repository) =>
    workflowDispatchArgs(repository, options, candidateCapacityFor(repository)),
  );

  if (args._[0] === "plan") {
    process.stdout.write(`${JSON.stringify({ ...selection, commands }, null, 2)}\n`);
    return;
  }

  const dispatched: string[] = [];
  if (mode === "audit" && !options.dryRun) {
    let revision = cursor.revision;
    await dispatchAuditWaves(selection.repositories, {
      dispatchRepo: options.dispatchRepo,
      workflow: options.workflow,
      receiptRecordedAt: cursor.updatedAt,
      commandForTarget: (target) => workflowDispatchArgs(target, options),
      run: (command) => runGh(command, dispatchEnv(), 30_000),
      ...(cursor.auditBatch
        ? { state: { ...cursor.auditBatch, remainingTargets: selection.repositories } }
        : {}),
      persist: async (auditBatch) => {
        const saved = await putDurableCursor(cursorStore, selection.cursor, revision, auditBatch);
        revision = saved.revision;
      },
    });
    dispatched.push(...selection.repositories.map((repository) => repository.targetRepo));
  } else
    for (const [index, repository] of selection.repositories.entries()) {
      const commandArgs = commands[index];
      if (!commandArgs) continue;
      if (options.dryRun) {
        console.log(`dry-run ${commandArgs.join(" ")}`);
      } else {
        runGh(commandArgs, dispatchEnv());
      }
      dispatched.push(repository.targetRepo);
    }

  const cursorPersisted = options.dryRun
    ? false
    : mode === "audit"
      ? true
      : await persistFanoutCursorFailOpen(
          {
            baseUrl: options.cursorStoreUrl,
            webhookSecret: process.env.CLAWSWEEPER_WEBHOOK_SECRET ?? "",
            mode,
          },
          selection.cursor,
          cursor.revision,
        );
  process.stdout.write(
    `${JSON.stringify(
      {
        mode: options.mode,
        total: selection.total,
        dispatched,
        next_cursor: selection.cursor,
        dry_run: options.dryRun,
        cursor_loaded: cursor.loaded,
        cursor_persisted: cursorPersisted,
        review_candidate_capacity: reviewCandidateCapacity,
        candidate_batches: Object.fromEntries(
          selection.repositories.flatMap((repository) =>
            candidateCapacityFor(repository) === undefined
              ? []
              : [[repository.targetRepo, candidateCapacityFor(repository)] as const],
          ),
        ),
      },
      null,
      2,
    )}\n`,
  );
}

function candidateCapacityFor(repository: SelectedRepository): number | undefined {
  if (!("candidateCapacity" in repository)) return undefined;
  return typeof repository.candidateCapacity === "number"
    ? repository.candidateCapacity
    : undefined;
}

export function readInventoryConfig(
  filePath = join(repoRoot(), "config", "target-repositories.json"),
): InventoryConfig {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  const config = record(parsed, "target repository config");
  const inventory = record(config.target_inventory, "target_inventory");
  const hostedTargetPolicy = hostedTargetPolicyFromRegistry(parsed);
  if (!hostedTargetPolicy) throw new Error("target repository config has invalid hosted policy");
  return {
    owners: stringArray(inventory.owners, "target_inventory.owners").map((owner) =>
      owner.toLowerCase(),
    ),
    denyRepositories: stringArray(
      inventory.deny_repositories,
      "target_inventory.deny_repositories",
    ).map((repo) => repo.toLowerCase()),
    hostedTargetPolicy,
    includePrivate: booleanValue(inventory.include_private, false),
    includeArchived: booleanValue(inventory.include_archived, false),
    includeForks: booleanValue(inventory.include_forks, false),
    requireIssues: booleanValue(inventory.require_issues, true),
  };
}

export async function loadEligibleRepositories(
  config: InventoryConfig,
  owners = config.owners,
): Promise<SelectedRepository[]> {
  const configuredOwners = new Set(config.owners.map((owner) => owner.toLowerCase()));
  const selectedOwners = [...new Set(owners.map((owner) => owner.trim().toLowerCase()))];
  const unsupportedOwner = selectedOwners.find((owner) => !configuredOwners.has(owner));
  if (unsupportedOwner) {
    throw new Error(`target fanout owner is not configured: ${unsupportedOwner}`);
  }
  const repositories: ListedRepository[] = [];
  for (const owner of selectedOwners) {
    const listed = listOwnerRepositories(owner);
    repositories.push(...listed);
  }
  return filterEligibleRepositories(repositories, config);
}

export function filterEligibleRepositories(
  repositories: readonly ListedRepository[],
  config: InventoryConfig,
): SelectedRepository[] {
  const denied = new Set(config.denyRepositories.map((repo) => repo.toLowerCase()));
  return repositories
    .filter((repository) => !repository.isDisabled)
    .filter((repository) => config.includeArchived || !repository.isArchived)
    .filter((repository) => config.includeForks || !repository.isFork)
    .filter((repository) => config.includePrivate || repository.visibility === "PUBLIC")
    .filter((repository) => !config.requireIssues || repository.hasIssuesEnabled)
    .filter((repository) => repository.defaultBranch !== "")
    .filter((repository) => !denied.has(repository.nameWithOwner.toLowerCase()))
    .filter((repository) =>
      isHostedTargetEligible(repository.nameWithOwner, config.hostedTargetPolicy),
    )
    .sort((left, right) => left.nameWithOwner.localeCompare(right.nameWithOwner))
    .map((repository) => ({
      targetRepo: repository.nameWithOwner.toLowerCase(),
      defaultBranch: repository.defaultBranch,
      visibility: repository.visibility,
    }));
}

export function selectRepositories<RepositoryT extends SelectedRepository>(
  repositories: readonly RepositoryT[],
  options: { limit: number; cursor: number },
): SelectionResult<RepositoryT> {
  if (repositories.length === 0) return { repositories: [], cursor: 0, total: 0 };
  const limit = Math.max(1, Math.min(options.limit, repositories.length));
  const start = normalizeCursor(options.cursor, repositories.length);
  const selected: RepositoryT[] = [];
  for (let offset = 0; offset < limit; offset += 1) {
    selected.push(repositories[(start + offset) % repositories.length] as RepositoryT);
  }
  return {
    repositories: selected,
    cursor: (start + limit) % repositories.length,
    total: repositories.length,
  };
}

export function repositoriesWithOpenItems<RepositoryT extends SelectedRepository>(
  repositories: readonly RepositoryT[],
  openCounts: ReadonlyMap<string, RepositoryOpenCounts>,
): RepositoryT[] {
  return repositories.filter((repository) => {
    const counts = openCounts.get(repository.targetRepo);
    return Boolean(counts && counts.issues + counts.pullRequests > 0);
  });
}

export function reviewPlanningRepositories(options: {
  repositories: readonly SelectedRepository[];
  openCounts: ReadonlyMap<string, RepositoryOpenCounts>;
  recordsRoot?: string;
  coverageTrackedCounts?: ReadonlyMap<string, number>;
}): ReviewPlanningRepository[] {
  const recordsRoot = options.recordsRoot ?? join(repoRoot(), "records");
  return options.repositories
    .map((repository) => {
      const counts = options.openCounts.get(repository.targetRepo) ?? {
        issues: 0,
        pullRequests: 0,
      };
      const openItems = counts.issues + counts.pullRequests;
      const itemsDir = join(
        recordsRoot,
        repository.targetRepo.toLowerCase().replace("/", "-"),
        "items",
      );
      const repoSlug = repository.targetRepo.toLowerCase().replace("/", "-");
      const trackedRecords = options.coverageTrackedCounts
        ? (options.coverageTrackedCounts.get(repoSlug) ?? 0)
        : existsSync(itemsDir)
          ? readdirSync(itemsDir, { withFileTypes: true }).filter(
              (entry) => entry.isFile() && entry.name.endsWith(".md"),
            ).length
          : 0;
      return {
        ...repository,
        openItems,
        trackedRecords,
        untrackedOpen: Math.max(0, openItems - trackedRecords),
      };
    })
    .filter((repository) => repository.openItems > 0)
    .sort(
      (left, right) =>
        Number(right.untrackedOpen > 0) - Number(left.untrackedOpen > 0) ||
        left.targetRepo.localeCompare(right.targetRepo),
    );
}

export function planReviewFanout(
  repositories: readonly ReviewPlanningRepository[],
  options: { limit: number; cursor: number; candidateCapacity: number },
): SelectionResult<ReviewFanoutRepository> {
  if (repositories.length === 0) return { repositories: [], cursor: 0, total: 0 };
  const limit = Math.max(1, Math.min(options.limit, repositories.length));
  const dominant = repositories.reduce<ReviewPlanningRepository | null>((largest, repository) => {
    if (repository.untrackedOpen < 1) return largest;
    if (!largest || repository.untrackedOpen > largest.untrackedOpen) return repository;
    if (
      repository.untrackedOpen === largest.untrackedOpen &&
      repository.targetRepo.localeCompare(largest.targetRepo) < 0
    ) {
      return repository;
    }
    return largest;
  }, null);
  const fairnessPool = dominant
    ? repositories.filter((repository) => repository.targetRepo !== dominant.targetRepo)
    : repositories;
  const fairnessLimit = dominant ? limit - 1 : limit;
  const fairness =
    fairnessLimit > 0 && fairnessPool.length > 0
      ? selectRepositories(fairnessPool, { limit: fairnessLimit, cursor: options.cursor })
      : { repositories: [] as ReviewPlanningRepository[], cursor: 0, total: fairnessPool.length };
  // Dispatch the rotating fairness slice first so a dominant repository cannot
  // consume every scheduled-feed token before smaller planners reach enqueue.
  const selected = dominant ? [...fairness.repositories, dominant] : fairness.repositories;
  const allocations = allocateReviewCandidateCapacity(selected, options.candidateCapacity);
  return {
    repositories: selected.map((repository) => ({
      ...repository,
      candidateCapacity: allocations.get(repository.targetRepo) ?? 1,
    })),
    cursor: fairness.cursor,
    total: repositories.length,
  };
}

export function allocateReviewCandidateCapacity(
  repositories: readonly ReviewPlanningRepository[],
  candidateCapacity: number,
): Map<string, number> {
  if (repositories.length === 0) return new Map();
  // One candidate per selected repository is the fairness reservation. If the
  // live queue has fewer free slots, the bounded over-offer is intentional: the
  // Worker remains the final admission owner and the cursor still makes progress.
  const budget = Math.max(repositories.length, Math.floor(Math.max(0, candidateCapacity)));
  const allocations = new Map(repositories.map((repository) => [repository.targetRepo, 1]));
  const remainingDemand = new Map(
    repositories.map((repository) => [
      repository.targetRepo,
      Math.max(0, Math.max(1, repository.untrackedOpen) - 1),
    ]),
  );
  let available = budget - repositories.length;
  while (available > 0) {
    const active = repositories.filter(
      (repository) => (remainingDemand.get(repository.targetRepo) ?? 0) > 0,
    );
    if (active.length === 0) break;
    const totalDemand = active.reduce(
      (total, repository) => total + (remainingDemand.get(repository.targetRepo) ?? 0),
      0,
    );
    const roundCapacity = available;
    const remainders: Array<{ repository: ReviewPlanningRepository; remainder: number }> = [];
    let assigned = 0;
    for (const repository of active) {
      const demand = remainingDemand.get(repository.targetRepo) ?? 0;
      const quota = (roundCapacity * demand) / totalDemand;
      const extra = Math.min(demand, Math.floor(quota));
      if (extra > 0) {
        allocations.set(
          repository.targetRepo,
          (allocations.get(repository.targetRepo) ?? 0) + extra,
        );
        remainingDemand.set(repository.targetRepo, demand - extra);
        assigned += extra;
      }
      remainders.push({ repository, remainder: quota - Math.floor(quota) });
    }
    available -= assigned;
    if (available <= 0) break;
    remainders.sort(
      (left, right) =>
        right.remainder - left.remainder ||
        right.repository.untrackedOpen - left.repository.untrackedOpen ||
        left.repository.targetRepo.localeCompare(right.repository.targetRepo),
    );
    let remainderAssigned = 0;
    for (const { repository } of remainders) {
      if (available <= 0) break;
      const demand = remainingDemand.get(repository.targetRepo) ?? 0;
      if (demand <= 0) continue;
      allocations.set(repository.targetRepo, (allocations.get(repository.targetRepo) ?? 0) + 1);
      remainingDemand.set(repository.targetRepo, demand - 1);
      available -= 1;
      remainderAssigned += 1;
    }
    if (assigned === 0 && remainderAssigned === 0) break;
  }
  return allocations;
}

function listOwnerRepositories(owner: string): ListedRepository[] {
  const access = inventoryAccess(owner);
  if (!access) {
    console.error(`[target-fanout] skipping ${owner}: missing inventory token`);
    return [];
  }
  if (access.kind === "installation") {
    return listInstallationRepositories(owner, access.env);
  }
  const output = runGh(
    [
      "repo",
      "list",
      owner,
      "--limit",
      "1000",
      "--json",
      "nameWithOwner,isArchived,isFork,hasIssuesEnabled,visibility,defaultBranchRef",
    ],
    access.env,
  );
  const parsed = JSON.parse(output) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`gh repo list ${owner} did not return an array`);
  return parsed.map((entry, index) => listedRepository(entry, `${owner}[${index}]`));
}

function listInstallationRepositories(owner: string, env: NodeJS.ProcessEnv): ListedRepository[] {
  const output = runGh(
    [
      "api",
      "--paginate",
      "-H",
      "Accept: application/vnd.github+json",
      "--jq",
      'if (.repositories | type) != "array" then error("repositories must be an array") else .repositories[] end',
      "/installation/repositories?per_page=100",
    ],
    env,
  );
  const ownerPrefix = `${owner.toLowerCase()}/`;
  return (output === "" ? [] : output.split(/\r?\n/))
    .map((entry, index) =>
      listedInstallationRepository(JSON.parse(entry), `${owner}.repositories[${index}]`),
    )
    .filter((repository) => repository.nameWithOwner.toLowerCase().startsWith(ownerPrefix));
}

function listedRepository(value: unknown, label: string): ListedRepository {
  const repo = record(value, label);
  const branch =
    repo.defaultBranchRef === null
      ? {}
      : record(repo.defaultBranchRef, `${label}.defaultBranchRef`);
  return {
    nameWithOwner: stringValue(repo.nameWithOwner, `${label}.nameWithOwner`),
    isArchived: booleanValue(repo.isArchived, false),
    isDisabled: false,
    isFork: booleanValue(repo.isFork, false),
    hasIssuesEnabled: booleanValue(repo.hasIssuesEnabled, false),
    visibility: stringValue(repo.visibility, `${label}.visibility`).toUpperCase(),
    defaultBranch: typeof branch.name === "string" ? branch.name : "",
  };
}

function listedInstallationRepository(value: unknown, label: string): ListedRepository {
  const repo = record(value, label);
  return {
    nameWithOwner: stringValue(repo.full_name, `${label}.full_name`),
    isArchived: booleanValue(repo.archived, false),
    isDisabled: booleanValue(repo.disabled, false),
    isFork: booleanValue(repo.fork, false),
    hasIssuesEnabled: booleanValue(repo.has_issues, false),
    visibility: stringValue(repo.visibility, `${label}.visibility`).toUpperCase(),
    defaultBranch: typeof repo.default_branch === "string" ? repo.default_branch : "",
  };
}

export async function admitSelectedRepositories<RepositoryT extends SelectedRepository>(
  repositories: readonly RepositoryT[],
  options: {
    policy: HostedTargetPolicy;
    token?: string;
    reader?: typeof fetch;
  },
): Promise<RepositoryT[]> {
  const token = options.token ?? hostedTargetMetadataToken();
  const reader = options.reader ?? fetch;
  const eligible = repositories.filter((repository) =>
    isHostedTargetEligible(repository.targetRepo, options.policy),
  );
  const admissions = await Promise.all(
    eligible.map(
      async (repository) =>
        [repository, await probeHostedPublicTarget(repository.targetRepo, token, reader)] as const,
    ),
  );
  const retryable = admissions.find(([, admission]) => admission.outcome === "retryable");
  if (retryable) {
    throw new Error(
      `target fanout visibility probe is retryable for ${retryable[0].targetRepo}; no dispatches were sent and the cursor was not advanced`,
    );
  }
  return admissions
    .filter(
      (entry): entry is readonly [RepositoryT, HostedTargetAdmission & { outcome: "public" }] =>
        entry[1].outcome === "public",
    )
    .map(([repository]) => repository);
}

function workflowDispatchArgs(
  repository: SelectedRepository,
  options: FanoutOptions,
  candidateCapacity = SCHEDULED_REVIEW_PLAN_BATCH_SIZE,
): string[] {
  if (options.mode !== "audit") {
    return [
      "api",
      `repos/${options.dispatchRepo}/dispatches`,
      "-f",
      "event_type=clawsweeper_target_sweep",
      "-f",
      `client_payload[target_repo]=${repository.targetRepo}`,
      "-f",
      `client_payload[target_branch]=${repository.defaultBranch || "main"}`,
      "-f",
      `client_payload[hot_intake]=${options.mode === "hot-intake" ? "true" : "false"}`,
      "-f",
      `client_payload[batch_size]=${candidateCapacity}`,
      "-f",
      "client_payload[shard_count]=1",
    ];
  }
  return [
    "api",
    `repos/${options.dispatchRepo}/actions/workflows/${options.workflow}/dispatches`,
    "--method",
    "POST",
    "-H",
    "X-GitHub-Api-Version: 2022-11-28",
    "-f",
    `ref=${options.ref}`,
    "-F",
    "return_run_details=true",
    "-f",
    `inputs[target_repo]=${repository.targetRepo}`,
  ];
}

// The title comes from run-name in audit.yml, the only place a run exposes its target.
// Fanout dispatches with the workflow token, so operator runs have another actor.
// Null means the listing cannot prove whether the dispatch created a run.
function findDispatchedAuditRuns(
  target: string,
  options: {
    dispatchRepo: string;
    workflow: string;
    receiptRecordedAt: string | null;
    run: (args: readonly string[]) => string;
  },
): string[] | null {
  const recordedAt = Date.parse(options.receiptRecordedAt ?? "");
  if (!Number.isFinite(recordedAt)) return null;
  const since = new Date(recordedAt - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  const listing = record(
    JSON.parse(
      options.run([
        "api",
        `repos/${options.dispatchRepo}/actions/workflows/${options.workflow}/runs`,
        "--method",
        "GET",
        "-f",
        "event=workflow_dispatch",
        "-f",
        `created=>=${since}`,
        "-F",
        "per_page=100",
      ]),
    ),
    "audit run listing",
  );
  if (!Array.isArray(listing.workflow_runs)) return null;
  const runs = listing.workflow_runs.map((entry) => record(entry, "audit run listing entry"));
  const fanoutRuns = runs.filter(
    (entry) => record(entry.actor, "audit run actor").login === "github-actions[bot]",
  );
  if (
    fanoutRuns.some(
      (entry) => entry.display_title === "Audit ClawSweeper state" && entry.status !== "completed",
    )
  )
    return null;
  const runIds = fanoutRuns
    .filter((entry) => entry.display_title === `Audit ${target}`)
    .map((entry) => String(entry.id));
  if (runIds.some((id) => !/^[1-9]\d*$/.test(id))) return null;
  return listing.total_count === runs.length ? runIds : null;
}

export async function dispatchAuditWaves(
  targets: readonly SelectedRepository[],
  {
    dispatchRepo,
    workflow = "audit.yml",
    receiptRecordedAt = null,
    commandForTarget,
    run,
    state: savedState,
    persist,
    maxParallelTargets = AUTOMATION_LIMITS.audit.max_parallel_targets,
    wait = () => delay(60_000),
    now = Date.now,
    waveTimeoutMs = 55 * 60_000,
    retryWait = delay,
  }: {
    dispatchRepo: string;
    workflow?: string;
    receiptRecordedAt?: string | null;
    commandForTarget: (target: SelectedRepository) => string[];
    run: (args: readonly string[]) => string;
    state?: AuditWaveState;
    persist: (state: AuditWaveState | null) => Promise<void>;
    maxParallelTargets?: number;
    wait?: () => Promise<unknown>;
    now?: () => number;
    waveTimeoutMs?: number;
    retryWait?: (milliseconds: number) => Promise<unknown>;
  },
): Promise<void> {
  if (!Number.isInteger(maxParallelTargets) || maxParallelTargets < 1) {
    throw new Error("audit max_parallel_targets must be a positive integer");
  }
  const state: AuditWaveState = structuredClone(
    savedState ?? {
      remainingTargets: [...targets],
      outstandingRunIds: [],
      dispatchingTarget: null,
    },
  );
  if (state.dispatchingTarget) {
    const target = state.dispatchingTarget;
    const runIds = findDispatchedAuditRuns(target, {
      dispatchRepo,
      workflow,
      receiptRecordedAt,
      run,
    });
    if (!runIds) throw new Error(`audit dispatch receipt unresolved for ${target}`);
    if (runIds.length) {
      state.outstandingRunIds = [...new Set([...state.outstandingRunIds, ...runIds])];
      state.remainingTargets = state.remainingTargets.filter(
        (entry) => entry.targetRepo !== target,
      );
    }
    state.dispatchingTarget = null;
    console.log(
      `[target-fanout] lost audit receipt for ${target}: ${runIds.length ? `adopted ${runIds.join(",")}` : "no run was created; dispatching again"}`,
    );
  }
  await persist(state);
  while (state.remainingTargets.length || state.outstandingRunIds.length) {
    const deadline = now() + waveTimeoutMs;
    // A resumed wave must drain first; its children still own their slots.
    if (!state.outstandingRunIds.length) {
      for (const target of state.remainingTargets.slice(0, maxParallelTargets)) {
        state.dispatchingTarget = target.targetRepo;
        await persist(state);
        const response = record(
          JSON.parse(run(commandForTarget(target))),
          "audit dispatch response",
        );
        const runId = String(response.workflow_run_id ?? "");
        if (!/^[1-9]\d*$/.test(runId)) throw new Error("audit dispatch missing run id");
        if (state.outstandingRunIds.includes(runId))
          throw new Error("audit dispatch returned a duplicate run id");
        state.outstandingRunIds.push(runId);
        state.remainingTargets.shift();
        state.dispatchingTarget = null;
        await persist(state);
      }
    }
    console.log(`[target-fanout] audit wave pending: ${state.outstandingRunIds.join(",")}`);
    while (state.outstandingRunIds.length) {
      if (now() >= deadline) throw new Error("audit wave timed out; no further targets dispatched");
      await wait();
      for (const runId of state.outstandingRunIds) {
        let result: Record<string, unknown> | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (now() >= deadline)
            throw new Error("audit wave timed out; no further targets dispatched");
          try {
            result = record(
              JSON.parse(
                run([
                  "run",
                  "view",
                  runId,
                  "--repo",
                  dispatchRepo,
                  "--json",
                  "databaseId,status,conclusion",
                ]),
              ),
              "audit run response",
            );
            break;
          } catch (error) {
            if (attempt === 2) throw error;
            await retryWait(Math.min((attempt + 1) * 1_000, Math.max(0, deadline - now())));
          }
        }
        if (!result) throw new Error("audit run lookup failed");
        if (String(result.databaseId) !== runId) throw new Error("audit run lookup id mismatch");
        if (
          typeof result.status !== "string" ||
          !["queued", "in_progress", "waiting", "requested", "pending", "completed"].includes(
            result.status,
          )
        ) {
          throw new Error("audit run lookup status unknown");
        }
        if (result.status === "completed") {
          console.log(`[target-fanout] audit ${runId} completed: ${String(result.conclusion)}`);
          state.outstandingRunIds = state.outstandingRunIds.filter((id) => id !== runId);
          await persist(state);
        }
      }
    }
  }
  await persist(null);
}

export async function fetchFanoutCursor(
  options: FanoutCursorStoreOptions,
): Promise<FanoutCursorSnapshot> {
  return fetchDurableCursor(options);
}

export async function putFanoutCursor(
  options: FanoutCursorStoreOptions,
  nextCursor: number,
  expectedRevision: number,
): Promise<FanoutCursorSnapshot> {
  return putDurableCursor(options, nextCursor, expectedRevision);
}

export async function loadFanoutCursor(
  options: FanoutCursorStoreOptions,
): Promise<FanoutCursorSnapshot & { loaded: boolean }> {
  try {
    const cursor = await fetchFanoutCursor(options);
    if (options.mode === "audit" && cursor.auditBatch === undefined) {
      throw new Error("canonical audit cursor does not support resumable batches");
    }
    return { ...cursor, loaded: true };
  } catch (error) {
    if (options.mode === "audit") throw error;
    console.error(
      `[target-fanout] WARNING: canonical ${options.mode} cursor is unavailable; continuing dispatch from cursor 0 without blocking productive work: ${errorMessage(error)}`,
    );
    return { mode: options.mode, nextCursor: 0, revision: 0, updatedAt: null, loaded: false };
  }
}

export async function persistFanoutCursorFailOpen(
  options: FanoutCursorStoreOptions,
  nextCursor: number,
  expectedRevision: number,
): Promise<boolean> {
  try {
    await putFanoutCursor(options, nextCursor, expectedRevision);
    return true;
  } catch (error) {
    console.error(
      `[target-fanout] WARNING: canonical ${options.mode} cursor did not persist after dispatch; dispatched work remains valid and the next cycle will retry: ${errorMessage(error)}`,
    );
    return false;
  }
}

function runGh(args: readonly string[], env: NodeJS.ProcessEnv, timeout?: number): string {
  const childEnv = { ...process.env, ...env, NO_COLOR: "1", CLICOLOR: "0" };
  return runCommand("gh", args, {
    env: childEnv,
    maxBuffer: 32 * 1024 * 1024,
    timeoutMs: timeout ?? githubCommandTimeoutMs(childEnv),
  }).trimEnd();
}

function inventoryAccess(owner: string): InventoryAccess | null {
  const key = `CLAWSWEEPER_INVENTORY_TOKEN_${owner.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
  const token = process.env[key] || process.env.CLAWSWEEPER_INVENTORY_TOKEN;
  if (token === PUBLIC_INVENTORY_TOKEN) {
    return { env: publicInventoryEnv(), kind: "public" };
  }
  if (token) {
    return { env: { GH_TOKEN: token, GITHUB_TOKEN: token }, kind: "installation" };
  }
  if (process.env.GITHUB_ACTIONS === "true") return null;
  return { env: publicInventoryEnv(), kind: "public" };
}

function publicInventoryEnv(): NodeJS.ProcessEnv {
  const token =
    process.env.CLAWSWEEPER_PUBLIC_INVENTORY_TOKEN ||
    process.env.CLAWSWEEPER_DISPATCH_TOKEN ||
    process.env.GITHUB_TOKEN ||
    process.env.GH_TOKEN;
  return token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {};
}

function hostedTargetMetadataToken(): string {
  const explicit =
    process.env.CLAWSWEEPER_HOSTED_TARGET_METADATA_TOKEN ||
    process.env.CLAWSWEEPER_PUBLIC_INVENTORY_TOKEN ||
    "";
  if (explicit || process.env.GITHUB_ACTIONS === "true") return explicit;
  return (
    process.env.CLAWSWEEPER_DISPATCH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ""
  );
}

function dispatchEnv(): NodeJS.ProcessEnv {
  const token =
    process.env.CLAWSWEEPER_DISPATCH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return token ? { GH_TOKEN: token } : {};
}

function fanoutMode(value: string): FanoutMode {
  if (value === "hot-intake" || value === "normal-review" || value === "audit") return value;
  throw new Error(`unsupported fanout mode: ${value}`);
}

export function defaultLimit(mode: FanoutMode): string {
  if (mode === "hot-intake") return "20";
  if (mode === "normal-review") return "12";
  return "12";
}

function loadRepositoryOpenCounts(
  repositories: readonly SelectedRepository[],
): Map<string, RepositoryOpenCounts> {
  const counts = new Map<string, RepositoryOpenCounts>();
  const batchSize = 25;
  for (let start = 0; start < repositories.length; start += batchSize) {
    const batch = repositories.slice(start, start + batchSize);
    const fields = batch
      .map((repository, index) => {
        const [owner, name] = repository.targetRepo.split("/");
        return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){id issues(states:OPEN){totalCount} pullRequests(states:OPEN){totalCount}}`;
      })
      .join(" ");
    const output = runGh(
      ["api", "graphql", "-f", `query=query FleetCoverage { ${fields} }`],
      publicInventoryEnv(),
    );
    const data = record(record(JSON.parse(output), "GraphQL response").data, "GraphQL data");
    for (const [index, repository] of batch.entries()) {
      const result = record(data[`r${index}`], `${repository.targetRepo} counts`);
      const issues = record(result.issues, `${repository.targetRepo} issue counts`);
      const pullRequests = record(
        result.pullRequests,
        `${repository.targetRepo} pull request counts`,
      );
      counts.set(repository.targetRepo, {
        repositoryId: typeof result.id === "string" ? result.id : undefined,
        issues: nonNegativeNumber(issues.totalCount, "issue totalCount"),
        pullRequests: nonNegativeNumber(pullRequests.totalCount, "pull request totalCount"),
        observedAt: new Date().toISOString(),
      });
    }
  }
  return counts;
}

export function summarizeFleetReviewCoverage(options: {
  repositories: readonly SelectedRepository[];
  openCounts: ReadonlyMap<string, RepositoryOpenCounts>;
  windowDays: number;
  recordsRoot?: string;
  now?: number;
  inventory?: ReviewCoverageInventorySnapshot;
}): FleetReviewCoverage {
  const now = options.now ?? Date.now();
  const windowMs = options.windowDays * 24 * 60 * 60 * 1000;
  const inventory = options.inventory;
  const complete =
    !!inventory &&
    now - Date.parse(inventory.generated_at) <= 12 * 60 * 60 * 1000 &&
    Date.parse(inventory.generated_at) <= now &&
    inventory.repositories.length === options.repositories.length &&
    options.repositories.every((repository) =>
      inventory.repositories.some(
        (entry) =>
          entry.repo.toLowerCase() === repository.targetRepo.toLowerCase() &&
          entry.complete === true &&
          entry.items !== undefined &&
          entry.open_issues === options.openCounts.get(repository.targetRepo)?.issues &&
          entry.open_pull_requests === options.openCounts.get(repository.targetRepo)?.pullRequests,
      ),
    );
  const inventoryByRepo = new Map(inventory?.repositories.map((entry) => [entry.repo, entry]));
  const recordsRoot = options.recordsRoot ?? join(repoRoot(), "records");
  let openIssues = 0;
  let openPullRequests = 0;
  let scannedOpenRecords = 0;
  let repositoriesWithOpenItems = 0;
  let reviewable = 0;
  for (const repository of options.repositories) {
    const counts = options.openCounts.get(repository.targetRepo) ?? {
      issues: 0,
      pullRequests: 0,
    };
    const openTotal = counts.issues + counts.pullRequests;
    openIssues += counts.issues;
    openPullRequests += counts.pullRequests;
    if (openTotal > 0) repositoriesWithOpenItems += 1;
    const repoSlug = repository.targetRepo.toLowerCase().replace("/", "-");
    const itemsDir = join(recordsRoot, repoSlug, "items");
    if (!complete) continue;
    for (const item of inventoryByRepo.get(repository.targetRepo)?.items ?? []) {
      if (item.labels.some((label) => coverageExcludedLabels.has(label.toLowerCase()))) continue;
      reviewable += 1;
      const path = join(itemsDir, `${item.number}.md`);
      if (!existsSync(path)) continue;
      const record = reviewCoverageRecord(readFileSync(path, "utf8"));
      if (reviewCoverageRecordState(record, item, now, windowMs) === "reviewed_recent")
        scannedOpenRecords += 1;
    }
  }
  const openTotal = openIssues + openPullRequests;
  const coveragePercent =
    complete && reviewable > 0 ? (scannedOpenRecords / reviewable) * 100 : null;
  return {
    generatedAt: new Date(now).toISOString(),
    windowDays: options.windowDays,
    repositoryCount: options.repositories.length,
    repositoriesWithOpenItems,
    openIssues,
    openPullRequests,
    openTotal,
    openCountsKnown: options.repositories.every((repo) => options.openCounts.has(repo.targetRepo)),
    scannedOpenRecords,
    remainingOpenItems: complete ? Math.max(0, reviewable - scannedOpenRecords) : 0,
    coverageStatus: complete ? "complete" : "unknown",
    coveragePercent,
    requiredItemsPerHourWithHeadroom:
      openTotal > 0 ? (openTotal / (options.windowDays * 24)) * 1.3 : 0,
  };
}

const coverageExcludedLabels = new Set<string>(
  CLOSE_PROTECTED_LABEL_NAMES.filter((label) => label !== "maintainer"),
);

// A complete census is an explicit witness: bounded pagination, stable counts,
// unique identities and complete labels. Failure publishes UNKNOWN, never a partial denominator.
export function loadReviewCoverageInventory(
  repositories: readonly SelectedRepository[],
  openCounts: ReadonlyMap<string, RepositoryOpenCounts>,
  now = Date.now(),
  query: (query: string) => unknown = (query) =>
    JSON.parse(runGh(["api", "graphql", "-f", `query=${query}`], publicInventoryEnv())),
): ReviewCoverageInventorySnapshot {
  const snapshot = reviewCoverageInventorySnapshot(repositories, openCounts, now);
  let itemCount = 0;
  let requests = 0;
  let inventoryBytes = Buffer.byteLength(JSON.stringify(snapshot));
  const firstPages = new Map<string, Record<string, unknown>>();
  const firstPageErrors = new Set<string>();
  const fields = (connection: string, cursor: string | null = null) =>
    `${connection}(states:OPEN,orderBy:{field:CREATED_AT,direction:ASC},first:100,after:${JSON.stringify(cursor)}) { totalCount pageInfo { hasNextPage endCursor } nodes { number updatedAt ${connection === "pullRequests" ? "headRefOid" : ""} labels(first:100) { nodes { name } pageInfo { hasNextPage } } timelineItems(last:1,itemTypes:[REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } } } }`;
  // Batch first pages so a large repository cannot consume the entire read
  // budget before small fleet repositories have even been observed. Ten keeps
  // the nested label-node ceiling bounded, without changing request concurrency.
  const nonempty = snapshot.repositories.filter(
    (entry) =>
      ["eligible", "observed"].includes(entry.observation_scope ?? "eligible") &&
      (entry.open_issues ?? 0) + (entry.open_pull_requests ?? 0) > 0,
  );
  for (let start = 0; start < nonempty.length; start += 10) {
    const batch = nonempty.slice(start, start + 10);
    try {
      if (++requests > 25) throw new Error("coverage_scan_budget");
      const response = record(
        query(
          `query FleetCoverageItems { ${batch
            .map((entry, index) => {
              const [owner, name] = entry.repo.split("/");
              return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) { ${entry.open_issues ? fields("issues") : ""} ${entry.open_pull_requests ? fields("pullRequests") : ""} }`;
            })
            .join(" ")} }`,
        ),
        "coverage response",
      );
      if (response.errors) throw new Error("coverage GraphQL errors");
      const data = record(response.data, "coverage data");
      for (const [index, entry] of batch.entries())
        firstPages.set(
          entry.repo,
          record(
            data[`r${index}`] ?? (batch.length === 1 ? data.repository : undefined),
            "coverage repository",
          ),
        );
    } catch {
      for (const entry of batch) firstPageErrors.add(entry.repo);
    }
  }
  for (const entry of snapshot.repositories) {
    const [owner, name] = entry.repo.split("/");
    const items: ReviewCoverageOpenItem[] = [];
    const numbers = new Set<number>();
    let complete = true;
    const missingFields = new Set<string>();
    if (!["eligible", "observed"].includes(entry.observation_scope ?? "eligible")) {
      entry.complete = false;
      entry.reason = "outside_qualified_review_scope";
      entry.items = [];
      continue;
    }
    if (!openCounts.has(entry.repo)) {
      entry.complete = false;
      entry.reason = "missing_counts";
      entry.items = [];
      continue;
    }
    try {
      if (firstPageErrors.has(entry.repo)) throw new Error("coverage first page read failed");
      for (const [connection, kind, expected] of [
        ["issues", "issue", entry.open_issues],
        ["pullRequests", "pull_request", entry.open_pull_requests],
      ] as const) {
        if (expected === null) throw new Error("missing_counts");
        if (expected === 0) continue;
        let cursor: string | null = null;
        let received = 0;
        let pages = 0;
        do {
          if (++pages > 10) throw new Error("coverage_scan_budget");
          if (itemCount >= REVIEW_COVERAGE_INVENTORY_MAX_ITEMS)
            throw new Error("coverage inventory item limit");
          let repository = firstPages.get(entry.repo);
          if (cursor !== null) {
            if (++requests > 25) throw new Error("coverage_scan_budget");
            const response = record(
              query(
                `query FleetCoverageItems { repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) { ${fields(connection, cursor)} } }`,
              ),
              "coverage response",
            );
            if (response.errors) throw new Error("coverage GraphQL errors");
            repository = record(
              record(response.data, "coverage data").repository,
              "coverage repository",
            );
          }
          if (!repository) throw new Error("coverage first page missing");
          const page = record(repository[connection], "coverage page");
          if (page.totalCount !== expected || !Array.isArray(page.nodes))
            throw new Error("coverage inventory changed");
          for (const value of page.nodes) {
            const node = record(value, "coverage item");
            if (!node.labels) missingFields.add("labels");
            if (!node.timelineItems) missingFields.add("latest_reopen");
            if (kind === "pull_request" && !node.headRefOid) missingFields.add("pr_head");
            if (!node.updatedAt) missingFields.add("updated_at");
            const labels = record(node.labels, "coverage labels");
            const reopenedEvents = record(node.timelineItems, "coverage reopen observation").nodes;
            if (!Array.isArray(reopenedEvents) || reopenedEvents.length > 1)
              throw new Error("incomplete reopen observation");
            const reopenedAt = reopenedEvents.length
              ? record(reopenedEvents[0], "reopen event").createdAt
              : null;
            if (
              reopenedAt !== null &&
              (typeof reopenedAt !== "string" ||
                !Number.isFinite(Date.parse(reopenedAt)) ||
                Date.parse(reopenedAt) > now)
            )
              throw new Error("invalid reopen observation");
            if (
              !Number.isSafeInteger(node.number) ||
              Number(node.number) < 1 ||
              numbers.has(Number(node.number)) ||
              typeof node.updatedAt !== "string" ||
              !Number.isFinite(Date.parse(node.updatedAt)) ||
              Date.parse(node.updatedAt) > now ||
              !Array.isArray(labels.nodes) ||
              record(labels.pageInfo, "label page").hasNextPage !== false ||
              (kind === "pull_request" &&
                (typeof node.headRefOid !== "string" || !/^[a-f0-9]{40,64}$/.test(node.headRefOid)))
            )
              throw new Error("incomplete coverage identity");
            numbers.add(Number(node.number));
            const item: ReviewCoverageOpenItem = {
              number: Number(node.number),
              kind,
              updated_at: node.updatedAt,
              reopened_at: reopenedAt as string | null,
              labels: labels.nodes.map((value) => {
                const label = record(value, "label").name;
                if (typeof label !== "string" || label.length > 100)
                  throw new Error("invalid label");
                return label;
              }),
              ...(kind === "pull_request" ? { head_sha: node.headRefOid as string } : {}),
            };
            inventoryBytes += Buffer.byteLength(JSON.stringify(item)) + 1;
            if (inventoryBytes > REVIEW_COVERAGE_INVENTORY_MAX_BYTES)
              throw new Error("coverage inventory byte limit");
            items.push(item);
            received += 1;
            itemCount += 1;
            if (itemCount > REVIEW_COVERAGE_INVENTORY_MAX_ITEMS)
              throw new Error("coverage inventory item limit");
          }
          const pageInfo = record(page.pageInfo, "coverage page info");
          if (pageInfo.hasNextPage === false) cursor = null;
          else if (
            pageInfo.hasNextPage === true &&
            typeof pageInfo.endCursor === "string" &&
            pageInfo.endCursor !== cursor &&
            page.nodes.length > 0
          )
            cursor = pageInfo.endCursor;
          else throw new Error("invalid coverage pagination");
        } while (cursor !== null);
        if (received !== expected) throw new Error("incomplete coverage census");
      }
    } catch (error) {
      complete = false;
      const failure = errorMessage(error);
      if (/changed|duplicate/.test(failure)) entry.counts_qualification = "identity_scan_drifted";
      entry.reason = /budget|limit/.test(failure)
        ? "bounded_census"
        : /changed/.test(failure)
          ? "count_drift"
          : /pagination/.test(failure)
            ? "invalid_pagination"
            : /identity|label|incomplete/.test(failure)
              ? "incomplete_identity"
              : "census_read_failed";
      console.error(
        `[target-fanout] WARNING: coverage census incomplete for ${entry.repo}: ${errorMessage(error)}`,
      );
    }
    entry.complete = complete;
    if (missingFields.size) entry.missing_fields = [...missingFields].sort();
    entry.items = complete ? items : [];
  }
  if (Buffer.byteLength(JSON.stringify(snapshot)) > REVIEW_COVERAGE_INVENTORY_MAX_BYTES) {
    for (const entry of snapshot.repositories) {
      entry.complete = false;
      entry.reason = "bounded_census";
      entry.items = [];
    }
  }
  return snapshot;
}

export function reviewCoverageInventorySnapshot(
  repositories: readonly SelectedRepository[],
  openCounts: ReadonlyMap<string, RepositoryOpenCounts>,
  now = Date.now(),
): ReviewCoverageInventorySnapshot {
  return {
    generated_at: new Date(now).toISOString(),
    repositories: repositories.map((repository) => {
      const counts = openCounts.get(repository.targetRepo);
      return {
        repo: repository.targetRepo,
        repo_slug: repository.targetRepo.toLowerCase().replace("/", "-"),
        observation_scope: repository.coverageScope ?? "eligible",
        open_issues: counts?.issues ?? null,
        open_pull_requests: counts?.pullRequests ?? null,
        counts_observed_at: counts ? (counts.observedAt ?? new Date(now).toISOString()) : null,
        ...(counts?.qualification ? { counts_qualification: counts.qualification } : {}),
        visibility: repository.visibility.toLowerCase() === "public" ? "public" : "unknown",
      };
    }),
  };
}

export async function publishReviewCoverageInventory(options: {
  baseUrl: string;
  webhookSecret: string;
  snapshot: ReviewCoverageInventorySnapshot;
  attempts?: number;
  fetchImpl?: typeof globalThis.fetch;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<void> {
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  if (!baseUrl.startsWith("https://")) {
    throw new Error("Review coverage inventory URL must use HTTPS");
  }
  const body = JSON.stringify(options.snapshot);
  const signature = `sha256=${createHmac("sha256", options.webhookSecret).update(body).digest("hex")}`;
  const attempts = Math.max(1, Math.min(5, Math.floor(options.attempts ?? 3)));
  const request = options.fetchImpl ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let lastFailure = "review coverage inventory publication failed";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await request(`${baseUrl}/internal/review-coverage/inventory`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-clawsweeper-exact-review-signature": signature,
        },
        body,
        signal: AbortSignal.timeout(20_000),
      });
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (response.ok && payload.ok === true) return;
      lastFailure = String(payload.error || `http_${response.status}`);
      if (response.status >= 400 && response.status < 500 && response.status !== 429) break;
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) await sleep(attempt * 5_000);
  }
  throw new Error(`Review coverage inventory publication failed: ${lastFailure}`);
}

export function renderFleetReviewCoverage(coverage: FleetReviewCoverage): string {
  return `${coverage.windowDays === 7 ? "## Weekly review coverage" : "## Review coverage — trailing " + coverage.windowDays + " days"}

Generated ${coverage.generatedAt}. Canonical review records are joined to the complete live-open GitHub census by identity. Coverage is unknown when that census is incomplete or stale.

| Metric | Value |
| --- | ---: |
| Eligible repositories | ${coverage.repositoryCount} |
| Repositories with open items | ${coverage.openCountsKnown ? coverage.repositoriesWithOpenItems : "UNKNOWN"} |
| Open issues | ${coverage.openCountsKnown ? coverage.openIssues : "UNKNOWN"} |
| Open pull requests | ${coverage.openCountsKnown ? coverage.openPullRequests : "UNKNOWN"} |
| Open items total | ${coverage.openCountsKnown ? coverage.openTotal : "UNKNOWN"} |
| Items scanned in trailing ${coverage.windowDays} days | ${coverage.coverageStatus === "complete" ? coverage.scannedOpenRecords : "UNKNOWN"} |
| Remaining outside trailing window | ${coverage.coverageStatus === "complete" ? coverage.remainingOpenItems : "UNKNOWN"} |
| Trailing coverage | ${coverage.coveragePercent === null ? "UNKNOWN" : `${coverage.coveragePercent.toFixed(1)}%`} |
| Required items/hour with 30% headroom | ${coverage.openCountsKnown ? coverage.requiredItemsPerHourWithHeadroom.toFixed(1) : "UNKNOWN"} |

`;
}

function nonNegativeNumber(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${label} must be non-negative`);
  return parsed;
}

function positiveNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--${label} must be positive`);
  return parsed;
}

function normalizeCursor(cursor: number, length: number): number {
  return ((cursor % length) + length) % length;
}

function csvArg(value: unknown): string[] | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function stringArg(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((entry, index) => stringValue(entry, `${label}[${index}]`));
}

function stringValue(value: unknown, label: string): string {
  if (typeof value === "string" && value.trim()) return value;
  throw new Error(`${label} must be a non-empty string`);
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const argv = process.argv.slice(2);
  runTargetFanout(argv).catch((error: unknown) => {
    const args = parseArgs(argv);
    const coveragePublication =
      args._[0] === "coverage" && Boolean(stringArg(args["publish-url"], ""));
    console.error(
      coveragePublication
        ? "[target-fanout] coverage_command_failed"
        : error instanceof Error
          ? error.message
          : String(error),
    );
    process.exitCode = 1;
  });
}
