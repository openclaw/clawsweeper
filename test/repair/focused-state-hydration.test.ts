import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "yaml";

import { hydrateGitOperationalState, hydrateState } from "../../scripts/hydrate-state.ts";
import { materializeWorkerItems } from "../../scripts/worker-records.ts";

const repoSlug = "openclaw-openclaw";
const itemNumber = 111745;
const webhookSecret = "single-record-test-secret";

test("Git-only hydration preserves operational state without Worker credentials or requests", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-only-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(join(stateRoot, "results", "runs"), { recursive: true });
  writeFileSync(join(stateRoot, "results", "runs", "123.json"), '{"status":"blocked"}\n');
  for (const tree of [join("records", repoSlug, "items"), "ledger", "assets"]) {
    mkdirSync(join(stateRoot, tree), { recursive: true });
    writeFileSync(join(stateRoot, tree, "123.md"), "stale git copy\n");
  }
  mkdirSync(join(worktreeRoot, "records", repoSlug, "items"), { recursive: true });
  const record = join(worktreeRoot, "records", repoSlug, "items", "123.md");
  writeFileSync(record, "preserve canonical data\n");
  let requests = 0;
  const result = await hydrateState(
    ["--state-dir", stateRoot, "--worktree", worktreeRoot, "--skip-records", "--skip-state-blobs"],
    {},
    (async () => {
      requests += 1;
      throw new Error("Worker must not be contacted");
    }) as typeof fetch,
  );
  assert.equal(requests, 0);
  assert.equal(
    readFileSync(join(worktreeRoot, "results", "runs", "123.json"), "utf8"),
    '{"status":"blocked"}\n',
  );
  assert.equal(readFileSync(record, "utf8"), "preserve canonical data\n");
  assert.equal(fs.existsSync(join(worktreeRoot, "ledger")), false);
  assert.equal(fs.existsSync(join(worktreeRoot, "assets")), false);
  assert.deepEqual(result.hydrated, [
    "jobs",
    "results",
    "notifications",
    "apply-report.json",
    "repair-apply-report.json",
  ]);
  assert.deepEqual(result.worker, {});
  assert.equal(result.manifest, undefined);
});

test("skipping records does not bypass credentials for requested state blobs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-only-auth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    hydrateState(["--worktree", root, "--skip-git-state", "--skip-records"], {}),
    /CLAWSWEEPER_RECORDS_SECRET is required/,
  );
});

test("setup-state supports opting out of canonical record and blob hydration", (t) => {
  type Step = { name?: string; if?: string; uses?: string; run?: string; with?: object };
  const action = parse(readFileSync(".github/actions/setup-state/action.yml", "utf8"));
  const steps = action.runs.steps as Step[];
  assert.equal(action.inputs["hydrate-records"].default, "true");
  for (const step of steps.filter((candidate) => candidate.name?.includes("record snapshot"))) {
    assert.match(step.if ?? "", /inputs\.hydrate-records == 'true'/, step.name);
  }
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-setup-state-args-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "node"), `#!/bin/sh\necho "$@"\n`, { mode: 0o755 });
  const run = steps.find((step) => step.name === "Hydrate generated state")!.run!;
  for (const [env, args] of [
    [
      { HYDRATE_RECORDS: "false", HYDRATE_STATE_BLOBS: "false" },
      "--skip-records --skip-state-blobs",
    ],
    [
      { HYDRATE_GIT_STATE: "false", RECORDS_ITEM_NUMBER: "42" },
      "--skip-git-state --records-item-number 42",
    ],
  ] as const) {
    const result = spawnSync("bash", ["-c", run], {
      encoding: "utf8",
      env: {
        PATH: `${root}:${process.env.PATH}`,
        HYDRATE_RECORDS: "true",
        HYDRATE_STATE_BLOBS: "true",
        HYDRATE_GIT_STATE: "true",
        INPUTS_STATE_PATH: "state",
        INPUTS_WORKTREE_PATH: "code",
        ...env,
      },
    });
    // Node runtime flags (heap size) come before the script; the test checks the
    // hydration arguments.
    assert.equal(
      result.stdout.replace(/^(?:--\S+ )+/, ""),
      `code/scripts/hydrate-state.ts --state-dir state --worktree code ${args}\n`,
    );
  }
});

