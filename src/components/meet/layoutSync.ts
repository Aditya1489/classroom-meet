export type MeetLayoutMode = "grid" | "spotlight" | "whiteboard" | "screenshare";

/**
 * A student's layout after the tutor's "whiteboard is open / closed" message.
 *
 * The tutor's page re-sends this message whenever the list of people changes, so "closed" arrives
 * many times during a class. It may only take a student off the whiteboard - never out of a screen
 * share (or any other view) they are in.
 */
export function layoutAfterWhiteboardState(prev: MeetLayoutMode, whiteboardOpen: boolean): MeetLayoutMode {
  if (whiteboardOpen) return "whiteboard";
  return prev === "whiteboard" ? "grid" : prev;
}

/**
 * How far above the bottom edge the app's short messages sit while a phone is held sideways with the
 * board or a screen share on stage. There is no row of buttons at the bottom in that layout, so the
 * usual gap would put every message in the middle of the board - and a stroke that starts on a
 * message is not drawn. `null` keeps the app-wide default.
 */
export function toastBottomOffset(landscapeSplit: boolean): string | null {
  return landscapeSplit ? "12px" : null;
}

/**
 * Whether a class control message is the tutor's. The media server writes `senderRole` and `isHost`
 * on every message it passes on, from the sender's own sign-in - a sender cannot fake them.
 *
 * Used for "screen share started / stopped": students act on it at once, and every app used to send
 * "stopped" when its user left the class, which took the others out of the tutor's shared screen.
 */
export function isFromTutor(msg: { senderRole?: unknown; isHost?: unknown } | null | undefined): boolean {
  if (!msg) return false;
  return msg.isHost === true || msg.senderRole === "tutor" || msg.senderRole === "host";
}
