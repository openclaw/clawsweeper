import { parseReportFrontMatter, readReportFrontMatterField } from "./report-front-matter.js";
import { requiredCheckSummary } from "./github-commit-checks.js";
import { asRecord } from "./value-coerce.js";

const receiptKey = "reviewed_required_checks";

// Only absence is a legacy report. A damaged receipt cannot establish readiness.
export function reviewedRequiredChecks(markdown: string): Record<string, unknown>[] | null {
  const parsed = parseReportFrontMatter(markdown);
  if (!parsed) return null;
  const field = readReportFrontMatterField(markdown, receiptKey);
  if (field.status === "ambiguous") {
    // A fenced example is not a displaced receipt in an otherwise legacy report.
    return parsed.fields.has(receiptKey) ||
      parsed.competingKeys.has(receiptKey) ||
      parsed.unfencedBodyKeys.has(receiptKey)
      ? null
      : [];
  }
  if (field.status === "absent") return [];
  let rows: unknown;
  try {
    rows = JSON.parse(field.value);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || !rows.length) return null;
  const seen = new Set<string>();
  for (const row of rows.map(asRecord)) {
    const { key, name, withdrawn, held, failed, id, version, conclusion, ...extra } = row;
    if (typeof name !== "string" || !name.trim() || Object.keys(extra).length) return null;
    if (key !== undefined) {
      if (typeof key !== "string" || !key.trim() || seen.has(key)) return null;
      seen.add(key);
      if (key.startsWith("withdrawn:")) {
        if (
          withdrawn !== true ||
          !/^withdrawn:[a-f0-9]{64}$/.test(key) ||
          Object.keys(row).length !== 3
        )
          return null;
        continue;
      }
      // Detailed holds may include the complete attempt pair.
      if (
        held !== true ||
        ((id !== undefined || version !== undefined) &&
          (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()))
      )
        return null;
    } else if (held !== undefined || id !== undefined || version !== undefined) return null;
    if (
      withdrawn !== undefined ||
      (failed !== true && failed !== null) ||
      (conclusion !== undefined && typeof conclusion !== "string")
    )
      return null;
  }
  return rows;
}

// Reconcile only compact holds. A missing job is not proof of retirement.
// The incomplete list is a property of the read, never a job to look up by name.
export function syncRequiredCheckHolds(markdown: string, checks: unknown, head: string) {
  const saved = reviewedRequiredChecks(markdown);
  if (!saved || saved.some((row) => row.key !== undefined)) return markdown;
  const live = asRecord(checks);
  const required = asRecord(live.requiredChecks);
  if (live.headSha !== head || required.complete !== true || !Array.isArray(required.attempts))
    return markdown;
  const names = new Set(required.attempts.map(asRecord).map((row) => row.name));
  if (saved.some((row) => row.conclusion !== "incomplete" && !names.has(row.name))) return markdown;
  const { blockers } = requiredCheckSummary(checks, head);
  if (!saved.length && !blockers.length) return markdown;
  const line = blockers.length ? `${receiptKey}: ${JSON.stringify(blockers)}\n` : "";
  if (saved.length) return markdown.replace(/^reviewed_required_checks:[^\r\n]*\r?\n/m, () => line);
  // Keep the bounded coverage prefix intact and the typed record last.
  return markdown.replace(/^review_record:/m, () => line + "review_record:");
}
