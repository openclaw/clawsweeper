import type { PromptGitMetadata } from "./clawsweeper-types.js";
import { sha256 } from "./content-hash.js";
import { TRUFFLEHOG_VERSION } from "./review-tool-bootstrap.js";

export type ScanSourceRole = "base" | "head" | "index" | "tree" | "worktree";

export interface ScanSourceReference {
  source: string;
  mode: string;
  revision: string;
  role: ScanSourceRole;
}

export type ScanInputOrigin =
  | { kind: "prompt"; gitMetadata?: PromptGitMetadata }
  | { kind: "schema" | "additional" }
  | { kind: "raw_diff" | "patch"; from: string; to: string }
  | { kind: "worktree" | "blob"; references: readonly ScanSourceReference[] };

export type StagedScanInput = ScanInputOrigin & { id: string; bytes?: Buffer };

interface ScanMaterialDiagnostic {
  kind: ScanInputOrigin["kind"];
  id: string;
  from?: string;
  to?: string;
  referenceCount?: number;
  references?: { revision: string; pathSha256: string; mode: string; role: ScanSourceRole }[];
}

export type ScanRefusalDiagnostic =
  | {
      kind: "native_contract";
      reason:
        | "invalid_stdout"
        | "invalid_stderr"
        | "scan_error"
        | "incomplete_scan"
        | "completion_mismatch"
        | "unexpected_exit";
    }
  | {
      kind: "unclassified_finding";
      reason: "verified_credential" | "prompt_not_redacted" | "metadata_mismatch";
      findingCount: number;
      findingIndex: number;
      detectorType: number | null;
      decoder: "PLAIN" | "HTML" | "ESCAPED_UNICODE" | "OTHER";
      verified: boolean | null;
      scannerLine: number | null;
      material?: ScanMaterialDiagnostic;
    };

export interface ScanClassificationNotice {
  classification: "git_object_id" | "redacted" | "unverified";
  detector: string;
  findings: { blob: string; scannerLine: number; decoder: string; occurrences: number }[];
}

interface RefusedScan {
  kind: "refused";
  reason: "scanner_failed" | "findings";
  diagnostic: ScanRefusalDiagnostic;
}

interface ClassifiedScan {
  kind: "classified";
  notices: ScanClassificationNotice[];
  // The staged prompt with every unverified value it contains replaced by spaces.
  redactedPrompt: Buffer | undefined;
}

/**
 * Serialize prompt context. Source patches are scanned with their committed
 * provenance; copying them into prompt text loses that attribution, so only
 * their identities are kept.
 */
export function serializeReviewContext(
  context: object,
  sourcePatchRecords: readonly unknown[] = [],
  gitMetadata?: PromptGitMetadata,
  evidenceRecords: readonly unknown[] = [],
): string {
  const sourceRecords = new Set(sourcePatchRecords);
  const pull = object("pullRequest" in context ? context.pullRequest : null);
  const headSha = object(pull?.head)?.sha;
  const comments = "comments" in context && Array.isArray(context.comments) ? context.comments : [];
  const endpoints = new Set([pull?.head, pull?.base]);
  const linkedEndpoints = new Set(
    ("relatedItems" in context && Array.isArray(context.relatedItems) ? context.relatedItems : [])
      .map((item) => object(object(item)?.pullRequest))
      .flatMap((linked) => [linked?.head, linked?.base]),
  );
  const previous = object(
    "previousClawSweeperReview" in context ? context.previousClawSweeperReview : null,
  );
  const indexedCommits = new Set([
    ...("pullCommits" in context && Array.isArray(context.pullCommits) ? context.pullCommits : []),
    object(previous?.coverage)?.completedCycle,
    ...(Array.isArray(previous?.earlierReviewCycles) ? previous.earlierReviewCycles : []),
  ]);
  const timeline = new Set(
    "timeline" in context && Array.isArray(context.timeline) ? context.timeline : [],
  );
  const oidRecords = new Set([...endpoints, pull, ...evidenceRecords]);
  const parents = new Set(evidenceRecords.map((record) => object(record)?.parents));
  return JSON.stringify(
    context,
    function (this: unknown, key: string, value: unknown) {
      if (sourceRecords.has(this) && (key === "patch" || key === "patchComplete")) return undefined;
      if (
        this === previous &&
        key === "summary" &&
        previous?.status === "stale review; fresh review needed."
      )
        return undefined;
      // Navigation references can name commits outside the pinned review endpoints.
      if (
        ((key === "sha" && (linkedEndpoints.has(this) || indexedCommits.has(this))) ||
          (key === "reviewedSha" && this === previous) ||
          (key === "commitId" && timeline.has(this))) &&
        typeof value === "string" &&
        /^[a-f0-9]{40}$/.test(value)
      )
        return value.slice(0, 12);
      if (gitMetadata && typeof value === "string") {
        if (
          parents.has(this) ||
          (oidRecords.has(this) &&
            /^(sha|fromSha|toSha|fetchedMainSha|baseSha|mergeCommitSha|commitId)$/.test(key))
        )
          gitMetadata.oids.push(value);
        else if (
          key === "body" &&
          comments.includes(this) &&
          object(this)?.author === "github-actions[bot]" &&
          value.startsWith("<!-- openclaw:security-sensitive-guard -->\n")
        ) {
          // Count only the guard's pinned revision. Extra copies in its prose still block review.
          const revision = /^(?:Current revision|(?:- )?Current SHA): `([0-9a-f]{40})`$/m.exec(
            value,
          )?.[1];
          if (revision && revision === headSha) gitMetadata.oids.push(revision);
        }
      }
      return value;
    },
    2,
  );
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function records(bytes: Buffer): Record<string, unknown>[] | undefined {
  try {
    if (!bytes.length) return [];
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.endsWith("\n")) return undefined;
    return text
      .slice(0, -1)
      .split("\n")
      .map((line) => {
        const value = object(JSON.parse(line));
        if (!value) throw new Error("invalid scanner object");
        return value;
      });
  } catch {
    // Parser errors can contain credential-shaped input; retain only a closed reason.
    return undefined;
  }
}

