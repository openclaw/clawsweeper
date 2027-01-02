#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";

import { requiredCliValue } from "../src/clawsweeper-args.ts";
import { materializeStateBlobs } from "./worker-blobs.ts";
import {
  discoverWorkerRecordRepoSlugs,
  materializeWorkerItems,
  materializeWorkerRecords,
} from "./worker-records.ts";

const GIT_PATHS = [
  "jobs",
  "results",
  "notifications",
  "apply-report.json",
  "repair-apply-report.json",
] as const;

type Args = {
  stateDir?: string;
  worktree?: string;
  recordsUrl?: string;
  recordsRepoSlugs?: string[];
  recordsItemNumbers?: number[];
  hydrateRecords?: boolean;
  hydrateStateBlobs?: boolean;
  hydrateGitState?: boolean;
};

export async function hydrateState(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
) {
  const args = parseArgs(argv);
  const stateRoot = path.resolve(
    args.stateDir ?? env.CLAWSWEEPER_STATE_DIR ?? "../clawsweeper-state",
  );
  const worktreeRoot = canonicalPath(args.worktree ?? process.cwd());
  const hydrateRecords = args.hydrateRecords ?? true;
  const hydrateStateBlobs = args.hydrateStateBlobs ?? true;
  const hydrateGitState = args.hydrateGitState ?? true;

  if (hydrateGitState) {
    hydrateGitOperationalState(stateRoot, worktreeRoot);
  }

  const baseUrl =
    args.recordsUrl ??
    env.CLAWSWEEPER_RECORDS_URL ??
    env.CLAWSWEEPER_STATE_COORDINATOR_URL ??
    "https://clawsweeper.openclaw.ai";
  const webhookSecret = env.CLAWSWEEPER_RECORDS_SECRET ?? env.CLAWSWEEPER_WEBHOOK_SECRET ?? "";
  if ((hydrateRecords || hydrateStateBlobs) && !webhookSecret) {
    throw new Error("CLAWSWEEPER_RECORDS_SECRET is required for canonical state hydration");
  }

  const explicitRepoSlugs =
    args.recordsRepoSlugs ?? parseRepoSlugs(env.CLAWSWEEPER_RECORDS_REPO_SLUGS);
  if (args.recordsItemNumbers !== undefined && explicitRepoSlugs?.length !== 1) {
    throw new Error("Focused record hydration requires exactly one explicit repository slug");
  }
  const repoSlugs = hydrateRecords
    ? (explicitRepoSlugs ??
      (
        await discoverWorkerRecordRepoSlugs({
          baseUrl,
          webhookSecret,
          fetch: fetchImpl,
        })
      ).map((entry) => entry.repoSlug))
    : [];
  if (hydrateRecords && !repoSlugs.length) {
    throw new Error("canonical record store returned no repository slugs");
  }

  const worker = !hydrateRecords
    ? undefined
    : args.recordsItemNumbers === undefined
      ? await materializeWorkerRecords({
          worktreeRoot,
          baseUrl,
          webhookSecret,
          repoSlugs,
          cacheRoot: env.CLAWSWEEPER_RECORDS_CACHE_DIR,
          fetch: fetchImpl,
        })
      : await materializeWorkerItems({
          worktreeRoot,
          baseUrl,
          webhookSecret,
          repoSlug: repoSlugs[0]!,
          itemNumbers: args.recordsItemNumbers,
          fetch: fetchImpl,
        });
  const blobs = hydrateStateBlobs
    ? await materializeStateBlobs({
        worktreeRoot,
        baseUrl,
        webhookSecret,
        cacheRoot: env.CLAWSWEEPER_BLOBS_CACHE_DIR,
        fetch: fetchImpl,
      })
    : undefined;

  const result = {
    hydrated: [
      ...(hydrateGitState ? GIT_PATHS : []),
      ...(hydrateRecords ? ["records"] : []),
      ...(blobs ? ["ledger", "assets"] : []),
    ],
    recordsSource: "worker",
    ledgerSource: "worker",
    ...(hydrateGitState ? { source: stateRoot } : {}),
    target: worktreeRoot,
    worker: worker?.repositories ?? {},
    manifest: worker?.manifestPath,
    ...(blobs ? { blobs } : {}),
  };
  console.log(JSON.stringify(result));
  return result;
}

