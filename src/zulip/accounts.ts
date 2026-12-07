import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/core";
import { normalizeAccountId } from "openclaw/plugin-sdk/core";
import type { ZulipAccountConfig, ZulipChatMode, ZulipConfig } from "../types.js";
import { normalizeZulipBaseUrl } from "./client.js";

type ZulipTokenSource = "env" | "config" | "none";
type ZulipEmailSource = "env" | "config" | "none";
type ZulipBaseUrlSource = "env" | "config" | "none";

export type ResolvedZulipAccount = {
  accountId: string;
  enabled: boolean;
  name?: string;
  apiKey?: string;
  email?: string;
  baseUrl?: string;
  apiKeySource: ZulipTokenSource;
  emailSource: ZulipEmailSource;
  baseUrlSource: ZulipBaseUrlSource;
  config: ZulipAccountConfig;
  enableAdminActions?: boolean;
  chatmode?: ZulipChatMode;
  streamOverrides?: Record<string, { chatmode?: ZulipChatMode }>;
  oncharPrefixes?: string[];
  requireMention?: boolean;
  textChunkLimit?: number;
  blockStreaming?: boolean;
  blockStreamingCoalesce?: ZulipAccountConfig["blockStreamingCoalesce"];
  streaming?: boolean;
  streams?: string[];
  autoSendOnMissingTool?: boolean;
  showThinkingPlaceholder?: boolean;
  softGate?: boolean;
  dmSessionTurnLimit?: number;
  enableSessionRecovery?: boolean;
  maxMessagesPerMinute?: number;
  maxMessageLength?: number;
  /** Operator opt-in for plaintext http / private hosts (trusted network only). */
  allowInsecureHttp?: boolean;
};

function resolveZulipSection(cfg: OpenClawConfig): ZulipConfig | undefined {
  return cfg.channels?.zulip as ZulipConfig | undefined;
}

function listConfiguredAccountIds(cfg: OpenClawConfig): string[] {
  const accounts = resolveZulipSection(cfg)?.accounts;
  if (!accounts || typeof accounts !== "object") {
    return [];
  }
  return Object.keys(accounts).filter(Boolean);
}

export function listZulipAccountIds(cfg: OpenClawConfig): string[] {
  const ids = listConfiguredAccountIds(cfg);
  if (ids.length === 0) {
    return [DEFAULT_ACCOUNT_ID];
  }
  return ids.toSorted((a, b) => a.localeCompare(b));
}

export function resolveDefaultZulipAccountId(cfg: OpenClawConfig): string {
  const ids = listZulipAccountIds(cfg);
  if (ids.includes(DEFAULT_ACCOUNT_ID)) {
    return DEFAULT_ACCOUNT_ID;
  }
  return ids[0] ?? DEFAULT_ACCOUNT_ID;
}

function resolveAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
): ZulipAccountConfig | undefined {
  const accounts = resolveZulipSection(cfg)?.accounts;
  if (!accounts || typeof accounts !== "object") {
    return undefined;
  }
  return accounts[accountId] as ZulipAccountConfig | undefined;
}

function resolveZulipRequireMention(config: ZulipAccountConfig): boolean | undefined {
  if (config.chatmode === "oncall") {
    return true;
  }
  if (config.chatmode === "onmessage") {
    return false;
  }
  if (config.chatmode === "onchar") {
    return true;
  }
  return config.requireMention;
}

// Explicit env access (not dynamic process.env[name]) so ClawHub's static scan
// can match each referenced variable against the declared envVars in the
// manifest metadata (see package.json openclaw.envVars). Dynamic access trips
// the scanner's hasBroadEnvAccess heuristic and is always flagged.
function getZulipEnvSecret(
  name:
    | "ZULIP_API_KEY"
  | "ZULIP_EMAIL"
  | "ZULIP_URL"
  | "ZULIP_SITE"
  | "ZULIP_REALM"
  | "ZULIP_ALLOW_INSECURE_HTTP",
): string | undefined {
  switch (name) {
    case "ZULIP_API_KEY":
      return process.env.ZULIP_API_KEY?.trim();
    case "ZULIP_EMAIL":
      return process.env.ZULIP_EMAIL?.trim();
    case "ZULIP_URL":
      return process.env.ZULIP_URL?.trim();
    case "ZULIP_SITE":
      return process.env.ZULIP_SITE?.trim();
    case "ZULIP_REALM":
      return process.env.ZULIP_REALM?.trim();
    case "ZULIP_ALLOW_INSECURE_HTTP":
      return process.env.ZULIP_ALLOW_INSECURE_HTTP?.trim();
    default:
      return undefined;
  }
}

/** Parses a permissive boolean env value ("1", "true", "yes", "on"). */
function parseBooleanFlag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  return /^(1|true|yes|on)$/i.test(value);
}

