import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { parse } from "yaml";

import { readText } from "../helpers.ts";
import {
  buildScriptEmitsMainBundle,
  buildScriptEmitsRepairBundle,
  sourceSparseCheckoutEntries,
  sparseEntriesCover,
  workflowBuildScripts,
  SPARSE_REPAIR_BUILD_WORKFLOWS,
} from "./workflow-sparse-checkout-helpers.ts";

const REPAIR_RUNTIME_PATHS = [
  ".github/actions/setup-pnpm",
  "config/automation-limits.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.repair.json",
] as const;

const MAIN_BUNDLE = "dist/clawsweeper.js";

type CheckoutAuditStep = { uses?: string; with?: Record<string, unknown> };

function assertNoInheritedSparseCheckout(steps: CheckoutAuditStep[], site: string): void {
  const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
  for (const checkout of checkouts.slice(0, -1)) {
    assert.equal(
      checkout.with?.["sparse-checkout"],
      undefined,
      `${site}: a sparse checkout before another checkout can leave inherited sparse configuration`,
    );
  }
}

test("workflow jobs never run a sparse checkout before another checkout", () => {
  for (const workflowPath of fs.globSync(".github/workflows/*.yml").sort()) {
    const workflow = parse(readText(workflowPath)) as {
      jobs?: Record<string, { steps?: CheckoutAuditStep[] }>;
    };
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      assertNoInheritedSparseCheckout(job.steps ?? [], `${workflowPath}:${jobName}`);
    }
  }
});

test("checkout audit rejects the early helper sparse checkout from the reverted landing", () => {
  assert.throws(
    () =>
      assertNoInheritedSparseCheckout(
        [
          {
            uses: "actions/checkout@v7",
            with: {
              "sparse-checkout": "scripts/control-plane-curl.sh",
              "sparse-checkout-cone-mode": false,
            },
          },
          { uses: "actions/checkout@v7" },
          { uses: "./.github/actions/setup-pnpm" },
        ],
        "reverted sweep job",
      ),
    /inherited sparse configuration/,
  );
});

test("every review and apply setup-pnpm step follows a full checkout at its action path", () => {
  const workflows = ["sweep.yml", "review-plan.yml"].map(
    (file) =>
      parse(readText(`.github/workflows/${file}`)) as {
        jobs: Record<string, { steps?: CheckoutAuditStep[] }>;
      },
  );
  let audited = 0;
  for (const [jobName, job] of workflows.flatMap((workflow) => Object.entries(workflow.jobs))) {
    const steps = job.steps ?? [];
    for (const [index, step] of steps.entries()) {
      const actionPath = step.uses?.match(/^\.\/(.*)\.github\/actions\/setup-pnpm$/)?.[1];
      if (actionPath === undefined) continue;
      audited++;
      const checkout = steps
        .slice(0, index)
        .findLast(
          (candidate) =>
            candidate.uses?.startsWith("actions/checkout@") &&
            String(candidate.with?.path ?? "").replace(/\/$/, "") === actionPath.replace(/\/$/, ""),
        );
      assert.ok(checkout, `${jobName}: setup-pnpm requires a preceding source checkout`);
      assert.equal(
        checkout.with?.["sparse-checkout"],
        undefined,
        `${jobName}: setup-pnpm requires a full checkout`,
      );
    }
  }
  assert.ok(audited > 0, "must audit review and apply setup-pnpm consumers");
});

test("sparse repair build workflows include runtime dependencies", () => {
  for (const workflowPath of SPARSE_REPAIR_BUILD_WORKFLOWS) {
    const buildScripts = workflowBuildScripts(workflowPath);
    assert.ok(
      buildScripts.some(buildScriptEmitsRepairBundle),
      `${workflowPath} must build the repair bundle, got ${JSON.stringify(buildScripts)}`,
    );

    const entries = sourceSparseCheckoutEntries(workflowPath);
    assert.ok(entries.includes("src"), `${workflowPath} must checkout the complete src tree`);
    assert.equal(
      entries.filter((entry) => entry.startsWith("src/")).length,
      0,
      `${workflowPath} must not maintain individual src entries`,
    );
    for (const requiredPath of REPAIR_RUNTIME_PATHS) {
      assert.ok(
        sparseEntriesCover(entries, requiredPath),
        `${workflowPath} missing ${requiredPath}`,
      );
    }
  }
});

