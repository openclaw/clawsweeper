import {
  CANONICAL_BODY_BUCKET,
  CANONICAL_BODY_PREFIX,
  canonicalBodyLifecycleRules,
} from "../src/canonical-body-tiering-policy.ts";
import { CanonicalBodyStore, CanonicalBodyUnavailableError } from "./canonical-bodies.ts";
import {
  REVIEW_COVERAGE_INVENTORY_MAX_BYTES,
  REVIEW_COVERAGE_INVENTORY_MAX_ITEMS,
  REVIEW_COVERAGE_RECORD_FIELDS,
  reviewCoverageRecord,
  reviewCoverageRecordFromFields,
  reviewCoverageRecordState,
  type ReviewCoverageRecord,
  type ReviewCoverageInventoryRepository,
  type ReviewCoverageInventorySnapshot,
  type ReviewCoverageOpenItem,
} from "../src/review-coverage.ts";
export type {
  ReviewCoverageInventoryRepository,
  ReviewCoverageInventorySnapshot,
} from "../src/review-coverage.ts";
import { EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES } from "../src/exact-review-publication-limits.ts";
import { sqlColumnNames, type DurableStorage } from "./durable-storage.ts";
import { isCompletedPullRequestReview } from "../src/pr-review-policy.ts";
import { reportWithoutHydrationCache } from "../src/report-hydration-cache.ts";
import {
  manualPublicationOwnerFrom,
  type ManualPublicationOwner,
} from "../src/manual-publication-policy.ts";

export { EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES };

export const EXACT_REVIEW_DIRECT_PUBLICATION_TABLE = "exact_review_direct_publication_plans";
export const EXACT_REVIEW_CANONICAL_RECORD_TABLE = "exact_review_canonical_records";
export const EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE = "exact_review_canonical_record_chunks";
export const EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE = "exact_review_record_export_index";
export const EXACT_REVIEW_RECORD_BACKFILL_TABLE = "exact_review_record_backfill";
export const EXACT_REVIEW_RECORD_BACKFILL_CHUNK_TABLE = "exact_review_record_backfill_chunks";
export const EXACT_REVIEW_RECORD_EXPORT_META_TABLE = "exact_review_record_export_meta";
export const CANONICAL_RECORD_TUPLE_RECEIPT_TABLE = "canonical_record_tuple_receipts";
export const EXACT_REVIEW_CANONICAL_V2_TABLE = "exact_review_canonical_records_v2";
const CANONICAL_READ_TABLE = "exact_review_canonical_record_sources";
const CANONICAL_TIERING_TABLE = "exact_review_canonical_body_tiering";
const PR_REVIEW_ANSWER_TABLE = "exact_review_pull_request_answers";
export const EXACT_REVIEW_DIRECT_PUBLICATION_MAX_POST_BYTES = 4 * 1024 * 1024;
export const EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILES = 4;
export const EXACT_REVIEW_CANONICAL_INLINE_BYTES = Math.floor(1.5 * 1024 * 1024);
export const EXACT_REVIEW_CANONICAL_CHUNK_BYTES = 512 * 1024;
export const EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const REVIEW_COVERAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const REVIEW_COVERAGE_INVENTORY_KEY = "review-coverage-inventory:v1";
export const REVIEW_COVERAGE_INVENTORY_STALE_MS = 12 * 60 * 60 * 1000;
// Coverage scalars lead new canonical records; cap reads before large typed metadata.
export const REVIEW_COVERAGE_HEAD_BYTES = 4096;
// About 20-40 ms of CPU per page on the production store.
export const REVIEW_COVERAGE_SCAN_PAGE_ROWS = 2_000;
export const REVIEW_COVERAGE_SCAN_MAX_AGE_MS = 15 * 60 * 1000;
// DO SQL permits 100 bound parameters: reserve one for the fixed repo_slug.
const REVIEW_COVERAGE_FACT_QUERY_IDS = 99;

const DIRECT_PUBLICATION_TERMINAL_PRUNE_LIMIT = 256;
const BACKFILL_SHADOW_PRUNE_LIMIT = 64;
const HYDRATION_CLEANUP_MAX_TUPLES = 4;
const HYDRATION_CLEANUP_MAX_BYTES = 8 * 1024 * 1024;
const MAX_PATH_BYTES = 1024;
const RECORD_SECTIONS = new Set<RecordSection>([
  "items",
  "closed",
  "plans",
  "decision-packets",
  "commits",
]);

export type CanonicalTieringGates = {
  operator: string;
  rollbackFloor: { sha: string; supportsFormats: readonly [1, 2]; proof: string };
  bucketLifecycle: {
    bucketIdentity: string;
    observedAt: string;
    rulesJson: string;
    canonicalBodiesDoNotExpire: true;
  };
};

export type RecordSection = "items" | "closed" | "plans" | "decision-packets" | "commits";
export type ExactReviewTupleRecordSection = Exclude<RecordSection, "commits">;

export type DirectPublicationOperation = {
  path: string;
  deleted: boolean;
  mode: "100644";
  bytes: number;
  contentBase64?: string;
};

export const DIRECT_PUBLICATION_LIFECYCLE_KINDS = [
  "router",
  "router_deferred_coverage",
  "router_not_required",
  "requeue",
  "target_missing",
  "target_closed",
  "guarded_open",
  "policy_noop",
] as const;

export type DirectPublicationLifecycleKind = (typeof DIRECT_PUBLICATION_LIFECYCLE_KINDS)[number];

export type DirectPublicationLifecyclePlan = {
  kind: DirectPublicationLifecycleKind;
};

export type DirectPublicationPlan = {
  owner?: ManualPublicationOwner;
  canonicalTargetKey: string;
  fenceKey: string;
  revision: number;
  sourceSha?: string;
  identity: {
    canonicalTargetKey: string;
    fenceKey: string;
    revision: number;
    claimGeneration: number;
  };
  operations: DirectPublicationOperation[];
  totalBytes: number;
  lifecycle?: DirectPublicationLifecyclePlan;
};

export type CanonicalDirectPublicationOperation = DirectPublicationOperation & {
  repoSlug: string;
  section: ExactReviewTupleRecordSection;
  itemId: number;
  content: string | null;
  digest: string | null;
  // Keep authenticated input intact for retry receipts; only the stored view
  // drops retired cache data, including payloads from older running publishers.
  storedContent?: { content: string; digest: string; bytes: number };
};

export type CanonicalDirectPublicationPlan = Omit<DirectPublicationPlan, "operations"> & {
  operations: CanonicalDirectPublicationOperation[];
};

export type DirectPublicationStoredOperation = {
  path: string;
  bytes: number;
  digest: string | null;
  deleted: boolean;
};

export type DirectPublicationRow = Omit<DirectPublicationPlan, "operations" | "lifecycle"> & {
  operations: DirectPublicationStoredOperation[] | DirectPublicationOperation[];
  lifecycle: DirectPublicationLifecyclePlan | null;
  state: "pending" | "committing" | "retryable" | "published" | "superseded" | "failed";
  attempts: number;
  createdAt: number;
  updatedAt: number;
  nextAttemptAt: number;
  commitSha: string | null;
  failureReason: string | null;
};

export type DirectPublicationAcceptResult = {
  outcome: "accepted" | "deduped" | "superseded";
  row: DirectPublicationRow;
  supersededRevisions: number[];
};

export type CanonicalRecord = {
  repoSlug: string;
  section: ExactReviewTupleRecordSection;
  itemId: number;
  content: string | null;
  digest: string | null;
  revision: number;
  updatedAt: number;
  deleted: boolean;
};

export type CanonicalRecordTupleMutationOperation = {
  path: string;
  expectedDigest: string | null;
  contentBase64?: string;
};

export type CanonicalRecordTupleMutation = {
  deliveryId: string;
  key: string;
  operations: CanonicalRecordTupleMutationOperation[];
};

export type ValidatedCanonicalRecordTupleMutation = {
  deliveryId: string;
  key: string;
  repoSlug: string;
  itemId: number;
  operations: CanonicalDirectPublicationOperation[];
  expectedDigests: Map<ExactReviewTupleRecordSection, string | null>;
  fingerprint: string;
};

export type CanonicalRecordTupleConflictState = {
  key: string;
  revision: number;
  deliveryId: string | null;
  operations: CanonicalRecordTupleMutationOperation[];
};

export type RecordExportEntry = {
  repoSlug: string;
  section: RecordSection;
  id: string;
  content: string | null;
  digest: string | null;
  revision: number;
  storeRevision: number;
  updatedAt: number;
  deleted: boolean;
};

export type CanonicalCommitRecordInput = {
  section: "commits";
  id: string;
  content: string;
  digest: string;
  bytes: number;
};

export type RecordSnapshotIdentity = {
  section: RecordSection;
  id: string;
};

export type HydrationCleanupPass = {
  prepared?: ReadonlySet<string>;
  steps: Array<{
    rowid: number;
    unresolved?: boolean;
    tuple?: {
      repoSlug: string;
      itemId: number;
      rows: Record<string, unknown>[];
      exports: Record<string, unknown>[];
      operations: CanonicalDirectPublicationOperation[];
    };
  }>;
  complete: boolean;
  upperRowid: number;
};

export class CanonicalRecordTupleConflictError extends Error {
  readonly current: CanonicalRecordTupleConflictState | null;
  captured: Array<CanonicalRecord & { byteLength?: number; bodyFormat?: number }> | null = null;

  constructor(message: string, current: CanonicalRecordTupleConflictState | null = null) {
    super(message);
    this.name = "CanonicalRecordTupleConflictError";
    const captured = current as
      | (CanonicalRecordTupleConflictState & {
          capturedRecords?: CanonicalRecordTupleConflictError["captured"];
        })
      | null;
    this.captured = captured?.capturedRecords ?? null;
    if (captured) delete captured.capturedRecords;
    this.current = current;
  }
}

export class RecordExportConsistencyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RecordExportConsistencyError";
  }
}

export class ExactReviewDirectPublicationStore {
  private readonly storage: DurableStorage;

  private readonly bodies: CanonicalBodyStore;
  private readonly coverageFactRetryAfter = new Map<string, number>();

  constructor(storage: DurableStorage, bucket?: unknown) {
    this.storage = storage;
    this.bodies = new CanonicalBodyStore(bucket);
  }

