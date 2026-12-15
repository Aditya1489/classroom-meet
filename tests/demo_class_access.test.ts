// Demo class (instant 30-minute room, no sign-in): the person who starts it must enter as tutor, the
// people they invite must enter as guests, and none of this may open normal classes to guests.
// Run: npx tsx --test tests/demo_class_access.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  demoJoinAllowed,
  demoLobbyState,
  isConfirmedDemoClass,
  isDemoRoomCode,
  isGuestClassToken,
  needsGuestToken,
  pickHandshakeToken,
  readDemoHostToken,
} from "../src/engine/demoAccess";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (header: object, payload: object) => `${b64(header)}.${b64(payload)}.signature`;
const inOneHour = Math.floor(Date.now() / 1000) + 3600;

const guestToken = jwt({ alg: "HS256", typ: "JWT" }, { sub: "usr-abc12-def34", name: "Riya", role: "student", isGuest: true, exp: inOneHour });
const hostToken = jwt({ alg: "HS256", typ: "JWT" }, { sub: "guest_demohost_x1_ab12", name: "Demo Tutor", isGuest: true, exp: inOneHour });
const accountToken = jwt({ alg: "ES256", typ: "JWT" }, { sub: "user-1", iss: "https://x.supabase.co/auth/v1", exp: inOneHour });
const classToken = jwt({ alg: "HS256", typ: "JWT" }, { sub: "user-1", iss: "mathsy-meet-saas", aud: "mathsy-meet-sfu", tenant_id: "t1", exp: inOneHour });
const backendSessionToken = jwt({ alg: "HS256", typ: "JWT" }, { sub: "user-1", email: "a@b.c", exp: inOneHour });

// The engine's own rule for "a token the media server verifies as a real account / class pass".
const isTrusted = (t: string) => t === accountToken || t === classToken;

const storage = (items: Record<string, string>) => ({ getItem: (k: string) => (k in items ? items[k] : null) });

describe("demo class: which room is a demo", () => {
  it("only codes that start with demo- can be demo classes", () => {
    assert.equal(isDemoRoomCode("demo-abc-def"), true);
    assert.equal(isDemoRoomCode(" DEMO-abc-def "), true, "case and spaces do not matter");
    assert.equal(isDemoRoomCode("abc-defg-hij"), false, "a normal class");
    assert.equal(isDemoRoomCode("my-demo-room"), false, "demo must be the prefix");
    assert.equal(isDemoRoomCode(""), false);
    assert.equal(isDemoRoomCode(null), false);
    assert.equal(isDemoRoomCode(undefined), false);
  });

  it("the name alone is not enough: the class page treats a room as a demo only when the lobby confirmed it", () => {
    // A normal class can be called "demo-physics" (custom codes are allowed through the API). Only the
    // lobby, after asking the media server, may mark a class as a demo.
    assert.equal(isConfirmedDemoClass("demo-abc-def", true), true);
    assert.equal(isConfirmedDemoClass("demo-physics", false), false);
    assert.equal(isConfirmedDemoClass("demo-physics", undefined), false, "embedded classes never pass the mark");
    assert.equal(isConfirmedDemoClass("demo-physics", "true"), false, "only the boolean true counts");
    assert.equal(isConfirmedDemoClass("abc-defg-hij", true), false, "a mark on a normal code is ignored");
  });
});

describe("demo class: guest tokens", () => {
  it("recognises a guest token issued by the media server", () => {
    assert.equal(isGuestClassToken(guestToken), true);
    assert.equal(isGuestClassToken(hostToken), true, "the demo host token is a guest token too");
  });

  it("does not mistake other tokens, or junk, for a guest token", () => {
    assert.equal(isGuestClassToken(accountToken), false);
    assert.equal(isGuestClassToken(classToken), false);
    assert.equal(isGuestClassToken(backendSessionToken), false);
    assert.equal(isGuestClassToken(jwt({ alg: "none" }, { sub: "x", isGuest: true })), false, "unsigned tokens are never sent");
    assert.equal(isGuestClassToken(jwt({ alg: "HS256" }, { isGuest: true })), false, "no identity");
    assert.equal(isGuestClassToken(jwt({ alg: "HS256" }, { sub: "x", isGuest: "true" })), false, "isGuest must be the boolean true");
    for (const junk of ["", "abc", "a.b", "a.b.c", null, undefined, 42, {}]) assert.equal(isGuestClassToken(junk), false);
  });
});

