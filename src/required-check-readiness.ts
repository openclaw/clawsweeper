import type { Decision } from "./clawsweeper-types.js";
import type { RequiredCheckAttempt } from "./github-commit-checks.js";
import { readReviewGit, reviewObjectId, safeReviewPath } from "./pr-review-evidence.js";
import { asRecord } from "./value-coerce.js";

export function requiredCheckAttempts(value: unknown, headSha: string): RequiredCheckAttempt[] {
  const checks = asRecord(value);
  const attempts = asRecord(checks.requiredChecks).attempts;
  return checks.headSha === headSha && headSha && Array.isArray(attempts) ? attempts : [];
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
