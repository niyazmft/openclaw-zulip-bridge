/**
 * Per-stream `chatmode` overrides (#351).
 *
 * One loud stream otherwise forces `chatmode: onmessage` for the whole account,
 * or a per-stream account split that double-delivers shared streams. An override
 * changes the **trigger** for that stream only — the allowlists, the group
 * policy, the command gate and the rate limit still run.
 *
 * Input is a JSON record (object or JSON string) mapping stream name to
 * `{ chatmode }`. Matching is case-insensitive on both the stream name and the
 * key. Only `chatmode` is supported; anything malformed is ignored and warned
 * about rather than failing the account.
 */
import type { ZulipChatMode } from "../types.js";

const VALID_CHATMODES = new Set<string>(["oncall", "onmessage", "onchar"]);

export interface StreamOverride {
  chatmode?: ZulipChatMode;
}

export type StreamOverrides = Record<string, StreamOverride>;

export type StreamOverrideWarn = (message: string) => void;

/**
 * Normalises the configured `streamOverrides` value.
 *
 * Never throws: a malformed JSON string, a non-object, an oversized entry or an
 * unknown key is logged (when a warn sink is provided) and skipped, so a typo in
 * one stream cannot disable a whole account.
 */
export function resolveStreamOverrides(
  raw: unknown,
  warn?: StreamOverrideWarn,
): StreamOverrides {
  if (raw === undefined || raw === null) {
    return {};
  }

  let value: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) {
      return {};
    }
    try {
      value = JSON.parse(raw);
    } catch {
      warn?.("streamOverrides is not valid JSON; ignoring");
      return {};
    }
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    warn?.("streamOverrides must be an object; ignoring");
    return {};
  }

  const overrides: StreamOverrides = {};
  for (const [rawStream, rawEntry] of Object.entries(
    value as Record<string, unknown>,
  )) {
    const stream = rawStream.trim();
    if (!stream) {
      continue;
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      warn?.(`streamOverrides["${stream}"] is not an object; ignored`);
      continue;
    }

    const entry = rawEntry as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== "chatmode") {
        warn?.(`streamOverrides["${stream}"].${key} is not supported; ignored`);
      }
    }

    const chatmode = entry.chatmode;
    if (chatmode === undefined) {
      continue;
    }
    if (typeof chatmode !== "string" || !VALID_CHATMODES.has(chatmode)) {
      warn?.(
        `streamOverrides["${stream}"].chatmode must be oncall, onmessage or onchar; ignored`,
      );
      continue;
    }
    overrides[stream.toLowerCase()] = { chatmode: chatmode as ZulipChatMode };
  }
  return overrides;
}

/**
 * Returns the override `chatmode` for a stream (case-insensitive), or the
 * caller's fallback when the stream has none.
 */
export function resolveStreamChatmode(
  overrides: StreamOverrides,
  streamName: string | undefined,
  fallback: ZulipChatMode | undefined,
): ZulipChatMode | undefined {
  if (!streamName) {
    return fallback;
  }
  return overrides[streamName.trim().toLowerCase()]?.chatmode ?? fallback;
}