function materialDiagnostic(input: StagedScanInput): ScanMaterialDiagnostic {
  // Only host-staged identities leave the scanner boundary. Bound reference
  // fanout and hash paths; raw finding values and provider strings never leave.
  return {
    kind: input.kind,
    id: input.id,
    ...("from" in input ? { from: input.from, to: input.to } : {}),
    ...("references" in input
      ? {
          referenceCount: input.references.length,
          references: input.references.slice(0, 4).map(({ source, mode, revision, role }) => ({
            revision,
            pathSha256: sha256(source),
            mode,
            role,
          })),
        }
      : {}),
  };
}

/**
 * Classify a complete native scan. Only a credential TruffleHog verified as live
 * refuses. Unknown and unverified findings are admitted: every exact value is
 * masked from the host-rendered prompt, and the caller scans the masked prompt
 * again with `replay`, where any finding other than a rendered Git object ID
 * refuses. Repository bytes the agent reads from its checkout cannot be masked
 * and are admitted as found.
 */
export function classifyScan(
  status: number,
  stdout: Buffer,
  stderr: Buffer,
  inputs: ReadonlyMap<string, StagedScanInput>,
  replay = false,
): ClassifiedScan | RefusedScan {
  const nativeFailure = (
    reason: Extract<ScanRefusalDiagnostic, { kind: "native_contract" }>["reason"],
  ): RefusedScan => ({
    kind: "refused",
    reason: "scanner_failed",
    diagnostic: { kind: "native_contract", reason },
  });
  if (status !== 183 && (status !== 0 || stdout.length)) return nativeFailure("unexpected_exit");
  const findings = records(stdout);
  if (!findings || (status === 183 && !findings.length)) return nativeFailure("invalid_stdout");
  const logs = records(stderr);
  if (!logs) return nativeFailure("invalid_stderr");
  // TruffleHog can log detector failures and still exit 183. Its exit status
  // alone therefore cannot establish that all detectors finished successfully.
  if (
    logs.some(
      (entry) =>
        entry.level !== "info-0" ||
        typeof entry.logger !== "string" ||
        typeof entry.msg !== "string" ||
        entry.error !== undefined ||
        entry.errors !== undefined,
    )
  )
    return nativeFailure("scan_error");
  const completion = logs.at(-1)!;
  if (
    logs.filter((entry) => entry.msg === "finished scanning").length !== 1 ||
    completion?.logger !== "trufflehog" ||
    completion.msg !== "finished scanning"
  )
    return nativeFailure("incomplete_scan");
  const verifiedCount = findings.filter((finding) => finding.Verified === true).length;
  if (
    completion.trufflehog_version !== TRUFFLEHOG_VERSION ||
    typeof completion.chunks !== "number" ||
    !Number.isSafeInteger(completion.chunks) ||
    completion.chunks <= 0 ||
    typeof completion.bytes !== "number" ||
    !Number.isSafeInteger(completion.bytes) ||
    completion.bytes <= 0 ||
    completion.verified_secrets !== verifiedCount ||
    completion.unverified_secrets !== findings.length - verifiedCount
  )
    return nativeFailure("completion_mismatch");
  return classifyFindings(findings, inputs, replay);
}

