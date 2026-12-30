import {
  AGENTS_POLICY_STATUSES,
  AGENTS_POLICY_STATUS_SCHEMA_KEYS,
  ALL_REASONS,
  AUTO_IMPLEMENTATION_CANDIDATES,
  CONFIDENCES,
  DATA_MODEL_COMPATIBILITY_STATUSES,
  DECISIONS,
  DECISION_SCHEMA_KEYS,
  EVIDENCE_SCHEMA_KEYS,
  FEATURE_SHOWCASE_SCHEMA_KEYS,
  FEATURE_SHOWCASE_STATUSES,
  IMPACT_LABEL_VALUES,
  IMPLEMENTATION_COMPLEXITIES,
  ITEM_CATEGORIES,
  LABEL_JUSTIFICATION_SCHEMA_KEYS,
  LIKELY_OWNER_SCHEMA_KEYS,
  MATURITY_LABEL_VALUES,
  MERGE_RISK_LABEL_VALUES,
  MERGE_RISK_OPTION_CATEGORIES,
  MERGE_RISK_OPTION_SCHEMA_KEYS,
  MODEL_DECISION_DEFAULTS,
  modelReviewLabelApplies,
  OVERALL_CORRECTNESS_VALUES,
  LOW_VALUE_TEST_SCHEMA_KEYS,
  MAX_LOW_VALUE_TESTS,
  MAX_PROVENANCE_ENTRIES,
  PR_RATING_SCHEMA_KEYS,
  PR_RATING_TIERS,
  PRODUCT_FIX_SCOPES,
  PRODUCT_REVIEW_KINDS,
  CHANGE_EXAMPLE_SCHEMA_KEYS,
  PRODUCT_REVIEW_SCHEMA_KEYS,
  PRODUCT_WORTH_IT_VALUES,
  PROVENANCE_ENTRY_SCHEMA_KEYS,
  PROVENANCE_VERDICTS,
  REAL_BEHAVIOR_PROOF_EVIDENCE_KINDS,
  REAL_BEHAVIOR_PROOF_SCHEMA_KEYS,
  AUTHORITY_CHAIN_PROOF_MARKER,
  REAL_BEHAVIOR_PROOF_STATUSES,
  REGRESSION_ASSESSMENT_CONFIDENCES,
  REGRESSION_ASSESSMENT_SCHEMA_KEYS,
  REGRESSION_PROVENANCE_SCHEMA_KEYS,
  REGRESSION_SUPPORTING_EVIDENCE,
  REPRODUCTION_STATUSES,
  REVIEW_FINDING_SCHEMA_KEYS,
  REVIEW_LABEL_VALUES,
  REVIEW_METRIC_SCHEMA_KEYS,
  ROOT_CAUSE_CLUSTER_MEMBER_SCHEMA_KEYS,
  ROOT_CAUSE_CLUSTER_SCHEMA_KEYS,
  ROOT_CAUSE_RELATIONSHIPS,
  SECURITY_CONCERN_SCHEMA_KEYS,
  SECURITY_CONCERN_SEVERITIES,
  SECURITY_REVIEW_SCHEMA_KEYS,
  SECURITY_REVIEW_STATUSES,
  TESTING_PROOF_PATHS,
  TESTING_REVIEW_SCHEMA_KEYS,
  TRIAGE_PRIORITIES,
  WORK_CANDIDATES,
  type MergeRiskLabelName,
} from "./clawsweeper-policy.js";
import { usesContributorProofPolicy } from "./clawsweeper-item-policy.js";
import type {
  AgentsPolicyStatus,
  Decision,
  Evidence,
  FeatureShowcase,
  ImpactLabelName,
  LikelyOwner,
  MaturityLabelName,
  MergeRiskOption,
  ParsedGitHubItemRef,
  PrRating,
  ChangeExample,
  ProductReview,
  ProvenanceEntry,
  RealBehaviorProof,
  ReviewFinding,
  ReviewLabelName,
  ReviewMetric,
  RegressionAssessment,
  RegressionProvenanceCandidate,
  RootCauseClusterAssessment,
  RootCauseClusterMember,
  RootCauseNormalizationItem,
  RootCauseRelationship,
  SecurityConcern,
  SecurityReview,
  LowValueTest,
  TestingReview,
} from "./clawsweeper-types.js";
import { normalizePrRating } from "./clawsweeper-rating.js";
import { closeReasonItemKindError } from "./clawsweeper-close-reasons.js";
import { assignMaintainerProof, parseNextStep } from "./clawsweeper-next-step.js";
import { parseMaintainerDecision } from "./decision-packets.js";
import { normalizeRepo } from "./repository-profiles.js";
import { rejectUnexpectedKeys, requireRecord, requireString } from "./value-coerce.js";
import {
  agentsPolicyStatusLine,
  neutralizeOwnedSectionSpoofing,
  sanitizeArchitectureDiagram,
} from "./clawsweeper-report-helpers.js";

const MODEL_TEST_CUT_KEYS = new Set([...LOW_VALUE_TEST_SCHEMA_KEYS, "interchangeableWith"]);

export interface DecisionParserDependencies {
  neutralizeOwnedSectionSpoofing: (value: string) => string;
  sanitizeArchitectureDiagram: (value: string) => string;
}

