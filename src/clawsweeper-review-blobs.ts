import { reviewCheckoutEnvironment } from "./command.js";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  openSync,
  readSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { agentRunner } from "./agent-runner.js";
import { copyVerifiedLocalLfsAssets, offlineLfsConfig } from "./clawsweeper-review-lfs.js";
import {
  type CheckoutWitnessConversion,
  standardPolicyNames,
  includeCheckoutWitness,
  checkoutChallengeMaxBytes,
  includePolicyTargets,
  materializePolicyDirectories,
  reviewCheckoutScope,
  scopedBlobAvailability,
  scopedTreeListing,
  writeReviewSparsePatterns,
} from "./review-checkout-scope.js";
import { devNull, homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { readReviewGit, reviewMergeBase, safeReviewPath } from "./pr-review-evidence.js";
import { AgentInputScanError, gitBlobOid, MAX_SCAN_BYTES } from "./agent-input-scan.js";
import {
  ReviewSourcePreparationError,
  type ReviewCommitAcquisitionDiagnostic,
} from "./review-source-preparation.js";
import { resolveSpawnCommand } from "./command.js";
import { runGitAcquisitionResult } from "./git-acquisition.js";
import type { TransientReviewOutput } from "./review-output-policy.js";

const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_REVIEW_TREE_LIST_BYTES = 64 * 1024 * 1024;
const MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES = 16 * 1024 * 1024;
const REVIEW_ATTRIBUTE_PATH_BATCH_SIZE = 1024;
const REVIEW_ATTRIBUTE_BLOB_MAX_FILES = 1024;
const REVIEW_ATTRIBUTE_BLOB_MAX_BYTES = 16 * 1024 * 1024;
const REVIEW_ATTRIBUTE_INDEX_MAX_FILES = 2;
const REVIEW_ATTRIBUTE_INDEX_MAX_BYTES = 128 * 1024 * 1024;
const REVIEW_TREE_METADATA_DEADLINE_MS = 30_000;
const REVIEW_FETCH_ATTEMPT_MS = 60_000;
const REVIEW_FETCH_DEADLINE_MS = 120_000;
const GIT_NULL_DEVICE = process.platform === "win32" ? "NUL" : devNull;
const GIT_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
export const REVIEW_TREE_MAX_FILES = 200_000;
export const REVIEW_TREE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const REVIEW_TREE_DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
export const REVIEW_TREE_WORKING_COPY_EXPANSION_FACTOR = 2;

interface ReviewTreeMetadata {
  paths: string[];
  policyLinks: string[];
  projectedBytes: bigint;
  indexBytes?: number;
  inactiveFilters?: Set<string>;
  byteCheckedBlobs?: Array<{ path: string; oid: string; bytes: number; projected: bigint }>;
  blobOnly?: ReadonlySet<string>;
  missingBlobs?: ReadonlyArray<{ objectId: string; bytes: number }>;
}

export interface ReviewTreeMaterializationOptions {
  reviewModels?: readonly string[];
  beforeMaterialize?: () => void;
  policyFallbacks?: readonly string[];
  onPolicySelection?: (paths: ReadonlySet<string>) => void;
  targetDir: string;
  worktreeDir: string;
  itemNumber: number;
  headSha: string;
  baseSha?: string;
  localOnly?: boolean;
  setupPaths?: readonly string[];
  resolveBlobSizes?: (
    objectIds: readonly string[],
    timeoutMs: number,
  ) => ReadonlyMap<string, number>;
}

type ReviewGitFailureReason =
  | "review_commit_fetch_failed"
  | "review_commits_unavailable"
  | "review_checkout_failed"
  | "review_git_inspection_failed"
  | "review_blobs_unavailable";

export class ReviewGitError extends ReviewSourcePreparationError {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly errorCode: string | null;
  readonly stderr: string;

  constructor(
    diagnosticReason: ReviewGitFailureReason,
    result: SpawnSyncReturns<string> | (Error & Partial<SpawnSyncReturns<string>>),
  ) {
    // Public errors omit process output; the diagnostic writer owns its redaction.
    super(diagnosticReason, "Review source preparation failed.");
    this.name = "ReviewGitError";
    this.cause = result instanceof Error ? result : result.error;
    this.status = result.status ?? null;
    this.signal = result.signal ?? null;
    this.errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
    this.stderr = result.stderr ?? "";
    if (this.errorCode === "EPROCESSSETTLEMENT")
      this.message =
        "Review source preparation stopped: Git process completion is unverified. Stop and verify target processes before retrying this workspace.";
  }
}

function checkedReviewGit(
  result: SpawnSyncReturns<string>,
  reason: ReviewGitFailureReason,
): string {
  if (result.error || result.status !== 0) throw new ReviewGitError(reason, result);
  return result.stdout;
}

function retryableReviewFetch(result: SpawnSyncReturns<string>): boolean {
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "EPROCESSSETTLEMENT")
    return false;
  const stderr = result.stderr ?? "";
  const httpStatus = /(?:HTTP\s+|returned error:\s*)(\d{3})\b/i.exec(stderr);
  if (httpStatus) return [500, 502, 503, 504].includes(Number(httpStatus[1]));
  if (
    /(?:authentication failed|couldn't find remote ref|not our ref|certificate (?:problem|verification failed|verify failed))/i.test(
      stderr,
    )
  )
    return false;
  return (
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
    /(?:remote end hung up|connection (?:reset|timed out)|early EOF|RPC failed|could not resolve (?:host|proxy)|failed to connect|TLS connection was non-properly terminated|SSL_ERROR_SYSCALL)/i.test(
      stderr,
    )
  );
}

function fetchReviewObjects({
  targetDir,
  args,
  reason,
  remainingInput,
  complete,
  incompleteReason,
  deadlineAt = Date.now() + REVIEW_FETCH_DEADLINE_MS,
  requireFreshFetch = false,
}: {
  targetDir: string;
  args: string[] | ((remainingMs: () => number) => string[]);
  reason: ReviewGitFailureReason;
  remainingInput?: () => string;
  complete: (remainingMs: () => number) => boolean;
  incompleteReason?: ReviewGitFailureReason;
  deadlineAt?: number | undefined;
  requireFreshFetch?: boolean;
}): boolean {
  const remainingMs = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new ReviewGitError(
        reason,
        Object.assign(new Error("fetch deadline"), {
          error: Object.assign(new Error("fetch deadline"), { code: "ETIMEDOUT" }),
        }),
      );
    }
    return remaining;
  };
  const isComplete = () => {
    remainingMs();
    const ready = complete(remainingMs);
    remainingMs();
    return ready;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    // A failed transport may still have installed a valid pack. Reuse only
    // locally verified objects, and never make Git lazily fetch during this check.
    // Branch freshness requires a successful remote fetch, even when the old
    // tracking ref and all its objects already exist locally.
    if (!requireFreshFetch && isComplete()) return true;
    const fetchArgs = typeof args === "function" ? args(remainingMs) : args;
    const fetchIndex = fetchArgs.indexOf("fetch");
    const input = remainingInput?.();
    const fetched = runGitAcquisitionResult(
      [
        ...fetchArgs.slice(0, fetchIndex + 1),
        "--no-auto-maintenance",
        ...fetchArgs.slice(fetchIndex + 1),
      ],
      {
        cwd: targetDir,
        env: {
          ...reviewCheckoutEnvironment(process.env),
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
        input,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        timeoutMs: Math.min(REVIEW_FETCH_ATTEMPT_MS, remainingMs()),
      },
    );
    if ((fetched.error as NodeJS.ErrnoException | undefined)?.code === "EPROCESSSETTLEMENT")
      throw new ReviewGitError(reason, fetched);
    // Preserve the native timeout/kill evidence if the transport consumed the
    // deadline; no verification process may start after that deadline.
    if (Date.now() >= deadlineAt && (fetched.error || fetched.status !== 0)) {
      throw new ReviewGitError(reason, fetched);
    }
    if ((!requireFreshFetch || (!fetched.error && fetched.status === 0)) && isComplete())
      return true;
    if (fetched.error || fetched.status !== 0) {
      if (attempt === 0 && Date.now() < deadlineAt && retryableReviewFetch(fetched)) continue;
      throw new ReviewGitError(reason, fetched);
    }
    // A successful command that did not supply the pinned objects is not a
    // transient transport failure; callers must reject the incomplete source.
    if (incompleteReason) throw new ReviewGitError(incompleteReason, fetched);
    return false;
  }
  return false;
}

/** Env for local review Git reads: no optional lock writes and no lazy promisor fetch. */
function localReviewGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...reviewCheckoutEnvironment(process.env),
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    ...extra,
  };
}

function gitCommitExists(
  targetDir: string,
  sha: string,
  timeout = REVIEW_TREE_METADATA_DEADLINE_MS,
): boolean {
  const invocation = resolveSpawnCommand("git", ["cat-file", "-e", `${sha}^{commit}`], {
    cwd: targetDir,
  });
  return (
    spawnSync(invocation.command, invocation.args, {
      cwd: targetDir,
      // Some Git versions ignore GIT_NO_LAZY_FETCH. An empty protocol allowlist also
      // prevents its implicit promisor fetch from escaping the acquisition owner.
      env: localReviewGitEnv({ GIT_ALLOW_PROTOCOL: "" }),
      stdio: "ignore",
      timeout,
      killSignal: "SIGKILL",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }).status === 0
  );
}

