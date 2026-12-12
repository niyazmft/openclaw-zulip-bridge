import { readStringParam, readNumberParam, jsonResult } from "./actions-utils.js";
import {
  splitStreamTarget,
  readMessageId,
  readMessageContent,
  readBooleanParam,
  assertStringLength,
  MAX_STRING_LENGTH,
} from "./actions-utils.js";
import type { ZulipClient } from "./zulip/client.js";
import { redactOutboundText } from "./zulip/outbound-guard.js";
import { resolveZulipAccount } from "./zulip/accounts.js";
import { getZulipRuntime } from "./runtime.js";
import {
  fetchZulipMessages,
  fetchZulipSubscriptions,
  editZulipMessage,
  deleteZulipMessage,
  addZulipReaction,
  removeZulipReaction,
  updateZulipMessageFlag,
  searchZulipMessages,
} from "./zulip/client.js";

/**
 * Resolves the account for an action's config. Actions dispatched by the host
 * always carry `cfg`; the CLI fallback reads the runtime's current config.
 */
function resolveActionAccount(cfg: unknown, accountId?: string) {
  const runtimeCfg =
    cfg ??
    (() => {
      try {
        return getZulipRuntime().config?.current?.();
      } catch {
        return undefined;
      }
    })();
  try {
    return {
      account: resolveZulipAccount({
        cfg: (runtimeCfg ?? {}) as never,
        accountId,
      }),
      cfg: runtimeCfg,
    };
  } catch {
    return { account: undefined, cfg: runtimeCfg };
  }
}

/**
 * Read/search must not escape the configured post-receipt stream allowlist
 * (#381). The host's own conversation-read gate does not exist on the declared
 * floor host, so the plugin enforces its own scope.
 */
async function assertStreamInScope(
  client: ZulipClient,
  cfg: unknown,
  accountId: string | undefined,
  stream: string | undefined,
): Promise<void> {
  const { account, cfg: resolvedCfg } = resolveActionAccount(cfg, accountId);
  if (!account) {
    if (resolvedCfg === undefined) {
      // No config at all (a bare CLI fallback): nothing to scope against.
      return;
    }
    // A config was supplied but the account could not be resolved. Fail closed
    // rather than silently disabling the scope check (#381).
    throw new Error("Cannot verify Zulip stream scope: the account configuration is invalid.");
  }
  const configured = (account as { config?: { streams?: string[] } }).config?.streams;
  if (configured === undefined) return;
  if (configured.length === 0) {
    throw new Error("Zulip stream access is disabled by channels.zulip.streams = []");
  }
  if (configured.includes("*")) return;
  if (!stream) {
    throw new Error(
      "Zulip read/search requires a stream when channels.zulip.streams is restricted.",
    );
  }

  // The host publishes the numeric stream id as the conversation/channel id, so
  // `stream:42` / `channelId: "42"` is a legitimate target. Resolve it to a name
  // before comparing against the name allowlist (#381).
  let streamName = stream;
  if (/^\d+$/.test(stream)) {
    const subscriptions = await fetchZulipSubscriptions(client);
    const match = subscriptions.find(
      (subscription) => String(subscription.stream_id) === stream,
    );
    if (!match) {
      throw new Error(
        `Stream id ${stream} is not visible to the bot; refusing to read outside the allowlist.`,
      );
    }
    streamName = match.name;
  }

  if (!configured.includes(streamName)) {
    throw new Error(
      `Stream "${streamName}" is outside the configured channels.zulip.streams allowlist.`,
    );
  }
}

export async function handleReadAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  accountId?: string,
  cfg?: unknown,
) {
  const raw =
    readStringParam(params, "stream") ??
    readStringParam(params, "channelId") ??
    readStringParam(params, "to", { required: true });
  const target = splitStreamTarget(raw);
  await assertStreamInScope(client, cfg, accountId, target.stream);
  const limit = readNumberParam(params, "limit", { integer: true });
  const explicitTopic = readStringParam(params, "topic");
  const messages = await fetchZulipMessages(client, {
    stream: target.stream,
    topic: explicitTopic ?? target.topic,
    limit: limit ?? undefined,
  });
  return jsonResult({
    ok: true,
    stream: target.stream,
    ...(explicitTopic || target.topic ? { topic: explicitTopic ?? target.topic } : {}),
    messages,
  });
}

