import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";
import { proveCompletionSupersession } from "../docs/proof/terminal-review-explanations/completion-supersession.mjs";

function outputs(path: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

function evaluate(template: string, values: Record<string, string>): unknown {
  const expression = template
    .replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "")
    .replace(/\balways\(\)/g, "true")
    .replace(/\bcancelled\(\)/g, "false")
    .replace(/\bfromJSON\(/g, "JSON.parse(")
    .replace(
      /steps\.([a-z0-9-]+)\.(outputs\.([a-z0-9_]+)|outcome)/g,
      (_match, stepId: string, access: string, output?: string) =>
        JSON.stringify(values[`${stepId}.${output ?? access}`] ?? ""),
    );
  return Function(`"use strict"; return (${expression});`)();
}

test("automatic status fences distinguish stale handoffs from operational failures", () => {
  const steps = YAML.parse(readFileSync(".github/workflows/sweep.yml", "utf8")).jobs[
    "event-review-apply"
  ].steps;
  const generation = steps.find((step) => step.id === "exact-review-generation-result");
  const failure = steps.find((step) => step.name === "Fail unsuccessful exact review generation");
  const root = mkdtempSync(join(tmpdir(), "automatic-status-fence-"));
  const outputPath = join(root, "outputs");
  const generationPath = join(root, "generation");
  const fixture = [
    "sleep() { :; }",
    "curl() {",
    '  while [ "$#" -gt 0 ]; do',
    '    if [ "$1" = "--output" ]; then shift; printf "%s" "$MOCK_BODY" > "$1"; fi',
    '    if [ "$1" = "--dump-header" ]; then shift; printf "HTTP/1.1 %s\\r\\n\\r\\n" "$MOCK_STATUS" > "$1"; fi',
    "    shift",
    "  done",
    '  printf "%s" "$MOCK_STATUS"',
    "}",
  ].join("\n");
  const cases = [
    { status: "200", error: "", successful: true, superseded: false },
    { status: "409", error: "lease_superseded", successful: true, superseded: true },
    { status: "409", error: "lease_not_active", successful: true, superseded: true },
    {
      status: "409",
      error: "review_acknowledgement_comment_conflict",
      successful: false,
      superseded: false,
    },
    { status: "403", error: "forbidden", successful: false, superseded: false },
    { status: "503", error: "unavailable", successful: false, superseded: false },
  ];
  try {
    for (const id of [
      "review-status-fence",
      "release-review-status-fence",
      "review-complete-status-fence",
      "release-review-complete-status-fence",
    ]) {
      const fence = steps.find((step) => step.id === id);
      assert.ok(fence);
      assert.match(generation.env.REVIEW_SUPERSEDED, new RegExp(`${id}\\.outputs\\.superseded`));
      for (const scenario of cases) {
        writeFileSync(outputPath, "");
        const result = spawnSync("bash", ["-c", `${fixture}\n${fence.run}`], {
          encoding: "utf8",
          timeout: 10_000,
          env: {
            PATH: process.env.PATH,
            GITHUB_OUTPUT: outputPath,
            GITHUB_RUN_ID: "42",
            GITHUB_RUN_ATTEMPT: "1",
            QUEUE_URL: "https://queue.invalid",
            EXACT_REVIEW_ITEM_KEY: "proof/fence#42",
            EXACT_REVIEW_LEASE_ID: "fixture-lease",
            EXACT_REVIEW_LEASE_REVISION: "1",
            EXACT_REVIEW_CLAIM_GENERATION: "1",
            EXACT_REVIEW_SOURCE_HEAD_SHA: "a".repeat(40),
            REVIEW_ACKNOWLEDGEMENT_COMMENT_ID: "142",
            MOCK_STATUS: scenario.status,
            MOCK_BODY: JSON.stringify({ error: scenario.error }),
          },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status === 0, scenario.successful, result.stderr);
        const actual = outputs(outputPath);
        assert.equal(actual.authorized, scenario.status === "200" ? "true" : "false");
        assert.equal(actual.superseded === "true", scenario.superseded);
        if (!scenario.successful && id.includes("complete")) {
          assert.equal(
            evaluate(failure.if, {
              "claim-exact-review-queue.claimed": "true",
              "direct-exact-review-publication.accepted": "true",
              "complete-exact-review-queue.outcome": "success",
              "exact-review-generation-result.outcome": "success",
              [id + ".outcome"]: "failure",
            }),
            true,
          );
        }
        if (!scenario.superseded) continue;
        const values = {
          "claim-exact-review-queue.claimed": "true",
          "target.target_enabled": "true",
          "live-item.outcome": "success",
          "review-exact-event-item.outcome": id.includes("complete") ? "success" : "skipped",
          "review-exact-event-item.superseded": "false",
          "reserve-exact-review-lease.status": "posted",
          "complete-exact-review-queue.outcome": "failure",
          [`${id}.superseded`]: "true",
        };
        writeFileSync(generationPath, "");
        execFileSync("bash", ["-c", generation.run], {
          env: {
            PATH: process.env.PATH,
            ...Object.fromEntries(
              Object.entries(generation.env).map(([key, value]) => [
                key,
                String(evaluate(String(value), values)),
              ]),
            ),
            GITHUB_OUTPUT: generationPath,
          },
        });
        const generated = outputs(generationPath);
        assert.equal(generated.outcome, "success");
        assert.equal(generated.requeue_latest, "false");
        assert.equal(
          evaluate(failure.if, {
            ...values,
            "exact-review-generation-result.outcome": generated.outcome,
          }),
          false,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("completion fences skip only requested receipt-binding conflicts and retain other failures", () => {
  const steps = YAML.parse(readFileSync(".github/workflows/sweep.yml", "utf8")).jobs[
    "event-review-apply"
  ].steps;
  const automaticFence = steps.find((step) => step.id === "review-complete-status-fence");
  const requestedFence = steps.find((step) => step.id === "requested-review-status");
  const failure = steps.find((step) => step.name === "Fail unsuccessful exact review generation");
  assert.equal(
    requestedFence["continue-on-error"],
    true,
    "publication and queue completion must still run",
  );
  const root = mkdtempSync(join(tmpdir(), "completion-status-fence-"));
  const outputPath = join(root, "outputs");
  const requestsPath = join(root, "requests");
  const fixture = [
    "sleep() { :; }",
    'pnpm() { return "${MOCK_EDIT_EXIT:-0}"; }',
    "curl() {",
    '  while [ "$#" -gt 0 ]; do',
    '    if [ "$1" = "--data-binary" ]; then shift; printf "%s\\n" "$1" >> "$REQUESTS_LOG"; fi',
    '    if [ "$1" = "--output" ]; then shift; printf "%s" "$MOCK_BODY" > "$1"; fi',
    '    if [ "$1" = "--dump-header" ]; then shift; printf "HTTP/1.1 %s\\r\\n\\r\\n" "$MOCK_STATUS" > "$1"; fi',
    "    shift",
    "  done",
    '  printf "%s" "$MOCK_STATUS"',
    '  return "$MOCK_EXIT"',
    "}",
  ].join("\n");
  const cases = [
    { status: "200", error: "", exit: "0", failed: false },
    { status: "200", error: "", exit: "0", failed: false, editExit: "1" },
    { status: "409", error: "lease_superseded", exit: "0", failed: false },
    { status: "409", error: "lease_not_active", exit: "0", failed: false },
    { status: "409", error: "review_acknowledgement_comment_conflict", exit: "0", failed: true },
    { status: "409", error: "other_conflict", exit: "0", failed: true },
    { status: "500", error: "review_acknowledgement_comment_conflict", exit: "0", failed: true },
    { status: "403", error: "forbidden", exit: "0", failed: true },
    { status: "503", error: "unavailable", exit: "0", failed: true },
    { status: "000", error: "", exit: "7", failed: true },
  ];
  try {
    for (const scenario of cases.flatMap((scenario) =>
      ["false", "true"].map((commandContext) => ({ ...scenario, commandContext })),
    )) {
      const fence = scenario.commandContext === "true" ? requestedFence : automaticFence;
      const receiptSkipped =
        scenario.commandContext === "true" &&
        scenario.status === "409" &&
        scenario.error === "review_acknowledgement_comment_conflict";
      const failed = scenario.failed && !receiptSkipped;
      writeFileSync(outputPath, "");
      writeFileSync(requestsPath, "");
      const result = spawnSync("bash", ["-c", fixture + "\n" + fence.run], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          TMP: process.env.TMP,
          TEMP: process.env.TEMP,
          REQUESTS_LOG: requestsPath,
          GITHUB_OUTPUT: outputPath,
          GITHUB_RUN_ID: "42",
          GITHUB_RUN_ATTEMPT: "1",
          QUEUE_URL: "https://queue.invalid",
          EXACT_REVIEW_ITEM_KEY: "proof/fence#42",
          EXACT_REVIEW_LEASE_ID: "fixture-lease",
          EXACT_REVIEW_LEASE_REVISION: "1",
          EXACT_REVIEW_CLAIM_GENERATION: "1",
          EXACT_REVIEW_SOURCE_HEAD_SHA: "a".repeat(40),
          REVIEW_ACKNOWLEDGEMENT_COMMENT_ID: "142",
          TARGET_REPO: "proof/fence",
          ITEM_NUMBER: "42",
          RUN_URL: "https://github.com/proof/producer/actions/runs/42",
          REVIEW_STATUS_STATE: "complete",
          MOCK_EDIT_EXIT: scenario.editExit ?? "0",
          MOCK_STATUS: scenario.status,
          MOCK_BODY: JSON.stringify({ error: scenario.error }),
          MOCK_EXIT: scenario.exit,
        },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status !== 0, failed, result.stderr);
      const actual = outputs(outputPath);
      assert.equal(actual.authorized, scenario.status === "200" ? "true" : "false");
      const values = {
        "claim-exact-review-queue.claimed": "true",
        [`${fence.id}.outcome`]: failed ? "failure" : "success",
        [`${fence.id}.authorized`]: actual.authorized,
        [`${fence.id}.superseded`]: actual.superseded,
        "target.has_command_context": scenario.commandContext,
        "target.target_enabled": "true",
        "target-write-token.token": "fixture-only",
        "live-item.outcome": "success",
        "live-item.proceed": "true",
        "setup-pnpm.outcome": "success",
        "review-status-fence.outcome": "skipped",
        "finalize-direct-exact-review-lifecycle.outcome": "success",
        "direct-exact-review-publication.accepted": "true",
        "complete-exact-review-queue.outcome": "success",
        "reserve-exact-review-lease.status": "posted",
        "review-exact-event-item.outcome": "success",
        "exact-review-generation-result.outcome": "success",
      };
      assert.equal(evaluate(failure.if, values), failed);
      if (scenario.commandContext === "true" && scenario.status === "200") {
        const requests = readFileSync(requestsPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.deepEqual(
          requests.map((request) => request.phase),
          ["status", "finalizing"],
        );
        if (scenario.editExit === "1")
          assert.match(result.stdout, /durable review result is unchanged/);
      }
      if (receiptSkipped) {
        assert.equal(actual.superseded, undefined);
        assert.match(result.stdout, /queue binding was rejected/);
        const requests = readFileSync(requestsPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(requests.length, 1, "never reacquire without receipt binding");
        assert.equal(requests[0].review_acknowledgement_comment_id, 142);
        for (const name of [
          "Mark automatic review complete",
          "Release automatic review completion fence",
          "Mark unsuccessful re-review",
        ])
          assert.equal(evaluate(steps.find((step) => step.name === name).if, values), false, name);
        for (const id of [
          "review-exact-event-item",
          "create-exact-review-bundle",
          "complete-exact-review-queue",
        ])
          assert.equal(evaluate(steps.find((step) => step.id === id).if, values), true, id);
      }
      if (failed) {
        assert.equal(evaluate(failure.env.CLASSIFICATION, values), "queue_completion_failure");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new revision during completion status blocks the obsolete artifact and publication path", async () => {
  const result = await proveCompletionSupersession();
  assert.equal(result.release_reason, "lease_superseded");
  assert.equal(result.new_revision_state, "pending");
  assert.equal(result.generation_outcome, "success");
  assert.equal(result.requeue_latest, false);
  assert.equal(result.blocked_steps.length, 8);
});

test("failed reservation and review fences retain infrastructure attribution when review is skipped", () => {
  const steps = YAML.parse(readFileSync(".github/workflows/sweep.yml", "utf8")).jobs[
    "event-review-apply"
  ].steps;
  const failure = steps.find((step) => step.name === "Fail unsuccessful exact review generation");
  for (const step of [
    "reserve-exact-review-lease",
    "review-status-fence",
    "release-review-status-fence",
    "review-complete-status-fence",
    "release-review-complete-status-fence",
  ]) {
    const values = {
      "claim-exact-review-queue.claimed": "true",
      "exact-review-generation-result.outcome": "failure",
      "review-exact-event-item.outcome": "skipped",
      [`${step}.outcome`]: "failure",
    };
    assert.equal(evaluate(failure.if, values), true, step);
    assert.equal(evaluate(failure.env.CLASSIFICATION, values), "queue_completion_failure", step);
  }
});

test("requested reviews refresh only completed receipts and settle interrupted handoffs", () => {
  const steps = YAML.parse(readFileSync(".github/workflows/sweep.yml", "utf8")).jobs[
    "event-review-apply"
  ].steps;
  const values = {
    "claim-exact-review-queue.claimed": "true",
    "claim-exact-review-queue.decision": JSON.stringify({ itemKind: "pull_request" }),
    "target.has_command_context": "true",
    "target-write-token.token": "fixture-only",
    "live-item.proceed": "true",
    "reserve-exact-review-lease.status": "posted",
    "automatic-review-status.status_comment_id": "142",
    "review-exact-event-item.outcome": "success",
    "review-exact-event-item.exit_code": "0",
    "setup-pnpm.outcome": "success",
    "direct-exact-review-publication.accepted": "true",
    "finalize-direct-exact-review-lifecycle.outcome": "success",
  };
  for (const id of ["automatic-review-status", "requested-review-status"])
    assert.equal(evaluate(steps.find((step) => step.id === id).if, values), true, id);
  for (const id of ["review-status-fence", "review-complete-status-fence"])
    assert.equal(evaluate(steps.find((step) => step.id === id).if, values), false);
  const requested = steps.find((step) => step.id === "requested-review-status");
  assert.ok(
    steps.indexOf(requested) >
      steps.indexOf(steps.find((step) => step.id === "queue-exact-review-publication")),
  );
  assert.ok(
    steps.indexOf(requested) <
      steps.indexOf(steps.find((step) => step.id === "complete-exact-review-queue")),
  );
  for (const publication of [
    { "direct-exact-review-publication.accepted": "false" },
    { "finalize-direct-exact-review-lifecycle.outcome": "failure" },
    { "prepare-direct-exact-review-publication.requeue_latest": "true" },
    { "finalize-direct-exact-review-lifecycle.direct_lifecycle_requeue": "true" },
    { "direct-exact-review-publication.superseded": "true" },
    {
      "direct-exact-review-publication.accepted": "false",
      "queue-exact-review-publication.outcome": "success",
      "queue-exact-review-publication.superseded": "true",
    },
  ])
    assert.equal(evaluate(requested.if, { ...values, ...publication }), false);
  assert.equal(
    evaluate(requested.if, {
      ...values,
      "direct-exact-review-publication.accepted": "false",
      "queue-exact-review-publication.outcome": "success",
    }),
    true,
  );
  for (const attempt of [
    { "review-exact-event-item.outcome": "failure", "review-exact-event-item.exit_code": "1" },
    { "review-exact-event-item.retry_at": "2026-12-11T12:00:00Z" },
    {
      "review-exact-event-item.outcome": "failure",
      "review-exact-event-item.exit_code": "1",
      "review-exact-event-item.failure_reason": "source_incompatible",
    },
  ]) {
    const retry = { ...values, ...attempt };
    for (const id of [
      "review-status-fence",
      "review-complete-status-fence",
      "terminal-review-status-fence",
      "requested-review-status",
    ])
      assert.equal(evaluate(steps.find((step) => step.id === id).if, retry), false, id);
  }
  const failed = steps.find((step) => step.name === "Mark unsuccessful re-review");
  const publication = {
    ...values,
    "direct-exact-review-publication.accepted": "true",
    "finalize-direct-exact-review-lifecycle.outcome": "failure",
  };
  assert.equal(evaluate(failed.if, publication), true);
  assert.equal(
    evaluate(steps.find((step) => step.name === "Fail unsuccessful exact review generation").if, {
      ...publication,
      "exact-review-generation-result.outcome": "failure",
    }),
    true,
    "an accepted result with a failed handoff still fails the workflow",
  );
  assert.equal(
    evaluate(failed.if, { ...publication, "queue-exact-review-publication.outcome": "success" }),
    true,
  );
  for (const [key, value] of [
    ["finalize-direct-exact-review-lifecycle.outcome", "success"],
    ["direct-exact-review-publication.superseded", "true"],
    ["command-status-fence.superseded", "true"],
    ["mark-re-review-command-in-progress.terminal_state", "true"],
  ])
    assert.equal(evaluate(failed.if, { ...publication, [key]: value }), false, key);
});
