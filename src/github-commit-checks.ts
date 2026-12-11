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
  checkRunsComplete: boolean;
  statusesComplete: boolean;
  requiredChecks?: { complete: boolean; attempts: RequiredCheckAttempt[] };
};

export interface RequiredCheckAttempt {
  id: string;
  key: string;
  name: string;
  url: string | null;
  failed: boolean;
  version: string;
}

type RequiredBranch = {
  branch: string;
  pullNumber: number;
  read: (paths: string[]) => ({ ok: true; value: unknown } | { ok: false; error?: unknown })[];
  readGraphql: (query: string) => unknown;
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
  requiredForBranch,
}: {
  repository: string;
  sha: string;
  readPages: (paths: string[]) => unknown[];
  requiredForBranch?: RequiredBranch;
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
  const checkRunsComplete = checks.total !== null && checkRuns.length === checks.total;
  const statusesComplete = statuses.total !== null && statusEntries.length === statuses.total;
  return {
    checkRuns,
    statuses: statusEntries,
    combinedState: typeof statuses.state === "string" ? statuses.state : null,
    complete: checkRunsComplete && statusesComplete,
    checkRunsComplete,
    statusesComplete,
    ...(requiredForBranch
      ? { requiredChecks: readRequirements(repository, sha, requiredForBranch) }
      : {}),
  };
}

