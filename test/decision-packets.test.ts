import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  buildDecisionPacketFromReport,
  emptyMaintainerDecision,
  maintainerDecisionFromReport,
  parseMaintainerDecision,
  renderDecisionPacketPublicBlock,
  syncDecisionPacketRecord,
} from "../dist/decision-packets.js";
import { parseDecision } from "../dist/clawsweeper.js";
import { renderReviewCommentFromReport } from "../dist/clawsweeper-report-comment-presentation.js";
import { reviewRecordFrontMatterLine } from "../dist/review-record.js";
import { closeDecision, item, tmpPrefix, withReviewRecord } from "./helpers.ts";

const productDecision = {
  required: true,
  kind: "product_direction",
  question: "Should config.patch replace redacted array entries or preserve them?",
  rationale:
    "Both behaviors are coherent, but choosing one defines the public configuration contract.",
  options: [
    {
      title: "Preserve redacted entries",
      body: "Merge visible values into the stored array without deleting redacted entries.",
      recommended: true,
    },
    {
      title: "Replace the array",
      body: "Treat the supplied array as authoritative and document the destructive behavior.",
      recommended: false,
    },
  ],
  likelyOwner: {
    person: "@config-owner",
    reason: "Recent history shows ownership of config.patch semantics.",
    confidence: "high",
  },
};

test("decision packets preserve the exact Codex-authored maintainer decision", () => {
  const report = decisionReport({
    number: 81234,
    repository: "openclaw/openclaw",
    type: "pull_request",
    title: JSON.stringify("config.patch redacted array write"),
    url: "https://github.com/openclaw/openclaw/pull/81234",
    labels: JSON.stringify(["clawsweeper:needs-product-decision", "P1"]),
    triage_priority: "P1",
    item_updated_at: "2026-06-20T00:00:00Z",
    current_item_updated_at: "2026-06-23T01:00:00Z",
    pull_head_sha: "abc123",
    main_sha: "main456",
    review_comment_url: "https://github.com/openclaw/openclaw/pull/81234#issuecomment-99",
    maintainer_decision: JSON.stringify(productDecision),
  });

  const packet = buildDecisionPacketFromReport(report, {
    generatedAt: "2026-06-23T12:00:00.000Z",
    reportPath: "records/openclaw-openclaw/items/81234.md",
  });

  assert.ok(packet);
  assert.equal(packet.lane, "product_direction");
  assert.equal(packet.priority, "P1");
  assert.equal(packet.question, productDecision.question);
  assert.equal(packet.rationale, productDecision.rationale);
  assert.deepEqual(packet.options, productDecision.options);
  assert.deepEqual(packet.recommendation, productDecision.options[0]);
  assert.deepEqual(packet.likelyOwner, productDecision.likelyOwner);
  assert.equal(packet.subject.headSha, "abc123");
  assert.equal(packet.subject.updatedAt, "2026-06-23T01:00:00Z");
  assert.equal(packet.updatedAt, "2026-06-23T01:00:00Z");
});

test("packet readers use the typed decision instead of stale report metadata", () => {
  const subject = item({ number: 321, kind: "pull_request" });
  const decision = parseDecision(
    closeDecision({
      decision: "keep_open",
      closeReason: "none",
      triagePriority: "P2",
      maintainerDecision: productDecision,
      likelyOwners: closeDecision().likelyOwners.map((owner) => ({
        ...owner,
        person: owner.person === "@alice" ? productDecision.likelyOwner.person : owner.person,
      })),
    }),
    subject,
  );
  // The review host projects the selected owner's Git facts before storing the decision.
  decision.maintainerDecision.likelyOwner = { ...productDecision.likelyOwner };
  const line = reviewRecordFrontMatterLine(
    { decision },
    { repo: "openclaw/clawsweeper", number: 321, kind: "pull_request" },
  );
  assert.ok(line);
  const report = decisionReport({ triage_priority: "P3", maintainer_decision: "none" }).replace(
    /^review_record: .*$/m,
    line,
  );
  const packet = buildDecisionPacketFromReport(report);
  // Full PR review no longer classifies; stale report priority must not restore it.
  assert.equal(packet?.priority, "none");
  assert.deepEqual(packet?.options, productDecision.options);
  assert.deepEqual(maintainerDecisionFromReport(report), productDecision);
  const corrupt = report.replace(line, "review_record: {broken");
  assert.throws(() => buildDecisionPacketFromReport(corrupt), /review_record/);
  assert.throws(() => maintainerDecisionFromReport(corrupt), /review_record/);
});

