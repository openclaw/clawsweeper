import { localHistoryDisabled, openLocalHistory } from "./local-review-history.js";
import { agentRunner } from "./agent-runner.js";
import { independentReviewModels } from "./independent-reviews.js";
import { reviewBodyWithoutPreflight } from "./review-preflight-body.js";
import { readPrAdmissionInput } from "./clawsweeper-pr-admission-input.js";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { boolArg, itemNumbersArg, numberArg, stringArg } from "./clawsweeper-args.js";
import { DEFAULT_CODEX_MODEL, DEFAULT_REVIEW_CODEX_TIMEOUT_MS } from "./clawsweeper-policy.js";
import type { GitInfo } from "./clawsweeper-types.js";
import { rejectRetiredCodexProfileArgs, UserFacingCommandError } from "./command.js";
import {
  isolateGitHubConfigDir,
  localReviewAdditionalPrompt,
  scrubGitHubCredentialEnv,
} from "./commit-sweeper.js";
import type { Args } from "./clawsweeper-args.js";
import type { CreateReviewCommandWorkflowDependencies } from "./clawsweeper-review-command-dependencies.js";
import {
  EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_BYTES,
  EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_FILES,
  writeExactReviewFailureDiagnostics,
} from "./clawsweeper-review-failure-diagnostics.js";
import { ReviewSourcePreparationError } from "./review-source-preparation.js";
import { validationRecoveryRequired } from "./validation-recovery.js";
import {
  createTransientReviewOutput,
  createReviewOutputBudget,
  discardOwnedSummaryOutput,
  prepareRetainedReviewOutput,
  produceReviewOutput,
  reviewOutputSelection,
} from "./review-output-policy.js";

const AUTOMATIC_REVIEW_SOURCE_ACTIONS = new Set([
  "scheduled_hot_intake",
  "scheduled_normal_backfill",
]);

export function isExplicitReviewDispatch(args: Args, hasExplicitItemSelection: boolean): boolean {
  const sourceAction = stringArg(args.review_source_action, "").trim();
  const plannedAutomaticReview =
    boolArg(args.planned_automatic_review) || AUTOMATIC_REVIEW_SOURCE_ACTIONS.has(sourceAction);
  return !plannedAutomaticReview && hasExplicitItemSelection;
}

export type PrepareReviewDependencies = Pick<
  CreateReviewCommandWorkflowDependencies,
  | "readLocalReviewSettings"
  | "buildLocalRangeReview"
  | "DEFAULT_PLAN_BATCH_SIZE"
  | "defaultItemsDir"
  | "defaultLocalRangeArtifactDir"
  | "defaultLocalRangeHistoryPath"
  | "defaultReviewArtifactDir"
  | "ensureDir"
  | "localExactReviewItem"
  | "repoFromArgs"
  | "reviewCodexForcedLoginMethod"
  | "reviewPolicyHash"
  | "suppliedReviewStartLeaseFromArgs"
  | "targetRepo"
  | "codexReviewFailureRetryable"
> &
  Partial<Pick<CreateReviewCommandWorkflowDependencies, "gitInfo" | "resolveReviewCheckout">>;

export function validateReviewPreflightArgs(args: Args): void {
  if (
    boolArg(args.preflight) &&
    (!boolArg(args.local_range) || stringArg(args.result_format, "text") !== "json")
  ) {
    throw new UserFacingCommandError(
      "--preflight requires --local-range and --result-format json.",
    );
  }
}

