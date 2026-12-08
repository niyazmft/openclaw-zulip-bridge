// `channel-reply-pipeline` is gone from the host's exports map in 2026.10.6; the helper
// now lives on `channel-outbound` (present on 2026.7.1 .. 2026.10.6). See #324.
import { createTypingCallbacks } from "openclaw/plugin-sdk/channel-outbound";
import { logTypingFailure } from "openclaw/plugin-sdk/channel-feedback";
import { sendZulipTyping, editZulipMessage } from "./client.js";
import { sendMessageZulip } from "./send.js";
import { addReactionSafe } from "./reactions.js";
import { formatZulipLog, maskPII } from "./monitor-helpers.js";
import { extractZulipTopicDirective } from "./text-utils.js";
import { readLatestAssistantTexts } from "./fallback-reader.js";
import {
  formatTraceDuration,
  type ActivityTrace,
  type ActivityTraceManager,
} from "./activity-trace.js";
import { renderZulipRefs } from "./refs.js";
import {
  isReplyPayloadNonTerminalToolErrorWarning,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";

/** Truncates text to a maximum length, appending an ellipsis if truncated. */
function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0 || text.length <= maxLength) return text;
  const ellipsis = "\n\n[...message truncated]";
  const maxContentLength = maxLength - ellipsis.length;
  if (maxContentLength <= 0) return text.slice(0, maxLength);
  return text.slice(0, maxContentLength) + ellipsis;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");
}

/**
 * Decides whether a reply payload must NOT be sent to Zulip.
 *
 * Zulip has no transient/status surface, so host-generated runtime notices
 * (compaction, fallback, status) are suppressed during agent runs — on native
 * channels they render as transient indicators, here they would only be noise
 * (#273, #247).
 *
 * Command turns are the exception. The host answers a control command with a
 * payload marked `isStatusNotice` (e.g. `/new` → "New session started."), and
 * that notice *is* the reply. Suppressing it left every slash command with no
 * response at all, while the plugin reported "no reply sent" — which was wrong:
 * there was a reply, we discarded it.
 */
export function shouldSkipPayload(
  payload: Partial<ReplyPayload> | undefined,
  opts: { isCommandTurn?: boolean } = {},
): string | null {
  if (isReplyPayloadNonTerminalToolErrorWarning(payload)) {
    return "non-terminal tool error warning";
  }
  if (payload?.isCompactionNotice === true) return "compaction notice";
  if (payload?.isFallbackNotice === true) return "fallback notice";
  if (payload?.isStatusNotice === true && opts.isCommandTurn !== true) return "status notice";
  return null;
}

/**
 * Handles the reply dispatching logic for a Zulip message.
 */
