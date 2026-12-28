import { decodeStoredJson } from "./stored-json.ts";
import type { DurableStorage } from "./durable-storage.ts";

export const EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE = "exact_review_lifecycle_projection_v1";
export const EXACT_REVIEW_ACKNOWLEDGEMENT_ATTEMPT_LEASE_MS = 5 * 60 * 1000;
export const EXACT_REVIEW_LIFECYCLE_AUDIT_READ_LIMIT = 10_000;
export const EXACT_REVIEW_LIFECYCLE_AUDIT_PAGE_MAX = 100;
export const EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
export const EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_MAX_ACTIVE = 4;
const EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE = "exact_review_lifecycle_audit_snapshots_v1";
const EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_ROW_TABLE =
  "exact_review_lifecycle_audit_snapshot_rows_v1";

export type LifecycleTerminalDisposition =
  | "review_completed_routed"
  | "superseded"
  | "requeue"
  | "dead_letter"
  | "target_closed"
  | "target_missing"
  | "policy_noop"
  | "guarded_open"
  | "failure";

export type LifecycleState =
  | "pending"
  | "completed"
  | "acknowledgement_pending"
  | "acknowledgement_skipped"
  | "superseded"
  | "requeue"
  | "dead_letter"
  | "target_closed"
  | "target_missing"
  | "policy_noop"
  | "guarded_open"
  | "failed";

export type CommandAcknowledgementState =
  | "not_required"
  | "pending"
  | "observed"
  | "skipped_locked"
  | "skipped_missing_comment"
  | "unavailable";

export type CommandAcknowledgementTerminalSkipReason =
  | "locked_conversation"
  | "missing_status_comment";

export const COMMAND_ACKNOWLEDGEMENT_TERMINAL_SKIP_REASONS: readonly [
  CommandAcknowledgementTerminalSkipReason,
  ...CommandAcknowledgementTerminalSkipReason[],
] = ["locked_conversation", "missing_status_comment"];

export type DurableLifecycleBayLane =
  | "pending"
  | "acknowledgement_pending"
  | "completed"
  | "superseded"
  | "requeued"
  | "terminal_attention";

export type DurableLifecycleBayUnknownReason =
  | "unavailable"
  | "malformed"
  | "mixed"
  | "stale"
  | "over_cap";

export type DurableLifecycleBayCard = {
  target: { repository: string; number: number; url: string };
  revision: number;
  state: LifecycleState;
  lane: DurableLifecycleBayLane;
  terminal_label: string | null;
  terminal_history: LifecycleTerminalDisposition[];
  current_revision: boolean;
  facts: {
    admission: "recorded";
    claim_count: number;
    review_result: "completed" | "failed" | "cancelled" | null;
    github_effect_recorded: boolean;
    canonical_receipts: Array<"accepted" | "deduped" | "superseded">;
    router_receipt: "durable" | "not_required" | null;
    acknowledgement: CommandAcknowledgementState;
  };
  updated_at: string;
  age_ms: number;
  provenance: "exact-review-lifecycle-projection-v1";
};

export type DurableLifecycleAuditInventory = {
  version: 1;
  source: "exact-review-lifecycle-projection-v1";
  generated_at: string;
  collection:
    | { state: "complete" }
    | { state: "unknown"; reason: DurableLifecycleBayUnknownReason };
  snapshot: {
    id: string;
    created_at: string;
    expires_at: string;
    total_records: number;
    retention_ms: number;
  } | null;
  page: {
    limit: number;
    returned: number;
    next_cursor: string | null;
    records: DurableLifecycleBayCard[];
  } | null;
};

type LifecycleClaimFact = {
  fenceKey: string;
  claimGeneration: number;
  runId: string;
  runAttempt: number | null;
  claimedAt: number;
};

type LifecycleReviewResultFact = Omit<LifecycleClaimFact, "claimedAt"> & {
  outcome: "completed" | "failed" | "cancelled";
  observedAt: number;
};

type LifecycleAcknowledgementAttempt = {
  attemptId: string;
  statusMarker: string | null;
  statusCommentId: number | null;
  attemptedAt: number;
  failedAt?: number;
  expiredAt?: number;
  terminalSkip?: { reason: CommandAcknowledgementTerminalSkipReason; observedAt: number };
};

export type LifecycleProducerLineage = {
  fenceKey: string;
  revision: number;
  claimGeneration: number;
};

export type ExactReviewLifecycleProjection = {
  version: 1;
  canonicalTargetKey: string;
  fenceKey: string;
  revision: number;
  /** Observational producer identity; publication receipts keep their own fence. */
  producerLineage?: LifecycleProducerLineage;
  admission: {
    deliveryId: string;
    sourceDeliveryId?: string;
    sourceAction: string;
    commandOriginated: boolean;
    statusMarker: string | null;
    statusCommentId: number | null;
    /** Webhook/source time when available; legacy rows fall back to admission time. */
    triggeredAt?: number;
    admittedAt: number;
  };
  claims: LifecycleClaimFact[];
  reviewResults: LifecycleReviewResultFact[];
  githubEffect: { commentId: number; digest: string; observedAt: number } | null;
  canonicalReceipts: Array<{
    producerRunId?: string;
    reviewHeadSha?: string;
    outcome: "accepted" | "deduped" | "superseded";
    receiptId: string;
    observedAt: number;
  }>;
  /**
   * Every durable router handoff for this revision. A router may be safely
   * retried from a new GitHub run, so its receipt identifier is not a
   * singleton fact.
   */
  routerReceipts: Array<{
    outcome: "durable" | "not_required";
    receiptId: string;
    observedAt: number;
    operationComplete?: true;
  }>;
  /** The first durable handoff retained for the completion-state contract. */
  routerReceipt: {
    outcome: "durable" | "not_required";
    receiptId: string;
    observedAt: number;
  } | null;
  acknowledgement: {
    required: boolean;
    attempts: LifecycleAcknowledgementAttempt[];
    observed: {
      statusMarker: string | null;
      commandCommentId: number;
      completionCommentId: number;
      observedAt: number;
    } | null;
  };
  /**
   * Immutable terminal facts, including a retry/requeue fact that was later
   * followed by a durable completion of the same admitted revision.
   */
  terminalDispositions: Array<{ kind: LifecycleTerminalDisposition; observedAt: number }>;
  /** Applied terminal POST identities, retained with the revision's receipt history. */
  terminalOperationIds: Array<{ operationId: string; kind: LifecycleTerminalDisposition }>;
  /** Current terminal outcome used to derive lifecycle and acknowledgement state. */
  terminalDisposition: { kind: LifecycleTerminalDisposition; observedAt: number } | null;
  updatedAt: number;
};

type ProjectionIdentity = {
  canonicalTargetKey: string;
  fenceKey: string;
  revision: number;
};
type LifecycleAdmissionInput = ProjectionIdentity & {
  producerLineage?: LifecycleProducerLineage;
  deliveryId: string;
  sourceDeliveryId?: string;
  sourceAction: string;
  commandOriginated: boolean;
  statusMarker: string | null;
  statusCommentId: number | null;
  triggeredAt?: number;
  observedAt: number;
};

type CommandStatusAddress = { statusMarker: string | null; statusCommentId: number | null };

/**
 * Whether two status addresses name the same command. A later request may reuse
 * the status comment under a new marker, so any conflicting part is another
 * command; an address that gained its other part later still matches.
 */
export function sameCommandStatusAddress(left: CommandStatusAddress, right: CommandStatusAddress) {
  const conflicts = <T>(a: T | null, b: T | null) => a !== null && b !== null && a !== b;
  return (
    !conflicts(left.statusMarker, right.statusMarker) &&
    !conflicts(left.statusCommentId, right.statusCommentId) &&
    ((left.statusMarker !== null && left.statusMarker === right.statusMarker) ||
      (left.statusCommentId !== null && left.statusCommentId === right.statusCommentId))
  );
}

export class ExactReviewLifecycleProjectionStore {
  private readonly storage: DurableStorage;
  private readonly encodeText: (text: string) => string;
  private schemaReady = false;
  private auditSchemaReady = false;

  constructor(storage: DurableStorage, encodeText: (text: string) => string = (text) => text) {
    this.storage = storage;
    this.encodeText = encodeText;
  }

