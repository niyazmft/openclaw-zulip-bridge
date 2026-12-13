/**
 * Resolves the recipients of a direct-message reply (#346).
 *
 * A Zulip private message is one conversation even with three people in it, but
 * the bridge addressed the reply to `user:<sender>` only — so the rest of the
 * group never saw the answer and the conversation forked. `display_recipient`
 * carries the members: an array of `{ id, email, full_name }` for a normal
 * `/messages` payload, or (on some event payloads) a comma-separated list of
 * recipient ids.
 *
 * The bot's own address is excluded so a reply does not add a redundant
 * self-recipient; Zulip still shows the message to the bot in the same DM.
 */

export type DmRecipientSource = {
  display_recipient?: string | Array<{ id?: number | string; email?: string | null }> | null;
  sender_email?: string | null;
  sender_id?: number | string | null;
};

/** Returns one entry per member (email or id as delivered), excluding `self`. */
export function resolveDmRecipients(
  message: DmRecipientSource,
  selfEmail?: string | null,
): string[] {
  const self = (selfEmail ?? "").trim().toLowerCase();
  const out: string[] = [];
  const push = (value: unknown) => {
    const trimmed = String(value ?? "").trim();
    if (!trimmed || trimmed.toLowerCase() === self) return;
    if (!out.includes(trimmed)) out.push(trimmed);
  };

  const display = message.display_recipient;
  if (Array.isArray(display)) {
    for (const member of display) push(member?.email ?? member?.id);
  } else if (typeof display === "string") {
    for (const part of display.split(",")) push(part);
  }

  if (out.length === 0) {
    push(message.sender_email ?? message.sender_id);
  }
  return out;
}

/**
 * Stable identity for a direct-message *conversation* (#405).
 *
 * Session routing used the sender alone, so one person in two different group
 * DMs shared a single agent session: context from one group could shape the
 * reply in the other. Keying by the full participant set (sorted, lowercased,
 * bot excluded) gives each conversation its own session while leaving a 1:1 DM
 * keyed by the one other participant — the same key it had before.
 */
export function resolveDmConversationId(
  message: DmRecipientSource,
  selfEmail?: string | null,
  fallback = "",
): string {
  const recipients = resolveDmRecipients(message, selfEmail)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  return recipients.length > 0 ? recipients.join(",") : fallback;
}
