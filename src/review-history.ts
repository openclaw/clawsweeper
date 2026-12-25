import type { Item, ItemContext } from "./clawsweeper-types.js";
import { asRecord } from "./value-coerce.js";
import { sha256 } from "./content-hash.js";
import {
  CODE_PASS_WITH_FAILED_CHECKS,
  htmlMarkerWithPrefix,
  markerAttribute,
} from "./clawsweeper-markdown.js";
import { clearInPlaceReviewStartStatus } from "./review-comment-markers.js";
import { reviewVersionFromTail } from "./review-version.js";

export interface ReviewHistoryCycle {
  reviewedAt: string;
  sha: string;
  verdict: string;
  findings: string[];
  findingLoss?: { omitted: number; shortened: number };
}

export interface ReviewHistoryLedger {
  cycles: ReviewHistoryCycle[];
  totalCompletedCycles: number;
}

export interface ReviewItemCoverage {
  status: "items" | "empty" | "not_published" | "unrecognized" | "truncated" | "unavailable";
  recognizedItems: number;
  retainedItems: number;
  omittedItems: number;
  truncatedItems: number;
  originalCounts?: "unknown";
  itemLimit: number;
  textLimit: number;
}

export function boundedReviewItems(
  items: string[],
  status: ReviewItemCoverage["status"],
  itemLimit: number,
  textLimit: number,
): { items: string[]; coverage: ReviewItemCoverage } {
  const retained = items.slice(0, itemLimit);
  const truncatedItems = retained.filter((item) => item.length > textLimit).length;
  const omittedItems = items.length - retained.length;
  return {
    items: retained.map((item) => truncateReviewText(item, textLimit)),
    coverage: {
      status:
        status === "unrecognized" ? status : omittedItems || truncatedItems ? "truncated" : status,
      recognizedItems: items.length,
      retainedItems: retained.length,
      omittedItems,
      truncatedItems,
      itemLimit,
      textLimit,
    },
  };
}

function truncateReviewText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

interface ParsedReviewHistory {
  ledger: ReviewHistoryLedger;
  start: number;
  end: number;
}

export const MAX_REVIEW_HISTORY_CYCLES = 8;
const LEGACY_FINDING_LIMIT = 6;
const MAX_CYCLE_FINDINGS = 16;
const MAX_HISTORY_FIELD_CHARS = 160;
const REVIEW_CONTROL_MARKER_PREFIX = "<!-- clawsweeper-";
const REVIEW_CONTROL_MARKER_PATTERN = /<!--(?=\s*clawsweeper-)/gi;
const REVIEW_HISTORY_MARKER_PREFIX = `${REVIEW_CONTROL_MARKER_PREFIX}review-history `;
const HISTORY_LINE_PREFIX = "- reviewed ";
const HISTORY_FIELD_SEPARATOR = " :: ";
const HISTORY_FINDING_SEPARATOR = " | ";
const FINDING_BUDGET =
  LEGACY_FINDING_LIMIT * (MAX_HISTORY_FIELD_CHARS + HISTORY_FINDING_SEPARATOR.length);
const REVIEW_START_PLACEHOLDER = "ClawSweeper status: review started.";
const FAILED_REVIEW_VERDICT = "did not complete due to Codex infrastructure failure.";
const VERDICT_LINE_PATTERN = /^(?:Codex|ClawSweeper) review: (.+)$/;
const DETAILED_FINDING_PATTERN = /^- \*\*\[(P[0-3])\] (.+?):\*\*/;
const SUMMARY_FINDING_PATTERN = /^- \[(P[0-3])\] (.+)$/;
const HISTORY_HEAD_PATTERN = /^(.+) sha (\S+)$/;

