import {
  validateDirectReReviewIntake,
  type DirectReReviewDecision,
  type DirectReReviewIntake,
} from "../src/repair/direct-re-review-admission.ts";
import { sqlColumnNames, type DurableStorage } from "./durable-storage.ts";
import { exactReviewBaseDecisionFrom } from "./exact-review-decision.ts";

const COMMAND_INTAKE_TABLE = "exact_review_command_intakes";
const COMMAND_WATERMARK_TABLE = "exact_review_command_watermarks";
const COMMAND_RECEIPT_TABLE = "exact_review_command_receipts";
const ENQUEUED_COMMAND_TABLE = "exact_review_enqueued_commands";
const ITEM_REVISION_TABLE = "exact_review_item_revisions";
const COMMAND_INTAKE_LIMIT = 16;
const COMMAND_RETRY_BASE_MS = 15_000;
const COMMAND_RETRY_MAX_MS = 15 * 60_000;
export const EXACT_REVIEW_COMMAND_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

type SqlRow = Record<string, unknown>;

export type CommandIntakeStage = "verify_pending" | "enqueue_pending" | "effects_pending";

// GitHub decides which Markdown is literal. Compare its rendered content, keeping
// code whitespace and link targets; paragraph wrappers and breaks both separate lines.
export function renderedReReviewBody(html: string) {
  const tokens = /<!--[\s\S]*?-->|<(?:[^<>"']|"[^"]*"|'[^']*')+>|[^<]+|</g;
  // GitHub may regenerate fragment IDs for the same footnotes. Links to the
  // same local element compare by position; external destinations keep their URL.
  const ids = new Map<string, number>();
  if (html.includes(' id="')) {
    for (const [token] of html.matchAll(tokens)) {
      if (!/^<[a-z]/i.test(token)) continue;
      const id = / id="([^"]+)"/.exec(token)?.[1];
      if (id && !ids.has(id)) ids.set(id, ids.size);
    }
  }

  let comparison = "";
  let focus = "";
  let gap = "";
  let verbatim = 0;
  let mention = false;
  const append = (key: string, text: string) => {
    comparison += (comparison ? gap : "") + key;
    focus += (focus ? gap : "") + text;
    gap = "";
  };
  for (const [token] of html.matchAll(tokens)) {
    if (token.startsWith("<!--")) continue;
    const tag = /^<(\/?)([\w-]+)\b/.exec(token);
    if (!tag) {
      const text = verbatim ? token : token.replace(/[ \t\r\n]+/g, " ");
      if (!verbatim && text.startsWith(" ") && !gap) gap = " ";
      const value = verbatim ? text : text.replace(/^ | $/g, "");
      // GitHub's serializer escapes these characters in text nodes. Decode once for the reviewer.
      if (value)
        append(
          value,
          value.replace(
            /&(amp|lt|gt);/g,
            (_, name: string) => ({ amp: "&", lt: "<", gt: ">" })[name]!,
          ),
        );
      if (!verbatim && text.endsWith(" ") && !gap) gap = " ";
      continue;
    }
    const [, closing, name = ""] = tag;
    if (!verbatim && /^(?:<p(?: dir="auto")?>|<\/p>|<br\s*\/?>)$/.test(token)) {
      gap = "\n";
      continue;
    }
    const key = ids.size
      ? token.replace(/ (id|href)="([^"]*)"/g, (attr, name: string, value: string) => {
          const local = name === "id" ? value : value.startsWith("#") ? value.slice(1) : "";
          return ids.has(local) ? ` ${name}#${ids.get(local)}` : attr;
        })
      : token;
    let display = token;
    if (name === "pre" || name === "code") {
      if (name === "pre") display = closing ? "\n```" : "```\n";
      else display = verbatim > (closing ? 1 : 0) ? "" : "`";
      verbatim += closing ? -1 : 1;
    } else if (name === "a") {
      if (!closing) {
        mention = /\bclass="(?:[^"]*\s)?user-mention(?:\s[^"]*)?"/.test(token);
        display = "<a" + (token.match(/ (?:href|title)="[^"]*"/g) ?? []).join("") + ">";
      }
      if (mention) display = "";
    } else if (name === "span" && (verbatim || !/ title="/.test(token))) display = "";
    else if (
      /^(?:div|blockquote|li|ol|ul|h[1-6]|section|table|tr|td|th)$/.test(name) &&
      !/ (?:start|value|title)="/.test(token)
    )
      display = "\n";
    append(key, display);
  }
  return { comparison, focus: focus.trimEnd() };
}

export type VerifiedReReviewCommand = {
  decision: DirectReReviewDecision;
  renderedBodyDigest: string | null;
  trimmedBodyDigest: string;
};

export type ExactReviewCommandIntakeRecord = {
  intake: DirectReReviewIntake;
  stage: CommandIntakeStage;
  attempts: number;
  nextAttemptAt: number;
  admittedAt: number;
  verifiedDecision?: DirectReReviewDecision;
};

export type ExactReviewCommandAdmission =
  | {
      accepted: true;
      deduped: boolean;
      commandVersionId: string;
    }
  | {
      accepted: false;
      reason: string;
      commandVersionId: string;
    };

export class ExactReviewCommandIntakeStore {
  private readonly storage: DurableStorage;

  constructor(storage: DurableStorage) {
    this.storage = storage;
  }

  ensureSchemaSync() {
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${COMMAND_INTAKE_TABLE} (
         command_version_id TEXT PRIMARY KEY,
         source_comment_key TEXT NOT NULL,
         source_updated_at INTEGER NOT NULL,
         record_json TEXT NOT NULL,
         next_attempt_at INTEGER NOT NULL
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_command_intakes_due
         ON ${COMMAND_INTAKE_TABLE} (next_attempt_at, command_version_id)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${COMMAND_WATERMARK_TABLE} (
         source_comment_key TEXT PRIMARY KEY,
         source_updated_at INTEGER NOT NULL,
         command_version_id TEXT NOT NULL,
         body_digest TEXT NOT NULL
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${COMMAND_RECEIPT_TABLE} (
         command_version_id TEXT PRIMARY KEY,
         source_comment_key TEXT NOT NULL,
         outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'completed', 'rejected', 'superseded')),
         observed_at INTEGER NOT NULL,
         detail TEXT
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_command_receipts_terminal_observed
         ON ${COMMAND_RECEIPT_TABLE} (outcome, observed_at, command_version_id)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${ENQUEUED_COMMAND_TABLE} (
         source_comment_key TEXT PRIMARY KEY,
         command_version_id TEXT NOT NULL UNIQUE REFERENCES ${COMMAND_RECEIPT_TABLE}(command_version_id) ON DELETE CASCADE,
         raw_body_digest TEXT NOT NULL,
         trimmed_body_digest TEXT NOT NULL,
         rendered_body_digest TEXT,
         status_marker TEXT NOT NULL,
         status_comment_id INTEGER
       ) STRICT`,
    );
    if (!sqlColumnNames(this.storage, ENQUEUED_COMMAND_TABLE).has("rendered_body_digest")) {
      this.storage.sql.exec(
        `ALTER TABLE ${ENQUEUED_COMMAND_TABLE} ADD COLUMN rendered_body_digest TEXT`,
      );
    }
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${ITEM_REVISION_TABLE} (
         item_key TEXT PRIMARY KEY,
         last_revision INTEGER NOT NULL CHECK (last_revision >= 0)
       ) STRICT`,
    );
  }

  admit(value: unknown, now: number): ExactReviewCommandAdmission | null {
    const intake = validateDirectReReviewIntake(value);
    if (!intake || !exactReviewBaseDecisionFrom(intake.decision)) return null;
    const sourceUpdatedAt = Date.parse(intake.sourceCommentUpdatedAt);
    const sourceCommentKey = commandSourceCommentKey(intake.decision);
    return this.storage.transactionSync(() => {
      const receipt = firstRow(
        this.storage.sql.exec(
          `SELECT outcome, detail FROM ${COMMAND_RECEIPT_TABLE}
            WHERE command_version_id = ?`,
          intake.commandVersionId,
        ),
      );
      if (receipt) {
        const outcome = String(receipt.outcome || "");
        if (outcome === "rejected" || outcome === "superseded") {
          return {
            accepted: false,
            reason: String(receipt.detail || outcome),
            commandVersionId: intake.commandVersionId,
          };
        }
        return {
          accepted: true,
          deduped: true,
          commandVersionId: intake.commandVersionId,
        };
      }

      const watermark = firstRow(
        this.storage.sql.exec(
          `SELECT source_updated_at, command_version_id FROM ${COMMAND_WATERMARK_TABLE}
            WHERE source_comment_key = ?`,
          sourceCommentKey,
        ),
      );
      const watermarkUpdatedAt = Number(watermark?.source_updated_at);
      const sameWatermarkVersion =
        watermark?.command_version_id === intake.commandVersionId &&
        watermarkUpdatedAt === sourceUpdatedAt;
      if (watermark && (watermarkUpdatedAt > sourceUpdatedAt || sameWatermarkVersion)) {
        const reason = sameWatermarkVersion
          ? "semantic command version already observed"
          : "older comment version";
        this.storage.sql.exec(
          `INSERT OR IGNORE INTO ${COMMAND_RECEIPT_TABLE}
             (command_version_id, source_comment_key, outcome, observed_at, detail)
           VALUES (?, ?, 'rejected', ?, ?)`,
          intake.commandVersionId,
          sourceCommentKey,
          now,
          reason === "older comment version" ? "older_comment_version" : "already_observed",
        );
        return { accepted: false, reason, commandVersionId: intake.commandVersionId };
      }

      if (watermark && watermarkUpdatedAt < sourceUpdatedAt) {
        this.storage.sql.exec(
          `UPDATE ${COMMAND_RECEIPT_TABLE}
              SET outcome = 'superseded', observed_at = ?, detail = 'newer_comment_version'
            WHERE source_comment_key = ? AND outcome = 'pending'`,
          now,
          sourceCommentKey,
        );
        this.storage.sql.exec(
          `DELETE FROM ${COMMAND_INTAKE_TABLE} WHERE source_comment_key = ?`,
          sourceCommentKey,
        );
      }

      const record: ExactReviewCommandIntakeRecord = {
        intake,
        stage: "verify_pending",
        attempts: 0,
        nextAttemptAt: now,
        admittedAt: now,
      };
      this.storage.sql.exec(
        `INSERT INTO ${COMMAND_WATERMARK_TABLE}
           (source_comment_key, source_updated_at, command_version_id, body_digest)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_comment_key) DO UPDATE SET
           source_updated_at = CASE
             WHEN excluded.source_updated_at > source_updated_at
             THEN excluded.source_updated_at ELSE source_updated_at END,
           command_version_id = CASE
             WHEN excluded.source_updated_at > source_updated_at
             THEN excluded.command_version_id ELSE command_version_id END,
           body_digest = CASE
             WHEN excluded.source_updated_at > source_updated_at
             THEN excluded.body_digest ELSE body_digest END`,
        sourceCommentKey,
        sourceUpdatedAt,
        intake.commandVersionId,
        intake.commandBodyDigest,
      );
      this.storage.sql.exec(
        `INSERT INTO ${COMMAND_RECEIPT_TABLE}
           (command_version_id, source_comment_key, outcome, observed_at)
         VALUES (?, ?, 'pending', ?)`,
        intake.commandVersionId,
        sourceCommentKey,
        now,
      );
      this.storage.sql.exec(
        `INSERT INTO ${COMMAND_INTAKE_TABLE}
           (command_version_id, source_comment_key, source_updated_at, record_json, next_attempt_at)
         VALUES (?, ?, ?, ?, ?)`,
        intake.commandVersionId,
        sourceCommentKey,
        sourceUpdatedAt,
        JSON.stringify(record),
        now,
      );
      return {
        accepted: true,
        deduped: false,
        commandVersionId: intake.commandVersionId,
      };
    });
  }

  due(now: number): ExactReviewCommandIntakeRecord[] {
    return Array.from(
      this.storage.sql.exec(
        `SELECT record_json FROM ${COMMAND_INTAKE_TABLE}
          WHERE next_attempt_at <= ? ORDER BY next_attempt_at, command_version_id
          LIMIT ${COMMAND_INTAKE_LIMIT}`,
        now,
      ),
      (row) => parseRecord(row.record_json),
    ).filter((record): record is ExactReviewCommandIntakeRecord => record !== null);
  }

  isCurrent(record: ExactReviewCommandIntakeRecord) {
    const watermark = firstRow(
      this.storage.sql.exec(
        `SELECT source_updated_at, command_version_id FROM ${COMMAND_WATERMARK_TABLE}
          WHERE source_comment_key = ?`,
        commandSourceCommentKey(record.intake.decision),
      ),
    );
    const timestampMatches =
      Number(watermark?.source_updated_at) === Date.parse(record.intake.sourceCommentUpdatedAt);
    return (
      timestampMatches &&
      (record.stage === "verify_pending" ||
        watermark?.command_version_id === record.intake.commandVersionId)
    );
  }

  markVerified(record: ExactReviewCommandIntakeRecord, now: number) {
    const sourceCommentKey = commandSourceCommentKey(record.intake.decision);
    const sourceUpdatedAt = Date.parse(record.intake.sourceCommentUpdatedAt);
    return this.storage.transactionSync(() => {
      const watermark = firstRow(
        this.storage.sql.exec(
          `SELECT source_updated_at FROM ${COMMAND_WATERMARK_TABLE}
            WHERE source_comment_key = ?`,
          sourceCommentKey,
        ),
      );
      if (Number(watermark?.source_updated_at) > sourceUpdatedAt) return false;
      this.storage.sql.exec(
        `UPDATE ${COMMAND_WATERMARK_TABLE}
            SET command_version_id = ?, body_digest = ?
          WHERE source_comment_key = ? AND source_updated_at = ?`,
        record.intake.commandVersionId,
        record.intake.commandBodyDigest,
        sourceCommentKey,
        sourceUpdatedAt,
      );
      this.storage.sql.exec(
        `UPDATE ${COMMAND_RECEIPT_TABLE}
            SET outcome = 'superseded', observed_at = ?, detail = 'verified_sibling_version'
          WHERE source_comment_key = ? AND command_version_id != ? AND outcome = 'pending'`,
        now,
        sourceCommentKey,
        record.intake.commandVersionId,
      );
      this.storage.sql.exec(
        `DELETE FROM ${COMMAND_INTAKE_TABLE}
          WHERE source_comment_key = ? AND command_version_id != ?`,
        sourceCommentKey,
        record.intake.commandVersionId,
      );
      return true;
    });
  }

  resumeEquivalentEdit({ decision, ...digests }: VerifiedReReviewCommand, now: number) {
    const previous = firstRow(
      this.storage.sql.exec(
        `SELECT e.status_marker, e.status_comment_id, e.rendered_body_digest, r.outcome
         FROM ${ENQUEUED_COMMAND_TABLE} e JOIN ${COMMAND_RECEIPT_TABLE} r USING (command_version_id)
        WHERE e.source_comment_key = ? AND (e.rendered_body_digest = ? OR e.trimmed_body_digest = ?) AND e.command_version_id != ?`,
        commandSourceCommentKey(decision),
        digests.renderedBodyDigest,
        digests.trimmedBodyDigest,
        decision.sourceDeliveryId,
      ),
    );
    if (!previous) return false;
    // A superseded intake may still owe the acknowledgement for an accepted enqueue.
    const { statusCommentId: _incomingId, ...verified } = decision;
    this.advance(
      decision.sourceDeliveryId,
      "effects_pending",
      now,
      {
        ...verified,
        commandStatusMarker: String(previous.status_marker),
        ...(typeof previous.status_comment_id === "number"
          ? { statusCommentId: previous.status_comment_id }
          : {}),
      },
      {
        ...digests,
        renderedBodyDigest:
          digests.renderedBodyDigest ??
          (typeof previous.rendered_body_digest === "string"
            ? previous.rendered_body_digest
            : null),
      },
    );
    if (previous.outcome === "completed")
      this.finish(decision.sourceDeliveryId, "completed", now, null);
    return true;
  }

  advance(
    commandVersionId: string,
    stage: Exclude<CommandIntakeStage, "verify_pending">,
    now: number,
    verifiedDecision: DirectReReviewDecision,
    enqueued?: Pick<VerifiedReReviewCommand, "trimmedBodyDigest" | "renderedBodyDigest">,
  ) {
    this.storage.transactionSync(() => {
      if (enqueued) {
        this.storage.sql.exec(
          `INSERT OR REPLACE INTO ${ENQUEUED_COMMAND_TABLE}
             (source_comment_key, command_version_id, raw_body_digest, trimmed_body_digest, rendered_body_digest, status_marker, status_comment_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          commandSourceCommentKey(verifiedDecision),
          commandVersionId,
          verifiedDecision.commandBodyDigest,
          enqueued.trimmedBodyDigest,
          enqueued.renderedBodyDigest,
          verifiedDecision.commandStatusMarker,
          verifiedDecision.statusCommentId ?? null,
        );
      }
      const current = this.read(commandVersionId);
      if (!current) return;
      const next: ExactReviewCommandIntakeRecord = {
        ...current,
        stage,
        attempts: 0,
        nextAttemptAt: now,
        verifiedDecision,
      };
      this.write(next);
    });
  }

  finish(
    commandVersionId: string,
    outcome: "completed" | "rejected" | "superseded",
    now: number,
    detail: string | null,
  ) {
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        `UPDATE ${COMMAND_RECEIPT_TABLE}
            SET outcome = ?, observed_at = ?, detail = ? WHERE command_version_id = ?`,
        outcome,
        now,
        detail,
        commandVersionId,
      );
      this.storage.sql.exec(
        `DELETE FROM ${COMMAND_INTAKE_TABLE} WHERE command_version_id = ?`,
        commandVersionId,
      );
    });
  }

  defer(
    record: ExactReviewCommandIntakeRecord,
    now: number,
    detail: string,
    requestedRetryAt?: number,
    incrementAttempts = true,
  ) {
    this.storage.transactionSync(() => {
      const current = this.read(record.intake.commandVersionId) ?? record;
      const attempts = incrementAttempts ? current.attempts + 1 : current.attempts;
      const delay = Math.min(
        COMMAND_RETRY_MAX_MS,
        COMMAND_RETRY_BASE_MS * 2 ** Math.min(Math.max(0, attempts - 1), 8),
      );
      const boundedRequestedRetryAt = requestedRetryAt
        ? Math.min(requestedRetryAt, now + COMMAND_RETRY_MAX_MS)
        : 0;
      const next = {
        ...current,
        attempts,
        nextAttemptAt: Math.max(now + Math.max(1_000, delay), boundedRequestedRetryAt),
      };
      this.write(next);
      this.storage.sql.exec(
        `UPDATE ${COMMAND_RECEIPT_TABLE}
            SET observed_at = ?, detail = ? WHERE command_version_id = ? AND outcome = 'pending'`,
        now,
        detail.slice(0, 500),
        record.intake.commandVersionId,
      );
    });
  }

  retryVerification(record: ExactReviewCommandIntakeRecord, now: number, detail: string) {
    this.storage.transactionSync(() => {
      const current = this.read(record.intake.commandVersionId) ?? record;
      const attempts = current.attempts + 1;
      const delay = Math.min(
        COMMAND_RETRY_MAX_MS,
        COMMAND_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 8),
      );
      const next: ExactReviewCommandIntakeRecord = {
        ...current,
        stage: "verify_pending",
        attempts,
        nextAttemptAt: now + delay,
      };
      delete next.verifiedDecision;
      this.write(next);
      this.storage.sql.exec(
        `UPDATE ${COMMAND_RECEIPT_TABLE}
            SET observed_at = ?, detail = ? WHERE command_version_id = ? AND outcome = 'pending'`,
        now,
        detail.slice(0, 500),
        record.intake.commandVersionId,
      );
    });
  }

  nextAttemptAt(): number | null {
    const row = firstRow(
      this.storage.sql.exec(
        `SELECT MIN(next_attempt_at) AS next_attempt_at FROM ${COMMAND_INTAKE_TABLE}`,
      ),
    );
    const next = Number(row?.next_attempt_at || 0);
    return next > 0 ? next : null;
  }

  pruneTerminalReceipts(now: number) {
    this.storage.sql.exec(
      `DELETE FROM ${COMMAND_RECEIPT_TABLE}
        WHERE outcome IN ('completed', 'rejected', 'superseded') AND observed_at <= ?`,
      now - EXACT_REVIEW_COMMAND_RECEIPT_RETENTION_MS,
    );
  }

  // Durable per-item counter: the result is at least `minimumRevision` and
  // above every prior allocation and every retained revision passed in.
  allocateItemRevision(itemKey: string, minimumRevision: number, ...retainedRevisions: number[]) {
    const canonicalKey = itemKey.split("@publish:")[0]!.toLowerCase();
    const floor = Math.max(0, minimumRevision - 1, ...retainedRevisions);
    this.storage.sql.exec(
      `INSERT INTO ${ITEM_REVISION_TABLE} (item_key, last_revision)
       VALUES (?, ?)
       ON CONFLICT(item_key) DO UPDATE SET last_revision = MAX(last_revision, excluded.last_revision)`,
      canonicalKey,
      floor,
    );
    const row = firstRow(
      this.storage.sql.exec(
        `UPDATE ${ITEM_REVISION_TABLE}
            SET last_revision = last_revision + 1 WHERE item_key = ?
          RETURNING last_revision`,
        canonicalKey,
      ),
    );
    const revision = Number(row?.last_revision || 0);
    if (!Number.isSafeInteger(revision) || revision < minimumRevision) {
      throw new Error("exact-review item revision allocation failed");
    }
    return revision;
  }

  private read(commandVersionId: string) {
    const row = firstRow(
      this.storage.sql.exec(
        `SELECT record_json FROM ${COMMAND_INTAKE_TABLE} WHERE command_version_id = ?`,
        commandVersionId,
      ),
    );
    return parseRecord(row?.record_json);
  }

  private write(record: ExactReviewCommandIntakeRecord) {
    this.storage.sql.exec(
      `UPDATE ${COMMAND_INTAKE_TABLE}
          SET record_json = ?, next_attempt_at = ? WHERE command_version_id = ?`,
      JSON.stringify(record),
      record.nextAttemptAt,
      record.intake.commandVersionId,
    );
  }
}

function parseRecord(value: unknown): ExactReviewCommandIntakeRecord | null {
  try {
    const parsed = JSON.parse(String(value || "")) as ExactReviewCommandIntakeRecord;
    const intake = validateDirectReReviewIntake(parsed.intake);
    if (
      !intake ||
      !["verify_pending", "enqueue_pending", "effects_pending"].includes(parsed.stage) ||
      !Number.isSafeInteger(parsed.attempts) ||
      parsed.attempts < 0 ||
      !Number.isFinite(parsed.nextAttemptAt)
    ) {
      return null;
    }
    parsed.intake = intake;
    if (parsed.verifiedDecision) {
      Reflect.deleteProperty(parsed.verifiedDecision, "bayJourneyDeliveryId");
    }
    return parsed;
  } catch {
    return null;
  }
}

function commandSourceCommentKey(
  decision: Pick<DirectReReviewDecision, "targetRepo" | "sourceCommentId">,
) {
  return `${decision.targetRepo.toLowerCase()}:${decision.sourceCommentId}`;
}

function firstRow(rows: Iterable<SqlRow>): SqlRow | undefined {
  return Array.from(rows)[0];
}