export function hydrateGitOperationalState(stateRoot: string, worktreeRoot: string): void {
  if (!pathExists(stateRoot)) throw new Error(`State directory does not exist: ${stateRoot}`);
  const resolvedStateRoot = canonicalPath(stateRoot);
  const resolvedWorktreeRoot = canonicalPath(worktreeRoot);
  if (!GIT_PATHS.some((relativePath) => pathExists(path.join(resolvedStateRoot, relativePath)))) {
    throw new Error(
      `State directory has no operational paths: ${stateRoot}. Check out the generated state branch first.`,
    );
  }
  for (const relativePath of GIT_PATHS) {
    const source = path.join(resolvedStateRoot, relativePath);
    const destination = path.join(resolvedWorktreeRoot, relativePath);
    assertDisjoint(source, destination);
    if (pathExists(source)) assertSafeTree(source);
  }
  for (const relativePath of GIT_PATHS) {
    copyGeneratedPath(resolvedStateRoot, resolvedWorktreeRoot, relativePath);
  }
}

function copyGeneratedPath(stateRoot: string, worktreeRoot: string, relativePath: string) {
  const source = path.join(stateRoot, relativePath);
  const destination = path.join(worktreeRoot, relativePath);
  if (!pathExists(source)) {
    removePath(destination);
    return;
  }
  replaceGeneratedPath(source, destination);
}

function pathExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  while (!pathExists(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    tail.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.join(realpathSync.native(current), ...tail);
  } catch {
    return resolved;
  }
}

function canonicalDestinationEntry(target: string): string {
  const resolved = path.resolve(target);
  const parentReal = canonicalPath(path.dirname(resolved));
  const entry = path.join(parentReal, path.basename(resolved));
  if (!pathExists(entry)) return entry;
  try {
    if (lstatSync(entry).isSymbolicLink()) return entry;
    return realpathSync.native(entry);
  } catch {
    return entry;
  }
}