function captureRetryDelays(t: TestContext) {
  const delays: number[] = [];
  const immediateSetTimeout = (
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    delays.push(Number(delay));
    queueMicrotask(() => callback(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  };
  t.mock.method(globalThis, "setTimeout", immediateSetTimeout as typeof setTimeout);
  return delays;
}

test("focused batch hydration ignores unavailable snapshots and preserves complete item tuples", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-batch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contents = new Map([
    ["items/101", "open review\n"],
    ["plans/101", "open review plan\n"],
    ["decision-packets/101", '{"decision":"keep_open"}\n'],
    ["closed/102", "closed review\n"],
  ]);
  const requests: string[] = [];
  const result = await hydrateState(
    [
      "--worktree",
      root,
      "--skip-git-state",
      "--skip-state-blobs",
      "--records-item-number",
      "102,101,102",
    ],
    { CLAWSWEEPER_RECORDS_SECRET: webhookSecret, CLAWSWEEPER_RECORDS_REPO_SLUGS: repoSlug },
    (async (url: RequestInfo | URL) => {
      const pathname = new URL(String(url)).pathname;
      requests.push(pathname);
      if (!pathname.startsWith(`/internal/state/records/${repoSlug}/`)) {
        return Response.json({ error: "exact_review_queue_unavailable" }, { status: 500 });
      }
      const key = pathname.split("/").slice(-2).join("/");
      const content = contents.get(key);
      return content === undefined
        ? Response.json({ error: "record_not_found" }, { status: 404 })
        : Response.json({
            content,
            digest: createHash("sha256").update(content).digest("hex"),
            revision: 42,
          });
    }) as typeof fetch,
  );
  assert.equal(requests.length, 8);
  assert.equal(result.worker[repoSlug]?.recordCount, 4);
  assert.deepEqual(result.worker[repoSlug]?.coverageTrackedItemIds, [101]);
  for (const [key, content] of contents) {
    const extension = key.startsWith("decision-packets/") ? "json" : "md";
    assert.equal(
      readFileSync(join(root, "records", repoSlug, `${key}.${extension}`), "utf8"),
      content,
    );
  }
});

test("focused batch hydration leaves existing records intact when a later item fails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-batch-failed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preservedPath = join(root, "records", repoSlug, "items", "101.md");
  mkdirSync(join(root, "records", repoSlug, "items"), { recursive: true });
  writeFileSync(preservedPath, "prior review\n");
  await assert.rejects(
    materializeWorkerItems({
      worktreeRoot: root,
      baseUrl: "https://worker.example.test",
      webhookSecret,
      repoSlug,
      itemNumbers: [101, 102],
      fetch: (async (url: RequestInfo | URL) => {
        if (String(url).endsWith("/102"))
          return Response.json({ error: "unauthorized" }, { status: 403 });
        const content = "replacement review\n";
        return Response.json({
          content,
          digest: createHash("sha256").update(content).digest("hex"),
          revision: 42,
        });
      }) as typeof fetch,
    }),
    /unauthorized/,
  );
  assert.equal(readFileSync(preservedPath, "utf8"), "prior review\n");
});

