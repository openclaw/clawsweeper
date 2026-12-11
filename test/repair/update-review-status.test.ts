import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { githubTest, installGhFixture } from "../github-runtime-fixture.ts";
import { AGENT_INPUT_SCAN_FAILURE_REASONS } from "../../dist/exact-review-failure-reason.js";
import {
  mergeReviewProgressSection,
  parseOptions,
  renderReviewProgressSection,
  reviewStatusMutationReceiptIsValid,
  terminalReviewStatusCopy,
} from "../../dist/repair/update-review-status.js";

const runUrl = "https://github.com/openclaw/clawsweeper/actions/runs/12345";

githubTest("a recovered review leaves a newer hold or a different PR head alone", (t) => {
  installGhFixture(
    t,
    `
    if (args[1].includes("/pulls/")) {
      console.log(JSON.stringify({ state: "open", head: { sha: "a".repeat(40) } }));
    } else {
      if (args.includes("PATCH")) throw new Error("unexpected edit to a newer notice");
      console.log(JSON.stringify({ id: 42, user: { login: "clawsweeper[bot]" },
        issue_url: "https://api.github.com/repos/example/repo/issues/42", updated_at: "2026-01-01T00:00:00Z",
        body: "<!-- clawsweeper-pr-ack:opened item=42 -->\\n<!-- clawsweeper-review-progress:start -->\\n### ClawSweeper review blocked\\n" }));
    }
  `,
  );
  for (const [head, before] of [
    ["b", "2026-01-02"],
    ["a", "2026-01-01"],
  ]) {
    execFileSync(process.execPath, [
      fileURLToPath(new URL("../../dist/repair/update-review-status.js", import.meta.url)),
      "--repo",
      "example/repo",
      "--item-number",
      "42",
      "--status-comment-id",
      "42",
      "--state",
      "complete",
      "--review-head",
      head.repeat(40),
      "--held-before",
      String(Date.parse(before)),
    ]);
  }
});

for (const requestedState of ["reviewing", "complete"]) {
  githubTest(`closed pull request receives an ended notice instead of ${requestedState}`, (t) => {
    const fixture = installGhFixture(
      t,
      `
        if (args[1] === "repos/example/repo/pulls/42") {
          console.log(JSON.stringify({ state: "closed" }));
        } else if (args[1] === "repos/example/repo/issues/comments/4200") {
          if (args.includes("PATCH")) {
            if (!state.failedOnce) {
              state.failedOnce = true;
              throw new Error("gh: Server Error (HTTP 502)");
            }
            state.body = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8")).body;
          }
          console.log(JSON.stringify({
            id: 4200, user: { login: "clawsweeper[bot]" },
            issue_url: "https://api.github.com/repos/example/repo/issues/42",
            body: state.body ?? "<!-- clawsweeper-pr-ack:opened item=42 -->",
            updated_at: "2026-01-01T00:00:00Z",
          }));
        } else throw new Error("unexpected request");
      `,
    );
    execFileSync(process.execPath, [
      fileURLToPath(new URL("../../dist/repair/update-review-status.js", import.meta.url)),
      "--repo",
      "example/repo",
      "--item-number",
      "42",
      "--status-comment-id",
      "4200",
      "--state",
      requestedState,
    ]);
    const { body } = JSON.parse(readFileSync(fixture.statePath, "utf8"));
    assert.match(body, /pull request closed before ClawSweeper published a verdict/);
    assert.doesNotMatch(body, /review started|review complete|finished reviewing/i);
  });
}

test("all scanner refusals accept and render terminal review status", () => {
  for (const reason of AGENT_INPUT_SCAN_FAILURE_REASONS) {
    const options = parseOptions([
      "--repo",
      "openclaw/openclaw",
      "--item-number",
      "42",
      "--status-comment-id",
      "4200",
      "--state",
      "blocked",
      "--failure-reason",
      reason,
    ]);
    assert.equal(options.failureReason, reason);
    const rendered = renderReviewProgressSection(options);
    assert.match(rendered, /Automatic review is on hold, including after source changes/);
    if (reason === "staging_limit") {
      assert.ok(
        rendered.includes(
          "This pull request is too large for automatic review. A maintainer needs to review it.",
        ),
      );
    }
    if (reason !== "findings" && reason !== "staging_limit") {
      const [status, next] = rendered.split("**Next step:** ");
      assert.doesNotMatch(status, /request .*review/i);
      assert.doesNotMatch(rendered, /contributor/i);
      assert.match(
        next,
        /^Maintainers: .*inspect .*fix .*then request .*review or update .*policy/i,
      );
    }
  }
});