function sanitizeHistoryField(value: string, local = false): string {
  const collapsed = value
    .replace(/\s+/g, " ")
    .replace(local ? /(?<=\s)::(?=\s|$)/g : /:{2,}/g, ":")
    .replaceAll("|", "/")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .trim();
  return collapsed.length > MAX_HISTORY_FIELD_CHARS
    ? `${collapsed.slice(0, MAX_HISTORY_FIELD_CHARS - 3)}...`
    : collapsed;
}

export function boundedFindings(items: string[], status: ReviewItemCoverage["status"]) {
  const candidates = items.map((text, index) => ({
    text,
    index,
    priority: Number(text.match(/^\[P([0-3])\]/)?.[1] ?? 4),
  }));
  let remaining = FINDING_BUDGET;
  const selected = [];
  for (const candidate of candidates.sort((a, b) => a.priority - b.priority)) {
    if (selected.length === MAX_CYCLE_FINDINGS) break;
    const size =
      Math.min(candidate.text.length, MAX_HISTORY_FIELD_CHARS) + HISTORY_FINDING_SEPARATOR.length;
    if (size > remaining) continue;
    remaining -= size;
    selected.push(candidate);
  }
  const result = boundedReviewItems(
    selected.sort((a, b) => a.index - b.index).map((entry) => entry.text),
    status,
    MAX_CYCLE_FINDINGS,
    MAX_HISTORY_FIELD_CHARS,
  );
  result.coverage.recognizedItems = items.length;
  result.coverage.omittedItems = items.length - selected.length;
  if (result.coverage.omittedItems && status !== "unrecognized")
    result.coverage.status = "truncated";
  return result;
}

function historyFindings(items: string[]) {
  const { items: findings, coverage } = boundedFindings(items, "items");
  const omitted = coverage.omittedItems;
  const shortened = coverage.truncatedItems;
  return { findings, ...(omitted || shortened ? { findingLoss: { omitted, shortened } } : {}) };
}

function reviewHistoryLine(cycle: ReviewHistoryCycle, local: boolean): string {
  const findings = cycle.findings.length
    ? cycle.findings
        .map((finding) => sanitizeHistoryField(finding, local))
        .filter(Boolean)
        .join(HISTORY_FINDING_SEPARATOR)
    : "none";
  const reviewedAt = sanitizeHistoryField(cycle.reviewedAt) || "unknown";
  const sha = sanitizeHistoryField(cycle.sha).split(" ", 1)[0] || "unknown";
  const verdict = sanitizeHistoryField(cycle.verdict) || "unknown";
  return [`${HISTORY_LINE_PREFIX}${reviewedAt} sha ${sha}`, verdict, findings || "none"].join(
    HISTORY_FIELD_SEPARATOR,
  );
}

export function renderReviewHistorySection(
  ledger: ReviewHistoryLedger,
  destination?: "local-history" | "publication",
): string {
  if (!ledger.cycles.length) return "";
  const cycles = ledger.cycles
    .slice(-MAX_REVIEW_HISTORY_CYCLES)
    .map((cycle) => ({ ...cycle, ...historyFindings(cycle.findings) }));
  const loss = cycles.some((cycle) => cycle.findingLoss)
    ? " loss=" +
      cycles
        .map(({ findingLoss }) =>
          findingLoss ? [findingLoss.omitted, findingLoss.shortened].join(":") : "-",
        )
        .join(",")
    : "";
  const totalCompletedCycles = Math.max(ledger.totalCompletedCycles, cycles.length);
  const noun = totalCompletedCycles === 1 ? "cycle" : "cycles";
  const retainedSuffix =
    totalCompletedCycles > cycles.length ? `; latest ${cycles.length} shown` : "";
  return [
    "<details>",
    `<summary>Review history (${totalCompletedCycles} earlier review ${noun}${retainedSuffix})</summary>`,
    "",
    `${REVIEW_HISTORY_MARKER_PREFIX}v=1 total=${totalCompletedCycles}${loss} -->`,
    ...cycles.map((cycle) => reviewHistoryLine(cycle, destination === "local-history")),
    "",
    "</details>",
  ].join("\n");
}