test("focused hydration fetches authenticated item tuples without snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-state-"));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "pending.md"), "durable operational state\n");
  mkdirSync(join(worktreeRoot, "records", repoSlug, "items"), { recursive: true });
  writeFileSync(join(worktreeRoot, "records", repoSlug, "items", "999.md"), "stale\n");

  const content = "---\nnumber: 111745\n---\nsmall proven bug\n";
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    if (!String(url).includes("/items/"))
      return Response.json({ error: "record_not_found" }, { status: 404 });
    return Response.json({
      content,
      digest: createHash("sha256").update(content).digest("hex"),
      revision: 42,
      updatedAt: "2026-07-31T00:00:00.000Z",
    });
  };

  const result = await hydrateState(
    [
      "--state-dir",
      stateRoot,
      "--worktree",
      worktreeRoot,
      "--skip-state-blobs",
      "--records-item-number",
      String(itemNumber),
    ],
    {
      CLAWSWEEPER_RECORDS_SECRET: webhookSecret,
      CLAWSWEEPER_RECORDS_REPO_SLUGS: repoSlug,
      CLAWSWEEPER_RECORDS_URL: "https://worker.example.test",
    },
    fetchImpl as typeof fetch,
  );

  assert.equal(requests.length, 4);
  assert.equal(
    requests[0]?.url,
    `https://worker.example.test/internal/state/records/${repoSlug}/items/${itemNumber}`,
  );
  assert.equal(requests[0]?.init?.method, "GET");
  assert.equal(requests[0]?.init?.body, undefined);
  const expectedSignature = `sha256=${createHmac("sha256", webhookSecret).update("").digest("hex")}`;
  assert.equal(
    new Headers(requests[0]?.init?.headers).get("x-clawsweeper-exact-review-signature"),
    expectedSignature,
  );
  assert.equal(
    readFileSync(join(worktreeRoot, "records", repoSlug, "items", `${itemNumber}.md`), "utf8"),
    content,
  );
  assert.throws(() => readFileSync(join(worktreeRoot, "records", repoSlug, "items", "999.md")));
  assert.equal(
    readFileSync(join(worktreeRoot, "jobs", "pending.md"), "utf8"),
    "durable operational state\n",
  );
  assert.deepEqual(result.worker[repoSlug]?.coverageTrackedItemIds, [itemNumber]);
  assert.equal(result.worker[repoSlug]?.recordCount, 1);
  assert.equal(result.worker[repoSlug]?.snapshotCache, "direct");
});

test("single-issue hydration rejects invalid identifiers before remote reads", async () => {
  let reads = 0;
  const fetchImpl = async () => {
    reads += 1;
    return Response.json({});
  };
  for (const value of ["0", "-1", "1.5", "9007199254740992", "1oops"]) {
    await assert.rejects(
      hydrateState(
        ["--skip-git-state", "--skip-state-blobs", "--records-item-number", value],
        { CLAWSWEEPER_RECORDS_SECRET: webhookSecret, CLAWSWEEPER_RECORDS_REPO_SLUGS: repoSlug },
        fetchImpl as typeof fetch,
      ),
      /positive safe integer/,
    );
  }
  for (const slugs of [undefined, "openclaw-openclaw,openclaw-other"]) {
    await assert.rejects(
      hydrateState(
        ["--skip-git-state", "--skip-state-blobs", "--records-item-number", String(itemNumber)],
        { CLAWSWEEPER_RECORDS_SECRET: webhookSecret, CLAWSWEEPER_RECORDS_REPO_SLUGS: slugs },
        fetchImpl as typeof fetch,
      ),
      /exactly one explicit repository slug/,
    );
  }
  assert.equal(reads, 0);
});

test("single-issue hydration preserves valid issue jobs with no open canonical record", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-missing-"));
  const stalePath = join(root, "records", repoSlug, "items", "999.md");
  mkdirSync(join(root, "records", repoSlug, "items"), { recursive: true });
  writeFileSync(stalePath, "stale\n");
  let reads = 0;

  const result = await hydrateState(
    [
      "--worktree",
      root,
      "--skip-git-state",
      "--skip-state-blobs",
      "--records-item-number",
      String(itemNumber),
    ],
    {
      CLAWSWEEPER_RECORDS_SECRET: webhookSecret,
      CLAWSWEEPER_RECORDS_REPO_SLUGS: repoSlug,
      CLAWSWEEPER_RECORDS_URL: "https://worker.example.test",
    },
    (async () => {
      reads += 1;
      return Response.json({ error: "record_not_found" }, { status: 404 });
    }) as typeof fetch,
  );

  assert.equal(reads, 4);
  assert.throws(() => readFileSync(stalePath));
  assert.deepEqual(result.worker[repoSlug]?.coverageTrackedItemIds, []);
  assert.equal(result.worker[repoSlug]?.recordCount, 0);
});

test("single-issue hydration refuses unrelated Worker authorization failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-denied-"));
  await assert.rejects(
    materializeWorkerItems({
      worktreeRoot: root,
      baseUrl: "https://worker.example.test",
      webhookSecret,
      repoSlug,
      itemNumbers: [itemNumber],
      fetch: (async () =>
        Response.json({ error: "unauthorized" }, { status: 404 })) as typeof fetch,
    }),
    /unauthorized/,
  );
});