  ensureSchemaSync() {
    if (this.schemaReady) return;
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE} (
         canonical_target_key TEXT NOT NULL,
         revision INTEGER NOT NULL CHECK (revision >= 1),
         fence_key TEXT NOT NULL,
         projection_json TEXT NOT NULL,
         updated_at INTEGER NOT NULL,
         PRIMARY KEY (canonical_target_key, fence_key, revision)
       ) STRICT`,
    );
    // The retired Bay timing queries were the only JSON-expression consumers.
    // Encoded text is deliberately not SQL JSON; keep only live identity indexes.
    this.storage.sql.exec(
      "DROP INDEX IF EXISTS exact_review_lifecycle_projection_producer_lineage_v1",
    );
    this.storage.sql.exec(
      "DROP INDEX IF EXISTS exact_review_lifecycle_projection_malformed_target_v1",
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_lifecycle_projection_fence
          ON ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE} (fence_key, revision)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_lifecycle_projection_bay
          ON ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
          (updated_at DESC, canonical_target_key, fence_key, revision)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_lifecycle_projection_bay_repository_v2
          ON ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
          (
            LOWER(SUBSTR(canonical_target_key, 1, INSTR(canonical_target_key, '#') - 1)),
            updated_at DESC,
            canonical_target_key,
            fence_key,
            revision DESC
          )`,
    );
    // Keep v2 for older readers that explicitly select it during rollback.
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_lifecycle_projection_bay_repository_journey
         ON ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE} (
           LOWER(SUBSTR(canonical_target_key, 1, INSTR(canonical_target_key, '#') - 1)),
           canonical_target_key, fence_key, revision
         )`,
    );
    this.storage.sql.exec(
      "DROP INDEX IF EXISTS exact_review_lifecycle_projection_bay_telemetry_pending",
    );
    this.schemaReady = true;
  }

  recordAdmission(input: LifecycleAdmissionInput) {
    return this.storage.transactionSync(() => this.recordAdmissionSync(input));
  }

  recordAdmissionSync(input: LifecycleAdmissionInput) {
    this.validateIdentity(input);
    if (!validProducerLineage(input)) throw new Error("invalid lifecycle producer lineage");
    if (!validText(input.deliveryId, 1, 300) || !validText(input.sourceAction, 1, 200)) {
      throw new Error("invalid lifecycle admission fact");
    }
    if (input.sourceDeliveryId !== undefined && !validText(input.sourceDeliveryId, 1, 200)) {
      throw new Error("invalid lifecycle source delivery identity");
    }
    if (input.statusMarker !== null && !validText(input.statusMarker, 1, 300)) {
      throw new Error("invalid lifecycle status marker");
    }
    if (input.statusCommentId !== null && !positiveInteger(input.statusCommentId)) {
      throw new Error("invalid lifecycle status comment id");
    }
    if (input.triggeredAt !== undefined && !finiteTimestamp(input.triggeredAt)) {
      throw new Error("invalid lifecycle trigger time");
    }
    this.ensureSchemaSync();
    const existing = this.readSync(input.canonicalTargetKey, input.fenceKey, input.revision);
    if (existing) {
      this.assertIdentity(existing, input);
      const admission = existing.admission;
      if (
        !sameLifecycleProducerLineage(existing.producerLineage, input.producerLineage) ||
        admission.deliveryId !== input.deliveryId ||
        admission.sourceDeliveryId !== input.sourceDeliveryId ||
        admission.sourceAction !== input.sourceAction ||
        admission.commandOriginated !== input.commandOriginated ||
        admission.statusMarker !== input.statusMarker ||
        admission.statusCommentId !== input.statusCommentId ||
        (admission.triggeredAt !== undefined &&
          admission.triggeredAt !== (input.triggeredAt ?? input.observedAt))
      ) {
        throw new Error("conflicting lifecycle admission fact");
      }
      return existing;
    }
    const projection: ExactReviewLifecycleProjection = {
      version: 1,
      canonicalTargetKey: input.canonicalTargetKey,
      fenceKey: input.fenceKey,
      revision: input.revision,
      ...(input.producerLineage ? { producerLineage: { ...input.producerLineage } } : {}),
      admission: {
        deliveryId: input.deliveryId,
        ...(input.sourceDeliveryId ? { sourceDeliveryId: input.sourceDeliveryId } : {}),
        sourceAction: input.sourceAction,
        commandOriginated: input.commandOriginated,
        statusMarker: input.statusMarker,
        statusCommentId: input.statusCommentId,
        ...(input.triggeredAt === undefined ? {} : { triggeredAt: input.triggeredAt }),
        admittedAt: input.observedAt,
      },
      claims: [],
      reviewResults: [],
      githubEffect: null,
      canonicalReceipts: [],
      routerReceipts: [],
      routerReceipt: null,
      acknowledgement: { required: input.commandOriginated, attempts: [], observed: null },
      terminalDispositions: [],
      terminalOperationIds: [],
      terminalDisposition: null,
      updatedAt: input.observedAt,
    };
    this.writeSync(projection, input.observedAt);
    return projection;
  }

  recordClaim(
    input: ProjectionIdentity &
      Omit<LifecycleClaimFact, "fenceKey" | "claimedAt"> & {
        observedAt: number;
      },
  ) {
    this.validateIdentity(input);
    if (!positiveInteger(input.claimGeneration) || !validRunId(input.runId)) {
      throw new Error("invalid lifecycle claim fact");
    }
    if (input.runAttempt !== null && !positiveInteger(input.runAttempt)) {
      throw new Error("invalid lifecycle claim attempt");
    }
    return this.withProjection(input, (projection) => {
      const fact: LifecycleClaimFact = {
        fenceKey: input.fenceKey,
        claimGeneration: input.claimGeneration,
        runId: input.runId,
        runAttempt: input.runAttempt,
        claimedAt: input.observedAt,
      };
      const existing = projection.claims.find((candidate) => sameClaim(candidate, fact));
      if (!existing) {
        projection.claims.push(fact);
        this.writeSync(projection);
      }
      return projection;
    });
  }

  recordReviewResult(
    input: ProjectionIdentity &
      Omit<LifecycleReviewResultFact, "fenceKey" | "observedAt"> & {
        observedAt: number;
      },
  ) {
    return this.recordReviewResultIfPresent(input, true)!;
  }

  recordReviewResultIfPresent(
    input: ProjectionIdentity &
      Omit<LifecycleReviewResultFact, "fenceKey" | "observedAt"> & { observedAt: number },
    requirePresent = false,
  ) {
    this.validateIdentity(input);
    return this.withProjection<ExactReviewLifecycleProjection | null>(
      input,
      (projection) => {
        // Legacy leases without admission rows have no lifecycle metadata to validate.
        if (!positiveInteger(input.claimGeneration) || !validRunId(input.runId)) {
          throw new Error("invalid lifecycle review result");
        }
        if (input.runAttempt !== null && !positiveInteger(input.runAttempt)) {
          throw new Error("invalid lifecycle review result attempt");
        }
        const fact: LifecycleReviewResultFact = {
          fenceKey: input.fenceKey,
          claimGeneration: input.claimGeneration,
          runId: input.runId,
          runAttempt: input.runAttempt,
          outcome: input.outcome,
          observedAt: input.observedAt,
        };
        const existing = projection.reviewResults.find((candidate) =>
          sameReviewResult(candidate, fact),
        );
        if (!existing) {
          projection.reviewResults.push(fact);
          this.writeSync(projection);
        }
        return projection;
      },
      requirePresent ? undefined : () => null,
    );
  }

  recordGithubEffect(
    input: ProjectionIdentity & {
      commentId: number;
      digest: string;
      observedAt: number;
    },
  ) {
    this.validateIdentity(input);
    if (!positiveInteger(input.commentId) || !/^[0-9a-f]{64}$/.test(input.digest)) {
      throw new Error("invalid lifecycle GitHub effect");
    }
    return this.withProjection(input, (projection) => {
      const next = {
        commentId: input.commentId,
        digest: input.digest,
        observedAt: input.observedAt,
      };
      if (
        projection.githubEffect &&
        (projection.githubEffect.commentId !== next.commentId ||
          projection.githubEffect.digest !== next.digest)
      ) {
        throw new Error("conflicting lifecycle GitHub effect");
      }
      if (!projection.githubEffect) {
        projection.githubEffect = next;
        this.writeSync(projection);
      }
      return projection;
    });
  }

  recordCanonicalReceipt(
    input: ProjectionIdentity & ExactReviewLifecycleProjection["canonicalReceipts"][number],
  ) {
    this.validateIdentity(input);
    if (!validText(input.receiptId, 1, 300)) throw new Error("invalid lifecycle canonical receipt");
    return this.withProjection(input, (projection) => {
      const existing = projection.canonicalReceipts.find(
        (candidate) => candidate.receiptId === input.receiptId,
      );
      if (existing && existing.outcome !== input.outcome) {
        throw new Error("conflicting lifecycle canonical receipt");
      }
      if (!existing) {
        projection.canonicalReceipts.push({
          ...(input.producerRunId && validRunId(input.producerRunId)
            ? { producerRunId: input.producerRunId }
            : {}),
          ...(input.reviewHeadSha && /^[0-9a-f]{40}$/.test(input.reviewHeadSha)
            ? { reviewHeadSha: input.reviewHeadSha }
            : {}),
          outcome: input.outcome,
          receiptId: input.receiptId,
          observedAt: input.observedAt,
        });
        this.writeSync(projection);
      }
      return projection;
    });
  }

  recordRouterReceipt(
    input: ProjectionIdentity & {
      outcome: "durable" | "not_required";
      receiptId: string;
      observedAt: number;
      operationComplete?: true;
    },
  ) {
    return this.storage.transactionSync(() => this.recordRouterReceiptSync(input).projection);
  }

  recordRouterReceiptSync(
    input: ProjectionIdentity & {
      outcome: "durable" | "not_required";
      receiptId: string;
      observedAt: number;
      operationComplete?: true;
    },
  ) {
    this.validateIdentity(input);
    if (!validText(input.receiptId, 1, 300)) throw new Error("invalid lifecycle router receipt");
    return this.mutateIdempotentlySync(input, (projection) => {
      const next = {
        outcome: input.outcome,
        receiptId: input.receiptId,
        observedAt: input.observedAt,
        ...(input.operationComplete ? { operationComplete: input.operationComplete } : {}),
      };
      const existing = projection.routerReceipts.find(
        (candidate) => candidate.receiptId === next.receiptId,
      );
      if (existing && existing.outcome !== next.outcome) {
        throw new Error("conflicting lifecycle router receipt");
      }
      if (projection.routerReceipt && projection.routerReceipt.outcome !== next.outcome) {
        throw new Error("conflicting lifecycle router receipt");
      }
      if (existing && (existing.operationComplete || !input.operationComplete)) return true;
      if (!existing) projection.routerReceipts.push(next);
      else if (input.operationComplete) existing.operationComplete = true;
      projection.routerReceipt ??= next;
      return false;
    });
  }

  recordTerminalDisposition(
    input: ProjectionIdentity & {
      kind: LifecycleTerminalDisposition;
      operationId?: string;
      observedAt: number;
    },
  ) {
    return this.storage.transactionSync(() => this.recordTerminalDispositionSync(input).projection);
  }

  recordTerminalDispositionSync(
    input: ProjectionIdentity & {
      kind: LifecycleTerminalDisposition;
      operationId?: string;
      observedAt: number;
    },
  ) {
    this.validateIdentity(input);
    if (input.operationId !== undefined && !validText(input.operationId, 1, 300)) {
      throw new Error("invalid lifecycle terminal operation id");
    }
    const result = this.mutateIdempotentlySync(input, (projection) => {
      if (input.operationId) {
        const operation = projection.terminalOperationIds.find(
          (entry) => entry.operationId === input.operationId,
        );
        if (operation) {
          if (operation.kind !== input.kind) {
            throw new Error("conflicting lifecycle terminal operation");
          }
          return true;
        }
      } else if (projection.terminalDisposition?.kind === input.kind) {
        return true;
      }
      const terminal = applyTerminalDisposition(projection, input);
      if (input.operationId) {
        terminal.terminalOperationIds.push({ operationId: input.operationId, kind: input.kind });
      }
      return false;
    });
    // Without an operation ID the queue still reconciles its finalization work.
    return { projection: result.projection, duplicate: !!input.operationId && result.duplicate };
  }

  cancelParkedCommandClosureSync(input: ProjectionIdentity & { observedAt: number }) {
    this.validateIdentity(input);
    return this.mutateIdempotentlySync(input, (projection) => {
      if (parkedCommandClosureCancelled(projection)) return true;
      if (
        !projection.admission.commandOriginated ||
        projection.acknowledgement.observed ||
        (projection.terminalDisposition &&
          !["target_closed", "requeue", "failure"].includes(projection.terminalDisposition.kind))
      ) {
        throw new Error("invalid parked command closure cancellation");
      }
      // The producer is still exhausted. Cancellation revokes acknowledgement
      // authority, but does not schedule another review or report a requeue.
      const terminal = { kind: "failure" as const, observedAt: input.observedAt };
      projection.terminalDispositions.push(terminal);
      projection.terminalDisposition = terminal;
      projection.terminalOperationIds.push({
        operationId: PARKED_COMMAND_CLOSURE_CANCEL_OPERATION,
        kind: "failure",
      });
      return false;
    });
  }

  authorizeCommandAcknowledgement(
    input: ProjectionIdentity & {
      statusMarker: string | null;
      statusCommentId: number | null;
      observedAt: number;
    },
  ) {
    this.validateIdentity(input);
    validateAcknowledgementAddress(input.statusMarker, input.statusCommentId);
    return this.withProjection(input, (projection) => {
      const lifecycle = lifecycleState(projection);
      const acknowledgement = commandAcknowledgementState(projection);
      if (acknowledgement !== "pending") {
        return { projection, allowed: false, lifecycle, acknowledgement, attemptId: null };
      }
      if (
        projection.admission.statusMarker !== input.statusMarker ||
        projection.admission.statusCommentId !== input.statusCommentId
      ) {
        return { projection, allowed: false, lifecycle, acknowledgement, attemptId: null };
      }
      for (const attempt of projection.acknowledgement.attempts) {
        if (
          attempt.failedAt === undefined &&
          attempt.expiredAt === undefined &&
          attempt.terminalSkip === undefined &&
          input.observedAt - attempt.attemptedAt >= EXACT_REVIEW_ACKNOWLEDGEMENT_ATTEMPT_LEASE_MS
        ) {
          attempt.expiredAt = input.observedAt;
        }
      }
      const activeAttempt = projection.acknowledgement.attempts.some(
        (attempt) =>
          attempt.failedAt === undefined &&
          attempt.expiredAt === undefined &&
          attempt.terminalSkip === undefined,
      );
      if (activeAttempt) {
        return { projection, allowed: false, lifecycle, acknowledgement, attemptId: null };
      }
      const attemptId = `ack:${projection.acknowledgement.attempts.length + 1}`;
      projection.acknowledgement.attempts.push({
        attemptId,
        statusMarker: input.statusMarker,
        statusCommentId: input.statusCommentId,
        attemptedAt: input.observedAt,
      });
      this.writeSync(projection, input.observedAt);
      return {
        projection,
        allowed: true,
        lifecycle,
        acknowledgement,
        attemptId,
      };
    });
  }

  recordCommandAcknowledgementFailure(
    input: ProjectionIdentity & {
      attemptId: string;
      statusMarker: string | null;
      statusCommentId: number | null;
      observedAt: number;
    },
  ) {
    this.validateIdentity(input);
    if (!/^ack:[1-9]\d*$/.test(input.attemptId))
      throw new Error("invalid lifecycle acknowledgement attempt");
    validateAcknowledgementAddress(input.statusMarker, input.statusCommentId);
    return this.withProjection(input, (projection) => {
      const attempt = [...projection.acknowledgement.attempts]
        .reverse()
        .find(
          (candidate) =>
            candidate.failedAt === undefined &&
            candidate.expiredAt === undefined &&
            candidate.terminalSkip === undefined &&
            candidate.attemptId === input.attemptId &&
            candidate.statusMarker === input.statusMarker &&
            candidate.statusCommentId === input.statusCommentId,
        );
      if (!attempt || projection.acknowledgement.observed) {
        return { projection, released: false };
      }
      attempt.failedAt = input.observedAt;
      this.writeSync(projection, input.observedAt);
      return { projection, released: true };
    });
  }

  recordCommandAcknowledgementTerminalSkip(
    input: ProjectionIdentity & {
      attemptId: string;
      statusMarker: string | null;
      statusCommentId: number | null;
      reason: CommandAcknowledgementTerminalSkipReason;
      observedAt: number;
    },
  ) {
    this.validateIdentity(input);
    if (!/^ack:[1-9]\d*$/.test(input.attemptId))
      throw new Error("invalid lifecycle acknowledgement attempt");
    if (!COMMAND_ACKNOWLEDGEMENT_TERMINAL_SKIP_REASONS.includes(input.reason))
      throw new Error("invalid lifecycle acknowledgement terminal skip reason");
    validateAcknowledgementAddress(input.statusMarker, input.statusCommentId);
    return this.withProjection(input, (projection) => {
      const attempt = [...projection.acknowledgement.attempts]
        .reverse()
        .find(
          (candidate) =>
            candidate.attemptId === input.attemptId &&
            candidate.statusMarker === input.statusMarker &&
            candidate.statusCommentId === input.statusCommentId,
        );
      if (!attempt || projection.acknowledgement.observed) {
        return { projection, skipped: false };
      }
      if (attempt.terminalSkip) {
        return {
          projection,
          skipped: attempt.terminalSkip.reason === input.reason,
        };
      }
      if (attempt.failedAt !== undefined || attempt.expiredAt !== undefined) {
        return { projection, skipped: false };
      }
      attempt.terminalSkip = { reason: input.reason, observedAt: input.observedAt };
      this.writeSync(projection, input.observedAt);
      return { projection, skipped: true };
    });
  }

  observeCommandAcknowledgement(input: {
    canonicalTargetKey: string;
    fenceKey?: string;
    revision?: number;
    statusMarker: string | null;
    commandCommentId: number;
    completionCommentId: number;
    statusCommentId?: number;
    requireExactStatusComment?: boolean;
    observedAt: number;
  }) {
    if (
      !validCanonicalTargetKey(input.canonicalTargetKey) ||
      (input.fenceKey === undefined) !== (input.revision === undefined) ||
      (input.fenceKey !== undefined && !validFenceKey(input.fenceKey)) ||
      (input.revision !== undefined && !positiveInteger(input.revision)) ||
      (input.statusMarker !== null && !validText(input.statusMarker, 1, 300)) ||
      !positiveInteger(input.commandCommentId) ||
      !positiveInteger(input.completionCommentId) ||
      (input.statusCommentId !== undefined && !positiveInteger(input.statusCommentId))
    ) {
      throw new Error("invalid lifecycle acknowledgement receipt");
    }
    return this.storage.transactionSync(() => {
      const rows = Array.from(
        this.storage.sql.exec(
          `SELECT projection_json FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
            WHERE canonical_target_key = ? ORDER BY revision DESC`,
          input.canonicalTargetKey,
        ),
      );
      const matchedProjections: ExactReviewLifecycleProjection[] = [];
      for (const row of rows) {
        const projection = projectionFromRow(String(row.projection_json || ""));
        if (
          input.fenceKey !== undefined &&
          (projection.fenceKey !== input.fenceKey || projection.revision !== input.revision)
        ) {
          continue;
        }
        const attempted = projection.acknowledgement.attempts.some(
          (attempt) =>
            (input.statusCommentId === undefined ||
              attempt.statusCommentId === input.statusCommentId) &&
            ((attempt.statusCommentId === input.completionCommentId &&
              (attempt.statusMarker === input.statusMarker ||
                attempt.statusMarker === null ||
                (!input.requireExactStatusComment && input.statusMarker === null))) ||
              (input.requireExactStatusComment &&
                attempt.statusCommentId === null &&
                input.statusMarker !== null &&
                attempt.statusMarker === input.statusMarker) ||
              (!input.requireExactStatusComment &&
                input.statusMarker !== null &&
                attempt.statusMarker === input.statusMarker)),
        );
        if (
          attempted &&
          projection.acknowledgement.required &&
          !parkedCommandClosureCancelled(projection)
        ) {
          matchedProjections.push(projection);
        }
      }
      const exactStatusCommentMatches =
        input.fenceKey === undefined && matchedProjections.length > 1
          ? matchedProjections.filter((projection) =>
              projection.acknowledgement.attempts.some(
                (attempt) => attempt.statusCommentId === input.completionCommentId,
              ),
            )
          : [];
      if (
        input.fenceKey === undefined &&
        matchedProjections.length > 1 &&
        exactStatusCommentMatches.length !== 1
      ) {
        return { accepted: false, projection: null, state: null, acknowledgement: null };
      }
      for (const projection of exactStatusCommentMatches.length
        ? exactStatusCommentMatches
        : matchedProjections) {
        const observed = {
          statusMarker: input.statusMarker,
          commandCommentId: input.commandCommentId,
          completionCommentId: input.completionCommentId,
          observedAt: input.observedAt,
        };
        if (
          projection.acknowledgement.observed &&
          (projection.acknowledgement.observed.statusMarker !== observed.statusMarker ||
            projection.acknowledgement.observed.commandCommentId !== observed.commandCommentId ||
            projection.acknowledgement.observed.completionCommentId !==
              observed.completionCommentId)
        ) {
          throw new Error("conflicting lifecycle acknowledgement receipt");
        }
        if (!projection.acknowledgement.observed) {
          projection.acknowledgement.observed = observed;
          this.writeSync(projection, input.observedAt);
        }
        return {
          accepted: true,
          projection,
          state: lifecycleState(projection),
          acknowledgement: commandAcknowledgementState(projection),
        };
      }
      return { accepted: false, projection: null, state: null, acknowledgement: null };
    });
  }

  read(canonicalTargetKey: string, fenceKey: string, revision: number) {
    if (
      !validCanonicalTargetKey(canonicalTargetKey) ||
      !validFenceKey(fenceKey) ||
      !positiveInteger(revision)
    ) {
      return null;
    }
    return this.readSync(canonicalTargetKey, fenceKey, revision);
  }

  /**
   * Whether a different command was admitted at this review fence after
   * `revision`, under any repository casing. Every casing of an item shares one
   * revision counter, and the repository index keeps this to one repository.
   */
  otherCommandAdmittedAfter(fenceKey: string, revision: number, command: CommandStatusAddress) {
    return this.commandAdmittedAfter(
      fenceKey,
      revision,
      (admission) => !sameCommandStatusAddress(admission, command),
    );
  }

  /** Whether this command was admitted again at this fence after `revision`. */
  sameCommandAdmittedAfter(fenceKey: string, revision: number, command: CommandStatusAddress) {
    return this.commandAdmittedAfter(fenceKey, revision, (admission) =>
      sameCommandStatusAddress(admission, command),
    );
  }

  sameCommandAnsweredAfter(targetKey: string, revision: number, command: CommandStatusAddress) {
    const rows = this.storage.sql.exec(
      `SELECT projection_json FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
        WHERE LOWER(SUBSTR(canonical_target_key, 1, INSTR(canonical_target_key, '#') - 1)) = ?
          AND LOWER(canonical_target_key) = ? AND (revision > ? OR fence_key <> canonical_target_key)`,
      targetKey.slice(0, targetKey.indexOf("#")),
      targetKey,
      revision,
    );
    for (const row of rows) {
      let projection: ExactReviewLifecycleProjection;
      try {
        projection = projectionFromRow(String(row.projection_json || ""));
      } catch {
        continue;
      }
      const producer = projection.producerLineage ?? projection;
      if (
        producer.fenceKey.toLowerCase() === targetKey &&
        producer.revision > revision &&
        projection.admission.commandOriginated &&
        sameCommandStatusAddress(projection.admission, command) &&
        ["completed", "acknowledgement_pending", "acknowledgement_skipped"].includes(
          lifecycleState(projection),
        )
      )
        return true;
    }
    return false;
  }

  /** Unreadable input counts as a match, so callers keep their prior outcome. */
  private commandAdmittedAfter(
    fenceKey: string,
    revision: number,
    matches: (admission: CommandStatusAddress) => boolean,
  ) {
    if (!validFenceKey(fenceKey) || !positiveInteger(revision)) return true;
    const fence = fenceKey.toLowerCase();
    return Array.from(
      this.storage.sql.exec(
        `SELECT projection_json FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
          WHERE LOWER(SUBSTR(canonical_target_key, 1, INSTR(canonical_target_key, '#') - 1)) = ?
            AND LOWER(fence_key) = ? AND revision > ?`,
        fence.slice(0, fence.indexOf("#")),
        fence,
        revision,
      ),
    ).some((row) => {
      let admission: ExactReviewLifecycleProjection["admission"];
      try {
        ({ admission } = projectionFromRow(String(row.projection_json || "")));
      } catch {
        return true;
      }
      return admission.commandOriginated && matches(admission);
    });
  }

  maxRevision(canonicalTargetKey: string) {
    if (!validCanonicalTargetKey(canonicalTargetKey)) return 0;
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT MAX(revision) AS max_revision
           FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
          WHERE canonical_target_key = ?`,
        canonicalTargetKey,
      ),
    )[0] as { max_revision?: unknown } | undefined;
    const revision = Number(row?.max_revision || 0);
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
  }

  createAuditInventorySnapshot(
    pageLimit: number,
    now = Date.now(),
  ): DurableLifecycleAuditInventory {
    if (!validAuditPageLimit(pageLimit)) return this.unknownAuditInventory("malformed", now);
    try {
      // Initialize durable schema so a cold DO has a known empty inventory.
      this.ensureSchemaSync();
      this.ensureAuditSchemaSync();
      return this.storage.transactionSync(() => {
        this.pruneExpiredAuditSnapshotsSync(now);
        const active = Array.from(
          this.storage.sql.exec(
            `SELECT snapshot_id FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE}
             WHERE expires_at > ? LIMIT ?`,
            now,
            EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_MAX_ACTIVE + 1,
          ),
        );
        if (active.length >= EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_MAX_ACTIVE) {
          return this.unknownAuditInventory("over_cap", now);
        }

        const rows = Array.from(
          this.storage.sql.exec(
            `SELECT projection_json FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
             ORDER BY updated_at DESC, canonical_target_key ASC, fence_key ASC, revision DESC
             LIMIT ?`,
            EXACT_REVIEW_LIFECYCLE_AUDIT_READ_LIMIT + 1,
          ),
        );
        if (rows.length > EXACT_REVIEW_LIFECYCLE_AUDIT_READ_LIMIT) {
          return this.unknownAuditInventory("over_cap", now);
        }
        const projections = rows.map((row) => projectionFromRow(String(row.projection_json || "")));
        if (!projections.every(validDurableLifecycleBayProjection)) {
          return this.unknownAuditInventory("mixed", now);
        }
        const records = lifecycleJourneyCards(projections, now);
        records.sort(compareAuditInventoryRecords);

        const snapshotId = crypto.randomUUID();
        const expiresAt = now + EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TTL_MS;
        this.storage.sql.exec(
          `INSERT INTO ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE}
             (snapshot_id, created_at, expires_at, total_records)
           VALUES (?, ?, ?, ?)`,
          snapshotId,
          now,
          expiresAt,
          records.length,
        );
        for (const [ordinal, record] of records.entries()) {
          this.storage.sql.exec(
            `INSERT INTO ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_ROW_TABLE}
               (snapshot_id, ordinal, record_json) VALUES (?, ?, ?)`,
            snapshotId,
            ordinal,
            JSON.stringify(record),
          );
        }
        return this.auditInventoryPageSync(snapshotId, 0, pageLimit, now);
      });
    } catch (error) {
      return this.unknownAuditInventory(
        isMalformedLifecycleError(error) ? "malformed" : "unavailable",
        now,
      );
    }
  }

  readAuditInventoryPage(
    cursor: { snapshotId: string; offset: number },
    pageLimit: number,
    now = Date.now(),
  ): DurableLifecycleAuditInventory {
    if (
      !validAuditPageLimit(pageLimit) ||
      !validAuditSnapshotId(cursor.snapshotId) ||
      !Number.isSafeInteger(cursor.offset) ||
      cursor.offset < 0
    ) {
      return this.unknownAuditInventory("malformed", now);
    }
    try {
      this.ensureAuditSchemaSync();
      return this.storage.transactionSync(() =>
        this.auditInventoryPageSync(cursor.snapshotId, cursor.offset, pageLimit, now),
      );
    } catch (error) {
      return this.unknownAuditInventory(
        isMalformedLifecycleError(error) ? "malformed" : "unavailable",
        now,
      );
    }
  }

  private ensureAuditSchemaSync() {
    if (this.auditSchemaReady) return;
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE} (
         snapshot_id TEXT PRIMARY KEY,
         created_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL,
         total_records INTEGER NOT NULL CHECK (total_records >= 0)
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_ROW_TABLE} (
         snapshot_id TEXT NOT NULL,
         ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
         record_json TEXT NOT NULL,
         PRIMARY KEY (snapshot_id, ordinal)
       ) STRICT`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS exact_review_lifecycle_audit_snapshot_expiry
         ON ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE} (expires_at)`,
    );
    this.auditSchemaReady = true;
  }

  private pruneExpiredAuditSnapshotsSync(now: number) {
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_ROW_TABLE}
       WHERE snapshot_id IN (
         SELECT snapshot_id FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE}
         WHERE expires_at <= ?
       )`,
      now,
    );
    this.storage.sql.exec(
      `DELETE FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE}
       WHERE expires_at <= ?`,
      now - EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TTL_MS,
    );
  }

  private auditInventoryPageSync(
    snapshotId: string,
    offset: number,
    pageLimit: number,
    now: number,
  ): DurableLifecycleAuditInventory {
    const snapshot = Array.from(
      this.storage.sql.exec(
        `SELECT created_at, expires_at, total_records
         FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TABLE} WHERE snapshot_id = ?`,
        snapshotId,
      ),
    )[0];
    if (!snapshot) return this.unknownAuditInventory("unavailable", now);
    const createdAt = Number(snapshot.created_at);
    const expiresAt = Number(snapshot.expires_at);
    const totalRecords = Number(snapshot.total_records);
    if (
      !finiteTimestamp(createdAt) ||
      !finiteTimestamp(expiresAt) ||
      expiresAt - createdAt !== EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TTL_MS ||
      !Number.isSafeInteger(totalRecords) ||
      totalRecords < 0 ||
      totalRecords > EXACT_REVIEW_LIFECYCLE_AUDIT_READ_LIMIT ||
      offset > totalRecords
    ) {
      return this.unknownAuditInventory("mixed", now);
    }
    if (expiresAt <= now) return this.unknownAuditInventory("stale", now);
    const rows = Array.from(
      this.storage.sql.exec(
        `SELECT record_json FROM ${EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_ROW_TABLE}
         WHERE snapshot_id = ? AND ordinal >= ? ORDER BY ordinal ASC LIMIT ?`,
        snapshotId,
        offset,
        pageLimit + 1,
      ),
    );
    const hasMore = rows.length > pageLimit;
    const records = rows
      .slice(0, pageLimit)
      .map((row) => auditRecordFromRow(String(row.record_json || "")));
    const expectedRecords = Math.min(pageLimit, totalRecords - offset);
    if (records.length !== expectedRecords || !records.every(validAuditInventoryRecord)) {
      return this.unknownAuditInventory("mixed", now);
    }
    return {
      version: 1,
      source: "exact-review-lifecycle-projection-v1",
      generated_at: new Date(now).toISOString(),
      collection: { state: "complete" },
      snapshot: {
        id: snapshotId,
        created_at: new Date(createdAt).toISOString(),
        expires_at: new Date(expiresAt).toISOString(),
        total_records: totalRecords,
        retention_ms: EXACT_REVIEW_LIFECYCLE_AUDIT_SNAPSHOT_TTL_MS,
      },
      page: {
        limit: pageLimit,
        returned: records.length,
        next_cursor: hasMore ? encodeAuditCursor(snapshotId, offset + records.length) : null,
        records,
      },
    };
  }

  private unknownAuditInventory(
    reason: DurableLifecycleBayUnknownReason,
    now: number,
  ): DurableLifecycleAuditInventory {
    return {
      version: 1,
      source: "exact-review-lifecycle-projection-v1",
      generated_at: new Date(now).toISOString(),
      collection: { state: "unknown", reason },
      snapshot: null,
      page: null,
    };
  }

  private withProjection<T>(
    input: ProjectionIdentity,
    apply: (projection: ExactReviewLifecycleProjection) => T,
    onMissing?: () => T,
  ): T {
    return this.storage.transactionSync(() => this.withProjectionSync(input, apply, onMissing));
  }

  private withProjectionSync<T>(
    input: ProjectionIdentity,
    apply: (projection: ExactReviewLifecycleProjection) => T,
    onMissing?: () => T,
  ): T {
    this.ensureSchemaSync();
    const projection = this.readSync(input.canonicalTargetKey, input.fenceKey, input.revision);
    if (!projection) {
      if (onMissing) return onMissing();
      throw new Error("missing lifecycle admission fact");
    }
    this.assertIdentity(projection, input);
    return apply(projection);
  }

  private mutateIdempotentlySync(
    input: ProjectionIdentity,
    apply: (projection: ExactReviewLifecycleProjection) => boolean,
  ) {
    return this.withProjectionSync(input, (projection) => {
      const duplicate = apply(projection);
      if (!duplicate) this.writeSync(projection);
      return { projection, duplicate };
    });
  }

  private readSync(canonicalTargetKey: string, fenceKey: string, revision: number) {
    const row = Array.from(
      this.storage.sql.exec(
        `SELECT projection_json FROM ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
          WHERE canonical_target_key = ? AND fence_key = ? AND revision = ?`,
        canonicalTargetKey,
        fenceKey,
        revision,
      ),
    )[0];
    return row ? projectionFromRow(String(row.projection_json || "")) : null;
  }

  private writeSync(projection: ExactReviewLifecycleProjection, updatedAt = Date.now()) {
    projection.updatedAt = updatedAt;
    this.storage.sql.exec(
      `INSERT INTO ${EXACT_REVIEW_LIFECYCLE_PROJECTION_TABLE}
         (canonical_target_key, revision, fence_key, projection_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(canonical_target_key, fence_key, revision) DO UPDATE SET
         fence_key = excluded.fence_key,
         projection_json = excluded.projection_json,
         updated_at = excluded.updated_at`,
      projection.canonicalTargetKey,
      projection.revision,
      projection.fenceKey,
      this.encodeText(JSON.stringify(projection)),
      projection.updatedAt,
    );
  }

  private validateIdentity(identity: ProjectionIdentity) {
    if (
      !validCanonicalTargetKey(identity.canonicalTargetKey) ||
      !validFenceKey(identity.fenceKey) ||
      !positiveInteger(identity.revision)
    ) {
      throw new Error("invalid lifecycle projection identity");
    }
  }

  private assertIdentity(projection: ExactReviewLifecycleProjection, identity: ProjectionIdentity) {
    if (
      projection.canonicalTargetKey !== identity.canonicalTargetKey ||
      projection.fenceKey !== identity.fenceKey ||
      projection.revision !== identity.revision
    ) {
      throw new Error("conflicting lifecycle projection identity");
    }
  }
}

function applyTerminalDisposition(
  projection: ExactReviewLifecycleProjection,
  input: ProjectionIdentity & { kind: LifecycleTerminalDisposition; observedAt: number },
) {
  const next = { kind: input.kind, observedAt: input.observedAt };
  const current = projection.terminalDisposition;
  if (!current) {
    projection.terminalDispositions.push(next);
    projection.terminalDisposition = next;
    return projection;
  }
  if (current.kind === next.kind) return projection;
  // A newer source can requeue a just-routed revision before its final queue
  // completion lands. Only a requeue may transition to another terminal fact.
  if (next.kind !== "requeue" && current.kind !== "requeue") {
    throw new Error("conflicting lifecycle terminal disposition");
  }
  projection.terminalDispositions.push(next);
  projection.terminalDisposition = next;
  return projection;
}

export function lifecycleState(projection: ExactReviewLifecycleProjection): LifecycleState {
  switch (projection.terminalDisposition?.kind) {
    case "superseded":
      return "superseded";
    case "requeue":
      return "requeue";
    case "dead_letter":
      return "dead_letter";
    case "target_closed":
      return "target_closed";
    case "target_missing":
      return "target_missing";
    case "policy_noop":
      return "policy_noop";
    case "guarded_open":
      return "guarded_open";
    case "failure":
      return "failed";
    case "review_completed_routed":
      if (
        !projection.canonicalReceipts.some((receipt) =>
          ["accepted", "deduped"].includes(receipt.outcome),
        ) ||
        !projection.routerReceipt ||
        !["durable", "not_required"].includes(projection.routerReceipt.outcome)
      ) {
        return "pending";
      }
      if (projection.acknowledgement.required && !projection.acknowledgement.observed) {
        return commandAcknowledgementTerminalSkip(projection)
          ? "acknowledgement_skipped"
          : "acknowledgement_pending";
      }
      return "completed";
    default:
      return "pending";
  }
}

// An exhausted command closure plan can be invalidated by a live reopen.
// Reuse the durable terminal-operation ledger instead of inventing a receipt.
export const PARKED_COMMAND_CLOSURE_CANCEL_OPERATION = "parked-command-closure-cancelled:v1";

export function parkedCommandClosureCancelled(projection: ExactReviewLifecycleProjection) {
  return projection.terminalOperationIds.some(
    (operation) =>
      operation.operationId === PARKED_COMMAND_CLOSURE_CANCEL_OPERATION &&
      (operation.kind === "failure" || operation.kind === "requeue"),
  );
}

export function commandAcknowledgementState(
  projection: ExactReviewLifecycleProjection,
): CommandAcknowledgementState {
  if (!projection.acknowledgement.required) return "not_required";
  if (projection.acknowledgement.observed) return "observed";
  if (parkedCommandClosureCancelled(projection)) return "unavailable";
  const terminalSkip = commandAcknowledgementTerminalSkip(projection);
  if (terminalSkip) {
    return terminalSkip.reason === "missing_status_comment"
      ? "skipped_missing_comment"
      : "skipped_locked";
  }
  if (projection.terminalDisposition?.kind === "review_completed_routed") {
    return lifecycleState(projection) === "acknowledgement_pending" ? "pending" : "unavailable";
  }
  if (projection.terminalDisposition?.kind === "requeue") return "unavailable";
  return projection.terminalDisposition ? "pending" : "unavailable";
}

function durableLifecycleBayLane(state: LifecycleState): DurableLifecycleBayLane {
  switch (state) {
    case "pending":
      return "pending";
    case "acknowledgement_pending":
      return "acknowledgement_pending";
    case "completed":
      return "completed";
    case "superseded":
      return "superseded";
    case "requeue":
      return "requeued";
    case "acknowledgement_skipped":
    case "dead_letter":
    case "target_closed":
    case "target_missing":
    case "policy_noop":
    case "guarded_open":
    case "failed":
      return "terminal_attention";
  }
}

function lifecycleJourneyCards(projections: ExactReviewLifecycleProjection[], now: number) {
  const targets = new Map<string, ExactReviewLifecycleProjection[]>();
  for (const projection of projections) {
    const target = targets.get(projection.canonicalTargetKey) ?? [];
    target.push(projection);
    targets.set(projection.canonicalTargetKey, target);
  }
  return [...targets.values()].flatMap((target) => {
    const canonicalKey = target[0]!.canonicalTargetKey;
    // exactReviewItemKey's ordinary producer fence is the canonical item key.
    // Other fence counters cannot order that producer's admitted revisions.
    const fences = new Set(target.map((projection) => projection.fenceKey));
    const currentFence = fences.has(canonicalKey)
      ? canonicalKey
      : fences.size === 1
        ? target[0]!.fenceKey
        : null;
    const currentRevision = target.reduce(
      (revision, projection) =>
        projection.fenceKey === currentFence ? Math.max(revision, projection.revision) : revision,
      0,
    );
    const publications = new Map<string, ExactReviewLifecycleProjection | null>();
    for (const publication of target) {
      const link = publication.producerLineage;
      if (!link) continue;
      const key = `${link.revision}:${link.claimGeneration}`;
      publications.set(key, publications.has(key) ? null : publication);
    }
    return target.map((producer) => {
      const generation = [...producer.claims, ...producer.reviewResults].reduce(
        (latest, claim) => Math.max(latest, claim.claimGeneration),
        0,
      );
      const publication = publications.get(`${producer.revision}:${generation}`);
      const link = publication?.producerLineage;
      // A missing/competing child, command mismatch, or newer claim cannot lend
      // completion to this journey. Physical facts and Bay event ownership stay put.
      const resolved =
        publication &&
        link &&
        !producer.terminalDisposition &&
        link.fenceKey === producer.fenceKey &&
        producer.admission.commandOriginated === publication.admission.commandOriginated &&
        producer.admission.statusMarker === publication.admission.statusMarker &&
        producer.admission.statusCommentId === publication.admission.statusCommentId &&
        producer.reviewResults.some(
          (result) =>
            result.fenceKey === link.fenceKey &&
            result.claimGeneration === link.claimGeneration &&
            result.outcome === "completed",
        )
          ? publication
          : null;
      return durableLifecycleBayCard(
        producer,
        now,
        producer.fenceKey === currentFence ? currentRevision : undefined,
        resolved,
      );
    });
  });
}

function durableLifecycleBayCard(
  projection: ExactReviewLifecycleProjection,
  now: number,
  maxRevision: number | undefined,
  publication: ExactReviewLifecycleProjection | null,
): DurableLifecycleBayCard {
  const target = canonicalTarget(projection.canonicalTargetKey);
  if (!target) throw new Error("invalid durable lifecycle Bay target");
  const result = publication ?? projection;
  const updatedAt = Math.max(projection.updatedAt, result.updatedAt);
  const state = lifecycleState(result);
  const latestReviewResult = projection.reviewResults.reduce<
    ExactReviewLifecycleProjection["reviewResults"][number] | null
  >(
    (latest, result) => (!latest || result.observedAt >= latest.observedAt ? result : latest),
    null,
  );
  const terminalLabel =
    state === "acknowledgement_skipped"
      ? "acknowledgement_skipped"
      : durableLifecycleBayLane(state) === "terminal_attention"
        ? (result.terminalDisposition?.kind ?? null)
        : null;
  return {
    target,
    revision: projection.revision,
    state,
    lane: durableLifecycleBayLane(state),
    terminal_label: terminalLabel,
    terminal_history: Array.from(new Set(result.terminalDispositions.map((entry) => entry.kind))),
    current_revision:
      !projection.producerLineage &&
      projection.revision === maxRevision &&
      state !== "superseded" &&
      state !== "requeue",
    facts: {
      admission: "recorded",
      claim_count: projection.claims.length,
      review_result: latestReviewResult?.outcome ?? null,
      github_effect_recorded: result.githubEffect !== null,
      canonical_receipts: Array.from(
        new Set(result.canonicalReceipts.map((receipt) => receipt.outcome)),
      ),
      router_receipt: result.routerReceipt?.outcome ?? null,
      acknowledgement: commandAcknowledgementState(result),
    },
    updated_at: new Date(updatedAt).toISOString(),
    age_ms: Math.max(0, now - updatedAt),
    provenance: "exact-review-lifecycle-projection-v1",
  };
}

function canonicalTarget(value: string) {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(value);
  if (!match) return null;
  const repository = match[1];
  const itemNumber = match[2];
  if (repository === undefined || itemNumber === undefined) return null;
  return {
    repository,
    number: Number(itemNumber),
    url: `https://github.com/${repository}/issues/${itemNumber}`,
  };
}

