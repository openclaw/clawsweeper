import { isExternalPullRequestReport, reviewSectionValue } from "./clawsweeper-record-metadata.js";
import {
  AUTHORITY_CHAIN_PROOF_MARKER,
  CORE_PROMPT_PROOF_MARKER,
  PROOF_OVERRIDE_LABEL,
  hasMandatoryProofMarker,
} from "./clawsweeper-policy.js";
import type { Decision, RealBehaviorProof } from "./clawsweeper-types.js";
import { frontMatterStringArray, frontMatterValue } from "./report-front-matter.js";
import { requireReviewRecord } from "./review-record.js";
import {
  isPublicRegressionProvenance,
  isRegressionAssessment,
  publicLikelyOwner,
} from "./clawsweeper-regression-provenance.js";
import type { PublicRegressionProvenance, RegressionAssessment } from "./clawsweeper-types.js";
import { isCommitSha, normalizeEvidence } from "./clawsweeper-links.js";
import { hostEvidenceMarkdown } from "./clawsweeper-report-helpers.js";
import { selectedLabelJustifications } from "./clawsweeper-label-selection.js";

/**
 * Reviewed fields used by labels, readiness and public comments.
 * Host-owned publication metadata stays in the report.
 */
export type ReportReviewDecision = Pick<
  Decision,
  | "triagePriority"
  | "impactLabels"
  | "mergeRiskLabels"
  | "maturityLabels"
  | "labelJustifications"
  | "securityReview"
  | "itemCategory"
  | "reproductionStatus"
  | "reproductionConfidence"
  | "requiresNewFeature"
  | "requiresNewConfigOption"
  | "requiresProductDecision"
  | "implementationComplexity"
  | "autoImplementationCandidate"
  | "workCandidate"
  | "workConfidence"
  | "workPrompt"
  | "workValidation"
  | "workLikelyFiles"
  | "decision"
  | "closeReason"
  | "workPriority"
  | "workClusterRefs"
  | "confidence"
  | "summary"
  | "changeSummary"
  | "changeExample"
  | "systemContext"
  | "architectureDiagram"
  | "evidence"
  | "likelyOwners"
  | "bestSolution"
  | "reproductionAssessment"
  | "solutionAssessment"
  | "mergeRiskOptions"
  | "reviewMetrics"
  | "rootCauseCluster"
  | "productReview"
  | "provenance"
  | "testingReview"
  | "reviewFindings"
  | "realBehaviorProof"
  | "prRating"
  | "featureShowcase"
  | "overallCorrectness"
  | "overallConfidenceScore"
  | "nextStep"
  | "fixedRelease"
  | "fixedSha"
  | "fixedAt"
  | "fixedPullRequest"
> & {
  risks: string;
  workReason: string;
  agentsPolicyStatus: Decision["agentsPolicyStatus"] | undefined;
  maintainerDecision: Decision["maintainerDecision"] | null;
  evidenceMarkdown: string;
  /** Host-rendered or already published comment, distinct from the model draft. */
  publishedCloseComment: string;
  fixedPullRequestNumber: number;
  fixedPullRequestFields: {
    number: string | undefined;
    url: string | undefined;
    confidence: string | undefined;
    source: string | undefined;
    mergedAt: string | undefined;
  };
  regressionAssessment: RegressionAssessment | null;
  regressionProvenance: PublicRegressionProvenance | null;
  /** Use hostProof for proof-based automation, including close promotions. realBehaviorProof is the recorded reviewer assessment. */
  hostProof: RealBehaviorProof;
  authorityChainProofRequired: boolean;
  corePromptProofRequired: boolean;
};

