import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderReviewNetworkConfig } from "./review-network-config.mjs";

const home = process.env.CODEX_HOME;
if (!home) throw new Error("Review network configuration requires an isolated CODEX_HOME.");
const path = join(home, "config.toml");
const profile = readFileSync(new URL("./review-permissions.toml", import.meta.url), "utf8");
writeFileSync(
  path,
  renderReviewNetworkConfig(readFileSync(path, "utf8"), profile, process.platform),
  {
    mode: 0o600,
  },
);
