import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";
import { changelogReviewDecision } from "./helpers.ts";
import { writeLocalReviewCodex } from "./helpers/local-review-codex.ts";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "../dist/clawsweeper-args.js";
import {
  assertActiveReviewOutputBudget,
  assertTransientReviewOutputBudget,
  configureReviewOutputItems,
  createReviewOutputBudget,
  createReviewOutputWriter,
  createTransientReviewOutput,
  emitReviewFailureJson,
  emitReviewOutput,
  finalizeSummaryReviewOutput,
  finalizeReviewCommandOutput,
  prepareRetainedReviewOutput,
  pruneReviewOutputItem,
  produceReviewOutput,
  readBoundedReviewResult,
  reviewOutputFilePeak,
  reviewOutputItemBudget,
  reviewOutputMediaLimits,
  reviewOutputSelection,
  writeReviewOutput,
} from "../dist/review-output-policy.js";
import { prepareMediaProofArtifacts } from "../dist/clawsweeper-media-proof.js";
import type { ItemContext, MediaProofCommandRunner } from "../src/clawsweeper-types.js";
import { localReviewOutputHasPayload } from "../dist/clawsweeper-review-command-workflow.js";

test("review output writer replaces item reports and admits before exposing them", () => {
  const output = createTransientReviewOutput("clawsweeper-writer-test-");
  try {
    const outputSelection = reviewOutputSelection(parseArgs([]), {
      destinationFlag: "artifact_dir",
    });
    const outputBudget = createReviewOutputBudget(output.path, "none");
    const writer = createReviewOutputWriter({
      outputSelection,
      outputBudget,
      retainedReviewOutput: null,
      artifactDir: output.path,
      localOnly: true,
    });
    const path = join(output.path, "report.md");
    writer.writeReport({ number: 1 }, path, "first");
    writer.writeReport({ number: 1 }, path, "replacement");
    assert.deepEqual(writer.results, [{ itemNumber: 1, path: null, markdown: "replacement" }]);
    assert.throws(
      () => writer.writeReport({ number: 2 }, path, "x".repeat(16 * 1024 * 1024 + 1)),
      /reports exceeded/,
    );
    assert.equal(readFileSync(path, "utf8"), "replacement");
    assert.equal(writer.results.length, 1);
    writer.assertBudget();
  } finally {
    output.cleanup();
  }
});

test("review finalization restores before summary pruning and always cleans up", () => {
  const parent = createTransientReviewOutput("clawsweeper-finalize-test-");
  const output = prepareRetainedReviewOutput(join(parent.path, "summary"), "summary");
  const reportPath = join(output.path, "report.md");
  const scratchPath = join(output.path, "scratch");
  writeFileSync(reportPath, "report");
  writeFileSync(scratchPath, "scratch");
  const events: string[] = [];
  try {
    assert.equal(
      finalizeReviewCommandOutput({
        outputSelection: reviewOutputSelection(parseArgs(["--output-retention", "summary"]), {
          destinationFlag: "artifact_dir",
        }),
        retainedReviewOutput: output,
        results: [{ path: reportPath, markdown: "report" }],
        commandError: undefined,
        restoreTreeModes: () => {
          assert.equal(existsSync(scratchPath), true);
          events.push("restore");
        },
        cleanupReviewOutput: () => {
          assert.equal(existsSync(scratchPath), false);
          events.push("cleanup");
        },
      }),
      undefined,
    );
    assert.deepEqual(events, ["restore", "cleanup"]);
  } finally {
    parent.cleanup();
  }
});

test("review finalization preserves command and first cleanup failure precedence", () => {
  const restoreError = new Error("restore");
  const cleanupError = new Error("cleanup");
  const outputSelection = reviewOutputSelection(parseArgs([]), { destinationFlag: "artifact_dir" });
  for (const [commandError, restorationFails, expected] of [
    [undefined, false, cleanupError],
    [undefined, true, restoreError],
    [new Error("command"), true, undefined],
  ] as const) {
    let cleaned = false;
    assert.equal(
      finalizeReviewCommandOutput({
        outputSelection,
        retainedReviewOutput: null,
        results: [],
        commandError,
        restoreTreeModes: () => {
          if (restorationFails) throw restoreError;
        },
        cleanupReviewOutput: (received) => {
          assert.equal(received, commandError);
          cleaned = true;
          throw cleanupError;
        },
      }),
      expected,
    );
    assert.equal(cleaned, true);
  }
});

