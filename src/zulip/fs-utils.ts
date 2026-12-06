import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";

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
export async function readSafeLocalFile(filePath: string): Promise<Buffer> {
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
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}