function gitRepositoryIsShallow(
  targetDir: string,
  timeout = REVIEW_TREE_METADATA_DEADLINE_MS,
): boolean {
  const invocation = resolveSpawnCommand("git", ["rev-parse", "--is-shallow-repository"], {
    cwd: targetDir,
  });
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: targetDir,
    encoding: "utf8",
    env: { ...reviewCheckoutEnvironment(process.env), GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    timeout,
    killSignal: "SIGKILL",
    ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return checkedReviewGit(result, "review_git_inspection_failed").trim() === "true";
}

export function refreshReviewTargetBranch(targetDir: string, targetBranch: string): void {
  const destinationRef = `refs/remotes/origin/${targetBranch}`;
  const complete = fetchReviewObjects({
    targetDir,
    reason: "review_commit_fetch_failed",
    requireFreshFetch: true,
    complete: (remainingMs) =>
      gitCommitExists(targetDir, destinationRef, remainingMs()) &&
      !gitRepositoryIsShallow(targetDir, remainingMs()),
    args: (remainingMs) => [
      "fetch",
      "--filter=blob:none",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      // A timed-out attempt can already have committed its shallow-file update.
      ...(gitRepositoryIsShallow(targetDir, remainingMs()) ? ["--unshallow"] : []),
      "origin",
      `refs/heads/${targetBranch}:${destinationRef}`,
    ],
  });
  if (!complete)
    throw new ReviewGitError("review_commit_fetch_failed", {
      status: 1,
      stderr: "target branch fetch returned incomplete history",
    } as SpawnSyncReturns<string>);
}

export function ensureReviewTreeCommit({
  targetDir,
  sha,
  sourceRef,
  destinationRef,
  phase,
  deadlineAt = Date.now() + REVIEW_FETCH_DEADLINE_MS,
}: {
  targetDir: string;
  sha: string;
  sourceRef: string;
  destinationRef: string;
  phase: ReviewCommitAcquisitionDiagnostic["phase"];
  deadlineAt?: number;
}): boolean {
  if (!GIT_OBJECT_ID.test(sha)) return false;
  let failure: ReviewGitError | undefined;
  // REST pins survive moved/deleted refs for both sides of a PR. All ref/pin
  // attempts and offline verification share one budget; no newer commit substitutes.
  for (const ref of new Set([sourceRef, sha])) {
    const diagnostic: ReviewCommitAcquisitionDiagnostic = {
      phase,
      requestedSha: sha,
      source: ref === sha ? "pin" : "ref",
      commit: "unchecked",
      history: "unchecked",
    };
    try {
      return fetchReviewObjects({
        targetDir,
        deadlineAt,
        reason: "review_commit_fetch_failed",
        complete: (remainingMs) => {
          diagnostic.commit = gitCommitExists(targetDir, sha, remainingMs())
            ? "present"
            : "missing";
          diagnostic.history = gitRepositoryIsShallow(targetDir, remainingMs())
            ? "shallow"
            : "complete";
          return diagnostic.commit === "present" && diagnostic.history === "complete";
        },
        incompleteReason: "review_commits_unavailable",
        args: (remainingMs) => [
          "fetch",
          "--force",
          "--filter=blob:none",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          ...(gitRepositoryIsShallow(targetDir, remainingMs()) ? ["--unshallow"] : []),
          "origin",
          `${ref}:${destinationRef}`,
        ],
      });
    } catch (error) {
      if (!(error instanceof ReviewGitError)) throw error;
      error.commitAcquisition = diagnostic;
      if (error.errorCode === "EPROCESSSETTLEMENT" || Date.now() >= deadlineAt) throw error;
      failure = error;
    }
  }
  throw failure!;
}

export function ensurePullRequestReviewHead({
  targetDir,
  itemNumber,
  headSha,
}: {
  targetDir: string;
  itemNumber: number;
  headSha: string;
}): boolean {
  if (!Number.isSafeInteger(itemNumber) || itemNumber <= 0) return false;
  try {
    return ensureReviewTreeCommit({
      targetDir,
      sha: headSha,
      sourceRef: `refs/pull/${itemNumber}/head`,
      destinationRef: `refs/clawsweeper/review-cache/head-${itemNumber}`,
      phase: "head",
    });
  } catch (error) {
    if (error instanceof ReviewGitError) error.reviewedHeadSha = headSha;
    throw error;
  }
}

export function hydratePullRequestReviewHistory(options: {
  targetDir: string;
  baseSha: string;
  headSha: string;
  itemNumber: number;
  testMergeSha?: string;
}): string | null {
  const { targetDir, baseSha, headSha, itemNumber, testMergeSha } = options;
  if (
    !GIT_OBJECT_ID.test(baseSha) ||
    !GIT_OBJECT_ID.test(headSha) ||
    !Number.isSafeInteger(itemNumber) ||
    itemNumber <= 0
  )
    return null;
  if (testMergeSha && GIT_OBJECT_ID.test(testMergeSha)) {
    try {
      ensureReviewTreeCommit({
        targetDir,
        sha: testMergeSha,
        sourceRef: `refs/pull/${itemNumber}/merge`,
        destinationRef: `refs/clawsweeper/review-cache/merge-${itemNumber}`,
        phase: "test_merge",
      });
    } catch (error) {
      // Test-merge evidence is optional; required base/head acquisition owns admission.
      if (!(error instanceof ReviewGitError) || error.errorCode === "EPROCESSSETTLEMENT")
        throw error;
    }
  }
  const mergeBase = reviewMergeBase(targetDir, baseSha, headSha);
  if (mergeBase.status === "ambiguous") throw new AgentInputScanError("incomplete_source");
  return mergeBase.sha;
}

function reviewTreeMatchesCommit(
  { targetDir, sha }: { targetDir: string; sha: string },
  gitConfig: readonly string[] = [],
): boolean {
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: targetDir,
    encoding: "utf8",
    env: localReviewGitEnv(),
  });
  if (
    checkedReviewGit(head, "review_git_inspection_failed").trim().toLowerCase() !==
    sha.toLowerCase()
  ) {
    return false;
  }
  const status = spawnSync(
    "git",
    [...gitConfig, "status", "--porcelain=v1", "--untracked-files=all"],
    {
      cwd: targetDir,
      encoding: "utf8",
      env: localReviewGitEnv(),
    },
  );
  return checkedReviewGit(status, "review_git_inspection_failed").trim() === "";
}

// Runner capacity can change between attempts; a head tree over a fixed limit cannot.
// openclaw/clawgrit-reports#26 (an 18 GB projected checkout) was retried 32 times in
// three hours as review_checkout_unavailable before its retries were exhausted.
function reviewTreeBudgetError(
  headSha: string,
  detail: string,
  reason: "review_checkout_unavailable" | "source_incompatible" = "review_checkout_unavailable",
): ReviewSourcePreparationError {
  const error = new ReviewSourcePreparationError(
    reason,
    `Review checkout exceeds its private workspace budget: ${detail}.`,
  );
  error.reviewedHeadSha = headSha;
  return error;
}

interface ReviewTreeDiskCapacity {
  availableBytes: bigint;
  blockSize: number;
  availableFiles: bigint | null;
  device: number;
}

function reviewTreeDiskCapacity(path: string, headSha: string): ReviewTreeDiskCapacity {
  try {
    const realPath = realpathSync(path);
    const metadata = statSync(realPath);
    if (!metadata.isDirectory()) {
      throw new Error("disk admission path is not a directory");
    }
    const fileSystem = statfsSync(realPath);
    return {
      availableBytes: BigInt(fileSystem.bavail) * BigInt(fileSystem.bsize),
      blockSize: Math.max(1, fileSystem.bsize),
      availableFiles:
        fileSystem.files === 0 && fileSystem.ffree === 0 ? null : BigInt(fileSystem.ffree),
      device: metadata.dev,
    };
  } catch {
    throw reviewTreeBudgetError(headSha, "required filesystem capacity is unavailable");
  }
}

function reviewGitPath(targetDir: string, headSha: string, name: string): string {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", name], {
    cwd: targetDir,
    env: localReviewGitEnv(),
    encoding: "utf8",
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
  const path = checkedReviewGit(result, "review_git_inspection_failed").replace(/\r?\n$/, "");
  if (!isAbsolute(path) || /[\r\n]/.test(path))
    throw reviewTreeBudgetError(headSha, "Git returned an invalid " + name + " path");
  return path;
}

function reviewObjectStoreCapacity(targetDir: string, headSha: string) {
  return reviewTreeDiskCapacity(reviewGitPath(targetDir, headSha, "objects"), headSha);
}

function assertReviewTreeDiskAdmission(
  headSha: string,
  projectedBytes: bigint,
  acquisitionBytes: bigint,
  reserveBytes: bigint,
  capacities: {
    workspaceAvailableBytes: bigint;
    objectStoreAvailableBytes: bigint;
    sameFileSystem: boolean;
  },
): void {
  if (capacities.sameFileSystem) {
    const availableBytes =
      capacities.workspaceAvailableBytes < capacities.objectStoreAvailableBytes
        ? capacities.workspaceAvailableBytes
        : capacities.objectStoreAvailableBytes;
    const requiredBytes = projectedBytes + acquisitionBytes + reserveBytes;
    if (availableBytes < requiredBytes) {
      throw reviewTreeBudgetError(
        headSha,
        `${availableBytes} shared-filesystem bytes cannot admit ${projectedBytes} projected checkout bytes, ${acquisitionBytes} missing blob bytes, and the ${reserveBytes}-byte reserve`,
      );
    }
    return;
  }
  const workspaceRequiredBytes = projectedBytes + reserveBytes;
  if (capacities.workspaceAvailableBytes < workspaceRequiredBytes) {
    throw reviewTreeBudgetError(
      headSha,
      `${capacities.workspaceAvailableBytes} workspace bytes cannot admit ${projectedBytes} projected checkout bytes and the ${reserveBytes}-byte reserve`,
    );
  }
  const objectStoreRequiredBytes = acquisitionBytes + reserveBytes;
  if (capacities.objectStoreAvailableBytes < objectStoreRequiredBytes) {
    throw reviewTreeBudgetError(
      headSha,
      `${capacities.objectStoreAvailableBytes} object-store bytes cannot admit ${acquisitionBytes} missing blob bytes and the ${reserveBytes}-byte reserve`,
    );
  }
}

class ProjectLocalCheckout extends Error {}

type ReviewWorkspace = {
  dir: string;
  attributes?: Buffer;
  policyBasenames?: ReadonlySet<string>;
  changed?: ReadonlySet<string>;
};

// Freeze the source's effective attributes layer before sizing or writing its private
// checkout. Conditional includes and relative paths resolve differently in scratch.
function localReviewAttributes(source: string): Buffer {
  const gitOptions = { cwd: source, env: localReviewGitEnv(), encoding: "utf8" as const };
  const config = spawnSync(
    "git",
    ["config", "--path", "--null", "--get", "core.attributesFile"],
    gitOptions,
  );
  let path: string;
  if (!config.error && config.status === 1) {
    path = join(
      process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config"),
      "git",
      "attributes",
    );
  } else {
    path = checkedReviewGit(config, "review_git_inspection_failed").replace(/\0$/, "");
  }
  if (!path || path === GIT_NULL_DEVICE) return Buffer.alloc(0);
  if (!isAbsolute(path)) {
    const up = checkedReviewGit(
      spawnSync("git", ["rev-parse", "--show-cdup"], gitOptions),
      "review_git_inspection_failed",
    ).replace(/\r?\n$/, "");
    path = resolve(source, up, path);
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES)
      throw new AgentInputScanError("incomplete_source");
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new AgentInputScanError("incomplete_source");
      offset += count;
    }
    return bytes;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return Buffer.alloc(0);
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function privateAttributesPath(dir: string, bytes: Buffer): string {
  if (!bytes.length) return GIT_NULL_DEVICE;
  const path = join(dir, "clawsweeper-attributes");
  writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
  return path;
}

function projectedBlobBytes(bytes: number, oid: string, ident: boolean): bigint {
  const raw = BigInt(bytes);
  // Each four-byte $Id$ can gain an object name and three delimiter bytes.
  return (
    raw * BigInt(REVIEW_TREE_WORKING_COPY_EXPANSION_FACTOR) +
    (ident ? (raw / 4n) * BigInt(oid.length + 3) : 0n)
  );
}

