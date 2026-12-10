import assert from "node:assert/strict";
import test from "node:test";
import { classifyScan, type StagedScanInput } from "../dist/agent-input-scan-classifier.js";
import { TRUFFLEHOG_VERSION } from "../dist/review-tool-bootstrap.js";

const blobFile = "/private/scanner/blob";
const promptFile = "/private/scanner/prompt";
// A basic-auth URL on a reserved host, as in a test that lists unsupported URLs.
const fixtureUrl = ["https://fixture-user", "fixture-pass@forge.example/items/1"].join(":");
const headSha = "c0ffee".repeat(6) + "c0ff";

function finding(overrides: Record<string, unknown> = {}) {
  return {
    SourceType: 15,
    SourceMetadata: { Data: { Filesystem: { file: blobFile, line: 1 } } },
    DetectorType: 17,
    DetectorName: "URI",
    DecoderName: "PLAIN",
    Verified: false,
    VerificationError: "lookup host: no such host",
    Raw: fixtureUrl,
    RawV2: fixtureUrl,
    ...overrides,
  };
}

function inputs(prompt: string) {
  return new Map<string, StagedScanInput>([
    [
      promptFile,
      {
        kind: "prompt",
        id: "prompt",
        bytes: Buffer.from(prompt),
        gitMetadata: { oids: [headSha] },
      },
    ],
    [
      blobFile,
      {
        kind: "blob",
        id: "a".repeat(40),
        bytes: Buffer.from(`export const unsupported = ["${fixtureUrl}"];\n`),
        references: [{ source: "urls.test.ts", mode: "100644", revision: headSha, role: "head" }],
      },
    ],
  ]);
}

function classify(
  findings: Record<string, unknown>[],
  staged: Map<string, StagedScanInput>,
  { replay = false, log = {} as Record<string, unknown> } = {},
) {
  const verified = findings.filter((row) => row.Verified === true).length;
  const completion = {
    level: "info-0",
    logger: "trufflehog",
    msg: "finished scanning",
    trufflehog_version: TRUFFLEHOG_VERSION,
    chunks: 1,
    bytes: 1,
    verified_secrets: verified,
    unverified_secrets: findings.length - verified,
    ...log,
  };
  return classifyScan(
    183,
    Buffer.from(findings.map((row) => JSON.stringify(row)).join("\n") + "\n"),
    Buffer.from(JSON.stringify(completion) + "\n"),
    staged,
    replay,
  );
}

test("an unverified value in reviewed source is admitted and masked wherever the prompt holds it", () => {
  const clean = classify([finding()], inputs("Review the change."));
  assert.deepEqual(clean, {
    kind: "classified",
    notices: [
      {
        classification: "unverified",
        detector: "URI",
        findings: [{ blob: "a".repeat(40), scannerLine: 1, decoder: "PLAIN", occurrences: 1 }],
      },
    ],
    redactedPrompt: undefined,
  });

  const prompt = `Body quotes ${fixtureUrl} twice: ${fixtureUrl}`;
  const quoted = classify([finding()], inputs(prompt));
  assert.equal(quoted.kind, "classified");
  if (quoted.kind !== "classified") return;
  assert.equal(quoted.notices[0]?.classification, "redacted");
  assert.equal(
    quoted.redactedPrompt?.toString(),
    prompt.replaceAll(fixtureUrl, " ".repeat(fixtureUrl.length)),
  );
});

test("unknown verification results are admitted like unverified ones", () => {
  const result = classify([finding({ VerificationError: "dial tcp: i/o timeout" })], inputs(""));
  assert.equal(result.kind, "classified");
});

test("a verified credential refuses wherever it was found", () => {
  for (const file of [blobFile, promptFile]) {
    const result = classify(
      [finding({ Verified: true, SourceMetadata: { Data: { Filesystem: { file, line: 1 } } } })],
      inputs(fixtureUrl),
    );
    assert.equal(result.kind, "refused");
    if (result.kind !== "refused") continue;
    assert.equal(result.reason, "findings");
    assert.equal(
      result.diagnostic.kind === "unclassified_finding" && result.diagnostic.reason,
      "verified_credential",
    );
  }
  // One verified finding refuses even beside admitted ones.
  assert.equal(classify([finding(), finding({ Verified: true })], inputs("")).kind, "refused");
});

test("host-rendered Git object IDs stay in the prompt", () => {
  const prompt = `head: ${headSha}`;
  const result = classify(
    [
      finding({
        DetectorType: 418,
        DetectorName: "Deepgram",
        Raw: headSha,
        RawV2: "",
        SourceMetadata: { Data: { Filesystem: { file: promptFile, line: 1 } } },
      }),
    ],
    inputs(prompt),
  );
  assert.equal(result.kind, "classified");
  if (result.kind !== "classified") return;
  assert.equal(result.redactedPrompt, undefined);
  assert.equal(result.notices[0]?.classification, "git_object_id");
});

test("a replay of the masked prompt refuses any remaining finding except rendered IDs", () => {
  const result = classify([finding()], inputs("masked"), { replay: true });
  assert.equal(
    result.kind === "refused" &&
      result.diagnostic.kind === "unclassified_finding" &&
      result.diagnostic.reason,
    "prompt_not_redacted",
  );
  const id = finding({ Raw: headSha, RawV2: "" });
  assert.equal(classify([id], inputs(""), { replay: true }).kind, "classified");
});

test("unattributed findings and incomplete native scans still refuse", () => {
  for (const change of [
    { SourceMetadata: { Data: { Filesystem: { file: "/elsewhere", line: 1 } } } },
    { SourceMetadata: { Data: { Filesystem: { file: blobFile, line: 0 } } } },
    { Verified: "false" },
  ]) {
    const result = classify([finding(change)], inputs(""));
    assert.equal(
      result.kind === "refused" &&
        result.diagnostic.kind === "unclassified_finding" &&
        result.diagnostic.reason,
      "metadata_mismatch",
      JSON.stringify(change),
    );
  }
  for (const log of [{ error: "detector failed" }, { msg: "started scanning" }, { chunks: 0 }]) {
    const result = classify([finding()], inputs(""), { log });
    assert.equal(result.kind === "refused" && result.reason, "scanner_failed", JSON.stringify(log));
  }
});
