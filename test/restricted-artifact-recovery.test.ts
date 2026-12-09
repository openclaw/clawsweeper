import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import YAML from "yaml";
import { reviewReportFrontMatter, withReviewRecord } from "./helpers.ts";

const rootDir = resolve(".");
const workflow = YAML.parse(readFileSync(join(rootDir, ".github/workflows/sweep.yml"), "utf8"));
const steps = workflow.jobs["event-review-apply"].steps;
const step = (id: string) => steps.find((x: { id?: string }) => x.id === id);
function condition(id: string, state: Record<string, unknown>) {
  const source = step(id)
    .if.slice(3, -2)
    .replace(
      /steps\.([\w-]+)/g,
      (_: string, name: string) => "steps[" + JSON.stringify(name) + "]",
    );
  return new Function("steps", "fromJSON", "always", "cancelled", "return (" + source + ")")(
    state,
    JSON.parse,
    () => true,
    () => false,
  );
}
for (const [name, policy, action, flagged, noop, allowed] of [
  ["scheduled stale", "scheduled_stale_pr_only", "scheduled_hot_intake", true, false, false],
  ["scheduled comment", "record_comment_only", "scheduled_normal_backfill", false, false, false],
  ["flagged manual", "record_comment_only", "manual_explicit_review", true, false, false],
  ["ordinary", "", "scheduled_hot_intake", false, false, true],
  ["benign manual", "record_comment_only", "manual_explicit_review", false, false, true],
  ["restricted no-op", "scheduled_stale_pr_only", "scheduled_hot_intake", false, true, true],
] as const) {
  test("workflow public recovery: " + name, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cs-recovery-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const canary = "fixture-PRIVATE-detail";
    const bundle = join(dir, "bundle"),
      report = join(dir, "42.md"),
      output = join(dir, "outputs");
    const ledger = join(dir, "ledger-root", "ledger", "v1");
    mkdirSync(ledger, { recursive: true });
    writeFileSync(join(ledger, "events.jsonl"), canary);
    const decision = JSON.stringify({
      targetRepo: "openclaw/openclaw",
      itemKind: "pull_request",
      itemNumber: 42,
      sourceAction: action,
      ...(policy ? { publicationPolicy: policy } : {}),
    });
    if (!noop)
      writeFileSync(
        report,
        withReviewRecord(
          reviewReportFrontMatter({
            type: "pull_request",
            number: 42,
            review_status: "complete",
            ...(policy ? { publication_policy: policy } : {}),
          }),
          {
            decision: "keep_open",
            closeReason: "none",
            summary: canary,
            securityReview: {
              status: flagged ? "needs_attention" : "cleared",
              summary: canary,
              concerns: [],
            },
          },
        ),
      );
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: tmpdir(),
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "openclaw/clawsweeper",
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: "a".repeat(40),
      EXACT_REVIEW_BUNDLE_DIR: bundle,
      EXACT_REVIEW_REPORT_PATH: report,
      EXACT_REVIEW_ACTION_LEDGER_ROOT: join(dir, "ledger-root"),
      EXACT_REVIEW_GENERATION_ATTEMPT: "1",
      EXACT_REVIEW_LEASE_REVISION: "1",
      EXACT_REVIEW_CLAIM_GENERATION: "1",
      EXACT_REVIEW_DECISION: decision,
      EXACT_REVIEW_PRODUCER_JOB: "event-review-apply",
      EXACT_REVIEW_PROTOCOL_VERSION: "2",
      EXACT_REVIEW_TARGET_REPO: "openclaw/openclaw",
      EXACT_REVIEW_TARGET_BRANCH: "main",
      EXACT_REVIEW_ITEM_KEY: "openclaw/openclaw#42",
      EXACT_REVIEW_ITEM_KIND: "pull_request",
      EXACT_REVIEW_ITEM_NUMBER: "42",
      EXACT_REVIEW_LIVE_PROCEEDED: String(!noop),
      EXACT_REVIEW_LIVE_TERMINAL_NOOP: String(noop),
      EXACT_REVIEW_LIVE_TERMINAL_MISSING: "false",
      EXACT_REVIEW_LIVE_GUARDED_OPEN: "false",
    };
    // Execute the shipped workflow shell and both real bundle commands in a
    // private scratch directory; only the built program and package live in the checkout.
    for (const file of ["dist", "package.json"]) {
      symlinkSync(join(rootDir, file), join(dir, file), file === "dist" ? "dir" : "file");
    }
    execFileSync("bash", ["-c", step("create-exact-review-bundle").run], {
      env,
      cwd: dir,
      stdio: "pipe",
    });
    const val = readFileSync(output, "utf8").match(/^public_recovery=(true|false)$/m)?.[1];
    assert.equal(val, String(allowed));
    const state = {
      "claim-exact-review-queue": { outputs: { claimed: "true", decision } },
      "create-exact-review-bundle": { outcome: "success", outputs: { public_recovery: val } },
      "review-exact-event-item": { outputs: { failure_diagnostics: "true" } },
      "direct-exact-review-publication": { outputs: { accepted: "false" } },
      "finalize-direct-exact-review-lifecycle": { outcome: "skipped" },
    };
    assert.equal(condition("upload-exact-review-bundle", state), allowed);
    assert.equal(condition("upload-exact-review-failure-diagnostics", state), !policy);
    assert.equal(
      condition("upload-exact-review-bundle", {
        ...state,
        "create-exact-review-bundle": { outcome: "success", outputs: {} },
      }),
      false,
    );
    const resultOutput = join(dir, "generation");
    execFileSync("bash", ["-c", step("exact-review-generation-result").run], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: resultOutput,
        TARGET_ENABLED: "true",
        LIVE_OUTCOME: "success",
        DIRECT_PUBLICATION_ACCEPTED: "false",
        PUBLICATION_QUEUE_OUTCOME: allowed ? "success" : "skipped",
        REVIEW_OUTCOME: "success",
      },
    });
    assert.ok(
      readFileSync(resultOutput, "utf8")
        .split("\n")
        .includes("outcome=" + (allowed ? "success" : "failure")),
    );
    if (noop) {
      assert.deepEqual(readdirSync(bundle), ["manifest.json"]);
      assert.ok(!readFileSync(join(bundle, "manifest.json"), "utf8").includes(canary));
    } else {
      assert.ok(existsSync(join(bundle, "review", "42.md")));
      assert.ok(readFileSync(join(bundle, "review", "42.md"), "utf8").includes(canary));
    }
  });
}
