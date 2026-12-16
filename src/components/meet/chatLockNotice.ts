/**
 * What to tell a person when the server reports the chat's lock - or null for nothing.
 *
 * The server reports the lock when the tutor changes it, and also together with the room's present
 * state on entering the class and after every reconnect. In the second case nothing has happened, and
 * "Chat has been unlocked" would be a false statement shown to everybody who walks in.
 *
 * @param told   the lock this person was last told about (a class starts with the chat open)
 * @param locked the lock the server reports now
 */
export function chatLockNotice(told: boolean, locked: boolean): string | null {
  if (told === locked) return null;
  return locked ? "Chat has been locked by tutor" : "Chat has been unlocked";
}
