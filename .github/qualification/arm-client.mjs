import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, mkdirSync,
  mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const source = "e8694dea5f423f3d7033d9d32feb9571984ea1a1";
const tree = "1d7ba3fb3b8dbefc0d86550bceb6031b87574b77";
const product = realpathSync("product");
const runnerTemp = realpathSync(process.env.RUNNER_TEMP);
const install = realpathSync(join(runnerTemp, "decision-install"));
const distribution = join(install, "node_modules", "@openclaw", "clawsweeper", "dist");
const fromDist = (file) => pathToFileURL(join(distribution, file)).href;
const { resolveSpawnCommand } = await import(fromDist("command.js"));
const { reviewToolArtifact, ensureManagedTruffleHog } = await import(fromDist("review-tool-bootstrap.js"));
const windows = process.platform === "win32";
assert.equal(process.arch, "arm64");
assert.ok(windows || process.platform === "linux");
const root = mkdtempSync(join(runnerTemp, "decision-client-"));
const userRoot = mkdtempSync(join(realpathSync(homedir()), "clawsweeper-client-control-"));
const originalSystemTemp = realpathSync(tmpdir());
assert.ok(!isWithin(originalSystemTemp, userRoot));
const results = [];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const status = (r) => ({ exit: r.status, signal: r.signal, error: r.error?.code ?? null });

function isWithin(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}
function run(command, args, options = {}) {
  const { env = process.env, cwd = root, timeout = 120000 } = options;
  const inv = resolveSpawnCommand(command, args, { cwd, env });
  return spawnSync(inv.command, inv.args, {
    cwd, env, timeout, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    windowsVerbatimArguments: inv.windowsVerbatimArguments,
  });
}
function requireSuccess(label, result) {
  if (result.error || result.status !== 0) throw new Error(label + " " + JSON.stringify(status(result)));
  return result;
}
function send(label, fields) {
  const receipt = { label, ...fields };
  results.push(receipt);
  console.log(JSON.stringify(receipt));
}
function exactReplace(s, from, to) {
  assert.equal(s.split(from).length, 2, "expected one frozen source boundary");
  return s.replace(from, to);
}
async function step(label, work) {
  try { await work(); }
  catch (error) {
    send(label, { passed: false, error: error.message.slice(0, 260).replaceAll(root, "<fixture>").replaceAll(userRoot, "<user-fixture>") });
  }
}
function nativeControls(vendor) {
  const work = join(root, "repository");
  mkdirSync(work);
  const file = "committed.txt";
  writeFileSync(join(work, file), "read-only checkout proof\n");
  const home = join(userRoot, "synthetic-user");
  mkdirSync(home);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive,
    HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming"),
    TMPDIR: originalSystemTemp, TEMP: originalSystemTemp, TMP: originalSystemTemp,
    CODEX_DISABLE_UPDATE_CHECK: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "unused.gitconfig") };
  for (const d of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(d);
  const git = (args) => requireSuccess("git control", run("git", args, { cwd: work, env })).stdout.trim();
  git(["init", "--quiet", "--template="]); git(["add", file]);
  git(["-c","user.name=Qualification","-c","user.email=test@example.invalid","commit","-qm","fixture"]);
  const expected = git(["hash-object", "--no-filters", "--", file]);
  const args = ["sandbox", "--permission-profile", ":read-only", "-C", work, "--", "git", "hash-object", "--no-filters", "--", file];
  // Exercise the installed selector independently of the native sandbox controls.
  // A failure to spawn the guest shell cannot establish which decision transport was selected.
  git(["branch","review-base"]);
  writeFileSync(join(work,"tracked.txt"),"benign change\n");
  git(["add","tracked.txt"]);
  git(["-c","user.name=Qualification","-c","user.email=test@example.invalid","commit","-qm","candidate"]);
  const originalProfile = join(userRoot,"selection-profile");
  mkdirSync(originalProfile,{mode:0o700});
  writeFileSync(join(originalProfile,"config.toml"),'approval_policy="never"\nsandbox_mode="read-only"\ncli_auth_credentials_store="file"\n');
  const cli=join(install,"node_modules",".bin","clawsweeper"+(windows?".cmd":""));
  const selection=run(cli,["review","--base","review-base","--target-repo","openclaw/clawsweeper","--target-dir",work,"--result-format","json","--codex-timeout-ms","60000","--codex-decision-transport","app-server"],{cwd:work,env:{...env,CODEX_HOME:originalProfile,CODEX_BIN:vendor,CLAWSWEEPER_RUNNER:"codex"},timeout:65000});
  const selectionOutput=(selection.stdout??"")+(selection.stderr??"");
  const explicitRefusal=selectionOutput.includes("requires a supported local Codex launcher");
  send("unchanged installed option", {...status(selection), explicitRefusal, passed:selection.status===1 && explicitRefusal});
  const temporary = mkdtempSync(join(originalSystemTemp, "clawsweeper-home-control-"));
  try {
    for (const [location, profile] of [["system-temp", temporary], ["per-user", join(userRoot, "profile")]]) {
      mkdirSync(profile, { recursive: true, mode: 0o700 });
      writeFileSync(join(profile, "config.toml"), 'approval_policy="never"\nsandbox_mode="read-only"\ncli_auth_credentials_store="file"\nfeatures.prefer_mxc=false\n' + (windows ? '[windows]\nsandbox="unelevated"\n' : ""));
      const start = Date.now();
      const r = run(vendor, args, { cwd: work, env: { ...env, CODEX_HOME: profile }, timeout: 30000 });
      const matched = r.stdout?.trim() === expected;
      send("stock read-only checkout inspection", { location, ...status(r), unsignedExit: r.status === null ? null : r.status >>> 0,
        elapsedMs: Date.now() - start, hashMatched: matched, passed: r.status === 0 && matched,
        tempAliasWarning: /Cannot create Codex helper binaries because CODEX_HOME/.test(r.stderr ?? ""),
        bwrapLoopbackRefused: /Failed RTM_NEWADDR: Operation not permitted/.test(r.stdout + r.stderr) });
    }
  } finally { removeFixture(temporary); }
}

