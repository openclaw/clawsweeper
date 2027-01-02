import {
  readLocalReviewSettings,
  reviewPolicySelection,
  localPolicyHash,
} from "./local-review-policy.js";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { openClawCodexSetupPaths } from "./openclaw-codex-source.js";
import { materializeLocalReviewTree } from "./clawsweeper-review-blobs.js";
import { boolArg, stringArg, type Args } from "./clawsweeper-args.js";
import { agentInputScanFailureExitCode } from "./agent-input-scan.js";
import { LOCAL_CODEX_PROFILE } from "./codex-item-profile.js";
import { UserFacingCommandError } from "./command.js";
import {
  prepareReviewCommand,
  type PrepareReviewDependencies,
} from "./clawsweeper-review-preparation.js";
import {
  runPreparedReviewItem,
  writePreparedReviewReport,
  type PreparedReviewDependencies,
} from "./clawsweeper-review-item.js";
import type { CreateReviewCommandWorkflowDependencies } from "./clawsweeper-review-command-dependencies.js";
import type { Decision, FileModeSnapshot } from "./clawsweeper-types.js";
import type { CommitPullResolver } from "./pr-review-provenance.js";
import { localRangeReviewPreflight, localRangeSourceIsCurrent } from "./review-preflight.js";
import {
  assertReviewOutputFilePeak,
  configureReviewOutputItems,
  createReviewOutputWriter,
  finalizeReviewCommandOutput,
  emitReviewOutput,
  pruneReviewOutputItem,
  writeReviewOutput,
} from "./review-output-policy.js";

export type LocalRangeCommandDependencies = PrepareReviewDependencies &
  PreparedReviewDependencies &
  Pick<
    CreateReviewCommandWorkflowDependencies,
    | "makeTreeReadOnly"
    | "restoreTreeModes"
    | "extractClawSweeperReviewCommentBody"
    | "localRangeHistoryApplies"
    | "itemContentDigest"
    | "reviewActionForDecision"
    | "reportFileName"
    | "markdownFor"
    | "renderReviewCommentFromReport"
    | "updateBulkFilerDetectedFrontMatter"
  > & { resolveProvenancePull: CommitPullResolver };