test("terminal review status renders bounded reason-specific guidance", () => {
  const findings = renderReviewProgressSection({
    state: "blocked",
    failureReason: "findings",
    runUrl,
  });
  assert.match(findings, /no review verdict was produced/i);
  assert.match(findings, /Automatic review is on hold, including after source changes/i);
  assert.match(findings, /remove and rotate/i);
  assert.match(findings, /intentional test fixture/i);
  assert.match(findings, /request a fresh review/i);
  assert.doesNotMatch(findings, /secret-[A-Za-z0-9]+|filename|scanner output:/i);

  assert.match(terminalReviewStatusCopy("source_incompatible").next, /Update or rebase/i);
  // Oversized review checkouts share this terminal reason; the copy must not blame only the Codex pin.
  assert.match(terminalReviewStatusCopy("source_incompatible").reason, /checkout size limit/);
  assert.match(
    readFileSync(new URL("../../.github/workflows/sweep.yml", import.meta.url), "utf8"),
    /REVIEW_FAILURE_REASON" = "source_incompatible" \]; then\n\s+detail="[^"]*checkout size limit/,
  );
});

test("review progress replaces one marker-backed section in place", () => {
  const acknowledgement = [
    "<!-- clawsweeper-pr-ack:opened item=42 -->",
    "🦞👀",
    "ClawSweeper picked this up.",
    "",
    "Pull request received. I will update this pull request when review starts.",
  ].join("\n");
  const blocked = mergeReviewProgressSection(acknowledgement, {
    state: "blocked",
    failureReason: "findings",
    runUrl,
  });
  assert.doesNotMatch(blocked, /when review starts/);
  const reviewing = mergeReviewProgressSection(blocked, {
    state: "reviewing",
    failureReason: null,
    runUrl,
  });
  assert.equal((reviewing.match(/clawsweeper-review-progress:start/g) ?? []).length, 1);
  assert.equal((reviewing.match(/clawsweeper-review-progress:end/g) ?? []).length, 1);
  assert.match(reviewing, /review started/i);
  assert.doesNotMatch(
    reviewing,
    /review in progress|is reviewing|review blocked|remove and rotate/i,
  );
  assert.match(reviewing, /clawsweeper-pr-ack:opened item=42/);
  const complete = mergeReviewProgressSection(reviewing, {
    state: "complete",
    failureReason: null,
    runUrl,
  });
  assert.equal((complete.match(/clawsweeper-review-progress:start/g) ?? []).length, 1);
  assert.match(complete, /review complete/i);
  assert.doesNotMatch(complete, /review in progress|review blocked|being finalized/i);
  const closed = mergeReviewProgressSection(reviewing, {
    state: "closed",
    failureReason: null,
    runUrl,
  });
  assert.match(closed, /review ended/i);
  assert.match(closed, /pull request closed/i);
  assert.doesNotMatch(closed, /review started|review blocked/i);
});

test("review status mutation receipt requires the exact server-returned body", () => {
  const expectedBody = "<!-- clawsweeper-pr-ack:opened item=42 -->\n\nstatus";
  const receipt = {
    id: 4200,
    updated_at: "2026-09-03T20:00:00Z",
    body: expectedBody,
  };
  assert.equal(reviewStatusMutationReceiptIsValid(receipt, 4200, expectedBody), true);
  assert.equal(
    reviewStatusMutationReceiptIsValid({ ...receipt, body: "different body" }, 4200, expectedBody),
    false,
  );
});

test("review status options reject arbitrary reasons and unsafe run links", () => {
  const base = [
    "--repo",
    "openclaw/openclaw",
    "--item-number",
    "42",
    "--status-comment-id",
    "4200",
    "--state",
    "blocked",
  ];
  assert.throws(() => parseOptions([...base, "--failure-reason", "raw-scanner-output"]));
  assert.throws(() =>
    parseOptions([
      ...base,
      "--failure-reason",
      "findings",
      "--run-url",
      "https://example.com/not-a-run",
    ]),
  );
  assert.equal(
    parseOptions([...base, "--failure-reason", "findings", "--run-url", runUrl]).failureReason,
    "findings",
  );
  assert.equal(
    parseOptions([
      "--repo",
      "openclaw/openclaw",
      "--item-number",
      "42",
      "--status-comment-id",
      "4200",
      "--state",
      "complete",
    ]).state,
    "complete",
  );
  assert.equal(
    parseOptions([
      "--repo",
      "openclaw/openclaw",
      "--item-number",
      "42",
      "--status-comment-id",
      "4200",
      "--state",
      "closed",
    ]).state,
    "closed",
  );
});
