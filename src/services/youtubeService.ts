import {
  normalizeYouTubeChannelLiveUrl,
  getConnectedYouTubeChannel,
  ConnectedChannelInfo,
} from "../utils/youtubeUtils";
import { toast } from "sonner";
import { createChunkSender, createStatusGate, feedSilence, postLiveChunk, readStartAnswer, readStreamStats } from "./liveChunkRelay";

export interface LiveStreamSession {
  broadcastId: string;
  youtubeUrl: string;
  liveStudioUrl: string;
  startTime: number;
}

export interface StreamStats {
  fps: number;
  speed: number;
  bitrateKbps: number;
}

// ── B6. Dynamic Audio Mixer that survives track muting and dynamic changes ──
export class LiveAudioMixer {
  private ctx: AudioContext | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private sources: Map<MediaStreamTrack, { source: MediaStreamAudioSourceNode; gain: GainNode }> = new Map();
  private stopSilence: () => void = () => {};

  constructor() {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (AudioCtx) {
      try {
        this.ctx = new AudioCtx();
        this.dest = this.ctx.createMediaStreamDestination();
        // Without this a muted tutor's stream never starts (see feedSilence).
        this.stopSilence = feedSilence(this.ctx as AudioContext, this.dest);
      } catch (e) {
        console.warn("[LiveAudioMixer] Failed to initialize AudioContext:", e);
      }
    }
  }

  async resume(): Promise<void> {
    if (this.ctx && this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {}
    }
  }

  updateSources(localTrack: MediaStreamTrack | null, remoteTracks: MediaStreamTrack[] = []): MediaStreamTrack | null {
    if (!this.ctx || !this.dest) return localTrack;

    const currentTracks = new Set<MediaStreamTrack>();
    if (localTrack && localTrack.readyState === "live") currentTracks.add(localTrack);
    for (const t of remoteTracks) {
      if (t && t.readyState === "live") currentTracks.add(t);
    }

    // Disconnect stale or ended tracks
    for (const [track, node] of this.sources.entries()) {
      if (!currentTracks.has(track) || track.readyState !== "live") {
        try {
          node.gain.disconnect();
          node.source.disconnect();
        } catch {}
        this.sources.delete(track);
      }
    }

    // Connect new tracks
    for (const track of currentTracks) {
      if (!this.sources.has(track)) {
        try {
          const stream = new MediaStream([track]);
          const source = this.ctx.createMediaStreamSource(stream);
          const gain = this.ctx.createGain();
          gain.gain.value = 1.0;
          source.connect(gain);
          gain.connect(this.dest);
          this.sources.set(track, { source, gain });
        } catch (err) {
          console.warn("[LiveAudioMixer] Failed to connect track to mixer:", err);
        }
      }
    }

    const mixed = this.dest.stream.getAudioTracks();
    return mixed[0] || localTrack;
  }

  getTrack(): MediaStreamTrack | null {
    return this.dest ? this.dest.stream.getAudioTracks()[0] || null : null;
  }

  close(): void {
    for (const [, node] of this.sources.entries()) {
      try {
        node.gain.disconnect();
        node.source.disconnect();
      } catch {}
    }
    this.sources.clear();
    this.stopSilence();
    this.stopSilence = () => {};
    if (this.ctx) {
      try {
        this.ctx.close();
      } catch {}
      this.ctx = null;
      this.dest = null;
    }
  }
}

// ── Active Singleton Session State ──
let activeRecorder: MediaRecorder | null = null;
let activeDisplayStream: MediaStream | null = null;
let activeMixer: LiveAudioMixer | null = null;
let activeSession: LiveStreamSession | null = null;
let activeMeetingCode = "";
let activeEmitSignal: ((event: string, payload: any, ack?: (res: any) => void) => void) | null = null;
let unsubscribeStatusSignal: (() => void) | null = null;
let hasReachedActiveState = false;
let isStopping = false;