test("labels and report prose cannot invent a maintainer decision", () => {
  const report = `${decisionReport({
    labels: JSON.stringify([
      "clawsweeper:needs-product-decision",
      "clawsweeper:needs-security-review",
      "release-blocker",
    ]),
    requires_product_decision: "true",
  })}\n\n## Best Possible Solution\n\nAsk a maintainer what should happen next.\n`;

  assert.equal(buildDecisionPacketFromReport(report), null);
});

test("maintainer decision validation requires one recommendation and an exact owner", () => {
  assert.throws(
    () =>
      parseMaintainerDecision({
        ...productDecision,
        options: productDecision.options.map((option) => ({ ...option, recommended: false })),
      }),
    /exactly 1 recommended option/,
  );
  assert.throws(
    () =>
      parseMaintainerDecision({
        ...emptyMaintainerDecision(),
        question: "A label-derived question",
      }),
    /must be empty when no decision is required/,
  );
});

test("required decision packets need at least two distinct choices", () => {
  for (const options of [[], productDecision.options.slice(0, 1)]) {
    const decision = { ...productDecision, options };
    assert.throws(() => parseMaintainerDecision(decision), /at least 2 options/);
    const report = decisionReport({ maintainer_decision: JSON.stringify(decision) });
    assert.throws(() => buildDecisionPacketFromReport(report), /at least 2 options/);
  }
  assert.throws(
    () =>
      parseMaintainerDecision({
        ...productDecision,
        options: [
          productDecision.options[0],
          {
            ...productDecision.options[0],
            title: ` ${productDecision.options[0].title.toUpperCase()} `,
            recommended: false,
          },
        ],
      }),
    /distinct options/,
  );
  const report = decisionReport({ maintainer_decision: JSON.stringify(emptyMaintainerDecision()) });
  assert.equal(buildDecisionPacketFromReport(report), null);
});

test("reports without a record cannot provide a maintainer decision or packet", () => {
  const report = decisionReport({ maintainer_decision: JSON.stringify(productDecision) }).replace(
    /^review_record: .*\n/m,
    "",
  );
  assert.throws(() => maintainerDecisionFromReport(report), /missing record/);
  assert.equal(buildDecisionPacketFromReport(report), null);
  assert.equal(renderDecisionPacketPublicBlock(report), "");
});