function readRequirements(
  repository: string,
  sha: string,
  { branch, pullNumber, read, readGraphql }: RequiredBranch,
): NonNullable<CommitChecks["requiredChecks"]> {
  const [owner, name] = repository.split("/");
  const root = `repos/${repository}`;
  const attempts: RequiredCheckAttempt[] = [];
  const native: Record<string, unknown>[] = [];
  let nativeComplete = false;
  let cursor: string | null = null;
  // GitHub owns status-check requiredness, including the configured source App.
  // https://docs.github.com/en/graphql/reference/checks#checkrun (checked 2026-12-11).
  for (let page = 0; page < COMMIT_CHECKS_MAX_PAGES; page += 1) {
    try {
      const response = asRecord(
        readGraphql(`query {
        repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
          object(oid: ${JSON.stringify(sha)}) { ... on Commit { oid statusCheckRollup {
            contexts(first: 100, after: ${JSON.stringify(cursor)}) {
              pageInfo { hasNextPage endCursor }
              nodes {
                ... on CheckRun { databaseId name status conclusion
                  isRequired(pullRequestNumber: ${pullNumber})
                  checkSuite { databaseId app { databaseId slug } commit { oid } } }
                ... on StatusContext { id context state targetUrl createdAt
                  isRequired(pullRequestNumber: ${pullNumber}) }
              }
            }
          } } }
        }
      }`),
      );
      const commit = asRecord(asRecord(asRecord(response.data).repository).object);
      const contexts = asRecord(asRecord(commit.statusCheckRollup).contexts);
      if (response.errors || commit.oid !== sha || !Array.isArray(contexts.nodes)) break;
      native.push(...contexts.nodes.map(asRecord));
      const pageInfo = asRecord(contexts.pageInfo);
      if (pageInfo.hasNextPage === false) {
        nativeComplete = true;
        break;
      }
      if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === cursor) break;
      cursor = pageInfo.endCursor;
    } catch {
      break;
    }
  }
  const readOne = (path: string) => {
    const response = read([path])[0];
    return response?.ok ? response.value : null;
  };
  const rules: Record<string, unknown>[] = [];
  let rulesComplete = false;
  for (let page = 1; page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
    const values = readOne(
      `${root}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`,
    );
    if (!Array.isArray(values)) break;
    rules.push(...values.map(asRecord));
    if (values.length < 100) {
      rulesComplete = true;
      break;
    }
  }
  const workflowRules = rules
    .filter((rule) => rule.type === "workflows")
    .flatMap((rule) => {
      const values = asRecord(rule.parameters).workflows;
      if (!Array.isArray(values)) {
        rulesComplete = false;
        return [];
      }
      return values.map(asRecord);
    });
  const requiredRuns = nativeComplete
    ? native.filter((node) => node.isRequired === true && typeof node.name === "string")
    : [];
  const needsWorkflows =
    workflowRules.length > 0 ||
    requiredRuns.some((run) => asRecord(asRecord(run.checkSuite).app).slug === "github-actions");
  const workflows: Record<string, unknown>[] = [];
  let workflowsComplete = !needsWorkflows;
  for (let page = 1; needsWorkflows && page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
    const value = asRecord(
      readOne(`${root}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`),
    );
    if (!Array.isArray(value.workflow_runs)) break;
    workflows.push(...value.workflow_runs.map(asRecord));
    if (count(value.total_count) === workflows.length) {
      workflowsComplete = true;
      break;
    }
  }
  let complete = nativeComplete && rulesComplete && workflowsComplete;
  const add = (
    kind: string,
    id: unknown,
    key: unknown[],
    name: unknown,
    url: unknown,
    failed: boolean,
    version: unknown[],
  ) => {
    if (!(typeof id === "string" || Number.isSafeInteger(id)) || typeof name !== "string") {
      complete = false;
      return;
    }
    attempts.push({
      id: `${kind}:${String(id)}`,
      key: JSON.stringify([kind, ...key]),
      name,
      url: typeof url === "string" ? url : null,
      failed,
      version: JSON.stringify(version),
    });
  };
  for (const node of nativeComplete ? native : []) {
    if (node.isRequired !== true || typeof node.context !== "string") continue;
    add(
      "status",
      node.id,
      [node.context],
      node.context,
      node.targetUrl,
      node.state === "FAILURE" || node.state === "ERROR",
      [node.id, node.createdAt, node.state],
    );
  }
  for (const node of requiredRuns) {
    const suite = asRecord(node.checkSuite),
      app = asRecord(suite.app);
    if (
      asRecord(suite.commit).oid !== sha ||
      !Number.isSafeInteger(suite.databaseId) ||
      !Number.isSafeInteger(app.databaseId)
    ) {
      complete = false;
      continue;
    }
    let workflowId: unknown = null;
    if (app.slug === "github-actions") {
      const workflow = workflows.find((value) => value.check_suite_id === suite.databaseId);
      if (
        !workflowsComplete ||
        !workflow ||
        workflow.head_sha !== sha ||
        !Number.isSafeInteger(workflow.id) ||
        !Number.isSafeInteger(workflow.workflow_id)
      ) {
        complete = false;
        continue;
      }
      workflowId = workflow.workflow_id;
      if (
        workflows.some(
          (value) =>
            value.head_sha === sha &&
            value.workflow_id === workflowId &&
            Number(value.id) > Number(workflow.id),
        )
      )
        continue;
    }
    const latest = asRecord(
      readOne(
        `${root}/check-suites/${String(suite.databaseId)}/check-runs?check_name=${encodeURIComponent(String(node.name))}&filter=latest&per_page=100`,
      ),
    );
    const run =
      Array.isArray(latest.check_runs) && latest.total_count === 1 && latest.check_runs.length === 1
        ? asRecord(latest.check_runs[0])
        : {};
    if (
      run.head_sha !== sha ||
      run.name !== node.name ||
      asRecord(run.app).id !== app.databaseId ||
      asRecord(run.check_suite).id !== suite.databaseId
    ) {
      complete = false;
      continue;
    }
    add(
      "check-run",
      run.id,
      [run.name, app.databaseId, workflowId],
      run.name,
      run.html_url ?? run.details_url,
      run.status === "completed" && ["failure", "timed_out"].includes(String(run.conclusion)),
      [run.id, run.started_at, run.completed_at, run.status, run.conclusion],
    );
  }
  // Workflow-only rules need an exact source and PR association; job names are not authority.
  const repositories = new Map<number, string | null>();
  for (const rule of workflowRules) {
    if (
      !Number.isSafeInteger(rule.repository_id) ||
      typeof rule.path !== "string" ||
      !(typeof rule.sha === "string" || typeof rule.ref === "string") ||
      !workflowsComplete
    ) {
      complete = false;
      continue;
    }
    const repositoryId = Number(rule.repository_id);
    if (!repositories.has(repositoryId)) {
      const source = asRecord(readOne(`repositories/${repositoryId}`));
      repositories.set(
        repositoryId,
        source.id === repositoryId && typeof source.full_name === "string"
          ? source.full_name
          : null,
      );
    }
    const source = repositories.get(repositoryId);
    if (!source) {
      complete = false;
      continue;
    }
    const ref = typeof rule.sha === "string" && rule.sha ? rule.sha : String(rule.ref);
    const path = `${source}/${rule.path}@${ref}`;
    const candidates = workflows
      .filter(
        (run) =>
          run.head_sha === sha &&
          run.path === path &&
          ["pull_request", "pull_request_target", "merge_group"].includes(String(run.event)),
      )
      .flatMap((run): (Record<string, unknown> & { matched: boolean })[] => {
        const pulls = Array.isArray(run.pull_requests) ? run.pull_requests.map(asRecord) : [];
        const matched = pulls.some(
          (pull) =>
            pull.number === pullNumber &&
            asRecord(pull.base).ref === branch &&
            asRecord(pull.head).sha === sha,
        );
        const foreign =
          pulls.length > 0 &&
          pulls.every(
            (pull) =>
              (Number.isSafeInteger(pull.number) && pull.number !== pullNumber) ||
              (typeof asRecord(pull.base).ref === "string" && asRecord(pull.base).ref !== branch) ||
              (typeof asRecord(pull.head).sha === "string" && asRecord(pull.head).sha !== sha),
          );
        return !matched && foreign ? [] : [{ ...run, matched }];
      });
    if (
      candidates.some(
        (run) => !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt),
      )
    ) {
      complete = false;
      continue;
    }
    candidates.sort(
      (a, b) => Number(b.id) - Number(a.id) || Number(b.run_attempt) - Number(a.run_attempt),
    );
    const run = candidates[0];
    if (!run) continue;
    add(
      "workflow-run",
      run.id,
      [repositoryId, path, pullNumber, branch],
      path,
      run.html_url,
      run.matched &&
        run.status === "completed" &&
        ["failure", "timed_out"].includes(String(run.conclusion)),
      [run.id, run.run_attempt, run.matched, run.status, run.conclusion],
    );
  }
  return { complete, attempts };
}