describe("demo class: the host token kept by the browser that started the demo", () => {
  it("is read for that demo room only", () => {
    const s = storage({ "demo_token_demo-abc-def": hostToken });
    assert.equal(readDemoHostToken("demo-abc-def", s), hostToken);
    assert.equal(readDemoHostToken("demo-zzz-zzz", s), "", "another demo room: not its host");
  });

  it("is never read for a normal class, even if something is stored under that name", () => {
    assert.equal(readDemoHostToken("abc-defg-hij", storage({ "demo_token_abc-defg-hij": hostToken })), "");
  });

  it("ignores stored values that are not a guest token, expired ones, and broken storage", () => {
    assert.equal(readDemoHostToken("demo-abc-def", storage({ "demo_token_demo-abc-def": "true" })), "");
    assert.equal(readDemoHostToken("demo-abc-def", storage({ "demo_token_demo-abc-def": accountToken })), "");
    const expired = jwt({ alg: "HS256" }, { sub: "guest_demohost_old", isGuest: true, exp: Math.floor(Date.now() / 1000) - 60 });
    assert.equal(readDemoHostToken("demo-abc-def", storage({ "demo_token_demo-abc-def": expired })), "");
    assert.equal(readDemoHostToken("demo-abc-def", null), "");
    assert.equal(readDemoHostToken("demo-abc-def", { getItem: () => { throw new Error("storage blocked"); } }), "");
  });
});

describe("demo class: the token the engine presents to the media server", () => {
  it("normal class: account and class tokens are sent, exactly as before", () => {
    assert.equal(pickHandshakeToken({ isDemo: false, provided: accountToken, isTrusted }), accountToken);
    assert.equal(pickHandshakeToken({ isDemo: false, provided: classToken, isTrusted }), classToken);
  });

  it("a normal class that is merely called demo-something is a normal class: no guest token", () => {
    // The engine is told whether this is a confirmed demo; it never works that out from the room code.
    assert.equal(needsGuestToken({ isDemo: false, provided: "", isTrusted }), false);
    assert.equal(pickHandshakeToken({ isDemo: false, provided: "", guest: guestToken, isTrusted }), "");
    assert.equal(pickHandshakeToken({ isDemo: false, provided: classToken, isTrusted }), classToken);
  });

  it("normal class: a guest token is NEVER sent (people who are not signed in stay out)", () => {
    assert.equal(pickHandshakeToken({ isDemo: false, provided: "", guest: guestToken, isTrusted }), "");
    assert.equal(pickHandshakeToken({ isDemo: false, provided: guestToken, isTrusted }), "");
    assert.equal(pickHandshakeToken({ isDemo: false, provided: hostToken, isTrusted }), "", "a demo host token is worth nothing in a normal class");
    assert.equal(pickHandshakeToken({ isDemo: false, provided: backendSessionToken, guest: guestToken, isTrusted }), "");
  });

  it("demo class: the host's own token is sent", () => {
    assert.equal(pickHandshakeToken({ isDemo: true, provided: hostToken, isTrusted }), hostToken);
  });

  it("demo class: someone who is not signed in is sent with the guest token from the media server", () => {
    assert.equal(pickHandshakeToken({ isDemo: true, provided: "", guest: guestToken, isTrusted }), guestToken);
    assert.equal(pickHandshakeToken({ isDemo: true, provided: undefined, guest: guestToken, isTrusted }), guestToken);
  });

  it("demo class: a signed-in visitor keeps their account token", () => {
    assert.equal(pickHandshakeToken({ isDemo: true, provided: accountToken, guest: guestToken, isTrusted }), accountToken);
  });

  it("demo class: a token the media server cannot verify is replaced by the guest token", () => {
    assert.equal(pickHandshakeToken({ isDemo: true, provided: backendSessionToken, guest: guestToken, isTrusted }), guestToken);
    assert.equal(pickHandshakeToken({ isDemo: true, provided: backendSessionToken, guest: "", isTrusted }), "", "nothing usable: no token");
    assert.equal(pickHandshakeToken({ isDemo: true, provided: "", guest: "not-a-token", isTrusted }), "", "junk is never sent");
  });

  it("a guest token is requested only when it will be used", () => {
    assert.equal(needsGuestToken({ isDemo: true, provided: "", isTrusted }), true);
    assert.equal(needsGuestToken({ isDemo: true, provided: backendSessionToken, isTrusted }), true);
    assert.equal(needsGuestToken({ isDemo: true, provided: hostToken, isTrusted }), false, "the host already has one");
    assert.equal(needsGuestToken({ isDemo: true, provided: accountToken, isTrusted }), false);
    assert.equal(needsGuestToken({ isDemo: false, provided: "", isTrusted }), false, "normal class: never");
  });
});

