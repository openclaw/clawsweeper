import { rethrowGitHubLimitError } from "./clawsweeper-github-runtime.js";
import { asRecord } from "./value-coerce.js";

// GitHub returns at most 100 check runs or statuses per page. openclaw/openclaw
// PR heads routinely carry 100-250 check runs, so a single page is partial data.
export const COMMIT_CHECKS_PAGE_SIZE = 100;
// Bounded read: a head with more check runs than this reports itself incomplete.
export const COMMIT_CHECKS_MAX_PAGES = 10;

export type CommitChecks = {
  checkRuns: Record<string, unknown>[];
  statuses: Record<string, unknown>[];
  combinedState: string | null;
  complete: boolean;
};

type Page = { items: Record<string, unknown>[]; total: number | null; state?: unknown };

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function checkRunsPage(value: unknown): Page {
  const response = asRecord(value);
  const items = Array.isArray(response.check_runs) ? response.check_runs.map(asRecord) : [];
  return { items, total: count(response.total_count) };
}

function statusesPage(value: unknown): Page {
  const response = asRecord(value);
  const items = Array.isArray(response.statuses) ? response.statuses.map(asRecord) : [];
  return { items, total: count(response.total_count), state: response.state };
}

/**
 * Reads every check run and commit status for one commit. `readPages` takes
 * request paths and returns their JSON in order, so callers may run a batch
 * concurrently. The first page of each list gives its total; only the
 * remaining pages are requested after that.
 */
export function readCommitChecks({
  repository,
  sha,
  readPages,
}: {
  repository: string;
  sha: string;
  readPages: (paths: string[]) => unknown[];
}): CommitChecks {
  const root = `repos/${repository}/commits/${sha}`;
  const checksPath = (page: number) =>
    `${root}/check-runs?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`;
  const statusPath = (page: number) =>
    `${root}/status?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`;
  const [firstChecks, firstStatuses] = readPages([checksPath(1), statusPath(1)]);
  const checks = checkRunsPage(firstChecks);
  const statuses = statusesPage(firstStatuses);
  const remaining = (total: number | null) =>
    total === null
      ? 0
      : Math.min(COMMIT_CHECKS_MAX_PAGES, Math.ceil(total / COMMIT_CHECKS_PAGE_SIZE)) - 1;
  const checkPages = Array.from({ length: Math.max(0, remaining(checks.total)) }, (_, i) => i + 2);
  const statusPages = Array.from(
    { length: Math.max(0, remaining(statuses.total)) },
    (_, i) => i + 2,
  );
  const rest = readPages([...checkPages.map(checksPath), ...statusPages.map(statusPath)]);
  const checkRuns = [
    ...checks.items,
    ...rest.slice(0, checkPages.length).flatMap((value) => checkRunsPage(value).items),
  ];
  const statusEntries = [
    ...statuses.items,
    ...rest.slice(checkPages.length).flatMap((value) => statusesPage(value).items),
  ];
  return {
    checkRuns,
    statuses: statusEntries,
    combinedState: typeof statuses.state === "string" ? statuses.state : null,
    complete:
      checks.total !== null &&
      statuses.total !== null &&
      checkRuns.length === checks.total &&
      statusEntries.length === statuses.total,
  };
}

export interface RequiredCheckAttempt {
  id: string;
  key: string;
  name: string;
  failed: boolean | null;
  pending?: true;
  newerAttemptObserved?: true;
  conclusion?: string;
  version: string;
}

export interface RequiredCheckState {
  mergeSha?: string | null;
  baseSha?: string;
  baseRef?: string;
  complete: boolean;
  attempts: RequiredCheckAttempt[];
}

// A complete, explicitly empty list differs from a missing list.
export function requiredCheckSummary(value: unknown, headSha: string) {
  const checks = asRecord(value);
  const state = headSha && checks.headSha === headSha ? asRecord(checks.requiredChecks) : {};
  const attempts = Array.isArray(state.attempts) ? state.attempts.map(asRecord) : [];
  const blockers = attempts
    .filter((row) => row.failed !== false)
    .map(({ name, failed, conclusion, newerAttemptObserved }) => ({
      name,
      failed: newerAttemptObserved ? null : failed,
      ...(conclusion === "cancelled" && !newerAttemptObserved ? { conclusion } : {}),
    }));
  if (
    (state.complete !== true || !Array.isArray(state.attempts)) &&
    !attempts.some((row) => row.failed === null)
  )
    blockers.push({ name: "the required check list", failed: null, conclusion: "incomplete" });
  // Use the existing unresolved receipt so earlier readers also wait for pending CI.
  for (const row of attempts) {
    if (row.failed === false && row.pending === true)
      blockers.push({ name: row.name, failed: null, conclusion: "pending" });
  }
  return { blockers, baseRef: state.baseRef, baseSha: state.baseSha, mergeSha: state.mergeSha };
}

