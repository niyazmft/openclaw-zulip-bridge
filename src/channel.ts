import {
  createChatChannelPlugin,
  type ChannelAccountSnapshot,
} from "openclaw/plugin-sdk/channel-core";
// NOTE: `deleteAccountFromConfigSection` / `setAccountEnabledInConfigSection` are
// NOT exported from `plugin-sdk/channel-core` on any host version — importing them
// from there yields `undefined` at runtime and breaks the ESM entry outright
// (SyntaxError: does not provide an export named ...). They live on `plugin-sdk/core`.
// Guarded by `npm run check:compat`.
import {
  DEFAULT_ACCOUNT_ID,
  deleteAccountFromConfigSection,
  formatPairingApproveHint,
  normalizeAccountId,
  setAccountEnabledInConfigSection,
} from "openclaw/plugin-sdk/core";
import { setZulipRuntime } from "./runtime.js";
import type { ZulipConfig } from "./types.js";
import { zulipMessageActions } from "./actions.js";

import { ZulipChannelConfigSchema } from "./config-schema.js";
import { resolveZulipGroupRequireMention } from "./group-mentions.js";
import { looksLikeZulipTargetId, normalizeZulipMessagingTarget } from "./normalize.js";
import { getZulipRuntime } from "./runtime.js";
import { zulipSetupAdapter } from "./setup-core.js";
import { zulipSetupWizard } from "./setup-surface.js";
import {
  listZulipAccountIds,
  resolveDefaultZulipAccountId,
  resolveZulipAccount,
  type ResolvedZulipAccount,
} from "./zulip/accounts.js";
import { normalizeZulipBaseUrl } from "./zulip/client.js";
import { monitorZulipProvider } from "./zulip/monitor.js";
import { maskPII, formatZulipLog } from "./zulip/monitor-helpers.js";
import { auditOutboundSend } from "./zulip/outbound-audit.js";
import { probeZulip } from "./zulip/probe.js";
import { sendMessageZulip } from "./zulip/send.js";

export const zulipChannelMeta = {
  id: "zulip",
  label: "Zulip",
  selectionLabel: "Zulip (plugin)",
  detailLabel: "Zulip Bot",
  docsPath: "/channels/zulip",
  docsLabel: "zulip",
  blurb: "self-hosted Slack-style chat; install the plugin to enable.",
  systemImage: "bubble.left.and.bubble.right",
  order: 65,
  quickstartAllowFrom: true,
} as const;

function normalizeAllowEntry(entry: string): string {
  return entry
    .trim()
    .replace(/^(zulip|user):/i, "")
    .replace(/^@/, "")
    .toLowerCase();
}

function formatAllowEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("@")) {
    const username = trimmed.slice(1).trim();
    return username ? `@${username.toLowerCase()}` : "";
  }
  return trimmed.replace(/^(zulip|user):/i, "").toLowerCase();
}

