import { parseReportFrontMatter, readReportFrontMatterField } from "./report-front-matter.js";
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

// Append only to a freshly rendered report, after the scalar coverage fields.
export function withReviewedRequiredChecks(markdown: string, rows: Record<string, unknown>[]) {
  const end = markdown.indexOf("\n---", 3);
  if (end < 0) throw new Error("Missing review header");
  return (
    markdown.slice(0, end) + "\n" + receiptKey + ": " + JSON.stringify(rows) + markdown.slice(end)
  );
}
