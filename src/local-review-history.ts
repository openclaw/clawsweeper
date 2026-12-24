import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { boolArg, stringArg, type Args } from "./clawsweeper-args.js";
import { run } from "./clawsweeper-review-io.js";
import type { Item, ItemContext, PreviousClawSweeperReview } from "./clawsweeper-types.js";
import { sha256 } from "./content-hash.js";
import { frontMatterValue } from "./report-front-matter.js";
import {
  appendReviewHistoryCycle,
  parseReviewHistory,
  renderReviewHistorySection,
  reviewHistoryCycleFromCommentBody,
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
        renderReviewHistorySection(parseReviewHistory(entry[1])) === entry[1],
    )
  )
    throw new Error("Invalid local review history");
  return new Map(entries);
}

export function openLocalHistory(args: Args, checkout: string) {
  let path: string | undefined;
  let status: HistoryStatus = "disabled";
  let entries = new Map<string, string>();
  if (!localHistoryDisabled(args)) {
    try {
      const file = join(
        run("git", ["rev-parse", "--absolute-git-dir"], { cwd: checkout }),
        "clawsweeper-local-history.json",
      );
      if (existsSync(file)) {
        status = "invalid";
        entries = readEntries(file);
        path = file;
      } else if (boolArg(args.local_history)) {
        path = file;
      }
      status = path ? "no_match" : "not_enabled";
    } catch {
      if (status !== "invalid") status = "unavailable";
    }
  }
  const statuses = new Map<number, HistoryStatus>();
  let changed = false;
  return {
    statuses,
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
      let body = entries.get(key) ?? "";
      if (!body && debugBody && status !== "disabled") {
        body = debugBody();
        if (!body && status === "not_enabled") reason = "no_match";
      }
      if (body) {
        const prior = extract(body);
        const sha = prior.reviewedSha ?? "";
        if (
          !prior.completedReviewCycles ||
          (item.kind === "pull_request" && !/^[a-f0-9]{40}$/i.test(sha))
        ) {
          reason = "invalid";
          body = "";
        } else if (range && !range.applies(sha)) {
          reason = "unrelated";
          body = "";
        } else {
          const latest = parseReviewHistory(body).cycles.at(-1);
          if (latest && !prior.status) prior.status = latest.verdict;
          context.previousClawSweeperReview = prior;
          reason = "loaded";
        }
      }
      statuses.set(item.number, reason);
      console.error(
        `[review] #${item.number} local-history=${reason}${reason === "not_enabled" ? " (enable with --local-history)" : ""}`,
      );
      return {
        body,
        stage: path
          ? (comment: string, report: string) => {
              const cycle = reviewHistoryCycleFromCommentBody(comment);
              if (!cycle) return;
              if (item.kind === "issue") {
                cycle.sha = frontMatterValue(report, "main_sha") ?? "unknown";
                cycle.reviewedAt = frontMatterValue(report, "reviewed_at") ?? "unknown";
              }
              if (!/^[a-f0-9]{40}$/i.test(cycle.sha)) return;
              const previous = parseReviewHistory(body);
              const ledger = appendReviewHistoryCycle(previous, cycle);
              entries.delete(key);
              entries.set(key, renderReviewHistorySection(ledger));
              changed = true;
            }
          : undefined,
      };
    },
    save() {
      if (!path || !changed) return;
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        const data = JSON.stringify([...entries].slice(-MAX_SCOPES));
        if (Buffer.byteLength(data) > MAX_BYTES)
          throw new Error("Local history exceeded its byte limit");
        writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
      } catch {
        rmSync(temp, { force: true });
        console.error("[review] Local review history could not be saved.");
      }
    },
  };
}
