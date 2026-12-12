import { isMap, isScalar, parseDocument } from "yaml";
import { sha256 } from "./content-hash.js";
import { stableJsonCodeUnit } from "./stable-json.js";
import type { Evidence } from "./clawsweeper-types.js";
import {
  actionsRunId,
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

export function observedCheckKeys(current: RequiredCheckState) {
  return new Set([
    ...current.attempts.flatMap((check) => [check.key, check.id]),
    ...(current.resolvedContexts ?? []),
  ]);
}

/** Missing rows on a partial re-review cannot prove that the branch dropped a requirement. */
export function retainRequiredChecks(value: unknown, headSha: string, previous: string) {
  const current = requiredChecksForHead(value, headSha);
  if (current.complete || !headSha || frontMatterValue(previous, "pull_head_sha") !== headSha)
    return value;
  const keys = observedCheckKeys(current);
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
  const inventory = asRecord(pullChecks);
  const mergeSha = asRecord(inventory.requiredChecks).mergeSha;
  const checks = mergeSha ? asRecord(inventory.testMergeDiagnostics) : inventory;
  const revision = mergeSha ?? inventory.headSha;
  const run = actionsRunId(repo, failure.url);
  const status = failure.id.startsWith("status:");
  const description = failure.description?.trim();
  // A status description cannot account for jobs outside the reviewed repository.
  if (
    status &&
    (!description ||
      (!run && /^https?:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\//i.test(failure.url ?? "")))
  )
    return null;
  const sources: { id: string; name?: string; messages: string[] }[] = description
    ? [{ id: failure.id, messages: [description] }]
    : [];
  if (!(status && !run)) {
    const individual = failure.id.startsWith("check-run:");
    // Only aggregates depend on the completeness of the surrounding inventory.
    if (
      !Array.isArray(checks.checkRuns) ||
      (!individual && (checks.checkRunsTruncated || checks.complete !== true))
    )
      return null;
    const related = checks.checkRuns
      .map(asRecord)
      .filter(
        (job) =>
          job.headSha === revision &&
          job.status === "completed" &&
          (individual
            ? `check-run:${String(job.id)}` === failure.id &&
              job.name === failure.name &&
              requiredRunFailure(job) === true
            : run && actionsRunId(repo, job.url) === run && requiredRunFailure(job) !== false),
      );
    if (!related.length) return null;
    if (!individual) {
      const expected = failure.failedJobIds;
      const actual = new Set(related.map((job) => job.id));
      if (!expected || actual.size !== expected.length || expected.some((id) => !actual.has(id)))
        return null;
    }
    for (const job of related) {
      const messages = asRecord(job.failureDetails).messages;
      if (
        !Number.isSafeInteger(job.id) ||
        typeof job.name !== "string" ||
        !job.name.trim() ||
        !Array.isArray(messages) ||
        !messages.length ||
        messages.some((message) => typeof message !== "string" || !message.trim())
      )
        return null;
      const id = related.length === 1 ? failure.id : `check-run:${String(job.id)}`;
      sources.push({ id, name: job.name, messages });
    }
    return { sources, digest: sha256(stableJsonCodeUnit(related)) };
  }
  return sources.length ? { sources, digest: sha256(stableJsonCodeUnit(sources)) } : null;
}

// Compare what the named job runs at each revision. Renaming a job can
// introduce the entire requirement without adding a single command line.
function namedJobLines(content: string, name: string) {
  const doc = parseDocument(content, { logLevel: "error" });
  const jobs = doc.get("jobs", true);
  if (doc.errors.length || !isMap(jobs)) return null;
  const result = new Map<string, Map<string, number>>();
  for (const { key, value } of jobs.items) {
    if (!isScalar(key) || !isMap(value) || !key.range || !value.range) return null;
    const label = value.get("name") ?? key.value;
    if (typeof label !== "string") return null;
    if (!label.includes("${{") && label !== name && !name.startsWith(label + " (")) continue;
    const lines = new Map<string, number>();
    for (const row of content.slice(key.range[0], value.range[1]).split("\n")) {
      const text = row.trim();
      if (text) lines.set(text, (lines.get(text) ?? 0) + 1);
    }
    result.set(JSON.stringify([key.value, label]), lines);
  }
  return result;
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
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", base];
  const diff = (revision: string, ...paths: string[]) =>
    readReviewGit(dir, [...args, revision, "--", ...paths], options)?.toString("utf8");
  const additions = new Map<string, Set<string>>();
  const validCitation = (entry: Evidence, name: string | null) => {
    if (
      entry.repo !== repo ||
      entry.sha !== sha ||
      !safeReviewPath(entry.file) ||
      typeof entry.file !== "string" ||
      !entry.line ||
      entry.line < 1
    )
      return false;
    const path = `:(literal)${entry.file}`;
    const target = diff(sha, path);
    if (!target) return false;
    // A named check can move between workflows. A workflow rule pins its path.
    const workflow = entry.file.startsWith(".github/workflows/");
    const named = workflow && name;
    const scope = named || (workflow ? path : "");
    if (!additions.has(scope)) {
      const lines = new Set<string>();
      if (named) {
        const files = readReviewGit(
          dir,
          [
            "diff",
            "--no-renames",
            "--name-status",
            "-z",
            "--diff-filter=AM",
            base,
            head,
            "--",
            ".github/workflows/",
          ],
          options,
        )
          ?.toString("utf8")
          .split("\0");
        if (!files) return false;
        for (let i = 0; i + 1 < files.length; i += 2) {
          const file = files[i + 1];
          if (!file || !/\.ya?ml$/i.test(file)) continue;
          const readJobs = (revision: string) => {
            const content = readReviewGit(dir, ["show", `${revision}:${file}`], options);
            return content && namedJobLines(content.toString("utf8"), named);
          };
          const previous =
            files[i] === "A" ? new Map<string, Map<string, number>>() : readJobs(base);
          const current = readJobs(head);
          if (!previous || !current) return false;
          for (const [id, rows] of current) {
            const before = previous.get(id);
            for (const [row, count] of rows) if (count > (before?.get(row) ?? 0)) lines.add(row);
          }
        }
      } else {
        const patch = diff(
          head,
          ...(workflow
            ? [path]
            : [
                ":(exclude,glob,icase)**/changelog.md",
                ":(exclude,glob)**/changelog.d/**",
                ":(exclude,glob)**/examples/**",
                ":(exclude,glob)**/fixtures/**",
              ]),
        );
        if (patch === undefined) return false;
        for (const row of patch.split("\n"))
          if (row.startsWith("+") && !row.startsWith("+++ ")) lines.add(row.slice(1).trim());
      }
      additions.set(scope, lines);
    }
    const introduced = additions.get(scope)!;
    return target.split(/^@@ /m).some((hunk) => {
      const range = /^-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(hunk);
      if (!range) return false;
      const rows = hunk.split("\n").slice(1);
      const lines = (side: string) =>
        rows.filter((row) => row.startsWith(side)).map((row) => row.slice(1).trim());
      const removed = lines("-");
      const old = removed[Number(entry.line) - Number(range[1])];
      if (old && entry.detail.includes(old)) return !introduced.has(old);
      // A hunk does not pair old and new lines. If any removal is restored,
      // only an explicit citation to a different removed line can disambiguate it.
      const added = lines("+")[Number(entry.line) - Number(range[2])];
      return Boolean(
        added &&
        entry.detail.includes(added) &&
        !removed.some((line) => line && introduced.has(line)),
      );
    });
  };
  for (const failure of failures) {
    const proof = retirementDiagnostics(failure, repo, pullChecks);
    if (
      proof?.sources.every(({ id, name, messages }) => {
        const context = failure.id.startsWith("workflow-run:") ? null : (name ?? failure.name);
        const cited = evidence.filter(
          (entry) => entry.label === `Retired ${id}` && validCitation(entry, context),
        );
        return messages.every((message) => cited.some((entry) => entry.detail.includes(message)));
      })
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
