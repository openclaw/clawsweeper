import { stripTypeScriptTypes } from "node:module";
import { parse, type Node, type AnyNode } from "acorn";
import { ancestor } from "acorn-walk";
import { sha256 } from "./content-hash.js";
import { APPROVED_SYNTHETIC_VALUES } from "./agent-input-scan-approved-values.js";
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
  | { kind: "prompt" | "schema" | "additional" }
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
  classification: "git_object_id" | "approved_value" | "already_on_base";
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
    };

/**
 * Serialize prompt context. Source patches are scanned with their committed
 * provenance; copying them into prompt text loses that attribution, so only
 * their identities are kept.
 */
export function serializeReviewContext(
  context: object,
  sourcePatchRecords: readonly unknown[] = [],
): string {
  const sourceRecords = new Set(sourcePatchRecords);
  return JSON.stringify(
    context,
    function (this: unknown, key: string, value: unknown) {
      if (sourceRecords.has(this) && (key === "patch" || key === "patchComplete")) return undefined;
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
// a new path, a decoded form, the prompt or a diff header still refuses.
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
  const literals = [finding.Raw, finding.RawV2].flatMap((value) =>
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
      for (const input of inputs.values())
        if (input.kind === "blob" && input.bytes)
          for (const ref of input.references)
            if (ref.role === "base") base.set(ref.source, positions(input.bytes).length);
      return [...inputs.values()].every((input) => {
        const bytes = input.bytes;
        if (!bytes?.includes(literal)) return true;
        if (input.kind === "blob" || input.kind === "worktree") {
          const count = positions(bytes).length;
          return (
            input.references.length > 0 &&
            input.references.every((ref) => count <= (base.get(ref.source) ?? 0))
          );
        }
        if (input.kind !== "patch" && input.kind !== "metadata_proof") return false;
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
    })
  );
}

// Bind the declaration and string literal in the same code block, not a comment,
// template, or an unrelated function containing spelling that looks like code.
function publicPairDeclaration(bytes: Buffer, path: string, reference: string, id: string) {
  if (bytes.length > 2 * 1024 * 1024 || !/\.[cm]?[jt]s$/.test(path)) return;
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const js = path.endsWith("ts") ? stripTypeScriptTypes(source) : source;
    let pinScope: Node | undefined;
    const declarations: { scope: Node; line: number; text: string }[] = [];
    const scope = (parents: AnyNode[]) =>
      parents.findLast((parent) => parent.type === "BlockStatement" || parent.type === "Program");
    ancestor(parse(js, { ecmaVersion: "latest", sourceType: "module", locations: true }), {
      Literal(node, _, parents) {
        if (
          node.value === reference &&
          (node.raw === JSON.stringify(reference) || node.raw === "'" + reference + "'")
        )
          pinScope = scope(parents);
      },
      VariableDeclarator(node, _, parents) {
        const block = scope(parents);
        if (
          block &&
          parents.at(-3) === block &&
          node.id.type === "Identifier" &&
          node.id.name === id &&
          node.id.loc &&
          node.init?.type === "CallExpression"
        ) {
          declarations.push({
            scope: block,
            line: node.id.loc.start.line,
            text: source.slice(node.start, node.end),
          });
        }
      },
    });
    const matches = declarations.filter((decl) => decl.scope === pinScope);
    return matches.length === 1 ? matches[0] : undefined;
  } catch {
    return;
  }
}

// The native detector pairs every candidate ID and secret in its chunk. Its RawV2
// is their concatenation, not a literal in the source. Never look up candidate secrets.
function maskPublicWorkflowPin(
  finding: Record<string, unknown>,
  staged: StagedScanInput,
  inputs: ReadonlyMap<string, StagedScanInput>,
  scannerLine: number,
  publicPins: ReadonlySet<string>,
  previous: Buffer | undefined,
): Buffer | undefined {
  const id = finding.Raw;
  const parts = object(finding.SecretParts);
  if (
    finding.DetectorName !== "GitHubOauth2" ||
    finding.SourceType !== 15 ||
    finding.DecoderName !== "PLAIN" ||
    finding.Verified !== false ||
    finding.VerificationError !== undefined ||
    finding.StructuredData !== null ||
    !exactStringRecord(parts, ["id", "secret"]) ||
    typeof id !== "string" ||
    !/^[A-Za-z][A-Za-z0-9]{19}$/.test(id) ||
    parts?.id !== id ||
    typeof parts.secret !== "string" ||
    !/^[a-f0-9]{40}$/.test(parts.secret) ||
    finding.RawV2 !== id + parts.secret ||
    !exactStringRecord(finding.ExtraData, ["rotation_guide"]) ||
    object(finding.ExtraData)?.rotation_guide !== "https://howtorotate.com/docs/tutorials/github/"
  )
    return undefined;
  const pin = parts.secret;
  const references = [...publicPins].filter(
    (ref) => ref.endsWith("@" + pin) && staged.bytes?.includes(ref),
  );
  if (references.length !== 1) return;
  const reference = references[0]!;
  let originalDeclaration: string | undefined;
  const witnesses = [...inputs.values()].filter(
    (input) => input.bytes?.includes(id) || input.bytes?.includes(pin),
  );
  // A patch mentioning either part (including copies, moves and edits), another
  // input, or ambiguous blob ownership is not an unchanged pair at this path.
  if (witnesses.length !== 2 || !witnesses.includes(staged)) return undefined;
  const refs: (ScanSourceReference & { blob: string })[] = [];
  for (const input of witnesses) {
    const bytes = input.bytes!;
    const ref = input.kind === "blob" && input.references.length === 1 && input.references[0];
    if (
      !ref ||
      ref.mode !== "100644" ||
      bytes.indexOf(pin) < 0 ||
      bytes.indexOf(pin) !== bytes.lastIndexOf(pin)
    )
      return;
    const decl = publicPairDeclaration(bytes, ref.source, reference, id);
    if (
      !decl ||
      (input === staged && decl.line !== scannerLine) ||
      (originalDeclaration !== undefined && originalDeclaration !== decl.text)
    )
      return;
    originalDeclaration = decl.text;
    refs.push({ ...ref, blob: input.id });
  }
  const base = refs.find((ref) => ref.role === "base");
  const head = refs.find((ref) => ref.role === "head");
  if (!base || !head || base.source !== head.source) return undefined;
  if (
    ![...inputs.values()].some(
      (input) =>
        input.kind === "patch" &&
        input.bytes &&
        input.from === base.revision &&
        input.to === head.revision &&
        textPatchSection(input.bytes, base.source, base.blob, head.blob),
    )
  )
    return undefined;
  const masked = previous ?? Buffer.from(staged.bytes!);
  const offset = staged.bytes!.indexOf(pin);
  masked.fill(" ", offset, offset + pin.length);
  return masked;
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

function isPostgresRedactionBlob(
  input: StagedScanInput,
): input is StagedScanInput & { kind: "blob"; bytes: Buffer } {
  const bytes = input.bytes;
  return (
    input.kind === "blob" &&
    bytes !== undefined &&
    input.references.length > 0 &&
    input.references.every(
      (ref) =>
        ref.source === postgresRedactionPath &&
        ref.mode === "100644" &&
        (ref.role === "base" || ref.role === "head"),
    ) &&
    postgresRedactionLines.every(({ line }) => bytes.includes(line))
  );
}

// Bind this section of the host-generated, full-index diff to its two staged
// endpoints. Hunk content carries a prefix, including lines that quote a diff.
function postgresRedactionPatch(
  bytes: Buffer,
  range: { from: string; to: string },
  inputs: ReadonlyMap<string, StagedScanInput>,
): { section: Buffer; offset: number } | undefined {
  const blobs = [...inputs.values()].filter(isPostgresRedactionBlob);
  const blobAt = (role: "base" | "head", revision: string) =>
    blobs.find((blob) =>
      blob.references.some((ref) => ref.role === role && ref.revision === revision),
    );
  const base = blobAt("base", range.from);
  const head = blobAt("head", range.to);
  if (!base || !head) return undefined;
  return textPatchSection(bytes, postgresRedactionPath, base.id, head.id);
}

function textPatchSection(bytes: Buffer, path: string, baseId: string, headId: string) {
  const header = Buffer.from(
    `diff --git a/${path} b/${path}\nindex ${baseId}..${headId} 100644\n--- a/${path}\n+++ b/${path}\n@@ `,
  );
  const start = bytes.indexOf(header);
  if (start < 0 || (start > 0 && bytes[start - 1] !== 10)) return undefined;
  const offset = start + header.length;
  const next = bytes.indexOf("\ndiff --git ", offset);
  return { section: bytes.subarray(offset, next === -1 ? undefined : next + 1), offset };
}

function maskPostgresRedactionFixture(
  finding: Record<string, unknown>,
  input: StagedScanInput,
  inputs: ReadonlyMap<string, StagedScanInput>,
  previous: Buffer | undefined,
): Buffer | undefined {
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
    !postgresRedactionLines.some(({ raw }) => finding.Raw === raw) ||
    finding.RawV2 !== finding.Raw ||
    !exactStringRecord(parts, ["connection_string"]) ||
    parts?.connection_string !== finding.Raw ||
    !exactStringRecord(extra, ["database", "host", "sslmode", "username"]) ||
    extra?.database !== "openclaw" ||
    extra.host !== "db.example.test:5432" ||
    extra.sslmode !== "<unset>" ||
    extra.username !== "secret"
  )
    return undefined;
  const patch = input.kind === "patch";
  const scope = patch
    ? postgresRedactionPatch(input.bytes, input, inputs)
    : isPostgresRedactionBlob(input) && { section: input.bytes, offset: 0 };
  if (!scope) return undefined;
  const masked = previous ?? Buffer.from(input.bytes);
  let witnessed = false;
  for (const { raw, line } of postgresRedactionLines) {
    for (const prefix of patch ? [" ", "+", "-"] : [""]) {
      const completeLine = prefix
        ? Buffer.concat([Buffer.from("\n" + prefix), line.subarray(1)])
        : line;
      const index = scope.section.indexOf(completeLine);
      if (index < 0) continue;
      const start = scope.offset + index;
      masked.fill("_", start + 1 + prefix.length, start + completeLine.length - 1);
      if (finding.Raw === raw) witnessed = true;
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
  publicPins?: ReadonlySet<string>,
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
  return classifyFindings(findings, inputs, trustBase, publicPins);
}

function classifyFindings(
  findings: Record<string, unknown>[],
  inputs: ReadonlyMap<string, StagedScanInput>,
  trustBase: boolean,
  publicPins?: ReadonlySet<string>,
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
  const objectWitnesses = new Set<string>();
  const proofInputs = new Map<string, Buffer>();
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

    if (trustBase && publicPins?.size && finding.DetectorType === 924) {
      const masked = maskPublicWorkflowPin(
        finding,
        staged,
        inputs,
        scannerLine,
        publicPins,
        proofInputs.get(file),
      );
      if (!masked) return refuse("finding_not_reviewed");
      proofInputs.set(file, masked);
      record("already_on_base", "GitHubOauth2", staged.id, scannerLine, decoder);
      continue;
    }

    if (trustBase && isAlreadyOnBase(finding, staged, inputs)) {
      record("already_on_base", String(finding.DetectorName), staged.id, scannerLine, decoder);
      continue;
    }

    if (finding.DetectorType === 968) {
      const masked = maskPostgresRedactionFixture(finding, staged, inputs, proofInputs.get(file));
      if (!masked) return refuse("finding_not_reviewed");
      proofInputs.set(file, masked);
      record("approved_value", "Postgres", staged.id, scannerLine, decoder);
      continue;
    }

    const { DetectorType: type, DetectorName: detector, VerificationError: error } = finding;
    const globalKey = type === 58 && detector === "CloudflareGlobalApiKey";
    const token =
      (type === 418 && detector === "Deepgram") ||
      (type === 100 && detector === "CloudflareApiToken");
    if ((globalKey || token) && (staged.kind === "patch" || staged.kind === "raw_diff")) {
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
        decoder !== "PLAIN" ||
        !exactStringRecord(parts, ["key"]) ||
        finding.RawV2 !== "" ||
        finding.Redacted !== ""
      )
        return refuse("metadata_mismatch");
      const witnessKey = `${file}:${raw}`;
      if (!objectWitnesses.has(witnessKey)) {
        if (!resolveGitObjectMetadata(staged, raw, inputs)) return refuse("material_not_reviewed");
        objectWitnesses.add(witnessKey);
      }
      // Only proven metadata fields change in the re-scan input; the original
      // complete patch remains part of the primary native scan.
      const proof = proofInputs.get(file) ?? Buffer.from(staged.bytes!);
      const literal = Buffer.from(raw);
      // Unlike underscores, spaces cannot themselves match a Cloudflare API token.
      for (
        let offset = proof.indexOf(literal);
        offset !== -1;
        offset = proof.indexOf(literal, offset + literal.length)
      )
        proof.fill(" ", offset, offset + literal.length);
      proofInputs.set(file, proof);
      record("git_object_id", detector, staged.id, scannerLine, decoder);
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
    ? { kind: "masked_proof_required", notices, proofInputs }
    : { kind: "classified", notices };
}
