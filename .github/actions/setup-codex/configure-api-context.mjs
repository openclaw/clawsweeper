import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// These API models expose 1,050,000 total tokens and reserve 128,000 for output.
// Other model selections retain their native limits and existing setup behavior.
const longContextModels = new Set([
  "gpt-6-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);

const catalogueAttempts = 5;

function withApiContext(model, version) {
  if (!longContextModels.has(model?.slug)) return model;
  if (
    typeof model.model_messages !== "object" ||
    model.model_messages === null ||
    Array.isArray(model.model_messages) ||
    !Array.isArray(model.supported_reasoning_levels) ||
    typeof model.shell_type !== "string" ||
    model.supported_in_api !== true ||
    !Number.isInteger(model.context_window) ||
    model.context_window <= 0 ||
    !Number.isInteger(model.max_context_window) ||
    model.max_context_window <= 0 ||
    !/^\d+\.\d+\.\d+$/.test(model.minimal_client_version ?? "") ||
    version.localeCompare(model.minimal_client_version, undefined, { numeric: true }) < 0 ||
    typeof model.node_repl_auto_review_required !== "boolean" ||
    typeof model.node_repl_disabled !== "boolean"
  ) {
    throw new Error("Complete native model metadata is required.");
  }
  return {
    ...model,
    context_window: 922_000,
    max_context_window: 922_000,
    auto_compact_token_limit: 700_000,
    effective_context_window_percent: 95,
  };
}

// Raw-content 503s can outlast the retries, so read the same release tag over git.
// Discard git output: only the fixed messages here reach the log.
function fetchCatalogueWithGit(version) {
  console.error("Native model catalogue: trying the pinned release over git.");
  const path = "codex-rs/models-manager/models.json";
  const root = mkdtempSync(join(tmpdir(), "codex-catalogue-"));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { stdio: "ignore", timeout: 60_000 });
  try {
    git("init", "--quiet");
    git("remote", "add", "origin", "https://github.com/openai/codex");
    git("fetch", "--depth=1", "--filter=blob:none", "origin", `refs/tags/rust-v${version}`);
    git("checkout", "FETCH_HEAD", "--", path);
    return readFileSync(join(root, path), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// GitHub raw content intermittently fails with 5xx, 429 or dropped connections.
// Retry only those, and report only the status: errors can contain private routing details.
async function fetchCatalogue(version) {
  for (let attempt = 1; ; attempt += 1) {
    let failure = "network error";
    let retryable = true;
    try {
      const response = await fetch(
        `https://raw.githubusercontent.com/openai/codex/rust-v${version}/codex-rs/models-manager/models.json`,
        { signal: AbortSignal.timeout(30_000) },
      );
      if (response.ok) return await response.text();
      failure = `HTTP ${response.status}`;
      retryable = response.status === 429 || response.status >= 500;
    } catch {
      // Network errors and timeouts keep the retryable default.
    }
    console.error(
      `Native model catalogue attempt ${attempt} of ${catalogueAttempts} failed: ${failure}`,
    );
    if (!retryable) throw new Error("Native model catalogue unavailable.");
    if (attempt === catalogueAttempts) return fetchCatalogueWithGit(version);
    await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** (attempt - 1)));
  }
}

async function configure() {
  const modelId = process.env.CLAWSWEEPER_INTERNAL_MODEL;
  if (!longContextModels.has(modelId)) {
    console.log("Direct API context override not applied; retaining native model limits.");
    return;
  }
  const home = process.env.CODEX_HOME;
  const version = process.argv[2];
  if (!home || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version ?? "")) {
    throw new Error("Missing setup inputs.");
  }
  const document = JSON.parse(await fetchCatalogue(version));
  if (
    !Array.isArray(document.models) ||
    !document.models.some((model) => model?.slug === modelId)
  ) {
    throw new Error("Selected native model metadata is required.");
  }
  // The catalogue is authoritative, not an overlay: retain native reviewer and
  // sibling metadata, changing only the documented API models' context allowance.
  const catalog = {
    ...document,
    models: document.models.map((model) => withApiContext(model, version)),
  };
  const catalogPath = join(home, "api-models.json");
  const configPath = join(home, "config.toml");
  const config = readFileSync(configPath, "utf8");
  writeFileSync(catalogPath, JSON.stringify(catalog), { mode: 0o600 });
  chmodSync(catalogPath, 0o600);
  writeFileSync(
    configPath,
    [
      "model_context_window = 922000",
      "model_auto_compact_token_limit = 700000",
      'model_auto_compact_token_limit_scope = "total"',
      `model_catalog_json = ${JSON.stringify(catalogPath)}`,
      "",
      config,
    ].join("\n"),
    { mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  console.log(
    "Configured direct API context with native model metadata and total-token compaction.",
  );
}

configure().catch(() => {
  // Native metadata and errors can contain private model routing identifiers.
  console.error(
    "Direct API context setup failed; check the pinned client and native model catalogue.",
  );
  process.exitCode = 1;
});