  ensureSchemaSync() {
    // This lifetime fact survives report replacement, archive moves and queue
    // cleanup. The existing completion history is only a one-hour churn counter.
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${PR_REVIEW_ANSWER_TABLE} (
         repo_slug TEXT NOT NULL, item_id INTEGER NOT NULL,
         answered INTEGER NOT NULL CHECK (answered IN (0, 1)),
         PRIMARY KEY (repo_slug, item_id)
       ) STRICT`,
    );
    const answerColumns = sqlColumnNames(this.storage, PR_REVIEW_ANSWER_TABLE);
    if (!answerColumns.has("pushed_head")) {
      this.storage.sql.exec(`ALTER TABLE ${PR_REVIEW_ANSWER_TABLE} ADD COLUMN pushed_head TEXT`);
    }
    if (!answerColumns.has("pushed_at")) {
      this.storage.sql.exec(`ALTER TABLE ${PR_REVIEW_ANSWER_TABLE} ADD COLUMN pushed_at INTEGER`);
    }
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS pr_review_answer_pushes ON ${PR_REVIEW_ANSWER_TABLE} (repo_slug, pushed_at DESC) WHERE pushed_at IS NOT NULL`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE} (
         item_key TEXT NOT NULL,
         canonical_target_key TEXT NOT NULL DEFAULT '',
         fence_key TEXT NOT NULL DEFAULT '',
         revision INTEGER NOT NULL CHECK (revision >= 1),
         identity_item_key TEXT NOT NULL,
         identity_revision INTEGER NOT NULL CHECK (identity_revision >= 1),
         claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
         operations_json TEXT NOT NULL,
         lifecycle_json TEXT NOT NULL DEFAULT '{}',
         total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
         file_count INTEGER NOT NULL CHECK (file_count >= 1),
         state TEXT NOT NULL CHECK (
           state IN ('pending', 'committing', 'retryable', 'published', 'superseded', 'failed')
         ),
         attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL,
         next_attempt_at INTEGER NOT NULL,
         commit_sha TEXT,
         failure_reason TEXT,
         PRIMARY KEY (item_key, revision)
       ) STRICT`,
    );
    const directPublicationColumns = sqlColumnNames(
      this.storage,
      EXACT_REVIEW_DIRECT_PUBLICATION_TABLE,
    );
    if (!directPublicationColumns.has("canonical_target_key")) {
      this.storage.sql.exec(
        `ALTER TABLE ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
           ADD COLUMN canonical_target_key TEXT NOT NULL DEFAULT ''`,
      );
      this.storage.sql.exec(
        `UPDATE ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
            SET canonical_target_key = item_key`,
      );
    }
    if (!directPublicationColumns.has("fence_key")) {
      this.storage.sql.exec(
        `ALTER TABLE ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
           ADD COLUMN fence_key TEXT NOT NULL DEFAULT ''`,
      );
      this.storage.sql.exec(
        `UPDATE ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
            SET fence_key = item_key`,
      );
    }
    if (!directPublicationColumns.has("lifecycle_json")) {
      this.storage.sql.exec(
        `ALTER TABLE ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
           ADD COLUMN lifecycle_json TEXT NOT NULL DEFAULT '{}'`,
      );
    }
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_direct_publication_target_revision
         ON ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE} (canonical_target_key, revision)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE} (
         delivery_id TEXT PRIMARY KEY,
         fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
         revision INTEGER NOT NULL CHECK (revision >= 1),
         sequence INTEGER NOT NULL CHECK (sequence >= 1),
         received_at INTEGER NOT NULL
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS canonical_record_tuple_receipt_retention
         ON ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE} (received_at, delivery_id)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_direct_publication_terminal_retention
         ON ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE} (state, updated_at, item_key, revision)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} (
         repo_slug TEXT NOT NULL,
         section TEXT NOT NULL CHECK (section IN ('items', 'closed', 'plans', 'decision-packets')),
         item_id INTEGER NOT NULL CHECK (item_id >= 1),
         content TEXT,
         digest TEXT CHECK (digest IS NULL OR length(digest) = 64),
         byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
         chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
         deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
         revision INTEGER NOT NULL CHECK (revision >= 1),
         item_key TEXT NOT NULL,
         claim_generation INTEGER NOT NULL CHECK (claim_generation >= 1),
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (repo_slug, section, item_id),
         CHECK ((deleted = 1 AND content IS NULL AND digest IS NULL AND byte_length = 0 AND chunk_count = 0)
             OR (deleted = 0 AND digest IS NOT NULL AND ((content IS NOT NULL AND chunk_count = 0)
               OR (content IS NULL AND chunk_count > 0))))
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_canonical_records_listing
         ON ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} (repo_slug, section, item_id)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE} (
         repo_slug TEXT NOT NULL,
         section TEXT NOT NULL CHECK (section IN ('items', 'closed', 'plans', 'decision-packets')),
         item_id INTEGER NOT NULL CHECK (item_id >= 1),
         chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
         content_base64 TEXT NOT NULL,
         PRIMARY KEY (repo_slug, section, item_id, chunk_index)
       ) STRICT`,
    );
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_CANONICAL_V2_TABLE} (
      repo_slug TEXT NOT NULL, section TEXT NOT NULL CHECK(section IN ('items','closed','plans','decision-packets')),
      item_id INTEGER NOT NULL CHECK(item_id >= 1), digest TEXT, byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
      deleted INTEGER NOT NULL CHECK(deleted IN (0,1)), revision INTEGER NOT NULL CHECK(revision >= 1),
      item_key TEXT NOT NULL, claim_generation INTEGER NOT NULL CHECK(claim_generation >= 1), updated_at INTEGER NOT NULL,
      coverage_repo TEXT, coverage_status TEXT, coverage_reviewed_at REAL, coverage_excluded INTEGER NOT NULL CHECK(coverage_excluded IN (0,1)),
      PRIMARY KEY(repo_slug, section, item_id),
      CHECK((deleted=1 AND digest IS NULL AND byte_length=0) OR (deleted=0 AND digest IS NOT NULL AND length(digest)=64))
    ) STRICT`);
    if (!sqlColumnNames(this.storage, EXACT_REVIEW_CANONICAL_V2_TABLE).has("coverage_facts")) {
      this.storage.sql.exec(
        `ALTER TABLE ${EXACT_REVIEW_CANONICAL_V2_TABLE} ADD COLUMN coverage_facts TEXT`,
      );
    }
    this.storage.sql.exec(`CREATE VIEW IF NOT EXISTS ${CANONICAL_READ_TABLE} AS
      SELECT repo_slug, section, item_id, NULL AS content, digest, byte_length, 0 AS chunk_count,
             deleted, revision, item_key, claim_generation, updated_at, 2 AS body_format,
             coverage_repo, coverage_status, coverage_reviewed_at, coverage_excluded
        FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE}
      UNION ALL
      SELECT v1.repo_slug, v1.section, v1.item_id, v1.content, v1.digest, v1.byte_length, v1.chunk_count,
             v1.deleted, v1.revision, v1.item_key, v1.claim_generation, v1.updated_at, 1 AS body_format,
             NULL, NULL, NULL, 0
        FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} v1
       WHERE NOT EXISTS (SELECT 1 FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE} v2
         WHERE v2.repo_slug=v1.repo_slug AND v2.section=v1.section AND v2.item_id=v1.item_id)`);
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${CANONICAL_TIERING_TABLE} (
      singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1), upper_rowid INTEGER NOT NULL,
      after_rowid INTEGER NOT NULL, deferred_rowid INTEGER, scanned INTEGER NOT NULL,
      migrated INTEGER NOT NULL, source_bytes INTEGER NOT NULL, conflicts INTEGER NOT NULL,
      started_at INTEGER NOT NULL, completed_at INTEGER, deployment_sha TEXT NOT NULL,
      preview_sha256 TEXT NOT NULL, plan_json TEXT NOT NULL
    ) STRICT`);
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_RECORD_EXPORT_META_TABLE} (
         singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
         current_revision INTEGER NOT NULL CHECK (current_revision >= 0)
       ) STRICT`,
    );
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO ${EXACT_REVIEW_RECORD_EXPORT_META_TABLE}
         (singleton_id, current_revision) VALUES (1, 0)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE} (
         repo_slug TEXT NOT NULL,
         section TEXT NOT NULL CHECK (
           section IN ('items', 'closed', 'plans', 'decision-packets', 'commits')
         ),
         record_id TEXT NOT NULL,
         digest TEXT CHECK (digest IS NULL OR length(digest) = 64),
         deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
         revision INTEGER NOT NULL CHECK (revision >= 0),
         store_revision INTEGER NOT NULL UNIQUE CHECK (store_revision >= 1),
         source TEXT NOT NULL CHECK (source IN ('canonical', 'backfill')),
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (repo_slug, section, record_id),
         CHECK ((deleted = 1 AND digest IS NULL) OR (deleted = 0 AND digest IS NOT NULL))
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_record_export_by_repo_revision
         ON ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
         (repo_slug, store_revision, section, record_id)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_record_export_by_repo_section_revision
         ON ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
         (repo_slug, section, store_revision)`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_RECORD_BACKFILL_TABLE} (
         repo_slug TEXT NOT NULL,
         section TEXT NOT NULL CHECK (
           section IN ('items', 'closed', 'plans', 'decision-packets', 'commits')
         ),
         record_id TEXT NOT NULL,
         content TEXT,
         digest TEXT NOT NULL CHECK (length(digest) = 64),
         byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
         chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (repo_slug, section, record_id),
         CHECK ((content IS NOT NULL AND chunk_count = 0)
           OR (content IS NULL AND chunk_count > 0))
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_RECORD_BACKFILL_CHUNK_TABLE} (
         repo_slug TEXT NOT NULL,
         section TEXT NOT NULL CHECK (
           section IN ('items', 'closed', 'plans', 'decision-packets', 'commits')
         ),
         record_id TEXT NOT NULL,
         chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
         content_base64 TEXT NOT NULL,
         PRIMARY KEY (repo_slug, section, record_id, chunk_index)
       ) STRICT`,
    );
  }

  accept(
    plan: CanonicalDirectPublicationPlan,
    now: number,
    prepared: ReadonlySet<string> = new Set(),
  ): DirectPublicationAcceptResult {
    const storedOperations = storedOperationsFrom(plan.operations);
    const canonicalOperations = canonicalTupleOperations(plan);
    return this.storage.transactionSync(() => {
      this.pruneTerminalSync(now);
      const existing = this.readSync(plan.fenceKey, plan.revision);
      if (existing) {
        if (["pending", "committing", "retryable"].includes(existing.state)) {
          this.storage.sql.exec(
            `DELETE FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
              WHERE item_key = ? AND revision = ?`,
            plan.fenceKey,
            plan.revision,
          );
        } else {
          if (canonicalStoredPlan(existing) !== canonicalIncomingPlan(plan, storedOperations)) {
            throw new Error("conflicting direct publication retry");
          }
          return {
            outcome:
              existing.state === "superseded" ? ("superseded" as const) : ("deduped" as const),
            row: existing,
            supersededRevisions: [],
          };
        }
      }

      const newer = Array.from(
        this.storage.sql.exec(
          `SELECT revision FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
            WHERE item_key = ? AND revision > ?
            ORDER BY revision DESC LIMIT 1`,
          plan.fenceKey,
          plan.revision,
        ),
      )[0];
      if (newer) {
        const row = directPublicationRowFromPlan({
          plan,
          operations: storedOperations,
          state: "superseded",
          now,
          commitSha: null,
          failureReason: "newer_revision_already_published",
        });
        this.insertSync(row);
        return { outcome: "superseded" as const, row, supersededRevisions: [] };
      }

      const canonicalRevision = Math.max(
        plan.revision,
        this.nextTupleRevisionSync(
          canonicalOperations[0]!.repoSlug,
          canonicalOperations[0]!.itemId,
        ),
      );

      for (const operation of canonicalOperations) {
        this.writeCanonicalOperationSync(operation, plan, now, canonicalRevision, prepared);
        // Only review publication can establish completion. Reconciliation moves
        // preserve the existing fact even when their report looks complete.
        if (
          (operation.section === "items" || operation.section === "closed") &&
          operation.content !== null &&
          isCompletedPullRequestReview(operation.content)
        ) {
          // A stale-source requeue can carry a complete-looking report. Remember
          // that it did not answer the PR, so lazy import cannot promote it later.
          this.storage.sql.exec(
            `INSERT INTO ${PR_REVIEW_ANSWER_TABLE} (repo_slug, item_id, answered) VALUES (?, ?, ?)
             ON CONFLICT (repo_slug, item_id) DO UPDATE SET answered = MAX(answered, excluded.answered)`,
            operation.repoSlug,
            operation.itemId,
            Number(plan.lifecycle?.kind !== "requeue"),
          );
        }
      }
      const row = directPublicationRowFromPlan({
        plan,
        operations: storedOperations,
        state: "published",
        now,
        commitSha: `do-revision:${canonicalRevision}`,
        failureReason: null,
      });
      this.insertSync(row);
      return { outcome: "accepted" as const, row, supersededRevisions: [] };
    });
  }

  acceptCanonicalTupleMutation(
    mutation: ValidatedCanonicalRecordTupleMutation,
    now: number,
    prepared: ReadonlySet<string> = new Set(),
  ) {
    return this.storage.transactionSync(() => {
      this.storage.sql.exec(
        `DELETE FROM ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
          WHERE delivery_id IN (
            ${tupleReceiptPruneSql()}
          )`,
        now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
      );
      const receipt = Array.from(
        this.storage.sql.exec(
          `SELECT fingerprint, revision, sequence
             FROM ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
            WHERE delivery_id = ?`,
          mutation.deliveryId,
        ),
      )[0];
      if (receipt) {
        if (String(receipt.fingerprint) !== mutation.fingerprint) {
          throw new CanonicalRecordTupleConflictError(
            `canonical tuple delivery ${mutation.deliveryId} is bound to another payload`,
          );
        }
        return {
          outcome: "deduped" as const,
          revision: Number(receipt.revision),
        };
      }

      for (const operation of mutation.operations) {
        const current =
          this.readCanonicalMetadataSync(mutation.repoSlug, operation.section, mutation.itemId) ??
          this.readExportRecord(mutation.repoSlug, operation.section, String(mutation.itemId));
        const currentDigest = current && !current.deleted ? current.digest : null;
        const expectedDigest = mutation.expectedDigests.get(operation.section) ?? null;
        if (currentDigest !== expectedDigest) {
          throw new CanonicalRecordTupleConflictError(
            `canonical record changed before tuple publication: ${operation.path}`,
            this.canonicalTupleConflictStateSync(mutation.repoSlug, mutation.itemId),
          );
        }
      }

      const revision = this.nextTupleRevisionSync(mutation.repoSlug, mutation.itemId);
      const plan: CanonicalDirectPublicationPlan = {
        canonicalTargetKey: mutation.key,
        fenceKey: mutation.key,
        revision,
        identity: {
          canonicalTargetKey: mutation.key,
          fenceKey: mutation.key,
          revision,
          claimGeneration: 1,
        },
        operations: mutation.operations,
        totalBytes: mutation.operations.reduce((sum, operation) => sum + operation.bytes, 0),
      };
      for (const operation of mutation.operations) {
        this.writeCanonicalOperationSync(operation, plan, now, revision, prepared);
      }
      this.storage.sql.exec(
        `INSERT INTO ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
           (delivery_id, fingerprint, revision, sequence, received_at)
         VALUES (?, ?, ?, ?, ?)`,
        mutation.deliveryId,
        mutation.fingerprint,
        revision,
        revision,
        now,
      );
      return { outcome: "accepted" as const, revision };
    });
  }

  // Every canonical commit reads the durable version, including warm requests
  // that began before activation. Initialization is never a write fence.
  storageFormatSync(): 1 | 2 {
    const [exists] = this.storage.sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='exact_review_queue_meta'",
    );
    if (!exists) return 1;
    const [row] = this.storage.sql.exec(
      "SELECT schema_version FROM exact_review_queue_meta WHERE singleton_id=1",
    );
    const version = Number(row?.schema_version ?? 1);
    if (version !== 1 && version !== 2) throw new Error("unsupported canonical storage format");
    return version;
  }

  tupleMutationNeedsBodiesSync(
    mutation: ValidatedCanonicalRecordTupleMutation,
    now: number,
  ): boolean {
    // Both matching and conflicting retained receipts are authoritative without
    // body access. Match accept's bounded prune set before skipping preparation.
    const [receipt] = this.storage.sql.exec(
      `SELECT 1 FROM ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
       WHERE delivery_id=? AND delivery_id NOT IN (${tupleReceiptPruneSql()})`,
      mutation.deliveryId,
      now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
    );
    return !receipt;
  }

  publicationNeedsBodiesSync(plan: CanonicalDirectPublicationPlan, now: number): boolean {
    // accept prunes a bounded set first. Use that exact set at the same observed
    // time so an expired receipt cannot suppress preparation forever.
    const [existing] = this.storage.sql.exec(
      `SELECT state FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
      WHERE item_key=? AND revision=? AND rowid NOT IN (${terminalReceiptPruneSql()})`,
      plan.fenceKey,
      plan.revision,
      now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
    );
    if (existing && !["pending", "committing", "retryable"].includes(String(existing.state)))
      return false;
    return !Array.from(
      this.storage.sql.exec(
        `SELECT revision FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
      WHERE item_key=? AND revision>? AND rowid NOT IN (${terminalReceiptPruneSql()}) ORDER BY revision DESC LIMIT 1`,
        plan.fenceKey,
        plan.revision,
        now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
      ),
    ).length;
  }

  async prepareCanonicalWrites(
    operations: readonly CanonicalDirectPublicationOperation[],
  ): Promise<ReadonlySet<string>> {
    const prepared = new Set<string>();
    if (this.storageFormatSync() === 1) return prepared;
    for (const raw of operations) {
      const operation = raw.storedContent ? { ...raw, ...raw.storedContent } : raw;
      if (operation.content === null || prepared.has(operation.digest!)) continue;
      await this.bodies.prepare(operation.content, {
        digest: operation.digest!,
        bytes: operation.bytes,
      });
      prepared.add(operation.digest!);
    }
    return prepared;
  }

  private captureCanonicalSync(
    repoSlug: string,
    section: ExactReviewTupleRecordSection,
    itemId: number,
    sourceRow?: Record<string, unknown>,
  ) {
    const metadata = this.readCanonicalMetadataSync(repoSlug, section, itemId, sourceRow);
    if (!metadata || metadata.deleted || metadata.bodyFormat === 2) return metadata;
    return this.readCanonicalContentSync(repoSlug, section, itemId, sourceRow);
  }

  async readCanonicalAsync(
    repoSlug: string,
    section: ExactReviewTupleRecordSection,
    itemId: number,
  ) {
    const captured = this.captureCanonicalSync(repoSlug, section, itemId);
    if (!captured || captured.deleted || captured.bodyFormat !== 2) return captured;
    return {
      ...captured,
      content: await this.bodies.read({ digest: captured.digest!, bytes: captured.byteLength }),
    };
  }

  async hydrateTupleConflict(error: CanonicalRecordTupleConflictError) {
    if (!error.current || !error.captured) return;
    for (const [index, record] of error.captured.entries()) {
      if (record.deleted) continue;
      const content =
        record.bodyFormat === 2
          ? await this.bodies.read({ digest: record.digest!, bytes: record.byteLength! })
          : record.content;
      if (content === null) throw new RecordExportConsistencyError("conflict body missing");
      error.current.operations[index]!.contentBase64 = base64Text(content);
    }
  }

  private captureExportEntrySync(
    row: Record<string, unknown>,
    sourceRow?: Record<string, unknown>,
  ) {
    const repoSlug = String(row.repo_slug),
      section = String(row.section) as RecordSection,
      id = String(row.record_id);
    const source =
      sourceRow ??
      (String(row.source) === "canonical" && section !== "commits"
        ? Array.from(
            this.storage.sql.exec(
              `SELECT * FROM ${CANONICAL_READ_TABLE} WHERE repo_slug=? AND section=? AND item_id=?`,
              repoSlug,
              section,
              Number(id),
            ),
          )[0]
        : undefined);
    if (
      Number(row.deleted) !== 1 &&
      String(row.source) === "canonical" &&
      section !== "commits" &&
      source &&
      Number(source.body_format) === 2
    ) {
      if (
        source?.digest !== row.digest ||
        source?.revision !== row.revision ||
        Number(source?.deleted) !== 0
      )
        throw new RecordExportConsistencyError("canonical export metadata mismatch");
      return {
        entry: {
          repoSlug,
          section,
          id,
          content: null,
          digest: String(row.digest),
          revision: Number(row.revision),
          storeRevision: Number(row.store_revision),
          updatedAt: Number(row.updated_at),
          deleted: false,
        } as RecordExportEntry,
        external: { digest: String(row.digest), bytes: Number(source.byte_length) },
      };
    }
    return { entry: this.recordExportEntrySync(row, source), external: null };
  }

  private async resolveExportCapture(
    capture: ReturnType<ExactReviewDirectPublicationStore["captureExportEntrySync"]>,
  ): Promise<RecordExportEntry> {
    return capture.external
      ? { ...capture.entry, content: await this.bodies.read(capture.external) }
      : capture.entry;
  }

  async readExportRecordAsync(
    repoSlug: string,
    section: RecordSection,
    id: string,
  ): Promise<RecordExportEntry | null> {
    const [row] = this.storage.sql.exec(
      `SELECT * FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE} WHERE repo_slug=? AND section=? AND record_id=?`,
      repoSlug,
      section,
      id,
    );
    return row ? this.resolveExportCapture(this.captureExportEntrySync(row)) : null;
  }

  private writeV2MetadataSync(row: Record<string, unknown>, content: string | null) {
    const head =
      content === null
        ? ""
        : Number(row.byte_length) > EXACT_REVIEW_CANONICAL_INLINE_BYTES
          ? new TextDecoder().decode(
              new TextEncoder().encode(content).subarray(0, REVIEW_COVERAGE_HEAD_BYTES * 1.5),
            )
          : unicodePrefix(content, REVIEW_COVERAGE_HEAD_BYTES);
    const fields = reviewCoverageFrontMatter(head);
    const repo = [fields.repository, fields.repo].find(
      (value) => value !== null && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value),
    );
    const reviewedAt = Date.parse(fields.reviewed_at ?? "");
    this.storage.sql.exec(
      `INSERT INTO ${EXACT_REVIEW_CANONICAL_V2_TABLE}
      (repo_slug,section,item_id,digest,byte_length,deleted,revision,item_key,claim_generation,updated_at,
       coverage_repo,coverage_status,coverage_reviewed_at,coverage_excluded,coverage_facts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repo_slug,section,item_id) DO UPDATE SET
       digest=excluded.digest,byte_length=excluded.byte_length,deleted=excluded.deleted,revision=excluded.revision,
       item_key=excluded.item_key,claim_generation=excluded.claim_generation,updated_at=excluded.updated_at,
       coverage_repo=excluded.coverage_repo,coverage_status=excluded.coverage_status,
       coverage_reviewed_at=excluded.coverage_reviewed_at,coverage_excluded=excluded.coverage_excluded,
       coverage_facts=excluded.coverage_facts`,
      row.repo_slug,
      row.section,
      row.item_id,
      row.digest,
      row.byte_length,
      row.deleted,
      row.revision,
      row.item_key,
      row.claim_generation,
      row.updated_at,
      repo ?? null,
      fields.review_status,
      Number.isFinite(reviewedAt) ? reviewedAt : null,
      Number(reviewCoverageRecordExcluded(fields.labels)),
      JSON.stringify({
        ...canonicalReviewCoverageRecord(content ?? "", Number(row.byte_length)),
        sourceDigest: row.digest,
        sourceRevision: Number(row.revision),
      }),
    );
  }

  private deleteV1CanonicalSync(repoSlug: string, itemId: number, section: string) {
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE} WHERE repo_slug=? AND section=? AND item_id=?`,
      repoSlug,
      section,
      itemId,
    );
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} WHERE repo_slug=? AND section=? AND item_id=?`,
      repoSlug,
      section,
      itemId,
    );
  }

  tieringStatusSync() {
    return (
      Array.from(
        this.storage.sql.exec(`SELECT * FROM ${CANONICAL_TIERING_TABLE} WHERE singleton_id=1`),
      )[0] ?? null
    );
  }

  private async tieringPlan(deploymentSha: string, input: unknown) {
    const gates = canonicalTieringAttestation(input);
    if (!/^[a-f0-9]{40}$/.test(deploymentSha))
      throw new Error("canonical tiering deployment required");
    if (gates.rollbackFloor.sha !== deploymentSha)
      throw new Error("canonical tiering rollback floor must be this qualified deployment");
    const lifecycleSha256 = await sha256Hex(
      new TextEncoder().encode(gates.bucketLifecycle.rulesJson),
    );
    const packet = {
      version: 1,
      deploymentSha,
      gates,
      lifecycleSha256,
      scope: {
        owner: EXACT_REVIEW_CANONICAL_RECORD_TABLE,
        sections: ["items", "closed", "plans", "decision-packets"],
        bucketBinding: "STATE_SNAPSHOTS",
        bucket: CANONICAL_BODY_BUCKET,
        bodyPrefix: CANONICAL_BODY_PREFIX,
        rows: "canonical version 1 rows present at activation",
      },
      limits: { rawIdentities: 64, tuples: 4, sourceBytes: 8 * 1024 * 1024 },
    };
    const serialized = JSON.stringify(packet);
    const sha256 = await sha256Hex(new TextEncoder().encode(serialized));
    return { packet, sha256 };
  }

  async tieringPreview(deploymentSha: string, input: unknown) {
    const checkpoint = this.tieringStatusSync();
    const { packet, sha256 } = await this.tieringPlan(deploymentSha, input);
    const serialized = JSON.stringify(packet);
    if (checkpoint && String(checkpoint.plan_json) !== serialized)
      throw new Error("canonical tiering approved plan changed");
    if (checkpoint && checkpoint.preview_sha256 !== sha256)
      throw new Error("canonical tiering plan integrity mismatch");
    return { packet, sha256, progress: checkpoint };
  }

  async tieringRequalificationPreview(
    deploymentSha: string,
    input: unknown,
    previousPlanSha256: unknown,
  ) {
    const checkpoint = this.tieringStatusSync();
    if (this.storageFormatSync() !== 2 || !checkpoint || checkpoint.completed_at !== null)
      throw new Error("canonical tiering incomplete checkpoint required");
    const previousPlanJson = String(checkpoint.plan_json);
    const previousHash = await sha256Hex(new TextEncoder().encode(previousPlanJson));
    if (previousHash !== previousPlanSha256 || previousHash !== checkpoint.preview_sha256)
      throw new Error("canonical tiering previous plan integrity mismatch");
    const next = await this.tieringPlan(deploymentSha, input);
    const previous = JSON.parse(previousPlanJson) as typeof next.packet;
    const previousPlan = await this.tieringPlan(previous.deploymentSha, previous.gates);
    if (JSON.stringify(previousPlan.packet) !== previousPlanJson)
      throw new Error("canonical tiering previous plan is not canonical");
    if (
      previous.deploymentSha !== checkpoint.deployment_sha ||
      previous.deploymentSha === deploymentSha ||
      previous.gates.rollbackFloor.sha !== previous.deploymentSha
    )
      throw new Error("canonical tiering requalification deployment mismatch");
    // Compare the complete plans, changing only deployment qualification and
    // lifecycle observation time. Scope, policy and resource limits stay bound.
    const qualified = {
      ...previous,
      deploymentSha,
      gates: {
        ...previous.gates,
        rollbackFloor: {
          ...previous.gates.rollbackFloor,
          sha: next.packet.gates.rollbackFloor.sha,
          proof: next.packet.gates.rollbackFloor.proof,
        },
        bucketLifecycle: {
          ...previous.gates.bucketLifecycle,
          observedAt: next.packet.gates.bucketLifecycle.observedAt,
        },
      },
    };
    if (JSON.stringify(qualified) !== JSON.stringify(next.packet))
      throw new Error("canonical tiering requalification scope changed");
    const packet = {
      previousPlanSha256: previousHash,
      checkpointSha256: await sha256Hex(new TextEncoder().encode(JSON.stringify(checkpoint))),
      nextPlan: next.packet,
      nextPlanSha256: next.sha256,
    };
    return {
      packet,
      sha256: await sha256Hex(new TextEncoder().encode(JSON.stringify(packet))),
      progress: checkpoint,
    };
  }

  requalifyTieringSync(
    preview: Awaited<
      ReturnType<ExactReviewDirectPublicationStore["tieringRequalificationPreview"]>
    >,
  ) {
    return this.storage.transactionSync(() => {
      const checkpoint = this.tieringStatusSync();
      if (
        this.storageFormatSync() !== 2 ||
        !checkpoint ||
        checkpoint.completed_at !== null ||
        JSON.stringify(checkpoint) !== JSON.stringify(preview.progress)
      )
        throw new Error("canonical tiering requalification checkpoint changed");
      // Preserve the finite frontier and every progress field. Old prepared
      // passes lose their existing whole-checkpoint CAS after this identity swap.
      this.storage.sql.exec(
        `UPDATE ${CANONICAL_TIERING_TABLE} SET deployment_sha=?,preview_sha256=?,plan_json=? WHERE singleton_id=1`,
        preview.packet.nextPlan.deploymentSha,
        preview.packet.nextPlanSha256,
        JSON.stringify(preview.packet.nextPlan),
      );
      return this.tieringStatusSync();
    });
  }

  activateTieringSync(
    preview: Awaited<ReturnType<ExactReviewDirectPublicationStore["tieringPreview"]>>,
    now: number,
  ) {
    return this.storage.transactionSync(() => {
      const checkpoint = this.tieringStatusSync();
      if (this.storageFormatSync() === 2 && checkpoint?.preview_sha256 === preview.sha256)
        return checkpoint;
      if (this.storageFormatSync() !== 1 || checkpoint)
        throw new Error("canonical tiering already activated");
      // Activation captures a finite old-row frontier. New publications use v2
      // from this commit; source rows are detached only by complete-tuple CAS.
      const [bounds] = this.storage.sql.exec(
        `SELECT COALESCE(MAX(rowid),0) AS upper_rowid FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}`,
      );
      this.storage.sql.exec(
        `INSERT INTO ${CANONICAL_TIERING_TABLE} VALUES(1,?,0,NULL,0,0,0,0,?,NULL,?,?,?)`,
        Number(bounds!.upper_rowid),
        now,
        preview.packet.deploymentSha,
        preview.sha256,
        JSON.stringify(preview.packet),
      );
      this.storage.sql.exec(
        "UPDATE exact_review_queue_meta SET schema_version=2 WHERE singleton_id=1 AND schema_version=1",
      );
      if (this.storageFormatSync() !== 2) throw new Error("canonical activation failed");
      return this.tieringStatusSync();
    });
  }

  private tieringTupleSync(repoSlug: string, itemId: number) {
    return {
      rows: Array.from(
        this.storage.sql.exec(
          `SELECT repo_slug,section,item_id,digest,byte_length,deleted,revision,item_key,claim_generation,updated_at,body_format
        FROM ${CANONICAL_READ_TABLE} WHERE repo_slug=? AND section IN ('items','closed','plans','decision-packets') AND item_id=? ORDER BY section`,
          repoSlug,
          itemId,
        ),
      ),
      exports: this.hydrationTupleExportsSync(repoSlug, itemId),
    };
  }

  async prepareTieringPass(expectedCheckpoint?: Record<string, unknown> | null) {
    if (
      expectedCheckpoint !== undefined &&
      JSON.stringify(this.tieringStatusSync()) !== JSON.stringify(expectedCheckpoint)
    )
      throw new Error("canonical tiering preview checkpoint changed");
    const checkpoint = this.tieringStatusSync();
    if (this.storageFormatSync() !== 2 || !checkpoint)
      throw new Error("canonical tiering not activated");
    const candidates = Array.from(
      this.storage.sql.exec(
        `SELECT rowid,repo_slug,item_id FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}
      WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 64`,
        checkpoint.after_rowid,
        checkpoint.upper_rowid,
      ),
    );
    const tuples: Array<{
      repoSlug: string;
      itemId: number;
      snapshot: ReturnType<ExactReviewDirectPublicationStore["tieringTupleSync"]>;
      bodies: Map<string, string | null>;
    }> = [];
    const seen = new Set<string>();
    const uniqueBodies = new Map<string, { content: string; bytes: number }>();
    let afterRowid = Number(checkpoint.after_rowid),
      bytes = 0;
    for (const candidate of candidates) {
      const repoSlug = String(candidate.repo_slug),
        itemId = Number(candidate.item_id),
        key = repoSlug + "/" + itemId;
      if (seen.has(key)) {
        afterRowid = Number(candidate.rowid);
        continue;
      }
      if (tuples.length === 4) break;
      const snapshot = this.tieringTupleSync(repoSlug, itemId);
      const legacy = snapshot.rows.filter((row) => Number(row.body_format) === 1);
      const tupleBytes = legacy.reduce((sum, row) => sum + Number(row.byte_length), 0);
      if (!Number.isSafeInteger(tupleBytes) || tupleBytes < 0 || tupleBytes > 8 * 1024 * 1024)
        throw new RecordExportConsistencyError("invalid canonical tuple bytes");
      if (bytes + tupleBytes > 8 * 1024 * 1024) break;
      seen.add(key);
      bytes += tupleBytes;
      const bodies = new Map<string, string | null>();
      for (const row of legacy) {
        const section = String(row.section) as ExactReviewTupleRecordSection;
        const captured = this.readCanonicalContentSync(repoSlug, section, itemId);
        if (!captured || Number(row.byte_length) > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES)
          throw new RecordExportConsistencyError("invalid canonical migration source");
        bodies.set(section, captured.content);
      }
      for (const row of legacy) {
        const content = bodies.get(String(row.section))!;
        if (Number(row.deleted) === 0) {
          if (content === null) throw new RecordExportConsistencyError("migration body missing");
          const digest = String(row.digest),
            bodyBytes = Number(row.byte_length);
          const existing = uniqueBodies.get(digest);
          if (existing && (existing.content !== content || existing.bytes !== bodyBytes))
            throw new RecordExportConsistencyError("canonical migration digest collision");
          uniqueBodies.set(digest, { content, bytes: bodyBytes });
        }
      }
      tuples.push({ repoSlug, itemId, snapshot, bodies });
      afterRowid = Number(candidate.rowid);
    }
    // Capture the entire bounded SQL pass before yielding. Four pipelines each
    // finish immutable PUT + full GET verification; failure drains in-flight I/O.
    const pending = [...uniqueBodies];
    let nextBody = 0,
      failed = false,
      failure: unknown;
    await Promise.all(
      Array.from({ length: Math.min(4, pending.length) }, async () => {
        while (!failed && nextBody < pending.length) {
          const [digest, body] = pending[nextBody++]!;
          try {
            await this.bodies.prepare(body.content, { digest, bytes: body.bytes });
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
            }
          }
        }
      }),
    );
    if (failed) throw failure;
    return {
      checkpoint,
      tuples,
      afterRowid,
      bytes,
      scanned: candidates.filter((row) => Number(row.rowid) <= afterRowid).length,
      end:
        candidates.length < 64 &&
        afterRowid === Number(candidates.at(-1)?.rowid ?? checkpoint.after_rowid),
    };
  }

  commitTieringPassSync(
    pass: Awaited<ReturnType<ExactReviewDirectPublicationStore["prepareTieringPass"]>>,
    now: number,
  ) {
    return this.storage.transactionSync(() => {
      if (
        this.storageFormatSync() !== 2 ||
        JSON.stringify(this.tieringStatusSync()) !== JSON.stringify(pass.checkpoint)
      )
        throw new Error("canonical tiering checkpoint changed");
      if (pass.checkpoint.completed_at) return pass.checkpoint;
      let migrated = 0,
        conflicts = 0,
        movedBytes = 0;
      for (const tuple of pass.tuples) {
        const current = this.tieringTupleSync(tuple.repoSlug, tuple.itemId);
        if (
          JSON.stringify(current) !== JSON.stringify(tuple.snapshot) ||
          current.rows.some(
            (row) =>
              !current.exports.some(
                (entry) =>
                  entry.section === row.section &&
                  entry.source === "canonical" &&
                  entry.digest === row.digest &&
                  entry.deleted === row.deleted &&
                  entry.revision === row.revision,
              ),
          ) ||
          // Unchanged imported siblings remain in backfill. Canonical-owned
          // pointers still require exactly one matching canonical section.
          current.rows.length !==
            current.exports.filter((entry) => entry.source === "canonical").length
        ) {
          conflicts++;
          continue;
        }
        this.hasCompletedPullRequestReview(tuple.repoSlug, tuple.itemId);
        for (const row of tuple.snapshot.rows) {
          if (Number(row.body_format) !== 1) continue;
          this.writeV2MetadataSync(row, tuple.bodies.get(String(row.section))!);
          this.deleteV1CanonicalSync(tuple.repoSlug, tuple.itemId, String(row.section));
          migrated++;
          movedBytes += Number(row.byte_length);
        }
      }
      const [remaining] = this.storage.sql
        .exec(`SELECT EXISTS(SELECT 1 FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}) AS records,
        EXISTS(SELECT 1 FROM ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE}) AS chunks`);
      const complete = Number(remaining!.records) === 0 && Number(remaining!.chunks) === 0;
      const deferred = conflicts
        ? Number(pass.checkpoint.deferred_rowid ?? pass.checkpoint.after_rowid)
        : pass.checkpoint.deferred_rowid;
      const after = pass.end && !complete ? Number(deferred ?? 0) : pass.afterRowid;
      this.storage.sql.exec(
        `UPDATE ${CANONICAL_TIERING_TABLE} SET after_rowid=?,deferred_rowid=?,scanned=scanned+?,migrated=migrated+?,
        source_bytes=source_bytes+?,conflicts=conflicts+?,completed_at=? WHERE singleton_id=1`,
        after,
        pass.end ? null : deferred,
        pass.scanned,
        migrated,
        movedBytes,
        conflicts,
        complete ? now : null,
      );
      return this.tieringStatusSync();
    });
  }

  readCanonical(
    repoSlug: string,
    section: ExactReviewTupleRecordSection,
    itemId: number,
  ): CanonicalRecord | null {
    return this.readCanonicalContentSync(repoSlug, section, itemId);
  }

  private readCanonicalContentSync(
    repoSlug: string,
    section: ExactReviewTupleRecordSection,
    itemId: number,
    sourceRow?: Record<string, unknown>,
  ): (CanonicalRecord & { bodyFormat: number; byteLength: number; chunkCount: number }) | null {
    const metadata = this.readCanonicalMetadataSync(repoSlug, section, itemId, sourceRow);
    if (!metadata) return null;
    if (metadata.deleted) return { ...metadata, content: null };
    if (metadata.bodyFormat === 2) throw new CanonicalBodyUnavailableError();
    if (metadata.content !== null) return metadata;
    const chunks = Array.from(
      this.storage.sql.exec(
        `SELECT chunk_index, content_base64
           FROM ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE}
          WHERE repo_slug = ? AND section = ? AND item_id = ?
          ORDER BY chunk_index`,
        repoSlug,
        section,
        itemId,
      ),
    );
    if (chunks.length !== metadata.chunkCount) {
      throw new RecordExportConsistencyError(
        `canonical record chunk count mismatch: ${repoSlug}/${section}/${itemId}`,
      );
    }
    let content: string;
    try {
      const byteParts = chunks.map((row) => base64Bytes(String(row.content_base64)));
      const combined = new Uint8Array(byteParts.reduce((sum, part) => sum + part.byteLength, 0));
      let offset = 0;
      for (const part of byteParts) {
        combined.set(part, offset);
        offset += part.byteLength;
      }
      content = new TextDecoder("utf-8", { fatal: true }).decode(combined);
      if (new TextEncoder().encode(content).byteLength !== metadata.byteLength) {
        throw new Error(`canonical record byte count mismatch: ${repoSlug}/${section}/${itemId}`);
      }
    } catch (cause) {
      throw new RecordExportConsistencyError("canonical record content is malformed", { cause });
    }
    return { ...metadata, content };
  }

  private canonicalTupleConflictStateSync(
    repoSlug: string,
    itemId: number,
  ):
    | (CanonicalRecordTupleConflictState & {
        capturedRecords: Array<CanonicalRecord & { byteLength?: number; bodyFormat?: number }>;
      })
    | null {
    const sections = ["items", "closed", "plans", "decision-packets"] as const;
    const records = sections.map((section) => this.captureCanonicalSync(repoSlug, section, itemId));
    const revisions = new Set(records.flatMap((record) => (record ? [record.revision] : [])));
    if (records.some((record) => record === null) || revisions.size !== 1) return null;
    const revision = records[0]!.revision;
    const receiptPrefix = `record-reconcile:${repoSlug}:${itemId}:`;
    const deliveryId = Array.from(
      this.storage.sql.exec(
        `SELECT delivery_id
           FROM ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
          WHERE revision = ?
          ORDER BY received_at DESC, delivery_id`,
        revision,
      ),
      (row) => String(row.delivery_id),
    ).find((candidate) => candidate.startsWith(receiptPrefix));
    return {
      key: `${repoSlug}/${itemId}`,
      revision,
      deliveryId: deliveryId ?? null,
      capturedRecords: records as Array<
        CanonicalRecord & { byteLength?: number; bodyFormat?: number }
      >,
      operations: records.map((record, index) => ({
        path: `records/${repoSlug}/${sections[index]}/${itemId}.${sections[index] === "decision-packets" ? "json" : "md"}`,
        expectedDigest: record!.deleted ? null : record!.digest,
        ...(record!.content === null ? {} : { contentBase64: base64Text(record!.content) }),
      })),
    };
  }

  listCanonical(options: {
    repoSlug: string;
    section: ExactReviewTupleRecordSection;
    cursor: number;
    limit: number;
  }) {
    return this.canonicalPageSync(
      options.repoSlug,
      options.section,
      options.cursor,
      options.limit,
    ).map((row) => ({
      id: Number(row.item_id),
      digest: String(row.digest),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    }));
  }

  private canonicalPageSync(
    repoSlug: string,
    section: string,
    after: number,
    limit: number,
    coverage = false,
  ) {
    // Limit each indexed format before combining. An outer LIMIT on a UNION
    // view sorts every remaining row and can materialize old SQL bodies.
    const v2 = `SELECT item_id, digest, revision, updated_at, 2 AS body_format, coverage_repo, coverage_status,
       coverage_reviewed_at, coverage_excluded, coverage_facts, NULL AS head, 0 AS chunked
       FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE} WHERE repo_slug=? AND section=? AND item_id>? AND deleted=0 ORDER BY item_id LIMIT ?`;
    const head = coverage
      ? `CASE WHEN r.content IS NOT NULL THEN substr(r.content,1,${REVIEW_COVERAGE_HEAD_BYTES})
         ELSE (SELECT substr(c.content_base64,1,${REVIEW_COVERAGE_HEAD_BYTES * 2})
           FROM ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE} c
           WHERE c.repo_slug=r.repo_slug AND c.section=r.section AND c.item_id=r.item_id AND c.chunk_index=0) END`
      : "NULL";
    const v1 = `SELECT item_id, digest, revision, updated_at, 1 AS body_format, NULL AS coverage_repo, NULL AS coverage_status,
       NULL AS coverage_reviewed_at, 0 AS coverage_excluded, NULL AS coverage_facts,
       ${head} AS head,
       (r.content IS NULL) AS chunked
       FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} r WHERE repo_slug=? AND section=? AND item_id>? AND deleted=0
        AND NOT EXISTS (SELECT 1 FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE} v2 WHERE v2.repo_slug=r.repo_slug AND v2.section=r.section AND v2.item_id=r.item_id)
       ORDER BY item_id LIMIT ?`;
    return Array.from(
      this.storage.sql.exec(
        `SELECT * FROM (${v2}) UNION ALL SELECT * FROM (${v1}) ORDER BY item_id LIMIT ?`,
        repoSlug,
        section,
        after,
        limit,
        repoSlug,
        section,
        after,
        limit,
        limit,
      ),
    );
  }

  // Automatic, bounded read-model enrichment owned by the existing canonical
  // body reader. It never republishes a tuple or changes canonical placement,
  // digest, revision, timestamps, completion/admission history or body bytes.
  async materializeReviewCoverageFacts(
    inventory: ReviewCoverageInventorySnapshot | null,
    budget: { rows: number; bytes: number } = { rows: 32, bytes: 4 * 1024 * 1024 },
  ) {
    const result = {
      attempted: 0,
      materialized: 0,
      conflicts: 0,
      unavailable: 0,
      bytes: 0,
      bounded: false,
    };
    const maxRows = Math.max(
      0,
      Math.min(32, Number.isFinite(budget.rows) ? Math.floor(budget.rows) : 0),
    );
    const maxBytes = Math.max(
      0,
      Math.min(4 * 1024 * 1024, Number.isFinite(budget.bytes) ? Math.floor(budget.bytes) : 0),
    );
    for (const entry of inventory?.repositories ?? []) {
      if (
        (entry.observation_scope ?? "eligible") !== "eligible" ||
        !entry.complete ||
        !entry.items?.length
      )
        continue;
      for (let start = 0; start < entry.items.length; start += REVIEW_COVERAGE_FACT_QUERY_IDS) {
        if (result.attempted >= maxRows || result.bytes >= maxBytes) {
          result.bounded = true;
          return result;
        }
        const ids = entry.items
          .slice(start, start + REVIEW_COVERAGE_FACT_QUERY_IDS)
          .map((item) => item.number);
        const rows = Array.from(
          this.storage.sql.exec(
            `SELECT item_id,digest,byte_length,revision FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE}
           WHERE repo_slug=? AND section='items' AND deleted=0 AND item_id IN (${ids.map(() => "?").join(",")})
           AND (CASE WHEN json_valid(coverage_facts) THEN
             json_extract(coverage_facts,'$.sourceDigest')=digest AND json_extract(coverage_facts,'$.sourceRevision')=revision AND json_type(coverage_facts,'$.status')='text'
             ELSE 0 END) IS NOT 1 ORDER BY item_id`,
            entry.repo_slug,
            ...ids,
          ),
        );
        for (const row of rows) {
          const failureKey = `${entry.repo_slug}/${row.item_id}/${row.digest}/${row.revision}`;
          if ((this.coverageFactRetryAfter.get(failureKey) ?? 0) > Date.now()) continue;
          const bytes = Number(row.byte_length);
          if (result.attempted >= maxRows || bytes > maxBytes - result.bytes) {
            result.bounded = true;
            return result;
          }
          result.attempted++;
          result.bytes += bytes;
          try {
            const content = await this.bodies.read({ digest: String(row.digest), bytes });
            const facts = JSON.stringify({
              ...canonicalReviewCoverageRecord(content, bytes),
              sourceDigest: String(row.digest),
              sourceRevision: Number(row.revision),
            });
            const updated = Array.from(
              this.storage.sql.exec(
                `UPDATE ${EXACT_REVIEW_CANONICAL_V2_TABLE} SET coverage_facts=?
               WHERE repo_slug=? AND section='items' AND item_id=? AND deleted=0 AND digest=? AND revision=?
               AND (CASE WHEN json_valid(coverage_facts) THEN
                 json_extract(coverage_facts,'$.sourceDigest')=digest AND json_extract(coverage_facts,'$.sourceRevision')=revision AND json_type(coverage_facts,'$.status')='text'
                 ELSE 0 END) IS NOT 1 RETURNING item_id`,
                facts,
                entry.repo_slug,
                Number(row.item_id),
                String(row.digest),
                Number(row.revision),
              ),
            );
            this.coverageFactRetryAfter.delete(failureKey);
            if (updated.length) result.materialized++;
            else result.conflicts++;
          } catch {
            result.unavailable++;
            // Negative read-cache only, not a queue/admission retry. Failed
            // bodies cannot monopolize every later bounded materialization pass.
            this.coverageFactRetryAfter.set(
              failureKey,
              Date.now() + 2 * REVIEW_COVERAGE_SCAN_MAX_AGE_MS,
            );
            if (this.coverageFactRetryAfter.size > 256)
              this.coverageFactRetryAfter.delete(this.coverageFactRetryAfter.keys().next().value!);
          }
        }
      }
    }
    return result;
  }

  // Folds one page of canonical `items` records into `fleets` and returns the
  // cursor for the next page, or null after the last page. A full scan reads
  // every record head and takes seconds of CPU; the caller yields between pages
  // so queue claims, heartbeats and alarms are not held behind it.
  reviewCoverageScanPageSync(
    fleets: Map<string, ReviewCoverageFleetCounts>,
    after: ReviewCoverageScanCursor | null,
    limit: number,
    now: number,
    windowMs = REVIEW_COVERAGE_WINDOW_MS,
  ): ReviewCoverageScanCursor | null {
    const cursor = after ?? this.nextReviewCoverageRepositorySync("");
    if (!cursor) return null;
    // Canonical `items` records cover items that have reached publication; they
    // are not a complete GitHub-open inventory. Only the front matter is needed,
    // so read a bounded head and combine it with the periodically published live
    // fleet identities instead of treating missing records as nonexistent work.
    // Each page stays inside one repository: equality on (repo_slug, section)
    // and a range on item_id read the listing index in order. A cursor that
    // spans repositories makes SQLite sort every remaining row for each page.
    const rows = this.canonicalPageSync(cursor.repoSlug, "items", cursor.itemId, limit, true);
    const repoSlug = cursor.repoSlug;
    let lastItemId = cursor.itemId;
    let read = 0;
    for (const row of rows) {
      read += 1;
      lastItemId = Number(row.item_id);
      const head = reviewCoverageHeadText(row.head, Number(row.chunked) === 1);
      const fields =
        Number(row.body_format) === 2
          ? {
              repository: typeof row.coverage_repo === "string" ? row.coverage_repo : null,
              repo: null,
              review_status: typeof row.coverage_status === "string" ? row.coverage_status : null,
              reviewed_at:
                row.coverage_reviewed_at === null
                  ? null
                  : new Date(Number(row.coverage_reviewed_at)).toISOString(),
              labels: [],
            }
          : reviewCoverageFrontMatter(head);
      const repo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fields.repository ?? "")
        ? fields.repository!
        : /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fields.repo ?? "")
          ? fields.repo!
          : repoSlug;
      const fleet: ReviewCoverageFleetCounts = fleets.get(repoSlug) ?? {
        repo,
        repo_slug: repoSlug,
        tracked_records: 0,
        reviewed_recent: 0,
        stale: 0,
        failed: 0,
        expired: 0,
        unreviewed_records: 0,
        excluded: 0,
        oldest_reviewed_at: null as string | null,
      };
      fleet.records ??= new Map();
      fleet.records.set(
        lastItemId,
        Number(row.body_format) === 2
          ? typeof row.coverage_facts === "string"
            ? storedCoverageFacts(row.coverage_facts, row.digest, Number(row.revision))
            : { status: "unknown", unavailable: true }
          : reviewCoverageRecordFromFields(fields),
      );
      fleet.tracked_records += 1;
      const status = fields.review_status ?? "";
      const reviewedAtMs = fields.reviewed_at ? Date.parse(fields.reviewed_at) : Number.NaN;
      const fresh =
        status === "complete" &&
        Number.isFinite(reviewedAtMs) &&
        reviewedAtMs <= now &&
        now - reviewedAtMs < windowMs;
      if (
        Number(row.body_format) === 2
          ? Number(row.coverage_excluded) === 1
          : reviewCoverageRecordExcluded(fields.labels)
      )
        fleet.excluded += 1;
      else if (fresh) fleet.reviewed_recent += 1;
      else if (status.startsWith("stale_")) fleet.stale += 1;
      else if (status === "failed") fleet.failed += 1;
      else if (status === "complete" && Number.isFinite(reviewedAtMs)) fleet.expired += 1;
      else fleet.unreviewed_records += 1;
      if (
        Number.isFinite(reviewedAtMs) &&
        (fleet.oldest_reviewed_at === null || reviewedAtMs < Date.parse(fleet.oldest_reviewed_at))
      ) {
        fleet.oldest_reviewed_at = new Date(reviewedAtMs).toISOString();
      }
      fleets.set(repoSlug, fleet);
    }
    if (read === limit) return { repoSlug, itemId: lastItemId };
    return this.nextReviewCoverageRepositorySync(repoSlug);
  }

  private nextReviewCoverageRepositorySync(after: string): ReviewCoverageScanCursor | null {
    const [row] = Array.from(
      this.storage.sql.exec(
        `SELECT MIN(repo_slug) AS repo_slug FROM (
          SELECT MIN(repo_slug) AS repo_slug FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} WHERE repo_slug > ?
          UNION ALL SELECT MIN(repo_slug) AS repo_slug FROM ${EXACT_REVIEW_CANONICAL_V2_TABLE} WHERE repo_slug > ?)`,
        after,
        after,
      ),
    );
    return typeof row?.repo_slug === "string" ? { repoSlug: row.repo_slug, itemId: 0 } : null;
  }

  // Combines finished scan counts with the live inventory. This is cheap (one
  // entry per repository), so inventory updates apply without a new scan.
  reviewCoverageSummary(
    scanned: ReadonlyMap<string, ReviewCoverageFleetCounts>,
    now: number,
    inventory: ReviewCoverageInventorySnapshot | null,
    windowMs = REVIEW_COVERAGE_WINDOW_MS,
    scannedAt = now,
  ): ReviewCoverageSummary {
    const scanCurrent =
      Number.isFinite(scannedAt) &&
      scannedAt <= now &&
      now - scannedAt <= REVIEW_COVERAGE_SCAN_MAX_AGE_MS;
    const inventoryGeneratedAt = inventory?.generated_at ?? null;
    const inventoryGeneratedAtMs = Date.parse(inventoryGeneratedAt ?? "");
    const inventoryStatus =
      inventory === null
        ? "missing"
        : now - inventoryGeneratedAtMs > REVIEW_COVERAGE_INVENTORY_STALE_MS ||
            inventoryGeneratedAtMs > now
          ? "stale"
          : "current";
    let coverageStatus: "complete" | "unknown" =
      scanCurrent &&
      inventoryStatus === "current" &&
      !inventory!.capacity_blocked &&
      inventory!.repositories.every((entry) => entry.complete === true && entry.items !== undefined)
        ? "complete"
        : "unknown";
    const fleets = new Map(scanned);
    const inventoryBySlug = new Map(
      (inventory?.repositories ?? []).map((entry) => [entry.repo_slug, entry] as const),
    );
    for (const entry of inventory?.repositories ?? []) {
      if (fleets.has(entry.repo_slug)) continue;
      fleets.set(entry.repo_slug, {
        repo: entry.repo,
        repo_slug: entry.repo_slug,
        tracked_records: 0,
        reviewed_recent: 0,
        stale: 0,
        failed: 0,
        expired: 0,
        unreviewed_records: 0,
        excluded: 0,
        oldest_reviewed_at: null,
      });
    }
    const fleetList = [...fleets.values()]
      .map((fleet) =>
        projectReviewCoverageFleet(
          fleet,
          inventoryBySlug.get(fleet.repo_slug) ?? null,
          inventory !== null,
          scanCurrent && inventoryStatus === "current",
          now,
          windowMs,
          inventoryStatus === "current",
          inventoryGeneratedAt,
        ),
      )
      .sort((left, right) => left.repo.localeCompare(right.repo));
    if (fleetList.some((fleet) => fleet.schedulable && fleet.coverage_status !== "complete"))
      coverageStatus = "unknown";
    const totals = fleetList.reduce(
      (sum, fleet) => {
        if (!fleet.schedulable) {
          if (inventory === null) sum.tracked_records += fleet.tracked_records;
          sum.unschedulable_records += fleet.unschedulable_records;
          return sum;
        }
        sum.open_records += fleet.open_records ?? 0;
        sum.reviewable_records += fleet.reviewable_records;
        sum.tracked_records += fleet.tracked_records;
        sum.reviewed_recent += fleet.reviewed_recent;
        sum.stale += fleet.stale;
        sum.failed += fleet.failed;
        sum.expired += fleet.expired;
        sum.unreviewed_records += fleet.unreviewed_records;
        sum.untracked_open += fleet.untracked_open;
        sum.pending += fleet.pending;
        sum.excluded += fleet.excluded;
        sum.record_drift += fleet.record_drift;
        return sum;
      },
      {
        open_records: 0,
        reviewable_records: 0,
        tracked_records: 0,
        reviewed_recent: 0,
        stale: 0,
        failed: 0,
        expired: 0,
        unreviewed_records: 0,
        untracked_open: 0,
        pending: 0,
        excluded: 0,
        unschedulable_records: 0,
        record_drift: 0,
      },
    );
    return {
      cohort: "live-open-identities-v1",
      scan_status: scanCurrent ? "current" : "unknown",
      window_days: Math.round(windowMs / (24 * 60 * 60 * 1000)),
      inventory_generated_at: inventoryGeneratedAt,
      inventory_status: inventoryStatus,
      coverage_status: coverageStatus,
      fleets: fleetList,
      totals: {
        ...totals,
        coverage_percent:
          coverageStatus === "complete" && totals.reviewable_records
            ? Math.round((totals.reviewed_recent / totals.reviewable_records) * 1000) / 10
            : null,
      },
    };
  }

  listRecordRepoSlugs(): Array<{ repoSlug: string; revision: number }> {
    // Distinct repositories present in the canonical record store, with each
    // repository's latest store revision. Tombstoned rows still count: a slug
    // whose records were all deleted still exists in the store and hydration
    // must learn about it to materialize the deletions.
    // Seek to the next repository and its highest revision instead of grouping
    // every record. The recursive rows contain only repository names.
    return Array.from(
      this.storage.sql.exec(
        `WITH RECURSIVE repositories(repo_slug) AS (
           SELECT MIN(repo_slug) FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
           UNION ALL
           SELECT (SELECT MIN(repo_slug) FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
                    WHERE repo_slug > repositories.repo_slug)
             FROM repositories
            WHERE repo_slug IS NOT NULL
         )
         SELECT repo_slug,
                (SELECT MAX(store_revision)
                   FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
                  WHERE repo_slug = repositories.repo_slug) AS revision
           FROM repositories
          WHERE repo_slug IS NOT NULL
          ORDER BY repo_slug`,
      ),
      (row) => ({ repoSlug: String(row.repo_slug), revision: Number(row.revision) }),
    );
  }

  async exportRecords(options: {
    repoSlug: string;
    sections: readonly RecordSection[];
    sinceRevision: number;
    cursor: number;
    limit: number;
    maxBytes: number;
    maxSourceBytes: number;
    maxRecords: number;
  }): Promise<{ records: RecordExportEntry[]; nextCursor: number | null; watermark: number }> {
    // Snapshot builders use the first page's revision as their replay boundary.
    const watermark = this.currentExportRevisionSync();
    const sections = [...new Set(options.sections)];
    const placeholders = sections.map(() => "?").join(", ");
    const rowLimit = Math.min(options.limit, options.maxRecords);
    if (!sections.length) return { records: [], nextCursor: null, watermark };
    // Read a bounded range from each section, then merge before joining source
    // metadata. A single IN query otherwise sorts every matching revision.
    const sectionPages = sections
      .map(
        () => `SELECT * FROM (
          SELECT * FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
            INDEXED BY exact_review_record_export_by_repo_section_revision
           WHERE repo_slug = ? AND section = ? AND store_revision > ?
           ORDER BY store_revision LIMIT ?
        )`,
      )
      .join(" UNION ALL ");
    const rows = Array.from(
      this.storage.sql.exec(
        `WITH candidates AS (${sectionPages}),
         page AS (SELECT * FROM candidates ORDER BY store_revision LIMIT ?)
         SELECT export.repo_slug, export.section, export.record_id, export.digest,
                export.deleted, export.revision, export.store_revision, export.source,
                export.updated_at,
                CASE
                  WHEN export.deleted = 1 THEN '0'
                  WHEN export.source = 'canonical' AND export.section <> 'commits'
                    THEN CAST(COALESCE(canonical_v2.byte_length, canonical.byte_length) AS TEXT)
                  ELSE CAST(backfill.byte_length AS TEXT)
                END AS source_byte_length
           FROM page export
           LEFT JOIN ${EXACT_REVIEW_CANONICAL_V2_TABLE} canonical_v2
             ON export.deleted = 0 AND export.source = 'canonical' AND export.section <> 'commits'
            AND canonical_v2.repo_slug=export.repo_slug AND canonical_v2.section=export.section
            AND canonical_v2.item_id=CAST(export.record_id AS INTEGER)
           LEFT JOIN ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} canonical
             ON canonical_v2.item_id IS NULL AND export.deleted = 0
            AND export.source = 'canonical'
            AND export.section <> 'commits'
            AND canonical.repo_slug = export.repo_slug
            AND canonical.section = export.section
            AND canonical.item_id = CAST(export.record_id AS INTEGER)
           LEFT JOIN ${EXACT_REVIEW_RECORD_BACKFILL_TABLE} backfill
             ON export.deleted = 0
            AND (export.source = 'backfill' OR export.section = 'commits')
            AND backfill.repo_slug = export.repo_slug
            AND backfill.section = export.section
            AND backfill.record_id = export.record_id
          ORDER BY export.store_revision`,
        ...sections.flatMap((section) => [
          options.repoSlug,
          section,
          Math.max(options.sinceRevision, options.cursor),
          rowLimit,
        ]),
        rowLimit,
      ),
    );
    const selectedRows: Record<string, unknown>[] = [];
    let sourceBytes = 0;
    for (const row of rows) {
      if (selectedRows.length >= options.maxRecords) break;
      const byteLength = recordExportSourceByteLength(row);
      if (selectedRows.length > 0 && byteLength > options.maxSourceBytes - sourceBytes) {
        break;
      }
      selectedRows.push(row);
      sourceBytes += byteLength;
    }
    const capturedLast = Number(selectedRows.at(-1)?.store_revision ?? 0);
    const capturedHasMore =
      capturedLast > 0 &&
      Array.from(
        this.storage.sql.exec(
          `SELECT 1 FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE} export INDEXED BY exact_review_record_export_by_repo_section_revision
       WHERE export.repo_slug=? AND export.section IN (${placeholders}) AND export.store_revision>? LIMIT 1`,
          options.repoSlug,
          ...sections,
          Math.max(options.sinceRevision, capturedLast),
        ),
      ).length > 0;
    const sourceRows = this.readExportSourceRowsSync(options.repoSlug, selectedRows);
    const captures = selectedRows.map((row) =>
      this.captureExportEntrySync(
        row,
        sourceRows.get(`${String(row.section)}/${String(row.record_id)}`),
      ),
    );
    const records: RecordExportEntry[] = [];
    let responseBytes = 0;
    for (const [index, row] of selectedRows.entries()) {
      const sourceRow = sourceRows.get(`${String(row.section)}/${String(row.record_id)}`);
      if (Number(row.deleted) !== 1 && !sourceRow) {
        throw new RecordExportConsistencyError("record export source missing");
      }
      const entry = await this.resolveExportCapture(captures[index]!);
      const entryBytes = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      if (records.length && responseBytes + entryBytes > options.maxBytes) break;
      records.push(entry);
      responseBytes += entryBytes;
    }
    const lastRevision = records.at(-1)?.storeRevision ?? null;
    const hasMore = capturedHasMore || records.length < selectedRows.length;
    return {
      records,
      nextCursor:
        lastRevision !== null && (records.length < rows.length || hasMore) ? lastRevision : null,
      watermark,
    };
  }

  publishCanonicalCommits(
    repoSlug: string,
    records: readonly CanonicalCommitRecordInput[],
    now: number,
  ) {
    return this.storage.transactionSync(() => {
      const result = { inserted: 0, unchanged: 0 };
      for (const record of records) {
        const existing = Array.from(
          this.storage.sql.exec(
            `SELECT digest, deleted, revision, source
               FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
              WHERE repo_slug = ? AND section = ? AND record_id = ?`,
            repoSlug,
            record.section,
            record.id,
          ),
        )[0];
        if (existing) {
          if (Number(existing.deleted) === 0 && String(existing.digest) === record.digest) {
            result.unchanged += 1;
            continue;
          }
          throw new Error(
            `conflicting canonical commit record for ${repoSlug}/${record.section}/${record.id}`,
          );
        }
        this.writeBackfillRecordSync(repoSlug, record, now);
        const storeRevision = this.nextExportRevisionSync();
        this.storage.sql.exec(
          `INSERT INTO ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
             (repo_slug, section, record_id, digest, deleted, revision, store_revision,
              source, updated_at)
           VALUES (?, ?, ?, ?, 0, 1, ?, 'canonical', ?)`,
          repoSlug,
          record.section,
          record.id,
          record.digest,
          storeRevision,
          now,
        );
        result.inserted += 1;
      }
      return { ...result, watermark: this.currentExportRevisionSync() };
    });
  }

  currentExportRevision() {
    return this.currentExportRevisionSync();
  }

  snapshotRecordCount(repoSlug: string, watermark: number): number {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
       WHERE repo_slug = ? AND deleted = 0 AND store_revision <= ?`,
        repoSlug,
        watermark,
      ),
    )[0];
    return Number(row?.count ?? 0);
  }

  snapshotRecordIdentities(
    repoSlug: string,
    watermark = Number.MAX_SAFE_INTEGER,
  ): RecordSnapshotIdentity[] {
    // Bound by revision before sorting; the primary key's natural section/id
    // order otherwise tempts SQLite to read the whole repository.
    return Array.from(
      this.storage.sql.exec(
        `SELECT section, record_id
           FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
             INDEXED BY exact_review_record_export_by_repo_revision
          WHERE repo_slug = ? AND deleted = 0 AND store_revision <= ?
          ORDER BY section, record_id`,
        repoSlug,
        watermark,
      ),
      (row) => ({
        section: String(row.section) as RecordSection,
        id: String(row.record_id),
      }),
    );
  }

  readExportRecord(repoSlug: string, section: RecordSection, id: string): RecordExportEntry | null {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT repo_slug, section, record_id, digest, deleted, revision, store_revision,
                source, updated_at
           FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
          WHERE repo_slug = ? AND section = ? AND record_id = ?`,
        repoSlug,
        section,
        id,
      ),
    )[0];
    return row ? this.recordExportEntrySync(row) : null;
  }

  recordAnsweredPush(repoSlug: string, number: number, head: string, pushedAt: number) {
    this.storage.sql.exec(
      `UPDATE ${PR_REVIEW_ANSWER_TABLE} SET pushed_head = ?, pushed_at = ?
       WHERE repo_slug = ? AND item_id = ? AND answered = 1 AND (pushed_at IS NULL OR pushed_at <= ?)`,
      head,
      pushedAt,
      repoSlug,
      number,
      pushedAt,
    );
  }

  recentAnsweredPushes(repoSlug: string, now: number) {
    return Array.from(
      this.storage.sql.exec(
        `SELECT item_id, pushed_head, pushed_at FROM ${PR_REVIEW_ANSWER_TABLE}
       WHERE repo_slug = ? AND pushed_at >= ? ORDER BY pushed_at DESC LIMIT 256`,
        repoSlug,
        now - 24 * 60 * 60_000,
      ),
    );
  }

  hasCompletedPullRequestReview(repoSlug: string, itemId: number): boolean {
    repoSlug = repoSlug.toLowerCase();
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT answered FROM ${PR_REVIEW_ANSWER_TABLE} WHERE repo_slug = ? AND item_id = ?`,
        repoSlug,
        itemId,
      ),
    )[0];
    if (row) return Number(row.answered) === 1;
    // Seed upgraded stores lazily from either canonical or imported records,
    // before a later failed review can overwrite the prior completed answer.
    let staleSource = false;
    const answered = (["items", "closed"] as const).some((section) => {
      if (this.readCanonicalMetadataSync(repoSlug, section, itemId)?.bodyFormat === 2) return false;
      const record = this.readExportRecord(repoSlug, section, String(itemId));
      if (
        record?.content == null ||
        record.deleted ||
        !isCompletedPullRequestReview(record.content)
      )
        return false;
      const [publication] = this.storage.sql.exec(
        `SELECT publication.lifecycle_json
           FROM ${CANONICAL_READ_TABLE} AS record
           JOIN ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE} AS publication
             ON publication.canonical_target_key = record.item_key
            AND publication.commit_sha = 'do-revision:' || record.revision
            AND publication.state = 'published'
          WHERE record.repo_slug = ? AND record.section = ? AND record.item_id = ?
          LIMIT 1`,
        repoSlug,
        section,
        itemId,
      );
      const lifecycle = storedDirectPublicationLifecycle(publication?.lifecycle_json);
      if (lifecycle?.kind === "requeue") {
        staleSource = true;
        return false;
      }
      // Old pruning discarded receipts without recording stale-source outcomes.
      // Missing provenance cannot permanently consume the first valid answer.
      return lifecycle !== null;
    });
    if (answered || staleSource)
      this.storage.sql.exec(
        `INSERT INTO ${PR_REVIEW_ANSWER_TABLE} (repo_slug, item_id, answered) VALUES (?, ?, ?)`,
        repoSlug,
        itemId,
        Number(answered),
      );
    return answered;
  }

  count(): number {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}`,
      ),
    )[0];
    return Number(row?.count ?? 0);
  }

  list(): DirectPublicationRow[] {
    return Array.from(
      this.storage.sql.exec(
        `SELECT * FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE} ORDER BY item_key, revision`,
      ),
      directPublicationRow,
    );
  }

  get(itemKey: string, revision: number): DirectPublicationRow | null {
    return this.readSync(itemKey, revision);
  }

  /** Highest retained receipt revision for a fence, in any state; 0 when none. */
  maxRevision(itemKey: string): number {
    // item_key always mirrors fence_key, and the primary key indexes it.
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT MAX(revision) AS max_revision FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
          WHERE item_key = ?`,
        itemKey,
      ),
    )[0] as { max_revision?: unknown } | undefined;
    const revision = Number(row?.max_revision || 0);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
  }

  pruneTerminalSync(now: number) {
    // Seed both completed and stale-source outcomes before pruning old receipts.
    // Otherwise an upgrade can lose the only proof that a PR was answered.
    const publishedRecords = Array.from(
      this.storage.sql.exec(
        `SELECT DISTINCT canonical_target_key
         FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
        WHERE state = 'published' AND rowid IN (
            ${terminalReceiptPruneSql()}
          )`,
        now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
      ),
    );
    for (const record of publishedRecords) {
      const [repo, itemId] = String(record.canonical_target_key).split("#");
      this.hasCompletedPullRequestReview(repo!.replaceAll("/", "-"), Number(itemId));
    }
    return Array.from(
      this.storage.sql.exec(
        `DELETE FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
          WHERE rowid IN (
            ${terminalReceiptPruneSql()}
          )
          RETURNING item_key`,
        now - EXACT_REVIEW_DIRECT_PUBLICATION_RETENTION_MS,
      ),
    ).length;
  }

  backfillShadowUpperRowidSync(): number {
    const [row] = this.storage.sql.exec(
      `SELECT COALESCE(MAX(rowid), 0) AS upper_rowid FROM ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}`,
    );
    return Number(row?.upper_rowid ?? 0);
  }

  hydrationCleanupUpperRowidSync(): number {
    const [row] = this.storage.sql.exec(
      `SELECT COALESCE(MAX(rowid), 0) AS upper_rowid FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}`,
    );
    return Number(row?.upper_rowid ?? 0);
  }

  async prepareHydrationCleanup(
    afterRowid: number,
    upperRowid: number,
  ): Promise<HydrationCleanupPass> {
    // Seek raw identities first. Neither cache-free records nor active prefixes
    // can turn one alarm into a scan of the entire store.
    const candidates = Array.from(
      this.storage.sql.exec(
        `SELECT rowid, repo_slug, section, CAST(item_id AS TEXT) AS item_id FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}
        WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 64`,
        afterRowid,
        upperRowid,
      ),
    );
    const steps: HydrationCleanupPass["steps"] = [];
    const seen = new Set<string>();
    let sourceBytes = 0;
    candidates: for (const candidate of candidates) {
      const repoSlug = String(candidate.repo_slug);
      const itemId = Number(candidate.item_id);
      if (!Number.isSafeInteger(itemId) || itemId < 1 || String(itemId) !== candidate.item_id) {
        steps.push({ rowid: Number(candidate.rowid), unresolved: true });
        continue;
      }
      const key = `${repoSlug}/${itemId}`;
      if (["items", "closed"].includes(String(candidate.section)) && !seen.has(key)) {
        const rows = this.hydrationTupleRowsSync(repoSlug, itemId);
        const primaries = rows.filter(
          (row) => ["items", "closed"].includes(String(row.section)) && Number(row.deleted) === 0,
        );
        const bytes = primaries.reduce((sum, row) => sum + Number(row.byte_length), 0);
        // Valid tuple files are capped at 2 MiB each, below the 8 MiB pass
        // budget. Preserve malformed legacy metadata without stranding the scan.
        if (
          primaries.some(
            (row) =>
              !Number.isSafeInteger(Number(row.byte_length)) ||
              Number(row.byte_length) < 0 ||
              Number(row.byte_length) > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES,
          )
        ) {
          seen.add(key);
          steps.push({ rowid: Number(candidate.rowid), unresolved: true });
          continue;
        }
        if (
          seen.size >= HYDRATION_CLEANUP_MAX_TUPLES ||
          sourceBytes + bytes > HYDRATION_CLEANUP_MAX_BYTES
        )
          break;
        seen.add(key);
        sourceBytes += bytes;
        const operations: CanonicalDirectPublicationOperation[] = [];
        for (const row of primaries) {
          const section = String(row.section) as ExactReviewTupleRecordSection;
          let record: CanonicalRecord | null;
          try {
            record = this.readCanonicalContentSync(repoSlug, section, itemId);
          } catch (error) {
            if (!(error instanceof RecordExportConsistencyError)) throw error;
            steps.push({ rowid: Number(candidate.rowid), unresolved: true });
            continue candidates;
          }
          if (record?.content == null) {
            steps.push({ rowid: Number(candidate.rowid), unresolved: true });
            continue candidates;
          }
          const originalBytes = new TextEncoder().encode(record.content);
          if (originalBytes.byteLength !== Number(row.byte_length)) {
            steps.push({ rowid: Number(candidate.rowid), unresolved: true });
            continue candidates;
          }
          const operation = await prepareStoredReport({
            path: `records/${repoSlug}/${section}/${itemId}.md`,
            mode: "100644",
            deleted: false,
            repoSlug,
            section,
            itemId,
            content: record.content,
            digest: record.digest,
            bytes: originalBytes.byteLength,
          });
          if (operation.storedContent) {
            if ((await sha256Hex(originalBytes)) !== row.digest) {
              steps.push({ rowid: Number(candidate.rowid), unresolved: true });
              continue candidates;
            }
            operations.push(operation);
          }
        }
        if (operations.length) {
          steps.push({
            rowid: Number(candidate.rowid),
            tuple: {
              repoSlug,
              itemId,
              rows,
              exports: this.hydrationTupleExportsSync(repoSlug, itemId),
              operations,
            },
          });
          continue;
        }
      }
      steps.push({ rowid: Number(candidate.rowid) });
    }
    return {
      steps,
      prepared: await this.prepareCanonicalWrites(
        steps.flatMap((step) => step.tuple?.operations ?? []),
      ),
      upperRowid,
      complete: steps.length === candidates.length && candidates.length < 64,
    };
  }

  retireHydrationCacheSync(pass: HydrationCleanupPass, afterRowid: number, now: number) {
    let scanned = 0;
    let retired = 0;
    let retiredBytes = 0;
    let deferredAfterRowid: number | null = null;
    let conflicts = 0;
    for (const step of pass.steps) {
      if (step.unresolved) {
        deferredAfterRowid ??= afterRowid;
        conflicts += 1;
        afterRowid = step.rowid;
        scanned += 1;
        continue;
      }
      const tuple = step.tuple;
      if (tuple) {
        const { repoSlug, itemId, rows, exports, operations } = tuple;
        // Compare revisions and export sequences, not just bytes: a same-byte
        // publication during hashing still owns a newer authoritative tuple.
        if (
          JSON.stringify(rows) !== JSON.stringify(this.hydrationTupleRowsSync(repoSlug, itemId)) ||
          JSON.stringify(exports) !==
            JSON.stringify(this.hydrationTupleExportsSync(repoSlug, itemId)) ||
          rows.some(
            (row) =>
              !exports.some(
                (entry) =>
                  entry.section === row.section &&
                  entry.source === "canonical" &&
                  entry.revision === row.revision &&
                  entry.digest === row.digest &&
                  entry.deleted === row.deleted,
              ),
          ) ||
          exports.length !== rows.length
        ) {
          deferredAfterRowid ??= afterRowid;
          conflicts += 1;
          afterRowid = step.rowid;
          scanned += 1;
          continue;
        }
        this.hasCompletedPullRequestReview(repoSlug, itemId);
        const revision = this.nextTupleRevisionSync(repoSlug, itemId);
        for (const row of rows) {
          const operation = operations.find((operation) => operation.section === row.section);
          if (operation) {
            // Maintenance preserves the producer's identity; it is not a new
            // authenticated publication and must not synthesize a receipt.
            this.writeCanonicalOperationSync(
              operation,
              {
                canonicalTargetKey: String(row.item_key),
                identity: { claimGeneration: Number(row.claim_generation) },
              },
              now,
              revision,
              pass.prepared,
            );
            retiredBytes += operation.bytes - operation.storedContent!.bytes;
          } else {
            this.storage.sql.exec(
              `UPDATE ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} SET revision = ?, updated_at = ?
              WHERE repo_slug = ? AND section = ? AND item_id = ?`,
              revision,
              now,
              repoSlug,
              String(row.section),
              itemId,
            );
            this.storage.sql.exec(
              `UPDATE ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
              SET revision = ?, store_revision = ?, updated_at = ?
              WHERE repo_slug = ? AND section = ? AND record_id = ?`,
              revision,
              this.nextExportRevisionSync(),
              now,
              repoSlug,
              String(row.section),
              String(itemId),
            );
          }
        }
        retired += operations.length;
      }
      afterRowid = step.rowid;
      scanned += 1;
    }
    return {
      afterRowid: pass.complete ? pass.upperRowid : afterRowid,
      scanned,
      retired,
      retiredBytes,
      complete: pass.complete || afterRowid === pass.upperRowid,
      deferredAfterRowid,
      conflicts,
    };
  }

  private hydrationTupleRowsSync(repoSlug: string, itemId: number) {
    return Array.from(
      this.storage.sql.exec(
        `SELECT rowid, section, digest, byte_length, chunk_count, deleted, revision, item_key, claim_generation, updated_at
         FROM ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} WHERE repo_slug = ? AND item_id = ?
          AND section IN ('items', 'closed', 'plans', 'decision-packets') ORDER BY section`,
        repoSlug,
        itemId,
      ),
    );
  }

  private hydrationTupleExportsSync(repoSlug: string, itemId: number) {
    return Array.from(
      this.storage.sql.exec(
        `SELECT section, digest, deleted, revision, store_revision, source, updated_at
         FROM ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE} WHERE repo_slug = ? AND record_id = ?
          AND section IN ('items', 'closed', 'plans', 'decision-packets') ORDER BY section`,
        repoSlug,
        String(itemId),
      ),
    );
  }

  pruneBackfillShadowsSync(afterRowid: number, upperRowid: number) {
    // Limit raw identities before joining owners: commits and unresolved rows
    // must advance the finite sweep without turning a pass into a full scan.
    const rows = Array.from(
      this.storage.sql.exec(
        `SELECT candidate.*, export.source, export.revision AS export_revision,
                export.digest AS export_digest, export.deleted AS export_deleted,
                CAST(COALESCE(canonical_v2.item_id,canonical.item_id) AS TEXT) AS canonical_id, COALESCE(canonical_v2.revision,canonical.revision) AS canonical_revision,
                COALESCE(canonical_v2.digest,canonical.digest) AS canonical_digest, COALESCE(canonical_v2.deleted,canonical.deleted) AS canonical_deleted
           FROM (
             SELECT rowid AS candidate_rowid, repo_slug, section, record_id, byte_length
               FROM ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}
              WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ${BACKFILL_SHADOW_PRUNE_LIMIT}
           ) candidate
           LEFT JOIN ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE} export
             ON export.repo_slug = candidate.repo_slug AND export.section = candidate.section
            AND export.record_id = candidate.record_id
           LEFT JOIN ${EXACT_REVIEW_CANONICAL_V2_TABLE} canonical_v2
             ON canonical_v2.repo_slug=candidate.repo_slug AND canonical_v2.section=candidate.section
            AND canonical_v2.item_id=CAST(candidate.record_id AS INTEGER)
           LEFT JOIN ${EXACT_REVIEW_CANONICAL_RECORD_TABLE} canonical
             ON canonical_v2.item_id IS NULL AND canonical.repo_slug = candidate.repo_slug AND canonical.section = candidate.section
            AND canonical.item_id = CAST(candidate.record_id AS INTEGER)
          ORDER BY candidate.candidate_rowid`,
        afterRowid,
        upperRowid,
      ),
    );
    let retired = 0;
    let retiredBytes = 0;
    for (const row of rows) {
      // Commit bodies intentionally live in backfill even with a canonical
      // export pointer. Numeric aliases must not inherit another row's owner.
      if (
        row.section === "commits" ||
        row.record_id !== row.canonical_id ||
        row.source !== "canonical" ||
        row.canonical_revision !== row.export_revision ||
        row.canonical_deleted !== row.export_deleted ||
        row.canonical_digest !== row.export_digest
      )
        continue;
      this.deleteBackfillShadowSync(
        String(row.repo_slug),
        String(row.section),
        String(row.record_id),
      );
      retired += 1;
      retiredBytes += Number(row.byte_length);
    }
    const nextRowid = Number(rows.at(-1)?.candidate_rowid ?? upperRowid);
    return {
      scanned: rows.length,
      retired,
      retiredBytes,
      afterRowid: nextRowid,
      complete: rows.length < BACKFILL_SHADOW_PRUNE_LIMIT || nextRowid === upperRowid,
    };
  }

  private deleteBackfillShadowSync(repoSlug: string, section: string, id: string) {
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_RECORD_BACKFILL_CHUNK_TABLE}
        WHERE repo_slug = ? AND section = ? AND record_id = ?`,
      repoSlug,
      section,
      id,
    );
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}
        WHERE repo_slug = ? AND section = ? AND record_id = ?`,
      repoSlug,
      section,
      id,
    );
  }

  private readSync(itemKey: string, revision: number) {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT * FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
          WHERE item_key = ? AND revision = ?`,
        itemKey,
        revision,
      ),
    )[0];
    return row ? directPublicationRow(row) : null;
  }

  private readCanonicalMetadataSync(
    repoSlug: string,
    section: ExactReviewTupleRecordSection,
    itemId: number,
    sourceRow?: Record<string, unknown>,
  ) {
    const row =
      sourceRow ??
      Array.from(
        this.storage.sql.exec(
          `SELECT content, digest, byte_length, chunk_count, body_format, deleted, revision, updated_at
           FROM ${CANONICAL_READ_TABLE}
          WHERE repo_slug = ? AND section = ? AND item_id = ?`,
          repoSlug,
          section,
          itemId,
        ),
      )[0];
    if (!row) return null;
    return {
      repoSlug,
      section,
      itemId,
      content: row.content === null ? null : String(row.content),
      digest: row.digest === null ? null : String(row.digest),
      bodyFormat: Number(row.body_format ?? 1),
      byteLength: Number(row.byte_length),
      chunkCount: Number(row.chunk_count),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
      deleted: Number(row.deleted) === 1,
    };
  }

  private writeCanonicalOperationSync(
    operation: CanonicalDirectPublicationOperation,
    plan: { canonicalTargetKey: string; identity: { claimGeneration: number } },
    now: number,
    revision: number,
    prepared: ReadonlySet<string> = new Set(),
  ) {
    const format = this.storageFormatSync();
    if (operation.section === "items" || operation.section === "closed") {
      this.hasCompletedPullRequestReview(operation.repoSlug, operation.itemId);
    }
    if (operation.storedContent) operation = { ...operation, ...operation.storedContent };
    if (format === 2) {
      if (operation.content !== null && !prepared.has(operation.digest!))
        throw new CanonicalBodyUnavailableError();
      this.writeV2MetadataSync(
        {
          repo_slug: operation.repoSlug,
          section: operation.section,
          item_id: operation.itemId,
          digest: operation.digest,
          byte_length: operation.bytes,
          deleted: Number(operation.content === null),
          revision,
          item_key: plan.canonicalTargetKey,
          claim_generation: plan.identity.claimGeneration,
          updated_at: now,
        },
        operation.content,
      );
      this.deleteV1CanonicalSync(operation.repoSlug, operation.itemId, operation.section);
    } else {
      this.storage.sql.exec(
        `DELETE FROM ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE}
        WHERE repo_slug = ? AND section = ? AND item_id = ?`,
        operation.repoSlug,
        operation.section,
        operation.itemId,
      );
      const chunked =
        operation.content !== null && operation.bytes > EXACT_REVIEW_CANONICAL_INLINE_BYTES;
      const chunks = chunked
        ? byteChunks(operation.content!, EXACT_REVIEW_CANONICAL_CHUNK_BYTES)
        : [];
      this.storage.sql.exec(
        `INSERT INTO ${EXACT_REVIEW_CANONICAL_RECORD_TABLE}
         (repo_slug, section, item_id, content, digest, byte_length, chunk_count, deleted,
          revision, item_key, claim_generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_slug, section, item_id) DO UPDATE SET
         content = excluded.content,
         digest = excluded.digest,
         byte_length = excluded.byte_length,
         chunk_count = excluded.chunk_count,
         deleted = excluded.deleted,
         revision = excluded.revision,
         item_key = excluded.item_key,
         claim_generation = excluded.claim_generation,
         updated_at = excluded.updated_at`,
        operation.repoSlug,
        operation.section,
        operation.itemId,
        operation.content === null || chunked ? null : operation.content,
        operation.digest,
        operation.bytes,
        chunks.length,
        operation.content === null ? 1 : 0,
        revision,
        plan.canonicalTargetKey,
        plan.identity.claimGeneration,
        now,
      );
      for (let index = 0; index < chunks.length; index += 1) {
        this.storage.sql.exec(
          `INSERT INTO ${EXACT_REVIEW_CANONICAL_RECORD_CHUNK_TABLE}
           (repo_slug, section, item_id, chunk_index, content_base64)
         VALUES (?, ?, ?, ?, ?)`,
          operation.repoSlug,
          operation.section,
          operation.itemId,
          index,
          chunks[index],
        );
      }
    }
    const storeRevision = this.nextExportRevisionSync();
    this.storage.sql.exec(
      `INSERT INTO ${EXACT_REVIEW_RECORD_EXPORT_INDEX_TABLE}
         (repo_slug, section, record_id, digest, deleted, revision, store_revision,
          source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'canonical', ?)
       ON CONFLICT(repo_slug, section, record_id) DO UPDATE SET
         digest = excluded.digest,
         deleted = excluded.deleted,
         revision = excluded.revision,
         store_revision = excluded.store_revision,
         source = 'canonical',
         updated_at = excluded.updated_at`,
      operation.repoSlug,
      operation.section,
      String(operation.itemId),
      operation.digest,
      operation.content === null ? 1 : 0,
      revision,
      storeRevision,
      now,
    );
    // The export now selects this canonical version, including tombstones.
    // Remove its unreachable import only after both writes, in the same commit.
    this.deleteBackfillShadowSync(operation.repoSlug, operation.section, String(operation.itemId));
  }

  private nextTupleRevisionSync(repoSlug: string, itemId: number): number {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT COALESCE(MAX(revision), 0) AS revision
           FROM ${CANONICAL_READ_TABLE}
          WHERE repo_slug = ? AND section IN ('items', 'closed', 'plans', 'decision-packets')
            AND item_id = ?`,
        repoSlug,
        itemId,
      ),
    )[0];
    const current = Number(row?.revision ?? 0);
    if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
      throw new Error(`invalid canonical tuple revision for ${repoSlug}/${itemId}`);
    }
    return current + 1;
  }

  private nextExportRevisionSync() {
    const row = Array.from(
      this.storage.sql.exec(
        `UPDATE ${EXACT_REVIEW_RECORD_EXPORT_META_TABLE}
            SET current_revision = current_revision + 1
          WHERE singleton_id = 1
          RETURNING current_revision`,
      ),
    )[0];
    const revision = Number(row?.current_revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new RecordExportConsistencyError("record export revision allocation failed");
    }
    return revision;
  }

  private currentExportRevisionSync() {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT current_revision FROM ${EXACT_REVIEW_RECORD_EXPORT_META_TABLE}
          WHERE singleton_id = 1`,
      ),
    )[0];
    const revision = Number(row?.current_revision ?? 0);
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new RecordExportConsistencyError("invalid record export revision watermark");
    }
    return revision;
  }

  private readExportSourceRowsSync(repoSlug: string, rows: Record<string, unknown>[]) {
    const canonical: Array<[string, number]> = [];
    const backfill: Array<[string, string]> = [];
    for (const row of rows) {
      if (Number(row.deleted) === 1) continue;
      if (String(row.source) === "canonical" && row.section !== "commits") {
        canonical.push([String(row.section), Number(row.record_id)]);
      } else {
        backfill.push([String(row.section), String(row.record_id)]);
      }
    }
    if (!canonical.length && !backfill.length) return new Map<string, Record<string, unknown>>();
    // Load only the byte-budgeted identities. JSON arrays keep the binding
    // count fixed even for 200 records; chunks still use the existing reader.
    return new Map(
      Array.from(
        this.storage.sql.exec(
          `SELECT section, CAST(item_id AS TEXT) AS record_id, content, digest,
                  byte_length, chunk_count, body_format, deleted, revision, updated_at
             FROM ${CANONICAL_READ_TABLE}
            WHERE repo_slug = ? AND (section, item_id) IN (
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                FROM json_each(?)
            )
            UNION ALL
           SELECT section, record_id, content, digest, byte_length, chunk_count,
                  1 AS body_format, 0 AS deleted, 0 AS revision, updated_at
             FROM ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}
            WHERE repo_slug = ? AND (section, record_id) IN (
              SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                FROM json_each(?)
            )`,
          repoSlug,
          JSON.stringify(canonical),
          repoSlug,
          JSON.stringify(backfill),
        ),
        (row) => [`${String(row.section)}/${String(row.record_id)}`, row] as const,
      ),
    );
  }

  private recordExportEntrySync(
    row: Record<string, unknown>,
    sourceRow?: Record<string, unknown>,
  ): RecordExportEntry {
    const repoSlug = String(row.repo_slug);
    const section = String(row.section) as RecordSection;
    const id = String(row.record_id);
    const deleted = Number(row.deleted) === 1;
    let content: string | null = null;
    if (!deleted) {
      if (String(row.source) === "canonical" && section !== "commits") {
        const itemId = Number(id);
        if (!Number.isSafeInteger(itemId) || itemId < 1) {
          throw new RecordExportConsistencyError(
            `invalid canonical export identity: ${repoSlug}/${section}/${id}`,
          );
        }
        let canonical: CanonicalRecord | null;
        try {
          canonical = this.readCanonicalContentSync(repoSlug, section, itemId, sourceRow);
        } catch (error) {
          if (error instanceof RecordExportConsistencyError) throw error;
          throw new RecordExportConsistencyError("canonical export content is malformed", {
            cause: error,
          });
        }
        if (!canonical || canonical.deleted || canonical.content === null) {
          throw new RecordExportConsistencyError(
            `canonical export content missing: ${repoSlug}/${section}/${id}`,
          );
        }
        content = canonical.content;
      } else {
        content = this.readBackfillContentSync(repoSlug, section, id, sourceRow);
      }
    }
    return {
      repoSlug,
      section,
      id,
      content,
      digest: row.digest === null ? null : String(row.digest),
      revision: Number(row.revision),
      storeRevision: Number(row.store_revision),
      updatedAt: Number(row.updated_at),
      deleted,
    };
  }

  private writeBackfillRecordSync(
    repoSlug: string,
    record: CanonicalCommitRecordInput,
    now: number,
  ) {
    const chunked = record.bytes > EXACT_REVIEW_CANONICAL_INLINE_BYTES;
    const chunks = chunked ? byteChunks(record.content, EXACT_REVIEW_CANONICAL_CHUNK_BYTES) : [];
    this.storage.sql.exec(
      `INSERT INTO ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}
         (repo_slug, section, record_id, content, digest, byte_length, chunk_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      repoSlug,
      record.section,
      record.id,
      chunked ? null : record.content,
      record.digest,
      record.bytes,
      chunks.length,
      now,
    );
    for (let index = 0; index < chunks.length; index += 1) {
      this.storage.sql.exec(
        `INSERT INTO ${EXACT_REVIEW_RECORD_BACKFILL_CHUNK_TABLE}
           (repo_slug, section, record_id, chunk_index, content_base64)
         VALUES (?, ?, ?, ?, ?)`,
        repoSlug,
        record.section,
        record.id,
        index,
        chunks[index],
      );
    }
  }

  private readBackfillContentSync(
    repoSlug: string,
    section: RecordSection,
    id: string,
    sourceRow?: Record<string, unknown>,
  ) {
    const row =
      sourceRow ??
      Array.from(
        this.storage.sql.exec(
          `SELECT content, byte_length, chunk_count
           FROM ${EXACT_REVIEW_RECORD_BACKFILL_TABLE}
          WHERE repo_slug = ? AND section = ? AND record_id = ?`,
          repoSlug,
          section,
          id,
        ),
      )[0];
    if (!row) {
      throw new RecordExportConsistencyError(
        `backfill export content missing: ${repoSlug}/${section}/${id}`,
      );
    }
    if (row.content !== null) return String(row.content);
    const chunks = Array.from(
      this.storage.sql.exec(
        `SELECT chunk_index, content_base64
           FROM ${EXACT_REVIEW_RECORD_BACKFILL_CHUNK_TABLE}
          WHERE repo_slug = ? AND section = ? AND record_id = ?
          ORDER BY chunk_index`,
        repoSlug,
        section,
        id,
      ),
    );
    if (chunks.length !== Number(row.chunk_count)) {
      throw new RecordExportConsistencyError(
        `backfill export chunk count mismatch: ${repoSlug}/${section}/${id}`,
      );
    }
    try {
      const parts = chunks.map((chunk) => base64Bytes(String(chunk.content_base64)));
      const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      if (bytes.byteLength !== Number(row.byte_length)) {
        throw new RecordExportConsistencyError(
          `backfill export byte count mismatch: ${repoSlug}/${section}/${id}`,
        );
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      if (error instanceof RecordExportConsistencyError) throw error;
      throw new RecordExportConsistencyError("backfill export content is malformed", {
        cause: error,
      });
    }
  }

  private insertSync(row: DirectPublicationRow) {
    this.storage.sql.exec(
      `INSERT INTO ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
       (item_key, canonical_target_key, fence_key, revision,
        identity_item_key, identity_revision, claim_generation,
        operations_json, lifecycle_json, total_bytes, file_count, state, attempts, created_at, updated_at,
        next_attempt_at, commit_sha, failure_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.fenceKey,
      row.canonicalTargetKey,
      row.fenceKey,
      row.revision,
      row.identity.fenceKey,
      row.identity.revision,
      row.identity.claimGeneration,
      JSON.stringify(row.operations),
      JSON.stringify(row.lifecycle ?? {}),
      row.totalBytes,
      row.operations.length,
      row.state,
      row.attempts,
      row.createdAt,
      row.updatedAt,
      row.nextAttemptAt,
      row.commitSha,
      row.failureReason,
    );
  }
}

// These are explicit operator attestations, not claims that the R2 binding can
// inspect lifecycle policy. The reviewed hash binds the actual supplied evidence.
export function canonicalTieringAttestation(value: unknown): CanonicalTieringGates {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("canonical tiering attestation required");
  const input = value as Record<string, unknown>,
    floor = input.rollbackFloor as Record<string, unknown> | undefined,
    lifecycle = input.bucketLifecycle as Record<string, unknown> | undefined;
  const text = (value: unknown, max: number): value is string =>
    typeof value === "string" && value.trim().length > 0 && value.length <= max;
  if (
    !text(input.operator, 100) ||
    !/^[A-Za-z0-9_-]+$/.test(input.operator) ||
    !floor ||
    !/^[a-f0-9]{40}$/.test(String(floor.sha)) ||
    JSON.stringify(floor.supportsFormats) !== "[1,2]" ||
    !text(floor.proof, 2048) ||
    !lifecycle ||
    !text(lifecycle.bucketIdentity, 200) ||
    !text(lifecycle.observedAt, 64) ||
    !Number.isFinite(Date.parse(lifecycle.observedAt)) ||
    lifecycle.canonicalBodiesDoNotExpire !== true ||
    !text(lifecycle.rulesJson, 4096)
  )
    throw new Error("invalid canonical tiering attestation");
  if (lifecycle.bucketIdentity !== CANONICAL_BODY_BUCKET)
    throw new Error("canonical bucket identity mismatch");
  const rulesJson = canonicalBodyLifecycleRules(lifecycle.rulesJson);
  return {
    operator: input.operator,
    rollbackFloor: { sha: String(floor.sha), supportsFormats: [1, 2], proof: floor.proof },
    bucketLifecycle: {
      bucketIdentity: lifecycle.bucketIdentity,
      observedAt: lifecycle.observedAt,
      rulesJson,
      canonicalBodiesDoNotExpire: true,
    },
  };
}

function recordExportSourceByteLength(row: Record<string, unknown>) {
  const value = row.source_byte_length;
  const byteLength =
    typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN;
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    (Number(row.deleted) === 1 && byteLength !== 0)
  ) {
    throw new RecordExportConsistencyError(
      `invalid record export byte metadata: ${String(row.repo_slug)}/${String(row.section)}/${String(row.record_id)}`,
    );
  }
  return byteLength;
}

function canonicalTupleOperations(
  plan: CanonicalDirectPublicationPlan,
): CanonicalDirectPublicationOperation[] {
  const operations = [...plan.operations];
  const primaryWrites = operations.filter(
    (operation) =>
      (operation.section === "items" || operation.section === "closed") &&
      operation.content !== null,
  );
  if (primaryWrites.length > 1) {
    throw new Error(
      `direct publication tuple writes both primary sections: ${plan.canonicalTargetKey}`,
    );
  }
  const primaryWrite = primaryWrites[0];
  const first = operations[0]!;
  const addDelete = (section: ExactReviewTupleRecordSection): void => {
    if (operations.some((operation) => operation.section === section)) return;
    const extension = section === "decision-packets" ? "json" : "md";
    operations.push({
      path: `records/${first.repoSlug}/${section}/${first.itemId}.${extension}`,
      deleted: true,
      mode: "100644",
      bytes: 0,
      repoSlug: first.repoSlug,
      section,
      itemId: first.itemId,
      content: null,
      digest: null,
    });
  };

  if (primaryWrite) {
    addDelete(primaryWrite.section === "items" ? "closed" : "items");
    if (primaryWrite.section === "closed") addDelete("plans");
    if (!primaryReferencesDecisionPacket(primaryWrite.content!)) addDelete("decision-packets");
  } else if (
    operations.some(
      (operation) =>
        (operation.section === "items" || operation.section === "closed") &&
        operation.content === null,
    )
  ) {
    addDelete("plans");
    addDelete("decision-packets");
  }
  if (operations.length > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILES) {
    throw new Error(`canonical record tuple exceeds its file limit: ${plan.canonicalTargetKey}`);
  }
  return operations;
}

function primaryReferencesDecisionPacket(content: string): boolean {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return false;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return false;
  const frontMatter = new Map<string, string>();
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = /^([a-z][a-z0-9_]*):\s*(.*?)\s*$/.exec(line);
    if (match?.[1]) frontMatter.set(match[1], match[2] ?? "");
  }
  const digest = frontMatter.get("decision_packet_sha256");
  const pointer = frontMatter.get("decision_packet_path");
  return Boolean(digest && pointer && digest !== "none" && pointer !== "none");
}

export function validateRecordSection(value: unknown): RecordSection | null {
  const section = String(value || "").trim() as RecordSection;
  return RECORD_SECTIONS.has(section) ? section : null;
}

export function validateTupleRecordSection(value: unknown): ExactReviewTupleRecordSection | null {
  const section = validateRecordSection(value);
  return section && section !== "commits" ? section : null;
}

export function validateRecordId(section: RecordSection, value: unknown): string | null {
  const id = String(value || "").trim();
  if (section === "commits") return /^[0-9a-f]{40}$/.test(id) ? id : null;
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null;
}

export function validateRepoSlug(value: unknown): string | null {
  const slug = String(value || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(slug) ? slug : null;
}

export async function validateCanonicalRecordTupleMutation(
  value: CanonicalRecordTupleMutation,
): Promise<ValidatedCanonicalRecordTupleMutation> {
  const mutation =
    value && typeof value === "object" ? value : ({} as CanonicalRecordTupleMutation);
  const deliveryId = String(mutation.deliveryId || "").trim();
  if (
    !deliveryId ||
    deliveryId.length > 512 ||
    /[\r\n]/.test(deliveryId) ||
    deliveryId.includes("\u0000")
  ) {
    throw new Error("invalid canonical tuple delivery id");
  }
  const inputKey = String(mutation.key || "").trim();
  const keyMatch = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,199})\/([1-9]\d*)$/.exec(inputKey);
  const inputRepoSlug = validateRepoSlug(keyMatch?.[1]);
  const repoSlug = inputRepoSlug?.toLowerCase() ?? null;
  const itemId = Number(keyMatch?.[2]);
  if (!repoSlug || !Number.isSafeInteger(itemId) || itemId < 1) {
    throw new Error("invalid canonical tuple key");
  }
  const key = `${repoSlug}/${itemId}`;
  if (!Array.isArray(mutation.operations) || mutation.operations.length !== 4) {
    throw new Error("canonical tuple publication must include all four record sections");
  }
  const expectedDigests = new Map<ExactReviewTupleRecordSection, string | null>();
  const operations: CanonicalDirectPublicationOperation[] = [];
  const sections = new Set<ExactReviewTupleRecordSection>();
  for (const raw of mutation.operations) {
    const operation =
      raw && typeof raw === "object" ? raw : ({} as CanonicalRecordTupleMutationOperation);
    const tuple = canonicalTuplePath(String(operation.path || ""));
    if (!tuple || !repositoryNamesEqual(tuple.repoSlug, repoSlug) || tuple.itemId !== itemId) {
      throw new Error(`canonical tuple path is outside ${inputKey}: ${String(operation.path)}`);
    }
    const storagePath = canonicalTupleStoragePath(repoSlug, tuple.section, tuple.itemId);
    if (sections.has(tuple.section)) {
      throw new Error(`canonical tuple repeats section ${tuple.section}`);
    }
    sections.add(tuple.section);
    const expectedDigest = operation.expectedDigest;
    if (expectedDigest !== null && !/^[a-f0-9]{64}$/.test(String(expectedDigest))) {
      throw new Error(`invalid expected digest for ${operation.path}`);
    }
    expectedDigests.set(tuple.section, expectedDigest);
    if (operation.contentBase64 === undefined) {
      operations.push({
        path: storagePath,
        deleted: true,
        mode: "100644",
        bytes: 0,
        repoSlug,
        section: tuple.section,
        itemId: tuple.itemId,
        content: null,
        digest: null,
      });
      continue;
    }
    if (
      typeof operation.contentBase64 !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        operation.contentBase64,
      )
    ) {
      throw new Error(`invalid canonical tuple content for ${operation.path}`);
    }
    const bytes = base64Bytes(operation.contentBase64);
    if (bytes.byteLength > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES) {
      throw new Error(`canonical tuple content is too large: ${operation.path}`);
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`canonical tuple content is not UTF-8: ${operation.path}`);
    }
    operations.push({
      path: storagePath,
      deleted: false,
      mode: "100644",
      bytes: bytes.byteLength,
      contentBase64: operation.contentBase64,
      repoSlug,
      section: tuple.section,
      itemId: tuple.itemId,
      content,
      digest: await sha256Hex(bytes),
    });
  }
  const primaryCount = operations.filter(
    (operation) =>
      (operation.section === "items" || operation.section === "closed") &&
      operation.content !== null,
  ).length;
  const sidecarCount = operations.filter(
    (operation) =>
      (operation.section === "plans" || operation.section === "decision-packets") &&
      operation.content !== null,
  ).length;
  if (primaryCount > 1 || (primaryCount === 0 && sidecarCount > 0)) {
    throw new Error(`canonical tuple has invalid primary/sidecar structure: ${key}`);
  }
  const closed = operations.find((operation) => operation.section === "closed")?.content;
  const plan = operations.find((operation) => operation.section === "plans")?.content;
  if (closed !== null && closed !== undefined && plan !== null && plan !== undefined) {
    throw new Error(`canonical closed tuple retains a work plan: ${key}`);
  }
  validateCanonicalTuplePacketReference(key, operations);
  const canonicalFingerprint = JSON.stringify({
    key,
    operations: operations.map((operation) => ({
      path: operation.path,
      expectedDigest: expectedDigests.get(operation.section) ?? null,
      digest: operation.digest,
    })),
  });
  return {
    deliveryId,
    key,
    repoSlug,
    itemId,
    operations: await Promise.all(operations.map(prepareStoredReport)),
    expectedDigests,
    fingerprint: await sha256Hex(new TextEncoder().encode(canonicalFingerprint)),
  };
}

function validateCanonicalTuplePacketReference(
  key: string,
  operations: readonly CanonicalDirectPublicationOperation[],
) {
  const primary = operations.find(
    (operation) =>
      (operation.section === "items" || operation.section === "closed") &&
      operation.content !== null,
  );
  const packet = operations.find((operation) => operation.section === "decision-packets")!;
  if (!primary) return;
  const normalized = primary.content!.replace(/\r\n/g, "\n");
  const end = normalized.startsWith("---\n") ? normalized.indexOf("\n---", 4) : -1;
  const frontMatter = new Map<string, string>();
  if (end !== -1) {
    for (const line of normalized.slice(4, end).split("\n")) {
      const match = /^([a-z][a-z0-9_]*):\s*(.*?)\s*$/.exec(line);
      if (match?.[1]) frontMatter.set(match[1], match[2] ?? "");
    }
  }
  const digest = frontMatter.get("decision_packet_sha256");
  const pointer = frontMatter.get("decision_packet_path");
  if (packet.content === null) {
    if (
      !(
        (digest === undefined && pointer === undefined) ||
        (digest === "none" && pointer === "none")
      )
    ) {
      throw new Error(`canonical tuple references a missing decision packet: ${key}`);
    }
    return;
  }
  if (digest !== packet.digest || !recordPathsEqualIgnoringRepositoryCase(pointer, packet.path)) {
    throw new Error(`canonical tuple decision packet reference is inconsistent: ${key}`);
  }
}

export async function validateDirectPublicationPlan(
  value: DirectPublicationPlan,
): Promise<CanonicalDirectPublicationPlan> {
  const plan = value && typeof value === "object" ? value : ({} as DirectPublicationPlan);
  const canonicalTargetKey = boundedItemKey(plan.canonicalTargetKey);
  const itemIdentity = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(canonicalTargetKey);
  if (!itemIdentity) throw new Error("invalid direct publication canonical target key");
  const fenceKey = boundedItemKey(plan.fenceKey);
  if (!fenceKey) throw new Error("invalid direct publication fence key");
  const sourceSha = plan.sourceSha;
  if (sourceSha !== undefined && !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error("invalid direct publication source SHA");
  }
  if (!Number.isSafeInteger(plan.revision) || plan.revision < 1) {
    throw new Error("invalid direct publication revision");
  }
  const lifecycle = directPublicationLifecyclePlan(plan.lifecycle);
  if (plan.lifecycle !== undefined && !lifecycle) {
    throw new Error("invalid direct publication lifecycle plan");
  }
  const identity = plan.identity;
  if (
    !identity ||
    boundedItemKey(identity.canonicalTargetKey) !== canonicalTargetKey ||
    boundedItemKey(identity.fenceKey) !== fenceKey ||
    identity.revision !== plan.revision ||
    !Number.isSafeInteger(identity.claimGeneration) ||
    identity.claimGeneration < 1
  ) {
    throw new Error("invalid direct publication identity");
  }
  if (!Array.isArray(plan.operations) || !plan.operations.length) {
    throw new Error("a direct publication plan must change a path");
  }
  if (plan.operations.length > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILES) {
    throw new Error("a direct publication plan exceeds the exact-review tuple file limit");
  }
  const inputRepoSlug = `${itemIdentity[1]}-${itemIdentity[2]}`;
  const repoSlug = inputRepoSlug.toLowerCase();
  const itemId = Number(itemIdentity[3]);
  const paths = new Set<string>();
  let totalBytes = 0;
  const operations: CanonicalDirectPublicationOperation[] = [];
  for (const raw of plan.operations) {
    const operation = raw && typeof raw === "object" ? raw : ({} as DirectPublicationOperation);
    const inputPath = canonicalPath(operation.path);
    if (inputPath !== operation.path) {
      throw new Error(`invalid or repeated direct publication path: ${String(operation.path)}`);
    }
    const tuple = canonicalTuplePath(inputPath);
    if (!tuple || !repositoryNamesEqual(tuple.repoSlug, inputRepoSlug) || tuple.itemId !== itemId) {
      throw new Error(
        `direct publication path is outside ${inputRepoSlug}#${itemId}: ${inputPath}`,
      );
    }
    const path = canonicalTupleStoragePath(repoSlug, tuple.section, tuple.itemId);
    if (paths.has(path)) {
      throw new Error(`invalid or repeated direct publication path: ${String(operation.path)}`);
    }
    paths.add(path);
    if (operation.mode !== "100644") throw new Error(`invalid mutation mode for ${inputPath}`);
    if (
      !Number.isSafeInteger(operation.bytes) ||
      operation.bytes < 0 ||
      operation.bytes > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_FILE_BYTES
    ) {
      throw new Error(`invalid mutation byte count for ${inputPath}`);
    }
    if (operation.deleted === true) {
      if (operation.bytes !== 0 || operation.contentBase64 !== undefined) {
        throw new Error(`deleted mutation paths must not carry content: ${inputPath}`);
      }
      operations.push({
        ...operation,
        path,
        repoSlug,
        section: tuple.section,
        itemId: tuple.itemId,
        content: null,
        digest: null,
        bytes: 0,
      });
      continue;
    }
    const contentBase64 = operation.contentBase64;
    if (
      typeof contentBase64 !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(contentBase64)
    ) {
      throw new Error(`missing or invalid mutation content for ${inputPath}`);
    }
    const bytes = base64Bytes(contentBase64);
    if (bytes.byteLength !== operation.bytes) {
      throw new Error(`mutation byte count does not match content for ${inputPath}`);
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`canonical record content is not UTF-8: ${inputPath}`);
    }
    const digest = await sha256Hex(bytes);
    totalBytes += bytes.byteLength;
    operations.push({
      ...operation,
      path,
      repoSlug,
      section: tuple.section,
      itemId: tuple.itemId,
      contentBase64,
      content,
      digest,
    });
  }
  if (!Number.isSafeInteger(plan.totalBytes) || plan.totalBytes !== totalBytes) {
    throw new Error("direct publication total does not match its operations");
  }
  if (totalBytes > EXACT_REVIEW_DIRECT_PUBLICATION_MAX_POST_BYTES) {
    throw new Error("direct publication plan exceeds the per-POST byte limit");
  }
  return {
    canonicalTargetKey,
    fenceKey,
    revision: plan.revision,
    ...(plan.owner === undefined ? {} : { owner: manualPublicationOwnerFrom(plan.owner) }),
    ...(sourceSha === undefined ? {} : { sourceSha }),
    identity: {
      canonicalTargetKey,
      fenceKey,
      revision: plan.revision,
      claimGeneration: identity.claimGeneration,
    },
    operations: await Promise.all(operations.map(prepareStoredReport)),
    totalBytes,
    ...(lifecycle ? { lifecycle } : {}),
  };
}

