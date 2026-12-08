import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { classifyScan, type StagedScanInput } from "../dist/agent-input-scan-classifier.js";
import { APPROVED_SYNTHETIC_VALUES } from "../dist/agent-input-scan-approved-values.js";
import { TRUFFLEHOG_VERSION } from "../dist/review-tool-bootstrap.js";

const file = "/private/scanner/blob";
const approvedUri = ["https://", "fixture-user:fixture-password@example.invalid"].join("");

function uriFinding(value = approvedUri, overrides: Record<string, unknown> = {}) {
  const url = new URL(value);
  return {
    SourceType: 15,
    SourceMetadata: { Data: { Filesystem: { file, line: 1 } } },
    DetectorType: 17,
    DetectorName: "URI",
    DecoderName: "PLAIN",
    Verified: false,
    VerificationError: "lookup host: no such host",
    Raw: value,
    RawV2: value,
    SecretParts: { host: url.host, username: url.username, password: url.password },
    ExtraData: null,
    StructuredData: null,
    ...overrides,
  };
}

function classify(
  findings: Record<string, unknown>[],
  input?: StagedScanInput | Map<string, StagedScanInput>,
  complete = true,
  trustBase = false,
  repository?: string,
) {
  const verified = findings.filter((finding) => finding.Verified === true).length;
  const log = {
    level: "info-0",
    logger: "trufflehog",
    msg: complete ? "finished scanning" : "started scanning",
    trufflehog_version: TRUFFLEHOG_VERSION,
    chunks: 1,
    bytes: 1,
    verified_secrets: verified,
    unverified_secrets: findings.length - verified,
  };
  return classifyScan(
    183,
    Buffer.from(findings.map((finding) => JSON.stringify(finding)).join("\n") + "\n"),
    Buffer.from(JSON.stringify(log) + "\n"),
    input instanceof Map
      ? input
      : new Map([
          [file, input ?? { kind: "prompt", id: "prompt", bytes: Buffer.from(approvedUri) }],
        ]),
    trustBase,
    repository,
  );
}

test("a reviewed Crabbox docs deletion requires its default-branch range and a masked replay", () => {
  const authority = ["postgresql", "crabbox:password@db.example.com"].join("://");
  const raw = authority + ":5432";
  const uri = authority + "/crabbox?sslmode=verify-full&sslrootcert=/run/secrets/postgres-ca.pem";
  const line = "DATABASE_URL='" + uri + "' \\";
  const replacement = "DATABASE_URL='<your PostgreSQL connection URL>' \\";
  const path = "docs/operations.md";
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const blob = (role: "base" | "head", revision: string, content: string): StagedScanInput => {
    const bytes = Buffer.from(content);
    const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return {
      kind: "blob",
      id,
      bytes,
      references: [{ source: path, mode: "100644", role, revision }],
    };
  };
  const base = blob("base", from, `before\n${line}\nafter\n`);
  const inputs = (content: string, hunk: string) => {
    const head = blob("head", to, `before\n${content}\nafter\n`);
    const patch: StagedScanInput = {
      kind: "patch",
      id: "1",
      from,
      to,
      bytes: Buffer.from(
        `diff --git a/${path} b/${path}\nindex ${base.id}..${head.id} 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@\n before\n${hunk}\n after\n`,
      ),
    };
    return new Map([
      ["/private/base", base],
      ["/private/head", head],
      [file, patch],
    ]);
  };
  const finding = uriFinding(approvedUri, {
    DetectorType: 968,
    DetectorName: "Postgres",
    Raw: raw,
    RawV2: raw,
    Redacted: "",
    SecretParts: { connection_string: raw },
    ExtraData: {
      database: "crabbox",
      host: "db.example.com:5432",
      sslmode: "verify-full",
      username: "crabbox",
    },
  });
  const exact = inputs(replacement, `-${line}\n+${replacement}`);
  const result = classify([finding], exact, true, true, "openclaw/crabbox");
  assert.equal(result.kind, "masked_proof_required");
  assert.equal(result.proofInputs.size, 2);
  for (const [name, masked] of result.proofInputs) {
    assert.equal(
      masked.toString(),
      exact.get(name)?.bytes?.toString().replace(line, "_".repeat(line.length)),
    );
  }
  assert.equal(classify([finding], exact, true, true, "other/crabbox").kind, "refused");
  assert.equal(classify([finding], exact, true, false, "openclaw/crabbox").kind, "refused");
  for (const otherLine of [line, line.replace(uri, uri + "&password=unreviewed")]) {
    const copied = inputs(
      otherLine + "\n" + replacement,
      `-${line}\n+${otherLine}\n+${replacement}`,
    );
    assert.equal(classify([finding], copied, true, true, "openclaw/crabbox").kind, "refused");
  }
  const retained = inputs(line + "\nnew line", ` ${line}\n+new line`);
  assert.equal(classify([finding], retained, true, true, "openclaw/crabbox").kind, "refused");
});

