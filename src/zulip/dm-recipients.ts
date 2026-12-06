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
