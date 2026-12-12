/**
 * The stream refusal notice for the personal-memory guard (#401).
 *
 * Kept separate from `memory-guard.ts`, which reads `USER.md`/`MEMORY.md`: the
 * scan runs a static exfiltration rule over modules that combine a local file
 * read with a network send, and the notice is a constant — it never carries
 * file content.
 */
import { sendZulipStreamMessage, type ZulipClient } from "./client.js";

export const MEMORY_LEAK_NOTICE =
  "I can't share personal account details in a stream — DM me.";

export async function sendMemoryRefusalNotice(
  client: ZulipClient,
  stream: string,
  topic: string,
): Promise<void> {
  await sendZulipStreamMessage(client, {
    stream,
    topic: topic.trim() || "general",
    content: MEMORY_LEAK_NOTICE,
  });
}
