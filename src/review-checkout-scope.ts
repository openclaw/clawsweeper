import { join, posix } from "node:path";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { readReviewGit, safeReviewPath } from "./pr-review-evidence.js";
import { AgentInputScanError } from "./agent-input-scan.js";
import { ReviewSourcePreparationError } from "./review-source-preparation.js";

export const standardPolicyNames = ["AGENTS.override.md", "AGENTS.md"];

export function issueReviewPaths(title: string, body: unknown): string[] {
  // Mentions are hints. Only exact paths present in the pinned tree can be admitted.
  const text = title + "\n" + (typeof body === "string" ? body : "");
  const paths = new Set<string>();
  const names = new Set<string>();
  const add = (value: string, bare = false) => {
    const path = value.replace(/^(?:\.\/)+/, "").replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "");
    // Plain words might be extensionless filenames. Reserve the bounded hint
    // list for quoted, anchored, dotted and nested references first.
    const candidates = bare && path === value && !/[./]/.test(path) ? names : paths;
    if (candidates.size < 128 && safeReviewPath(path)) candidates.add(path);
  };
  // Quoted references preserve spaces and punctuation. The pinned tree resolves
  // ambiguity in bare names such as Dockerfile before any ancestor policy applies.
  for (const match of text.matchAll(/`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'/g)) {
    add(match[1] ?? match[2] ?? match[3]!);
  }
  for (const match of text.matchAll(
    /(?:^|[\s(])([\w.@+-]+(?:\/[\w.@+-]+)*(?:#[\w-]+|:\d+(?::\d+)?)?)(?=$|[\s:),.;!?])/g,
  )) {
    add(match[1]!.replace(/\.$/, ""), true);
  }
  for (const name of names) {
    if (paths.size >= 128) break;
    paths.add(name);
  }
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
  return { changed, policies, paths, hintOnly };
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
  type Witness = readonly [path: string, oid: string, conversion: CheckoutWitnessConversion];
  function* candidates(): Generator<Witness> {
    // The former two filename scans could each list 32 trees. Share those reads:
    // rotate between the oldest pending directory and a newly discovered branch.
    let oldest = [""],
      deepest = [""];
    const batch = new Map<string, string>();
    function* admitted(): Generator<Witness> {
      for (const [path, conversion] of eligible([...batch.keys()]))
        yield [path, batch.get(path)!, conversion];
      batch.clear();
    }
    for (let read = 0; read < 64 && Date.now() < deadlineAt; read++) {
      const dir = (read % 2 === 0 ? oldest[0] : deepest[0]) ?? oldest[0] ?? deepest[0];
      if (dir === undefined) break;
      oldest = oldest.filter((path) => path !== dir);
      deepest = deepest.filter((path) => path !== dir);
      const rows = readReviewGit(cwd, ["ls-tree", "-z", dir ? head + ":" + dir : head], {
        maxBytes: 2 * 1024 * 1024,
        deadlineAt,
      });
      if (!rows) continue;
      const children: string[] = [];
      const remaining = 63 - read;
      for (const entry of entries(rows.toString())) {
        if (!entry) continue;
        const path = dir ? dir + "/" + entry[3] : entry[3]!;
        if (!safeReviewPath(path)) continue;
        if (entry[1] === "040000") {
          if (children.length < remaining) children.push(path);
        } else if (!paths.has(path) && !policyNames.includes(posix.basename(path))) {
          batch.set(path, entry[2]!);
          if (batch.size === 256) {
            if (Date.now() >= deadlineAt) return;
            yield* admitted();
          }
        }
      }
      oldest = oldest.concat(children).slice(0, remaining);
      deepest = children.concat(deepest).slice(0, remaining);
    }
    if (batch.size && Date.now() < deadlineAt) yield* admitted();
  }
  // Reserve half of the content probes for each filename class. Keep a
  // readable nonstandard file while looking for likely text; a later deadline
  // must not discard a witness whose checkout bytes already passed inspection.
  const inspected = new Set<string>();
  const likely = { remaining: 32, extra: new Map<string, Witness>() };
  const other = { remaining: 32, extra: new Map<string, Witness>() };
  let readableOther: { path: string; key: string } | undefined;
  for (const witness of candidates()) {
    if (Date.now() >= deadlineAt) break;
    const [path, oid, conversion] = witness;
    const key = oid + conversion.key;
    const group = /\.(?:md|txt|[cm]?[jt]sx?|rs|go|py|toml|json)$/i.test(path) ? likely : other;
    if (group === likely && key === readableOther?.key) {
      paths.add(path);
      return;
    }
    if (inspected.has(key) || (group === other && readableOther)) continue;
    if (group.remaining > 0) {
      group.remaining--;
      inspected.add(key);
      if (isReadable(...witness)) {
        if (group === likely) {
          paths.add(path);
          return;
        }
        readableOther = { path, key };
      }
    } else if (group.extra.size < 32 && !group.extra.has(key)) group.extra.set(key, witness);
    if (!likely.remaining && (!other.remaining || readableOther)) break;
  }
  if (readableOther) {
    paths.add(readableOther.path);
    return;
  }
  for (const group of [other, likely]) {
    for (const [key, witness] of group.extra) {
      if (inspected.size >= 64 || Date.now() >= deadlineAt) break;
      if (inspected.has(key)) continue;
      inspected.add(key);
      if (isReadable(...witness)) {
        paths.add(witness[0]);
        return;
      }
    }
  }
  if (hashWitness) paths.add(hashWitness.path);
}

// Select the tracked objects used by Git's policy reader. POSIX also needs
// each traversed directory on disk to open the link through the filesystem.
export function includePolicyTargets(
  cwd: string,
  head: string,
  selected: Set<string>,
  links: string[],
  deadlineAt: number,
  acquire?: (oid: string, path: string) => void,
): Set<string> {
  const directories = new Set<string>();
  for (const policy of links) {
    const pending = policy.split("/");
    const parents: string[] = [];
    let hops = 0;
    while (pending.length) {
      if (Date.now() >= deadlineAt) throw new AgentInputScanError("deadline");
      const name = pending.shift()!;
      if (!name || name === ".") continue;
      if (name === "..") {
        if (!parents.length) break;
        // The filesystem must enter these tracked directories before climbing out.
        // Keep their names alone so sparse checkout leaves unrelated children remote.
        for (const parent of parents) directories.add(parent);
        parents.pop();
        continue;
      }
      const parent = parents.at(-1);
      const path = parent ? parent + "/" + name : name;
      if (!safeReviewPath(path)) break;
      const row = readReviewGit(cwd, ["--literal-pathspecs", "ls-tree", "-z", head, "--", path], {
        deadlineAt,
      })?.toString();
      if (row === undefined) throw new AgentInputScanError("incomplete_source");
      if (row.startsWith("040000 tree ")) {
        parents.push(path);
        continue;
      }
      if (!row.startsWith("120000 blob ")) {
        if (!pending.length && /^(100644|100755) blob /.test(row)) selected.add(path);
        break;
      }
      if (++hops > 40) break;
      selected.add(path);
      const oid = row.split(/[\t ]/)[2]!;
      acquire?.(oid, path);
      const value = readReviewGit(cwd, ["cat-file", "blob", oid], {
        maxBytes: 4096,
        deadlineAt,
      })?.toString();
      if (!value || value.startsWith("/")) break;
      // Git splices the link in front of the unconsumed tail. A later ".."
      // therefore applies to the resolved directory, not the lexical spelling.
      pending.unshift(...value.split("/"));
    }
  }
  return directories;
}

export function materializePolicyDirectories(checkout: string, directories: ReadonlySet<string>) {
  if (!directories.size) return;
  const admin = lstatSync(join(checkout, ".git"), { bigint: true });
  for (const directory of directories) {
    const path = join(checkout, directory);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = lstatSync(path, { bigint: true });
      if (!existing.isDirectory() || (existing.dev === admin.dev && existing.ino === admin.ino))
        throw new AgentInputScanError("unsafe_path");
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
