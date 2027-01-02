import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PrClassificationError } from "./pr-classification-error.js";
import {
  recordWorkflowPhaseEvent,
  startWorkflowMutationAttempt,
  finishWorkflowMutationAttempt,
} from "./action-ledger-runtime.js";
import {
  ACTION_EVENT_TYPES,
  type ActionEventAttributes,
  type ActionEventStatus,
} from "./action-ledger.js";
import {
  createLabelMutationOperations,
  labelCapacityError,
  type LabelGh,
} from "./clawsweeper-label-mutations.js";
import {
  ghObservedMutationCommand,
  withMutationReceiptRunner,
} from "./clawsweeper-github-execution.js";
import { withGitHubRun } from "./clawsweeper-github-runtime.js";
import { IMPACT_LABEL_NAMES, PRIORITY_LABELS } from "./clawsweeper-policy.js";
import { readIntakeSnapshot, type IntakeSnapshot } from "./intake-triage-workflow.js";
import {
  classifyPullRequest,
  parsePrClassification,
  PR_CLASSIFICATION_INPUT_BYTES,
  prClassificationRequest,
  PR_CLASSIFICATION_MODEL,
  PR_CLASSIFICATION_POLICY,
  type PrClassificationApiOptions,
  type PrClassificationResult,
} from "./pr-classification.js";
import {
  readPrClassificationSource,
  type PrClassificationSource,
} from "./pr-classification-source.js";
import { ghJson } from "./repair/github-cli.js";
import { repoRoot } from "./repair/paths.js";

export interface PrClassificationWorkflowOptions {
  repository: string;
  number: number;
  apiKey: string;
  model?: string;
  root?: string;
  readSnapshot?: () => IntakeSnapshot;
  readSource?: (maxDiffBytes: number) => PrClassificationSource;
  gh?: LabelGh;
  infer?: (options: PrClassificationApiOptions) => Promise<PrClassificationResult>;
  waitBeforeRetry?: () => Promise<void>;
}

type WorkflowResult = Pick<PrClassificationResult, "diagnostic" | "reason" | "schemaReason"> & {
  outcome: string;
  labels: string[];
};

export async function runPrClassificationWorkflow(
  options: PrClassificationWorkflowOptions,
): Promise<WorkflowResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { retryable, ...result } = await runPrClassificationAttempt(options, attempt);
      if (attempt === 2 || !retryable) return result;
    } catch (error) {
      if (attempt === 2 || !(error instanceof PrClassificationError) || !error.retryable)
        throw error;
    }
    console.warn("PR classification retrying once with a fresh snapshot; attempt=2");
    await (options.waitBeforeRetry ?? (() => setTimeout(2_000)))();
  }
}