export function parseDurableLifecycleAuditCursor(value: unknown) {
  if (typeof value !== "string") return null;
  const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.(0|[1-9]\d*)$/i.exec(value);
  if (!match) return null;
  const snapshotId = match[1];
  const offsetText = match[2];
  if (snapshotId === undefined || offsetText === undefined) return null;
  const offset = Number(offsetText);
  if (!Number.isSafeInteger(offset)) return null;
  return { snapshotId: snapshotId.toLowerCase(), offset };
}

function encodeAuditCursor(snapshotId: string, offset: number) {
  return `${snapshotId}.${offset}`;
}

function compareAuditInventoryRecords(
  left: DurableLifecycleBayCard,
  right: DurableLifecycleBayCard,
) {
  return (
    Date.parse(right.updated_at) - Date.parse(left.updated_at) ||
    left.target.repository.localeCompare(right.target.repository) ||
    left.target.number - right.target.number ||
    right.revision - left.revision
  );
}

function auditRecordFromRow(value: string): DurableLifecycleBayCard {
  const parsed = JSON.parse(value) as DurableLifecycleBayCard;
  if (!validAuditInventoryRecord(parsed)) throw new Error("invalid lifecycle audit snapshot row");
  return {
    target: {
      repository: parsed.target.repository,
      number: parsed.target.number,
      url: parsed.target.url,
    },
    revision: parsed.revision,
    state: parsed.state,
    lane: parsed.lane,
    terminal_label: parsed.terminal_label,
    terminal_history: [...parsed.terminal_history],
    current_revision: parsed.current_revision,
    facts: {
      admission: "recorded",
      claim_count: parsed.facts.claim_count,
      review_result: parsed.facts.review_result,
      github_effect_recorded: parsed.facts.github_effect_recorded,
      canonical_receipts: [...parsed.facts.canonical_receipts],
      router_receipt: parsed.facts.router_receipt,
      acknowledgement: parsed.facts.acknowledgement,
    },
    updated_at: parsed.updated_at,
    age_ms: parsed.age_ms,
    provenance: "exact-review-lifecycle-projection-v1",
  };
}