test("local review output defaults to none and preserves explicit-path compatibility", () => {
  assert.deepEqual(reviewOutputSelection(parseArgs([]), { destinationFlag: "artifact_dir" }), {
    retention: "none",
    resultFormat: "text",
    explicitDestination: false,
    compatibilityRetention: false,
  });
  assert.deepEqual(
    reviewOutputSelection(parseArgs(["--artifact-dir", "out"]), {
      destinationFlag: "artifact_dir",
    }),
    {
      retention: "debug",
      resultFormat: "text",
      explicitDestination: true,
      compatibilityRetention: true,
    },
  );
  assert.throws(
    () =>
      reviewOutputSelection(parseArgs(["--artifact-dir", "out", "--output-retention", "none"]), {
        destinationFlag: "artifact_dir",
      }),
    /cannot be combined/,
  );
  assert.throws(
    () =>
      reviewOutputSelection(parseArgs(["--output-retention", "debug"]), {
        destinationFlag: "artifact_dir",
      }),
    /requires an explicit --artifact-dir/,
  );
});

test("hosted review requires explicit debug retention and destination", () => {
  const options = { destinationFlag: "artifact_dir" as const, hostedEvidenceRequired: true };
  assert.throws(() => reviewOutputSelection(parseArgs([]), options), /requires.*debug/i);
  assert.equal(
    reviewOutputSelection(parseArgs(["--artifact-dir", "legacy-explicit"]), options)
      .compatibilityRetention,
    true,
  );
  assert.equal(
    reviewOutputSelection(
      parseArgs(["--artifact-dir", "artifacts", "--output-retention", "debug"]),
      options,
    ).retention,
    "debug",
  );
});

test("transient review output is private and removed by its owner cleanup", () => {
  const first = createTransientReviewOutput("clawsweeper-output-test-");
  const second = createTransientReviewOutput("clawsweeper-output-test-");
  writeFileSync(join(first.path, "result.md"), "result\n");
  assert.notEqual(first.path, second.path);
  assert.equal(statSync(first.path).mode & 0o777, 0o700);
  first.cleanup();
  first.cleanup();
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(second.path), true);
  second.cleanup();
});