async function runPrClassificationAttempt(
  options: PrClassificationWorkflowOptions,
  attempt: number,
): Promise<WorkflowResult & { retryable?: boolean }> {
  const model = options.model?.trim() || PR_CLASSIFICATION_MODEL;
  if (model === "off") return { outcome: "disabled", labels: [] };
  if (!options.apiKey.trim()) return { outcome: "disabled", labels: [], diagnostic: "missing-key" };
  return withGitHubRun(async () => {
    const root = options.root ?? repoRoot();
    let digest: string | undefined;
    let mutationAttempted = false;
    let phase: PrClassificationError["phase"] = "setup";
    const context = {
      phase: ACTION_EVENT_TYPES.workflowAttempt,
      operation: "pr-classification",
      operationIdentity: {
        item: options.repository + "#" + options.number,
        attempt,
      },
      component: "pr-classification",
      subject: {
        repository: options.repository,
        kind: "pull_request" as const,
        number: options.number,
      },
      privacy: {
        classification: "internal" as const,
        redactionVersion: PR_CLASSIFICATION_POLICY,
        fieldsDropped: ["title", "body", "diff", "tool_output", "prompt", "response"],
      },
    };
    let sequence = 0;
    const record = (
      status: ActionEventStatus,
      slot: string,
      attributes: ActionEventAttributes = {},
    ) => {
      if (
        !recordWorkflowPhaseEvent(root, {
          ...context,
          subject: { ...context.subject, ...(digest ? { sourceRevision: digest } : {}) },
          status,
          retryable: false,
          mutation: false,
          identity: { slot, attempt, ...(digest ? { digest } : {}) },
          phaseSeq: ++sequence,
          attributes: { work_kind: "pr-classification", attempt, ...attributes },
        })
      )
        throw new PrClassificationError("receipt-unavailable");
    };
    try {
      record("started", "workflow-start");
      const read =
        options.readSnapshot ??
        (() => readIntakeSnapshot(options.repository, options.number, "pull_request"));
      const snapshot = read();
      if (
        snapshot.repository !== options.repository ||
        snapshot.number !== options.number ||
        snapshot.kind !== "pull_request"
      )
        throw new Error("PR classification target mismatch");
      if (snapshot.state !== "open" || snapshot.locked) {
        record("skipped", "not-open");
        return { outcome: "not_open", labels: [] };
      }
      // Fill a missing priority, never replace a human or completed review's classification.
      if (
        snapshot.labels.some((name) =>
          PRIORITY_LABELS.some((label) => label.name.toLowerCase() === name.toLowerCase()),
        )
      ) {
        record("skipped", "already-classified");
        return { outcome: "already_classified", labels: [] };
      }
      // Truncate the diff, not the job: the diff gets whatever the packet budget leaves.
      const maxDiffBytes = Math.min(
        160_000,
        PR_CLASSIFICATION_INPUT_BYTES -
          Buffer.byteLength(
            JSON.stringify({
              repository: snapshot.repository,
              number: snapshot.number,
              title: snapshot.title,
              body: snapshot.body,
              headSha: snapshot.headSha,
              baseSha: snapshot.headSha,
              diff: "",
            }),
          ),
      );
      phase = "source";
      const source =
        options.readSource?.(maxDiffBytes) ??
        readPrClassificationSource(
          options.repository,
          options.number,
          snapshot.headSha,
          undefined,
          maxDiffBytes,
        );
      const packet = {
        ...snapshot,
        headSha: source.headSha,
        baseSha: source.baseSha,
        diff: source.diff,
      };
      const request = prClassificationRequest(packet);
      digest = request.digest;
      // Only what the packet or the labeling decision used. Size, area, intake and
      // review labels and their updated_at bumps land within seconds of opening and
      // caused repeated snapshot-drift failures (https://github.com/openclaw/openclaw/pull/205042).
      const relevant = (value: IntakeSnapshot) => ({
        ...value,
        updatedAt: undefined,
        labels: value.labels
          .map((label) => label.toLowerCase())
          .filter(
            (label) =>
              IMPACT_LABEL_NAMES.has(label) ||
              PRIORITY_LABELS.some((priority) => priority.name.toLowerCase() === label),
          )
          .sort(),
      });
      const identity = relevant(snapshot);
      const assertCurrent = () => {
        source.assertCurrent();
        const current = relevant(read());
        if (JSON.stringify(current) !== JSON.stringify(identity)) {
          const changed = (
            [
              "repository",
              "number",
              "kind",
              "title",
              "body",
              "headSha",
              "state",
              "locked",
              "labels",
            ] as const
          ).filter((key) => JSON.stringify(current[key]) !== JSON.stringify(identity[key]));
          throw new PrClassificationError("snapshot-drift", true, changed);
        }
      };
      phase = "inference";
      let guardFailure: unknown;
      const result = await (options.infer ?? classifyPullRequest)({
        packet,
        readTool: source.readTool,
        cwd: root,
        apiKey: options.apiKey,
        model,
        recordAttempt: () => {
          try {
            assertCurrent();
            record("started", "inference-intent", { model });
          } catch (error) {
            guardFailure = error;
            throw error;
          }
        },
      });
      record(result.outcome === "classified" ? "classified" : "skipped", "inference-result", {
        completion_reason: result.outcome,
        ...(result.diagnostic ? { status_kind: result.diagnostic } : {}),
        ...(result.usage
          ? { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens }
          : {}),
      });
      if (result.outcome !== "classified")
        console.warn(
          "PR classification attempt=" +
            attempt +
            " outcome=" +
            result.outcome +
            " diagnostic=" +
            (result.diagnostic ?? "none") +
            (result.reason ? " reason=" + result.reason : "") +
            (result.schemaReason ? " schemaReason=" + result.schemaReason : ""),
        );
      if (guardFailure) throw guardFailure;
      const classification =
        result.outcome === "classified" ? parsePrClassification(result.classification) : null;
      if (!classification || classification.priority === "unclear")
        return {
          outcome: result.outcome === "classified" ? "unclear" : result.outcome,
          labels: [],
          ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.schemaReason ? { schemaReason: result.schemaReason } : {}),
          retryable: result.retryable === true,
        };
      phase = "publication";
      const priority = PRIORITY_LABELS.find((label) => label.name === classification.priority)!;
      // Existing impact labels also remain human/review-owned. Never remove labels.
      const impact = snapshot.labels.some((label) => IMPACT_LABEL_NAMES.has(label.toLowerCase()))
        ? []
        : classification.impact;
      const wanted = [priority.name, ...impact];
      const gh = options.gh ?? {
        readLabelCatalogPages: () =>
          ghJson<unknown>([
            "api",
            "repos/" + options.repository + "/labels?per_page=100",
            "--paginate",
            "--slurp",
          ]),
        ghObservedMutationCommand: (
          mutation: Parameters<LabelGh["ghObservedMutationCommand"]>[0],
        ) =>
          ghObservedMutationCommand({
            ...mutation,
            attempts: 1,
            args: [...mutation.args, "--repo", options.repository],
          }),
      };
      const mutations = createLabelMutationOperations(gh);
      const state = {
        index: 0,
        mutationAttemptCount: 0,
        startEventId: null,
        lastEventId: null,
        uncertainMutationObserved: false,
      };
      try {
        const published = withMutationReceiptRunner(
          ({ identity, idempotencyIdentity, operation, knownNoMutation }) => {
            assertCurrent();
            const attempt = startWorkflowMutationAttempt(root, state, identity, {
              ...context,
              subject: { ...context.subject, sourceRevision: request.digest },
              slot: "label-intent",
              phaseSeq: ++sequence,
              idempotencyIdentity,
            });
            if (!attempt.eventId) throw new PrClassificationError("receipt-unavailable");
            try {
              mutationAttempted = true;
              const output = operation();
              finishWorkflowMutationAttempt(root, attempt, "accepted", {
                ...context,
                subject: { ...context.subject, sourceRevision: request.digest },
                slot: "label-result",
                phaseSeq: ++sequence,
              });
              return output;
            } catch (error) {
              const itemAdd =
                idempotencyIdentity.startsWith(`issue_labels_sync:${options.number}:add=`) &&
                idempotencyIdentity.endsWith(":remove=");
              const capacity = itemAdd && labelCapacityError(error);
              finishWorkflowMutationAttempt(
                root,
                attempt,
                capacity || knownNoMutation?.(error) ? "rejected" : "unknown",
                {
                  ...context,
                  subject: { ...context.subject, sourceRevision: request.digest },
                  slot: "label-result",
                  phaseSeq: ++sequence,
                },
              );
              if (itemAdd)
                throw new PrClassificationError(
                  capacity ? "label-capacity" : "label-write-unknown",
                );
              throw error;
            }
          },
          () => {
            mutations.beginIssueLabelMutationBatch(options.number);
            mutations.ensurePriorityLabel(priority);
            mutations.addIssueLabel(options.number, priority.name);
            for (const label of impact) {
              mutations.ensureImpactLabel(label);
              mutations.addIssueLabel(options.number, label);
            }
            return mutations.flushIssueLabelMutationBatch(options.number);
          },
        );
        record("completed", "publication-result", {
          action_count: Number(published.itemMutationPublished),
        });
        return {
          outcome: published.itemMutationPublished ? "published" : "unchanged",
          labels: wanted,
        };
      } catch (error) {
        if (!(error instanceof PrClassificationError)) throw error;
        if (error.diagnostic === "label-capacity") {
          record("skipped", "publication-result", {
            status_kind: error.diagnostic,
            action_count: 0,
          });
          return { outcome: error.diagnostic, labels: [] };
        }
        if (error.diagnostic !== "label-write-unknown") throw error;
        let current: IntakeSnapshot;
        try {
          current = read();
        } catch {
          throw error;
        }
        if (
          current.repository !== snapshot.repository ||
          current.kind !== snapshot.kind ||
          current.number !== snapshot.number ||
          current.headSha !== snapshot.headSha ||
          !wanted.every((name) =>
            current.labels.some((label) => label.toLowerCase() === name.toLowerCase()),
          )
        )
          throw error;
        record("completed", "publication-result", {
          status_kind: error.diagnostic,
          completion_reason: "labels_verified",
        });
        return { outcome: "labels_verified", labels: wanted };
      } finally {
        mutations.discardIssueLabelMutationBatch(options.number);
      }
    } catch (error) {
      const diagnostic =
        error instanceof PrClassificationError ? error.diagnostic : "workflow-error";
      try {
        record("failed", "workflow-failure", { status_kind: diagnostic });
      } catch {
        throw new PrClassificationError("receipt-unavailable", false, [], phase);
      }
      const changedFields = error instanceof PrClassificationError ? error.changedFields : [];
      if (changedFields.length)
        console.warn(JSON.stringify({ attempt, diagnostic, phase, changedFields }));
      throw new PrClassificationError(
        diagnostic,
        error instanceof PrClassificationError && error.retryable && !mutationAttempted,
        changedFields,
        phase,
      );
    }
  });
}