test("single-issue hydration refuses corrupt Worker content without replacing local records", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-corrupt-"));
  const preservedPath = join(root, "records", repoSlug, "items", "100.md");
  mkdirSync(join(root, "records", repoSlug, "items"), { recursive: true });
  writeFileSync(preservedPath, "keep\n");
  const fetchImpl = async () =>
    Response.json({ content: "corrupted", digest: "0".repeat(64), revision: 7 });

  await assert.rejects(
    hydrateState(
      [
        "--worktree",
        root,
        "--skip-git-state",
        "--skip-state-blobs",
        "--records-item-number",
        String(itemNumber),
      ],
      {
        CLAWSWEEPER_RECORDS_SECRET: webhookSecret,
        CLAWSWEEPER_RECORDS_REPO_SLUGS: repoSlug,
      },
      fetchImpl as typeof fetch,
    ),
    /digest does not match/,
  );
  assert.equal(readFileSync(preservedPath, "utf8"), "keep\n");
});

test("single-issue hydration retries malformed successful edge responses", async (t) => {
  const delays = captureRetryDelays(t);
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-edge-"));
  const content = "current canonical report\n";
  let reads = 0;
  const fetchImpl = async (url: RequestInfo | URL) => {
    if (!String(url).includes("/items/"))
      return Response.json({ error: "record_not_found" }, { status: 404 });
    reads += 1;
    return reads === 1
      ? new Response("", { status: 200 })
      : Response.json({
          content,
          digest: createHash("sha256").update(content).digest("hex"),
          revision: 11,
        });
  };

  await materializeWorkerItems({
    worktreeRoot: root,
    baseUrl: "https://worker.example.test",
    webhookSecret,
    repoSlug,
    itemNumbers: [itemNumber],
    fetch: fetchImpl as typeof fetch,
  });
  assert.equal(reads, 2);
  assert.deepEqual(delays, [30_000]);
  assert.equal(
    readFileSync(join(root, "records", repoSlug, "items", `${itemNumber}.md`), "utf8"),
    content,
  );
});

test("single-issue hydration retries malformed Worker record envelopes", async (t) => {
  const delays = captureRetryDelays(t);
  const content = "current canonical report\n";
  const digest = createHash("sha256").update(content).digest("hex");
  for (const malformed of [
    {},
    [],
    { content },
    { content, digest },
    { content, digest, revision: 0 },
  ]) {
    const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-envelope-"));
    let reads = 0;
    await materializeWorkerItems({
      worktreeRoot: root,
      baseUrl: "https://worker.example.test",
      webhookSecret,
      repoSlug,
      itemNumbers: [itemNumber],
      fetch: (async (url: RequestInfo | URL) => {
        if (!String(url).includes("/items/"))
          return Response.json({ error: "record_not_found" }, { status: 404 });
        reads += 1;
        return Response.json(reads === 1 ? malformed : { content, digest, revision: 11 });
      }) as typeof fetch,
    });
    assert.equal(reads, 2, JSON.stringify(malformed));
    assert.equal(
      readFileSync(join(root, "records", repoSlug, "items", `${itemNumber}.md`), "utf8"),
      content,
    );
  }
  assert.deepEqual(delays, [30_000, 30_000, 30_000, 30_000, 30_000]);
});

test("single-issue hydration bounds repeated malformed Worker record envelopes", async (t) => {
  const delays = captureRetryDelays(t);
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-envelope-failure-"));
  let reads = 0;
  await assert.rejects(
    materializeWorkerItems({
      worktreeRoot: root,
      baseUrl: "https://worker.example.test",
      webhookSecret,
      repoSlug,
      itemNumbers: [itemNumber],
      fetch: (async () => {
        reads += 1;
        return Response.json({});
      }) as typeof fetch,
    }),
    /invalid_json_body/,
  );
  assert.equal(reads, 3);
  assert.deepEqual(delays, [30_000, 60_000]);
});