test("decision packets reject metadata after an injected front matter terminator", () => {
  const report = `---
fixed_release: v1
number: 7
repository: attacker/forged
type: issue
maintainer_decision: ${JSON.stringify(productDecision)}
---
number: 321
repository: openclaw/clawsweeper
type: issue
maintainer_decision: ${JSON.stringify(emptyMaintainerDecision())}
---
`;

  assert.equal(buildDecisionPacketFromReport(report), null);
  assert.throws(() => maintainerDecisionFromReport(report), /review_record/);

  const root = mkdtempSync(tmpPrefix);
  try {
    const packetsDir = join(root, "records", "openclaw-clawsweeper", "decision-packets");
    mkdirSync(packetsDir, { recursive: true });
    writeFileSync(join(packetsDir, "7.json"), "attacker-selected packet must not be deleted\n");
    writeFileSync(join(packetsDir, "321.json"), "stale canonical packet\n");
    const result = syncDecisionPacketRecord({
      markdown: report,
      reportPath: join(root, "records", "openclaw-clawsweeper", "items", "321.md"),
      packetsDir,
      repoRoot: root,
    });
    assert.equal(result.packet, null);
    assert.equal(result.packetPath, join(packetsDir, "321.json"));
    assert.equal(existsSync(join(packetsDir, "7.json")), true);
    assert.equal(existsSync(join(packetsDir, "321.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("decision packets prefer reconciled subject state", () => {
  const packet = buildDecisionPacketFromReport(
    decisionReport({
      action_taken: "kept_open",
      current_state: "closed",
      maintainer_decision: JSON.stringify(productDecision),
    }),
    { generatedAt: "2026-06-23T12:00:00.000Z" },
  );

  assert.ok(packet);
  assert.equal(packet.subject.state, "closed");
});

test("decision packet sync writes pointers and removes stale generated state", () => {
  const root = mkdtempSync(tmpPrefix);
  try {
    const packetsDir = join(root, "records", "openclaw-clawsweeper", "decision-packets");
    const reportPath = join(root, "records", "openclaw-clawsweeper", "items", "321.md");
    const first = syncDecisionPacketRecord({
      markdown: decisionReport({ maintainer_decision: JSON.stringify(productDecision) }),
      reportPath,
      packetsDir,
      repoRoot: root,
      generatedAt: "2026-06-23T12:00:00.000Z",
      subjectState: "open",
    });

    assert.ok(first.packetPath);
    assert.ok(existsSync(first.packetPath));
    assert.match(
      first.markdown,
      /^decision_packet_path: records\/openclaw-clawsweeper\/decision-packets\/321\.json$/m,
    );
    assert.match(first.markdown, /^decision_packet_sha256: [a-f0-9]{64}$/m);
    const stored = JSON.parse(readFileSync(first.packetPath, "utf8"));
    assert.equal(stored.question, productDecision.question);

    const second = syncDecisionPacketRecord({
      markdown: withReviewRecord(first.markdown.replace(/^review_record: .*\n/m, ""), {
        maintainerDecision: emptyMaintainerDecision(),
      }),
      reportPath,
      packetsDir,
      repoRoot: root,
    });

    assert.equal(second.packet, null);
    assert.equal(existsSync(first.packetPath), false);
    assert.match(second.markdown, /^decision_packet_path: none$/m);
    assert.match(second.markdown, /^decision_packet_sha256: none$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("decision packet sync writes packet pointers literally and keeps CRLF headers", () => {
  const root = mkdtempSync(tmpPrefix);
  try {
    const packetsDir = join(root, "records", "a$&b$'c$`d", "decision-packets");
    const markdown = decisionReport({ maintainer_decision: JSON.stringify(productDecision) });
    for (const input of [
      markdown,
      markdown.replace(/^---\n/, "---\ndecision_packet_path: old\n"),
      markdown.replaceAll("\n", "\r\n"),
    ]) {
      const result = syncDecisionPacketRecord({
        markdown: input,
        reportPath: join(root, "records", "a$&b$'c$`d", "items", "321.md"),
        packetsDir,
        repoRoot: root,
      });
      assert.match(
        result.markdown,
        /^decision_packet_path: records\/a\$&b\$'c\$`d\/decision-packets\/321\.json\r?$/m,
      );
      assert.match(result.markdown, /^decision_packet_sha256: [a-f0-9]{64}\r?$/m);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("packet sync removes invalid legacy sidecars without clearing the report hold", () => {
  const invalidDecisions = [
    { ...productDecision, options: productDecision.options.slice(0, 1) },
    {
      ...productDecision,
      options: [productDecision.options[0], { ...productDecision.options[0], recommended: false }],
    },
  ];
  for (const decision of invalidDecisions) {
    const root = mkdtempSync(tmpPrefix);
    try {
      const packetsDir = join(root, "decision-packets");
      const packetPath = join(packetsDir, "321.json");
      mkdirSync(packetsDir);
      writeFileSync(packetPath, "stale legacy packet\n");
      const rawDecision = JSON.stringify(decision);
      const result = syncDecisionPacketRecord({
        markdown: decisionReport({ maintainer_decision: rawDecision }),
        reportPath: join(root, "items", "321.md"),
        packetsDir,
        repoRoot: root,
      });
      assert.equal(result.packet, null);
      assert.equal(existsSync(packetPath), false);
      assert.ok(result.markdown.includes(`maintainer_decision: ${rawDecision}\n`));
      assert.match(result.markdown, /^decision_packet_path: none$/m);
      assert.match(result.markdown, /^decision_packet_sha256: none$/m);
      assert.throws(() => renderDecisionPacketPublicBlock(result.markdown), /review_record/);
      assert.throws(() => renderReviewCommentFromReport(result.markdown, "none"), /review_record/);

      mkdirSync(packetPath);
      assert.throws(
        () =>
          syncDecisionPacketRecord({
            markdown: result.markdown,
            reportPath: join(root, "items", "321.md"),
            packetsDir,
            repoRoot: root,
          }),
        /EISDIR|EPERM/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("apply-artifacts anchors packet pointers to an explicit record root", () => {
  const root = mkdtempSync(tmpPrefix);
  try {
    const artifactDir = join(root, "artifacts");
    const recordRoot = join(root, "worker");
    const recordDir = join(recordRoot, "records", "openclaw-clawsweeper");
    const itemsDir = join(recordDir, "items");
    const closedDir = join(recordDir, "closed");
    const plansDir = join(recordDir, "plans");
    const packetsDir = join(recordDir, "decision-packets");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(
      join(artifactDir, "321.md"),
      decisionReport({ maintainer_decision: JSON.stringify(productDecision) }),
      "utf8",
    );

    execFileSync(process.execPath, [
      "dist/clawsweeper.js",
      "apply-artifacts",
      "--target-repo",
      "openclaw/clawsweeper",
      "--artifact-dir",
      artifactDir,
      "--record-root",
      recordRoot,
      "--items-dir",
      itemsDir,
      "--closed-dir",
      closedDir,
      "--plans-dir",
      plansDir,
      "--decision-packets-dir",
      packetsDir,
      "--replay-closed-artifacts",
      "--skip-reconcile",
    ]);

    assert.match(
      readFileSync(join(itemsDir, "321.md"), "utf8"),
      /^decision_packet_path: records\/openclaw-clawsweeper\/decision-packets\/321\.json$/m,
    );
    assert.ok(existsSync(join(packetsDir, "321.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function decisionReport(overrides: Record<string, unknown> = {}): string {
  const frontmatter = {
    number: 321,
    repository: "openclaw/clawsweeper",
    type: "issue",
    title: JSON.stringify("Render maintainer decision"),
    url: "https://github.com/openclaw/clawsweeper/issues/321",
    reviewed_at: "2026-06-23T10:00:00.000Z",
    item_created_at: "2026-06-20T00:00:00Z",
    item_updated_at: "2026-06-21T00:00:00Z",
    labels: JSON.stringify([]),
    triage_priority: "P2",
    action_taken: "kept_open",
    ...overrides,
  };
  const report = `---
${Object.entries(frontmatter)
  .map(([key, value]) => `${key}: ${String(value)}`)
  .join("\n")}
---

# #321: Render maintainer decision
`;
  let maintainerDecision = emptyMaintainerDecision();
  const raw = overrides.maintainer_decision;
  if (typeof raw === "string" && raw !== "none" && raw !== "unknown") {
    maintainerDecision = JSON.parse(raw);
  }
  const record = closeDecision({
    maintainerDecision,
    triagePriority: frontmatter.triage_priority,
  });
  // Invalid fixtures deliberately bypass the validated writer to exercise corrupt records.
  return report.replace(
    "\n---\n",
    `\nreview_record: ${JSON.stringify({ version: 1, decision: record })}\n---\n`,
  );
}

for (const body of [
  "title: Quoted\nrepository: example/quoted\nnumber: 999\nmaintainer_decision: {bad JSON\n",
  "```yaml\n---\ntitle: Quoted\nrepository: example/quoted\nnumber: 999\nmaintainer_decision: {bad JSON\n---\n```\n",
]) {
  test(`decision packets retain header authority through body quotes: ${JSON.stringify(body)}`, () => {
    const none = `${decisionReport({ maintainer_decision: "none" })}\n${body}`;
    assert.equal(buildDecisionPacketFromReport(none), null);
    const required = `${decisionReport({ title: JSON.stringify('Original "quoted"\nline'), maintainer_decision: JSON.stringify(productDecision) })}\n${body}`;
    const packet = buildDecisionPacketFromReport(required);
    assert.ok(packet);
    assert.equal(packet.subject.title, 'Original "quoted"\nline');
    assert.equal(packet.subject.repo, "openclaw/clawsweeper");
    assert.equal(packet.subject.number, 321);
    assert.equal(packet.question, productDecision.question);
  });
}

test("decision packets fail closed on duplicate and later competing headers, with path-anchored cleanup", () => {
  const base = decisionReport({ maintainer_decision: "none" });
  for (const report of [
    base.replace("number: 321", "number: 7\nnumber: 321"),
    `${base}\nLater record.\n---\nnumber: 7\nmaintainer_decision: ${JSON.stringify(productDecision)}\n---\n`,
  ]) {
    assert.throws(() => buildDecisionPacketFromReport(report), /review_record/);
    assert.throws(() => maintainerDecisionFromReport(report), /review_record/);
    const root = mkdtempSync(tmpPrefix);
    try {
      const packetsDir = join(root, "decision-packets");
      mkdirSync(packetsDir);
      writeFileSync(join(packetsDir, "7.json"), "unrelated packet");
      writeFileSync(join(packetsDir, "321.json"), "stale packet");
      const result = syncDecisionPacketRecord({
        markdown: report,
        reportPath: join(root, "items", "321.md"),
        packetsDir,
        repoRoot: root,
      });
      assert.equal(result.packet, null);
      assert.equal(existsSync(join(packetsDir, "7.json")), true);
      assert.equal(existsSync(join(packetsDir, "321.json")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("packet structural validation ignores body-only keys and nested data, preserving trimmed keys", () => {
  const report = decisionReport({ maintainer_decision: JSON.stringify(productDecision) })
    .replace("title:", "title \t:")
    .replace(
      "---\n\n#",
      'statistics: [\n  {\n    "path": "src/a.ts",\n    "additions": 1\n  },\n  {\n    "path": "src/b.ts",\n    "additions": 2\n  }\n]\nnotes: |\n  title: Nested title\n  number: 7\n---\n\n#',
    );
  const packet = buildDecisionPacketFromReport(`${report}\nbody_only: one\nbody_only: two\n`);
  assert.ok(packet);
  assert.equal(packet.subject.title, "Render maintainer decision");
  assert.equal(packet.subject.number, 321);
  assert.equal(buildDecisionPacketFromReport("maintainer_decision: {bad JSON\n"), null);
});

for (const [name, suffix] of [
  ["body heading before a rule", "---\n\n# Review: Original\n\n---\n\nPlain summary.\n"],
  ["header comments", "# Note: one\n# Note: two\n---\n\nPlain summary.\n"],
  ["header list value", "notes:\n- detail: one\n- detail: two\n---\n\nPlain summary.\n"],
  ["body list before a rule", "---\n\n- Detail: one\n- Detail: two\n\n---\n\nPlain summary.\n"],
]) {
  test(`decision packets do not treat ${name} as mapping keys`, () => {
    const report = withReviewRecord(
      `---\nrepository: openclaw/clawsweeper\ntype: issue\nnumber: 321\ntitle: Original\nmaintainer_decision: none\n${suffix}`,
    );
    assert.deepEqual(maintainerDecisionFromReport(report), emptyMaintainerDecision());
    assert.equal(buildDecisionPacketFromReport(report), null);

    const required = withReviewRecord(report.replace(/^review_record: .*\n/m, ""), {
      maintainerDecision: productDecision,
    });
    assert.deepEqual(maintainerDecisionFromReport(required), productDecision);
    const packet = buildDecisionPacketFromReport(required);
    assert.ok(packet);
    assert.equal(packet.subject.repo, "openclaw/clawsweeper");
    assert.equal(packet.subject.number, 321);
    assert.equal(packet.subject.title, "Original");
    assert.equal(packet.question, productDecision.question);
    assert.deepEqual(packet.options, productDecision.options);
  });
}

test("competing mapping records remain ambiguous through comments and indentless lists", () => {
  for (const list of ["- detail: one\n- detail: two", "- first\n-\n-\tlast"]) {
    const report = `${decisionReport({ maintainer_decision: "none" })}\nPlain summary.\n\n---\n# Record metadata\nmaintainer_decision: ${JSON.stringify(productDecision)}\nnumber: 999\nnotes:\n${list}\n---\n`;
    assert.throws(() => maintainerDecisionFromReport(report), /review_record/);
    assert.throws(() => buildDecisionPacketFromReport(report), /review_record/);
  }
});

for (const [name, body] of [
  ["delimited body-only key", "Example.\n---\nbody_only: example data\n---\n"],
  ["repeated delimited body-only keys", "Example.\n---\nbody_only: one\nbody_only: two\n---\n"],
  ["blockquote before a rule", "> Note: one\n> Note: two\n\n---\n"],
  ["plus-list before a rule", "+ Detail: one\n+ Detail: two\n\n---\n"],
  ["star-list before a rule", "* Detail: one\n* Detail: two\n\n---\n"],
]) {
  test(`packet ambiguity requires header ownership: ${name}`, () => {
    const report = `${decisionReport({ title: JSON.stringify("Original"), maintainer_decision: "none" })}\n${body}`;
    assert.deepEqual(maintainerDecisionFromReport(report), emptyMaintainerDecision());
    assert.equal(buildDecisionPacketFromReport(report), null);

    const required = withReviewRecord(report.replace(/^review_record: .*\n/m, ""), {
      maintainerDecision: productDecision,
    });
    assert.deepEqual(maintainerDecisionFromReport(required), productDecision);
    const packet = buildDecisionPacketFromReport(required);
    assert.ok(packet);
    assert.equal(packet.subject.repo, "openclaw/clawsweeper");
    assert.equal(packet.subject.number, 321);
    assert.equal(packet.subject.title, "Original");
    assert.equal(packet.question, productDecision.question);
    assert.deepEqual(packet.options, productDecision.options);
  });
}

for (const [headerKey, bodyKey] of [
  ["title \t", "title"],
  ["title", "title \t"],
]) {
  test(`packet competing keys use trimmed spelling: ${JSON.stringify(headerKey)} -> ${JSON.stringify(bodyKey)}`, () => {
    const report = `${decisionReport({ maintainer_decision: "none" }).replace("title:", `${headerKey}:`)}\nExample.\n---\n${bodyKey}: Competing\n---\n`;
    assert.deepEqual(maintainerDecisionFromReport(report), emptyMaintainerDecision());
    assert.equal(buildDecisionPacketFromReport(report), null);
  });
}

test("decision packets accept wording_change maintainer decisions", () => {
  const wordingDecision = {
    ...productDecision,
    kind: "wording_change" as const,
    question: "Keep the stricter tool-error prose or move the guard into deterministic code?",
    rationale: "The diff adds model-facing refusal wording without a runtime enforcement check.",
    options: [
      {
        title: "Move the guard into deterministic code",
        body: "Enforce the boundary in code and trim the harsh tool-error prose.",
        recommended: true,
      },
      {
        title: "Approve the wording change",
        body: "Post /approve-wording-change if the prose is intentionally required.",
        recommended: false,
      },
    ],
  };

  assert.deepEqual(parseMaintainerDecision(wordingDecision), wordingDecision);
  const report = decisionReport({
    number: 81235,
    repository: "openclaw/openclaw",
    type: "pull_request",
    pull_head_sha: "a".repeat(40),
    maintainer_decision: JSON.stringify(wordingDecision),
  });
  const packet = buildDecisionPacketFromReport(report);
  assert.ok(packet);
  assert.equal(packet.lane, "wording_change");
  assert.equal(packet.question, wordingDecision.question);
});
