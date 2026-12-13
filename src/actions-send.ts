import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readStringParam, jsonResult } from "./actions-utils.js";
import { parseSendTarget, readSendMessageContent } from "./actions-utils.js";
import { sendZulipStreamMessage, sendZulipPrivateMessage, uploadZulipFile } from "./zulip/client.js";
import type { ZulipClient } from "./zulip/client.js";
import { maskPII } from "./zulip/monitor-helpers.js";
import { getZulipRuntime } from "./runtime.js";
import { resolveZulipAccount } from "./zulip/accounts.js";
import { auditMediaUploadBlocked, auditOutboundSend } from "./zulip/outbound-audit.js";
import { guardChannelActionSend } from "./zulip/outbound-guard.js";
import { enforceNoMemoryLeak } from "./zulip/memory-guard.js";
import { sendMemoryRefusalNotice } from "./zulip/memory-notice.js";
import { renderZulipRefs } from "./zulip/refs.js";

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function zulipLogger() {
  return getZulipRuntime().logging?.getChildLogger?.({ module: "zulip" });
}

/**
 * Collects attachment media sources from message-tool `send` params (#268).
 *
 * The host stages explicit `buffer` params to local files before dispatch, so
 * the plugin sees `media`/`mediaUrl`/`mediaUrls` and structured
 * `attachments[].media` entries as local paths or http(s) URLs.
 */
export function collectSendAttachmentSources(params: Record<string, unknown>): string[] {
  const sources: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !sources.includes(trimmed)) sources.push(trimmed);
  };
  push(readStringParam(params, "mediaUrl"));
  push(readStringParam(params, "media"));
  if (Array.isArray(params.mediaUrls)) {
    for (const entry of params.mediaUrls) push(entry);
  }
  if (Array.isArray(params.attachments)) {
    for (const entry of params.attachments) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        push((entry as Record<string, unknown>).media);
      }
    }
  }
  return sources;
}

/**
 * Resolves attachment sources to Zulip-hosted or http(s) URLs.
 * Local paths go through `uploadZulipFile` (path allowlist: tmpdir + dataDir;
 * symlink/traversal rejection). Refused or failed sources are logged and
 * skipped — the message still delivers without them.
 */
export async function resolveAttachmentUrls(
  client: ZulipClient,
  sources: string[],
  opts: {
    accountId?: string;
    maxBytes?: number;
    onRefused?: (source: string, error: Error) => void;
  } = {},
): Promise<string[]> {
  const logger = zulipLogger();
  const urls: string[] = [];
  for (const source of sources) {
    if (isHttpUrl(source)) {
      urls.push(source);
      continue;
    }
    try {
      const localPath = source.startsWith("file://")
        ? fileURLToPath(source)
        : source;
      const { url } = await uploadZulipFile(client, localPath, {
        maxBytes: opts.maxBytes,
      });
      urls.push(url);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      logger?.info?.("zulip outbound security warning: rejected attachment path", {
        mediaUrl: maskPII(source),
        error: String(err),
      });
      // A refusal is the event the denylist exists for; without this it looked
      // identical to a message that never had an attachment (#340).
      auditMediaUploadBlocked({
        accountId: opts.accountId,
        path: source,
        reason: (error as { reason?: string }).reason ?? "refused",
        source: "channel-action",
      });
      opts.onRefused?.(source, error);
    }
  }
  return urls;
}