function removeFixture(path) {
  // A successful ephemeral qualification has no saved conversations. Preserve any exception.
  function inspect(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      if (/^rollout-.*\.jsonl$/.test(e.name)) throw new Error("unexpected saved rollout; retaining fixture");
      if (e.isDirectory()) inspect(join(dir, e.name));
    }
  }
  inspect(path);
  rmSync(path, { recursive: true, force: true });
}

const inputs = ["clawsweeper-local.tgz", "manifest.json", "package-lock.json", "package.json"];
const envDir = realpathSync(join(runnerTemp, "decision-envelope"));

const dev = join(root, "development");
const vendorPrefix = join(root, "vendor");
const immutableFile = "node_modules/@openclaw/clawsweeper/dist/codex-spawn.js";
const envForNpm = { ...process.env, npm_config_cache: join(root, "npm-cache"), npm_config_userconfig: join(root, "npmrc") };
const vendor = join(vendorPrefix, "node_modules", ".bin", windows ? "codex.cmd" : "codex");
const fixtureFile = "test/local-codex-file-profile.test.ts";
const helperFile = "test/helpers/local-review-codex.ts";

try {
  assert.deepEqual(readdirSync(envDir).sort(), inputs);
  const bytes = readFileSync(join(envDir, "manifest.json"));
  assert.equal(sha(bytes), "fd22c07292a20e7789d8766ba36f182c3519caf1ec1535dac1e64132a28ae547");
  const m = JSON.parse(bytes);
  assert.equal(m.source, source); assert.equal(m.sourceTree, tree); assert.equal(m.sourceDiffSha256, sha(""));
  for (const row of m.files) {
    assert.ok(inputs.includes(row.path));
    const data = readFileSync(join(envDir, row.path));
    assert.equal(sha(data), row.sha256); assert.equal(data.length, row.bytes);
  }
  send("canonical artifact", {source, tree, platform: process.platform, arch: process.arch,
    artifact: 18063387687, tarballSha256: sha(readFileSync(join(envDir, "clawsweeper-local.tgz"))), passed: true});
  for (const name of inputs) assert.equal(sha(readFileSync(join(install,name))),sha(readFileSync(join(envDir,name))));
  requireSuccess("Codex npm install", run("npm", ["install","--prefix",vendorPrefix,"--ignore-scripts","--no-audit","--no-fund","@openai/codex@0.179.0"], {env: envForNpm}));
  const version = requireSuccess("stock Codex", run(vendor, ["--version"])).stdout.trim();
  assert.equal(version, "codex-cli 0.179.0");
  send("stock launcher", {version, launcher: windows ? "official npm cmd" : "official npm bin", passed: true});
  await step("stock paired inspections", () => nativeControls(vendor));
  cpSync(install, dev, { recursive: true, verbatimSymlinks: true });
  const stockFile = join(install, immutableFile);
  const body = readFileSync(stockFile, "utf8");
  const flag = 'process.platform === "darwin" || (process.platform === "linux" && process.arch === "x64")';
  const preview = exactReplace(body, flag, "(" + flag + ' || process.arch === "arm64")');
  writeFileSync(join(dev, immutableFile), preview);
  send("isolated development opt-in", { module: immutableFile, original: sha(body), development: sha(preview), passed: true });
  const scanner = await ensureManagedTruffleHog({ timeoutMs: 120000, env: { ...process.env, CLAWSWEEPER_REVIEW_TOOLS_DIR: join(root, "scanner") } });
  const archive = join(dirname(scanner), "archive.tar.gz");
  const artifact = reviewToolArtifact(process.platform, process.arch);
  assert.equal(sha(readFileSync(archive)), artifact.sha256);
  for (const [route, prefix] of [["unchanged", install], ["development", dev]]) {
    await step(route, () => {
      const harness = join(root, route + "-harness");
      mkdirSync(harness);
      cpSync(distribution, join(harness, "dist"), { recursive: true });
      for (const name of ["config","prompts","schema","scripts/setup-review-tools.mjs","package.json",fixtureFile,helperFile,"test/helpers.ts","test/mock-command-bin-env.ts","test/agent-input-scan-helpers.ts"]) {
        mkdirSync(dirname(join(harness, name)), {recursive:true});
        cpSync(join(product,name), join(harness,name), {recursive:true,verbatimSymlinks:true});
      }
      cpSync(join(prefix,"node_modules"), join(harness,"node_modules"), {recursive:true,verbatimSymlinks:true});
      const path = join(harness, fixtureFile);
      let fixture = readFileSync(path,"utf8");
      // Keep the package, scanner checks, per-command deadline, real refresh, and model evidence intact.
      const preseed = `
        const { ensureManagedTruffleHog } = await import("../dist/review-tool-bootstrap.js");
        await ensureManagedTruffleHog({
          env: { ...env, CLAWSWEEPER_REVIEW_TOOLS_DIR: join(root, ".clawsweeper-review-tools") },
          timeoutMs: 60_000,
          fetchImpl: async () => new Response(new Uint8Array(readFileSync(process.env.QUALIFICATION_SCANNER_ARCHIVE))),
        });
      `;
      fixture = exactReplace(fixture,"      await runInstalled(cliEnv);",preseed+"\n      await runInstalled(cliEnv);");
      if (route === "unchanged") {
        fixture = exactReplace(fixture,"          assert.equal(turns, 6);",`
          assert.equal(turns,6);
          await runInstalled(offline,1,/requires a supported local Codex launcher/,true);
          assert.equal(turns,6);
          t.diagnostic("unchanged package completed ordinary review and refused unsupported transport before inference");
        `);
      } else {
        const start=fixture.indexOf("        if (installedDecisionRepairTestMs) {");
        const end=fixture.indexOf("          assert.equal(refreshes, 2);",start);
        assert.ok(start>=0 && end>start);
        fixture = fixture.slice(0,start)+`
        if (true) {
          const settings = readFileSync(join(operator, "config.toml"));
          repairScenario = "correct";
          scenarioRequests = 0;
          await runInstalled(offline, 0, /decision.repair.turn/i, true);
          if (serverError) throw serverError;
          assert.equal(scenarioRequests, 3);
          t.diagnostic("development correction: 3 accepted requests; same thread and session; committed guides retained");
`+fixture.slice(end);
        fixture = exactReplace(fixture,"? 150_000 + installedDecisionRepairTestMs","? 210_000 + installedDecisionRepairTestMs");
      }
      const cleanup = "rmSync(root, { recursive: true, force: true });";
      assert.equal(fixture.split(cleanup).length,3);
      fixture = fixture.replaceAll(cleanup, "assert.ok(!readdirSync(root,{recursive:true,encoding:'utf8'}).some(p=>p.split(sep).some(n=>n.startsWith('rollout-') && n.endsWith('.jsonl'))),'unexpected saved rollout; retaining fixture'); " + cleanup);
      writeFileSync(path,fixture);
      const cli = join(prefix,"node_modules",".bin","clawsweeper"+(windows?".cmd":""));
      const r=run(process.execPath,["--test","--test-name-pattern","file login retains",fixtureFile],{
        cwd:harness, timeout:245000, env:{...process.env, CLAWSWEEPER_TEST_REAL_POLICY:"1",
          CLAWSWEEPER_TEST_CODEX_BIN:vendor, CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH:cli,
          QUALIFICATION_SCANNER_ARCHIVE:archive}});
      const logs = (r.stdout??"") + (r.stderr??"");
      let cause = null;
      for (const [pattern, label] of [[/Failed RTM_NEWADDR: Operation not permitted/,"sandbox could not configure loopback"],
        [/Cannot create Codex helper binaries because CODEX_HOME/,"Codex reported temporary-home helper alias refusal"],
        [/checkout inspection failed/i,"read-only checkout inspection failed"],[/Agent input scan refused: deadline/,"input scan deadline"],
        [/^.*?error: linker .*not found/im,"native lock helper linker unavailable"], [/requires a supported local Codex launcher/,"selection refused"]]) {
        if (pattern.test(logs)) {cause=label;break;}
      }
      const selectedTest = logs.includes("file login retains native refresh locking and committed guidance across Codex turns");
      const expectedMarker = route === "unchanged" ? "unchanged package completed ordinary review" : "development correction: 3 accepted requests";
      send(route, { ...status(r), passed:r.status===0 && selectedTest && logs.includes(expectedMarker) && /(?:ℹ pass 1|# pass 1)/.test(logs), cause,
        explicitRefusalWitness:logs.includes("unchanged package completed ordinary review"),
        sameThreadCorrectionWitness:logs.includes("development correction: 3 accepted requests") });
      if (r.status!==0) {
        // Only test names and assertion locations enter the Actions log.
        console.log(logs.split(/\r?\n/).filter(l=>/^\s*(?:not ok|✖ file login|failureType:|code: 'ERR_|operator:|at TestContext\.<anonymous>)/.test(l)).slice(0,7).map(l=>l.slice(0,220)).join("\n"));
      }
    });
  }
  assert.equal(readFileSync(stockFile,"utf8"),body);
} finally {
  removeFixture(root);
  removeFixture(userRoot);
}
if (results.some(r=>!r.passed)) process.exitCode=1;