/** Apply publication policy without changing the recorded reviewer assessment. */
export function applyHostProofRules(markdown: string, proof: RealBehaviorProof): RealBehaviorProof {
  if (frontMatterStringArray(markdown, "labels").includes(PROOF_OVERRIDE_LABEL)) {
    return {
      ...proof,
      status: "override",
      summary: "A maintainer applied proof: override for this PR.",
      evidenceKind: "not_applicable",
      needsContributorAction: false,
    };
  }
  const external = isExternalPullRequestReport(markdown);
  if (!proof.summary.trim()) {
    return {
      ...proof,
      ...(external
        ? {
            status: "missing" as const,
            summary:
              "No after-fix real behavior proof was recorded for this external PR; screenshots or videos are preferred when they can show the behavior, and terminal screenshots, console output, copied live output, linked artifacts, recordings, and redacted logs count. Redact private information like IP addresses, API keys, phone numbers, non-public endpoints, and other private details before posting evidence.",
            evidenceKind: "none" as const,
            needsContributorAction: true,
          }
        : {
            status: "not_applicable" as const,
            summary:
              frontMatterValue(markdown, "type") === "pull_request"
                ? "No real behavior proof assessment was recorded in this older report."
                : "Real behavior proof is not required for non-PR issue triage.",
            evidenceKind: "not_applicable" as const,
            needsContributorAction: false,
          }),
    };
  }
  if (
    frontMatterValue(markdown, "type") !== "pull_request" ||
    external ||
    hasMandatoryProofMarker(proof.summary) ||
    (!proof.needsContributorAction &&
      proof.status !== "missing" &&
      proof.status !== "mock_only" &&
      proof.status !== "insufficient")
  )
    return proof;
  return proof.status === "sufficient"
    ? { ...proof, needsContributorAction: false }
    : {
        ...proof,
        status: "not_applicable",
        summary:
          "Real behavior proof is not required for maintainer- or bot-authored pull requests.",
        evidenceKind: "not_applicable",
        needsContributorAction: false,
      };
}

// Scalar public prose occupied one line in the report. Continuations were not
// published as findings, concerns, rating advice, or evidence metadata.
function reportLineText(value: string): string {
  const newline = value.indexOf("\n");
  return newline < 0 ? value : value.slice(0, newline);
}

/** Reads the typed decision; missing or corrupt records require a fresh review. */
export function reportReviewDecision(markdown: string): ReportReviewDecision {
  const record = requireReviewRecord(markdown);
  const reviewedMain = frontMatterValue(markdown, "main_sha") ?? "";
  const repo = frontMatterValue(markdown, "repository");
  const { decision } = record;
  return {
    ...decision,
    evidenceMarkdown: hostEvidenceMarkdown(decision.evidence),
    publishedCloseComment: reviewSectionValue(markdown, "closeComment"),
    fixedPullRequestNumber: decision.fixedPullRequest?.number ?? NaN,
    fixedPullRequestFields: {
      number: decision.fixedPullRequest ? String(decision.fixedPullRequest.number) : undefined,
      url: decision.fixedPullRequest?.url,
      confidence: decision.fixedPullRequest?.confidence,
      source: decision.fixedPullRequest?.source,
      mergedAt: decision.fixedPullRequest?.mergedAt ?? undefined,
    },
    labelJustifications: selectedLabelJustifications(decision.labelJustifications, decision),
    hostProof: applyHostProofRules(markdown, decision.realBehaviorProof),
    authorityChainProofRequired: decision.realBehaviorProof.summary
      .trim()
      .startsWith(AUTHORITY_CHAIN_PROOF_MARKER),
    corePromptProofRequired: decision.realBehaviorProof.summary
      .trim()
      .startsWith(CORE_PROMPT_PROOF_MARKER),
    risks: decision.risks.length ? decision.risks.map((risk) => `- ${risk}`).join("\n") : "- none",
    agentsPolicyStatus: decision.agentsPolicyStatus,
    bestSolution: decision.bestSolution.trim() || "_Not provided._",
    reproductionAssessment: decision.reproductionAssessment.trim() || "_Not provided._",
    solutionAssessment: decision.solutionAssessment.trim() || "_Not provided._",
    likelyOwners: decision.likelyOwners.map(publicLikelyOwner),
    reviewFindings: decision.reviewFindings.map((finding) => ({
      ...finding,
      body: reportLineText(finding.body),
    })),
    securityReview: {
      ...decision.securityReview,
      summary: reportLineText(decision.securityReview.summary),
      concerns: decision.securityReview.concerns.map((concern) => ({
        ...concern,
        body: reportLineText(concern.body),
      })),
    },
    prRating: { ...decision.prRating, summary: reportLineText(decision.prRating.summary) },
    evidence: decision.evidence.map((raw) => {
      const evidence = normalizeEvidence(raw);
      evidence.detail = reportLineText(evidence.detail);
      // The report writer links same-repository files to the reviewed main revision.
      if (evidence.file && evidence.repo === repo && !evidence.sha && isCommitSha(reviewedMain)) {
        evidence.sha = reviewedMain;
      }
      return evidence;
    }),
    regressionAssessment: isRegressionAssessment(decision.regressionAssessment)
      ? decision.regressionAssessment
      : null,
    regressionProvenance: isPublicRegressionProvenance(decision.regressionProvenance)
      ? decision.regressionProvenance
      : null,
  };
}
