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
  url: string | null;
  failed: boolean | null;
  conclusion?: string;
  description?: string;
  issuerAppId?: number;
  failedJobIds?: number[];
  version: string;
}

export function actionsRunId(repo: string, url: unknown): string | undefined {
  const prefix = `https://github.com/${repo}/actions/runs/`;
  return typeof url === "string" && url.startsWith(prefix)
    ? url.slice(prefix.length).match(/^\d+(?=[/?#]|$)/)?.[0]
    : undefined;
}

export interface RequiredCheckState {
  mergeSha?: string;
  resolvedContexts?: string[];
  complete: boolean;
  attempts: RequiredCheckAttempt[];
}

export function requiredChecksForHead(value: unknown, headSha: string): RequiredCheckState {
  const checks = asRecord(value);
  const state = headSha && checks.headSha === headSha ? asRecord(checks.requiredChecks) : {};
  return {
    ...(typeof state.mergeSha === "string" ? { mergeSha: state.mergeSha } : {}),
    attempts: Array.isArray(state.attempts) ? state.attempts : [],
    complete: state.complete === true,
    resolvedContexts: Array.isArray(state.resolvedContexts) ? state.resolvedContexts : [],
  };
}

type RequiredBranch = {
  branch: string;
  pullNumber: number;
  read: (path: string) => unknown;
  readGraphql: (query: string) => unknown;
};

// Empty or partial pull_requests lists cannot establish an association.
function pullMatch(
  run: Record<string, unknown>,
  number: number,
  base: string,
  head: string,
): boolean | null {
  if (!Array.isArray(run.pull_requests) || !run.pull_requests.length) return null;
  let uncertain = false;
  for (const pull of run.pull_requests.map(asRecord)) {
    const ref = asRecord(pull.base).ref;
    const sha = asRecord(pull.head).sha;
    if (pull.number === number && ref === base && sha === head) return true;
    if (Number.isSafeInteger(pull.number) && pull.number !== number) continue;
    if (typeof ref === "string" && ref !== base) continue;
    if (typeof sha === "string" && sha !== head) continue;
    uncertain = true;
  }
  return uncertain ? null : false;
}

// Required results accepted by branch protection (checked 2026-12-11):
// https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches
export function requiredRunFailure(run: Record<string, unknown>): boolean | null {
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
  const [owner, name] = repository.split("/");
  const root = `repos/${repository}`;
  const attempts: RequiredCheckAttempt[] = [];
  let complete = false;
  function unavailable(key: string, name: string, version = "unresolved") {
    complete = false;
    attempts.push({ key, name, id: key, url: null, failed: null, version });
  }
  const native: Record<string, unknown>[] = [];
  const contexts: Record<string, unknown>[] = [];
  let partialRollup = false;
  let unverifiedMerge = false;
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
                ... on CheckRun { databaseId name
                  isRequired(pullRequestNumber: ${pullNumber})
                  checkSuite { databaseId app { databaseId slug } commit { oid } } }
                ... on StatusContext { id context state description targetUrl createdAt creator { __typename url }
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
        if (pull.headRefOid !== headSha || pull.baseRefName !== branch)
          return { complete: false, attempts: [] };
        const merge = asRecord(pull.potentialMergeCommit);
        const parents = asRecord(merge.parents);
        const results = asRecord(asRecord(merge.statusCheckRollup).contexts);
        // A field error can null the entire merge rollup. Only an observed
        // absence of merge results permits falling back to the head.
        if (!Array.isArray(results.nodes) && Array.isArray(response.errors)) {
          unverifiedMerge = response.errors.some((error) => {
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
        const classic = asRecord(asRecord(source.ref).branchProtectionRule);
        if (classic.requiresStatusChecks === true && Array.isArray(classic.requiredStatusChecks))
          for (const check of classic.requiredStatusChecks.map(asRecord)) {
            contexts.push({
              context: check.context,
              integration_id: asRecord(check.app).databaseId,
            });
          }
      }
      if (commit.oid !== sha) break;
      if (commit.statusCheckRollup === null && !cursor && !response.errors && !partialRollup) {
        complete = true;
        break;
      }
      const pageData = asRecord(asRecord(commit.statusCheckRollup).contexts);
      if (!Array.isArray(pageData.nodes)) break;
      native.push(...pageData.nodes.map(asRecord));
      partialRollup ||= Boolean(response.errors);
      const pageInfo = asRecord(pageData.pageInfo);
      if (pageInfo.hasNextPage === false) {
        complete = !partialRollup;
        break;
      }
      if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === cursor) break;
      cursor = pageInfo.endCursor;
    } catch {
      break;
    }
  }
  // Branch rules are a flat list; workflow pages carry an authoritative total.
  function readList(path: string, field?: string) {
    const all: Record<string, unknown>[] = [];
    for (let page = 1; page <= COMMIT_CHECKS_MAX_PAGES; page++) {
      const response = read(`${root}/${path}per_page=100&page=${page}`);
      const list = field ? asRecord(response)[field] : response;
      if (!Array.isArray(list)) break;
      all.push(...list.map(asRecord));
      if (field ? all.length === asRecord(response).total_count : list.length < 100)
        return { rows: all, complete: true };
    }
    complete = false;
    return { rows: all, complete: false };
  }
  const rules: Record<string, unknown>[] = [];
  for (const rule of readList(`rules/branches/${encodeURIComponent(branch)}?`).rows) {
    if (rule.type !== "workflows" && rule.type !== "required_status_checks") continue;
    const entries = asRecord(rule.parameters)[rule.type];
    if (Array.isArray(entries))
      (rule.type === "workflows" ? rules : contexts).push(...entries.map(asRecord));
    else complete = false;
  }
  const issuerIds = new Map<string, number | null>();
  function matchesApp(node: Record<string, unknown>, expected: number): boolean {
    if (!(expected > 0)) return true;
    if (typeof node.name === "string")
      return asRecord(asRecord(node.checkSuite).app).databaseId === expected;
    const actor = asRecord(node.creator);
    if (actor.__typename !== "Bot" || typeof actor.url !== "string") return false;
    const slug = /^https:\/\/github\.com\/apps\/([a-zA-Z0-9-]+)$/.exec(actor.url)?.[1];
    if (!slug) return false;
    if (!issuerIds.has(actor.url)) {
      const app = asRecord(read(`apps/${slug}`));
      issuerIds.set(
        actor.url,
        app.html_url === actor.url && typeof app.id === "number" ? app.id : null,
      );
    }
    return issuerIds.get(actor.url) === expected;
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
    return { complete: false, attempts };
  }
  const requiredRuns = required.filter((node) => typeof node.name === "string");
  const needsRuns =
    rules.length ||
    requiredRuns.some((run) => asRecord(asRecord(run.checkSuite).app).slug === "github-actions");
  // Actions indexes PR runs by the branch head even when the rollup is on a test merge.
  const workflows = needsRuns
    ? readList(`actions/runs?head_sha=${headSha}&`, "workflow_runs")
    : { rows: [], complete: true };
  function observeRun(
    kind: string,
    key: string,
    name: string,
    run: Record<string, unknown>,
    partialInventory = false,
  ) {
    const failed = requiredRunFailure(run);
    if (!Number.isSafeInteger(run.id) || failed === null || (partialInventory && failed)) {
      unavailable(key, name);
      return;
    }
    const url = run.html_url ?? run.details_url;
    attempts.push({
      key,
      name,
      id: `${kind}:${String(run.id)}`,
      url: typeof url === "string" ? url : null,
      failed,
      ...(failed && typeof run.conclusion === "string" ? { conclusion: run.conclusion } : {}),
      version: JSON.stringify([
        run.id,
        run.run_attempt,
        run.started_at,
        run.completed_at,
        run.status,
        run.conclusion,
      ]),
    });
  }
  for (const node of required) {
    if (typeof node.context !== "string") continue;
    const key = JSON.stringify(["status", node.context]);
    if (typeof node.id !== "string" || typeof node.state !== "string") {
      unavailable(key, node.context);
      continue;
    }
    const creator = asRecord(node.creator);
    const issuerAppId =
      creator.__typename === "Bot" && typeof creator.url === "string"
        ? issuerIds.get(creator.url)
        : undefined;
    attempts.push({
      key,
      name: node.context,
      ...(issuerAppId ? { issuerAppId } : {}),
      ...(typeof node.description === "string" ? { description: node.description } : {}),
      id: `status:${node.id}`,
      url: typeof node.targetUrl === "string" ? node.targetUrl : null,
      failed: ["FAILURE", "ERROR"].includes(node.state),
      version: JSON.stringify([node.id, node.createdAt, node.state, node.description]),
    });
  }
  // A fork may omit pull_requests. Share one suite lookup across all jobs
  // and workflow rules for the run.
  function readSource(run: Record<string, unknown>, matched: boolean | null) {
    if (typeof run.node_id !== "string") return null;
    const response = asRecord(
      readGraphql(`query { node(id: ${JSON.stringify(run.node_id)}) {
        ... on WorkflowRun { databaseId file { path repositoryName repositoryFileUrl }
          checkSuite { databaseId commit { oid }
            ${
              matched
                ? ""
                : `matchingPullRequests(first: 1, baseRefName: ${JSON.stringify(branch)}) {
              totalCount nodes { number headRefOid baseRefName repository { nameWithOwner } }
            }`
            }
          }
        }
      } }`),
    );
    const node = asRecord(asRecord(response.data).node);
    const file = asRecord(node.file);
    if (node.databaseId !== run.id) return null;
    const suite = asRecord(node.checkSuite);
    const revision = asRecord(suite.commit).oid;
    if (
      !Number.isSafeInteger(run.check_suite_id) ||
      suite.databaseId !== run.check_suite_id ||
      typeof revision !== "string" ||
      !/^[a-f0-9]{40}$/.test(revision)
    )
      return null;
    if (revision !== sha) return { file, matched: false };
    if (!matched) {
      const pulls = asRecord(suite.matchingPullRequests);
      const pr = asRecord(Array.isArray(pulls.nodes) ? pulls.nodes[0] : null);
      if (
        pulls.totalCount === 1 &&
        pr.number === pullNumber &&
        pr.headRefOid === headSha &&
        pr.baseRefName === branch &&
        asRecord(pr.repository).nameWithOwner === repository
      )
        matched = true;
    }
    return { file, matched };
  }
  const workflowSources = new Map<Record<string, unknown>, ReturnType<typeof readSource>>();
  function workflowSource(run: Record<string, unknown>, matched: boolean | null) {
    if (!workflowSources.has(run)) {
      try {
        workflowSources.set(run, readSource(run, matched));
      } catch {
        workflowSources.set(run, null);
      }
    }
    return workflowSources.get(run);
  }
  // Rulesets support a narrower event set than named checks.
  // https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/troubleshooting-rules (checked 2026-12-12)
  function workflowPullMatch(run: Record<string, unknown>) {
    if (!["pull_request", "pull_request_target", "merge_group"].includes(String(run.event)))
      return false;
    return pullMatch(run, pullNumber, branch, headSha);
  }
  function linkedJobMatch(run: Record<string, unknown>) {
    if (run.event === "pull_request_review") return pullMatch(run, pullNumber, branch, headSha);
    return workflowPullMatch(run);
  }
  function namedJobMatch(run: Record<string, unknown>) {
    // GitHub evaluates these events on the commit, without a PR link.
    // https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks (checked 2026-12-12)
    if (["push", "deployment", "deployment_status"].includes(String(run.event))) return true;
    return linkedJobMatch(run);
  }
  const bySuite = new Map(workflows.rows.map((run) => [run.check_suite_id, run]));
  const unknownSuites = new Set<string>();
  const jobs = requiredRuns.flatMap((node) => {
    const name = String(node.name);
    const suite = asRecord(node.checkSuite);
    const app = asRecord(suite.app);
    const workflow = app.slug === "github-actions" ? bySuite.get(suite.databaseId) : undefined;
    const verifiedSuite =
      asRecord(suite.commit).oid === sha &&
      Number.isSafeInteger(suite.databaseId) &&
      Number.isSafeInteger(app.databaseId);
    const verifiedWorkflow =
      workflow?.head_sha === headSha &&
      Number.isSafeInteger(workflow.id) &&
      Number.isSafeInteger(workflow.workflow_id) &&
      Number.isSafeInteger(workflow.run_attempt) &&
      Number(workflow.run_attempt) > 0;
    if (!verifiedSuite || (app.slug === "github-actions" && !verifiedWorkflow)) {
      if (app.slug === "github-actions") unknownSuites.add(name);
      const id = count(node.databaseId);
      unavailable(id === null ? JSON.stringify(["check-run", name]) : `check-run:${id}`, name);
      return [];
    }
    const matched = workflow
      ? (namedJobMatch(workflow) ?? workflowSource(workflow, null)?.matched ?? null)
      : null;
    const key = JSON.stringify(["check-run", name, app.databaseId, workflow?.workflow_id ?? null]);
    return [
      {
        name,
        key,
        matched,
        runId: Number(workflow?.id),
        workflow,
        suiteId: suite.databaseId,
        appId: app.databaseId,
      },
    ];
  });
  const pages = new Map<string, ReturnType<typeof readList>>();
  function jobsFor(path: string, field: "jobs" | "check_runs") {
    if (!pages.has(path)) pages.set(path, readList(path, field));
    return pages.get(path)!;
  }
  jobLoop: for (const job of jobs) {
    if (
      jobs.some(
        (next) =>
          next.matched !== false &&
          next.key === job.key &&
          (job.matched === false || next.runId > job.runId),
      )
    )
      continue;
    const workflow = job.workflow;
    if (workflow && unknownSuites.has(job.name)) continue;
    if (workflow && !job.matched) {
      if (!attempts.some((attempt) => attempt.key === job.key)) unavailable(job.key, job.name);
      continue;
    }
    // The Actions run list can lead the check rollup. Inspect newer PR
    // attempts in order, retaining the prior result for omitted jobs only.
    const replacements = workflow
      ? workflows.rows
          .filter(
            (run) =>
              run.workflow_id === workflow.workflow_id &&
              run.head_sha === headSha &&
              Number(run.id) > job.runId &&
              namedJobMatch(run) !== false,
          )
          .sort((a, b) => Number(b.id) - Number(a.id))
      : [];
    if (workflow && Number(workflow.run_attempt) > 1) replacements.push(workflow);
    for (const attempt of replacements) {
      // The native suite was checked against the selected revision above.
      // An inventory-only run may point at a different test merge of the same head.
      const match =
        attempt === workflow
          ? job.matched
          : workflowSource(attempt, namedJobMatch(attempt))?.matched;
      if (match === false) continue;
      if (
        !match ||
        !Number.isSafeInteger(attempt.id) ||
        !Number.isSafeInteger(attempt.run_attempt)
      ) {
        unavailable(job.key, job.name);
        continue jobLoop;
      }
      const path = `actions/runs/${Number(attempt.id)}/attempts/${Number(attempt.run_attempt)}/jobs?`;
      const page = jobsFor(path, "jobs");
      const matching = page.rows.filter((run) => run.name === job.name);
      const [current] = matching;
      // This endpoint already selects the attempt. A conflicting row still
      // counts as a named job and must not fall back to the prior suite.
      if (
        page.complete &&
        matching.length === 1 &&
        current?.head_sha === headSha &&
        current.run_id === Number(attempt.id) &&
        (current.run_attempt === undefined || current.run_attempt === attempt.run_attempt)
      ) {
        observeRun("check-run", job.key, job.name, current, !workflows.complete);
        continue jobLoop;
      }
      // Only a selected-job rerun of the same suite can retain an omitted job.
      // https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks (checked 2026-12-12)
      if (
        attempt.check_suite_id !== job.suiteId ||
        !page.complete ||
        matching.length ||
        page.rows.some((row) => typeof row.name !== "string") ||
        attempt.status !== "completed"
      ) {
        unavailable(job.key, job.name);
        continue jobLoop;
      }
    }
    const latest = jobsFor(
      `check-suites/${String(job.suiteId)}/check-runs?filter=latest&`,
      "check_runs",
    );
    const matching = latest.rows.filter((run) => run.name === job.name);
    const [run] = matching;
    if (
      !latest.complete ||
      matching.length !== 1 ||
      run?.head_sha !== sha ||
      asRecord(run.app).id !== job.appId ||
      asRecord(run.check_suite).id !== job.suiteId
    ) {
      unavailable(job.key, job.name);
      continue;
    }
    observeRun("check-run", job.key, job.name, run, Boolean(workflow) && !workflows.complete);
  }
  const resolvedContexts = new Set<string>();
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
    if (known) resolvedContexts.add(key);
    else if (!attempts.some((attempt) => attempt.key === key)) unavailable(key, name);
  }
  // Workflow-only rules need an exact source and PR association; job names are not authority.
  const repositories = new Map<number, Record<string, unknown>>();
  for (const rule of rules) {
    if (!Number.isSafeInteger(rule.repository_id) || typeof rule.path !== "string") {
      complete = false;
      continue;
    }
    const id = Number(rule.repository_id);
    const pin = typeof rule.sha === "string" && rule.sha ? rule.sha : rule.ref;
    const key = JSON.stringify(["workflow-run", id, rule.path, pin ?? null, pullNumber, branch]);
    if (attempts.some((attempt) => attempt.key === key)) continue;
    if (!workflows.complete) {
      unavailable(key, rule.path);
      continue;
    }
    if (!repositories.has(id)) repositories.set(id, asRecord(read(`repositories/${id}`)));
    const source = repositories.get(id)!;
    const ref = typeof pin === "string" && pin ? pin : source.default_branch;
    if (
      source.id !== id ||
      typeof source.full_name !== "string" ||
      typeof ref !== "string" ||
      !ref
    ) {
      unavailable(key, rule.path);
      continue;
    }
    const sourceName = source.full_name;
    const path = `${sourceName}/${rule.path}@${ref}`;
    const refs = [ref];
    if (ref.startsWith("refs/heads/")) refs.push(ref.slice(11));
    else if (!ref.startsWith("refs/") && !rule.sha) refs.push(`refs/heads/${ref}`);
    const local = sourceName.toLowerCase() === repository.toLowerCase();
    const accepted = refs.flatMap((value) => {
      const suffix = `${String(rule.path)}@${value}`;
      const qualified = `${sourceName}/${suffix}`;
      return local ? [qualified, suffix] : [qualified];
    });
    // Neither a bare path nor a branch name identifies the revision that ran.
    let resolvedSha: unknown = rule.sha || undefined;
    const candidates: { run: Record<string, unknown>; matched: boolean | null; pinned: boolean }[] =
      [];
    const verifyFile = (candidate: (typeof candidates)[number]): boolean | null => {
      const { run } = candidate;
      const result = workflowSource(run, candidate.matched);
      if (!result) return null;
      if (result.matched === false) return false;
      const { file } = result;
      candidate.matched = result.matched;
      if (candidate.pinned) return true;
      if (typeof file.repositoryName !== "string") return null;
      if (file.repositoryName !== sourceName || file.path !== rule.path) return false;
      const origin = `https://github.com/${sourceName}/blob/`;
      const url = typeof file.repositoryFileUrl === "string" ? file.repositoryFileUrl : "";
      const revision = url.slice(origin.length, origin.length + 40);
      if (!/^[0-9a-f]{40}$/.test(revision) || url !== `${origin}${revision}/${String(rule.path)}`)
        return null;
      const owner = `repos/${sourceName}`;
      resolvedSha ??= asRecord(read(`${owner}/commits/${encodeURIComponent(ref)}`)).sha;
      if (typeof resolvedSha !== "string" || !/^[0-9a-f]{40}$/.test(resolvedSha)) return null;
      if (revision === resolvedSha) return true;
      if (rule.sha || ref.startsWith("refs/tags/")) return false;
      // A local reusable workflow runs at the caller revision. Prove the
      // workflow tree is unchanged, including any transitive local calls.
      const compare = asRecord(read(`${owner}/compare/${revision}...${resolvedSha}`));
      if (compare.status !== "ahead" || asRecord(compare.merge_base_commit).sha !== revision)
        return null;
      const tree = (commit: string) => {
        const files = read(`${owner}/contents/.github?ref=${commit}`);
        return Array.isArray(files)
          ? files.map(asRecord).find((f) => f.type === "dir" && f.path === ".github/workflows")?.sha
          : null;
      };
      const original = tree(revision);
      return typeof original === "string" && original && original === tree(resolvedSha)
        ? true
        : null;
    };
    for (const run of workflows.rows) {
      if (run.head_sha !== headSha || typeof run.path !== "string") continue;
      const matched = workflowPullMatch(run);
      if (matched === false) continue;
      const qualified = accepted.includes(run.path);
      if (!qualified && run.path !== rule.path && run.path !== `${sourceName}/${String(rule.path)}`)
        continue;
      candidates.push({ run, matched, pinned: qualified && Boolean(rule.sha) });
    }
    if (
      candidates.some(
        ({ run }) => !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt),
      )
    ) {
      unavailable(key, path);
      continue;
    }
    candidates.sort(
      ({ run: a }, { run: b }) =>
        Number(b.id) - Number(a.id) || Number(b.run_attempt) - Number(a.run_attempt),
    );
    // Only a disproved source lets an older run decide the requirement.
    const latest = candidates.find((candidate) => {
      try {
        const verified = verifyFile(candidate);
        if (verified !== null) return verified;
      } catch {
        // Unreadable source remains unresolved.
      }
      candidate.matched = null;
      return true;
    });
    if (!latest?.matched) {
      unavailable(key, path);
      continue;
    }
    observeRun("workflow-run", key, path, latest.run);
  }
  // A commit-wide latest list cannot prove which jobs failed in one run.
  for (const check of attempts) {
    if (!check.failed || check.id.startsWith("check-run:")) continue;
    const id = Number(actionsRunId(repository, check.url));
    if (!Number.isSafeInteger(id) || (check.id.startsWith("status:") && !check.description))
      continue;
    const run =
      workflows.rows.find((row) => row.id === id) ?? asRecord(read(`${root}/actions/runs/${id}`));
    if (
      run.id !== id ||
      run.head_sha !== headSha ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.status !== "completed"
    )
      continue;
    if (check.id.startsWith("status:")) {
      // A run link follows reruns. Only the first attempt is unambiguous
      // without an explicit attempt in the status target.
      const path = check.url?.split(/[?#]/)[0];
      const base = `https://github.com/${repository}/actions/runs/${id}`;
      if (
        path !== `${base}/attempts/${Number(run.run_attempt)}` &&
        !(path === base && run.run_attempt === 1)
      )
        continue;
      const match = linkedJobMatch(run);
      if (match === false || !workflowSource(run, match)?.matched) continue;
    }
    const jobs = jobsFor(`actions/runs/${id}/attempts/${Number(run.run_attempt)}/jobs?`, "jobs");
    if (
      !jobs.complete ||
      jobs.rows.some(
        (job) =>
          job.run_id !== id ||
          job.head_sha !== headSha ||
          (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt) ||
          !Number.isSafeInteger(job.id) ||
          job.status !== "completed" ||
          requiredRunFailure(job) === null,
      )
    )
      continue;
    check.failedJobIds = jobs.rows
      .filter(requiredRunFailure)
      .map((job) => Number(job.id))
      .sort((a, b) => a - b);
  }
  return {
    complete,
    attempts,
    resolvedContexts: [...resolvedContexts].sort(),
    ...(sha !== headSha ? { mergeSha: sha } : {}),
  };
}
