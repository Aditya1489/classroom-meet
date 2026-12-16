/**
 * Screen share must stay on the student's screen.
 *
 * The tutor's page re-sends "whiteboard is closed" every time the list of people changes (a join,
 * a raised hand, a mute). A student used to answer every such message by going back to the camera
 * grid - so a few seconds into a screen share the shared screen vanished from the student's view.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { layoutAfterWhiteboardState } from "../src/components/meet/layoutSync";

const room = readFileSync(new URL("../src/components/meet/MeetingRoom.tsx", import.meta.url), "utf8");

describe("Screen share layout sync", () => {
  it("SLS-01 'whiteboard closed' leaves a student who is watching a screen share where they are", () => {
    assert.equal(layoutAfterWhiteboardState("screenshare", false), "screenshare");
  });

  it("SLS-02 'whiteboard closed' takes a student off the whiteboard, back to the grid", () => {
    assert.equal(layoutAfterWhiteboardState("whiteboard", false), "grid");
  });

  it("SLS-03 'whiteboard closed' does not move a student out of the grid or spotlight view", () => {
    assert.equal(layoutAfterWhiteboardState("grid", false), "grid");
    assert.equal(layoutAfterWhiteboardState("spotlight", false), "spotlight");
  });

  it("SLS-04 'whiteboard open' always brings the student to the whiteboard", () => {
    for (const from of ["grid", "spotlight", "screenshare", "whiteboard"] as const) {
      assert.equal(layoutAfterWhiteboardState(from, true), "whiteboard");
    }
  });

  it("SLS-05 a repeated 'closed' message changes nothing (the tutor re-sends it often)", () => {
    let mode: ReturnType<typeof layoutAfterWhiteboardState> = "screenshare";
    for (let i = 0; i < 50; i++) mode = layoutAfterWhiteboardState(mode, false);
    assert.equal(mode, "screenshare");
  });

  it("SLS-06 the class page uses this rule for the tutor's whiteboard message", () => {
    const at = room.indexOf('ctrl.controlAction === "WHITEBOARD_STATE"');
    assert.ok(at > 0, "whiteboard message handler not found");
    const handler = room.slice(at, room.indexOf('ctrl.controlAction === "SCREENSHARE_STATE"', at));
    assert.match(handler, /setLayoutMode\(\(prev\) => layoutAfterWhiteboardState\(prev, shouldOpen\)\)/);
    assert.doesNotMatch(handler, /setLayoutMode\(shouldOpen \? "whiteboard" : "grid"\)/);
  });
});
