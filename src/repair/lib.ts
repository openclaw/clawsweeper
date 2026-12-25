import type { LooseRecord } from "./json-types.js";

export { repoRoot } from "./paths.js";
export type CliArgs = LooseRecord & { _: string[] };

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--") {
      continue;
    }
    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }
    const raw = arg.slice(2);
    const eqIndex = raw.indexOf("=");
    if (eqIndex !== -1) {
      args[raw.slice(0, eqIndex)] = raw.slice(eqIndex + 1);
      continue;
    }
    const key = raw;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}
