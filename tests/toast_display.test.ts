// The app's short messages ("Copied", "Microphone blocked by the browser", "Asha wants to draw on the
// board" with its Allow / Deny buttons...) are sent through `toast(...)` in some 30 files. They are only
// drawn where a <Toaster /> is on the page. It was dropped from the app's root in a large commit on
// 2026-11-07, and from then on none of those messages was shown to anybody - including the ones that
// carry buttons. This keeps the display in place.
// Run: npx tsx --test tests/toast_display.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { chatLockNotice } from "../src/components/meet/chatLockNotice";

const read = (file: string) => fs.readFileSync(file, "utf8");
function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (/\.(tsx|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}
const all = sources("src").map((file) => ({ file, text: read(file) }));
const app = read("src/App.tsx");
/** The <Toaster ... /> element as written in the app's root. */
const display = app.match(/<Toaster\b[\s\S]*?\/>/)?.[0] ?? "";

describe("The app's short messages are shown", () => {
  it("the app's root draws the message display, once, and on every screen", () => {
    assert.match(app, /import \{[^}]*\bToaster\b[^}]*\} from "sonner"/, "App.tsx takes the display from the library the messages are sent with");
    assert.ok(display, "App.tsx renders <Toaster />");
    const firstScreen = app.indexOf("{currentView ===");
    assert.ok(firstScreen > 0);
    assert.ok(app.indexOf("<Toaster") < firstScreen, "it stands before the screens, not inside one of them: the home page, the lobby, the class, the embed and the dashboards all send messages");
    const drawn = all.filter(({ text }) => /<Toaster\b/.test(text)).map(({ file }) => file);
    assert.deepEqual(drawn, ["src/App.tsx"], "one display for the whole app (a second one would show every message twice)");
  });

  it("there are messages to show: the code that sends them is still there", () => {
    const senders = all.filter(({ text }) => /from "sonner"/.test(text) && /\btoast(\.\w+)?\(/.test(text));
    assert.ok(senders.length >= 20, `${senders.length} files send messages`);
    const room = read("src/components/meet/MeetingRoom.tsx");
    assert.match(room, /wants to draw on the board`, \{[\s\S]{0,200}action: \{ label: "Allow"/, "among them one the tutor has to answer");
  });

  it("a message goes away by itself after 3 to 5 seconds, can be closed by hand, and is dark like the app", () => {
    const duration = Number(display.match(/duration:\s*(\d+)/)?.[1]);
    assert.ok(duration >= 3000 && duration <= 5000, `default time on screen: ${duration} ms`);
    assert.match(display, /\bcloseButton\b/);
    assert.match(display, /theme="dark"/);
    assert.match(display, /\brichColors\b/, "an error looks different from a confirmation");
  });

  it("in the class the messages sit just above the row of buttons at the bottom, not on it and not on the whiteboard's tools", () => {
    // Top-centre was tried first and, with the whiteboard open, lay right over the board's tools
    // (slide, pen, eraser, colours) - for 30 seconds in the case of "wants to draw on the board".
    assert.match(display, /position="bottom-left"/);
    // The distance is a CSS variable with a default: the class page lowers it while a phone is held
    // sideways with the board on stage, where there is no row of buttons to stay clear of.
    const bottom = Number(display.match(/\boffset=\{\{[^}]*bottom:\s*"var\(--mathsy-toast-bottom, (\d+)px\)"/)?.[1]);
    assert.ok(bottom >= 88 && bottom <= 120, `on a computer the class's buttons take the lowest 80 px; the messages start ${bottom} px up`);
    const phone = display.match(/\bmobileOffset=\{\{([^}]*)\}\}/)?.[1] ?? "";
    // The row of buttons is 64 px high on a phone, the phone's own home bar included (its padding
    // is taken out of those 64 px), so nothing has to be added for that bar here.
    const phoneBottom = Number(phone.match(/bottom:\s*"var\(--mathsy-toast-bottom, (\d+)px\)"/)?.[1]);
    assert.ok(phoneBottom >= 72 && phoneBottom <= 96, `on a phone the messages start ${phoneBottom} px up`);
    const bar = read("src/components/meet/MeetingRoom.tsx").match(/className=\{`h-16 sm:h-20 shrink-0[^`]*pb-\[max\(0\.5rem,env\(safe-area-inset-bottom,0px\)\)\]/);
    assert.ok(bar, "the class's row of buttons is still 64 px on a phone and 80 px otherwise (if this changes, change the offsets with it)");
    assert.match(phone, /left:\s*12/);
    assert.match(phone, /right:\s*12/);
  });

  it("no message is left spinning: every 'loading' message is replaced or taken away", () => {
    const loading = all.flatMap(({ file, text }) => [...text.matchAll(/(?:const (\w+) = )?toast\.loading\(([\s\S]*?)\);/g)].map((m) => ({ file, text, variable: m[1], call: m[0] })));
    assert.ok(loading.length >= 1);
    for (const { file, text, variable, call } of loading) {
      const fixedId = call.match(/id:\s*"([^"]+)"/)?.[1];
      if (fixedId) {
        assert.ok(text.includes(`toast.dismiss("${fixedId}")`), `${file}: the loading message "${fixedId}" is dismissed somewhere`);
      } else {
        assert.ok(variable, `${file}: a loading message without an id must keep its id in a variable: ${call.slice(0, 60)}`);
        const replaced = [...text.matchAll(new RegExp(`toast\\.(success|error)\\((?:(?!toast\\.)[\\s\\S])*?\\{ id: ${variable} \\}`, "g"))].map((m) => m[1]);
        assert.ok(replaced.includes("success") && replaced.includes("error"), `${file}: the loading message ${variable} is replaced on success and on failure (found: ${replaced.join(", ") || "nothing"})`);
      }
    }
  });
});

// With the display back, a message that was always sent but never seen became visible: on entering a
// class, and after every reconnect, each person was told "Chat has been unlocked" although nothing had
// happened - the server sends the room's present state then, and the page announced it like a change.
describe("The chat-lock message is shown only when the lock changes", () => {
  it("entering a class whose chat is open says nothing", () => {
    assert.equal(chatLockNotice(false, false), null);
  });
  it("entering a class whose chat is locked says so, once", () => {
    assert.equal(chatLockNotice(false, true), "Chat has been locked by tutor");
    assert.equal(chatLockNotice(true, true), null, "the same state again (a reconnect) is not news");
  });
  it("the tutor locks, then unlocks: each change is told", () => {
    assert.equal(chatLockNotice(false, true), "Chat has been locked by tutor");
    assert.equal(chatLockNotice(true, false), "Chat has been unlocked");
  });
  it("the class page uses it, and remembers what it has told", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    const handler = room.match(/engine\.onChatLockChange = \(locked\) => \{[\s\S]*?\n    \};/)?.[0] ?? "";
    assert.match(handler, /setIsChatLocked\(locked\)/, "the lock itself is always applied");
    assert.match(handler, /chatLockNotice\(chatLockToldRef\.current, locked\)/);
    assert.match(handler, /chatLockToldRef\.current = locked/);
    assert.doesNotMatch(handler, /toast\.info\(locked \?/, "no message without asking whether anything changed");
    const ownToggles = [...room.matchAll(/const (nextLocked|nextLock) = !isChatLocked;[\s\S]{0,140}/g)].map((m) => m[0]);
    assert.equal(ownToggles.length, 2, "the tutor's two lock switches");
    for (const t of ownToggles) assert.match(t, /chatLockToldRef\.current = nextLock(ed)?;/, "the tutor's own switch is not announced to them a second time when the server confirms it");
  });
});