test("every workflow job that runs the main bundle directly obtains it", () => {
  const audited: string[] = [];
  for (const workflowPath of fs.globSync(".github/workflows/*.yml").sort()) {
    const text = fs.readFileSync(workflowPath, "utf8");
    if (!text.includes(MAIN_BUNDLE)) continue;
    const workflow = parse(text) as {
      jobs?: Record<
        string,
        { steps?: { uses?: unknown; run?: unknown; with?: Record<string, unknown> }[] }
      >;
    };
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = job.steps ?? [];
      // Direct invocations only. A job that reaches the bundle through a package
      // script is not audited here, because build-script values can be GitHub
      // expressions that only a live run resolves.
      if (!steps.some((step) => String(step.run ?? "").includes(MAIN_BUNDLE))) continue;
      const site = `${workflowPath}:${jobName}`;
      audited.push(site);

      const buildScripts = steps
        .filter((step) => String(step.uses ?? "").includes("actions/setup-pnpm"))
        .map((step) => String(step.with?.["build-script"] ?? ""));
      assert.ok(
        buildScripts.some(buildScriptEmitsMainBundle),
        `${site} runs ${MAIN_BUNDLE} but no build-script emits it: ${JSON.stringify(buildScripts)}`,
      );

      // The main build reads tsconfig.json, so a curated checkout has to carry it.
      const buildIndex = steps.findIndex(
        (step) =>
          String(step.uses ?? "").includes("actions/setup-pnpm") &&
          buildScriptEmitsMainBundle(String(step.with?.["build-script"] ?? "")),
      );
      const checkout = steps
        .slice(0, buildIndex)
        .findLast((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
      const sparseCheckout = checkout?.with?.["sparse-checkout"];
      if (typeof sparseCheckout === "string") {
        const entries = sparseCheckout
          .split(/\r?\n/)
          .map((entry) => entry.trim())
          .filter(Boolean);
        assert.ok(
          sparseEntriesCover(entries, "tsconfig.json"),
          `${site} builds ${MAIN_BUNDLE} from a sparse checkout that omits tsconfig.json`,
        );
      }
    }
  }
  assert.ok(audited.length > 0, `no job invoking ${MAIN_BUNDLE} was audited`);
});

test("review jobs upload completed reviews without automatic live proof", () => {
  const workflow = parse(fs.readFileSync(".github/workflows/sweep.yml", "utf8")) as {
    jobs?: Record<string, { steps?: { name?: unknown; run?: unknown; uses?: unknown }[] }>;
  };
  for (const jobName of ["event-review-apply"]) {
    const steps = workflow.jobs?.[jobName]?.steps ?? [];
    const review = steps.findIndex((step) => String(step.name ?? "").startsWith("Review "));
    const upload = steps.findIndex(
      (step, index) =>
        index > review && String(step.uses ?? "").startsWith("actions/upload-artifact@"),
    );
    assert.ok(review >= 0 && upload > review, jobName);
    assert.equal(
      steps.some((step) => String(step.run ?? "").includes("live-proof-review")),
      false,
      jobName,
    );
  }
});

test("publication lanes ignore retired live-proof attachments", () => {
  const publicationSites: string[] = [];
  for (const workflowPath of fs.globSync(".github/workflows/*.yml").sort()) {
    const workflow = parse(fs.readFileSync(workflowPath, "utf8")) as {
      jobs?: Record<
        string,
        {
          steps?: { id?: unknown; if?: unknown; name?: unknown; run?: unknown }[];
        }
      >;
    };
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = job.steps ?? [];
      const runs = steps.map((step) => String(step.run ?? ""));
      const directPublication = runs.some(
        (run) =>
          run.includes("repair:publish-event-result") ||
          run.includes("repair:exact-review-batch commit"),
      );
      const artifactPublication =
        runs.some((run) => run.includes("pnpm run apply-artifacts")) &&
        runs.some((run) => /repair:publish-main[\s\S]*--path ["']records\//.test(run));
      if (!directPublication && !artifactPublication) continue;
      const site = `${workflowPath}:${jobName}`;
      publicationSites.push(site);
      if (site === ".github/workflows/sweep.yml:event-review-apply") {
        const directSetup = steps.find((step) => step.id === "direct-setup-state");
        assert.doesNotMatch(String(directSetup?.if ?? ""), /live-proof|live_proof/, site);
        continue;
      }
      if (site === ".github/workflows/exact-review-batch-publish.yml:publish") {
        assert.doesNotMatch(
          fs.readFileSync("scripts/prepare-exact-review-batch.mjs", "utf8"),
          /live-proof-publish-artifacts/,
          site,
        );
        continue;
      }
      assert.ok(
        runs.every((run) => !run.includes("live-proof-publish-artifacts")),
        site,
      );
    }
  }
  assert.equal(publicationSites.length, 3, JSON.stringify(publicationSites));
});

test("state-hydrating sparse repair workflows keep hydration dependencies", () => {
  for (const workflowPath of SPARSE_REPAIR_BUILD_WORKFLOWS) {
    const entries = sourceSparseCheckoutEntries(workflowPath);
    for (const requiredPath of [
      "scripts/hydrate-state.ts",
      "scripts/prepare-worker-record-cache.ts",
      "scripts/worker-blobs.ts",
      "scripts/worker-records.ts",
    ]) {
      assert.ok(
        sparseEntriesCover(entries, requiredPath),
        `${workflowPath} missing ${requiredPath}`,
      );
    }
  }
});

test("CI and CodeQL avoid fragile lazy promisor checkouts", () => {
  for (const [workflowPath, jobNames] of [
    [".github/workflows/ci.yml", ["check-fast", "check-tests", "check-coverage"]],
    [".github/workflows/codeql.yml", ["analyze"]],
  ] as const) {
    const workflow = parse(readText(workflowPath)) as {
      jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown> }> }>;
    };
    for (const jobName of jobNames) {
      const checkout = workflow.jobs[jobName]!.steps.find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      assert.ok(checkout, `${workflowPath}:${jobName} must check out its source`);
      assert.equal(checkout.with?.["sparse-checkout"], undefined);
      assert.equal(checkout.with?.filter, undefined);
    }
  }
});

