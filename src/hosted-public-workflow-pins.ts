import { createHash } from "node:crypto";
import https from "node:https";
import { parseDocument } from "yaml";
import { readReviewGit } from "./pr-review-evidence.js";
import { asRecord } from "./value-coerce.js";

const pinPattern =
  /^([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/(\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)@([a-f0-9]{40})$/;
const literalPin = "[.]github/workflows/[[:alnum:]_.-]+[.]ya?ml@[0-9a-f]{40}";
const maxBytes = 1024 * 1024;

function publicBytes(url: string, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        agent: false,
        signal,
        headers: { "user-agent": "ClawSweeper public workflow verification" },
      },
      (response) => {
        response.on("error", reject);
        if (response.statusCode !== 200) {
          response.destroy();
          reject(new Error("Unavailable public source"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            response.destroy(new Error("Oversized public source"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks)));
      },
    );
    request.on("error", reject);
  });
}

function workflow(bytes: Buffer) {
  try {
    const document = parseDocument(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (document.errors.length || document.warnings.length) return {};
    return asRecord(document.toJS({ maxAliasCount: 0 }));
  } catch {
    // An unreadable or aliased caller cannot authorize a pin, nor invalidate another caller.
    return {};
  }
}

// Only the hosted coordinator calls this, with GitHub's live PR metadata. PR
// bytes can make the local relevance check miss; they never supply a URL.
export async function preparePublicWorkflowPins(options: {
  hosted: boolean;
  repo: string;
  pull: Record<string, unknown> | undefined;
  targetDir: string;
}): Promise<ReadonlySet<string> | undefined> {
  if (!options.hosted || !options.pull) return;
  const base = asRecord(options.pull.base),
    repo = asRecord(base.repo),
    head = asRecord(options.pull.head).sha;
  if (
    repo.private !== false ||
    repo.visibility !== "public" ||
    repo.full_name !== options.repo ||
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(options.repo) ||
    typeof base.ref !== "string" ||
    !base.ref ||
    base.ref !== repo.default_branch ||
    typeof base.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(base.sha) ||
    typeof head !== "string" ||
    !/^[a-f0-9]{40}$/.test(head)
  )
    return;
  const deadlineAt = Date.now() + 8000;
  const git = (args: string[]) => readReviewGit(options.targetDir, args, { deadlineAt, maxBytes });
  const paths = git([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--diff-filter=M",
    "--name-only",
    "-z",
    base.sha + "..." + head,
    "--",
    "*.ts",
    "*.mts",
    "*.cts",
    "*.js",
    "*.mjs",
    "*.cjs",
  ])
    ?.toString()
    .split("\0")
    .filter(Boolean);
  if (!paths?.length || paths.length > 256) return;
  const grep = (paths: string[]) =>
    git([
      "--literal-pathspecs",
      "grep",
      "--no-textconv",
      "-I",
      "-l",
      "-z",
      "-E",
      literalPin,
      base.sha as string,
      "--",
      ...paths,
    ]);
  if (!grep(paths)?.length) return;
  const callers = new Set(grep([".github/workflows"])?.toString().split("\0"));
  if (!callers.size || callers.size > 65 || Date.now() >= deadlineAt) return;
  const signal = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
  try {
    const index: unknown = JSON.parse(
      (
        await publicBytes(
          "https://api.github.com/repos/" +
            options.repo +
            "/contents/.github/workflows?ref=" +
            base.sha,
          signal,
        )
      ).toString(),
    );
    if (!Array.isArray(index) || index.length >= 1000) return;
    const refs = new Set<string>();
    let total = 0;
    for (const value of index) {
      const entry = asRecord(value);
      if (
        entry.type !== "file" ||
        typeof entry.path !== "string" ||
        !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(entry.path) ||
        !callers.has(base.sha + ":" + entry.path) ||
        typeof entry.sha !== "string" ||
        !/^[a-f0-9]{40}$/.test(entry.sha)
      )
        continue;
      const bytes = git(["cat-file", "blob", entry.sha]);
      if (!bytes) continue;
      total += bytes.length;
      if (total > 8 * maxBytes) return;
      if (
        createHash("sha1")
          .update("blob " + bytes.length + "\0")
          .update(bytes)
          .digest("hex") !== entry.sha
      )
        return;
      for (const job of Object.values(asRecord(workflow(bytes).jobs))) {
        const uses = asRecord(job).uses;
        if (typeof uses === "string" && uses.length < 300 && pinPattern.exec(uses)?.[0] === uses)
          refs.add(uses);
      }
    }
    if (!refs.size || refs.size > 16) return;
    const verified = new Set<string>();
    for (const ref of refs) {
      const [, repository, path, commit] = pinPattern.exec(ref)!;
      const yaml = workflow(
        await publicBytes(
          "https://raw.githubusercontent.com/" + repository + "/" + commit + "/" + path,
          signal,
        ),
      );
      const on = yaml.on;
      if (
        Object.keys(asRecord(yaml.jobs)).length &&
        (on === "workflow_call" ||
          (Array.isArray(on) && on.includes("workflow_call")) ||
          Object.hasOwn(asRecord(on), "workflow_call"))
      )
        verified.add(ref);
    }
    return verified;
  } catch {
    return undefined;
  }
}
