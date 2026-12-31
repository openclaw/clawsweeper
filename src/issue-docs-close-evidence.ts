import type { Decision, ItemContext } from "./clawsweeper-types.js";
import { citedDocsPage } from "./clawsweeper-links.js";
import { readPinnedReviewFiles } from "./pr-review-evidence.js";
import { targetProfile } from "./repository-profiles.js";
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
  if (!pages.length || decision.closeReason !== "implemented_on_main" || decision.fixedRelease)
    return sources;
  const profile = targetProfile();
  const files = new Map<string, string>();
  for (const entry of decision.evidence) {
    const page = citedDocsPage(entry, repo, mainSha, profile);
    if (page && entry.file && Object.hasOwn(sources, page)) files.set(entry.file, page);
  }
  if (!files.size) return sources;
  for (const [file, mode] of readPinnedReviewFiles(targetDir, mainSha, files.keys())) {
    const page = files.get(file);
    if (page && (mode === "100644" || mode === "100755")) sources[page] = file;
  }
  return sources;
}
