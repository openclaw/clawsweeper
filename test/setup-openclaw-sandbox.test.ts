import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { parse } from "yaml";

test("sandbox setup is opt-in and uses only the selected trusted package builder", () => {
  const action = parse(readFileSync(".github/actions/setup-openclaw/action.yml", "utf8"));
  assert.equal(action.inputs["copilot-sandbox"].default, "false");
  const step = action.runs.steps.find(
    (step: { name: string }) => step.name === "Prepare mandatory Copilot tool sandbox",
  );
  assert.match(step.if, /copilot-sandbox/);
  assert.match(step.run, /npm root -g/);
  assert.match(step.run, /openclaw-source\/checkout/);
});

test("sandbox setup rejects unsupported CLI before build and smoke, cleans isolated state", () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-sandbox-setup-test-"));
  try {
    const bin = join(root, "bin"),
      pkg = join(root, "package"),
      calls = join(root, "calls"),
      state = join(root, "state");
    mkdirSync(bin);
    mkdirSync(join(pkg, "scripts", "docker", "sandbox"), { recursive: true });
    writeFileSync(join(pkg, "scripts", "docker", "sandbox", "Dockerfile"), "FROM trusted\n");
    writeFileSync(join(pkg, "scripts", "sandbox-image-build.sh"), 'echo build >> "$CALLS"\n');
    writeFileSync(
      join(bin, "openclaw"),
      '#!/bin/sh\nprintf "%s" "$OPENCLAW_STATE_DIR" > "$STATE_RECORD"\ntest "$*" = "config validate" || exit 91\ntest -f "$OPENCLAW_CONFIG_PATH" || exit 92\nexit "${CONFIG_FAIL:-0}"\n',
      { mode: 0o700 },
    );
    writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n', {
      mode: 0o700,
    });
    const env = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      RUNNER_TEMP: root,
      CLAWSWEEPER_OPENCLAW_PACKAGE_ROOT: pkg,
      CLAWSWEEPER_OPENCLAW_BIN: join(bin, "openclaw"),
      CALLS: calls,
      STATE_RECORD: state,
    };
    const fail = spawnSync("bash", [".github/actions/setup-openclaw/sandbox.sh"], {
      env: { ...env, CONFIG_FAIL: "1" },
      encoding: "utf8",
    });
    assert.notEqual(fail.status, 0);
    assert.equal(existsSync(calls), false);
    assert.equal(existsSync(readFileSync(state, "utf8")), false);
    const ok = spawnSync("bash", [".github/actions/setup-openclaw/sandbox.sh"], {
      env,
      encoding: "utf8",
    });
    assert.equal(ok.status, 0, ok.stderr);
    const log = readFileSync(calls, "utf8");
    assert.match(log, /build/);
    assert.match(log, /image inspect openclaw-sandbox:trixie-slim/);
    assert.match(
      log,
      /--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges/,
    );
    assert.equal(existsSync(readFileSync(state, "utf8")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
