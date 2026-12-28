import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { windowsSystemExecutable } from "../dist/command.js";
import { createTransientReviewOutput } from "../dist/review-output-policy.js";

test("transient cleanup resumes with the failed child and preserves reverse order", (t) => {
  const owner = createTransientReviewOutput("cleanup-order-");
  t.after(() => {
    if (existsSync(owner.path)) rmdirSync(owner.path);
  });
  const events: string[] = [];
  let first = true;
  owner.addCleanup(() => events.push("oldest"));
  owner.addCleanup(() => {
    events.push("middle");
    owner.cleanup();
    if (first) {
      first = false;
      owner.addCleanup(() => events.push("during cleanup"));
      throw new Error("child still busy");
    }
  });
  owner.addCleanup(() => events.push("newest"));
  assert.throws(owner.cleanup, /child still busy/);
  assert.ok(existsSync(owner.path));
  owner.addCleanup(() => events.push("after failure"));
  assert.deepEqual(events, ["newest", "middle", "during cleanup", "after failure"]);
  owner.cleanup();
  owner.cleanup();
  owner.addCleanup(() => events.push("after removal"));
  assert.deepEqual(events, [
    "newest",
    "middle",
    "during cleanup",
    "after failure",
    "middle",
    "oldest",
    "after removal",
  ]);
  assert.equal(existsSync(owner.path), false);
});

test("transient cleanup preserves a replacement directory when retried", (t) => {
  const owner = createTransientReviewOutput("cleanup-identity-");
  const moved = owner.path + "-original";
  t.after(() => {
    if (existsSync(moved)) {
      rmSync(owner.path, { recursive: true, force: true });
      renameSync(moved, owner.path);
    }
    if (existsSync(owner.path)) rmdirSync(owner.path);
  });
  let busy = true;
  owner.addCleanup(() => {
    if (busy) throw new Error("child still busy");
  });
  assert.throws(owner.cleanup, /child still busy/);
  busy = false;
  renameSync(owner.path, moved);
  mkdirSync(owner.path);
  const marker = join(owner.path, "replacement");
  writeFileSync(marker, "");
  assert.throws(owner.cleanup, /directory was replaced/);
  assert.ok(existsSync(marker));
});

for (const release of ["short-lived", "persistent"] as const) {
  test(
    `Windows transient cleanup handles a ${release} file handle`,
    { skip: process.platform !== "win32" },
    async (t) => {
      const owner = createTransientReviewOutput("cleanup-handle-");
      t.after(() => rmSync(owner.path, { recursive: true, force: true }));
      const file = join(owner.path, "fixture.txt");
      writeFileSync(file, "fixture");
      // FileShare.ReadWrite omits Delete. The marker comes from the process
      // holding the file, after its open succeeds, before the parent attempts cleanup.
      const script = `
      $ErrorActionPreference = 'Stop'
      $file = [IO.File]::Open($env:FIXTURE_FILE, 'Open', 'Read', 'ReadWrite')
      try {
        [Console]::Write('R')
        $null = [Console]::ReadLine()
        if ($env:FIXTURE_RELEASE -eq 'short-lived') {
          $timer = [Threading.Tasks.Task]::Delay(150)
          [Console]::Write('A')
          $null = $timer.GetAwaiter().GetResult()
        }
      } finally { $file.Dispose() }
    `;
      const holder = spawn(
        windowsSystemExecutable("WindowsPowerShell/v1.0/powershell.exe", process.env),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        {
          env: { ...process.env, FIXTURE_FILE: file, FIXTURE_RELEASE: release },
          stdio: ["pipe", "pipe", "inherit"],
          windowsHide: true,
          timeout: 15_000,
        },
      );
      const closed = once(holder, "close");
      const refused = (error: NodeJS.ErrnoException) =>
        error.code === "EPERM" || error.code === "EBUSY";
      const expectMarker = (marker: string) =>
        Promise.race([
          once(holder.stdout, "data").then(([chunk]) => assert.equal(String(chunk), marker)),
          closed.then(([code]) =>
            assert.fail(`File holder exited before marker ${marker} (${code}).`),
          ),
        ]);
      try {
        await expectMarker("R");
        assert.throws(() => unlinkSync(file), refused);
        if (release === "short-lived") {
          // Flush EOF and confirm the child has armed its own release timer
          // before synchronous removal blocks the parent's stream callbacks.
          const armed = expectMarker("A");
          holder.stdin.end();
          await armed;
          owner.cleanup();
          assert.equal(existsSync(owner.path), false);
        } else {
          assert.throws(owner.cleanup, refused);
          assert.ok(existsSync(file));
        }
      } finally {
        holder.stdin.end();
        await closed;
      }
      assert.equal(holder.exitCode, 0);
      owner.cleanup();
      assert.equal(existsSync(owner.path), false);
    },
  );
}
