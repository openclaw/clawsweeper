import { asRecord } from "./value-coerce.js";

export interface RequiredCheckFailure {
  id: string;
  name: string;
  url: string | null;
}

export function isFailedCheckRun(run: Record<string, unknown>): boolean {
  return (
    run.status === "completed" && (run.conclusion === "failure" || run.conclusion === "timed_out")
  );
}

export function requiredCheckFailures(value: unknown, headSha: string): RequiredCheckFailure[] {
  const checks = asRecord(value);
  if (!headSha || checks.complete !== true || checks.headSha !== headSha) return [];
  const groups = new Map<
    string,
    { record: Record<string, unknown>; kind: string; time: number }[]
  >();
  for (const [kind, values] of [
    ["check-run", checks.checkRuns],
    ["status", checks.statuses],
  ] as const) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const record = asRecord(value);
      if (record.headSha && record.headSha !== headSha) continue;
      const name = kind === "check-run" ? record.name : record.context;
      if (typeof name !== "string" || !name) continue;
      if (
        kind === "check-run" &&
        (!Number.isSafeInteger(record.appId) || Number(record.appId) <= 0)
      )
        continue;
      const key = `${kind}:${kind === "check-run" ? Number(record.appId) : ""}:${name}`;
      const time = Date.parse(
        String(kind === "check-run" ? (record.startedAt ?? record.completedAt) : record.createdAt),
      );
      const entries = groups.get(key) ?? [];
      entries.push({ record, kind, time });
      groups.set(key, entries);
    }
  }
  const failures: RequiredCheckFailure[] = [];
  for (const entries of groups.values()) {
    if (
      entries.some(
        ({ record, time }) =>
          !Number.isFinite(time) || !Number.isSafeInteger(record.id) || Number(record.id) <= 0,
      )
    )
      continue;
    entries.sort((a, b) => b.time - a.time || Number(b.record.id) - Number(a.record.id));
    const { record, kind } = entries[0]!;
    if (record.isRequired !== true) continue;
    const failed =
      kind === "check-run"
        ? isFailedCheckRun(record)
        : record.state === "failure" || record.state === "error";
    if (!failed) continue;
    failures.push({
      id: `${kind}:${Number(record.id)}`,
      name: String(kind === "check-run" ? record.name : record.context),
      url: typeof record.url === "string" ? record.url : null,
    });
  }
  return failures;
}
