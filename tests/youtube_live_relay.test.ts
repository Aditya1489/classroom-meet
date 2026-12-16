// YouTube Live, the browser's side: the host's browser posts its recording to the media server's relay.
// It used to send the person's login session token with every piece. The media server cannot check that
// token, so every piece was refused and no class could go live. The relay now takes pieces only with
// the key the server hands out when a stream starts, so that key is what must be sent - and the login
// session token must not leave for the media server at all.
// Run: npx tsx --test tests/youtube_live_relay.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createChunkSender, createStatusGate, feedSilence, liveChunkRequest, postLiveChunk, readStartAnswer, readStreamStats, LIVE_UPLOAD_TIMEOUT_MS, LIVE_UPLOAD_RETRY_DELAY_MS } from "../src/services/liveChunkRelay";
import type { ChunkOutcome } from "../src/services/liveChunkRelay";

const KEY = "k".repeat(43);
const respond = (status: number) => (async () => new Response(status === 200 ? "OK" : JSON.stringify({ code: "X" }), { status })) as unknown as typeof fetch;

describe("YouTube Live: the answer to 'start the stream'", () => {
  it("takes the stream's key from the server's answer", () => {
    assert.deepEqual(readStartAnswer({ status: "ready", chunkKey: KEY }), { key: KEY });
  });

  it("a refusal is passed on in the server's words", () => {
    assert.deepEqual(readStartAnswer({ error: "SERVER_BUSY: Maximum live streaming session limit reached" }), {
      error: "Server rejected live stream: SERVER_BUSY: Maximum live streaming session limit reached",
    });
    assert.ok("error" in readStartAnswer({ error: "no", chunkKey: KEY }), "a refusal wins over a key in the same answer");
  });

  it("an answer without a usable key is an error, never an empty key", () => {
    for (const answer of [{ status: "ready" }, { status: "ready", chunkKey: "" }, { status: "ready", chunkKey: "short" }, { status: "ready", chunkKey: 12345 }, { status: "ready", chunkKey: null }, null, undefined, "ready", 7, []]) {
      const read = readStartAnswer(answer);
      assert.ok("error" in read, `${JSON.stringify(answer)} -> ${JSON.stringify(read)}`);
      assert.match((read as { error: string }).error, /did not give a stream key/);
    }
  });
});

describe("YouTube Live: one recorded piece on its way to the relay", () => {
  it("is addressed to the class and carries the stream's key, and nothing else that identifies the person", () => {
    const { url, headers } = liveChunkRequest("https://sfu.example.com", "abc-defg-hij", 7, KEY);
    assert.equal(url, "https://sfu.example.com/rtmp-chunk?classId=abc-defg-hij&seq=7");
    assert.deepEqual(headers, { "Content-Type": "application/octet-stream", "x-seq": "7", Authorization: `Bearer ${KEY}` });
  });

  it("a class code with unusual characters cannot change the address", () => {
    const { url } = liveChunkRequest("https://sfu.example.com/", "a b&seq=999#x", 1, KEY);
    assert.equal(url, "https://sfu.example.com/rtmp-chunk?classId=a%20b%26seq%3D999%23x&seq=1");
  });

  it("is posted as it is, and the server's answer decides what happens next", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return new Response("OK", { status: 200 }); }) as unknown as typeof fetch;
    const body = new Uint8Array([1, 2, 3]);
    assert.deepEqual(await postLiveChunk("https://sfu.example.com", "abc-defg-hij", 3, KEY, body, fetchFn), { outcome: "sent", status: 200 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].init.method, "POST");
    assert.equal(seen[0].init.body, body);
    assert.equal((seen[0].init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
    assert.equal(seen[0].init.credentials, "omit", "no cookies go to the media server");

    assert.deepEqual(await postLiveChunk("https://s", "c", 1, KEY, body, respond(409)), { outcome: "no-stream", status: 409 }, "409: the stream is gone, start it again");
    for (const status of [400, 401, 403, 413, 500, 502]) {
      assert.deepEqual(await postLiveChunk("https://s", "c", 1, KEY, body, respond(status)), { outcome: "failed", status }, `HTTP ${status}: try again, then give up`);
    }
    const offline = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    assert.deepEqual(await postLiveChunk("https://s", "c", 1, KEY, body, offline), { outcome: "failed", status: 0 }, "no network: try again, then give up");
  });

  it("is not sent at all without a key", async () => {
    let calls = 0;
    const fetchFn = (async () => { calls += 1; return new Response("OK", { status: 200 }); }) as unknown as typeof fetch;
    assert.deepEqual(await postLiveChunk("https://s", "c", 1, "", new Uint8Array([1]), fetchFn), { outcome: "failed", status: 0 });
    assert.equal(calls, 0);
  });
});

