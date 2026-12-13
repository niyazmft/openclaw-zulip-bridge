import type { OpenClawConfig, ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-core";
import { logInboundDrop, formatInboundEnvelope } from "openclaw/plugin-sdk/channel-inbound";
// Host 2026.10.6 dropped `plugin-sdk/command-auth` and `plugin-sdk/channel-reply-pipeline`
// from its exports map, which made the whole plugin fail to load (the host rejects an
// unresolvable subpath at link time). `command-auth-native` and `channel-outbound` are the
// current homes for these helpers and exist across 2026.7.1 .. 2026.10.6. See #324.
import { resolveControlCommandGate } from "openclaw/plugin-sdk/command-auth-native";
import { createReplyPrefixOptions } from "openclaw/plugin-sdk/channel-outbound";
import { resolveChannelMediaMaxBytes } from "openclaw/plugin-sdk/media-runtime";
import {
  deriveInboundMessageHookContext,
  fireAndForgetBoundedHook,
  toPluginMessageContext,
  toPluginMessageReceivedEvent,
} from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { getZulipRuntime } from "../runtime.js";
import {
  editZulipMessage,
  fetchZulipMessage,
  fetchZulipSubscriptions,
  fetchZulipUser,
  registerZulipQueue,
  resolveZulipQueueRegistrationKey,
  updateZulipMessageFlag,
  type ZulipMessage,
} from "./client.js";
import {
  formatInboundFromLabel,
  resolveThreadSessionKeys,
  formatZulipLog,
  maskPII,
  delay,
  combineAbortSignals,
  isMonitoredStream,
  trackConversationMetadata,
  pruneMapBySize,
  MAX_TRACKED_SENDERS,
} from "./monitor-helpers.js";
import { ZulipDedupeStore } from "./dedupe-store.js";
import { readAllowFromStore } from "./allowlist-store.js";
import { startSessionArchiveRepair } from "./session-archive-repair.js";
import { sendMessageZulip } from "./send.js";
import {
  decidePolicy,
  isChannelCommandAuthorized,
  oncharGateDrops,
  resolveEffectiveAllowlists,
  shouldEngageTopic,
  SOFT_GATE_MARKER,
} from "./policy.js";
import { resolveStreamChatmode, resolveStreamOverrides } from "./stream-overrides.js";
import { resolveDmConversationId, resolveDmRecipients } from "./dm-recipients.js";
import {
  resolveEngagementConfig,
  TopicEngagementStore,
  engagementKey,
  isBotSender,
  isStopPhrase,
} from "./engagement.js";
import { createSenderRateLimiter } from "./rate-limit.js";
import { ZulipQueueManager } from "./queue-manager.js";
import { extractZulipUploadUrls, normalizeZulipEmojiName } from "./uploads.js";
import {
  stripHtmlToText,
  normalizeMention,
  resolveOncharPrefixes,
  stripOncharPrefix,
  createBotMentionRegex,
} from "./text-utils.js";
import {
  isSenderAllowed,
  normalizeAllowList,
} from "./auth.js";
import { downloadAttachments } from "./media-utils.js";
import { addReactionSafe, removeReactionSafe } from "./reactions.js";
import { initializeZulipMonitor } from "./bootstrap.js";
import { pollOnce } from "./polling.js";
import { dispatchZulipReply } from "./reply-handler.js";
import {
  harvestTopicHistory,
  harvestContextLine,
  resolveHistoryContextConfig,
  shouldHarvestHistory,
} from "./history-context.js";
import {
  buildReactionTriggerMessage,
  findUnsubscribedStreams,
  isEligibleTargetMessage,
  matchReactionTrigger,
  reactionDedupeKey,
  resolveReactionTriggerConfig,
  type ZulipReactionEvent,
} from "./reaction-triggers.js";
import { SessionDispatchQueue, resolveSessionQueueConfig } from "./session-queue.js";
import { topicLockKey, withTopicLock } from "./topic-lock.js";
import {
  ActivityTraceManager,
  createZulipTraceIo,
  registerActivityTraceManager,
  resolveActivityTraceConfig,
  unregisterActivityTraceManager,
} from "./activity-trace.js";
import { getAuditLogger } from "./audit-log.js";
import { resolveZulipDataDir, resolveZulipStatePath } from "./data-dir.js";

export type MonitorZulipOpts = {
  apiKey?: string;
  email?: string;
  baseUrl?: string;
  accountId?: string;
  config?: OpenClawConfig;
  runtime?: any;
  abortSignal?: AbortSignal;
  statusSink?: (patch: Partial<ChannelAccountSnapshot>) => void;
};

const RECENT_MESSAGE_TTL_MS = 5 * 60_000;
const RECENT_MESSAGE_MAX = 2000;
const DEFAULT_TOPIC = "general";

/**
 * One monitor per account per data dir, enforced in-process (#372).
 *
 * The installed host normally aborts the previous lifetime before a restart,
 * but the plugin must not depend on that: two monitors for one account each
 * load their own dedupe store (neither sees the other's live keys) and share
 * the activity-trace registry, so a duplicate start means double replies or a
 * clobbered trace. A new start aborts the previous one and waits briefly.
 */
type ActiveMonitor = { controller: AbortController; done: Promise<void> };
const activeMonitors = new Map<string, ActiveMonitor>();
const MONITOR_HANDOFF_TIMEOUT_MS = 5_000;

export async function monitorZulipProvider(opts: MonitorZulipOpts = {}): Promise<void> {
  const core = getZulipRuntime();
  core.log?.(formatZulipLog("zulip monitor starting", { accountId: opts.accountId }));

  // Initialize logger early so it's available in catch/finally blocks
  const logger = core.logging?.getChildLogger
    ? core.logging.getChildLogger({ module: "zulip" })
    : null;

  // Resolve the data directory once (shared by dedupe, queue and audit — see
  // ./data-dir.ts). On hosts that do not expose paths.dataDir this is
  // ~/.openclaw, which exists on Termux/Android where a hard-coded /tmp does not.
  const dataDir = resolveZulipDataDir(core);

  // Initialize audit logger for persistent security event logging. Shared per
  // account (see ./zulip/audit-log.ts): the channel's outbound adapter audits
  // `message`-tool sends through the same instance so two loggers never interleave
  // writes or race on rotation.
  const accountIdForAudit = opts.accountId ?? "default";
  const auditLogger = getAuditLogger(accountIdForAudit, {
    dataDir,
    onError: (err) => {
      logger?.warn?.("zulip audit log write failed", {
        accountId: accountIdForAudit,
        error: String(err),
      });
    },
  });
  void auditLogger.logMonitorStart(accountIdForAudit);


  // Platform workaround (see ./session-archive-repair.ts). Stopped in `finally`.
  let stopSessionArchiveRepair: (() => void) | undefined;

  // In-process ownership (#372). Assigned after credential resolution so a
  // failed start cannot abort a healthy monitor.
  let monitorKey: string | undefined;
  let monitorEntry: ActiveMonitor | undefined;
  let resolveMonitorDone: (() => void) | undefined;

  // Progressive activity trace (epic #293). Opt-in; stopped/unregistered in `finally`.
  let activityTraceManager: ActivityTraceManager | undefined;
  let activityTraceAccountId: string | undefined;

  // Assert health immediately so the host health-monitor doesn't kill us during initialization
  opts.statusSink?.({
    running: true,
    connected: true,
    lastConnectedAt: Date.now(),
  });

  try {
    const {
      cfg,
      account,
      client,
      botUserId,
      botEmail,
      botUsername,
      baseUrl,
    } = await initializeZulipMonitor({ opts, core });

    // One monitor per account per data dir (#372): abort the previous one and
    // wait (bounded) before claiming ownership. The host normally does this,
    // but the plugin cannot rely on it.
    monitorKey = `${dataDir}::${account.accountId}`;
    const previousMonitor = activeMonitors.get(monitorKey);
    if (previousMonitor) {
      logger?.warn?.(
        "zulip monitor already active for this account; stopping the previous instance",
        { accountId: account.accountId },
      );
      previousMonitor.controller.abort();
      await Promise.race([previousMonitor.done, delay(MONITOR_HANDOFF_TIMEOUT_MS)]);
    }
    const monitorController = new AbortController();
    const monitorDone = new Promise<void>((resolve) => {
      resolveMonitorDone = resolve;
    });
    monitorEntry = { controller: monitorController, done: monitorDone };
    activeMonitors.set(monitorKey, monitorEntry);
    // Every wait and dispatch uses the combined signal, so either the host's
    // abort or a takeover stops this monitor.
    const abortSignal = combineAbortSignals(opts.abortSignal, monitorController.signal);

    const logVerboseMessage = logger && core.logging?.shouldLogVerbose && core.logging.shouldLogVerbose()
      ? (message: string) => logger.debug?.(message)
      : () => {};

    if (
      account.baseUrl &&
      /^http:\/\//i.test(account.baseUrl) &&
      account.allowInsecureHttp
    ) {
      logger?.warn?.(
        "zulip plaintext HTTP enabled — bot credentials are sent unencrypted; use https:// unless this is a trusted network",
        { accountId: account.accountId, baseUrl: maskPII(account.baseUrl) },
      );
    }

    const oncharPrefixes = resolveOncharPrefixes(account.oncharPrefixes);
    const oncharEnabled = account.chatmode === "onchar";
    const streamOverrides = resolveStreamOverrides(account.config.streamOverrides, (warning) =>
      logger?.warn?.(warning, { accountId: account.accountId }),
    );

    logger?.info?.("loadConfig result", {
      zulipAccountIds: Object.keys(cfg?.channels?.zulip?.accounts || {}),
      hasApiKey: Boolean(cfg?.channels?.zulip?.apiKey),
    });
    const mediaMaxBytes =
      resolveChannelMediaMaxBytes({
        cfg: cfg,
        accountId: account.accountId,
        resolveChannelLimitMb: ({ cfg, accountId }) =>
          (
            cfg.channels?.zulip as {
              mediaMaxMb?: number;
              accounts?: Record<string, { mediaMaxMb?: number }>;
            }
          )?.accounts?.[accountId]?.mediaMaxMb ??
          (cfg.channels?.zulip as { mediaMaxMb?: number })?.mediaMaxMb,
      }) ?? 5 * 1024 * 1024;

    const reactionConfig = account.config.reactions ?? {};
    const reactionsEnabled = reactionConfig.enabled !== false;
    const reactionClearOnFinish = reactionConfig.clearOnFinish !== false;
    const reactionStart = normalizeZulipEmojiName(reactionConfig.onStart ?? "eyes");
    const reactionSuccess = normalizeZulipEmojiName(reactionConfig.onSuccess ?? "check_mark");
    const reactionError = normalizeZulipEmojiName(reactionConfig.onError ?? "warning");

    // Startup deferral (#287): the dedupe store reads a JSON file and is only
    // needed once the first message arrives. Constructing it lazily keeps that
    // read off the gateway's startup path; a failed load logs and lets the
    // in-memory store continue rather than failing the whole monitor.
    let dedupeStore: ZulipDedupeStore | undefined;
    let dedupeLoad: Promise<void> | undefined;
    const getDedupeStore = async (): Promise<ZulipDedupeStore> => {
      if (!dedupeStore) {
        dedupeStore = new ZulipDedupeStore({
          accountId: account.accountId,
          runtime: core,
          ttlMs: RECENT_MESSAGE_TTL_MS,
          maxSize: RECENT_MESSAGE_MAX,
        });
        dedupeLoad = dedupeStore.load();
      }
      try {
        await dedupeLoad;
      } catch (err) {
        // Clear the rejected promise so later messages do not re-await (and
        // re-log) the same failure on every inbound turn.
        dedupeLoad = undefined;
        logger?.warn?.("zulip dedupe store load failed; continuing in-memory", {
          accountId: account.accountId,
          error: String(err),
        });
      }
      return dedupeStore;
    };
    try {
      const memory = process.memoryUsage();
      logger?.info?.("zulip monitor footprint", {
        accountId: account.accountId,
        rssMb: Math.round(memory.rss / 1_048_576),
        heapUsedMb: Math.round(memory.heapUsed / 1_048_576),
      });
    } catch {
      // process.memoryUsage is not available in every embedded runtime.
    }

    const messageCounts = new Map<string, number>();
    const lastMessageTimes = new Map<string, number>();
    const lastTopicCache = new Map<string, string>();
    // session key so we can rotate DM sessions before context bloat accumulates.
    const dmBaseMessageCounts = new Map<string, number>();

    // Use full config from runtime instead of passed cfg to get channel settings
    // (fullCfg already loaded above at line ~90)
    const mentionRegexes = core.channel.mentions?.buildMentionRegexes
      ? core.channel.mentions.buildMentionRegexes(cfg, "main")
      : [];
    const zulipSection = cfg.channels?.zulip;
    const accountSection = zulipSection?.accounts?.[account.accountId] ?? zulipSection ?? {};
    const dmPolicy = accountSection.dmPolicy ?? account.config.dmPolicy ?? "pairing";
    const configAllowFrom = normalizeAllowList(accountSection.allowFrom ?? account.config.allowFrom ?? []);
    const configGroupAllowFrom = normalizeAllowList(accountSection.groupAllowFrom ?? account.config.groupAllowFrom ?? []);
    const defaultGroupPolicy = cfg.channels?.defaults?.groupPolicy;
    const groupPolicy = accountSection.groupPolicy ?? account.config.groupPolicy ?? defaultGroupPolicy ?? "allowlist";

    // On hosts where hard links are unavailable (Android/Termux) the host cannot
    // publish deleted-session transcript archives, which then wedges every
    // session operation. Dormant unless the probe shows links are broken.
    // Startup deferral (#287): the archive repair probes/walks the host's
    // session store. Start it when the first message is actually handled, not
    // on the gateway's startup path.
    let archiveRepairStarted = false;
    const ensureSessionArchiveRepair = () => {
      if (archiveRepairStarted) return;
      archiveRepairStarted = true;
      try {
        stopSessionArchiveRepair = startSessionArchiveRepair({
          dataDir,
          mode: accountSection.sessionArchiveRepair ?? account.config.sessionArchiveRepair,
          signal: abortSignal,
          logger: logger ?? undefined,
        });
      } catch (err) {
        logger?.warn?.("zulip session archive repair failed to start", {
          accountId: account.accountId,
          error: String(err),
        });
      }
    };

    // Activity trace (#301): one live, in-place-edited status message per work
    // item. The manager is per account because it needs this account's Zulip
    // client; reply-handler starts/finishes a trace per dispatch, and mode A
    // (#302) attributes tool hooks to it through the registry.
    const activityTraceInput = {
      activityTrace: accountSection.activityTrace ?? account.config.activityTrace,
      traceCoalesceMs: accountSection.traceCoalesceMs ?? account.config.traceCoalesceMs,
      traceMaxRate: accountSection.traceMaxRate ?? account.config.traceMaxRate,
      // The #352 knob was declared in the schema, both manifests and the UI
      // hints but never passed through, so boards always used the 3500 default
      // (#382).
      traceMaxContent: accountSection.traceMaxContent ?? account.config.traceMaxContent,
    };
    const activityTraceConfig = resolveActivityTraceConfig(activityTraceInput);
    if (activityTraceConfig.enabled) {
      activityTraceManager = new ActivityTraceManager({
        io: createZulipTraceIo(client, { cfg, log: logger ?? undefined, accountId: account.accountId }),
        config: activityTraceInput,
        // Remember in-flight traces so a run killed by a restart (deploy, OOM,
        // crash) does not leave its status line frozen at "Working" forever.
        persistPath: resolveZulipStatePath(core, `zulip_traces_${account.accountId}.json`),
        // A recovery edit can legitimately fail (Zulip stops letting the bot
        // edit its own message after `message_content_edit_limit_seconds`), and
        // logs do not surface on every host — so record it where it will be seen.
        onRecoveryError: ({ messageId, error }) => {
          logger?.warn?.("zulip activity trace recovery edit failed", {
            accountId: account.accountId,
            messageId,
            error,
          });
          void auditLogger.log({
            ts: new Date().toISOString(),
            event: "activity_trace_recovery_failed",
            accountId: account.accountId,
            direction: "outbound",
            messageId,
            error,
          });
        },
        log: logger
          ? {
              info: (message, meta) => logger.info?.(message, meta),
              warn: (message, meta) => logger.warn?.(message, meta),
            }
          : undefined,
      });
      activityTraceAccountId = account.accountId;
      registerActivityTraceManager(account.accountId, activityTraceManager);
      // Close out anything the previous process left mid-flight (best-effort).
      void activityTraceManager
        .recoverInterruptedTraces()
        .then((recovered) => {
          if (recovered <= 0) return;
          logger?.warn?.("zulip activity traces left mid-flight by a restart were closed out", {
            accountId: account.accountId,
            recovered,
          });
          // Logs do not surface on every host (see AGENTS.md); the audit file does.
          void auditLogger.log({
            ts: new Date().toISOString(),
            event: "activity_trace_recovered",
            accountId: account.accountId,
            direction: "outbound",
            count: String(recovered),
          });
        })
        .catch(() => undefined);
      logger?.info?.("zulip activity trace enabled", {
        accountId: account.accountId,
        coalesceMs: activityTraceConfig.timing.coalesceMs,
        maxRatePerSec: activityTraceConfig.timing.maxRatePerSec,
      });
    }

    // History-aware context (#294): bounded past stream/topic history harvested
    // into the agent's prompt so it can answer "have we seen this before?" with
    // evidence. Opt-in; streams/topics only (DMs keep their own session
    // continuity and strict per-user isolation).
    const historyContextConfig = resolveHistoryContextConfig({
      historyContext: accountSection.historyContext ?? account.config.historyContext,
      historyMaxMessages: accountSection.historyMaxMessages ?? account.config.historyMaxMessages,
      historyWindowHours: accountSection.historyWindowHours ?? account.config.historyWindowHours,
      historyMaxChars: accountSection.historyMaxChars ?? account.config.historyMaxChars,
    });

    // In-channel action triggers (#297): a configured reaction on the bot's own
    // message becomes an explicit turn for the same stream/topic session. Off
    // unless an emoji → instruction map is configured.
    const reactionTriggerConfig = resolveReactionTriggerConfig({
      reactionTriggers: accountSection.reactionTriggers ?? account.config.reactionTriggers,
      reactionTriggerAnyMessage:
        accountSection.reactionTriggerAnyMessage ?? account.config.reactionTriggerAnyMessage,
    });

    // Zulip-only `followup` (#297 follow-up): the host's per-channel queue
    // override rejects a third-party channel id (`messages.queue.byChannel.zulip`
    // → "Unrecognized key"), and a per-message override is not exposed to channel
    // plugins — so when a run is already active for a session, the plugin holds
    // the next message instead of handing it to the host, which is what stops a
    // second person's message steering the first person's work. Off by default,
    // so nothing changes for existing installs or other channels.
    const sessionQueueConfig = resolveSessionQueueConfig({
      queueMode: accountSection.queueMode ?? account.config.queueMode,
      queueCap: accountSection.queueCap ?? account.config.queueCap,
      queueMaxActiveSeconds:
        accountSection.queueMaxActiveSeconds ?? account.config.queueMaxActiveSeconds,
    });
    // Sticky topic engagement (#349): after a mention, follow-ups in that topic
    // dispatch without a re-mention until an idle TTL. Off by default.
    const engagementConfig = resolveEngagementConfig({
      engagementMode: accountSection.engagementMode ?? account.config.engagementMode,
      engagementScope: accountSection.engagementScope ?? account.config.engagementScope,
      engagementTtlMinutes:
        accountSection.engagementTtlMinutes ?? account.config.engagementTtlMinutes,
      engagementExpiryNotice:
        accountSection.engagementExpiryNotice ?? account.config.engagementExpiryNotice,
    });
    const engagementStore = new TopicEngagementStore();

    const queueWaitingReaction = normalizeZulipEmojiName(reactionConfig.onQueued ?? "hourglass");
    // Cross-process topic lock (#354): best-effort coordination between bots or
    // gateway instances on one host. Off unless `topicLockDir` is set.
    const topicLockDir = (
      accountSection.topicLockDir ?? account.config.topicLockDir
    )?.trim() || undefined;
    const sessionDispatchQueue = new SessionDispatchQueue({
      config: sessionQueueConfig,
      log: (message, meta) => logger?.info?.(message, meta),
      wrap: topicLockDir
        ? (sessionKey, run) =>
            withTopicLock({
              dir: topicLockDir,
              key: topicLockKey({ realm: baseUrl, streamId: "", topic: sessionKey }),
              log: (message, meta) =>
                logger?.warn?.(message, { accountId: account.accountId, ...meta }),
              run,
            })
        : undefined,
    });

    // Pre-compute the fallback for groupAllowFrom, but defer disk read until needed.
    // This avoids disk I/O for messages where sender is already authorized by static config.
    const configGroupAllowFromFallback = configGroupAllowFrom.length > 0 ? configGroupAllowFrom : configAllowFrom;

    // ⚡ Performance: Cache disk-based allowlist with 30s TTL
    let cachedStoreAllowFrom: string[] = [];
    let storeLastRead = 0;
    const STORE_CACHE_TTL_MS = 30_000;

    async function refreshStoreAllowFrom(): Promise<string[]> {
      const now = Date.now();
      if (now - storeLastRead < STORE_CACHE_TTL_MS) return cachedStoreAllowFrom;

      // Security: only the resolved data dir is trusted. The previous fallback
      // list probed `~/.openclaw`, `/home/node/.openclaw` and the world-writable
      // `/tmp/openclaw-zulip`, so any local user could inject an allowlist. A
      // "*" entry found on disk is ignored as well.
      const store = await readAllowFromStore({
        dataDir,
        accountId: account.accountId,
      });
      if (store.wildcardRejected) {
        logger?.warn?.(
          "zulip allowlist store contained '*'; ignoring it for safety",
          { accountId: account.accountId },
        );
      }

      cachedStoreAllowFrom = store.allowFrom;
      storeLastRead = now;
      return store.allowFrom;
    }

    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
      cfg: cfg,
      surface: "zulip",
    });
    const useAccessGroups = cfg.commands?.useAccessGroups !== false;
    const canDetectMention = Boolean(botUsername) || mentionRegexes.length > 0;

    const textLimit = core.channel.text.resolveTextChunkLimit(cfg, "zulip", account.accountId, {
      fallbackLimit: account.textChunkLimit ?? 4000,
    });
    const tableMode = core.channel.text.resolveMarkdownTableMode({
      cfg: cfg,
      channel: "zulip",
      accountId: account.accountId,
    });

    // to prevent redundant string allocations and .toLowerCase() calls for every message.
    const botUsernameMention = `@${botUsername.toLowerCase()}`;
    // Guard against null/undefined botUsername to prevent TypeError
    const botUsernameMentionRegex = botUsername 
      ? createBotMentionRegex(botUsername)
      : /@\b/gi; // Fallback regex that won't match anything

    const handleMessage = async (message: ZulipMessage) => {
      // Deferred startup work (#287): only touch the host session store once a
      // message is actually being handled.
      ensureSessionArchiveRepair();
      /**
       * Record an inbound message that was deliberately not dispatched (#326 follow-up).
       *
       * Every early return between receipt and dispatch used to be silent: policy drops
       * went to the host logger (which does not reach the host log file on every host),
       * and the onchar/empty-body gates wrote nothing at all — so "the channel is
       * authorised and working" and "the channel is receiving and discarding everything"
       * produced identical audit files. `deliver_skipped` is the outbound equivalent.
       */
      const auditInboundDrop = (reason: string, extra: Record<string, unknown> = {}) => {
        void auditLogger.log({
          ts: new Date().toISOString(),
          event: "inbound_dropped",
          accountId: account.accountId,
          direction: "inbound",
          reason,
          ...extra,
        });
      };
      const messageId = String(message.id ?? "");
      if (!messageId) {
        return;
      }

      const senderId = message.sender_email || String(message.sender_id ?? "");
      if (!senderId) {
        return;
      }
      // An allowlist may name either identity Zulip gives us: the email or the
      // numeric user id. `senderId` is the email whenever it exists, so pass
      // both or a numeric entry can never match.
      const senderIds = [message.sender_email, String(message.sender_id ?? "")].filter(
        (value): value is string => Boolean(value),
      );
      if (senderId === botEmail || String(message.sender_id) === botUserId) {
        return;
      }

      const isDM = message.type === "private";
      const kind = isDM ? "dm" : "channel";
      let streamId = "";
      let streamName = "";
      let topic = isDM ? undefined : (message.subject?.trim() || DEFAULT_TOPIC);
      if (!isDM) {
        streamId = String(message.stream_id ?? "");
        if (typeof message.display_recipient === "string") {
          streamName = message.display_recipient;
        }
        // Named stream lists are registered with all_public_streams because
        // Zulip combines multiple stream narrow terms as AND, not OR. Keep the
        // configured list as an allowlist by dropping other stream messages
        // immediately after receipt, before dedupe, policy, or dispatch.
        if (!isMonitoredStream(streamName, streams)) {
          auditInboundDrop("stream-not-monitored", {
            messageId,
            stream: maskPII(streamName || streamId),
          });
          return;
        }
      }

      logger?.info?.("zulip inbound arrival", {
        accountId: account.accountId,
        messageId,
        senderId: maskPII(senderId),
        kind,
        stream: maskPII(streamName || streamId),
        topic: topic ? maskPII(topic) : undefined,
      });

      // A reaction trigger (#297) is deduped per (message, emoji, user) rather
      // than per message id: the reacted message may itself already be in the
      // store (when triggering on a human's message), and repeated taps or
      // replayed events must fire exactly once.
      const isReactionTrigger = message._reactionTrigger === true;
      const dedupeKey = isReactionTrigger
        ? reactionDedupeKey(account.accountId, {
            messageId,
            emoji: message._reactionEmoji ?? "",
            userId: message._reactionUserId ?? "",
          })
        : `${account.accountId}:${messageId}`;
      // Recovery claims the key (so the live poll loop cannot deliver it again)
      // but proceeds even when it was already recorded before the crash —
      // otherwise every recovered turn would be dropped as a duplicate (#347).
      const isRecovery = (message as any)._recoveryBypassDedupe === true;
      if ((await (await getDedupeStore()).check(dedupeKey)) && !isRecovery) {
        logger?.info?.("zulip inbound dedupe hit", {
          accountId: account.accountId,
          messageId,
        });
        auditInboundDrop("duplicate", { messageId });
        return;
      }

      const senderName = message.sender_full_name?.trim() || senderId;
      const chatType = isDM ? "direct" : "channel";

      let channelId = isDM ? senderId : streamId;
      // A group DM is one conversation: key its session by the participant
      // set, not by whoever spoke last, so the same person in two different
      // group DMs does not share one agent session (#405).
      const dmConversationId = isDM
        ? resolveDmConversationId(message, account.email, senderId)
        : "";

      const rawText = stripHtmlToText(message.content ?? "");
      const oncharResult = stripOncharPrefix(rawText, oncharPrefixes);

      const uploadUrls = extractZulipUploadUrls(message.content ?? "", baseUrl);

      const overrideChatmode =
        kind === "dm" ? undefined : resolveStreamChatmode(streamOverrides, streamName, undefined);
      const effectiveOncharEnabled = (overrideChatmode ?? account.chatmode) === "onchar";
      const oncharTriggered = effectiveOncharEnabled && oncharResult.triggered;

      const wasMentioned =
        !isDM &&
        (rawText.toLowerCase().includes(botUsernameMention) ||
          (core.channel.mentions?.matchesMentionPatterns
            ? core.channel.mentions.matchesMentionPatterns(rawText, mentionRegexes)
            : false));

      // ⚡ Performance: Use cached disk-based allowlist (30s TTL)
      let senderAllowedForCommands = isSenderAllowed({
        senderId,
        senderIds,
        allowFrom: configAllowFrom,
      });

      let groupAllowedForCommands = isSenderAllowed({
        senderId,
        senderIds,
        allowFrom: configGroupAllowFromFallback,
      });

      let effectiveAllowFrom = configAllowFrom;
      let effectiveGroupAllowFrom = configGroupAllowFromFallback;

      if (!senderAllowedForCommands || !groupAllowedForCommands) {
        const storeAllowFrom = await refreshStoreAllowFrom();
        // A pairing approval is a DM-scoped grant: it must never widen stream
        // access (#335). The configured stream list (or its DM fallback) is used
        // as-is; only the DM list takes the store union.
        const merged = resolveEffectiveAllowlists({
          configAllowFrom,
          configGroupAllowFrom: configGroupAllowFromFallback,
          storeAllowFrom,
        });
        effectiveAllowFrom = merged.allowFrom;
        effectiveGroupAllowFrom = merged.groupAllowFrom;

        if (!senderAllowedForCommands) {
          senderAllowedForCommands = isSenderAllowed({
            senderId,
            senderIds,
            allowFrom: effectiveAllowFrom,
          });
        }
        if (!groupAllowedForCommands) {
          groupAllowedForCommands = isSenderAllowed({
            senderId,
            senderIds,
            allowFrom: effectiveGroupAllowFrom,
          });
        }
      }

      const hasControlCommand = core.channel.text.hasControlCommand(rawText, cfg);
      const isControlCommand = allowTextCommands && hasControlCommand;

      const commandGate = resolveControlCommandGate({
        useAccessGroups,
        authorizers: [
          { configured: effectiveAllowFrom.length > 0, allowed: senderAllowedForCommands },
          {
            configured: effectiveGroupAllowFrom.length > 0,
            allowed: groupAllowedForCommands,
          },
        ],
        allowTextCommands,
        hasControlCommand,
      });
      // A pairing approval widens the DM list only (#335). For a channel
      // message the gate must not be satisfied by the store-widened list: the
      // sender needs a static config grant (the DM allowlist) or the stream
      // allowlist. Otherwise a DM-paired stranger could run control commands in
      // a stream under `groupPolicy: "open"` (#378).
      const staticSenderAllowed = isSenderAllowed({
        senderId,
        senderIds,
        allowFrom: configAllowFrom,
      });
      const commandAuthorized =
        kind === "dm"
          ? dmPolicy === "open" || senderAllowedForCommands
          : isChannelCommandAuthorized({
              gateAuthorized: commandGate.commandAuthorized,
              groupAllowed: groupAllowedForCommands,
              staticDmAllowed: staticSenderAllowed,
            });

      // A per-stream override changes the trigger for that stream only (#351):
      // onmessage answers everything, oncall/onchar keep the mention requirement.
      // Every authorisation gate still runs against the effective policy below.
      const shouldRequireMention =
        kind !== "dm" &&
        (overrideChatmode
          ? overrideChatmode !== "onmessage"
          : core.channel.groups.resolveRequireMention({
              cfg,
              channel: "zulip",
              accountId: account.accountId,
              groupId: channelId,
              requireMentionOverride: account.config.requireMention,
            }));

      // Engagement is evaluated *before* the policy so a stop phrase can end it
      // even when the mention gate would otherwise drop the message; the
      // synthetic result only feeds the mention gate and never authorises.
      const engagementTarget = kind === "dm" ? `user:${senderId}` : `stream:${streamName || streamId}:${topic}`;
      const engagementTargetKey =
        kind !== "dm" && engagementConfig.mode === "on"
          ? engagementKey(engagementConfig.scope, {
              stream: streamName || String(streamId),
              topic,
              senderId,
            })
          : "";
      const botSender = isBotSender(
        { sender_email: message.sender_email, sender_id: message.sender_id },
        botEmail,
        String(botUserId),
      );
      const engagedFollowUp =
        Boolean(engagementTargetKey) &&
        !botSender &&
        engagementStore.isEngaged(engagementTargetKey, Date.now());
      if (engagementConfig.mode === "on") {
        // Lazy expiry: no background timer, so a quiet topic cannot keep one alive.
        for (const expired of engagementStore.expire(Date.now())) {
          if (engagementConfig.expiryNotice) {
            void sendMessageZulip(
              expired.target.to,
              "Stopped following this topic after inactivity.",
              { accountId: account.accountId, topic: expired.target.topic },
            ).catch(() => undefined);
          }
        }
        if (
          engagementTargetKey &&
          !botSender &&
          engagedFollowUp &&
          isStopPhrase(rawText)
        ) {
          engagementStore.clear(engagementTargetKey);
          void sendMessageZulip(engagementTarget, "Stopped following this topic.", {
            accountId: account.accountId,
            topic,
          }).catch(() => undefined);
          return;
        }
      }

      const policyResult = decidePolicy({
        kind,
        senderId,
        senderName,
        dmPolicy,
        groupPolicy,
        senderAllowedForCommands,
        groupAllowedForCommands,
        effectiveGroupAllowFromLength: effectiveGroupAllowFrom.length,
        shouldRequireMention,
        // A reaction is an explicit human signal, so it satisfies the mention
        // requirement. Every authorisation decision still applies to the
        // reacting user (see the synthetic message builder).
        wasMentioned: wasMentioned || isReactionTrigger,
        isControlCommand,
        commandAuthorized,
        oncharTriggered,
        canDetectMention,
        engagedFollowUp,
        softGate: account.config.softGate === true,
      });

      if (policyResult.shouldDrop) {
        if (policyResult.shouldPair) {
          const { code, created } = await core.channel.pairing.upsertPairingRequest({
            channel: "zulip",
            id: senderId,
            meta: { name: senderName },
          });
          logger?.info?.("zulip pairing request", {
            accountId: account.accountId,
            senderId: maskPII(senderId),
            created,
          });
          if (created) {
            try {
              const pairingText = core.channel.pairing.buildPairingReply({
                channel: "zulip",
                idLine: `Your Zulip email: ${senderId}`,
                code,
              });
              await sendMessageZulip(
                `user:${senderId}`,
                pairingText,
                {
                  accountId: account.accountId,
                  sessionKey: `zulip:${account.accountId}:pairing`,
                  kind: "dm",
                },
              );
              opts.statusSink?.({ lastOutboundAt: Date.now() });
            } catch (err) {
              logger?.error?.("zulip pairing reply failed", {
                accountId: account.accountId,
                senderId: maskPII(senderId),
                error: String(err),
              });
            }
          }
        } else {
          logInboundDrop({
            log: (msg: string) =>
              core.log?.(
                formatZulipLog(msg, {
                  accountId: account.accountId,
                  messageId,
                  senderId: maskPII(senderId),
                  reason: policyResult.reason,
                }),
              ),
            channel: "zulip",
            reason: policyResult.reason ?? "policy drop",
            target: senderId,
          });
        }
        auditInboundDrop(policyResult.shouldPair ? "policy-drop-pairing" : "policy-drop", {
          reason: policyResult.reason ?? "policy drop",
          messageId,
          senderId: maskPII(senderId),
          isDM: String(isDM),
        });
        return;
      }

      // An engaged follow-up and a soft-gated observed message already passed
      // `decidePolicy`; dropping them here made engagement impossible in an
      // onchar stream and made `softGate` silently discard every unaddressed
      // message (#388).
      if (
        oncharGateDrops({
          enabled: effectiveOncharEnabled,
          isReactionTrigger,
          oncharTriggered,
          wasMentioned,
          isControlCommand,
          engagedFollowUp,
          observed: policyResult.observed === true,
        })
      ) {
        auditInboundDrop("onchar-gate", { messageId, isDM: String(isDM) });
        return;
      }

      const effectiveWasMentioned =
        wasMentioned || (isControlCommand && commandAuthorized) || oncharTriggered;

      const bodySource = oncharTriggered ? oncharResult.stripped : rawText;
      const bodyText = normalizeMention(bodySource, botUsernameMentionRegex);
      if (!bodyText) {
        // An empty body after HTML/mention stripping: a mention-only message, an
        // attachment-only message, or a message the bot cannot see the text of.
        auditInboundDrop("empty-body", {
          messageId,
          isDM: String(isDM),
          hasUploads: String(uploadUrls.length > 0),
        });
        return;
      }

      // Download attachments only after the empty-body gate: a mention-only or
      // unparseable message used to fetch every attachment first, then drop the
      // turn, leaving orphaned temp files for nothing (#372).
      const { mediaPaths, mediaTypes, mediaUrls } = await downloadAttachments({
        core,
        uploadUrls,
        baseUrl,
        authHeader: client.authHeader,
        mediaMaxBytes,
        accountId: account.accountId,
        messageId,
      });

      // A soft-gated message is unaddressed traffic; it must not open an
      // engagement window, or every later unaddressed message in the topic
      // loses its observed marker (#388).
      if (
        shouldEngageTopic({
          enabled: engagementConfig.mode === "on",
          hasTarget: Boolean(engagementTargetKey),
          botSender,
          observed: policyResult.observed === true,
        }) &&
        engagementTargetKey
      ) {
        engagementStore.engage(
          engagementTargetKey,
          { to: engagementTarget, topic, accountId: account.accountId },
          Date.now(),
          engagementConfig.ttlMs,
        );
      }

      core.channel.activity.record({
        channel: "zulip",
        accountId: account.accountId,
        direction: "inbound",
      });

      const roomLabel = streamName ? `#${streamName}` : `stream:${streamId}`;
      // Include the Zulip topic in the channel label so the host's session
      // display name distinguishes topics within the same stream (issue #274).
      // The gateway derives the WebUI session title verbatim from GroupChannel
      // (buildGroupDisplayTitle), and the host's outbound target parser splits
      // on "/" and trims, so "#general / topic" still resolves as a target.
      const topicSuffix =
        kind !== "dm" && topic && topic !== DEFAULT_TOPIC ? ` / ${topic}` : "";
      const fromLabel = formatInboundFromLabel({
        isGroup: kind !== "dm",
        groupLabel: `${roomLabel}${topicSuffix}`,
        groupId: channelId,
        groupFallback: "Stream",
        directLabel: senderName,
        directId: senderId,
      });

      const route = core.channel.routing.resolveAgentRoute({
        cfg,
        channel: "zulip",
        accountId: account.accountId,
        teamId: undefined,
        peer: {
          kind,
          id: kind === "dm" ? dmConversationId : channelId,
        },
      });

      // inbound turns so one long/broken conversation cannot bloat context for
      // every future message in the same DM. Streams and topics keep stable keys.
      let baseSessionKey =
        route.sessionKey ??
        `zulip:${account.accountId}:${isDM ? dmConversationId : channelId}`;
      if (isDM) {
        const turnLimit = account.dmSessionTurnLimit ?? 20;
        if (turnLimit > 0) {
          const dmTurnCount = (dmBaseMessageCounts.get(baseSessionKey) ?? 0) + 1;
          dmBaseMessageCounts.set(baseSessionKey, dmTurnCount);
          pruneMapBySize(dmBaseMessageCounts, MAX_TRACKED_SENDERS);
          const epoch = Math.floor((dmTurnCount - 1) / turnLimit);
          if (epoch > 0) {
            baseSessionKey = `${baseSessionKey}:session:${epoch}`;
          }
        }
      }

      const threadKeys = resolveThreadSessionKeys({
        baseSessionKey,
        threadId: topic !== DEFAULT_TOPIC ? topic : undefined,
      });
      // A recovered turn gets a new session but keeps its real stream/topic
      // shape (#372): the suffix is applied after thread resolution, so a
      // recovered stream mention no longer runs under a DM-shaped key.
      let sessionKey = threadKeys.sessionKey;
      if ((message as any)._recoveryFreshSession) {
        sessionKey = `${sessionKey}:recovery:${Date.now()}`;
      }

      const { conversationTurn, sessionGapSeconds, topicChanged } = trackConversationMetadata({
        sessionKey,
        channelId,
        topic,
        isDM,
        now: Date.now(),
        messageCounts,
        lastMessageTimes,
        lastTopicCache,
      });

      // A reaction-trigger turn's body is an internal envelope, and the trace
      // line is user-visible: title it with the emoji + instruction rather than
      // echoing `[Zulip reaction] …` into the topic (seen in a field test).
      const preview = isReactionTrigger
        ? `reaction :${message._reactionEmoji ?? "?"}: — ${message._reactionInstruction ?? "triggered"}`
            .replace(/\s+/g, " ")
            .slice(0, 160)
        : bodyText.replace(/\s+/g, " ").slice(0, 160);
      // The system event is a host-runtime notification, not a message body:
      // the body already reaches the agent through `formatInboundEnvelope`,
      // which the host sanitizes. Echoing the preview (and raw display/stream
      // names) here duplicated untrusted text into a `System:`-labelled line;
      // on hosts with the legacy (unescaped) runtime-context projection a
      // newline in a display name became an extra `System:` line (#372).
      core.system.enqueueSystemEvent(
        kind === "dm"
          ? `Zulip DM ${messageId} received`
          : `Zulip message ${messageId} received`,
        {
          sessionKey,
          contextKey: `zulip:message:${messageId}`,
        },
      );

      const timestamp = message.timestamp ? message.timestamp * 1000 : undefined;
      const textWithId = `${bodyText}\n[zulip message id: ${messageId}]`;
      const body = formatInboundEnvelope({
        channel: "Zulip",
        from: fromLabel,
        timestamp,
        body: textWithId,
        chatType,
        sender: { name: senderName, id: senderId },
      });

      // History harvest (#294) is appended to the agent-facing Body only, so
      // commands (CommandBody/RawBody) stay exactly the sender's text. Best
      // effort: a slow or failing harvest must never delay or fail dispatch.
      let agentBody = body;
      let contextLine: string | undefined;
      if (
        historyContextConfig.mode !== "off" &&
        kind !== "dm" &&
        shouldHarvestHistory(historyContextConfig.mode, bodyText)
      ) {
        const harvest = await harvestTopicHistory({
          client,
          stream: streamName || String(streamId),
          topic,
          config: historyContextConfig,
          currentMessageId: messageId,
          // Only history from senders this stream allowlist actually
          // authorises (plus the bot) reaches the prompt; an open group
          // policy means everyone. Untrusted chatter is still visible in
          // Zulip, but it does not become agent instructions (#406).
          isTrustedSender: (historyMessage) => {
            const historyEmail = (historyMessage.sender_email ?? "").trim();
            const historyId = String(historyMessage.sender_id ?? "");
            if (!historyEmail && !historyId) return false;
            if (historyEmail === botEmail || historyId === botUserId) return true;
            if (groupPolicy === "open") return true;
            return isSenderAllowed({
              senderId: historyEmail || historyId,
              senderIds: [historyEmail, historyId].filter(Boolean),
              allowFrom: effectiveGroupAllowFrom,
            });
          },
          log: (harvestLog) =>
            logger?.info?.(harvestLog, {
              accountId: account.accountId,
              streamId,
              topic,
            }),
        });
        // One board line so the trace says how much context the turn carried
        // and distinguishes empty/timed out/failed (#352).
        contextLine = harvestContextLine(harvest);
        if (harvest.text) {
          agentBody = `${body}\n\n${harvest.text}`;
          logger?.info?.("zulip history context attached", {
            accountId: account.accountId,
            messageId,
            chars: harvest.chars,
            messages: harvest.messages,
            outcome: harvest.outcome,
            mode: historyContextConfig.mode,
          });
        }
      }

      // Soft gate (#350): the run is dispatched, but the message did not
      // address the bot. Mark the agent-facing body only — CommandBody and
      // RawBody stay the sender's text, so commands are unaffected.
      if (policyResult.observed) {
        agentBody = `${SOFT_GATE_MARKER}\n\n${agentBody}`;
        logger?.info?.("zulip soft gate: observed stream traffic", {
          accountId: account.accountId,
          messageId,
        });
      }

      // A group DM is one conversation: address every member, not just the
      // sender, or the other participants never see the reply (#346).
      const dmRecipients =
        kind === "dm" ? resolveDmRecipients(message, account.email) : [];
      const to =
        kind === "dm"
          ? `user:${(dmRecipients.length > 0 ? dmRecipients : [senderId]).join(",")}`
          : `stream:${streamName || streamId}:${topic}`;

      // UX: Optionally send a "Thinking..." placeholder message immediately so users see activity.
      // If disabled (default), we rely on typing indicators only, which avoids one Zulip API round-trip.
      // When enabled, the placeholder is edited in-place once the actual response is ready.
      let placeholderMessageId: string | undefined;
      const usePlaceholder = account.showThinkingPlaceholder === true;
      const placeholderPromise = usePlaceholder
        ? (async (): Promise<string | undefined> => {
            try {
              const phResult = await sendMessageZulip(to, "🤔 Thinking...", {
                accountId: account.accountId,
                topic,
              });
              if (phResult?.messageId) {
                placeholderMessageId = phResult.messageId;
              }
              return placeholderMessageId;
            } catch (err) {
              logger?.info?.("zulip placeholder send failed", {
                accountId: account.accountId,
                error: String(err),
              });
              return undefined;
            }
          })()
        : Promise.resolve(undefined);

      const ctxPayload = core.channel.reply.finalizeInboundContext({
        Body: agentBody,
        RawBody: bodyText,
        CommandBody: bodyText,
        From: kind === "dm" ? `zulip:${senderId}` : `zulip:channel:${channelId}`,
        To: to,
        SessionKey: sessionKey,
        ParentSessionKey: threadKeys.parentSessionKey,
        AccountId: route.accountId,
        ChatType: chatType,
        ConversationLabel: fromLabel,
        GroupSubject: kind !== "dm" ? roomLabel : undefined,
        GroupChannel: streamName ? `#${streamName}${topicSuffix}` : undefined,
        SenderName: senderName,
        SenderId: senderId,
        Provider: "zulip" as const,
        Surface: "zulip" as const,
        MessageSid: messageId,
        ReplyToId: topic !== DEFAULT_TOPIC ? topic : undefined,
        // For a DM, `topic` is undefined, so the old expression
        // (`topic !== DEFAULT_TOPIC ? topic : isDM ? senderId : undefined`)
        // always produced `undefined`; the documented per-sender thread id
        // never existed (#392).
        MessageThreadId: isDM ? senderId : topic !== DEFAULT_TOPIC ? topic : undefined,
        Timestamp: timestamp,
        WasMentioned: kind !== "dm" ? effectiveWasMentioned : undefined,
        CommandAuthorized: commandAuthorized,
        OriginatingChannel: "zulip" as const,
        OriginatingTo: to,
        MediaPath: mediaPaths[0],
        MediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
        MediaUrl: mediaUrls[0],
        MediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
        MediaType: mediaTypes[0],
        MediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
        ConversationTurn: conversationTurn,
        SessionGapSeconds: sessionGapSeconds,
        TopicChanged: topicChanged,
      });

      if (kind === "dm") {
        const sessionCfg = cfg.session;
        const storePath = core.channel.session.resolveStorePath(sessionCfg?.store, {
          agentId: route.agentId,
        });
        await core.channel.session.updateLastRoute({
          storePath,
          sessionKey: route.mainSessionKey,
          deliveryContext: {
            channel: "zulip",
            to,
            accountId: route.accountId,
          },
        });
      }

      // Fire message_received hook so plugins (e.g. Honcho memory) can
      // capture sender attribution before OpenClaw strips the metadata block.
      try {
        const canonical = deriveInboundMessageHookContext(ctxPayload);
        const hookRunner = getGlobalHookRunner();
        if (hookRunner?.hasHooks?.("message_received")) {
          fireAndForgetBoundedHook(
            () =>
              hookRunner.runMessageReceived(
                toPluginMessageReceivedEvent(canonical),
                toPluginMessageContext(canonical),
              ),
            "zulip: message_received plugin hook failed",
          );
        }
      } catch (hookErr) {
        logger?.debug?.("zulip message_received hook error", {
          accountId: account.accountId,
          messageId,
          error: String(hookErr),
        });
      }

      const previewLine = bodyText.slice(0, 200).replace(/\n/g, "\\n");
      logger?.info?.("zulip inbound dispatch", {
        accountId: account.accountId,
        messageId,
        senderId: maskPII(senderId),
        from: maskPII(ctxPayload.From),
        to: maskPII(ctxPayload.To),
        sessionKey: maskPII(sessionKey),
        len: bodyText.length,
        preview: maskPII(previewLine),
      });

      // on the Zulip API round-trip.
      logger?.info?.("zulip reaction add start", {
        accountId: account.accountId,
        messageId,
        emoji: reactionStart,
      });
      void addReactionSafe({
        client,
        messageId,
        emojiName: reactionStart,
        reactionsEnabled,
        logVerbose: logVerboseMessage,
      });

      const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
        cfg,
        agentId: route.agentId,
        channel: "zulip",
        accountId: account.accountId,
      });

      // One run at a time per session when `queueMode: "followup"`: a message
      // arriving mid-run waits its turn (and is marked ⏳ while it waits) rather
      // than being steered into the running turn. With the default `off` this is
      // a pass-through — `run` just calls the task.
      // Every dispatched message is recorded, not just command-looking ones.
      // Gating this on `hasControlCommand` (#326, cause 1) meant ordinary traffic —
      // i.e. almost all of it — left no inbound record at all, so "the channel is
      // quietly not delivering" and "the channel is fine" read identically in the
      // file that is supposed to be the durable evidence. The host's own detector's
      // verdict is kept as a field rather than used as a filter.
      void auditLogger.log({
        ts: new Date().toISOString(),
        event: "dispatch_turn",
        accountId: account.accountId,
        direction: "inbound",
        messageId,
        isDM: String(isDM),
        hasControlCommand: String(hasControlCommand),
        isControlCommand: String(isControlCommand),
        allowTextCommands: String(allowTextCommands),
        commandAuthorized: String(commandAuthorized),
      });
      const dispatchOutcome = await sessionDispatchQueue.run(
        sessionKey,
        () =>
          dispatchZulipReply({
            core,
            cfg,
            account,
            route,
            client,
            ctxPayload,
            isDM,
            senderId,
            senderNumericId: Number(message.sender_id),
            streamId,
            topic,
            messageId,
            botUsername,
            onModelSelected,
            prefixOptions,
            tableMode,
            textLimit,
            to,
            statusSink: opts.statusSink,
            logVerboseMessage,
            placeholderMessageIdPromise: placeholderPromise,
            maxMessageLength: account.maxMessageLength ?? 20000,
            traceManager: activityTraceManager,
            traceTitle: preview,
            contextLine,
            abortSignal,
            // A control command's reply arrives marked as a status notice, which
            // the deliver path suppresses for agent runs. Keying off the host's
            // own detection keeps this true for every command, not a list.
            isCommandTurn: isControlCommand && commandAuthorized,
            onDeliverSkipped: (info) => {
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "deliver_skipped",
                accountId: account.accountId,
                direction: "outbound",
                messageId,
                reason: info.reason,
                isCommandTurn: String(info.isCommandTurn),
                textLen: String(info.textLen),
              });
            },
            onDeliverEmpty: (info) => {
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "deliver_empty",
                accountId: account.accountId,
                direction: "outbound",
                messageId,
                isCommandTurn: String(info.isCommandTurn),
                elapsedMs: String(info.elapsedMs),
                ...(info.deliveryError ? { deliveryError: info.deliveryError } : {}),
              });
            },
            onDeliverError: (info) => {
              // Partial delivery: the reply is in the room but truncated. A
              // clean `deliver_payload` + no further record would hide that
              // (#374).
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "deliver_partial",
                accountId: account.accountId,
                direction: "outbound",
                messageId,
                deliveredAny: String(info.deliveredAny),
                isCommandTurn: String(info.isCommandTurn),
                elapsedMs: String(info.elapsedMs),
                error: info.error,
              });
            },
            onDeliverPayload: (info) => {
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "deliver_payload",
                accountId: account.accountId,
                direction: "outbound",
                messageId,
                isStatusNotice: String(info.isStatusNotice),
                isCompactionNotice: String(info.isCompactionNotice),
                isFallbackNotice: String(info.isFallbackNotice),
                isError: String(info.isError),
                textLen: String(info.textLen),
              });
            },
            onDispatchError: (info) => {
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "dispatch_failed",
                accountId: account.accountId,
                direction: "inbound",
                messageId,
                cancelled: String(info.cancelled),
                isCommandTurn: String(info.isCommandTurn),
                elapsedMs: String(info.elapsedMs),
                // Masked: host errors routinely embed the session key, which contains
                // the sender's email.
                error: maskPII(info.error.slice(0, 200)),
              });
            },
            onDeliverFallback: (info) => {
              void auditLogger.log({
                ts: new Date().toISOString(),
                event: "deliver_fallback",
                accountId: account.accountId,
                direction: "outbound",
                messageId,
                textLen: String(info.textLen),
                chunks: String(info.chunks),
                isCommandTurn: String(info.isCommandTurn),
              });
            },
          }),
        {
          onQueued: () => {
            logger?.info?.("zulip message queued behind an active run", {
              accountId: account.accountId,
              messageId,
              sessionKey: maskPII(sessionKey),
            });
            // Logs do not surface on every host (see AGENTS.md) and the ⏳ that
            // makes the wait visible is removed the moment the turn starts — so
            // the audit file is the only durable proof that the queue engaged.
            void auditLogger.log({
              ts: new Date().toISOString(),
              event: "message_queued",
              accountId: account.accountId,
              direction: "inbound",
              messageId,
              sessionKey: maskPII(sessionKey),
              waiting: String(sessionDispatchQueue.waitingCount(sessionKey)),
            });
            void addReactionSafe({
              client,
              messageId,
              emojiName: queueWaitingReaction,
              reactionsEnabled,
              logVerbose: logVerboseMessage,
            });
          },
          onDequeued: () => {
            void auditLogger.log({
              ts: new Date().toISOString(),
              event: "message_dequeued",
              accountId: account.accountId,
              direction: "inbound",
              messageId,
              sessionKey: maskPII(sessionKey),
            });
            void removeReactionSafe({
              client,
              messageId,
              emojiName: queueWaitingReaction,
              reactionsEnabled,
              logVerbose: logVerboseMessage,
            });
          },
          onCancelled: () => {
            // The gateway stopped before this queued turn started. Release the
            // dedupe claim the message made on arrival, so a restart processes
            // it instead of dropping it as a duplicate (#372).
            void getDedupeStore()
              .then((store) => store.release(dedupeKey))
              .catch(() => undefined);
            void auditLogger.log({
              ts: new Date().toISOString(),
              event: "dispatch_cancelled",
              accountId: account.accountId,
              direction: "inbound",
              messageId,
              sessionKey: maskPII(sessionKey),
              reason: "monitor_stop",
            });
          },
        },
      );

      // `deliver_empty` is the durable record; this is its room-visible
      // counterpart (#345). A cancelled run is not a silent run.
      const dispatchError = dispatchOutcome?.dispatchError;
      const silentRun =
        !dispatchError && !dispatchOutcome?.cancelled && !dispatchOutcome?.deliveredAny;

      if (reactionsEnabled) {
        if (reactionClearOnFinish) {
          logger?.info?.("zulip reaction remove start", {
            accountId: account.accountId,
            messageId,
            emoji: reactionStart,
          });
          void removeReactionSafe({
            client,
            messageId,
            emojiName: reactionStart,
            reactionsEnabled,
            logVerbose: logVerboseMessage,
          });
        }
        if (dispatchError || silentRun) {
          logger?.info?.("zulip reaction add error", {
            accountId: account.accountId,
            messageId,
            emoji: reactionError,
          });
          void addReactionSafe({
            client,
            messageId,
            emojiName: reactionError,
            reactionsEnabled,
            logVerbose: logVerboseMessage,
          });
          // A silent run is not an error: the #345 notice below is the right
          // message. Posting "I encountered an error" as well made a successful
          // action-path reply look like a double failure (found live).
          if (dispatchError) {
            if (placeholderPromise) {
              void (async () => {
                const phId =
                  placeholderMessageId ?? (await placeholderPromise.catch(() => undefined));
                if (phId) {
                  try {
                    await editZulipMessage(client, {
                      messageId: phId,
                      content: "❌ Error — could not generate response",
                    });
                  } catch (editErr) {
                    logVerboseMessage(
                      `zulip placeholder error cleanup failed: ${String(editErr)}`,
                    );
                  }
                }
              })();
            }
            // UX: Best-effort send an explanatory reply when dispatch fails in channels
            if (!isDM) {
              void sendMessageZulip(
                to,
                "⚠️ I encountered an error processing this message. Please try again.",
                {
                  accountId: account.accountId,
                  topic,
                },
              ).catch(() => undefined);
            }
          }
          if (silentRun) {
            // A run that delivered nothing used to keep its green ✅ and say
            // nothing, which is indistinguishable from being ignored (#345).
            // Edit the placeholder when one exists so the notice is not a
            // second message in the topic.
            void (async () => {
              const notice = "⚠️ No reply was produced for this request.";
              const phId =
                placeholderMessageId ?? (await placeholderPromise?.catch(() => undefined));
              if (phId) {
                try {
                  await editZulipMessage(client, { messageId: phId, content: notice });
                  return;
                } catch (editErr) {
                  logVerboseMessage(
                    `zulip placeholder silent-run cleanup failed: ${String(editErr)}`,
                  );
                }
              }
              await sendMessageZulip(to, notice, {
                accountId: account.accountId,
                topic,
              }).catch(() => undefined);
            })();
          }
        } else {
          logger?.info?.("zulip reaction add success", {
            accountId: account.accountId,
            messageId,
            emoji: reactionSuccess,
          });
          void addReactionSafe({
            client,
            messageId,
            emojiName: reactionSuccess,
            reactionsEnabled,
            logVerbose: logVerboseMessage,
          });
        }
      }

      // Mark processed message as read (best-effort, don't block inbound completion)
      void updateZulipMessageFlag(client, {
        messageId,
        flag: "read",
        op: "add",
      }).catch((err) => {
        logVerboseMessage(`zulip mark-read failed: ${String(err)}`);
      });

      opts.statusSink?.({ lastInboundAt: Date.now() });
    };

    const streams = account.streams ?? ["*"];
    // Ask for reaction events only when a trigger is actually configured: an
    // unconfigured account should not pay for the extra event type. The queue
    // manager re-registers when this set changes, so enabling triggers later
    // cannot be silently ignored by a persisted queue (#297).
    const eventTypes = reactionTriggerConfig.enabled ? ["message", "reaction"] : ["message"];
    const queueManager = new ZulipQueueManager({
      accountId: account.accountId,
      runtime: core,
      desiredEventTypes: eventTypes,
      desiredRegistrationKey: resolveZulipQueueRegistrationKey(streams),
      registerFn: async () => {
        return await registerZulipQueue(client, { eventTypes, streams });
      },
    });

    // Reaction triggers (#297) only work where Zulip actually delivers reaction
    // events: to *subscribers* of the stream. `message` events arrive even for
    // unsubscribed streams (the queue uses `all_public_streams`), so the gap is
    // invisible — the trigger simply never fires, with nothing in the logs.
    // Report it once at startup, at warn level (plugin info logs do not surface
    // on every host; that is how this went unnoticed in the field).
    if (reactionTriggerConfig.enabled) {
      try {
        const subscriptions = await fetchZulipSubscriptions(client);
        const subscribed = subscriptions.map((s) => s.name ?? "").filter(Boolean);
        const missing = findUnsubscribedStreams({ monitored: streams, subscribed });
        if (missing.length > 0) {
          // Warn *and* audit: plugin child-logger output does not reach the host
          // log on every host (verified on Termux: zero plugin lines in the
          // gateway log), and the audit file is what actually survives.
          logger?.warn?.(
            "zulip reaction triggers will not fire in monitored streams the bot is not subscribed to",
            { accountId: account.accountId, missing: missing.join(", "), subscribed: subscribed.join(", ") || "(none)" },
          );
          void auditLogger.log({
            ts: new Date().toISOString(),
            event: "reaction_trigger_subscription_gap",
            accountId: account.accountId,
            direction: "inbound",
            missing: missing.join(", "),
            subscribed: subscribed.join(", "),
          });
        } else if (streams.includes("*")) {
          // "*" cannot be verified: state the requirement and the current list.
          logger?.warn?.(
            "zulip reaction triggers: Zulip delivers reaction events only for streams the bot is subscribed to; monitoring '*' cannot be verified",
            { accountId: account.accountId, subscribed: subscribed.join(", ") || "(none)" },
          );
        } else {
          logger?.info?.("zulip reaction triggers: bot is subscribed to every monitored stream", {
            accountId: account.accountId,
            streams: streams.join(", "),
          });
        }
      } catch (err) {
        logger?.warn?.("zulip reaction trigger subscription check failed", {
          accountId: account.accountId,
          error: String(err),
        });
      }
    }

    let pollBackoffMs = 0;
    // Idle backoff + log throttle state for the heartbeat-only path (see polling.ts).
    let idleBackoffMs = 0;
    const idleLogState = { lastAt: 0 };

    const resetPollBackoff = () => {
      pollBackoffMs = 0;
    };

    // One limiter for every inbound turn (plain message or reaction trigger),
    // upstream of `sessionDispatchQueue` so a queued message is not counted
    // twice (#337).
    const senderRateLimiter = createSenderRateLimiter({
      maxRate: account.maxMessagesPerMinute ?? 60,
    });

    const processMessage = async (message: ZulipMessage): Promise<void> => {
      const senderId = message.sender_email || String(message.sender_id ?? "");
      const verdict = senderRateLimiter.check(senderId);
      if (!verdict.allowed) {
        logger?.warn?.("zulip rate limit exceeded", {
          accountId: account.accountId,
          senderId: maskPII(senderId),
          limit: verdict.limit,
          count: verdict.count,
        });
        void auditLogger.logRateLimitExceeded(account.accountId, {
          senderId: maskPII(senderId),
          limit: verdict.limit,
        });
        return;
      }

      try {
        await handleMessage(message);
      } catch (err) {
      logger?.error?.("zulip message handler failed", {
        accountId: account.accountId,
        messageId: message.id,
        error: String(err),
      });
      }
    };

    /**
     * In-channel action trigger (#297).
     *
     * A configured reaction on the bot's own message becomes an explicit turn
     * for that stream/topic session. This function only resolves *which*
     * conversation is being triggered; every authorisation, policy and
     * rate-limit decision is made by the normal message path, about the human
     * who reacted, so a reaction can never be an authorisation bypass.
     */
    const handleReaction = async (event: ZulipReactionEvent): Promise<void> => {
      const matched = matchReactionTrigger(event, reactionTriggerConfig);
      if (!matched) return;

      try {
        // A replayed reaction event must not cost two API calls (resolve the
        // user, then fetch the target message) before the normal dedupe check
        // in `handleMessage` sees it (#372). This is a non-claiming peek, so
        // the real claim still happens on the dispatch path.
        const earlyKey = reactionDedupeKey(account.accountId, {
          messageId: matched.messageId,
          emoji: matched.emoji,
          userId: matched.userId,
        });
        if ((await getDedupeStore()).has(earlyKey)) {
          logger?.info?.("zulip reaction trigger dedupe hit", {
            accountId: account.accountId,
            messageId: matched.messageId,
            emoji: matched.emoji,
          });
          return;
        }

        // The live reaction event carries `user_id` only — there is no `user`
        // object, so no email (verified against the Zulip API). Allowlists are
        // written against emails, and `handleMessage` derives its sender from
        // `sender_email`, so the email must be resolved here. Without this the
        // synthetic turn carried a numeric id, every email-based allowlist
        // rejected it, and the drop was invisible.
        const resolved = { ...matched };
        if (!resolved.userEmail) {
          const user = await fetchZulipUser(client, resolved.userId).catch(() => undefined);
          resolved.userEmail = user?.email?.trim() || undefined;
          resolved.userName = resolved.userName ?? (user?.full_name?.trim() || undefined);
        }
        if (!resolved.userEmail) {
          // Fail closed *and say so*: dispatching without an authorizable sender
          // would only produce a silent policy drop.
          logger?.warn?.(
            "zulip reaction trigger dropped: could not resolve the reacting user's email",
            {
              accountId: account.accountId,
              messageId: resolved.messageId,
              emoji: resolved.emoji,
              userId: resolved.userId,
            },
          );
          return;
        }

        const target = await fetchZulipMessage(client, resolved.messageId);
        if (
          !isEligibleTargetMessage(target, {
            anyMessage: reactionTriggerConfig.anyMessage,
            botUserId,
            botEmail,
          }) ||
          !target
        ) {
          logger?.info?.("zulip reaction trigger ignored: ineligible target message", {
            accountId: account.accountId,
            messageId: resolved.messageId,
            emoji: resolved.emoji,
          });
          return;
        }

        const streamName =
          typeof target.display_recipient === "string" ? target.display_recipient.trim() : "";
        if (!streamName) {
          logger?.info?.("zulip reaction trigger ignored: no stream name", {
            accountId: account.accountId,
            messageId: resolved.messageId,
          });
          return;
        }
        // Only streams this account is configured to watch.
        if (!isMonitoredStream(streamName, streams)) {
          logger?.info?.("zulip reaction trigger ignored: stream not monitored", {
            accountId: account.accountId,
            streamName,
          });
          return;
        }

        const topic = target.subject?.trim() || DEFAULT_TOPIC;
        logger?.info?.("zulip reaction trigger fired", {
          accountId: account.accountId,
          messageId: resolved.messageId,
          emoji: resolved.emoji,
          senderId: maskPII(resolved.userEmail),
          stream: maskPII(streamName),
          topic,
        });
        void auditLogger.log({
          ts: new Date().toISOString(),
          event: "reaction_trigger",
          accountId: account.accountId,
          direction: "inbound",
          messageId: resolved.messageId,
          emoji: resolved.emoji,
          sender: maskPII(resolved.userEmail),
        });

        // Dispatched through `processMessage`, the same gate as a plain
        // message: policy, allowlists and the per-sender rate limit (which the
        // synthetic message consumes under the reacting human's identity).
        // Calling `handleMessage` directly here bypassed the limiter (#337).
        await processMessage(
          buildReactionTriggerMessage({ target, matched: resolved, streamName, topic }),
        );
      } catch (err) {
        logger?.error?.("zulip reaction trigger failed", {
          accountId: account.accountId,
          messageId: matched.messageId,
          error: String(err),
        });
      }
    };

    // Session recovery: scan recent DMs for messages with stale 👀 reactions
    // (no ✅/⚠️, no response) and re-dispatch them with a fresh session key.
    // Only runs when explicitly enabled by the user.
    if (account.config.enableSessionRecovery === true) {
      logger?.info?.("zulip session recovery is enabled — scanning recent DMs for interrupted messages", {
        accountId: account.accountId,
      });
      try {
        const { recoverInterruptedMessages } = await import("./recovery.js");
        await recoverInterruptedMessages({
          client,
          botEmail,
          botUserId,
          botUsername,
          baseUrl,
          accountId: account.accountId,
          reactionStart,
          reactionSuccess,
          reactionError,
          logVerboseMessage,
          logger,
          // Go through the shared dispatcher, not `handleMessage`: recovery is
          // a third caller of the inbound path, and it must consume the
          // per-sender rate limit like the poll and reaction paths do (#372).
          handleMessage: processMessage,
        });
      } catch (recoveryErr) {
        logger?.error?.("zulip recovery: startup failed", {
          accountId: account.accountId,
          error: String(recoveryErr),
        });
      }
    }

    if (account.streaming === false) {
      logger?.info?.("zulip monitoring disabled by configuration", {
        accountId: account.accountId,
      });
      return;
    }

    logger?.info?.("zulip monitor loop entering", { accountId: account.accountId });
    while (!abortSignal.aborted) {
      try {
        const result = await pollOnce({
          client,
          queueManager,
          core,
          accountId: account.accountId,
          opts: { ...opts, abortSignal },
          pollBackoffMs,
          idleBackoffMs,
          idleLogState,
          resetPollBackoff,
          processMessage,
          processReaction: reactionTriggerConfig.enabled ? handleReaction : undefined,
        });
        pollBackoffMs = result.pollBackoffMs;
        idleBackoffMs = result.idleBackoffMs;
        if (!result.shouldContinue) {
          break;
        }
      } catch (err: any) {
        logger?.error?.("zulip monitor loop error", {
          accountId: opts.accountId,
          error: String(err),
        });
        opts.statusSink?.({
          connected: false,
          lastError: String(err),
        });
        await delay(5000);
      }
    }
    logger?.info?.("zulip monitor loop exited", {
      accountId: account.accountId,
      aborted: abortSignal.aborted,
    });
    void auditLogger.logMonitorStop(account.accountId, abortSignal.aborted ? "aborted" : "finished");

    // Deliberately DO NOT delete the event queue on shutdown. Deleting it while
    // the persisted queue metadata (queue id + last event id) survives means the
    // next start connects to a queue the server already destroyed: one wasted
    // request, a 1s stall, and a window in which inbound messages are lost. The
    // server expires idle queues by itself; keeping the id lets a fast restart
    // resume where it left off.
    // duplicate message processing after restart.
    // Drain (bounded) before flushing: a queued turn whose dedupe key was
    // already claimed but never ran would otherwise be lost silently (#372).
    const drained = await sessionDispatchQueue
      .shutdown(5_000)
      .catch(() => ({ pending: 0, timedOut: false }));
    if (drained.pending > 0 || drained.timedOut) {
      void auditLogger.log({
        ts: new Date().toISOString(),
        event: "dispatch_shutdown_pending",
        accountId: account.accountId,
        direction: "inbound",
        pending: String(drained.pending),
        timedOut: String(drained.timedOut),
      });
    }
    await dedupeStore?.flush().catch(() => undefined);
    // The queue write is debounced; a graceful stop must not lose the last id.
    await queueManager.flush().catch(() => undefined);
  } catch (err) {
    logger?.error?.("zulip monitor fatal error", {
      accountId: opts.accountId,
      error: String(err),
      stack: (err as Error)?.stack,
    });
    throw err;
  } finally {
    stopSessionArchiveRepair?.();
    if (monitorKey && activeMonitors.get(monitorKey) === monitorEntry) {
      activeMonitors.delete(monitorKey);
    }
    resolveMonitorDone?.();
    if (activityTraceAccountId) {
      // Only remove our own manager: a newer monitor for this account may
      // already have registered its own during a takeover (#372).
      unregisterActivityTraceManager(activityTraceAccountId, activityTraceManager);
      activityTraceAccountId = undefined;
      activityTraceManager = undefined;
    }
    logger?.info?.("zulip monitor stopped", {
      accountId: opts.accountId,
      reason: monitorEntry?.controller.signal.aborted ? "aborted" : "finished",
    });
  }
}
