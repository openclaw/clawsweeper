import type { PromptGitMetadata } from "./clawsweeper-types.js";
import { sha256 } from "./content-hash.js";
import {
  APPROVED_SYNTHETIC_VALUES,
  REVIEWED_WORKFLOW_PAIR,
} from "./agent-input-scan-approved-values.js";
import { TRUFFLEHOG_VERSION } from "./review-tool-bootstrap.js";
import { resolveGitObjectMetadata } from "./agent-input-scan-git-metadata.js";

export type ScanSourceRole = "base" | "head" | "index" | "tree" | "worktree";

export interface ScanSourceReference {
  source: string;
  mode: string;
  revision: string;
  role: ScanSourceRole;
}

export type ScanInputOrigin =
  | {
      kind: "prompt";
      gitMetadata?: PromptGitMetadata;
      isTrustedHistoryOid?: (oid: string) => boolean;
    }
  | { kind: "schema" }
  | {
      kind: "additional";
      derivedFrom?: readonly { raw: string; normalized: string }[];
    }
  | { kind: "raw_diff"; from: string; to: string }
  | { kind: "patch" | "metadata_proof"; from: string; to: string }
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
      reason: "finding_not_reviewed" | "material_not_reviewed" | "metadata_mismatch";
      findingCount: number;
      findingIndex: number;
      detectorType: number | null;
      decoder: "PLAIN" | "HTML" | "ESCAPED_UNICODE" | "OTHER";
      verified: boolean | null;
      scannerLine: number | null;
      material?: ScanMaterialDiagnostic;
    };

export interface ScanClassificationNotice {
  classification: "git_object_id" | "redacted_git_ref" | "approved_value" | "already_on_base";
  detector: string;
  findings: { blob: string; scannerLine: number; decoder: string; occurrences: number }[];
}

interface RefusedScan {
  kind: "refused";
  reason: "scanner_failed" | "findings";
  diagnostic: ScanRefusalDiagnostic;
}

