import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getZulipRuntime } from "../runtime.js";
import { resolveZulipAccount } from "./accounts.js";
import { resolveZulipDataDir } from "./data-dir.js";
import { enforceNoSecretLeak } from "./outbound-guard.js";
import {
  createZulipClient,
  isInternalHost,
  normalizeZulipBaseUrl,
  sendZulipPrivateMessage,
  sendZulipStreamMessage,
  uploadZulipFile,
  type ZulipClient,
} from "./client.js";
import { maskPII } from "./monitor-helpers.js";
import { renderZulipRefs } from "./refs.js";
import { auditMediaUploadBlocked } from "./outbound-audit.js";

export type ZulipSendOpts = {
  apiKey?: string;
  email?: string;
  baseUrl?: string;
  accountId?: string;
  mediaUrl?: string;
  topic?: string;
  sessionKey?: string;
  kind?: "dm" | "channel";
};

export type ZulipSendResult = {
  messageId: string;
  channelId: string;
};

type ZulipTarget =
  | { kind: "stream"; stream: string; topic?: string }
  | { kind: "user"; emails: string[] };

const DEFAULT_TOPIC = "general";

const getCore = () => getZulipRuntime();

// ⚡ Optimization: Cache clients per account to avoid repeated Buffer encoding and allocations
const clientCache = new Map<string, ZulipClient>();
// ⚡ Optimization: Cache parsed targets to avoid repeated string parsing
const targetCache = new Map<string, ZulipTarget>();
// Cache limits to prevent unbounded growth
const MAX_CLIENT_CACHE_SIZE = 50;
const MAX_TARGET_CACHE_SIZE = 500;

function getCacheKeyForClient(
  baseUrl: string,
  email: string,
  apiKey: string,
  allowInsecureHttp?: boolean,
): string {
  // Simple concatenation is faster than JSON.stringify for cache keys
  return `${baseUrl}\0${email}\0${apiKey}\0${allowInsecureHttp ? "1" : "0"}`;
}

function getCachedClient(
  baseUrl: string,
  email: string,
  apiKey: string,
  allowInsecureHttp?: boolean,
): ZulipClient {
  const key = getCacheKeyForClient(baseUrl, email, apiKey, allowInsecureHttp);
  const existing = clientCache.get(key);
  if (existing) {
    // Move to end to maintain LRU order (re-insert as most recent)
    clientCache.delete(key);
    clientCache.set(key, existing);
    return existing;
  }
  // Clean up old entries if cache is full (LRU eviction)
  if (clientCache.size >= MAX_CLIENT_CACHE_SIZE) {
    const firstKey = clientCache.keys().next().value;
    if (firstKey !== undefined) {
      clientCache.delete(firstKey);
    }
  }
  const client = createZulipClient({ baseUrl, email, apiKey, allowInsecureHttp });
  clientCache.set(key, client);
  return client;
}

function getCachedTarget(raw: string): ZulipTarget {
  const trimmed = raw.trim();
  const existing = targetCache.get(trimmed);
  if (existing) {
    // Move to end to maintain LRU order (re-insert as most recent)
    targetCache.delete(trimmed);
    targetCache.set(trimmed, existing);
    return existing;
  }
  // Parse and cache the result
  const cached = parseZulipTarget(trimmed);
  // Clean up old entries if cache is full (LRU eviction)
  if (targetCache.size >= MAX_TARGET_CACHE_SIZE) {
    const firstKey = targetCache.keys().next().value;
    if (firstKey !== undefined) {
      targetCache.delete(firstKey);
    }
  }
  targetCache.set(trimmed, cached);
  return cached;
}

function normalizeMessage(text: string, mediaUrl?: string): string {
  const trimmed = text.trim();
  const media = mediaUrl?.trim();
  return [trimmed, media].filter(Boolean).join("\n");
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}


async function writeTempFile(buffer: Buffer, filename: string): Promise<string> {
  // Stage uploads under the resolved data dir rather than os.tmpdir(), which
  // does not exist on Android and is wiped on container recreation.
  const dir = await fsPromises.mkdtemp(
    path.join(resolveZulipDataDir(getCore()), "zulip-upload-"),
  );
  const filePath = path.join(dir, filename);
  await fsPromises.writeFile(filePath, buffer);
  return filePath;
}

