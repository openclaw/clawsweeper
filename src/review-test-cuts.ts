import type { LowValueTest, TestCutRange } from "./clawsweeper-types.js";
import { readReviewGit, reviewObjectId, safeReviewPath } from "./pr-review-evidence.js";

// Source citations alone cannot establish that two calls see the same state or
// that different matchers accept the same values. Only compare adjacent checks
// of a captured value. Re-reading a property can itself invoke a getter.
const capturedCheck =
  /^expect\(([a-zA-Z_$][\w$]*)\)\.toBe\((true|false|null|-?\d+|"[^"\\]*"|'[^'\\]*')\);$/;

export function verifyTestCutSources(
  cuts: LowValueTest[],
  checkoutDir: string,
  headSha: string | undefined,
): LowValueTest[] {
  return matchTestCutSources(cuts, checkoutDir, headSha).filter((cut) => {
    if (cut.lineStart !== cut.lineEnd || !cut.behaviors.length) return false;
    const removed = cut.sourceLines?.[0]?.trim();
    return cut.behaviors.every(({ survivor }) => {
      if (survivor.file !== cut.file || Math.abs(survivor.line - cut.lineStart) !== 1) return false;
      const match = capturedCheck.exec(survivor.assertion);
      if (!match) return false;
      const [, value, expected] = match;
      const first = Math.min(survivor.line, cut.lineStart);
      if (
        !survivor.inputs.some(
          (input) =>
            input.file === cut.file &&
            input.lineStart === first - 1 &&
            input.sourceLine.startsWith(`const ${value} = `) &&
            input.sourceLine.endsWith(";"),
        )
      )
        return false;
      if (removed === survivor.assertion) return true;
      return (
        (expected === "true" && removed === `expect(${value}).toBeTruthy();`) ||
        (expected === "false" && removed === `expect(${value}).toBeFalsy();`)
      );
    });
  });
}

/** Match each cut to the reviewed head, then check that its witnesses survive all removals. */
export function matchTestCutSources(
  cuts: LowValueTest[],
  checkoutDir: string,
  headSha: string | undefined,
) {
  const sha = reviewObjectId(headSha);
  if (!cuts.length || !sha) return [];
  const files = new Map<string, string[]>();
  const deadlineAt = Date.now() + 5_000;
  function lines(file: string): string[] {
    if (!safeReviewPath(file) || !/\.[cm]?[jt]s$/.test(file)) return [];
    let content = files.get(file);
    if (!content) {
      const blob = readReviewGit(checkoutDir, ["cat-file", "blob", `${sha}:${file}`], {
        deadlineAt,
      });
      const source = blob?.toString("utf8") ?? "";
      // Removing even a duplicate can break an explicit assertion count.
      content = /\bexpect\s*\.\s*(?:assertions|extend)\b/.test(source) ? [] : source.split(/\r?\n/);
      if (content.at(-1) === "") content.pop();
      // A quoted fixture or block comment can contain a complete assertion sequence.
      // Beyond the first such delimiter the line matcher cannot establish executable context.
      const ambiguous = content.findIndex((line) => line.includes("`") || line.includes("/*"));
      if (ambiguous >= 0) content.length = ambiguous;
      files.set(file, content);
    }
    return content;
  }
  const present = cuts
    .filter((cut) => "behaviors" in cut)
    .filter(
      (cut) =>
        cut.sourceLines?.length === cut.lineEnd - cut.lineStart + 1 &&
        cut.lineEnd <= lines(cut.file).length &&
        cut.sourceLines.every(
          (line, index) => lines(cut.file)[cut.lineStart - 1 + index] === line,
        ) &&
        cut.behaviors.every(
          ({ survivor }) =>
            lines(survivor.file)[survivor.line - 1]?.trim() === survivor.assertion &&
            survivor.inputs.every(
              (input) =>
                input.lineEnd <= lines(input.file).length &&
                lines(input.file)[input.lineStart - 1]?.trim() === input.sourceLine,
            ),
        ),
    );
  type Behavior = (typeof present)[number]["behaviors"][number];
  function witnessRanges({ survivor }: Behavior): TestCutRange[] {
    return [
      { file: survivor.file, lineStart: survivor.line, lineEnd: survivor.line },
      ...survivor.inputs,
    ];
  }

  const selected = present.filter((cut) => {
    const peer = cut.interchangeableWith;
    if (!peer) return true;
    return (
      peer.lineEnd <= lines(peer.file).length &&
      (peer.file < cut.file || (peer.file === cut.file && peer.lineEnd < cut.lineStart)) &&
      cut.behaviors.every((behavior) =>
        witnessRanges(behavior).some(
          (range) =>
            range.file === peer.file &&
            peer.lineStart <= range.lineStart &&
            range.lineEnd <= peer.lineEnd,
        ),
      )
    );
  });
  const remains = ({ file, lineStart, lineEnd }: TestCutRange) =>
    !selected.some(
      (cut) => cut.file === file && cut.lineStart <= lineEnd && lineStart <= cut.lineEnd,
    );
  return selected
    .filter((cut) => cut.behaviors.every((behavior) => witnessRanges(behavior).every(remains)))
    .map(({ interchangeableWith: _peer, ...cut }) => cut);
}
