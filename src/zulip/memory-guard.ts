/**
 * Stream-only personal-memory guard (#401).
 *
 * The agent can read `USER.md` / `MEMORY.md` and quote them in a stream reply.
 * Stream sessions are shared context, so identity details, handles, contact
 * addresses and similar notes leave the DM boundary. This module is the last hop
 * before Zulip and refuses a **stream** send when the text contains distinctive
 * values from those files.
 *
 * Invariants:
 * - **Streams only.** DMs are per-user and stay exempt.
 * - **Distinctive values, not whole-file matching.** Emails, handles, URLs and
 *   long IDs block on their own; ordinary values (a name, city, language) block
 *   only when at least two distinct values appear together, so "Hi <name>" is
 *   still delivered.
 * - **Never leak the value.** The refusal notice, error and audit line carry
 *   kinds/counts only.
 * - **Best effort.** Missing/unreadable files leave sends unaffected; a broken
 *   read must never fail a send. This is not DLP: paraphrase/normalization can
 *   evade it.
 * - **Edits redact, sends refuse.** Redaction is provided for the
 *   trace/placeholder/agent-edit paths, matching the credential guard.
 */
import fs from "node:fs";
import path from "node:path";
import { getZulipRuntime } from "../runtime.js";
import { resolveZulipDataDir } from "./data-dir.js";
import { getAuditLogger } from "./audit-log.js";

const MEMORY_FILE_NAMES = ["USER.md", "MEMORY.md"] as const;
const MAX_FILE_BYTES = 1_000_000;
const MAX_SANDBOX_DIRS = 50;

export type MemoryValueKind =
  | "email"
  | "handle"
  | "url"
  | "id"
  | "name"
  | "label"
  | "phrase";

export type MemoryValue = {
  value: string;
  kind: MemoryValueKind;
  /** High-sensitivity values block on their own. */
  high: boolean;
};

export type MemoryLeak = MemoryValue;

export class MemoryLeakBlockedError extends Error {
  readonly kinds: string[];
  readonly count: number;
  constructor(leaks: MemoryLeak[]) {
    const kinds = [...new Set(leaks.map((leak) => leak.kind))];
    super(
      "Refusing to send: the message contains personal memory from USER.md/MEMORY.md. Share it in a DM instead.",
    );
    this.name = "MemoryLeakBlockedError";
    this.kinds = kinds;
    this.count = leaks.length;
  }
}

type CacheEntry = { mtimeMs: number; size: number; values: MemoryValue[] };
const fileCache = new Map<string, CacheEntry>();

function cleanValue(value: string): string {
  return value.trim().replace(/^[.,;:!?()[\]{}'"`]+|[.,;:!?()[\]{}'"`]+$/g, "").trim();
}

function extractValues(content: string): MemoryValue[] {
  const byValue = new Map<string, MemoryValue>();
  const add = (raw: string, kind: MemoryValueKind, high: boolean) => {
    const value = cleanValue(raw);
    if (value.length < 3) return;
    const key = value.toLowerCase();
    if (!byValue.has(key)) byValue.set(key, { value, kind, high });
  };

  for (const match of content.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    add(match[0], "email", true);
  }
  for (const match of content.matchAll(/(^|[^\w.])@([A-Za-z0-9_]{2,})/g)) {
    add(`@${match[2]}`, "handle", true);
  }
  for (const match of content.matchAll(/https?:\/\/[^\s)\]>]+/g)) {
    add(match[0], "url", true);
  }
  for (const match of content.matchAll(/\b\d{9,}\b/g)) {
    add(match[0], "id", true);
  }

  for (const line of content.split(/\r?\n/)) {
    const labeled = /^\s*([A-Za-z][A-Za-z ]{1,30})\s*[:\-]\s*(.+)$/.exec(line);
    if (!labeled) continue;
    const label = labeled[1].trim().toLowerCase();
    if (
      !/^(name|full name|location|city|timezone|language|languages|email|e-mail|github|gitlab|telegram|twitter|x|handle|username|phone|mobile|interests?|role|work|company|website|site)$/.test(
        label,
      )
    ) {
      continue;
    }
    for (const part of labeled[2].split(/[,;|/]/)) {
      add(part, "label", false);
    }
  }

  for (const match of content.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)) {
    add(match[0], "name", false);
  }

  return [...byValue.values()];
}

function readValues(filePath: string): MemoryValue[] {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return [];
    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached.values;
    }
    const values = extractValues(fs.readFileSync(filePath, "utf8"));
    fileCache.set(filePath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      values,
    });
    return values;
  } catch {
    return [];
  }
}

function workspaceDirs(dataDir: string, cfg: unknown): string[] {
  const dirs = new Set<string>();
  dirs.add(path.join(dataDir, "workspace"));
  try {
    for (const entry of fs.readdirSync(path.join(dataDir, "sandboxes"), {
      withFileTypes: true,
    })) {
      if (dirs.size > MAX_SANDBOX_DIRS) break;
      if (entry.isDirectory() && entry.name.startsWith("agent-")) {
        dirs.add(path.join(dataDir, "sandboxes", entry.name));
      }
    }
  } catch {
    // No sandboxes on this host.
  }
  const agents = (cfg as { agents?: { defaults?: { workspace?: unknown }; entries?: Record<string, { workspace?: unknown }> } } | undefined)?.agents;
  const addWorkspace = (value: unknown) => {
    if (typeof value === "string" && path.isAbsolute(value)) dirs.add(value);
  };
  addWorkspace(agents?.defaults?.workspace);
  for (const entry of Object.values(agents?.entries ?? {})) {
    addWorkspace(entry?.workspace);
  }
  return [...dirs];
}

