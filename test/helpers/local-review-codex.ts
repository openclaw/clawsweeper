import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function runPolicyFixture(
  test: TestContext,
  owner: { cleanup: () => void },
  exercise: (markStage: (stage: string) => void) => Promise<void>,
) {
  let stage = "fixture setup";
  let bodyFailure: { error: unknown } | undefined;
  try {
    await exercise((next) => {
      stage = next;
    });
  } catch (error) {
    bodyFailure = { error };
  }
  let cleanupFailure: { error: unknown } | undefined;
  try {
    owner.cleanup();
  } catch (error) {
    cleanupFailure = { error };
  }
  if (bodyFailure) test.diagnostic(`Source-policy check failed during ${stage}`);
  if (cleanupFailure) {
    test.diagnostic(`Source-policy cleanup failed after ${stage}`);
    if (!bodyFailure) throw cleanupFailure.error;
    // TAP prints the aggregate message without its errors array.
    throw new AggregateError(
      [bodyFailure.error, cleanupFailure.error],
      `Source-policy check: ${String(bodyFailure.error)}\nFixture cleanup: ${String(cleanupFailure.error)}`,
    );
  }
  if (bodyFailure) throw bodyFailure.error;
}

// The decision repair matrix runs extra installed CLI invocations, each with its own
// existing deadline. Allow their combined time only in the enclosing fixture.
export const installedDecisionRepairTestMs =
  (process.platform === "darwin" || (process.platform === "linux" && process.arch === "x64")) &&
  process.env.CLAWSWEEPER_TEST_REAL_POLICY === "1"
    ? (process.env.CLAWSWEEPER_TEST_OLDER_CODEX_BIN ? 7 : 6) * 60_000
    : 0;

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
    const config = { cli_auth_credentials_store: "ephemeral", model: process.env.FIXTURE_POLICY_MODEL ?? null, project_doc_fallback_filenames: JSON.parse(process.env.FIXTURE_POLICY_NAMES || "[]") };
    if (request.method === "config/read" && request.params.cwd !== undefined && process.env.FIXTURE_POLICY_SOURCE && request.params.cwd !== process.env.FIXTURE_POLICY_SOURCE) process.exit(7);
    const result = request.method === "initialize" ? { userAgent: "fixture", codexHome: process.env.CODEX_HOME?.includes("codex-home-") ? process.env.CODEX_HOME : (process.env.FIXTURE_PROFILE || process.cwd()) } :
      request.method === "configRequirements/read" ? { requirements: null } : { config, origins: {} };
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