function validAuditInventoryRecord(value: unknown): value is DurableLifecycleBayCard {
  if (!value || typeof value !== "object") return false;
  const card = value as DurableLifecycleBayCard;
  return (
    !!card.target &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(card.target.repository) &&
    positiveInteger(card.target.number) &&
    card.target.url ===
      `https://github.com/${card.target.repository}/issues/${card.target.number}` &&
    positiveInteger(card.revision) &&
    [
      "pending",
      "completed",
      "acknowledgement_pending",
      "acknowledgement_skipped",
      "superseded",
      "requeue",
      "dead_letter",
      "target_closed",
      "target_missing",
      "policy_noop",
      "guarded_open",
      "failed",
    ].includes(card.state) &&
    [
      "pending",
      "acknowledgement_pending",
      "completed",
      "superseded",
      "requeued",
      "terminal_attention",
    ].includes(card.lane) &&
    (card.terminal_label === null || typeof card.terminal_label === "string") &&
    Array.isArray(card.terminal_history) &&
    card.terminal_history.every((entry) =>
      [
        "review_completed_routed",
        "superseded",
        "requeue",
        "dead_letter",
        "target_closed",
        "target_missing",
        "policy_noop",
        "guarded_open",
        "failure",
      ].includes(entry),
    ) &&
    typeof card.current_revision === "boolean" &&
    !!card.facts &&
    card.facts.admission === "recorded" &&
    Number.isSafeInteger(card.facts.claim_count) &&
    card.facts.claim_count >= 0 &&
    ["completed", "failed", "cancelled", null].includes(card.facts.review_result) &&
    typeof card.facts.github_effect_recorded === "boolean" &&
    Array.isArray(card.facts.canonical_receipts) &&
    card.facts.canonical_receipts.every((receipt) =>
      ["accepted", "deduped", "superseded"].includes(receipt),
    ) &&
    ["durable", "not_required", null].includes(card.facts.router_receipt) &&
    [
      "not_required",
      "pending",
      "observed",
      "skipped_locked",
      "skipped_missing_comment",
      "unavailable",
    ].includes(card.facts.acknowledgement) &&
    Number.isFinite(Date.parse(card.updated_at)) &&
    Number.isFinite(card.age_ms) &&
    card.age_ms >= 0 &&
    card.provenance === "exact-review-lifecycle-projection-v1"
  );
}

