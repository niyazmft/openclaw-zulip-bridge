/**
 * Normalizes an allowlist entry by removing prefixes and converting to lowercase.
 */
export function normalizeAllowEntry(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed === "*") {
    return "*";
  }
  return trimmed
    .replace(/^(zulip|user):/i, "")
    .replace(/^@/, "")
    .toLowerCase();
}

/**
 * Normalizes a list of allowlist entries.
 */
export function normalizeAllowList(entries: Array<string | number>): string[] {
  const normalized = entries.map((entry) => normalizeAllowEntry(String(entry))).filter(Boolean);
  return Array.from(new Set(normalized));
}

/**
 * Checks if a sender is allowed based on an allowlist.
 *
 * Security: authorization matches the sender's stable identity only. An earlier
 * version also accepted an entry equal to `senderName`, which is Zulip's
 * user-settable `sender_full_name`: any user could rename their profile to an
 * allowlisted address and bypass pairing/command authorization.
 */
export function isSenderAllowed(params: {
  senderId: string;
  /**
   * Additional stable identities for the same sender. Zulip events carry both
   * an email and a numeric user id, and an allowlist may name either one; the
   * primary `senderId` is normally the email, so a numeric entry would never
   * match without this.
   */
  senderIds?: string[];
  allowFrom: string[];
}): boolean {
  const allowFrom = params.allowFrom;
  if (allowFrom.length === 0) {
    return false;
  }
  if (allowFrom.includes("*")) {
    return true;
  }
  const normalized = new Set(
    [params.senderId, ...(params.senderIds ?? [])]
      .map((value) => normalizeAllowEntry(String(value ?? "")))
      .filter(Boolean),
  );
  return allowFrom.some((entry) => normalized.has(entry));
}