// Local preparation and output belong here; both CLI routes use the same full
// prepared-item executor as hosted review, without admission or publication adapters.
export async function runLocalRangeReview(
  args: Args,
  dependencies: LocalRangeCommandDependencies,
): Promise<void> {
  if (!boolArg(args.local_range))
    throw new UserFacingCommandError("Local review requires --local-range.");
  const preparation = prepareReviewCommand(args, dependencies);
  const {
    localRangeData,
    openclawDir,
    artifactDir,
    reviewWorkspace,
    stagedDestination,
    model,
    reviewModels,
    reviewTreeOptions,
    openclawModel,
    sandboxMode,
    timeoutMs,
    additionalPrompt,
    readonlyOpenclaw,
    forcedLoginMethod,
    git,
    reviewPolicy: basePolicy,
    shardIndex,
    shardCount,
    outputSelection,
    outputBudget,
    retainedReviewOutput,
    localReviewHistoryPath,
    localHistory,
    cleanupReviewOutput,
  } = preparation;
  if (!localRangeData) throw new UserFacingCommandError("Local review requires --local-range.");
  const { item, context } = localRangeData;
  const {
    results: localOutputResults,
    writeReport,
    assertBudget: assertCurrentOutputBudget,
  } = createReviewOutputWriter({ ...preparation, localOnly: true });
  let preflightDecision: Decision | undefined;
  let outputEmitted = false;
  let commandError: unknown;
  let finalizationError: unknown;
  let completed = false;
  const readonlyModeSnapshots: FileModeSnapshot[] = [];
  const retainedPath = (path: string) =>
    stagedDestination ? join(stagedDestination, relative(artifactDir, path)) : path;
  const checkSource = () => {
    const range = {
      targetDir: openclawDir,
      baseRef: stringArg(args.base, "") || "origin/main",
      base: localRangeData.baseSha,
      head: localRangeData.headSha,
    };
    const preflight = boolArg(args.preflight)
      ? localRangeReviewPreflight({ ...range, repo: item.repo, decision: preflightDecision })
      : undefined;
    return {
      preflight,
      sourceCurrent: preflight ? preflight.block !== null : localRangeSourceIsCurrent(range),
    };
  };
  let stagedCheck: ReturnType<typeof checkSource> | undefined;
  const emitLocalOutput = (status: "completed" | "failed") => {
    if (outputEmitted || (status === "failed" && localOutputResults.length === 0)) return;
    const { preflight, sourceCurrent } = stagedCheck ?? checkSource();
    emitReviewOutput(
      outputSelection,
      status,
      localOutputResults.map((result) => ({
        ...result,
        path: result.path && retainedPath(result.path),
      })),
      preflight,
      localHistory,
      sourceCurrent,
    );
    if (preflight?.block === null) process.exitCode = 1;
    outputEmitted = true;
  };
  try {
    const settings = (dependencies.readLocalReviewSettings ?? readLocalReviewSettings)(
      openclawDir,
      reviewWorkspace.path,
      model,
      { preserveCodexAuth: true },
    );
    const selection = reviewPolicySelection(settings.fallbacks);
    const reviewPolicy = localPolicyHash(basePolicy, settings);
    const reviewOpenclawDir = materializeLocalReviewTree(
      openclawDir,
      localRangeData.headSha,
      reviewWorkspace,
      {
        ...selection,
        ...reviewTreeOptions,
        baseSha: localRangeData.baseSha,
        setupPaths: openClawCodexSetupPaths(item.repo),
      },
    );
    const reviewTreesDir = dirname(reviewOpenclawDir);
    if (readonlyOpenclaw) dependencies.makeTreeReadOnly(reviewOpenclawDir, readonlyModeSnapshots);
    assertCurrentOutputBudget();
    const itemOutputBudget = configureReviewOutputItems(outputBudget, 1, reviewModels ? 2 : 1);
    assertReviewOutputFilePeak(outputSelection.retention, 1, reviewModels ? 2 : 1);
    const writeOutputMetadata = (path: string, content: string) =>
      writeReviewOutput(outputBudget, path, content);
    console.error(
      `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} selected=1 scanned_pages=0`,
    );
    writeOutputMetadata(
      join(artifactDir, "selection.json"),
      JSON.stringify(
        {
          shardIndex,
          shardCount,
          scannedPages: 0,
          candidates: [item],
          reviewPolicy,
        },
        null,
        2,
      ),
    );
    console.error(
      `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} start #${item.number} (1/1)`,
    );
    const contextStartedAt = Date.now();
    const history = localHistory!.load({
      item,
      context,
      extract: dependencies.extractClawSweeperReviewCommentBody,
      range: {
        baseSha: localRangeData.baseSha,
        applies: (sha) =>
          dependencies.localRangeHistoryApplies(openclawDir, sha, localRangeData.headSha),
      },
      debugBody: localReviewHistoryPath
        ? () =>
            existsSync(localReviewHistoryPath) ? readFileSync(localReviewHistoryPath, "utf8") : ""
        : undefined,
    });
    const codexWorkDir = join(artifactDir, "codex");
    const proofScratchDir = join(codexWorkDir, "proof-scratch", String(item.number));
    // Keep the native synthetic item's timestamp and identity before hashing.
    const contextUpdatedAt = (context.issue as { updatedAt?: string }).updatedAt;
    if (contextUpdatedAt) item.updatedAt = contextUpdatedAt;
    const contentDigest = dependencies.itemContentDigest(item, context, git);
    const result = await runPreparedReviewItem(
      {
        item,
        context,
        git,
        model,
        localModel: settings.model,
        localCodexEnv: settings.localCodexEnv,
        ...(reviewModels ? { reviewModels } : {}),
        ...(openclawModel ? { openclawModel } : {}),
        sandboxMode,
        localOnly: true,
        localRange: true,
        sourceCheckout: openclawDir,
        reviewOpenclawDir,
        reviewTreesDir,
        additionalPrompt: selection.prompt(additionalPrompt),
        proofScratchDir,
        preparedMediaProof: { manifestPath: null, summaryPath: null, artifacts: [] },
        resolveProvenancePull: dependencies.resolveProvenancePull,
        shardIndex,
        shardCount,
        timeoutMs,
        humanLocalReview: false,
        outputSelection,
        outputBudget,
        itemOutputBudget,
        codexWorkDir,
        forcedLoginMethod,
        itemCodexProfile: LOCAL_CODEX_PROFILE,
        existingPriorReview: null,
        contextElapsedMs: Date.now() - contextStartedAt,
      },
      dependencies,
    );
    const { decision, runtime, codexFailure, snapshotHash } = result;
    const { action, reportPath } = writePreparedReviewReport(
      {
        targetDir: openclawDir,
        item,
        context,
        decision,
        git,
        runtime,
        artifactDir,
        snapshotHash,
        contentDigest,
        reviewPolicy,
        structuralRecord: null,
        itemLocalReviewHistoryPath: localReviewHistoryPath,
        previousLocalReviewCommentBody: history.historyBody,
        stageHistory: history.stage,
        localRange: true,
        metadataBytes: itemOutputBudget.metadataBytes,
        writeOutputMetadata,
        transformReport: (markdown) =>
          dependencies.updateBulkFilerDetectedFrontMatter(markdown, {
            context: null,
            labelPending: false,
            labelApplied: false,
          }),
        writeOutputReport: (_item, path, markdown) => {
          writeReport(item, path, markdown);
          preflightDecision = decision;
        },
      },
      dependencies,
    );
    console.error(
      `[review] ${new Date().toISOString()} shard=${shardIndex}/${shardCount} done #${item.number} (1/1) decision=${decision.decision} confidence=${decision.confidence} action=${action.actionTaken}`,
    );
    assertCurrentOutputBudget();
    pruneReviewOutputItem({
      artifactDir,
      codexWorkDir,
      proofScratchDir,
      reportPath,
      itemNumber: item.number,
      retention: outputSelection.retention,
    });
    if (codexFailure) {
      console.error(
        `[review] ${new Date().toISOString()} codex-failure classification=${codexFailure.logKind}${outputSelection.retention === "none" ? "" : ` report=${dependencies.displayPath(retainedPath(reportPath))}`}`,
      );
      emitLocalOutput("failed");
      throw new Error(
        `Codex failed for 1 item; the workflow recovery lane can requeue evidence-backed retryable items.${outputSelection.retention === "none" ? "" : ` Report: ${dependencies.displayPath(retainedPath(reportPath))}`}`,
      );
    }
    completed = true;
    assertCurrentOutputBudget();
  } catch (error) {
    commandError = error;
    emitLocalOutput("failed");
    if (outputEmitted && outputSelection.resultFormat === "json") {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = agentInputScanFailureExitCode(error) ?? 1;
      return;
    }
    throw error;
  } finally {
    finalizationError = finalizeReviewCommandOutput({
      restoreTreeModes: () => dependencies.restoreTreeModes(readonlyModeSnapshots),
      outputSelection,
      retainedReviewOutput,
      results: localOutputResults,
      onFinalized: () => {
        if (!stagedDestination || !existsSync(artifactDir)) return;
        if (completed) stagedCheck = checkSource();
        if (!lstatSync(stagedDestination).isDirectory() || readdirSync(stagedDestination).length) {
          throw new UserFacingCommandError("Review output destination changed during review.");
        }
        for (const name of readdirSync(artifactDir)) {
          cpSync(join(artifactDir, name), join(stagedDestination, name), {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
        }
      },
      cleanupReviewOutput,
      commandError,
    });
  }
  if (finalizationError !== undefined) throw finalizationError;
  if (completed) {
    localHistory?.save();
    emitLocalOutput("completed");
  }
}
