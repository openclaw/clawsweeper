import type { Decision, ItemContext } from "./clawsweeper-types.js";
import { docsPageUrl } from "./clawsweeper-links.js";
import { readReviewGit } from "./pr-review-evidence.js";
import { repositoryProfileFor } from "./repository-profiles.js";
import { asRecord } from "./value-coerce.js";

export type RequiredDocsSources = Record<string, string | null>;

export function requiredDocsSources(
  context: ItemContext,
  decision: Decision,
  repo: string,
  mainSha: string,
  targetDir: string,
): RequiredDocsSources | undefined {
  if (!context.linkedDocsPages) return undefined;
  const issue = asRecord(context.issue);
  const complete =
    typeof issue.body === "string" &&
    issue.body.length > 0 &&
    !Object.hasOwn(issue, "bodyCoverage");
  const pages = context.linkedDocsPages.filter(
    (page) => !complete || !decision.incidentalDocsPages?.includes(page),
  );
  const sources: RequiredDocsSources = Object.fromEntries(pages.map((page) => [page, null]));
  if (
    !pages.length ||
    decision.closeReason !== "implemented_on_main" ||
    decision.fixedRelease ||
    !/^[a-f0-9]{40}$/.test(mainSha)
  )
    return sources;
  const profile = repositoryProfileFor(repo);
  const files = new Map<string, string>();
  for (const { file, sha, repo: citedRepo } of decision.evidence) {
    if (
      citedRepo !== repo ||
      sha !== mainSha ||
      !file ||
      !/\.mdx?$/.test(file) ||
      file.includes("\0")
    )
      continue;
    const page = docsPageUrl(file, repo, profile);
    if (page && Object.hasOwn(sources, page)) files.set(file, page);
  }
  if (!files.size) return sources;
  const tree = readReviewGit(targetDir, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    mainSha,
    "--",
    ...files.keys(),
  ]);
  for (const record of tree?.toString("utf8").split("\0") ?? []) {
    const match = /^100(?:644|755) blob [0-9a-f]{40}\t([^\0]+)$/u.exec(record);
    const file = match?.[1];
    const page = file && files.get(file);
    if (file && page) sources[page] = file;
  }
  return sources;
}