export function neutralizeReviewControlMarkers(value: string): string {
  // Model-authored review text shares the durable comment with this ledger.
  // Keep lookalike markers inert so only locally rendered controls become state.
  return value.replace(REVIEW_CONTROL_MARKER_PATTERN, "‹!--");
}

function parseReviewHistoryLine(line: string): ReviewHistoryCycle | null {
  const fields = line.slice(HISTORY_LINE_PREFIX.length).split(HISTORY_FIELD_SEPARATOR);
  if (fields.length !== 3) return null;
  const head = fields[0]?.match(HISTORY_HEAD_PATTERN);
  if (!head?.[1] || !head[2]) return null;
  const verdict = fields[1]?.trim();
  if (!verdict) return null;
  const findingsField = fields[2]?.trim() ?? "";
  const findings =
    !findingsField || findingsField === "none"
      ? []
      : findingsField
          .split(HISTORY_FINDING_SEPARATOR)
          .map((finding) => finding.trim())
          .filter(Boolean);
  return { reviewedAt: head[1].trim(), sha: head[2], verdict, findings };
}

function parseReviewHistoryAt(body: string, markerIndex: number): ParsedReviewHistory | null {
  const markerEnd = body.indexOf("-->", markerIndex + REVIEW_HISTORY_MARKER_PREFIX.length);
  if (markerEnd < 0) return null;
  const marker = body.slice(markerIndex + 4, markerEnd).trim();
  const attributes = new Map<string, string>();
  for (const token of marker.split(/\s+/).slice(1)) {
    const separator = token.indexOf("=");
    if (separator <= 0) continue;
    attributes.set(token.slice(0, separator), token.slice(separator + 1));
  }
  const totalValue = attributes.get("total") ?? "";
  if (attributes.get("v") !== "1" || !/^\d+$/.test(totalValue)) {
    return null;
  }
  const parsedTotal = Number(totalValue);
  if (!Number.isSafeInteger(parsedTotal)) {
    return null;
  }

  const detailsStart = body.lastIndexOf("<details>", markerIndex);
  if (detailsStart < 0) return null;
  const summary = body.slice(detailsStart, markerIndex);
  const detailsEnd = body.indexOf("</details>", markerEnd + 3);
  if (detailsEnd < 0) return null;
  const historyBody = body.slice(markerEnd + 3, detailsEnd);
  if (!/^\r?\n[\s\S]*\r?\n\r?\n$/.test(historyBody)) return null;
  const lines = historyBody.split(/\r?\n/).slice(1, -2);
  if (!lines.length || lines.length > MAX_REVIEW_HISTORY_CYCLES) return null;
  const cycles: ReviewHistoryCycle[] = [];
  for (const line of lines) {
    if (!line.startsWith(HISTORY_LINE_PREFIX)) return null;
    const cycle = parseReviewHistoryLine(line);
    if (!cycle) return null;
    cycles.push(cycle);
  }
  const loss = attributes.get("loss")?.split(",");
  if (loss?.length === cycles.length) {
    for (const [index, cycle] of cycles.entries()) {
      const counts = loss[index]?.match(/^(\d{1,9}):(\d{1,2})$/);
      if (counts && Number(counts[2]) <= cycle.findings.length) {
        cycle.findingLoss = { omitted: Number(counts[1]), shortened: Number(counts[2]) };
      }
    }
  }
  if (parsedTotal < cycles.length) return null;
  const noun = parsedTotal === 1 ? "cycle" : "cycles";
  const retainedSuffix = parsedTotal > cycles.length ? `; latest ${cycles.length} shown` : "";
  const expectedSummary = [
    "<details>",
    `<summary>Review history (${parsedTotal} earlier review ${noun}${retainedSuffix})</summary>`,
    "",
    "",
  ].join("\n");
  if (summary.replaceAll("\r\n", "\n") !== expectedSummary) return null;
  return {
    ledger: {
      cycles,
      totalCompletedCycles: parsedTotal,
    },
    start: detailsStart,
    end: detailsEnd + "</details>".length,
  };
}

