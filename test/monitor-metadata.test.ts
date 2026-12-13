import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { trackConversationMetadata } from "../src/zulip/monitor-helpers.js";

const monitorPath = path.resolve(process.cwd(), "src/zulip/monitor.ts");

// ── Unit tests for trackConversationMetadata ────────────────────────────────

test("trackConversationMetadata: first message has turn 1, gap 0, no topic change", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  const result = trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "general",
    isDM: false,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  assert.equal(result.conversationTurn, 1);
  assert.equal(result.sessionGapSeconds, 0);
  assert.equal(result.topicChanged, false);
});

test("trackConversationMetadata: second message increments turn and tracks gap", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  // First message
  trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "general",
    isDM: false,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  // Second message 5 seconds later
  const result = trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "general",
    isDM: false,
    now: 6000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  assert.equal(result.conversationTurn, 2);
  assert.equal(result.sessionGapSeconds, 5);
  assert.equal(result.topicChanged, false);
});

test("trackConversationMetadata: detects topic change in streams", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  // First message in topic "general"
  trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "general",
    isDM: false,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  // Second message in topic "updates"
  const result = trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "updates",
    isDM: false,
    now: 2000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  assert.equal(result.topicChanged, true);
});

test("trackConversationMetadata: separate sessions track independently", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  const r1 = trackConversationMetadata({
    sessionKey: "sess:A",
    channelId: "stream:1",
    topic: "t1",
    isDM: false,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  const r2 = trackConversationMetadata({
    sessionKey: "sess:B",
    channelId: "stream:2",
    topic: "t2",
    isDM: false,
    now: 2000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  assert.equal(r1.conversationTurn, 1);
  assert.equal(r2.conversationTurn, 1);
});

test("trackConversationMetadata: DMs do not track topic changes", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  const result = trackConversationMetadata({
    sessionKey: "dm:alice",
    channelId: "user:alice",
    topic: undefined,
    isDM: true,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  assert.equal(result.topicChanged, false);
});

test("trackConversationMetadata: first topic in stream does not count as changed", () => {
  const messageCounts = new Map<string, number>();
  const lastMessageTimes = new Map<string, number>();
  const lastTopicCache = new Map<string, string>();

  const result = trackConversationMetadata({
    sessionKey: "sess:1",
    channelId: "stream:42",
    topic: "new-topic",
    isDM: false,
    now: 1000,
    messageCounts,
    lastMessageTimes,
    lastTopicCache,
  });

  // First time seeing this stream — no previous topic to compare
  assert.equal(result.topicChanged, false);
  assert.equal(lastTopicCache.get("stream:42"), "new-topic");
});

// ── Source regression tests for monitor.ts ──────────────────────────────────

test("monitor source: context metadata tracking variables are present", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("messageCounts"), true);
  assert.equal(source.includes("lastMessageTimes"), true);
  assert.equal(source.includes("lastTopicCache"), true);
});

test("monitor source: context metadata fields are added to ctxPayload", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("ConversationTurn"), true);
  assert.equal(source.includes("SessionGapSeconds"), true);
  assert.equal(source.includes("TopicChanged"), true);
});

test("monitor source: error placeholder cleanup is present", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("editZulipMessage"), true);
  assert.equal(source.includes("❌ Error — could not generate response"), true);
});

test("monitor source: showThinkingPlaceholder is configurable and defaults off", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("showThinkingPlaceholder"), true);
  assert.equal(source.includes("Promise.resolve(undefined)"), true);
});

test("monitor source: DM session rotation is present", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("dmSessionTurnLimit"), true);
  assert.equal(source.includes("dmBaseMessageCounts"), true);
  assert.equal(source.includes(":session:"), true);
});

test("reply-handler source: typing indicator stops on first chunk delivery", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  assert.equal(source.includes("typingStopped"), true);
  assert.equal(source.includes("typingCallbacks.onIdle"), true);
  assert.equal(source.includes("onError: (err: unknown)"), true);
});

test("monitor source: start reaction is fire-and-forget", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("void addReactionSafe({"), true);
});

// ── Regression tests for fixed bugs ─────────────────────────────────────────