async function prepareStoredReport(
  operation: CanonicalDirectPublicationOperation,
): Promise<CanonicalDirectPublicationOperation> {
  if (operation.content === null || !["items", "closed"].includes(operation.section))
    return operation;
  const content = reportWithoutHydrationCache(operation.content);
  if (content === operation.content) return operation;
  const bytes = new TextEncoder().encode(content);
  return {
    ...operation,
    storedContent: { content, digest: await sha256Hex(bytes), bytes: bytes.byteLength },
  };
}

export function directPublicationRejectionDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  switch (message) {
    case "invalid direct publication canonical target key":
      return "invalid direct publication canonical target key";
    case "invalid direct publication fence key":
      return "invalid direct publication fence key";
    case "invalid direct publication source SHA":
      return "invalid direct publication source SHA";
    case "invalid direct publication revision":
      return "invalid direct publication revision";
    case "invalid direct publication lifecycle plan":
      return "invalid direct publication lifecycle plan";
    case "invalid direct publication identity":
      return "invalid direct publication identity";
    case "a direct publication plan must change a path":
      return "a direct publication plan must change a path";
    case "a direct publication plan exceeds the exact-review tuple file limit":
      return "a direct publication plan exceeds the exact-review tuple file limit";
    case "direct publication total does not match its operations":
      return "direct publication total does not match its operations";
    case "direct publication plan exceeds the per-POST byte limit":
      return "direct publication plan exceeds the per-POST byte limit";
    case "conflicting direct publication retry":
      return "conflicting direct publication retry";
    case "direct publication source run identity is unavailable":
      return "direct publication source run identity is unavailable";
    case "direct publication source SHA is unavailable":
      return "direct publication source SHA is unavailable";
  }
  if (message.startsWith("invalid bounded state mutation path:")) {
    return "invalid bounded state mutation path";
  }
  if (message.startsWith("invalid or repeated direct publication path:")) {
    return "invalid or repeated direct publication path";
  }
  if (message.startsWith("direct publication path is outside ")) {
    return "direct publication path is outside its target tuple";
  }
  if (message.startsWith("invalid mutation mode for ")) return "invalid mutation mode";
  if (message.startsWith("invalid mutation byte count for ")) return "invalid mutation byte count";
  if (message.startsWith("deleted mutation paths must not carry content:")) {
    return "deleted mutation paths must not carry content";
  }
  if (message.startsWith("missing or invalid mutation content for ")) {
    return "missing or invalid mutation content";
  }
  if (message.startsWith("mutation byte count does not match content for ")) {
    return "mutation byte count does not match content";
  }
  if (message.startsWith("canonical record content is not UTF-8:")) {
    return "canonical record content is not UTF-8";
  }
  if (message.startsWith("canonical tuple has invalid primary/sidecar structure:")) {
    return "canonical tuple has invalid primary/sidecar structure";
  }
  if (message.startsWith("canonical closed tuple retains a work plan:")) {
    return "canonical closed tuple retains a work plan";
  }
  if (message.startsWith("canonical tuple references a missing decision packet:")) {
    return "canonical tuple references a missing decision packet";
  }
  if (message.startsWith("canonical tuple decision packet reference is inconsistent:")) {
    return "canonical tuple decision packet reference is inconsistent";
  }
  if (message.startsWith("direct publication tuple writes both primary sections:")) {
    return "direct publication tuple writes both primary sections";
  }
  if (message.startsWith("canonical record tuple exceeds its file limit:")) {
    return "canonical record tuple exceeds its file limit";
  }
  return "direct publication request failed";
}