test("reviewed synthetic values survive surrounding edits and material changes", () => {
  const materials: StagedScanInput[] = [
    ...(["prompt", "schema", "additional"] as const).map((kind) => ({ kind, id: kind })),
    { kind: "blob", id: "blob", references: [] },
    { kind: "worktree", id: "worktree", references: [] },
    ...(["patch", "raw_diff", "metadata_proof"] as const).map((kind) => ({
      kind,
      id: kind,
      from: "a".repeat(40),
      to: "b".repeat(40),
    })),
  ];
  for (const material of materials) {
    for (const prefix of ["", "// unrelated edit\n"]) {
      const result = classify([uriFinding()], {
        ...material,
        bytes: Buffer.from(prefix + approvedUri),
      });
      assert.equal(result.kind, "classified", material.kind);
      if (result.kind !== "classified") throw new Error("expected approved value");
      assert.equal(result.notices[0]?.classification, "approved_value");
      assert.equal(JSON.stringify(result).includes("fixture-password"), false);
    }
  }
});

test("reviewed push relay fixture keeps exact native values across surrounding edits", () => {
  const raw = ["https", "://", "user", ":", "pass", "@", "relay.example.com"].join("");
  const value = raw + "/path";
  for (const decoder of ["PLAIN", "HTML", "ESCAPED_UNICODE"]) {
    const finding = uriFinding(value, { Raw: raw, DecoderName: decoder });
    for (const prefix of ["", "// unrelated edit\n"]) {
      const result = classify([finding], {
        kind: "prompt",
        id: "prompt",
        bytes: Buffer.from(prefix + value),
      });
      assert.equal(result.kind, "classified", decoder);
      assert.equal(JSON.stringify(result).includes(raw), false);
    }
    for (const override of [
      { Raw: raw + "x" },
      { RawV2: value + "x" },
      { Verified: true },
      { DetectorType: 10 },
      { DetectorName: "Other" },
      { DecoderName: "BASE64" },
      { VerificationError: "" },
      { SourceType: 0 },
      { StructuredData: {} },
      { SecretParts: { ...finding.SecretParts, password: "changed" } },
      { ExtraData: {} },
    ])
      assert.equal(classify([{ ...finding, ...override }]).kind, "refused");
    assert.equal(classify([finding], undefined, false).kind, "refused");
    assert.equal(classify([finding, uriFinding(value + "x", { Raw: raw })]).kind, "refused");
  }
});