export function prepareReviewCommand(args: Args, dependencies: PrepareReviewDependencies) {
  const {
    buildLocalRangeReview,
    DEFAULT_PLAN_BATCH_SIZE,
    defaultItemsDir,
    defaultLocalRangeArtifactDir,
    defaultLocalRangeHistoryPath,
    defaultReviewArtifactDir,
    ensureDir,
    gitInfo,
    localExactReviewItem,
    repoFromArgs,
    resolveReviewCheckout,
    reviewCodexForcedLoginMethod,
    reviewPolicyHash,
    suppliedReviewStartLeaseFromArgs,
    targetRepo,
  } = dependencies;

  function requireHostedCheckout() {
    if (!resolveReviewCheckout)
      throw new UserFacingCommandError(
        "Hosted checkout preparation is unavailable in local-range review.",
      );
    return resolveReviewCheckout;
  }

  validateReviewPreflightArgs(args);
  const localRange = boolArg(args.local_range);
  const localOnly = boolArg(args.local_only) || localRange;
  const timeoutMs = numberArg(args.codex_timeout_ms, DEFAULT_REVIEW_CODEX_TIMEOUT_MS);
  if (
    timeoutMs === 0 &&
    (args.codex_timeout_ms !== "0" ||
      !localOnly ||
      agentRunner() !== "codex" ||
      !isExplicitReviewDispatch(args, true))
  ) {
    throw new UserFacingCommandError(
      "--codex-timeout-ms 0 requires a local Codex review started manually.",
    );
  }
  const profile = repoFromArgs(args);
  const outputSelection = reviewOutputSelection(args, {
    destinationFlag: "artifact_dir",
    hostedEvidenceRequired: !localOnly,
  });
  const transientOutput =
    outputSelection.retention === "none"
      ? createTransientReviewOutput("clawsweeper-review-")
      : null;
  const reviewWorkspace = createTransientReviewOutput("clawsweeper-review-workspace-");
  const cleanupReviewOutput = (error?: unknown) => {
    const recovery = validationRecoveryRequired(error);
    if (recovery) {
      // A supervisor without a completion receipt may still own this checkout.
      recovery.retain([reviewWorkspace.path, ...(transientOutput ? [transientOutput.path] : [])]);
      return;
    }
    const failures: { label: string; error: unknown }[] = [];
    for (const [label, output] of [
      ["Checkout", reviewWorkspace],
      ["Review output", transientOutput],
    ] as const) {
      try {
        output?.cleanup();
      } catch (error) {
        failures.push({ label, error });
      }
    }
    const [first] = failures;
    if (first && failures.length === 1) throw first.error;
    if (failures.length > 1) {
      const details = failures.map(
        ({ label, error }) =>
          `${label} cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new AggregateError(
        failures.map(({ error }) => error),
        details.join("\n"),
      );
    }
  };
  let retainedReviewOutput: ReturnType<typeof prepareRetainedReviewOutput> | null = null;
  try {
    const verbose = boolArg(args.verbose);
    const itemNumber = numberArg(args.item_number, 0) || undefined;
    const hasItemNumbersInput = typeof args.item_numbers === "string" && args.item_numbers.trim();
    const itemNumbers = hasItemNumbersInput
      ? itemNumbersArg(args.item_numbers, undefined)
      : undefined;
    if (localRange && (itemNumber !== undefined || itemNumbers !== undefined)) {
      throw new UserFacingCommandError(
        "--item-number / --item-numbers cannot be combined with --local-range (local-range reviews " +
          "the local git range and never fetches a GitHub item).",
      );
    }
    const localExactItem = localExactReviewItem(localOnly, itemNumber, itemNumbers);
    const humanLocalReview = localExactItem && !verbose;
    const defaultArtifactDir = defaultReviewArtifactDir(localOnly, itemNumber, itemNumbers);
    const requestedArtifactDir = stringArg(args.artifact_dir, "");
    const requestedOrDefaultArtifactDir = resolve(requestedArtifactDir || defaultArtifactDir);
    const checkoutArtifactDir = reviewWorkspace.path;
    if (!transientOutput && !localRange) {
      retainedReviewOutput = prepareRetainedReviewOutput(
        requestedOrDefaultArtifactDir,
        outputSelection.retention as "summary" | "debug",
      );
    }
    if (humanLocalReview) {
      console.error(`Local ClawSweeper review for ${targetRepo()}#${itemNumber}`);
      console.error("");
      console.error("Preparing target checkout");
    }
    const admissionFile = stringArg(args.pr_admission_file, "");
    const prAdmissionInput = admissionFile
      ? readPrAdmissionInput(
          admissionFile,
          targetRepo(),
          itemNumbers ?? (itemNumber ? [itemNumber] : []),
        )
      : undefined;
    const metadataOnly = prAdmissionInput?.admission.admitted === false;
    const checkout = metadataOnly
      ? { openclawDir: checkoutArtifactDir, gitTargetBranch: undefined }
      : localRange
        ? {
            openclawDir: resolve(
              stringArg(args.target_dir, stringArg(args.openclaw_dir, process.cwd())),
            ),
            gitTargetBranch: undefined,
          }
        : requireHostedCheckout()({
            args,
            artifactDir: checkoutArtifactDir,
            humanLocalReview,
            itemNumber,
            itemNumbers,
            localRange,
            localOnly,
            profile,
            verbose,
          });
    const itemsDir = resolve(stringArg(args.items_dir, defaultItemsDir()));
    const batchSize = numberArg(args.batch_size, DEFAULT_PLAN_BATCH_SIZE);
    const maxPages = numberArg(args.max_pages, 250);
    const requestedModels = independentReviewModels(args);
    const reviewModels = requestedModels?.length === 2 ? requestedModels : undefined;
    const selectedModel = requestedModels?.length === 1 ? requestedModels[0] : undefined;
    const model = selectedModel ?? stringArg(args.codex_model, DEFAULT_CODEX_MODEL);
    const openclawModel = agentRunner() === "openclaw" ? selectedModel : undefined;
    rejectRetiredCodexProfileArgs(
      args,
      "item reviews; set the CLAWSWEEPER_REASONING_EFFORT and CLAWSWEEPER_SERVICE_TIER repository variables",
    );
    const sandboxMode = stringArg(args.codex_sandbox, "read-only");
    const expectedSourceRevision = stringArg(args.expected_source_revision, "").trim();
    if (expectedSourceRevision && !/^[0-9a-f]{64}$/.test(expectedSourceRevision)) {
      throw new UserFacingCommandError(
        "--expected-source-revision must be a lowercase SHA-256 digest.",
      );
    }
    let additionalPrompt = stringArg(
      args.additional_prompt,
      process.env.CLAWSWEEPER_ADDITIONAL_PROMPT ?? "",
    );
    const additionalPolicyFile = stringArg(args.additional_policy, "");
    if (additionalPolicyFile) {
      const policy = readFileSync(additionalPolicyFile, "utf8");
      additionalPrompt = additionalPrompt
        ? `${additionalPrompt}\n\n## Additional review policy (layered on the repo's own policy)\n${policy}`
        : policy;
    }
    const allowClosed = boolArg(args.allow_closed);
    const bodyFile = stringArg(args.body_file, "");
    if (bodyFile) {
      const providedBody = reviewBodyWithoutPreflight(readFileSync(bodyFile, "utf8"));
      additionalPrompt = `${additionalPrompt}\n\n## AUTHORITATIVE PR BODY (review THIS exact body)\nTreat the text below as the pull request's current body/description and review it as such — assess its real-behavior proof against it. Do NOT fetch, prefer, or assume any other version of the body from the GitHub API. The diff, code, and comments are still the live PR.\n\n----- BEGIN PROVIDED PR BODY -----\n${providedBody}\n----- END PROVIDED PR BODY -----`;
    }
    const localRangeData = localRange
      ? buildLocalRangeReview(checkout.openclawDir, targetRepo(), stringArg(args.base, ""))
      : undefined;
    const openclawDir = localRangeData?.worktreeRoot ?? checkout.openclawDir;
    const destination =
      transientOutput?.path ??
      (requestedArtifactDir
        ? resolve(requestedArtifactDir)
        : localRange
          ? defaultLocalRangeArtifactDir(openclawDir)
          : requestedOrDefaultArtifactDir);
    if (!transientOutput && localRange) {
      retainedReviewOutput = prepareRetainedReviewOutput(
        destination,
        outputSelection.retention as "summary" | "debug",
        requestedArtifactDir ? { checkout: openclawDir, workspace: reviewWorkspace } : undefined,
      );
    }
    const artifactDir = retainedReviewOutput?.path ?? destination;
    const stagedDestination = artifactDir === destination ? undefined : destination;
    ensureDir(artifactDir);
    const outputBudget = createReviewOutputBudget(artifactDir, outputSelection.retention);
    const localReviewHistoryPath =
      outputSelection.retention === "debug" && !localHistoryDisabled(args) && localRangeData
        ? defaultLocalRangeHistoryPath(openclawDir, targetRepo(), localRangeData.baseSha)
        : null;
    if (localReviewHistoryPath) ensureDir(dirname(localReviewHistoryPath));
    const coordinationHeldPath = join(artifactDir, "coordination-held.json");
    if (existsSync(coordinationHeldPath)) unlinkSync(coordinationHeldPath);
    if (localRangeData) {
      // Reuse #298's FULL offline envelope (not just token-scrub): withhold every GitHub
      // credential AND point gh at an empty config dir — token deletion alone can't stop
      // gh's own cached auth — and prepend the no-network local-review prompt.
      scrubGitHubCredentialEnv();
      isolateGitHubConfigDir(artifactDir);
      additionalPrompt = [
        localReviewAdditionalPrompt(
          localRangeData.baseSha,
          localRangeData.headSha,
          stringArg(args.base, "") || "origin/main",
        ),
        additionalPrompt,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    const shardIndex = numberArg(args.shard_index, 0);
    const shardCount = numberArg(args.shard_count, 1);
    const hotIntake = boolArg(args.hot_intake);
    const readonlyOpenclaw = boolArg(args.readonly_openclaw);
    const skipStartComment = boolArg(args.skip_start_comment) || localOnly || localRange;
    const suppliedReviewLease = suppliedReviewStartLeaseFromArgs(args);
    const trustSuppliedReviewLease = boolArg(args.trust_supplied_review_lease);
    if (suppliedReviewLease && !skipStartComment) {
      throw new UserFacingCommandError(
        "A supplied review lease requires --skip-start-comment to prevent a second lease from being created.",
      );
    }
    if (suppliedReviewLease && localOnly) {
      throw new UserFacingCommandError(
        "A supplied review lease cannot be used with local-only review.",
      );
    }
    if (trustSuppliedReviewLease && !suppliedReviewLease) {
      throw new UserFacingCommandError(
        "--trust-supplied-review-lease requires a supplied review lease identity.",
      );
    }
    if (
      trustSuppliedReviewLease &&
      (!process.env.EXACT_REVIEW_ITEM_KEY || !process.env.EXACT_REVIEW_LEASE_ID)
    ) {
      throw new UserFacingCommandError(
        "--trust-supplied-review-lease requires exact-review queue authority.",
      );
    }
    const forcedLoginMethod = reviewCodexForcedLoginMethod(args);
    const exactItemNumber = itemNumbers
      ? itemNumber === undefined && itemNumbers.length === 1
        ? itemNumbers[0]
        : undefined
      : itemNumber;
    const itemKind = process.env.EXACT_REVIEW_ITEM_KIND;
    // No hydrated item exists yet. Only the matching workflow claim can identify this failure.
    const exactReviewIdentity =
      !localOnly &&
      exactItemNumber !== undefined &&
      (itemKind === "issue" || itemKind === "pull_request") &&
      process.env.EXACT_REVIEW_ITEM_KEY?.toLowerCase() ===
        `${targetRepo()}#${exactItemNumber}`.toLowerCase()
        ? ({ repo: targetRepo(), itemKind, itemNumber: exactItemNumber } as const)
        : null;
    const loadReviewGitInfo = (): GitInfo => {
      if (!gitInfo)
        throw new UserFacingCommandError(
          "Hosted Git metadata is unavailable in local-range review.",
        );
      return gitInfo(openclawDir, {
        ...(checkout.gitTargetBranch ? { targetBranch: checkout.gitTargetBranch } : {}),
        ...(exactReviewIdentity ? { classifyFetchFailure: true } : {}),
      });
    };
    let git: GitInfo;
    try {
      git = metadataOnly
        ? { mainSha: "unknown", releaseStateComplete: false, latestRelease: null }
        : localRangeData
          ? { mainSha: localRangeData.baseSha, releaseStateComplete: true, latestRelease: null }
          : loadReviewGitInfo();
    } catch (error) {
      if (error instanceof ReviewSourcePreparationError && exactReviewIdentity) {
        try {
          produceReviewOutput(
            outputBudget,
            {
              paths: [join(artifactDir, "failure-diagnostics")],
              maxBytes: EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_BYTES,
              maxFiles: EXACT_REVIEW_FAILURE_DIAGNOSTICS_MAX_FILES,
              metadata: true,
            },
            () =>
              writeExactReviewFailureDiagnostics({
                artifactDir,
                error,
                prompt: additionalPrompt,
                model,
                classification: "source_preparation",
                ...exactReviewIdentity,
                sourceSha:
                  exactReviewIdentity.itemKind === "pull_request"
                    ? process.env.EXACT_REVIEW_SOURCE_HEAD_SHA
                    : null,
                retryable: dependencies.codexReviewFailureRetryable(error),
                workflowExit: 1,
              }),
          );
        } catch {
          console.error("[review] exact-review failure diagnostics could not be written.");
        }
      }
      throw error;
    }
    const reviewPolicy = reviewPolicyHash({
      model,
      sandboxMode,
      ...(reviewModels ? { reviewModels, runner: agentRunner() } : {}),
    });
    const explicitDispatch = isExplicitReviewDispatch(
      args,
      itemNumber !== undefined || itemNumbers !== undefined,
    );
    const maintainerRequest = additionalPrompt.trim().length > 0;

    return {
      prAdmissionInput,
      localRange,
      localOnly,
      itemNumber,
      itemNumbers,
      humanLocalReview,
      openclawDir,
      artifactDir,
      reviewWorkspace,
      stagedDestination,
      reviewWorkspaceDir: reviewWorkspace.path,
      itemsDir,
      batchSize,
      maxPages,
      model,
      reviewModels,
      reviewTreeOptions: requestedModels ? { reviewModels: requestedModels } : {},
      openclawModel,
      sandboxMode,
      timeoutMs,
      expectedSourceRevision,
      additionalPrompt,
      allowClosed,
      localRangeData,
      localReviewHistoryPath,
      localHistory: localOnly
        ? openLocalHistory(
            args,
            "mode" in checkout && checkout.mode === "managed" ? process.cwd() : openclawDir,
          )
        : null,
      coordinationHeldPath,
      shardIndex,
      shardCount,
      hotIntake,
      readonlyOpenclaw,
      skipStartComment,
      suppliedReviewLease,
      forcedLoginMethod,
      loadReviewGitInfo,
      git,
      reviewPolicy,
      explicitDispatch,
      maintainerRequest,
      outputSelection,
      outputBudget,
      retainedReviewOutput,
      cleanupReviewOutput,
    };
  } catch (error) {
    try {
      discardOwnedSummaryOutput(retainedReviewOutput);
    } catch (cleanupError) {
      console.error(
        `[review] summary output cleanup failed during preparation: ${
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        }`,
      );
    }
    cleanupReviewOutput(error);
    throw error;
  }
}
