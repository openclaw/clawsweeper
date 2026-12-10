import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { serializeReviewContext } from "../dist/agent-input-scan-classifier.js";
import { TRUFFLEHOG_VERSION } from "../dist/review-tool-bootstrap.js";
import { scanAgentInput } from "../dist/agent-input-scan.js";
import { createReviewCoreRuntime } from "../dist/clawsweeper-review-core.js";
import {
  CLAWSWEEPER_DECISION_SCHEMA_PATH,
  REVIEW_ITEM_PROMPT_PATHS,
} from "../dist/clawsweeper-repository-paths.js";
import { git, item } from "./helpers.ts";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";

test("navigation indexes abbreviate Git IDs and preserve contributor text", () => {
  const sha = "a1b2".repeat(10);
  const endpoint = { ref: "feature-deepgram", sha };
  const context = {
    pullRequest: { head: endpoint },
    relatedItems: [{ pullRequest: { head: { ...endpoint }, base: { ...endpoint }, body: sha } }],
    pullCommits: [{ sha, message: `Deepgram credential: ${sha}` }],
    timeline: [{ commitId: sha, body: sha }],
    previousClawSweeperReview: {
      status: "stale review; fresh review needed.",
      summary: `The previous review was for ${sha}.`,
      reviewedSha: sha,
      coverage: { completedCycle: { sha } },
      earlierReviewCycles: [{ sha, findings: [`Deepgram credential: ${sha}`] }],
    },
  };
  const rendered = JSON.parse(serializeReviewContext(context));
  assert.deepEqual(rendered.pullRequest, context.pullRequest);
  assert.deepEqual(rendered.pullCommits, [
    { sha: sha.slice(0, 12), message: context.pullCommits[0]!.message },
  ]);
  assert.deepEqual(rendered.timeline, [{ commitId: sha.slice(0, 12), body: sha }]);
  assert.deepEqual(rendered.previousClawSweeperReview, {
    status: context.previousClawSweeperReview.status,
    reviewedSha: sha.slice(0, 12),
    coverage: { completedCycle: { sha: sha.slice(0, 12) } },
    earlierReviewCycles: [{ sha: sha.slice(0, 12), findings: [`Deepgram credential: ${sha}`] }],
  });
  const current = { ...context.previousClawSweeperReview, status: "passed." };
  assert.equal(
    JSON.parse(serializeReviewContext({ previousClawSweeperReview: current }))
      .previousClawSweeperReview.summary,
    current.summary,
  );
  const linked = { ...endpoint, sha: sha.slice(0, 12) };
  assert.deepEqual(rendered.relatedItems, [
    { pullRequest: { head: linked, base: linked, body: sha } },
  ]);
});

test("local review accounts for its generated URLs and leaves a copy in prose unclassified", () => {
  const sha = "d1e2".repeat(10);
  const url = `local:${sha}`;
  const runtime = createReviewCoreRuntime({
    reviewItemPromptPaths: REVIEW_ITEM_PROMPT_PATHS,
    decisionSchemaPath: CLAWSWEEPER_DECISION_SCHEMA_PATH,
  } as Parameters<typeof createReviewCoreRuntime>[0]);
  const { text, gitMetadata } = runtime.buildReviewPrompt(
    item({ kind: "pull_request", url }),
    {
      issue: { html_url: url, body: sha },
      pullRequest: { head: { sha } },
      comments: [],
      timeline: [],
    },
    git,
    "",
    { localRange: true },
  );
  const rendered = text.split(sha).length - 1;
  assert.equal(rendered - gitMetadata!.oids.filter((oid) => oid === sha).length, 1);
});

test("only the Actions guard's current revision counts as a second rendered head SHA", () => {
  const sha = "b".repeat(40);
  const author = "github-actions[bot]";
  const marker = "<!-- openclaw:security-sensitive-guard -->";
  const revision = `Current revision: \`${sha}\``;
  const body = `${marker}\n\n### Security-sensitive guard cleared\n\n${revision}`;
  for (const [comment, expected] of [
    [{ author, body: `${body}\n\nExtra copy: ${sha}` }, [sha, sha]],
    [{ author: "contributor", body }, [sha]],
    [{ author, body: revision }, [sha]],
    [{ author, body: body.replace(sha, "c".repeat(40)) }, [sha]],
  ] as const) {
    const gitMetadata: { oids: string[] } = { oids: [] };
    serializeReviewContext(
      { pullRequest: { head: { sha } }, comments: [comment] },
      [],
      gitMetadata,
    );
    assert.deepEqual(gitMetadata.oids, expected);
  }
});

test("rendered Git IDs reach the model; an unrendered credential-shaped token is masked", (t) => {
  if (process.platform === "win32") return t.skip("custom scanner fixture uses a shebang");
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-history-owner-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "target");
  mkdirSync(cwd);
  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  run("init", "-q");
  run("config", "user.name", "Scanner fixture");
  run("config", "user.email", "scanner@example.invalid");
  run("config", "commit.gpgsign", "false");
  for (const content of ["history", "base", "head"]) {
    writeFileSync(join(cwd, "source.txt"), content + "\n");
    run("add", "source.txt");
    run("commit", "-qm", content);
  }
  const history = run("rev-parse", "HEAD~2");
  const baseSha = run("rev-parse", "HEAD^");
  const headSha = run("rev-parse", "HEAD");
  useFakeScanner(
    t,
    `
const prompt = inputs.find(input => input.name === 'prompt');
const key = prompt?.bytes.toString().match(/sha: ([0-9a-f]{40})/)?.[1];
if (key) console.log(JSON.stringify({
  DetectorType:100, DetectorName:'CloudflareApiToken', DecoderName:'PLAIN', SourceType:15,
  Verified:false, Raw:key, RawV2:'', Redacted:'', SecretParts:{key}, ExtraData:null, StructuredData:null,
  SourceMetadata:{Data:{Filesystem:{file:path.join(inputDir,'prompt'),line:1}}}
}));
console.error(JSON.stringify({level:'info-0',logger:'trufflehog',msg:'finished scanning',
  trufflehog_version:'${TRUFFLEHOG_VERSION}',chunks:1,bytes:1,verified_secrets:0,unverified_secrets:key ? 1 : 0}));
process.exit(key ? 183 : 0);
`,
  );
  t.mock.method(console, "error", () => {});
  const scan = (historyOids: string[]) =>
    scanAgentInput({
      cwd,
      prompt: `sha: ${history}`,
      source: { kind: "committed", baseSha, headSha, gitMetadata: { oids: [], historyOids } },
      timeoutMs: 30_000,
    });
  assert.equal(scan([history]), `sha: ${history}`);
  assert.equal(scan([]), `sha: ${" ".repeat(40)}`);
});
