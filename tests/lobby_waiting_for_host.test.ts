// Lobby: a student must never stay on "Waiting for host" while the class is in fact live.
// Run: npx tsx --test tests/lobby_waiting_for_host.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isParkedWithoutRequest, needsFreshRoomCheck, shouldKeepCheckingRoom } from "../src/components/lobby/lobbyGate";

describe("lobby: waiting for host", () => {
  it("a room that has not loaded yet, or is not live, must be checked with the server before saying 'class has not started'", () => {
    assert.equal(needsFreshRoomCheck(null), true, "not loaded yet");
    assert.equal(needsFreshRoomCheck(undefined), true);
    assert.equal(needsFreshRoomCheck({ is_active: false }), true, "may have started a moment ago");
    assert.equal(needsFreshRoomCheck({ is_active: true }), false, "known live: no extra request");
  });

  it("'parked' means: asked to join, shown 'Waiting for host', and no request has reached the tutor", () => {
    const parked = { isAskingToJoin: true, knockStatus: "waiting_for_host" as const, activeKnockId: null };
    assert.equal(isParkedWithoutRequest(parked), true);
    assert.equal(isParkedWithoutRequest({ ...parked, activeKnockId: "k1" }), false, "a request exists: the knock poll handles it");
    assert.equal(isParkedWithoutRequest({ ...parked, knockStatus: "pending" }), false);
    assert.equal(isParkedWithoutRequest({ ...parked, knockStatus: "denied" }), false);
    assert.equal(isParkedWithoutRequest({ ...parked, isAskingToJoin: false }), false, "has not asked");
  });

  it("the lobby keeps checking the room while the class is not live", () => {
    const base = { hasMeetingCode: true, isDemoRoom: false, parkedWithoutRequest: false };
    assert.equal(shouldKeepCheckingRoom({ ...base, roomActive: false }), true);
    assert.equal(shouldKeepCheckingRoom({ ...base, roomActive: true }), false, "live and nobody parked: nothing to check");
  });

  it("the lobby keeps checking while a student is parked, even when the class is already live (this was the stuck case)", () => {
    assert.equal(
      shouldKeepCheckingRoom({ hasMeetingCode: true, isDemoRoom: false, roomActive: true, parkedWithoutRequest: true }),
      true
    );
  });

  it("no room checks without a meeting code or for demo rooms (they have no room record)", () => {
    assert.equal(shouldKeepCheckingRoom({ hasMeetingCode: false, isDemoRoom: false, roomActive: false, parkedWithoutRequest: true }), false);
    assert.equal(shouldKeepCheckingRoom({ hasMeetingCode: true, isDemoRoom: true, roomActive: false, parkedWithoutRequest: true }), false);
  });

  it("LobbyView uses these rules, and still refuses non-hosts when the class is not live", () => {
    const lobby = fs.readFileSync("src/components/lobby/LobbyView.tsx", "utf8");
    assert.ok(lobby.includes("shouldKeepCheckingRoom("), "the room check must stay alive for a parked student");
    assert.ok(lobby.includes("needsFreshRoomCheck("), "Ask to join must ask the server before parking the student");
    assert.ok(lobby.includes("!isRoomHost && (!roomRecord || !roomRecord.is_active)"), "the join guard for non-hosts stays");
  });
});
