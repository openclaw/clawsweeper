import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import test, { type TestContext, type TestOptions } from "node:test";
import {
  installedDecisionRepairTestMs,
  writeLocalReviewCodex,
} from "./helpers/local-review-codex.ts";
import { isInfrastructureFailedReview } from "../dist/clawsweeper-record-metadata.js";
import { resolveSpawnCommand } from "../dist/command.js";
import { spawnCodex, terminateCodexProcessTree } from "../dist/codex-spawn.js";

async function finish(
  child: ChildProcessWithoutNullStreams,
  input = "",
  expectedStatus = 0,
  diagnostic?: RegExp,
  omitted?: string,
) {
  const exit = once(child, "close");
  let out = "",
    err = "",
    bytes = 0;
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes <= 2 * 1024 * 1024) out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    err = (err + chunk).slice(-8192);
  });
  child.stdin.end(input);
  const [code] = await exit;
  if (omitted)
    assert.ok(!out.includes(omitted) && !err.includes(omitted), "fixture detail must be masked");
  assert.equal(code, expectedStatus, [err, out.slice(-8192)].filter(Boolean).join("\n"));
  if (diagnostic) assert.match(out + err, diagnostic);
  assert.ok(bytes <= 2 * 1024 * 1024, "fixture result exceeded its output budget");
  return out;
}

async function readModelRequest(req: IncomingMessage) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return JSON.parse(
    (req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(bytes) : bytes).toString(),
  );
}

function respectsSystemProxy(req: IncomingMessage) {
  return String(req.headers["x-codex-beta-features"] ?? "")
    .split(",")
    .includes("respect_system_proxy");
}

function sendModelResponse(res: ServerResponse, item: Record<string, unknown>) {
  const response = { id: "resp_review", status: "completed" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response },
    { type: "response.output_item.done", item },
    {
      type: "response.completed",
      response: {
        ...response,
        output: [item],
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
      },
    },
  ])
    res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
}