test("repair build emits the bounded Codex process worker", () => {
  const config = JSON.parse(fs.readFileSync("tsconfig.repair.json", "utf8")) as {
    include?: string[];
  };
  assert.ok(config.include?.includes("src/codex-output-capture.ts"));
  assert.ok(config.include?.includes("src/codex-process-worker.ts"));
});

test("repair comment router workflow preserves repository dispatch target branch", () => {
  const workflow = readText(".github/workflows/repair-comment-router.yml");

  assert.match(workflow, /target_branch:\n\s+description:/);
  assert.match(
    workflow,
    /DISPATCH_TARGET_BRANCH: \$\{\{ github\.event\.client_payload\.target_branch \|\| '' \}\}/,
  );
  assert.match(workflow, /target_branch="\$\{DISPATCH_TARGET_BRANCH\}"/);
  assert.equal(
    [
      ...workflow.matchAll(
        /if \[ -n "\$target_branch" \]; then\n\s+args\+=\(--target-branch "\$target_branch"\)\n\s+fi/g,
      ),
    ].length,
    1,
  );
});

test("repair comment router sparse checkout includes action ledger runtime", () => {
  const entries = sourceSparseCheckoutEntries(".github/workflows/repair-comment-router.yml");

  for (const requiredPath of [
    "src/action-ledger-files.ts",
    "src/action-ledger-runtime.ts",
    "src/action-ledger.ts",
  ]) {
    assert.ok(
      sparseEntriesCover(entries, requiredPath),
      `repair comment router missing ${requiredPath}`,
    );
  }
});