function existingDirectoryIdentity(target: string): { dev: bigint; ino: bigint } | null {
  try {
    const stat = statSync(target, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) return null;
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

function hasAncestorIdentity(target: string, ancestor: { dev: bigint; ino: bigint }): boolean {
  let current = path.resolve(target);
  while (true) {
    const id = existingDirectoryIdentity(current);
    if (id && id.dev === ancestor.dev && id.ino === ancestor.ino) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  return true;
}

function assertDisjoint(source: string, destination: string): void {
  const sourceReal = canonicalPath(source);
  const destinationEntry = canonicalDestinationEntry(destination);
  const destinationIsSymlink =
    pathExists(destinationEntry) && lstatSync(destinationEntry).isSymbolicLink();
  const sourceId = existingDirectoryIdentity(sourceReal);
  const destinationId = destinationIsSymlink ? null : existingDirectoryIdentity(destinationEntry);
  const sameOrNestedByIdentity =
    (sourceId !== null &&
      !destinationIsSymlink &&
      hasAncestorIdentity(destinationEntry, sourceId)) ||
    (destinationId !== null && hasAncestorIdentity(sourceReal, destinationId));
  if (
    isInside(sourceReal, destinationEntry) ||
    isInside(destinationEntry, sourceReal) ||
    sameOrNestedByIdentity
  ) {
    throw new Error(
      `Refusing to hydrate overlapping paths: ${source} -> ${destination}. Pass distinct --state-dir and --worktree paths so operational paths do not overlap.`,
    );
  }
}

function assertSafeTree(root: string): void {
  const walk = (current: string): void => {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to hydrate symlink: ${current}. Remove or replace the symlink in the state checkout before hydrating.`,
      );
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(current)) walk(path.join(current, entry));
      return;
    }
    if (!stat.isFile()) {
      throw new Error(
        `Refusing to hydrate special file: ${current}. Remove the non-regular entry from the state checkout before hydrating.`,
      );
    }
  };
  walk(root);
}

function removePath(target: string): void {
  if (!pathExists(target)) return;
  if (lstatSync(target).isSymbolicLink()) {
    rmSync(target, { force: true });
    return;
  }
  rmSync(target, { force: true, recursive: true });
}

function replaceGeneratedPath(source: string, destination: string): void {
  const parent = path.dirname(destination);
  mkdirSync(parent, { recursive: true });
  const token = randomBytes(8).toString("hex");
  const base = path.basename(destination);
  const staging = path.join(parent, `.${base}.hydrate-new-${token}`);
  const backup = path.join(parent, `.${base}.hydrate-old-${token}`);
  let movedToBackup = false;
  try {
    cpSync(source, staging, { recursive: true, dereference: false, verbatimSymlinks: true });
    if (pathExists(destination)) {
      renameSync(destination, backup);
      movedToBackup = true;
    }
    renameSync(staging, destination);
  } catch (error) {
    let restoreError: unknown;
    if (movedToBackup && !pathExists(destination) && pathExists(backup)) {
      try {
        renameSync(backup, destination);
      } catch (recoveryError) {
        restoreError = recoveryError;
      }
    }
    try {
      if (pathExists(staging)) rmSync(staging, { recursive: true, force: true });
    } catch {}
    if (restoreError) {
      const restoreDetail =
        restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new Error(
        `Hydration install failed and restoring ${destination} from backup ${backup} also failed (${restoreDetail})`,
        { cause: error },
      );
    }
    throw error;
  }
  removePath(backup);
}

function parseArgs(argv: string[]): Args {
  const normalized: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (
      [
        "--state-dir",
        "--worktree",
        "--records-url",
        "--records-item-number",
        "--records-repo-slugs",
      ].includes(arg)
    ) {
      normalized.push(`${arg}=${requiredCliValue(argv, ++index, arg)}`);
    } else if (
      arg === "--skip-records" ||
      arg === "--skip-state-blobs" ||
      arg === "--skip-git-state"
    )
      normalized.push(arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const { values } = parseNodeArgs({
    args: normalized,
    options: {
      "state-dir": { type: "string" },
      worktree: { type: "string" },
      "records-url": { type: "string" },
      "skip-records": { type: "boolean" },
      "skip-state-blobs": { type: "boolean" },
      "skip-git-state": { type: "boolean" },
      "records-item-number": { type: "string" },
      "records-repo-slugs": { type: "string" },
    },
  });
  const itemNumber = values["records-item-number"];
  const itemNumbers = itemNumber?.split(",").map((value) => {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
      throw new Error("--records-item-number requires positive safe integers separated by commas");
    }
    return Number(value);
  });
  return {
    stateDir: values["state-dir"],
    worktree: values.worktree,
    recordsUrl: values["records-url"],
    hydrateRecords: values["skip-records"] ? false : undefined,
    hydrateStateBlobs: values["skip-state-blobs"] ? false : undefined,
    hydrateGitState: values["skip-git-state"] ? false : undefined,
    recordsItemNumbers: itemNumbers,
    ...(values["records-repo-slugs"] === undefined
      ? {}
      : { recordsRepoSlugs: parseRepoSlugs(values["records-repo-slugs"]) ?? [] }),
  };
}

function parseRepoSlugs(value: string | undefined) {
  if (value === undefined || value.trim() === "") return undefined;
  return [...new Set(value.split(/[\s,]+/).filter(Boolean))].sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await hydrateState(process.argv.slice(2));
}
