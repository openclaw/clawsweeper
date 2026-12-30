import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve(import.meta.dirname, "../scripts/sync-crabbox-skill.mjs");
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "crabbox-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const consumer = join(root, "consumer");
  mkdirSync(join(source, "skills/crabbox/references"), { recursive: true });
  mkdirSync(consumer);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", source, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(source, "skills/crabbox/SKILL.md"), "# Synthetic skill\n");
  writeFileSync(join(source, "LICENSE"), "Synthetic license\n");
  writeFileSync(join(source, "README.md"), "Outside the skill capture\n");
  writeFileSync(join(source, "skills/crabbox/references/proof.md"), "Exact proof bytes\r\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const revision = git("rev-parse", "HEAD");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, "--root", consumer, "--source", source, ...args], {
      encoding: "utf8",
    });
  return { source, consumer, git, revision, run };
}

test("sync and verification use complete committed bytes and the immutable pin", (t) => {
  const f = fixture(t);
  assert.equal(f.run("--revision", f.revision).status, 0);
  const pin = readFileSync(join(f.consumer, "config/crabbox-skill-pin.json"));
  const manifest = JSON.parse(pin.toString("utf8"));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.repository, "https://github.com/openclaw/crabbox.git");
  assert.equal(manifest.path, "skills/crabbox");
  assert.equal(manifest.commit, f.revision);
  assert.deepEqual(Object.keys(manifest.files).sort(), [
    "LICENSE",
    "SKILL.md",
    "references/proof.md",
  ]);
  assert.equal(
    readFileSync(join(f.consumer, ".agents/skills/crabbox/LICENSE"), "utf8"),
    "Synthetic license\n",
  );
  writeFileSync(join(f.source, "skills/crabbox/SKILL.md"), "changed upstream\n");
  writeFileSync(join(f.source, "LICENSE"), "changed upstream license\n");
  f.git("commit", "-qam", "advance main");
  assert.equal(f.run("--check").status, 0);
  assert.equal(f.run("--revision", f.revision).status, 0);
  assert.deepEqual(readFileSync(join(f.consumer, "config/crabbox-skill-pin.json")), pin);
  assert.equal(
    readFileSync(join(f.consumer, ".agents/skills/crabbox/references/proof.md"), "utf8"),
    "Exact proof bytes\r\n",
  );
});

test("verification refuses changed bytes, extra files and mode drift", (t) => {
  const f = fixture(t);
  for (const kind of [
    "bytes",
    "extra",
    "missing",
    ...(process.platform === "win32" ? [] : ["mode"]),
  ]) {
    assert.equal(f.run("--revision", f.revision).status, 0);
    const path = join(f.consumer, ".agents/skills/crabbox/SKILL.md");
    if (kind === "bytes") writeFileSync(path, "drift");
    if (kind === "missing") rmSync(path);
    if (kind === "extra") writeFileSync(join(f.consumer, ".agents/skills/crabbox/extra"), "drift");
    if (kind === "mode") chmodSync(path, 0o755);
    assert.notEqual(f.run("--check").status, 0);
  }
});

test("failed upstream retrieval leaves snapshot and pin unchanged", (t) => {
  const f = fixture(t);
  assert.equal(f.run("--revision", f.revision).status, 0);
  const pin = readFileSync(join(f.consumer, "config/crabbox-skill-pin.json"));
  const bytes = readFileSync(join(f.consumer, ".agents/skills/crabbox/SKILL.md"));
  assert.notEqual(f.run("--revision", "a".repeat(40)).status, 0);
  f.git("rm", "LICENSE");
  f.git("commit", "-qm", "remove repository license");
  const missingLicense = f.run();
  assert.notEqual(missingLicense.status, 0);
  assert.match(missingLicense.stderr, /missing SKILL.md or the repository root LICENSE/);
  assert.deepEqual(readFileSync(join(f.consumer, "config/crabbox-skill-pin.json")), pin);
  assert.deepEqual(readFileSync(join(f.consumer, ".agents/skills/crabbox/SKILL.md")), bytes);
  assert.notEqual(f.run("--check", "--revision", f.revision).status, 0);
});

test(
  "source symlinks and snapshot symlinks are refused",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    assert.equal(f.run("--revision", f.revision).status, 0);
    const path = join(f.consumer, ".agents/skills/crabbox/SKILL.md");
    rmSync(path);
    symlinkSync(join(f.source, "skills/crabbox/SKILL.md"), path);
    assert.notEqual(f.run("--check").status, 0);
    assert.notEqual(f.run("--revision", f.revision).status, 0);
    symlinkSync("SKILL.md", join(f.source, "skills/crabbox/link"));
    f.git("add", ".");
    f.git("commit", "-qm", "unsafe bundle");
    assert.notEqual(f.run().status, 0);
  },
);

test(
  "dangling consumer links are refused without creating their targets",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const f = fixture(t);
    const outside = join(f.consumer, "missing");
    symlinkSync(outside, join(f.consumer, ".agents"));
    assert.notEqual(f.run("--revision", f.revision).status, 0);
    rmSync(join(f.consumer, ".agents"));
    mkdirSync(join(f.consumer, "config"));
    symlinkSync(outside, join(f.consumer, "config/crabbox-skill-pin.json"));
    assert.notEqual(f.run("--revision", f.revision).status, 0);
  },
);

test("caller Git overrides cannot redirect committed source capture", (t) => {
  const f = fixture(t);
  const result = spawnSync(
    process.execPath,
    [script, "--root", f.consumer, "--source", f.source, "--revision", f.revision],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_DIR: join(f.consumer, "not-a-repository") },
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