function validAuditPageLimit(value: number) {
  return (
    Number.isSafeInteger(value) && value >= 1 && value <= EXACT_REVIEW_LIFECYCLE_AUDIT_PAGE_MAX
  );
}

function validAuditSnapshotId(value: string) {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

function isMalformedLifecycleError(error: unknown) {
  return (
    error instanceof SyntaxError ||
    (error instanceof Error && /invalid lifecycle (projection|audit snapshot)/.test(error.message))
  );
}

const lifecycleTerminalKinds = new Set<LifecycleTerminalDisposition>([
  "review_completed_routed",
  "superseded",
  "requeue",
  "dead_letter",
  "target_closed",
  "target_missing",
  "policy_noop",
  "guarded_open",
  "failure",
]);

function validDurableLifecycleBayProjection(value: ExactReviewLifecycleProjection) {
  if (
    !value ||
    typeof value !== "object" ||
    value.version !== 1 ||
    !validCanonicalTargetKey(value.canonicalTargetKey) ||
    !validFenceKey(value.fenceKey) ||
    !positiveInteger(value.revision) ||
    !finiteTimestamp(value.updatedAt) ||
    !validText(value.admission.deliveryId, 1, 300) ||
    (value.admission.sourceDeliveryId !== undefined &&
      !validText(value.admission.sourceDeliveryId, 1, 200)) ||
    !validText(value.admission.sourceAction, 1, 200) ||
    (value.admission.statusMarker !== null && !validText(value.admission.statusMarker, 1, 300)) ||
    (value.admission.statusCommentId !== null &&
      !positiveInteger(value.admission.statusCommentId)) ||
    (value.admission.triggeredAt !== undefined && !finiteTimestamp(value.admission.triggeredAt)) ||
    typeof value.admission.commandOriginated !== "boolean" ||
    !finiteTimestamp(value.admission.admittedAt) ||
    !Array.isArray(value.claims) ||
    !Array.isArray(value.reviewResults) ||
    !Array.isArray(value.canonicalReceipts) ||
    !Array.isArray(value.routerReceipts) ||
    !Array.isArray(value.terminalDispositions) ||
    !Array.isArray(value.terminalOperationIds) ||
    !value.acknowledgement ||
    typeof value.acknowledgement.required !== "boolean" ||
    !Array.isArray(value.acknowledgement.attempts)
  ) {
    return false;
  }
  if (
    !value.claims.every(
      (claim) =>
        validFenceKey(claim.fenceKey) &&
        positiveInteger(claim.claimGeneration) &&
        validRunId(claim.runId) &&
        (claim.runAttempt === null || positiveInteger(claim.runAttempt)) &&
        finiteTimestamp(claim.claimedAt),
    ) ||
    !value.reviewResults.every(
      (result) =>
        validFenceKey(result.fenceKey) &&
        positiveInteger(result.claimGeneration) &&
        validRunId(result.runId) &&
        (result.runAttempt === null || positiveInteger(result.runAttempt)) &&
        ["completed", "failed", "cancelled"].includes(result.outcome) &&
        finiteTimestamp(result.observedAt),
    ) ||
    !value.canonicalReceipts.every(
      (receipt) =>
        ["accepted", "deduped", "superseded"].includes(receipt.outcome) &&
        validText(receipt.receiptId, 1, 300) &&
        finiteTimestamp(receipt.observedAt),
    ) ||
    !value.routerReceipts.every(
      (receipt) =>
        ["durable", "not_required"].includes(receipt.outcome) &&
        validText(receipt.receiptId, 1, 300) &&
        finiteTimestamp(receipt.observedAt) &&
        (receipt.operationComplete === undefined || receipt.operationComplete === true),
    ) ||
    !value.terminalDispositions.every(
      (disposition) =>
        lifecycleTerminalKinds.has(disposition.kind) && finiteTimestamp(disposition.observedAt),
    ) ||
    !value.acknowledgement.attempts.every(
      (attempt) =>
        /^ack:[1-9]\d*$/.test(attempt.attemptId) &&
        (attempt.statusMarker === null || validText(attempt.statusMarker, 1, 300)) &&
        (attempt.statusCommentId === null || positiveInteger(attempt.statusCommentId)) &&
        finiteTimestamp(attempt.attemptedAt) &&
        (attempt.failedAt === undefined || finiteTimestamp(attempt.failedAt)) &&
        (attempt.expiredAt === undefined || finiteTimestamp(attempt.expiredAt)) &&
        (attempt.terminalSkip === undefined ||
          (COMMAND_ACKNOWLEDGEMENT_TERMINAL_SKIP_REASONS.includes(attempt.terminalSkip.reason) &&
            finiteTimestamp(attempt.terminalSkip.observedAt))),
    )
  ) {
    return false;
  }
  if (
    value.githubEffect === undefined ||
    (value.githubEffect !== null &&
      (!positiveInteger(value.githubEffect.commentId) ||
        !/^[0-9a-f]{64}$/.test(value.githubEffect.digest) ||
        !finiteTimestamp(value.githubEffect.observedAt)))
  ) {
    return false;
  }
  if (
    value.acknowledgement.observed &&
    (!positiveInteger(value.acknowledgement.observed.commandCommentId) ||
      !positiveInteger(value.acknowledgement.observed.completionCommentId) ||
      (value.acknowledgement.observed.statusMarker !== null &&
        !validText(value.acknowledgement.observed.statusMarker, 1, 300)) ||
      !finiteTimestamp(value.acknowledgement.observed.observedAt))
  ) {
    return false;
  }
  if (value.routerReceipt) {
    if (
      !["durable", "not_required"].includes(value.routerReceipt.outcome) ||
      !value.routerReceipts.some(
        (receipt) =>
          receipt.receiptId === value.routerReceipt?.receiptId &&
          receipt.outcome === value.routerReceipt.outcome,
      )
    ) {
      return false;
    }
  }
  if (value.terminalDisposition) {
    const latest = value.terminalDispositions.at(-1);
    if (
      !lifecycleTerminalKinds.has(value.terminalDisposition.kind) ||
      !finiteTimestamp(value.terminalDisposition.observedAt) ||
      !latest ||
      latest.kind !== value.terminalDisposition.kind ||
      latest.observedAt !== value.terminalDisposition.observedAt
    ) {
      return false;
    }
  } else if (value.terminalDispositions.length) {
    return false;
  }
  return true;
}

function finiteTimestamp(value: unknown) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 8_640_000_000_000_000
  );
}

