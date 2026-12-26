import { sha256 } from "./content-hash.js";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentRunner } from "./agent-runner.js";
import { codexEnv, PUBLIC_CODEX_MODEL } from "./codex-env.js";
import { UserFacingCommandError } from "./command.js";

export interface LocalReviewSettings {
  fallbacks: string[];
  model: string | null;
  localCodexBin?: string | undefined;
}

function relativeOperatorLauncher(
  source: string,
  configured: string | undefined,
): string | undefined {
  if (!configured || !(configured.includes("/") || configured.includes(sep))) return undefined;
  // A rooted Windows path without a drive letter still depends on the working directory's drive.
  if (
    isAbsolute(configured) &&
    !(process.platform === "win32" && parse(configured).root.length === 1)
  )
    return undefined;
  const root = realpathSync.native(source);
  // POSIX resolves each symlink before a following "..". Joining or resolving
  // here would select a different launcher before the filesystem sees it.
  const candidate =
    process.platform === "win32" ? resolve(root, configured) : root + "/" + configured;
  let location: string;
  let executable: string;
  try {
    location = join(realpathSync.native(dirname(candidate)), basename(candidate));
    executable = realpathSync.native(candidate);
  } catch {
    throw new UserFacingCommandError(
      "Unable to resolve relative CODEX_BIN from the reviewed repository. Set CODEX_BIN to the installed launcher path.",
    );
  }
  // An operator launcher can be a symlink. Both its location and destination
  // must stay outside the repository that supplies review input.
  for (const path of [candidate, location, executable]) {
    const rel = relative(root, path);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
      throw new UserFacingCommandError(
        "A relative CODEX_BIN must select an operator-installed launcher outside the reviewed checkout.",
      );
  }
  return location;
}

export function readLocalReviewSettings(
  source: string,
  workspace: string,
  requestedModel: string,
): LocalReviewSettings {
  if (agentRunner() !== "codex") return { fallbacks: [], model: null };
  // Bind a configured relative launcher before changing cwd. Bare commands use
  // the operator PATH, and the settings worker runs in private scratch.
  const env = codexEnv();
  const localCodexBin = relativeOperatorLauncher(source, env.CODEX_BIN?.trim());
  if (localCodexBin) env.CODEX_BIN = localCodexBin;
  const worker = fileURLToPath(new URL("./codex-policy-worker.js", import.meta.url));
  const result = spawnSync(process.execPath, [worker, source], {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 8192,
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason =
      (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
        ? "timeout"
        : result.stdout?.trim();
    const position = /^config ([1-9]\d{0,6}) ([1-9]\d{0,6})$/.exec(reason ?? "");
    const messages: Record<string, string> = {
      launcher:
        "Could not start the Codex launcher. Check CODEX_BIN, PATH and executable permissions.",
      timeout:
        "Codex settings discovery timed out. Check that the configured launcher responds to app-server requests.",
      unsupported:
        "The Codex launcher does not support the requested app-server method. Use a CLI with config/read support.",
      config:
        "Codex rejected the configuration. Check the profile and trusted project config.toml files.",
      initialize: "Codex rejected app-server initialization. Check the configured CLI version.",
      limit:
        "Codex project settings exceeded the review limit. Reduce the model or policy filename list.",
      interrupted: "Codex settings discovery was interrupted. Retry the review.",
      exit: "Codex app-server exited before returning settings. Check that the configured launcher can start.",
    };
    throw new UserFacingCommandError(
      position
        ? `Codex rejected config.toml at line ${position[1]}, column ${position[2]}. Correct the indicated setting and retry.`
        : reason && Object.hasOwn(messages, reason)
          ? messages[reason]!
          : "Codex returned an invalid settings response. Check the configured CLI and its app-server config/read support.",
    );
  }
  const settings: LocalReviewSettings = JSON.parse(result.stdout);
  const explicit = requestedModel.trim();
  if (explicit && explicit !== PUBLIC_CODEX_MODEL) settings.model = explicit;
  if (localCodexBin) settings.localCodexBin = localCodexBin;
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