function latestParsedReviewHistory(body: string): ParsedReviewHistory | null {
  let searchFrom = body.length;
  while (searchFrom > 0) {
    const markerIndex = body.lastIndexOf(REVIEW_HISTORY_MARKER_PREFIX, searchFrom - 1);
    if (markerIndex < 0) break;
    const parsed = parseReviewHistoryAt(body, markerIndex);
    if (parsed) return parsed;
    searchFrom = markerIndex;
  }
  return null;
}

export function parseReviewHistory(body: string): ReviewHistoryLedger {
  const parsed = latestParsedReviewHistory(body);
  if (parsed) return parsed.ledger;
  return { cycles: [], totalCompletedCycles: 0 };
}

export function reviewHistoryForReviewer(body: string) {
  const lines = body.split(/\r?\n/);
  const fenced = fencedLineStates(lines);
  const unfenced = lines.map((line, index) => (fenced[index] ? "" : line)).join("\n");
  const parsed = latestParsedReviewHistory(unfenced);
  const remainder = parsed
    ? unfenced.slice(0, parsed.start) + unfenced.slice(parsed.end)
    : unfenced;
  const malformed = /<!--\s*clawsweeper-review-history\b|<summary>Review history\b/i.test(
    remainder,
  );
  const ledger = parsed?.ledger ?? { cycles: [], totalCompletedCycles: 0 };
  const omittedCycles =
    parsed && !malformed ? ledger.totalCompletedCycles - ledger.cycles.length : null;
  const cappedFindings = ledger.cycles.some(
    (cycle) =>
      cycle.findings.length === LEGACY_FINDING_LIMIT ||
      cycle.findings.length >= MAX_CYCLE_FINDINGS ||
      cycle.findingLoss?.omitted,
  );
  const cappedText = ledger.cycles.some((cycle) =>
    [cycle.reviewedAt, cycle.sha, cycle.verdict, ...cycle.findings].some(
      (text) => text.length >= MAX_HISTORY_FIELD_CHARS || text.endsWith("..."),
    ),
  );
  return {
    ledger: {
      ...ledger,
      cycles: ledger.cycles.map((cycle) => ({
        reviewedAt: truncateReviewText(cycle.reviewedAt, MAX_HISTORY_FIELD_CHARS),
        sha: truncateReviewText(cycle.sha, MAX_HISTORY_FIELD_CHARS),
        verdict: truncateReviewText(cycle.verdict, MAX_HISTORY_FIELD_CHARS),
        ...(cycle.findingLoss ? { findingLoss: cycle.findingLoss } : {}),
        ...historyFindings(cycle.findings),
      })),
    },
    coverage: {
      status: malformed
        ? "malformed"
        : !parsed
          ? "absent"
          : omittedCycles
            ? "truncated"
            : "recognized",
      retainedCycles: ledger.cycles.length,
      lifetimeCycles: parsed && !malformed ? ledger.totalCompletedCycles : null,
      omittedCycles,
      content: "bounded_finding_titles_only",
      rankUpMoves: "not_retained",
      risks: "not_retained",
      findingLimit: MAX_CYCLE_FINDINGS,
      fieldLimit: MAX_HISTORY_FIELD_CHARS,
      legacyFindingLimit: LEGACY_FINDING_LIMIT,
      itemAndTextCompleteness: "unknown",
      atFindingCap: cappedFindings,
      textMayBeTruncated: cappedText,
    },
  };
}

const FINDING_MENTION =
  /\b(cs-[0-9a-f]{16})\b(?:[ :\t]+(resolved|disputed|superseded|unresolved|regression|evidence)\b)?/g;

function findingScope(repo: string, kind: Item["kind"], number: number, base: unknown) {
  return [repo.toLowerCase(), kind, number, number === 0 ? base : undefined];
}

