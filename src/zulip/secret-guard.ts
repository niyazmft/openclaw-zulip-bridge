/**
 * Outbound secret guard.
 *
 * The plugin owns the last hop before a message reaches Zulip, so this is the
 * one place a deterministic control can stop a credential from leaving.
 *
 * Why it exists: an agent that can read the host config can simply *type* a
 * secret into chat. A path allowlist on file uploads does not cover that — it
 * only stops a file from being attached, not its contents from being pasted.
 * Reported after a live leak: the agent read `openclaw.json` and posted six
 * credential values into a Zulip DM.
 *
 * This module never stops a file from being read (that is the host's tool
 * policy). It stops the plugin from *transmitting* known credential values.
 */

/** Values shorter than this are ignored, to avoid matching innocuous strings. */
const MIN_SECRET_LENGTH = 12;

/** Config keys whose string values are treated as credentials. */
const SECRET_KEY_PATTERN = /(api[_-]?key|apikey|token|secret|passwd|password|credential)/i;

/** Depth limit for walking the config tree. */
const MAX_WALK_DEPTH = 6;

/**
 * Environment variable *names* whose values are treated as credentials.
 *
 * Kept as a compile-time list so a new provider key is a code change plus a
 * declaration in `package.json` → `openclaw.envVars`, never a silent addition.
 * See `WATCHED_ENV_SECRETS` for why the list exists instead of a `*_KEY` sweep.
 */

export type KnownSecret = {
  /** Where the value came from, e.g. `channels.zulip.apiKey` or `env:OPENAI_API_KEY`. */
  name: string;
  value: string;
};

/** Memoised per config object, so repeated sends do not re-walk the tree. */
const secretsByConfig = new WeakMap<object, KnownSecret[]>();

/** True when a value is long enough to be a real credential. */
function isSecretValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length >= MIN_SECRET_LENGTH;
}

/** Builds a `KnownSecret` from a resolved credential, or `undefined` when it is empty/short. */
export function credentialSecret(name: string, value: unknown): KnownSecret | undefined {
  return isSecretValue(value) ? { name, value: value.trim() } : undefined;
}

/**
 * Collects credential-shaped string values from a config tree.
 *
 * Only values matching a credential-ish key *and* long enough to be a real
 * secret are collected, so short innocuous strings are not treated as secrets.
 */
function collectConfigSecrets(cfg: unknown): KnownSecret[] {
  const cached = cfg && typeof cfg === "object" ? secretsByConfig.get(cfg as object) : undefined;
  if (cached) {
    return cached;
  }

  // value -> name (first wins), so the same secret in two places is reported once
  const byValue = new Map<string, string>();
  const walk = (node: unknown, pathParts: string[], depth: number) => {
    if (depth > MAX_WALK_DEPTH || node === null || typeof node !== "object") {
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, [...pathParts, String(index)], depth + 1));
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const here = [...pathParts, key];
      if (isSecretValue(value) && SECRET_KEY_PATTERN.test(key) && !byValue.has(value.trim())) {
        byValue.set(value.trim(), here.join("."));
      }
      walk(value, here, depth + 1);
    }
  };
  walk(cfg, [], 0);

  const result: KnownSecret[] = Array.from(byValue.entries()).map(([value, name]) => ({
    name,
    value,
  }));
  if (cfg && typeof cfg === "object") {
    secretsByConfig.set(cfg as object, result);
  }
  return result;
}

/**
 * Credential-named environment variables this plugin reads for leak detection.
 *
 * Reads are **explicit** (`process.env.NAME`), never a loop over `process.env`:
 * ClawHub's scanner treats dynamic/broad environment access as credential
 * harvesting, and every name referenced in the bundle must be declared in
 * `package.json` → `openclaw.envVars` for its `env_credential_access` exemption
 * to apply. A generic `*_KEY` sweep therefore cannot ship — it fails
 * `npm run check:clawscan` and the ClawHub publish gate.
 *
 * The Zulip bot key is covered separately: `resolveZulipAccount` reads it (via
 * the declared `ZULIP_*` switch) and the resolved value is passed as `extra`,
 * so an env-only install is guarded without listing it here.
 */
const WATCHED_ENV_SECRETS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "HONCHO_API_KEY",
] as const;

type WatchedEnvName = (typeof WATCHED_ENV_SECRETS)[number];