function remoteBlobSizes(
  headSha: string,
  objectIds: readonly string[],
  resolveBlobSizes: ReviewTreeMaterializationOptions["resolveBlobSizes"],
  deadlineAt: number,
): Map<string, number> {
  const sizes = new Map<string, number>();
  if (objectIds.length === 0) return sizes;
  if (!resolveBlobSizes) {
    throw reviewTreeBudgetError(headSha, "remote blob size metadata is unavailable");
  }
  const timeoutMs = deadlineAt - Date.now();
  if (timeoutMs <= 0) throw new AgentInputScanError("deadline");
  let remoteSizes: ReadonlyMap<string, number>;
  try {
    remoteSizes = resolveBlobSizes(objectIds, timeoutMs);
  } catch (error) {
    if (error instanceof AgentInputScanError || error instanceof ReviewSourcePreparationError) {
      throw error;
    }
    throw reviewTreeBudgetError(
      headSha,
      `remote blob size metadata is unavailable (${objectIds.length} files, ${error instanceof Error ? error.name : "unknown error"})`,
    );
  }
  for (const objectId of objectIds) {
    const bytes = remoteSizes.get(objectId);
    if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw reviewTreeBudgetError(headSha, "remote blob size metadata is incomplete");
    }
    sizes.set(objectId, bytes);
  }
  return sizes;
}

function hydrateReviewAttributes(
  targetDir: string,
  headSha: string,
  objectIds: string[],
  resolveBlobSizes: ReviewTreeMaterializationOptions["resolveBlobSizes"],
  deadlineAt: number,
  paths?: readonly string[],
): Map<string, number> {
  if (objectIds.length > REVIEW_ATTRIBUTE_BLOB_MAX_FILES) {
    throw reviewTreeBudgetError(
      headSha,
      `${objectIds.length} missing attribute blobs exceed the ${REVIEW_ATTRIBUTE_BLOB_MAX_FILES}-file limit`,
    );
  }
  const sizes = remoteBlobSizes(headSha, objectIds, resolveBlobSizes, deadlineAt);
  const missingAttributeBlobs = [...sizes].map(([objectId, bytes]) => ({ objectId, bytes }));
  const attributeBytes = missingAttributeBlobs.reduce((total, blob) => total + blob.bytes, 0);
  if (attributeBytes > REVIEW_ATTRIBUTE_BLOB_MAX_BYTES) {
    throw reviewTreeBudgetError(
      headSha,
      `${attributeBytes} missing attribute bytes exceed the ${REVIEW_ATTRIBUTE_BLOB_MAX_BYTES}-byte limit`,
    );
  }
  if (missingAttributeBlobs.length > 0) {
    const objectStore = reviewObjectStoreCapacity(targetDir, headSha);
    assertReviewTreeDiskAdmission(
      headSha,
      0n,
      BigInt(attributeBytes),
      BigInt(REVIEW_TREE_DISK_RESERVE_BYTES),
      {
        workspaceAvailableBytes: objectStore.availableBytes,
        objectStoreAvailableBytes: objectStore.availableBytes,
        sameFileSystem: true,
      },
    );
    fetchMissingReviewTreeBlobs(targetDir, headSha, missingAttributeBlobs, deadlineAt, paths);
  }
  return sizes;
}

function checkoutAttributePaths(paths: Iterable<string>): Set<string> {
  const attributes = new Set([".gitattributes"]);
  for (const path of paths) {
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir))
      attributes.add(dir + "/.gitattributes");
  }
  return attributes;
}

function reviewTreeMetadata(
  targetDir: string,
  headSha: string,
  reviewWorkspace: ReviewWorkspace,
  resolveBlobSizes?: (
    objectIds: readonly string[],
    timeoutMs: number,
  ) => ReadonlyMap<string, number>,
  localLfsPaths?: string[],
  selected?: Set<string>,
  required?: ReadonlySet<string>,
  preferScopedHydration = false,
  hintOnly?: ReadonlySet<string>,
): ReviewTreeMetadata {
  const deadlineAt = Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS;
  const result = selected
    ? undefined
    : spawnSync("git", ["ls-tree", "-r", "-z", "--full-tree", headSha], {
        cwd: targetDir,
        env: localReviewGitEnv(),
        encoding: "utf8",
        maxBuffer: localLfsPaths ? 2 * 1024 * 1024 : MAX_REVIEW_TREE_LIST_BYTES,
      });
  if (localLfsPaths && (result?.error as NodeJS.ErrnoException)?.code === "ENOBUFS")
    throw new ProjectLocalCheckout();
  const output = selected
    ? scopedTreeListing(targetDir, headSha, selected)
    : checkedReviewGit(result!, "review_git_inspection_failed");
  if (!output) return { paths: [], policyLinks: [], projectedBytes: 0n };
  if (output.includes("\uFFFD")) {
    throw reviewTreeBudgetError(headSha, "Git returned non-UTF-8 checkout metadata");
  }
  if (!output.endsWith("\0")) {
    throw reviewTreeBudgetError(headSha, "Git returned an incomplete path list");
  }
  const entries = output.slice(0, -1).split("\0");
  if (localLfsPaths && !selected && entries.length > 8192) throw new ProjectLocalCheckout();
  const paths: string[] = [];
  const policyLinks: string[] = [];
  const blobs: Array<{ oid: string; path: string; regular: boolean }> = [];
  const identPaths = new Set<string>();
  const blobOnly = new Set<string>();
  const attributeObjectIds = new Set<string>();
  for (const entry of entries) {
    const match = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([\s\S]+)$/.exec(
      entry,
    );
    if (!match) {
      throw reviewTreeBudgetError(headSha, "Git returned malformed checkout size metadata");
    }
    paths.push(match[4]!);
    if (
      match[1] === "120000" &&
      reviewWorkspace.policyBasenames?.has(posix.basename(match[4]!).toLowerCase())
    ) {
      // An unselected nonportable fallback link cannot become an exclusion
      // pattern. Project just the required paths so the shadow link stays absent.
      if (localLfsPaths && !selected && !safeReviewPath(match[4]!))
        throw new ProjectLocalCheckout();
      policyLinks.push(match[4]!);
    }
    if (match[2] !== "blob") continue;
    blobs.push({ oid: match[3]!, path: match[4]!, regular: match[1] !== "120000" });
    if (match[4] === ".gitattributes" || match[4]!.endsWith("/.gitattributes")) {
      attributeObjectIds.add(match[3]!);
    }
  }
  if (paths.length > REVIEW_TREE_MAX_FILES) {
    throw reviewTreeBudgetError(
      headSha,
      `${paths.length} tracked paths exceed the ${REVIEW_TREE_MAX_FILES}-file limit`,
      "source_incompatible",
    );
  }

  const objectIds = [...new Set(blobs.map(({ oid }) => oid))];
  const availabilityOutput = selected
    ? scopedBlobAvailability(targetDir, headSha, paths, deadlineAt)
    : checkedReviewGit(
        spawnSync("git", ["rev-list", "--objects", "--missing=print", headSha + "^{tree}"], {
          cwd: targetDir,
          env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
          encoding: "utf8",
          maxBuffer: MAX_REVIEW_TREE_LIST_BYTES,
        }),
        "review_git_inspection_failed",
      );
  const observed = new Set<string>();
  const missing = new Set<string>();
  const expected = new Set(objectIds);
  for (const line of availabilityOutput.split("\n")) {
    const match = /^(\??)([0-9a-f]{40}(?:[0-9a-f]{24})?)(?: |$)/i.exec(line);
    if (!match || !expected.has(match[2]!)) continue;
    observed.add(match[2]!);
    if (match[1] === "?") missing.add(match[2]!);
  }
  if (observed.size !== expected.size) {
    throw reviewTreeBudgetError(headSha, "Git returned incomplete checkout object metadata");
  }

  if (preferScopedHydration && !selected && missing.size) throw new ProjectLocalCheckout();
  const sizes = new Map<string, number>();
  const localObjectIds = objectIds.filter((objectId) => !missing.has(objectId));
  if (localObjectIds.length > 0) {
    const local = spawnSync(
      "git",
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      {
        cwd: targetDir,
        env: localReviewGitEnv(),
        encoding: "utf8",
        input: `${localObjectIds.join("\n")}\n`,
        maxBuffer: MAX_REVIEW_TREE_LIST_BYTES,
      },
    );
    const localOutput = checkedReviewGit(local, "review_git_inspection_failed").trim();
    const lines = localOutput ? localOutput.split("\n") : [];
    if (lines.length !== localObjectIds.length) {
      throw reviewTreeBudgetError(headSha, "Git returned incomplete local blob size metadata");
    }
    for (const line of lines) {
      const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) blob (\d+)$/.exec(line);
      if (!match || !expected.has(match[1]!)) {
        throw reviewTreeBudgetError(headSha, "Git returned malformed local blob size metadata");
      }
      sizes.set(match[1]!, Number(match[2]));
    }
  }

  const attributeSizes = hydrateReviewAttributes(
    targetDir,
    headSha,
    [...attributeObjectIds].filter((oid) => missing.has(oid)),
    resolveBlobSizes,
    deadlineAt,
    selected ? paths : undefined,
  );
  for (const [oid, bytes] of attributeSizes) sizes.set(oid, bytes);
  if (
    localLfsPaths &&
    !selected &&
    blobs.reduce((total, { oid }) => total + (sizes.get(oid) ?? 0), 0) *
      REVIEW_TREE_WORKING_COPY_EXPANSION_FACTOR >
      REVIEW_TREE_MAX_BYTES
  )
    throw new ProjectLocalCheckout();
  const changed = reviewWorkspace.changed;
  const physical = selected ?? required;
  const byteCheckedPaths = new Set<string>();
  const inactiveFilters = new Set<string>();
  const indexBytes = withReviewAttributeIndex(
    targetDir,
    headSha,
    reviewWorkspace,
    (index, bytes) => {
      assertReviewTreeHasBoundedTransforms(index, headSha, paths, {
        localLfsPaths,
        required: selected ? undefined : required,
        identPaths,
        hints: hintOnly ? { paths: hintOnly, blobOnly } : undefined,
        byteChecks: changed
          ? {
              physical: new Set(
                blobs
                  .filter(
                    (blob) => blob.regular && physical?.has(blob.path) && !hintOnly?.has(blob.path),
                  )
                  .map((blob) => blob.path),
              ),
              paths: byteCheckedPaths,
              inactiveFilters,
            }
          : undefined,
      });
      return bytes;
    },
  );

  const remainingMissing = [...missing].filter((objectId) => !attributeObjectIds.has(objectId));
  // An old head can lack almost every file in the repository. Reading 47,864 sizes took GitHub 30 s.
  for (const [oid, bytes] of remoteBlobSizes(
    headSha,
    remainingMissing,
    resolveBlobSizes,
    Date.now() + REVIEW_FETCH_DEADLINE_MS,
  ))
    sizes.set(oid, bytes);

  const byteCheckedBlobs: NonNullable<ReviewTreeMetadata["byteCheckedBlobs"]> = [];
  let byteCheckBytes = 0;
  let projectedBytes = 0n;
  for (const { oid: objectId, path, regular } of blobs) {
    const bytes = sizes.get(objectId);
    if (bytes === undefined) {
      throw reviewTreeBudgetError(headSha, "checkout blob size metadata is incomplete");
    }
    if (blobOnly.has(path)) continue;
    const projected = projectedBlobBytes(bytes, objectId, regular && identPaths.has(path));
    projectedBytes += projected;
    if (regular && byteCheckedPaths.has(path)) {
      // Limit canonical inputs before fetching. Git's actual output is bounded
      // separately after hydration, when the pinned attributes and blobs are available.
      byteCheckBytes += bytes;
      if (byteCheckBytes > MAX_SCAN_BYTES)
        throw reviewTreeBudgetError(
          headSha,
          "required checkout conversions exceed the bounded input limit",
        );
      byteCheckedBlobs.push({ path, oid: objectId, bytes, projected });
    }
  }
  if (
    localLfsPaths &&
    !selected &&
    remainingMissing.length === 0 &&
    projectedBytes > BigInt(REVIEW_TREE_MAX_BYTES)
  )
    throw new ProjectLocalCheckout();
  return {
    paths,
    policyLinks,
    projectedBytes,
    indexBytes,
    blobOnly,
    byteCheckedBlobs,
    inactiveFilters,
    missingBlobs: remainingMissing.map((objectId) => ({
      objectId,
      bytes: sizes.get(objectId)!,
    })),
  };
}

