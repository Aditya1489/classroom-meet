// Small lobby decisions, kept free of React so they can be tested directly
// (tests/lobby_waiting_for_host.test.ts).

export type KnockStatus = "waiting_for_host" | "pending" | "admitted" | "denied" | null;

/**
 * The room details the lobby holds may be missing (still loading, or the request failed) or out of date
 * (the class started a moment ago). In both cases the server must be asked again before a student is
 * told "the class has not started".
 */
export function needsFreshRoomCheck(room: { is_active?: boolean } | null | undefined): boolean {
  return !room || !room.is_active;
}

/** The student asked to join and is shown "Waiting for host", but no request has reached the tutor. */
export function isParkedWithoutRequest(s: {
  isAskingToJoin: boolean;
  knockStatus: KnockStatus;
  activeKnockId: string | null;
}): boolean {
  return s.isAskingToJoin && s.knockStatus === "waiting_for_host" && !s.activeKnockId;
}

/**
 * Whether the lobby keeps asking the server about the room.
 * It used to stop the moment the class was known to be live. A student who was parked on "Waiting for
 * host" at that moment (for example because they pressed "Ask to join" before the room details had
 * loaded) then waited forever, although the class was running.
 */
export function shouldKeepCheckingRoom(s: {
  hasMeetingCode: boolean;
  isDemoRoom: boolean;
  roomActive: boolean;
  parkedWithoutRequest: boolean;
}): boolean {
  if (!s.hasMeetingCode || s.isDemoRoom) return false; // demo rooms have no room record to check
  return !s.roomActive || s.parkedWithoutRequest;
}
