import type { LocalCodexEnvironment } from "./local-review-policy.js";
import { localLfsEvidencePrompt } from "./clawsweeper-review-lfs.js";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { prepareOpenClawCodexSourceForReview } from "./openclaw-codex-source.js";
import { executeReviewCall, produceConcurrentReviewOutput } from "./review-execution.js";
import { completeActivityContextSymbol } from "./clawsweeper-types.js";
import { reduceIndependentReviews, type IndependentReview } from "./independent-reviews.js";
import { requiredDocsSources } from "./issue-docs-close-evidence.js";
import { applyHiddenPayloadSecurityReview } from "./repair/security-signals.js";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { UserFacingCommandError } from "./command.js";
import { reviewStatusForDecision } from "./clawsweeper-report-document.js";
import { AgentInputScanError } from "./agent-input-scan.js";
import { agentRunner, reviewNetworkCapability } from "./agent-runner.js";
import { mediaProofRuntimeHints } from "./clawsweeper-media-proof.js";
import { PUBLIC_CODEX_MODEL } from "./codex-env.js";
import {
  LOCAL_REVIEW_PROJECT_DOC_CONFIG,
  LOCAL_REVIEW_WEB_SEARCH_CONFIG,
} from "./commit-sweeper.js";
import { pullRequestHistoryCoverage } from "./pr-review-history.js";
import { pullRequestProvenanceEvidence, type CommitPullResolver } from "./pr-review-provenance.js";
import { produceReviewOutput, type configureReviewOutputItems } from "./review-output-policy.js";
import type { CreateReviewCommandWorkflowDependencies } from "./clawsweeper-review-command-dependencies.js";
import type { CodexFailureLogKind } from "./clawsweeper-review-core.js";
import { sumReviewTokenUsage, type ReviewTokenUsage } from "./review-usage.js";
import type {
  Decision,
  GitInfo,
  Item,
  ItemContext,
  PreparedMediaProof,
} from "./clawsweeper-types.js";

export type PreparedReviewDependencies = Pick<
  CreateReviewCommandWorkflowDependencies,
  | "buildReviewPrompt"
  | "reviewEnvironment"
  | "itemSnapshotHash"
  | "runCodex"
  | "codexReviewFailure"
  | "codexReviewFailureRetryable"
  | "attachFixedPullRequest"
  | "verifyRegressionProvenance"
  | "displayPath"
  | "displayDurationMs"
>;