/** Explicit, declared access — see the note on `WATCHED_ENV_SECRETS`. */
function readWatchedEnv(name: WatchedEnvName): string | undefined {
  switch (name) {
    case "OPENAI_API_KEY":
      return process.env.OPENAI_API_KEY?.trim();
    case "ANTHROPIC_API_KEY":
      return process.env.ANTHROPIC_API_KEY?.trim();
    case "GEMINI_API_KEY":
      return process.env.GEMINI_API_KEY?.trim();
    case "GOOGLE_API_KEY":
      return process.env.GOOGLE_API_KEY?.trim();
    case "GROQ_API_KEY":
      return process.env.GROQ_API_KEY?.trim();
    case "OPENROUTER_API_KEY":
      return process.env.OPENROUTER_API_KEY?.trim();
    case "XAI_API_KEY":
      return process.env.XAI_API_KEY?.trim();
    case "DEEPSEEK_API_KEY":
      return process.env.DEEPSEEK_API_KEY?.trim();
    case "GITHUB_TOKEN":
      return process.env.GITHUB_TOKEN?.trim();
    case "GH_TOKEN":
      return process.env.GH_TOKEN?.trim();
    case "HONCHO_API_KEY":
      return process.env.HONCHO_API_KEY?.trim();
    default:
      return undefined;
  }
}

/**
 * Collects the watched credential environment variables.
 *
 * The values never leave this process: they are only compared against outgoing
 * text, so a key pasted from the environment is refused exactly like one read
 * from `openclaw.json`.
 */
export function collectEnvSecrets(): KnownSecret[] {
  const out: KnownSecret[] = [];
  for (const name of WATCHED_ENV_SECRETS) {
    const value = readWatchedEnv(name);
    if (isSecretValue(value)) {
      out.push({ name: `env:${name}`, value });
    }
  }
  return out;
}

/**
 * The known-secret set: config values, credential-named environment variables,
 * then caller-supplied extras (notably the sending account's resolved API key,
 * which is the one credential every install definitely has).
 *
 * Values are de-duplicated so the same secret reported from two places is one
 * entry, and the first name wins — a config path is more useful in an audit line
 * than an environment variable name.
 */
export function collectKnownSecrets(cfg: unknown, extra?: KnownSecret[]): KnownSecret[] {
  const byValue = new Map<string, string>();
  const add = (entry: KnownSecret | undefined) => {
    if (entry && !byValue.has(entry.value)) {
      byValue.set(entry.value, entry.name);
    }
  };
  for (const entry of collectConfigSecrets(cfg)) add(entry);
  for (const entry of collectEnvSecrets()) add(entry);
  for (const entry of extra ?? []) add(entry);

  return Array.from(byValue.entries()).map(([value, name]) => ({ name, value }));
}

/**
 * The sending account's resolved credentials as `KnownSecret` entries.
 *
 * Passed as `extra` so the guard covers env-only installs, where `cfg` holds no
 * credential at all and the resolved key is the only thing worth protecting.
 */
export function accountKnownSecrets(
  accountId: string | undefined,
  apiKey: string | undefined,
): KnownSecret[] {
  const name = `channels.zulip.accounts.${accountId?.trim() || "default"}.apiKey`;
  const entry = credentialSecret(name, apiKey);
  return entry ? [entry] : [];
}

/** Returns the known secrets whose value appears verbatim in `text`. */
export function findLeakedSecrets(text: string, secrets: KnownSecret[]): KnownSecret[] {
  if (!text || secrets.length === 0) {
    return [];
  }
  return secrets.filter((secret) => text.includes(secret.value));
}

/**
 * Human-readable summary that names *where* the credentials came from without
 * ever echoing their values — the message describing a leak must not be a leak.
 */
export function describeLeakedSecrets(hits: KnownSecret[]): string {
  const names = hits.map((hit) => hit.name).join(", ");
  return `${hits.length} credential value(s) from the host config or environment (${names})`;
}

/**
 * Replaces every known credential value in `text` with a marker.
 *
 * Defence in depth for paths that do not pass through `sendMessageZulip` —
 * notably `editZulipMessage`, which the activity trace uses for in-place edits.
 * Redacting keeps the write useful; blocking would leave the trace stale.
 */
export function redactSecrets(
  text: string,
  secrets: KnownSecret[],
): { text: string; redacted: number } {
  if (!text || secrets.length === 0) {
    return { text, redacted: 0 };
  }
  let result = text;
  let redacted = 0;
  // Longest value first: when one known value is a substring of another,
  // replacing the shorter one first would leave a fragment of the longer one.
  const ordered = [...secrets].sort((a, b) => b.value.length - a.value.length);
  for (const secret of ordered) {
    if (!secret.value || !result.includes(secret.value)) continue;
    result = result.split(secret.value).join("[redacted]");
    redacted += 1;
  }
  return { text: result, redacted };
}
