import { constants as fsConstants } from "node:fs";
import { chmod, open } from "node:fs/promises";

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

/**
 * Writes plugin state with owner-only permissions.
 *
 * State files (`zulip_dedupe_*`, `zulip_queue_*`, `zulip_traces_*`) carry message
 * ids, session keys and reaction user ids, and used to be written with the
 * process umask (#343). `mode` on `open` only applies when the file is created,
 * so the explicit `chmod` also tightens a file left by an older version.
 */
export async function writeStateFile(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  const handle = await open(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
    0o600,
  );
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close().catch(() => undefined);
  }
  await chmod(filePath, 0o600);
}