export async function handleSendAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  accountId?: string,
  cfg?: unknown,
) {
  const to = readStringParam(params, "to", { required: true });
  const content = readSendMessageContent(params);
  const target = parseSendTarget(to);

  // The `message` tool and the CLI reach Zulip here, not through the reply
  // dispatcher, so without this call the credential guard covered only one of
  // the two live send paths (#334). Guard before uploading attachments: a
  // refused send must not leave an orphan upload behind.
  //
  // The guard must see the *whole* outbound unit, not just the body (#373):
  // the `to` string carries the topic, and `mediaUrl`/`media` values are
  // transmitted verbatim. Both used to be appended after this check, so a
  // credential placed in either reached Zulip even with blockSecretLeaks on.
  const attachmentSources = collectSendAttachmentSources(params);
  let maxBytes = 5 * 1024 * 1024;
  let memoryGuardEnabled = true;
  let renderRefs = false;
  try {
    const resolved = resolveZulipAccount({
      cfg: (cfg ?? {}) as never,
      accountId,
    });
    maxBytes = (resolved.config.mediaMaxMb ?? 5) * 1024 * 1024;
    memoryGuardEnabled = resolved.config.blockMemoryLeaks !== false;
    renderRefs = resolved.config.renderRefs === true;
  } catch {
    // Keep the conservative default.
  }
  guardChannelActionSend({
    text: [content, to, ...attachmentSources].join("\n"),
    accountId,
    cfg,
    source: "channel-action",
  });
  // Stream-only personal-memory guard (#401). Run before uploads so a refused
  // send leaves no orphan upload, and include the attachment sources because a
  // remote URL can itself carry a memory value.
  await enforceNoMemoryLeak({
    text: [content, ...attachmentSources].join("\n"),
    to,
    targetKind: target.kind,
    stream: target.kind === "stream" ? target.stream : undefined,
    topic: target.kind === "stream" ? target.topic : undefined,
    notify: (stream, topic) => sendMemoryRefusalNotice(client, stream, topic),
    cfg,
    accountId,
    enabled: memoryGuardEnabled,
    runtime: getZulipRuntime(),
    source: "channel-action",
    logger: zulipLogger(),
  });

  // Attachments (#268): resolve media sources through the sandboxed upload
  // path and append the resulting links to the outgoing message.
  const refused: string[] = [];
  const attachmentUrls = await resolveAttachmentUrls(client, attachmentSources, {
    accountId,
    maxBytes,
    onRefused: (source) => refused.push(source),
  });
  // Report a refusal instead of silently degrading to "delivered without the
  // attachment" (#339/#340). The note names no path — only the count.
  const refusalNote =
    refused.length > 0
      ? `_(${refused.length} attachment(s) refused by the upload security check)_`
      : "";
  let fullContent = [content, ...attachmentUrls, refusalNote].filter(Boolean).join("\n\n");
  // The action path is what the agent's `message` tool and the CLI use, so it
  // must apply the same rendering as `sendMessageZulip`: markdown tables for
  // the configured mode, and (when enabled) validated `[[zulip_ref: …]]`
  // links. These used to apply to reply-path sends only (#372).
  try {
    const runtime = getZulipRuntime();
    const tableMode = runtime.channel?.text?.resolveMarkdownTableMode?.({
      cfg: (cfg ?? {}) as never,
      channel: "zulip",
      accountId,
    });
    if (typeof runtime.channel?.text?.convertMarkdownTables === "function") {
      fullContent = runtime.channel.text.convertMarkdownTables(fullContent, tableMode);
    }
  } catch {
    // Rendering is cosmetic; never fail the send over it.
  }
  if (renderRefs) {
    fullContent = await renderZulipRefs(fullContent, {
      enabled: true,
      log: (message, meta) => zulipLogger()?.info?.(message, meta),
    });
  }
  // Safety net for anything assembled after the pre-upload check: the resolved
  // attachment links and the refusal note are part of the transmitted message.
  guardChannelActionSend({ text: fullContent, accountId, cfg, source: "channel-action" });
  await enforceNoMemoryLeak({
    text: fullContent,
    to,
    targetKind: target.kind,
    stream: target.kind === "stream" ? target.stream : undefined,
    topic: target.kind === "stream" ? target.topic : undefined,
    notify: (stream, topic) => sendMemoryRefusalNotice(client, stream, topic),
    cfg,
    accountId,
    enabled: memoryGuardEnabled,
    runtime: getZulipRuntime(),
    source: "channel-action",
    logger: zulipLogger(),
  });

  // The agent's `message` tool and the CLI reach Zulip through this action, not
  // through `outbound.sendText`, so this is where their sends have to be audited
  // (#326, cause 2). Auditing happens after the send, and cannot throw.
  const kind = attachmentUrls.length > 0 ? "media" : "text";

  if (target.kind === "stream") {
    const result = await sendZulipStreamMessage(client, {
      stream: target.stream,
      topic: target.topic,
      content: fullContent,
    });
    auditOutboundSend({
      accountId,
      to,
      kind,
      text: fullContent,
      hasMedia: attachmentUrls.length > 0,
      messageId: result.id,
      source: "channel-action",
    });
    return jsonResult({ success: true, messageId: result.id });
  }

  const result = await sendZulipPrivateMessage(client, {
    to: target.emails,
    content: fullContent,
  });
  auditOutboundSend({
    accountId,
    to,
    kind,
    text: fullContent,
    hasMedia: attachmentUrls.length > 0,
    messageId: result.id,
    source: "channel-action",
  });
  return jsonResult({ success: true, messageId: result.id });
}