test("actions source: describeMessageTool returns action discovery, not channel meta (#376)", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/actions.ts"),
    "utf8",
  );
  assert.equal(source.includes("describeMessageTool: (params) =>"), true);
  assert.equal(source.includes("actions: listZulipActions(params?.cfg)"), true);
  assert.equal(source.includes("zulipChannelMeta"), false);
  assert.equal(source.includes("getChatChannelMeta"), false);
});

test("monitor source: startup work is deferred and footprint is logged (#287)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("const getDedupeStore = async"), true);
  assert.equal(
    source.includes("await dedupeStore.load();"),
    false,
    "the dedupe store must not load on the startup path",
  );
  assert.equal(source.includes("const ensureSessionArchiveRepair = ()"), true);
  assert.equal(source.includes("zulip monitor footprint"), true);
});

test("monitor source: low-priority audit fixes stay wired (#372)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");

  assert.ok(
    source.includes("handleMessage: processMessage"),
    "recovery must dispatch through the shared rate-limited path",
  );
  assert.ok(
    source.includes(":recovery:${Date.now()}"),
    "a recovered turn must get a fresh suffix on its resolved session key",
  );
  assert.equal(
    source.includes("_recoverySessionKey"),
    false,
    "the recovery path must not hardcode a DM-shaped session key",
  );

  const emptyBody = source.indexOf('auditInboundDrop("empty-body"');
  const download = source.indexOf("const { mediaPaths, mediaTypes, mediaUrls } = await downloadAttachments");
  assert.ok(emptyBody >= 0 && download > emptyBody, "attachments are downloaded after the empty-body gate");

  assert.ok(source.includes("store.release(dedupeKey)"), "a cancelled queued turn releases its dedupe claim");
  assert.ok(source.includes("dispatch_shutdown_pending"), "shutdown reports undrained turns");
});

test("actions-send source: the action path applies table conversion and refs (#372)", async () => {
  const source = await fs.readFile(path.resolve(process.cwd(), "src/actions-send.ts"), "utf8");
  assert.ok(source.includes("convertMarkdownTables(fullContent"), "table conversion must run on the action path");
  assert.ok(source.includes("renderZulipRefs(fullContent"), "refs rendering must run on the action path");
  assert.ok(source.includes("renderRefs = resolved.config.renderRefs === true"));
});

test("monitor source: a replayed reaction is deduped before the API calls (#372)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  const peek = source.indexOf("const earlyKey = reactionDedupeKey");
  const resolveUser = source.indexOf("await fetchZulipUser(client, resolved.userId)");
  assert.ok(peek >= 0 && resolveUser > peek, "the dedupe peek must precede user resolution");
  assert.ok(source.includes("(await getDedupeStore()).has(earlyKey)"));
});

test("monitor source: the system event carries no user text and ownership is enforced (#372)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  const event = source.slice(
    source.indexOf("core.system.enqueueSystemEvent("),
    source.indexOf("const timestamp =", source.indexOf("core.system.enqueueSystemEvent(")),
  );
  assert.ok(event.length > 0, "system event call not found");
  assert.equal(event.includes("preview"), false, "the body preview must not be a system event");
  assert.equal(event.includes("senderName"), false, "the display name must not be a system event");
  assert.ok(event.includes("received"), "the event is a fixed notification");
  assert.ok(source.includes("activeMonitors.set(monitorKey"), "a duplicate start must take ownership");
  assert.ok(source.includes("previousMonitor.controller.abort()"), "the previous monitor is aborted");
});

test("monitor source: traceMaxContent reaches the trace manager (#382)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(
    source.includes("traceMaxContent: accountSection.traceMaxContent ?? account.config.traceMaxContent"),
    true,
  );
});

test("reply-handler source: humanDelay is set to 0", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  assert.equal(source.includes("humanDelay: 0"), true);
});

test("reply-handler source: onIdle() guard with type check", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  // 2026.9.1 SDK: onIdle() is synchronous (returns void), so it is called
  // directly with optional chaining instead of a Promise truthiness guard.
  assert.equal(source.includes("typingCallbacks.onIdle?.()"), true);
  assert.equal(source.includes("deliverErr"), true);
  assert.equal(source.includes("zulip deliver error"), true);
});

