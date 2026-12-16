/**
 * "Screen share started / stopped" counts only when the tutor says it.
 *
 * Found on a live-like run: while the tutor shared a screen, one student pressing Leave took every
 * other student out of the shared screen. Each app sent "screen share stopped" when its user left -
 * whether or not that user had been sharing - and the other students acted on it.
 *
 * Three layers: the media server no longer passes the message on from a student (its own test,
 * scripts/sfu_screenshare_state.test.mjs in the server repo); the app no longer sends "stopped"
 * unless it really was sharing; and a student's app ignores the message unless the server has
 * stamped it as the tutor's.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isFromTutor } from "../src/components/meet/layoutSync";

const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf8");

describe("Screen-share state: only the tutor's word counts", () => {
  it("SSR-01: a message is the tutor's when the server stamped it so", () => {
    assert.equal(isFromTutor({ senderRole: "tutor", isHost: true }), true);
    assert.equal(isFromTutor({ senderRole: "tutor", isHost: false }), true, "a tutor who did not start the class");
    assert.equal(isFromTutor({ senderRole: "host" }), true);
    assert.equal(isFromTutor({ isHost: true }), true);
  });

  it("SSR-02: a student's message, or one with no stamp at all, is not", () => {
    assert.equal(isFromTutor({ senderRole: "student", isHost: false }), false);
    assert.equal(isFromTutor({ senderRole: "student" }), false);
    assert.equal(isFromTutor({}), false);
    assert.equal(isFromTutor(null), false);
    assert.equal(isFromTutor(undefined), false);
  });

  it("SSR-03: look-alike values do not pass", () => {
    for (const senderRole of ["Tutor", "TUTOR", " tutor", "tutor ", "admin", "", 1, true, {}, ["tutor"]]) {
      assert.equal(isFromTutor({ senderRole: senderRole as any }), false, `senderRole ${JSON.stringify(senderRole)}`);
    }
    for (const isHost of ["true", 1, "yes", {}, []]) {
      assert.equal(isFromTutor({ senderRole: "student", isHost: isHost as any }), false, `isHost ${JSON.stringify(isHost)}`);
    }
  });

  it("SSR-04: the class page drops a screen-share message that is not the tutor's, before acting on it", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    const start = room.indexOf('} else if (ctrl.controlAction === "SCREENSHARE_STATE") {');
    assert.ok(start > 0, "the handler exists");
    const block = room.slice(start, room.indexOf("} else if (ctrl.controlAction ===", start + 10));
    const guard = block.indexOf("if (!isFromTutor(ctrl)) return;");
    assert.ok(guard > 0, "the sender is checked");
    assert.ok(guard < block.indexOf("setShowWhiteboard(false)"), "before the whiteboard is closed");
    assert.ok(guard < block.indexOf('setLayoutMode((prev) => (prev === "screenshare" ? "grid" : prev))'), "and before the shared screen is left");
    assert.match(room, /import \{[^}]*\bisFromTutor\b[^}]*\} from "\.\/layoutSync";/);
  });

  it("SSR-05: the app says 'screen share stopped' only if it was sharing", () => {
    const engine = read("src/engine/mediasoupClient.ts");
    const start = engine.indexOf("public stopScreenShare() {");
    const body = engine.slice(start, engine.indexOf("public broadcastScreenShareState(", start));
    const was = body.indexOf('const wasSharing = Boolean(this.localScreenTrack || this.producers.get("screen"));');
    assert.ok(was > 0, "what was running is noted first");
    assert.ok(was < body.indexOf("this.localScreenTrack = null;"), "before the share is taken down");
    assert.match(body, /if \(wasSharing\) this\.broadcastScreenShareState\(this\.roomId, false, this\.isHostUser\);/);
    assert.equal((body.match(/broadcastScreenShareState\(/g) || []).length, 1, "no second, unconditional send");
    assert.match(body, /this\.onScreenShareEnded\?\.\(\);/, "the page is still told in every case");
  });

  it("SSR-06: leaving the class still takes a running share down (and so still says 'stopped')", () => {
    const engine = read("src/engine/mediasoupClient.ts");
    const calls = (engine.match(/this\.stopScreenShare\(\);/g) || []).length;
    assert.ok(calls >= 2, "called when the shared track ends and when the engine disconnects");
  });
});