function parseZulipTarget(raw: string): ZulipTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Recipient is required for Zulip sends");
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("stream:")) {
    const rest = trimmed.slice("stream:".length).trim();
    if (!rest) {
      throw new Error("Stream name is required for Zulip sends");
    }
    const [stream, topic] = rest.split(/[:#/]/);
    return { kind: "stream", stream: stream.trim(), topic: topic?.trim() };
  }
  const parseUserList = (raw: string): string[] =>
    raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);

  if (lower.startsWith("user:") || lower.startsWith("dm:")) {
    const emails = parseUserList(trimmed.slice(trimmed.indexOf(":") + 1));
    if (emails.length === 0) {
      throw new Error("Email is required for Zulip direct messages");
    }
    return { kind: "user", emails };
  }
  if (lower.startsWith("zulip:")) {
    const emails = parseUserList(trimmed.slice("zulip:".length));
    if (emails.length === 0) {
      throw new Error("Email is required for Zulip direct messages");
    }
    return { kind: "user", emails };
  }
  if (trimmed.startsWith("@")) {
    const emails = parseUserList(trimmed.slice(1));
    if (emails.length === 0) {
      throw new Error("Email is required for Zulip direct messages");
    }
    return { kind: "user", emails };
  }
  if (trimmed.startsWith("#")) {
    const rest = trimmed.slice(1).trim();
    const [stream, topic] = rest.split(/[:#/]/);
    if (!stream) {
      throw new Error("Stream name is required for Zulip sends");
    }
    return { kind: "stream", stream: stream.trim(), topic: topic?.trim() };
  }
  if (trimmed.includes("@")) {
    return { kind: "user", emails: [trimmed] };
  }
  return { kind: "stream", stream: trimmed };
}

/**
 * Sends a message to a Zulip stream or user.
 * Security: This function implements "read-and-send" hardening by:
 * 1. Rejecting non-HTTP protocols for `mediaUrl` to prevent local file exfiltration.
 * 2. Downloading remote media to a controlled temporary file before uploading to Zulip.
 * 3. Only calling `uploadZulipFile` with paths to these verified temporary files.
 */
export async function sendMessageZulip(
  to: string,
  text: string,
  opts: ZulipSendOpts = {},
): Promise<ZulipSendResult> {
  const core = getCore();
  const cfg = core.config.current();
  const account = resolveZulipAccount({
    cfg,
    accountId: opts.accountId,
  });
  const apiKey = opts.apiKey?.trim() || account.apiKey?.trim();
  const email = opts.email?.trim() || account.email?.trim();
  if (!apiKey || !email) {
    throw new Error(
      `Zulip apiKey/email missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.apiKey/email or ZULIP_API_KEY/ZULIP_EMAIL for default).`,
    );
  }
  const baseUrl = normalizeZulipBaseUrl(opts.baseUrl ?? account.baseUrl, {
    allowInsecureHttp: account.allowInsecureHttp,
  });
  if (!baseUrl) {
    throw new Error(
      `Zulip url missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.url or ZULIP_URL for default).`,
    );
  }

  // ⚡ Optimization: Use cached client to avoid repeated Buffer encoding and allocations
  const client = getCachedClient(baseUrl, email, apiKey, account.allowInsecureHttp);
  // ⚡ Optimization: Use cached target parsing to avoid repeated string operations
  const target = getCachedTarget(to);

  const kind = opts.kind || (target.kind === "user" ? "dm" : "channel");
  const stream = target.kind === "stream" ? target.stream : undefined;
  const topic = target.kind === "stream" ? target.topic || opts.topic : undefined;

  const zulipLogger = core.logging?.getChildLogger?.({ module: "zulip" });

  zulipLogger?.info?.("zulip outbound attempt", {
    accountId: account.accountId,
    target: maskPII(to),
    kind,
    stream: stream ? maskPII(stream) : undefined,
    topic,
    sessionKey: opts.sessionKey,
    hasMedia: Boolean(opts.mediaUrl),
  });

  let message = text?.trim() ?? "";
  const rawMediaUrl = opts.mediaUrl?.trim();
  let mediaUrl = rawMediaUrl;
  let tempFilePath: string | undefined;
  let tempFileCleanup = false;

  if (mediaUrl) {
    const isZulipHosted = isHttpUrl(mediaUrl) && mediaUrl.startsWith(baseUrl);
    const isRemote = isHttpUrl(mediaUrl);

    if (isRemote && !isZulipHosted) {
      // Security: reject internal/private IPs to prevent SSRF via mediaUrl
      if (isInternalHost(mediaUrl)) {
        zulipLogger?.info?.("zulip outbound security warning: rejected internal mediaUrl", {
          accountId: account.accountId,
          mediaUrl: maskPII(mediaUrl),
        });
        mediaUrl = undefined;
      } else {
        const maxBytes = (cfg.agents?.defaults?.mediaMaxMb ?? 5) * 1024 * 1024;
        const fetchRemoteMedia = core.channel?.media?.fetchRemoteMedia;
        if (!fetchRemoteMedia) {
          // CLI processes have no host runtime and therefore no media fetcher.
          // Fail with something actionable instead of a TypeError (#285).
          throw new Error(
            "Remote media URLs require the OpenClaw gateway runtime. Send a local file path, or run the send through the gateway.",
          );
        }
        const fetched = await fetchRemoteMedia({
          url: mediaUrl,
          maxBytes,
        });
        const filename = (() => {
          try {
            return path.basename(new URL(mediaUrl).pathname) || "upload.bin";
          } catch {
            return "upload.bin";
          }
        })();
        if (core.channel.media?.saveMediaBuffer) {
          const saved = await core.channel.media.saveMediaBuffer(
            fetched.buffer,
            fetched.contentType ?? "application/octet-stream",
            "outbound",
            maxBytes,
            filename,
          );
          tempFilePath = saved.path;
        } else {
          tempFilePath = await writeTempFile(fetched.buffer, filename);
          tempFileCleanup = true;
        }
        const upload = await uploadZulipFile(client, tempFilePath);
        mediaUrl = upload.url;
        if (tempFileCleanup && tempFilePath) {
          await fsPromises.unlink(tempFilePath).catch(() => undefined);
          await fsPromises.rm(path.dirname(tempFilePath), { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } else if (!isRemote) {
      // Local path support (#268): attach files under the plugin data dir
      // (including the bot workspace) or the system tmpdir. uploadZulipFile
      // enforces the path allowlist + symlink/traversal safety, so arbitrary
      // paths (e.g. /etc/passwd) are still refused and dropped with a log.
      try {
        const localPath = mediaUrl.startsWith("file://")
          ? fileURLToPath(mediaUrl)
          : mediaUrl;
        const upload = await uploadZulipFile(client, localPath);
        mediaUrl = upload.url;
      } catch (err) {
        zulipLogger?.info?.("zulip outbound security warning: rejected local mediaUrl", {
          accountId: account.accountId,
          mediaUrl: maskPII(rawMediaUrl),
          error: String(err),
        });
        // A refused attachment is a security event, not a cosmetic log line:
        // record it durably with a masked name and the refusal reason (#340).
        auditMediaUploadBlocked({
          accountId: account.accountId,
          path: rawMediaUrl,
          reason: (err as { reason?: string })?.reason ?? "refused",
          source: "reply",
        });
        mediaUrl = undefined;
      }
    }
    message = normalizeMessage(message, mediaUrl);
  }

  if (message) {
    const tableMode = core.channel.text.resolveMarkdownTableMode({
      cfg,
      channel: "zulip",
      accountId: account.accountId,
    });
    message = core.channel.text.convertMarkdownTables(message, tableMode);
  }

  // Actionable refs (#295): validate `[[zulip_ref: …]]` markers and render them
  // as links only when the ref really exists. This is the safety net for every
  // send path (CLI, fallback auto-send, activity-trace posts); replies also run
  // it before chunking so a marker can never be split across messages. Best
  // effort: an unconfirmed ref becomes plain text and the send proceeds.
  if (message && account.config.renderRefs === true) {
    message = await renderZulipRefs(message, {
      enabled: true,
      log: (refLog, meta) => zulipLogger?.info?.(refLog, meta),
    });
  }

  if (!message) {
    throw new Error("Zulip message is empty");
  }

  // Outbound secret guard (see ./secret-guard.ts). The plugin is the last hop
  // before Zulip, so it refuses to transmit known host credentials even when an
  // agent was asked to paste them — an upload path allowlist cannot cover
  // read-and-type exfiltration. Every send path calls the same enforcement
  // (#334); this one is the reply dispatcher.
  enforceNoSecretLeak({
    text: message,
    cfg,
    accountId: account.accountId,
    apiKey: account.apiKey,
    enabled: account.config.blockSecretLeaks !== false,
    source: "reply",
    runtime: core,
    logger: zulipLogger,
  });

  let messageId = "unknown";

  if (target.kind === "user") {
    zulipLogger?.info?.("zulip api send private", {
      accountId: account.accountId,
      to: maskPII(target.emails.join(",")),
      contentLen: message.length,
    });
    try {
      const response = await sendZulipPrivateMessage(client, {
        to: target.emails,
        content: message,
      });
      messageId = response.id ? String(response.id) : "unknown";
      zulipLogger?.info?.("zulip api send private ok", {
        accountId: account.accountId,
        messageId,
      });
    } catch (err) {
      zulipLogger?.error?.("zulip api send private failed", {
        accountId: account.accountId,
        error: String(err),
      });
      throw err;
    }
  } else {
    const resolvedTopic = target.topic || opts.topic || DEFAULT_TOPIC;
    zulipLogger?.info?.("zulip api send stream", {
      accountId: account.accountId,
      stream: maskPII(target.stream),
      topic: resolvedTopic,
      contentLen: message.length,
    });
    try {
      const response = await sendZulipStreamMessage(client, {
        stream: target.stream,
        topic: resolvedTopic,
        content: message,
      });
      messageId = response.id ? String(response.id) : "unknown";
      zulipLogger?.info?.("zulip api send stream ok", {
        accountId: account.accountId,
        messageId,
      });
    } catch (err) {
      zulipLogger?.error?.("zulip api send stream failed", {
        accountId: account.accountId,
        error: String(err),
      });
      throw err;
    }
  }

  zulipLogger?.info?.("zulip outbound success", {
    accountId: account.accountId,
    messageId,
    target: maskPII(to),
    kind,
    stream: stream ? maskPII(stream) : undefined,
    topic: target.kind === "stream" ? target.topic || opts.topic || DEFAULT_TOPIC : undefined,
    sessionKey: opts.sessionKey,
  });

  core.channel.activity.record({
    channel: "zulip",
    accountId: account.accountId,
    direction: "outbound",
  });

  return {
    messageId,
    channelId: target.kind === "stream" ? target.stream : target.emails.join(","),
  };
}
