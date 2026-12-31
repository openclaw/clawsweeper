#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repository = "https://github.com/openclaw/crabbox.git";
const sourcePath = "skills/crabbox";
const licensePath = "LICENSE";
const destination = ".agents/skills/crabbox";
const pinPath = "config/crabbox-skill-pin.json";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function pathStat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function regularTree(root, prefix = "") {
  const result = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) result.push(...regularTree(join(root, entry.name), name + "/"));
    else if (entry.isFile()) result.push(name);
    else throw new Error(`Snapshot contains a non-regular entry: ${name}`);
  }
  return result.sort();
}

function safeParents(root, path) {
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    const stat = pathStat(current);
    if (stat && !stat.isDirectory()) {
      throw new Error("Snapshot parent must be a real directory");
    }
  }
}

function git(source, ...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", source, ...args], {
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

function capture(source, commit) {
  const files = {};
  const bytes = new Map();
  const sourcePrefix = sourcePath + "/";
  const records = git(source, "ls-tree", "-rz", commit, "--", sourcePath, licensePath)
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  for (const record of records) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(record);
    if (!match) throw new Error("Upstream bundle must contain regular files only");
    const [, mode, object, path] = match;
    if (path !== licensePath && !path.startsWith(sourcePrefix))
      throw new Error("Invalid upstream bundle path");
    const name = path === licensePath ? licensePath : path.slice(sourcePrefix.length);
    if (path !== licensePath && (name === licensePath || name.startsWith(licensePath + "/"))) {
      throw new Error("Upstream bundle must use the repository root LICENSE");
    }
    if (
      !/^[A-Za-z0-9_./-]+$/.test(name) ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error("Invalid upstream bundle path");
    }
    const data = git(source, "cat-file", "blob", object);
    bytes.set(name, data);
    files[name] = { mode, bytes: data.length, sha256: sha256(data) };
  }
  if (!files["SKILL.md"] || !files.LICENSE)
    throw new Error("Upstream bundle is missing SKILL.md or the repository root LICENSE");
  return { pin: { version: 1, repository, path: sourcePath, commit, files }, bytes };
}

function check(root, expected) {
  const target = join(root, destination);
  safeParents(root, target);
  const pin = readPin(root);
  if (JSON.stringify(pin) !== JSON.stringify(expected.pin))
    throw new Error("Pin does not match the immutable upstream bundle");
  if (JSON.stringify(regularTree(target)) !== JSON.stringify(Object.keys(pin.files).sort())) {
    throw new Error("Snapshot file inventory differs from the pin");
  }
  for (const [name, data] of expected.bytes) {
    const file = join(target, name);
    if (!readFileSync(file).equals(data)) throw new Error(`Snapshot drift: ${name}`);
    if (
      process.platform !== "win32" &&
      Boolean(lstatSync(file).mode & 0o111) !== (pin.files[name].mode === "100755")
    ) {
      throw new Error(`Snapshot executable mode drift: ${name}`);
    }
  }
}

function readPin(root) {
  const file = join(root, pinPath);
  safeParents(root, dirname(file));
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) {
    throw new Error("Pin must be a regular file");
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function install(root, expected) {
  const target = join(root, destination);
  const pin = join(root, pinPath);
  safeParents(root, target);
  safeParents(root, dirname(pin));
  if (pathStat(pin) && !pathStat(pin).isFile()) throw new Error("Pin must be a regular file");
  if (pathStat(target)) regularTree(target);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(dirname(pin), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), ".crabbox-sync-"));
  const backup = staging + ".previous";
  const pinTemp = join(staging, "pin.json");
  const bundle = join(staging, "bundle");
  let moved = false;
  let installed = false;
  try {
    mkdirSync(bundle);
    for (const [name, bytes] of expected.bytes) {
      const path = join(bundle, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes, {
        mode: expected.pin.files[name].mode === "100755" ? 0o755 : 0o644,
      });
    }
    writeFileSync(pinTemp, JSON.stringify(expected.pin, null, 2) + "\n");
    if (pathStat(target)) {
      renameSync(target, backup);
      moved = true;
    }
    renameSync(bundle, target);
    installed = true;
    renameSync(pinTemp, pin);
  } catch (error) {
    if (installed) rmSync(target, { recursive: true, force: true });
    if (moved) renameSync(backup, target);
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  rmSync(backup, { recursive: true, force: true });
  check(root, expected);
}

export function main(argv) {
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let source;
  let revision;
  let verify = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--check") verify = true;
    else if (["--root", "--source", "--revision"].includes(arg) && argv[index + 1]) {
      const value = argv[++index];
      if (arg === "--root") root = resolve(value);
      else if (arg === "--source") source = resolve(value);
      else revision = value;
    } else
      throw new Error(
        "Usage: sync-crabbox-skill.mjs [--check] [--source CHECKOUT] [--revision SHA|main] [--root CONSUMER]",
      );
  }
  if (verify && revision) throw new Error("Verification always uses the recorded commit");
  const current = verify ? readPin(root) : undefined;
  if (
    verify &&
    (current.version !== 1 ||
      current.repository !== repository ||
      current.path !== sourcePath ||
      !/^[a-f0-9]{40}$/.test(current.commit))
  ) {
    throw new Error("Unsupported or invalid snapshot pin");
  }
  revision = current?.commit ?? revision ?? "main";
  if (revision !== "main" && !/^[a-f0-9]{40}$/.test(revision))
    throw new Error("Revision must be main or a full commit SHA");
  const temporary = source ? undefined : mkdtempSync(join(tmpdir(), "crabbox-upstream-"));
  try {
    if (!source) {
      source = temporary;
      git(source, "init", "-q");
      git(source, "fetch", "--depth=1", repository, revision);
      revision = "FETCH_HEAD";
    }
    const commit = git(source, "rev-parse", "--verify", `${revision}^{commit}`).toString().trim();
    const expected = capture(source, commit);
    if (verify) check(root, expected);
    else install(root, expected);
    console.log(`${verify ? "Verified" : "Synced"} Crabbox snapshot ${commit}`);
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