function writeRangeHistory(path: string, body: string) {
  if (process.platform === "win32") return writeFileSync(path, body, "utf8");
  const temporary = join(dirname(path), `.history-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, body, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function runPreparedReviewItem(
  options: {
    item: Item;
    context: ItemContext;
    git: GitInfo;
    model: string;
    localModel?: string | null;
    localCodexEnv?: LocalCodexEnvironment | undefined;
    reviewModels?: [string, string];
    openclawModel?: string;
    disableDecisionRepair?: boolean;
    sandboxMode: string;
    localOnly: boolean;
    localRange: boolean;
    sourceCheckout: string;
    reviewOpenclawDir: string;
    reviewTreesDir: string;
    additionalPrompt: string;
    proofScratchDir: string;
    preparedMediaProof: PreparedMediaProof;
    resolveProvenancePull: CommitPullResolver;
    shardIndex: number;
    shardCount: number;
    timeoutMs: number;
    humanLocalReview: boolean;
    outputSelection: { retention: "none" | "summary" | "debug" };
    outputBudget: Parameters<typeof produceReviewOutput>[0];
    itemOutputBudget: ReturnType<typeof configureReviewOutputItems>;
    codexWorkDir: string;
    forcedLoginMethod: string;
    itemCodexProfile: { reasoningEffort: string; serviceTier: string };
    existingPriorReview: { markdown: string } | null;
    contextElapsedMs: number;
    onPrompt?: (prompt: string) => void;
    onUsage?: (usage: ReviewTokenUsage | null) => void;
  },
  dependencies: PreparedReviewDependencies,
  execution: { worker?: boolean; outputReserved?: boolean; deadline?: number } = {},
): Promise<{
  decision: Decision;
  runtime: import("./clawsweeper-types.js").ReviewRuntime & { codexElapsedMs: number };
  codexFailure: { error: unknown; logKind: CodexFailureLogKind } | null;
  codexFailureRetryable: boolean;
  snapshotHash: string;
}> {
  if (options.reviewModels) {
    const { reviewModels, ...ordinary } = options;
    const startedAt = Date.now();
    const deadline = options.timeoutMs === 0 ? undefined : startedAt + options.timeoutMs;
    prepareOpenClawCodexSourceForReview({
      targetRepo: options.item.repo,
      reviewDir: options.reviewOpenclawDir,
      reviewTreeRoot: options.reviewTreesDir,
    });
    const usages: Array<ReviewTokenUsage | null> = [null, null];
    const results = await produceConcurrentReviewOutput(
      options.outputBudget,
      {
        paths: reviewModels.flatMap((_, index) =>
          ["prompt.md", "schema.json", "json", "1.codex.stdout.log", "1.codex.stderr.log"].map(
            (suffix) =>
              join(
                options.codexWorkDir,
                `reviewer-${index + 1}`,
                `${options.item.number}.${suffix}`,
              ),
          ),
        ),
        maxBytes:
          2 *
          (options.itemOutputBudget.schemaFileBytes +
            options.itemOutputBudget.promptFileBytes +
            options.itemOutputBudget.resultFileBytes +
            options.itemOutputBudget.streamFileBytes * 2),
        maxFiles: 10,
      },
      async () => {
        const settled = await Promise.allSettled(
          reviewModels.map((model, index) =>
            runPreparedReviewItem(
              {
                ...ordinary,
                model,
                onUsage: (usage) => {
                  usages[index] = usage;
                },
                ...(options.localOnly ? { localModel: model } : {}),
                ...(agentRunner() === "openclaw"
                  ? {
                      openclawModel: model,
                      itemCodexProfile: { ...options.itemCodexProfile, reasoningEffort: "high" },
                    }
                  : {}),
                disableDecisionRepair: true,
                context: {
                  ...structuredClone(options.context),
                  ...(options.context[completeActivityContextSymbol]
                    ? {
                        [completeActivityContextSymbol]: structuredClone(
                          options.context[completeActivityContextSymbol],
                        ),
                      }
                    : {}),
                },
                codexWorkDir: join(options.codexWorkDir, `reviewer-${index + 1}`),
                proofScratchDir: join(options.proofScratchDir, `reviewer-${index + 1}`),
              },
              dependencies,
              {
                worker: true,
                outputReserved: true,
                ...(deadline === undefined ? {} : { deadline }),
              },
            ),
          ),
        );
        options.onUsage?.(sumReviewTokenUsage(usages));
        const rejected = settled.find((result) => result.status === "rejected");
        if (rejected?.status === "rejected") throw rejected.reason;
        return settled.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
      },
    );
    const reviews: IndependentReview[] = results.map((result, index) => ({
      reviewer: index === 0 ? 1 : 2,
      requestedModel: reviewModels[index]!,
      executionModel: "unverified",
      snapshotHash: result.snapshotHash,
      status:
        result.codexFailure || reviewStatusForDecision(result.decision) !== "complete"
          ? "failed"
          : "complete",
      decision: result.decision,
    }));
    const first = results[0]!;
    const failed = results.find((result) => result.codexFailure);
    const neutral = dependencies.codexReviewFailure(
      new Error("Independent review projection"),
    ).decision;
    return {
      ...first,
      decision: reduceIndependentReviews(reviews, first.snapshotHash, neutral),
      runtime: { ...first.runtime, codexElapsedMs: Date.now() - startedAt },
      codexFailure: failed?.codexFailure ?? null,
      codexFailureRetryable: results.some((result) => result.codexFailureRetryable),
    };
  }
  const {
    item,
    context,
    git,
    model,
    sandboxMode,
    localOnly,
    localRange,
    reviewOpenclawDir,
    reviewTreesDir,
    additionalPrompt,
    proofScratchDir,
    preparedMediaProof,
    resolveProvenancePull,
    shardIndex,
    shardCount,
    timeoutMs,
    humanLocalReview,
    outputSelection,
    outputBudget,
    itemOutputBudget,
    codexWorkDir,
    forcedLoginMethod,
    itemCodexProfile,
    existingPriorReview,
    contextElapsedMs,
    onPrompt,
  } = options;
  const {
    buildReviewPrompt,
    reviewEnvironment,
    itemSnapshotHash,
    runCodex,
    codexReviewFailure,
    codexReviewFailureRetryable,
    attachFixedPullRequest,
    verifyRegressionProvenance,
    displayPath,
    displayDurationMs,
  } = dependencies;
  const reviewEnv = reviewEnvironment(sandboxMode, localOnly);
  Object.assign(reviewEnv, options.localCodexEnv);
  // The review sandbox cannot fetch old blobs: make the changed files'
  // history local first, so host blame and the reviewer both read it.
  const historyCoverage =
    item.kind === "pull_request"
      ? pullRequestHistoryCoverage({
          targetDir: localOnly ? options.sourceCheckout : reviewOpenclawDir,
          context,
          mainSha: git.mainSha,
        })
      : undefined;
  if (historyCoverage) {
    console.error(
      `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} history-prefetch=${historyCoverage.status} #${item.number} paths=${historyCoverage.changedPaths} renames=${historyCoverage.renames.length} blobs=${historyCoverage.blobs} fetched=${historyCoverage.fetched} truncated=${historyCoverage.truncated.length} ms=${historyCoverage.elapsedMs}`,
    );
  }
  // Host-side blame and GitHub reads, recorded as evidence before review.
  const provenanceEvidence =
    item.kind === "pull_request"
      ? pullRequestProvenanceEvidence({
          targetDir: reviewOpenclawDir,
          repo: item.repo,
          context,
          resolvePull: resolveProvenancePull,
        })
      : undefined;
  const prompt = buildReviewPrompt(
    item,
    context,
    git,
    localOnly && options.sourceCheckout !== reviewOpenclawDir
      ? localLfsEvidencePrompt(additionalPrompt, reviewOpenclawDir)
      : additionalPrompt,
    {
      localRange,
      ...mediaProofRuntimeHints(proofScratchDir, preparedMediaProof),
      targetDir: reviewOpenclawDir,
      ...reviewNetworkCapability(sandboxMode, reviewEnv),
      ...(provenanceEvidence ? { provenanceEvidence } : {}),
      ...(historyCoverage ? { historyCoverage } : {}),
    },
  );
  onPrompt?.(prompt.text);
  const snapshotHash = itemSnapshotHash(item, context);
  let decision: Decision;
  let codexElapsedMs = 0;
  let codexFailure: { error: unknown; logKind: CodexFailureLogKind } | null = null;
  let codexFailureRetryable = false;
  const codexStartedAt = Date.now();
  try {
    if (humanLocalReview) {
      console.error("");
      console.error("Running Codex review");
      console.error(`  timeout: ${timeoutMs === 0 ? "none" : displayDurationMs(timeoutMs)}`);
      if (outputSelection.retention === "none") {
        console.error("  retained output: none");
      } else {
        console.error(
          `  stdout: ${displayPath(join(codexWorkDir, `${item.number}.1.codex.stdout.log`))}`,
        );
        console.error(
          `  stderr: ${displayPath(join(codexWorkDir, `${item.number}.1.codex.stderr.log`))}`,
        );
      }
    }
    decision = await (
      execution.outputReserved
        ? async (_budget: unknown, _allowance: unknown, produce: () => Promise<Decision>) =>
            produce()
        : produceConcurrentReviewOutput
    )(
      outputBudget,
      {
        paths: ["prompt.md", "schema.json", "json", "1.codex.stdout.log", "1.codex.stderr.log"].map(
          (suffix) => join(codexWorkDir, `${item.number}.${suffix}`),
        ),
        maxBytes:
          itemOutputBudget.schemaFileBytes +
          itemOutputBudget.promptFileBytes +
          itemOutputBudget.resultFileBytes +
          itemOutputBudget.streamFileBytes * 2,
        maxFiles: 5,
      },
      () =>
        executeReviewCall(
          {
            localCodexEnv: options.localCodexEnv,
            item,
            context,
            git,
            model,
            ...(options.localModel ? { localModel: options.localModel } : {}),
            ...(options.disableDecisionRepair ? { disableDecisionRepair: true } : {}),
            ...(options.openclawModel ? { openclawModel: options.openclawModel } : {}),
            openclawDir: reviewOpenclawDir,
            sourceCheckout: options.sourceCheckout,
            reviewTreeRoot: reviewTreesDir,
            reasoningEffort: itemCodexProfile.reasoningEffort,
            sandboxMode,
            serviceTier: itemCodexProfile.serviceTier,
            forcedLoginMethod,
            preserveCodexAuth: localOnly,
            localReview: localOnly,
            timeoutMs:
              localOnly && timeoutMs === 0
                ? null
                : execution.deadline === undefined
                  ? timeoutMs
                  : Math.max(1, execution.deadline - Date.now()),
            workDir: codexWorkDir,
            additionalPrompt,
            proofScratchDir,
            prompt,
            reviewEnv,
            promptFileBytes: itemOutputBudget.promptFileBytes,
            resultFileBytes: itemOutputBudget.resultFileBytes,
            streamFileBytes: itemOutputBudget.streamFileBytes,
            quietLogs: humanLocalReview,
            ...(options.onUsage ? { onUsage: options.onUsage } : {}),
            extraCodexConfig: [
              ...(localRange ? [LOCAL_REVIEW_WEB_SEARCH_CONFIG] : []),
              ...(localOnly ? [LOCAL_REVIEW_PROJECT_DOC_CONFIG] : []),
            ],
          },
          runCodex,
          execution.worker ?? false,
          execution.deadline,
        ),
    );
  } catch (error) {
    if (error instanceof AgentInputScanError) throw error;
    codexFailureRetryable = codexReviewFailureRetryable(error);
    const failure = codexReviewFailure(error);
    decision = failure.decision;
    codexFailure = { error, logKind: failure.logKind };
  } finally {
    codexElapsedMs = Date.now() - codexStartedAt;
  }
  decision = attachFixedPullRequest(decision, item, context, existingPriorReview?.markdown);
  decision = verifyRegressionProvenance(decision, item, context, reviewOpenclawDir, git);
  decision = applyHiddenPayloadSecurityReview(decision, context.securityReview);
  const runtime = {
    model: PUBLIC_CODEX_MODEL,
    reasoningEffort: itemCodexProfile.reasoningEffort,
    sandboxMode,
    serviceTier: itemCodexProfile.serviceTier,
    ...prompt.telemetry,
    contextElapsedMs,
    codexElapsedMs,
  };

  return { decision, runtime, codexFailure, codexFailureRetryable, snapshotHash };
}

