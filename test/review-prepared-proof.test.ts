import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import {
  prepareSandboxProofInput,
  runPreparedReviewItem,
} from "../dist/clawsweeper-review-item.js";
import {
  createReviewOutputBudget,
  createTransientReviewOutput,
} from "../dist/review-output-policy.js";

test("prepared proof is self-contained outside each reviewer's writable scratch", () => {
  const owner = createTransientReviewOutput("prepared-proof-");
  try {
    const parent = join(owner.path, "proof");
    mkdirSync(parent);
    const downloadedPath = join(parent, "image.png");
    const metadataPath = join(parent, "metadata.json");
    const manifestPath = join(parent, "manifest.json");
    const summaryPath = join(parent, "summary.json");
    writeFileSync(downloadedPath, Buffer.from([137, 80, 78, 71]));
    writeFileSync(metadataPath, JSON.stringify({ source: downloadedPath }));
    const artifact = {
      kind: "image" as const,
      url: "https://example.invalid/proof.png",
      downloadedPath,
      metadataPath,
      contactSheetPath: null,
      status: "prepared" as const,
      detail: "prepared",
    };
    writeFileSync(manifestPath, JSON.stringify({ artifacts: [artifact] }));
    writeFileSync(summaryPath, JSON.stringify({ image: downloadedPath }));
    writeFileSync(join(parent, "private-unrelated"), "must not mount");
    const original = { manifestPath, summaryPath, artifacts: [artifact] };
    const inputs = [1, 2].map((index) =>
      prepareSandboxProofInput(original, join(parent, `reviewer-${index}`)),
    );
    assert.notEqual(inputs[0]!.inputDir, inputs[1]!.inputDir);
    for (const input of inputs) {
      assert.ok(input.inputDir);
      assert.equal(readdirSync(input.inputDir).length, 4);
      assert.equal(existsSync(join(input.inputDir, "private-unrelated")), false);
      const manifest = readFileSync(
        join(input.inputDir, basename(input.prepared.manifestPath!)),
        "utf8",
      );
      assert.doesNotMatch(manifest, new RegExp(parent));
      const parsed = JSON.parse(manifest);
      assert.equal(parsed.artifacts[0].downloadedPath, input.prepared.artifacts[0]!.downloadedPath);
      for (const file of [
        input.prepared.artifacts[0]!.downloadedPath,
        input.prepared.artifacts[0]!.metadataPath,
      ]) {
        assert.ok(file!.startsWith("/proof/"));
        assert.ok(existsSync(join(input.inputDir, basename(file!))));
      }
    }
    if (process.env.CLAWSWEEPER_TEST_DOCKER === "1") {
      const input = inputs[0]!;
      const manifest = basename(input.prepared.manifestPath!);
      const image = basename(input.prepared.artifacts[0]!.downloadedPath!);
      const probe = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--network=none",
          "--read-only",
          "--cap-drop=ALL",
          "--tmpfs",
          "/workspace",
          "-v",
          `${input.inputDir}:/proof:ro`,
          "openclaw-sandbox:trixie-slim",
          "sh",
          "-ec",
          `cat /proof/${manifest}; test -s /proof/${image}; ! touch /proof/denied; touch /workspace/allowed; test ! -e /proof/private-unrelated`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(probe.status, 0, probe.stderr);
      assert.match(probe.stdout, /\/proof\//);
    }
    rmSync(downloadedPath);
    assert.deepEqual(
      readFileSync(
        join(inputs[0]!.inputDir!, basename(inputs[0]!.prepared.artifacts[0]!.downloadedPath!)),
      ),
      Buffer.from([137, 80, 78, 71]),
    );
    assert.equal(original.artifacts[0]!.downloadedPath, downloadedPath);
    assert.deepEqual(
      prepareSandboxProofInput(
        { manifestPath: null, summaryPath: null, artifacts: [] },
        join(parent, "empty"),
      ),
      { prepared: { manifestPath: null, summaryPath: null, artifacts: [] } },
    );
  } finally {
    owner.cleanup();
  }
});

test("prepared proof rewrites overlapping filenames without changing their suffixes", () => {
  const owner = createTransientReviewOutput("prepared-proof-overlap-");
  try {
    const downloadedPath = join(owner.path, "image[1].png");
    const metadataPath = `${downloadedPath}.json`;
    const summaryPath = join(owner.path, "summary.md");
    writeFileSync(downloadedPath, "image");
    writeFileSync(metadataPath, JSON.stringify({ source: downloadedPath }));
    writeFileSync(summaryPath, `${downloadedPath} ${metadataPath} ${downloadedPath}`);
    const input = prepareSandboxProofInput(
      {
        manifestPath: null,
        summaryPath,
        artifacts: [
          {
            kind: "image",
            url: "https://example.invalid/image.png",
            downloadedPath,
            metadataPath,
            contactSheetPath: null,
            status: "prepared",
            detail: metadataPath,
          },
        ],
      },
      join(owner.path, "scratch"),
    );
    const artifact = input.prepared.artifacts[0]!;
    assert.equal(
      readFileSync(join(input.inputDir!, basename(input.prepared.summaryPath!)), "utf8"),
      `${artifact.downloadedPath} ${artifact.metadataPath} ${artifact.downloadedPath}`,
    );
    assert.equal(artifact.detail, artifact.metadataPath);
    assert.equal(
      JSON.parse(readFileSync(join(input.inputDir!, basename(artifact.metadataPath!)), "utf8"))
        .source,
      artifact.downloadedPath,
    );
  } finally {
    owner.cleanup();
  }
});

test("prepared proof copies require peak output admission and remove failed staging", () => {
  const owner = createTransientReviewOutput("prepared-proof-budget-");
  try {
    const summaryPath = join(owner.path, "summary.md");
    writeFileSync(summaryPath, "proof");
    const budget = createReviewOutputBudget(owner.path, "debug");
    const scratch = join(owner.path, "scratch");
    for (const limits of [{ maxBytes: 5 }, { maxFiles: 1 }]) {
      assert.throws(
        () =>
          prepareSandboxProofInput({ manifestPath: null, summaryPath, artifacts: [] }, scratch, {
            ...budget,
            ...limits,
          }),
        /Review output exceeded/,
      );
      assert.deepEqual(readdirSync(owner.path), ["summary.md"]);
    }
    const input = prepareSandboxProofInput(
      { manifestPath: null, summaryPath, artifacts: [] },
      scratch,
      budget,
    );
    assert.ok(budget.modelFiles.has(join(input.inputDir!, basename(input.prepared.summaryPath!))));
  } finally {
    owner.cleanup();
  }
});

for (const retention of ["none", "summary", "debug"] as const) {
  for (const outcome of ["success", "run-failure", "prompt-failure"] as const) {
    test(`prepared proof staging is removed after ${outcome}, retention=${retention}`, async () => {
      const owner = createTransientReviewOutput("prepared-proof-lifecycle-");
      const previous = process.env.CLAWSWEEPER_RUNNER;
      process.env.CLAWSWEEPER_RUNNER = "openclaw";
      try {
        const summaryPath = join(owner.path, "summary.md");
        const checkout = join(owner.path, "checkout");
        mkdirSync(join(checkout, ".git"), { recursive: true });
        writeFileSync(summaryPath, "proof");
        const budget = createReviewOutputBudget(owner.path, retention);
        const failure = new Error("controlled fixture failure");
        const decision = {} as import("../src/clawsweeper-types.ts").Decision;
        let observed = false;
        const dependencies: import("../src/clawsweeper-review-item.ts").PreparedReviewDependencies =
          {
            buildReviewPrompt: () => {
              assert.equal(
                readdirSync(owner.path).filter((name) => name.startsWith("prepared-input-")).length,
                1,
              );
              if (outcome === "prompt-failure") throw failure;
              return {
                text: "fixture",
                telemetry: {
                  promptChars: 7,
                  staticPromptChars: 7,
                  contextChars: 0,
                  schemaChars: 0,
                  additionalPromptChars: 0,
                },
              };
            },
            reviewEnvironment: () => ({ CLAWSWEEPER_RUNNER: "openclaw" }),
            itemSnapshotHash: () => "fixture",
            runCodex: (options) => {
              observed = true;
              const bound = options.reviewEnv!.CLAWSWEEPER_PROOF_INPUT_DIR!;
              assert.ok(bound.startsWith(join(checkout, ".git", "clawsweeper-proof-")));
              assert.equal(readFileSync(join(bound, "0-summary.md"), "utf8"), "proof");
              if (outcome === "run-failure") throw failure;
              return decision;
            },
            codexReviewFailure: () => ({ decision, logKind: "codex_execution" }),
            codexReviewFailureRetryable: () => false,
            attachFixedPullRequest: (value) => value,
            verifyRegressionProvenance: (value) => value,
            displayPath: (value) => value,
            displayDurationMs: String,
          };
        const result = runPreparedReviewItem(
          {
            item: {
              repo: "fixture/repo",
              number: 1,
              kind: "issue",
              title: "fixture",
              url: "https://example.invalid/1",
              createdAt: "",
              updatedAt: "",
              author: "fixture",
              authorAssociation: "NONE",
              labels: [],
            },
            context: { issue: {}, comments: [], timeline: [] },
            git: { mainSha: "fixture", latestRelease: null },
            model: "fixture",
            sandboxMode: "fixture",
            localOnly: false,
            localRange: false,
            sourceCheckout: owner.path,
            reviewOpenclawDir: checkout,
            sandboxOpenClaw: true,
            reviewTreesDir: owner.path,
            additionalPrompt: "",
            proofScratchDir: join(owner.path, "scratch"),
            preparedMediaProof: { manifestPath: null, summaryPath, artifacts: [] },
            resolveProvenancePull: () => null,
            shardIndex: 1,
            shardCount: 1,
            timeoutMs: 1000,
            humanLocalReview: false,
            outputSelection: { retention },
            outputBudget: budget,
            itemOutputBudget: budget.item,
            codexWorkDir: owner.path,
            forcedLoginMethod: "fixture",
            itemCodexProfile: { reasoningEffort: "high", serviceTier: "auto" },
            existingPriorReview: null,
            contextElapsedMs: 0,
          },
          dependencies,
          { outputReserved: true },
        );
        if (outcome === "prompt-failure") await assert.rejects(result, failure);
        else await result;
        assert.equal(observed, outcome !== "prompt-failure");
        assert.deepEqual(readdirSync(owner.path).sort(), ["checkout", "summary.md"]);
        assert.deepEqual(readdirSync(join(checkout, ".git")), []);
      } finally {
        if (previous === undefined) delete process.env.CLAWSWEEPER_RUNNER;
        else process.env.CLAWSWEEPER_RUNNER = previous;
        owner.cleanup();
      }
    });
  }
}
