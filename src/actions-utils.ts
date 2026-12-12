import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { readStringParam, readNumberParam, jsonResult } from "openclaw/plugin-sdk/core";

// Re-export for other action files to avoid duplicate CJS require() calls
// that can cause "is not a function" errors in the bundled CJS build.
export { readStringParam, readNumberParam, jsonResult };
import { resolveZulipAccount } from "./zulip/accounts.js";
import type { ResolvedZulipAccount } from "./zulip/accounts.js";
import {
  createZulipClient,
  fetchZulipMemberInfo,
  normalizeZulipBaseUrl,
  zulipBaseUrlError,
} from "./zulip/client.js";
import type { ZulipClient } from "./zulip/client.js";
import { parseZulipTarget } from "./zulip/targets.js";

export const providerId = "zulip";
export const MAX_STRING_LENGTH = 10000;
const SAFE_REALM_SETTINGS = [
  "name",
  "description",
  "default_language",
  "notifications_stream_id",
  "signup_notifications_stream_id",
  "message_retention_days",
];

export type StreamTarget = {
  stream: string;
  topic?: string;
};

export type SendTarget =
  | { kind: "stream"; stream: string; topic: string }
  | { kind: "user"; emails: string[] };

export function resolveZulipClient(cfg: OpenClawConfig, accountId?: string | null) {
  const account = resolveZulipAccount({ cfg, accountId });
  const apiKey = account.apiKey?.trim();
  const email = account.email?.trim();
  if (!apiKey || !email) {
    throw new Error(
      `Zulip apiKey/email missing for account "${account.accountId}" (set channels.zulip.accounts.${account.accountId}.apiKey/email or ZULIP_API_KEY/ZULIP_EMAIL for default).`,
    );
  }
  const baseUrl = normalizeZulipBaseUrl(account.baseUrl, {
    allowInsecureHttp: account.allowInsecureHttp,
  });
  if (!baseUrl) {
    throw new Error(
      `Zulip url invalid for account "${account.accountId}": ${
        zulipBaseUrlError(account.baseUrl, {
          allowInsecureHttp: account.allowInsecureHttp,
        }) ?? `set channels.zulip.accounts.${account.accountId}.url or ZULIP_URL for default`
      }`,
    );
  }
  return {
    account,
    client: createZulipClient({
      baseUrl,
      apiKey,
      email,
      allowInsecureHttp: account.allowInsecureHttp,
    }),
  };
}

export function requireAdminActionsEnabled(account: ResolvedZulipAccount): void {
  if (!account.enableAdminActions) {
    throw new Error("Admin actions require enableAdminActions: true in Zulip config");
  }
}

export function splitStreamTarget(raw: string): StreamTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Stream is required for Zulip channel actions.");
  }

  // Prefixed targets use the shared grammar (#375). The canonical
  // `stream:NAME:TOPIC` form now parses correctly, and a topic containing ':',
  // '#' or '/' keeps every character after the first separator.
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("stream:") || trimmed.startsWith("#")) {
    const parsed = parseZulipTarget(trimmed);
    if (parsed.kind !== "stream") {
      throw new Error("Stream target expected for Zulip channel actions.");
    }
    assertStringLength(parsed.stream, "stream", MAX_STRING_LENGTH);
    if (parsed.topic) {
      assertStringLength(parsed.topic, "topic", MAX_STRING_LENGTH);
    }
    return { stream: parsed.stream, topic: parsed.topic };
  }

  // Bare input: keep the legacy `topic:` form, otherwise the whole string is
  // the stream name. A bare name containing ':' or '/' is not split.
  let stream = trimmed;
  let topic: string | undefined;
  const topicMatch = /(?:^|\s)topic:\s*(.+)$/i.exec(trimmed);
  if (topicMatch) {
    stream = trimmed.slice(0, topicMatch.index).trim();
    topic = topicMatch[1].trim();
  } else {
    // Legacy bare `stream/topic` shorthand. A bare stream *name* containing
    // '/' is ambiguous; the prefixed `stream:NAME` form is the unambiguous way
    // to address it.
    const sep = trimmed.indexOf("/");
    if (sep > -1) {
      stream = trimmed.slice(0, sep).trim();
      topic = trimmed.slice(sep + 1).trim();
    }
  }

  if (!stream) {
    throw new Error("Stream name is required for Zulip channel actions.");
  }

  assertStringLength(stream, "stream", MAX_STRING_LENGTH);
  if (topic) {
    assertStringLength(topic, "topic", MAX_STRING_LENGTH);
  }

  return { stream, topic: topic || undefined };
}