// Auto-recovery attempt tracking (B5: max 3 attempts within 2 minutes)
const recoveryAttempts: number[] = [];

// Sequence numbers of the recorded pieces (B2)
let currentSeq = 0;
// Goes up when a stream is started and when it is stopped, so that work begun for an earlier stream (a
// reconnect, a start that is still waiting for the server) can tell that it is no longer wanted.
let streamEpoch = 0;
// Which of the server's status messages are about the stream this browser asked for.
const statusGate = createStatusGate();

function getHttpServerUrl(wsUrl?: string): string {
  const url = wsUrl || (import.meta as any).env?.VITE_MEDIASOUP_SERVER_URL || "";
  if (!url) {
    throw new Error("Server not configured: VITE_MEDIASOUP_SERVER_URL is missing.");
  }
  return url.replace(/^ws(s)?:\/\//i, "http$1://");
}

export interface StartYouTubeLiveOptions {
  meetingCode: string;
  title: string;
  localAudioTrack: MediaStreamTrack | null;
  remoteAudioTracks?: MediaStreamTrack[];
  emitSignal?: (event: string, payload: any, ack?: (res: any) => void) => void;
  onSignal?: (event: string, callback: (payload: any) => void) => () => void;
  onStatusChange?: (status: "idle" | "connecting" | "live" | "ended" | "error") => void;
  onStatsUpdate?: (stats: StreamStats) => void;
  onError?: (message: string) => void;
}

// Active options reference for auto-recovery
let currentOptions: StartYouTubeLiveOptions | null = null;

/**
 * Sends the recorded pieces to the relay, in order, with the key of the stream they were recorded for
 * (B2). The key comes from the media server's answer to "start the stream"; it is not a login token
 * and is worth nothing once the stream has ended.
 */
const sender = createChunkSender({
  post: (stream, seq, body, signal) =>
    postLiveChunk(stream.serverUrl, stream.classId, seq, stream.key, body as BodyInit, fetch, signal),
  onNoStream: () => {
    // A4/B5: NO_SESSION 409 response
    console.warn("[YouTubeService] Received 409 NO_SESSION from server. Triggering auto-recovery (B5)...");
    void triggerAutoRecovery();
  },
  onGiveUp: () => {
    console.error("[YouTubeService] Failed to send chunk after 3 attempts. Stopping stream to prevent corruption.");
    handleFatalError("Network transmission error: Failed to send media chunk to server after 3 attempts.");
  },
  onFailedTry: (attempt, tries, status) => {
    console.warn(`[YouTubeService] Chunk send failed (${status ? `HTTP ${status}` : "network error"}). Attempt ${attempt}/${tries}`);
  },
});

/** Points the sender at the stream that was just started (or started again). */
function beginSending(streamKey: string): void {
  sender.begin({ serverUrl: getHttpServerUrl(), classId: activeMeetingCode, key: streamKey });
}

/**
 * Asks the media server to start (or start again) the encoder for this class. Resolves with the key of
 * the new stream, which the relay wants with every recorded piece.
 */
function requestLiveStream(
  emit: ((event: string, payload: any, ack?: (res: any) => void) => void) | null | undefined,
  classId: string,
  rtmpUrl: string
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (!emit) {
      reject(new Error("Failed to connect encoder: not connected to the class"));
      return;
    }
    const timeout = setTimeout(() => {
      reject(new Error("Failed to connect encoder: no answer from the server after 15s"));
    }, 15000);
    // From here until this stream's "ready", the server's status messages are about the stream before.
    statusGate.asked();
    emit("startRtmpStream", { classId, rtmpUrl }, (ack?: any) => {
      clearTimeout(timeout);
      const answer = readStartAnswer(ack);
      if ("key" in answer) resolve(answer.key);
      else reject(new Error(answer.error));
    });
  });
}

/**
 * Triggers stream auto-recovery (B5).
 */
