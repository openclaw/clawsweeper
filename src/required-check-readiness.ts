import type { Decision } from "./clawsweeper-types.js";
import { readReviewGit, reviewObjectId, safeReviewPath } from "./pr-review-evidence.js";
import { asRecord } from "./value-coerce.js";

export interface RequiredCheckAttempt {
  id: string;
  name: string;
  url: string | null;
  key: string;
  failed: boolean;
  version: string;
}

export function isFailedCheckRun(run: Record<string, unknown>): boolean {
  return (
    run.status === "completed" && (run.conclusion === "failure" || run.conclusion === "timed_out")
  );
}

export function requiredCheckAttempts(value: unknown, headSha: string): RequiredCheckAttempt[] {
  const checks = asRecord(value);
  if (!headSha || checks.headSha !== headSha) return [];
  const groups: {
    record: Record<string, unknown>;
    kind: string;
    time: number;
    completedTime: number;
    appId: number | null;
    ruleset: boolean;
  }[][] = [];
  const requirements = Array.isArray(checks.requiredChecks) ? checks.requiredChecks : [];
  for (const value of requirements) {
    const requirement = asRecord(value);
    if (
      typeof requirement.name !== "string" ||
      !(requirement.appId === null || Number.isSafeInteger(requirement.appId))
    )
      continue;
    const requiredName = requirement.name;
    for (const [kind, values] of [
      ["check-run", checks.checkRuns],
      [
        "status",
        requirement.appId === null && Array.isArray(checks.combinedStatuses)
          ? checks.combinedStatuses
          : checks.statuses,
      ],
    ] as const) {
      // Combined statuses are latest per context; App history is a newest-first prefix.
      // GitHub status API, checked 2026-12-11:
      // https://docs.github.com/en/rest/commits/statuses
      const complete = kind === "check-run" ? (checks.checkRunsComplete ?? checks.complete) : true;
      if (!Array.isArray(values) || complete !== true) continue;
      const entries = values
        .map(asRecord)
        .filter((record) => {
          if (record.headSha && record.headSha !== headSha) return false;
          if (
            kind === "check-run" &&
            (requirement.ruleset ? record.requiredWorkflowEligible : record.latestWorkflowSuite) ===
              false
          )
            return false;
          if (kind === "status" && requirement.appId !== null && record.appId == null) {
            if (
              typeof record.appUrl === "string" &&
              Array.isArray(requirement.appUrls) &&
              requirement.appUrls.length > 0 &&
              !requirement.appUrls.includes(record.appUrl)
            )
              return false;
          }
          const name = kind === "check-run" ? record.name : record.context;
          return (
            (kind === "status"
              ? String(name).toLowerCase() === requiredName.toLowerCase()
              : name === requirement.name) &&
            (requirement.appId === null ||
              record.appId === null ||
              record.appId === undefined ||
              record.appId === requirement.appId)
          );
        })
        .map((record) => ({
          record,
          kind,
          appId: requirement.appId === null ? null : Number(requirement.appId),
          ruleset: requirement.ruleset === true,
          completedTime: Date.parse(String(record.completedAt ?? record.startedAt)),
          time: Date.parse(
            String(
              kind === "check-run" ? (record.startedAt ?? record.completedAt) : record.createdAt,
            ),
          ),
        }));
      if (kind === "check-run") {
        const workflows = new Map<unknown, typeof entries>();
        for (const entry of entries) {
          const key = entry.record.workflowId ?? null;
          const group = workflows.get(key) ?? [];
          group.push(entry);
          workflows.set(key, group);
        }
        groups.push(...workflows.values());
      } else if (entries.length) groups.push(entries);
    }
  }
  const attempts: RequiredCheckAttempt[] = [];
  for (const entries of groups) {
    if (entries.some(({ record }) => !Number.isSafeInteger(record.id) || Number(record.id) <= 0))
      continue;
    const suiteLatest = entries.filter(({ record }) => record.latestAttemptInSuite === true);
    const confirmedLatest =
      suiteLatest.length === 1 &&
      Number.isSafeInteger(suiteLatest[0]!.record.checkSuiteId) &&
      entries.every(
        (entry) =>
          entry === suiteLatest[0] ||
          (entry.record.checkSuiteId === suiteLatest[0]!.record.checkSuiteId &&
            entry.record.latestAttemptInSuite === false),
      )
        ? suiteLatest[0]!
        : null;
    const pendingOnly =
      entries.length === 1 &&
      entries[0]!.kind === "check-run" &&
      ["queued", "in_progress", "waiting", "pending", "requested"].includes(
        String(entries[0]!.record.status),
      );
    if (!confirmedLatest && !pendingOnly && entries.some(({ time }) => !Number.isFinite(time)))
      continue;
    entries.sort((a, b) => b.time - a.time || Number(b.record.id) - Number(a.record.id));
    const newest = confirmedLatest ?? entries[0]!;
    const completed =
      !confirmedLatest && newest.kind === "check-run" && newest.record.status === "completed"
        ? entries.filter(({ record }) => record.status === "completed")
        : [];
    if (completed.some(({ completedTime }) => !Number.isFinite(completedTime))) continue;
    completed.sort(
      (a, b) => b.completedTime - a.completedTime || Number(b.record.id) - Number(a.record.id),
    );
    const { record, kind, appId, ruleset } = completed[0] ?? newest;
    if (
      kind === "check-run" &&
      (ruleset ? record.requiredWorkflowEligible : record.latestWorkflowSuite) !== true
    )
      continue;
    if (appId !== null && record.appId !== appId) continue;
    const failed =
      kind === "check-run"
        ? isFailedCheckRun(record)
        : record.state === "failure" || record.state === "error";
    attempts.push({
      failed,
      version: JSON.stringify([
        record.id,
        record.startedAt ?? record.createdAt ?? null,
        record.completedAt ?? record.updatedAt ?? null,
        record.status ?? record.state ?? null,
        record.conclusion ?? null,
        record.checkSuiteId ?? null,
      ]),
      key: JSON.stringify([
        kind,
        kind === "check-run" ? record.name : String(record.context).toLowerCase(),
        appId,
        kind === "check-run" ? (record.workflowId ?? null) : null,
        ruleset ? "ruleset" : "classic",
      ]),
      id: `${kind}:${Number(record.id)}`,
      name: String(kind === "check-run" ? record.name : record.context),
      url: typeof record.url === "string" ? record.url : null,
    });
  }
  for (const value of Array.isArray(checks.requiredWorkflowRuns)
    ? checks.requiredWorkflowRuns
    : []) {
    const run = asRecord(value);
    if (
      run.headSha !== headSha ||
      typeof run.key !== "string" ||
      !Array.isArray(checks.requiredWorkflows) ||
      !checks.requiredWorkflows.some((rule) => asRecord(rule).key === run.key)
    )
      continue;
    attempts.push({
      id: `workflow-run:${String(run.id)}`,
      key: run.key,
      name: String(run.name),
      url: typeof run.url === "string" ? run.url : null,
      failed: run.pullRequestMatched === true && isFailedCheckRun(run),
      version: JSON.stringify([
        run.id,
        run.runAttempt,
        run.pullRequestMatched,
        run.checkSuiteId,
        run.status,
        run.conclusion,
      ]),
    });
  }
  return attempts;
}

export function requiredCheckFailures(value: unknown, headSha: string): RequiredCheckAttempt[] {
  return requiredCheckAttempts(value, headSha).filter((attempt) => attempt.failed);
}

/** Verify the cited main source, not the model's semantic retirement judgment. */
export function verifyRetiredCheckFailures(
  entries: Decision["retiredCheckFailures"],
  checkoutDir: string,
  mainSha: string,
  headSha: string,
): string[] {
  if (!reviewObjectId(mainSha) || !reviewObjectId(headSha)) return [];
  const deadlineAt = Date.now() + 5_000;
  return (entries ?? [])
    .filter((entry) => {
      const source = entry.source;
      if (entry.headSha !== headSha || source.sha !== mainSha || !safeReviewPath(source.file))
        return false;
      const blob = readReviewGit(checkoutDir, ["cat-file", "blob", `${mainSha}:${source.file}`], {
        deadlineAt,
      });
      const quote = source.quote.replace(/\r\n/g, "\n").split("\n");
      const lines = blob?.toString("utf8").split(/\r?\n/) ?? [];
      return quote.every((line, index) => lines[source.line - 1 + index] === line);
    })
    .map((entry) => entry.checkId);
}
