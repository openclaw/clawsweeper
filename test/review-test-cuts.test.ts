import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { matchTestCutSources, verifyTestCutSources } from "../dist/review-test-cuts.js";

test("match only source and witnesses that survive all proposed removals", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-cut-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  const file = "reload.test.ts";
  const assertion = 'expect(result.draft).toBe("saved");';
  const row = '["saved", "saved"],';
  const peerFile = "archive.test.ts";
  writeFileSync(join(root, peerFile), assertion + "\n");
  writeFileSync(join(root, file), [assertion, assertion, row, row].join("\n") + "\n");
  git("add", file, peerFile);
  git("-c", "commit.gpgSign=false", "commit", "-qm", "reload");
  const sha = git("rev-parse", "HEAD");
  writeFileSync(join(root, file), "uncommitted assertion\n");
  const candidate = (
    line: number,
    other: number,
    quote = assertion,
    path = file,
    inputLine = 3,
  ) => ({
    file,
    lineStart: line,
    lineEnd: line,
    sourceLines: [line < 3 ? assertion : row],
    reason: "Duplicate draft assertion.",
    behaviors: [
      {
        behavior: "A saved draft is returned.",
        fault: "Return an empty draft.",
        survivor: {
          file: path,
          line: other,
          assertion: quote,
          failure: "The returned draft differs.",
          inputs: [{ file, lineStart: inputLine, lineEnd: inputLine, sourceLine: row }],
        },
      },
    ],
  });
  const cut = candidate(1, 2);
  assert.deepEqual(matchTestCutSources([cut], root, sha), [cut]);
  const later = candidate(1, 1, assertion, peerFile);
  const left = {
    ...candidate(1, 1),
    file: peerFile,
    interchangeableWith: { file, lineStart: 1, lineEnd: 1 },
  };
  const right = { ...later, interchangeableWith: { file: peerFile, lineStart: 1, lineEnd: 1 } };
  for (const proposals of [[left], [right], [left, right], [right, left]]) {
    assert.deepEqual(
      matchTestCutSources(proposals, root, sha),
      proposals.includes(right) ? [later] : [],
    );
  }
  const duplicateRow = candidate(4, 2);
  const earlierRow = { file, lineStart: 3, lineEnd: 3 };
  assert.deepEqual(
    matchTestCutSources([{ ...duplicateRow, interchangeableWith: earlierRow }], root, sha),
    [duplicateRow],
  );
  for (const cuts of [
    [{ ...cut, interchangeableWith: right.interchangeableWith }],
    [candidate(1, 1)],
    [cut, candidate(2, 1)],
    [candidate(1, 1, assertion, "./" + file)],
    [candidate(1, 1, "uncommitted assertion")],
    [candidate(5, 2)],
    [candidate(1, 5)],
    [candidate(1, 2, assertion, file, 1)],
    // Both duplicate rows point at the same assertion. Removing both would stop it running on this input.
    [candidate(3, 2, assertion, file, 4), candidate(4, 2, assertion, file, 3)],
  ])
    assert.deepEqual(matchTestCutSources(cuts, root, sha), []);
  assert.deepEqual(matchTestCutSources([cut], root, undefined), []);

  // Remove the second assertion. Its old line 2 now holds a row, but still fits in the file.
  writeFileSync(join(root, file), [assertion, row, row, row, row].join("\n") + "\n");
  git("-c", "commit.gpgSign=false", "commit", "-qam", "remove duplicate assertion");
  const head = git("rev-parse", "HEAD");
  const removed = candidate(2, 1, assertion, file, 5);
  assert.deepEqual(matchTestCutSources([removed], root, head), []);
  const remaining = { ...removed, sourceLines: [row] };
  assert.deepEqual(matchTestCutSources([remaining], root, head), [remaining]);
  const block = { ...remaining, lineEnd: 4, sourceLines: [row, row, row] };
  assert.deepEqual(matchTestCutSources([block], root, head), [block]);
  const staleMiddle = { ...block, sourceLines: [row, assertion, row] };
  assert.deepEqual(matchTestCutSources([staleMiddle], root, head), []);

  const legacy = "expect(projectHelloFeatures(undefined, full)).toBe(full);";
  const checks = [
    legacy,
    'projectHelloFeatures("", full);',
    legacy,
    "const path = normalized.path;",
    'expect(path).toEqual({ type: "string" });',
    'expect(path).not.toHaveProperty("pattern");',
    "const saved = save();",
    "expect(saved).toBeTruthy();",
    "expect(saved).toBe(true);",
    "const count = writes();",
    "expect(count).toBe(1);",
    "expect(count).toBe(1);",
  ];
  checks.push("const fixture = `", ...checks.slice(-3), "`;");
  writeFileSync(join(root, file), checks.join("\n"));
  git("-c", "commit.gpgSign=false", "commit", "-qam", "compare coverage");
  const proposal = (line: number, other: number, input: number) => {
    const cut = candidate(line, other, checks[other - 1], file, input);
    cut.sourceLines = [checks[line - 1]];
    cut.behaviors[0].survivor.inputs[0].sourceLine = checks[input - 1];
    return cut;
  };
  const stronger = proposal(8, 9, 7);
  const duplicate = proposal(12, 11, 10);
  const cuts = [proposal(3, 1, 1), proposal(6, 5, 4), stronger, duplicate, proposal(16, 15, 14)];
  assert.deepEqual(verifyTestCutSources(cuts, root, git("rev-parse", "HEAD")), [
    stronger,
    duplicate,
  ]);
});
