import { createReviewCoreRuntime } from "./clawsweeper-review-core.js";
import { reviewDecisionParser } from "./clawsweeper-decision-parser.js";
import { run, ensureDir } from "./clawsweeper-review-io.js";
import {
  REVIEW_ITEM_PROMPT_PATHS,
  CLAWSWEEPER_DECISION_SCHEMA_PATH,
  PR_CLOSE_COVERAGE_PROOF_PROMPT_PATH,
} from "./clawsweeper-repository-paths.js";
import { untrustedCodexEnv } from "./clawsweeper-github-runtime.js";
import type { repositoryProfileFor } from "./repository-profiles.js";

export function createReviewModelRuntime(profileForRepo?: typeof repositoryProfileFor) {
  return createReviewCoreRuntime({
    reviewItemPromptPaths: REVIEW_ITEM_PROMPT_PATHS,
    decisionSchemaPath: CLAWSWEEPER_DECISION_SCHEMA_PATH,
    prCloseCoverageProofPromptPath: PR_CLOSE_COVERAGE_PROOF_PROMPT_PATH,
    run,
    untrustedCodexEnv,
    ensureDir,
    defaultRootCauseCluster: reviewDecisionParser.defaultRootCauseCluster,
    parseDecision: reviewDecisionParser.parseDecision,
    ...(profileForRepo ? { repositoryProfileFor: profileForRepo } : {}),
  });
}