test("ClawRouter bootstrap rejection fixture retains its exact native pair", () => {
  const raw = ["https://", "fixture-user:fixture-password@invalid.example"].join("");
  const value = raw + "/path";
  const finding = uriFinding(value, { Raw: raw });
  for (const input of [
    { kind: "blob", id: "blob", references: [], bytes: Buffer.from(value) },
    {
      kind: "patch",
      id: "patch",
      from: "a".repeat(40),
      to: "b".repeat(40),
      bytes: Buffer.from("+ " + value),
    },
  ] satisfies StagedScanInput[]) {
    const result = classify([finding], input);
    assert.equal(result.kind, "classified");
    assert.equal(JSON.stringify(result).includes("fixture-password"), false);
  }
  for (const override of [
    { Raw: raw + "x" },
    { RawV2: value + "x" },
    { Verified: true },
    { DetectorType: 10 },
    { DetectorName: "Other" },
    { DecoderName: "HTML" },
    { VerificationError: "" },
    { SourceType: 0 },
    { StructuredData: {} },
    { SecretParts: { ...finding.SecretParts, password: "changed" } },
    { ExtraData: {} },
  ])
    assert.equal(classify([{ ...finding, ...override }]).kind, "refused");
  assert.equal(classify([finding], undefined, false).kind, "refused");
  assert.equal(classify([finding, uriFinding(value + "x", { Raw: raw })]).kind, "refused");
});

test("ClawRouter MiniMax music rejection fixture retains its exact native pair", () => {
  // The negative test supplies one synthetic credentialed audio_url and asserts
  // preparation rejects it before egress. The native pair truncates at "/a", and
  // the pinned scanner binds it to PLAIN and, intermittently, ESCAPED_UNICODE.
  const raw = ["https://", "user:synthetic@media.example"].join("");
  const value = raw + "/a";
  const finding = uriFinding(value, { Raw: raw });
  for (const decoder of ["PLAIN", "ESCAPED_UNICODE"]) {
    const observed = { ...finding, DecoderName: decoder };
    for (const input of [
      { kind: "blob", id: "blob", references: [], bytes: Buffer.from(value + ".mp3") },
      {
        kind: "patch",
        id: "patch",
        from: "a".repeat(40),
        to: "b".repeat(40),
        bytes: Buffer.from("- " + value + ".mp3"),
      },
    ] satisfies StagedScanInput[]) {
      const result = classify([observed], input);
      assert.equal(result.kind, "classified");
      assert.equal(JSON.stringify(result).includes("synthetic"), false);
    }
  }
  for (const override of [
    { Raw: raw + "x" },
    { RawV2: value + "x" },
    { Verified: true },
    { DetectorType: 10 },
    { DetectorName: "Other" },
    { DecoderName: "HTML" },
    { DecoderName: "BASE64" },
    { VerificationError: "" },
    { SourceType: 0 },
    { StructuredData: {} },
    { SecretParts: { ...finding.SecretParts, password: "changed" } },
    { ExtraData: {} },
  ])
    assert.equal(classify([{ ...finding, ...override }]).kind, "refused");
  assert.equal(classify([finding], undefined, false).kind, "refused");
  assert.equal(classify([finding, uriFinding(value + "x", { Raw: raw })]).kind, "refused");
});

test("Crabbox's Git remote fixture is classified in a deleted patch line", () => {
  const raw = ["https://", "runner:token@example.test"].join("");
  // TruffleHog captures the path through /repo in the .git URL.
  const finding = uriFinding(raw + "/repo", { Raw: raw });
  const patch: StagedScanInput = {
    kind: "patch",
    id: "patch",
    from: "a".repeat(40),
    to: "b".repeat(40),
    bytes: Buffer.from(`-\t\t{remote: "${raw}/repo.git", want: true},\n`),
  };
  assert.equal(classify([finding], patch).kind, "classified");
  assert.equal(classify([{ ...finding, Verified: true }], patch).kind, "refused");
});

test("reviewed password-only URI findings retain empty usernames", () => {
  for (const [raw, suffix] of [
    [["https://:", "example-password@status.example"].join(""), ""],
    [["https://:", "empty-username-password-1234567890@api.example.test"].join(""), "/v1"],
  ]) {
    const value = raw + suffix;
    const finding = uriFinding(value, { Raw: raw });
    assert.equal(classify([finding]).kind, "classified");
    assert.equal(classify([{ ...finding, Verified: true }]).kind, "refused");
    assert.equal(
      classify([{ ...finding, SecretParts: { ...finding.SecretParts, username: "changed" } }]).kind,
      "refused",
    );
  }
});