function commandAcknowledgementTerminalSkip(projection: ExactReviewLifecycleProjection) {
  return (
    [...projection.acknowledgement.attempts].reverse().find((attempt) => attempt.terminalSkip)
      ?.terminalSkip ?? null
  );
}

/** Validate observed JSON and its physical row identity without mutating storage. */
export function validLifecycleProjectionJson(
  value: unknown,
  identity: ProjectionIdentity,
): ExactReviewLifecycleProjection | null {
  if (typeof value !== "string") return null;
  try {
    const projection = projectionFromRow(value);
    return validDurableLifecycleBayProjection(projection) &&
      projection.canonicalTargetKey === identity.canonicalTargetKey &&
      projection.fenceKey === identity.fenceKey &&
      projection.revision === identity.revision
      ? projection
      : null;
  } catch {
    return null;
  }
}

function projectionFromRow(value: string): ExactReviewLifecycleProjection {
  return normalizeProjection(JSON.parse(decodeStoredJson(value)));
}

function normalizeProjection(
  parsed: ExactReviewLifecycleProjection,
): ExactReviewLifecycleProjection {
  if (
    !parsed ||
    parsed.version !== 1 ||
    !validCanonicalTargetKey(parsed.canonicalTargetKey) ||
    !validFenceKey(parsed.fenceKey) ||
    !positiveInteger(parsed.revision) ||
    !validProducerLineage(parsed)
  ) {
    throw new Error("invalid lifecycle projection row");
  }
  // The projection is new, but tolerate rows written by an earlier v1 worker
  // during a rolling deployment so append-only facts are never lost.
  parsed.routerReceipts ??= parsed.routerReceipt ? [parsed.routerReceipt] : [];
  parsed.terminalDispositions ??= parsed.terminalDisposition ? [parsed.terminalDisposition] : [];
  parsed.terminalOperationIds ??= [];
  if (!validTerminalOperations(parsed.terminalOperationIds)) {
    throw new Error("invalid lifecycle projection row");
  }
  Reflect.deleteProperty(parsed, "inlineProof");
  Reflect.deleteProperty(parsed, "bayTelemetryPending");
  Reflect.deleteProperty(parsed, "bayTelemetryEventId");
  Reflect.deleteProperty(parsed.admission, "bayJourneyDeliveryId");
  return parsed;
}

