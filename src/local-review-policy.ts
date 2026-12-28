import { sha256 } from "./content-hash.js";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentRunner } from "./agent-runner.js";
import { untrustedCodexEnv, PUBLIC_CODEX_MODEL, type CodexEnvOptions } from "./codex-env.js";
import { resolveWindowsCommand, UserFacingCommandError } from "./command.js";
import {
  boundCodexLauncher,
  codexProcessCommand,
  supportsLocalDecisionThreads,
} from "./codex-spawn.js";

export type LocalCodexEnvironment = {
  CODEX_BIN?: string | undefined;
  CODEX_HOME?: string | undefined;
  CODEX_BIN_ARGS?: string | undefined;
  PATH?: string | undefined;
};

export type LocalDecisionThread = "stock" | "requested";

export interface LocalReviewSettings {
  fallbacks: string[];
  model: string | null;
  localDecisionThread?: LocalDecisionThread | undefined;
  localCodexEnv?: LocalCodexEnvironment | undefined;
}

function relativeToSource(path: string) {
  return !isAbsolute(path) || (process.platform === "win32" && parse(path).root.length === 1);
}

function sourcePath(source: string, path: string) {
  // Let the POSIX filesystem resolve a symlink before a subsequent "..".
  return process.platform === "win32" ? resolve(source, path) : source + "/" + path;
}

function outsideSource(root: string, path: string): boolean {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
}

function operatorSearchPath(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const path = env.PATH;
  if (path === undefined) return undefined;
  const entries: string[] = [];
  for (const entry of path.split(delimiter)) {
    const relativeEntry = relativeToSource(entry);
    const candidate = relativeEntry ? sourcePath(root, entry || ".") : entry;
    if (!outsideSource(root, candidate)) continue;
    try {
      const dir = realpathSync.native(candidate);
      if (outsideSource(root, dir)) entries.push(relativeEntry ? dir : entry);
    } catch {
      // Keep missing absolute operator directories as supplied. An unavailable
      // relative entry cannot provide a working external tool at preparation.
      if (!relativeEntry) entries.push(entry);
    }
  }
  if (!entries.length)
    throw new UserFacingCommandError(
      "Local Codex review needs an operator tools directory on PATH outside the reviewed checkout.",
    );
  const bound = entries.join(delimiter);
  return path === bound ? undefined : bound;
}

function operatorLauncher(
  root: string,
  env: NodeJS.ProcessEnv,
  command: string,
): string | undefined {
  const pathLike = command.includes("/") || command.includes(sep);
  if (env.CODEX_BIN?.trim() && pathLike && !relativeToSource(command)) return undefined;
  let candidate: string | undefined;
  if (pathLike) {
    candidate = relativeToSource(command) ? sourcePath(root, command) : command;
  } else if (process.platform === "win32") {
    // Keep the launcher itself. Resolving its invocation can return node.exe or cmd.exe.
    candidate = resolveWindowsCommand(command, env, root);
  } else {
    for (const entry of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
      const parent = isAbsolute(entry) ? entry : sourcePath(root, entry || ".");
      const path = parent + "/" + command;
      try {
        accessSync(path, constants.X_OK);
        if (!statSync(path).isFile()) continue;
        candidate = path;
        break;
      } catch {
        // execvp continues past absent and non-executable PATH candidates.
      }
    }
  }
  if (!candidate)
    throw new UserFacingCommandError(
      "Could not start the Codex launcher. Check CODEX_BIN, PATH and executable permissions.",
    );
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
    if (!outsideSource(root, path))
      throw new UserFacingCommandError(
        "Codex lookup must select an operator-installed launcher outside the reviewed checkout.",
      );
  }
  return location;
}

function stockCodexEntrypoint(executable: string): boolean {
  // A PATH or configured wrapper can apply policy specifically to exec. Only
  // the published standalone and npm entrypoints opt into the thread API.
  try {
    const parent = dirname(executable);
    if (basename(parent) !== "bin") return false;
    const root = dirname(parent);
    const npm = basename(executable) === "codex.js";
    if (!npm && basename(executable) !== "codex") return false;
    const path = join(root, npm ? "package.json" : "codex-package.json");
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.size > 64 * 1024) return false;
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    return npm
      ? manifest.name === "@openai/codex" && manifest.bin?.codex === "bin/codex.js"
      : manifest.layoutVersion === 1 &&
          manifest.variant === "codex" &&
          manifest.entrypoint === "bin/codex";
  } catch {
    return false;
  }
}