test("reviewed Privacy UUID retains its native absent verification error", () => {
  const uuid = ["870bbc5d", "0aaf", "4193", "8191", "61ef581c1bf1"].join("-");
  const finding = uriFinding(approvedUri, {
    DetectorType: 938,
    DetectorName: "Privacy",
    VerificationError: undefined,
    Raw: uuid,
    RawV2: "",
    SecretParts: { key: uuid },
  });
  assert.equal(classify([finding]).kind, "classified");
  for (const override of [
    { Verified: true },
    { VerificationError: null },
    { VerificationError: "" },
    { Raw: uuid.slice(0, -1) + "2" },
    { SecretParts: { key: uuid + "2" } },
    { ExtraData: {} },
  ])
    assert.equal(classify([{ ...finding, ...override }]).kind, "refused");
  assert.equal(
    classify([uriFinding(approvedUri, { VerificationError: undefined })]).kind,
    "refused",
  );
});

test("arbitrary credentials never qualify by reserved or loopback hostname", () => {
  for (const host of [
    "db.example.test",
    "proxy.example",
    "db.invalid",
    "app.localhost",
    "localhost",
    "example.com",
    "example.net",
    "example.org",
    "127.0.0.1",
    "127.10.20.30:9222",
    "[::1]:8080",
    "db.company.internal",
    "example.com.attacker.net",
  ]) {
    const value = ["https://", "review-user:unreviewed-password@", host].join("");
    assert.equal(classify([uriFinding(value)]).kind, "refused", host);
  }
});

test("JDBC authority tricks and connection target overrides refuse", () => {
  const values = [
    [
      "jdbc:sqlserver",
      "://db.company.internal:1433;user=review_user;password=",
      "synthetic@example.test",
    ].join(""),
    [
      "jdbc:postgresql",
      "://db.example.invalid/app?user=review_user&password=synthetic&",
      "host=db.company.internal",
    ].join(""),
    [
      "jdbc:postgresql",
      "://db.example.invalid/app?user=review_user&password=synthetic&",
      "socketFactory=com.google.cloud.sql.postgres.SocketFactory&cloudSqlInstance=project:region:production",
    ].join(""),
  ];
  for (const raw of values) {
    assert.equal(
      classify([
        uriFinding(approvedUri, {
          DetectorType: 10,
          DetectorName: "JDBC",
          Raw: raw,
          RawV2: "",
          SecretParts: { connection_string: raw },
          ExtraData: { host: "db.company.internal" },
        }),
      ]).kind,
      "refused",
    );
  }
  // Native Postgres findings normalize away hostaddr; even the normalized
  // reserved-host value must refuse without an exact synthetic-value approval.
  const raw = ["postgresql://", "review_user:synthetic@db.example.invalid:5432"].join("");
  assert.equal(
    classify([
      uriFinding(approvedUri, {
        DetectorType: 968,
        DetectorName: "Postgres",
        Raw: raw,
        RawV2: raw,
        SecretParts: { connection_string: raw },
        ExtraData: {
          database: "app",
          host: "db.example.invalid:5432",
          sslmode: "<unset>",
          username: "review_user",
        },
      }),
    ]).kind,
    "refused",
  );
});

test("approved values retain detector, decoder, verification and native-part bindings", () => {
  for (const override of [
    { Verified: true },
    { VerificationError: "" },
    { SourceType: 16 },
    { DetectorType: 2 },
    { DetectorName: "AWS" },
    { DecoderName: "OTHER" },
    { Raw: approvedUri + "/changed" },
    { RawV2: approvedUri + "/changed" },
    {
      SecretParts: {
        host: "elsewhere.invalid",
        username: "fixture-user",
        password: "fixture-password",
      },
    },
    {
      SecretParts: {
        host: "example.invalid",
        username: "fixture-user",
        password: "another-password",
      },
    },
    { ExtraData: { host: "db.company.internal" } },
    { StructuredData: {} },
    { SourceMetadata: { Data: { Filesystem: { file: "/unscanned/file", line: 1 } } } },
  ])
    assert.equal(
      classify([uriFinding(approvedUri, override)]).kind,
      "refused",
      JSON.stringify(override),
    );
  assert.equal(classify([uriFinding()], undefined, false).kind, "refused");
  assert.equal(classify([uriFinding(), uriFinding(approvedUri + "/changed")]).kind, "refused");
  assert.equal(classify([uriFinding(approvedUri, { DecoderName: "HTML" })]).kind, "classified");
});

