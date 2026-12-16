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