function storedOperationsFrom(
  operations: readonly CanonicalDirectPublicationOperation[],
): DirectPublicationStoredOperation[] {
  return operations.map((operation) => ({
    path: operation.path,
    bytes: operation.bytes,
    digest: operation.digest,
    deleted: operation.content === null,
  }));
}

function directPublicationRowFromPlan(options: {
  plan: CanonicalDirectPublicationPlan;
  operations: DirectPublicationStoredOperation[];
  state: DirectPublicationRow["state"];
  now: number;
  commitSha: string | null;
  failureReason: string | null;
}): DirectPublicationRow {
  return {
    canonicalTargetKey: options.plan.canonicalTargetKey,
    fenceKey: options.plan.fenceKey,
    revision: options.plan.revision,
    identity: options.plan.identity,
    operations: options.operations,
    totalBytes: options.plan.totalBytes,
    lifecycle: options.plan.lifecycle ?? null,
    state: options.state,
    attempts: 0,
    createdAt: options.now,
    updatedAt: options.now,
    nextAttemptAt: options.now,
    commitSha: options.commitSha,
    failureReason: options.failureReason,
  };
}

function directPublicationRow(row: Record<string, unknown>): DirectPublicationRow {
  return {
    canonicalTargetKey: String(row.canonical_target_key),
    fenceKey: String(row.fence_key),
    revision: Number(row.revision),
    identity: {
      canonicalTargetKey: String(row.canonical_target_key),
      fenceKey: String(row.fence_key),
      revision: Number(row.identity_revision),
      claimGeneration: Number(row.claim_generation),
    },
    operations: JSON.parse(String(row.operations_json)) as DirectPublicationStoredOperation[],
    totalBytes: Number(row.total_bytes),
    lifecycle: storedDirectPublicationLifecycle(row.lifecycle_json),
    state: row.state as DirectPublicationRow["state"],
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    nextAttemptAt: Number(row.next_attempt_at),
    commitSha: row.commit_sha === null ? null : String(row.commit_sha),
    failureReason: row.failure_reason === null ? null : String(row.failure_reason),
  };
}