describe("YouTube Live: the numbers shown while live", () => {
  it("reads them where the server puts them", () => {
    // The dialog showed "Poor - 0 kbps - 0 fps" on every stream: the numbers were read from the wrong place.
    assert.deepEqual(readStreamStats({ status: "stats", classId: "c", stats: { fps: 29.97, speed: "1.01x", bitrate: "1432.5kbits/s", uptimeSec: 12, bytesReceived: 1 } }), { fps: 29.97, speed: 1.01, bitrateKbps: 1433 });
    assert.deepEqual(readStreamStats({ status: "stats", stats: { fps: 30, speed: "1.0x", bitrate: "1500k" } }), { fps: 30, speed: 1, bitrateKbps: 1500 }, "before the encoder reports, the server sends its target, e.g. 1500k");
    assert.deepEqual(readStreamStats({ status: "stats", stats: { fps: 24, speed: "0.9x", bitrate: "2.5M" } }), { fps: 24, speed: 0.9, bitrateKbps: 2500 });
  });

  it("gives zeros, not a crash or NaN, for anything else", () => {
    for (const payload of [null, undefined, {}, { stats: null }, { stats: {} }, { stats: { fps: "fast", speed: {}, bitrate: [] } }, { stats: { fps: -5, speed: "x", bitrate: "N/A" } }, "stats", 3]) {
      assert.deepEqual(readStreamStats(payload), { fps: 0, speed: 0, bitrateKbps: 0 }, JSON.stringify(payload));
    }
  });
});

describe("YouTube Live: an upload can be cut off", () => {
  it("the request carries the signal, and a cut-off upload is a failed one, not an exception", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging = ((_url: string, init: RequestInit) => {
      seen = init.signal as AbortSignal;
      return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }) as unknown as typeof fetch;
    const sent = postLiveChunk("https://sfu.example", "abc-123", 1, KEY, new Uint8Array([1]), hanging, controller.signal);
    controller.abort();
    assert.deepEqual(await sent, { outcome: "failed", status: 0 });
    assert.equal(seen, controller.signal);
  });
});