function findingReferences(scope: readonly unknown[], cycle: unknown, findings: unknown) {
  const { sha, reviewedAt } = asRecord(cycle);
  const occurrences = new Map<string, number>();
  if (!Array.isArray(findings)) return [];
  return findings.slice(0, MAX_CYCLE_FINDINGS).map((finding) => {
    const { priority, title } = asRecord(finding);
    const text = typeof finding === "string" ? finding : "[" + priority + "] " + title;
    if (
      typeof sha !== "string" ||
      !/^[a-f0-9]{40}$/i.test(sha) ||
      typeof reviewedAt !== "string" ||
      !Number.isFinite(Date.parse(reviewedAt)) ||
      !/^\[P[0-3]\] .+/.test(text)
    )
      return null;
    const key = sanitizeHistoryField(text);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    return (
      "cs-" + sha256(JSON.stringify([...scope, sha, reviewedAt, key, occurrence])).slice(0, 16)
    );
  });
}

export function publicationRecheckPriority(
  cycles: readonly ReviewHistoryCycle[],
  repo: string,
  number: number,
  base: string | undefined,
) {
  const scope = findingScope(repo, "pull_request", number, base);
  const retained = new Set(
    cycles.flatMap((cycle) => findingReferences(scope, cycle, cycle.findings)),
  );
  const seen = new Set<string>();
  return (entry: { label: string; detail: string }) => {
    let priority: "supporting" | "other" | "retained" = "supporting";
    for (const text of [entry.label, entry.detail]) {
      for (const [, ref, claim] of text.matchAll(FINDING_MENTION)) {
        if (!ref || !claim) continue;
        if (priority === "supporting") priority = "other";
        const key = ref + ":" + claim;
        if (!retained.has(ref) || seen.has(key)) continue;
        seen.add(key);
        priority = "retained";
      }
    }
    return priority;
  };
}

function findingMentionIndex() {
  type Mention = { ref: string; source: string; claim: string };
  const seen = new Set<string>();
  const outcomes: Mention[] = [];
  const bare: Mention[] = [];
  return {
    add(ref: string, source: string, claim = "unknown") {
      const key = source + ":" + ref + ":" + claim;
      if (seen.has(key)) return;
      seen.add(key);
      const group = claim === "unknown" ? bare : outcomes;
      if (group.length < MAX_CYCLE_FINDINGS) group.push({ ref, source, claim });
    },
    result() {
      const mentions = [...outcomes, ...bare].slice(0, MAX_CYCLE_FINDINGS);
      return { mentions, omittedMentions: seen.size - mentions.length };
    },
  };
}

