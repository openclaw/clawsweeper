import { isGitHubMissingRequiredChecksError } from "./github-retry.js";
import { asRecord } from "./value-coerce.js";

// GitHub returns at most 100 check runs or statuses per page. openclaw/openclaw
// PR heads routinely carry 100-250 check runs, so a single page is partial data.
export const COMMIT_CHECKS_PAGE_SIZE = 100;
// Bounded read: a head with more check runs than this reports itself incomplete.
export const COMMIT_CHECKS_MAX_PAGES = 10;

export type CommitChecks = {
  checkRuns: Record<string, unknown>[];
  statuses: Record<string, unknown>[];
  combinedStatuses?: Record<string, unknown>[];
  combinedState: string | null;
  complete: boolean;
  checkRunsComplete: boolean;
  statusesComplete: boolean;
  requiredChecks?: { name: string; appId: number | null; ruleset?: true; appUrls?: string[] }[];
  requiredWorkflows?: {
    key: string;
    repositoryId: number;
    path: string;
    ref: string | null;
    sha: string | null;
  }[];
  requiredWorkflowRuns?: Record<string, unknown>[];
  requiredStatusesComplete?: boolean;
  rulesetChecksComplete?: boolean;
  classicChecksComplete?: boolean;
};

type MetadataResult = { ok: true; value: unknown } | { ok: false; error?: unknown };
type RequiredBranch = {
  branch: string;
  pullNumber?: number;
  read: (paths: string[]) => MetadataResult[];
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
 * Reads every check run and, by default, commit statuses for one commit. `readPages` takes
 * request paths and returns their JSON in order, so callers may run a batch
 * concurrently. The first page of each list gives its total; only the
 * remaining pages are requested after that.
 */
export function readCommitChecks({
  repository,
  sha,
  readPages,
  requiredForBranch,
  includeStatuses = true,
}: {
  repository: string;
  sha: string;
  readPages: (paths: string[]) => unknown[];
  requiredForBranch?: RequiredBranch;
  includeStatuses?: boolean;
}): CommitChecks {
  const root = `repos/${repository}/commits/${sha}`;
  const checksPath = (page: number) =>
    `${root}/check-runs?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}${requiredForBranch ? "&filter=all" : ""}`;
  const statusPath = (page: number) =>
    `${root}/status?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`;
  const [firstChecks, firstStatuses] = readPages(
    includeStatuses ? [checksPath(1), statusPath(1)] : [checksPath(1)],
  );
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
  const complete = checkRunsComplete && statusesComplete;
  const combinedStatuses = statusEntries.map((status) => ({ ...status }));
  const requirements = requiredForBranch
    ? readRequirements(repository, sha, checkRuns, statusEntries, requiredForBranch)
    : undefined;
  for (const status of combinedStatuses) {
    status.isRequired = requirements?.requiredChecks?.some(
      (rule) =>
        rule.appId === null && rule.name.toLowerCase() === String(status.context).toLowerCase(),
    )
      ? true
      : null;
  }
  return {
    checkRuns,
    statuses: statusEntries,
    ...(requiredForBranch ? { combinedStatuses } : {}),
    ...requirements,
    combinedState: typeof statuses.state === "string" ? statuses.state : null,
    complete,
    checkRunsComplete,
    statusesComplete,
  };
}

function readRequirements(
  repository: string,
  sha: string,
  checkRuns: Record<string, unknown>[],
  statuses: Record<string, unknown>[],
  { branch, pullNumber, read }: RequiredBranch,
): Pick<
  CommitChecks,
  | "requiredChecks"
  | "requiredWorkflows"
  | "requiredWorkflowRuns"
  | "requiredStatusesComplete"
  | "rulesetChecksComplete"
  | "classicChecksComplete"
> {
  const base = `repos/${repository}`;
  const [rulesRead, protectionRead] = read([
    `${base}/rules/branches/${encodeURIComponent(branch)}?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=1`,
    `${base}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
  ]);
  const rules = rulesRead?.ok && Array.isArray(rulesRead.value) ? rulesRead.value : null;
  const protection = protectionRead?.ok
    ? asRecord(protectionRead.value)
    : protectionRead && isGitHubMissingRequiredChecksError(protectionRead.error)
      ? { checks: [] }
      : null;
  let rulesComplete = rules !== null && rules.length < COMMIT_CHECKS_PAGE_SIZE;
  for (let page = 2; rules && !rulesComplete && page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
    const [response] = read([
      `${base}/rules/branches/${encodeURIComponent(branch)}?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`,
    ]);
    if (!response?.ok || !Array.isArray(response.value)) break;
    rules.push(...response.value);
    rulesComplete = response.value.length < COMMIT_CHECKS_PAGE_SIZE;
  }
  let rulesetChecksComplete = rulesComplete;
  let classicChecksComplete = protection !== null;
  const requiredWorkflows: NonNullable<CommitChecks["requiredWorkflows"]> = [];
  const requiredWorkflowRuns: Record<string, unknown>[] = [];
  const required = new Map<string, { name: string; appId: number | null; ruleset?: true }>();
  const add = (name: unknown, app: unknown, ruleset?: true) => {
    if (
      typeof name !== "string" ||
      !name ||
      !(app === null || app === -1 || (Number.isSafeInteger(app) && Number(app) > 0))
    ) {
      if (ruleset) rulesetChecksComplete = false;
      else classicChecksComplete = false;
      return;
    }
    const rule = {
      name,
      appId: app === null || app === -1 ? null : Number(app),
      ...(ruleset ? { ruleset } : {}),
    };
    required.set(JSON.stringify(rule), rule);
  };
  for (const value of rules ?? []) {
    const rule = asRecord(value);
    if (rule.type === "workflows") {
      const workflows = asRecord(rule.parameters).workflows;
      if (!Array.isArray(workflows)) rulesetChecksComplete = false;
      for (const value of Array.isArray(workflows) ? workflows : []) {
        const workflow = asRecord(value);
        if (
          !Number.isSafeInteger(workflow.repository_id) ||
          Number(workflow.repository_id) <= 0 ||
          typeof workflow.path !== "string" ||
          !workflow.path ||
          (workflow.ref != null && typeof workflow.ref !== "string") ||
          (workflow.sha != null && typeof workflow.sha !== "string")
        ) {
          rulesetChecksComplete = false;
          continue;
        }
        const ref = typeof workflow.ref === "string" ? workflow.ref : null;
        const sha = typeof workflow.sha === "string" ? workflow.sha : null;
        const key = JSON.stringify([
          "workflow-run",
          workflow.repository_id,
          workflow.path,
          ref,
          sha,
          pullNumber ?? null,
          branch,
        ]);
        if (!requiredWorkflows.some((rule) => rule.key === key))
          requiredWorkflows.push({
            key,
            repositoryId: Number(workflow.repository_id),
            path: workflow.path,
            ref,
            sha,
          });
      }
      continue;
    }
    if (rule.type !== "required_status_checks") continue;
    const checks = asRecord(rule.parameters).required_status_checks;
    if (!Array.isArray(checks)) {
      rulesetChecksComplete = false;
      continue;
    }
    for (const value of checks) {
      const check = asRecord(value);
      add(check.context, check.integration_id ?? null, true);
    }
  }
  if (protection) {
    if (Array.isArray(protection.checks)) {
      for (const value of protection.checks) {
        const check = asRecord(value);
        add(check.context, check.app_id);
      }
    } else classicChecksComplete = false;
  }
  const requiredChecks = [...required.values()].sort((a, b) => {
    const left = JSON.stringify(a),
      right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const apps = new Map<string, number>();
  for (const run of checkRuns) {
    const app = asRecord(run.app);
    if (typeof app.html_url === "string" && Number.isSafeInteger(app.id))
      apps.set(app.html_url, Number(app.id));
  }
  const pinnedContexts = new Set(
    requiredChecks.filter((rule) => rule.appId !== null).map((rule) => rule.name.toLowerCase()),
  );
  const history: Record<string, unknown>[] = [];
  let requiredStatusesComplete = pinnedContexts.size === 0;
  for (let page = 1; pinnedContexts.size && page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
    const [response] = read([
      `${base}/commits/${sha}/statuses?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`,
    ]);
    if (!response?.ok || !Array.isArray(response.value)) break;
    history.push(
      ...response.value
        .map(asRecord)
        .filter((status) => pinnedContexts.has(String(status.context).toLowerCase())),
    );
    if (response.value.length < COMMIT_CHECKS_PAGE_SIZE) {
      requiredStatusesComplete = true;
      break;
    }
  }
  if (pinnedContexts.size)
    statuses.splice(
      0,
      statuses.length,
      ...statuses.filter((status) => !pinnedContexts.has(String(status.context).toLowerCase())),
      ...history,
    );
  const attemptedApps = new Set<string>();
  for (const status of statuses) {
    if (
      !requiredChecks.some(
        (rule) =>
          rule.name.toLowerCase() === String(status.context).toLowerCase() && rule.appId !== null,
      )
    )
      continue;
    const creator = asRecord(status.creator);
    const url =
      creator.type === "Bot" && typeof creator.html_url === "string" ? creator.html_url : "";
    const slug = /^https:\/\/github\.com\/apps\/([a-zA-Z0-9-]+)$/.exec(url)?.[1];
    status.sourceAppUrl = slug ? url : null;
    if (slug && !apps.has(url) && !attemptedApps.has(url)) {
      attemptedApps.add(url);
      const [response] = read([`apps/${slug}`]);
      const app = response?.ok ? asRecord(response.value) : {};
      if (app.html_url === url && Number.isSafeInteger(app.id)) apps.set(url, Number(app.id));
    }
    status.sourceAppId = apps.get(url) ?? null;
  }
  if (requiredChecks.length || requiredWorkflows.length) {
    const actionChecks = checkRuns.filter(
      (run) =>
        asRecord(run.app).slug === "github-actions" &&
        requiredChecks.some(
          (rule) =>
            rule.name === run.name && (rule.appId === null || rule.appId === asRecord(run.app).id),
        ),
    );
    const workflows: Record<string, unknown>[] = [];
    const needsWorkflows = actionChecks.length > 0 || requiredWorkflows.length > 0;
    let workflowsComplete = !needsWorkflows;
    for (let page = 1; needsWorkflows && page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
      const [response] = read([
        `${base}/actions/runs?head_sha=${sha}&per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`,
      ]);
      const data = response?.ok ? asRecord(response.value) : {};
      if (!Array.isArray(data.workflow_runs)) break;
      workflows.push(...data.workflow_runs.map(asRecord));
      if (Number.isSafeInteger(data.total_count) && workflows.length === data.total_count) {
        workflowsComplete = true;
        break;
      }
    }
    const repositories = new Map<number, string | null>();
    for (const rule of requiredWorkflows) {
      if (!workflowsComplete || !(rule.sha || rule.ref) || !Number.isSafeInteger(pullNumber))
        continue;
      if (!repositories.has(rule.repositoryId)) {
        const [response] = read([`repositories/${rule.repositoryId}`]);
        const source = response?.ok ? asRecord(response.value) : {};
        repositories.set(
          rule.repositoryId,
          source.id === rule.repositoryId && typeof source.full_name === "string"
            ? source.full_name
            : null,
        );
      }
      const source = repositories.get(rule.repositoryId);
      if (!source) continue;
      const path = `${source}/${rule.path}@${rule.sha || rule.ref}`;
      const runs = workflows
        .filter(
          (run) =>
            run.head_sha === sha &&
            run.path === path &&
            ["pull_request", "pull_request_target", "merge_group"].includes(String(run.event)),
        )
        .flatMap((run): Record<string, unknown>[] => {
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
                (Number.isSafeInteger(pull.number) &&
                  Number(pull.number) > 0 &&
                  pull.number !== pullNumber) ||
                (typeof asRecord(pull.base).ref === "string" &&
                  asRecord(pull.base).ref !== branch) ||
                (typeof asRecord(pull.head).sha === "string" && asRecord(pull.head).sha !== sha),
            );
          return !matched && foreign ? [] : [{ ...run, pullRequestMatched: matched ? true : null }];
        });
      if (
        !runs.length ||
        runs.some(
          (run) =>
            !Number.isSafeInteger(run.id) ||
            Number(run.id) <= 0 ||
            !Number.isSafeInteger(run.run_attempt) ||
            Number(run.run_attempt) <= 0,
        )
      )
        continue;
      runs.sort(
        (a, b) => Number(b.id) - Number(a.id) || Number(b.run_attempt) - Number(a.run_attempt),
      );
      const run = runs[0]!;
      requiredWorkflowRuns.push({
        id: run.id,
        key: rule.key,
        name: path,
        headSha: sha,
        status: run.status,
        conclusion: run.conclusion,
        runAttempt: run.run_attempt,
        pullRequestMatched: run.pullRequestMatched,
        checkSuiteId: run.check_suite_id,
        url: run.html_url,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
      });
    }
    // Ruleset workflow eligibility, checked 2026-12-11:
    // https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks
    const events = new Set([
      "push",
      "pull_request",
      "pull_request_review",
      "pull_request_target",
      "deployment",
      "deployment_status",
    ]);
    const eligible = workflows.filter(
      (run) => run.head_sha === sha && events.has(String(run.event)),
    );
    for (const check of checkRuns) {
      const app = asRecord(check.app);
      check.requiredWorkflowEligible = app.slug && app.slug !== "github-actions" ? true : null;
      check.latestWorkflowSuite = check.requiredWorkflowEligible;
      if (!actionChecks.includes(check) || !workflowsComplete) continue;
      const suiteId = asRecord(check.check_suite).id;
      const workflow = workflows.find((run) => run.check_suite_id === suiteId);
      if (!workflow) continue;
      check.latestWorkflowSuite =
        workflow.head_sha === sha &&
        !workflows.some(
          (run) =>
            run.head_sha === sha &&
            run.workflow_id === workflow.workflow_id &&
            Number(run.id) > Number(workflow.id),
        );
      check.requiredWorkflowEligible = eligible.includes(workflow) && check.latestWorkflowSuite;
      check.workflowId = workflow.workflow_id;
    }
  }
  for (const [kind, entries] of [
    ["check", checkRuns],
    ["status", statuses],
  ] as const) {
    for (const entry of entries) {
      const name = kind === "check" ? entry.name : entry.context;
      const appId = kind === "check" ? asRecord(entry.app).id : entry.sourceAppId;
      const matches = requiredChecks.filter(
        (rule) =>
          (kind === "status"
            ? rule.name.toLowerCase() === String(name).toLowerCase()
            : rule.name === name) &&
          (rule.appId === null || rule.appId === appId),
      );
      const eligibility = matches.map((rule) =>
        kind === "status"
          ? true
          : rule.ruleset
            ? entry.requiredWorkflowEligible
            : entry.latestWorkflowSuite,
      );
      entry.isRequired = eligibility.includes(true)
        ? true
        : eligibility.some((value) => value !== false)
          ? null
          : kind === "status" &&
              appId == null &&
              requiredChecks.some(
                (rule) =>
                  rule.appId !== null && rule.name.toLowerCase() === String(name).toLowerCase(),
              )
            ? null
            : rulesetChecksComplete && classicChecksComplete
              ? false
              : null;
    }
  }
  const suiteReads = new Map<string, Record<string, unknown> | null>();
  const initialCheckRuns = checkRuns.slice();
  for (const check of initialCheckRuns) {
    const suite = asRecord(check.check_suite).id;
    const appId = asRecord(check.app).id;
    if (
      check.isRequired !== true ||
      !["queued", "in_progress", "waiting", "pending", "requested"].includes(
        String(check.status),
      ) ||
      check.started_at ||
      check.completed_at ||
      !Number.isSafeInteger(suite) ||
      Number(suite) <= 0 ||
      !checkRuns.some(
        (other) =>
          other.id !== check.id &&
          asRecord(other.check_suite).id === suite &&
          other.name === check.name &&
          asRecord(other.app).id === appId,
      )
    )
      continue;
    const key = JSON.stringify([suite, check.name, appId]);
    if (!suiteReads.has(key)) {
      const [response] = read([
        `${base}/check-suites/${Number(suite)}/check-runs?check_name=${encodeURIComponent(String(check.name))}&filter=latest&per_page=${COMMIT_CHECKS_PAGE_SIZE}`,
      ]);
      const page = response?.ok ? checkRunsPage(response.value) : null;
      const latest = page?.total === 1 && page.items.length === 1 ? page.items[0]! : null;
      suiteReads.set(
        key,
        latest &&
          latest.head_sha === sha &&
          latest.name === check.name &&
          asRecord(latest.app).id === appId &&
          asRecord(latest.check_suite).id === suite &&
          Number.isSafeInteger(latest.id) &&
          Number(latest.id) > 0
          ? latest
          : null,
      );
    }
    const latest = suiteReads.get(key);
    if (!latest) continue;
    let current = checkRuns.find((run) => run.id === latest.id);
    if (current) {
      for (const field of [
        "status",
        "conclusion",
        "started_at",
        "completed_at",
        "output",
        "html_url",
        "details_url",
      ])
        if (Object.hasOwn(latest, field)) current[field] = latest[field];
    } else {
      current = {
        ...latest,
        workflowId: check.workflowId,
        requiredWorkflowEligible: check.requiredWorkflowEligible,
        latestWorkflowSuite: check.latestWorkflowSuite,
        isRequired: check.isRequired,
      };
      checkRuns.push(current);
    }
    for (const run of checkRuns)
      if (
        asRecord(run.check_suite).id === suite &&
        run.name === check.name &&
        asRecord(run.app).id === appId
      )
        run.latestAttemptInSuite = run.id === latest.id;
  }
  return {
    requiredChecks: requiredChecks.map((rule) => ({
      ...rule,
      appUrls:
        rule.appId === null
          ? []
          : [...apps.entries()]
              .filter(([, id]) => id === rule.appId)
              .map(([url]) => url)
              .sort(),
    })),
    requiredWorkflows,
    requiredWorkflowRuns,
    rulesetChecksComplete,
    classicChecksComplete,
    requiredStatusesComplete,
  };
}
