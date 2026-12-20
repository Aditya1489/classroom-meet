// A demo class lives only on the media server. The backend has no record of it and refused every call the
// app made about one (401), the host's knock check alone every 1.5 seconds. While a demo class is open in
// a tab the app now sends the backend nothing about it. Normal classes, including one that is merely
// called demo-something, are sent exactly as before.
// Run: npx tsx --test tests/demo_class_backend.test.ts
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isOpenDemoClass, noteOpenClass } from "../src/engine/demoAccess";
import { fetchForClass } from "../src/lib/classFetch";

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const withoutComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("which class is the open demo", () => {
  beforeEach(() => noteOpenClass("", false));

  it("a demo the lobby confirmed is remembered", () => {
    noteOpenClass("demo-abc-def", true);
    assert.equal(isOpenDemoClass("demo-abc-def"), true);
  });

  it("case and spaces in the code do not matter", () => {
    noteOpenClass(" Demo-ABC-def ", true);
    assert.equal(isOpenDemoClass("demo-abc-def"), true);
    assert.equal(isOpenDemoClass("DEMO-ABC-DEF "), true);
  });

  it("a class that is merely called demo-something is not a demo", () => {
    noteOpenClass("demo-abc-def", undefined);
    assert.equal(isOpenDemoClass("demo-abc-def"), false, "the lobby did not confirm it");
    noteOpenClass("demo-abc-def", "true");
    assert.equal(isOpenDemoClass("demo-abc-def"), false, "only a real true counts");
  });

  it("a normal code is never a demo, even if marked", () => {
    noteOpenClass("abc-defg-hij", true);
    assert.equal(isOpenDemoClass("abc-defg-hij"), false);
  });

  it("only the open demo counts, not other classes", () => {
    noteOpenClass("demo-abc-def", true);
    assert.equal(isOpenDemoClass("demo-xyz-uvw"), false);
    assert.equal(isOpenDemoClass("abc-defg-hij"), false);
  });

  it("opening any other class forgets the demo", () => {
    noteOpenClass("demo-abc-def", true);
    noteOpenClass("abc-defg-hij", false);
    assert.equal(isOpenDemoClass("demo-abc-def"), false);
  });

  it("junk is never the open demo", () => {
    noteOpenClass("demo-abc-def", true);
    for (const junk of [null, undefined, "", "   ", 42, {}]) assert.equal(isOpenDemoClass(junk), false);
  });
});

describe("calls about a class", () => {
  let calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ knocks: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  beforeEach(() => {
    calls = [];
    noteOpenClass("", false);
  });

  it("nothing is sent for the open demo; the answer is a refusal every caller already handles", async () => {
    noteOpenClass("demo-abc-def", true);
    const res = await fetchForClass("demo-abc-def", "/api/rooms/demo-abc-def/knocks", { headers: {} }, fakeFetch);
    assert.equal(calls.length, 0, "no request");
    assert.equal(res.ok, false);
    assert.equal(res.status, 404, "the backend has no such class");
    const body = await res.json();
    assert.equal(body.code, "DEMO_CLASS");
  });

  it("every call gets an answer of its own (a body can be read only once)", async () => {
    noteOpenClass("demo-abc-def", true);
    const a = await fetchForClass("demo-abc-def", "/api/rooms/demo-abc-def/chat", undefined, fakeFetch);
    const b = await fetchForClass("demo-abc-def", "/api/rooms/demo-abc-def/chat", undefined, fakeFetch);
    assert.notEqual(a, b);
    assert.equal((await a.json()).code, "DEMO_CLASS");
    assert.equal((await b.json()).code, "DEMO_CLASS");
  });

  it("a normal class is sent exactly as before", async () => {
    noteOpenClass("abc-defg-hij", false);
    const init = { method: "POST", headers: { Authorization: "Bearer x" }, body: "{}" };
    const res = await fetchForClass("abc-defg-hij", "/api/rooms/abc-defg-hij/chat", init, fakeFetch);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/rooms/abc-defg-hij/chat");
    assert.equal(calls[0].init, init, "the same request, untouched");
    assert.equal(res.status, 200);
  });

  it("while a demo is open, calls about any other class still go out", async () => {
    noteOpenClass("demo-abc-def", true);
    await fetchForClass("abc-defg-hij", "/api/rooms/abc-defg-hij", undefined, fakeFetch);
    await fetchForClass("demo-xyz-uvw", "/api/rooms/demo-xyz-uvw", undefined, fakeFetch);
    assert.deepEqual(calls.map((c) => c.url), ["/api/rooms/abc-defg-hij", "/api/rooms/demo-xyz-uvw"]);
  });

  it("a demo-like class the lobby did not confirm still goes out", async () => {
    noteOpenClass("demo-abc-def", undefined);
    await fetchForClass("demo-abc-def", "/api/rooms/demo-abc-def/knocks", undefined, fakeFetch);
    assert.equal(calls.length, 1);
  });

  it("uses the browser's fetch when none is given", async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: any) => {
      seen.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await fetchForClass("abc-defg-hij", "/api/rooms/abc-defg-hij");
      noteOpenClass("demo-abc-def", true);
      await fetchForClass("demo-abc-def", "/api/rooms/demo-abc-def");
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(seen, ["/api/rooms/abc-defg-hij"]);
  });
});

describe("the app uses it", () => {
  const db = withoutComments(read("src/lib/dbClient.ts"));
  const room = withoutComments(read("src/components/meet/MeetingRoom.tsx"));

  it("every call the backend client makes about a class goes through fetchForClass", () => {
    const raw = [...db.matchAll(/(?<![\w.])fetch\(/g)].map((m) => m.index!);
    const votePoll = db.indexOf("async votePoll(");
    const next = db.indexOf("async savePollResult(");
    assert.ok(votePoll > 0 && next > votePoll);
    // The one plain fetch left is the poll vote, which is about a poll, not a class (and is not used by the app).
    assert.deepEqual(raw.filter((i) => i < votePoll || i > next), [], "no other plain fetch");
    assert.ok(db.split("fetchForClass(").length - 1 >= 26, "the class calls use fetchForClass");
  });

  it("the class page tells the client which class is open before any of its effects run", () => {
    assert.match(room, /useLayoutEffect\(\(\) => \{\s*noteOpenClass\(meetingCode, isDemoClass\);\s*\}, \[meetingCode, isDemoClass\]\);/);
  });

  it("the leave beacon is not sent for a demo class", () => {
    assert.match(room, /if \(!isDemoClass\) \{\s*const payload = JSON\.stringify\(\{ token: authToken \}\);[\s\S]{0,200}navigator\.sendBeacon\(/);
  });

  it("demo chat goes straight to the people in the class, without the backend save and its warning", () => {
    const send = room.slice(room.indexOf("const performSend = async"), room.indexOf("performSend(clientMessageId, text);"));
    const demo = send.indexOf("if (isDemoClass)");
    assert.ok(demo >= 0, "a demo branch");
    assert.ok(demo < send.indexOf("dbClient.saveChatMessage"), "before the save");
    assert.match(send.slice(demo, send.indexOf("dbClient.saveChatMessage")), /sendToClassOnly\(cId, content\);\s*return;/);
  });
});