export function createDecisionParser({
  neutralizeOwnedSectionSpoofing,
  sanitizeArchitectureDiagram,
}: DecisionParserDependencies) {
  function requireNullableString(value: unknown, path: string): string | null {
    if (value === null || typeof value === "string") return value;
    throw new Error(`${path} must be a string or null`);
  }

  function requireSingleLineString(value: unknown, path: string): string {
    const text = requireString(value, path);
    if (/[\r\n\u2028\u2029]/.test(text)) throw new Error(`${path} must be a single-line string`);
    return text;
  }

  function requireNullableSingleLineString(value: unknown, path: string): string | null {
    if (value === null) return null;
    return requireSingleLineString(value, path);
  }

  function requireNullableInteger(value: unknown, path: string): number | null {
    if (value === null) return value;
    if (typeof value === "number" && Number.isInteger(value)) return value;
    throw new Error(`${path} must be an integer or null`);
  }

  function requireInteger(value: unknown, path: string): number {
    if (typeof value === "number" && Number.isInteger(value)) return value;
    throw new Error(`${path} must be an integer`);
  }

  function requireNumber(value: unknown, path: string): number {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    throw new Error(`${path} must be a finite number`);
  }

  function requireBoolean(value: unknown, path: string): boolean {
    if (typeof value === "boolean") return value;
    throw new Error(`${path} must be a boolean`);
  }

  function requireConfidenceScore(value: unknown, path: string): number {
    const score = requireNumber(value, path);
    if (score < 0 || score > 1) throw new Error(`${path} must be between 0 and 1`);
    return score;
  }

  function requirePriority(value: unknown, path: string): ReviewFinding["priority"] {
    const priority = requireInteger(value, path);
    if (priority === 0 || priority === 1 || priority === 2 || priority === 3) return priority;
    throw new Error(`${path} must be 0, 1, 2, or 3`);
  }

  function requireStringArray(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    return value.map((entry, index) => requireString(entry, `${path}[${index}]`));
  }

  function requireReportText(value: unknown, path: string): string {
    return neutralizeOwnedSectionSpoofing(requireString(value, path));
  }

  function requireReportTextArray(value: unknown, path: string): string[] {
    return requireStringArray(value, path).map(neutralizeOwnedSectionSpoofing);
  }

  // Report sections store these short fields on one line each.
  function requireReportLine(value: unknown, path: string): string {
    return requireReportText(value, path).replace(/\s+/g, " ").trim();
  }

  function requireSingleLineStringArray(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    return value.map((entry, index) => requireSingleLineString(entry, `${path}[${index}]`));
  }

  function requireEnumArray<T extends string>(value: unknown, allowed: Set<T>, path: string): T[] {
    return requireStringArray(value, path).map((entry, index) =>
      requireEnum(entry, allowed, `${path}[${index}]`),
    );
  }

  function requireImpactLabels(value: unknown): ImpactLabelName[] {
    const labels = requireEnumArray(value, IMPACT_LABEL_VALUES, "decision.impactLabels");
    if (labels.length > 3) throw new Error("decision.impactLabels must contain at most 3 labels");
    if (new Set(labels).size !== labels.length) {
      throw new Error("decision.impactLabels must not contain duplicates");
    }
    return labels;
  }

  function requireMergeRiskLabels(value: unknown): MergeRiskLabelName[] {
    const labels = requireEnumArray(value, MERGE_RISK_LABEL_VALUES, "decision.mergeRiskLabels");
    if (labels.length > 3)
      throw new Error("decision.mergeRiskLabels must contain at most 3 labels");
    if (new Set(labels).size !== labels.length) {
      throw new Error("decision.mergeRiskLabels must not contain duplicates");
    }
    return labels;
  }

  function requireMaturityLabels(value: unknown): MaturityLabelName[] {
    const labels = requireEnumArray(value, MATURITY_LABEL_VALUES, "decision.maturityLabels");
    if (labels.length > 1) throw new Error("decision.maturityLabels must contain at most 1 label");
    return labels;
  }

  function parseMergeRiskOption(value: unknown, path: string): MergeRiskOption {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, MERGE_RISK_OPTION_SCHEMA_KEYS, path);
    return {
      title: requireReportText(record.title, `${path}.title`).trim(),
      body: requireReportText(record.body, `${path}.body`).trim(),
      category: requireEnum(record.category, MERGE_RISK_OPTION_CATEGORIES, `${path}.category`),
      recommended: requireBoolean(record.recommended, `${path}.recommended`),
    };
  }

  function requireMergeRiskOptions(value: unknown): MergeRiskOption[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error("decision.mergeRiskOptions must be an array");
    const options = value.map((entry, index) =>
      parseMergeRiskOption(entry, `decision.mergeRiskOptions[${index}]`),
    );
    if (options.length > 3)
      throw new Error("decision.mergeRiskOptions must contain at most 3 options");
    const recommended = options.filter((option) => option.recommended);
    if (recommended.length > 1) {
      throw new Error(
        "decision.mergeRiskOptions must not contain more than one recommended option",
      );
    }
    for (const [index, option] of options.entries()) {
      if (!option.title)
        throw new Error(`decision.mergeRiskOptions[${index}].title must not be empty`);
      if (!option.body)
        throw new Error(`decision.mergeRiskOptions[${index}].body must not be empty`);
    }
    return options;
  }

  function parseReviewMetric(value: unknown, path: string): ReviewMetric {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, REVIEW_METRIC_SCHEMA_KEYS, path);
    const metric = {
      label: requireReportText(record.label, `${path}.label`).trim(),
      value: requireReportText(record.value, `${path}.value`).trim(),
      reason: requireReportText(record.reason, `${path}.reason`).trim(),
    };
    if (!metric.label) throw new Error(`${path}.label must not be empty`);
    if (!metric.value) throw new Error(`${path}.value must not be empty`);
    if (!metric.reason) throw new Error(`${path}.reason must not be empty`);
    return metric;
  }

  function requireReviewMetrics(value: unknown): ReviewMetric[] {
    if (!Array.isArray(value)) throw new Error("decision.reviewMetrics must be an array");
    return value.map((entry, index) =>
      parseReviewMetric(entry, `decision.reviewMetrics[${index}]`),
    );
  }

  function validateMergeRiskOptions(
    decision: Pick<Decision, "mergeRiskLabels" | "mergeRiskOptions" | "risks">,
  ): void {
    if (decision.mergeRiskLabels.length === 0 && decision.mergeRiskOptions.length > 0) {
      throw new Error("decision.mergeRiskOptions must be empty when mergeRiskLabels is empty");
    }
    if (
      decision.mergeRiskLabels.length > 0 &&
      decision.risks.length > 0 &&
      decision.mergeRiskOptions.length === 0
    ) {
      throw new Error(
        "decision.mergeRiskOptions must include 1-3 options when labeled risks remain unresolved",
      );
    }
  }

  function validateMaintainerDecisionOwner(
    decision: Pick<Decision, "maintainerDecision" | "likelyOwners">,
  ): void {
    if (!decision.maintainerDecision.required) return;
    const selected = decision.maintainerDecision.likelyOwner.person;
    if (!decision.likelyOwners.some((owner) => owner.person === selected)) {
      throw new Error(
        "decision.maintainerDecision.likelyOwner.person must match decision.likelyOwners",
      );
    }
  }

  function parseLabelJustification(value: unknown, path: string) {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, LABEL_JUSTIFICATION_SCHEMA_KEYS, path);
    const label = requireEnum(record.label, REVIEW_LABEL_VALUES, `${path}.label`);
    const reason = requireReportText(record.reason, `${path}.reason`).trim();
    if (!reason) throw new Error(`${path}.reason must not be empty`);
    return { label, reason };
  }

  function requireLabelJustifications(value: unknown) {
    if (!Array.isArray(value)) throw new Error("decision.labelJustifications must be an array");
    const justifications = value.map((entry, index) =>
      parseLabelJustification(entry, `decision.labelJustifications[${index}]`),
    );
    const labels = justifications.map((entry) => entry.label);
    if (new Set(labels).size !== labels.length) {
      throw new Error("decision.labelJustifications must not contain duplicate labels");
    }
    return justifications;
  }

  function selectedReviewLabels(
    decision: Pick<
      Decision,
      "triagePriority" | "impactLabels" | "mergeRiskLabels" | "maturityLabels"
    >,
  ): ReviewLabelName[] {
    return [
      ...(decision.triagePriority === "none" ? [] : [decision.triagePriority]),
      ...decision.impactLabels,
      ...decision.mergeRiskLabels,
      ...decision.maturityLabels,
    ];
  }

  function validateLabelJustifications(
    decision: Pick<
      Decision,
      | "triagePriority"
      | "impactLabels"
      | "mergeRiskLabels"
      | "maturityLabels"
      | "labelJustifications"
    >,
  ): void {
    const selected = new Set<string>(selectedReviewLabels(decision));
    const justified = new Set(decision.labelJustifications.map((entry) => entry.label));
    const missing = [...selected].filter((label) => !justified.has(label));
    if (missing.length) {
      throw new Error(
        `decision.labelJustifications missing selected labels: ${missing.join(", ")}`,
      );
    }
    const extra = [...justified].filter((label) => !selected.has(label));
    if (extra.length) {
      throw new Error(
        `decision.labelJustifications contains unselected labels: ${extra.join(", ")}`,
      );
    }
  }

  function parseEvidence(value: unknown, path: string): Evidence {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, EVIDENCE_SCHEMA_KEYS, path);
    const repo = requireNullableSingleLineString(record.repo, `${path}.repo`);
    if (repo !== null && !/^[a-z0-9][a-z0-9_.-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.test(repo)) {
      throw new Error(`${path}.repo must be owner/repo or null`);
    }
    return {
      repo: repo === null ? null : normalizeRepo(repo),
      label: requireReportText(record.label, `${path}.label`),
      detail: requireReportText(record.detail, `${path}.detail`),
      file: requireNullableSingleLineString(record.file, `${path}.file`),
      line: requireNullableInteger(record.line, `${path}.line`),
      command: requireNullableSingleLineString(record.command, `${path}.command`),
      sha: requireNullableSingleLineString(record.sha, `${path}.sha`),
    };
  }

  // The runner verifies owners and marks them with attributionSource. Only a stored
  // decision can have it; model output cannot.
  function parseLikelyOwner(value: unknown, path: string, source: "model" | "stored"): LikelyOwner {
    const record = requireRecord(value, path);
    const { attributionSource, ...modelFields } = record;
    rejectUnexpectedKeys(
      source === "stored" ? modelFields : record,
      LIKELY_OWNER_SCHEMA_KEYS,
      path,
    );
    let history: LikelyOwner["history"];
    if (record.history !== undefined && record.history !== null) {
      const source = requireRecord(record.history, `${path}.history`);
      rejectUnexpectedKeys(
        source,
        new Set(["commitSha", "sourcePath", "sourceLine", "actor"]),
        `${path}.history`,
      );
      history = {
        commitSha: requireSingleLineString(source.commitSha, `${path}.history.commitSha`),
        sourcePath: requireSingleLineString(source.sourcePath, `${path}.history.sourcePath`),
        sourceLine: requireInteger(source.sourceLine, `${path}.history.sourceLine`),
        actor: requireEnum(
          source.actor,
          new Set(["author", "committer"] as const),
          `${path}.history.actor`,
        ),
      };
    }
    return {
      ...(record.history === undefined ? {} : { history: history ?? null }),
      person: requireReportText(record.person, `${path}.person`),
      role: requireReportText(record.role, `${path}.role`),
      reason: source === "model" ? "" : requireReportText(record.reason, `${path}.reason`),
      commits: requireSingleLineStringArray(record.commits, `${path}.commits`),
      files: requireSingleLineStringArray(record.files, `${path}.files`),
      confidence: requireEnum(record.confidence, CONFIDENCES, `${path}.confidence`),
      ...(attributionSource === undefined
        ? {}
        : {
            attributionSource: requireEnum(
              attributionSource,
              new Set(["raw_parent_line_v1"] as const),
              `${path}.attributionSource`,
            ),
          }),
    };
  }

  function parseReviewFinding(value: unknown, path: string): ReviewFinding {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, REVIEW_FINDING_SCHEMA_KEYS, path);
    const lineStart = requireInteger(record.lineStart, `${path}.lineStart`);
    const lineEnd = requireInteger(record.lineEnd, `${path}.lineEnd`);
    if (lineStart <= 0) throw new Error(`${path}.lineStart must be positive`);
    if (lineEnd < lineStart) throw new Error(`${path}.lineEnd must be >= lineStart`);
    const finding: ReviewFinding = {
      title: requireReportText(record.title, `${path}.title`),
      body: requireReportText(record.body, `${path}.body`),
      priority: requirePriority(record.priority, `${path}.priority`),
      confidenceScore: requireConfidenceScore(record.confidenceScore, `${path}.confidenceScore`),
      file: requireSingleLineString(record.file, `${path}.file`),
      lineStart,
      lineEnd,
    };
    if (record.lateFinding !== undefined) {
      finding.lateFinding = requireBoolean(record.lateFinding, `${path}.lateFinding`);
    }
    return finding;
  }

  function defaultRootCauseCluster(): RootCauseClusterAssessment {
    return {
      confidence: "low",
      canonicalRef: null,
      currentItemRelationship: "independent",
      summary: "No evidence-backed root-cause cluster was established.",
      members: [],
    };
  }

  function parseSecurityConcern(value: unknown, path: string): SecurityConcern {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, SECURITY_CONCERN_SCHEMA_KEYS, path);
    const line = requireNullableInteger(record.line, `${path}.line`);
    if (line !== null && line <= 0) throw new Error(`${path}.line must be positive`);
    return {
      title: requireReportText(record.title, `${path}.title`),
      body: requireReportText(record.body, `${path}.body`),
      severity: requireEnum(record.severity, SECURITY_CONCERN_SEVERITIES, `${path}.severity`),
      confidenceScore: requireConfidenceScore(record.confidenceScore, `${path}.confidenceScore`),
      file: requireNullableSingleLineString(record.file, `${path}.file`),
      line,
    };
  }

  function parseSecurityReview(value: unknown, path: string): SecurityReview {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, SECURITY_REVIEW_SCHEMA_KEYS, path);
    const concerns = Array.isArray(record.concerns)
      ? record.concerns.map((entry, index) =>
          parseSecurityConcern(entry, `${path}.concerns[${index}]`),
        )
      : (() => {
          throw new Error(`${path}.concerns must be an array`);
        })();
    return {
      status: requireEnum(record.status, SECURITY_REVIEW_STATUSES, `${path}.status`),
      summary: requireReportText(record.summary, `${path}.summary`),
      concerns,
    };
  }

  /** True when the contributor owes this PR runtime proof; unknown authors count as owing it. */
  function owesContributorProof(
    item: RootCauseNormalizationItem | undefined,
    proofSummary: string,
  ): boolean {
    return (
      item?.authorAssociation === undefined ||
      proofSummary.startsWith(AUTHORITY_CHAIN_PROOF_MARKER) ||
      usesContributorProofPolicy(item.author, item.authorAssociation)
    );
  }

  /** Refuses a maintainer handoff that the decision's own evidence does not support. */
  function assertSupportedProofHandoff(value: unknown, path: string): void {
    const record = requireRecord(value, path);
    const evidence = record.behaviorEvidence;
    if (
      !Array.isArray(evidence) ||
      evidence.length === 0 ||
      !evidence.every((entry) =>
        ["live_run", "production_trace"].includes(requireRecord(entry, path).evidence as string),
      )
    ) {
      throw new Error(
        `${path}.needsContributorAction must be true unless behaviorEvidence shows every behavior by live_run or production_trace; request the missing evidence in summary`,
      );
    }
    if (record.dataModelCompatibility === "insufficient") {
      throw new Error(
        `${path}.needsContributorAction must be true while dataModelCompatibility is insufficient; upgrade proof stays with the contributor`,
      );
    }
  }

  function parseRealBehaviorProof(value: unknown, path: string): RealBehaviorProof {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, REAL_BEHAVIOR_PROOF_SCHEMA_KEYS, path);
    return {
      status: requireEnum(record.status, REAL_BEHAVIOR_PROOF_STATUSES, `${path}.status`),
      summary: requireReportText(record.summary, `${path}.summary`),
      evidenceKind: requireEnum(
        record.evidenceKind,
        REAL_BEHAVIOR_PROOF_EVIDENCE_KINDS,
        `${path}.evidenceKind`,
      ),
      needsContributorAction: requireBoolean(
        record.needsContributorAction,
        `${path}.needsContributorAction`,
      ),
      ...(record.dataModelCompatibility === undefined
        ? {}
        : {
            dataModelCompatibility: requireEnum(
              record.dataModelCompatibility,
              DATA_MODEL_COMPATIBILITY_STATUSES,
              `${path}.dataModelCompatibility`,
            ),
          }),
    };
  }

  function parsePrRating(value: unknown, path: string): PrRating {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, PR_RATING_SCHEMA_KEYS, path);
    return normalizePrRating({
      proofTier: requireEnum(record.proofTier, PR_RATING_TIERS, `${path}.proofTier`),
      patchTier: requireEnum(record.patchTier, PR_RATING_TIERS, `${path}.patchTier`),
      overallTier: requireEnum(record.overallTier, PR_RATING_TIERS, `${path}.overallTier`),
      summary: requireReportText(record.summary, `${path}.summary`),
      nextSteps: requireReportTextArray(record.nextSteps, `${path}.nextSteps`).slice(0, 3),
    });
  }

  function parseProductReview(value: unknown, path: string): ProductReview {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, PRODUCT_REVIEW_SCHEMA_KEYS, path);
    return {
      kind: requireEnum(record.kind, PRODUCT_REVIEW_KINDS, `${path}.kind`),
      userProblem: requireReportLine(record.userProblem, `${path}.userProblem`),
      fixScope: requireEnum(record.fixScope, PRODUCT_FIX_SCOPES, `${path}.fixScope`),
      worthIt: requireEnum(record.worthIt, PRODUCT_WORTH_IT_VALUES, `${path}.worthIt`),
      reason: requireReportLine(record.reason, `${path}.reason`),
    };
  }

  function parseChangeExample(value: unknown, path: string): ChangeExample {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, CHANGE_EXAMPLE_SCHEMA_KEYS, path);
    return {
      scenario: requireReportLine(record.scenario, `${path}.scenario`),
      before: requireReportLine(record.before, `${path}.before`),
      after: requireReportLine(record.after, `${path}.after`),
    };
  }

  function parseProvenance(value: unknown, path: string): ProvenanceEntry[] {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
    return value.slice(0, MAX_PROVENANCE_ENTRIES).map((entry, index) => {
      const entryPath = `${path}[${index}]`;
      const record = requireRecord(entry, entryPath);
      rejectUnexpectedKeys(record, PROVENANCE_ENTRY_SCHEMA_KEYS, entryPath);
      return {
        area: requireReportLine(record.area, `${entryPath}.area`),
        introducedBy: requireReportLine(record.introducedBy, `${entryPath}.introducedBy`),
        originalReason: requireReportLine(record.originalReason, `${entryPath}.originalReason`),
        verdict: requireEnum(record.verdict, PROVENANCE_VERDICTS, `${entryPath}.verdict`),
      };
    });
  }

  function testLineRange(record: Record<string, unknown>, path: string) {
    const lineStart = requireInteger(record.lineStart, `${path}.lineStart`);
    const lineEnd = requireInteger(record.lineEnd, `${path}.lineEnd`);
    if (lineStart < 1 || lineEnd < lineStart) throw new Error(`${path} has an invalid line range`);
    return { lineStart, lineEnd };
  }

  function parseTestingReview(
    value: unknown,
    path: string,
    source: "model" | "stored",
  ): TestingReview {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, TESTING_REVIEW_SCHEMA_KEYS, path);
    if (!Array.isArray(record.lowValueTests)) {
      throw new Error(`${path}.lowValueTests must be an array`);
    }
    return {
      proofPath: requireEnum(record.proofPath, TESTING_PROOF_PATHS, `${path}.proofPath`),
      lowValueTests: record.lowValueTests
        .slice(0, MAX_LOW_VALUE_TESTS)
        .flatMap<LowValueTest>((entry, index) => {
          const entryPath = `${path}.lowValueTests[${index}]`;
          const test = requireRecord(entry, entryPath);
          const cut = {
            file: requireReportLine(test.file, `${entryPath}.file`),
            reason: requireReportLine(test.reason, `${entryPath}.reason`),
          };
          if (source === "stored" && !("behaviors" in test)) {
            rejectUnexpectedKeys(test, new Set(["file", "reason", "survivor"]), entryPath);
            if (test.survivor === undefined) return [cut];
            const survivorPath = `${entryPath}.survivor`;
            const survivor = requireRecord(test.survivor, survivorPath);
            if ("notWorthTesting" in survivor) {
              rejectUnexpectedKeys(survivor, new Set(["notWorthTesting"]), survivorPath);
              const notWorthTesting = requireReportLine(
                survivor.notWorthTesting,
                `${survivorPath}.notWorthTesting`,
              );
              if (!notWorthTesting)
                throw new Error(`${survivorPath}.notWorthTesting must not be empty`);
              return [{ ...cut, survivor: { notWorthTesting } }];
            }
            rejectUnexpectedKeys(survivor, new Set(["check", "regression"]), survivorPath);
            const check = requireReportLine(survivor.check, `${survivorPath}.check`);
            const regression = requireReportLine(survivor.regression, `${survivorPath}.regression`);
            if (!check || !regression)
              throw new Error(`${survivorPath} check and regression must not be empty`);
            return [{ ...cut, survivor: { check, regression } }];
          }
          rejectUnexpectedKeys(
            test,
            source === "model" ? MODEL_TEST_CUT_KEYS : LOW_VALUE_TEST_SCHEMA_KEYS,
            entryPath,
          );
          if (!cut.file || !cut.reason) throw new Error(`${entryPath} requires a file and reason`);
          const range = testLineRange(test, entryPath);
          const sourceLines =
            source === "stored" && test.sourceLines === undefined
              ? undefined
              : requireSingleLineStringArray(test.sourceLines, `${entryPath}.sourceLines`);
          if (!Array.isArray(test.behaviors) || !test.behaviors.length) {
            throw new Error(`${entryPath}.behaviors must be a nonempty array`);
          }
          const behaviors = test.behaviors.flatMap((value, i) => {
            const behaviorPath = `${entryPath}.behaviors[${i}]`;
            const row = requireRecord(value, behaviorPath);
            rejectUnexpectedKeys(row, new Set(["behavior", "fault", "survivor"]), behaviorPath);
            const behavior = requireReportLine(row.behavior, `${behaviorPath}.behavior`);
            const fault = requireReportLine(row.fault, `${behaviorPath}.fault`);
            if (!behavior || !fault)
              throw new Error(`${behaviorPath} requires a behavior and fault`);
            if (row.survivor === null) return [];
            const witnessPath = `${behaviorPath}.survivor`;
            const witness = requireRecord(row.survivor, witnessPath);
            rejectUnexpectedKeys(
              witness,
              new Set(["file", "line", "assertion", "failure", "inputs"]),
              witnessPath,
            );
            const file = requireReportLine(witness.file, `${witnessPath}.file`);
            const line = requireInteger(witness.line, `${witnessPath}.line`);
            const assertion = requireSingleLineString(
              witness.assertion,
              `${witnessPath}.assertion`,
            ).trim();
            const failure = requireReportLine(witness.failure, `${witnessPath}.failure`);
            if (!file || line < 1 || !assertion || !failure)
              throw new Error(`${witnessPath} requires a source assertion and failure`);
            if (!Array.isArray(witness.inputs) || !witness.inputs.length)
              throw new Error(`${witnessPath}.inputs requires at least one surviving input`);
            const inputs = witness.inputs.map((input, j) => {
              const inputPath = `${witnessPath}.inputs[${j}]`;
              const source = requireRecord(input, inputPath);
              rejectUnexpectedKeys(
                source,
                new Set(["file", "lineStart", "lineEnd", "sourceLine"]),
                inputPath,
              );
              const file = requireSingleLineString(source.file, `${inputPath}.file`);
              const sourceLine = requireSingleLineString(
                source.sourceLine,
                `${inputPath}.sourceLine`,
              ).trim();
              if (!file || !sourceLine)
                throw new Error(`${inputPath} requires an input source line`);
              return { file, ...testLineRange(source, inputPath), sourceLine };
            });
            return [{ behavior, fault, survivor: { file, line, assertion, failure, inputs } }];
          });
          let interchangeableWith;
          if (source === "model" && test.interchangeableWith !== null) {
            const peerPath = `${entryPath}.interchangeableWith`;
            const peer = requireRecord(test.interchangeableWith, peerPath);
            rejectUnexpectedKeys(peer, new Set(["file", "lineStart", "lineEnd"]), peerPath);
            interchangeableWith = {
              file: requireSingleLineString(peer.file, `${peerPath}.file`),
              ...testLineRange(peer, peerPath),
            };
          }
          return behaviors.length === test.behaviors.length
            ? [
                {
                  ...cut,
                  ...range,
                  ...(sourceLines && { sourceLines }),
                  ...(interchangeableWith && { interchangeableWith }),
                  behaviors,
                },
              ]
            : [];
        }),
      missingE2e: requireReportLine(record.missingE2e, `${path}.missingE2e`),
    };
  }

  function parseFeatureShowcase(value: unknown, path: string): FeatureShowcase {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, FEATURE_SHOWCASE_SCHEMA_KEYS, path);
    return {
      status: requireEnum(record.status, FEATURE_SHOWCASE_STATUSES, `${path}.status`),
      reason: requireReportText(record.reason, `${path}.reason`),
    };
  }

  function decisionItemUrl(item: RootCauseNormalizationItem): string {
    const segment = item.kind === "pull_request" ? "pull" : "issues";
    return `https://github.com/${normalizeRepo(item.repo)}/${segment}/${item.number}`;
  }

  function parseRootCauseClusterMember(value: unknown, path: string): RootCauseClusterMember {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, ROOT_CAUSE_CLUSTER_MEMBER_SCHEMA_KEYS, path);
    const reason = requireString(record.reason, `${path}.reason`).trim();
    if (!reason) throw new Error(`${path}.reason must not be empty`);
    if (reason.length > 300) throw new Error(`${path}.reason must be at most 300 characters`);
    const ref = parseGitHubItemRef(requireString(record.ref, `${path}.ref`), `${path}.ref`).url;
    return {
      ref,
      relationship: requireEnum(
        record.relationship,
        ROOT_CAUSE_RELATIONSHIPS,
        `${path}.relationship`,
      ),
      reason: neutralizeOwnedSectionSpoofing(reason),
    };
  }

  function parseRootCauseCluster(
    value: unknown,
    path: string,
    item?: RootCauseNormalizationItem,
  ): RootCauseClusterAssessment {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, ROOT_CAUSE_CLUSTER_SCHEMA_KEYS, path);
    const summary = requireString(record.summary, `${path}.summary`).trim();
    if (!summary) throw new Error(`${path}.summary must not be empty`);
    if (summary.length > 500) throw new Error(`${path}.summary must be at most 500 characters`);
    if (!Array.isArray(record.members)) throw new Error(`${path}.members must be an array`);
    if (record.members.length > 12)
      throw new Error(`${path}.members must contain at most 12 items`);

    const members = record.members.map((entry, index) =>
      parseRootCauseClusterMember(entry, `${path}.members[${index}]`),
    );
    const parsedMembers = members.map((member, index) => ({
      member,
      parsed: parseGitHubItemRef(member.ref, `${path}.members[${index}].ref`),
    }));
    const seenRefs = new Set<string>();
    for (const { member, parsed } of parsedMembers) {
      if (seenRefs.has(member.ref)) throw new Error(`${path}.members contains duplicate refs`);
      seenRefs.add(member.ref);
      if (item && normalizeRepo(parsed.repo) !== normalizeRepo(item.repo)) {
        throw new Error(`${path}.members must stay within ${item.repo}`);
      }
      if (item && member.ref === decisionItemUrl(item)) {
        throw new Error(`${path}.members must not repeat the current item`);
      }
    }

    const rawCanonicalRef = requireNullableString(record.canonicalRef, `${path}.canonicalRef`);
    const parsedCanonical = rawCanonicalRef
      ? parseGitHubItemRef(rawCanonicalRef, `${path}.canonicalRef`)
      : null;
    const canonicalRef = parsedCanonical?.url ?? null;
    if (
      item &&
      parsedCanonical &&
      normalizeRepo(parsedCanonical.repo) !== normalizeRepo(item.repo)
    ) {
      throw new Error(`${path}.canonicalRef must stay within ${item.repo}`);
    }
    const currentItemRelationship = requireEnum(
      record.currentItemRelationship,
      ROOT_CAUSE_RELATIONSHIPS,
      `${path}.currentItemRelationship`,
    );
    const canonicalMembers = members.filter((member) => member.relationship === "canonical");
    if (canonicalMembers.length > 1)
      throw new Error(`${path} must have at most one canonical member`);

    const currentUrl = item ? decisionItemUrl(item) : null;
    if (!canonicalRef) {
      if (currentItemRelationship === "canonical" || canonicalMembers.length > 0) {
        throw new Error(`${path}.canonicalRef is required for canonical relationships`);
      }
    } else if (currentItemRelationship === "canonical") {
      if (currentUrl && canonicalRef !== currentUrl) {
        throw new Error(`${path}.canonicalRef must identify the canonical current item`);
      }
      if (canonicalMembers.length > 0) {
        throw new Error(`${path} cannot mark both the current item and a member canonical`);
      }
    } else if (canonicalMembers.length !== 1 || canonicalMembers[0]?.ref !== canonicalRef) {
      throw new Error(`${path}.canonicalRef must identify exactly one canonical member`);
    }

    const requiresCanonical = new Set<RootCauseRelationship>([
      "duplicate",
      "same_root_cause",
      "superseded",
      "fixed_by_candidate",
    ]);
    if (requiresCanonical.has(currentItemRelationship) && !canonicalRef) {
      throw new Error(`${path}.currentItemRelationship requires a canonical ref`);
    }
    if (
      ["independent", "security_route", "needs_human"].includes(currentItemRelationship) &&
      canonicalRef
    ) {
      throw new Error(`${path}.currentItemRelationship cannot claim a canonical ref`);
    }
    for (const { member, parsed } of parsedMembers) {
      if (requiresCanonical.has(member.relationship) && !canonicalRef) {
        throw new Error(`${path} relationship ${member.relationship} requires a canonical ref`);
      }
      if (
        member.relationship === "fixed_by_candidate" &&
        parsed.kind !== "pull_request" &&
        parsedCanonical?.kind !== "pull_request"
      ) {
        throw new Error(
          `${path} fixed_by_candidate requires the member or canonical ref to be a PR`,
        );
      }
    }
    if (
      currentItemRelationship === "fixed_by_candidate" &&
      item?.kind !== "pull_request" &&
      parsedCanonical?.kind !== "pull_request"
    ) {
      throw new Error(
        `${path}.currentItemRelationship fixed_by_candidate requires the current item or canonical ref to be a PR`,
      );
    }

    return {
      confidence: requireEnum(record.confidence, CONFIDENCES, `${path}.confidence`),
      canonicalRef,
      currentItemRelationship,
      summary: neutralizeOwnedSectionSpoofing(summary),
      members,
    };
  }

  function parseRootCauseClusterOrDefault(
    value: unknown,
    path: string,
    item?: RootCauseNormalizationItem,
  ): RootCauseClusterAssessment {
    try {
      return parseRootCauseCluster(value, path, item);
    } catch {
      return defaultRootCauseCluster();
    }
  }

  function parseAgentsPolicyStatus(
    value: unknown,
    path: string,
    source: "model" | "stored",
  ): AgentsPolicyStatus {
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, AGENTS_POLICY_STATUS_SCHEMA_KEYS, path);
    if (source === "model") {
      const status = requireEnum(record.status, AGENTS_POLICY_STATUSES, `${path}.status`);
      const policy = {
        status,
        found: status !== "not_found",
        readFully: status !== "not_found" && status !== "unreadable_or_unclear",
        applied: status === "found_applied",
        summary: "",
      };
      policy.summary = agentsPolicyStatusLine(policy);
      return policy;
    }
    return {
      found: requireBoolean(record.found, `${path}.found`),
      readFully: requireBoolean(record.readFully, `${path}.readFully`),
      applied: requireBoolean(record.applied, `${path}.applied`),
      status: requireEnum(record.status, AGENTS_POLICY_STATUSES, `${path}.status`),
      summary: requireReportText(record.summary, `${path}.summary`),
    };
  }

  function parseRegressionProvenanceCandidate(
    value: unknown,
    path: string,
  ): RegressionProvenanceCandidate | null {
    if (value === null) return null;
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, REGRESSION_PROVENANCE_SCHEMA_KEYS, path);
    return {
      repo: requireSingleLineString(record.repo, `${path}.repo`),
      pullRequestNumber: requireInteger(record.pullRequestNumber, `${path}.pullRequestNumber`),
      pullRequestUrl: requireSingleLineString(record.pullRequestUrl, `${path}.pullRequestUrl`),
      mergeCommitSha: requireSingleLineString(record.mergeCommitSha, `${path}.mergeCommitSha`),
      sourcePath: requireSingleLineString(record.sourcePath, `${path}.sourcePath`),
      sourceLine: requireInteger(record.sourceLine, `${path}.sourceLine`),
    };
  }

  function parseRegressionAssessment(value: unknown, path: string): RegressionAssessment | null {
    if (value === null) return null;
    const record = requireRecord(value, path);
    rejectUnexpectedKeys(record, REGRESSION_ASSESSMENT_SCHEMA_KEYS, path);
    const confidence = requireEnum(
      record.confidence,
      REGRESSION_ASSESSMENT_CONFIDENCES,
      `${path}.confidence`,
    ) as RegressionAssessment["confidence"];
    const supportingEvidence = requireEnumArray(
      record.supportingEvidence,
      REGRESSION_SUPPORTING_EVIDENCE,
      `${path}.supportingEvidence`,
    ) as RegressionAssessment["supportingEvidence"];
    if (
      supportingEvidence.length === 0 ||
      supportingEvidence.length > 3 ||
      new Set(supportingEvidence).size !== supportingEvidence.length ||
      (confidence === "probable" && supportingEvidence.length < 2)
    ) {
      throw new Error(`${path} has insufficient or duplicate supporting evidence`);
    }
    return { confidence, supportingEvidence };
  }

  function requireEnum<T extends string>(value: unknown, allowed: Set<T>, path: string): T {
    if (typeof value === "string" && allowed.has(value as T)) return value as T;
    throw new Error(`${path} has invalid value`);
  }

  // Model output must fill every schema field, name an owner and keep its fields
  // consistent (merge-risk options, maintainer owner, label justifications). An invalid
  // root-cause cluster becomes the empty cluster. A stored review record also holds
  // decisions that the host built or changed (failed and oversized reviews, apply
  // promotions). Those skip the model rules, but any invalid field fails.
  function parseDecisionFields(
    value: unknown,
    item: RootCauseNormalizationItem | undefined,
    source: "model" | "stored",
  ): Decision {
    const input = requireRecord(value, "decision");
    const modelKind = source === "model" ? item?.kind : undefined;
    const record: Record<string, unknown> = modelKind
      ? { ...input, ...MODEL_DECISION_DEFAULTS[modelKind] }
      : input;
    if (
      modelKind === "issue" &&
      (record.nextStep === undefined || Array.isArray(record.nextStep))
    ) {
      record.nextStep = { kind: "none", text: "" };
    }
    rejectUnexpectedKeys(record, DECISION_SCHEMA_KEYS, "decision");
    const optional = <
      K extends
        | "fixedRelease"
        | "fixedSha"
        | "fixedAt"
        | "regressionAssessment"
        | "regressionProvenance",
    >(
      key: K,
      parse: (value: unknown, path: string) => Decision[K],
    ) =>
      (source === "stored" && record[key] === undefined
        ? {}
        : { [key]: parse(record[key], `decision.${key}`) }) as Pick<Decision, K>;
    const evidence = Array.isArray(record.evidence)
      ? record.evidence.map((entry, index) => parseEvidence(entry, `decision.evidence[${index}]`))
      : (() => {
          throw new Error("decision.evidence must be an array");
        })();
    const likelyOwners = Array.isArray(record.likelyOwners)
      ? record.likelyOwners.map((entry, index) =>
          parseLikelyOwner(entry, `decision.likelyOwners[${index}]`, source),
        )
      : (() => {
          throw new Error("decision.likelyOwners must be an array");
        })();
    if (source === "model" && likelyOwners.length === 0) {
      throw new Error("decision.likelyOwners must not be empty");
    }
    const reviewFindings = Array.isArray(record.reviewFindings)
      ? record.reviewFindings.map((entry, index) =>
          parseReviewFinding(entry, `decision.reviewFindings[${index}]`),
        )
      : (() => {
          throw new Error("decision.reviewFindings must be an array");
        })();
    const maintainerDecision = parseMaintainerDecision(
      record.maintainerDecision,
      "decision.maintainerDecision",
      source,
    );
    const productReview = parseProductReview(record.productReview, "decision.productReview");
    const provenance = parseProvenance(record.provenance, "decision.provenance");
    const testingReview = parseTestingReview(
      record.testingReview,
      "decision.testingReview",
      source,
    );
    const realBehaviorProof = parseRealBehaviorProof(
      record.realBehaviorProof,
      "decision.realBehaviorProof",
    );
    // A close, a PR not worth its cost and an exempt author get no proof work, so no handoff.
    const handedOff =
      source === "model" &&
      record.decision !== "close" &&
      productReview?.worthIt !== "no" &&
      owesContributorProof(item, realBehaviorProof.summary) &&
      ["missing", "mock_only", "insufficient"].includes(realBehaviorProof.status) &&
      !realBehaviorProof.needsContributorAction;
    if (handedOff) {
      assertSupportedProofHandoff(record.realBehaviorProof, "decision.realBehaviorProof");
    }
    const nextStep =
      record.nextStep === undefined
        ? undefined
        : parseNextStep(
            modelKind === "pull_request"
              ? assignMaintainerProof(record.nextStep, handedOff)
              : record.nextStep,
            "decision.nextStep",
            source === "stored" || modelKind === "pull_request" ? "combined" : "legacy",
          );
    const decision: Decision = {
      decision: requireEnum(record.decision, DECISIONS, "decision.decision"),
      closeReason: requireEnum(record.closeReason, ALL_REASONS, "decision.closeReason"),
      confidence: requireEnum(record.confidence, CONFIDENCES, "decision.confidence"),
      summary: requireReportText(record.summary, "decision.summary"),
      changeSummary: requireReportText(record.changeSummary, "decision.changeSummary"),
      changeExample: parseChangeExample(record.changeExample, "decision.changeExample"),
      systemContext: requireReportText(record.systemContext, "decision.systemContext"),
      architectureDiagram: sanitizeArchitectureDiagram(
        requireString(record.architectureDiagram, "decision.architectureDiagram"),
      ),
      evidence,
      likelyOwners,
      risks: requireReportTextArray(record.risks, "decision.risks"),
      bestSolution: requireReportText(record.bestSolution, "decision.bestSolution"),
      maintainerDecision: {
        ...maintainerDecision,
        question: neutralizeOwnedSectionSpoofing(maintainerDecision.question),
        rationale: neutralizeOwnedSectionSpoofing(maintainerDecision.rationale),
        options: maintainerDecision.options.map((option) => ({
          ...option,
          title: neutralizeOwnedSectionSpoofing(option.title),
          body: neutralizeOwnedSectionSpoofing(option.body),
        })),
        likelyOwner: {
          ...maintainerDecision.likelyOwner,
          person: neutralizeOwnedSectionSpoofing(maintainerDecision.likelyOwner.person),
          reason: neutralizeOwnedSectionSpoofing(maintainerDecision.likelyOwner.reason),
        },
      },
      triagePriority: requireEnum(
        record.triagePriority,
        TRIAGE_PRIORITIES,
        "decision.triagePriority",
      ),
      impactLabels: requireImpactLabels(record.impactLabels),
      mergeRiskLabels: requireMergeRiskLabels(record.mergeRiskLabels),
      maturityLabels: requireMaturityLabels(record.maturityLabels),
      mergeRiskOptions: requireMergeRiskOptions(record.mergeRiskOptions),
      reviewMetrics: requireReviewMetrics(record.reviewMetrics),
      labelJustifications: requireLabelJustifications(record.labelJustifications).filter(
        (entry) => !modelKind || modelReviewLabelApplies(modelKind, entry.label),
      ),
      itemCategory: requireEnum(record.itemCategory, ITEM_CATEGORIES, "decision.itemCategory"),
      reproductionStatus: requireEnum(
        record.reproductionStatus,
        REPRODUCTION_STATUSES,
        "decision.reproductionStatus",
      ),
      reproductionConfidence: requireEnum(
        record.reproductionConfidence,
        CONFIDENCES,
        "decision.reproductionConfidence",
      ),
      requiresNewFeature: requireBoolean(record.requiresNewFeature, "decision.requiresNewFeature"),
      requiresNewConfigOption: requireBoolean(
        record.requiresNewConfigOption,
        "decision.requiresNewConfigOption",
      ),
      requiresProductDecision: requireBoolean(
        record.requiresProductDecision,
        "decision.requiresProductDecision",
      ),
      reproductionAssessment: requireReportText(
        record.reproductionAssessment,
        "decision.reproductionAssessment",
      ),
      solutionAssessment: requireReportText(
        record.solutionAssessment,
        "decision.solutionAssessment",
      ),
      implementationComplexity: requireEnum(
        record.implementationComplexity,
        IMPLEMENTATION_COMPLEXITIES,
        "decision.implementationComplexity",
      ),
      autoImplementationCandidate: requireEnum(
        record.autoImplementationCandidate,
        AUTO_IMPLEMENTATION_CANDIDATES,
        "decision.autoImplementationCandidate",
      ),
      rootCauseCluster:
        source === "model"
          ? parseRootCauseClusterOrDefault(
              record.rootCauseCluster,
              "decision.rootCauseCluster",
              item,
            )
          : parseRootCauseCluster(record.rootCauseCluster, "decision.rootCauseCluster", item),
      agentsPolicyStatus: parseAgentsPolicyStatus(
        record.agentsPolicyStatus,
        "decision.agentsPolicyStatus",
        source,
      ),
      productReview,
      provenance,
      testingReview,
      reviewFindings,
      securityReview: parseSecurityReview(record.securityReview, "decision.securityReview"),
      realBehaviorProof,
      prRating: parsePrRating(record.prRating, "decision.prRating"),
      featureShowcase: parseFeatureShowcase(record.featureShowcase, "decision.featureShowcase"),
      overallCorrectness: requireEnum(
        record.overallCorrectness,
        OVERALL_CORRECTNESS_VALUES,
        "decision.overallCorrectness",
      ),
      overallConfidenceScore: requireConfidenceScore(
        record.overallConfidenceScore,
        "decision.overallConfidenceScore",
      ),
      ...(record.incidentalDocsPages === undefined
        ? {}
        : {
            incidentalDocsPages: requireSingleLineStringArray(
              record.incidentalDocsPages,
              "decision.incidentalDocsPages",
            ),
          }),
      ...optional("fixedRelease", requireNullableSingleLineString),
      ...optional("fixedSha", requireNullableSingleLineString),
      ...optional("fixedAt", requireNullableSingleLineString),
      ...optional("regressionAssessment", parseRegressionAssessment),
      ...optional("regressionProvenance", parseRegressionProvenanceCandidate),
      closeComment: requireReportText(record.closeComment, "decision.closeComment"),
      workCandidate: requireEnum(record.workCandidate, WORK_CANDIDATES, "decision.workCandidate"),
      workConfidence: requireEnum(record.workConfidence, CONFIDENCES, "decision.workConfidence"),
      workPriority: requireEnum(record.workPriority, CONFIDENCES, "decision.workPriority"),
      workReason: requireReportText(record.workReason, "decision.workReason"),
      ...(nextStep === undefined
        ? {}
        : {
            nextStep: Array.isArray(nextStep)
              ? nextStep.map((step, index) => ({
                  ...step,
                  text: requireReportText(step.text, `decision.nextStep[${index}].text`),
                }))
              : {
                  ...nextStep,
                  text: requireReportText(nextStep.text, "decision.nextStep.text"),
                },
          }),
      workPrompt: requireReportText(record.workPrompt, "decision.workPrompt"),
      workClusterRefs: requireSingleLineStringArray(
        record.workClusterRefs,
        "decision.workClusterRefs",
      ),
      workValidation: requireSingleLineStringArray(
        record.workValidation,
        "decision.workValidation",
      ),
      workLikelyFiles: requireSingleLineStringArray(
        record.workLikelyFiles,
        "decision.workLikelyFiles",
      ),
    };
    if (source === "model") {
      if (decision.decision === "close" && item) {
        const kindError = closeReasonItemKindError(decision.closeReason, item.kind);
        if (kindError) throw new Error(`decision.closeReason: ${kindError}`);
      }
      validateMergeRiskOptions(decision);
      validateMaintainerDecisionOwner(decision);
      validateLabelJustifications(decision);
    }
    return decision;
  }

  function parseDecision(value: unknown, item?: RootCauseNormalizationItem): Decision {
    return parseDecisionFields(value, item, "model");
  }

  /** Parses the schema fields of a decision from a stored review record. */
  function parseStoredDecisionFields(value: unknown, item: RootCauseNormalizationItem): Decision {
    return parseDecisionFields(value, item, "stored");
  }

  return {
    defaultRootCauseCluster,
    parseDecision,
    parseStoredDecisionFields,
    parseGitHubItemRef,
    parseLabelJustification,
    parseMergeRiskOption,
    parseRootCauseCluster,
    selectedReviewLabels,
  };
}

/** Parser for model review output: it neutralizes owned report headings in free text. */
export const reviewDecisionParser = createDecisionParser({
  neutralizeOwnedSectionSpoofing,
  sanitizeArchitectureDiagram,
});
export function parseGitHubItemRef(value: string, path: string): ParsedGitHubItemRef {
  const match = value.match(
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(issues|pull)\/([1-9][0-9]*)$/,
  );
  if (!match) throw new Error(`${path} must be a full GitHub issue or pull request URL`);
  const repo = normalizeRepo(`${match[1]}/${match[2]}`);
  const kind = match[3] === "pull" ? "pull_request" : "issue";
  const number = Number(match[4]);
  return {
    repo,
    kind,
    number,
    url: `https://github.com/${repo}/${kind === "pull_request" ? "pull" : "issues"}/${number}`,
  };
}
