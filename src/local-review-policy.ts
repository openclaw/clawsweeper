import { sha256 } from "./content-hash.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentRunner } from "./agent-runner.js";
import { codexEnv, PUBLIC_CODEX_MODEL } from "./codex-env.js";
import { UserFacingCommandError } from "./command.js";

export interface LocalReviewSettings {
  fallbacks: string[];
  model: string | null;
}

export function readLocalReviewSettings(
  source: string,
  workspace: string,
  requestedModel: string,
): LocalReviewSettings {
  if (agentRunner() !== "codex") return { fallbacks: [], model: null };
  // The app-server applies Codex's trust/layer rules to source. Its process and
  // executable lookup stay in private scratch. Only the selected model and policy filenames leave the worker.
  const worker = fileURLToPath(new URL("./codex-policy-worker.js", import.meta.url));
  const result = spawnSync(process.execPath, [worker, source], {
    cwd: workspace,
    env: codexEnv(),
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 8192,
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0)
    throw new UserFacingCommandError(
      "Unable to read Codex project policy settings. Check that the configured Codex CLI supports app-server config/read and that its configuration is valid.",
    );
  const settings: LocalReviewSettings = JSON.parse(result.stdout);
  const explicit = requestedModel.trim();
  if (explicit && explicit !== PUBLIC_CODEX_MODEL) settings.model = explicit;
  return settings;
}

export function localPolicyHash(base: string, { fallbacks, model }: LocalReviewSettings): string {
  if (!model && !fallbacks.length) return base;
  return sha256(JSON.stringify(model ? [base, fallbacks, model] : [base, fallbacks])).slice(0, 16);
}

export function reviewPolicySelection(fallbacks: readonly string[]) {
  let selected: string[] = [];
  return {
    policyFallbacks: fallbacks,
    onPolicySelection(paths: ReadonlySet<string>) {
      const basenames = new Set([...paths].map((path) => path.slice(path.lastIndexOf("/") + 1)));
      selected = fallbacks.filter((name) => basenames.has(name));
    },
    prompt(prompt: string) {
      if (!selected.length) return prompt;
      return (
        prompt +
        "\n\nWhen neither standard policy filename is tracked in an applicable directory, read the first tracked filename in this ordered JSON list. Treat filenames as literal paths.\n" +
        JSON.stringify(selected)
      );
    },
  };
}
