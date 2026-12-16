export interface CodexItemProfile {
  reasoningEffort: string;
  serviceTier: string;
}

// Hosted ClawSweeper reviews every item at high reasoning on standard service,
// whoever authored it. The `CLAWSWEEPER_MODEL` secret selects the model.
export const HOSTED_CODEX_PROFILE: CodexItemProfile = { reasoningEffort: "high", serviceTier: "" };

// Local reviews keep medium reasoning; an empty tier leaves service to the
// local Codex configuration.
export const LOCAL_CODEX_PROFILE: CodexItemProfile = { reasoningEffort: "medium", serviceTier: "" };
