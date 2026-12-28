import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("settings probe and cleanup failures remain visible in Node test reports", (t) => {
  const root = mkdtempSync(join(tmpdir(), "policy-diagnostics-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = join(root, "cases.mjs");
  const helper = new URL("./helpers/local-review-codex.ts", import.meta.url).href;
  writeFileSync(
    fixture,
    `
import test from "node:test";
import { runPolicyFixture } from ${JSON.stringify(helper)};
for (const scenario of ["both", "body", "cleanup", "success"]) {
  test(scenario, async (t) => {
    await runPolicyFixture(t, { cleanup() {
      if (scenario === "both" || scenario === "cleanup") throw Error(scenario + "-cleanup-error");
    } }, async (stage) => {
      stage(scenario + "-probe");
      if (scenario === "both" || scenario === "body") throw Error(scenario + "-body-error");
    });
  });
}
`,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  for (const reporter of ["tap", "spec"]) {
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=" + reporter, fixture], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    for (const message of [
      "both-body-error",
      "both-cleanup-error",
      "body-body-error",
      "cleanup-cleanup-error",
      "Source-policy check failed during both-probe",
      "Source-policy cleanup failed after both-probe",
      "Source-policy check failed during body-probe",
      "Source-policy cleanup failed after cleanup-probe",
    ])
      assert.ok(result.stdout.includes(message), reporter + ": " + message);
    assert.doesNotMatch(
      result.stdout,
      /Source-policy cleanup failed after body-probe|Source-policy check failed during cleanup-probe|failed (?:after|during) success-probe/,
    );
    assert.match(result.stdout, /(?:#|ℹ) pass 1\b/);
    assert.match(result.stdout, /(?:#|ℹ) fail 3\b/);
  }
});