function canonicalIncomingPlan(
  plan: CanonicalDirectPublicationPlan,
  operations: DirectPublicationStoredOperation[],
) {
  return JSON.stringify({
    canonicalTargetKey: plan.canonicalTargetKey,
    fenceKey: plan.fenceKey,
    revision: plan.revision,
    // The claim generation fences completion ownership, not the immutable
    // state tuple. A reclaimed batch must be able to dedupe an accepted tuple
    // after its prior worker died before completion.
    identity: stablePublicationIdentity(plan.identity),
    operations,
    totalBytes: plan.totalBytes,
    lifecycle: plan.lifecycle ?? null,
  });
}

function canonicalStoredPlan(plan: DirectPublicationRow) {
  return JSON.stringify({
    canonicalTargetKey: plan.canonicalTargetKey,
    fenceKey: plan.fenceKey,
    revision: plan.revision,
    identity: stablePublicationIdentity(plan.identity),
    operations: plan.operations,
    totalBytes: plan.totalBytes,
    lifecycle: plan.lifecycle,
  });
}

function directPublicationLifecyclePlan(value: unknown): DirectPublicationLifecyclePlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const lifecycle = value as Record<string, unknown>;
  if (Object.keys(lifecycle).length !== 1) return null;
  const kind = lifecycle.kind;
  return typeof kind === "string" &&
    (DIRECT_PUBLICATION_LIFECYCLE_KINDS as readonly string[]).includes(kind)
    ? { kind: kind as DirectPublicationLifecycleKind }
    : null;
}

