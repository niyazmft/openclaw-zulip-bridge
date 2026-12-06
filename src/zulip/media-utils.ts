import fs from "node:fs/promises";
import path from "node:path";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { getZulipRuntime } from "../runtime.js";
import { resolveZulipDataDir } from "./data-dir.js";
import { downloadZulipUpload } from "./uploads.js";
import { formatZulipLog, maskPII } from "./monitor-helpers.js";

const checkedMediaDirs = new Set<string>();

/**
 * Saves a Zulip media buffer to a temporary file or using the core media service.
 */
async function saveZulipMediaBuffer(params: {
  core: ReturnType<typeof getZulipRuntime>;
  buffer: Buffer;
  contentType: string;
  filename: string;
  maxBytes: number;
}): Promise<{ path: string; contentType: string } | null> {
  const { core, buffer, contentType, filename, maxBytes } = params;
  if (core.channel.media?.saveMediaBuffer) {
    const saved = await core.channel.media.saveMediaBuffer(
      buffer,
      contentType,
      "inbound",
      maxBytes,
      filename,
    );
    return {
      path: saved.path,
      contentType: saved.contentType ?? contentType,
    };
  }
  // Shared resolver: keeps inbound media beside dedupe/queue/audit state and
  // avoids the old `/tmp` fallback, which does not exist on Android.
  const baseDir = resolveZulipDataDir(core);
  if (!checkedMediaDirs.has(baseDir)) {
    await fs.mkdir(baseDir, { recursive: true }).catch(() => {});
    checkedMediaDirs.add(baseDir);
  }
  const dir = await fs.mkdtemp(path.join(baseDir, "zulip-upload-"));
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, buffer);
  return { path: filePath, contentType };
}

/**
 * Downloads and saves attachments from a list of Zulip upload URLs.
 */
/** At most this many attachments are fetched from one message (#348). */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** At most this many attachment downloads run at once (#348). */
export const MAX_ATTACHMENT_CONCURRENCY = 4;

export async function downloadAttachments(params: {
  core: ReturnType<typeof getZulipRuntime>;
  uploadUrls: string[];
  baseUrl: string;
  authHeader: string;
  mediaMaxBytes: number;
  accountId: string;
  messageId: string;
}): Promise<{ mediaPaths: string[]; mediaTypes: string[]; mediaUrls: string[] }> {
  const { core, uploadUrls, baseUrl, authHeader, mediaMaxBytes, accountId, messageId } = params;

  // Bound the fan-out (#348): a message with many links used to start one
  // download per link, each buffering up to `mediaMaxBytes`. Ten attachments and
  // four concurrent fetches keep the worst case flat.
  const capped = uploadUrls.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  if (uploadUrls.length > capped.length) {
    core.error?.(
      formatZulipLog("zulip attachment fan-out capped", {
        accountId,
        messageId,
        total: uploadUrls.length,
        kept: capped.length,
        dropped: uploadUrls.length - capped.length,
      }),
    );
  }

  const fetchOne = async (uploadUrl: string) => {
      try {
        const downloaded = await downloadZulipUpload(
          uploadUrl,
          baseUrl,
          authHeader,
          mediaMaxBytes,
        );
        const saved = await saveZulipMediaBuffer({
          core,
          buffer: downloaded.buffer,
          contentType: downloaded.contentType,
          filename: downloaded.filename,
          maxBytes: mediaMaxBytes,
        });
        if (saved) {
          return {
            path: saved.path,
            type: saved.contentType,
            url: uploadUrl,
          };
        }
      } catch (err) {
        core.error?.(
          formatZulipLog("zulip attachment download failed", {
            accountId,
            messageId,
            url: maskPII(uploadUrl),
            error: String(err),
          }),
        );
      }
      return null;
  };

  // Small worker pool: at most MAX_ATTACHMENT_CONCURRENCY downloads in flight.
  const results: Array<{ path: string; type: string; url: string } | null> =
    new Array(capped.length).fill(null);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex++;
      if (index >= capped.length) return;
      results[index] = await fetchOne(capped[index]);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_ATTACHMENT_CONCURRENCY, capped.length) },
      () => worker(),
    ),
  );

  const mediaPaths: string[] = [];
  const mediaTypes: string[] = [];
  const mediaUrls: string[] = [];

  for (const result of results) {
    if (result) {
      mediaPaths.push(result.path);
      mediaTypes.push(result.type);
      mediaUrls.push(result.url);
    }
  }

  return { mediaPaths, mediaTypes, mediaUrls };
}
