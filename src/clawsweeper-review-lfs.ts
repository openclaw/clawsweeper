import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { safeReviewPath } from "./pr-review-evidence.js";

// Checkout only the pointer. Git LFS assets never need a network smudge to review
// an unrelated change. The reviewer can inspect verified bytes beside the checkout.
const pointerFilters = [
  ["filter.lfs.process", ""],
  ["filter.lfs.clean", ""],
  ["filter.lfs.smudge", ""],
  ["filter.lfs.required", "false"],
] as const;
export const offlineLfsConfig = pointerFilters.flatMap(([key, value]) => ["-c", key + "=" + value]);
// Git understands this as a single command-scoped parameter list. Shell policies
// can remove the entire override without leaving a count with missing keys.
export const offlineLfsEnvironment = {
  GIT_CONFIG_PARAMETERS: pointerFilters
    .map(([key, value]) => "'" + key + "=" + value + "'")
    .join(" "),
};

export function localLfsEvidencePrompt(prompt: string, reviewDir: string): string {
  if (!existsSync(join(reviewDir, ".git", "clawsweeper-lfs"))) return prompt;
  return (
    prompt +
    "\n\nVerified local LFS bytes, when available, are stored in this checkout under .git/clawsweeper-lfs. For a committed LFS pointer use the shell to inspect .git/clawsweeper-lfs/<sha256> using its oid. Leave missing assets as pointers."
  );
}
const MAX_LOCAL_ASSET_BYTES = 16 * 1024 * 1024;
const MAX_LOCAL_LFS_BYTES = 64 * 1024 * 1024;

function readLocalAsset(path: string, size: number, reserve: () => void): Buffer | undefined {
  let fd: number | undefined;
  try {
    if (realpathSync.native(path) !== path) return;
    const expected = lstatSync(path);
    if (!expected.isFile() || expected.size !== size) return;
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.size !== size ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino
    )
      return;
    reserve();
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const count = readSync(fd, bytes, offset, size - offset, offset);
      if (!count) return;
      offset += count;
    }
    return bytes;
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function copyVerifiedLocalLfsAssets(
  targetDir: string,
  reviewDir: string,
  paths: readonly string[],
  budget: { bytes: number; files: number; blockSize: number },
): void {
  const assetsDir = join(reviewDir, ".git", "clawsweeper-lfs");
  const source = realpathSync.native(targetDir);
  let remaining = MAX_LOCAL_LFS_BYTES;
  for (const path of paths) {
    if (remaining <= 0 || budget.files <= 0 || budget.bytes < budget.blockSize) break;
    if (!safeReviewPath(path)) continue;
    const pointerPath = join(reviewDir, path);
    const entry = lstatSync(pointerPath);
    if (!entry.isFile() || entry.size > 1024) continue;
    const pointer =
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (0|[1-9]\d*)\r?\n$/.exec(
        readFileSync(pointerPath, "utf8"),
      );
    if (!pointer) continue;
    const size = Number(pointer[2]);
    if (size > Math.min(MAX_LOCAL_ASSET_BYTES, remaining)) continue;
    // Include allocation rounding and a directory block in the disk reservation.
    const allocated = (1 + Math.ceil(size / budget.blockSize)) * budget.blockSize;
    if (allocated > budget.bytes) continue;
    const destination = join(assetsDir, pointer[1]!);
    if (existsSync(destination)) continue;
    // Reserve before reading, including partial reads if the source changes.
    // Keep the checkout's index and LFS store untouched during later Git status.
    const asset = readLocalAsset(join(source, path), size, () => {
      remaining -= size;
    });
    if (!asset || createHash("sha256").update(asset).digest("hex") !== pointer[1]) continue;
    mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
    writeFileSync(destination, asset, { flag: "wx", mode: 0o400 });
    budget.bytes -= allocated;
    budget.files--;
  }
}
