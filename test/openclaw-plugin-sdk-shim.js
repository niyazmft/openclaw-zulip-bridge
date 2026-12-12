export const DEFAULT_ACCOUNT_ID = 'default';

export function normalizeAccountId(value) {
  if (typeof value !== 'string') {
    return DEFAULT_ACCOUNT_ID;
  }
  const trimmed = value.trim();
  return trimmed || DEFAULT_ACCOUNT_ID;
}

export function jsonResult(payload) {
  return payload;
}

export function readNumberParam() {
  return undefined;
}

export function readStringParam(params, key, opts = {}) {
  const value = params?.[key];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
    if (opts.allowEmpty) return trimmed;
  }
  if (opts.required) {
    throw new Error(`Missing required param: ${key}`);
  }
  return undefined;
}

const noOp = () => undefined;

export const emptyPluginConfigSchema = () => ({});
export const definePluginEntry = (entry) => entry;
export const defineSetupPluginEntry = (entry) => entry;
export const defineChannelPluginEntry = (entry) => entry;
export const createChatChannelPlugin = (entry) => entry;
export const defineChannelTargetParser = (parser) => parser;
export const defineOnboardingProvider = (provider) => provider;
export const defineOnboardingStepResolver = (resolver) => resolver;
export const getChatChannelMeta = () => ({ accountId: DEFAULT_ACCOUNT_ID });
export const applyAccountNameToChannelSection = noOp;
export const deleteAccountFromConfigSection = noOp;
export const migrateBaseNameToDefaultAccount = noOp;
export const setAccountEnabledInConfigSection = noOp;

export const logInboundDrop = noOp;
export const formatInboundEnvelope = (params) => params;
export const logTypingFailure = noOp;
export const buildPendingHistoryContextFromMap = () => [];
export const DEFAULT_GROUP_HISTORY_LIMIT = 20;
export const recordPendingHistoryEntryIfEnabled = noOp;
// Mirrors the host's shape: monitor.ts reads `commandAuthorized`, not `allow`.
export const resolveControlCommandGate = () => ({
  commandAuthorized: true,
  shouldBlock: false,
});
export const requireOpenAllowFrom = noOp;
export const buildChannelConfigSchema = () => zodMock;
export const buildCatchallMultiAccountChannelSchema = () => zodMock;
export const buildDefaultChannelConfigSchemaOptions = () => ({});
export const createChannelConfigSectionSchema = () => zodMock;
export const markLegacyAlias = (v) => v;

export const createReplyPrefixOptions = () => ({});
export const createTypingCallbacks = () => ({ onStart: noOp, onStop: noOp });
export const isReplyPayloadNonTerminalToolErrorWarning = () => false;
export const resolveChannelMediaMaxBytes = () => 5 * 1024 * 1024;

export const createPatchedAccountSetupAdapter = (adapter) => adapter;
export const defineChannelSetupFlow = (flow) => flow;
export const resolveSetupFieldValue = () => undefined;
export const createSetupInputPresenceValidator = (config = {}) => (ctx = {}) => {
  // The real host validator checks required fields first and then runs the
  // caller's `validate`. Tests only need the custom branch, so run it and fall
  // back to success when it returns nothing.
  if (typeof config.validate === 'function') {
    const result = config.validate(ctx);
    if (result) return result;
  }
  return true;
};
export const createStandardChannelSetupStatus = () => ({ ok: true });
export const formatDocsLink = (label, url) => `${label}: ${url}`;
export const formatPairingApproveHint = () => '';

const zodMock = new Proxy(
  () => zodMock,
  {
    get: () => zodMock,
  },
);

export const z = zodMock;
export const MarkdownConfigSchema = zodMock;
export const DmPolicySchema = zodMock;
export const GroupPolicySchema = zodMock;
export const BlockStreamingCoalesceSchema = zodMock;

// Hook runtime stubs
export const deriveInboundMessageHookContext = (ctx) => ({
  from: ctx.From ?? '',
  to: ctx.To,
  content: ctx.RawBody ?? ctx.Body ?? '',
  body: ctx.Body,
  timestamp: typeof ctx.Timestamp === 'number' ? ctx.Timestamp : undefined,
  channelId: 'zulip',
  accountId: ctx.AccountId,
  conversationId: ctx.OriginatingTo ?? ctx.To ?? ctx.From,
  sessionKey: ctx.SessionKey,
  messageId: ctx.MessageSid,
  senderId: ctx.SenderId,
  senderName: ctx.SenderName,
  senderUsername: ctx.SenderUsername,
  provider: ctx.Provider,
  surface: ctx.Surface,
  isGroup: Boolean(ctx.GroupSubject || ctx.GroupChannel),
  groupId: Boolean(ctx.GroupSubject || ctx.GroupChannel) ? (ctx.OriginatingTo ?? ctx.To ?? ctx.From) : undefined,
});

export const fireAndForgetBoundedHook = (fn, label, _timeoutOrUndefined, _limits) => {
  try {
    const result = fn();
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch {}
};

export const toPluginMessageReceivedEvent = (canonical) => ({
  from: canonical.from,
  content: canonical.content,
  timestamp: canonical.timestamp,
  messageId: canonical.messageId,
  senderId: canonical.senderId,
  sessionKey: canonical.sessionKey,
  metadata: {
    provider: canonical.provider,
    surface: canonical.surface,
    senderId: canonical.senderId,
    senderName: canonical.senderName,
  },
});

export const toPluginMessageContext = (canonical) => ({
  channelId: canonical.channelId,
  accountId: canonical.accountId,
  conversationId: canonical.conversationId,
  sessionKey: canonical.sessionKey,
  messageId: canonical.messageId,
  senderId: canonical.senderId,
});

export const getGlobalHookRunner = () => null;

export const createInternalHookEvent = () => ({});
export const toInternalMessageReceivedContext = () => ({});
export const triggerInternalHook = () => {};