test("failed staged record installation restores the existing canonical record tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-focused-rename-"));
  const preservedPath = join(root, "records", repoSlug, "items", "100.md");
  mkdirSync(join(root, "records", repoSlug, "items"), { recursive: true });
  writeFileSync(preservedPath, "keep\n");
  const content = "replacement\n";
  const originalRename = fs.renameSync;
  fs.renameSync = (oldPath, newPath) => {
    if (
      String(oldPath).includes(".worker-records-stage-") &&
      String(oldPath).endsWith("/records")
    ) {
      throw new Error("simulated staged replacement failure");
    }
    return originalRename(oldPath, newPath);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      materializeWorkerItems({
        worktreeRoot: root,
        baseUrl: "https://worker.example.test",
        webhookSecret,
        repoSlug,
        itemNumbers: [itemNumber],
        fetch: (async () =>
          Response.json({
            content,
            digest: createHash("sha256").update(content).digest("hex"),
            revision: 12,
          })) as typeof fetch,
      }),
      /simulated staged replacement failure/,
    );
    assert.equal(readFileSync(preservedPath, "utf8"), "keep\n");
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
});

test("Git operational state hydration refuses overlapping paths while allowing nested state checkouts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-overlap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "jobs", "jobs"), { recursive: true });
  writeFileSync(join(root, "jobs", "keep.txt"), "keep\n");

  assert.throws(
    () => hydrateGitOperationalState(root, root),
    /Refusing to hydrate overlapping paths/,
  );
  assert.throws(
    () => hydrateGitOperationalState(join(root, "jobs"), root),
    /Refusing to hydrate overlapping paths/,
  );
  assert.equal(readFileSync(join(root, "jobs", "keep.txt"), "utf8"), "keep\n");

  const nestedState = join(root, "clawsweeper-state");
  mkdirSync(join(nestedState, "jobs"), { recursive: true });
  writeFileSync(join(nestedState, "jobs", "nested.txt"), "nested\n");

  hydrateGitOperationalState(nestedState, root);
  assert.equal(readFileSync(join(root, "jobs", "nested.txt"), "utf8"), "nested\n");
  assert.equal(readFileSync(join(nestedState, "jobs", "nested.txt"), "utf8"), "nested\n");
});

test("Git operational state hydration preserves existing destination when copy fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-copy-fail-"));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  const originalCp = fs.cpSync;
  t.after(() => {
    fs.cpSync = originalCp;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  mkdirSync(join(worktreeRoot, "jobs"), { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "next.txt"), "next\n");
  writeFileSync(join(worktreeRoot, "jobs", "keep.txt"), "keep\n");

  fs.cpSync = () => {
    throw new Error("simulated staged copy failure");
  };
  syncBuiltinESMExports();

  assert.throws(
    () => hydrateGitOperationalState(stateRoot, worktreeRoot),
    /simulated staged copy failure/,
  );
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "keep.txt"), "utf8"), "keep\n");
  assert.equal(
    fs.readdirSync(worktreeRoot).some((entry) => entry.startsWith(".jobs.hydrate-")),
    false,
  );
});

test("Git operational state hydration restores backup before staging cleanup when install rename fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-rename-fail-"));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  const originalRename = fs.renameSync;
  const originalRm = fs.rmSync;
  t.after(() => {
    fs.renameSync = originalRename;
    fs.rmSync = originalRm;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  mkdirSync(join(worktreeRoot, "jobs"), { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "next.txt"), "next\n");
  writeFileSync(join(worktreeRoot, "jobs", "keep.txt"), "keep\n");

  fs.renameSync = (oldPath, newPath) => {
    if (String(oldPath).includes(".jobs.hydrate-new-")) {
      throw new Error("simulated install rename failure");
    }
    return originalRename(oldPath, newPath);
  };
  fs.rmSync = (target, options) => {
    if (String(target).includes(".jobs.hydrate-new-")) {
      throw new Error("simulated staging cleanup failure");
    }
    return originalRm(target, options);
  };
  syncBuiltinESMExports();

  assert.throws(
    () => hydrateGitOperationalState(stateRoot, worktreeRoot),
    /simulated install rename failure/,
  );
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "keep.txt"), "utf8"), "keep\n");
});

