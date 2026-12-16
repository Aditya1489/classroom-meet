// YouTube Live, the browser's side of the relay.
//
// The host's browser records the class and posts the recording, one piece a second, to the media
// server, which feeds it to the encoder that streams to YouTube. When the host starts a stream, the
// media server answers with a key for that one stream, and it takes pieces only with that key.
// Nothing else that identifies the person is sent: the media server has no use for the login session.
//
// Kept free of browser objects and of the rest of the app, so it can be tested on its own.

export type StartAnswer = { key: string } | { error: string };

/** Reads the media server's answer to "start the stream": the new stream's key, or why there is none. */
export function readStartAnswer(answer: unknown): StartAnswer {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  if (typeof a.error === "string" && a.error) {
    return { error: `Server rejected live stream: ${a.error}` };
  }
  if (typeof a.chunkKey === "string" && a.chunkKey.length >= 32) {
    return { key: a.chunkKey };
  }
  return { error: "The live streaming server did not give a stream key. It may need an update." };
}

/** Where one recorded piece goes, and with which headers. */
export function liveChunkRequest(
  serverUrl: string,
  classId: string,
  seq: number,
  streamKey: string
): { url: string; headers: Record<string, string> } {
  return {
    url: `${serverUrl.replace(/\/+$/, "")}/rtmp-chunk?classId=${encodeURIComponent(classId)}&seq=${seq}`,
    headers: {
      "Content-Type": "application/octet-stream",
      "x-seq": String(seq),
      Authorization: `Bearer ${streamKey}`,
    },
  };
}

/**
 * "sent": the encoder has the piece. "no-stream": the server has no stream for this key (it ended or
 * the server restarted) - start it again. "failed": anything else - try again, then give up.
 */
export type ChunkOutcome = "sent" | "no-stream" | "failed";

