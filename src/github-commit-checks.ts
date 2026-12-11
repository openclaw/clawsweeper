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
  requiredChecks?: { name: string; appId: number | null }[];
  requiredChecksComplete?: boolean;
};

type MetadataResult = { ok: true; value: unknown } | { ok: false; error?: unknown };
type RequiredBranch = { branch: string; read: (paths: string[]) => MetadataResult[] };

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
  const requirements = requiredForBranch
    ? readRequirements(repository, sha, checkRuns, statusEntries, requiredForBranch)
    : undefined;
  return {
    checkRuns,
    statuses: statusEntries,
    ...requirements,
    combinedState: typeof statuses.state === "string" ? statuses.state : null,
    complete:
      checks.total !== null &&
      statuses.total !== null &&
      checkRuns.length === checks.total &&
      statusEntries.length === statuses.total,
  };
}

function readRequirements(
  repository: string,
  sha: string,
  checkRuns: Record<string, unknown>[],
  statuses: Record<string, unknown>[],
  { branch, read }: RequiredBranch,
): Pick<CommitChecks, "requiredChecks" | "requiredChecksComplete"> {
  const base = `repos/${repository}`;
  const [rulesRead, protectionRead] = read([
    `${base}/rules/branches/${encodeURIComponent(branch)}`,
    `${base}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
  ]);
  const rules = rulesRead?.ok && Array.isArray(rulesRead.value) ? rulesRead.value : null;
  const protection = protectionRead?.ok ? asRecord(protectionRead.value) : null;
  let complete = rules !== null && protection !== null;
  const required = new Map<string, { name: string; appId: number | null }>();
  const add = (name: unknown, app: unknown) => {
    if (
      typeof name !== "string" ||
      !name ||
      !(app === null || app === -1 || (Number.isSafeInteger(app) && Number(app) > 0))
    ) {
      complete = false;
      return;
    }
    const rule = { name, appId: app === null || app === -1 ? null : Number(app) };
    required.set(JSON.stringify(rule), rule);
  };
  for (const value of rules ?? []) {
    const rule = asRecord(value);
    if (rule.type !== "required_status_checks") continue;
    const checks = asRecord(rule.parameters).required_status_checks;
    if (!Array.isArray(checks)) {
      complete = false;
      continue;
    }
    for (const value of checks) {
      const check = asRecord(value);
      add(check.context, check.integration_id);
    }
  }
  if (protection) {
    if (Array.isArray(protection.checks)) {
      for (const value of protection.checks) {
        const check = asRecord(value);
        add(check.context, check.app_id);
      }
    } else if (!Object.hasOwn(protection, "checks") && Array.isArray(protection.contexts)) {
      for (const context of protection.contexts) add(context, null);
    } else complete = false;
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
  const needed = new Map(
    statuses
      .filter(
        (status) =>
          typeof status.node_id === "string" &&
          requiredChecks.some((rule) => rule.name === status.context && rule.appId !== null),
      )
      .map((status) => [String(status.node_id), status]),
  );
  for (let page = 1; needed.size && page <= COMMIT_CHECKS_MAX_PAGES; page += 1) {
    const [response] = read([
      `${base}/commits/${sha}/statuses?per_page=${COMMIT_CHECKS_PAGE_SIZE}&page=${page}`,
    ]);
    if (!response?.ok || !Array.isArray(response.value)) break;
    for (const value of response.value) {
      const full = asRecord(value);
      const status = needed.get(String(full.node_id));
      if (!status) continue;
      status.creator = full.creator;
      needed.delete(String(full.node_id));
    }
    if (response.value.length < COMMIT_CHECKS_PAGE_SIZE) break;
  }
  for (const status of statuses) {
    if (!requiredChecks.some((rule) => rule.name === status.context && rule.appId !== null))
      continue;
    const creator = asRecord(status.creator);
    const url =
      creator.type === "Bot" && typeof creator.html_url === "string" ? creator.html_url : "";
    const slug = /^https:\/\/github\.com\/apps\/([a-zA-Z0-9-]+)$/.exec(url)?.[1];
    if (slug && !apps.has(url)) {
      const [response] = read([`apps/${slug}`]);
      const app = response?.ok ? asRecord(response.value) : {};
      if (app.html_url === url && Number.isSafeInteger(app.id)) apps.set(url, Number(app.id));
    }
    status.sourceAppId = apps.get(url) ?? null;
  }
  for (const [kind, entries] of [
    ["check", checkRuns],
    ["status", statuses],
  ] as const) {
    for (const entry of entries) {
      const name = kind === "check" ? entry.name : entry.context;
      const appId = kind === "check" ? asRecord(entry.app).id : entry.sourceAppId;
      entry.isRequired = requiredChecks.some(
        (rule) => rule.name === name && (rule.appId === null || rule.appId === appId),
      )
        ? true
        : complete
          ? false
          : null;
    }
  }
  return { requiredChecks, requiredChecksComplete: complete };
}
