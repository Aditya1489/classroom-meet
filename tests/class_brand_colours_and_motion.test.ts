// Two looks of the class screen.
// 1. The class feed (chat, polls, people), the poll results and the class's own buttons were still drawn in
//    Google Meet's blue, while the rest of the app is amber. They now use the app's amber, with dark text
//    on a solid amber surface (white text on amber is hard to read).
// 2. Someone who turned on "reduce motion" on their phone or computer still got blinking, pulsing and
//    flying things. The app now keeps still for them: looping effects stop, changes happen at once and
//    reactions fade in place instead of flying up. Loading spinners still turn, so waiting stays visible.
// Run: npx tsx --test tests/class_brand_colours_and_motion.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { reactionMotion } from "../src/components/meet/reactionMotion";

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// The files that draw what a class shows (the panels that nothing renders are left out).
const CLASS_FILES = [
  "src/components/meet/ClassFeedSidepanel.tsx",
  "src/components/meet/MeetingRoom.tsx",
  "src/components/polls/PollResultsList.tsx",
  "src/components/polls/PollResultsModal.tsx",
];
const GOOGLE_MEET_COLOURS = /#(1a73e8|8ab4f8|1557b0|202124)\b/gi;

// The body of the first `@media (prefers-reduced-motion: reduce) { ... }` block, braces matched.
function reducedMotionBlock(css: string): string {
  const start = css.search(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/);
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  return "";
}
// The declarations of the rule in `block` whose selector list is exactly `selector`.
function ruleBody(block: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s*,\s*/g, "\\s*,\\s*");
  const m = block.match(new RegExp(`(?:^|[}\\s])${esc}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : "";
}

describe("the class uses the app's colours", () => {
  for (const file of CLASS_FILES) {
    it(`${file.split("/").pop()} has no Google Meet blue left`, () => {
      const left = read(file).match(GOOGLE_MEET_COLOURS) || [];
      assert.deepEqual(left, [], `still uses ${[...new Set(left)].join(", ")}`);
    });

    it(`${file.split("/").pop()} puts dark text, not white, on solid amber`, () => {
      // A class list that fills with solid amber (not a see-through tint like bg-[#f59e0b]/20).
      const lists = read(file).match(/"[^"\n]*\bbg-\[#f59e0b\](?!\/)[^"\n]*"/g) || [];
      const white = lists.filter((c) => /(^|[\s"])text-white\b/.test(c));
      assert.deepEqual(white, []);
    });
  }

  it("your own message in the class feed is amber with dark text", () => {
    const feed = read("src/components/meet/ClassFeedSidepanel.tsx");
    assert.match(feed, /isMe\s*\?\s*"bg-\[#f59e0b\] text-\[#0e0d0b\] rounded-tr-none"/);
  });

  it("the feed's main buttons darken to the app's hover amber", () => {
    const feed = read("src/components/meet/ClassFeedSidepanel.tsx");
    const buttons = feed.match(/bg-\[#f59e0b\] hover:bg-\[#d97706\] text-\[#0e0d0b\]/g) || [];
    assert.ok(buttons.length >= 3, `found ${buttons.length}`);
  });

  it("the class's share-screen and class-feed buttons are amber when on", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    const sharing = room.match(/isScreenSharing\s*\?\s*"bg-\[#f59e0b\] text-\[#0e0d0b\]/g) || [];
    const feedOpen = room.match(/isSideDrawerOpen\s*\?\s*"bg-\[#f59e0b\] text-\[#0e0d0b\]/g) || [];
    assert.equal(sharing.length, 3, "three share-screen buttons (phone, sideways phone, computer)");
    assert.equal(feedOpen.length, 2, "two class-feed buttons");
  });
});

describe("reduce motion is respected", () => {
  const css = read("src/index.css");
  const block = reducedMotionBlock(css);

  it("the stylesheet has a reduce-motion section", () => {
    assert.ok(block.length > 0);
  });

  it("everything plays once and at once: no looping, no slow changes", () => {
    const all = ruleBody(block, "*, *::before, *::after");
    assert.ok(all, "one rule covers every element and its ::before/::after");
    assert.match(all, /animation-duration:\s*0\.01ms\s*!important/);
    assert.match(all, /animation-iteration-count:\s*1\s*!important/);
    assert.match(all, /transition-duration:\s*0\.01ms\s*!important/);
    assert.match(all, /scroll-behavior:\s*auto\s*!important/);
  });

  it("loading spinners keep turning, so waiting is still visible", () => {
    const spin = ruleBody(block, ".animate-spin");
    assert.match(spin, /animation-duration:\s*1s\s*!important/);
    assert.match(spin, /animation-iteration-count:\s*infinite\s*!important/);
  });

  it("the section comes after the app's own animations, so it wins", () => {
    const at = css.search(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.ok(at > css.indexOf("@keyframes speaking-glow"));
    assert.ok(at > css.indexOf(".mathsy-focus-mode-dock"));
  });
});

describe("reactions", () => {
  it("normally fly up and grow, as before", () => {
    const m = reactionMotion(false, 40);
    assert.deepEqual(m.initial, { opacity: 0, y: 150, x: "40vw", scale: 0.5 });
    assert.deepEqual(m.animate, { opacity: [0, 1, 1, 0], y: -500, scale: [0.5, 1.3, 1.3, 1] });
    assert.deepEqual(m.transition, { duration: 2.5, ease: "easeOut" });
  });

  it("with reduce motion only fade in and out where they are", () => {
    const m = reactionMotion(true, 40);
    assert.equal(m.initial.x, "40vw", "same place across the screen");
    assert.equal(m.initial.y, m.animate.y, "no flying up");
    assert.equal(m.initial.scale, 1);
    assert.equal(m.animate.scale, 1, "no growing");
    assert.deepEqual(m.animate.opacity, [0, 1, 1, 0], "still seen, then gone");
    assert.equal(m.transition.duration, 2.5, "shown as long as before (the class removes it after 2.5 s)");
  });

  it("the reaction overlay asks the device and uses these settings", () => {
    const src = read("src/components/meet/FloatingReactions.tsx");
    assert.match(src, /useReducedMotion\(\)/);
    assert.match(src, /reactionMotion\(\s*reduceMotion\s*,\s*r\.x\s*\)/);
    assert.doesNotMatch(src, /y:\s*-500/, "the old fixed flight is gone from the component");
  });
});