export function parseSendTarget(raw: string): SendTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Recipient is required for Zulip sends.");
  }

  const parsed = parseZulipTarget(trimmed);
  if (parsed.kind === "user") {
    for (const email of parsed.emails) {
      assertStringLength(email, "email", MAX_STRING_LENGTH);
    }
    return { kind: "user", emails: parsed.emails };
  }

  const stream = parsed.stream.trim();
  // A topic is optional in the hint (`stream:NAME[:topic]`); Zulip's stream
  // send needs one, so use the same default the send path uses.
  const topic = (parsed.topic ?? "general").trim();
  if (!stream) {
    throw new Error("Stream name is required for Zulip sends.");
  }
  assertStringLength(stream, "stream", MAX_STRING_LENGTH);
  assertStringLength(topic, "topic", MAX_STRING_LENGTH);
  return { kind: "stream", stream, topic };
}

export function assertStringLength(value: string, field: string, max = MAX_STRING_LENGTH): void {
  if (value.length > max) {
    throw new Error(`${field} must be ${max} characters or fewer.`);
  }
}

export function readMessageId(params: Record<string, unknown>): string {
  const messageId = readStringParam(params, "messageId") ?? readStringParam(params, "id");
  if (messageId) {
    return messageId;
  }
  const numericId =
    readNumberParam(params, "messageId", { integer: true }) ??
    readNumberParam(params, "id", { integer: true });
  if (typeof numericId === "number") {
    return String(numericId);
  }
  throw new Error("messageId is required for Zulip message actions.");
}

export function readMessageContent(params: Record<string, unknown>): string {
  const content =
    readStringParam(params, "message", { allowEmpty: true }) ??
    readStringParam(params, "text", { allowEmpty: true }) ??
    readStringParam(params, "content", { allowEmpty: true }) ??
    readStringParam(params, "newText", { allowEmpty: true });
  if (content === undefined) {
    throw new Error("message content is required for Zulip edit actions.");
  }
  assertStringLength(content, "message", MAX_STRING_LENGTH);
  return content;
}

export function readSendMessageContent(params: Record<string, unknown>): string {
  const content =
    readStringParam(params, "message", { allowEmpty: true }) ??
    readStringParam(params, "text", { allowEmpty: true }) ??
    readStringParam(params, "content", { allowEmpty: true }) ??
    readStringParam(params, "newText", { allowEmpty: true });
  if (content === undefined) {
    throw new Error("message content is required for Zulip sends.");
  }
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error("Zulip message is empty.");
  }
  assertStringLength(trimmed, "message", MAX_STRING_LENGTH);
  return trimmed;
}

const resolvedTopicPrefixes = ["✔", "✅"];

export function resolveTopicName(topic: string): { topic: string; alreadyResolved: boolean } {
  const trimmed = topic.trim();
  if (!trimmed) {
    return { topic: trimmed, alreadyResolved: false };
  }
  const alreadyResolved = resolvedTopicPrefixes.some((prefix) => trimmed.startsWith(prefix));
  if (alreadyResolved) {
    return { topic: trimmed, alreadyResolved: true };
  }
  return { topic: `✔ ${trimmed}`, alreadyResolved: false };
}

export function parseBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "n", "off"].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

export function readBooleanParam(params: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      const parsed = parseBooleanValue(params[key]);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }
  return undefined;
}

export function parseStringArrayParam(
  params: Record<string, unknown>,
  key: string,
): Array<string | number> | undefined {
  if (!Object.prototype.hasOwnProperty.call(params, key)) {
    return undefined;
  }
  const raw = params[key];
  if (Array.isArray(raw)) {
    return raw as Array<string | number>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return [];
    }
    return trimmed
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (typeof raw === "number") {
    return [raw];
  }
  return undefined;
}

export function readStreamId(params: Record<string, unknown>): string {
  const streamId =
    readStringParam(params, "streamId") ??
    readStringParam(params, "channelId") ??
    readStringParam(params, "id");
  if (streamId) {
    return streamId;
  }
  const numericId =
    readNumberParam(params, "streamId", { integer: true }) ??
    readNumberParam(params, "channelId", { integer: true }) ??
    readNumberParam(params, "id", { integer: true });
  if (typeof numericId === "number") {
    return String(numericId);
  }
  throw new Error("streamId is required for Zulip channel actions.");
}


export function readRealmUpdateParams(
  params: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const raw = params.settings ?? params.realm ?? params.updates ?? params.update;
  if (raw === undefined) {
    throw new Error("settings are required to update Zulip organization settings.");
  }
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("settings must be a JSON object or key/value map.");
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("settings must be a key/value object to update Zulip organization settings.");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error("settings must include at least one field to update.");
  }
  const updates: Record<string, string | number | boolean> = {};
  for (const [key, value] of entries) {
    if (!SAFE_REALM_SETTINGS.includes(key)) {
      throw new Error(`Unsupported organization setting: ${key}.`);
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      if (typeof value === "string") {
        assertStringLength(value, key, MAX_STRING_LENGTH);
      }
      updates[key] = value;
      continue;
    }
    throw new Error(`Unsupported setting value for ${key}; expected string, number, or boolean.`);
  }
  return updates;
}