function storedDirectPublicationLifecycle(value: unknown): DirectPublicationLifecyclePlan | null {
  if (typeof value !== "string") return null;
  try {
    return directPublicationLifecyclePlan(JSON.parse(value));
  } catch {
    return null;
  }
}

function stablePublicationIdentity(identity: DirectPublicationPlan["identity"]) {
  return {
    canonicalTargetKey: identity.canonicalTargetKey,
    fenceKey: identity.fenceKey,
    revision: identity.revision,
  };
}

function canonicalTuplePath(path: string) {
  const match =
    /^records\/([A-Za-z0-9][A-Za-z0-9_.-]{0,199})\/(items|closed|plans|decision-packets)\/([1-9]\d*)\.(md|json)$/.exec(
      path,
    );
  if (!match) return null;
  const section = match[2] as ExactReviewTupleRecordSection;
  if ((section === "decision-packets") !== (match[4] === "json")) return null;
  return { repoSlug: match[1]!, section, itemId: Number(match[3]) };
}

function canonicalTupleStoragePath(
  repoSlug: string,
  section: ExactReviewTupleRecordSection,
  itemId: number,
) {
  const extension = section === "decision-packets" ? "json" : "md";
  return `records/${repoSlug}/${section}/${itemId}.${extension}`;
}