test("sweep workflow preserves one claimed target branch through exact review", () => {
  const workflow = readText(".github/workflows/sweep.yml");
  const planner = readText(".github/workflows/review-plan.yml");
  const dispatchTargetBranchResolver =
    /DISPATCH_TARGET_BRANCH: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.target_branch \|\| github\.event\.client_payload\.target_branch \|\| 'main' \}\}/g;

  assert.match(planner, /target_branch:\n\s+description: "Target repository branch to review"/);
  assert.equal([...planner.matchAll(dispatchTargetBranchResolver)].length, 1);
  assert.match(planner, /target_branch="\$\{DISPATCH_TARGET_BRANCH\}"/);
  assert.match(
    workflow,
    /CLAIM_TARGET_BRANCH: \$\{\{ fromJSON\(steps\.claim-exact-review-queue\.outputs\.decision\)\.targetBranch \}\}/,
  );
  assert.match(workflow, /workflow -- exact-review-admission/);
  const checkout =
    workflow.match(
      /- name: Check out target repository[\s\S]*?review-target-checkout\.sh[^\n]*/,
    )?.[0] ?? "";
  assert.match(checkout, /TARGET_BRANCH: \$\{\{ steps\.live-item\.outputs\.target_branch \}\}/);
  assert.match(checkout, /"\$CHECKOUT_DIR" "\$TARGET_BRANCH"$/);
});

test("workflows publish only Git paths their state checkout contains", () => {
  type StateStep = { uses?: string; run?: string; with?: Record<string, unknown> };
  const entriesOf = (value: unknown) =>
    String(value ?? "")
      .split(/\r?\n/)
      .map((entry) => entry.trim().replace(/^\/|\/$/g, ""))
      .filter(Boolean);
  const setupState = parse(readText(".github/actions/setup-state/action.yml")) as {
    runs: { steps: Array<{ name?: string; with?: Record<string, unknown> }> };
  };
  const defaultEntries = entriesOf(
    setupState.runs.steps.find((step) => step.name === "Check out operational state")?.with?.[
      "sparse-checkout"
    ],
  );
  assert.ok(defaultEntries.includes("results"));

  const published: string[] = [];
  for (const file of fs.readdirSync(".github/workflows").filter((name) => name.endsWith(".yml"))) {
    const workflow = parse(readText(`.github/workflows/${file}`)) as {
      jobs?: Record<string, { steps?: StateStep[] }>;
    };
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = job.steps ?? [];
      const setup = steps.find((step) => step.uses?.endsWith("/.github/actions/setup-state"));
      if (!setup) continue;
      const custom = entriesOf(setup.with?.["sparse-checkout"]);
      const entries = custom.length > 0 ? custom : defaultEntries;
      for (const step of steps) {
        if (!step.run?.includes("repair:publish-main")) continue;
        for (const match of step.run.matchAll(/--path\s+["']?([^\s"'\\]+)/g)) {
          const path = match[1]!;
          // Records go to the Worker, and a variable path names no checkout entry.
          if (path.startsWith("records/") || path.startsWith("$")) continue;
          published.push(`${file}:${jobName}:${path}`);
          assert.ok(
            sparseEntriesCover(entries, path),
            `${file}:${jobName} publishes ${path}, which its state checkout excludes`,
          );
        }
      }
    }
  }
  for (const file of ["audit.yml", "review-plan.yml"]) {
    assert.ok(
      published.some((site) => site.startsWith(`${file}:`)),
      file,
    );
  }
});
