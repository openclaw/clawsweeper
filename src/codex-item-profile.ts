export interface CodexItemProfile {
  reasoningEffort: string;
  serviceTier: string;
}

// Hosted ClawSweeper runs every item with one Codex profile, whoever authored
// it. The CLAWSWEEPER_REASONING_EFFORT and CLAWSWEEPER_SERVICE_TIER repository
// variables override these defaults without a deploy; the CLAWSWEEPER_MODEL
// secret selects the model.
export function hostedCodexProfile(env: NodeJS.ProcessEnv = process.env): CodexItemProfile {
  const serviceTier = codexSetting(env, "CLAWSWEEPER_SERVICE_TIER", "standard", /^[a-z]+$/);
  return {
    // Assist artifacts accept only these efforts, so reject others before inference.
    reasoningEffort: codexSetting(
      env,
      "CLAWSWEEPER_REASONING_EFFORT",
      "high",
      /^(?:low|medium|high|xhigh)$/,
    ),
    // Codex uses standard service when no tier is configured.
    serviceTier: serviceTier === "standard" ? "" : serviceTier,
  };
}

// Local reviews keep medium reasoning; an empty tier leaves service to the
// local Codex configuration.
export const LOCAL_CODEX_PROFILE: CodexItemProfile = { reasoningEffort: "medium", serviceTier: "" };

// Values are written into Codex TOML config, so each must match a plain word.
function codexSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
  allowed: RegExp,
): string {
  const value = (env[name] ?? "").trim().toLowerCase() || fallback;
  if (!allowed.test(value)) throw new Error(`${name} is not a supported value: ${value}`);
  return value;
}