export function findingEvidenceCandidates(body: string) {
  const lines = body.split(/\r?\n/);
  const fenced = fencedLineStates(lines);
  const section = lines.findIndex((line, i) => !fenced[i] && line === "### Evidence");
  if (section < 0) return undefined;
  let inList = false;
  const candidates: string[] = [];
  for (let i = section + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenced[i]) {
      if (inList) break;
      continue;
    }
    if (/^(?:#{1,6}\s|<\/?details>|<!--)/.test(line)) break;
    if (!inList) {
      inList = line === "What I checked:";
      continue;
    }
    if (!line.trim()) continue;
    if (!line.startsWith("- ")) break;
    for (const [, ref, claim] of line.matchAll(FINDING_MENTION)) {
      candidates.push(claim ? ref + " " + claim : ref!);
    }
  }
  return candidates.length ? candidates : undefined;
}

export function findingReconciliation(
  item: Item,
  context: Partial<ItemContext>,
  additionalPrompt = "",
) {
  const previous = asRecord(context.previousClawSweeperReview);
  const completed = asRecord(previous.coverage).completedCycle;
  const scope = findingScope(
    item.repo,
    item.kind,
    item.number,
    asRecord(asRecord(context.pullRequest).base).sha,
  );
  const latest = findingReferences(scope, completed, previous.findings);
  const earlier = Array.isArray(previous.earlierReviewCycles)
    ? previous.earlierReviewCycles
        .slice(-MAX_REVIEW_HISTORY_CYCLES)
        .map((cycle) => findingReferences(scope, cycle, asRecord(cycle).findings))
    : [];
  if (!latest.length && !earlier.some((row) => row.length)) return undefined;
  const refs = new Set([...latest, ...earlier.flat()]);
  const mentions = findingMentionIndex();
  function index(value: unknown, source: string) {
    const { body, bodyCoverage } = asRecord(value);
    const excerpts = asRecord(bodyCoverage).excerpts;
    const parts = [body, ...(Array.isArray(excerpts) ? excerpts.map((e) => asRecord(e).text) : [])];
    for (const part of parts) {
      if (typeof part !== "string") continue;
      for (const match of part.matchAll(FINDING_MENTION)) {
        const ref = match[1]!;
        if (!refs.has(ref)) continue;
        mentions.add(ref, source, match[2]);
      }
    }
  }
  index({ body: additionalPrompt }, "Maintainer Request");
  index(context.issue, "issue");
  index(context.pullRequest, "pullRequest");
  for (const key of ["comments", "pullReviewComments"] as const) {
    context[key]?.forEach((comment, i) => index(comment, key + "[" + i + "]"));
  }
  const evidence = findingMentionIndex();
  if (Array.isArray(previous.findingEvidenceCandidates)) {
    for (const candidate of previous.findingEvidenceCandidates) {
      if (typeof candidate !== "string") continue;
      const [ref, claim] = candidate.split(" ");
      if (!ref || !refs.has(ref)) continue;
      const source = "previousClawSweeperReview.findingEvidence";
      evidence.add(ref, source, claim);
      mentions.add(ref, source, claim);
    }
  }
  const retained = evidence.result();
  const findingEvidence = retained.mentions.length
    ? {
        mentions: retained.mentions.map(({ ref, claim }) =>
          claim === "unknown" ? ref : ref + " " + claim,
        ),
        omitted: retained.omittedMentions,
      }
    : undefined;
  return { latest, earlier, disposition: "unknown", ...mentions.result(), findingEvidence };
}

function reviewHistoryCycleKey(cycle: ReviewHistoryCycle): string {
  return `${cycle.reviewedAt}\u0000${cycle.sha}`;
}

export function appendReviewHistoryCycle(
  ledger: ReviewHistoryLedger,
  cycle: ReviewHistoryCycle | null,
): ReviewHistoryLedger {
  if (!cycle) {
    return { cycles: [...ledger.cycles], totalCompletedCycles: ledger.totalCompletedCycles };
  }
  const key = reviewHistoryCycleKey(cycle);
  if (ledger.cycles.some((entry) => reviewHistoryCycleKey(entry) === key)) {
    return { cycles: [...ledger.cycles], totalCompletedCycles: ledger.totalCompletedCycles };
  }
  return {
    cycles: [...ledger.cycles, cycle].slice(-MAX_REVIEW_HISTORY_CYCLES),
    totalCompletedCycles: ledger.totalCompletedCycles + 1,
  };
}

function hasNonStartedReviewStatusMarker(body: string): boolean {
  let searchFrom = 0;
  while (searchFrom < body.length) {
    const start = body.indexOf("<!--", searchFrom);
    if (start < 0) return false;
    const end = body.indexOf("-->", start + 4);
    if (end < 0) return false;
    searchFrom = end + 3;
    const marker = body
      .slice(start + 4, end)
      .trim()
      .toLowerCase();
    if (
      marker.startsWith("clawsweeper-review-status:") &&
      !marker.startsWith("clawsweeper-review-status:started")
    ) {
      return true;
    }
  }
  return false;
}

// Marks each line that is part of a fenced code block (including the delimiters) so
// fenced model output such as the Mermaid diagram cannot fake section markers.
function fencedLineStates(lines: readonly string[]): readonly boolean[] {
  let fence: string | null = null;
  return lines.map((raw) => {
    const trimmed = raw.trim();
    const delimiter = trimmed.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (delimiter) {
      if (!fence) {
        fence = delimiter;
      } else if (
        delimiter[0] === fence[0] &&
        delimiter.length >= fence.length &&
        trimmed.slice(delimiter.length).trim() === ""
      ) {
        fence = null;
      }
      return true;
    }
    return fence !== null;
  });
}

// Depth of nested <details> per line (fenced lines keep the surrounding depth) so
// collapsed agent details cannot be mistaken for top-level sections.
function detailsDepthStates(
  lines: readonly string[],
  fenced: readonly boolean[],
): readonly number[] {
  let depth = 0;
  return lines.map((raw, index) => {
    const trimmed = raw.trim();
    if (!fenced[index]) {
      if (/^<details(?:\s|>)/i.test(trimmed)) depth += 1;
      else if (/^<\/details>/i.test(trimmed)) depth = Math.max(0, depth - 1);
    }
    return depth;
  });
}

function reviewFindingLines(lines: readonly string[]): readonly string[] | null {
  const fenced = fencedLineStates(lines);
  const detailsDepth = detailsDepthStates(lines, fenced);
  const collect = (start: number, boundary: RegExp): string[] => {
    const section: string[] = [];
    for (let index = start; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (fenced[index]) continue;
      if (boundary.test(line.trim())) break;
      section.push(line);
    }
    return section;
  };
  let detailsStart = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!fenced[index] && (lines[index] ?? "").trim() === "Full review comments:") {
      detailsStart = index;
      break;
    }
  }
  if (detailsStart >= 0) {
    // Stop at later headings so subsequent detail subsections are never recorded as
    // current findings when the Overall correctness delimiter is absent.
    return collect(detailsStart + 1, /^(?:Overall correctness:|#{1,6}\s|<\/details>|<!--)/);
  }
  let summaryStart = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    // Stop permanently at the first top-level details boundary: renderer-owned
    // summary sections precede it, and collapsed model text could contain forged
    // closing tags that would otherwise re-enter top level.
    if (!fenced[index] && /^<details(?:\s|>)/i.test(trimmed)) break;
    if (
      !fenced[index] &&
      detailsDepth[index] === 0 &&
      ["**Review findings**", "## Findings"].includes(trimmed)
    ) {
      summaryStart = index;
      break;
    }
  }
  if (summaryStart < 0) return null;
  return collect(summaryStart + 1, /^(?:\*\*|#{1,6}\s|<details>|<\/details>|<!--)/);
}

function parsedFindingTitles(lines: readonly string[]): string[] {
  const detailed: string[] = [];
  const summary: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("- ") || line.startsWith(HISTORY_LINE_PREFIX)) continue;
    const detailedMatch = line.match(DETAILED_FINDING_PATTERN);
    if (detailedMatch?.[1] && detailedMatch[2]) {
      detailed.push(`[${detailedMatch[1]}] ${detailedMatch[2].trim()}`);
      continue;
    }
    const summaryMatch = line.match(SUMMARY_FINDING_PATTERN);
    if (summaryMatch?.[1] && summaryMatch[2]) {
      const rest = summaryMatch[2];
      const location = rest.lastIndexOf(" — `");
      const cut =
        location >= 0
          ? location
          : [rest.indexOf(" - "), rest.indexOf(" — ")]
              .filter((index) => index >= 0)
              .sort((left, right) => left - right)[0];
      const title = (cut === undefined ? rest : rest.slice(0, cut)).trim();
      if (title) summary.push(`[${summaryMatch[1]}] ${title}`);
    }
  }
  return detailed.length ? detailed : summary;
}

