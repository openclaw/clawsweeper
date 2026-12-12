import { sha256 } from "./content-hash.js";
import { stableJsonCodeUnit } from "./stable-json.js";
import type { Evidence } from "./clawsweeper-types.js";
import {
  requiredChecksForHead,
  requiredRunFailure,
  type RequiredCheckState,
} from "./github-commit-checks.js";
import {
  readReviewGit,
  reviewMergeBase,
  reviewObjectId,
  safeReviewPath,
} from "./pr-review-evidence.js";
import { updateReviewRecordDecision } from "./review-record.js";
import { frontMatterValue, replaceSectionValue } from "./report-front-matter.js";
import { REVIEW_SECTIONS } from "./clawsweeper-policy.js";
import { asRecord } from "./value-coerce.js";

type Attempt = RequiredCheckState["attempts"][number];

export function reviewedRequiredChecks(markdown: string) {
  try {
    const recorded: unknown = JSON.parse(
      frontMatterValue(markdown, "reviewed_required_checks") ?? "[]",
    );
    return Array.isArray(recorded) ? recorded.map(asRecord) : [];
  } catch {
    return [];
  }
}

/** Missing rows on a partial re-review cannot prove that the branch dropped a requirement. */
export function retainRequiredChecks(value: unknown, headSha: string, previous: string) {
  const current = requiredChecksForHead(value, headSha);
  if (current.complete || !headSha || frontMatterValue(previous, "pull_head_sha") !== headSha)
    return value;
  const keys = new Set([
    ...current.attempts.flatMap((check) => [check.key, check.id]),
    ...(current.resolvedContexts ?? []),
  ]);
  const attempts = [...current.attempts];
  for (const { key, name } of reviewedRequiredChecks(previous)) {
    if (typeof key !== "string" || keys.has(key)) continue;
    attempts.push({
      key,
      id: key,
      name: typeof name === "string" ? name : "from the previous review",
      url: null,
      failed: null,
      version: "unresolved",
    });
    keys.add(key);
  }
  if (attempts.length === current.attempts.length) return value;
  return { ...asRecord(value), headSha, requiredChecks: { ...current, attempts } };
}

/** The same jobs and messages must still explain an exemption at publication. */
export function retirementDiagnostics(failure: Attempt, repo: string, pullChecks: unknown) {
  const checks = asRecord(pullChecks);
  const prefix = `https://github.com/${repo}/actions/runs/`;
  const runId = (url: unknown) =>
    typeof url === "string" && url.startsWith(prefix)
      ? url.slice(prefix.length).match(/^\d+(?=[/?#]|$)/)?.[0]
      : undefined;
  const run = runId(failure.url);
  const status = failure.id.startsWith("status:");
  const description = failure.description?.trim();
  const sources = description ? [{ id: failure.id, messages: [description] }] : [];
  if (!(status && !run)) {
    if (checks.checkRunsTruncated || checks.complete !== true || !Array.isArray(checks.checkRuns))
      return null;
    const jobs = checks.checkRuns
      .map(asRecord)
      .filter(
        (job) =>
          job.headSha === checks.headSha &&
          job.status === "completed" &&
          requiredRunFailure(job) !== false,
      );
    const own = jobs.find((job) => `check-run:${String(job.id)}` === failure.id);
    if (failure.id.startsWith("check-run:") && !own) return null;
    const related = jobs.filter(
      (job) =>
        job === own ||
        (own && Number.isSafeInteger(own.checkSuiteId) && job.checkSuiteId === own.checkSuiteId) ||
        (run && runId(job.url) === run),
    );
    if (!related.length) return null;
    for (const job of related) {
      const messages = asRecord(job.failureDetails).messages;
      if (
        !Number.isSafeInteger(job.id) ||
        !Array.isArray(messages) ||
        !messages.length ||
        messages.some((message) => typeof message !== "string" || !message.trim())
      )
        return null;
      const id = related.length === 1 ? failure.id : `check-run:${String(job.id)}`;
      sources.push({ id, messages });
    }
    return { sources, digest: sha256(stableJsonCodeUnit(related)) };
  }
  return sources.length ? { sources, digest: sha256(stableJsonCodeUnit(sources)) } : null;
}

/** The reviewer judges policy meaning; the host verifies the change and the quoted evidence. */
export function retiredRequiredChecks(
  failures: Attempt[],
  evidence: Evidence[],
  repo: string,
  sha: string,
  pullChecks: unknown,
  dir?: string,
): Map<string, string> {
  const retired = new Map<string, string>();
  const head = reviewObjectId(asRecord(pullChecks).headSha);
  if (
    !failures.length ||
    !dir ||
    !head ||
    !reviewObjectId(sha) ||
    !evidence.some((e) => e.label.startsWith("Retired "))
  )
    return retired;
  const options = { deadlineAt: Date.now() + 5_000 };
  const base = reviewMergeBase(dir, sha, head, options).sha;
  if (!base || base === sha) return retired;
  const cited = evidence.filter((entry) => {
    if (
      entry.repo !== repo ||
      entry.sha !== sha ||
      !entry.label.startsWith("Retired ") ||
      !safeReviewPath(entry.file) ||
      typeof entry.file !== "string" ||
      !entry.line ||
      entry.line < 1
    )
      return false;
    const path = `:(literal)${entry.file}`;
    const diff = (revision: string) =>
      readReviewGit(
        dir,
        ["diff", "--no-ext-diff", "--no-textconv", "-U0", base, revision, "--", path],
        options,
      )?.toString("utf8");
    const target = diff(sha),
      patch = diff(head);
    if (!target || patch === undefined) return false;
    const introduced = new Set(
      patch
        .split("\n")
        .filter((row) => row.startsWith("+"))
        .map((row) => row.slice(1).trim()),
    );
    return target.split(/^@@ /m).some((hunk) => {
      const range = /^-(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(hunk);
      if (!range) return false;
      const rows = hunk.split("\n").slice(1);
      const removed = rows.filter((row) => row.startsWith("-")).map((row) => row.slice(1).trim());
      if (!removed.length || removed.some((line) => line && introduced.has(line))) return false;
      const deleted = range[3] === "0";
      const lines = deleted
        ? removed
        : rows.filter((row) => row.startsWith("+")).map((row) => row.slice(1).trim());
      const quote = lines[Number(entry.line) - Number(range[deleted ? 1 : 2])];
      return Boolean(quote && entry.detail.includes(quote));
    });
  });
  for (const failure of failures) {
    if (!cited.some((entry) => entry.label === `Retired ${failure.id}`)) continue;
    const proof = retirementDiagnostics(failure, repo, pullChecks);
    if (
      proof?.sources.every(({ id, messages }) =>
        messages.every((message) =>
          cited.some((entry) => entry.label === `Retired ${id}` && entry.detail.includes(message)),
        ),
      )
    )
      retired.set(failure.id, proof.digest);
  }
  return retired;
}

export function addRequiredCheckRisks(markdown: string, added: string[]): string {
  if (!added.length) return markdown;
  let risks: string[] = [];
  const updated = updateReviewRecordDecision(markdown, (decision) => {
    risks = [...new Set([...decision.risks, ...added])];
    return { risks };
  });
  return risks.length
    ? replaceSectionValue(
        updated,
        REVIEW_SECTIONS.risks,
        risks.map((risk) => `- ${risk}`).join("\n"),
      )
    : updated;
}
