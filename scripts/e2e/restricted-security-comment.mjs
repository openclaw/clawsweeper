// Run after build: TMPDIR=/tmp PROOF_GH_BIN=/usr/bin/gh node scripts/e2e/restricted-security-comment.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const canary = "synthetic-withheld-finding";
const number = 123;
if (process.argv[2] === "write") {
  const { reviewReportFrontMatter, withReviewRecord } = await import("../../test/helpers.ts");
  const { renderReviewCommentFromReport } =
    await import("../../dist/clawsweeper-report-comment-presentation.js");
  const { upsertReviewComment } =
    await import("../../dist/clawsweeper-review-comment-publication.js");
  const { withGitHubRun } = await import("../../dist/clawsweeper-github-runtime.js");
  const { withTargetProfile, repositoryProfileFor } =
    await import("../../dist/repository-profiles.js");
  const report = withReviewRecord(
    reviewReportFrontMatter({
      number,
      type: "pull_request",
      pull_head_sha: "a".repeat(40),
      reviewed_at: "2026-12-01T00:00:00Z",
      publication_policy: "scheduled_stale_pr_only",
    }),
    {
      decision: "keep_open",
      closeReason: "none",
      summary: canary,
      changeSummary: canary,
      securityReview: { status: "needs_attention", summary: canary, concerns: [] },
    },
  );
  const method = process.argv[3];
  const existing =
    method === "POST"
      ? {}
      : {
          id: 20,
          user: { login: "clawsweeper[bot]" },
          body:
            method === "HELD"
              ? "<!-- clawsweeper-security:security-sensitive item=unknown sha=unknown -->"
              : "Previous review",
        };
  const body = renderReviewCommentFromReport(report, "none", { previousReviewCommentBody: canary });
  withTargetProfile(repositoryProfileFor("openclaw/openclaw"), () =>
    withGitHubRun(() => {
      const write = () =>
        upsertReviewComment(number, body, existing, undefined, { suppressAutomationMarkers: true });
      if (method === "HELD") assert.throws(write, /cannot replace a security review hold/);
      else assert.equal(write().id, 20);
    }),
  );
} else {
  const gh = process.env.PROOF_GH_BIN || "gh";
  const ghVersion = execFileSync(gh, ["--version"], { encoding: "utf8" }).split("\n")[0];
  const root = mkdtempSync(join(tmpdir(), "cs-comment-"));
  const sock = join(root, "gh.sock");
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw).body;
    seen.push({ method: req.method, path: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 20, user: { login: "clawsweeper[bot]" }, body }));
  });
  try {
    await new Promise((ok, fail) => server.once("error", fail).listen(sock, ok));
    writeFileSync(join(root, "config.yml"), "http_unix_socket: " + sock + "\n");
    for (const method of ["POST", "PATCH", "HELD"]) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "write", method], {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          TMPDIR: tmpdir(),
          GH_BIN: gh,
          GH_BIN_ARGS: "[]",
          GH_TOKEN: "fixture-only",
          GH_HOST: "github.com",
          EXACT_REVIEW_DECISION: JSON.stringify({
            targetRepo: "openclaw/openclaw",
            itemKind: "pull_request",
            sourceAction: "scheduled_normal_backfill",
            publicationPolicy: "scheduled_stale_pr_only",
          }),
          GH_CONFIG_DIR: root,
          CLAWSWEEPER_GH_RETRY_ATTEMPTS: "1",
        },
        stdio: "inherit",
        timeout: 15000,
      });
      await new Promise((ok, fail) =>
        child
          .once("error", fail)
          .once("exit", (code) => (code === 0 ? ok() : fail(new Error("publisher exit " + code)))),
      );
    }
    assert.deepEqual(
      seen.map(({ method, path }) => [method, path]),
      [
        ["POST", "/repos/openclaw/openclaw/issues/123/comments"],
        ["PATCH", "/repos/openclaw/openclaw/issues/comments/20"],
      ],
    );
    assert.equal(seen[0].body, seen[1].body);
    assert.match(seen[0].body, /a maintainer should review a possible security concern/);
    assert.match(seen[0].body, /clawsweeper-review-version item=123 /);
    assert.match(seen[0].body, /<!-- clawsweeper-review item=123 -->$/);
    assert.ok(!seen[0].body.includes(canary));
    console.log(
      JSON.stringify({
        ghVersion,
        writes: seen.map((s) => s.method),
        unresolvedSecurityHoldPreventedWrite: true,
        canaryInPublicComment: false,
        publicComment: seen[0].body,
      }),
    );
  } finally {
    await new Promise((ok) => server.close(ok));
    rmSync(root, { recursive: true, force: true });
  }
}
