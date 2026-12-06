import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendPriorProductConflict } from "../dist/pr-product-conflict.js";
import { closeDecision, item } from "./helpers.ts";

test("a verified product note is additive and optional", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "clawsweeper-product-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  const path = "project.txt";
  git("init", "--quiet");
  writeFileSync(join(cwd, path), "Permit current checkout.\n");
  git("add", path);
  git("commit", "--quiet", "-m", "Keep checkout choice");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, path), "Require managed worktrees.\n");
  git("commit", "--quiet", "-am", "Remove current checkout");
  const head = git("rev-parse", "HEAD");
  const priorUrl = "https://github.com/openclaw/openclaw/pull/10";
  const decision = closeDecision({
    decision: "keep_open",
    productReview: { worthIt: "yes" },
    maintainerDecision: { required: false },
    provenance: [{ introducedBy: priorUrl, verdict: "overrides_with_reason" }],
    reviewFindings: [{ title: "A technical finding" }],
  });
  const options = {
    cwd,
    workDir: cwd,
    env: {},
    model: "fixture",
    serviceTier: "",
    forcedLoginMethod: "",
    preserveCodexAuth: true,
    timeoutMs: 30_000,
    item: item({ kind: "pull_request", authorAssociation: "MEMBER" }),
    context: {
      pullRequest: { base: { sha: base, ref: "main", defaultBranch: "main" }, head: { sha: head } },
      issue: {},
      comments: [],
      timeline: [],
    },
    decision,
    provenance: {
      areas: [
        {
          path,
          commits: [
            {
              sha: base,
              pr: {
                number: 10,
                url: priorUrl,
                bodyExcerpt: "Keep checkout choice when permitted.",
              },
            },
          ],
        },
      ],
    },
  };
  const note =
    "The prior choice was to allow current checkout. Confirm before removing that option.";
  const respond = (response) => (request) => {
    assert.deepEqual(request.scanSource, {
      kind: "committed",
      baseSha: base,
      headSha: head,
      trustBase: true,
    });
    assert.ok(request.codexExtraArgs.includes("read-only"));
    assert.match(request.prompt, /Require managed worktrees/);
    const output =
      request.codexExtraArgs[request.codexExtraArgs.indexOf("--output-last-message") + 1];
    writeFileSync(output, JSON.stringify(response));
    return { status: 0, signal: null, stdout: "", stderr: "" };
  };
  const response = { state: "conflict", note, path, priorUrl };
  const result = appendPriorProductConflict(options, respond(response));
  assert.deepEqual(result, {
    ...decision,
    evidence: [
      ...decision.evidence,
      {
        repo: options.item.repo,
        label: "Product tradeoff to confirm",
        detail: note + " Prior decision: " + priorUrl + ".",
        file: path,
        line: null,
        command: null,
        sha: head,
      },
    ],
  });
  assert.equal(result.reviewFindings, decision.reviewFindings);
  assert.equal(
    appendPriorProductConflict(
      options,
      respond({ ...response, priorUrl: "https://example.invalid" }),
    ),
    decision,
  );
  assert.equal(
    appendPriorProductConflict(options, () => {
      throw Error("scanner refused");
    }),
    decision,
  );

  let calls = 0;
  const run = () => {
    calls++;
    throw Error("must not run");
  };
  for (const modified of [
    { ...options, context: { ...options.context, counts: { timelineTruncated: true } } },
    { ...options, item: { ...options.item, authorAssociation: "NONE" } },
    { ...options, decision: { ...decision, maintainerDecision: { required: true } } },
    { ...options, decision: { ...decision, provenance: [] } },
  ])
    assert.equal(appendPriorProductConflict(modified, run), modified.decision);
  assert.equal(calls, 0);
});