function fetchMissingReviewTreeBlobs(
  targetDir: string,
  headSha: string,
  missingBlobs: ReadonlyArray<{ objectId: string; bytes: number }>,
  deadlineAt?: number,
  paths?: readonly string[],
): void {
  if (missingBlobs.length === 0) return;
  const pending = new Map(missingBlobs.map(({ objectId, bytes }) => [objectId, bytes]));
  const complete = fetchReviewObjects({
    targetDir,
    deadlineAt,
    reason: "review_blobs_unavailable",
    remainingInput: () => `${[...pending.keys()].join("\n")}\n`,
    complete: (remainingMs) => {
      // Enumerate the exact tree before cat-file: older Git can lazily fetch
      // missing objects despite GIT_NO_LAZY_FETCH. Inspect only installed blobs.
      const availability = paths
        ? scopedBlobAvailability(targetDir, headSha, paths, Date.now() + remainingMs())
        : checkedReviewGit(
            spawnSync("git", ["rev-list", "--objects", "--missing=print", `${headSha}^{tree}`], {
              cwd: targetDir,
              env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
              encoding: "utf8",
              maxBuffer: MAX_REVIEW_TREE_LIST_BYTES,
              timeout: remainingMs(),
              killSignal: "SIGKILL",
            }),
            "review_git_inspection_failed",
          );
      const available = new Set<string>();
      const observed = new Set<string>();
      for (const line of availability.split("\n")) {
        const match = /^(\??)([0-9a-f]{40}(?:[0-9a-f]{24})?)(?: |$)/i.exec(line);
        if (!match || !pending.has(match[2]!)) continue;
        observed.add(match[2]!);
        if (!match[1]) available.add(match[2]!);
      }
      if (observed.size !== pending.size) {
        throw reviewTreeBudgetError(headSha, "fetched blob metadata is incomplete");
      }
      if (available.size === 0) return false;
      const inspected = spawnSync(
        "git",
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        {
          cwd: targetDir,
          env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
          encoding: "utf8",
          input: `${[...available].join("\n")}\n`,
          maxBuffer: MAX_REVIEW_TREE_LIST_BYTES,
          timeout: remainingMs(),
          killSignal: "SIGKILL",
        },
      );
      const output = checkedReviewGit(inspected, "review_git_inspection_failed").trim();
      const lines = output ? output.split("\n") : [];
      if (lines.length !== available.size) {
        throw reviewTreeBudgetError(headSha, "fetched blob metadata is incomplete");
      }
      for (const line of lines) {
        const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) blob (\d+)$/.exec(line);
        if (!match || !available.delete(match[1]!) || pending.get(match[1]!) !== Number(match[2])) {
          throw reviewTreeBudgetError(headSha, "fetched blob size did not match admitted metadata");
        }
        pending.delete(match[1]!);
      }
      return pending.size === 0;
    },
    args: [
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "origin",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "--stdin",
    ],
  });
  if (!complete) throw reviewTreeBudgetError(headSha, "fetched blob metadata is incomplete");
}

/**
 * Fetch named blobs in one noop-negotiation request through the review fetch
 * owner. Returns false when the remote left some of them missing.
 */
export function fetchReviewBlobs(
  targetDir: string,
  objectIds: readonly string[],
  deadlineAt: number,
): boolean {
  const pending = new Set(objectIds);
  return fetchReviewObjects({
    targetDir,
    deadlineAt,
    reason: "review_blobs_unavailable",
    remainingInput: () => `${[...pending].join("\n")}\n`,
    complete: (remainingMs) => {
      const present = readReviewGit(targetDir, ["cat-file", "--batch-check"], {
        input: Buffer.from(`${[...pending].join("\n")}\n`),
        deadlineAt: Date.now() + remainingMs(),
        maxBytes: MAX_GIT_OUTPUT_BYTES,
      });
      for (const line of present?.toString("utf8").split("\n") ?? []) {
        const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) blob \d+$/.exec(line);
        if (match) pending.delete(match[1]!);
      }
      return pending.size === 0;
    },
    args: [
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "origin",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "--stdin",
    ],
  });
}

type ReviewAttributeIndex = {
  targetDir: string;
  indexDir: string;
  env: NodeJS.ProcessEnv;
  gitConfig: string[];
  inactiveDriver?: (name: string) => boolean;
};

function withReviewAttributeIndex<T>(
  targetDir: string,
  headSha: string,
  reviewWorkspace: ReviewWorkspace,
  inspect: (index: ReviewAttributeIndex, indexBytes: number) => T,
): T {
  const workspace = reviewTreeDiskCapacity(reviewWorkspace.dir, headSha);
  assertReviewTreeDiskAdmission(
    headSha,
    BigInt(REVIEW_ATTRIBUTE_INDEX_MAX_BYTES + (reviewWorkspace.attributes?.length ?? 0)),
    0n,
    BigInt(REVIEW_TREE_DISK_RESERVE_BYTES),
    {
      workspaceAvailableBytes: workspace.availableBytes,
      objectStoreAvailableBytes: workspace.availableBytes,
      sameFileSystem: true,
    },
  );
  if (
    workspace.availableFiles !== null &&
    workspace.availableFiles < BigInt(REVIEW_ATTRIBUTE_INDEX_MAX_FILES)
  ) {
    throw reviewTreeBudgetError(
      headSha,
      `${workspace.availableFiles} workspace files cannot admit the ${REVIEW_ATTRIBUTE_INDEX_MAX_FILES}-file attribute index`,
    );
  }
  const indexDir = mkdtempSync(join(reviewWorkspace.dir, ".clawsweeper-attributes-"));
  chmodSync(indexDir, 0o700);
  const indexPath = join(indexDir, "index");
  const env = localReviewGitEnv({ GIT_INDEX_FILE: indexPath, GIT_NO_REPLACE_OBJECTS: "1" });
  const gitConfig = [
    "-c",
    "core.hooksPath=" + GIT_NULL_DEVICE,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.splitIndex=false",
  ];
  try {
    checkedReviewGit(
      spawnSync("git", [...gitConfig, "read-tree", headSha], {
        cwd: targetDir,
        env,
        encoding: "utf8",
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
      }),
      "review_git_inspection_failed",
    );
    const totals = reviewTreeTotals(
      indexDir,
      REVIEW_ATTRIBUTE_INDEX_MAX_FILES,
      REVIEW_ATTRIBUTE_INDEX_MAX_BYTES,
    );
    if (
      totals.files > REVIEW_ATTRIBUTE_INDEX_MAX_FILES ||
      totals.bytes > REVIEW_ATTRIBUTE_INDEX_MAX_BYTES
    ) {
      throw reviewTreeBudgetError(
        headSha,
        `attribute index exceeds the ${REVIEW_ATTRIBUTE_INDEX_MAX_FILES}-file or ${REVIEW_ATTRIBUTE_INDEX_MAX_BYTES}-byte limit`,
      );
    }
    if (reviewWorkspace.attributes)
      gitConfig.push(
        "-c",
        "core.attributesFile=" + privateAttributesPath(indexDir, reviewWorkspace.attributes),
      );
    return inspect({ targetDir, indexDir, env, gitConfig }, totals.bytes);
  } finally {
    rmSync(indexDir, { recursive: true, force: true });
  }
}