async function triggerAutoRecovery(): Promise<void> {
  // The relay's "no stream" can arrive while the stream is being stopped, or after: nothing to start again.
  if (isStopping || !activeSession) return;
  const epoch = streamEpoch;
  const now = Date.now();
  // Filter attempts in last 2 minutes
  while (recoveryAttempts.length > 0 && now - recoveryAttempts[0] > 120_000) {
    recoveryAttempts.shift();
  }

  if (recoveryAttempts.length >= 3) {
    console.error("[YouTubeService] Exceeded 3 recovery attempts within 2 minutes. Aborting.");
    handleFatalError("Live stream connection lost. Auto-recovery failed after 3 attempts.");
    return;
  }

  recoveryAttempts.push(now);
  toast.loading("Reconnecting live stream to YouTube…", { id: "yt-stream-reconnect" });

  try {
    // 1. Stop current MediaRecorder
    if (activeRecorder && activeRecorder.state !== "inactive") {
      try { activeRecorder.stop(); } catch {}
      activeRecorder = null;
    }

    // 2. (The pieces of the stream that is gone were dropped by the sender.)

    // 3. Re-emit startRtmpStream
    const connected = getConnectedYouTubeChannel();
    if (!connected?.streamKey || !activeEmitSignal) {
      toast.dismiss("yt-stream-reconnect");
      handleFatalError("Channel credentials unavailable during stream recovery.");
      return;
    }

    let key = connected.streamKey.trim();
    if (key.startsWith("rtmp://a.rtmp.youtube.com/live2/")) key = key.replace("rtmp://a.rtmp.youtube.com/live2/", "");
    if (key.startsWith("rtmps://a.rtmp.youtube.com:443/live2/")) key = key.replace("rtmps://a.rtmp.youtube.com:443/live2/", "");
    const rtmpUrl = key.startsWith("rtmp://") || key.startsWith("rtmps://") ? key : `rtmps://a.rtmp.youtube.com:443/live2/${key}`;

    // The stream that is started again has a new key; the old one is worth nothing now.
    const keyPromise = requestLiveStream(activeEmitSignal, activeMeetingCode, rtmpUrl);

    // 4. Wait for "ready" signal (up to 15s)
    let readyReceived = false;
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timeout waiting for server encoder ready")), 15000);
      const unsub = currentOptions?.onSignal?.("rtmpStatus", (p: any) => {
        if (p?.status === "ready" || p?.status === "active") {
          readyReceived = true;
          clearTimeout(timeout);
          unsub?.();
          resolve();
        }
      });
    });

    const [, newStreamKey] = await Promise.all([readyPromise, keyPromise]);

    // The stream was stopped (or a new one started) while the server was being asked: this
    // reconnect is not wanted any more. The stop has told the server already.
    if (epoch !== streamEpoch || isStopping) {
      toast.dismiss("yt-stream-reconnect");
      return;
    }

    // 5. Start a NEW MediaRecorder with fresh WebM header
    if (!activeDisplayStream) {
      toast.dismiss("yt-stream-reconnect");
      handleFatalError("Screen capture track lost during reconnection.");
      return;
    }

    const videoTrack = activeDisplayStream.getVideoTracks()[0];
    const audioTrack = activeMixer?.getTrack() || null;
    const tracks: MediaStreamTrack[] = [videoTrack];
    if (audioTrack) tracks.push(audioTrack);
    const stream = new MediaStream(tracks);

    const chosenMime = MediaRecorder.isTypeSupported("video/webm;codecs=h264,opus")
      ? "video/webm;codecs=h264,opus"
      : MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus")
      ? "video/webm;codecs=vp8,opus"
      : "video/webm";

    const recorder = new MediaRecorder(stream, {
      mimeType: chosenMime,
      videoBitsPerSecond: 1_000_000,
      audioBitsPerSecond: 96_000,
    });

    recorder.ondataavailable = async (e: BlobEvent) => {
      // A recorder hands over its last piece after it was stopped: that piece belongs to no stream.
      if (activeRecorder !== recorder) return;
      if (e.data && e.data.size > 0 && !isStopping) {
        try {
          const buf = await e.data.arrayBuffer();
          if (activeRecorder !== recorder || isStopping) return;
          sender.push(++currentSeq, new Uint8Array(buf));
        } catch (err) {
          console.error("[YouTubeService] Recorder chunk error:", err);
        }
      }
    };

    beginSending(newStreamKey);
    activeRecorder = recorder;
    recorder.start(1000);

    toast.dismiss("yt-stream-reconnect");
    toast.success("Stream reconnected successfully! 🔴");
  } catch (err: any) {
    toast.dismiss("yt-stream-reconnect");
    if (epoch !== streamEpoch) return; // stopped meanwhile: not a failure, and not this stream's to stop
    handleFatalError(`Stream reconnection failed: ${err.message}`);
  }
}

