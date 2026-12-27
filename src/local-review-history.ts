import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { boolArg, stringArg, type Args } from "./clawsweeper-args.js";
import { isRangeAncestor, run } from "./clawsweeper-review-io.js";
import type { Item, ItemContext, PreviousClawSweeperReview } from "./clawsweeper-types.js";
import { sha256 } from "./content-hash.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  appendReviewHistoryCycle,
  parseReviewHistory,
  renderReviewHistorySection,
  reviewHistoryCycleFromCommentBody,
  reviewHistoryForReviewer,
  type ReviewHistoryCycle,
  type ReviewHistoryLedger,
} from "./review-history.js";
import { readBoundedReviewResult } from "./review-output-policy.js";

const MAX_SCOPES = 8;
const MAX_BYTES = 512 * 1024;

type HistoryStatus =
  | "loaded"
  | "disabled"
  | "not_enabled"
  | "no_match"
  | "unrelated"
  | "invalid"
  | "unavailable";

export function localHistoryDisabled(args: Args): boolean {
  return boolArg(args.no_local_history) || stringArg(args.output_retention, "").trim() === "none";
}

function readEntries(path: string): Map<string, string> {
  const file = lstatSync(path);
  if (file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0 || file.nlink !== 1) {
    throw new Error("Local history is not owner-only");
  }
  const entries = JSON.parse(readBoundedReviewResult(path, MAX_BYTES));
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_SCOPES ||
    !entries.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        /^[a-f0-9]{64}$/.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1] &&
        renderReviewHistorySection(parseReviewHistory(entry[1]), "local-history") === entry[1],
    )
  )
    throw new Error("Invalid local review history");
  return new Map(entries);
}

function acquireHistoryLock(lock: string): number {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      return openSync(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 50) throw error;
      Atomics.wait(wait, 0, 0, 10);
    }
  }
}

type HistoryUpdate = {
  key: string;
  previous: ReviewHistoryLedger;
  cycle: ReviewHistoryCycle;
  related?: ((sha: string) => boolean) | undefined;
};

function completedAt(cycle: ReviewHistoryCycle) {
  const time = Date.parse(cycle.reviewedAt);
  return Number.isFinite(time) ? time : -Infinity;
}

function mergeCycles(
  current: ReviewHistoryLedger,
  previous: ReviewHistoryLedger,
  cycle?: ReviewHistoryCycle,
): ReviewHistoryLedger {
  const [longer, other] =
    current.totalCompletedCycles >= previous.totalCompletedCycles
      ? [current, previous]
      : [previous, current];
  const omitted = longer.totalCompletedCycles - longer.cycles.length;
  const oldest = completedAt(longer.cycles[0]!);
  const additional = other.cycles.filter((c) => !omitted || completedAt(c) >= oldest);
  const ordered = [...longer.cycles, ...additional, ...(cycle ? [cycle] : [])].sort(
    (a, b) => completedAt(a) - completedAt(b),
  );
  return ordered.reduce<ReviewHistoryLedger>(appendReviewHistoryCycle, {
    cycles: [],
    totalCompletedCycles: omitted,
  });
}

function matchingCycles(
  ledger: ReviewHistoryLedger,
  matches: (sha: string) => boolean,
): ReviewHistoryLedger {
  const cycles = ledger.cycles.filter((cycle) => matches(cycle.sha));
  return cycles.length === ledger.cycles.length
    ? ledger
    : { cycles, totalCompletedCycles: cycles.length };
}

function updatedBody({ previous, cycle, related }: HistoryUpdate, stored?: string): string {
  const saved = parseReviewHistory(stored ?? "");
  const current = related ? matchingCycles(saved, related) : saved;
  const ledger = current.cycles.length
    ? mergeCycles(current, previous, cycle)
    : appendReviewHistoryCycle(previous, cycle);
  return renderReviewHistorySection(ledger, "local-history");
}