describe("YouTube Live: a muted tutor can go live", () => {
  // In a real browser (checked with Chrome): a recorder whose sound track has nothing connected to it
  // produces nothing at all, a recorder whose sound track is fed silence produces picture right away.
  function fakeContext() {
    const log: string[] = [];
    const node = (name: string) => ({
      gain: { value: 1 },
      connect: (to: any) => { log.push(`${name} -> ${to?.name ?? "destination"}`); return to; },
      disconnect: () => { log.push(`${name} disconnected`); },
      start: () => { log.push(`${name} started`); },
      stop: () => { log.push(`${name} stopped`); },
      name,
    });
    const made: Record<string, ReturnType<typeof node>> = {};
    return { log, made, createConstantSource: () => (made.source = node("source")), createGain: () => (made.gain = node("gain")) };
  }

  it("the mixed sound track is fed silence from the start, through a gain of zero", () => {
    const ctx = fakeContext();
    const destination = { name: "mixed track" };
    feedSilence(ctx, destination);
    assert.equal(ctx.made.gain.gain.value, 0, "silence: nothing is added to what people hear");
    assert.deepEqual(ctx.log, ["source -> gain", "gain -> mixed track", "source started"]);
  });

  it("and the silence is taken away again when the stream ends", () => {
    const ctx = fakeContext();
    const stop = feedSilence(ctx, { name: "mixed track" });
    ctx.log.length = 0;
    stop();
    assert.deepEqual(ctx.log, ["source stopped", "source disconnected", "gain disconnected"]);
    stop(); // twice must not throw
  });

  it("a browser that cannot make such a source is no worse off than before", () => {
    const stop = feedSilence({ createConstantSource: () => { throw new TypeError("not supported"); }, createGain: () => { throw new Error("unused"); } }, {});
    assert.equal(typeof stop, "function");
    stop();
  });

  it("the stream's mixer uses it", () => {
    const service = fs.readFileSync("src/services/youtubeService.ts", "utf8");
    const mixer = service.slice(service.indexOf("export class LiveAudioMixer"), service.indexOf("// ── Active Singleton Session State"));
    assert.match(mixer, /this\.stopSilence = feedSilence\(/);
    assert.match(mixer, /this\.stopSilence\(\);/, "and removes it on close");
  });
});

describe("YouTube Live: the last piece of a stopped recorder is left alone", () => {
  // A recorder hands over its last piece AFTER it was stopped. Seen in the browser: on "End YouTube
  // Stream" that piece was queued once the stream was already over, could not be sent (three tries),
  // and the tutor's stream was reported as failed with "Network transmission error".
  const service = fs.readFileSync("src/services/youtubeService.ts", "utf8");

  it("both recorders (first start and reconnect) ignore data once they are no longer the running one", () => {
    const handlers = service.split("recorder.ondataavailable = async").slice(1).map((part) => part.slice(0, part.indexOf("\n  };") > 0 ? part.indexOf("\n  };") + 300 : 900));
    assert.equal(handlers.length, 2, "one handler for the first start, one for the reconnect");
    for (const handler of handlers) {
      const guard = handler.indexOf("if (activeRecorder !== recorder) return;");
      const read = handler.indexOf("await e.data.arrayBuffer()");
      const push = handler.indexOf("sender.push(");
      assert.ok(guard >= 0 && guard < read, "checked before the piece is read");
      const again = handler.indexOf("activeRecorder !== recorder", read);
      assert.ok(again > read && again < push, "and again after the read, before it is queued");
    }
  });

  it("the service hands its pieces to the sender and ends it when the stream stops", () => {
    assert.match(service, /sender\.push\(/);
    assert.match(service, /await sender\.end\(/);
    assert.doesNotMatch(service, /chunkQueue|isTransmitting|finalChunkDrainResolve/, "the old hand-made queue is gone");
  });
});

describe("YouTube Live: sending the pieces (the queue, run for real with a stand-in for the network)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const STREAM = { serverUrl: "https://sfu.example", classId: "abc-123", key: KEY };
  type Call = { seq: number; key: string; classId: string; signal: AbortSignal };

  /** A sender whose "network" answers what `reply` says; records every call and every callback. */
  function rig(reply: (call: Call, n: number) => Promise<ChunkOutcome | "hang"> | ChunkOutcome | "hang", extra: Record<string, unknown> = {}) {
    const calls: Call[] = [];
    const events: string[] = [];
    const failedTries: number[] = []; // what the service writes to the console as "Chunk send failed"
    const sender = createChunkSender({
      post: async (stream, seq, _body, signal) => {
        const call = { seq, key: stream.key, classId: stream.classId, signal };
        calls.push(call);
        const answer = await reply(call, calls.length);
        if (answer === "hang") {
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: "failed", status: 0 })));
        }
        return { outcome: answer, status: answer === "sent" ? 200 : answer === "no-stream" ? 409 : 503 };
      },
      onNoStream: () => events.push("no-stream"),
      onGiveUp: () => events.push("give-up"),
      onFailedTry: (attempt) => failedTries.push(attempt),
      retryDelayMs: 5,
      attemptTimeoutMs: 60,
      noStreamGraceMs: 10,
      ...extra,
    });
    return { sender, calls, events, failedTries };
  }
  const piece = (n: number) => new Uint8Array([n]);

  it("pieces go out one at a time, in order, each with the stream's key", async () => {
    let open = 0, mostOpen = 0;
    const { sender, calls, events } = rig(async () => { open++; mostOpen = Math.max(mostOpen, open); await sleep(3); open--; return "sent"; });
    sender.begin(STREAM);
    for (const seq of [1, 2, 3, 4]) sender.push(seq, piece(seq));
    await sleep(60);
    assert.deepEqual(calls.map((c) => c.seq), [1, 2, 3, 4]);
    assert.ok(calls.every((c) => c.key === KEY && c.classId === "abc-123"));
    assert.equal(mostOpen, 1, "never two uploads at once");
    assert.deepEqual(events, []);
  });

  it("a piece that fails is tried three times, then the stream is given up - once", async () => {
    const { sender, calls, events } = rig(() => "failed");
    sender.begin(STREAM);
    sender.push(1, piece(1));
    sender.push(2, piece(2));
    await sleep(80);
    assert.deepEqual(calls.map((c) => c.seq), [1, 1, 1], "three tries of the first piece, nothing after it");
    assert.deepEqual(events, ["give-up"]);
    sender.push(3, piece(3));
    await sleep(20);
    assert.equal(calls.length, 3, "nothing is sent for a stream that was given up");
  });

  it("a try that fails and then gets through is not a failure", async () => {
    const { sender, calls, events } = rig((_c, n) => (n === 1 ? "failed" : "sent"));
    sender.begin(STREAM);
    sender.push(1, piece(1));
    sender.push(2, piece(2));
    await sleep(60);
    assert.deepEqual(calls.map((c) => c.seq), [1, 1, 2]);
    assert.deepEqual(events, []);
  });

  it("'no stream for this key' asks for the stream to be started again - once - and sends nothing more until it is", async () => {
    const { sender, calls, events } = rig((c) => (c.key === KEY ? "no-stream" : "sent"));
    sender.begin(STREAM);
    sender.push(1, piece(1));
    sender.push(2, piece(2));
    await sleep(30);
    assert.deepEqual(events, ["no-stream"]);
    assert.equal(calls.length, 1, "the pieces of the stream that is gone are dropped");
    sender.push(3, piece(3));
    await sleep(20);
    assert.equal(calls.length, 1);
    sender.begin({ ...STREAM, key: "n".repeat(43) }); // started again: a new key
    sender.push(1, piece(9));
    await sleep(20);
    assert.deepEqual(calls.map((c) => c.key[0]), ["k", "n"]);
    assert.deepEqual(events, ["no-stream"]);
  });

  it("'no stream' is reported a moment later, and not at all when the stream is ended in that moment", async () => {
    // The relay's "no stream" and the server's "ended" travel on two connections. When the server
    // ended the stream on purpose (the host went live on another device), the "no stream" can come
    // first: starting the stream again right then would end the stream of the other device.
    const waited = rig(() => "no-stream", { noStreamGraceMs: 60 });
    waited.sender.begin(STREAM);
    waited.sender.push(1, piece(1));
    await sleep(25);
    assert.deepEqual(waited.events, [], "not yet");
    await sleep(80);
    assert.deepEqual(waited.events, ["no-stream"], "nothing said the stream was ended: start it again");

    const ended = rig(() => "no-stream", { noStreamGraceMs: 60 });
    ended.sender.begin(STREAM);
    ended.sender.push(1, piece(1));
    await sleep(25);
    await ended.sender.end(100); // the server's "ended" arrived: the service stops the stream
    await sleep(100);
    assert.deepEqual(ended.events, [], "the stream was ended: it is not started again");

    const begun = rig((c) => (c.key === KEY ? "no-stream" : "sent"), { noStreamGraceMs: 60 });
    begun.sender.begin(STREAM);
    begun.sender.push(1, piece(1));
    await sleep(25);
    begun.sender.begin({ ...STREAM, key: "n".repeat(43) }); // started again some other way meanwhile
    await sleep(100);
    assert.deepEqual(begun.events, [], "a stream that was started again meanwhile is not started once more");
  });

  it("a send that throws is a failed try like any other", async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const { sender, calls, events, failedTries } = rig(() => { throw new Error("boom"); });
      sender.begin(STREAM);
      sender.push(1, piece(1));
      await sleep(80);
      assert.equal(calls.length, 3);
      assert.deepEqual(failedTries, [1, 2, 3]);
      assert.deepEqual(events, ["give-up"]);
      assert.equal(sender.busy, false);
      assert.deepEqual(rejections, []);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("an upload is given up early enough for a second try to arrive before the server ends a silent stream", () => {
    // The server ends a running stream that got no piece for 15 s. An upload that hangs must be cut
    // off and tried again well inside that time.
    const SERVER_SILENCE_LIMIT_MS = 15000;
    assert.ok(2 * LIVE_UPLOAD_TIMEOUT_MS + LIVE_UPLOAD_RETRY_DELAY_MS + 1000 < SERVER_SILENCE_LIMIT_MS, `${LIVE_UPLOAD_TIMEOUT_MS} ms per try`);
    assert.ok(LIVE_UPLOAD_TIMEOUT_MS >= 3000, "but a slow upload of one second of video still gets its time");
  });

  it("ending the stream while a piece is on its way reports nothing, whatever becomes of that piece", async () => {
    for (const fate of ["failed", "no-stream", "sent"] as const) {
      const { sender, calls, events, failedTries } = rig(async () => { await sleep(25); return fate; }, { retryDelayMs: 150 });
      sender.begin(STREAM);
      sender.push(1, piece(1));
      sender.push(2, piece(2));
      await sleep(5);
      const started = Date.now();
      await sender.end(500);
      assert.ok(Date.now() - started < 120, "the end waits for the piece that is on its way - not for the full time, nor for a pause before another try");
      await sleep(60);
      assert.equal(calls.length, 1, `${fate}: the piece on its way is not tried again and the queued one is not sent`);
      assert.deepEqual(events, [], `${fate}: no restart and no "transmission error" for a stream that was ended`);
      assert.deepEqual(failedTries, [], `${fate}: and no "send failed" line either`);
    }
  });

  it("ending the stream between two tries of a piece reports nothing either", async () => {
    const { sender, calls, events } = rig(() => "failed", { retryDelayMs: 40 });
    sender.begin(STREAM);
    sender.push(1, piece(1));
    await sleep(10); // the first try failed; the sender waits before the second
    await sender.end(200);
    await sleep(120);
    assert.equal(calls.length, 1);
    assert.deepEqual(events, []);
  });

  it("an upload that hangs is cut off: after its time while streaming, and when the stream ends", async () => {
    const hanging = rig(() => "hang");
    hanging.sender.begin(STREAM);
    hanging.sender.push(1, piece(1));
    await sleep(260); // three tries of 60 ms each, and the pauses
    assert.equal(hanging.calls.length, 3);
    assert.ok(hanging.calls.every((c) => c.signal.aborted), "each try was cut off");
    assert.deepEqual(hanging.events, ["give-up"]);

    const ending = rig(() => "hang", { attemptTimeoutMs: 5000 });
    ending.sender.begin(STREAM);
    ending.sender.push(1, piece(1));
    await sleep(10);
    const started = Date.now();
    await ending.sender.end(40); // 40 ms for what is on its way, then it is cut off
    assert.ok(Date.now() - started < 300);
    assert.equal(ending.calls[0].signal.aborted, true);
    await sleep(30);
    assert.deepEqual(ending.events, []);
    assert.equal(ending.sender.busy, false, "the sender is free for the next stream");
  });

  it("a piece of the stream before never goes out with the next stream's key", async () => {
    let release: (v: ChunkOutcome) => void = () => {};
    const { sender, calls, events } = rig((c) => (c.key === KEY ? new Promise<ChunkOutcome>((r) => { release = r; }) : "sent"));
    sender.begin(STREAM);
    sender.push(7, piece(7));
    sender.push(8, piece(8));
    await sleep(10);
    void sender.end(0);
    sender.begin({ ...STREAM, key: "n".repeat(43) }); // the host goes live again at once
    sender.push(1, piece(1));
    release("failed"); // the old upload comes back only now
    await sleep(60);
    const withNewKey = calls.filter((c) => c.key[0] === "n").map((c) => c.seq);
    assert.deepEqual(withNewKey, [1], "only the new stream's piece went out with the new key");
    assert.equal(calls.filter((c) => c.key === KEY).length, 1, "and the old piece was not tried again");
    assert.deepEqual(events, []);
  });

  it("starting the stream again drops what was recorded for the stream before, with no end in between", async () => {
    // The server can say "no stream" over the class connection too; the stream is then started again
    // while pieces of the old recording still wait. They belong to a recording the new encoder never
    // saw the beginning of.
    let release: (v: ChunkOutcome) => void = () => {};
    const { sender, calls, events, failedTries } = rig((c) => (c.key === KEY ? new Promise<ChunkOutcome>((r) => { release = r; }) : "sent"));
    sender.begin(STREAM);
    sender.push(7, piece(7)); // on its way
    sender.push(8, piece(8)); // waiting
    await sleep(10);
    sender.begin({ ...STREAM, key: "n".repeat(43) });
    sender.push(1, piece(1));
    release("failed");
    await sleep(60);
    assert.deepEqual(calls.map((c) => `${c.key[0]}${c.seq}`), ["k7", "n1"], "the waiting old piece is never sent, the old one on its way is not tried again");
    assert.deepEqual(events, []);
    assert.deepEqual(failedTries, []);
  });

  it("nothing is sent before a stream has begun", async () => {
    const { sender, calls } = rig(() => "sent");
    sender.push(1, piece(1));
    await sleep(15);
    assert.equal(calls.length, 0);
  });
});

