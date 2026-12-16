export interface CodexItemProfile {
  reasoningEffort: string;
  serviceTier: string;
}

// Hosted ClawSweeper runs every item with one Codex profile, whoever authored
// it. The CLAWSWEEPER_REASONING_EFFORT and CLAWSWEEPER_SERVICE_TIER repository
// variables override these defaults without a deploy; the CLAWSWEEPER_MODEL
// secret selects the model.
export function hostedCodexProfile(env: NodeJS.ProcessEnv = process.env): CodexItemProfile {
  const serviceTier = codexSetting(env, "CLAWSWEEPER_SERVICE_TIER", "standard");
  return {
    reasoningEffort: codexSetting(env, "CLAWSWEEPER_REASONING_EFFORT", "high"),
    // Codex uses standard service when no tier is configured.
    serviceTier: serviceTier === "standard" ? "" : serviceTier,
  };
}

// Local reviews keep medium reasoning; an empty tier leaves service to the
// local Codex configuration.
export const LOCAL_CODEX_PROFILE: CodexItemProfile = { reasoningEffort: "medium", serviceTier: "" };

function codexSetting(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = (env[name] ?? "").trim().toLowerCase() || fallback;
  // The value is written into Codex TOML config, so accept only a plain word.
  if (!/^[a-z]+$/.test(value)) throw new Error(`${name} must be a single word such as ${fallback}`);
  return value;
}