/**
 * Handles fatal error and stops stream cleanly (B4).
 */
function handleFatalError(message: string): void {
  toast.error(message);
  currentOptions?.onError?.(message);
  currentOptions?.onStatusChange?.("error");
  stopYouTubeLiveStreaming(false);
}

/**
 * Initiates the live broadcast and starts streaming screen + mixed audio to YouTube RTMP.
 */
export async function startYouTubeLiveStreaming(
  options: StartYouTubeLiveOptions
): Promise<LiveStreamSession | null> {
  currentOptions = options;
  const {
    meetingCode,
    localAudioTrack,
    remoteAudioTracks = [],
    emitSignal,
    onSignal,
    onStatusChange,
    onStatsUpdate,
    onError,
  } = options;

  // Preflight MediaRecorder video/webm support check
  const isWebmSupported =
    MediaRecorder.isTypeSupported("video/webm;codecs=h264,opus") ||
    MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus") ||
    MediaRecorder.isTypeSupported("video/webm");

  if (!isWebmSupported) {
    toast.error("Live streaming needs desktop Chrome or Edge (WebM MediaRecorder support required).");
    onStatusChange?.("idle");
    return null;
  }

  // Clean up any existing stream first
  if (activeSession || activeRecorder || activeDisplayStream) {
    await stopYouTubeLiveStreaming(false);
    await new Promise((r) => setTimeout(r, 400));
  }

  const connectedChannel = getConnectedYouTubeChannel();
  if (!connectedChannel?.streamKey || !connectedChannel.streamKey.trim()) {
    toast.error("Please connect your YouTube channel with your RTMP Stream Key first!");
    onStatusChange?.("idle");
    return null;
  }

  // B3: Constrain getDisplayMedia video capture
  let displayStream: MediaStream;
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 30, max: 30 },
        displaySurface: "browser",
      },
      audio: true,
      preferCurrentTab: true,
      selfBrowserSurface: "include",
    } as any);
    activeDisplayStream = displayStream;
  } catch (err: any) {
    onStatusChange?.("idle");
    toast.info("Screen selection cancelled");
    return null;
  }

  isStopping = false;
  hasReachedActiveState = false;
  activeMeetingCode = meetingCode;
  currentSeq = 0;
  activeEmitSignal = emitSignal || null;
  const epoch = ++streamEpoch;

  // Handle when tutor clicks browser native "Stop sharing" bar (B7)
  const displayVideoTrack = displayStream.getVideoTracks()[0];
  displayVideoTrack.onended = () => {
    toast.info("Screen capture ended. Live stream stopped.");
    stopYouTubeLiveStreaming(true);
  };

  onStatusChange?.("connecting");
  toast.info("Connecting to YouTube…", { id: "yt-stream-init" });

  // Format RTMP URL securely without logging secret key (B1)
  let key = connectedChannel.streamKey.trim();
  if (key.startsWith("rtmp://a.rtmp.youtube.com/live2/")) key = key.replace("rtmp://a.rtmp.youtube.com/live2/", "");
  if (key.startsWith("rtmps://a.rtmp.youtube.com:443/live2/")) key = key.replace("rtmps://a.rtmp.youtube.com:443/live2/", "");
  const rtmpUrl = key.startsWith("rtmp://") || key.startsWith("rtmps://")
    ? key
    : `rtmps://a.rtmp.youtube.com:443/live2/${key}`;

  const cleanHandle = connectedChannel.channelHandle || "@MyChannel";
  const youtubeUrl = normalizeYouTubeChannelLiveUrl(cleanHandle);
  const liveStudioUrl = "https://studio.youtube.com/channel/live";
  const broadcastId = `user_${Date.now()}`;

  // B6: Initialize dynamic audio mixer
  const mixer = new LiveAudioMixer();
  await mixer.resume();
  // "Stop sharing" was pressed meanwhile: the stop has released the capture; the mixer is ours to close.
  if (epoch !== streamEpoch) {
    mixer.close();
    toast.dismiss("yt-stream-init");
    return null;
  }
  activeMixer = mixer;
  const mixedAudioTrack = mixer.updateSources(localAudioTrack, remoteAudioTracks);

  // Combine display video with mixed audio track
  const combinedTracks: MediaStreamTrack[] = [displayVideoTrack];
  if (mixedAudioTrack) combinedTracks.push(mixedAudioTrack);
  const compositeStream = new MediaStream(combinedTracks);

  // Initialize MediaRecorder with optimized bitrate and H.264/VP8 detection
  const chosenMime = MediaRecorder.isTypeSupported("video/webm;codecs=h264,opus")
    ? "video/webm;codecs=h264,opus"
    : MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus")
    ? "video/webm;codecs=vp8,opus"
    : "video/webm";

  const recorder = new MediaRecorder(compositeStream, {
    mimeType: chosenMime,
    videoBitsPerSecond: 1_000_000,
    audioBitsPerSecond: 96_000,
  });
  activeRecorder = recorder;

  recorder.ondataavailable = async (e: BlobEvent) => {
    // A recorder hands over its last piece after it was stopped (stream ended, or replaced while
    // reconnecting). Queued, it could not be sent and the ended stream was reported as failed.
    if (activeRecorder !== recorder) return;
    if (e.data && e.data.size > 0 && !isStopping) {
      try {
        const buf = await e.data.arrayBuffer();
        if (activeRecorder !== recorder || isStopping) return;
        sender.push(++currentSeq, new Uint8Array(buf));
      } catch (err) {
        console.error("[YouTubeService] Error processing recorded slice:", err);
      }
    }
  };

  // Promise waiting for server "ready" signal before starting recorder (B3)
  const readyPromise = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Server encoder timed out after 15s waiting for ready state"));
    }, 15000);

    if (onSignal) {
      unsubscribeStatusSignal = onSignal("rtmpStatus", (payload: any) => {
        // The messages go to the whole class and name no stream: the ones that come before this
        // stream's "ready" are about the class's previous stream (see createStatusGate).
        if (!statusGate.admit(payload?.status)) return;
        // Honest status handling (B4)
        if (payload?.status === "ready") {
          clearTimeout(timeout);
          resolve();
        } else if (payload?.status === "active") {
          clearTimeout(timeout);
          resolve();
          if (!hasReachedActiveState) {
            hasReachedActiveState = true;
            onStatusChange?.("live");
            toast.dismiss("yt-stream-init");
            toast.success("🔴 You are LIVE on YouTube!", {
              description: "Streaming high-definition video to your YouTube channel.",
              action: {
                label: "Watch Live",
                onClick: () => window.open(youtubeUrl, "_blank"),
              },
              duration: 10000,
            });
          }
        } else if (payload?.status === "stats") {
          onStatsUpdate?.(readStreamStats(payload));
        } else if (payload?.status === "error") {
          if (payload?.code === "NO_SESSION") {
            triggerAutoRecovery();
          } else {
            clearTimeout(timeout);
            handleFatalError(payload.message || `YouTube Stream Error: ${payload.code || "unknown"}`);
          }
        } else if (payload?.status === "ended") {
          stopYouTubeLiveStreaming(hasReachedActiveState, true);
        }
      });
    } else {
      clearTimeout(timeout);
      resolve();
    }
  });

  // Ask the server to start the encoder. Its answer carries the key of this one stream.
  const keyPromise = requestLiveStream(emitSignal, meetingCode, rtmpUrl);

  try {
    // Wait for server ready handshake and for the stream's key
    const [, streamKey] = await Promise.all([readyPromise, keyPromise]);
    // Stopped while connecting ("Stop sharing", or the dialog's button): the stop has done the rest.
    if (epoch !== streamEpoch) return null;
    beginSending(streamKey);
    // Start recorder producing 1-second timeslices
    recorder.start(1000);
  } catch (err: any) {
    toast.dismiss("yt-stream-init");
    const reason = String(err?.message || err);
    if (epoch !== streamEpoch) return null; // stopped while connecting: not a failure to report
    handleFatalError(/^(Server rejected live stream|Failed to connect encoder|The live streaming server|Server not configured)/.test(reason) ? reason : `Failed to connect encoder: ${reason}`);
    return null;
  }

  const sessionObj: LiveStreamSession = {
    broadcastId,
    youtubeUrl,
    liveStudioUrl,
    startTime: Date.now(),
  };

  activeSession = sessionObj;
  return sessionObj;
}

