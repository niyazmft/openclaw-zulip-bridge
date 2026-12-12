/**
 * Shared outbound secret guard.
 *
 * `secret-guard.ts` owns the matching primitives; this module owns the
 * *enforcement* so every send path behaves identically. It exists because
 * `blockSecretLeaks` used to be enforced in exactly one place — the reply
 * dispatcher's `sendMessageZulip` — while the channel **action** path (what the
 * agent's `message` tool and the CLI actually call) sent through the Zulip
 * client directly. On a host with the `message` tool available, the same text
 * that the reply path refused went out unguarded (#334).
 *
 * Invariants:
 * - The refusal message names the credential **kind** (config path or env var
 *   name), never the value.
 * - The audit line carries no message content, only the same summary.
 * - The guard is deterministic and local: it compares against values the process
 *   already holds. It is not DLP — a base64, split or reversed credential passes.
 */

import type { DataDirRuntime } from "./data-dir.js";
import { getAuditLogger } from "./audit-log.js";
import { resolveZulipAccount } from "./accounts.js";
import { getZulipRuntime } from "../runtime.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  accountKnownSecrets,
  collectKnownSecrets,
  describeLeakedSecrets,
  findLeakedSecrets,
  redactSecrets,
  type KnownSecret,
} from "./secret-guard.js";
import { loadMemoryValues, redactMemoryValues } from "./memory-guard.js";

/** Which path attempted the send. Recorded on the audit line. */
export type SecretGuardSource =
  | "reply"
  | "channel-outbound"
  | "channel-action"
  | "upload-caption"
  | "edit"
  | "trace";

export type OutboundGuardInput = {
  /** Text that is about to be transmitted (caption for an upload). */
  text: string;
  /** OpenClaw config tree; walked for credential-shaped values. */
  cfg: unknown;
  accountId?: string;
  /** The sending account's resolved API key — the one credential every install has. */
  apiKey?: string;
  /** `account.config.blockSecretLeaks === false` disables the guard. */
  enabled?: boolean;
  source: SecretGuardSource;
  /** Explicit data dir (the monitor already resolved one). */
  dataDir?: string;
  /** Runtime to resolve the data dir from when `dataDir` is absent. */
  runtime?: DataDirRuntime;
  logger?: {
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
  /** Additional known secrets (tests, caller-specific values). */
  extraSecrets?: KnownSecret[];
};

/** Returns the known credential values found in the outgoing text. */
export function findOutboundLeaks(input: OutboundGuardInput): KnownSecret[] {
  const secrets = collectKnownSecrets(input.cfg, [
    ...accountKnownSecrets(input.accountId, input.apiKey),
    ...(input.extraSecrets ?? []),
  ]);
  return findLeakedSecrets(input.text, secrets);
}

/**
 * Refuses the send when the text contains a known credential value.
 *
 * Throws the same user-facing error on every path, and records
 * `secret_leak_blocked` in the shared per-account audit log. Callers that
 * mutate existing messages (edits) should redact instead — see
 * `activity-trace.ts` — because blocking would leave a trace stale.
 */
export function enforceNoSecretLeak(input: OutboundGuardInput): void {
  if (input.enabled === false || !input.text) {
    return;
  }
  const leaked = findOutboundLeaks(input);
  if (leaked.length === 0) {
    return;
  }

  const summary = describeLeakedSecrets(leaked);
  input.logger?.warn?.("zulip outbound blocked: message contained host credentials", {
    accountId: input.accountId,
    source: input.source,
    leaked: summary,
  });
  try {
    void getAuditLogger(input.accountId?.trim() || "default", {
      dataDir: input.dataDir,
      runtime: input.runtime,
    }).log({
      ts: new Date().toISOString(),
      event: "secret_leak_blocked",
      accountId: input.accountId?.trim() || "default",
      direction: "outbound",
      source: input.source,
      leaked: summary,
    });
  } catch {
    // Diagnostics only: a broken audit write must never turn a refusal into a send.
  }
  throw new Error(
    `Refusing to send: the message contains ${summary}. Remove it and rotate the credential.`,
  );
}

export type ChannelActionGuardInput = {
  text: string;
  accountId?: string;
  /** Config from the action adapter; falls back to the runtime's current config. */
  cfg?: unknown;
  source: "channel-action" | "upload-caption";
  logger?: OutboundGuardInput["logger"];
};

/**
 * Enforces the guard on a channel-action send (`send`, `upload-file`).
 *
 * The config is supplied by the action adapter on the gateway path and falls
 * back to the runtime's current config, so a direct call — the CLI fallback, a
 * test — is still guarded rather than silently unguarded. When no account can be
 * resolved, the guard still runs against config and environment values; failing
 * closed there would break environments that legitimately have no account
 * section (the CLI fallback reads `openclaw.json` on a best-effort basis).
 */
export function guardChannelActionSend(input: ChannelActionGuardInput): void {
  const runtime = getZulipRuntime();
  const resolvedCfg =
    input.cfg ??
    (() => {
      try {
        return runtime.config?.current?.();
      } catch {
        return undefined;
      }
    })();

  let enabled = true;
  let apiKey: string | undefined;
  let resolvedAccountId = input.accountId;
  try {
    const account = resolveZulipAccount({
      cfg: (resolvedCfg ?? {}) as OpenClawConfig,
      accountId: input.accountId,
    });
    enabled = account.config.blockSecretLeaks !== false;
    apiKey = account.apiKey;
    resolvedAccountId = input.accountId ?? account.accountId;
  } catch {
    // Keep the guard on for config/env values when account resolution fails.
  }

  enforceNoSecretLeak({
    text: input.text,
    cfg: resolvedCfg,
    accountId: resolvedAccountId,
    apiKey,
    enabled,
    source: input.source,
    runtime,
    logger: input.logger,
  });
}

/**
 * Redacts known credentials from text that mutates an existing message.
 *
 * `sendMessageZulip` refuses a leak, which is right for a new message but wrong
 * for an edit: refusing leaves the old (possibly leaked) content in place. The
 * agent `edit` action and the activity trace therefore redact and proceed (#343).
 */
export function redactOutboundText(input: {
  text: string;
  cfg: unknown;
  accountId?: string;
  apiKey?: string;
  extraSecrets?: KnownSecret[];
}): { text: string; redacted: number } {
  const secrets = collectKnownSecrets(input.cfg, [
    ...accountKnownSecrets(input.accountId, input.apiKey),
    ...(input.extraSecrets ?? []),
  ]);
  const secretResult = redactSecrets(input.text, secrets);
  if (secretResult.redacted === 0 && !input.text) return secretResult;
  // Edits (agent edit, trace, thinking placeholder) must not rewrite a message
  // with personal memory either; redact rather than refuse (#401).
  try {
    const values = loadMemoryValues({
      cfg: input.cfg,
      runtime: getZulipRuntime(),
    });
    const memoryResult = redactMemoryValues(secretResult.text, values);
    return {
      text: memoryResult.text,
      redacted: secretResult.redacted + memoryResult.redacted,
    };
  } catch {
    return secretResult;
  }
}