test("Git operational state hydration rejects source symlinks and replaces or unlinks destination symlinks safely", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-symlink-"));
  const outside = mkdtempSync(join(tmpdir(), "clawsweeper-git-symlink-out-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(join(worktreeRoot, "jobs"), { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  fs.symlinkSync(outside, join(stateRoot, "jobs"));
  writeFileSync(join(worktreeRoot, "jobs", "keep.txt"), "keep\n");

  assert.throws(
    () => hydrateGitOperationalState(stateRoot, worktreeRoot),
    /Refusing to hydrate symlink/,
  );
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "keep.txt"), "utf8"), "keep\n");
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "secret\n");

  fs.rmSync(join(stateRoot, "jobs"), { force: true });
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "ok.txt"), "ok\n");
  fs.rmSync(join(worktreeRoot, "jobs"), { recursive: true, force: true });
  fs.symlinkSync(join(stateRoot, "jobs"), join(worktreeRoot, "jobs"));
  fs.symlinkSync(outside, join(worktreeRoot, "notifications"));

  hydrateGitOperationalState(stateRoot, worktreeRoot);
  assert.equal(fs.lstatSync(join(worktreeRoot, "jobs")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "ok.txt"), "utf8"), "ok\n");
  assert.equal(readFileSync(join(stateRoot, "jobs", "ok.txt"), "utf8"), "ok\n");
  assert.equal(fs.existsSync(join(worktreeRoot, "notifications")), false);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "secret\n");
});

test(
  "Git operational state hydration refuses special files in the state tree",
  { skip: process.platform === "win32" ? "mkfifo is POSIX-only" : false },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-fifo-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateRoot = join(root, "state");
    const worktreeRoot = join(root, "worktree");
    mkdirSync(join(stateRoot, "jobs"), { recursive: true });
    mkdirSync(join(worktreeRoot, "jobs"), { recursive: true });
    writeFileSync(join(worktreeRoot, "jobs", "keep.txt"), "keep\n");
    const fifo = join(stateRoot, "jobs", "pipe");
    const mk = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    assert.equal(mk.status, 0, mk.stderr);

    assert.throws(
      () => hydrateGitOperationalState(stateRoot, worktreeRoot),
      /Refusing to hydrate special file/,
    );
    assert.equal(readFileSync(join(worktreeRoot, "jobs", "keep.txt"), "utf8"), "keep\n");
  },
);

test("Git operational state hydration rejects dangling-only checkouts before deleting worktree paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-dangling-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(join(worktreeRoot, "jobs"), { recursive: true });
  writeFileSync(join(worktreeRoot, "jobs", "keep.txt"), "keep\n");
  fs.symlinkSync(join(root, "missing-target"), join(stateRoot, "notifications"));

  assert.throws(
    () => hydrateGitOperationalState(stateRoot, worktreeRoot),
    /Refusing to hydrate symlink/,
  );
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "keep.txt"), "utf8"), "keep\n");
});

test("Git operational state hydration resolves a symlinked state root once and rejects case-variant overlap", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-state-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realState = join(root, "real-state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(join(realState, "jobs"), { recursive: true });
  mkdirSync(join(realState, "results"), { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  writeFileSync(join(realState, "jobs", "j.txt"), "job\n");
  writeFileSync(join(realState, "results", "r.txt"), "res\n");
  const linkedState = join(worktreeRoot, "jobs");
  fs.symlinkSync(realState, linkedState);

  hydrateGitOperationalState(linkedState, worktreeRoot);
  assert.equal(fs.lstatSync(join(worktreeRoot, "jobs")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "j.txt"), "utf8"), "job\n");
  assert.equal(readFileSync(join(worktreeRoot, "results", "r.txt"), "utf8"), "res\n");

  const nestedRoot = join(root, "case-check");
  mkdirSync(join(nestedRoot, "jobs", "state", "jobs"), { recursive: true });
  writeFileSync(join(nestedRoot, "jobs", "state", "jobs", "x.txt"), "keep\n");
  const upperPath = join(nestedRoot, "JOBS", "state");
  if (fs.existsSync(upperPath)) {
    assert.throws(
      () => hydrateGitOperationalState(upperPath, nestedRoot),
      /Refusing to hydrate overlapping paths/,
    );
    assert.equal(
      readFileSync(join(nestedRoot, "jobs", "state", "jobs", "x.txt"), "utf8"),
      "keep\n",
    );
  }
});

test("Git operational state hydration allows hard-linked report files across distinct roots and resolves symlinked worktree roots", (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-git-hardlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "ok.txt"), "ok\n");
  writeFileSync(join(stateRoot, "apply-report.json"), '{"ok":true}\n');
  fs.linkSync(join(stateRoot, "apply-report.json"), join(worktreeRoot, "apply-report.json"));
  const linkedWorktree = join(worktreeRoot, "jobs");
  fs.symlinkSync(worktreeRoot, linkedWorktree);

  hydrateGitOperationalState(stateRoot, linkedWorktree);
  assert.equal(fs.lstatSync(join(worktreeRoot, "jobs")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(worktreeRoot, "jobs", "ok.txt"), "utf8"), "ok\n");
  assert.equal(readFileSync(join(worktreeRoot, "apply-report.json"), "utf8"), '{"ok":true}\n');
  assert.equal(readFileSync(join(stateRoot, "apply-report.json"), "utf8"), '{"ok":true}\n');
});

