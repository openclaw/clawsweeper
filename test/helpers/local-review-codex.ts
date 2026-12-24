import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeNodeCodex(harness: string, script: string): string {
  const fakeCodexScript = join(harness, "fake-codex.mjs");
  const fakeCodex =
    process.platform === "win32" ? join(harness, "fake-codex.cmd") : join(harness, "fake-codex");
  writeFileSync(fakeCodexScript, script);
  if (process.platform === "win32") {
    writeFileSync(fakeCodex, `@echo off\r\n"${process.execPath}" "${fakeCodexScript}" %*\r\n`);
  } else {
    writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${fakeCodexScript}" "$@"\n`, {
      mode: 0o755,
    });
  }
  return fakeCodex;
}

export function writeLocalReviewCodex(harness: string, priorFindingTitle = ""): string {
  return writeNodeCodex(
    harness,
    `import { spawnSync } from "node:child_process";
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "sandbox") {
  const separator = args.indexOf("--");
  const result = spawnSync(args[separator + 1], args.slice(separator + 2), {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  process.exit(result.status ?? 1);
}

const prompt = fs.readFileSync(0, "utf8");
if (process.env.LOCAL_REVIEW_PROMPT) fs.writeFileSync(process.env.LOCAL_REVIEW_PROMPT, prompt);
const captures = fs.existsSync(process.env.LOCAL_REVIEW_CAPTURE)
  ? JSON.parse(fs.readFileSync(process.env.LOCAL_REVIEW_CAPTURE, "utf8"))
  : [];
captures.push({
  hasPreviousReview: prompt.includes('"previousClawSweeperReview"'),
  hasPriorFinding: prompt.includes(${JSON.stringify(priorFindingTitle)}),
  previousReviewedSha: prompt.match(/"reviewedSha":\\s*"([^"]+)"/)?.[1] ?? null,
});
fs.writeFileSync(process.env.LOCAL_REVIEW_CAPTURE, JSON.stringify(captures));
if (process.env.LOCAL_REVIEW_FAIL === "1") {
  process.stderr.write("deterministic local review failure\\n");
  process.exit(1);
}
process.stdout.write(fs.readFileSync(process.env.LOCAL_REVIEW_DECISION, "utf8") + "\\n");
`,
  );
}