function repositoryNamesEqual(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase();
}

function recordPathsEqualIgnoringRepositoryCase(left: string | undefined, right: string) {
  if (left === undefined) return false;
  const leftTuple = canonicalTuplePath(left);
  const rightTuple = canonicalTuplePath(right);
  return Boolean(
    leftTuple &&
    rightTuple &&
    repositoryNamesEqual(leftTuple.repoSlug, rightTuple.repoSlug) &&
    leftTuple.section === rightTuple.section &&
    leftTuple.itemId === rightTuple.itemId,
  );
}

function boundedItemKey(value: unknown) {
  if (typeof value !== "string" || value !== value.trim()) return "";
  return value && value.length <= 500 && !value.includes("\0") && !/[\r\n]/.test(value)
    ? value
    : "";
}

function canonicalPath(value: unknown) {
  const path = String(value || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  if (
    !path ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\0") ||
    /[\r\n]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git") ||
    new TextEncoder().encode(path).byteLength > MAX_PATH_BYTES
  ) {
    throw new Error(`invalid bounded state mutation path: ${String(value)}`);
  }
  return path;
}

export type ReviewCoverageScanCursor = { repoSlug: string; itemId: number };

export type ReviewCoverageScan = {
  scannedAt: number;
  fleets: ReadonlyMap<string, ReviewCoverageFleetCounts>;
};

export type ReviewCoverageFleetCounts = {
  repo: string;
  repo_slug: string;
  tracked_records: number;
  reviewed_recent: number;
  stale: number;
  failed: number;
  expired: number;
  unreviewed_records: number;
  excluded: number;
  oldest_reviewed_at: string | null;
  records?: Map<number, ReviewCoverageRecord>;
};

export type ReviewCoverageFleet = ReviewCoverageFleetCounts & {
  collection_window?: ReviewCoverageInventoryRepository["collection_window"];
  open_records: number | null;
  count_status: "observed" | "missing" | "stale" | "future";
  counts_observed_at: string | null;
  counts_qualification: "identity_scan_drifted" | null;
  observation_scope: NonNullable<ReviewCoverageInventoryRepository["observation_scope"]>;
  reviewable_records: number;
  untracked_open: number;
  pending: number;
  unschedulable_records: number;
  record_drift: number;
  schedulable: boolean;
  coverage_percent: number | null;
  visibility: "public" | "unknown";
  coverage_status: "complete" | "unknown";
  census_status: "complete" | "unknown";
  reason: string | null;
  missing_fields: string[];
  needs_refresh: Array<{
    number: number;
    kind: string;
    reviewed_at: string | null;
    category: string;
  }>;
};

export type ReviewCoverageSummary = {
  cohort: "live-open-identities-v1";
  scan_status: "current" | "unknown";
  window_days: number;
  inventory_generated_at: string | null;
  inventory_status: "current" | "stale" | "missing";
  coverage_status: "complete" | "unknown";
  fleets: ReviewCoverageFleet[];
  totals: {
    open_records: number;
    reviewable_records: number;
    tracked_records: number;
    reviewed_recent: number;
    stale: number;
    failed: number;
    expired: number;
    unreviewed_records: number;
    untracked_open: number;
    pending: number;
    excluded: number;
    unschedulable_records: number;
    record_drift: number;
    coverage_percent: number | null;
  };
};

export function normalizeReviewCoverageInventory(
  value: unknown,
): ReviewCoverageInventorySnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    new TextEncoder().encode(JSON.stringify(value)).byteLength > REVIEW_COVERAGE_INVENTORY_MAX_BYTES
  )
    return null;
  const input = value as Record<string, unknown>;
  const generatedAt = String(input.generated_at ?? "").trim();
  const generatedAtMs = Date.parse(generatedAt);
  if (!Number.isFinite(generatedAtMs) || !Array.isArray(input.repositories)) return null;
  if (input.repositories.length > 2_000) return null;
  const seen = new Set<string>();
  const repositories: ReviewCoverageInventoryRepository[] = [];
  let itemCount = 0;
  for (const candidate of input.repositories) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const entry = candidate as Record<string, unknown>;
    const repo = String(entry.repo ?? "")
      .trim()
      .toLowerCase();
    const repoSlug = String(entry.repo_slug ?? "")
      .trim()
      .toLowerCase();
    const scope = entry.observation_scope ?? "eligible";
    if (
      !["eligible", "observed", "archived", "fork", "alias", "historical"].includes(String(scope))
    )
      return null;
    const openIssues = entry.open_issues == null ? null : Number(entry.open_issues);
    const openPullRequests =
      entry.open_pull_requests == null ? null : Number(entry.open_pull_requests);
    const rawCountsAt =
      entry.counts_observed_at === undefined ? generatedAt : entry.counts_observed_at;
    const countsAt =
      rawCountsAt === null
        ? null
        : typeof rawCountsAt === "string" && Number.isFinite(Date.parse(rawCountsAt))
          ? new Date(rawCountsAt).toISOString()
          : undefined;
    if (countsAt === undefined) return null;
    if (
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo) ||
      !/^[a-z0-9][a-z0-9_.-]*$/.test(repoSlug) ||
      repo.replace("/", "-") !== repoSlug ||
      (openIssues !== null && (!Number.isSafeInteger(openIssues) || openIssues < 0)) ||
      (openPullRequests !== null &&
        (!Number.isSafeInteger(openPullRequests) || openPullRequests < 0)) ||
      seen.has(repoSlug)
    ) {
      return null;
    }
    seen.add(repoSlug);
    let items: ReviewCoverageOpenItem[] | undefined;
    if (entry.items !== undefined) {
      if (!Array.isArray(entry.items)) return null;
      itemCount += entry.items.length;
      if (itemCount > REVIEW_COVERAGE_INVENTORY_MAX_ITEMS) return null;
      items = [];
      const numbers = new Set<number>();
      for (const raw of entry.items) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const item = raw as Record<string, unknown>;
        if (
          !Number.isSafeInteger(item.number) ||
          Number(item.number) <= 0 ||
          numbers.has(Number(item.number)) ||
          (item.kind !== "issue" && item.kind !== "pull_request") ||
          typeof item.updated_at !== "string" ||
          !Number.isFinite(Date.parse(item.updated_at)) ||
          Date.parse(item.updated_at) > generatedAtMs ||
          !(
            item.reopened_at === null ||
            (typeof item.reopened_at === "string" &&
              Number.isFinite(Date.parse(item.reopened_at)) &&
              Date.parse(item.reopened_at) <= generatedAtMs)
          ) ||
          !Array.isArray(item.labels) ||
          item.labels.length > 100 ||
          !item.labels.every((label) => typeof label === "string" && label.length <= 100) ||
          (item.kind === "pull_request" &&
            (typeof item.head_sha !== "string" || !/^[a-f0-9]{40,64}$/.test(item.head_sha)))
        )
          return null;
        numbers.add(Number(item.number));
        items.push({
          number: Number(item.number),
          kind: item.kind,
          updated_at: item.updated_at,
          reopened_at: item.reopened_at as string | null,
          labels: item.labels as string[],
          ...(item.kind === "pull_request" ? { head_sha: item.head_sha as string } : {}),
        });
      }
      if (
        entry.complete === true &&
        (items.filter((item) => item.kind === "issue").length !== openIssues ||
          items.filter((item) => item.kind === "pull_request").length !== openPullRequests)
      )
        return null;
    }
    repositories.push({
      repo,
      repo_slug: repoSlug,
      open_issues: openIssues,
      open_pull_requests: openPullRequests,
      counts_observed_at: countsAt,
      ...(entry.counts_qualification === "identity_scan_drifted"
        ? { counts_qualification: "identity_scan_drifted" as const }
        : {}),
      missing_fields: Array.isArray(entry.missing_fields)
        ? entry.missing_fields
            .filter(
              (field): field is string =>
                typeof field === "string" &&
                ["labels", "latest_reopen", "pr_head", "updated_at"].includes(field),
            )
            .slice(0, 4)
        : [],
      observation_scope: scope as NonNullable<
        ReviewCoverageInventoryRepository["observation_scope"]
      >,
      visibility: entry.visibility === "public" ? "public" : "unknown",
      reason:
        typeof entry.reason === "string" && /^[a-z_]{1,64}$/.test(entry.reason)
          ? entry.reason
          : undefined,
      ...(entry.complete !== undefined ? { complete: entry.complete === true } : {}),
      ...(items !== undefined ? { items } : {}),
    });
  }
  return { generated_at: new Date(generatedAtMs).toISOString(), repositories };
}