/** Posts one recorded piece. Never throws: a network error (or an upload cut off by `signal`) is a "failed" with status 0. */
export async function postLiveChunk(
  serverUrl: string,
  classId: string,
  seq: number,
  streamKey: string,
  body: BodyInit,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<{ outcome: ChunkOutcome; status: number }> {
  if (!streamKey) return { outcome: "failed", status: 0 };
  const { url, headers } = liveChunkRequest(serverUrl, classId, seq, streamKey);
  try {
    const res = await fetchFn(url, { method: "POST", headers, body, credentials: "omit", signal });
    if (res.ok) return { outcome: "sent", status: res.status };
    return { outcome: res.status === 409 ? "no-stream" : "failed", status: res.status };
  } catch {
    return { outcome: "failed", status: 0 };
  }
}

/**
 * An upload that takes longer than this is cut off and tried again. The media server ends a running
 * stream that got no piece for 15 s, so a hanging upload has to be given up early enough for the next
 * try to arrive inside that time.
 */
export const LIVE_UPLOAD_TIMEOUT_MS = 5000;
/** The pause before a piece is tried again. */
export const LIVE_UPLOAD_RETRY_DELAY_MS = 500;
/**
 * How long "the relay has no stream for this key" waits before it is reported. The server's own
 * "ended" comes over the class connection and can arrive a moment after the relay's answer; when it
 * does, the stream was ended on purpose and must not be started again.
 */
export const LIVE_NO_STREAM_GRACE_MS = 1500;

/** Where one stream's pieces go, and the key the relay wants with them. */
export interface LiveStreamTarget {
  serverUrl: string;
  classId: string;
  key: string;
}

export interface ChunkSenderOptions {
  /** Sends one piece (see postLiveChunk). `signal` cuts the upload off. */
  post: (stream: LiveStreamTarget, seq: number, body: Uint8Array, signal: AbortSignal) => Promise<{ outcome: ChunkOutcome; status: number }>;
  /**
   * The relay has no stream for this key, and the stream was not ended (or started again) in the
   * moment after: it has to be started again. Called once per stream at most.
   */
  onNoStream: () => void;
  /** A piece could not be delivered after all tries: the stream cannot go on. Called once per stream. */
  onGiveUp: () => void;
  /** A try failed (for the log). */
  onFailedTry?: (attempt: number, tries: number, status: number) => void;
  tries?: number;
  retryDelayMs?: number;
  /** An upload that takes longer than this is cut off and counts as failed. */
  attemptTimeoutMs?: number;
  noStreamGraceMs?: number;
}

/**
 * Sends a stream's recorded pieces to the relay: one at a time and in order, each tried up to three
 * times.
 *
 * Every piece belongs to the stream it was recorded for. When that stream ends, or is started again
 * with a new key, its pieces are finished with: the one on its way is not tried again, the waiting
 * ones are dropped, and whatever becomes of them is nobody's failure. (The queue used to read the
 * key at the moment of sending, and kept trying after the stream had ended: ending a stream could
 * report a "transmission error", restart the stream that was being ended, or send an old piece into
 * the next stream.)
 */
export function createChunkSender(options: ChunkSenderOptions) {
  const tries = options.tries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? LIVE_UPLOAD_RETRY_DELAY_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? LIVE_UPLOAD_TIMEOUT_MS;
  const noStreamGraceMs = options.noStreamGraceMs ?? LIVE_NO_STREAM_GRACE_MS;

  let stream: LiveStreamTarget | null = null;
  let generation = 0; // goes up whenever the pieces so far are finished with
  let queue: { seq: number; body: Uint8Array; generation: number }[] = [];
  let sending = false;
  let inFlight: AbortController | null = null;
  let whenIdle: Array<() => void> = [];

  const finishWithPieces = () => {
    generation++;
    queue = [];
    stream = null;
  };

  async function run(): Promise<void> {
    if (sending) return;
    sending = true;
    let report: "no-stream" | "give-up" | null = null;
    try {
      while (queue.length > 0 && !report) {
        const item = queue[0];
        const target = stream;
        if (!target || item.generation !== generation) {
          queue.shift();
          continue;
        }
        let outcome: ChunkOutcome = "failed";
        for (let attempt = 1; attempt <= tries; attempt++) {
          const controller = new AbortController();
          inFlight = controller;
          const timeout = setTimeout(() => controller.abort(), attemptTimeoutMs);
          let result: { outcome: ChunkOutcome; status: number };
          try {
            result = await options.post(target, item.seq, item.body, controller.signal);
          } catch {
            result = { outcome: "failed", status: 0 };
          }
          clearTimeout(timeout);
          if (inFlight === controller) inFlight = null;
          if (item.generation !== generation) break;
          outcome = result.outcome;
          if (outcome !== "failed") break;
          options.onFailedTry?.(attempt, tries, result.status);
          if (attempt < tries) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            if (item.generation !== generation) break;
          }
        }
        if (item.generation !== generation) continue; // its stream ended or was replaced meanwhile
        if (outcome === "sent") {
          if (queue[0] === item) queue.shift();
          continue;
        }
        // This stream cannot go on as it is: nothing more is sent for it.
        finishWithPieces();
        report = outcome === "no-stream" ? "no-stream" : "give-up";
      }
    } finally {
      sending = false;
      const waiting = whenIdle;
      whenIdle = [];
      for (const resolve of waiting) resolve();
    }
    if (report === "give-up") {
      options.onGiveUp();
    } else if (report === "no-stream") {
      // Reported only if nothing ends this stream, or starts it again, in the moment after.
      const then = generation;
      setTimeout(() => {
        if (generation === then) options.onNoStream();
      }, noStreamGraceMs);
    } else if (queue.length > 0) {
      void run(); // pieces that came in while this run was finishing
    }
  }

  return {
    /** A stream starts (or starts again): from now on pieces go to it. Nothing of a stream before is sent under it. */
    begin(next: LiveStreamTarget): void {
      finishWithPieces();
      stream = next;
    },
    /** A recorded piece of the running stream. Ignored when no stream is running. */
    push(seq: number, body: Uint8Array): void {
      if (!stream) return;
      queue.push({ seq, body, generation });
      void run();
    },
    /**
     * The stream is over. The piece on its way gets `graceMs` to arrive and is then cut off; the
     * waiting ones are dropped. Resolves when nothing is on its way any more.
     */
    async end(graceMs = 3000): Promise<void> {
      finishWithPieces();
      if (!sending) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<void>((resolve) => whenIdle.push(resolve));
      await Promise.race([idle, new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); })]);
      clearTimeout(timer);
      inFlight?.abort();
      await idle;
    },
    get busy(): boolean {
      return sending;
    },
  };
}