function validTerminalOperations(operations: unknown, terminalKinds = lifecycleTerminalKinds) {
  if (!Array.isArray(operations)) return false;
  const operationIds = new Set<string>();
  return operations.every((operation) => {
    const candidate = operation as { operationId?: unknown; kind?: unknown } | null;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      typeof candidate.operationId !== "string" ||
      !validText(candidate.operationId, 1, 300) ||
      !terminalKinds.has(candidate.kind as LifecycleTerminalDisposition) ||
      operationIds.has(candidate.operationId)
    ) {
      return false;
    }
    operationIds.add(candidate.operationId);
    return true;
  });
}

function sameClaim(left: LifecycleClaimFact, right: LifecycleClaimFact) {
  return (
    left.fenceKey === right.fenceKey &&
    left.claimGeneration === right.claimGeneration &&
    left.runId === right.runId &&
    left.runAttempt === right.runAttempt
  );
}

function sameReviewResult(left: LifecycleReviewResultFact, right: LifecycleReviewResultFact) {
  return (
    left.fenceKey === right.fenceKey &&
    left.claimGeneration === right.claimGeneration &&
    left.runId === right.runId &&
    left.runAttempt === right.runAttempt &&
    left.outcome === right.outcome
  );
}

export function sameLifecycleProducerLineage(
  left: LifecycleProducerLineage | undefined,
  right: LifecycleProducerLineage | undefined,
) {
  return (
    left?.fenceKey === right?.fenceKey &&
    left?.revision === right?.revision &&
    left?.claimGeneration === right?.claimGeneration
  );
}