type RequiredBranch = {
  branch: string;
  pullNumber: number;
  read: (path: string) => unknown;
  readGraphql: (query: string) => unknown;
};

// Required results accepted by branch protection (checked 2026-12-11):
// https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches
function requiredRunFailure(run: Record<string, unknown>): boolean | null {
  if (run.status !== "completed")
    return ["queued", "in_progress", "pending", "requested", "waiting"].includes(String(run.status))
      ? false
      : null;
  if (typeof run.conclusion !== "string" || !run.conclusion) return null;
  return !["success", "skipped", "neutral"].includes(run.conclusion);
}

export function readRequiredChecks(
  repository: string,
  headSha: string,
  { branch, pullNumber, read, readGraphql }: RequiredBranch,
): RequiredCheckState {
  let sha = headSha;
  let baseSha = "";
  const [owner, name] = repository.split("/");
  const root = `repos/${repository}`;
  const attempts: RequiredCheckAttempt[] = [];
  let complete = false;
  function unavailable(key: string, name: string, version = "unresolved") {
    complete = false;
    attempts.push({ key, name, id: key, failed: null, version });
  }
  const native: Record<string, unknown>[] = [];
  const contexts: Record<string, unknown>[] = [];
  let partialRollup = false;
  let unverifiedMerge = true;
  let cursor: string | null = null;
  // GitHub owns status-check requiredness, including the configured source App.
  // https://docs.github.com/en/graphql/reference/checks#checkrun (checked 2026-12-11).
  for (let page = 0; page < COMMIT_CHECKS_MAX_PAGES; page += 1) {
    try {
      const response = asRecord(
        readGraphql(`query {
        repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
          ${
            cursor === null
              ? `pullRequest(number: ${pullNumber}) {
                headRefOid baseRefOid baseRefName
                potentialMergeCommit { parents(first: 2) { totalCount nodes { oid } } ...Results }
              }
              ref(qualifiedName: ${JSON.stringify("refs/heads/" + branch)}) { branchProtectionRule {
            requiresStatusChecks requiredStatusChecks { context app { databaseId } } } }`
              : ""
          }
          object(oid: ${JSON.stringify(sha)}) { ...Results }
        }
      }
      fragment Results on Commit { oid statusCheckRollup {
            contexts(first: 100, after: ${JSON.stringify(cursor)}) {
              pageInfo { hasNextPage endCursor }
              nodes {
                ... on CheckRun { id name status conclusion completedAt detailsUrl
                  isRequired(pullRequestNumber: ${pullNumber})
                  checkSuite { id app { databaseId } commit { oid }
                    workflowRun { id url runAttempt workflow { id } } } }
                ... on StatusContext { id context state createdAt creator { __typename url }
                  isRequired(pullRequestNumber: ${pullNumber}) }
              }
            }
          }
      }`),
      );
      const source = asRecord(asRecord(response.data).repository);
      let commit = asRecord(source.object);
      if (cursor === null) {
        // GitHub checks a test merge with results in preference to the head.
        // https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks (checked 2026-12-11)
        const pull = asRecord(source.pullRequest);
        const baseRef = pull.baseRefName;
        if (pull.headRefOid !== headSha || typeof baseRef !== "string" || !baseRef.trim())
          return { complete: false, attempts: [] };
        baseSha = typeof pull.baseRefOid === "string" ? pull.baseRefOid : "";
        if (baseRef !== branch) return { complete: false, attempts: [], baseRef, baseSha };
        const merge = asRecord(pull.potentialMergeCommit);
        const parents = asRecord(merge.parents);
        const results = asRecord(asRecord(merge.statusCheckRollup).contexts);
        unverifiedMerge =
          pull.potentialMergeCommit !== null &&
          merge.statusCheckRollup !== null &&
          !Array.isArray(results.nodes);
        // A field error can null the entire merge rollup. Only an observed
        // absence of merge results permits falling back to the head.
        if (!Array.isArray(results.nodes) && Array.isArray(response.errors)) {
          unverifiedMerge ||= response.errors.some((error) => {
            const path = asRecord(error).path;
            return Array.isArray(path)
              ? path.includes("potentialMergeCommit")
              : pull.potentialMergeCommit !== undefined;
          });
        }
        if (Array.isArray(results.nodes) && results.nodes.length) {
          if (
            typeof pull.baseRefOid !== "string" ||
            parents.totalCount !== 2 ||
            !Array.isArray(parents.nodes) ||
            asRecord(parents.nodes[0]).oid !== pull.baseRefOid ||
            asRecord(parents.nodes[1]).oid !== headSha ||
            typeof merge.oid !== "string" ||
            !/^[a-f0-9]{40}$/.test(merge.oid)
          ) {
            unverifiedMerge = true;
            native.push(...results.nodes.map(asRecord));
          } else {
            sha = merge.oid;
            commit = merge;
          }
        }
        const rule = asRecord(source.ref).branchProtectionRule;
        const classic = asRecord(rule);
        partialRollup ||= rule !== null && typeof classic.requiresStatusChecks !== "boolean";
        if (classic.requiresStatusChecks === true) {
          if (!Array.isArray(classic.requiredStatusChecks)) partialRollup = true;
          else
            for (const check of classic.requiredStatusChecks.map(asRecord)) {
              contexts.push({
                context: check.context,
                integration_id: asRecord(check.app).databaseId,
              });
            }
        }
      }
      if (typeof commit.oid !== "string" || !commit.oid) break;
      if (commit.oid !== sha) {
        unverifiedMerge = true;
        break;
      }
      if (commit.statusCheckRollup === null) {
        // An explicit empty first rollup is not a failed read. Configured
        // requirements without a result still become unresolved below.
        complete = cursor === null && !partialRollup && !response.errors;
        break;
      }
      const pageData = asRecord(asRecord(commit.statusCheckRollup).contexts);
      if (!Array.isArray(pageData.nodes)) break;
      if (pageData.nodes.some((node) => typeof asRecord(node).isRequired !== "boolean"))
        partialRollup = true;
      native.push(...pageData.nodes.map(asRecord));
      // Only the first query reads both revisions. Later object pages belong to the winner.
      const unusedHeadErrors =
        cursor === null &&
        sha !== headSha &&
        Array.isArray(response.errors) &&
        response.errors.length > 0 &&
        response.errors.every((error) => {
          const path = asRecord(error).path;
          return (
            Array.isArray(path) &&
            path[0] === "repository" &&
            path[1] === "object" &&
            path[2] === "statusCheckRollup"
          );
        });
      partialRollup ||= Boolean(response.errors) && !unusedHeadErrors;
      const pageInfo = asRecord(pageData.pageInfo);
      if (pageInfo.hasNextPage === false) {
        complete = !partialRollup;
        break;
      }
      if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === cursor) break;
      cursor = pageInfo.endCursor;
    } catch (error) {
      rethrowGitHubLimitError(error);
      break;
    }
  }
  const rules: Record<string, unknown>[] = [];
  let rulesComplete = false;
  for (let page = 1; page <= COMMIT_CHECKS_MAX_PAGES; page++) {
    const rows = read(
      `${root}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`,
    );
    if (!Array.isArray(rows)) break;
    for (const rule of rows.map(asRecord)) {
      if (rule.type !== "workflows" && rule.type !== "required_status_checks") continue;
      const entries = asRecord(rule.parameters)[rule.type];
      if (Array.isArray(entries))
        (rule.type === "workflows" ? rules : contexts).push(...entries.map(asRecord));
      else complete = false;
    }
    if (rows.length < 100) {
      rulesComplete = true;
      break;
    }
  }
  complete &&= rulesComplete && Boolean(baseSha);
  // An unresolved check must not change how we select another check's rerun.
  const inventoryComplete = complete;
  const issuerIds = new Map<string, number | null>();
  // Unknown issuer evidence must survive a successful same-name job.
  const unknownSources = new Set<string>();
  function matchesApp(node: Record<string, unknown>, expected: number): boolean {
    if (!(expected > 0)) return true;
    if (typeof node.name === "string") {
      const app = count(asRecord(asRecord(node.checkSuite).app).databaseId);
      if (!app) unknownSources.add(JSON.stringify(["required-context", node.name, expected]));
      return app === expected;
    }
    const actor = asRecord(node.creator);
    if (actor.__typename === "Bot" && typeof actor.url === "string") {
      const slug = /^https:\/\/github\.com\/apps\/([a-zA-Z0-9-]+)$/.exec(actor.url)?.[1];
      if (slug && !issuerIds.has(actor.url)) {
        const app = asRecord(read(`apps/${slug}`));
        issuerIds.set(actor.url, app.html_url === actor.url ? count(app.id) : null);
      }
      const issuer = issuerIds.get(actor.url);
      if (issuer) return issuer === expected;
    } else if (actor.__typename && actor.__typename !== "Bot") return false;
    unknownSources.add(JSON.stringify(["required-context", node.context, expected]));
    return false;
  }
  const required = native.filter((node) => {
    if (node.isRequired !== true) return false;
    const name = node.context ?? node.name;
    const sources = contexts.filter((entry) => entry.context === name);
    const pins = sources.map((entry) => Number(entry.integration_id ?? 0));
    return (
      pins.some((id) => id > 0 && matchesApp(node, id)) ||
      !pins.length ||
      pins.some((id) => !(id > 0))
    );
  });
  if (unverifiedMerge) {
    // The head inventory remains useful, but neither revision can prove the requirement.
    for (const node of [...required, ...rules, ...contexts]) {
      const name = node.name ?? node.context ?? node.path;
      if (typeof name === "string" && !attempts.some((a) => a.name === name))
        unavailable(JSON.stringify(["unverified-merge", name]), name, "unverified-merge");
    }
    return { complete: false, attempts, baseRef: branch, baseSha, mergeSha: null };
  }
  for (const entry of contexts) {
    if (typeof entry.context !== "string") {
      complete = false;
      continue;
    }
    const name = entry.context,
      app = Number(entry.integration_id ?? 0);
    const key = JSON.stringify(["required-context", name, app]);
    const known = required.some(
      (node) => (node.name === name || node.context === name) && matchesApp(node, app),
    );
    if ((!known || unknownSources.has(key)) && !attempts.some((a) => a.key === key))
      unavailable(key, name);
  }
  // Keep path-only rules unresolved. A job with a similar name cannot prove them.
  for (const { path } of rules) {
    if (typeof path === "string") unavailable(JSON.stringify(["workflow", path]), path);
    else complete = false;
  }
  // WorkflowRun.runAttempt is shared, not the attempt that created a job.
  // Verify per-job provenance only for conflicting Actions results.
  // https://docs.github.com/en/rest/actions/workflow-jobs (checked 2026-12-14)
  const jobs = new Map<string, Record<string, unknown>>();
  function jobAttempt(node: Record<string, unknown>): number | null {
    const workflow = asRecord(asRecord(node.checkSuite).workflowRun);
    const prefix = `https://github.com/${repository}/actions/runs/`;
    if (typeof workflow.url !== "string" || !workflow.url.startsWith(prefix)) return null;
    const run = workflow.url.slice(prefix.length);
    const jobPrefix = `${workflow.url}/job/`;
    if (
      !/^[1-9]\d*$/.test(run) ||
      typeof node.detailsUrl !== "string" ||
      !node.detailsUrl.startsWith(jobPrefix)
    )
      return null;
    const job = node.detailsUrl.slice(jobPrefix.length);
    if (!/^[1-9]\d*$/.test(job)) return null;
    const path = `${root}/actions/jobs/${job}`;
    if (!jobs.has(path)) jobs.set(path, asRecord(read(path)));
    const value = jobs.get(path)!;
    const attempt = count(value.run_attempt);
    return attempt &&
      value.node_id === node.id &&
      value.name === node.name &&
      value.head_sha === sha &&
      value.html_url === node.detailsUrl &&
      value.run_url === `https://api.github.com/${root}/actions/runs/${run}` &&
      value.status === String(node.status).toLowerCase() &&
      value.conclusion ===
        (typeof node.conclusion === "string" ? node.conclusion.toLowerCase() : null)
      ? attempt
      : null;
  }
  // A status and a job can share a name. Page order and ID size never settle conflicts.
  const results = new Map<string, RequiredCheckAttempt>();
  const sources = new Map<string, { node: Record<string, unknown>; version: string }>();
  const attemptVersions = new Map<string, Map<number, string>>();
  for (const node of required) {
    const status = typeof node.context === "string";
    const name = node.context ?? node.name;
    if (typeof name !== "string") {
      complete = false;
      continue;
    }
    const suite = asRecord(node.checkSuite);
    const app = asRecord(suite.app).databaseId;
    const workflow = asRecord(suite.workflowRun);
    const key = JSON.stringify(
      status ? ["status", name] : ["check-run", name, app, asRecord(workflow.workflow).id ?? null],
    );
    const id = typeof node.id === "string" ? node.id : null;
    const state = typeof node.state === "string" ? node.state : "";
    const conclusion = typeof node.conclusion === "string" ? node.conclusion.toLowerCase() : "";
    const failed = status
      ? ["ERROR", "FAILURE"].includes(state)
        ? true
        : ["PENDING", "SUCCESS"].includes(state)
          ? false
          : null
      : requiredRunFailure({ status: String(node.status).toLowerCase(), conclusion });
    const pending = failed === false && (status ? state === "PENDING" : !conclusion);
    const finishedAt = status ? node.createdAt : node.completedAt;
    const version = JSON.stringify([
      id,
      finishedAt,
      state,
      node.status,
      conclusion,
      workflow.id,
      workflow.runAttempt,
    ]);
    const previous = results.get(key);
    if (
      !id ||
      failed === null ||
      (!status &&
        (asRecord(suite.commit).oid !== sha ||
          typeof suite.id !== "string" ||
          !suite.id ||
          !count(app)))
    ) {
      results.set(key, { key, name, id: key, failed: null, version: "unresolved" });
      sources.delete(key);
      complete = false;
      continue;
    }
    let attempt: number | null = null;
    if (previous && sources.get(key)?.version !== version) {
      const prior = sources.get(key);
      const priorSuite = asRecord(prior?.node.checkSuite);
      const priorWorkflow = asRecord(priorSuite.workflowRun);
      const sameRun =
        !status &&
        typeof workflow.id === "string" &&
        Boolean(workflow.id) &&
        typeof asRecord(workflow.workflow).id === "string" &&
        Boolean(asRecord(workflow.workflow).id) &&
        priorWorkflow.id === workflow.id &&
        priorWorkflow.url === workflow.url &&
        priorSuite.id === suite.id;
      const priorAttempt = sameRun && prior ? jobAttempt(prior.node) : null;
      attempt = sameRun ? jobAttempt(node) : null;
      const seenAttempts = attemptVersions.get(key) ?? new Map<number, string>();
      if (
        !priorAttempt ||
        !attempt ||
        priorAttempt === attempt ||
        (seenAttempts.has(priorAttempt) && seenAttempts.get(priorAttempt) !== prior!.version) ||
        (seenAttempts.has(attempt) && seenAttempts.get(attempt) !== version)
      ) {
        results.set(key, { key, name, id: key, failed: null, version: "unresolved" });
        sources.delete(key);
        complete = false;
        continue;
      }
      // Discarding an older result must not discard evidence of a tied sibling job.
      seenAttempts.set(priorAttempt, prior!.version);
      seenAttempts.set(attempt, version);
      attemptVersions.set(key, seenAttempts);
      // An incomplete inventory cannot rule out a competing job on an unread page.
      // Keep the observed failure until the full rollup can qualify its replacement.
      if (
        !inventoryComplete && previous.failed !== failed ? previous.failed : priorAttempt > attempt
      ) {
        previous.version = JSON.stringify([prior!.version, priorAttempt]);
        continue;
      }
    } else if (previous) {
      continue;
    }
    sources.set(key, { node, version });
    results.set(key, {
      key,
      name,
      id: status ? `status:${String(id)}` : `check-run:${String(id)}`,
      failed,
      version: attempt ? JSON.stringify([version, attempt]) : version,
      ...(pending ? { pending: true } : {}),
      ...(conclusion ? { conclusion } : {}),
    });
  }
  // An older failure retained for display cannot prove the current job failed.
  if (!inventoryComplete) {
    for (const [key, versions] of attemptVersions) {
      const row = results.get(key);
      if (row?.failed && versions.get(Math.max(...versions.keys())) !== sources.get(key)?.version)
        row.newerAttemptObserved = true;
    }
  }
  attempts.push(...results.values());
  return {
    complete,
    attempts,
    baseRef: branch,
    baseSha,
    ...(sha !== headSha ? { mergeSha: sha } : {}),
  };
}