test(
  "private Codex profiles preserve shell tools and provider routing in outgoing model requests",
  { skip: process.env.CLAWSWEEPER_TEST_REAL_POLICY !== "1", timeout: 60_000 },
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "clawsweeper-shell-policy-")));
    const operator = join(root, ".codex");
    const source = join(root, "checkout");
    type Tool = { type: string; name?: string; description?: string; tools?: Tool[] };
    const requests: { tools?: Tool[]; input: { type: string; tools?: Tool[] }[] }[] = [];
    // Linux has no native system proxy resolver. Codex uses the process proxy
    // for this otherwise unreachable origin, as in its Responses transport test.
    const proxyOrigin = process.platform === "linux" ? "http://responses-proxy.invalid" : undefined;
    let proxyFeature: boolean | undefined;
    const server = createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== (proxyOrigin ?? "") + "/v1/responses") {
        res.writeHead(404).end();
        return;
      }
      proxyFeature = respectsSystemProxy(req);
      requests.push(await readModelRequest(req));
      sendModelResponse(res, {
        type: "message",
        role: "assistant",
        id: "msg_fixture",
        content: [{ type: "output_text", text: "received" }],
      });
    });
    try {
      mkdirSync(source);
      mkdirSync(operator);
      writeFileSync(join(operator, "AGENTS.md"), "personal-guide-marker");
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const endpoint = "http://127.0.0.1:" + address.port;
      const env = {
        HOME: root,
        USERPROFILE: root,
        LOCALAPPDATA: root,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        CODEX_BIN: process.env.CLAWSWEEPER_TEST_CODEX_BIN,
        // Windows resolves its default via the account's known profile folder.
        CODEX_HOME: process.platform === "win32" ? operator : "",
        ...(proxyOrigin
          ? {
              HTTP_PROXY: endpoint,
              http_proxy: endpoint,
              NO_PROXY: "127.0.0.1,localhost",
              no_proxy: "127.0.0.1,localhost",
            }
          : {}),
      };
      const worker = fileURLToPath(new URL("../dist/codex-policy-worker.js", import.meta.url));
      for (const model of ["gpt-5.5", "gpt-6.1-sol"]) {
        for (const setting of [undefined, false]) {
          writeFileSync(
            join(operator, "config.toml"),
            [
              `model="${model}"`,
              'model_provider="fixture"',
              'cli_auth_credentials_store="ephemeral"',
              ...(setting === undefined ? [] : ["features.shell_tool=false"]),
              `features.respect_system_proxy=${setting === undefined}`,
              "[model_providers.fixture]",
              'name="Fixture"',
              `base_url="${proxyOrigin ?? endpoint}/v1"`,
              "requires_openai_auth=false",
              "request_max_retries=0",
              "stream_max_retries=0",
            ].join("\n"),
          );
          const prepared = JSON.parse(
            await finish(spawn(process.execPath, [worker, source], { cwd: root, env })),
          );
          const native = spawnCodex(
            ["exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "-"],
            { cwd: source, env: { ...env, ...prepared.localCodexEnv } },
          );
          assert.match(await finish(native, "Reply with received."), /received/);
          assert.equal(requests.length, 1);
          assert.equal(proxyFeature, setting === undefined);
          const body = requests.pop()!;
          assert.doesNotMatch(JSON.stringify(body), /personal-guide-marker/);
          const additional = body.input.filter((item) => item.type === "additional_tools");
          assert.equal(additional.length > 0, model === "gpt-6.1-sol");
          const tools = additional.length ? additional.flatMap((item) => item.tools!) : body.tools;
          assert.ok(tools?.length);
          const members = tools.flatMap((tool) =>
            tool.type === "namespace" ? tool.tools! : [tool],
          );
          const names = members.map((tool) => tool.name ?? tool.type);
          // Code Mode documents callable tools as declarations. Its introductory
          // example mentions exec_command even when that tool is disabled.
          const description = members.find((tool) => tool.name === "exec")?.description ?? "";
          for (const match of description.matchAll(/^declare const tools: \{ (\w+)\(/gm))
            names.push(match[1]!);
          if (setting === undefined) assert.ok(names.includes("exec_command"), model);
          else
            assert.deepEqual(
              names.filter((name) =>
                ["exec_command", "write_stdin", "shell_command", "shell", "local_shell"].includes(
                  name,
                ),
              ),
              [],
            );
        }
      }
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function testFileLogins(
  options: TestOptions,
  exercise: (t: TestContext, plainFile: boolean) => Promise<void>,
) {
  test(
    "plain saved file login through the installed reviewer",
    {
      ...options,
      skip: options.skip || !process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH,
      timeout: 90_000,
    },
    (t) => exercise(t, true),
  );
  test(
    "file login retains native refresh locking and committed guidance across Codex turns",
    options,
    (t) => exercise(t, false),
  );
}

testFileLogins(
  {
    skip: process.env.CLAWSWEEPER_TEST_REAL_POLICY !== "1",
    // The installed matrix additionally exercises same-thread repair and the command deadline.
    timeout: process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH
      ? 150_000 + installedDecisionRepairTestMs
      : 90_000,
  },
  async (t, plainFile) => {
    // The scanner deliberately excludes the ClawSweeper installation itself.
    // CI can put TMPDIR inside that installation; the synthetic operator home
    // must be external, just like the profile of an installed-package caller.
    const packageRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
    const platformTemp =
      process.platform === "win32" ? join(homedir(), "AppData", "Local", "Temp") : "/tmp";
    const candidates =
      process.env.CLAWSWEEPER_TEST_EXPECT_STANDARD_ACCOUNT === "1"
        ? [tmpdir()]
        : [platformTemp, tmpdir()];
    const parent = candidates.find((path) => {
      if (!path || !existsSync(path)) return false;
      const rel = relative(packageRoot, realpathSync(path));
      return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
    });
    assert.ok(
      parent,
      "genuine local review needs a temporary operator directory outside the package",
    );
    const root = realpathSync(mkdtempSync(join(parent, "clawsweeper-file-profile-")));
    const operator = join(root, "operator"),
      work = join(root, "work"),
      source = join(root, "source");
    const checkout = join(work, "checkout"),
      auth = plainFile ? join(operator, "auth.json") : join(root, "fixture-login.json");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      LOCALAPPDATA: join(root, "local"),
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: operator,
      CODEX_BIN: process.env.CLAWSWEEPER_TEST_CODEX_BIN,
      TMPDIR: join(root, "runtime-temp"),
      TEMP: join(root, "runtime-temp"),
      TMP: join(root, "runtime-temp"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "empty-config"),
      LANG: "C",
    };
    const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const prefix =
      segment({ alg: "HS256", typ: "JWT" }) +
      "." +
      segment({
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "enterprise",
          chatgpt_user_id: "fixture-user",
          chatgpt_account_id: "fixture-account",
        },
      });
    const idToken =
      prefix + "." + createHmac("sha256", "test issuer").update(prefix).digest("base64url");
    const save = (stale: boolean) =>
      writeFileSync(
        auth,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            id_token: idToken,
            access_token: "fixture-initial",
            refresh_token: "fixture-first",
            account_id: "fixture-account",
          },
          last_refresh: stale ? "2001-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
        }),
        { mode: 0o600 },
      );
    let modelRequests = 0;
    let turns = 0,
      policies = 0,
      refreshes = 0,
      serverError: unknown;
    let apiKeyRequests: number | undefined;
    let providerFailures: number | undefined;
    const diagnosticExample = "fixture-diagnostic-example";
    let finalMessage = "review complete";
    let repairScenario: "correct" | "invalid" | "wrapper" | "opted" | "timeout" | undefined;
    let scenarioRequests = 0;
    let repairSession: string | undefined, repairThread: string | undefined;
    let challenges = 0;
    let activeResponseClosed: Promise<void> | undefined;
    let reviewedCheckout: string | undefined;
    let refreshed!: () => void;
    const sawRefresh = new Promise<void>((resolve) => {
      refreshed = resolve;
    });
    const server = createServer(async (req, res) => {
      try {
        if (req.url === "/oauth/token") {
          refreshes++;
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              id_token: idToken,
              access_token: refreshes === 1 ? "fixture-next" : "fixture-repaired",
              refresh_token: refreshes === 1 ? "fixture-rotated" : "fixture-rotated-again",
            }),
          );
          refreshed();
          return;
        }
        if (req.url === "/backend-api/wham/config/bundle") {
          policies++;
          assert.equal(req.headers["chatgpt-account-id"], "fixture-account");
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              requirements_toml: {
                enterprise_managed: [
                  {
                    id: "fixture",
                    name: "Fixture permission",
                    contents: 'allowed_approval_policies=["never"]',
                  },
                ],
              },
            }),
          );
          return;
        }
        if (req.url !== "/v1/responses" || req.method !== "POST") {
          res.writeHead(404).end();
          return;
        }
        modelRequests++;
        const body = await readModelRequest(req);
        if (apiKeyRequests !== undefined) {
          assert.ok(req.headers.authorization === "Bearer fixture-selected-api");
          assert.equal(req.headers["chatgpt-account-id"], undefined);
          apiKeyRequests++;
        } else {
          assert.equal(
            req.headers.authorization,
            plainFile
              ? "Bearer fixture-initial"
              : refreshes === 1
                ? "Bearer fixture-next"
                : "Bearer fixture-repaired",
          );
          assert.equal(req.headers["chatgpt-account-id"], "fixture-account");
        }
        assert.equal(body.model, "gpt-5.5");
        if (process.platform === "linux") assert.ok(respectsSystemProxy(req));
        assert.equal(body.service_tier, "priority");
        assert.doesNotMatch(JSON.stringify(body), /personal-guide-marker/);
        if (providerFailures !== undefined) {
          providerFailures++;
          res.writeHead(400, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: {
                message:
                  "Fixture request was declined. CODEX_API_KEY=" +
                  diagnosticExample +
                  " Requested deployment was not found.",
                code: "model_not_found",
                type: "invalid_request_error",
              },
            }),
          );
          return;
        }
        let requested = 0;
        if (repairScenario) {
          const session = req.headers["session-id"],
            thread = req.headers["thread-id"];
          assert.equal(typeof session, "string");
          assert.equal(typeof thread, "string");
          assert.match(session as string, /^[0-9a-f-]{36}$/i);
          assert.match(thread as string, /^[0-9a-f-]{36}$/i);
          if (!scenarioRequests) {
            repairSession = session as string;
            repairThread = thread as string;
          }
          assert.equal(session, repairSession);
          assert.equal(thread, repairThread);
          if (repairScenario === "timeout") {
            scenarioRequests++;
            activeResponseClosed = new Promise((resolve) => res.once("close", resolve));
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.flushHeaders();
            return;
          }
          if (scenarioRequests === 2 && repairScenario === "correct" && refreshes === 1) {
            assert.ok(++challenges <= 2);
            res.writeHead(401, { "content-type": "application/json" }).end(
              JSON.stringify({
                error: { message: "Synthetic access token expired", code: "token_expired" },
              }),
            );
            return;
          }
          requested = ++scenarioRequests;
        }
        turns++;
        const firstTurn =
          apiKeyRequests !== undefined
            ? apiKeyRequests === 1
            : repairScenario
              ? requested === 1
              : turns % 2 === 1;
        const cmd =
          process.platform === "win32"
            ? "(Get-Location).Path; Get-Content AGENTS.md,src/AGENTS.md"
            : "pwd && cat AGENTS.md src/AGENTS.md";
        const tool = body.tools.find(
          (tool: { name?: string }) =>
            tool.name === "exec_command" || tool.name === "shell_command",
        );
        assert.ok(tool, "Codex must advertise a read-capable shell");
        const item = firstTurn
          ? {
              type: "function_call",
              id: "fc_policy",
              name: tool.name,
              call_id: "read_committed",
              arguments: JSON.stringify(
                tool.name === "exec_command"
                  ? { cmd, login: false }
                  : { command: cmd, login: false },
              ),
            }
          : {
              type: "message",
              role: "assistant",
              id: "msg_review",
              content: [
                {
                  type: "output_text",
                  text:
                    repairScenario && (requested === 2 || repairScenario === "invalid")
                      ? "{"
                      : finalMessage,
                },
              ],
            };
        if (firstTurn)
          writeFileSync(join(operator, "AGENTS.override.md"), "personal-guide-marker-updated");
        else {
          const output = body.input.find(
            (i: Record<string, unknown>) =>
              i.type === "function_call_output" && i.call_id === "read_committed",
          )?.output;
          assert.match(output, /committed-root-guide/);
          assert.match(output, /committed-scoped-guide/);
          if (repairScenario && requested === 2) {
            writeFileSync(
              join(operator, "AGENTS.override.md"),
              "personal-guide-marker-between-turns",
            );
            writeFileSync(
              join(source, "AGENTS.override.md"),
              "personal-guide-marker-caller-between-turns",
            );
          }
          if (repairScenario && requested === 3) {
            assert.ok(
              body.input.some(
                (input: { role?: string; content?: unknown }) =>
                  input.role === "user" &&
                  JSON.stringify(input.content).includes("Return the corrected full JSON object"),
              ),
            );
          }
          reviewedCheckout = output.split(/\r?\n/).find((line: string) => isAbsolute(line));
          assert.ok(reviewedCheckout && existsSync(reviewedCheckout));
          assert.notEqual(realpathSync(reviewedCheckout), source);
          if (repairScenario || plainFile) {
            // Check the live review's private home before its owner retires the workspace.
            const profiles = join(dirname(dirname(reviewedCheckout)), "codex-profiles");
            const homes = readdirSync(profiles);
            assert.ok(homes.length > 0);
            for (const home of homes) {
              if (plainFile) {
                const privateHome = join(profiles, home);
                assert.notEqual(realpathSync.native(privateHome), realpathSync.native(operator));
                assert.equal(
                  realpathSync.native(join(privateHome, "auth.json")),
                  realpathSync.native(auth),
                );
                assert.equal(existsSync(join(privateHome, "AGENTS.override.md")), false);
              }
              assert.equal(existsSync(join(profiles, home, "sessions")), false);
              assert.equal(existsSync(join(profiles, home, "archived_sessions")), false);
            }
          }
        }
        sendModelResponse(res, item);
      } catch (error) {
        serverError = error;
        res.writeHead(500).end();
      }
    });
    let locker: ChildProcessWithoutNullStreams | undefined;
    let native: ChildProcessWithoutNullStreams | undefined;
    let reviewed: Promise<string> | undefined;
    try {
      mkdirSync(join(root, "runtime-temp"), { mode: 0o700 });
      for (const dir of [operator, work, source, join(source, "src")])
        mkdirSync(dir, { mode: 0o700 });
      const unavailable = join(root, "unavailable-tools");
      mkdirSync(unavailable);
      const pythonAttempt = join(root, "python-invoked");
      env.CLAWSWEEPER_TEST_PYTHON_ATTEMPT = pythonAttempt;
      for (const name of ["python", "python3"]) {
        if (process.platform === "win32") {
          writeFileSync(
            join(unavailable, name + ".cmd"),
            '@echo off\r\necho attempted>"%CLAWSWEEPER_TEST_PYTHON_ATTEMPT%"\r\nexit /b 86\r\n',
          );
        } else {
          writeFileSync(
            join(unavailable, name),
            '#!/bin/sh\necho attempted > "$CLAWSWEEPER_TEST_PYTHON_ATTEMPT"\nexit 86\n',
            { mode: 0o700 },
          );
        }
      }
      env.PATH = unavailable + delimiter + env.PATH;
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: source, env, encoding: "utf8" }).trim();
      git("init", "--quiet", "--template=");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
      );
      git("branch", "review-base");
      writeFileSync(join(source, ".gitignore"), "AGENTS.override.md\n");
      writeFileSync(join(source, "AGENTS.md"), "committed-root-guide\n");
      writeFileSync(join(source, "src", "AGENTS.md"), "committed-scoped-guide\n");
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      );
      git("clone", "--quiet", "--no-local", source, checkout);
      writeFileSync(join(source, "AGENTS.override.md"), "personal-guide-marker-checkout");
      writeFileSync(join(operator, "AGENTS.md"), "personal-guide-marker-original");
      const callerState = () => [
        git("rev-parse", "HEAD"),
        git("ls-files", "--stage"),
        git("status", "--porcelain"),
        readFileSync(join(source, "AGENTS.override.md"), "utf8"),
      ];
      const before = callerState();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const endpoint = "http://127.0.0.1:" + address.port;
      env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = endpoint + "/oauth/token";
      writeFileSync(
        join(operator, "config.toml"),
        [
          'model="gpt-5.5"',
          'model_provider="fixture"',
          'service_tier="fast"',
          'cli_auth_credentials_store="file"',
          'forced_login_method="chatgpt"',
          'forced_chatgpt_workspace_id="fixture-account"',
          'approval_policy="never"',
          'sandbox_mode="read-only"',
          // Codex serializes the Windows table on every OS when projecting this legacy flag.
          "features.experimental_windows_sandbox=true",
          "features.prefer_mxc=false",
          ...(process.platform === "linux" ? ["features.respect_system_proxy=true"] : []),
          'features.network_proxy={enabled=true, mode="limited"}',
          'chatgpt_base_url="' + endpoint + '/backend-api"',
          "[model_providers.fixture]",
          'name="Fixture"',
          'base_url="' + endpoint + '/v1"',
          "requires_openai_auth=true",
          "stream_max_retries=0",
          "request_max_retries=0",
        ].join("\n"),
      );
      save(false);
      const operatorAuth = join(operator, "auth.json");
      const cli =
        process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH ??
        fileURLToPath(new URL("../dist/clawsweeper-local.js", import.meta.url));
      const args = [
        "review",
        "--base",
        "review-base",
        "--target-repo",
        "openclaw/clawsweeper",
        "--target-dir",
        source,
        "--result-format",
        "json",
        "--codex-timeout-ms",
        "60000",
      ];
      const batch = cli.endsWith(".cmd");
      // The offline installer supplies a guarded Node loader for its package entrypoint.
      const cliEnv = process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH
        ? { ...env, NODE_OPTIONS: process.env.NODE_OPTIONS }
        : env;
      const runInstalled = async (
        environment: NodeJS.ProcessEnv,
        expectedStatus = 0,
        diagnostic?: RegExp,
        selectedTransport = false,
      ) => {
        const commandArgs = selectedTransport
          ? [...args, "--codex-decision-transport", "app-server"]
          : args;
        const invocation = resolveSpawnCommand(
          batch ? cli : process.execPath,
          batch ? commandArgs : [cli, ...commandArgs],
          { cwd: source, env: environment },
        );
        const output = await finish(
          spawn(invocation.command, invocation.args, {
            cwd: source,
            env: environment,
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          }),
          "",
          expectedStatus,
          diagnostic,
          providerFailures === undefined ? undefined : diagnosticExample,
        );
        const result = JSON.parse(output);
        assert.equal(result.status, expectedStatus === 0 ? "completed" : "failed");
        if (!plainFile || expectedStatus === 0)
          assert.ok(reviewedCheckout && !existsSync(reviewedCheckout));
        return result;
      };
      if (plainFile) {
        assert.ok(
          process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH,
          "an installed CLI entry is required",
        );
        assert.ok(lstatSync(auth).isFile());
        assert.equal(lstatSync(auth).nlink, 1);
        const loginBefore = readFileSync(auth);
        const configBefore = readFileSync(join(operator, "config.toml"));
        let canLink = true;
        let account = "posix";
        if (process.platform === "win32") {
          const system = join(process.env.SystemRoot!, "System32");
          // whoami includes deny-only groups on a filtered administrator token.
          const adminMember = execFileSync(
            join(system, "whoami.exe"),
            ["/groups", "/fo", "csv", "/nh"],
            { encoding: "utf8", env },
          ).includes('"S-1-5-32-544"');
          const elevated = execFileSync(
            join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
            ],
            { encoding: "utf8", env },
          ).trim();
          assert.match(elevated, /^(True|False)$/);
          account =
            elevated === "True"
              ? "administrator"
              : adminMember
                ? "filtered-administrator"
                : "non-administrator";
        }
        if (process.env.CLAWSWEEPER_TEST_EXPECT_STANDARD_ACCOUNT === "1")
          assert.equal(account, "non-administrator");
        const probe = join(root, "file-link-probe");
        try {
          symlinkSync(auth, probe, "file");
        } catch (error) {
          if (
            process.platform !== "win32" ||
            !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
          )
            throw error;
          canLink = false;
        }
        if (canLink) {
          assert.equal(realpathSync.native(probe), realpathSync.native(auth));
          rmSync(probe);
        }
        finalMessage = JSON.stringify((await import("./helpers.ts")).changelogReviewDecision());
        if (canLink) {
          const result = await runInstalled(cliEnv);
          assert.equal(result.reports.length, 1);
          assert.equal(turns, 2);
          assert.equal(modelRequests, 2);
        } else {
          const result = await runInstalled(cliEnv, 1);
          assert.match(
            result.error.message,
            /Isolated file login requires permission to create file symlinks.*use a dedicated ephemeral review profile/i,
          );
          assert.equal(modelRequests, 0);
        }
        if (serverError) throw serverError;
        assert.equal(refreshes, 0);
        assert.ok(lstatSync(auth).isFile());
        assert.equal(lstatSync(auth).nlink, 1);
        assert.deepEqual(readFileSync(auth), loginBefore);
        assert.deepEqual(readFileSync(join(operator, "config.toml")), configBefore);
        assert.deepEqual(callerState(), before);
        t.diagnostic(
          `plain-file account=${account} file-links=${canLink ? "allowed" : "denied"} review=${canLink ? "completed" : "refused"} model-requests=${modelRequests}`,
        );
        if (process.env.CLAWSWEEPER_TEST_EXPECT_STANDARD_ACCOUNT === "1")
          t.diagnostic(
            "standard-file-login refreshes=0 source-auth=unchanged source-config=unchanged single-link=true",
          );
        return;
      }
      symlinkSync(relative(operator, auth), operatorAuth, "file");
      const worker = fileURLToPath(new URL("../dist/codex-policy-worker.js", import.meta.url));
      const prepared = JSON.parse(
        await finish(spawn(process.execPath, [worker, source], { cwd: work, env })),
      );
      assert.equal(prepared.model, "gpt-5.5");
      const privateHome = prepared.localCodexEnv.CODEX_HOME;
      assert.equal(realpathSync(join(privateHome, "auth.json")), auth);
      const projected = readFileSync(join(privateHome, "config.toml"), "utf8");
      assert.match(projected, /"network_proxy" = \{ [^\n}]*"enabled" = true/);
      assert.match(projected, /"mode" = "limited"/);
      assert.match(projected, /"sandbox" = "unelevated"/);
      assert.match(projected, /"prefer_mxc" = false/);
      // Hold the actual source lock at the native ABI boundary. A per-review lock
      // lets Codex persist the new token before the holder releases its descriptor.
      const lockCode = `use std::{env, fs::OpenOptions, io};

fn main() -> io::Result<()> {
    let path = env::args_os().nth(1).unwrap();
    let file = OpenOptions::new().create(true).truncate(false).read(true).write(true).open(path)?;
    file.lock()?;
    println!("locked");
    io::stdin().read_line(&mut String::new())?;
    Ok(())
}`;
      const helper = join(root, process.platform === "win32" ? "lock.exe" : "lock");
      execFileSync("rustc", ["-", "-o", helper], {
        input: lockCode,
        cwd: root,
        stdio: ["pipe", "ignore", "pipe"],
      });
      locker = spawn(helper, [join(operator, "auth.lock")]);
      await once(locker.stdout, "data");
      assert.equal(realpathSync(join(privateHome, "auth.lock")), join(operator, "auth.lock"));
      save(true);
      native = spawnCodex(
        [
          "exec",
          "--ephemeral",
          "-c",
          "project_doc_max_bytes=0",
          "--sandbox",
          "read-only",
          "-C",
          checkout,
          "-",
        ],
        {
          cwd: checkout,
          env: { ...env, CODEX_HOME: privateHome },
        },
      );
      reviewed = finish(native, "Read both committed guides and return the result.");
      reviewed.catch(() => {});
      const timeout = delay(12_000, "timeout", { ref: false });
      assert.equal(
        await Promise.race([
          sawRefresh.then(() => "requested"),
          reviewed.then(() => "finished"),
          timeout,
        ]),
        "requested",
      );
      await delay(150);
      assert.equal(JSON.parse(readFileSync(auth, "utf8")).tokens.refresh_token, "fixture-first");
      locker.stdin.end();
      try {
        await reviewed;
      } catch (error) {
        throw serverError ?? error;
      }
      assert.equal(serverError, undefined);
      assert.equal(JSON.parse(readFileSync(auth, "utf8")).tokens.refresh_token, "fixture-rotated");
      assert.equal(realpathSync(operatorAuth), auth);
      assert.ok(readlinkSync(operatorAuth));
      assert.equal(existsSync(join(root, "auth.lock")), false);
      assert.ok(policies > 0);
      assert.equal(refreshes, 1);
      assert.equal(turns, 2);
      assert.equal(existsSync(join(privateHome, "sessions")), false);
      // Exercise the separate package entrypoint, including source capture, checkout
      // inspection, settings propagation, report validation and transient cleanup.
      const { changelogReviewDecision } = await import("./helpers.ts");
      finalMessage = JSON.stringify(changelogReviewDecision());
      const qualifyScanner = Boolean(process.env.CLAWSWEEPER_TEST_LOCAL_ENTRY_PATH);
      if (qualifyScanner) {
        // Qualify the packaged cold bootstrap even on a runner with its own scanner.
        cliEnv.PATH = cliEnv.PATH?.split(delimiter)
          .flatMap((dir, index) => {
            if (
              !existsSync(join(dir, process.platform === "win32" ? "trufflehog.exe" : "trufflehog"))
            )
              return [dir];
            // A shared macOS tools directory can contain both the scanner and Git.
            // Keep its Git at the same priority: Apple's fallback may run Xcode's
            // cache initializer inside the read-only review during source inspection.
            const git = join(dir, "git");
            if (process.platform !== "darwin" || !existsSync(git)) return [];
            const tools = join(root, `scanner-free-git-${index}`);
            mkdirSync(tools);
            symlinkSync(git, join(tools, "git"));
            return [tools];
          })
          .join(delimiter);
      }
      await runInstalled(cliEnv);
      assert.equal(turns, 4);
      if (qualifyScanner) {
        const { ensureManagedTruffleHog, reviewToolArtifact, TRUFFLEHOG_VERSION } =
          await import("../dist/review-tool-bootstrap.js");
        const artifact = reviewToolArtifact(process.platform, process.arch);
        assert.ok(artifact);
        const cache = join(
          root,
          ".clawsweeper-review-tools",
          "trufflehog",
          "v" + TRUFFLEHOG_VERSION,
          artifact.platform,
        );
        const archive = join(cache, "archive.tar.gz");
        const archived = readFileSync(archive);
        assert.equal(createHash("sha256").update(archived).digest("hex"), artifact.sha256);
        const binary = join(cache, artifact.executable);
        assert.ok(existsSync(binary));
        if (process.platform !== "win32") {
          chmodSync(archive, 0o200);
          chmodSync(binary, 0o300);
          let downloads = 0;
          assert.equal(
            await ensureManagedTruffleHog({
              env: { CLAWSWEEPER_REVIEW_TOOLS_DIR: join(root, ".clawsweeper-review-tools") },
              timeoutMs: 30_000,
              fetchImpl: async () => {
                downloads++;
                return new Response(new Uint8Array(archived));
              },
            }),
            binary,
          );
          assert.equal(downloads, 1);
          assert.equal(statSync(archive).mode & 0o700, 0o600);
          assert.equal(statSync(binary).mode & 0o700, 0o700);
          chmodSync(binary, 0o600);
        }
        // The scanner installer receives the Node proxy settings. A repeated archive
        // fetch would fail while the model and credential fixtures still use loopback.
        const offline = {
          ...cliEnv,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "127.0.0.1,localhost",
        };
        if (installedDecisionRepairTestMs) {
          const settings = readFileSync(join(operator, "config.toml"));
          // This configured launcher has a command-specific policy contract. It
          // forwards real vendor exec and gets its existing resumability diagnostic.
          const wrapper = join(root, "configured-codex");
          const forwarded = env.CODEX_BIN ?? "codex";
          const quoted = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
          const shutdown = join(root, "ordinary-shutdown");
          writeFileSync(
            wrapper,
            [
              "#!/bin/sh",
              'if [ "$1" = app-server ] && [ "$4" = -c ]; then',
              "  " + quoted(forwarded) + ' "$@" || exit $?',
              "  echo completed >> " + quoted(shutdown),
              "  exit 9",
              "fi",
              "exec " + quoted(forwarded) + ' "$@"',
              "",
            ].join("\n"),
            { mode: 0o700 },
          );
          for (const scenario of ["correct", "invalid", "wrapper", "opted", "timeout"] as const) {
            repairScenario = scenario;
            scenarioRequests = 0;
            const configured = scenario === "wrapper" || scenario === "opted";
            await runInstalled(
              configured ? { ...offline, CODEX_BIN: wrapper } : offline,
              scenario === "correct" || scenario === "opted" ? 0 : 1,
              scenario === "wrapper"
                ? /Codex exec could not resume its ephemeral decision. Retry the review/
                : scenario === "invalid"
                  ? /decision.repair.turn.*failed/i
                  : scenario === "timeout"
                    ? /timed out|timeout/i
                    : /decision.repair.turn/i,
              scenario === "opted",
            );
            if (serverError) throw serverError;
            assert.equal(
              scenarioRequests,
              scenario === "timeout" ? 1 : scenario === "wrapper" ? 2 : 3,
            );
            if (scenario === "opted") assert.equal(readFileSync(shutdown, "utf8"), "completed\n");
            t.diagnostic(`${scenario}: ${scenarioRequests} accepted model requests`);
          }
          assert.ok(activeResponseClosed);
          await activeResponseClosed;
          providerFailures = 0;
          const failed = await runInstalled(offline, 1, /Fixture request was declined/);
          assert.equal(providerFailures, 1);
          assert.ok(
            failed.reports.some(
              ({ report }: { report: string }) =>
                report.includes("Fixture request was declined. CODEX_API_KEY=[REDACTED]") &&
                report.includes("review_terminal_failure: true") &&
                report.includes("model unavailable or access denied") &&
                !isInfrastructureFailedReview(report),
            ),
          );
          providerFailures = undefined;
          const settingsOnly = join(root, "settings-only");
          mkdirSync(settingsOnly);
          const capture = join(settingsOnly, "unexpected-exec.json");
          await runInstalled(
            {
              ...offline,
              CODEX_BIN: writeLocalReviewCodex(settingsOnly),
              LOCAL_REVIEW_CAPTURE: capture,
            },
            1,
            /did not establish the required ephemeral read-only review thread/,
            true,
          );
          assert.equal(existsSync(capture), false);

          assert.equal(refreshes, 2);
          assert.equal(challenges, 2);
          assert.equal(
            JSON.parse(readFileSync(auth, "utf8")).tokens.refresh_token,
            "fixture-rotated-again",
          );
          assert.deepEqual(readFileSync(join(operator, "config.toml")), settings);
          assert.equal(statSync(auth).nlink, 1);
          assert.equal(existsSync(join(operator, "sessions")), false);
          assert.equal(existsSync(join(operator, "archived_sessions")), false);
          assert.equal(callerState()[3], "personal-guide-marker-caller-between-turns");
          writeFileSync(join(source, "AGENTS.override.md"), before[3]!);
          const previousScenario = repairScenario;
          repairScenario = undefined;
          const older = process.env.CLAWSWEEPER_TEST_OLDER_CODEX_BIN;
          for (const mode of older ? ["key-only", "mixed", "older-file"] : ["key-only", "mixed"]) {
            const home = join(root, mode);
            mkdirSync(home);
            const config = [
              'model="gpt-5.5"',
              'service_tier="fast"',
              'cli_auth_credentials_store="file"',
              'approval_policy="never"',
              'sandbox_mode="read-only"',
              'openai_base_url="' + endpoint + '/v1"',
              'chatgpt_base_url="' + endpoint + '/backend-api"',
              ...(process.platform === "linux" ? ["features.respect_system_proxy=true"] : []),
            ].join("\n");
            writeFileSync(join(home, "config.toml"), config);
            if (mode === "mixed") writeFileSync(join(home, "auth.json"), readFileSync(auth));
            if (mode === "older-file")
              writeFileSync(
                join(home, "auth.json"),
                JSON.stringify({ OPENAI_API_KEY: "fixture-selected-api" }),
              );
            const beforeAuth = existsSync(join(home, "auth.json"))
              ? readFileSync(join(home, "auth.json"))
              : undefined;
            const selected: NodeJS.ProcessEnv = { ...offline, CODEX_HOME: home };
            if (mode === "older-file") selected.CODEX_BIN = older;
            else selected.CODEX_API_KEY = "fixture-selected-api";
            apiKeyRequests = 0;
            if (mode !== "older-file") {
              await runInstalled(
                selected,
                1,
                /CODEX_API_KEY requires the Codex exec transport/,
                true,
              );
              assert.equal(apiKeyRequests, 0);
            }
            await runInstalled(selected);
            if (serverError) throw serverError;
            assert.equal(apiKeyRequests, 2);
            assert.deepEqual(
              existsSync(join(home, "auth.json"))
                ? readFileSync(join(home, "auth.json"))
                : undefined,
              beforeAuth,
            );
            t.diagnostic(mode + ": 2 accepted requests using the selected API key");
          }
          apiKeyRequests = undefined;
          repairScenario = previousScenario;
        } else {
          await runInstalled(offline);
          assert.equal(turns, 6);
        }
        if (process.platform !== "win32") assert.ok((statSync(binary).mode & 0o100) !== 0);
      }
      assert.equal(refreshes, repairScenario ? 2 : 1);
      assert.equal(existsSync(pythonAttempt), false);
      assert.deepEqual(callerState(), before);
      assert.ok(reviewedCheckout && !existsSync(reviewedCheckout));
    } finally {
      locker?.stdin.end();
      if (native && native.exitCode === null && native.signalCode === null)
        terminateCodexProcessTree(native, "SIGKILL");
      await reviewed?.catch(() => {});
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
