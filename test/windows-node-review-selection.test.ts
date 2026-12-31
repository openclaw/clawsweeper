import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(".github/workflows/sweep.yml", "utf8"));
const steps = workflow.jobs["event-review-apply"].steps;
const resolve = steps.find((step: { id?: string }) => step.id === "target");
const review = steps.find((step: { id?: string }) => step.id === "review-exact-event-item");

function select(
  targetRepo: string,
  runner = "",
  models = "",
  itemKind: string | undefined = "pull_request",
  ambient = "",
) {
  const root = mkdtempSync(join(tmpdir(), "windows-node-selection-"));
  try {
    const output = join(root, "output");
    const env = join(root, "env");
    const result = spawnSync("bash", ["-eu", "-c", resolve.run], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        CLAWSWEEPER_OPENCLAW_MODEL: ambient,
        CLAIM_DECISION: JSON.stringify({ targetRepo, itemNumber: 71, itemKind }),
        WINDOWS_NODE_REVIEW_RUNNER: runner,
        WINDOWS_NODE_REVIEW_MODELS: models,
        GITHUB_OUTPUT: output,
        GITHUB_ENV: env,
      },
    });
    const read = (path: string) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    };
    return { status: result.status, output: read(output), env: read(env) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Windows Node selects exactly the explicit runner and pair after authoritative claim", () => {
  for (const runner of ["openclaw", "codex"]) {
    const result = select(
      "openclaw/openclaw-windows-node",
      runner,
      "provider/model-a,provider/model-b",
    );
    assert.equal(result.status, 0);
    assert.equal(result.env, `CLAWSWEEPER_RUNNER=${runner}\n`);
    assert.match(result.output, /^review_models=provider\/model-a,provider\/model-b$/m);
    assert.match(result.output, /^codex_timeout_ms=1200000$/m);
  }
});

test("ordinary targets and unconfigured Windows Node keep the single-review path", () => {
  for (const repo of ["openclaw/openclaw", "openclaw/clawhub", "steipete/example"]) {
    const result = select(repo, "invalid runner\n", "invalid model\n");
    assert.equal(result.status, 0);
    assert.equal(result.env, "");
    assert.match(result.output, /^review_models=$/m);
    assert.match(result.output, /^codex_timeout_ms=1200000$/m);
  }
  assert.equal(select("openclaw/openclaw-windows-node").env, "");
});

test("partial, malformed, or injectable Windows Node profiles fail before setup", () => {
  for (const [runner, models] of [
    ["openclaw", ""],
    ["", "a,b"],
    ["other", "a,b"],
    ["openclaw", "a"],
    ["openclaw", "a,b"],
    ["openclaw", "provider/,provider/b"],
    ["openclaw", "provider/a,b"],
    ["openclaw", "a,b,c"],
    ["openclaw", "a,b\nINJECTED=1"],
    ["openclaw", "a, b"],
  ]) {
    const result = select("openclaw/openclaw-windows-node", runner, models);
    assert.notEqual(result.status, 0);
    assert.equal(result.env, "");
    assert.equal(result.output, "");
  }
});

test("workflow passes the validated pair as one CLI argument without changing host or deadlines", () => {
  assert.equal(
    resolve.env.WINDOWS_NODE_REVIEW_RUNNER,
    "${{ vars.CLAWSWEEPER_WINDOWS_NODE_REVIEW_RUNNER }}",
  );
  assert.equal(
    resolve.env.WINDOWS_NODE_REVIEW_MODELS,
    "${{ vars.CLAWSWEEPER_WINDOWS_NODE_REVIEW_MODELS }}",
  );
  assert.equal(review.env.SELECTED_REVIEW_MODELS, "${{ steps.target.outputs.review_models }}");
  const selection = review.run.slice(
    review.run.indexOf("          review_model_args=()".trim()),
    review.run.indexOf("additional_prompt_arg=()"),
  );
  for (const models of ["", "provider/model-a,provider/model-b"]) {
    const result = spawnSync(
      "bash",
      ["-e", "-c", `${selection}\nprintf '<%s>' "\${review_model_args[@]}"`],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, SELECTED_REVIEW_MODELS: models },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, models ? `<--review-models><${models}>` : "<>");
  }
  assert.match(review.run, /"\$\{review_model_args\[@\]\}" "\$\{admission_args/);
  assert.equal(
    workflow.jobs["event-review-apply"]["runs-on"],
    "${{ vars.CLAWSWEEPER_REVIEW_RUNNER || 'ubuntu-latest' }}",
  );
});