type ClassifiedScan =
  | { kind: "classified"; notices: ScanClassificationNotice[] }
  | {
      kind: "masked_proof_required";
      notices: ScanClassificationNotice[];
      proofInputs: ReadonlyMap<string, Buffer>;
      redactedPrompt: Buffer | undefined;
    };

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
        if (endpoints.has(this) && (key === "ref" || key === "defaultBranch"))
          gitMetadata.refs.push(JSON.stringify(value).slice(1, -1));
        else if (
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

function exactStringRecord(value: unknown, keys: readonly string[]): boolean {
  const record = object(value);
  return (
    record !== undefined &&
    Object.keys(record).sort().join("\0") === [...keys].sort().join("\0") &&
    keys.every((key) => typeof record[key] === "string" && record[key].length > 0)
  );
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

// A reserved/local hostname is not evidence that the credential is synthetic:
// JDBC properties can name a different destination, and loopback can proxy a
// real database. Admit only complete values already reviewed as synthetic.
function isApprovedSyntheticValue(finding: Record<string, unknown>): boolean {
  if (
    finding.SourceType !== 15 ||
    finding.Verified !== false ||
    !(
      (finding.DetectorType === 938 && finding.VerificationError === undefined) ||
      (typeof finding.VerificationError === "string" && !!finding.VerificationError)
    ) ||
    finding.StructuredData !== null ||
    typeof finding.Raw !== "string" ||
    typeof finding.RawV2 !== "string"
  )
    return false;
  const raw = finding.Raw;
  const rawV2 = finding.RawV2;
  const rawDigest = sha256(raw);
  const rawV2Digest = sha256(rawV2);
  if (
    !APPROVED_SYNTHETIC_VALUES.some(
      ([type, name, decoders, expectedRaw, expectedRawV2]) =>
        finding.DetectorType === type &&
        finding.DetectorName === name &&
        decoders.includes(String(finding.DecoderName)) &&
        rawDigest === expectedRaw &&
        rawV2Digest === expectedRawV2,
    )
  )
    return false;
  const parts = object(finding.SecretParts);
  switch (finding.DetectorType) {
    case 17: {
      try {
        const uri = new URL(rawV2);
        const authority = /^[^:]+:\/\/([^/?#]*)/.exec(rawV2)?.[1];
        return (
          finding.ExtraData === null &&
          parts !== undefined &&
          Object.keys(parts).sort().join("\0") === "host\0password\0username" &&
          parts!.host === authority?.slice(authority.lastIndexOf("@") + 1) &&
          parts!.username === decodeURIComponent(uri.username) &&
          parts!.password === uri.password
        );
      } catch {
        return false;
      }
    }
    case 10:
      return (
        rawV2 === "" &&
        exactStringRecord(parts, ["connection_string"]) &&
        parts!.connection_string === raw &&
        finding.ExtraData === null &&
        finding.VerificationError === "missing host or password in connection string"
      );
    case 895:
    case 899:
      return (
        rawV2 === "" &&
        exactStringRecord(parts, ["key"]) &&
        parts!.key === raw &&
        (finding.DetectorType === 899
          ? finding.ExtraData === null
          : exactStringRecord(finding.ExtraData, [
              "database",
              "host",
              "rotation_guide",
              "username",
            ]))
      );
    case 938:
      return (
        rawV2 === "" &&
        exactStringRecord(parts, ["key"]) &&
        parts!.key === raw &&
        finding.ExtraData === null
      );
    default:
      return false;
  }
}

// The base repository already holds these exact bytes, so review may read them. Every
// staged copy must sit at a path whose base blob holds it at least as often; a copy,
// a new path, the prompt or a diff header still refuses. Each normalized line holding the
// value must come from its own source line that already held it, so a decoded copy refuses.
function isAlreadyOnBase(
  finding: Record<string, unknown>,
  staged: StagedScanInput,
  inputs: ReadonlyMap<string, StagedScanInput>,
): boolean {
  if (
    finding.SourceType !== 15 ||
    finding.Verified !== false ||
    !["PLAIN", "HTML", "ESCAPED_UNICODE"].includes(String(finding.DecoderName))
  )
    return false;
  const parts = finding.DetectorType === 924 ? object(finding.SecretParts) : undefined;
  const pin = parts?.secret;
  // This detector concatenates two source values in RawV2; only translate the reviewed pair.
  const workflow =
    finding.DetectorType === 924 &&
    finding.DetectorName === "GitHubOauth2" &&
    finding.DecoderName === "PLAIN" &&
    finding.VerificationError === undefined &&
    finding.StructuredData === null &&
    exactStringRecord(parts, ["id", "secret"]) &&
    parts?.id === finding.Raw &&
    exactStringRecord(finding.ExtraData, ["rotation_guide"]) &&
    object(finding.ExtraData)?.rotation_guide ===
      "https://howtorotate.com/docs/tutorials/github/" &&
    typeof pin === "string" &&
    pin.length === 40 &&
    finding.RawV2 === String(finding.Raw) + pin &&
    sha256(finding.RawV2) === REVIEWED_WORKFLOW_PAIR.rawV2Sha256;
  const path = workflow && staged.kind === "blob" && staged.references[0]?.source;
  const inputsAtRange = [...inputs.values()];
  const range =
    workflow &&
    path &&
    inputsAtRange.find(
      (input) =>
        input.kind === "patch" && input.bytes?.includes(`\n--- a/${path}\n+++ b/${path}\n@@ `),
    );
  if (workflow && (!range || range.kind !== "patch")) return false;
  const values = workflow
    ? [
        finding.Raw,
        pin,
        '"' + REVIEWED_WORKFLOW_PAIR.referencePrefix + pin + '"',
        REVIEWED_WORKFLOW_PAIR.declaration,
      ]
    : [finding.Raw, finding.RawV2];
  const literals = values.flatMap((value) =>
    typeof value === "string" && value ? [Buffer.from(value)] : [],
  );
  return (
    literals.length > 0 &&
    literals.every((literal) => {
      if (!staged.bytes?.includes(literal)) return false;
      const positions = (bytes: Buffer) => {
        const found: number[] = [];
        for (
          let at = bytes.indexOf(literal);
          at !== -1;
          at = bytes.indexOf(literal, at + literal.length)
        )
          found.push(at);
        return found;
      };
      const base = new Map<string, number>();
      for (const input of inputsAtRange)
        if (input.kind === "blob" && input.bytes)
          for (const ref of input.references)
            if (ref.role === "base") base.set(ref.source, positions(input.bytes).length);
      const roles = workflow ? new Set<ScanSourceRole>() : undefined;
      const covered = inputsAtRange.every((input) => {
        const bytes = input.bytes;
        if (!bytes?.includes(literal)) return !workflow || !!bytes;
        if (input.kind === "blob" || input.kind === "worktree") {
          const count = positions(bytes).length;
          if (roles && range && range.kind === "patch") {
            const ref = input.references[0];
            if (
              input.kind !== "blob" ||
              input.references.length !== 1 ||
              !ref ||
              ref.source !== path ||
              ref.mode !== "100644" ||
              (ref.role !== "base" && ref.role !== "head") ||
              ref.revision !== (ref.role === "base" ? range.from : range.to) ||
              roles.has(ref.role) ||
              count !== base.get(ref.source) ||
              (literal !== literals[0] && count !== 1)
            )
              return false;
            roles.add(ref.role);
            return true;
          }
          return (
            input.references.length > 0 &&
            input.references.every((ref) => count <= (base.get(ref.source) ?? 0))
          );
        }
        if (input.kind === "additional" && input.derivedFrom) {
          const value = literal.toString();
          const count = (text: string) => text.split(value).length - 1;
          const sources = input.derivedFrom
            .filter((line) => count(line.raw) >= count(line.normalized))
            .map((line) => line.normalized);
          return bytes
            .toString()
            .split("\n")
            .every((line) => {
              if (!line.includes(value)) return true;
              const at = sources.indexOf(line);
              if (at === -1) return false;
              sources.splice(at, 1);
              return true;
            });
        }
        if (workflow || (input.kind !== "patch" && input.kind !== "metadata_proof")) return false;
        const text = Buffer.concat([Buffer.from("\n"), bytes]);
        return positions(text).every((at) => {
          const section = text.lastIndexOf("\ndiff --git a/", at);
          const lineStart = text.lastIndexOf(10, at) + 1;
          const header = /^diff --git a\/(.+) b\/\1\n/.exec(
            text.subarray(section + 1, text.indexOf(10, section + 1) + 1).toString(),
          );
          return (
            section >= 0 &&
            text.lastIndexOf("\n@@ ", at) > section &&
            " +-".includes(String.fromCharCode(text[lineStart]!)) &&
            !!header &&
            (base.get(header[1]!) ?? 0) > 0
          );
        });
      });
      return covered && (!roles || roles.size === 2);
    })
  );
}

// The redaction test supplies one synthetic URI and expects its masked form.
// Include the complete lines so a query option discarded by Postgres normalization
// cannot be part of the text removed for the independent native scan.
const postgresRedactionPath = "src/logging/redact.test.ts";
const postgresRedactionLines = [
  { indent: "      ", password: "secret" },
  { indent: "        ", password: "***" },
].map(({ indent, password }) => {
  const uri = ["postgres", `secret:${password}@db.example.test`].join("://");
  return { raw: `${uri}:5432`, line: Buffer.from(`\n${indent}"${uri}/openclaw",\n`) };
});

const loggingRedactionFixture = {
  path: postgresRedactionPath,
  lines: postgresRedactionLines,
  witnesses: postgresRedactionLines.map(({ line }) => line),
  database: "openclaw",
  host: "db.example.test:5432",
  username: "secret",
};
const statusRedactionAuthority = ["postgres", "fixture:secret@host"].join("://");
const statusRedactionLine = Buffer.from(
  `\n        postgres: { connection: "${statusRedactionAuthority}/database" },\n`,
);
const statusRedactionFixture = {
  path: "src/commands/status-overview-rows.test.ts",
  lines: [{ raw: statusRedactionAuthority + ":5432", line: statusRedactionLine }],
  witnesses: [statusRedactionLine, Buffer.from('\n  expect(database).not.toContain("secret");\n')],
  database: "database",
  host: "host:5432",
  username: "fixture",
};

const crabboxDocsAuthority = ["postgresql", "crabbox:password@db.example.com"].join("://");
const crabboxDocsExample = {
  raw: crabboxDocsAuthority + ":5432",
  line: Buffer.from(
    "\nDATABASE_URL='" +
      crabboxDocsAuthority +
      "/crabbox?sslmode=verify-full&sslrootcert=/run/secrets/postgres-ca.pem' \\\n",
  ),
};

function isPostgresRedactionBlob(
  input: StagedScanInput,
  path: string,
  witnesses: readonly Buffer[],
): input is StagedScanInput & { kind: "blob"; bytes: Buffer } {
  const bytes = input.bytes;
  return (
    input.kind === "blob" &&
    bytes !== undefined &&
    input.references.length > 0 &&
    input.references.every(
      (ref) =>
        ref.source === path &&
        ref.mode === "100644" &&
        (ref.role === "base" || ref.role === "head"),
    ) &&
    witnesses.every((line) => bytes.includes(line))
  );
}

// Bind this section of the host-generated, full-index diff to its two staged
// endpoints. Hunk content carries a prefix, including lines that quote a diff.
function postgresRedactionPatch(
  bytes: Buffer,
  range: { from: string; to: string },
  inputs: ReadonlyMap<string, StagedScanInput>,
  removed = false,
  fixture = loggingRedactionFixture,
) {
  const path = removed ? "docs/operations.md" : fixture.path;
  const blobs = [...inputs.values()].filter((input) =>
    isPostgresRedactionBlob(
      input,
      path,
      removed || fixture === statusRedactionFixture ? [] : fixture.witnesses,
    ),
  );
  const blobAt = (role: "base" | "head", revision: string) =>
    blobs.find((blob) =>
      blob.references.some((ref) => ref.role === role && ref.revision === revision),
    );
  const base = blobAt("base", range.from);
  const head = blobAt("head", range.to);
  if (!base || !head) return undefined;
  if (removed && head.bytes.includes(crabboxDocsAuthority)) return undefined;
  if (
    !removed &&
    ![base, head].some((blob) => fixture.witnesses.every((line) => blob.bytes.includes(line)))
  )
    return undefined;
  const header = Buffer.from(
    `diff --git a/${path} b/${path}\nindex ${base.id}..${head.id} 100644\n--- a/${path}\n+++ b/${path}\n@@ `,
  );
  const start = bytes.indexOf(header);
  if (start < 0 || (start > 0 && bytes[start - 1] !== 10)) return undefined;
  const offset = start + header.length;
  const next = bytes.indexOf("\ndiff --git ", offset);
  const section = bytes.subarray(offset, next === -1 ? undefined : next + 1);
  return { bytes, section, offset, base };
}

type PostgresFixtureScope = { bytes: Buffer; section: Buffer; offset: number };

function maskPostgresFixture(
  finding: Record<string, unknown>,
  file: string,
  input: StagedScanInput,
  inputs: ReadonlyMap<string, StagedScanInput>,
  proofInputs: Map<string, Buffer>,
  crabboxRemoval: boolean,
): boolean {
  const removed = crabboxRemoval && finding.Raw === crabboxDocsExample.raw;
  const fixture =
    finding.Raw === statusRedactionFixture.lines[0]!.raw
      ? statusRedactionFixture
      : loggingRedactionFixture;
  const parts = object(finding.SecretParts);
  const extra = object(finding.ExtraData);
  if (
    !input.bytes ||
    finding.SourceType !== 15 ||
    finding.DetectorName !== "Postgres" ||
    !["PLAIN", "HTML", "ESCAPED_UNICODE"].includes(String(finding.DecoderName)) ||
    finding.Verified !== false ||
    typeof finding.VerificationError !== "string" ||
    !finding.VerificationError ||
    finding.StructuredData !== null ||
    finding.Redacted !== "" ||
    (!removed && !fixture.lines.some(({ raw }) => finding.Raw === raw)) ||
    finding.RawV2 !== finding.Raw ||
    !exactStringRecord(parts, ["connection_string"]) ||
    parts?.connection_string !== finding.Raw ||
    !exactStringRecord(extra, ["database", "host", "sslmode", "username"]) ||
    extra?.database !== (removed ? "crabbox" : fixture.database) ||
    extra.host !== (removed ? "db.example.com:5432" : fixture.host) ||
    extra.sslmode !== (removed ? "verify-full" : "<unset>") ||
    extra.username !== (removed ? "crabbox" : fixture.username)
  )
    return false;
  const lines = removed ? [crabboxDocsExample] : fixture.lines;
  const mask = (name: string, scope: PostgresFixtureScope, prefixes: string[]) =>
    maskPostgresFixtureLines(scope, lines, prefixes, finding.Raw, proofInputs.get(name));
  if (removed) {
    const patch = [...inputs].find(([, staged]) => staged.kind === "patch");
    if (patch?.[1].kind !== "patch" || !patch[1].bytes) return false;
    const [patchFile, range] = patch;
    const scope = postgresRedactionPatch(patch[1].bytes, range, inputs, true);
    if (!scope) return false;
    const baseFile = [...inputs].find(([, staged]) => staged === scope.base)?.[0];
    if (!baseFile || (file !== patchFile && file !== baseFile)) return false;
    // Replay both witnesses even if native finding deduplication reports only one.
    const bytes = scope.base.bytes;
    const base = mask(baseFile, { bytes, section: bytes, offset: 0 }, [""]);
    const diff = mask(patchFile, scope, ["-"]);
    if (!base || !diff) return false;
    proofInputs.set(baseFile, base);
    proofInputs.set(patchFile, diff);
    return [...inputs].every(([name, staged]) => {
      const remaining = proofInputs.get(name) ?? staged.bytes;
      return remaining && !remaining.includes(crabboxDocsAuthority);
    });
  }
  const patch = input.kind === "patch";
  const scope = patch
    ? postgresRedactionPatch(input.bytes, input, inputs, false, fixture)
    : isPostgresRedactionBlob(input, fixture.path, fixture.witnesses) && {
        bytes: input.bytes,
        section: input.bytes,
        offset: 0,
      };
  if (!scope) return false;
  const masked = mask(file, scope, patch ? [" ", "+", "-"] : [""]);
  if (!masked) return false;
  proofInputs.set(file, masked);
  return true;
}

function maskPostgresFixtureLines(
  { bytes, section, offset }: PostgresFixtureScope,
  lines: typeof postgresRedactionLines,
  prefixes: string[],
  match: unknown,
  previous: Buffer | undefined,
): Buffer | undefined {
  const masked = previous ?? Buffer.from(bytes);
  let witnessed = false;
  for (const { raw, line } of lines) {
    for (const prefix of prefixes) {
      const completeLine = prefix
        ? Buffer.concat([Buffer.from("\n" + prefix), line.subarray(1)])
        : line;
      const index = section.indexOf(completeLine);
      if (index < 0) continue;
      const start = offset + index;
      masked.fill("_", start + 1 + prefix.length, start + completeLine.length - 1);
      if (match === raw) witnessed = true;
    }
  }
  return witnessed ? masked : undefined;
}

/** Classify a complete native scan. Any finding not explained here refuses. */
export function classifyScan(
  status: number,
  stdout: Buffer,
  stderr: Buffer,
  inputs: ReadonlyMap<string, StagedScanInput>,
  trustBase = false,
  repository?: string,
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
  return classifyFindings(findings, inputs, trustBase, repository);
}

function renderedPromptToken(
  prompt: Extract<StagedScanInput, { kind: "prompt" }>,
  raw: string,
  inputs: ReadonlyMap<string, StagedScanInput>,
): "oid" | "ref" | undefined {
  if (!prompt.bytes || !prompt.gitMetadata) return undefined;
  const { oids, refs, historyOids } = prompt.gitMetadata;
  const historyOccurrences = historyOids?.filter((oid) => oid === raw).length ?? 0;
  const oidCount =
    oids.filter((oid) => oid === raw).length +
    (historyOccurrences && prompt.isTrustedHistoryOid?.(raw) ? historyOccurrences : 0);
  const expected = oidCount + refs.reduce((count, ref) => count + ref.split(raw).length - 1, 0);
  if (!expected) return undefined;
  const literal = Buffer.from(raw);
  // Native deduplication may report only the prompt even if PR content contains another copy.
  if (
    [...inputs.values()].some(
      (input) => !input.bytes || (input !== prompt && input.bytes.includes(literal)),
    )
  )
    return undefined;
  let observed = 0;
  for (
    let at = prompt.bytes.indexOf(literal);
    at !== -1;
    at = prompt.bytes.indexOf(literal, at + 1)
  )
    if (++observed > expected) return undefined;
  return observed === expected ? (oidCount ? "oid" : "ref") : undefined;
}

function classifyFindings(
  findings: Record<string, unknown>[],
  inputs: ReadonlyMap<string, StagedScanInput>,
  trustBase: boolean,
  repository: string | undefined,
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
  const objectWitnesses = new Map<string, "oid" | "ref">();
  const proofInputs = new Map<string, Buffer>();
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
    if (typeof file !== "string" || !staged || scannerLine === null)
      return refuse("metadata_mismatch");
    const decoder = String(finding.DecoderName);

    if (isApprovedSyntheticValue(finding)) {
      record("approved_value", String(finding.DetectorName), staged.id, scannerLine, decoder);
      continue;
    }

    if (trustBase && isAlreadyOnBase(finding, staged, inputs)) {
      record("already_on_base", String(finding.DetectorName), staged.id, scannerLine, decoder);
      continue;
    }

    if (finding.DetectorType === 968) {
      if (
        !maskPostgresFixture(
          finding,
          file,
          staged,
          inputs,
          proofInputs,
          trustBase && repository === "openclaw/crabbox",
        )
      )
        return refuse("finding_not_reviewed");
      record("approved_value", "Postgres", staged.id, scannerLine, decoder);
      continue;
    }

    const { DetectorType: type, DetectorName: detector, VerificationError: error } = finding;
    const globalKey = type === 58 && detector === "CloudflareGlobalApiKey";
    const token =
      (type === 418 && detector === "Deepgram") ||
      (type === 100 && detector === "CloudflareApiToken");
    if (
      ((globalKey || token) && (staged.kind === "patch" || staged.kind === "raw_diff")) ||
      (token && staged.kind === "prompt")
    ) {
      const raw = finding.Raw;
      const parts = object(finding.SecretParts);
      if (
        typeof raw !== "string" ||
        !raw ||
        (staged.kind === "raw_diff" && scannerLine !== 1) ||
        finding.SourceType !== 15 ||
        finding.Verified !== false ||
        finding.ExtraData !== null ||
        finding.StructuredData !== null ||
        parts?.key !== raw ||
        (error !== undefined && (typeof error !== "string" || !error))
      )
        return refuse("metadata_mismatch");
      // Bind this decoded finding to a proven index line before replaying the whole patch.
      const htmlPatch = type === 418 && staged.kind === "patch" && decoder === "HTML";
      if (globalKey) {
        if (
          !error ||
          (decoder !== "PLAIN" && decoder !== "HTML") ||
          !exactStringRecord(parts, ["key", "email"]) ||
          finding.RawV2 !== raw + parts.email ||
          finding.Redacted !== parts.email
        )
          return refuse("metadata_mismatch");
      } else if (
        (decoder !== "PLAIN" && !(staged.kind === "prompt" && decoder === "HTML") && !htmlPatch) ||
        !(type === 418 ? /^[a-z0-9]{40}$/ : /^[A-Za-z0-9_-]{40}$/).test(raw) ||
        !exactStringRecord(parts, ["key"]) ||
        finding.RawV2 !== "" ||
        finding.Redacted !== ""
      )
        return refuse("metadata_mismatch");
      const witnessKey = JSON.stringify([file, raw, htmlPatch ? scannerLine : null]);
      let witness = objectWitnesses.get(witnessKey);
      if (!witness) {
        if (staged.kind === "prompt") witness = renderedPromptToken(staged, raw, inputs);
        else if (
          resolveGitObjectMetadata(staged, raw, inputs)?.some(
            ({ patchLine }) => !htmlPatch || patchLine === scannerLine,
          )
        )
          witness = "oid";
        if (!witness) return refuse("material_not_reviewed");
        objectWitnesses.set(witnessKey, witness);
      }
      // Mask only proven metadata in the replay; preserve the complete primary input.
      const proof = proofInputs.get(file) ?? Buffer.from(staged.bytes!);
      // A ref is contributor-chosen, not proof that its token is public. Never send it to the model.
      const redact = witness === "ref";
      if (redact) redactedPrompt ??= Buffer.from(staged.bytes!);
      const literal = Buffer.from(raw);
      // Unlike underscores, spaces cannot themselves match a Cloudflare API token.
      for (
        let offset = staged.bytes!.indexOf(literal);
        offset !== -1;
        offset = staged.bytes!.indexOf(literal, offset + literal.length)
      ) {
        proof.fill(" ", offset, offset + literal.length);
        if (redact) redactedPrompt!.fill(" ", offset, offset + literal.length);
      }
      proofInputs.set(file, proof);
      record(
        redact ? "redacted_git_ref" : "git_object_id",
        detector,
        staged.id,
        scannerLine,
        decoder,
      );
      continue;
    }

    return refuse("finding_not_reviewed");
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
  return proofInputs.size
    ? { kind: "masked_proof_required", notices, proofInputs, redactedPrompt }
    : { kind: "classified", notices };
}