export async function handleEditAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  accountId?: string,
  cfg?: unknown,
) {
  const messageId = readMessageId(params);
  const content = readMessageContent(params);

  // An edit can rewrite any bot message, so it is a credential-exfiltration path
  // just like a send — but blocking would leave the old content in place, so it
  // redacts and proceeds (#343), matching what trace edits already do.
  const runtime = getZulipRuntime();
  const resolvedCfg =
    cfg ??
    (() => {
      try {
        return runtime.config?.current?.();
      } catch {
        return undefined;
      }
    })();
  let apiKey: string | undefined;
  try {
    apiKey = resolveZulipAccount({
      cfg: (resolvedCfg ?? {}) as never,
      accountId,
    }).apiKey;
  } catch {
    // Best effort: config + env values still redact.
  }
  const { text, redacted } = redactOutboundText({
    text: content,
    cfg: resolvedCfg,
    accountId,
    apiKey,
  });
  if (redacted > 0) {
    runtime.logging
      ?.getChildLogger?.({ module: "zulip" })
      ?.warn?.("zulip edit redacted credentials", { redacted });
  }

  await editZulipMessage(client, { messageId, content: text });
  return jsonResult({ ok: true, edited: messageId, redacted });
}

export async function handleDeleteAction(
  client: ZulipClient,
  params: Record<string, unknown>,
) {
  const confirm = readBooleanParam(params, "confirm", "confirmed", "acknowledge");
  if (confirm !== true) {
    throw new Error(
      "Message deletion requires confirm: true. " +
      "This action permanently removes the message from Zulip.",
    );
  }
  const messageId = readMessageId(params);
  await deleteZulipMessage(client, { messageId });
  return jsonResult({ ok: true, deleted: messageId });
}

export async function handleReactAction(
  client: ZulipClient,
  params: Record<string, unknown>,
) {
  const messageId = readMessageId(params);
  const emojiName =
    readStringParam(params, "emoji") ??
    readStringParam(params, "emojiName") ??
    readStringParam(params, "emoji_name");
  const emojiCode =
    readStringParam(params, "emojiCode") ?? readStringParam(params, "emoji_code");
  const reactionType =
    readStringParam(params, "reactionType") ?? readStringParam(params, "reaction_type");
  // JSON string/number booleans are common model output; the host passes
  // params through unchanged, so `"true"` must not silently take the add branch
  // (#381).
  const remove = readBooleanParam(params, "remove") === true;

  if (!emojiName && !remove) {
    throw new Error("Zulip react requires emoji name unless removing reactions.");
  }

  if (remove) {
    await removeZulipReaction(client, {
      messageId,
      emojiName: emojiName ?? undefined,
      emojiCode: emojiCode ?? undefined,
      reactionType: reactionType ?? undefined,
    });
    return jsonResult({ ok: true, removed: true, messageId, emoji: emojiName ?? null });
  }

  await addZulipReaction(client, {
    messageId,
    emojiName: emojiName ?? "",
    emojiCode: emojiCode ?? undefined,
    reactionType: reactionType ?? undefined,
  });
  return jsonResult({ ok: true, added: emojiName, messageId });
}

export async function handlePinAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  action: string,
) {
  const messageId = readMessageId(params);
  // The client validates the id strictly (digits only, safe integer). Passing
  // the string avoids `parseInt("123abc")` silently starring message 123.
  await updateZulipMessageFlag(client, {
    messageId,
    flag: "starred",
    op: action === "pin" ? "add" : "remove",
  });
  return jsonResult({
    ok: true,
    messageId,
    starred: action === "pin",
  });
}

export async function handleSearchAction(
  client: ZulipClient,
  params: Record<string, unknown>,
  accountId?: string,
  cfg?: unknown,
) {
  const query =
    readStringParam(params, "query") ??
    readStringParam(params, "text") ??
    readStringParam(params, "q", { required: true });
  assertStringLength(query, "query", MAX_STRING_LENGTH);
  const rawStream =
    readStringParam(params, "stream") ??
    readStringParam(params, "channelId") ??
    readStringParam(params, "to");
  const explicitTopic = readStringParam(params, "topic");
  const limit = readNumberParam(params, "limit", { integer: true });
  const target = rawStream ? splitStreamTarget(rawStream) : undefined;
  // A targetless search would search every stream the bot can see; reject it
  // when the configured allowlist is restrictive (#381).
  await assertStreamInScope(client, cfg, accountId, target?.stream);
  const messages = await searchZulipMessages(client, {
    query,
    stream: target?.stream,
    topic: explicitTopic ?? target?.topic,
    limit: limit ?? undefined,
  });
  return jsonResult({
    ok: true,
    query,
    ...(target?.stream ? { stream: target.stream } : {}),
    ...(explicitTopic || target?.topic ? { topic: explicitTopic ?? target?.topic } : {}),
    messages,
  });
}
