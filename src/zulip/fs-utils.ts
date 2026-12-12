import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { chmod, open, rename, unlink } from "node:fs/promises";

/**
 * Reads a local file into a Buffer, refusing symlinks **atomically**.
 *
 * The previous implementation was `lstat` → `readFile`: between the two calls
 * the path could be swapped for a symlink pointing anywhere (#342). That window
 * is real rather than theoretical because the system tmpdir is an allowed upload
 * root and is world-writable on many hosts.
 *
 * `O_NOFOLLOW` makes the kernel refuse a final-component symlink in the same
 * syscall that opens the file, so there is no window: either the path is a
 * regular file and we hold it, or the open fails with `ELOOP`. This is a local
 * attacker hardening — it does not defend against a compromised process.
 *
 * Callers remain responsible for the path allowlist/denylist.
 */
/** Hard ceiling when the caller has no configured media limit. */
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export async function readSafeLocalFile(
  filePath: string,
  maxBytes?: number,
): Promise<Buffer> {
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new Error("Symlinks are not allowed for file upload paths");
    }
    throw err;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("Only regular files can be uploaded");
    }
    // A local path used to be read whole regardless of `mediaMaxMb`, so a
    // 1 GB file could OOM a low-RAM host before the upload even started (#377).
    const limit =
      typeof maxBytes === "number" && maxBytes > 0 ? maxBytes : DEFAULT_MAX_UPLOAD_BYTES;
    if (stats.size > limit) {
      throw new Error(
        `File is too large to upload (${stats.size} bytes; limit ${limit} bytes)`,
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Writes plugin state with owner-only permissions.
 *
 * State files (`zulip_dedupe_*`, `zulip_queue_*`, `zulip_traces_*`) carry message
 * ids, session keys and reaction user ids, and used to be written with the
 * process umask (#343). `mode` on `open` only applies when the file is created,
 * so the explicit `chmod` also tightens a file left by an older version.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  // Temp file in the SAME directory: rename() is only atomic within a
  // filesystem, and a cross-device temp file would silently degrade to copy.
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  // O_EXCL: the random temp name must be created, never followed (a planted
  // symlink at that name would otherwise redirect the write).
  const handle = await open(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(content);
    // Best-effort durability: fsync is not available on every Android/Termux
    // file (and throws EINVAL there), so a failure must not abort the write.
    await handle.sync().catch(() => undefined);
  } catch (err) {
    await handle.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await handle.close().catch(() => undefined);
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await chmod(filePath, 0o600);
}

/**
 * Writes plugin state atomically, owner-only.
 *
 * A torn JSON on power loss used to fail `loadMetadata` and force a fresh
 * `/register` (an event gap), so every state write goes through
 * temp-file + rename (#348). Mode is set at creation and after the rename, so a
 * file left by an older version is tightened too.
 */
export async function writeStateFile(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  await writeFileAtomic(filePath, content);
}
