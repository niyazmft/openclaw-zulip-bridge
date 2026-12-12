import fs from "node:fs";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
// NOTE: exported from `plugin-sdk/core` (and `setup`), NOT `account-core`.
// Importing it from `account-core` yields `undefined` at runtime.
// Guarded by `npm run check:compat`.
import { applyAccountNameToChannelSection } from "openclaw/plugin-sdk/core";
import { type ChannelSetupAdapter, createPatchedAccountSetupAdapter } from "openclaw/plugin-sdk/setup";
import { createSetupInputPresenceValidator } from "openclaw/plugin-sdk/setup-runtime";
import { resolveZulipAccount, type ResolvedZulipAccount } from "./zulip/accounts.js";
import { normalizeZulipBaseUrl, zulipBaseUrlError } from "./zulip/client.js";

const channel = "zulip" as const;

export function isZulipConfigured(account: ResolvedZulipAccount): boolean {
  return Boolean(account.apiKey?.trim() && account.email?.trim() && account.baseUrl?.trim());
}

export function resolveZulipAccountWithSecrets(cfg: OpenClawConfig, accountId: string) {
  return resolveZulipAccount({ cfg, accountId });
}

/** Reads a `--token-file` payload. The path is operator-supplied, never model output. */
function readTokenFile(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    const value = fs.readFileSync(filePath, "utf8").trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host's legacy setup fields include `url`/`baseUrl` as well as `httpUrl`,
 * and the wizard may pass the opt-in explicitly. Accept all of them so a flag
 * the host advertises is not silently dropped (#389).
 */
function rawSetupUrl(input: Record<string, unknown>): string | undefined {
  const value = input.httpUrl ?? input.url ?? input.baseUrl;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function allowInsecureHttpFor(
  input: Record<string, unknown>,
  cfg?: OpenClawConfig,
): boolean {
  if (input.allowInsecureHttp === true) return true;
  const section = cfg?.channels?.zulip as { allowInsecureHttp?: boolean } | undefined;
  return section?.allowInsecureHttp === true;
}

export const zulipSetupAdapter: ChannelSetupAdapter = createPatchedAccountSetupAdapter({
  channelKey: channel,
  validateInput: createSetupInputPresenceValidator({
    defaultAccountOnlyEnvError:
      "ZULIP_API_KEY/ZULIP_EMAIL/ZULIP_URL can only be used for the default account.",
    validate: ({ input, cfg, accountId }) => {
      const raw = input as Record<string, unknown>;
      const url = rawSetupUrl(raw);
      const allowInsecureHttp = allowInsecureHttpFor(raw, cfg);
      if (url) {
        const problem = zulipBaseUrlError(url, { allowInsecureHttp });
        if (problem) {
          return problem;
        }
      }

      if (raw.useEnv === true) {
        return null;
      }

      // The non-interactive path has no --email flag. Writing an account
      // without an email produced a config that `isConfigured` rejects at the
      // next start, while `channels add` reported success (#389).
      const defaultAccount = !accountId || accountId === "default";
      const email =
        (typeof raw.email === "string" && raw.email.trim()) ||
        (defaultAccount ? process.env.ZULIP_EMAIL?.trim() : undefined);
      const apiKey =
        (typeof raw.apiKey === "string" && raw.apiKey.trim()) ||
        (typeof raw.token === "string" && raw.token.trim()) ||
        (typeof raw.botToken === "string" && raw.botToken.trim()) ||
        readTokenFile(typeof raw.tokenFile === "string" ? raw.tokenFile : undefined) ||
        (defaultAccount ? process.env.ZULIP_API_KEY?.trim() : undefined);
      const urlFromEnv = defaultAccount
        ? process.env.ZULIP_URL?.trim() ||
          process.env.ZULIP_SITE?.trim() ||
          process.env.ZULIP_REALM?.trim()
        : undefined;

      if (!email) {
        return "Zulip setup requires the bot email. Run `openclaw channels add` interactively or set ZULIP_EMAIL for the default account.";
      }
      if (!url && !urlFromEnv) {
        return "Zulip setup requires the server URL (--http-url or the interactive prompt).";
      }
      if (!apiKey) {
        return "Zulip setup requires the bot API key (--token, --token-file or ZULIP_API_KEY for the default account).";
      }
      return null;
    },
  }),
  buildPatch: (input) => {
    const raw = input as Record<string, unknown>;
    const url = rawSetupUrl(raw);
    const baseUrl = normalizeZulipBaseUrl(url, {
      allowInsecureHttp: allowInsecureHttpFor(raw),
    });
    const apiKey =
      (typeof raw.apiKey === "string" && raw.apiKey.trim()) ||
      (typeof raw.token === "string" && raw.token.trim()) ||
      (typeof raw.botToken === "string" && raw.botToken.trim()) ||
      readTokenFile(typeof raw.tokenFile === "string" ? raw.tokenFile : undefined);
    // `--token-file` supplies the API key, not the bot email. Treating it as
    // the email made every request 401 with a filesystem path as the username
    // (#389).
    const email = typeof raw.email === "string" ? raw.email.trim() : undefined;
    const dmPolicy =
      typeof raw.dmPolicy === "string" && raw.dmPolicy.trim()
        ? raw.dmPolicy.trim()
        : undefined;
    const streamingRaw = raw.streaming;
    const streaming =
      streamingRaw === true || streamingRaw === "true"
        ? true
        : streamingRaw === false || streamingRaw === "false"
          ? false
          : undefined;

    // Patch only the keys the input actually carries. The old patch wrote
    // hardcoded `enabled: true`, `dmPolicy: "pairing"` and `streaming: true` on
    // every apply, re-enabling paused accounts and overwriting operator policy
    // (#389).
    return {
      ...(dmPolicy ? { dmPolicy } : {}),
      ...(streaming !== undefined ? { streaming } : {}),
      ...(raw.useEnv === true
        ? {}
        : {
            ...(apiKey ? { apiKey } : {}),
            ...(email ? { email } : {}),
            ...(baseUrl ? { url: baseUrl, site: baseUrl } : {}),
          }),
    };
  },
});