/**
 * Tells which of the server's "rtmpStatus" messages are about the stream this browser asked for.
 *
 * The messages go to everybody in the class and do not say which stream they mean. When a stream is
 * asked for while the server still has the class's previous one (the page was reloaded while live,
 * or the host is live on another device), the server ends the old one first: its "ended" arrives,
 * then "ready" for the new one. So after asking, everything before "ready" belongs to the stream
 * before and is not for us.
 */
export function createStatusGate() {
  let waitingForReady = false;
  return {
    /** A stream was just asked for ("startRtmpStream" sent). */
    asked(): void {
      waitingForReady = true;
    },
    /** Whether this message is about our stream. */
    admit(status: unknown): boolean {
      if (status === "ready" || status === "active") {
        waitingForReady = false;
        return true;
      }
      return !waitingForReady;
    },
  };
}

const positive = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** "1432.5kbits/s", "1500k" or "2.5M" as whole kbit/s; 0 when it is not a bitrate. */
function kbps(value: unknown): number {
  if (typeof value === "number") return Math.round(positive(value));
  if (typeof value !== "string") return 0;
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(k|m)?/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  return Math.round(positive(m[2] && m[2].toLowerCase() === "m" ? n * 1000 : n));
}

/** The numbers of a "stats" message from the media server: { stats: { fps, speed: "1.0x", bitrate: "1432.5kbits/s" } }. */
export function readStreamStats(payload: unknown): { fps: number; speed: number; bitrateKbps: number } {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const s = (p.stats && typeof p.stats === "object" ? p.stats : {}) as Record<string, unknown>;
  const speed = typeof s.speed === "number" ? s.speed : typeof s.speed === "string" ? parseFloat(s.speed) : NaN;
  return {
    fps: typeof s.fps === "number" ? positive(s.fps) : 0,
    speed: positive(speed),
    bitrateKbps: kbps(s.bitrate),
  };
}

/** The few parts of an AudioContext that feedSilence uses (so a test can stand in for the browser's). */
export interface SilenceContext {
  createConstantSource(): { connect(to: unknown): unknown; disconnect(): void; start(): void; stop(): void };
  createGain(): { gain: { value: number }; connect(to: unknown): unknown; disconnect(): void };
}

/**
 * Keeps the stream's sound track alive when nobody's microphone is on.
 *
 * The recording mixes the tutor's microphone and the students' sound into one track. With nothing
 * connected to it - the tutor is muted and nobody else is speaking - that track delivers no audio at
 * all, not even silence, and the browser's recorder waits for sound before it produces anything: the
 * stream sat on "Connecting to YouTube..." for as long as the tutor stayed muted. A source of silence
 * keeps the track delivering, so the picture goes out and sound joins in when somebody unmutes.
 *
 * Returns a function that removes the source again.
 */
export function feedSilence(ctx: SilenceContext, destination: unknown): () => void {
  try {
    const source = ctx.createConstantSource();
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(mute);
    mute.connect(destination);
    source.start();
    return () => {
      try { source.stop(); } catch {}
      try { source.disconnect(); } catch {}
      try { mute.disconnect(); } catch {}
    };
  } catch {
    // A browser without this kind of source: the stream then needs a microphone to be on, as before.
    return () => {};
  }
}
