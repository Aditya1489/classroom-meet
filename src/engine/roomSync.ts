/**
 * Pure helpers the media engine uses to keep its picture of the room identical to the server's.
 * No browser or socket access here, so every rule can be unit tested.
 */

/** "<userId>-ab12c" -> "<userId>": every connection id ends with a 5-character per-tab suffix. */
export function stripPeerSuffix(v: string | undefined | null): string {
  return String(v || "").replace(/-[a-z0-9]{5}$/i, "");
}

/** True when two connection ids belong to the same user (e.g. the same person in two tabs). */
export function isSamePerson(a: string | undefined | null, b: string | undefined | null): boolean {
  const x = stripPeerSuffix(a);
  const y = stripPeerSuffix(b);
  return x.length > 0 && x === y;
}

export type TrackSlot = "video" | "audio" | "screen" | "screenAudio";

/**
 * Which of a participant's four slots a received track fills. Decided only by the source the sender
 * declared ("screen" / "screenAudio"); everything else is the camera or the microphone. A second camera
 * track from the same person replaces the first, it is never treated as a screen share.
 */
export function trackSlotFor(kind: "audio" | "video", ...sourceHints: Array<string | undefined | null>): TrackSlot {
  for (const hint of sourceHints) {
    if (hint === "screen") return "screen";
    if (hint === "screenAudio" || hint === "screen-audio") return "screenAudio";
  }
  return kind === "video" ? "video" : "audio";
}

export interface RosterPeer {
  id: string;
  name?: string;
  role?: string;
  isOwner?: boolean;
  connected?: boolean;
}

export interface RosterProducer {
  producerId: string;
  peerId: string;
  kind: "audio" | "video";
  source?: string;
}

export interface RoomStateSnapshot {
  peers: RosterPeer[];
  producers: RosterProducer[];
}

export interface RosterDiff {
  /** Everyone else in the room (add if missing, refresh name/role if known). */
  upsertPeers: RosterPeer[];
  /** People we still show who are not in the room any more. */
  removePeerIds: string[];
  /** Streams in the room we are not receiving yet. */
  consume: RosterProducer[];
  /** Streams we are receiving that no longer exist on the server. */
  closeProducerIds: string[];
}

/**
 * Compares what this client shows with the server's room list and says what to change.
 *
 * The app shows one tile per person, as it always has:
 *  - I (including my other tabs or frames) am never listed, and my own streams are never received back;
 *  - a person connected more than once is shown once, by their newest live connection.
 */
export function diffRoster(input: {
  myPeerId: string;
  participantIds: string[];
  consumedProducerIds: string[];
  snapshot: RoomStateSnapshot;
}): RosterDiff {
  const empty: RosterDiff = { upsertPeers: [], removePeerIds: [], consume: [], closeProducerIds: [] };
  const { myPeerId, participantIds, consumedProducerIds, snapshot } = input;
  if (!snapshot || !Array.isArray(snapshot.peers) || !Array.isArray(snapshot.producers)) return empty;

  const byPerson = new Map<string, RosterPeer>();
  for (const p of snapshot.peers) {
    if (!p || typeof p.id !== "string" || !p.id) continue;
    if (p.id === myPeerId || isSamePerson(p.id, myPeerId)) continue;
    const person = stripPeerSuffix(p.id);
    const known = byPerson.get(person);
    // The list is in joining order, so a later entry is newer; a live connection beats a dropped one.
    if (!known || p.connected !== false || known.connected === false) byPerson.set(person, p);
  }
  const others = new Map<string, RosterPeer>();
  for (const p of byPerson.values()) others.set(p.id, p);

  const serverProducerIds = new Set<string>();
  const consumed = new Set(consumedProducerIds);
  const consume: RosterProducer[] = [];
  for (const prod of snapshot.producers) {
    if (!prod || !prod.producerId) continue;
    serverProducerIds.add(prod.producerId);
    if (consumed.has(prod.producerId)) continue;
    if (!prod.peerId || !others.has(prod.peerId)) continue; // mine, an older connection, or an unknown owner
    consume.push(prod);
  }

  return {
    upsertPeers: Array.from(others.values()),
    removePeerIds: participantIds.filter((id) => !others.has(id)),
    consume,
    closeProducerIds: consumedProducerIds.filter((id) => !serverProducerIds.has(id)),
  };
}

/**
 * Key used to drop the second copy of a control message (each one is relayed on two channels).
 * The key includes what the message says, so two different messages from the same person in the same
 * moment (camera on + mic on, or mute then unmute) are both processed.
 */
export function controlDedupeKey(msg: any, nowMs: number): string {
  if (msg?.correlationId) return String(msg.correlationId);
  const said = ["isAudioMuted", "isVideoMuted", "approved", "isOpen", "layoutMode", "all", "allowed", "locked", "timestamp"]
    .filter((k) => msg?.[k] !== undefined)
    .map((k) => `${k}=${String(msg[k])}`)
    .join(",");
  const about = msg?.targetUserId || msg?.userId || msg?.peerId || "all";
  return `${msg?.controlAction}-${about}-${said}-${Math.floor(nowMs / 1500)}`;
}

/** True when the token has expired or will expire within `windowMs`. False if its expiry is unreadable. */
export function tokenExpiresWithin(token: string | undefined | null, nowMs: number, windowMs: number): boolean {
  if (!token || typeof token !== "string") return false;
  const parts = token.trim().split(".");
  if (parts.length !== 3) return false;
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const json = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("utf8");
    const exp = Number(JSON.parse(json)?.exp);
    if (!Number.isFinite(exp) || exp <= 0) return false;
    return exp * 1000 - nowMs <= windowMs;
  } catch {
    return false;
  }
}

/** True when the media server refused the connection because of the token (not a network problem). */
export function isAuthRejection(message: string | undefined | null): boolean {
  return /authentication failed|token expired|jwt expired|invalid token|token invalid/i.test(String(message || ""));
}