test("hydrateState resolves symlinked worktree once across Git, Worker records, and R2 blobs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "clawsweeper-full-symlink-worktree-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state");
  const worktreeRoot = join(root, "worktree");
  mkdirSync(join(stateRoot, "jobs"), { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  writeFileSync(join(stateRoot, "jobs", "ok.txt"), "ok\n");
  writeFileSync(join(stateRoot, "apply-report.json"), '{"ok":true}\n');
  fs.linkSync(join(stateRoot, "apply-report.json"), join(worktreeRoot, "apply-report.json"));
  const linkedWorktree = join(worktreeRoot, "jobs");
  fs.symlinkSync(worktreeRoot, linkedWorktree);

  const resolvedWorktree = fs.realpathSync.native(worktreeRoot);
  const recordContent = "---\nnumber: 111745\n---\nhydrated record\n";
  const recordDigest = createHash("sha256").update(recordContent).digest("hex");
  const assetBytes = Buffer.from("asset-ok\n", "utf8");
  const assetDigest = createHash("sha256").update(assetBytes).digest("hex");

  const result = await hydrateState(
    [
      "--state-dir",
      stateRoot,
      "--worktree",
      linkedWorktree,
      "--records-url",
      "https://worker.example.test",
      "--records-repo-slugs",
      repoSlug,
      "--records-item-number",
      String(itemNumber),
    ],
    { CLAWSWEEPER_RECORDS_SECRET: webhookSecret },
    (async (url: RequestInfo | URL, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === `/internal/state/records/${repoSlug}/items/${itemNumber}`) {
        return Response.json({ content: recordContent, digest: recordDigest, revision: 7 });
      }
      if (pathname.startsWith(`/internal/state/records/${repoSlug}/`)) {
        return Response.json({ error: "record_not_found" }, { status: 404 });
      }
      if (pathname === "/internal/state/blobs/list") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { prefix?: string };
        return Response.json({
          blobs:
            body.prefix === "assets/"
              ? [
                  {
                    path: "assets/badge.txt",
                    bytes: assetBytes.byteLength,
                    digest: assetDigest,
                    digestVerified: true,
                  },
                ]
              : [],
          nextCursor: null,
        });
      }
      if (pathname === "/internal/state/blobs/chunk") {
        return new Response(assetBytes, {
          status: 206,
          headers: {
            "content-range": `bytes 0-${assetBytes.byteLength - 1}/${assetBytes.byteLength}`,
          },
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }) as typeof fetch,
  );

  assert.equal(result.target, resolvedWorktree);
  assert.equal(fs.lstatSync(join(resolvedWorktree, "jobs")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(resolvedWorktree, "jobs", "ok.txt"), "utf8"), "ok\n");
  assert.equal(readFileSync(join(resolvedWorktree, "apply-report.json"), "utf8"), '{"ok":true}\n');
  assert.equal(readFileSync(join(stateRoot, "apply-report.json"), "utf8"), '{"ok":true}\n');
  assert.equal(
    readFileSync(join(resolvedWorktree, "records", repoSlug, "items", `${itemNumber}.md`), "utf8"),
    recordContent,
  );
  assert.equal(readFileSync(join(resolvedWorktree, "assets", "badge.txt"), "utf8"), "asset-ok\n");
  assert.equal(fs.existsSync(join(resolvedWorktree, "jobs", "records")), false);
  assert.equal(fs.existsSync(join(resolvedWorktree, "jobs", "assets")), false);
});