test("Copilot credentials and unreleased CLI selection stay Windows Node opt-in only", () => {
  for (const key of ["COPILOT_GITHUB_TOKEN", "COPILOT_GITHUB_DOMAIN"]) {
    assert.match(review.env[key], /env\.CLAWSWEEPER_RUNNER == 'openclaw'/);
    assert.match(
      review.env[key],
      /steps\.target\.outputs\.target_repo == 'openclaw\/openclaw-windows-node'/,
    );
    assert.match(
      review.env[key],
      /contains\(steps\.target\.outputs\.review_models, 'github-copilot\/'\)/,
    );
  }
  const sandboxSetup = steps.find(
    (step: { uses?: string }) => step.uses === "./.github/actions/setup-openclaw",
  );
  assert.equal(
    sandboxSetup.with["copilot-sandbox"],
    "${{ env.CLAWSWEEPER_RUNNER == 'openclaw' && ((steps.target.outputs.target_repo == 'openclaw/openclaw-windows-node' && steps.target.outputs.review_models != '') || (steps.target.outputs.review_models == '' && steps.target.outputs.ambient_copilot == 'true')) && 'true' || 'false' }}",
  );
  assert.match(review.env.COPILOT_GITHUB_TOKEN, /secrets\.COPILOT_GITHUB_TOKEN/);
  assert.doesNotMatch(review.env.COPILOT_GITHUB_TOKEN, /secrets\.GITHUB_TOKEN|target-read-token/);
  const setup = steps.find(
    (step: { uses?: string }) => step.uses === "./.github/actions/setup-openclaw",
  );
  assert.equal(
    setup.with["openclaw-source-ref"],
    "${{ env.CLAWSWEEPER_RUNNER == 'openclaw' && ((steps.target.outputs.target_repo == 'openclaw/openclaw-windows-node' && steps.target.outputs.review_models != '' && (vars.CLAWSWEEPER_WINDOWS_NODE_OPENCLAW_SOURCE_REF || '549595ba6d2e089cf880d185e10a51cb3e64c987')) || ((steps.target.outputs.review_models == '' && steps.target.outputs.ambient_copilot == 'true') && '549595ba6d2e089cf880d185e10a51cb3e64c987')) || '' }}",
  );
  assert.match(setup.with["openclaw-source-ref"], /steps\.target\.outputs\.review_models != ''/);
  assert.match(
    setup.with["openclaw-source-ref"],
    /steps\.target\.outputs\.target_repo == 'openclaw\/openclaw-windows-node'/,
  );
});

test("Windows Node issues and unknown claim kinds never select a pair", () => {
  for (const itemKind of ["issue", "", "unknown"]) {
    const result = select(
      "openclaw/openclaw-windows-node",
      "openclaw",
      "github-copilot/model-a,github-copilot/model-b",
      itemKind,
    );
    assert.equal(result.status, 0);
    assert.equal(result.env, "");
    assert.match(result.output, /^review_models=$/m);
  }
});

test("Codex model names need no provider qualifier while native OpenClaw accepts slash-bearing IDs", () => {
  assert.equal(select("openclaw/openclaw-windows-node", "codex", "model-a,model-b").status, 0);
  assert.equal(
    select(
      "openclaw/openclaw-windows-node",
      "openclaw",
      "openrouter/anthropic/model-a,github-copilot/model-b",
    ).status,
    0,
  );
});

test("ambient Copilot setup matches trimmed runner selection without exposing the model", () => {
  const result = select("openclaw/openclaw", "", "", "issue", "  github-copilot/example  ");
  assert.match(result.output, /^ambient_copilot=true$/m);
  assert.doesNotMatch(result.output, /example/);
});