describe("demo class: what the lobby shows", () => {
  it("lets people in while the demo is running", () => {
    assert.equal(demoLobbyState({ exists: true, isOwner: false, isDemo: true, remainingSec: 1500 }), "open");
    assert.equal(demoLobbyState({ exists: true, isOwner: true, isDemo: true, remainingSec: 1 }), "open");
  });

  it("says so when the 30 minutes are over, or the link was never a demo", () => {
    assert.equal(demoLobbyState({ exists: true, isOwner: false, isDemo: true, remainingSec: 0 }), "ended");
    assert.equal(demoLobbyState({ exists: false, isOwner: false, isDemo: true, remainingSec: 1800 }), "missing");
  });

  it("tells apart 'no answer yet' and 'could not be asked'", () => {
    assert.equal(demoLobbyState(undefined), "checking", "no answer yet");
    assert.equal(demoLobbyState(null), "unknown", "the check failed");
  });

  it("opens the door only when the media server has confirmed a running demo", () => {
    assert.equal(demoJoinAllowed("open"), true);
    // Until then nobody is let in: otherwise a normal class with a demo-like code could be entered
    // without sign-in or admission during the moment the lobby does not know yet.
    for (const state of ["checking", "unknown", "ended", "missing"] as const) {
      assert.equal(demoJoinAllowed(state), false, state);
    }
  });
});

describe("demo class: wiring", () => {
  const engine = fs.readFileSync(new URL("../src/engine/mediasoupClient.ts", import.meta.url), "utf8");
  const room = fs.readFileSync(new URL("../src/components/meet/MeetingRoom.tsx", import.meta.url), "utf8");
  const lobby = fs.readFileSync(new URL("../src/components/lobby/LobbyView.tsx", import.meta.url), "utf8");

  it("the engine chooses its token with pickHandshakeToken and no longer throws guest tokens away", () => {
    assert.match(engine, /pickHandshakeToken\(/);
    assert.match(engine, /needsGuestToken\(/);
    assert.doesNotMatch(engine, /this\.activeToken = isES256 \? effectiveToken : ""/);
  });

  it("the class page gives the engine the demo host token and skips the backend token exchange for demos", () => {
    assert.match(room, /readDemoHostToken\(/);
    assert.match(room, /isConfirmedDemoClass\(meetingCode, initialOptions\.isDemo\)/);
  });

  it("the class page and the engine never decide 'this is a demo' from the room code alone", () => {
    assert.doesNotMatch(room, /isDemoRoomCode\(/, "the class page uses the lobby's confirmation");
    assert.doesNotMatch(engine, /isDemoRoomCode\(/, "the engine is told by the class page");
    assert.match(engine, /isDemo: this\.isDemoClass/);
    assert.match(room, /setDemoClass\(isDemoClass\)/);
  });

  it("the lobby treats the browser that holds the demo host token as the host", () => {
    assert.match(lobby, /readDemoHostToken\(/);
    assert.match(lobby, /demoLobbyState\(/);
  });

  it("the lobby lets nobody into a demo before the media server confirmed it, and marks the class as a demo", () => {
    assert.match(lobby, /demoJoinAllowed\(demoState\)/);
    assert.match(lobby, /isDemo: isDemoRoom && demoJoinAllowed\(demoState\)/);
  });

  it("a failed demo creation is not remembered: the next visit to /demo tries again", () => {
    const app = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    assert.match(app, /pendingDemoRoom = null/);
  });

  it("the lobby asks about a demo at an address that reaches the media server on the live site", () => {
    // On the live server everything under /api/rooms/ is routed to the backend, which knows nothing about
    // demo rooms and answers "does not exist". Only /api/demo-room, /api/guest-token and /api/pair reach
    // the media server, so the demo status must be asked under /api/demo-room/.
    const service = fs.readFileSync(new URL("../src/services/roomService.ts", import.meta.url), "utf8");
    const body = service.slice(service.indexOf("export async function getDemoRoomStatus"), service.indexOf("export async function createDemoRoom"));
    assert.ok(body.length > 0, "getDemoRoomStatus exists");
    assert.ok(body.includes("/api/demo-room/${encodeURIComponent(code)}"), "asks under /api/demo-room/");
    assert.ok(!body.includes("/api/rooms/"), "does not ask under /api/rooms/");
  });

  it("the lobby still keeps people who were not admitted out of a normal class that has not started", () => {
    assert.ok(lobby.includes("!isRoomHost && (!roomRecord || !roomRecord.is_active)"));
    assert.ok(lobby.includes("if (!isRoomHost && !isDemoRoom && knockStatus !== \"admitted\")"));
  });
});