function saveEntries(path: string, changes: HistoryUpdate[], optedIn: boolean) {
  const lock = path + ".lock";
  const fd = acquireHistoryLock(lock);
  let committed = false;
  try {
    try {
      const present = existsSync(path);
      if (!optedIn && !present) return;
      const current = present ? readEntries(path) : new Map<string, string>();
      for (const update of changes) {
        const body = updatedBody(update, current.get(update.key));
        current.delete(update.key);
        current.set(update.key, body);
      }
      const data = JSON.stringify([...current].slice(-MAX_SCOPES));
      if (Buffer.byteLength(data) > MAX_BYTES)
        throw new Error("Local history exceeded its byte limit");
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(lock, path);
    committed = true;
  } finally {
    if (!committed) rmSync(lock, { force: true });
  }
}

export function openLocalHistory(args: Args, checkout: string) {
  let path: string | undefined;
  let status: HistoryStatus = "disabled";
  let entries = new Map<string, string>();
  const optedIn = boolArg(args.local_history);
  if (!localHistoryDisabled(args)) {
    try {
      const file = join(
        run("git", ["rev-parse", "--absolute-git-dir"], { cwd: checkout }),
        "clawsweeper-local-history.json",
      );
      const present = existsSync(file);
      if (!present && !optedIn) status = "not_enabled";
      else if (os.platform() === "win32") {
        console.error(
          "[review] Compact history unavailable on Windows: owner-only access cannot be verified. Use a private POSIX checkout or --no-local-history. Secure or remove any previously saved history.",
        );
        status = "unavailable";
      } else {
        if (present) {
          status = "invalid";
          entries = readEntries(file);
        }
        path = file;
        status = "no_match";
      }
    } catch {
      if (status === "invalid") {
        console.error(
          "[review] Compact history is invalid or not private. Restore owner-only access or back up and move the ledger aside, then retry --local-history.",
        );
      } else status = "unavailable";
    }
  }
  const statuses = new Map<number, HistoryStatus>();
  const priorCycles = new Map<number, readonly ReviewHistoryCycle[]>();
  const changes: HistoryUpdate[] = [];
  return {
    statuses,
    priorCycles,
    load(options: {
      item: Item;
      context: ItemContext;
      extract: (body: string) => PreviousClawSweeperReview;
      range?: { baseSha: string; applies: (sha: string) => boolean };
      debugBody?: (() => string) | undefined;
    }) {
      const { item, context, range, extract, debugBody } = options;
      const key = sha256(
        JSON.stringify([item.repo.toLowerCase(), item.kind, item.number, range?.baseSha]),
      );
      let reason: HistoryStatus = status;
      let body = "";
      let previous: ReviewHistoryLedger = { cycles: [], totalCompletedCycles: 0 };
      let mergedBody = "";
      let acceptedDebugBody: string | undefined;
      const ancestry = new Map<string, boolean>();
      const applies = (sha: string) => {
        if (!range) return true;
        if (!ancestry.has(sha)) ancestry.set(sha, range.applies(sha));
        return ancestry.get(sha)!;
      };
      let compact = entries.get(key);
      if (compact && range) {
        const visible = matchingCycles(parseReviewHistory(compact), applies);
        compact = renderReviewHistorySection(visible, "local-history");
        if (!compact) reason = "unrelated";
      }
      for (const read of [() => compact, debugBody]) {
        if (status === "disabled") break;
        const candidate = read?.();
        if (!candidate) continue;
        const prior = extract(candidate);
        const sha = prior.reviewedSha ?? "";
        if (!prior.completedReviewCycles || !/^[a-f0-9]{40}$/i.test(sha)) {
          if (!body) reason = "invalid";
          continue;
        }
        if (!applies(sha)) {
          if (!body) reason = "unrelated";
          continue;
        }
        if (read === debugBody) acceptedDebugBody = candidate;
        const ledger = appendReviewHistoryCycle(
          parseReviewHistory(candidate),
          reviewHistoryCycleFromCommentBody(candidate),
        );
        let selected = prior;
        if (body) {
          previous = mergeCycles(previous, ledger);
          mergedBody = renderReviewHistorySection(previous, "local-history");
          const latest = previous.cycles.at(-1)!;
          if (
            latest.sha === sha &&
            latest.reviewedAt === prior.coverage.completedCycle?.reviewedAt
          ) {
            body = candidate;
            const earlier = {
              cycles: previous.cycles.slice(0, -1),
              totalCompletedCycles: previous.totalCompletedCycles - 1,
            };
            const projection = reviewHistoryForReviewer(
              renderReviewHistorySection(earlier, "local-history"),
            );
            prior.earlierReviewCycles = projection.ledger.cycles;
            prior.completedReviewCycles = previous.totalCompletedCycles;
            prior.coverage.history = projection.coverage;
          } else selected = extract(mergedBody);
        } else {
          previous = ledger;
          body = candidate;
        }
        if (!selected.status) selected.status = previous.cycles.at(-1)!.verdict;
        context.previousClawSweeperReview = selected;
        reason = "loaded";
      }
      if (debugBody && reason === "not_enabled") reason = "no_match";
      statuses.set(item.number, reason);
      priorCycles.set(item.number, previous.cycles);
      const hint =
        reason === "not_enabled" && os.platform() !== "win32"
          ? " (to save finding titles, use --local-history on your next review)"
          : "";
      console.error(`[review] #${item.number} local-history=${reason}${hint}`);
      return {
        body,
        historyBody: mergedBody || body,
        acceptedDebugBody,
        stage: path
          ? (comment: string, report: string) => {
              const cycle = reviewHistoryCycleFromCommentBody(comment);
              if (!cycle) return;
              if (item.kind === "issue") {
                cycle.sha = frontMatterValue(report, "main_sha") ?? "unknown";
                cycle.reviewedAt = frontMatterValue(report, "reviewed_at") ?? "unknown";
              }
              if (!/^[a-f0-9]{40}$/i.test(cycle.sha)) return;
              const related = range
                ? (sha: string) => applies(sha) || isRangeAncestor(checkout, cycle.sha, sha)
                : undefined;
              const update = { key, previous, cycle, related };
              entries.set(key, updatedBody(update));
              changes.push(update);
            }
          : undefined,
      };
    },
    save() {
      if (!path || !changes.length) return;
      try {
        saveEntries(path, changes, optedIn);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        const reason =
          code === "EEXIST"
            ? "history is locked"
            : ["EACCES", "EPERM", "EROFS"].includes(code)
              ? "permission denied or read-only storage"
              : ["ENOSPC", "EDQUOT"].includes(code)
                ? "storage is full"
                : "storage unavailable or invalid";
        console.error(
          `[review] The review result is available, but local history could not be saved (${reason}). Retry --local-history from a writable private checkout.`,
        );
      }
    },
  };
}
