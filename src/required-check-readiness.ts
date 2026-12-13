import { parseReportFrontMatter } from "./report-front-matter.js";
import { asRecord } from "./value-coerce.js";

const receiptKey = "reviewed_required_checks";

// Only absence is a legacy report. A damaged receipt cannot establish readiness.
export function reviewedRequiredChecks(markdown: string): Record<string, unknown>[] | null {
  const header = parseReportFrontMatter(markdown);
  if (!header || header.competingKeys.has(receiptKey)) return null;
  const fields = header.fields.get(receiptKey);
  if (!fields) return [];
  if (fields.length !== 1) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(fields[0]!);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || !rows.length) return null;
  const seen = new Set<string>();
  for (const row of rows.map(asRecord)) {
    const { key, name, withdrawn, held, failed, id, version, conclusion, ...extra } = row;
    if (
      typeof key !== "string" ||
      !key.trim() ||
      seen.has(key) ||
      typeof name !== "string" ||
      !name.trim() ||
      Object.keys(extra).length
    )
      return null;
    seen.add(key);
    if (withdrawn !== undefined || key.startsWith("withdrawn:")) {
      if (
        withdrawn !== true ||
        !/^withdrawn:[a-f0-9]{64}$/.test(key) ||
        Object.keys(row).length !== 3
      )
        return null;
      continue;
    }
    // Older holds include the attempt identity. Accept the pair only in full.
    if (
      (id !== undefined || version !== undefined) &&
      (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim())
    )
      return null;
    if (
      held !== true ||
      (failed !== true && failed !== null) ||
      (conclusion !== undefined && typeof conclusion !== "string")
    )
      return null;
  }
  return rows;
}

// Keep the bounded coverage prefix intact, including during recovery on legacy reports.
export function withReviewedRequiredChecks(markdown: string, rows: Record<string, unknown>[]) {
  const end = markdown.indexOf("\n---", 3);
  if (end < 0) throw new Error("Missing review header");
  const header = markdown
    .slice(0, end)
    .split("\n")
    .filter((line) => !line.startsWith(receiptKey + ":"));
  const cr = markdown.startsWith("---\r\n") ? "\r" : "";
  header.push(receiptKey + ": " + JSON.stringify(rows) + cr);
  return header.join("\n") + markdown.slice(end);
}