for (const status of [false, true])
  test(`${status ? "Status" : "Logging"} Postgres redaction requires exact source and a clean masked scan`, () => {
    const authority = status ? "fixture:secret@host" : "secret:secret@db.example.test";
    const raw = ["postgres", authority + ":5432"].join("://");
    const finding = uriFinding(approvedUri, {
      DetectorType: 968,
      DetectorName: "Postgres",
      Raw: raw,
      RawV2: raw,
      Redacted: "",
      SecretParts: { connection_string: raw },
      ExtraData: {
        database: status ? "database" : "openclaw",
        host: status ? "host:5432" : "db.example.test:5432",
        sslmode: "<unset>",
        username: status ? "fixture" : "secret",
      },
    });
    const uri = raw.replace(":5432", status ? "/database" : "/openclaw");
    const assertion = '  expect(database).not.toContain("secret");';
    const fixture = status
      ? `\n        postgres: { connection: "${uri}" },\n${assertion}\n`
      : `\n      "${uri}",\n        "${uri.replace(":secret@", ":***@")}",\n`;
    const ref = {
      source: status ? "src/commands/status-overview-rows.test.ts" : "src/logging/redact.test.ts",
      role: "base",
      mode: "100644",
      revision: "a".repeat(40),
    } as const;
    const blob = {
      kind: "blob",
      id: "b".repeat(40),
      references: [ref],
      bytes: Buffer.from(fixture + uri),
    } as const;
    const result = classify([finding], blob);
    assert.equal(result.kind, "masked_proof_required");
    const remainder = result.proofInputs.get(file)!;
    assert.equal(
      remainder.toString().replace(/_/g, ""),
      (status ? `\n\n${assertion}\n` : "\n\n\n") + uri,
    );
    if (status)
      assert.equal(
        classify([finding], { ...blob, bytes: Buffer.from(fixture.replace(assertion, "")) }).kind,
        "refused",
      );
    // The second scan sees an unattributed remainder, including a second occurrence.
    assert.equal(
      classify([finding], { kind: "additional", id: "2", bytes: remainder }).kind,
      "refused",
    );
    assert.equal(classify([{ ...finding, Verified: true }], blob).kind, "refused");
    assert.equal(
      classify([finding], {
        ...blob,
        bytes: Buffer.from(fixture.replace(uri, uri + "?password=other")),
      }).kind,
      "refused",
    );
    for (const foreign of [
      { source: "other.test.ts" },
      { role: "index" as const },
      { mode: "100755" },
    ])
      assert.equal(
        classify([finding], { ...blob, references: [ref, { ...ref, ...foreign }] }).kind,
        "refused",
      );
  });

test("migrated approvals have distinct, complete detector and native value identities", () => {
  const keys = new Set<string>();
  assert.equal(APPROVED_SYNTHETIC_VALUES.length, 104);
  for (const [type, name, decoders, raw, rawV2] of APPROVED_SYNTHETIC_VALUES) {
    assert.ok([10, 17, 895, 899, 938].includes(type));
    assert.ok(["JDBC", "URI", "MongoDB", "FTP", "Privacy"].includes(name));
    assert.ok(decoders.length > 0);
    assert.equal(new Set(decoders).size, decoders.length);
    assert.ok(
      decoders.every((decoder) => ["PLAIN", "HTML", "BASE64", "ESCAPED_UNICODE"].includes(decoder)),
    );
    assert.match(raw, /^[a-f0-9]{64}$/);
    assert.match(rawV2, /^[a-f0-9]{64}$/);
    const key = `${type}:${name}:${raw}:${rawV2}`;
    assert.equal(keys.has(key), false);
    keys.add(key);
  }
});

