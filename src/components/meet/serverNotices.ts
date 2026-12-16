/**
 * What to tell somebody whose message the media server did not pass on to the class.
 *
 * The server keeps a small budget per student for chat lines, reactions, raised hands and the like,
 * and a size limit per message. The sender's own screen has already shown the message as sent, so
 * without this notice it would vanish silently. `null`: not one of these refusals.
 */
export function relayRefusedMessage(code: unknown): string | null {
  if (code === "RATE_LIMITED") return "You're sending too fast. Some messages were not sent - wait a moment.";
  if (code === "MESSAGE_TOO_LARGE") return "That message is too long to send.";
  return null;
}