function validProducerLineage(
  identity: ProjectionIdentity & { producerLineage?: LifecycleProducerLineage },
) {
  const link = identity.producerLineage;
  return (
    link === undefined ||
    Boolean(
      link &&
      typeof link === "object" &&
      Object.keys(link).length === 3 &&
      link.fenceKey === identity.canonicalTargetKey &&
      link.fenceKey !== identity.fenceKey &&
      positiveInteger(link.revision) &&
      positiveInteger(link.claimGeneration),
    )
  );
}

function validCanonicalTargetKey(value: string) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/.test(value);
}

function validFenceKey(value: string) {
  return value.length > 0 && value.length <= 512 && !/[\r\n]/.test(value);
}

function validRunId(value: string) {
  return /^\d+$/.test(value);
}

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value >= 1;
}

function validateAcknowledgementAddress(
  statusMarker: string | null,
  statusCommentId: number | null,
) {
  if (statusMarker !== null && !validText(statusMarker, 1, 300)) {
    throw new Error("invalid lifecycle acknowledgement marker");
  }
  if (statusCommentId !== null && !positiveInteger(statusCommentId)) {
    throw new Error("invalid lifecycle acknowledgement comment id");
  }
  if (statusMarker === null && statusCommentId === null) {
    throw new Error("missing lifecycle acknowledgement address");
  }
}

function validText(value: string, min: number, max: number) {
  return value.length >= min && value.length <= max && !/[\r\n]/.test(value);
}