/** Reads and extracts the values from every USER.md/MEMORY.md the agent can use. */
export function loadMemoryValues(params: {
  cfg?: unknown;
  dataDir?: string;
  runtime?: unknown;
} = {}): MemoryValue[] {
  let dataDir = params.dataDir;
  if (!dataDir) {
    try {
      dataDir = resolveZulipDataDir((params.runtime as never) ?? getZulipRuntime());
    } catch {
      return [];
    }
  }
  if (!dataDir) return [];

  const values = new Map<string, MemoryValue>();
  for (const dir of workspaceDirs(dataDir, params.cfg)) {
    for (const name of MEMORY_FILE_NAMES) {
      for (const value of readValues(path.join(dir, name))) {
        const key = value.value.toLowerCase();
        if (!values.has(key)) values.set(key, value);
      }
    }
  }
  return [...values.values()];
}

/** Distinct memory values present in `text`. */
export function findMemoryLeaks(text: string, values: MemoryValue[]): MemoryLeak[] {
  if (!text || values.length === 0) return [];
  const haystack = text.toLowerCase();
  const matched = new Map<string, MemoryLeak>();
  for (const value of values) {
    if (value.value.length < 3) continue;
    if (haystack.includes(value.value.toLowerCase())) {
      const key = value.value.toLowerCase();
      if (!matched.has(key)) matched.set(key, value);
    }
  }
  return [...matched.values()];
}

/** True when `text` must be refused on a stream: a high-sensitivity value, or ≥2 distinct ordinary values. */
export function isMemoryLeak(text: string, values: MemoryValue[]): boolean {
  const leaks = findMemoryLeaks(text, values);
  if (leaks.some((leak) => leak.high)) return true;
  return leaks.length >= 2;
}

export function isDmTarget(to: string | undefined): boolean {
  const value = (to ?? "").trim();
  return /^(user:|dm:|zulip:|@)/i.test(value);
}

export type MemoryCheckResult = {
  blocked: boolean;
  leaks: MemoryLeak[];
  values: MemoryValue[];
};

export function checkMemoryLeak(params: {
  text: string;
  to?: string;
  targetKind?: "user" | "stream" | "unknown";
  cfg?: unknown;
  accountId?: string;
  dataDir?: string;
  runtime?: unknown;
  enabled?: boolean;
}): MemoryCheckResult {
  if (params.enabled === false || !params.text) {
    return { blocked: false, leaks: [], values: [] };
  }
  const kind =
    params.targetKind ??
    (params.to ? (isDmTarget(params.to) ? "user" : "stream") : "unknown");
  if (kind === "user") {
    return { blocked: false, leaks: [], values: [] };
  }
  const values = loadMemoryValues({
    cfg: params.cfg,
    dataDir: params.dataDir,
    runtime: params.runtime,
  });
  if (values.length === 0) {
    return { blocked: false, leaks: [], values };
  }
  const leaks = findMemoryLeaks(params.text, values);
  const blocked = leaks.some((leak) => leak.high) || leaks.length >= 2;
  return { blocked, leaks, values };
}

/** Replaces known memory values with `[redacted]` (for edits; never used for new sends). */
export function redactMemoryValues(
  text: string,
  values: MemoryValue[],
): { text: string; redacted: number } {
  if (!text || values.length === 0) return { text, redacted: 0 };
  let result = text;
  let redacted = 0;
  const ordered = [...values].sort((a, b) => b.value.length - a.value.length);
  for (const value of ordered) {
    if (value.value.length < 3) continue;
    const pattern = new RegExp(
      value.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "gi",
    );
    if (!pattern.test(result)) continue;
    result = result.replace(pattern, "[redacted]");
    redacted += 1;
  }
  return { text: result, redacted };
}

/**
 * Refuses a stream send when it contains personal memory.
 *
 * Sends the generic notice through the client directly (never through
 * `sendMessageZulip`, so the notice cannot recurse into the guard), records
 * `memory_leak_blocked` with kinds/counts only, then throws
 * `MemoryLeakBlockedError`.
 */
export async function enforceNoMemoryLeak(params: {
  text: string;
  to?: string;
  targetKind?: "user" | "stream" | "unknown";
  stream?: string;
  topic?: string;
  /** Sends the generic notice; the caller owns the client/network path. */
  notify?: (stream: string, topic: string) => Promise<void>;
  cfg?: unknown;
  accountId?: string;
  enabled?: boolean;
  dataDir?: string;
  runtime?: unknown;
  source: "reply" | "channel-action" | "upload-caption";
  logger?: { warn?: (message: string, meta?: Record<string, unknown>) => void };
}): Promise<void> {
  const result = checkMemoryLeak(params);
  if (!result.blocked) return;

  const kinds = [...new Set(result.leaks.map((leak) => leak.kind))];
  const accountId = params.accountId?.trim() || "default";
  if (params.notify && params.stream) {
    try {
      await params.notify(params.stream, params.topic?.trim() || "general");
    } catch {
      // The refusal still stands; the notice is best effort.
    }
  }
  params.logger?.warn?.("zulip outbound blocked: personal memory", {
    accountId,
    source: params.source,
    kinds,
    count: result.leaks.length,
  });
  try {
    void getAuditLogger(accountId, {
      dataDir: params.dataDir,
      runtime: (params.runtime as never) ?? getZulipRuntime(),
    }).log({
      ts: new Date().toISOString(),
      event: "memory_leak_blocked",
      accountId,
      direction: "outbound",
      source: params.source,
      targetKind: "stream",
      kinds: kinds.join(","),
      count: result.leaks.length,
    });
  } catch {
    // Diagnostics only.
  }
  throw new MemoryLeakBlockedError(result.leaks);
}
