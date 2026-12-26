import { join, posix } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { readReviewGit, safeReviewPath } from "./pr-review-evidence.js";
import { AgentInputScanError } from "./agent-input-scan.js";
import { ReviewSourcePreparationError } from "./review-source-preparation.js";

export const standardPolicyNames = ["AGENTS.override.md", "AGENTS.md"];

export function issueReviewPaths(title: string, body: unknown): string[] {
  // Mentions are hints. Only exact paths present in the pinned tree can be admitted.
  const text = title + "\n" + (typeof body === "string" ? body : "");
  const paths = new Set<string>();
  const add = (value: string) => {
    const path = value.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "");
    if (paths.size < 128 && safeReviewPath(path)) paths.add(path);
  };
  // Quoted references preserve spaces and punctuation. The pinned tree resolves
  // ambiguity in bare names such as Dockerfile before any ancestor policy applies.
  for (const match of text.matchAll(/`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'/g)) {
    add(match[1] ?? match[2] ?? match[3]!);
  }
  for (const match of text.matchAll(
    /(?:^|[\s(])([\w.@+-]+(?:\/[\w.@+-]+)+|[\w@+-]+\.[\w.+-]+)(?=$|[\s:),.])/g,
  )) {
    add(match[1]!.replace(/\.$/, ""));
  }
  for (const match of text.matchAll(/(?:^|[\s(])([\w@+-]+)(?=$|[\s:),.])/g)) add(match[1]!);
  return [...paths];
}

export function reviewCheckoutScope(
  cwd: string,
  head: string,
  base?: string,
  hints: readonly string[] = [],
  policyNames: readonly string[] = standardPolicyNames,
) {
  const diff = base
    ? readReviewGit(
        cwd,
        [
          "diff-tree",
          "--no-renames",
          "--ignore-submodules=none",
          "--no-ext-diff",
          "--no-textconv",
          "-r",
          "-z",
          "--name-only",
          base,
          head,
          "--",
        ],
        { maxBytes: 16 * 1024 * 1024, deadlineAt: Date.now() + 30_000 },
      )
    : Buffer.alloc(0);
  if (!diff) throw new AgentInputScanError("incomplete_source");
  const changed = new Set(diff.toString("utf8").split("\0").filter(Boolean));
  const mentions = scopedTreeListing(
    cwd,
    head,
    new Set(hints.filter((path) => safeReviewPath(path))),
  );
  const seeds = new Set([
    ...changed,
    ...mentions
      .split("\0")
      .filter(Boolean)
      .map((row) => row.slice(row.indexOf("\t") + 1)),
  ]);
  const policies = new Set<string>();
  const hintOnly = new Set(
    [...seeds].filter(
      (path) =>
        !changed.has(path) &&
        !policyNames.includes(posix.basename(path)) &&
        posix.basename(path) !== ".gitattributes",
    ),
  );
  const paths = new Set(seeds);
  const ancestors = new Set([""]);
  for (const path of seeds) {
    if (!safeReviewPath(path) || path.includes("\uFFFD"))
      throw new AgentInputScanError("unsafe_path");
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir))
      ancestors.add(dir + "/");
  }
  // Stream candidate paths so large diffs do not allocate ancestors × filenames at once.
  function* candidates() {
    for (const dir of ancestors) for (const name of policyNames) yield dir + name;
  }
  const tracked = new Set(
    scopedTreeListing(cwd, head, candidates())
      .split("\0")
      .filter(Boolean)
      .map((row) => row.slice(row.indexOf("\t") + 1)),
  );
  for (const ancestor of ancestors) {
    paths.add(ancestor + ".gitattributes");
    const effective = policyNames.map((name) => ancestor + name).find((path) => tracked.has(path));
    if (effective) {
      // Native Codex permits more basenames on POSIX. Only a governing tracked
      // file has to be representable in the private checkout.
      if (!safeReviewPath(posix.basename(effective)) || !safeReviewPath(effective)) {
        const error = new ReviewSourcePreparationError(
          "source_incompatible",
          "Selected policy " +
            JSON.stringify(effective) +
            " requires a portable checkout filename.",
        );
        error.reviewedHeadSha = head;
        throw error;
      }
      policies.add(effective);
      paths.add(effective);
    }
  }
  return { changed, policies, paths, hintOnly, hasPinnedHints: Boolean(mentions) };
}

function readPathBatches(
  cwd: string,
  args: string[],
  paths: Iterable<string>,
  deadlineAt: number,
): string {
  // Bound argv by characters as well as count (CreateProcess limits the UTF-16 command line).
  let output = "";
  let batch: string[] = [];
  let length = 0;
  function flush() {
    const rows = readReviewGit(cwd, ["--literal-pathspecs", ...args, "--", ...batch], {
      maxBytes: 4 * 1024 * 1024,
      deadlineAt,
    });
    if (!rows || output.length + rows.length > 64 * 1024 * 1024)
      throw new AgentInputScanError("incomplete_source");
    output += rows.toString("utf8");
    batch = [];
    length = 0;
  }
  for (const path of paths) {
    if (length + path.length + 4 > 12_000 && batch.length) flush();
    batch.push(path);
    length += path.length + 4;
  }
  if (batch.length) flush();
  return output;
}

export function scopedTreeListing(cwd: string, head: string, selected: Iterable<string>): string {
  // Literal non-recursive lookups keep deleted files that became directories out of the projection.
  const rows = readPathBatches(
    cwd,
    ["ls-tree", "-z", "--full-tree", head],
    selected,
    Date.now() + 30_000,
  );
  return rows
    .split("\0")
    .filter((row) => !row.startsWith("040000 tree "))
    .join("\0");
}

export function scopedBlobAvailability(
  cwd: string,
  head: string,
  paths: readonly string[],
  deadlineAt: number,
): string {
  return readPathBatches(
    cwd,
    ["rev-list", "--objects", "--missing=print", head + "^{tree}"],
    paths,
    deadlineAt,
  );
}

export const checkoutChallengeMaxBytes = 256 * 1024;

export function checkoutChallengeLine(text: string): boolean {
  if (text.length < 16 || text.length > 512) return false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export type CheckoutWitnessConversion = { key: string; inactiveDriver?: string; ident?: boolean };

// Deletions and issues may have no readable head-side seed. Select a small tracked
// text witness from the pinned tree for the runner's physical read challenge.
export function includeCheckoutWitness(
  cwd: string,
  head: string,
  paths: Set<string>,
  listing: string,
  policyNames: readonly string[],
  hashWitnessCost:
    | ((size: number, oid: string, conversion: CheckoutWitnessConversion) => bigint | undefined)
    | undefined,
  eligible: (paths: string[]) => ReadonlyMap<string, CheckoutWitnessConversion>,
  checkoutBytes: (path: string, deadlineAt: number, inactiveDriver?: string) => Buffer | null,
) {
  const deadlineAt = Date.now() + 30_000;
  let hashWitness: { path: string; cost: bigint } | undefined;
  const isReadable = (path: string, oid: string, conversion: CheckoutWitnessConversion) => {
    const size = readReviewGit(cwd, ["cat-file", "-s", oid], { deadlineAt })?.toString().trim();
    if (!size) return false;
    const count = Number(size);
    if (!Number.isSafeInteger(count) || count < 0) return false;
    // Git hashes materialized bytes without decoding them. Rank hash witnesses by
    // their added checkout cost, without buffering a large optional blob in Node.
    const projected = hashWitnessCost?.(count, oid, conversion);
    if (projected !== undefined) {
      const cost = paths.has(path) ? 0n : projected;
      if (!hashWitness || cost < hashWitness.cost) hashWitness = { path, cost };
    }
    if (count > checkoutChallengeMaxBytes) return false;
    const bytes = checkoutBytes(path, deadlineAt, conversion.inactiveDriver);
    if (!bytes) return false;
    try {
      return new TextDecoder("utf-8", { fatal: true })
        .decode(bytes)
        .split(/\r?\n/)
        .some((line) => checkoutChallengeLine(line.trim()));
    } catch {
      return false;
    }
  };
  const entries = (rows: string) =>
    rows
      .split("\0")
      .map((row) => /^(100644|100755|040000) (?:blob|tree) ([0-9a-f]+)\t([\s\S]+)$/.exec(row));
  const seed = new Map<string, string>();
  for (const entry of entries(listing).slice(0, 64)) {
    if (entry && entry[1] !== "040000") seed.set(entry[3]!, entry[2]!);
  }
  for (const [path, conversion] of eligible([...seed.keys()]))
    if (isReadable(path, seed.get(path)!, conversion)) return;
  function* candidatesOfType(preferred: boolean) {
    let dirs = [""];
    const candidates = new Map<string, string>();
    function* admitted() {
      for (const [path, conversion] of eligible([...candidates.keys()]))
        yield [path, candidates.get(path)!, conversion] as const;
      candidates.clear();
    }
    // Charge the budget for directories actually read. Descend ahead of pending
    // siblings so a wide root cannot spend all of it without reaching a file.
    for (let remaining = 32; remaining > 0 && dirs.length && Date.now() < deadlineAt; remaining--) {
      const dir = dirs.shift()!;
      const children: string[] = [];
      const rows = readReviewGit(cwd, ["ls-tree", "-z", dir ? head + ":" + dir : head], {
        maxBytes: 2 * 1024 * 1024,
        deadlineAt,
      });
      if (!rows) continue;
      for (const entry of entries(rows.toString())) {
        if (!entry) continue;
        const path = dir ? dir + "/" + entry[3] : entry[3]!;
        if (!safeReviewPath(path)) continue;
        if (entry[1] === "040000") {
          if (children.length < remaining - 1) children.push(path);
          continue;
        }
        if (paths.has(path) || policyNames.includes(posix.basename(path))) continue;
        const likelyText = /\.(?:md|txt|[cm]?[jt]sx?|rs|go|py|toml|json)$/i.test(path);
        if (preferred !== likelyText) continue;
        candidates.set(path, entry[2]!);
        if (candidates.size === 256) {
          if (Date.now() >= deadlineAt) return;
          yield* admitted();
        }
      }
      dirs = children.concat(dirs).slice(0, remaining - 1);
    }
    if (candidates.size && Date.now() < deadlineAt) yield* admitted();
  }
  // Try likely text first, reserve half the content reads for other names, and
  // resume the preferred iterator when the other group leaves budget unused.
  const preferred = candidatesOfType(true);
  const inspected = new Set<string>();
  for (const [candidates, limit] of [
    [preferred, 32],
    [candidatesOfType(false), 64],
    [preferred, 64],
  ] as const) {
    while (inspected.size < limit && Date.now() < deadlineAt) {
      const next = candidates.next();
      if (next.done) break;
      const [path, oid, conversion] = next.value;
      const key = oid + conversion.key;
      if (inspected.has(key)) continue;
      inspected.add(key);
      if (isReadable(path, oid, conversion)) {
        paths.add(path);
        return;
      }
    }
  }
  if (hashWitness) paths.add(hashWitness.path);
}

// Make a validated linked policy physically readable on platforms with native symlinks.
// Git's follow-symlinks admission still validates the resulting policy blob before checkout.
export function includePolicyTargets(
  cwd: string,
  head: string,
  selected: Set<string>,
  links: string[],
  acquire?: (oid: string, path: string) => void,
) {
  for (const policy of links) {
    let pending = policy.split("/");
    let prefix = "";
    let hops = 0;
    while (pending.length) {
      prefix = posix.join(prefix, pending.shift()!);
      const row = readReviewGit(cwd, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        head,
        "--",
        prefix,
      ])?.toString();
      if (!row?.startsWith("120000 blob ")) continue;
      selected.add(prefix);
      const oid = row.split(/[\t ]/)[2]!;
      acquire?.(oid, prefix);
      const value = readReviewGit(cwd, ["cat-file", "blob", oid], { maxBytes: 4096 })?.toString();
      if (!value || value.startsWith("/") || ++hops > 40) break;
      const target = posix.join(posix.dirname(prefix), value, ...pending);
      if (!safeReviewPath(target)) break;
      selected.add(target);
      pending = target.split("/");
      prefix = "";
    }
  }
}

export function writeReviewSparsePatterns(
  cwd: string,
  included: readonly string[],
  excluded: readonly string[],
) {
  // A linked worktree has its own info/sparse-checkout. Never enable extensions.worktreeConfig
  // or change the caller's sparse-checkout settings to materialize a review.
  const admin = readReviewGit(cwd, ["rev-parse", "--absolute-git-dir"])?.toString().trim();
  if (!admin) throw new AgentInputScanError("incomplete_source");
  const literal = (path: string) => {
    if (!safeReviewPath(path)) throw new AgentInputScanError("unsafe_path");
    return "/" + path.replace(/([\\*?[\] ])/g, "\\$1");
  };
  const patterns = excluded.length
    ? ["/*", ...excluded.map((path) => "!" + literal(path))]
    : included.map(literal);
  const info = join(admin, "info");
  mkdirSync(info, { recursive: true, mode: 0o700 });
  writeFileSync(join(info, "sparse-checkout"), patterns.join("\n") + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}