export async function dispatchZulipReply(params: {
  core: any;
  cfg: any;
  account: any;
  route: any;
  client: any;
  ctxPayload: any;
  isDM: boolean;
  senderId: string;
  senderNumericId: number;
  streamId: string;
  topic: string | undefined;
  messageId: string;
  botUsername: string;
  onModelSelected: any;
  prefixOptions: any;
  tableMode: any;
  textLimit: number;
  to: string;
  statusSink?: (patch: any) => void;
  logVerboseMessage: (msg: string) => void;
  placeholderMessageIdPromise?: Promise<string | undefined>;
  maxMessageLength?: number;
  /**
   * Activity-trace manager for this account (#301). Present only when
   * `activityTrace` is enabled, so the trace is opt-in and costs nothing when off.
   */
  traceManager?: ActivityTraceManager;
  /** Human label for the work item shown in the trace header. */
  traceTitle?: string;
  /** One `context:` line describing the turn's harvested context (#352). */
  contextLine?: string;
  /** Monitor abort signal, so a cancelled run finalizes its trace. */
  abortSignal?: AbortSignal;
  /**
   * True when this dispatch is an authorised control command (`/new`, `/status`,
   * `/help`, … — anything the host detects via `hasControlCommand`).
   *
   * Command replies arrive marked as status notices, which the deliver path
   * suppresses for agent runs, so the deliver path has to know. Keying off the
   * host's detection rather than a command list means every command is covered,
   * including ones a future host version or another plugin adds.
   */
  isCommandTurn?: boolean;
  /** Audit hook: the deliver callback dropped a payload (`shouldSkipPayload`). */
  onDeliverSkipped?: (info: { reason: string; textLen: number; isCommandTurn: boolean }) => void;
  /** Audit hook: the run finished having delivered nothing (the "no reply sent" case). */
  onDeliverEmpty?: (info: { elapsedMs: number; isCommandTurn: boolean }) => void;
  /**
   * Audit hook: a payload actually arrived from the host on a command turn.
   * This is what separates "the host never answered our channel" from "we
   * discarded what it answered" — indistinguishable otherwise, since plugin
   * logs do not surface on every host.
   */
  onDeliverPayload?: (info: {
    isStatusNotice: boolean;
    isCompactionNotice: boolean;
    isFallbackNotice: boolean;
    isError: boolean;
    textLen: number;
  }) => void;
  /**
   * Audit hook: the runner had to rescue the turn through the auto-send fallback
   * (the agent finished with assistant text but never called the messaging tool).
   *
   * Without this the rescue is recorded as "delivered" but leaves no evidence it was
   * the fallback rather than a normal host delivery — and it suppresses
   * `onDeliverEmpty` (correctly, something was sent), so previously the whole event
   * was invisible (#326, cause 4).
   */
  onDeliverFallback?: (info: { textLen: number; chunks: number; isCommandTurn: boolean }) => void;
  /**
   * Audit hook: the run ended in an error (or was cancelled) instead of delivering.
   *
   * Without this, a failed run is the last way to get `dispatch_turn` and then
   * silence: `deliver_payload`/`deliver_fallback` never fire (nothing was sent),
   * `deliver_empty` deliberately skips errors, and the error itself goes to a host
   * logger that does not reach the log file on every host. Observed on
   * `lab-openclaw` as `SessionWorkStartInvalidatedError` — the audit file showed an
   * inbound message and then nothing at all (#326).
   */
  onDispatchError?: (info: {
    error: string;
    elapsedMs: number;
    cancelled: boolean;
    isCommandTurn: boolean;
  }) => void;
  /** Test seam: override the trajectory reader used by the auto-send fallback. */
  fallbackReader?: typeof readLatestAssistantTexts;
  /** Test seam: override the channel sender so tests never touch the network. */
  sendText?: typeof sendMessageZulip;
}): Promise<{ dispatchError: unknown; deliveredAny: boolean; cancelled: boolean }> {
  const {
    core,
    cfg,
    account,
    route,
    client,
    ctxPayload,
    isDM,
    senderId,
    senderNumericId,
    streamId,
    topic,
    messageId,
    onModelSelected,
    prefixOptions,
    tableMode,
    textLimit,
    to,
    statusSink,
    logVerboseMessage,
    placeholderMessageIdPromise,
    maxMessageLength,
    traceManager,
    traceTitle,
    contextLine,
    abortSignal,
    isCommandTurn,
    onDeliverSkipped,
    onDeliverEmpty,
    onDeliverPayload,
    onDeliverFallback,
    onDispatchError,
    fallbackReader,
    sendText: sendTextOverride,
  } = params;

  const sendText = sendTextOverride ?? sendMessageZulip;

  const typingParams = isDM
    ? { op: "start" as const, type: "direct" as const, to: [senderNumericId] }
    : streamId
      ? { op: "start" as const, type: "stream" as const, streamId: Number(streamId), topic }
      : null;

  const typingCallbacks = createTypingCallbacks({
    start: async () => {
      if (typingParams) {
        core.logging?.getChildLogger?.({ module: "zulip" })?.info?.("zulip typing start", {
          accountId: account.accountId,
          messageId,
          target: maskPII(isDM ? String(senderNumericId) : `stream:${streamId}:${topic}`),
        });
        await sendZulipTyping(client, typingParams);
      }
    },
    stop: async () => {
      if (typingParams) {
        core.logging?.getChildLogger?.({ module: "zulip" })?.info?.("zulip typing stop", {
          accountId: account.accountId,
          messageId,
          target: maskPII(isDM ? String(senderNumericId) : `stream:${streamId}:${topic}`),
        });
        await sendZulipTyping(client, { ...typingParams, op: "stop" });
      }
    },
    onStartError: (err) => {
      logTypingFailure({
        log: logVerboseMessage,
        channel: "zulip",
        target: maskPII(isDM ? senderId : `stream:${streamId}:${topic}`),
        error: err,
      });
    },
    onStopError: (err) => {
      logTypingFailure({
        log: logVerboseMessage,
        channel: "zulip",
        target: maskPII(isDM ? senderId : `stream:${streamId}:${topic}`),
        error: err,
      });
    },
  });

  let deliveredAny = false;
  let placeholderMessageId: string | undefined;
  let placeholderConsumed = false;
  let typingStopped = false;

  const { dispatcher, replyOptions, markDispatchIdle } =
    core.channel.reply.createReplyDispatcherWithTyping({
      ...prefixOptions,
      humanDelay: 0,
      typingCallbacks,
      deliver: async (payload: ReplyPayload) => {
        const zLogger = core.logging?.getChildLogger?.({ module: "zulip" });

        // Suppress host-generated transient notices so they do not leak into
        // Zulip as plain chat messages (#273, #247):
        // - Non-terminal tool-error warnings (e.g. "Exec failed: ..." chains)
        //   are marked by the SDK; the final reply always follows.
        // - Compaction / fallback / status notices are runtime-internal and
        //   rendered as transient indicators on native channels. Zulip has
        //   no transient surface, so they would only be noise.
        // Agent-run failure messages (payload.isError) are deliberately
        // user-facing and are still delivered.
        // What actually arrived, for **every** delivered payload — not just command
        // turns. Gating this on `isCommandTurn` (a leftover from when the audit was
        // command-scoped) left the ordinary dispatcher delivery unaudited, which is
        // the single most common outcome in the channel: a normal reply then produced
        // no outbound record at all, while a *dropped* one produced `deliver_skipped`.
        // That asymmetry is what made a working reply look like silence (#326).
        onDeliverPayload?.({
          isStatusNotice: payload.isStatusNotice === true,
          isCompactionNotice: payload.isCompactionNotice === true,
          isFallbackNotice: payload.isFallbackNotice === true,
          isError: (payload as { isError?: boolean }).isError === true,
          textLen: (payload.text ?? "").length,
        });
        const skipReason = shouldSkipPayload(payload, { isCommandTurn });
        if (skipReason) {
          zLogger?.info?.("zulip deliver skipped", {
            accountId: account.accountId,
            messageId,
            reason: skipReason,
            isCommandTurn: isCommandTurn === true,
            textLen: (payload.text ?? "").length,
          });
          // Plugin logs do not surface on every host, so record the drop where it
          // can actually be inspected (see AGENTS.md, "verify in the field").
          onDeliverSkipped?.({
            reason: skipReason,
            textLen: (payload.text ?? "").length,
            isCommandTurn: isCommandTurn === true,
          });
          return;
        }

        deliveredAny = true;
        zLogger?.info?.("zulip deliver callback fired", {
          accountId: account.accountId,
          messageId,
          textLen: (payload.text ?? "").length,
          hasMedia: Boolean(payload.mediaUrl || payload.mediaUrls?.length),
        });
        try {
          // delivered so the user does not see "bot is typing" after the reply
          // is already visible. This is best-effort and idempotent.
          if (!typingStopped) {
            typingStopped = true;
            // onIdle() is synchronous (returns void) in the 2026.9.1 SDK
            typingCallbacks.onIdle?.();
          }
          if (!placeholderConsumed) {
            placeholderConsumed = true;
            if (placeholderMessageIdPromise) {
              try {
                placeholderMessageId = await placeholderMessageIdPromise;
              } catch (err) {
                logVerboseMessage(
                  `zulip placeholder promise rejected: ${String(err)}; falling back to new message`,
                );
              }
            }
          }
          const mediaUrls = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
          const rawText = core.channel.text.convertMarkdownTables(payload.text ?? "", tableMode);
          // Refs (#295) are rendered before chunking so a `[[zulip_ref: …]]`
          // marker can never be split across two Zulip messages.
          const renderedText = await renderZulipRefs(rawText, {
            enabled: account.config.renderRefs === true,
            log: (refLog, meta) => zLogger?.info?.(refLog, meta),
          });
          const { text: extractedText, topic: topicOverride } = extractZulipTopicDirective(renderedText);
          const text =
            maxMessageLength != null && maxMessageLength > 0
              ? truncateText(extractedText, maxMessageLength)
              : extractedText;
          const resolvedTopic = topicOverride ? topicOverride.slice(0, 60) : topic;
          zLogger?.info?.("zulip deliver before send", {
            accountId: account.accountId,
            messageId,
            textLen: text?.length ?? 0,
            rawTextLen: rawText?.length ?? 0,
            mediaUrlsCount: mediaUrls.length,
          });
          if (mediaUrls.length === 0) {
            const chunkMode = core.channel.text.resolveChunkMode(cfg, "zulip", account.accountId);
            const chunks = core.channel.text.chunkMarkdownTextWithMode(text, textLimit, chunkMode);
            const nonEmptyChunks = (chunks.length > 0 ? chunks : [text]).filter(Boolean);
            zLogger?.info?.("zulip deliver chunks ready", {
              accountId: account.accountId,
              messageId,
              chunksCount: chunks.length,
              nonEmptyCount: nonEmptyChunks.length,
              textLen: text?.length ?? 0,
            });
            for (let idx = 0; idx < nonEmptyChunks.length; idx++) {
              const chunk = nonEmptyChunks[idx];
              zLogger?.info?.("zulip deliver sending chunk", {
                accountId: account.accountId,
                messageId,
                chunkIdx: idx,
                chunkLen: chunk?.length ?? 0,
                totalChunks: nonEmptyChunks.length,
                usePlaceholder: Boolean(placeholderMessageId),
                target: maskPII(to),
              });
              // UX: Edit the placeholder message for the first chunk, then send new messages for the rest.
              if (placeholderMessageId) {
                try {
                  await editZulipMessage(client, {
                    messageId: placeholderMessageId,
                    content: chunk,
                  });
                  zLogger?.info?.("zulip deliver placeholder edit ok", {
                    accountId: account.accountId,
                    messageId,
                    chunkIdx: idx,
                  });
                } catch (err) {
                  logVerboseMessage(
                    `zulip placeholder edit failed: ${String(err)}; falling back to new message`,
                  );
                  await sendText(to, chunk, {
                    accountId: account.accountId,
                    topic: resolvedTopic,
                  });
                  zLogger?.info?.("zulip deliver fallback send ok", {
                    accountId: account.accountId,
                    messageId,
                    chunkIdx: idx,
                  });
                }
              } else {
                await sendText(to, chunk, {
                  accountId: account.accountId,
                  topic: resolvedTopic,
                });
                zLogger?.info?.("zulip deliver send ok", {
                  accountId: account.accountId,
                  messageId,
                  chunkIdx: idx,
                });
              }
            }
          } else {
            let first = true;
            for (const mediaUrl of mediaUrls) {
              const caption = first ? text : "";
              first = false;
            if (placeholderMessageId) {
              try {
                await editZulipMessage(client, {
                  messageId: placeholderMessageId,
                  content: caption,
                });
              } catch (err) {
                logVerboseMessage(
                  `zulip placeholder edit failed: ${String(err)}; falling back to new message`,
                );
                await sendText(to, caption, {
                  accountId: account.accountId,
                  mediaUrl,
                  topic: resolvedTopic,
                });
              }
            } else {
              await sendText(to, caption, {
                accountId: account.accountId,
                mediaUrl,
                topic: resolvedTopic,
              });
            }
          }
        }
        statusSink?.({ lastOutboundAt: Date.now() });
      } catch (deliverErr) {
        zLogger?.error?.("zulip deliver error", {
          accountId: account.accountId,
          messageId,
          error: String(deliverErr),
        });
      }
    },
      onError: (err: unknown) => {
        core.error?.(`zulip reply failed: ${String(err)}`);
        if (!typingStopped) {
          typingStopped = true;
          // onIdle() is synchronous (returns void) in the 2026.9.1 SDK
          typingCallbacks.onIdle?.();
        }
      },
    });

  let dispatchError: unknown;
  let cancelled = false;
  const dispatchStartTime = new Date().toISOString();
  const dispatchStartMs = Date.now();

  // Activity trace (#301): one bot-owned message per work item, posted when the
  // run starts and finalized on success, error and abort. Started here — the
  // run boundary — and never awaited: a ~600ms Zulip round-trip must not delay
  // the agent, and a trace failure must never turn a reply into a failed
  // dispatch. The target is derived from the same `to`/`topic` pair the reply
  // uses, so a trace can never land in a different topic than the reply.
  let trace: ActivityTrace | undefined;
  if (traceManager) {
    try {
      trace = traceManager.start({
        title: traceTitle ?? (isDM ? "direct message" : topic ?? "work item"),
        target: { to, topic, accountId: account.accountId },
        sessionKey: ctxPayload?.SessionKey ?? route?.sessionKey ?? route?.mainSessionKey,
        contextLine,
      });
    } catch (err) {
      logVerboseMessage(`zulip activity trace start failed: ${String(err)}`);
    }
  }
  const zLogger = core.logging?.getChildLogger?.({ module: "zulip" });
  zLogger?.info?.("zulip dispatch start", {
    accountId: account.accountId,
    messageId,
    sessionKey: route?.sessionKey ?? route?.mainSessionKey,
    bodyLen: ctxPayload?.Body?.length ?? 0,
    rawBodyLen: ctxPayload?.RawBody?.length ?? 0,
  });
  try {
    await core.channel.reply.dispatchReplyFromConfig({
      ctx: ctxPayload,
      cfg,
      dispatcher,
      replyOptions: {
        ...replyOptions,
        disableBlockStreaming:
          typeof account.blockStreaming === "boolean" ? !account.blockStreaming : undefined,
        onModelSelected,
      },
    });
    const elapsedMs = Date.now() - dispatchStartMs;
    zLogger?.info?.("zulip dispatch completed", {
      accountId: account.accountId,
      messageId,
      elapsedMs,
      deliveredAny,
    });
  } catch (err) {
    dispatchError = err;
    core.error?.(
      formatZulipLog("zulip reply failed", {
        accountId: account.accountId,
        messageId,
        senderId: maskPII(senderId),
        error: String(err),
      }),
    );
  } finally {
    if (!deliveredAny && !dispatchError) {
      // Fallback path: the agent ended its turn with assistant text but
      // never invoked the messaging tool. This is a common failure mode
      // for local OSS models without strong structured-tool-call training.
      // Pull the assistantTexts off the just-flushed trajectory and send
      // them through the channel so the user gets a reply.
      const autoSend = account.autoSendOnMissingTool ?? true;
      if (autoSend) {
        try {
          const dataDir = (core as any).paths?.dataDir as string | undefined;
          const sessionKey: string | undefined = route?.sessionKey ?? route?.mainSessionKey;
          if (sessionKey && route?.agentId) {
            logVerboseMessage(
              `[zulip-fallback] triggering fallback reader startTime=${dispatchStartTime} sessionKey=${sessionKey}`,
            );
            const readFallbackTexts = fallbackReader ?? readLatestAssistantTexts;
            const texts = await readFallbackTexts({
              dataDir,
              agentId: route.agentId,
              sessionKey,
              startTime: dispatchStartTime,
              log: logVerboseMessage,
            });
            if (texts && texts.length > 0) {
              const text = texts.join("\n\n");
              zLogger?.info?.("zulip auto-send fallback engaged", {
                accountId: account.accountId,
                sessionKey,
                textLen: text.length,
              });
              const { text: cleanText, topic: topicOverride } =
                extractZulipTopicDirective(
                  await renderZulipRefs(text, {
                    enabled: account.config.renderRefs === true,
                    log: (refLog, meta) => zLogger?.info?.(refLog, meta),
                  }),
                );
              const resolvedTopic = topicOverride
                ? topicOverride.slice(0, 60)
                : topic;
              const truncatedText =
                maxMessageLength != null && maxMessageLength > 0
                  ? truncateText(cleanText, maxMessageLength)
                  : cleanText;
              const chunkMode = core.channel.text.resolveChunkMode(
                cfg,
                "zulip",
                account.accountId,
              );
              const chunks = core.channel.text.chunkMarkdownTextWithMode(
                truncatedText,
                textLimit,
                chunkMode,
              );
              const sentChunks = chunks.length > 0 ? chunks : [truncatedText];
              let sent = 0;
              for (const chunk of sentChunks) {
                if (!chunk) continue;
                await sendText(to, chunk, {
                  accountId: account.accountId,
                  topic: resolvedTopic,
                });
                sent += 1;
              }
              deliveredAny = true;
              // Record the rescue itself: it sets `deliveredAny`, which suppresses
              // `deliver_empty`, so without this event the fallback path is
              // completely silent in the audit log (#326, cause 4).
              onDeliverFallback?.({
                textLen: truncatedText.length,
                chunks: sent,
                isCommandTurn: isCommandTurn === true,
              });
              statusSink?.({ lastOutboundAt: Date.now() });
              // UX: Signal that the reply was auto-sent via fallback
              await addReactionSafe({
                client,
                messageId,
                emojiName: "robot",
                reactionsEnabled: account.config.reactions?.enabled !== false,
                logVerbose: logVerboseMessage,
              });
            }
          }
        } catch (fbErr) {
          core.error?.(
            formatZulipLog("zulip auto-send fallback failed", {
              accountId: account.accountId,
              error: String(fbErr),
            }),
          );
        }
      }
    }
    // A run that produced nothing is otherwise invisible: no deliver callback fired,
    // so there is no `deliver_payload`, and the trace edit is the only evidence — which
    // reads the same whether the host genuinely said nothing or we discarded what it
    // said. Emit it *outside* the trace guard: the audit log is the durable surface on
    // hosts where plugin logs are swallowed, and it must not depend on `activityTrace`
    // being enabled (default off), or the two states stay indistinguishable (#326).
    cancelled = abortSignal?.aborted === true || isAbortError(dispatchError);
    const elapsedMs = Date.now() - dispatchStartMs;
    if (!cancelled && !dispatchError && !deliveredAny) {
      onDeliverEmpty?.({ elapsedMs, isCommandTurn: isCommandTurn === true });
    }
    if (dispatchError) {
      // Recorded here rather than in the catch so the audit sees one terminal event
      // per dispatch, and so the abort/error distinction is the same one the trace uses.
      onDispatchError?.({
        error: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
        elapsedMs,
        cancelled,
        isCommandTurn: isCommandTurn === true,
      });
    }
    if (trace) {
      // Finalize on success, error *and* abort — a trace must never be left
      // permanently "in progress", and a run that produced no reply still shows
      // in the room that it happened.
      try {
        const status = cancelled ? "cancelled" : dispatchError ? "failed" : "done";
        const elapsed = formatTraceDuration(elapsedMs) ?? `${elapsedMs}ms`;
        const summary = cancelled
          ? "run cancelled"
          : dispatchError
            ? `run failed after ${elapsed}`
            : deliveredAny
              ? `run finished in ${elapsed}`
              : `run finished in ${elapsed} — no reply sent`;
        trace.finish({ status, summary });
        // Best-effort: the final edit lands in the background. Awaiting it would
        // add a Zulip round-trip to every dispatch.
        void trace.settle().catch(() => undefined);
      } catch (err) {
        logVerboseMessage(`zulip activity trace finish failed: ${String(err)}`);
      }
    }
    markDispatchIdle();
  }

  // The caller needs the outcome, not just the error: a run that delivered
  // nothing is otherwise indistinguishable from being ignored in the room (#345).
  return { dispatchError, deliveredAny, cancelled };
}