function classifyFindings(
  findings: Record<string, unknown>[],
  inputs: ReadonlyMap<string, StagedScanInput>,
  replay: boolean,
): ClassifiedScan | RefusedScan {
  const groups = new Map<
    string,
    {
      classification: ScanClassificationNotice["classification"];
      detector: string;
      findings: Map<string, ScanClassificationNotice["findings"][number]>;
    }
  >();
  const record = (
    classification: ScanClassificationNotice["classification"],
    detector: string,
    blob: string,
    scannerLine: number,
    decoder: string,
  ) => {
    const key = `${classification}:${detector}`;
    const group = groups.get(key) ?? { classification, detector, findings: new Map() };
    const findingKey = `${blob}:${scannerLine}:${decoder}`;
    const occurrences = (group.findings.get(findingKey)?.occurrences ?? 0) + 1;
    group.findings.set(findingKey, { blob, scannerLine, decoder, occurrences });
    groups.set(key, group);
  };
  const prompt = [...inputs.values()].find((input) => input.kind === "prompt");
  const promptBytes = prompt?.bytes;
  const metadata = prompt?.kind === "prompt" ? prompt.gitMetadata : undefined;
  // Host-fetched commit and blob IDs are hash outputs: no one can choose one to equal
  // a credential. Keep the pinned IDs readable instead of masking them.
  const renderedOids = new Set([...(metadata?.oids ?? []), ...(metadata?.historyOids ?? [])]);
  let redactedPrompt: Buffer | undefined;
  for (const [findingIndex, finding] of findings.entries()) {
    const source = object(object(object(finding.SourceMetadata)?.Data)?.Filesystem);
    const file = source?.file;
    const staged = typeof file === "string" ? inputs.get(file) : undefined;
    const scannerLine =
      typeof source?.line === "number" && Number.isSafeInteger(source.line) && source.line > 0
        ? source.line
        : null;
    const refuse = (
      reason: Extract<ScanRefusalDiagnostic, { kind: "unclassified_finding" }>["reason"],
    ): RefusedScan => ({
      kind: "refused",
      reason: "findings",
      diagnostic: {
        kind: "unclassified_finding",
        reason,
        findingCount: findings.length,
        findingIndex,
        detectorType:
          typeof finding.DetectorType === "number" &&
          Number.isInteger(finding.DetectorType) &&
          finding.DetectorType >= 0 &&
          finding.DetectorType <= 2_147_483_647
            ? finding.DetectorType
            : null,
        decoder:
          finding.DecoderName === "PLAIN" ||
          finding.DecoderName === "HTML" ||
          finding.DecoderName === "ESCAPED_UNICODE"
            ? finding.DecoderName
            : "OTHER",
        verified: typeof finding.Verified === "boolean" ? finding.Verified : null,
        scannerLine,
        ...(staged ? { material: materialDiagnostic(staged) } : {}),
      },
    });
    if (
      typeof file !== "string" ||
      !staged ||
      scannerLine === null ||
      typeof finding.Verified !== "boolean"
    )
      return refuse("metadata_mismatch");
    if (finding.Verified) return refuse("verified_credential");
    const detector = String(finding.DetectorName);
    const decoder = String(finding.DecoderName);
    if (typeof finding.Raw === "string" && renderedOids.has(finding.Raw)) {
      record("git_object_id", detector, staged.id, scannerLine, decoder);
      continue;
    }
    // A value the masking could not remove, such as an encoded copy, is still in the prompt.
    if (replay) return refuse("prompt_not_redacted");
    let masked = false;
    for (const value of [finding.Raw, finding.RawV2]) {
      if (typeof value !== "string" || !value || !promptBytes) continue;
      const literal = Buffer.from(value);
      for (
        let at = promptBytes.indexOf(literal);
        at !== -1;
        at = promptBytes.indexOf(literal, at + literal.length)
      ) {
        redactedPrompt ??= Buffer.from(promptBytes);
        redactedPrompt.fill(" ", at, at + literal.length);
        masked = true;
      }
    }
    record(masked ? "redacted" : "unverified", detector, staged.id, scannerLine, decoder);
  }
  const notices = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => ({
      classification: group.classification,
      detector: group.detector,
      findings: [...group.findings.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => value),
    }));
  return { kind: "classified", notices, redactedPrompt };
}
