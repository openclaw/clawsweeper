import { sha256 } from "./content-hash.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { arch, platform } from "node:process";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

export const TRUFFLEHOG_VERSION = "3.99.4";
const BOOTSTRAP_PHASES = [
  "setup",
  "platform",
  "cache",
  "download",
  "archive",
  "install",
  "verify",
] as const;
const BOOTSTRAP_CATEGORIES = ["failed", "http", "checksum", "limit", "invalid"] as const;
export type ReviewToolBootstrapDiagnostic = {
  phase: (typeof BOOTSTRAP_PHASES)[number];
  category: (typeof BOOTSTRAP_CATEGORIES)[number];
  http_status?: number;
};

export class ReviewToolBootstrapError extends Error {
  constructor(readonly diagnostic: ReviewToolBootstrapDiagnostic) {
    super("Trusted scanner bootstrap failed.");
    this.name = "ReviewToolBootstrapError";
  }
}

export function formatReviewToolBootstrapDiagnostic(value: ReviewToolBootstrapDiagnostic): string {
  return JSON.stringify({
    event: "review_tool_bootstrap_failed",
    phase: value.phase,
    category: value.category,
    ...(value.http_status === undefined ? {} : { http_status: value.http_status }),
  });
}

// Only finite bootstrap facts cross the child boundary. Loader errors and raw
// network/filesystem diagnostics can contain private paths or credentials.
export function parseReviewToolBootstrapDiagnostic(
  text: string,
): ReviewToolBootstrapDiagnostic | undefined {
  if (Buffer.byteLength(text) > 256 || !/^[^\r\n]+\n$/.test(text)) return;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const http = value.phase === "download" && value.category === "http";
    if (
      value.event !== "review_tool_bootstrap_failed" ||
      !BOOTSTRAP_PHASES.includes(value.phase) ||
      !BOOTSTRAP_CATEGORIES.includes(value.category) ||
      (value.category === "http" && !http) ||
      Object.keys(value).sort().join(",") !==
        (http ? "category,event,http_status,phase" : "category,event,phase") ||
      (http &&
        (!Number.isInteger(value.http_status) ||
          value.http_status < 100 ||
          value.http_status > 599))
    )
      return;
    return {
      phase: value.phase,
      category: value.category,
      ...(http ? { http_status: value.http_status } : {}),
    };
  } catch {
    return;
  }
}

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_TAR_BYTES = 512 * 1024 * 1024;
const PRIVATE_CACHE_MODE = 0o077;
const DARWIN_SAFE_ACL_PERMISSIONS = new Set([
  "directory_inherit",
  "execute",
  "file_inherit",
  "limit_inherit",
  "list",
  "only_inherit",
  "read",
  "readattr",
  "readextattr",
  "readsecurity",
  "search",
  "synchronize",
]);
const WINDOWS_CACHE_AUTHORITY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:CLAWSWEEPER_CACHE_AUTHORITY_PATH
$check = $env:CLAWSWEEPER_CACHE_AUTHORITY_CHECK
$staging = $check -in @('stage-directory','stage-file','stage-new-file')
$privateEntry = $check -in @('private-directory','private-file')
if ([string]::IsNullOrWhiteSpace($target)) { exit 20 }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$currentSid = $identity.User.Value
$allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
[void]$allowed.Add($currentSid)
[void]$allowed.Add('S-1-5-18')
[void]$allowed.Add('S-1-5-32-544')
[void]$allowed.Add('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$type = if ($check -in @('private-file','stage-file','stage-new-file')) { [IO.File] } else { [IO.Directory] }
$acl = $type::GetAccessControl($target)
$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
if ($staging) {
  $attributes = [IO.File]::GetAttributes($target)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 20 }
  $directory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
  if ($directory -ne ($check -eq 'stage-directory')) { exit 20 }
  if ($owner -ne $currentSid -and ($owner -ne $identity.Owner.Value -or $owner -ne 'S-1-5-32-544')) { exit 21 }
}
if ($privateEntry -and $owner -ne $currentSid) { exit 21 }
if (-not $privateEntry -and -not $allowed.Contains($owner)) { exit 21 }
$dangerous = [int64]([Security.AccessControl.FileSystemRights]::CreateFiles -bor
  [Security.AccessControl.FileSystemRights]::CreateDirectories -bor
  [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor
  [Security.AccessControl.FileSystemRights]::WriteAttributes -bor
  [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
  [Security.AccessControl.FileSystemRights]::Delete -bor
  [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
  [Security.AccessControl.FileSystemRights]::TakeOwnership)
$replaceChild = [int64]([Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
  [Security.AccessControl.FileSystemRights]::Delete -bor
  [Security.AccessControl.FileSystemRights]::ChangePermissions -bor
  [Security.AccessControl.FileSystemRights]::TakeOwnership)
$mask = if ($check -eq 'ancestor') { $replaceChild } else { $dangerous }
$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
foreach ($rule in $rules) {
  if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
  if (($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
  $sid = $rule.IdentityReference.Value
  if ($allowed.Contains($sid)) { continue }
  if (([int64]$rule.FileSystemRights -band $mask) -ne 0) { exit 22 }
}
if ($staging) {
  $sections = [Security.AccessControl.AccessControlSections]
  $before = $acl.GetSecurityDescriptorSddlForm($sections::Access)
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $descriptor.DiscretionaryAcl -or $descriptor.DiscretionaryAcl.Count -eq 0) { exit 22 }
  if ($owner -ne $currentSid) {
    # Change only the owner on a freshly created staging entry; ordinary creation
    # retained the actual inherited DACL, including the OS's CREATOR OWNER rules.
    $ownerOnly = $type::GetAccessControl($target, $sections::Owner)
    $ownerOnly.SetOwner($identity.User)
    $type::SetAccessControl($target, $ownerOnly)
  }
  $sealed = $type::GetAccessControl($target)
  if ($sealed.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $currentSid -or
      $sealed.GetSecurityDescriptorSddlForm($sections::Access) -ne $before) { exit 22 }
  if ($check -ne 'stage-file') {
    $dest = $env:CLAWSWEEPER_CACHE_DESTINATION
    try { $type::Move($target, $dest) }
    catch [IO.IOException] { if (-not (Test-Path -LiteralPath $dest)) { throw } }
  }
}
exit 0
`;

export type ReviewToolArtifact = {
  platform: string;
  executable: string;
  url: string;
  sha256: string;
};

const ARTIFACTS: Readonly<Record<string, ReviewToolArtifact>> = {
  "darwin-arm64": {
    platform: "darwin-arm64",
    executable: "trufflehog",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_darwin_arm64.tar.gz",
    sha256: "dc942daecb4a7795fd0a7421c66281bd4cc2ba29a265f3f6c63ecb684a6db291",
  },
  "darwin-x64": {
    platform: "darwin-x64",
    executable: "trufflehog",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_darwin_amd64.tar.gz",
    sha256: "c10e3ec17550e24081b9e045396cf78e494a86616736f0472024519b7416aa37",
  },
  "linux-arm64": {
    platform: "linux-arm64",
    executable: "trufflehog",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_linux_arm64.tar.gz",
    sha256: "e6285aff62e692131255dca91ad300a62a479330e0b72e4eb1d60ae58908f8d5",
  },
  "linux-x64": {
    platform: "linux-x64",
    executable: "trufflehog",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_linux_amd64.tar.gz",
    sha256: "5ae9b313342d1bfa96404064c0f59e77a2cbd1824d797ca7b11e6655aa8fd9d1",
  },
  "win32-arm64": {
    platform: "win32-arm64",
    executable: "trufflehog.exe",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_windows_arm64.tar.gz",
    sha256: "e56d8a6c60b69aa4d00753c202b3864a2d045bc1ee8538012b99c8f7352fcbc6",
  },
  "win32-x64": {
    platform: "win32-x64",
    executable: "trufflehog.exe",
    url: "https://github.com/trufflesecurity/trufflehog/releases/download/v3.99.4/trufflehog_3.99.4_windows_amd64.tar.gz",
    sha256: "97749c11ec76ef93ca50a3a50bd2a40f25fb92dfee4366d4bff0ba0d951307a8",
  },
};

async function boundedResponseBytes(response: Response): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_ARCHIVE_BYTES)
    throw new ReviewToolBootstrapError({ phase: "download", category: "limit" });
  if (!response.body) throw new Error("Trusted scanner download has no body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ARCHIVE_BYTES)
        throw new ReviewToolBootstrapError({ phase: "download", category: "limit" });
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function tarString(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? bytes.length : end).toString("utf8");
}

function tarSize(bytes: Buffer): number {
  const value = tarString(bytes).trim();
  if (!/^[0-7]+$/.test(value)) throw new Error("Trusted scanner archive has an invalid size.");
  const size = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new Error("Trusted scanner archive has an invalid size.");
  return size;
}

export function extractTarExecutable(archive: Buffer, executable: string): Buffer {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_TAR_BYTES });
  } catch {
    throw new Error("Trusted scanner archive could not be decompressed.");
  }
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const prefix = tarString(header.subarray(345, 500));
    const name = tarString(header.subarray(0, 100));
    const path = prefix ? `${prefix}/${name}` : name;
    const size = tarSize(header.subarray(124, 136));
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("Trusted scanner archive is truncated.");
    if (path === executable) {
      if (!["\0", "0"].includes(String.fromCharCode(header[156]!)))
        throw new Error("Trusted scanner archive has an unsafe executable entry.");
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }
    offset = dataEnd + ((512 - (size % 512)) % 512);
  }
  throw new Error("Trusted scanner archive does not contain the expected executable.");
}

export function reviewToolArtifact(
  runtimePlatform: string = platform,
  runtimeArch: string = arch,
): ReviewToolArtifact | undefined {
  return ARTIFACTS[`${runtimePlatform}-${runtimeArch}`];
}

export function reviewToolCacheRoot(env: NodeJS.ProcessEnv): string {
  const configured = env.CLAWSWEEPER_REVIEW_TOOLS_DIR?.trim();
  if (configured) {
    if (!isAbsolute(configured) || configured.split("").some((value) => value.charCodeAt(0) < 32))
      throw new Error("CLAWSWEEPER_REVIEW_TOOLS_DIR must be a safe absolute path.");
    return resolve(configured);
  }
  return join(homedir(), ".clawsweeper-review-tools");
}

function pathChain(path: string): string[] {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const tail = relative(root, absolute);
  const chain = [root];
  let current = root;
  for (const segment of tail.split(/[\\/]/).filter(Boolean)) {
    current = join(current, segment);
    chain.push(current);
  }
  return chain;
}

function canonicalCacheRoot(root: string): string {
  const tail: string[] = [basename(root)];
  let current = dirname(root);
  for (;;) {
    try {
      return resolve(realpathSync(current), ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current)
        throw new Error("Trusted scanner cache authority could not be verified.", { cause: error });
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function assertWindowsCacheAuthority(
  path: string,
  check:
    | "private-directory"
    | "private-file"
    | "parent"
    | "ancestor"
    | "stage-directory"
    | "stage-file"
    | "stage-new-file",
  destination?: string,
): void {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Trusted scanner cache authority could not be verified.");
  const canonicalSystemRoot = realpathSync(systemRoot);
  const powershell = realpathSync(
    join(canonicalSystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  );
  const executableRelative = relative(canonicalSystemRoot, powershell);
  const executableStat = lstatSync(powershell);
  if (
    !executableStat.isFile() ||
    executableStat.isSymbolicLink() ||
    executableRelative.startsWith("..") ||
    isAbsolute(executableRelative)
  )
    throw new Error("Trusted scanner cache authority could not be verified.");
  const result = spawnSync(
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_CACHE_AUTHORITY_SCRIPT],
    {
      encoding: "utf8",
      env: {
        SystemRoot: canonicalSystemRoot,
        CLAWSWEEPER_CACHE_AUTHORITY_PATH: path,
        CLAWSWEEPER_CACHE_AUTHORITY_CHECK: check,
        ...(destination ? { CLAWSWEEPER_CACHE_DESTINATION: destination } : {}),
      },
      timeout: 30_000,
      maxBuffer: 4096,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error("Trusted scanner cache is not private to the current user.");
}

function currentPosixUid(): number {
  if (typeof process.getuid !== "function")
    throw new Error("Trusted scanner cache authority could not be verified.");
  return process.getuid();
}

export function darwinAclAllowsUnsafeWriter(output: string, currentUser: string): boolean {
  const lines = output.split(/\r?\n/);
  const aclMarked = /^\S*\+/.test(lines[0] ?? "");
  let sawAclEntry = false;
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const match = /^\s*\d+:\s+(.+?)\s+(allow|deny)\s+(.+)$/.exec(line);
    if (!match) return true;
    sawAclEntry = true;
    if (match[2] === "deny") continue;
    const principal = match[1]!.trim().split(/\s+/)[0]!.toLowerCase();
    if (
      new Set([`user:${currentUser.toLowerCase()}`, "user:root", "group:admin", "group:wheel"]).has(
        principal,
      )
    )
      continue;
    const permissions = match[3]!
      .toLowerCase()
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (permissions.some((permission) => !DARWIN_SAFE_ACL_PERMISSIONS.has(permission))) return true;
  }
  return aclMarked && !sawAclEntry;
}

function assertDarwinCacheAuthority(path: string): void {
  const ls = "/bin/ls";
  const id = "/usr/bin/id";
  for (const executable of [ls, id]) {
    const stat = lstatSync(executable);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Trusted scanner cache authority could not be verified.");
  }
  const options = {
    encoding: "utf8" as const,
    env: { LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin" },
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  };
  const identity = spawnSync(id, ["-un"], options);
  const currentUser = identity.stdout.trim();
  if (identity.error || identity.status !== 0 || !currentUser || /[\r\n:]/.test(currentUser))
    throw new Error("Trusted scanner cache authority could not be verified.");
  const acl = spawnSync(ls, ["-lde", path], options);
  if (acl.error || acl.status !== 0 || darwinAclAllowsUnsafeWriter(acl.stdout, currentUser))
    throw new Error("Trusted scanner cache is not private to the current user.");
}

function assertPrivateCacheEntry(path: string, kind: "directory" | "file"): void {
  const stat = lstatSync(path);
  if (
    stat.isSymbolicLink() ||
    (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
  )
    throw new Error(`Trusted scanner cache has an unsafe ${kind} entry.`);
  if (platform === "win32") {
    assertWindowsCacheAuthority(path, `private-${kind}`);
    return;
  }
  if (stat.uid !== currentPosixUid() || (stat.mode & PRIVATE_CACHE_MODE) !== 0)
    throw new Error("Trusted scanner cache is not private to the current user.");
  if (platform === "darwin") assertDarwinCacheAuthority(path);
}

function ensurePrivateDirectory(path: string) {
  if (platform === "win32") {
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      // Publish only after the creator's native owner and inherited ACL are verified.
      // Directory.Move leaves a concurrent creator's destination intact.
      const staged = path + "." + randomUUID() + ".tmp";
      mkdirSync(staged);
      const created = lstatSync(staged);
      try {
        assertWindowsCacheAuthority(staged, "stage-directory", path);
      } finally {
        if (stillOwnStaging(staged, created)) rmdirSync(staged);
      }
    }
  } else {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  assertPrivateCacheEntry(path, "directory");
}

function assertCacheAncestor(path: string, check: "parent" | "ancestor"): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Trusted scanner cache has an unsafe directory ancestor.");
  if (platform === "win32") {
    assertWindowsCacheAuthority(path, check);
    return;
  }
  if (posixCacheAncestorIsUnsafe(stat.uid, currentPosixUid(), stat.mode))
    throw new Error("Trusted scanner cache has an unsafe directory ancestor.");
  if (platform === "darwin") assertDarwinCacheAuthority(path);
}

export function posixCacheAncestorIsUnsafe(
  ownerUid: number,
  currentUid: number,
  mode: number,
): boolean {
  const trustedOwner = ownerUid === 0 || ownerUid === currentUid;
  const writableByOtherPrincipal = (mode & 0o022) !== 0;
  const replacementProtected = (mode & 0o1000) !== 0;
  return !trustedOwner || (writableByOtherPrincipal && !replacementProtected);
}

export function ensurePrivateCacheRoot(root: string): string {
  root = canonicalCacheRoot(root);
  const chain = pathChain(root);
  let existing = chain.length - 1;
  for (let index = 0; index < chain.length; index += 1) {
    try {
      const stat = lstatSync(chain[index]!);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Trusted scanner cache has an unsafe directory ancestor.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      existing = index - 1;
      break;
    }
  }
  if (existing < 0) throw new Error("Trusted scanner cache authority could not be verified.");
  if (existing === chain.length - 1) {
    assertPrivateCacheEntry(root, "directory");
    for (let index = existing - 1; index >= 0; index -= 1)
      assertCacheAncestor(chain[index]!, "ancestor");
    return root;
  }
  assertCacheAncestor(chain[existing]!, "parent");
  for (let index = existing - 1; index >= 0; index -= 1)
    assertCacheAncestor(chain[index]!, "ancestor");
  for (let index = existing + 1; index < chain.length; index += 1)
    ensurePrivateDirectory(chain[index]!);
  return root;
}

function cacheFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) assertPrivateCacheEntry(path, "file");
  return stat;
}

function sameFile(a: Stats | undefined, b: Stats | undefined) {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs;
}

function stillOwnStaging(path: string, created: Stats) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (entry.dev !== created.dev || entry.ino !== created.ino))
    throw new Error("Trusted scanner staging identity changed.");
  return entry != null;
}

function matchesCacheFile(
  path: string,
  entry: Stats | undefined,
  bytes: Buffer,
  executable: boolean,
) {
  return (
    entry?.size === bytes.length &&
    (platform === "win32" || !executable || (entry.mode & 0o100) !== 0) &&
    readCacheBytes(path, entry)?.equals(bytes) === true
  );
}

function readCacheBytes(path: string, entry: Stats) {
  // An owned private file may have lost its read bit. Publish a verified
  // replacement through the same identity checks used for stale contents.
  if (platform !== "win32" && (entry.mode & 0o400) === 0) return undefined;
  return readFileSync(path);
}

function publishCacheFile(path: string, bytes: Buffer, mode: number, previous: Stats | undefined) {
  const temporary = path + "." + randomUUID() + ".tmp";
  const executable = (mode & 0o100) !== 0;
  // Exclusive creation binds cleanup to this writer. A collision never transfers ownership.
  const fd = openSync(temporary, "wx", mode);
  const created = fstatSync(fd);
  try {
    writeFileSync(fd, bytes);
    const staging = lstatSync(temporary);
    if (
      !sameFile(fstatSync(fd), staging) ||
      !staging.isFile() ||
      staging.nlink !== 1 ||
      !matchesCacheFile(temporary, staging, bytes, executable)
    )
      throw new Error("Trusted scanner staging identity changed.");
    const current = cacheFile(path);
    if (!sameFile(previous, current)) {
      if (matchesCacheFile(path, current, bytes, executable)) return;
      throw new Error("Trusted scanner cache entry changed during installation.");
    }
    if (platform === "win32") {
      assertWindowsCacheAuthority(temporary, current ? "stage-file" : "stage-new-file", path);
    }
    if (platform !== "win32" || current) {
      const winner = cacheFile(path);
      if (!sameFile(current, winner)) {
        if (matchesCacheFile(path, winner, bytes, executable)) return;
        throw new Error("Trusted scanner cache entry changed during installation.");
      }
      try {
        renameSync(temporary, path);
      } catch (error) {
        // Windows can refuse replacement while another installer runs the
        // published scanner. Only an authority-checked, byte-identical winner counts.
        if (!matchesCacheFile(path, cacheFile(path), bytes, executable)) throw error;
      }
    }
    if (!matchesCacheFile(path, cacheFile(path), bytes, executable))
      throw new Error("Trusted scanner cache verification failed.");
  } finally {
    closeSync(fd);
    if (stillOwnStaging(temporary, created)) rmSync(temporary);
  }
}

function ensureManagedCacheDirectory(root: string, segments: readonly string[]): string {
  let current = ensurePrivateCacheRoot(root);
  for (const segment of segments) {
    current = join(current, segment);
    ensurePrivateDirectory(current);
  }
  return current;
}

export function readTruffleHogVersion(path: string, timeoutMs = 30_000): string {
  const result = spawnSync(path, ["--version"], {
    encoding: "utf8",
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: dirname(path),
      TMP: dirname(path),
      TEMP: dirname(path),
    },
    timeout: Math.min(timeoutMs, 30_000),
    maxBuffer: 4096,
    windowsHide: true,
  });
  const version = /^trufflehog (\d+\.\d+\.\d+)$/.exec(
    `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  )?.[1];
  if (result.error || result.status !== 0 || !version)
    throw new Error("Trusted scanner version check failed.");
  return version;
}

export async function ensureManagedTruffleHog(options: {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  runtimePlatform?: string;
  runtimeArch?: string;
}): Promise<string> {
  let phase: ReviewToolBootstrapDiagnostic["phase"] = "platform";
  try {
    const env = options.env ?? process.env;
    const artifact = reviewToolArtifact(
      options.runtimePlatform ?? platform,
      options.runtimeArch ?? arch,
    );
    if (!artifact)
      throw new Error("No checksum-pinned trusted scanner is available for this platform.");
    phase = "cache";
    const root = reviewToolCacheRoot(env);
    const cacheDir = ensureManagedCacheDirectory(root, [
      "trufflehog",
      `v${TRUFFLEHOG_VERSION}`,
      artifact.platform,
    ]);
    const archivePath = join(cacheDir, "archive.tar.gz");
    const binary = join(cacheDir, artifact.executable);
    let archive: Buffer;
    const archiveEntry = cacheFile(archivePath);
    const cached =
      archiveEntry && archiveEntry.size > 0 && archiveEntry.size <= MAX_ARCHIVE_BYTES
        ? readCacheBytes(archivePath, archiveEntry)
        : undefined;
    if (cached && sha256(cached) === artifact.sha256) archive = cached;
    else {
      phase = "download";
      const fetchImpl = options.fetchImpl ?? fetch;
      const response = await fetchImpl(artifact.url, {
        signal: AbortSignal.timeout(Math.max(1, options.timeoutMs)),
      });
      if (!response.ok) {
        if (response.status >= 100 && response.status <= 599)
          throw new ReviewToolBootstrapError({
            phase,
            category: "http",
            http_status: response.status,
          });
        throw new ReviewToolBootstrapError({ phase, category: "failed" });
      }
      archive = await boundedResponseBytes(response);
      if (archive.length === 0 || archive.length > MAX_ARCHIVE_BYTES)
        throw new ReviewToolBootstrapError({ phase, category: "invalid" });
      if (sha256(archive) !== artifact.sha256)
        throw new ReviewToolBootstrapError({ phase, category: "checksum" });
      phase = "cache";
      publishCacheFile(archivePath, archive, 0o600, archiveEntry);
    }
    phase = "archive";
    const executable = extractTarExecutable(archive, artifact.executable);
    if (executable.length === 0 || executable.length > MAX_ARCHIVE_BYTES)
      throw new Error("Trusted scanner executable is invalid.");
    phase = "install";
    const binaryEntry = cacheFile(binary);
    if (!matchesCacheFile(binary, binaryEntry, executable, true))
      publishCacheFile(binary, executable, 0o700, binaryEntry);
    phase = "verify";
    if (readTruffleHogVersion(binary) !== TRUFFLEHOG_VERSION)
      throw new Error("Trusted scanner version check failed.");
    return binary;
  } catch (error) {
    if (error instanceof ReviewToolBootstrapError) throw error;
    throw new ReviewToolBootstrapError({ phase, category: "failed" });
  }
}