export async function prClassificationWorkflowMain(): Promise<void> {
  const repository = process.env.TARGET_REPO ?? "";
  const number = Number(process.env.ITEM_NUMBER);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(number) || number <= 0)
    throw new Error("Invalid PR classification workflow configuration");
  const result = await runPrClassificationWorkflow({
    repository,
    number,
    apiKey: process.env.OPENAI_API_KEY ?? "",
    model: process.env.CLAWSWEEPER_CLASSIFICATION_MODEL ?? "",
  });
  const { outcome: classification, labels, diagnostic, reason, schemaReason } = result;
  let terminal = [
    "disabled",
    "not_open",
    "already_classified",
    "label-capacity",
    "unchanged",
    "unclear",
    "refused",
  ].includes(classification)
    ? "expected_skip"
    : classification;
  if (reason === "tool-arguments") terminal = "invalid";
  if (diagnostic === "missing-key") terminal = "setup_failure";
  if (diagnostic === "input-scan" && reason !== "findings") terminal = "classification_failure";
  console.log(
    JSON.stringify({ classification, labels, terminal, diagnostic, reason, schemaReason }),
  );
  if (["unavailable", "timeout"].includes(result.outcome)) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prClassificationWorkflowMain().catch((error: unknown) => {
    const failure =
      error instanceof PrClassificationError ? error : new PrClassificationError("workflow-error");
    const { diagnostic, changedFields, phase = "setup" } = failure;
    const terminal =
      diagnostic === "snapshot-drift" || diagnostic === "source-drift"
        ? "drift"
        : phase === "publication"
          ? "publication_failure"
          : phase === "setup"
            ? "setup_failure"
            : "classification_failure";
    console.log(
      JSON.stringify({
        classification: "failed",
        labels: [],
        terminal,
        diagnostic,
        phase,
        changedFields,
      }),
    );
    console.error(
      "PR classification failed; diagnostic=" + diagnostic + "; review admission is unchanged.",
    );
    process.exitCode = 1;
  });
}
