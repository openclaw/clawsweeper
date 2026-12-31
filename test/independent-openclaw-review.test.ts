import { prepareReviewRange } from "./helpers/local-review-codex.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { useFakeScanner } from "./agent-input-scan-helpers.ts";
import { changelogReviewDecision } from "./helpers.ts";
import { readReviewRecord } from "../dist/review-record.js";
const cli = fileURLToPath(new URL("../dist/clawsweeper.js", import.meta.url));
const models = ["openrouter/anthropic/claude-opus-5.5", "openrouter/openai/gpt-6-astra"];
const ambient = "openrouter/ambient-model";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function launcher(root: string): string {
  const script = join(root, "openclaw-fixture.mjs");
  writeFileSync(
    script,
    String.raw`import fs from 'node:fs';
const args=process.argv.slice(2);
if(JSON.stringify(args)==='["sandbox","recreate","--all","--force"]'){
 process.exit(0);
}
const config=JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH,'utf8'));
const model=args[args.indexOf('--model')+1], prompt=fs.readFileSync(args[args.indexOf('--message-file')+1],'utf8');
const inspection=config.plugins?.entries?.['clawsweeper-read-receipt']?.enabled===true;
fs.appendFileSync(process.env.OPENCLAW_TEST_TRACE,JSON.stringify({model,inspection,sandboxMode:config.agents?.defaults?.sandbox?.mode,timeout:Number(args[args.indexOf('--timeout')+1]),thinking:args.includes('--thinking')?args[args.indexOf('--thinking')+1]:null,providers:config.models?.providers,hasPeerAnswer:prompt.includes('Claude original recommendation'),hasWorkflowToken:Boolean(process.env.GH_TOKEN||process.env.GITHUB_TOKEN)})+'\n');
if(!inspection&&process.env.OPENCLAW_TEST_BARRIER){
 const index=model===${JSON.stringify(models[0])}?0:1, root=process.env.OPENCLAW_TEST_BARRIER;
 fs.writeFileSync(root+'/'+index+'.arrived',String(Date.now()));
 const deadline=Date.now()+10000;
 while(!fs.existsSync(root+'/'+(1-index)+'.arrived')){
  if(Date.now()>deadline){console.error('independent review overlap barrier timed out');process.exit(1);}
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
 }
 fs.writeFileSync(root+'/'+index+'.overlapped','yes');
}
let text;
if(inspection){
 const match=prompt.match(/Path: ("[^"\n]+")\nReturn exactly line (\d+)/), path=JSON.parse(match[1]);
 text=fs.readFileSync(path,'utf8').split(/\r?\n/)[Number(match[2])-1].trim();
 const entries=[{message:{role:'assistant',content:[{type:'toolCall',id:'read',name:'read',arguments:{path}}]}},{message:{role:'toolResult',toolCallId:'read',toolName:'read',isError:false,content:[{type:'text',text}]}}];
 fs.writeFileSync(process.env.CLAWSWEEPER_OPENCLAW_RECEIPT_PATH,entries.map(x=>JSON.stringify(x)).join('\n')+'\n');
}else{
 const index=model===${JSON.stringify(models[1])}?1:0;
 if(index===1&&process.env.OPENCLAW_TEST_FAIL_SECOND==='1')process.exit(1);
 text=JSON.stringify(JSON.parse(fs.readFileSync(process.env.OPENCLAW_TEST_RESPONSES,'utf8'))[index]);
}
console.log(JSON.stringify({payloads:[{text}],meta:{stopReason:'stop'}}));
`,
  );
  const binary = join(
    root,
    process.platform === "win32" ? "openclaw-fixture.cmd" : "openclaw-fixture",
  );
  writeFileSync(
    binary,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  return binary;
}

test(
  "compiled CLI binds separate OpenClaw models to inspection, config and high-thinking reviews",
  { timeout: 180_000 },
  (t) => {
    if (process.env.CLAWSWEEPER_REAL_SCANNER !== "1") useFakeScanner(t);
    const root = mkdtempSync(join(tmpdir(), "independent-openclaw-")),
      target = join(root, "target");
    mkdirSync(target);
    const replies = [
      changelogReviewDecision({ summary: "Claude original recommendation" }),
      changelogReviewDecision({ summary: "Astra original recommendation" }),
    ];
    try {
      git(target, "init", "-q");
      git(target, "config", "user.name", "Controlled Reviewer");
      git(target, "config", "user.email", "fixture@example.invalid");
      const args = prepareReviewRange(target);
      const providers = {
        openrouter: {
          baseUrl: "https://example.invalid/v1",
          models: [...models, ambient].map((model) => ({
            name: model,
            id: model.slice("openrouter/".length),
          })),
        },
      };
      const trace = join(root, "trace.jsonl"),
        response = join(root, "responses.json");
      writeFileSync(response, JSON.stringify(replies));
      const env = { ...process.env };
      for (const name of Object.keys(env))
        if (/(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)$/.test(name)) delete env[name];
      delete env.CLAWSWEEPER_MULTI_REVIEW_CONFIG;
      const home = join(root, "home");
      mkdirSync(home);
      Object.assign(env, {
        HOME: home,
        CLAWSWEEPER_RUNNER: "openclaw",
        CLAWSWEEPER_OPENCLAW_MODEL: ambient,
        CLAWSWEEPER_OPENCLAW_BIN: launcher(root),
        CLAWSWEEPER_OPENCLAW_PROVIDERS_JSON: JSON.stringify(providers),
        OPENCLAW_TEST_TRACE: trace,
        OPENCLAW_TEST_RESPONSES: response,
      });
      for (const mode of ["pair", "failed-second", "single", "explicit-single"]) {
        const isSingle = mode === "single" || mode === "explicit-single";
        const singleModel = mode === "explicit-single" ? models[0] : ambient;
        writeFileSync(trace, "");
        env.OPENCLAW_TEST_FAIL_SECOND = mode === "failed-second" ? "1" : "0";
        if (!isSingle) {
          env.OPENCLAW_TEST_BARRIER = join(root, `barrier-${mode}`);
          mkdirSync(env.OPENCLAW_TEST_BARRIER);
        } else delete env.OPENCLAW_TEST_BARRIER;
        const result = spawnSync(
          process.execPath,
          [
            cli,
            ...args,
            "--codex-timeout-ms",
            "120000",
            ...(mode === "single"
              ? []
              : ["--review-models", isSingle ? singleModel : models.join(",")]),
          ],
          { env, encoding: "utf8", timeout: 60000 },
        );
        assert.ifError(result.error);
        assert.equal(
          result.status,
          mode === "failed-second" ? 1 : 0,
          result.stderr + result.stdout,
        );
        const report = JSON.parse(result.stdout).reports[0].report,
          stored = readReviewRecord(report)!.decision;
        const calls = readFileSync(trace, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.ok(calls.every((c) => !c.hasWorkflowToken && !c.hasPeerAnswer));
        for (const call of calls) assert.deepEqual(call.providers, providers);
        const expected = isSingle ? [singleModel] : models;
        for (const inspection of [true, false]) {
          const phase = calls.filter((c) => c.inspection === inspection);
          assert.deepEqual(phase.map((c) => c.model).sort(), [...expected].sort());
          if (!inspection)
            assert.ok(phase.every((c) => c.thinking === (isSingle ? "medium" : "high")));
        }
        assert.ok(calls.every((call) => call.sandboxMode === "off"));
        assert.ok(calls.every((call) => call.timeout > 0 && call.timeout <= 120));
        if (!isSingle) {
          for (const index of [0, 1])
            assert.equal(
              readFileSync(join(env.OPENCLAW_TEST_BARRIER!, `${index}.overlapped`), "utf8"),
              "yes",
            );
          assert.deepEqual(
            stored.independentReviews!.map((r) => r.requestedModel),
            models,
          );
          assert.equal(stored.independentReviews![0]!.decision.summary, replies[0]!.summary);
          if (mode === "failed-second")
            assert.equal(stored.independentReviews![1]!.status, "failed");
          else assert.equal(stored.independentReviews![1]!.decision.summary, replies[1]!.summary);
        } else assert.equal(stored.independentReviews, undefined);
        assert.equal(git(target, "status", "--porcelain"), "");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