test(
  "transient review output does not swallow default termination during synchronous work",
  { skip: process.platform === "win32" },
  async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { spawnSync } from "node:child_process";`,
          `import { createTransientReviewOutput } from ${JSON.stringify(new URL("../dist/review-output-policy.js", import.meta.url).href)};`,
          `const output = createTransientReviewOutput("clawsweeper-signal-test-");`,
          `console.log(output.path);`,
          // The blocker outlives the SIGTERMed child, so its late coverage write could
          // land while the runner reads profiles; it carries none.
          `spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { env: { ...process.env, NODE_V8_COVERAGE: undefined } });`,
          `console.log("unexpected completion");`,
        ].join("\n"),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    while (!stdout.includes("\n")) await once(child.stdout, "data");
    const path = stdout.trim();
    assert.equal(existsSync(path), true);
    const exited = once(child, "exit");
    const startedAt = Date.now();
    child.kill("SIGTERM");
    const [status, signal] = (await exited) as [number | null, NodeJS.Signals | null];
    assert.equal(status, null);
    assert.equal(signal, "SIGTERM");
    assert.ok(
      Date.now() - startedAt < 750,
      "default termination must not wait for synchronous work",
    );
    assert.doesNotMatch(stdout, /unexpected completion/);
    rmSync(path, { recursive: true, force: true });
  },
);

test("summary retention removes debug files and keeps private bounded reports", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-summary-test-"));
  rmSync(root, { recursive: true });
  try {
    const output = prepareRetainedReviewOutput(root, "summary");
    const report = join(root, "42.md");
    const debug = join(root, "codex", "42.stdout.log");
    mkdirSync(join(root, "codex"));
    writeFileSync(report, "summary\n");
    writeFileSync(debug, "debug\n");
    chmodSync(report, 0o644);
    finalizeSummaryReviewOutput(output, [report]);
    assert.deepEqual(readdirSync(root), ["42.md"]);
    assert.equal(readFileSync(report, "utf8"), "summary\n");
    assert.equal(statSync(report).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty summary finalization removes only its exclusively owned empty directory", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-summary-empty-"));
  const destination = join(root, "summary");
  try {
    const output = prepareRetainedReviewOutput(destination, "summary");
    finalizeSummaryReviewOutput(output, []);
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("staged summary reserves the destination and releases it when no report is produced", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "summary-reservation-"));
  const workspace = createTransientReviewOutput("summary-stage-");
  t.after(() => {
    workspace.cleanup();
    rmSync(checkout, { recursive: true, force: true });
  });
  const path = join(checkout, "output");
  const staged = prepareRetainedReviewOutput(path, "summary", { checkout, workspace });
  assert.deepEqual(readdirSync(path), []);
  assert.throws(() => prepareRetainedReviewOutput(path, "summary"), /must not already exist/);
  finalizeSummaryReviewOutput(staged, []);
  workspace.cleanup();
  assert.equal(existsSync(path), false);
});

test("summary output requires an exclusive destination and its original owner token", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-summary-owner-"));
  const existing = join(root, "existing");
  const owned = join(root, "owned");
  try {
    mkdirSync(existing);
    assert.throws(() => prepareRetainedReviewOutput(existing, "summary"), /must not already exist/);
    const output = prepareRetainedReviewOutput(owned, "summary");
    const marker = readdirSync(owned).find((name) => name.startsWith(".clawsweeper-output-owner"));
    assert.ok(marker);
    writeFileSync(join(owned, marker), "replaced-owner");
    const report = join(owned, "report.md");
    writeFileSync(report, "summary\n");
    assert.throws(() => finalizeSummaryReviewOutput(output, [report]), /ownership changed/);
    assert.equal(readFileSync(report, "utf8"), "summary\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("transient and debug output enforce aggregate file and byte budgets", () => {
  const transient = createTransientReviewOutput("clawsweeper-budget-test-");
  const debugRoot = join(tmpdir(), `clawsweeper-debug-budget-${process.pid}-${Date.now()}`);
  try {
    const tooLarge = join(transient.path, "too-large.log");
    writeFileSync(tooLarge, "");
    truncateSync(tooLarge, 96 * 1024 * 1024 + 1);
    assert.throws(() => assertTransientReviewOutputBudget(transient.path), /byte limit/);

    const debug = prepareRetainedReviewOutput(debugRoot, "debug");
    const debugLarge = join(debugRoot, "too-large.log");
    writeFileSync(debugLarge, "");
    truncateSync(debugLarge, 1024 * 1024 * 1024 + 1);
    assert.throws(() => assertActiveReviewOutputBudget(debug), /byte limit/);
  } finally {
    transient.cleanup();
    rmSync(debugRoot, { recursive: true, force: true });
  }
});

test("per-item budgets stay within their aggregate pools", () => {
  const debug = reviewOutputItemBudget("debug", 5);
  assert.ok(debug.streamFileBytes * 2 * 5 <= 480 * 1024 * 1024);
  assert.ok(debug.promptFileBytes * 5 <= 256 * 1024 * 1024);
  assert.ok(debug.resultFileBytes * 5 <= 64 * 1024 * 1024);
  for (const retention of ["none", "summary"] as const) {
    const transient = reviewOutputItemBudget(retention, 64);
    assert.deepEqual(transient, {
      schemaFileBytes: 64 * 1024,
      promptFileBytes: 0,
      resultFileBytes: 4 * 1024 * 1024,
      streamFileBytes: 16 * 1024 * 1024,
      mediaDownloadBytes: 32 * 1024 * 1024,
      mediaDerivedBytes: 8 * 1024 * 1024,
      metadataBytes: 4 * 1024 * 1024 - 64 * 1024,
      reportsBytes: 16 * 1024 * 1024,
    });
    assert.equal(
      transient.schemaFileBytes +
        transient.streamFileBytes * 2 +
        transient.resultFileBytes +
        transient.reportsBytes +
        transient.mediaDownloadBytes +
        transient.mediaDerivedBytes +
        transient.metadataBytes,
      96 * 1024 * 1024,
    );
  }
  assert.throws(() => reviewOutputItemBudget("debug", 129), /1-128 items/);
});

test("review metadata rejects an over-budget producer before creating its file", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-metadata-budget-"));
  try {
    const output = join(root, "metadata.json");
    const budget = createReviewOutputBudget(root, "debug", 2);
    assert.throws(
      () => writeReviewOutput(budget, output, "x".repeat(budget.item.metadataBytes + 1)),
      /metadata exceeded its .*byte limit/,
    );
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run admission inventories all existing debug bytes and files before writing", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-existing-output-"));
  try {
    const nested = join(root, "existing");
    mkdirSync(nested);
    for (let index = 0; index < 300; index += 1) {
      writeFileSync(join(nested, `${index}.txt`), "");
    }
    const large = join(nested, "large");
    writeFileSync(large, "");
    truncateSync(large, 1024 * 1024 * 1024 - 4);
    const budget = createReviewOutputBudget(root, "debug", 2);
    assert.throws(() => writeReviewOutput(budget, join(root, "new"), "12345"), /byte limit/);
    assert.equal(existsSync(join(root, "new")), false);
    truncateSync(large, 0);
    for (let index = 300; index < 4095; index += 1) {
      writeFileSync(join(nested, `${index}.txt`), "");
    }
    const full = createReviewOutputBudget(root, "debug", 2);
    assert.throws(() => writeReviewOutput(full, join(root, "new"), ""), /file.*limit/);
    let launched = false;
    assert.throws(
      () =>
        produceReviewOutput(
          full,
          {
            paths: [join(root, "result")],
            maxBytes: 1,
            maxFiles: 1,
          },
          () => {
            launched = true;
          },
        ),
      /file.*limit/,
    );
    assert.equal(launched, false);
    writeFileSync(join(root, "over-limit"), "");
    assert.throws(() => createReviewOutputBudget(root, "debug", 2), /file.*limit/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("replacement reports and metadata are charged once, including an existing destination", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-replacement-output-"));
  try {
    const report = join(root, "report.md");
    writeFileSync(report, "");
    truncateSync(report, 1024 * 1024 * 1024);
    const budget = createReviewOutputBudget(root, "debug", 1);
    writeReviewOutput(budget, report, "small", "report");
    writeReviewOutput(budget, report, "replacement", "report");
    const metadata = join(root, "selection.json");
    writeReviewOutput(budget, metadata, "x".repeat(budget.item.metadataBytes));
    writeReviewOutput(budget, metadata, "{}");
    assert.equal(readFileSync(report, "utf8"), "replacement");
    assert.equal(readFileSync(metadata, "utf8"), "{}");
    assert.ok(reviewOutputMediaLimits(budget, join(root, "media")).downloadBytes > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sequential debug media shares remaining bytes and files before curl or ffmpeg", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-run-media-"));
  const calls: string[] = [];
  const context = { issue: { body: "https://example.test/proof.mp4" } } as ItemContext;
  const runner: MediaProofCommandRunner = (command, args) => {
    calls.push(command);
    if (command === "curl") {
      const output = args[args.indexOf("--output") + 1]!;
      writeFileSync(output, "");
      truncateSync(output, Number(args[args.indexOf("--max-filesize") + 1]));
    } else if (command === "ffprobe") return { status: 0, stdout: "{}" };
    else {
      const output = args.at(-1)!;
      writeFileSync(output, "");
      truncateSync(output, Number(args[args.indexOf("-fs") + 1]));
    }
    return { status: 0 };
  };
  try {
    const existing = join(root, "existing");
    writeFileSync(existing, "");
    const item = reviewOutputItemBudget("debug", 3);
    const reserved =
      3 *
        (item.schemaFileBytes +
          item.promptFileBytes +
          item.resultFileBytes +
          item.streamFileBytes * 2) +
      item.metadataBytes +
      item.reportsBytes;
    truncateSync(existing, 1024 * 1024 * 1024 - reserved - 100);
    const budget = createReviewOutputBudget(root, "debug", 3);
    for (let index = 0; index < 3; index += 1) {
      const proof = join(root, `proof-${index}`);
      prepareMediaProofArtifacts(
        context,
        proof,
        runner,
        reviewOutputMediaLimits(budget, proof),
        (path, content) => writeReviewOutput(budget, path, content),
      );
    }
    assert.deepEqual(calls, ["curl", "ffprobe", "ffmpeg"]);
    assert.match(
      readFileSync(join(root, "proof-2", "media-proof-summary.md"), "utf8"),
      /exhausted/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("media metadata is admitted before any producer with zero or insufficient allowance", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-media-metadata-"));
  const context = { issue: { body: "https://example.test/proof.mp4" } } as ItemContext;
  try {
    for (const metadataBytes of [0, 1]) {
      let calls = 0;
      const output = join(root, String(metadataBytes));
      assert.throws(
        () =>
          prepareMediaProofArtifacts(
            context,
            output,
            () => {
              calls += 1;
              return { status: 0 };
            },
            { downloadBytes: 100, derivedBytes: 100, metadataBytes },
          ),
        /metadata requires/,
      );
      assert.equal(calls, 0);
      assert.equal(existsSync(output), false);
    }
    const budget = createReviewOutputBudget(root, "debug", 1);
    writeReviewOutput(budget, join(root, "selection"), "x".repeat(budget.item.metadataBytes));
    const output = join(root, "media");
    assert.throws(
      () =>
        prepareMediaProofArtifacts(
          context,
          output,
          () => {
            assert.fail("exhausted run metadata must prevent producer launch");
          },
          reviewOutputMediaLimits(budget, output),
        ),
      /metadata requires/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("partial managed output remains charged after producer failure", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-partial-output-"));
  try {
    const budget = createReviewOutputBudget(root, "debug", 1);
    const partial = join(root, "partial");
    const failure = new Error("producer failed after its first write");
    assert.throws(
      () =>
        produceReviewOutput(
          budget,
          {
            paths: [partial],
            maxBytes: 16,
            maxFiles: 1,
            metadata: true,
          },
          () => {
            writeFileSync(partial, "retained");
            throw failure;
          },
        ),
      (error) => error === failure,
    );
    assert.equal(readFileSync(partial, "utf8"), "retained");
    assert.throws(
      () =>
        writeReviewOutput(budget, join(root, "too-large"), "x".repeat(budget.item.metadataBytes)),
      /metadata exceeded/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("exhausted diagnostic metadata and oversized history preserve existing output", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-diagnostic-output-"));
  try {
    const budget = createReviewOutputBudget(root, "debug", 1);
    const history = join(root, "history.md");
    writeReviewOutput(budget, history, "prior");
    assert.throws(
      () => writeReviewOutput(budget, history, "x".repeat(budget.item.metadataBytes + 1)),
      /metadata exceeded/,
    );
    assert.equal(readFileSync(history, "utf8"), "prior");
    writeReviewOutput(budget, join(root, "metadata"), "x".repeat(budget.item.metadataBytes - 5));
    let launched = false;
    assert.throws(
      () =>
        produceReviewOutput(
          budget,
          {
            paths: [join(root, "failure-diagnostics")],
            maxBytes: 24 * 1024,
            maxFiles: 4,
            metadata: true,
          },
          () => {
            launched = true;
          },
        ),
      /diagnostics exceeded the metadata limit/,
    );
    assert.equal(launched, false);
    assert.equal(existsSync(join(root, "failure-diagnostics")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("media file admission stops before the next download or contact sheet", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-media-files-"));
  const calls: string[] = [];
  const context = {
    issue: { body: "https://example.test/one.mp4 https://example.test/two.mp4" },
  } as ItemContext;
  try {
    prepareMediaProofArtifacts(
      context,
      root,
      (command, args) => {
        calls.push(command);
        if (command === "curl") writeFileSync(args[args.indexOf("--output") + 1]!, "video");
        return { status: 0, stdout: "{}" };
      },
      { downloadBytes: 100, derivedBytes: 100, files: 4 },
    );
    assert.deepEqual(calls, ["curl", "ffprobe"]);
    assert.equal(countFiles(root), 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("64-item none, summary, and debug runs respect live file peaks and preserve evidence hashes", () => {
  const parent = mkdtempSync(join(tmpdir(), "clawsweeper-output-peak-"));
  try {
    for (const retention of ["none", "summary", "debug"] as const) {
      const root = join(parent, retention);
      if (retention === "summary") prepareRetainedReviewOutput(root, "summary");
      else mkdirSync(root);
      for (let index = 0; index < 7; index += 1) {
        writeFileSync(join(root, `global-${index}.json`), "{}");
      }
      const evidence: string[] = [];
      let observedPeak = 0;
      for (let itemNumber = 1; itemNumber <= 64; itemNumber += 1) {
        const reportPath = join(root, `report-${itemNumber}.md`);
        const codexWorkDir = join(root, "codex");
        const proofScratchDir = join(codexWorkDir, "proof-scratch", String(itemNumber));
        mkdirSync(proofScratchDir, { recursive: true });
        writeFileSync(reportPath, `report ${itemNumber}\n`);
        for (const suffix of [
          "prompt.md",
          "schema.json",
          "json",
          "1.codex.stdout.log",
          "1.codex.stderr.log",
        ]) {
          writeFileSync(join(codexWorkDir, `${itemNumber}.${suffix}`), `${suffix}\n`);
        }
        for (let proof = 0; proof < 14; proof += 1) {
          writeFileSync(join(proofScratchDir, `proof-${proof}`), `${proof}\n`);
        }
        if (retention === "debug") {
          writeFileSync(join(root, `local-review-history-${itemNumber}.md`), "history\n");
        }
        for (const path of [
          reportPath,
          join(codexWorkDir, `${itemNumber}.1.codex.stdout.log`),
          join(codexWorkDir, `${itemNumber}.1.codex.stderr.log`),
        ]) {
          evidence.push(createHash("sha256").update(readFileSync(path)).digest("hex"));
        }
        observedPeak = Math.max(observedPeak, countFiles(root));
        pruneReviewOutputItem({
          artifactDir: root,
          codexWorkDir,
          proofScratchDir,
          reportPath,
          itemNumber,
          retention,
        });
      }
      assert.equal(observedPeak, reviewOutputFilePeak(retention, 64));
      assert.equal(evidence.length, 64 * 3);
      assert.ok(evidence.every((digest) => /^[0-9a-f]{64}$/.test(digest)));
      assert.equal(
        countFiles(root),
        retention === "none" ? 7 : retention === "summary" ? 7 + 1 + 64 : 7 + 64 * 21,
      );
      if (retention !== "debug") assert.equal(existsSync(join(root, "codex")), false);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("review result files are rejected before an oversized read", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-result-budget-"));
  try {
    const result = join(root, "result.json");
    writeFileSync(result, "");
    truncateSync(result, 4 * 1024 * 1024 + 1);
    assert.throws(
      () => readBoundedReviewResult(result, 4 * 1024 * 1024),
      /exceeded its .*byte limit/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function countFiles(root: string): number {
  let files = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isDirectory()) pending.push(path);
      else files += 1;
    }
  }
  return files;
}

test("retained output rejects a symlink destination", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-output-link-"));
  try {
    const target = join(root, "target");
    const link = join(root, "link");
    mkdirSync(target);
    symlinkSync(target, link);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.throws(() => prepareRetainedReviewOutput(link, "debug"), /real directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local range validates destinations before review and checks source before publishing in-tree artifacts", (t) => {
  useFakeScanner(t);
  const dir = mkdtempSync(join(tmpdir(), "lrr-target-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  const harness = mkdtempSync(join(tmpdir(), "lrr-artifacts-"));
  t.after(() => {
    rmSync(harness, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  git("init", "-q");
  git("config", "user.name", "Range Tester");
  git("config", "user.email", "test@example.test");
  git("config", "commit.gpgsign", "false");
  git("commit", "--allow-empty", "-qm", "base");
  git("branch", "base-ref");
  const nested = join(dir, "pkg");
  mkdirSync(nested);
  const alias = join(harness, "target-link");
  symlinkSync(dir, alias, "junction");
  const dangling = join(dir, "reports");
  if (process.platform !== "win32") symlinkSync("missing", dangling);
  writeFileSync(join(dir, "feature.txt"), "changed\n");
  git("add", ".");
  git("commit", "-qm", "change");
  const decision = join(harness, "decision.json");
  writeFileSync(
    decision,
    JSON.stringify(
      changelogReviewDecision({
        reviewFindings: [],
        overallCorrectness: "patch is correct",
        workCandidate: "none",
        nextStep: { kind: "none", text: "" },
        realBehaviorProof: {
          status: "sufficient",
          evidenceKind: "terminal",
          needsContributorAction: false,
          summary: "Observed the command.",
        },
      }),
    ),
  );
  const output = join(dir, "review output");
  const codex = writeLocalReviewCodex(harness);
  const run = (target: string | undefined, destination: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/clawsweeper-local.js", import.meta.url)),
        "review",
        "--base",
        "base-ref",
        "--target-repo",
        "openclaw/clawsweeper",
        ...(target ? ["--target-dir", target] : []),
        "--artifact-dir",
        destination,
        "--result-format",
        "json",
        ...args,
      ],
      {
        cwd: target ? harness : nested,
        encoding: "utf8",
        timeout: 60000,
        env: {
          ...process.env,
          CODEX_BIN: codex,
          LOCAL_REVIEW_DECISION: decision,
          LOCAL_REVIEW_CAPTURE: join(harness, "capture.json"),
        },
      },
    );
  for (const args of [[], ["--output-retention", "summary"]]) {
    const invalid = run(dir, join(dir, "feature.txt", "reports"), ...args);
    assert.notEqual(invalid.status, 0);
    assert.equal(existsSync(join(harness, "capture.json")), false);
    assert.equal(readFileSync(join(dir, "feature.txt"), "utf8"), "changed\n");
  }
  if (process.platform !== "win32") {
    const invalid = run(dir, dangling, "--output-retention", "summary");
    assert.notEqual(invalid.status, 0);
    assert.equal(existsSync(join(harness, "capture.json")), false);
    assert.ok(lstatSync(dangling).isSymbolicLink());
  }
  for (const { target, destination, existing, args } of [
    { target: dir, destination: output, existing: false, args: [] },
    { target: dir, destination: output, existing: true, args: [] },
    { target: alias, destination: output, existing: false, args: [] },
    { target: undefined, destination: output, existing: false, args: [] },
    {
      target: nested,
      destination: output,
      existing: false,
      args: ["--output-retention", "summary", "--preflight"],
    },
    {
      target: dir,
      destination: join(alias, "review output"),
      existing: false,
      args: ["--output-retention", "summary", "--preflight"],
    },
  ]) {
    if (existing) mkdirSync(output);
    const result = run(target, destination, ...args);
    assert.equal(result.status, 0, result.stderr);
    const { reports, preflight } = JSON.parse(result.stdout);
    assert.equal(reports[0].review_action, "hand_off");
    assert.equal(reports[0].artifact_path, join(destination, "0.md"));
    assert.equal(readFileSync(reports[0].artifact_path, "utf8"), reports[0].report);
    if (args.length) assert.ok(preflight.block);
    else assert.ok(existsSync(join(output, "selection.json")));
    rmSync(output, { recursive: true });
  }
  writeFileSync(join(dir, "untracked.txt"), "new source");
  const dirty = run(dir, output);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stdout + dirty.stderr, /working tree not clean/);
  assert.equal(existsSync(output), false);
});

test("JSON result output keeps artifact paths nullable", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (value?: unknown) => lines.push(String(value));
  try {
    emitReviewOutput(
      {
        retention: "none",
        resultFormat: "json",
        explicitDestination: false,
        compatibilityRetention: false,
      },
      "completed",
      [{ itemNumber: 42, path: null, markdown: "review" }],
    );
  } finally {
    console.log = original;
  }
  assert.deepEqual(JSON.parse(lines.join("")), {
    status: "completed",
    retention: "none",
    reports: [{ item_number: 42, artifact_path: null, report: "review" }],
  });
});

test("successful empty local selections emit JSON while empty failures defer to the CLI catch", () => {
  assert.equal(localReviewOutputHasPayload("completed", 0), true);
  assert.equal(localReviewOutputHasPayload("failed", 0), false);
  assert.equal(localReviewOutputHasPayload("failed", 1), true);
});

test("new retained modes print the review while legacy explicit paths still print the path", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (value?: unknown) => lines.push(String(value));
  try {
    emitReviewOutput(
      {
        retention: "summary",
        resultFormat: "text",
        explicitDestination: false,
        compatibilityRetention: false,
      },
      "completed",
      [{ path: "/tmp/report.md", markdown: "review result\n" }],
    );
    emitReviewOutput(
      {
        retention: "debug",
        resultFormat: "text",
        explicitDestination: true,
        compatibilityRetention: true,
      },
      "completed",
      [{ path: "/tmp/report.md", markdown: "legacy result\n" }],
    );
  } finally {
    console.log = original;
  }
  assert.deepEqual(lines, ["review result", "/tmp/report.md"]);
});

test("early review failures remain valid JSON", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (value?: unknown) => lines.push(String(value));
  try {
    assert.equal(
      emitReviewFailureJson(
        parseArgs(["--result-format", "json", "--output-retention", "summary"]),
        new Error("scan failed"),
      ),
      true,
    );
  } finally {
    console.log = original;
  }
  assert.deepEqual(JSON.parse(lines.join("")), {
    status: "failed",
    retention: "summary",
    reports: [],
    error: { message: "scan failed" },
  });
});

test("built review CLI emits one complete small JSON failure", { timeout: 15_000 }, () => {
  const env = { ...process.env, CLAWSWEEPER_ACTION_LEDGER_DISABLED: "1" };
  delete env.EXACT_REVIEW_DECISION;
  const result = spawnSync(
    process.execPath,
    [
      "dist/clawsweeper.js",
      "review",
      "--local-only",
      "--target-repo",
      "openclaw/clawsweeper",
      "--result-format",
      "json",
      "--output-retention",
      "invalid",
    ],
    { env, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const expected = {
    status: "failed",
    retention: "none",
    reports: [],
    error: {
      message: '--output-retention must be one of: none, summary, debug (received "invalid").',
    },
  };
  assert.equal(result.stdout, JSON.stringify(expected) + "\n");
  assert.deepEqual(JSON.parse(result.stdout), expected);
});

test(
  "built review CLI drains large JSON failures through a delayed POSIX pipe reader",
  { skip: process.platform === "win32", timeout: 15_000 },
  () => {
    // Escaping expands this small argv value beyond the pipe's capacity without
    // approaching the OS argument limit or needing a dirty-checkout fixture.
    const invalidRetention = "\u0001".repeat(12_000);
    const env = { ...process.env, CLAWSWEEPER_ACTION_LEDGER_DISABLED: "1" };
    delete env.EXACT_REVIEW_DECISION;
    const result = spawnSync(
      "bash",
      [
        "-c",
        [
          '"$1" dist/clawsweeper.js review --local-only --target-repo openclaw/clawsweeper --result-format json --output-retention "$2" | "$1" --eval "$3"',
          'statuses=("${PIPESTATUS[@]}")',
          'printf "pipeline-status:%s,%s\\n" "${statuses[0]}" "${statuses[1]}" >&2',
          '[ "${statuses[0]}" -eq 1 ] && [ "${statuses[1]}" -eq 0 ]',
        ].join("\n"),
        "review-json-pipe",
        process.execPath,
        invalidRetention,
        "setTimeout(() => process.stdin.pipe(process.stdout), 250);",
      ],
      { env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0);
    assert.ok(
      result.stderr === "pipeline-status:1,0\n",
      "writer exits 1, reader exits 0, no stderr",
    );
    const expected = {
      status: "failed",
      retention: "none",
      reports: [],
      error: {
        message: `--output-retention must be one of: none, summary, debug (received ${JSON.stringify(invalidRetention)}).`,
      },
    };
    const expectedBytes = JSON.stringify(expected) + "\n";
    assert.ok(Buffer.byteLength(expectedBytes) > 64 * 1024);
    assert.ok(
      result.stdout === expectedBytes,
      "the pipe must receive exactly one complete JSON result",
    );
    assert.deepEqual(JSON.parse(result.stdout), expected);
  },
);

test("legacy explicit-path failures report compatibility retention in JSON", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (value?: unknown) => lines.push(String(value));
  try {
    assert.equal(
      emitReviewFailureJson(
        parseArgs(["--result-format", "json", "--artifact-dir", "artifacts"]),
        new Error("destination failed"),
      ),
      true,
    );
  } finally {
    console.log = original;
  }
  assert.equal(JSON.parse(lines.join("")).retention, "debug");
});

test("independent review output prunes both ordinary streams without removing another item", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-pair-prune-"));
  try {
    const codexWorkDir = join(root, "codex");
    const proofScratchDir = join(codexWorkDir, "proof-scratch", "42");
    mkdirSync(proofScratchDir, { recursive: true });
    const reportPath = join(root, "42.md");
    writeFileSync(reportPath, "report");
    for (const reviewer of [1, 2]) {
      const work = join(codexWorkDir, `reviewer-${reviewer}`);
      mkdirSync(work);
      for (const suffix of [
        "prompt.md",
        "schema.json",
        "json",
        "1.codex.stdout.log",
        "1.codex.stderr.log",
      ]) {
        writeFileSync(join(work, `42.${suffix}`), "bounded output");
      }
      writeFileSync(join(work, "43.json"), "other item");
    }
    pruneReviewOutputItem({
      artifactDir: root,
      codexWorkDir,
      proofScratchDir,
      reportPath,
      itemNumber: 42,
      retention: "summary",
    });
    assert.equal(countFiles(root), 3); // report + the two other-item results
    for (const reviewer of [1, 2])
      assert.equal(
        readFileSync(join(codexWorkDir, `reviewer-${reviewer}`, "43.json"), "utf8"),
        "other item",
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two independent reviews reserve shared model pools before media admission", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-pair-budget-"));
  try {
    const budget = createReviewOutputBudget(root, "none");
    const ordinary = reviewOutputItemBudget("none", 1);
    const item = configureReviewOutputItems(budget, 1, 2);
    assert.equal(item.resultFileBytes * 2, ordinary.resultFileBytes);
    assert.equal(item.streamFileBytes * 2, ordinary.streamFileBytes);
    const media = join(root, "media");
    mkdirSync(media);
    const limits = reviewOutputMediaLimits(budget, media);
    const staged = reviewOutputMediaLimits(budget, media, true);
    assert.equal(staged.files, Math.floor(limits.files / 2));
    assert.ok(
      (staged.downloadBytes + staged.derivedBytes) * 2 + staged.metadataBytes <=
        budget.mediaMaxBytes,
    );
    assert.equal(limits.downloadBytes, ordinary.mediaDownloadBytes);
    assert.equal(limits.derivedBytes, ordinary.mediaDerivedBytes);
    writeFileSync(join(media, "proof.bin"), "");
    truncateSync(
      join(media, "proof.bin"),
      ordinary.mediaDownloadBytes + ordinary.mediaDerivedBytes,
    );
    let invocations = 0;
    for (const reviewer of [1, 2]) {
      const paths = ["json", "stdout", "stderr"].map((suffix) =>
        join(root, `${reviewer}.${suffix}`),
      );
      produceReviewOutput(
        budget,
        { paths, maxFiles: 4, maxBytes: item.resultFileBytes + 2 * item.streamFileBytes },
        () => {
          invocations++;
          for (const [index, path] of paths.entries()) {
            writeFileSync(path, "");
            truncateSync(path, index === 0 ? item.resultFileBytes : item.streamFileBytes);
          }
        },
      );
    }
    assert.equal(invocations, 2, "both complete output allowances fit beside all admitted media");
    assert.equal(reviewOutputFilePeak("none", 1, 2), reviewOutputFilePeak("none", 1) + 5);
    mkdirSync(join(root, "debug"));
    const debug = createReviewOutputBudget(join(root, "debug"), "debug");
    const singleDebug = reviewOutputItemBudget("debug", 64);
    const pairDebug = configureReviewOutputItems(debug, 64, 2);
    assert.equal(pairDebug.promptFileBytes * 2, singleDebug.promptFileBytes);
    assert.equal(pairDebug.resultFileBytes * 2, singleDebug.resultFileBytes);
    assert.equal(pairDebug.streamFileBytes * 2, singleDebug.streamFileBytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("128-item paired summary prunes schemas before the next item is admitted", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-pair-summary-"));
  try {
    const budget = createReviewOutputBudget(root, "summary", 128);
    const item = configureReviewOutputItems(budget, 128, 2);
    const codexWorkDir = join(root, "codex");
    for (let number = 1; number <= 128; number++) {
      const proofScratchDir = join(codexWorkDir, "proof-scratch", String(number));
      mkdirSync(proofScratchDir, { recursive: true });
      for (const reviewer of [1, 2]) {
        const work = join(codexWorkDir, `reviewer-${reviewer}`);
        mkdirSync(work, { recursive: true });
        const paths = [
          "prompt.md",
          "schema.json",
          "json",
          "1.codex.stdout.log",
          "1.codex.stderr.log",
        ].map((suffix) => join(work, `${number}.${suffix}`));
        produceReviewOutput(
          budget,
          {
            paths,
            maxFiles: 5,
            maxBytes:
              item.schemaFileBytes +
              item.promptFileBytes +
              item.resultFileBytes +
              2 * item.streamFileBytes,
          },
          () => {
            for (const path of paths) writeFileSync(path, "{}");
          },
        );
      }
      const reportPath = join(root, `${number}.md`);
      writeReviewOutput(budget, reportPath, "report", "report");
      pruneReviewOutputItem({
        artifactDir: root,
        codexWorkDir,
        proofScratchDir,
        reportPath,
        itemNumber: number,
        retention: "summary",
      });
      assert.equal(countFiles(root), number);
    }
    assert.equal(existsSync(codexWorkDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
