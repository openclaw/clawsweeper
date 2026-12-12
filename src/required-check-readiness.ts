import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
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
function workflowLines(content: string) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { logLevel: "error", lineCounter });
  const jobs = doc.get("jobs", true);
  if (doc.errors.length || !isMap(jobs)) return null;
  const commands = new Map<number, string>();
  const result = new Map<string, { label: string; lines: Map<string, number> }>();
  for (const { key, value } of jobs.items) {
    if (!isScalar(key) || !isMap(value) || !key.range || !value.range) return null;
    const label = value.get("name") ?? key.value;
    if (typeof label !== "string") return null;
    const lines = new Map<string, number>();
    for (const row of content.slice(key.range[0], value.range[1]).split("\n")) {
      const text = row.trim();
      if (text) lines.set(text, (lines.get(text) ?? 0) + 1);
    }
    // Keep the literal line for the citation, but compare the command Actions reads.
    const steps = value.get("steps", true);
    if (steps !== undefined && !isSeq(steps)) return null;
    for (const step of steps?.items ?? []) {
      if (!isMap(step)) return null;
      const run = step.get("run", true);
      if (run === undefined) continue;
      if (!isScalar(run) || typeof run.value !== "string" || !run.range) return null;
      const command = "\0run:" + run.value.trim();
      lines.set(command, (lines.get(command) ?? 0) + 1);
      const last = lineCounter.linePos(run.range[1] - 1).line;
      for (let n = lineCounter.linePos(run.range[0]).line; n <= last; n++) commands.set(n, command);
    }
    result.set(JSON.stringify([key.value, label]), { label, lines });
  }
  return { jobs: result, commands };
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
  const workflows = new Map<string, ReturnType<typeof workflowLines>>();
  const readWorkflow = (revision: string, file: string) => {
    const spec = `${revision}:${file}`;
    if (!workflows.has(spec)) {
      const content = readReviewGit(dir, ["show", spec], options);
      workflows.set(spec, content && workflowLines(content.toString("utf8")));
    }
    return workflows.get(spec);
  };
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
    const file = entry.file;
    const path = `:(literal)${file}`;
    const target = diff(sha, path);
    if (!target) return false;
    // A named check can move between workflows. A workflow rule pins its path.
    const workflow = file.startsWith(".github/workflows/");
    const named = workflow && name;
    const scope = named || (workflow ? path : "");
    if (!additions.has(scope)) {
      const lines = new Set<string>();
      if (workflow) {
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
            named ? ".github/workflows/" : path,
          ],
          options,
        )
          ?.toString("utf8")
          .split("\0");
        if (!files) return false;
        for (let i = 0; i + 1 < files.length; i += 2) {
          const changed = files[i + 1];
          if (!changed || !/\.ya?ml$/i.test(changed)) continue;
          const previous = files[i] === "A" ? null : readWorkflow(base, changed);
          const current = readWorkflow(head, changed);
          if ((!previous && files[i] !== "A") || !current) return false;
          for (const [id, { label, lines: rows }] of current.jobs) {
            if (
              named &&
              !label.includes("${{") &&
              label !== named &&
              !named.startsWith(label + " (")
            )
              continue;
            const before = previous?.jobs.get(id)?.lines;
            for (const [row, count] of rows) if (count > (before?.get(row) ?? 0)) lines.add(row);
          }
        }
      }
      if (!named) {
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
      const first = Number(range[1]);
      const original = workflow && removed.length ? readWorkflow(base, file) : null;
      if (workflow && removed.length && !original) return false;
      const restored = (line: string, index: number) => {
        const command = original?.commands.get(first + index);
        return introduced.has(line) || (command !== undefined && introduced.has(command));
      };
      const index = Number(entry.line) - first;
      const old = removed[index];
      if (old && entry.detail.includes(old)) return !restored(old, index);
      // A hunk does not pair old and new lines. If any removal is restored,
      // only an explicit citation to a different removed line can disambiguate it.
      const added = lines("+")[Number(entry.line) - Number(range[2])];
      return Boolean(added && entry.detail.includes(added) && !removed.some(restored));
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