function assertReviewTreeHasBoundedTransforms(
  index: ReviewAttributeIndex,
  headSha: string,
  paths: readonly string[],
  {
    localLfsPaths,
    required,
    optional,
    identPaths,
    hints,
    byteChecks,
  }: {
    localLfsPaths?: string[] | undefined;
    required?: ReadonlySet<string> | undefined;
    optional?: Map<string, CheckoutWitnessConversion>;
    identPaths?: Set<string>;
    hints?: { paths: ReadonlySet<string>; blobOnly: Set<string> } | undefined;
    byteChecks?:
      | { physical: ReadonlySet<string>; paths?: Set<string>; inactiveFilters?: Set<string> }
      | undefined;
  },
): void {
  const { targetDir, env, gitConfig } = index;
  for (let offset = 0; offset < paths.length; offset += REVIEW_ATTRIBUTE_PATH_BATCH_SIZE) {
    const batch = paths.slice(offset, offset + REVIEW_ATTRIBUTE_PATH_BATCH_SIZE);
    const result = spawnSync(
      "git",
      [
        ...gitConfig,
        "check-attr",
        "--cached",
        "--stdin",
        "-z",
        "filter",
        "working-tree-encoding",
        "ident",
        ...(optional ? ["text", "eol", "crlf"] : []),
      ],
      {
        cwd: targetDir,
        env,
        encoding: "utf8",
        input: `${batch.join("\0")}\0`,
        maxBuffer: MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES,
      },
    );
    const output = checkedReviewGit(result, "review_git_inspection_failed");
    if (output.includes("\uFFFD")) {
      throw reviewTreeBudgetError(headSha, "Git returned non-UTF-8 checkout attribute metadata");
    }
    if (!output.endsWith("\0")) {
      throw reviewTreeBudgetError(headSha, "Git returned incomplete checkout attribute metadata");
    }
    const fields = output.slice(0, -1).split("\0");
    if (fields.length !== batch.length * (optional ? 18 : 9)) {
      throw reviewTreeBudgetError(headSha, "Git returned malformed checkout attribute metadata");
    }
    for (let cursor = 0; cursor < fields.length; cursor += 3) {
      const path = fields[cursor]!;
      const attribute = fields[cursor + 1]!;
      const value = fields[cursor + 2]!;
      if (optional && ["ident", "text", "eol", "crlf"].includes(attribute)) {
        const witness = optional.get(path);
        if (witness) {
          witness.key += "\0" + value;
          if (attribute === "ident" && value === "set") witness.ident = true;
        }
        continue;
      }
      if (localLfsPaths && attribute === "ident") {
        if (value === "set") identPaths?.add(path);
        continue;
      }
      if (optional && attribute === "filter" && value === "lfs") {
        optional.delete(path);
        continue;
      }
      if (localLfsPaths && attribute === "filter" && value === "lfs") {
        localLfsPaths.push(path);
        continue;
      }
      if (value !== "unspecified" && value !== "unset") {
        if (attribute === "filter" && (byteChecks || optional) && value && !/\p{Cc}/u.test(value)) {
          index.inactiveDriver ??= optionalFilterDriver(targetDir, env);
          if (index.inactiveDriver(value)) {
            if (byteChecks?.physical.has(path)) byteChecks.paths?.add(path);
            byteChecks?.inactiveFilters?.add(value);
            const witness = optional?.get(path);
            if (witness) witness.inactiveDriver = value;
            continue;
          }
        }
        if (attribute === "working-tree-encoding" && byteChecks?.physical.has(path)) {
          byteChecks.paths?.add(path);
          continue;
        }
        if (optional) {
          optional.delete(path);
          continue;
        }
        if (hints?.paths.has(path)) {
          if (required) throw new ProjectLocalCheckout();
          hints.blobOnly.add(path);
          continue;
        }
        if (localLfsPaths && required && !required.has(path)) throw new ProjectLocalCheckout();
        throw reviewTreeBudgetError(
          headSha,
          `${JSON.stringify(path)} enables unbounded ${attribute}=${JSON.stringify(value)} checkout transformation`,
        );
      }
    }
  }
}

// Git passes an optional undefined driver through. Read effective config without running
// its commands, retaining only whether a scalar is active. Later values override earlier ones.
function optionalFilterDriver(cwd: string, env: NodeJS.ProcessEnv): (name: string) => boolean {
  const deadline = Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS;
  const query = (args: string[]) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new AgentInputScanError("deadline");
    return spawnSync("git", ["config", ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: remaining,
      maxBuffer: MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES,
    });
  };
  const result = query([
    "--null",
    "--get-regexp",
    "^filter\\..*\\.(clean|smudge|process|required)$",
  ]);
  const output =
    !result.error && result.status === 1 && !result.stderr
      ? ""
      : checkedReviewGit(result, "review_git_inspection_failed");
  const keys = new Map<string, boolean>();
  for (const field of output.split("\0")) {
    if (!field) continue;
    const separator = field.indexOf("\n");
    // A value-less command is invalid in Git. Only an explicitly empty string disables it.
    keys.set(separator < 0 ? field : field.slice(0, separator), separator !== field.length - 1);
  }
  const required = new Map<string, boolean>();
  return (name) => {
    const prefix = "filter." + name + ".";
    if (["clean", "smudge", "process"].some((key) => keys.get(prefix + key))) return false;
    if (!keys.has(prefix + "required")) return true;
    if (!required.has(name)) {
      const bool = query(["--type=bool", "--get", prefix + "required"]);
      required.set(
        name,
        Boolean(bool.error || bool.status !== 0 || bool.stdout.trimEnd() !== "false"),
      );
    }
    return !required.get(name);
  };
}

function checkoutBytes(
  index: ReviewAttributeIndex,
  gitDir: string,
  path: string,
  limit: number,
  deadlineAt: number,
  inactiveDriver?: string,
): Buffer | null {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new AgentInputScanError("deadline");
  // Resolving stage zero loads the pinned index, including its attributes, on Git 2.39.
  // A bare OID can instead ignore tracked attributes in this empty worktree.
  const result = spawnSync(
    "git",
    [
      "--git-dir=" + gitDir,
      "--work-tree=" + index.indexDir,
      "-c",
      "protocol.allow=never",
      ...index.gitConfig,
      // Witness inspection runs against the source before private config exists.
      ...(inactiveDriver
        ? ["clean=", "smudge=", "process=", "required=false"].flatMap((key) => [
            "-c",
            "filter." + inactiveDriver + "." + key,
          ])
        : []),
      "cat-file",
      "--filters",
      "--path=" + path,
      ":0:" + path,
    ],
    { cwd: index.indexDir, env: index.env, timeout: remaining, maxBuffer: Math.max(1, limit) },
  );
  // Git can diagnose an invalid encoding on stderr and still return the original bytes.
  return !result.error &&
    result.status === 0 &&
    !result.stderr.length &&
    result.stdout.length <= limit
    ? result.stdout
    : null;
}

function reviewTreeTotals(
  root: string,
  maxFiles: number,
  maxBytes: number,
): {
  files: number;
  bytes: number;
} {
  let files = 0;
  let bytes = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory)) {
      if (directory === root && name === ".git") continue;
      const path = join(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isDirectory()) {
        pending.push(path);
      } else if (metadata.isFile() || metadata.isSymbolicLink()) {
        files += 1;
        bytes += metadata.size;
      } else {
        return { files: maxFiles + 1, bytes: maxBytes + 1 };
      }
      if (files > maxFiles || bytes > maxBytes) return { files, bytes };
    }
  }
  return { files, bytes };
}

export function materializePullRequestReviewTree(
  options: ReviewTreeMaterializationOptions,
): boolean {
  if (!ensurePullRequestReviewHead(options)) return false;
  options.beforeMaterialize?.();
  if (!options.localOnly) return materializeReviewTree(options);
  const baseSha = options.baseSha
    ? reviewMergeBase(options.targetDir, options.baseSha, options.headSha).sha
    : undefined;
  if (options.baseSha && !baseSha) throw new AgentInputScanError("incomplete_source");
  return materializeReviewTree(options, baseSha ?? undefined, true);
}

export function materializeLocalReviewTree(
  targetDir: string,
  headSha: string,
  workspace: TransientReviewOutput,
  local: {
    reviewModels?: readonly string[];
    baseSha?: string;
    policyFallbacks?: readonly string[];
    onPolicySelection?: (paths: ReadonlySet<string>) => void;
    evidencePaths?: readonly string[];
    setupPaths?: readonly string[];
    resolveBlobSizes?: NonNullable<ReviewTreeMaterializationOptions["resolveBlobSizes"]>;
  } = {},
): string {
  const root = join(realpathSync(workspace.path), "review-trees");
  if (!GIT_OBJECT_ID.test(headSha) || !gitCommitExists(targetDir, headSha)) {
    throw new Error("Local review requires the selected commit to exist locally.");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const worktreeDir = join(root, "0");
  if (existsSync(worktreeDir)) throw new Error("Local review checkout path already exists.");
  if (
    !materializeReviewTree(
      {
        targetDir,
        worktreeDir,
        headSha,
        ...(local.reviewModels ? { reviewModels: local.reviewModels } : {}),
        ...(local.policyFallbacks ? { policyFallbacks: local.policyFallbacks } : {}),
        ...(local.onPolicySelection ? { onPolicySelection: local.onPolicySelection } : {}),
        ...(local.setupPaths ? { setupPaths: local.setupPaths } : {}),
        ...(local.resolveBlobSizes ? { resolveBlobSizes: local.resolveBlobSizes } : {}),
      },
      local.baseSha,
      true,
      local.evidencePaths,
    )
  ) {
    throw new Error("Unable to verify the selected local review checkout.");
  }
  return worktreeDir;
}

function initializePrivateCheckout(
  source: string,
  checkout: string,
  head: string,
  metadataRoom: bigint,
  attributes: Buffer,
  inactiveFilters: ReadonlySet<string> | undefined,
  reviewModels: readonly string[] | undefined,
  portable = false,
) {
  const admit = (bytes: number) => {
    metadataRoom -= BigInt(bytes);
    if (metadataRoom < 0n)
      throw reviewTreeBudgetError(head, "insufficient scratch space for private Git metadata");
  };
  const deadlineAt = Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS;
  const git = (cwd: string, args: string[], input?: string) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new AgentInputScanError("deadline");
    return checkedReviewGit(
      spawnSync("git", args, {
        cwd,
        input,
        env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
        encoding: "utf8",
        maxBuffer: MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES,
        timeout: remaining,
      }),
      "review_checkout_failed",
    );
  };
  const admin = join(checkout, ".git");
  git(checkout, [
    "init",
    "--quiet",
    "--template=",
    "--object-format=" + (head.length === 64 ? "sha256" : "sha1"),
  ]);
  // A conditional include may activate a driver only under the scratch Git directory.
  // Pin admitted no-op drivers here for checkout, status, and the reviewer’s later Git reads.
  if (inactiveFilters?.size) {
    const config = [...inactiveFilters]
      .map(
        (name) =>
          "\n[filter " +
          JSON.stringify(name) +
          "]\nclean =\nsmudge =\nprocess =\nrequired = false\n",
      )
      .join("");
    admit(Buffer.byteLength(config));
    writeFileSync(join(admin, "config"), config, { flag: "a" });
  }
  writeFileSync(
    join(admin, "objects", "info", "alternates"),
    reviewGitPath(source, head, "objects") + "\n",
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  // Files repositories can install one bounded packed snapshot, including promised tips.
  // Other backends own their ref representation and import the snapshot in one transaction.
  const format = git(checkout, ["rev-parse", "--show-ref-format"]).trim();
  const files = format === "files" || format === "--show-ref-format";
  const refs = git(source, [
    "for-each-ref",
    "--sort=refname",
    files ? "--format=%(objectname) %(refname)" : "--format=create %(refname)%00%(objectname)%00",
    "refs/heads/",
    "refs/tags/",
    "refs/remotes/",
  ]);
  admit(Buffer.byteLength(refs));
  if (refs) {
    if (files) writeFileSync(join(admin, "packed-refs"), refs, { flag: "wx", mode: 0o600 });
    else
      git(
        checkout,
        [
          "-c",
          "core.hooksPath=" + GIT_NULL_DEVICE,
          "-c",
          "core.logAllRefUpdates=false",
          "update-ref",
          "--stdin",
          "-z",
        ],
        refs.replaceAll("\0\n", "\0"),
      );
  }
  // Preserve Git's shallow boundary and checkout attributes without importing repository
  // configuration, hooks, remotes, or the caller's index into the review.
  for (const name of ["shallow", "info/attributes"]) {
    const path = reviewGitPath(source, head, name);
    if (!existsSync(path)) continue;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_REVIEW_ATTRIBUTE_OUTPUT_BYTES)
      throw new AgentInputScanError("incomplete_source");
    mkdirSync(dirname(join(admin, name)), { recursive: true, mode: 0o700 });
    admit(stat.size);
    copyFileSync(path, join(admin, name));
  }
  for (const key of ["core.autocrlf", "core.eol", "core.symlinks", "core.filemode"]) {
    const result = spawnSync("git", ["config", "--get", key], {
      cwd: source,
      encoding: "utf8",
      env: localReviewGitEnv(),
    });
    if (!result.error && result.status === 1) continue;
    const value = checkedReviewGit(result, "review_git_inspection_failed").trim();
    git(checkout, ["config", "--local", key, value]);
  }
  admit(attributes.length);
  git(checkout, [
    "config",
    "--local",
    "core.attributesFile",
    privateAttributesPath(admin, attributes),
  ]);
  git(checkout, [
    "-c",
    "core.hooksPath=" + GIT_NULL_DEVICE,
    "update-ref",
    "--no-deref",
    "HEAD",
    head,
  ]);
  if (
    portable ||
    (agentRunner() === "openclaw" &&
      (reviewModels ?? [process.env.CLAWSWEEPER_OPENCLAW_MODEL ?? ""]).some((model) =>
        model.trim().startsWith("github-copilot/"),
      ))
  ) {
    const sizes = git(checkout, ["cat-file", "--batch-all-objects", "--batch-check=%(objectsize)"]);
    let packBudget = 4096n;
    for (const size of sizes.trim().split("\n")) {
      if (!/^\d+$/.test(size)) throw new AgentInputScanError("incomplete_source");
      packBudget += 2n * BigInt(size) + 128n;
      if (packBudget > metadataRoom)
        throw reviewTreeBudgetError(head, "insufficient scratch space for portable Git history");
    }
    const tips = head + "\n" + git(checkout, ["for-each-ref", "--format=%(objectname)"]);
    const residentTips = git(checkout, ["cat-file", "--batch-check"], tips + "\n")
      .trim()
      .split("\n")
      .filter((row) => !row.endsWith(" missing"))
      .map((row) => row.split(" ")[0]!)
      .join("\n");
    git(
      checkout,
      [
        "-c",
        "pack.threads=1",
        "pack-objects",
        "--revs",
        "--missing=allow-any",
        "--window=0",
        join(admin, "objects", "pack", "pack"),
      ],
      residentTips + "\n",
    );
    for (const name of readdirSync(join(admin, "objects", "pack")))
      admit(lstatSync(join(admin, "objects", "pack", name)).size);
    rmSync(join(admin, "objects", "info", "alternates"));
  }
  return metadataRoom;
}

