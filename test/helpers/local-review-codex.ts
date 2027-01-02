import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Shared with the CommonJS commit-review fixtures. The app-server keeps stdin
// open until it has answered config/read, just like the genuine executable.
export const policyServerFixture = `let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  pending += data;
  const lines = pending.split("\\n");
  pending = lines.pop();
  for (const line of lines) {
    const request = JSON.parse(line);
    if (request.method === "initialized") continue;
    const config = { model: process.env.FIXTURE_POLICY_MODEL ?? null, project_doc_fallback_filenames: JSON.parse(process.env.FIXTURE_POLICY_NAMES || "[]") };
    if (request.method === "config/read" && process.env.FIXTURE_POLICY_SOURCE && request.params.cwd !== process.env.FIXTURE_POLICY_SOURCE) process.exit(7);
    const result = request.method === "initialize" ? { userAgent: "fixture" } : { config };
    process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
  }
});`;

export function writeNodeCodex(harness: string, script: string): string {
  const fakeCodexScript = join(harness, "fake-codex.mjs");
  const fakeCodex =
    process.platform === "win32" ? join(harness, "fake-codex.cmd") : join(harness, "fake-codex");
  writeFileSync(
    fakeCodexScript,
    `if (process.argv[2] === "app-server") {
${policyServerFixture}
await new Promise(resolve => process.stdin.once("end", resolve));
process.exit(0);
}
${script}`,
  );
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
const captures = !process.env.LOCAL_REVIEW_PAIR_TRACE && fs.existsSync(process.env.LOCAL_REVIEW_CAPTURE)
  ? JSON.parse(fs.readFileSync(process.env.LOCAL_REVIEW_CAPTURE, "utf8"))
  : [];
if (process.env.LOCAL_REVIEW_PAIR_TRACE) {
  fs.appendFileSync(process.env.LOCAL_REVIEW_PAIR_TRACE, JSON.stringify({ args, prompt, proofScratchDir: process.env.CLAWSWEEPER_PROOF_SCRATCH_DIR, hasGitHubToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) }) + "\\n");
}
captures.push({
  hasPreviousReview: prompt.includes('"previousClawSweeperReview"'),
  hasPriorFinding: prompt.includes(${JSON.stringify(priorFindingTitle)}),
  previousReviewedSha: prompt.match(/"reviewedSha":\\s*"([^"]+)"/)?.[1] ?? null,
});
if (!process.env.LOCAL_REVIEW_PAIR_TRACE) fs.writeFileSync(process.env.LOCAL_REVIEW_CAPTURE, JSON.stringify(captures));
if (process.env.LOCAL_REVIEW_FAIL === "1") {
  process.stderr.write("deterministic local review failure\\n");
  process.exit(1);
}
const responses = JSON.parse(fs.readFileSync(process.env.LOCAL_REVIEW_DECISION, "utf8"));
const selected = Array.isArray(responses)
  ? responses[args[args.indexOf("--model") + 1] === "fixture-two" ? 1 : 0]
  : responses;
process.stdout.write(JSON.stringify(selected) + "\\n");
`,
  );
}

export function prepareReviewRange(dir: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  writeFileSync(join(dir, "AGENTS.md"), "Keep this checkout read-only.\n");
  for (const revision of ["base", "change"]) {
    writeFileSync(
      join(dir, "file.txt"),
      "Review fixture content for the " + revision + " revision.\n",
    );
    git("add", ".");
    git("commit", "-qm", revision);
    if (revision === "base") git("branch", "base-ref");
  }
  return [
    "review",
    "--local-range",
    "--target-repo",
    "openclaw/clawsweeper",
    "--target-dir",
    dir,
    "--base",
    "base-ref",
    "--output-retention",
    "none",
    "--result-format",
    "json",
  ];
}