export const zulipPlugin = createChatChannelPlugin<ResolvedZulipAccount>({
  base: {
    id: "zulip",
    meta: {
      ...zulipChannelMeta,
    },
    setup: zulipSetupAdapter,
    setupWizard: zulipSetupWizard,
    capabilities: {
      chatTypes: ["direct", "channel", "group", "thread"],
      threads: true,
      media: true,
    },
    streaming: {
      blockStreamingCoalesceDefaults: { minChars: 1500, idleMs: 1000 },
    },
    reload: { configPrefixes: ["channels.zulip"] },
    configSchema: ZulipChannelConfigSchema,
    config: {
      listAccountIds: (cfg) => listZulipAccountIds(cfg),
      resolveAccount: (cfg, accountId) => resolveZulipAccount({ cfg, accountId }),
      defaultAccountId: (cfg) => resolveDefaultZulipAccountId(cfg),
      setAccountEnabled: ({ cfg, accountId, enabled }) =>
        setAccountEnabledInConfigSection({
          cfg,
          sectionKey: "zulip",
          accountId,
          enabled,
          allowTopLevel: true,
        }),
      deleteAccount: ({ cfg, accountId }) =>
        deleteAccountFromConfigSection({
          cfg,
          sectionKey: "zulip",
          accountId,
          clearBaseFields: ["apiKey", "email", "url", "name"] as const,
        }),
      isConfigured: (account) => Boolean(account.apiKey && account.email && account.baseUrl),
      // Respect the resolved account's `enabled` flag. `() => true` made
      // account-level `enabled: false` a no-op on the floor host and reported
      // paused accounts as enabled on every host (#389).
      isEnabled: (account) => account.enabled !== false,
      describeAccount: (account) => ({
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: Boolean(account.apiKey && account.email && account.baseUrl),
        apiKeySource: account.apiKeySource,
        emailSource: account.emailSource,
        baseUrl: account.baseUrl,
      }),
      resolveAllowFrom: ({ cfg, accountId }) =>
        (resolveZulipAccount({ cfg, accountId }).config.allowFrom ?? []).map((entry) =>
          String(entry),
        ),
      formatAllowFrom: ({ allowFrom }) =>
        allowFrom.map((entry) => formatAllowEntry(String(entry))).filter(Boolean),
    },
    groups: {
      resolveRequireMention: resolveZulipGroupRequireMention,
    },
    actions: zulipMessageActions,
    messaging: {
      normalizeTarget: normalizeZulipMessagingTarget,
      targetResolver: {
        looksLikeId: looksLikeZulipTargetId,
        hint: "<stream:NAME[:topic]|user:email|#stream[:topic]|@email>",
      },
    },
    gateway: {
      startAccount: async (ctx: any) => {
        const account = ctx.account;
        if (!account?.apiKey || !account?.email || !account?.baseUrl) {
          throw new Error(
            `Zulip not configured for account "${ctx.accountId}" (missing apiKey, email, or baseUrl)`
          );
        }
        ctx.log?.info?.(`[zulip] [${ctx.accountId}] starting monitor via gateway`);
        const statusSink = (patch: Partial<ChannelAccountSnapshot>) => {
          ctx.setStatus?.({ accountId: ctx.accountId, ...patch });
        };
        await monitorZulipProvider({
          apiKey: account.apiKey,
          email: account.email,
          baseUrl: account.baseUrl,
          accountId: ctx.accountId,
          config: ctx.cfg,
          runtime: ctx.runtime,
          abortSignal: ctx.abortSignal,
          statusSink,
        });
      },
    },
  },
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      connected: false,
      lastConnectedAt: null,
      lastDisconnect: null,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },
    buildChannelSummary: ({ snapshot }) => {
      const zulipSnapshot = snapshot as ChannelAccountSnapshot & {
        apiKeySource?: string;
        emailSource?: string;
        baseUrl?: string | null;
      };
      return {
        configured: zulipSnapshot.configured ?? false,
        apiKeySource: zulipSnapshot.apiKeySource ?? "none",
        emailSource: zulipSnapshot.emailSource ?? "none",
        running: zulipSnapshot.running ?? false,
        connected: zulipSnapshot.connected ?? false,
        lastStartAt: zulipSnapshot.lastStartAt ?? null,
        lastStopAt: zulipSnapshot.lastStopAt ?? null,
        lastError: zulipSnapshot.lastError ?? null,
        baseUrl: zulipSnapshot.baseUrl ?? null,
        probe: zulipSnapshot.probe,
        lastProbeAt: zulipSnapshot.lastProbeAt ?? null,
      };
    },
    probeAccount: async ({ account, timeoutMs, cfg, statusSink }) => {
      const apiKey = account.apiKey?.trim();
      const email = account.email?.trim();
      const baseUrl = account.baseUrl?.trim();
      if (!apiKey || !email || !baseUrl) {
        return { ok: false, error: "apiKey, email, or url missing" };
      }
      
      return await probeZulip(baseUrl, email, apiKey, timeoutMs, {
        allowInsecureHttp: account.allowInsecureHttp,
      });
    },
    buildAccountSnapshot: ({ account, runtime, probe }) => {
      const snapshot: ChannelAccountSnapshot = {
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: Boolean(account.apiKey && account.email && account.baseUrl),
        apiKeySource: account.apiKeySource,
        emailSource: account.emailSource,
        baseUrl: account.baseUrl,
        running: runtime?.running ?? false,
        connected: runtime?.connected ?? false,
        lastConnectedAt: runtime?.lastConnectedAt ?? null,
        lastDisconnect: runtime?.lastDisconnect ?? null,
        lastStartAt: runtime?.lastStartAt ?? null,
        lastStopAt: runtime?.lastStopAt ?? null,
        lastError: runtime?.lastError ?? null,
        probe: probe
          ? {
              ...probe,
              email: probe.email ? maskPII(probe.email) : undefined,
            }
          : undefined,
        lastInboundAt: runtime?.lastInboundAt ?? null,
        lastOutboundAt: runtime?.lastOutboundAt ?? null,
      };
      return snapshot;
    },
  },
  security: {
    resolveDmPolicy: ({ cfg, accountId, account }) => {
      const resolvedAccountId = accountId ?? account.accountId ?? DEFAULT_ACCOUNT_ID;
      const zulipSection = cfg.channels?.zulip as ZulipConfig | undefined;
      const useAccountPath = Boolean(zulipSection?.accounts?.[resolvedAccountId]);
      const basePath = useAccountPath
        ? `channels.zulip.accounts.${resolvedAccountId}.`
        : "channels.zulip.";
      return {
        // Must stay equal to the default the monitor actually enforces
        // (`monitor.ts`, `accountSection.dmPolicy ?? account.config.dmPolicy ??
        // "pairing"`). The host reads this reported policy to decide whether DMs
        // are gated, so reporting "open" while the monitor demanded pairing let
        // the host believe anyone could DM while the plugin dropped them.
        policy: account.config.dmPolicy ?? "pairing",
        allowFrom: account.config.allowFrom ?? [],
        policyPath: `${basePath}dmPolicy`,
        allowFromPath: basePath,
        approveHint: formatPairingApproveHint("zulip"),
        normalizeEntry: (raw) => normalizeAllowEntry(raw),
      };
    },
    collectWarnings: ({ account, cfg }) => {
      const defaultGroupPolicy = cfg.channels?.defaults?.groupPolicy;
      const groupPolicy = account.config.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
      if (groupPolicy !== "open") {
        return [];
      }
      return [
        `- Zulip streams: groupPolicy="open" allows any member to trigger (mention-gated). Set channels.zulip.groupPolicy="allowlist" + channels.zulip.groupAllowFrom to restrict senders.`,
      ];
    },
  },
  pairing: {
    idLabel: "zulipUserId",
    normalizeAllowEntry: (entry) => normalizeAllowEntry(entry),
    notifyApproval: async ({ id, env }) => {
      env.logger.info(`[zulip] User ${maskPII(id)} approved for pairing`);
    },
  },
  outbound: {
    deliveryMode: "direct",
    chunker: (text, limit) => getZulipRuntime().channel.text.chunkMarkdownText(text, limit),
    chunkerMode: "markdown",
    textChunkLimit: 4000,
    resolveTarget: ({ to }) => {
      const trimmed = to?.trim();
      if (!trimmed) {
        return {
          ok: false,
          error: new Error(
            "Delivering to Zulip requires --to <stream:NAME[:topic]|user:email|#stream[:topic]|@email>",
          ),
        };
      }
      return { ok: true, to: trimmed };
    },
    sendText: async ({ to, text, accountId }) => {
      const result = await sendMessageZulip(to, text, {
        accountId: accountId ?? undefined,
      });
      // The agent's `message` tool lands here, not on the reply dispatcher, so this
      // is the only place its sends can be audited (#326, cause 2).
      auditOutboundSend({
        accountId: accountId ?? undefined,
        to,
        kind: "text",
        text,
        messageId: result.messageId,
      });
      return { channel: "zulip", ...result };
    },
    sendMedia: async ({ to, text, mediaUrl, accountId }) => {
      const result = await sendMessageZulip(to, text, {
        accountId: accountId ?? undefined,
        mediaUrl,
      });
      auditOutboundSend({
        accountId: accountId ?? undefined,
        to,
        kind: "media",
        text,
        hasMedia: true,
        messageId: result.messageId,
      });
      return { channel: "zulip", ...result };
    },
  },
  threading: { topLevelReplyToMode: "reply" },
});
