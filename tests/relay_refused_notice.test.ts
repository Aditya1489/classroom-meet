/**
 * When the media server does not pass a message on, the sender is told.
 *
 * The server keeps a small budget per student for what it passes on to the class (chat lines,
 * reactions, raised hands...) and a size limit per message. A message over the limit is dropped; the
 * sender's own screen had already shown it as sent, so without a notice it would vanish silently.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { relayRefusedMessage } from "../src/components/meet/serverNotices";

const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf8");

describe("Notice when the server does not pass a message on", () => {
  it("RRN-01: each of the server's two reasons has its own plain sentence", () => {
    assert.match(relayRefusedMessage("RATE_LIMITED") || "", /too fast/i);
    assert.match(relayRefusedMessage("RATE_LIMITED") || "", /not sent/i);
    assert.match(relayRefusedMessage("MESSAGE_TOO_LARGE") || "", /too long/i);
    assert.notEqual(relayRefusedMessage("RATE_LIMITED"), relayRefusedMessage("MESSAGE_TOO_LARGE"));
  });

  it("RRN-02: any other code is not this notice's business", () => {
    for (const code of ["ROOM_FULL", "SERVER_BUSY", "", "rate_limited", undefined, null, 5, {}]) {
      assert.equal(relayRefusedMessage(code as any), null, `code ${JSON.stringify(code)}`);
    }
  });

  it("RRN-03: the engine hands the two codes on, and still treats ROOM_FULL / SERVER_BUSY as before", () => {
    const engine = read("src/engine/mediasoupClient.ts");
    const start = engine.indexOf('this.socket.on("error", (err: any) => {');
    assert.ok(start > 0);
    const block = engine.slice(start, engine.indexOf('this.socket.on("cameraAllowed"', start));
    assert.match(block, /err\?\.code === "ROOM_FULL"/);
    assert.match(block, /err\?\.code === "SERVER_BUSY"/);
    assert.match(block, /else if \(err\?\.code === "RATE_LIMITED" \|\| err\?\.code === "MESSAGE_TOO_LARGE"\) \{\s*this\.onRelayRefused\?\.\(err\.code\);/);
    assert.match(engine, /public onRelayRefused\?: \(code: string\) => void;/);
  });

  it("RRN-04: the class page shows it as one message that replaces itself (no pile of copies)", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    assert.match(room, /import \{ relayRefusedMessage \} from "\.\/serverNotices";/);
    assert.match(room, /engine\.onRelayRefused = \(code\) => \{\s*const text = relayRefusedMessage\(code\);\s*if \(text\) toast\.error\(text, \{ id: "relay-refused" \}\);\s*\};/);
  });
});