export function readLocalReviewSettings(
  source: string,
  workspace: string,
  requestedModel: string,
  options: Pick<CodexEnvOptions, "preserveCodexAuth"> & {
    decisionTransport?: "app-server" | undefined;
  } = {},
): LocalReviewSettings {
  if (agentRunner() !== "codex") return { fallbacks: [], model: null };
  // Resolve in the caller's lookup context before settings, inspection and inference
  // enter separate private directories.
  const env = untrustedCodexEnv({ preserveCodexAuth: options.preserveCodexAuth });
  const localCodexEnv: LocalCodexEnvironment = {};
  const root = realpathSync.native(source);
  const selected = codexProcessCommand(env, process.platform, root);
  const launcher = operatorLauncher(root, env, selected);
  let localDecisionThread: LocalDecisionThread | undefined;
  // Native exec alone enables the operator's CODEX_API_KEY. An app-server
  // turn cannot attest the same credential, even for an explicitly trusted wrapper.
  const execAuth = Boolean(env.CODEX_API_KEY?.trim());
  if (options.decisionTransport && execAuth)
    throw new UserFacingCommandError(
      "CODEX_API_KEY requires the Codex exec transport. Omit --codex-decision-transport to keep the selected credential.",
    );
  if (supportsLocalDecisionThreads && !execAuth) {
    let executable: string | undefined;
    try {
      executable = realpathSync.native(launcher ?? selected);
    } catch {
      // Settings normally diagnoses a missing launcher. The explicit transport
      // requires a positively resolved external entrypoint before that probe.
    }
    if (executable && outsideSource(root, executable)) {
      if (options.decisionTransport) localDecisionThread = "requested";
      else if (!env.CODEX_BIN_ARGS?.trim() && stockCodexEntrypoint(executable))
        localDecisionThread = "stock";
    }
  }
  if (options.decisionTransport && !localDecisionThread)
    throw new UserFacingCommandError(
      "The app-server decision transport requires a supported local Codex launcher outside the reviewed checkout.",
    );
  if (launcher) Object.assign(localCodexEnv, boundCodexLauncher(env, selected, launcher));
  const searchPath = operatorSearchPath(root, env);
  if (searchPath !== undefined) localCodexEnv.PATH = searchPath;
  // Codex checks the literal environment value, requires an existing directory,
  // and canonicalizes it before profile lookup. Preserve that identity across cwd changes.
  if (env.CODEX_HOME && relativeToSource(env.CODEX_HOME)) {
    try {
      const home = realpathSync.native(sourcePath(root, env.CODEX_HOME));
      if (!statSync(home).isDirectory()) throw new Error();
      localCodexEnv.CODEX_HOME = home;
    } catch {
      throw new UserFacingCommandError(
        "Relative CODEX_HOME must resolve to an existing profile directory from the reviewed repository. Check CODEX_HOME and its directory permissions.",
      );
    }
  }
  Object.assign(env, localCodexEnv);
  const worker = fileURLToPath(new URL("./codex-policy-worker.js", import.meta.url));
  const result = spawnSync(process.execPath, [worker, source], {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: 25_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason = result.stdout?.trim();
    // Only the parent observes the outer deadline. Accept only fixed server/phase
    // labels from the worker, never its arbitrary output, in a public diagnostic.
    const timeoutPhase =
      (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
        ? "outer worker"
        : /^timeout ((?:original|staged) (?:initialize|effective config|requirements|close)|original project config)$/.exec(
            reason ?? "",
          )?.[1];
    if (timeoutPhase)
      throw new UserFacingCommandError(
        `Codex settings discovery timed out (${timeoutPhase}). Check that the configured launcher responds to app-server requests.`,
      );
    const position = /^config ([1-9]\d{0,6}) ([1-9]\d{0,6})$/.exec(reason ?? "");
    const messages: Record<string, string> = {
      launcher:
        "Could not start the Codex launcher. Check CODEX_BIN, PATH and executable permissions.",
      unsupported:
        "The Codex launcher lacks a required app-server settings method. Set CODEX_BIN to an installed CLI with config/read support and configRequirements/read, or update the wrapper to forward app-server.",
      config:
        "Codex rejected the configuration. Check the profile and trusted project config.toml files.",
      initialize: "Codex rejected app-server initialization. Check the configured CLI version.",
      limit:
        "Codex project settings exceeded the review limit. Reduce the model or policy filename list.",
      store:
        "This Codex keyring or auto credential store is bound to the operator home. Isolated local review requires a separately configured file or ephemeral profile.",
      route:
        "Isolated local review cannot preserve this provider route without copying sensitive values. Use a provider with environment-backed credentials.",
      profile:
        "Isolated local review cannot preserve this selected Codex configuration profile. Use a dedicated review profile directory.",
      policy:
        "Isolated local review cannot reproduce this Codex permission or shell policy. Use a dedicated review profile with portable permission settings.",
      rules:
        "This Codex profile has local execution rules that isolated review cannot yet preserve. Use a separately configured review profile.",
      links:
        "Isolated file login requires permission to create file symlinks. Enable file symlinks for this account or use a dedicated ephemeral review profile.",
      hardlinks:
        "A Codex profile input has multiple hard links. Select a dedicated review profile whose input files, including auth.json and auth.lock, each have one hard link.",
      filetype:
        "Codex profile input files must resolve to regular files. Check the selected review profile.",
      unresolved:
        "Could not resolve a Codex profile path. Check that configured files and symbolic link targets exist and are accessible.",
      location:
        "Isolated Codex review requires an external operator profile and private workspace outside the reviewed checkout.",
      parity:
        "The private Codex home did not preserve provider or managed permissions. Check the review profile and managed policy connectivity.",
      interrupted: "Codex settings discovery was interrupted. Retry the review.",
      exit: "Codex app-server exited before returning settings. Set CODEX_BIN to the installed CLI, or update the wrapper to forward app-server --listen stdio:// with its standard streams.",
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
  settings.localCodexEnv = { ...localCodexEnv, ...settings.localCodexEnv };
  if (localDecisionThread) settings.localDecisionThread = localDecisionThread;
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