export function writePreparedReviewReport(
  options: {
    item: Item;
    context: ItemContext;
    decision: Decision;
    git: GitInfo;
    runtime: Awaited<ReturnType<typeof runPreparedReviewItem>>["runtime"];
    artifactDir: string;
    targetDir: string;
    snapshotHash: string;
    contentDigest: string;
    reviewPolicy: string;
    structuralRecord: Exclude<
      Parameters<CreateReviewCommandWorkflowDependencies["markdownFor"]>[0]["structuralRecord"],
      undefined
    >;
    acquiredReviewLease?: { owner: string; commentId: number } | null;
    itemLocalReviewHistoryPath: string | null;
    previousLocalReviewCommentBody: string;
    recoveredReview?: string | undefined;
    stageHistory?: ((comment: string, report: string) => void) | undefined;
    localRange: boolean;
    metadataBytes: number;
    writeOutputReport: (item: Item, path: string, markdown: string) => void;
    writeOutputMetadata: (path: string, markdown: string) => void;
    transformReport?: (markdown: string) => string;
    onReport?: () => void;
  },
  dependencies: Pick<
    CreateReviewCommandWorkflowDependencies,
    "reviewActionForDecision" | "reportFileName" | "markdownFor" | "renderReviewCommentFromReport"
  >,
) {
  const {
    item,
    context,
    decision,
    git,
    runtime,
    artifactDir,
    snapshotHash,
    contentDigest,
    reviewPolicy,
    structuralRecord,
    acquiredReviewLease,
    itemLocalReviewHistoryPath,
    previousLocalReviewCommentBody,
    localRange,
    metadataBytes,
    writeOutputReport,
    writeOutputMetadata,
    transformReport,
    onReport,
  } = options;
  const { reviewActionForDecision, reportFileName, markdownFor, renderReviewCommentFromReport } =
    dependencies;
  const sources = requiredDocsSources(context, decision, item.repo, git.mainSha, options.targetDir);
  const docs = sources ? { requiredDocsSources: sources } : {};
  const action = reviewActionForDecision({ item, decision, git, runtime, ...docs });
  const reportPath = join(artifactDir, reportFileName(item.repo, item.number));
  const markdown = markdownFor({
    ...docs,
    item,
    context,
    decision,
    git,
    action,
    reviewMode: "propose",
    localRange,
    snapshotHash,
    contentDigest,
    reviewPolicy,
    runtime,
    structuralRecord,
    ...(acquiredReviewLease
      ? {
          reviewLeaseOwner: acquiredReviewLease.owner,
          reviewLeaseCommentId: acquiredReviewLease.commentId,
        }
      : {}),
  });
  const reportMarkdown = transformReport ? transformReport(markdown) : markdown;
  const completed = reviewStatusForDecision(decision) === "complete";
  if (
    !completed &&
    itemLocalReviewHistoryPath &&
    options.recoveredReview &&
    (!existsSync(itemLocalReviewHistoryPath) ||
      !readFileSync(itemLocalReviewHistoryPath, "utf8").trim())
  ) {
    writeOutputMetadata(itemLocalReviewHistoryPath, options.recoveredReview);
  }
  writeOutputReport(item, reportPath, reportMarkdown);
  onReport?.();
  if (completed && (itemLocalReviewHistoryPath || options.stageHistory)) {
    const nextLocalReviewCommentBody = renderReviewCommentFromReport(reportMarkdown, "none", {
      destination: "local-history",
      compactHistory: Boolean(options.stageHistory),
      pullChecks: context.pullChecks,
      previousReviewCommentBody: previousLocalReviewCommentBody,
    });
    options.stageHistory?.(nextLocalReviewCommentBody, reportMarkdown);
    if (itemLocalReviewHistoryPath && nextLocalReviewCommentBody) {
      if (localRange) {
        // Cross-run history belongs to the checkout, not this output run.
        if (Buffer.byteLength(nextLocalReviewCommentBody) > metadataBytes) {
          throw new UserFacingCommandError("Local review history exceeded its byte limit.");
        }
        writeRangeHistory(itemLocalReviewHistoryPath, nextLocalReviewCommentBody);
      } else {
        writeOutputMetadata(itemLocalReviewHistoryPath, nextLocalReviewCommentBody);
      }
    }
  }
  return { action, reportPath, reportMarkdown };
}