export function reviewFindingsForReviewer(body: string) {
  const lines = reviewFindingLines(body.split(/\r?\n/));
  const findings = parsedFindingTitles(lines ?? []);
  const empty = lines?.some((line) => /^(?:- )?none[.!]?$/i.test(line.trim()));
  const malformed = lines?.some(
    (line) =>
      line.startsWith("- ") &&
      !DETAILED_FINDING_PATTERN.test(line) &&
      !SUMMARY_FINDING_PATTERN.test(line) &&
      !/^- none[.!]?$/i.test(line),
  );
  return boundedFindings(
    findings,
    malformed
      ? "unrecognized"
      : findings.length
        ? "items"
        : empty
          ? "empty"
          : lines
            ? "unrecognized"
            : "not_published",
  );
}

export function reviewRankUpMovesForReviewer(body: string) {
  const lines = body.split(/\r?\n/);
  const fenced = fencedLineStates(lines);
  const start = lines.findIndex(
    (line, index) =>
      !fenced[index] &&
      /^(?:#{1,6}\s+(?:Rating guidance|Rank-up moves)|\*\*Rank-up moves\*\*|Rank-up moves:)\s*$/i.test(
        line,
      ),
  );
  const items: string[] = [];
  let unrecognized = false;
  if (start >= 0) {
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = (lines[index] ?? "").trim();
      if (fenced[index]) {
        unrecognized = true;
        continue;
      }
      if (/^(?:#{1,6}\s|\*\*[^*]+\*\*\s*$|<\/?details>|<!--)/.test(line)) break;
      if (
        !line ||
        line === "Optional improvements that raise the rating; they are not merge blockers." ||
        /^(?:- )?none[.!]?$/i.test(line)
      )
        continue;
      const item = line.match(/^-\s+(\S.*)$/)?.[1];
      if (item) items.push(item);
      else unrecognized = true;
    }
  }
  return boundedReviewItems(
    items,
    start < 0 ? "not_published" : unrecognized ? "unrecognized" : items.length ? "items" : "empty",
    6,
    600,
  );
}

export function reviewHistoryCycleFromCommentBody(body: string): ReviewHistoryCycle | null {
  body = clearInPlaceReviewStartStatus(body);
  if (
    !body.trim() ||
    body.includes(REVIEW_START_PLACEHOLDER) ||
    hasNonStartedReviewStatusMarker(body)
  ) {
    return null;
  }
  const lines = body.split(/\r?\n/);
  let verdict = body.startsWith(CODE_PASS_WITH_FAILED_CHECKS) ? "passed." : "";
  for (const line of lines) {
    if (verdict) break;
    verdict = line.trim().match(VERDICT_LINE_PATTERN)?.[1]?.trim() ?? "";
  }
  if (!verdict) return null;
  const freshnessIndex = verdict.toLowerCase().indexOf("_reviewed ");
  if (freshnessIndex >= 0) verdict = verdict.slice(0, freshnessIndex).trim();
  if (!verdict || verdict === FAILED_REVIEW_VERDICT) return null;
  const inlineReviewedAt = body.match(/_reviewed ([^_]+?)\.?_/i)?.[1]?.trim();
  const marker =
    htmlMarkerWithPrefix(body, "clawsweeper-verdict:") ??
    htmlMarkerWithPrefix(body, "clawsweeper-action:");
  const identity = body.match(/<!--\s*clawsweeper-review\s+item=([1-9]\d*)\s*-->\s*$/);
  const version = marker
    ? null
    : reviewVersionFromTail(body, identity ? Number(identity[1]) : undefined);
  const reviewedAt =
    markerAttribute(marker, "reviewed_at") ?? version?.reviewedAt ?? inlineReviewedAt ?? "unknown";
  const sha = markerAttribute(marker, "sha") ?? version?.headSha ?? "unknown";
  return {
    reviewedAt,
    sha,
    verdict,
    ...historyFindings(parsedFindingTitles(reviewFindingLines(lines) ?? [])),
  };
}