function localPolicyExclusions(
  targetDir: string,
  headSha: string,
  policyLinks: string[],
  scope: ReturnType<typeof reviewCheckoutScope>,
  projected: boolean,
) {
  // The scanner verifies changed link bytes even when an override shadows the policy.
  const retainedPolicyLink = (path: string) => scope.changed.has(path) || scope.policies.has(path);
  // Resolve against the selected Git tree, including on Windows where a link
  // can be checked out as a regular file containing its target name.
  const applicableLinks = policyLinks.filter((path) => scope.policies.has(path));
  const retainedLinks = policyLinks.filter(retainedPolicyLink);
  if (retainedLinks.length) {
    const records = checkedReviewGit(
      spawnSync(
        "git",
        [
          "cat-file",
          "-z",
          "--batch-check=%(objectname) %(objecttype) %(objectsize)",
          "--follow-symlinks",
        ],
        {
          cwd: targetDir,
          env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
          input: retainedLinks.map((path) => headSha + ":" + path + "\0").join(""),
          encoding: "utf8",
          maxBuffer: MAX_REVIEW_TREE_LIST_BYTES,
        },
      ),
      "review_git_inspection_failed",
    )
      .replace(/\n$/, "")
      .split("\n");
    let row = 0;
    const invalid = retainedLinks.find((path) => {
      const record = records[row++] ?? "";
      if (/^[0-9a-f]{40}(?:[0-9a-f]{24})? blob \d+$/.test(record)) return false;
      if (scope.policies.has(path)) return true;
      // A shadowed change is scanned as link bytes. Git reports an in-tree dangling
      // or non-file target separately from an escape or an unresolved chain.
      if (/^[0-9a-f]{40}(?:[0-9a-f]{24})? tree \d+$/.test(record)) return false;
      return !/^(dangling|notdir) \d+$/.test(record) || records[row++] !== headSha + ":" + path;
    });
    if (invalid || row !== records.length) {
      const error = new ReviewSourcePreparationError(
        "source_incompatible",
        "Linked policy " +
          JSON.stringify(invalid ?? retainedLinks[0]) +
          (invalid && !scope.policies.has(invalid)
            ? " must stay within the selected revision."
            : " must point to a tracked file in the selected revision."),
      );
      error.reviewedHeadSha = headSha;
      throw error;
    }
  }
  const linkedTargets = new Set<string>();
  if (!projected && policyLinks.length > applicableLinks.length)
    includePolicyTargets(
      targetDir,
      headSha,
      linkedTargets,
      applicableLinks,
      Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS,
    );
  return policyLinks.filter((path) => !retainedPolicyLink(path) && !linkedTargets.has(path));
}