test("monitor source: uses logger?.info instead of core.log", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  // Should have many logger?.info calls
  const loggerInfoCount = (source.match(/logger\?\..*info/g) || []).length;
  assert.ok(loggerInfoCount >= 10, `expected >=10 logger?.info calls, got ${loggerInfoCount}`);
  // Should have NO core.log calls except the startup one
  const coreLogLines = source.split("\n").filter((l) => l.includes("core.log") && !l.includes("core.logging"));
  assert.ok(coreLogLines.length <= 2, `expected <=2 core.log lines, got ${coreLogLines.length}`);
});

test("reply-handler source: truncateText helper is present", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  assert.equal(source.includes("function truncateText"), true);
  assert.equal(source.includes("[...message truncated]"), true);
});

test("monitor source: maxMessageLength is passed to dispatchZulipReply", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  assert.equal(source.includes("maxMessageLength:"), true);
});

test("monitor source: MessageThreadId is set for DMs", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  // Should set MessageThreadId for DMs to senderId
  assert.equal(source.includes("MessageThreadId: isDM ? senderId : topic !== DEFAULT_TOPIC ? topic : undefined"), true);
});

test("monitor source: conversation label includes Zulip topic (#274)", async () => {
  const source = await fs.readFile(monitorPath, "utf8");
  // Topic suffix feeds ConversationLabel AND GroupChannel (the gateway derives
  // the WebUI session title verbatim from GroupChannel)
  assert.equal(source.includes("topicSuffix"), true);
  assert.equal(source.includes("groupLabel: `${roomLabel}${topicSuffix}`"), true);
  assert.equal(source.includes("GroupChannel: streamName ? `#${streamName}${topicSuffix}` : undefined"), true);
});

test("reply-handler source: suppresses non-terminal tool error warnings (#273 #247)", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  assert.equal(source.includes("isReplyPayloadNonTerminalToolErrorWarning"), true);
  // The drop decision lives in shouldSkipPayload so it is unit-testable;
  // behavioural coverage is in test/command-reply-delivery.test.ts.
  assert.equal(source.includes('return "non-terminal tool error warning"'), true);
});

test("reply-handler source: suppresses compaction/fallback/status notices (#247), except on a command turn", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/reply-handler.ts"),
    "utf8",
  );
  assert.equal(source.includes("isCompactionNotice === true"), true);
  assert.equal(source.includes("isFallbackNotice === true"), true);
  assert.equal(source.includes("isStatusNotice === true"), true);
  // Command turns are the documented exception: the host answers a control
  // command with a status notice, and for a command that notice IS the reply.
  // Suppressing it made every slash command silently unanswered.
  assert.equal(source.includes("opts.isCommandTurn !== true"), true);
  assert.equal(source.includes("shouldSkipPayload(payload, { isCommandTurn })"), true);
});

test("send source: uses zulipLogger instead of core.log", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/zulip/send.ts"),
    "utf8",
  );
  assert.equal(source.includes("zulipLogger"), true);
  // Should have NO core.log calls (only core.logging)
  const coreLogLines = source.split("\n").filter((l) => l.includes("core.log") && !l.includes("core.logging"));
  assert.equal(coreLogLines.length, 0, `expected 0 core.log lines, got ${coreLogLines.length}`);
});

test("actions source: imports from split files", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/actions.ts"),
    "utf8",
  );
  assert.equal(source.includes("./actions-utils.js"), true);
  assert.equal(source.includes("./actions-send.js"), true);
  assert.equal(source.includes("./actions-messages.js"), true);
  assert.equal(source.includes("./actions-admin.js"), true);
});

test("actions-utils source: exports helper functions", async () => {
  const source = await fs.readFile(
    path.resolve(process.cwd(), "src/actions-utils.ts"),
    "utf8",
  );
  assert.equal(source.includes("export function splitStreamTarget"), true);
  assert.equal(source.includes("export function parseSendTarget"), true);
  assert.equal(source.includes("export function readMessageId"), true);
  assert.equal(source.includes("export function readBooleanParam"), true);
  assert.equal(source.includes("export function resolveTopicName"), true);
});
