import type { ZulipClient, ZulipMessage } from "./client.js";
import { maskPII } from "./monitor-helpers.js";

/**
 * Reaction info from the Zulip API. The ZulipMessage type doesn't include
 * reactions by default, but the /messages endpoint returns them.
 */
interface MessageReaction {
  emoji_name: string;
  user?: { email: string; id: number };
  user_id?: number;
}

interface MessageWithReactions extends ZulipMessage {
  reactions?: MessageReaction[];
}

/**
 * How many interrupted turns one recovery pass may start.
 *
 * A crash window with many stale 👀 reactions would otherwise start that many
 * concurrent agent runs at once, on a host that just came back up (#347).
 */
export const RECOVERY_MAX_DISPATCH = 5;

/**
 * Recovers interrupted messages after a gateway restart.
 *
 * When the gateway restarts mid-flight, messages that were being processed
 * have a 👀 reaction from the bot but no ✅ or ⚠️ reaction and no response.
 * This function finds those messages and re-dispatches them.
 *
 * @returns The number of messages recovered.
 */
export async function recoverInterruptedMessages(params: {
  client: ZulipClient;
  botEmail: string;
  botUserId: string;
  botUsername: string;
  baseUrl: string;
  accountId: string;
  reactionStart: string;
  reactionSuccess: string;
  reactionError: string;
  logVerboseMessage: (msg: string) => void;
  logger?: { info?: (msg: string, data?: any) => void; error?: (msg: string, data?: any) => void };
  handleMessage: (message: ZulipMessage) => Promise<void>;
}): Promise<number> {
  const {
    client,
    botEmail,
    botUserId,
    accountId,
    reactionStart,
    reactionSuccess,
    reactionError,
    logVerboseMessage,
    logger,
    handleMessage,
  } = params;

  let recovered = 0;

  /**
   * Scans one narrow and re-dispatches what looks interrupted.
   *
   * `_recoveryBypassDedupe` is set on every dispatched message: the inbound
   * dedupe key (`accountId:messageId`) was almost certainly recorded when the
   * message first arrived, before the crash, so the normal duplicate gate would
   * drop the recovery. The key is still claimed (recorded) before dispatch, so
   * the live poll loop cannot hand the same message over a second time.
   */
  const recoverFromNarrow = async (operand: "private" | "mentioned"): Promise<void> => {
    const narrow = JSON.stringify([{ operator: "is", operand }]);
    const qs = new URLSearchParams({
      anchor: "newest",
      num_before: "50",
      num_after: "0",
      narrow,
    });

    const payload = await client.request<{
      messages?: MessageWithReactions[];
      result: string;
      msg?: string;
    }>(`/messages?${qs.toString()}`);

    if (payload.result !== "success" || !payload.messages) {
      logger?.info?.("zulip recovery: no messages to scan", { accountId, operand });
      return;
    }

    const messages = payload.messages;
    logger?.info?.("zulip recovery: scanning messages for stale reactions", {
      accountId,
      operand,
      messageCount: messages.length,
    });

    // Build a set of message IDs that have responses from the bot.
    const respondedIds = new Set<string>();
    for (const msg of messages) {
      const senderEmail = msg.sender_email || "";
      const senderId = String(msg.sender_id ?? "");
      if (senderEmail === botEmail || senderId === botUserId) {
        respondedIds.add(String(msg.id));
      }
    }

    for (const msg of messages) {
      if (recovered >= RECOVERY_MAX_DISPATCH) {
        logger?.info?.("zulip recovery: dispatch cap reached", {
          accountId,
          cap: RECOVERY_MAX_DISPATCH,
          skipped: messages.length - messages.indexOf(msg),
          operand,
        });
        return;
      }

      const messageId = String(msg.id ?? "");
      if (!messageId) continue;

      const senderEmail = msg.sender_email || "";
      const senderId = String(msg.sender_id ?? "");

      // Skip messages from the bot itself.
      if (senderEmail === botEmail || senderId === botUserId) continue;

      // Check if the bot has a 👀 reaction on this message.
      const reactions = msg.reactions ?? [];
      const hasStartReaction = reactions.some(
        (r) =>
          r.emoji_name === reactionStart &&
          (r.user?.email === botEmail || String(r.user?.id ?? r.user_id ?? "") === botUserId),
      );

      if (!hasStartReaction) continue;

      // Check if the bot has a ✅ or ⚠️ reaction (processing completed).
      const hasEndReaction = reactions.some(
        (r) =>
          (r.emoji_name === reactionSuccess || r.emoji_name === reactionError) &&
          (r.user?.email === botEmail || String(r.user?.id ?? r.user_id ?? "") === botUserId),
      );

      if (hasEndReaction) continue;

      // Check if there's a response from the bot after this message.
      const msgIndex = messages.indexOf(msg);
      const hasResponse = messages.slice(msgIndex + 1).some((m) => {
        const mSenderEmail = m.sender_email || "";
        const mSenderId = String(m.sender_id ?? "");
        return mSenderEmail === botEmail || mSenderId === botUserId;
      });

      if (hasResponse) continue;

      // This message was interrupted. Re-dispatch it.
      logger?.info?.("zulip recovery: re-dispatching interrupted message", {
        accountId,
        messageId,
        operand,
        senderEmail: maskPII(senderEmail),
        streamId: msg.stream_id ? String(msg.stream_id) : undefined,
        topic: msg.subject ? maskPII(String(msg.subject)) : undefined,
      });

      // A fresh session avoids reusing the dead one from the previous gateway
      // instance. The monitor appends a recovery suffix to the *resolved*
      // session key instead of hardcoding a DM-shaped key here: a recovered
      // stream mention must keep its stream/topic session shape, and the agent
      // id comes from the host's route, not from this module.
      (msg as any)._recoveryFreshSession = true;
      (msg as any)._recoveryBypassDedupe = true;

      logger?.info?.("zulip recovery: using a fresh session key", {
        accountId,
        messageId,
      });

      // Re-dispatch the message with a fresh session.
      await handleMessage(msg);
      recovered++;
    }
  };

  try {
    // DMs first, then addressed stream traffic (#347): a mention that arrived
    // during a restart must be answered too, and the scan preserves its
    // stream/topic because the message object already carries both.
    for (const operand of ["private", "mentioned"] as const) {
      try {
        await recoverFromNarrow(operand);
      } catch (err) {
        logger?.error?.("zulip recovery: pass failed", {
          accountId,
          operand,
          error: String(err),
        });
      }
    }

    logger?.info?.("zulip recovery: complete", {
      accountId,
      recovered,
    });
  } catch (err) {
    logger?.error?.("zulip recovery: failed", {
      accountId,
      error: String(err),
    });
  }

  return recovered;
}