function materializeReviewTree(
  {
    targetDir,
    worktreeDir,
    headSha,
    reviewModels,
    resolveBlobSizes,
    setupPaths = [],
    policyFallbacks = [],
    onPolicySelection,
  }: Omit<ReviewTreeMaterializationOptions, "itemNumber">,
  baseSha?: string,
  local = false,
  evidencePaths?: readonly string[],
): boolean {
  if (existsSync(worktreeDir)) return false;
  const hostedSandbox =
    !local &&
    agentRunner() === "openclaw" &&
    (reviewModels?.length === 2 ||
      (reviewModels?.[0] ?? process.env.CLAWSWEEPER_OPENCLAW_MODEL ?? "")
        .trim()
        .startsWith("github-copilot/"));
  const privateCheckout = local || hostedSandbox;
  const lfsPaths: string[] = [];
  const policyNames = [...standardPolicyNames, ...policyFallbacks];
  const scope = local
    ? reviewCheckoutScope(targetDir, headSha, baseSha, evidencePaths, policyNames)
    : undefined;
  const reviewWorkspace: ReviewWorkspace = {
    // Exclude shadow links even on case-insensitive filesystems. Effective policy
    // selection still uses the exact path spelling recorded in the pinned tree.
    dir: dirname(worktreeDir),
    ...(scope
      ? {
          policyBasenames: new Set(policyNames.map((name) => name.toLowerCase())),
          attributes: localReviewAttributes(targetDir),
          changed: scope.changed,
        }
      : {}),
  };

  if (scope) {
    onPolicySelection?.(scope.policies);
    for (const path of setupPaths) {
      scope.paths.add(path);
      scope.hintOnly.delete(path);
    }
  }
  let projected = false;
  let policyDirectories = new Set<string>();
  let metadata: ReviewTreeMetadata;
  try {
    metadata = reviewTreeMetadata(
      targetDir,
      headSha,
      reviewWorkspace,
      resolveBlobSizes,
      local ? lfsPaths : undefined,
      undefined,
      scope?.paths,
      // An issue supplies its evidence scope even when its prose names no tracked path.
      // Missing unrelated blobs must not turn that review into a full-tree acquisition.
      Boolean(scope && (baseSha || evidencePaths !== undefined)),
      scope?.hintOnly,
    );
  } catch (error) {
    if (!(error instanceof ProjectLocalCheckout) || !scope) throw error;
    projected = true;
    lfsPaths.length = 0;
    const listing = scopedTreeListing(targetDir, headSha, scope.paths);
    const links = listing
      .split("\0")
      .filter((row) => row.startsWith("120000 blob "))
      .map((row) => row.slice(row.indexOf("\t") + 1))
      .filter((path) => scope.policies.has(path));
    const deadline = Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS;
    const targets = new Set<string>();
    policyDirectories = includePolicyTargets(
      targetDir,
      headSha,
      targets,
      links,
      deadline,
      (oid, path) => {
        if (readReviewGit(targetDir, ["cat-file", "-e", oid], { deadlineAt: deadline })) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AgentInputScanError("deadline");
        const bytes = resolveBlobSizes?.([oid], remaining).get(oid);
        if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 4096) {
          throw reviewTreeBudgetError(
            headSha,
            "linked policy target metadata is unavailable or exceeds 4096 bytes",
          );
        }
        const store = reviewObjectStoreCapacity(targetDir, headSha);
        assertReviewTreeDiskAdmission(
          headSha,
          0n,
          BigInt(bytes),
          BigInt(REVIEW_TREE_DISK_RESERVE_BYTES),
          {
            workspaceAvailableBytes: store.availableBytes,
            objectStoreAvailableBytes: store.availableBytes,
            sameFileSystem: true,
          },
        );
        fetchMissingReviewTreeBlobs(targetDir, headSha, [{ objectId: oid, bytes }], deadline, [
          path,
        ]);
      },
    );
    for (const path of targets) {
      scope.paths.add(path);
      scope.hintOnly.delete(path);
    }
    // A required remote attribute governs resident witnesses too. Admit the pinned
    // rules before inspecting candidates, leaving candidate-only subtrees offline.
    const rules = scopedTreeListing(targetDir, headSha, checkoutAttributePaths(scope.paths))
      .split("\0")
      .flatMap((row) => {
        const blob = /^[0-7]{6} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
        return blob ? [{ oid: blob[1]!, path: blob[2]! }] : [];
      });
    if (rules.length) {
      const rulePaths = rules.map((rule) => rule.path);
      const missing = new Set(
        scopedBlobAvailability(targetDir, headSha, rulePaths, deadline).split("\n"),
      );
      const oids = [...new Set(rules.map((rule) => rule.oid))].filter((oid) =>
        missing.has("?" + oid),
      );
      hydrateReviewAttributes(targetDir, headSha, oids, resolveBlobSizes, deadline, rulePaths);
    }
    withReviewAttributeIndex(targetDir, headSha, reviewWorkspace, (index) => {
      const gitDir = reviewGitPath(targetDir, headSha, ".");
      includeCheckoutWitness(
        targetDir,
        headSha,
        scope.paths,
        listing,
        policyNames,
        agentRunner() === "codex"
          ? (size, oid, conversion) => {
              const cost = projectedBlobBytes(size, oid, conversion.ident === true);
              return cost <= BigInt(REVIEW_TREE_MAX_BYTES) &&
                (!conversion.inactiveDriver || size <= MAX_SCAN_BYTES)
                ? cost
                : undefined;
            }
          : undefined,
        (candidates) => {
          // Optional context must never force an attribute fetch. Skip subtrees with missing
          // pinned attributes before using the same transform rules as checkout admission.
          const attributes = checkoutAttributePaths(candidates);
          const unavailable: string[] = [];
          for (const row of scopedTreeListing(targetDir, headSha, attributes).split("\0")) {
            if (!row) continue;
            const [entry, path] = row.split("\t");
            if (
              entry?.startsWith("100") &&
              !readReviewGit(targetDir, ["cat-file", "-e", entry.split(" ")[2]!])
            )
              unavailable.push(path!.slice(0, -".gitattributes".length));
          }
          const allowed = new Map<string, CheckoutWitnessConversion>(
            candidates
              .filter((path) => !unavailable.some((prefix) => path.startsWith(prefix)))
              .map((path) => [path, { key: "" }]),
          );
          if (allowed.size)
            assertReviewTreeHasBoundedTransforms(index, headSha, [...allowed.keys()], {
              localLfsPaths: [],
              optional: allowed,
            });
          return allowed;
        },
        (path, deadlineAt, inactiveDriver) =>
          checkoutBytes(index, gitDir, path, checkoutChallengeMaxBytes, deadlineAt, inactiveDriver),
      );
    });
    for (const path of checkoutAttributePaths(scope.paths)) scope.paths.add(path);
    metadata = reviewTreeMetadata(
      targetDir,
      headSha,
      reviewWorkspace,
      resolveBlobSizes,
      lfsPaths,
      scope.paths,
      undefined,
      false,
      scope.hintOnly,
    );
  }
  if (metadata.paths.length > REVIEW_TREE_MAX_FILES) {
    throw reviewTreeBudgetError(
      headSha,
      `${metadata.paths.length} tracked paths exceed the ${REVIEW_TREE_MAX_FILES}-file limit`,
      "source_incompatible",
    );
  }
  let { projectedBytes } = metadata;
  if (projectedBytes > BigInt(REVIEW_TREE_MAX_BYTES)) {
    throw reviewTreeBudgetError(
      headSha,
      `${projectedBytes} conservatively projected bytes exceed the ${REVIEW_TREE_MAX_BYTES}-byte limit`,
      "source_incompatible",
    );
  }
  const acquisitionBytes = (metadata.missingBlobs ?? []).reduce(
    (total, blob) => total + BigInt(blob.bytes),
    0n,
  );
  // Encoded issue references consume object storage even when the worktree omits them.
  if (acquisitionBytes > BigInt(REVIEW_TREE_MAX_BYTES)) {
    throw reviewTreeBudgetError(
      headSha,
      `${acquisitionBytes} missing blob bytes exceed the ${REVIEW_TREE_MAX_BYTES}-byte limit`,
      "source_incompatible",
    );
  }
  const workspace = reviewTreeDiskCapacity(dirname(worktreeDir), headSha);
  const objectStore =
    !local || metadata.missingBlobs?.length
      ? reviewObjectStoreCapacity(targetDir, headSha)
      : undefined;
  // Local Git writes its index, locks and sparse patterns on the review volume.
  const patternBytes =
    projected || metadata.policyLinks.length
      ? metadata.paths.reduce((bytes, path) => bytes + 2 * Buffer.byteLength(path) + 4, 0)
      : 0;
  const adminBytes = privateCheckout
    ? BigInt(
        2 * (metadata.indexBytes ?? 0) +
          patternBytes +
          (16 + policyDirectories.size) * workspace.blockSize,
      )
    : 0n;
  if (
    privateCheckout &&
    workspace.availableFiles !== null &&
    workspace.availableFiles < BigInt(16 + policyDirectories.size)
  )
    throw reviewTreeBudgetError(headSha, "insufficient private Git administration capacity");
  const workspaceBytes = workspace.availableBytes - adminBytes;
  const capacities = {
    workspaceAvailableBytes: workspaceBytes,
    objectStoreAvailableBytes: objectStore?.availableBytes ?? workspaceBytes,
    sameFileSystem: !objectStore || workspace.device === objectStore.device,
  };
  assertReviewTreeDiskAdmission(
    headSha,
    projectedBytes,
    acquisitionBytes,
    BigInt(REVIEW_TREE_DISK_RESERVE_BYTES),
    capacities,
  );
  fetchMissingReviewTreeBlobs(
    targetDir,
    headSha,
    metadata.missingBlobs ?? [],
    undefined,
    projected ? metadata.paths : undefined,
  );
  const excludedPolicies = scope
    ? localPolicyExclusions(targetDir, headSha, metadata.policyLinks, scope, projected)
    : [];
  const lfsConfig = lfsPaths.length ? offlineLfsConfig : [];
  if (privateCheckout) {
    mkdirSync(worktreeDir, { mode: 0o700 });
  }
  try {
    if (privateCheckout) {
      const checkoutRoom = initializePrivateCheckout(
        targetDir,
        worktreeDir,
        headSha,
        workspaceBytes -
          projectedBytes -
          BigInt(REVIEW_TREE_DISK_RESERVE_BYTES) -
          (capacities.sameFileSystem ? acquisitionBytes : 0n),
        reviewWorkspace.attributes ?? localReviewAttributes(targetDir),
        metadata.inactiveFilters,
        reviewModels,
        hostedSandbox,
      );
      if (metadata.inactiveFilters?.size) {
        const inactive = optionalFilterDriver(worktreeDir, localReviewGitEnv());
        for (const name of metadata.inactiveFilters) {
          if (!inactive(name))
            throw reviewTreeBudgetError(headSha, "private checkout did not disable a named filter");
        }
      }
      const checkedBlobs = metadata.byteCheckedBlobs ?? [];
      if (checkedBlobs.length)
        withReviewAttributeIndex(worktreeDir, headSha, reviewWorkspace, (index) => {
          const deadline = Date.now() + REVIEW_TREE_METADATA_DEADLINE_MS;
          const paths = checkedBlobs.map((entry) => entry.path);
          const lfs: string[] = [];
          const physical = new Set(paths);
          assertReviewTreeHasBoundedTransforms(index, headSha, paths, {
            localLfsPaths: lfs,
            byteChecks: { physical },
          });
          if (lfs.length)
            throw reviewTreeBudgetError(headSha, "byte-checked paths cannot enable an LFS filter");
          let remaining = MAX_SCAN_BYTES;
          let excess = 0n;
          for (const entry of checkedBlobs) {
            const changed = scope?.changed.has(entry.path) ?? true;
            if (changed && entry.bytes > remaining)
              throw reviewTreeBudgetError(
                headSha,
                "required checkout conversions exceed the bounded output limit",
              );
            const bytes = checkoutBytes(
              index,
              join(worktreeDir, ".git"),
              entry.path,
              changed ? entry.bytes : remaining,
              deadline,
            );
            if (
              changed &&
              (!bytes ||
                bytes.length !== entry.bytes ||
                gitBlobOid(bytes, entry.oid.length) !== entry.oid)
            )
              throw reviewTreeBudgetError(
                headSha,
                JSON.stringify(entry.path) +
                  " working-tree-encoding or inactive filter must preserve the pinned blob bytes for local review",
              );
            if (!bytes)
              throw reviewTreeBudgetError(
                headSha,
                JSON.stringify(entry.path) +
                  " working-tree-encoding or inactive filter exceeds its bounded checkout conversion or reported a Git error",
              );
            remaining -= bytes.length;
            // Encoding follows ident and EOL conversion. Reserve any measured excess
            // before read-tree writes files, and carry it into the LFS allowance.
            const size = BigInt(bytes.length);
            if (size > entry.projected) excess += size - entry.projected;
          }
          projectedBytes += excess;
          if (projectedBytes > BigInt(REVIEW_TREE_MAX_BYTES))
            throw reviewTreeBudgetError(
              headSha,
              "converted context exceeds the checkout size limit",
              "source_incompatible",
            );
          if (excess > checkoutRoom)
            throw reviewTreeBudgetError(
              headSha,
              "insufficient scratch space for converted context",
            );
        });
    } else {
      const worktree = spawnSync(
        "git",
        [
          "-c",
          `core.hooksPath=${GIT_NULL_DEVICE}`,
          "-c",
          "core.sparseCheckout=false",
          "-c",
          "core.splitIndex=false",
          ...lfsConfig,
          "worktree",
          "add",
          "--detach",
          "--force",
          worktreeDir,
          headSha,
        ],
        {
          cwd: targetDir,
          env: localReviewGitEnv(),
          encoding: "utf8",
          maxBuffer: MAX_GIT_OUTPUT_BYTES,
        },
      );
      checkedReviewGit(worktree, "review_checkout_failed");
    }
    const sparse = projected || excludedPolicies.length > 0;
    if (sparse) {
      writeReviewSparsePatterns(
        worktreeDir,
        metadata.paths.filter((path) => !metadata.blobOnly?.has(path)),
        projected ? [] : excludedPolicies,
      );
    }
    if (privateCheckout) {
      checkedReviewGit(
        spawnSync(
          "git",
          [
            "-c",
            `core.hooksPath=${GIT_NULL_DEVICE}`,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.sparseCheckout=" + String(sparse),
            "-c",
            "core.sparseCheckoutCone=false",
            "-c",
            "core.splitIndex=false",
            ...lfsConfig,
            "read-tree",
            "-mu",
            headSha,
          ],
          {
            cwd: worktreeDir,
            env: localReviewGitEnv(),
            encoding: "utf8",
            maxBuffer: MAX_GIT_OUTPUT_BYTES,
          },
        ),
        "review_checkout_failed",
      );
      materializePolicyDirectories(worktreeDir, policyDirectories);
    }
    if (lfsPaths.length) {
      const disk = reviewTreeDiskCapacity(worktreeDir, headSha);
      const available = disk.availableBytes - BigInt(REVIEW_TREE_DISK_RESERVE_BYTES);
      const remaining = BigInt(REVIEW_TREE_MAX_BYTES) - projectedBytes;
      copyVerifiedLocalLfsAssets(
        targetDir,
        worktreeDir,
        lfsPaths.filter(
          (path) =>
            !scope?.changed.has(path) &&
            !metadata.blobOnly?.has(path) &&
            !excludedPolicies.includes(path),
        ),
        {
          bytes: Number(available < remaining ? available : remaining),
          files: Math.min(
            REVIEW_TREE_MAX_FILES - metadata.paths.length,
            Number(disk.availableFiles ?? BigInt(REVIEW_TREE_MAX_FILES)) - 1,
          ),
          blockSize: disk.blockSize,
        },
      );
    }
    const totals = reviewTreeTotals(worktreeDir, REVIEW_TREE_MAX_FILES, REVIEW_TREE_MAX_BYTES);
    if (totals.files > REVIEW_TREE_MAX_FILES || totals.bytes > REVIEW_TREE_MAX_BYTES) {
      if (!privateCheckout) removePullRequestReviewTree({ targetDir, worktreeDir });
      throw reviewTreeBudgetError(
        headSha,
        `${totals.files} files and ${totals.bytes} bytes exceed the ${REVIEW_TREE_MAX_FILES}-file or ${REVIEW_TREE_MAX_BYTES}-byte limit`,
      );
    }
    const matched = reviewTreeMatchesCommit({ targetDir: worktreeDir, sha: headSha }, lfsConfig);
    if (!matched && privateCheckout) rmSync(worktreeDir, { recursive: true, force: true });
    return matched;
  } catch (error) {
    if (privateCheckout) rmSync(worktreeDir, { recursive: true, force: true });
    throw error;
  }
}