// Preserve SQLite inline-text NUL semantics across v1 detachment. This does not
// reintroduce the clipped 4KiB header limit: ordinary long verified bodies still
// provide their complete header. Chunked v1 prefixes decode base64 and do not
// have SQLite TEXT NUL termination. Canonical bytes and fences are unchanged.
function canonicalReviewCoverageRecord(content: string, bytes: number): ReviewCoverageRecord {
  const nul = bytes <= EXACT_REVIEW_CANONICAL_INLINE_BYTES ? content.indexOf("\0") : -1;
  return reviewCoverageRecord(nul < 0 ? content : content.slice(0, nul));
}

function storedCoverageFacts(
  value: string,
  digest: unknown,
  revision: number,
): ReviewCoverageRecord {
  try {
    const facts = JSON.parse(value) as ReviewCoverageRecord & {
      sourceDigest?: unknown;
      sourceRevision?: unknown;
    };
    if (
      facts.sourceDigest === digest &&
      facts.sourceRevision === revision &&
      typeof facts.status === "string"
    )
      return {
        kind: facts.kind,
        headSha: facts.headSha,
        status: facts.status,
        reviewedAt: facts.reviewedAt,
      };
  } catch {
    /* A malformed read-model cache is unavailable, never source evidence. */
  }
  return { status: "unknown", unavailable: true };
}

function projectReviewCoverageFleet(
  source: ReviewCoverageFleetCounts,
  inventory: ReviewCoverageInventoryRepository | null,
  hasInventory: boolean,
  complete: boolean,
  now: number,
  windowMs: number,
  censusCurrent = complete,
  inventoryObservedAt: string | null = null,
): ReviewCoverageFleet {
  // Internal identity maps never become part of the public fleet projection.
  const { records, ...fleet } = source;
  const countsAt =
    inventory?.counts_observed_at === undefined
      ? inventoryObservedAt
      : inventory.counts_observed_at;
  const countsMs = Date.parse(countsAt ?? "");
  const countStatus =
    !inventory ||
    inventory.open_issues === null ||
    inventory.open_pull_requests === null ||
    !Number.isFinite(countsMs)
      ? "missing"
      : countsMs > now
        ? "future"
        : now - countsMs > REVIEW_COVERAGE_INVENTORY_STALE_MS
          ? "stale"
          : "observed";
  const result: ReviewCoverageFleet = {
    ...fleet,
    repo: inventory?.repo ?? fleet.repo,
    ...(inventory?.collection_window ? { collection_window: inventory.collection_window } : {}),
    open_records:
      countStatus === "observed" ? inventory!.open_issues! + inventory!.open_pull_requests! : null,
    count_status: countStatus,
    counts_observed_at: countsAt ?? null,
    counts_qualification: inventory?.counts_qualification ?? null,
    reviewable_records: 0,
    reviewed_recent: 0,
    stale: 0,
    failed: 0,
    expired: 0,
    unreviewed_records: 0,
    untracked_open: 0,
    pending: 0,
    excluded: 0,
    unschedulable_records: hasInventory && !inventory ? fleet.tracked_records : 0,
    record_drift: 0,
    schedulable: !!inventory && (inventory.observation_scope ?? "eligible") === "eligible",
    observation_scope: inventory?.observation_scope ?? "historical",
    visibility: inventory?.visibility ?? "unknown",
    coverage_status:
      complete &&
      countStatus === "observed" &&
      (inventory?.observation_scope ?? "eligible") === "eligible" &&
      inventory?.complete === true &&
      inventory.items !== undefined
        ? "complete"
        : "unknown",
    census_status:
      censusCurrent &&
      (inventory?.observation_scope ?? "eligible") === "eligible" &&
      inventory?.complete === true &&
      inventory.items !== undefined
        ? "complete"
        : "unknown",
    reason: !inventory
      ? "not_in_current_census"
      : (inventory.reason ??
        (!censusCurrent
          ? "census_not_current"
          : !inventory.complete
            ? "incomplete_census"
            : !complete
              ? "canonical_scan_unavailable"
              : (inventory.observation_scope ?? "eligible") !== "eligible"
                ? "outside_qualified_review_scope"
                : null)),
    coverage_percent: null,
    needs_refresh: [],
    missing_fields: inventory?.missing_fields ?? [],
  };
  if (
    censusCurrent &&
    (inventory?.observation_scope ?? "eligible") === "eligible" &&
    inventory?.complete &&
    inventory.items
  ) {
    result.excluded = 0;
    for (const item of inventory.items)
      if (reviewCoverageRecordExcluded(item.labels)) result.excluded++;
    result.reviewable_records = (result.open_records ?? 0) - result.excluded;
  }
  if (
    !complete ||
    (inventory?.observation_scope ?? "eligible") !== "eligible" ||
    countStatus !== "observed" ||
    !inventory?.complete ||
    !inventory.items
  )
    return result;
  if (records?.size) {
    if (
      inventory.items.some(
        (item) =>
          !reviewCoverageRecordExcluded(item.labels) && records.get(item.number)?.unavailable,
      )
    ) {
      result.coverage_status = "unknown";
      result.reason = "canonical_evidence_unavailable";
      return result;
    }
    const openNumbers = new Set<number>();
    for (const item of inventory.items) openNumbers.add(item.number);
    result.record_drift = [...records.keys()].filter((number) => !openNumbers.has(number)).length;
  }
  for (const item of inventory.items) {
    if (reviewCoverageRecordExcluded(item.labels)) continue;
    const record = records?.get(item.number);
    const category = record
      ? reviewCoverageRecordState(record, item, now, windowMs)
      : "untracked_open";
    result[category] += 1;
    if (category !== "reviewed_recent") {
      const reviewedAt = Date.parse(record?.reviewedAt ?? "");
      result.needs_refresh.push({
        number: item.number,
        kind: item.kind,
        reviewed_at:
          Number.isFinite(reviewedAt) && reviewedAt <= now
            ? new Date(reviewedAt).toISOString()
            : null,
        category,
      });
      result.needs_refresh.sort(
        (a, b) =>
          (Date.parse(a.reviewed_at ?? "") || 0) - (Date.parse(b.reviewed_at ?? "") || 0) ||
          a.number - b.number,
      );
      result.needs_refresh.length = Math.min(result.needs_refresh.length, 16);
    }
  }
  result.pending = result.expired + result.unreviewed_records + result.untracked_open;
  result.coverage_percent = result.reviewable_records
    ? Math.round((result.reviewed_recent / result.reviewable_records) * 1000) / 10
    : null;
  return result;
}

const REVIEW_COVERAGE_EXCLUDED_LABELS = new Set<string>(
  CLOSE_PROTECTED_LABEL_NAMES.filter((label) => label !== "maintainer"),
);

function reviewCoverageRecordExcluded(labels: readonly string[]): boolean {
  return labels.some((label) => REVIEW_COVERAGE_EXCLUDED_LABELS.has(label.toLowerCase()));
}

function reviewCoverageHeadText(head: unknown, chunked: boolean): string {
  const raw = typeof head === "string" ? head : "";
  if (!chunked) return raw;
  // Chunked records store base64 text; a 4-aligned prefix decodes standalone.
  const aligned = raw.slice(0, raw.length - (raw.length % 4));
  try {
    return new TextDecoder("utf-8").decode(base64Bytes(aligned));
  } catch {
    return "";
  }
}

const REVIEW_COVERAGE_FRONT_MATTER_FIELDS = [
  "repository",
  "repo",
  ...REVIEW_COVERAGE_RECORD_FIELDS,
] as const;
type ReviewCoverageFrontMatter = Record<
  (typeof REVIEW_COVERAGE_FRONT_MATTER_FIELDS)[number],
  string | null
> & { labels: string[] };

function reviewCoverageFrontMatter(head: string): ReviewCoverageFrontMatter {
  const result: ReviewCoverageFrontMatter = {
    repository: null,
    repo: null,
    type: null,
    pull_head_sha: null,
    reviewed_at: null,
    review_status: null,
    local_checkout_access: null,
    local_checkout_access_source: null,
    labels: [],
  };
  if (!head.startsWith("---")) return result;
  const end = head.indexOf("\n---", 3);
  // The large typed review record follows these scalar fields. Only complete
  // prefix lines are evidence; a truncated final value must not grant coverage.
  const frontMatter = end === -1 ? head.slice(0, head.lastIndexOf("\n")) : head.slice(0, end);
  for (const key of REVIEW_COVERAGE_FRONT_MATTER_FIELDS) {
    const matches = [
      ...frontMatter.matchAll(new RegExp(`^${key}:[ \\t]*"?([^"\\n]*)"?[ \\t]*$`, "gm")),
    ];
    if (matches.length === 1) result[key] = matches[0]?.[1]?.trim() || null;
  }
  const labels = frontMatter.match(/^labels:[ \t]*(.+?)[ \t]*$/m)?.[1]?.trim();
  if (labels) {
    try {
      const parsed = JSON.parse(labels);
      if (Array.isArray(parsed)) {
        result.labels = parsed.filter((label): label is string => typeof label === "string");
      }
    } catch {
      result.labels = labels === "none" ? [] : labels.split(",").map((label) => label.trim());
    }
  }
  return result;
}

function base64Bytes(value: string) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function base64Text(value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function byteChunks(content: string, maximumBytes: number) {
  const bytes = new TextEncoder().encode(content);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += maximumBytes) {
    const chunk = bytes.slice(offset, Math.min(bytes.byteLength, offset + maximumBytes));
    let binary = "";
    for (const byte of chunk) binary += String.fromCharCode(byte);
    chunks.push(btoa(binary));
  }
  return chunks;
}

export async function sha256Hex(bytes: Uint8Array) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
import { CLOSE_PROTECTED_LABEL_NAMES } from "../src/repair/exact-review-guard-labels.ts";

// SQLite substr counts code points and stops at NUL. Preserve that exact
// prefix when metadata replaces an inline SQL body.
function unicodePrefix(content: string, limit: number): string {
  let prefix = "",
    count = 0;
  for (const character of content) {
    if (character === "\0" || count++ === limit) break;
    prefix += character;
  }
  return prefix;
}

function terminalReceiptPruneSql() {
  return `SELECT rowid FROM ${EXACT_REVIEW_DIRECT_PUBLICATION_TABLE}
    WHERE state IN ('published','superseded','failed') AND updated_at<=?
    ORDER BY updated_at,item_key,revision LIMIT ${DIRECT_PUBLICATION_TERMINAL_PRUNE_LIMIT}`;
}

function tupleReceiptPruneSql() {
  return `SELECT delivery_id FROM ${CANONICAL_RECORD_TUPLE_RECEIPT_TABLE}
    WHERE received_at<=? ORDER BY received_at,delivery_id
    LIMIT ${DIRECT_PUBLICATION_TERMINAL_PRUNE_LIMIT}`;
}