describe("YouTube Live: which of the server's messages are about this stream", () => {
  // The messages go to the whole class and name no stream. Starting a stream while the server still
  // has the class's previous one (page reloaded while live, or live on another device) makes the
  // server end the old one first: "ended" arrives, then "ready" for the new one. Taking that "ended"
  // for one's own stopped the stream that had just been started.
  it("after asking for a stream, everything before its 'ready' is about the stream before", () => {
    const gate = createStatusGate();
    gate.asked();
    assert.equal(gate.admit("ended"), false);
    assert.equal(gate.admit("error"), false);
    assert.equal(gate.admit("stats"), false);
    assert.equal(gate.admit("ready"), true);
    assert.equal(gate.admit("active"), true);
    assert.equal(gate.admit("ended"), true, "an end after 'ready' is this stream's end");
  });

  it("'active' counts as the start too (a 'ready' that was missed)", () => {
    const gate = createStatusGate();
    gate.asked();
    assert.equal(gate.admit("active"), true);
    assert.equal(gate.admit("error"), true);
  });

  it("asking again (the stream is started again) closes the gate again", () => {
    const gate = createStatusGate();
    gate.asked();
    gate.admit("ready");
    gate.asked();
    assert.equal(gate.admit("ended"), false);
    assert.equal(gate.admit("ready"), true);
  });

  it("with nothing asked, everything passes", () => {
    const gate = createStatusGate();
    assert.equal(gate.admit("ended"), true);
  });

  it("the service uses it, does not tell the server to stop a stream the server itself ended, and a replaced tab stops broadcasting", () => {
    const service = fs.readFileSync("src/services/youtubeService.ts", "utf8");
    assert.match(service, /statusGate\.asked\(\)/);
    assert.match(service, /if \(!statusGate\.admit\(/);
    assert.match(service, /stopYouTubeLiveStreaming\(hasReachedActiveState, true\)/, "an end announced by the server");
    assert.match(service, /if \(!endedByServer && activeEmitSignal && activeMeetingCode\)/);
    // A reconnect that fails after the stream was stopped (or a new one started) is nobody's failure:
    // reporting it would stop the stream that was started since.
    const recovery = service.slice(service.indexOf("async function triggerAutoRecovery"), service.indexOf("function handleFatalError"));
    assert.match(recovery, /catch \(err: any\) \{\s*toast\.dismiss\("yt-stream-reconnect"\);\s*if \(epoch !== streamEpoch\) return;/);
    const stop = service.slice(service.indexOf("export async function stopYouTubeLiveStreaming"));
    assert.match(stop, /toast\.dismiss\("yt-stream-reconnect"\)/, "a stop takes the 'Reconnecting...' message away at once");
    assert.match(service, /await mixer\.resume\(\);\s*(\/\/[^\n]*\s*)*if \(epoch !== streamEpoch\)/, "a stop while the sound mixer starts is noticed before anything is stored");
    const room = fs.readFileSync("src/components/meet/MeetingRoom.tsx", "utf8");
    const replaced = room.slice(room.indexOf("engine.onSessionReplaced = () => {"), room.indexOf("engine.onConnectionStateChange"));
    assert.match(replaced, /stopYouTubeLiveStreaming\(false\)/, "a tab that is no longer in the class must not go on streaming it");
  });
});

describe("YouTube Live: the class page and the streaming service use the stream's key", () => {
  const service = fs.readFileSync("src/services/youtubeService.ts", "utf8");
  const room = fs.readFileSync("src/components/meet/MeetingRoom.tsx", "utf8");

  it("the login session token is not handed to the streaming service any more", () => {
    const call = room.slice(room.indexOf("await startYouTubeLiveStreaming({"), room.indexOf("await startYouTubeLiveStreaming({") + 600);
    assert.ok(call.length > 100, "the class page still starts the stream");
    assert.doesNotMatch(call, /\btoken\s*:/, "no token is passed along");
    assert.doesNotMatch(room, /authSessionToken/);
  });

  it("the service posts pieces through the tested helper, with the key from the server's answer", () => {
    assert.match(service, /postLiveChunk\(/);
    assert.match(service, /readStartAnswer\(/);
    assert.doesNotMatch(service, /activeToken|options\.token/, "the old token is gone from the service");
    assert.doesNotMatch(service, /fetch\(`\$\{rtmpServerUrl\}\/rtmp-chunk/, "no second, hand-written way of posting a piece");
  });
});