test("findings admitted only where the base blob already holds their exact bytes", () => {
  const secret = ["fixture", "base", "token", "7f3a9c"].join("-");
  const blob = (id: string, text: string, source: string, role: "base" | "head") => ({
    kind: "blob" as const,
    id,
    references: [{ source, mode: "100644", revision: role[0]!.repeat(40), role }],
    bytes: Buffer.from(text),
  });
  const patch = `diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n+${secret}\n one\n-${secret}\n`;
  const run = (head: string, extra: StagedScanInput[] = [], overrides = {}) =>
    classify(
      ["/s/head", "/s/patch"].map((file) => ({
        ...uriFinding(),
        SourceMetadata: { Data: { Filesystem: { file, line: 1 } } },
        DetectorType: 8,
        DetectorName: "Github",
        Raw: secret,
        RawV2: "",
        ...overrides,
      })),
      new Map<string, StagedScanInput>([
        ["/s/base", blob("base", `one\n${secret}\n`, "a.ts", "base")],
        ["/s/head", blob("head", head, "a.ts", "head")],
        ["/s/patch", { kind: "patch", id: "patch", from: "1", to: "2", bytes: Buffer.from(patch) }],
        ...extra.map((input) => [`/s/${input.id}`, input] as const),
      ]),
      true,
      true,
    ).kind;
  const moved = `${secret}\none\n`;
  assert.equal(run(moved), "classified");
  assert.equal(run(`${moved}${secret}\n`), "refused");
  assert.equal(run(moved, [blob("copy", secret, "b.ts", "head")]), "refused");
  assert.equal(
    run(moved, [{ kind: "prompt", id: "prompt", bytes: Buffer.from(secret) }]),
    "refused",
  );
  assert.equal(run(`${secret}x\none\n`, [], { Raw: `${secret}x` }), "refused");
  assert.equal(run(moved, [], { DecoderName: "BASE64" }), "refused");
  const view = (raw: string) => ({
    kind: "additional" as const,
    id: "view",
    derivedFrom: [{ raw, normalized: `q= &t=${secret}` }],
    bytes: Buffer.from(`q= &t=${secret}`),
  });
  assert.equal(run(moved, [view(`q=%20&t=${secret}`)]), "classified");
  assert.equal(run(moved, [view(`q=%20&t=${secret.replaceAll("-", "%2D")}`)]), "refused");

  // GitHub OAuth reports id + secret, but the reviewed identifier and pin are separate literals.
  const id = "publishOrchestration",
    pin = ["11f935929080ad9ff2fc", "539154b6521c1b85c123"].join("");
  const content = `
    const ${id} = releasePublishOrchestration(releasePublishJob);
"openclaw/clawhub/.github/workflows/package-publish.yml@${pin}";
`;
  const inputs = new Map<string, StagedScanInput>([
    [file, blob("head", "new\n" + content, "a.ts", "head")],
    ["base", blob("base", "old\n" + content, "a.ts", "base")],
    [
      "patch",
      {
        kind: "patch",
        id: "patch",
        from: "b".repeat(40),
        to: "h".repeat(40),
        bytes: Buffer.from(patch.replaceAll(secret, "unrelated")),
      },
    ],
  ]);
  const f = {
    ...uriFinding(),
    DetectorName: "GitHubOauth2",
    DetectorType: 924,
    Raw: id,
    RawV2: id + pin,
    SecretParts: { id, secret: pin },
    VerificationError: undefined,
    ExtraData: { rotation_guide: "https://howtorotate.com/docs/tutorials/github/" },
  };
  const reviewed = () => classify([f], inputs, true, true).kind;
  assert.equal(reviewed(), "classified");
  inputs.delete("base");
  assert.equal(reviewed(), "refused");
});