/**
 * Updates dynamic audio sources while live without restarting recorder (B6).
 */
export function updateYouTubeLiveAudioSources(
  localAudioTrack: MediaStreamTrack | null,
  remoteAudioTracks: MediaStreamTrack[] = []
): void {
  if (activeMixer) {
    activeMixer.updateSources(localAudioTrack, remoteAudioTracks);
  }
}

/**
 * Stops ongoing live stream following strict sequence (B7).
 */
export async function stopYouTubeLiveStreaming(showEndedToast: boolean = true, endedByServer: boolean = false): Promise<void> {
  if (isStopping) return;
  isStopping = true;
  streamEpoch++;
  toast.dismiss("yt-stream-reconnect"); // a reconnect that was under way is over, too

  const reachedActive = hasReachedActiveState;
  hasReachedActiveState = false;

  // 1. Stop MediaRecorder
  if (activeRecorder && activeRecorder.state !== "inactive") {
    try {
      activeRecorder.stop();
    } catch {}
    activeRecorder = null;
  }

  // 2. The piece that is on its way gets up to 3s to arrive; what is waiting is dropped
  await sender.end(3000);

  // 3. Emit stopRtmpStream signal to server - unless the server is the one that ended the stream.
  // Its "ended" can be about a stream that another device of the host has replaced already, and
  // "stop" names no stream: it would end the new one.
  if (!endedByServer && activeEmitSignal && activeMeetingCode) {
    try {
      activeEmitSignal("stopRtmpStream", { classId: activeMeetingCode });
    } catch {}
  }
  activeEmitSignal = null;

  // 4. Release display tracks, close audio mixer, clear listeners (B7)
  if (activeDisplayStream) {
    activeDisplayStream.getTracks().forEach((t) => t.stop());
    activeDisplayStream = null;
  }

  if (activeMixer) {
    activeMixer.close();
    activeMixer = null;
  }

  if (unsubscribeStatusSignal) {
    unsubscribeStatusSignal();
    unsubscribeStatusSignal = null;
  }

  activeSession = null;
  activeMeetingCode = "";
  isStopping = false;

  currentOptions?.onStatusChange?.("ended");

  // B4: Show "Live stream ended" only if the stream had reached active
  if (showEndedToast && reachedActive) {
    toast.info("Live stream ended");
  }
}

/**
 * Returns current live stream session if active.
 */
export function getActiveYouTubeLiveSession(): LiveStreamSession | null {
  return activeSession;
}