function hasZulipEnvSecrets(): boolean {
  return (
    Boolean(getZulipEnvSecret("ZULIP_API_KEY")) &&
    Boolean(getZulipEnvSecret("ZULIP_EMAIL")) &&
    Boolean(getZulipEnvSecret("ZULIP_URL"))
  );
}

export function resolveZulipAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedZulipAccount {
  const accountId = normalizeAccountId(params.accountId);
  const zulipSection = resolveZulipSection(params.cfg);
  const accountConfig = resolveAccountConfig(params.cfg, accountId) ?? {};
  const { accounts: _ignored, ...baseConfig } = (zulipSection ?? {}) as ZulipConfig;
  const merged = { ...baseConfig, ...accountConfig };
  const baseEnabled = zulipSection?.enabled !== false;
  const accountEnabled = merged.enabled !== false;
  const enabled = baseEnabled && accountEnabled;

  const allowEnv = accountId === DEFAULT_ACCOUNT_ID;
  const envApiKey = allowEnv ? getZulipEnvSecret("ZULIP_API_KEY") : undefined;
  const envEmail = allowEnv ? getZulipEnvSecret("ZULIP_EMAIL") : undefined;
  const envUrl = allowEnv ? getZulipEnvSecret("ZULIP_URL") : undefined;
  const envSite = allowEnv ? getZulipEnvSecret("ZULIP_SITE") : undefined;
  const envRealm = allowEnv ? getZulipEnvSecret("ZULIP_REALM") : undefined;
  const envAllowInsecureHttp = allowEnv
    ? getZulipEnvSecret("ZULIP_ALLOW_INSECURE_HTTP")
    : undefined;
  // Env takes precedence for the default account, then config. Non-default
  // accounts are config-only, matching credential resolution.
  const allowInsecureHttp =
    parseBooleanFlag(envAllowInsecureHttp) ?? merged.allowInsecureHttp === true;
  const configApiKey = merged.apiKey?.trim();
  const configEmail = merged.email?.trim();
  const configUrl =
    accountConfig.url ??
    accountConfig.site ??
    accountConfig.realm ??
    baseConfig.url ??
    baseConfig.site ??
    baseConfig.realm;
  const configUrlTrimmed = configUrl?.trim();

  let apiKey: string | undefined;
  let email: string | undefined;
  let baseUrl: string | undefined;
  let apiKeySource: ZulipTokenSource = "none";
  let emailSource: ZulipEmailSource = "none";
  let baseUrlSource: ZulipBaseUrlSource = "none";

  const envUrlAny = envUrl || envSite || envRealm;

  if (allowEnv) {
    // Default account: Env-first, then config.
    apiKey = envApiKey || configApiKey;
    email = envEmail || configEmail;
    baseUrl = normalizeZulipBaseUrl(envUrlAny || configUrlTrimmed, { allowInsecureHttp });

    apiKeySource = envApiKey ? "env" : configApiKey ? "config" : "none";
    emailSource = envEmail ? "env" : configEmail ? "config" : "none";
    baseUrlSource = envUrlAny ? "env" : configUrlTrimmed ? "config" : "none";
  } else {
    // Non-default accounts: Config-only. No magic env discovery.
    apiKey = configApiKey;
    email = configEmail;
    baseUrl = normalizeZulipBaseUrl(configUrlTrimmed, { allowInsecureHttp });

    apiKeySource = configApiKey ? "config" : "none";
    emailSource = configEmail ? "config" : "none";
    baseUrlSource = configUrlTrimmed ? "config" : "none";
  }

  const requireMention = resolveZulipRequireMention(merged);

  return {
    accountId,
    enabled,
    name: merged.name?.trim() || undefined,
    apiKey,
    email,
    baseUrl,
    apiKeySource,
    emailSource,
    baseUrlSource,
    config: merged,
    enableAdminActions: merged.enableAdminActions,
    chatmode: merged.chatmode,
    streamOverrides: merged.streamOverrides,
    oncharPrefixes: merged.oncharPrefixes,
    requireMention,
    textChunkLimit: merged.textChunkLimit,
    blockStreaming: merged.blockStreaming,
    blockStreamingCoalesce: merged.blockStreamingCoalesce,
    streaming: merged.streaming,
    streams: merged.streams,
    autoSendOnMissingTool: merged.autoSendOnMissingTool,
    showThinkingPlaceholder: merged.showThinkingPlaceholder,
    softGate: merged.softGate,
    dmSessionTurnLimit: merged.dmSessionTurnLimit,
    enableSessionRecovery: merged.enableSessionRecovery,
    maxMessagesPerMinute: merged.maxMessagesPerMinute,
    maxMessageLength: merged.maxMessageLength,
    allowInsecureHttp,
  };
}

function listEnabledZulipAccounts(cfg: OpenClawConfig): ResolvedZulipAccount[] {
  return listZulipAccountIds(cfg)
    .map((accountId) => resolveZulipAccount({ cfg, accountId }))
    .filter((account) => account.enabled);
}
