/**
 * Phone held sideways (landscape): the class and the lobby must stay usable.
 *
 * Found by surveying the app at 667x375 with a phone browser:
 *  - with the whiteboard open, the board's whole tool bar was hidden - a tutor on a phone had no pen,
 *    eraser, slides or options, and a student had no "Ask to draw" button;
 *  - the side panel used 7-9 px text and 24 px buttons;
 *  - in the lobby the name field and the join button were below the first screen.
 * Run: npx tsx --test tests/mobile_landscape_ux.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { toastBottomOffset } from "../src/components/meet/layoutSync";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const room = read("../src/components/meet/MeetingRoom.tsx");
const lobby = read("../src/components/lobby/LobbyView.tsx");
const tailwind = read("../tailwind.config.js");

/** The side panel of the landscape split: from its <aside> to its </aside>. */
function sidePanel(): string {
  const from = room.indexOf('<aside className="w-[25%]');
  assert.ok(from > 0, "landscape side panel not found");
  const to = room.indexOf("</aside>", from);
  assert.ok(to > from, "end of the landscape side panel not found");
  return room.slice(from, to);
}

describe("Phone landscape UX", () => {
  it("MLU-01 the app knows a 'phone held sideways' screen and a 'very short' screen", () => {
    assert.match(tailwind, /addVariant\("phone-land", "@media \(orientation: landscape\) and \(max-height: 500px\)"\)/);
    assert.match(tailwind, /addVariant\("very-short", "@media \(max-height: 350px\)"\)/);
  });

  it("MLU-01b they are not put under `screens` (an object there switches off every max-sm: class)", () => {
    assert.doesNotMatch(tailwind, /screens:\s*\{/);
    assert.doesNotMatch(tailwind, /raw:/);
  });

  it("MLU-02 lobby: camera preview and join panel sit side by side on a sideways phone", () => {
    const main = lobby.match(/<main className="([^"]+)"/g) || [];
    const lobbyMain = main.find((m) => m.includes("lg:flex-row"));
    assert.ok(lobbyMain, "lobby <main> not found");
    assert.match(lobbyMain!, /phone-land:flex-row/);
    assert.match(lobbyMain!, /phone-land:items-start/);
    assert.match(lobby, /className="w-full max-w-lg [^"]*phone-land:w-\[4\d%\]/, "preview column keeps under half the width");
    assert.match(lobby, /className="w-full max-w-md [^"]*phone-land:flex-1/, "join panel takes the rest");
    // with one fixed role there is nothing to choose (the preview already names it): the role card is
    // left out so the name field and the join button fit on the first screen
    // (a guest in a demo class has one fixed card too)
    assert.match(lobby, /\{\/\* Role Selection Cards \*\/\}\s*<div className="w-full space-y-2 text-left phone-land:hidden">/);
  });

  it("MLU-03 the board's tool bar stays for whoever may draw (tutor, pen device, allowed student)", () => {
    assert.match(room, /const iCanDrawOnBoard = isHost \|\| isPenDevice \|\| letStudentsDraw \|\| myDrawAllowed;/);
    assert.match(room, /hideTopBar=\{isMobileLandscapeSplit && !iCanDrawOnBoard\}/);
    assert.doesNotMatch(room, /hideTopBar=\{isMobileLandscapeSplit\}/);
  });

  it("MLU-04 a student who may not draw gets 'Ask to draw' in the side panel", () => {
    const panel = sidePanel();
    assert.match(panel, /\{boardShownInSplit && !iCanDrawOnBoard && \(/);
    assert.match(panel, /engineRef\.current\?\.requestDrawing\(\);/);
    assert.match(panel, /title="Ask the tutor to let you draw"/);
    assert.match(panel, /disabled=\{drawAskSent\}/);
    // the "sent" state clears by itself, and at once when drawing is allowed
    assert.match(room, /if \(iCanDrawOnBoard\) setDrawAskSent\(false\);/);
    assert.match(room, /window\.setTimeout\(\(\) => setDrawAskSent\(false\), 15000\)/);
  });

  it("MLU-05 no text smaller than 10 px in the side panel", () => {
    const tiny = sidePanel().match(/text-\[[0-9]px\]/g) || [];
    assert.deepEqual(tiny, []);
  });

  it("MLU-06 side panel buttons are at least 28 px high (32 px where the screen allows)", () => {
    const panel = sidePanel();
    assert.doesNotMatch(panel, /\bh-6 px-/, "24 px buttons are gone");
    assert.doesNotMatch(panel, /className=[{"`]+px-1\.5 py-0\.5 rounded/, "20 px chips are gone");
    assert.doesNotMatch(panel, /px-1\.5 py-0\.5 rounded bg-white\/5/, "20 px back buttons are gone");
    const leave = panel.slice(panel.indexOf("onClick={handleLeaveMeeting}"));
    assert.match(leave.slice(0, 300), /className="h-8 very-short:h-7 px-2\.5 shrink-0 /, "Leave keeps its full width");
    // the room code next to it is what gives way when the panel is narrow
    assert.match(panel, /<span className="truncate min-w-0 font-semibold">\{meetingCode\}<\/span>/);
    assert.match(panel, /w-8 h-8 bg-amber-500/, "chat send button is 32 px");
  });

  it("MLU-07 board-only tools (Import, Fit, Notes) are offered only while the board is open", () => {
    const panel = sidePanel();
    assert.match(panel, /\{isHost && boardShownInSplit && \(\s*<button\s+onClick=\{\(\) => whiteboardActionsRef\.current\?\.importFile\?\.\(\)\}/);
    assert.match(panel, /\{boardShownInSplit && \(\s*<>\s*<button\s+onClick=\{\(\) => whiteboardActionsRef\.current\?\.zoomToFit\(\)\}/);
    assert.match(room, /const boardShownInSplit = showWhiteboard \|\| layoutMode === "whiteboard";/);
  });

  it("MLU-08 on a very short screen the side panel scrolls instead of cutting off 'Leave'", () => {
    const panel = sidePanel();
    // the lower part can scroll, never sideways
    assert.match(panel, /min-h-0 w-full flex flex-col justify-between pt-0\.5 overflow-y-auto overflow-x-hidden no-scrollbar/);
    // and on the main menu the tutor's picture gives way first
    assert.match(panel, /sideMenuOpen \? "flex-1 min-h-\[85px\] max-h-\[50%\]" : "h-\[32%\] min-h-\[85px\] shrink-0"/);
    assert.match(room, /const sideMenuOpen = mobileSidebarTab !== "chat" && mobileSidebarTab !== "participants";/);
    assert.match(panel, /grid grid-cols-2 very-short:grid-cols-4 gap-1/);
  });

  it("MLU-11 with the board on stage the messages sit at the bottom edge, not over the middle of the board", () => {
    // No row of buttons exists in the landscape split, so the usual 96 px gap put every message in the
    // middle of the drawing area - and a stroke that starts on a message is not drawn.
    assert.equal(toastBottomOffset(true), "12px");
    assert.equal(toastBottomOffset(false), null, "everywhere else the app-wide default stays");
    assert.match(room, /const gap = toastBottomOffset\(isMobileLandscapeSplit\);/);
    assert.match(room, /root\.style\.setProperty\("--mathsy-toast-bottom", gap\)/);
    assert.match(room, /return \(\) => \{\s*root\.style\.removeProperty\("--mathsy-toast-bottom"\);\s*\};/, "cleared when the class page closes");
    const app = read("../src/App.tsx");
    assert.match(app, /offset=\{\{ bottom: "var\(--mathsy-toast-bottom, 96px\)", left: 16 \}\}/);
    assert.match(app, /mobileOffset=\{\{ bottom: "var\(--mathsy-toast-bottom, 76px\)", left: 12, right: 12 \}\}/);
  });

  it("MLU-10 `no-scrollbar` (used on chip rows, tool rows and this panel) is a real style", () => {
    const css = read("../src/index.css");
    assert.match(css, /\.no-scrollbar\s*\{[^}]*scrollbar-width:\s*none;/);
    assert.match(css, /\.no-scrollbar::-webkit-scrollbar\s*\{\s*display:\s*none;/);
  });

  it("MLU-09 the quick tools keep their names (no cut-off 'N..' label)", () => {
    const panel = sidePanel();
    assert.doesNotMatch(panel, /"Notes PDF"/);
    for (const name of ["Import", "Fit", "Notes", "Ask to draw"]) assert.ok(panel.includes(name), `${name} label missing`);
  });
});
