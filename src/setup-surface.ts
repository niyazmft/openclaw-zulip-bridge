import {
  createStandardChannelSetupStatus,
  formatDocsLink,
  type ChannelSetupWizard,
} from "openclaw/plugin-sdk/setup";
import {
  DEFAULT_ACCOUNT_ID,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/core";
import {
  listZulipAccountIds,
  resolveZulipAccount,
  resolveDefaultZulipAccountId,
} from "./zulip/accounts.js";
import { normalizeZulipBaseUrl, zulipBaseUrlError } from "./zulip/client.js";
import { isZulipConfigured, zulipSetupAdapter } from "./setup-core.js";

const channel = "zulip" as const;
export { zulipSetupAdapter } from "./setup-core.js";

const ZULIP_SETUP_HELP_LINES = [
  "1) In Zulip: Settings -> Bots -> Add a new bot",
  "2) Bot type: 'Generic bot' is recommended",
  "3) Copy the bot's Email and API Key from 'Active bots'",
  "4) Site URL: the base URL (e.g., https://chat.example.com)",
  "",
  "Important: Enable streaming mode so the bot can receive messages.",
  "Tip: the bot must be a member of any stream you want it to monitor.",
  `Docs: ${formatDocsLink("/channels/zulip", "channels/zulip")}`,
];

function resolveSetupAccountId(cfg: OpenClawConfig, accountId: string): string {
  return accountId || resolveDefaultZulipAccountId(cfg) || DEFAULT_ACCOUNT_ID;
}

export const zulipSetupWizard: ChannelSetupWizard = {
  channel,
  // credentials array required by OpenClaw host's isDeclarativeChannelSetupWizard() check.
  // We keep our richer textInputs below; these credentials just satisfy the structural requirement.
  credentials: [],
  status: createStandardChannelSetupStatus({
    channelLabel: "Zulip",
    configuredLabel: "configured",
    unconfiguredLabel: "needs api key + email + url",
    configuredHint: "configured",
    unconfiguredHint: "needs setup",
    configuredScore: 2,
    unconfiguredScore: 1,
    resolveConfigured: ({ cfg }) =>
      listZulipAccountIds(cfg).some((accountId) =>
        isZulipConfigured(resolveZulipAccount({ cfg, accountId })),
      ),
  }),
  introNote: {
    title: "Zulip bot setup",
    lines: ZULIP_SETUP_HELP_LINES,
    shouldShow: ({ cfg, accountId }) =>
      !isZulipConfigured(
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }),
      ),
  },
  envShortcut: {
    prompt: "ZULIP_API_KEY + ZULIP_EMAIL + ZULIP_URL detected. Use env vars?",
    preferredEnvVar: "ZULIP_API_KEY",
    isAvailable: ({ cfg, accountId }) => {
      const resolvedAccountId = resolveSetupAccountId(cfg, accountId);
      if (resolvedAccountId !== DEFAULT_ACCOUNT_ID) {
        return false;
      }
      const resolved = resolveZulipAccount({ cfg, accountId: resolvedAccountId });
      const hasConfigValues = Boolean(
        resolved.config.apiKey?.trim() ||
          resolved.config.email?.trim() ||
          resolved.config.url?.trim() ||
          resolved.config.site?.trim() ||
          resolved.config.realm?.trim(),
      );
      return Boolean(
        process.env.ZULIP_API_KEY?.trim() &&
          process.env.ZULIP_EMAIL?.trim() &&
          process.env.ZULIP_URL?.trim() &&
          !hasConfigValues,
      );
    },
    apply: ({ cfg }) => cfg,
  },
  textInputs: [
    {
      inputKey: "apiKey",
      message: "Enter Zulip API key",
      // Keep an existing/env value unless the operator explicitly replaces it,
      // so accepting the env shortcut does not write the env secret to disk.
      confirmCurrentValue: true,
      currentValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).apiKey ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_API_KEY?.trim()
          : undefined),
      initialValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).apiKey ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_API_KEY?.trim()
          : undefined),
      validate: ({ value }) => (value?.trim() ? undefined : "Zulip API key is required."),
      normalizeValue: ({ value }) => value.trim(),
    },
    {
      inputKey: "email",
      message: "Enter Zulip bot email",
      // Keep an existing/env value unless the operator explicitly replaces it,
      // so accepting the env shortcut does not write the env secret to disk.
      confirmCurrentValue: true,
      currentValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).email ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_EMAIL?.trim()
          : undefined),
      initialValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).email ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_EMAIL?.trim()
          : undefined),
      validate: ({ value }) => (value?.trim() ? undefined : "Zulip bot email is required."),
      normalizeValue: ({ value }) => value.trim(),
    },
    {
      inputKey: "httpUrl",
      message: "Enter Zulip site URL",
      // Keep an existing/env value unless the operator explicitly replaces it,
      // so accepting the env shortcut does not write the env secret to disk.
      confirmCurrentValue: true,
      currentValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).baseUrl ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_URL?.trim()
          : undefined),
      initialValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).baseUrl ??
        (resolveSetupAccountId(cfg, accountId) === DEFAULT_ACCOUNT_ID
          ? process.env.ZULIP_URL?.trim()
          : undefined),
      validate: (ctx) => {
        const trimmed = (ctx as { value?: string }).value?.trim();
        if (!trimmed) {
          return "Zulip site URL is required.";
        }
        // Accept plain http only when the operator already opted in, so
        // re-running the wizard on a trusted-network install still works.
        let allowInsecureHttp = false;
        try {
          const cfg = (ctx as { cfg?: any }).cfg;
          const accountId = (ctx as { accountId?: string }).accountId;
          if (cfg) {
            allowInsecureHttp = Boolean(
              resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) })
                .allowInsecureHttp,
            );
          }
        } catch {
          allowInsecureHttp = false;
        }
        return zulipBaseUrlError(trimmed, { allowInsecureHttp });
      },
      normalizeValue: (ctx) => {
        // An opted-in http/private URL must survive normalisation, or the
        // prompt accepts it and the patch drops it (#389).
        const value = ((ctx as { value?: string }).value ?? "").trim();
        let allowInsecureHttp = false;
        try {
          const cfg = (ctx as { cfg?: any }).cfg;
          const accountId = (ctx as { accountId?: string }).accountId;
          if (cfg) {
            allowInsecureHttp = Boolean(
              resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) })
                .allowInsecureHttp,
            );
          }
        } catch {
          allowInsecureHttp = false;
        }
        return normalizeZulipBaseUrl(value, { allowInsecureHttp }) ?? value;
      },
    },
    {
      // The host's wizard contract has no `selects` field, so the old
      // dmPolicy/streaming selects were never shown — and the patch then wrote
      // hardcoded defaults over the operator's config. Text inputs use a field
      // the host actually drives (#389).
      inputKey: "dmPolicy",
      message: "DM policy (open, pairing, allowlist, disabled) [pairing]",
      confirmCurrentValue: true,
      currentValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).config
          .dmPolicy ?? "pairing",
      initialValue: ({ cfg, accountId }) =>
        resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).config
          .dmPolicy ?? "pairing",
      validate: ({ value }) => {
        const normalized = (value ?? "").trim();
        if (!normalized) return undefined;
        return ["open", "pairing", "allowlist", "disabled"].includes(normalized)
          ? undefined
          : "DM policy must be one of: open, pairing, allowlist, disabled.";
      },
      normalizeValue: ({ value }) => value.trim() || "pairing",
    },
    {
      inputKey: "streaming",
      message: "Enable message receiving? (true/false) [true]",
      confirmCurrentValue: true,
      currentValue: ({ cfg, accountId }) =>
        String(
          resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).config
            .streaming ?? true,
        ),
      initialValue: ({ cfg, accountId }) =>
        String(
          resolveZulipAccount({ cfg, accountId: resolveSetupAccountId(cfg, accountId) }).config
            .streaming ?? true,
        ),
      validate: ({ value }) => {
        const normalized = (value ?? "").trim().toLowerCase();
        if (!normalized) return undefined;
        return normalized === "true" || normalized === "false"
          ? undefined
          : "Enter true or false.";
      },
      normalizeValue: ({ value }) => value.trim().toLowerCase() || "true",
    },
  ],
  disable: (cfg: OpenClawConfig) => ({
    ...cfg,
    channels: {
      ...cfg.channels,
      zulip: {
        ...cfg.channels?.zulip,
        enabled: false,
      },
    },
  }),
};