export function removePullRequestReviewTree({
  targetDir,
  worktreeDir,
  localOnly,
}: {
  targetDir: string;
  worktreeDir: string;
  localOnly?: boolean;
}): boolean {
  if (!existsSync(worktreeDir)) return true;
  if (localOnly || lstatSync(join(worktreeDir, ".git")).isDirectory()) {
    rmSync(worktreeDir, { recursive: true, force: true });
    return !existsSync(worktreeDir);
  }
  const removed = spawnSync("git", ["worktree", "remove", "--force", worktreeDir], {
    cwd: targetDir,
    env: { ...reviewCheckoutEnvironment(process.env), GIT_OPTIONAL_LOCKS: "0" },
    stdio: "ignore",
  });
  return !removed.error && removed.status === 0 && !existsSync(worktreeDir);
}

export function hydratePullRequestReviewBlobs({
  targetDir,
  baseSha,
  headSha,
  resolveBlobSizes,
}: {
  targetDir: string;
  baseSha: string;
  headSha: string;
  resolveBlobSizes?: (
    objectIds: readonly string[],
    deadlineAt: number,
  ) => ReadonlyMap<string, number>;
}): number {
  if (!GIT_OBJECT_ID.test(baseSha) || !GIT_OBJECT_ID.test(headSha)) {
    throw new AgentInputScanError("incomplete_source");
  }
  const deadlineAt = Date.now() + 30_000;
  const remainingMs = () => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new AgentInputScanError("deadline");
    return remaining;
  };
  const readOptions = { deadlineAt, maxBytes: MAX_GIT_OUTPUT_BYTES };
  const raw = readReviewGit(
    targetDir,
    [
      "diff",
      "--raw",
      "--no-abbrev",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      baseSha,
      headSha,
      "--",
    ],
    readOptions,
  );
  if (!raw) {
    throw new AgentInputScanError(Date.now() >= deadlineAt ? "deadline" : "incomplete_source");
  }
  let fields: string[];
  try {
    fields = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0");
  } catch {
    throw new AgentInputScanError("incomplete_source");
  }
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    throw new AgentInputScanError("incomplete_source");
  }
  const paths = new Set<string>();
  const objectIds = new Set<string>();
  for (let index = 0; index < fields.length; index += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [AMDT]$/.exec(
      fields[index]!,
    );
    const path = safeReviewPath(fields[index + 1]);
    if (!match) throw new AgentInputScanError("incomplete_source");
    if (!path) throw new AgentInputScanError("unsafe_path");
    paths.add(path);
    for (const [mode, oid] of [
      [match[1]!, match[3]!],
      [match[2]!, match[4]!],
    ]) {
      // Gitlinks are not blobs; the scanner checks pointer updates separately.
      if (mode === "000000" || mode === "160000") continue;
      if (!["100644", "100755", "120000"].includes(mode!)) {
        throw new AgentInputScanError("unsupported_content");
      }
      objectIds.add(oid!);
    }
  }

  if (objectIds.size === 0) return 0;
  // Git before 2.45 exits without batch output when GIT_NO_LAZY_FETCH blocks a promisor fetch.
  // Traverse only the two commit trees: this emits their blobs without walking either history.
  // rev-list's missing-object mode suppresses lazy fetches and reports them on older clients too.
  const readMissingObjects = (timeoutMs: number) => {
    const objectAvailability = spawnSync(
      "git",
      [
        "--literal-pathspecs",
        "rev-list",
        "--objects",
        "--missing=print",
        `${baseSha}^{tree}`,
        `${headSha}^{tree}`,
        "--",
        ...paths,
      ],
      {
        cwd: targetDir,
        encoding: "utf8",
        env: localReviewGitEnv({ GIT_NO_REPLACE_OBJECTS: "1" }),
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
    );
    if (objectAvailability.error || objectAvailability.status !== 0) {
      throw new AgentInputScanError("incomplete_source");
    }
    const observed = new Set<string>();
    const missing = new Set<string>();
    for (const entry of objectAvailability.stdout.split("\n")) {
      const match = entry.match(/^(\??)([0-9a-f]{40,64})(?: |$)/i);
      if (!match || !objectIds.has(match[2]!)) continue;
      observed.add(match[2]!);
      if (match[1] === "?") missing.add(match[2]!);
    }
    if (observed.size !== objectIds.size) throw new AgentInputScanError("incomplete_source");

    return missing;
  };
  const missing = readMissingObjects(remainingMs());

  const sizes = new Map<string, number>();
  const localObjectIds = [...objectIds].filter((objectId) => !missing.has(objectId));
  if (localObjectIds.length > 0) {
    const localObjects = readReviewGit(
      targetDir,
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      { ...readOptions, input: Buffer.from(`${localObjectIds.join("\n")}\n`) },
    );
    if (!localObjects) {
      throw new AgentInputScanError(Date.now() >= deadlineAt ? "deadline" : "incomplete_source");
    }
    const found = localObjects.toString().trim().split("\n");
    if (found.length !== localObjectIds.length) throw new AgentInputScanError("incomplete_source");
    for (const entry of found) {
      const [objectId, type, size] = entry.split(" ");
      if (!objectId || !objectIds.has(objectId) || type !== "blob") {
        throw new AgentInputScanError("incomplete_source");
      }
      sizes.set(objectId, Number(size));
    }
  }
  if (missing.size > 0) {
    if (!resolveBlobSizes) throwBlobMetadataUnavailable();
    let remoteSizes: ReadonlyMap<string, number>;
    try {
      remainingMs();
      remoteSizes = resolveBlobSizes([...missing], deadlineAt);
    } catch (error) {
      if (error instanceof AgentInputScanError) throw error;
      throwBlobMetadataUnavailable();
    }
    for (const objectId of missing) {
      const bytes = remoteSizes.get(objectId);
      if (bytes === undefined) throwBlobMetadataUnavailable();
      sizes.set(objectId, bytes);
    }
  }

  let objectBytes = 0;
  for (const objectId of objectIds) {
    const bytes = sizes.get(objectId);
    if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) {
      throwBlobMetadataUnavailable();
    }
    if (bytes > MAX_SCAN_BYTES - objectBytes) throw new AgentInputScanError("staging_limit");
    objectBytes += bytes;
  }

  remainingMs();
  if (missing.size > 0) {
    const pending = new Set(missing);
    const complete = (remainingMs: () => number) => {
      const stillMissing = readMissingObjects(
        Math.min(REVIEW_TREE_METADATA_DEADLINE_MS, remainingMs()),
      );
      for (const oid of pending) {
        if (!stillMissing.has(oid)) pending.delete(oid);
      }
      return pending.size === 0;
    };
    fetchReviewObjects({
      targetDir,
      reason: "review_blobs_unavailable",
      complete,
      remainingInput: () => `${[...pending].join("\n")}\n`,
      args: [
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "origin",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
      ],
    });
    if (pending.size > 0) throw new AgentInputScanError("incomplete_source");
  }
  return objectIds.size;
}

function throwBlobMetadataUnavailable(): never {
  throw new ReviewSourcePreparationError(
    "review_blob_metadata_unavailable",
    "Could not obtain complete review blob size metadata.",
  );
}

// One aliased GraphQL query reads at most this many blob sizes. `gh` takes the
// query as an argument, and Windows caps a whole command line at 32,767 characters.
export const REVIEW_BLOB_SIZE_BATCH = 300;

/**
 * Reads the size of exactly the blobs a review checkout lacks. A recursive tree
 * listing cannot serve this: GitHub truncates it once a repository's tree passes
 * its response limit, and openclaw/openclaw crossed that limit.
 *
 * `request` gets every query at once so it can run them concurrently. A head a
 * week behind its base lacks over 12,000 blobs; reading those in sequence cannot
 * finish inside the metadata deadline, on any retry.
 */
export function githubReviewBlobSizes({
  repository,
  objectIds,
  request,
}: {
  repository: string;
  objectIds: readonly string[];
  request: (queries: readonly string[]) => readonly unknown[];
}): ReadonlyMap<string, number> {
  const match = repository.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (
    !match ||
    match[1] === "." ||
    match[1] === ".." ||
    match[2] === "." ||
    match[2] === ".." ||
    objectIds.length > REVIEW_TREE_MAX_FILES ||
    objectIds.some((objectId) => !GIT_OBJECT_ID.test(objectId))
  ) {
    throw new Error("invalid bounded review blob metadata request");
  }
  const sizes = new Map<string, number>();
  const unique = [...new Set(objectIds)];
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += REVIEW_BLOB_SIZE_BATCH) {
    batches.push(unique.slice(offset, offset + REVIEW_BLOB_SIZE_BATCH));
  }
  if (batches.length === 0) return sizes;
  const queries = batches.map((batch) => {
    // Owner, name and object IDs are validated above; nothing else is interpolated.
    const fields = batch
      .map(
        (objectId, index) =>
          `b${index}: object(oid: "${objectId}") { ... on Blob { oid byteSize } }`,
      )
      .join(" ");
    return `query { repository(owner: "${match[1]}", name: "${match[2]}") { ${fields} } }`;
  });
  const responses = request(queries);
  for (const [position, batch] of batches.entries()) {
    const response = responses[position] as Record<string, unknown> | null | undefined;
    if (!response || typeof response !== "object") {
      throw new Error("incomplete bounded review blob metadata response");
    }
    batch.forEach((objectId, index) => {
      const entry = response[`b${index}`] as { oid?: unknown; byteSize?: unknown } | null;
      if (entry === null || entry === undefined) return;
      if (
        entry.oid !== objectId ||
        typeof entry.byteSize !== "number" ||
        !Number.isSafeInteger(entry.byteSize) ||
        entry.byteSize < 0
      ) {
        throw new Error("invalid bounded review blob metadata");
      }
      sizes.set(objectId, entry.byteSize);
    });
  }
  return sizes;
}
