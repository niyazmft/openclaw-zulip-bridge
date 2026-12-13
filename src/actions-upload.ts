import fs from "node:fs/promises";
import path from "node:path";
import { readStringParam, jsonResult } from "./actions-utils.js";
import { isInternalHost, uploadZulipFile, type ZulipClient } from "./zulip/client.js";
import { createBotWorkspace } from "./zulip/workspace.js";
import { resolveZulipDataDir } from "./zulip/data-dir.js";
import { sendMessageZulip } from "./zulip/send.js";
import { auditMediaUploadBlocked, auditOutboundSend } from "./zulip/outbound-audit.js";
import { guardChannelActionSend } from "./zulip/outbound-guard.js";
import { enforceNoMemoryLeak } from "./zulip/memory-guard.js";
import { sendMemoryRefusalNotice } from "./zulip/memory-notice.js";
import { parseZulipTarget } from "./zulip/targets.js";
import { getZulipRuntime } from "./runtime.js";
import { resolveZulipAccount } from "./zulip/accounts.js";

/**
 * Handles the core-owned `upload-file` message action (#268).
 *
 * The host hydrates attachment params before dispatch: a `media` path/URL is
 * resolved into `params.buffer` (base64) under the configured media policy,
 * with `filename`/`contentType` inferred.
 *
 * **Source validation (#339).** The buffer is host-resolved, so validating the
 * workspace file the plugin stages from it would only ever prove that the plugin
 * can read its own temp file — the path the agent named would never be checked.
 * When `media` is a local path the plugin therefore validates and uploads **that
 * path** (allowlist + denylist + atomic symlink refusal) and ignores the buffer.
 * A remote URL is validated as far as the plugin can see it (Zulip-hosted URLs
 * skip the upload; internal hosts are refused) and otherwise falls back to the
 * host-fetched buffer, which the host's media policy governs.
 *
 * Flow:
 * 1. A local `media` path is uploaded directly; only a buffer-only call is
 *    staged in the sandboxed bot workspace (`dataDir/workspace/`, traversal
 *    rejected, TTL-pruned, `0600`).
 * 2. Every refusal is audited as `media_upload_blocked` (#340).
 * 3. The Zulip-hosted URL is sent to the target with the caption, using the
 *    normal send path (Zulip-hosted URLs skip re-download).
 */
export async function handleUploadFileAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  accountId?: string,
  cfg?: unknown,
): Promise<unknown> {
  const to = readStringParam(params, "to", { required: true });
  const bufferB64 = readStringParam(params, "buffer");
  const mediaSource = (
    readStringParam(params, "media") ??
    readStringParam(params, "mediaUrl") ??
    ""
  ).trim();

  if (!mediaSource && (!bufferB64 || !bufferB64.trim())) {
    throw new Error(
      "upload-file requires a file source. Pass `media` (path or URL) and the host resolves it to `buffer`.",
    );
  }
  const rawFilename =
    readStringParam(params, "filename") || "upload.bin";
  // Flatten directory components before staging; the workspace still
  // re-validates path traversal as a second layer.
  const filename =
    path.basename(rawFilename).replace(/^\.+/, "").trim() || "upload.bin";
  const caption = (
    readStringParam(params, "caption") ??
    readStringParam(params, "message") ??
    ""
  ).trim();

  // The caption is agent-authored text on a send path that does not go through
  // the reply dispatcher, so it needs the same credential guard (#334). Run it
  // before staging bytes: a refused send must not leave an orphan upload.
  guardChannelActionSend({ text: caption, accountId, cfg, source: "upload-caption" });

  // Stream-only personal-memory guard (#401) before any bytes are staged.
  let memoryGuardEnabled = true;
  try {
    memoryGuardEnabled =
      resolveZulipAccount({ cfg: (cfg ?? {}) as never, accountId }).config
        .blockMemoryLeaks !== false;
  } catch {
    // Keep the default on.
  }
  const parsedTarget = (() => {
    try {
      return parseZulipTarget(to);
    } catch {
      return undefined;
    }
  })();
  if (parsedTarget?.kind === "stream") {
    await enforceNoMemoryLeak({
      text: caption,
      to,
      targetKind: "stream",
      stream: parsedTarget.stream,
      topic: parsedTarget.topic,
      notify: (stream, topic) => sendMemoryRefusalNotice(client, stream, topic),
      cfg,
      accountId,
      enabled: memoryGuardEnabled,
      runtime: getZulipRuntime(),
      source: "upload-caption",
      logger: getZulipRuntime().logging?.getChildLogger?.({ module: "zulip" }),
    });
  }

  const refuse = (source: string, error: unknown, fallbackReason = "refused"): Error => {
    const reason = (error as { reason?: string })?.reason ?? fallbackReason;
    auditMediaUploadBlocked({ accountId, path: source, reason, source: "upload-file" });
    return error instanceof Error ? error : new Error(String(error));
  };

  // The local-path branch used to upload any size, bypassing mediaMaxMb
  // entirely (#377).
  let maxBytes = 5 * 1024 * 1024;
  try {
    maxBytes =
      (resolveZulipAccount({ cfg: (cfg ?? {}) as never, accountId }).config.mediaMaxMb ??
        5) *
      1024 *
      1024;
  } catch {
    // Keep the conservative default when the account cannot be resolved.
  }

  let url: string | undefined;

  if (mediaSource && !isHttpUrl(mediaSource)) {
    // #339: check the path the agent named, not the host's hydrated buffer.
    try {
      url = (await uploadZulipFile(client, mediaSource, { maxBytes })).url;
    } catch (err) {
      throw refuse(mediaSource, err);
    }
  } else if (mediaSource) {
    if (isZulipHostedUrl(mediaSource, client.baseUrl)) {
      // Already on this realm: no upload, no download.
      url = mediaSource;
    } else if (isInternalHost(mediaSource)) {
      throw refuse(
        mediaSource,
        new Error(
          "Refusing to upload a remote URL that resolves to an internal host",
        ),
        "unauthorized-path",
      );
    }
    // Otherwise: remote media the host already fetched under its media policy.
    // Fall through to the buffer when the host supplied one.
  }

  if (!url) {
    if (!bufferB64 || !bufferB64.trim()) {
      throw new Error(
        "upload-file could not use `media` (not a local path and not hosted by this realm) and no `buffer` was supplied.",
      );
    }
    const dataDir = resolveZulipDataDir(getZulipRuntime());
    const buffer = Buffer.from(bufferB64, "base64");
    if (buffer.length > maxBytes) {
      throw refuse(
        filename,
        new Error(`File is too large to upload (${buffer.length} bytes; limit ${maxBytes} bytes)`),
        "too-large",
      );
    }
    const workspace = createBotWorkspace(dataDir);
    const stagedPath = await workspace.saveBytes(filename, buffer);
    try {
      url = (await uploadZulipFile(client, stagedPath, { maxBytes })).url;
    } catch (err) {
      throw refuse(stagedPath, err);
    } finally {
      // Best-effort cleanup; the workspace TTL-prunes anyway.
      await fs.unlink(stagedPath).catch(() => undefined);
    }
  }

  // Keep the send on the account this action resolved: without `accountId`,
  // `sendMessageZulip` falls back to the default account, so in a multi-account
  // deployment the upload and the message could use different realms (and the
  // audit line would name an account that did not send) (#405).
  const sendResult = await sendMessageZulip(to, caption, { mediaUrl: url, accountId });
  // The upload action posts a message too, so it belongs in the same outbound trail
  // as the other send paths (#326, cause 2).
  auditOutboundSend({
    accountId,
    to,
    kind: "media",
    text: caption,
    hasMedia: true,
    messageId: sendResult.messageId,
    source: "channel-action",
  });
  return jsonResult({
    success: true,
    messageId: sendResult.messageId,
    url,
  });
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** True when the URL is served by this Zulip realm (so it needs no upload). */
function isZulipHostedUrl(source: string, baseUrl: string): boolean {
  try {
    return new URL(source).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}
