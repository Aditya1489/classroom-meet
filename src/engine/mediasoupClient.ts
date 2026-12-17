import { Device } from "mediasoup-client";
import { io, Socket } from "socket.io-client";
import { needsGuestToken, pickHandshakeToken } from "./demoAccess";
import {
  stripPeerSuffix,
  isSamePerson,
  trackSlotFor,
  diffRoster,
  controlDedupeKey,
  tokenExpiresWithin,
  isAuthRejection,
  type RoomStateSnapshot,
} from "./roomSync";

export interface RemoteParticipant {
  id: string;
  userId?: string;
  name: string;
  role: string;
  isAudioMuted?: boolean;
  isVideoMuted?: boolean;
  audioTrack?: MediaStreamTrack;
  videoTrack?: MediaStreamTrack;
  screenTrack?: MediaStreamTrack;
  screenAudioTrack?: MediaStreamTrack;
  isSpeaking?: boolean;
  isHandRaised?: boolean;
  /** This person's own internet quality, as they report it in their heartbeat. */
  netQuality?: NetQuality;
}

/** Connection quality from round-trip time and packet loss; "offline" while the server connection is down. */
export type NetQuality = "good" | "fair" | "poor" | "offline";

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: string;
  isHost?: boolean;
  clientMessageId?: string;
  senderRole?: string;
}

export interface PollOption {
  id: string;
  text: string;
  votes: number;
}

export interface Poll {
  id: string;
  question: string;
  options: PollOption[];
  creatorName: string;
  isActive: boolean;
  totalVotes: number;
  userVotedId?: string;
}

export interface ReactionEvent {
  id: string;
  senderName: string;
  emoji: string;
}

export interface MicRequestEvent {
  userId: string;
  name: string;
  timestamp?: number;
  correlationId?: string;
  roomCode?: string;
}

export interface ControlMessageEvent {
  isControl: boolean;
  controlAction: "REQUEST_MIC" | "CANCEL_REQUEST" | "MIC_RESPONSE" | "FORCE_MUTE" | "WHITEBOARD_STATE" | "PEER_MUTE_STATE" | "CLASS_ENDED" | "SCREENSHARE_STATE" | "HAND_RAISE" | "HAND_LOWER" | "PEER_LEFT" | "PEER_HEARTBEAT";
  userId?: string;
  targetUserId?: string;
  peerId?: string;
  studentId?: string;
  isHandRaised?: boolean;
  raised?: boolean;
  name?: string;
  approved?: boolean;
  tutorName?: string;
  all?: boolean;
  roomCode?: string;
  isOpen?: boolean;
  layoutMode?: string;
  isHost?: boolean;
  senderId?: string;
  senderRole?: string;
  correlationId?: string;
  timestamp?: number;
}

function generateClientJwt(userId: string, role: string, name: string): string {
  try {
    const b64Url = (obj: any) =>
      btoa(unescape(encodeURIComponent(JSON.stringify(obj))))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");

    const header = b64Url({ alg: "HS256", typ: "JWT" });
    const payload = b64Url({
      sub: userId,
      id: userId,
      role: role === "host" ? "tutor" : role,
      name: name,
      exp: Math.floor(Date.now() / 1000) + 86400 * 7,
      permissions: {
        canPublishAudio: role === "host" || role === "tutor",
        canPublishVideo: true,
        canPublishScreen: role === "host" || role === "tutor",
        isHost: role === "host" || role === "tutor",
      },
    });
    return `${header}.${payload}.mathsySig`;
  } catch {
    return "";
  }
}

function isSupabaseES256Token(token: string | undefined): boolean {
  if (!token || typeof token !== "string" || !token.trim()) return false;
  try {
    const parts = token.trim().split(".");
    if (parts.length !== 3) return false;
    let b64 = parts[0].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const headerStr = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("utf8");
    const header = JSON.parse(headerStr);
    return header.alg === "ES256";
  } catch {
    return false;
  }
}

/** Tokens the media server verifies as a real account (Supabase) or a class pass issued by the backend. */
function isTrustedClassToken(token: string | undefined): boolean {
  return isSupabaseES256Token(token) || isParticipantToken(token);
}

// Server-issued SaaS participant token (HS256, iss "mathsy-meet-saas"), verified by the SFU.
function isParticipantToken(token: string | undefined): boolean {
  if (!token || typeof token !== "string") return false;
  try {
    const parts = token.trim().split(".");
    if (parts.length !== 3) return false;
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const payloadStr = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("utf8");
    const payload = JSON.parse(payloadStr);
    return payload.iss === "mathsy-meet-saas" || payload.aud === "mathsy-meet-sfu" || Boolean(payload.tenant_id);
  } catch {
    return false;
  }
}

function sanitizeTransportData(data: any, signalingUrl: string) {
  if (!data) return data;

  let fallbackHost = "";
  try {
    const envMediasoup = typeof import.meta !== "undefined" ? (import.meta as any).env?.VITE_MEDIASOUP_SERVER_URL : "";
    if (envMediasoup) {
      fallbackHost = new URL(envMediasoup).hostname;
    } else if (signalingUrl) {
      const parsed = new URL(signalingUrl);
      fallbackHost = parsed.hostname;
    }
  } catch {}

  // WebRTC RTCIceCandidateInit strictly requires numeric IPv4/IPv6 addresses, NOT domain names/hostnames.
  let targetIp = fallbackHost;
  const ipMatch = fallbackHost.match(/(\d{1,3})[-.](\d{1,3})[-.](\d{1,3})[-.](\d{1,3})/);
  if (ipMatch) {
    targetIp = `${ipMatch[1]}.${ipMatch[2]}.${ipMatch[3]}.${ipMatch[4]}`;
  } else if (!targetIp || targetIp === "localhost" || targetIp === "127.0.0.1" || targetIp.includes("ngrok") || targetIp.includes("sslip.io")) {
    targetIp = "152.67.5.129";
  }

  if (Array.isArray(data.iceCandidates)) {
    const sanitizedCandidates: any[] = [];
    for (const c of data.iceCandidates) {
      const rawIp = c.ip || c.address || "";
      const isPrivate =
        rawIp.startsWith("10.") ||
        rawIp.startsWith("192.168.") ||
        rawIp === "127.0.0.1" ||
        rawIp === "localhost" ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(rawIp);

      if (isPrivate && targetIp) {
        console.log(`[MathsyMeet Engine] Rewriting private ICE candidate IP: ${rawIp} -> ${targetIp}`);
        sanitizedCandidates.push({
          ...c,
          ip: targetIp,
          address: targetIp,
        });
      } else {
        sanitizedCandidates.push(c);
      }
    }
    data.iceCandidates = sanitizedCandidates;
  }

  return data;
}
export class MathsyMediasoupEngine {
  public socket: Socket | null = null;
  public device: Device | null = null;
  private sendTransport: any = null;
  private recvTransport: any = null;
  
  private producers = new Map<"audio" | "video" | "screen" | "screenAudio", any>();
  private consumers = new Map<string, any>(); // consumerId -> Consumer
  
  public localAudioTrack: MediaStreamTrack | null = null;
  public localVideoTrack: MediaStreamTrack | null = null;
  public localScreenTrack: MediaStreamTrack | null = null;
  public localScreenAudioTrack: MediaStreamTrack | null = null;

  public participants = new Map<string, RemoteParticipant>();
  public chatMessages: ChatMessage[] = [];
  public activePolls: Poll[] = [];
  private currentUserId: string = "";
  public myName: string = "";
  public roomId: string = "";
  public isHostUser: boolean = false;
  public authorizedTutorId: string | null = null;
  private isEnablingAudio: boolean = false;
  private processedControlIds = new Set<string>();
  private peerLastSeen = new Map<string, number>();
  private heartbeatInterval: any = null;
  private livenessWatchdogInterval: any = null;
  private handlePeerLeftFn: ((data: any) => void) | null = null;
  private pendingPeerLeftTimers = new Map<string, any>();

  /** Most recent time this participant was heard from (heartbeat, join, any control message). */
  private getPeerLastSeen(part: { id: string; userId?: string; name?: string }): number {
    let lastSeen = 0;
    for (const k of [part.id, stripPeerSuffix(part.id), part.userId, part.userId ? stripPeerSuffix(part.userId) : undefined]) {
      if (k) lastSeen = Math.max(lastSeen, this.peerLastSeen.get(k) || 0);
    }
    if (part.name) lastSeen = Math.max(lastSeen, this.peerLastSeen.get(part.name.trim().toLowerCase()) || 0);
    return lastSeen;
  }

  public serverRole: "tutor" | "student" = "student";
  public isServerOwner: boolean = false;
  public isDemo: boolean = false;
  public demoRemainingSec: number | null = null;
  private isDemoClass = false;
  public onDemoRoomEnded?: () => void;
  public getAuthToken(): string {
    return this.activeToken;
  }

  // Listeners
  public onRoleAssigned?: (role: "tutor" | "student", isOwner: boolean, roomData?: any) => void;
  public onParticipantsChange?: (participants: RemoteParticipant[]) => void;
  public onPeerLeft?: (peerId: string, userId?: string, name?: string) => void;
  public onChatMessage?: (message: ChatMessage) => void;
  public onPollsChange?: (polls: Poll[]) => void;
  /** The class poll as the server holds it now (started, a vote counted, ended). */
  public onPollUpdate?: (poll: unknown) => void;
  public onReaction?: (reaction: ReactionEvent) => void;
  public onWhiteboardData?: (data: any) => void;
  public onConnectionStateChange?: (state: "connecting" | "connected" | "disconnected" | "failed", errorMessage?: string) => void;
  /** Auto-reconnect: fired on each retry after a drop, and once the class is joined again. */
  public onReconnecting?: (attempt: number) => void;
  public onReconnected?: () => void;
  /** This device's own connection quality (checked every 4s). */
  public netQuality: NetQuality = "good";
  public onNetQualityChange?: (quality: NetQuality) => void;
  private hasConnectedOnce = false;
  private netStatsInterval: any = null;
  private lastInbound = { lost: 0, received: 0 };
  private onBrowserOnline = () => {
    // Back on the network: retry straight away instead of waiting for the next backoff step.
    if (this.replacedByNewerSession) return;
    if (this.socket && !this.socket.connected) this.socket.connect();
  };

  /**
   * True once the media server said it sends the room list itself (roomJoined.features.roster). The
   * client then follows that list ("roomState") instead of guessing who is present from heartbeats.
   */
  public serverRoster = false;
  /**
   * True once the media server said it holds the class poll itself (roomJoined.features.polls). An
   * older server passed on whatever poll any student sent, so its poll messages are not shown.
   */
  public serverPolls = false;
  /** Producers being received right now, so the same stream is never requested twice. */
  private consumingProducers = new Set<string>();
  private finalizePeerLeftFn: ((data: any, opts?: { exact?: boolean }) => void) | null = null;
  private closeConsumerForProducerFn: ((producerId: string, peerId?: string) => void) | null = null;

  /** Gets a new media-server token (classes can outlast the 4-hour token). Set by connect(). */
  private tokenProvider: (() => Promise<string>) | null = null;
  private authRejected = false;
  private authRetryCount = 0;
  private authRetryTimer: any = null;
  /** The server closed this connection because the same identity joined again (e.g. a duplicated tab). */
  private replacedByNewerSession = false;
  public onSessionReplaced?: () => void;

  /** The token to present on this connection attempt; refreshed first if it is expired or was refused. */
  private async freshHandshakeToken(): Promise<string> {
    const stale = this.authRejected || tokenExpiresWithin(this.activeToken, Date.now(), 10 * 60 * 1000);
    if (stale && this.tokenProvider) {
      try {
        const next = pickHandshakeToken({
          isDemo: this.isDemoClass,
          provided: String((await this.tokenProvider()) || ""),
          isTrusted: isTrustedClassToken,
        });
        if (next) {
          if (next !== this.activeToken) console.log("[MathsyMeet Engine] Class token renewed for this connection");
          this.activeToken = next;
          this.authRejected = false;
        }
      } catch (err: any) {
        console.warn("[MathsyMeet Engine] Could not refresh the class token:", err?.message);
      }
    }
    return this.activeToken;
  }

  /** Asks the server for the current room list and applies it. */
  private requestRoomState() {
    const sock = this.socket;
    if (!sock?.connected) return;
    sock.emit("getRoomState", (snapshot: RoomStateSnapshot) => {
      if (this.socket === sock && snapshot) this.applyRoomState(snapshot);
    });
  }

  /** Makes this client's people and streams match the server's room list exactly. */
  private applyRoomState(snapshot: RoomStateSnapshot) {
    const diff = diffRoster({
      myPeerId: this.currentUserId,
      participantIds: Array.from(this.participants.keys()),
      consumedProducerIds: Array.from(this.consumers.values())
        .filter((c: any) => !c.closed)
        .map((c: any) => c.producerId),
      snapshot,
    });
    let changed = false;
    const now = Date.now();
    for (const p of diff.upsertPeers) {
      this.peerLastSeen.set(p.id, now);
      const known = this.participants.get(p.id);
      if (!known) {
        this.participants.set(p.id, {
          id: p.id,
          userId: p.id,
          name: p.name || "Participant",
          role: (p.role as any) || "student",
          isSpeaking: false,
          isHandRaised: false,
          isAudioMuted: true,
          isVideoMuted: true,
        });
        changed = true;
      } else {
        if (p.name && known.name !== p.name) {
          known.name = p.name;
          changed = true;
        }
        if (p.role && (known.role as any) !== p.role && !(known.role === "host" && p.role === "tutor")) {
          known.role = p.role as any;
          changed = true;
        }
      }
    }
    for (const id of diff.removePeerIds) this.finalizePeerLeftFn?.({ id }, { exact: true });
    for (const producerId of diff.closeProducerIds) this.closeConsumerForProducerFn?.(producerId);
    for (const prod of diff.consume) void this.consumeTrack(prod.producerId, prod.peerId, prod.kind, prod.source);
    if (changed) this.notifyParticipants();
  }
  public onUnmuteRequest?: (request: MicRequestEvent) => void;
  public onControlMessage?: (msg: ControlMessageEvent) => void;
  /** The server did not pass one of this person's messages on (code: RATE_LIMITED or MESSAGE_TOO_LARGE). */
  public onRelayRefused?: (code: string) => void;
  public onChatLockChange?: (locked: boolean) => void;
  public onPinnedMessageChange?: (message: { text: string; senderName: string } | null) => void;
  public onClassEnded?: () => void;
  public onScreenShareEnded?: () => void;
  public onCameraPermissionChange?: (allowed: boolean) => void;
  /** Called when the SFU refuses to accept a local track (source: "video" | "audio" | "screen" | ...). */
  public onPublishRejected?: (source: string, reason: string) => void;
  /** Called when the SFU accepted a local track (source: "video" | "audio" | "screen" | ...). */
  public onPublished?: (source: string) => void;
  public onForceCameraOff?: () => void;
  public onPeerVideoPermission?: (peerId: string, allowed: boolean) => void;
  public isAudioOnlyMode: boolean = false;

  public activeToken: string = "";
  public isChatLocked: boolean = false;
  public pinnedMessage: any = null;
  public letStudentsDraw: boolean = false;
  public whiteboardSnapshot: any = null;

  // Section 3 Listeners
  public onForceMute?: (reason: string) => void;
  public onExpelled?: (reason: string) => void;
  public onHandLowered?: (studentId?: string) => void;
  public onHandLowerAll?: () => void;
  public onChatPinChange?: (pinnedMessage: any) => void;
  public onDrawingPermissionChange?: (allowed: boolean) => void;
  /** Per-student drawing: this student's own permission, requests (tutor) and the allowed list (tutor). */
  public canDrawSelf: boolean = false;
  public drawAllowedPeers: { id: string; name: string }[] = [];
  public onMyDrawPermissionChange?: (allowed: boolean) => void;
  public onDrawRequest?: (peerId: string, name: string) => void;
  public onDrawAllowedListChange?: (peers: { id: string; name: string }[]) => void;
  public onCameraOffRequest?: (data: { studentId: string; studentName: string; reason?: string }) => void;
  public onCameraOffResponse?: (data: { studentId: string; approved: boolean; reason?: string }) => void;

  public getCurrentUserId(): string {
    return this.currentUserId;
  }

  public getSocketId(): string | undefined {
    return this.socket?.id;
  }

  public setAuthorizedTutorId(tutorId: string | null) {
    this.authorizedTutorId = tutorId;
  }

  public setIsHostUser(isHost: boolean) {
    this.isHostUser = isHost;
  }

  /** Set by the class page before connecting: true only for a class the lobby confirmed as a running demo. */
  public setDemoClass(isDemo: boolean) {
    this.isDemoClass = isDemo === true;
  }

  public removeParticipant(identifier: string, name?: string) {
    if (this.handlePeerLeftFn) {
      this.handlePeerLeftFn({ id: identifier, userId: identifier, name });
    }
  }

  private signalingUrl: string;
  /**
   * Incremented by every connect() and disconnect(). A connect() that is still awaiting (token fetch)
   * when disconnect() runs sees a different generation and aborts instead of opening a socket. Without
   * this, an unmounted MeetingRoom (React StrictMode double mount, fast navigation) still joined the
   * room in the background, leaving a ghost copy of the user whose camera was shown as a screen share.
   */
  private connectGeneration = 0;

  constructor(customSignalingUrl?: string) {
    const envMediasoupUrl =
      typeof import.meta !== "undefined" ? (import.meta as any).env?.VITE_MEDIASOUP_SERVER_URL : "";
    const envApiBase =
      typeof import.meta !== "undefined" ? (import.meta as any).env?.VITE_API_BASE_URL : "";
    let derivedFromApi = "";
    try {
      if (envApiBase) {
        derivedFromApi = new URL(
          envApiBase,
          typeof window !== "undefined" && window.location ? window.location.origin : "http://localhost:5001"
        ).origin;
      }
    } catch {}

    const isBrowser = typeof window !== "undefined" && Boolean(window.location);
    // Same-origin signaling only works behind the Vite dev proxy (ngrok/tunnels). Static hosts such as
    // Vercel cannot proxy websockets, so production must talk to VITE_MEDIASOUP_SERVER_URL directly.
    const viaOrigin = (import.meta as any).env?.VITE_SIGNALING_VIA_ORIGIN === "true";
    const isTunnel = isBrowser && /ngrok|loca\.lt|trycloudflare/i.test(window.location.hostname);

    const defaultUrl = isBrowser && (viaOrigin || isTunnel)
      ? window.location.origin
      : (envMediasoupUrl || derivedFromApi || (isBrowser ? window.location.origin : ""));

    this.signalingUrl = customSignalingUrl || defaultUrl;
    if (!this.signalingUrl) {
      console.error("[MathsyMeet Engine] Critical: VITE_MEDIASOUP_SERVER_URL is not configured.");
    }
  }

  public setSignalingUrl(url: string) {
    this.signalingUrl = url;
  }


  public async connect({
    roomId,
    userId,
    userName,
    token = "",
    role = "host",
    tokenProvider,
  }: {
    roomId: string;
    userId: string;
    userName: string;
    token?: string;
    role?: "host" | "tutor" | "student" | "guest";
    /** Returns a fresh media-server token; called when the current one is expired or refused on reconnect. */
    tokenProvider?: () => Promise<string>;
  }): Promise<void> {
    if (!this.signalingUrl) {
      const errMsg = "Server not configured: VITE_MEDIASOUP_SERVER_URL is missing.";
      console.error(`[MathsyMeet Engine] ${errMsg}`);
      this.onConnectionStateChange?.("failed", errMsg);
      throw new Error(errMsg);
    }

    const generation = ++this.connectGeneration;
    this.tokenProvider = tokenProvider || null;
    this.authRejected = false;
    this.authRetryCount = 0;
    this.replacedByNewerSession = false;
    this.serverRoster = false;
    this.serverPolls = false;
    this.onConnectionStateChange?.("connecting");
    this.roomId = (roomId || "").toLowerCase().trim();
    this.isHostUser = role === "host" || role === "tutor";

    // Replace underscores with hyphens so extractBaseUserId on server treats each user as unique
    const sanitizedUserId = userId.replace(/_/g, "-");
    this.currentUserId = sanitizedUserId;
    this.myName = userName || "";

    // Demo classes need no sign-in: there, someone without a usable token of their own gets a guest
    // token from the media server. Guest tokens are presented in demo rooms only (see demoAccess.ts),
    // and "demo" is what the class page was told by the lobby, never a guess from the room code.
    const providedToken = token && token.trim().length > 0 ? token.trim() : "";
    let guestToken = "";
    if (needsGuestToken({ isDemo: this.isDemoClass, provided: providedToken, isTrusted: isTrustedClassToken })) {
      try {
        const guestRes = await fetch(`${this.signalingUrl.replace(/\/$/, "")}/api/guest-token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: userName, guestId: sanitizedUserId })
        });
        if (guestRes.ok) {
          const guestData = await guestRes.json();
          guestToken = typeof guestData?.token === "string" ? guestData.token : "";
        } else {
          console.warn("[MathsyMeet Engine] Guest token request refused:", guestRes.status);
        }
      } catch (err: any) {
        console.warn("[MathsyMeet Engine] Guest token request failed:", err.message);
      }
    }

    const effectiveToken = pickHandshakeToken({
      isDemo: this.isDemoClass,
      provided: providedToken,
      guest: guestToken,
      isTrusted: isTrustedClassToken,
    });
    const hasToken = effectiveToken.length > 0;
    this.activeToken = effectiveToken;

    if (generation !== this.connectGeneration) {
      // disconnect() (or a newer connect()) happened while we were fetching a token: don't join.
      throw new Error("Connection cancelled");
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let connectTimer: any = null;

      const finishConnect = () => {
        if (!settled) {
          settled = true;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }

          // Start peer heartbeat broadcast (every 4 seconds)
          if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
          this.heartbeatInterval = setInterval(() => {
            if (this.socket && this.socket.connected) {
              this.socket.emit("chatMessage", {
                isControl: true,
                controlAction: "PEER_HEARTBEAT",
                senderId: this.currentUserId,
                userId: this.currentUserId,
                name: this.myName,
                roomCode: this.roomId,
                netQuality: this.netQuality,
                timestamp: Date.now(),
              });
            }
          }, 4000);

          // Own connection quality, checked every 4 seconds.
          if (this.netStatsInterval) clearInterval(this.netStatsInterval);
          this.netStatsInterval = setInterval(() => void this.measureNetQuality(), 4000);

          // Start peer liveness watchdog (every 4 seconds)
          if (this.livenessWatchdogInterval) clearInterval(this.livenessWatchdogInterval);
          this.livenessWatchdogInterval = setInterval(() => {
            // With a server-sent room list, the server decides who is present. (Heartbeats pause when a
            // phone locks or a tab sleeps, which used to remove people who were still in the class.)
            if (this.serverRoster) return;
            const now = Date.now();
            const TIMEOUT_MS = 14000;
            for (const [, part] of Array.from(this.participants.entries())) {
              // Peer IDs carry a per-connection suffix ("<userId>-ab12c") while heartbeats are sent
              // with the bare userId, so also check the suffix-stripped form of each key.
              const stripSuffix = (v?: string) => (v ? v.replace(/-[a-z0-9]{5}$/i, "") : undefined);
              const keys = [part.id, stripSuffix(part.id), part.userId, stripSuffix(part.userId)];
              let lastSeen = 0;
              for (const k of keys) {
                if (k) lastSeen = Math.max(lastSeen, this.peerLastSeen.get(k) || 0);
              }
              if (part.name) lastSeen = Math.max(lastSeen, this.peerLastSeen.get(part.name.trim().toLowerCase()) || 0);

              if (lastSeen > 0 && (now - lastSeen) > TIMEOUT_MS) {
                console.log(`[MathsyMeet Engine] Liveness watchdog: participant ${part.name} (${part.id}) inactive for ${now - lastSeen}ms. Removing.`);
                handlePeerLeft({ id: part.id, userId: part.userId, name: part.name });
              }
            }
          }, 4000);

          resolve();
        }
      };

      const failConnect = (err: any) => {
        if (!settled) {
          settled = true;
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
          }
          if (this.socket) {
            this.socket.disconnect();
            this.socket.close();
          }
          const errorObj = err instanceof Error ? err : new Error(err?.message || "Failed to connect to SFU");
          this.onConnectionStateChange?.("failed", errorObj.message);
          reject(errorObj);
        }
      };

      // Disconnect any existing socket before opening a new one
      if (this.socket) {
        this.socket.disconnect();
        this.socket.close();
        this.socket = null;
      }

      this.onConnectionStateChange?.("connecting");

      // Timeout after 15 seconds to prevent hung UI
      connectTimer = setTimeout(() => {
        failConnect(new Error("SFU connection timed out after 15000ms"));
      }, 15000);

      const authPayload: any = hasToken ? { token: effectiveToken } : {};
      const queryPayload: any = {
        classId: roomId,
        name: userName,
        role: role === "host" ? "tutor" : "student",
        peerIdentity: sanitizedUserId,
      };
      if (hasToken) {
        queryPayload.token = effectiveToken;
      }

      // Establish WebSocket to Mediasoup signaling server with robust auto-reconnection
      // socket.io asks for the auth data again on every reconnect, so a token that expired during a long
      // class is replaced instead of being refused forever.
      const handshakeAuth = (cb: (data: object) => void) => {
        this.freshHandshakeToken()
          .then((t) => cb(t ? { token: t } : authPayload))
          .catch(() => cb(authPayload));
      };
      this.socket = io(this.signalingUrl, {
        auth: handshakeAuth,
        query: queryPayload,
        transports: ["websocket", "polling"],
        reconnection: true,
        // Keep trying for as long as the class page is open (network drops, phone sleep, switching Wi-Fi/4G).
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      });

      this.socket.on("error", (err: any) => {
        console.error("[MathsyMeet Engine] Server error notification:", err);
        if (err?.code === "ROOM_FULL") {
          failConnect(new Error(err.message || "Room is full (max participants reached)"));
        } else if (err?.code === "SERVER_BUSY") {
          failConnect(new Error(err.message || "Server is currently at maximum capacity. Please try again shortly."));
        } else if (err?.code === "RATE_LIMITED" || err?.code === "MESSAGE_TOO_LARGE") {
          this.onRelayRefused?.(err.code);
        }
      });

      this.socket.on("cameraAllowed", (data: any) => {
        console.log("[MathsyMeet Engine] Camera permission granted by tutor:", data);
        this.onCameraPermissionChange?.(true);
      });

      this.socket.on("forceCameraOff", (data: any) => {
        console.log("[MathsyMeet Engine] Camera turned off by tutor:", data);
        this.disableVideo();
        this.onCameraPermissionChange?.(false);
        this.onForceCameraOff?.();
      });

      this.socket.on("peerVideoPermission", (data: any) => {
        console.log("[MathsyMeet Engine] Peer video permission updated:", data);
        this.onPeerVideoPermission?.(data.peerId, data.allowed);
      });

      this.socket.on("demoRoomEnded", () => {
        console.log("[MathsyMeet Engine] Received demoRoomEnded from server");
        this.onDemoRoomEnded?.();
      });

      this.socket.on("connect", () => {
        console.log("[MathsyMeet Engine] Socket connected to Mediasoup server:", this.signalingUrl);
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.authRetryCount = 0;
        this.authRejected = false;
        this.onConnectionStateChange?.("connected");
        finishConnect();
        if (isReconnect) {
          // The server re-runs the join (roomJoined), which recreates transports and re-publishes camera/mic.
          this.setNetQuality("good");
          this.onReconnected?.();
        }
      });
      this.socket.io.on("reconnect_attempt", (attempt: number) => {
        // Keep the copy of the token sent in the connection address in step with the latest one.
        try {
          const q = this.socket?.io?.opts?.query as any;
          if (q && this.activeToken) q.token = this.activeToken;
        } catch {}
        this.onReconnecting?.(attempt);
      });

      // The same identity joined again elsewhere (e.g. this tab was duplicated): stop, don't fight over it.
      const thisSocket = this.socket;
      thisSocket.on("sessionReplaced", () => {
        if (this.socket !== thisSocket) return; // an old socket of this same engine: nothing to tell the user
        this.replacedByNewerSession = true;
        this.onSessionReplaced?.();
      });

      // The server's own list of people and streams: follow it exactly.
      thisSocket.on("roomState", (snapshot: RoomStateSnapshot) => {
        if (this.socket !== thisSocket) return;
        this.serverRoster = true;
        this.applyRoomState(snapshot);
      });
      if (typeof window !== "undefined") {
        window.removeEventListener("online", this.onBrowserOnline);
        window.addEventListener("online", this.onBrowserOnline);
      }

      this.socket.on("connect_error", (err) => {
        console.error("[MathsyMeet Engine] Socket connection error:", err.message);
        if (/^DEMO_ENDED:/.test(String(err?.message || ""))) {
          // The demo's time is up and the media server lets nobody back in. This is not a token problem,
          // so there is nothing to retry: tell the class page, which closes the class.
          this.onDemoRoomEnded?.();
          failConnect(err);
          return;
        }
        if (settled && isAuthRejection(err?.message)) {
          // Refused because of the token (it expired during the class). socket.io does not retry a
          // refusal by itself, so get a new token and try again a few times.
          this.authRejected = true;
          if (this.authRetryCount < 6 && !this.replacedByNewerSession) {
            const delay = Math.min(30000, 2000 * 2 ** this.authRetryCount++);
            clearTimeout(this.authRetryTimer);
            this.authRetryTimer = setTimeout(() => {
              if (generation === this.connectGeneration && this.socket && !this.socket.connected) this.socket.connect();
            }, delay);
          } else {
            this.onConnectionStateChange?.("failed", "Your session for this class has expired. Please rejoin the class.");
          }
          return;
        }
        failConnect(err);
      });

      this.socket.on("disconnect", (reason) => {
        console.log("[MathsyMeet Engine] Socket disconnected:", reason);
        this.onConnectionStateChange?.("disconnected", reason);
        this.setNetQuality("offline");
        try { this.sendTransport?.close(); } catch {}
        try { this.recvTransport?.close(); } catch {}
        this.sendTransport = null;
        this.recvTransport = null;
        this.consumers.clear();
        this.producers.clear();
        this.consumingProducers.clear();
        // Everything being received just ended with the transport. Clear it so tiles show the avatar
        // rather than a frozen picture; after reconnecting, each stream that still exists is received again.
        let hadMedia = false;
        for (const part of this.participants.values()) {
          if (part.videoTrack || part.audioTrack || part.screenTrack || part.screenAudioTrack) hadMedia = true;
          part.videoTrack = undefined;
          part.audioTrack = undefined;
          part.screenTrack = undefined;
          part.screenAudioTrack = undefined;
          part.isVideoMuted = true;
          part.isAudioMuted = true;
        }
        if (hadMedia) this.notifyParticipants();
      });


      // Handle roomJoined (Server returns routerRtpCapabilities and list of existing peers)
      this.socket.on("roomJoined", async (data: any) => {
        console.log("[MathsyMeet Engine] roomJoined received. Existing peers:", data?.peers?.length || 0);

        if (data?.role) {
          this.serverRole = data.role === "tutor" ? "tutor" : "student";
          this.isServerOwner = Boolean(data.isOwner);
          this.isDemo = Boolean(data.isDemo);
          this.demoRemainingSec = typeof data.remainingSec === "number" ? data.remainingSec : null;
          if (data.whiteboardSnapshot) this.whiteboardSnapshot = data.whiteboardSnapshot;
          if (typeof data.letStudentsDraw === "boolean") this.letStudentsDraw = data.letStudentsDraw;
          this.canDrawSelf = Boolean(data.canDrawSelf);
          if (Array.isArray(data.drawAllowedPeers)) this.drawAllowedPeers = data.drawAllowedPeers;
          if (data.pinnedMessage) this.pinnedMessage = data.pinnedMessage;
          if (typeof data.isChatLocked === "boolean") this.isChatLocked = data.isChatLocked;
          console.log(`[MathsyMeet Engine] Server confirmed role: ${this.serverRole}, isOwner: ${this.isServerOwner}, isDemo: ${this.isDemo}`);
          this.onRoleAssigned?.(this.serverRole, this.isServerOwner, data);
        }
        this.serverRoster = Boolean(data?.features?.roster);
        this.serverPolls = Boolean(data?.features?.polls);
        
        // Initialize Mediasoup device with router capabilities
        if (data?.routerRtpCapabilities && !this.device?.loaded) {
          try {
            this.device = new Device();
            await this.device.load({ routerRtpCapabilities: data.routerRtpCapabilities });
          } catch (err: any) {
            console.warn("[MathsyMeet Engine] Device init note:", err.message);
          }
        }

        // Always create/re-create fresh transports on this active socket connection
        if (this.device?.loaded) {
          await this.createTransports(roomId);
        }

        // Populate existing participants already in room
        if (Array.isArray(data?.peers)) {
          data.peers.forEach((peer: any) => {
            const pId = peer.id || peer.baseUserId;
            const pUserId = peer.baseUserId || peer.userId || peer.id;
            // Skip my own other connections too (e.g. the CRM frame I just moved out of to a new tab)
            const sameAsMe = (v: string) => v.replace(/-[a-z0-9]{5}$/i, "");
            if (
              pId &&
              pId !== sanitizedUserId &&
              pId !== userId &&
              sameAsMe(pId) !== sameAsMe(sanitizedUserId) &&
              sameAsMe(pId) !== sameAsMe(String(userId))
            ) {
              this.peerLastSeen.set(pId, Date.now());
              if (pUserId) this.peerLastSeen.set(pUserId, Date.now());
              if (peer.name) this.peerLastSeen.set(peer.name.trim().toLowerCase(), Date.now());
              this.participants.set(pId, {
                id: pId,
                userId: pUserId,
                name: peer.name || "Participant",
                role: peer.role || "student",
                isSpeaking: false,
                isHandRaised: false,
                isAudioMuted: true,
                isVideoMuted: true,
              });
            }
          });
          this.notifyParticipants();
        }

        if (Array.isArray(data?.producers) || Array.isArray(data?.activeProducers)) {
          const prods = data.producers || data.activeProducers;
          handleActiveProducers(prods);
        }
        if (this.serverRoster && Array.isArray(data?.peers) && Array.isArray(data?.producers)) {
          // After a reconnect, drop anyone who left while this client was away.
          this.applyRoomState({ peers: data.peers, producers: data.producers });
        }

        if (typeof data?.isChatLocked === "boolean") {
          this.onChatLockChange?.(data.isChatLocked);
        }
        if (data?.pinnedMessage !== undefined) {
          this.onPinnedMessageChange?.(data.pinnedMessage);
        }

        finishConnect();
      });

      // Safety timeout to unblock callers if server roomJoined takes longer
      setTimeout(finishConnect, 3000);

      // Handle peer lifecycle events (peerJoined / peer-joined)
      const handlePeerJoined = (peer: { id: string; name: string; role: string; baseUserId?: string; userId?: string }) => {
        const pId = peer.id || peer.baseUserId;
        const pUserId = peer.baseUserId || peer.userId || peer.id;
        if (!pId || pId === sanitizedUserId || pId === userId) return;
        // My own other connection (same person, different tab/frame): never show myself twice
        {
          const base = (v: string) => v.replace(/-[a-z0-9]{5}$/i, "");
          if (base(pId) === base(sanitizedUserId) || base(pId) === base(String(userId))) return;
        }
        console.log("[MathsyMeet Engine] Peer joined room:", peer);
        this.peerLastSeen.set(pId, Date.now());
        if (pUserId) this.peerLastSeen.set(pUserId, Date.now());
        if (peer.name) this.peerLastSeen.set(peer.name.trim().toLowerCase(), Date.now());
        // Same person reconnecting (e.g. host moving from the CRM frame to its own tab): the newest
        // connection wins, so a stale copy never shows twice or grabs their screen share.
        const baseOf = (v: string) => v.replace(/-[a-z0-9]{5}$/i, "");
        for (const key of Array.from(this.participants.keys())) {
          if (key !== pId && baseOf(key) === baseOf(pId)) this.participants.delete(key);
        }
        this.participants.set(pId, {
          id: pId,
          userId: pUserId,
          name: peer.name || "Participant",
          role: peer.role || "student",
          isSpeaking: false,
          isHandRaised: false,
          isAudioMuted: true,
          isVideoMuted: true,
        });
        this.notifyParticipants();

        // Broadcast current media producer states so newly joined peer syncs camera/mic immediately
        if (this.producers.has("video") || this.localVideoTrack) {
          this.broadcastMuteState(undefined, false);
        }
        if (this.producers.has("audio") || this.localAudioTrack) {
          this.broadcastMuteState(false, undefined);
        }
      };
      this.socket.on("peerJoined", handlePeerJoined);
      this.socket.on("peer-joined", handlePeerJoined);

      this.socket.on("forceMute", (payload: any) => {
        console.log("[MathsyMeet Engine] Received forceMute from tutor:", payload);
        this.disableAudio();
        this.onForceMute?.(payload?.reason || "You were muted by the tutor");
      });

      this.socket.on("expelled", (payload: any) => {
        console.log("[MathsyMeet Engine] Received expelled from tutor:", payload);
        this.disconnect();
        this.onExpelled?.(payload?.reason || "Removed by tutor");
      });

      this.socket.on("hand:lowered", (payload: any) => {
        console.log("[MathsyMeet Engine] Received hand:lowered:", payload);
        const studentId = payload?.studentId;
        if (studentId) {
          const p = this.participants.get(studentId);
          if (p) p.isHandRaised = false;
          this.notifyParticipants();
        }
        this.onHandLowered?.(studentId);
      });

      this.socket.on("hand:lowerAll", () => {
        console.log("[MathsyMeet Engine] Received hand:lowerAll");
        for (const p of this.participants.values()) {
          p.isHandRaised = false;
        }
        this.notifyParticipants();
        this.onHandLowerAll?.();
      });

      this.socket.on("chatLock", (payload: any) => {
        this.isChatLocked = Boolean(payload?.locked);
        console.log("[MathsyMeet Engine] Received chatLock:", this.isChatLocked);
        this.onChatLockChange?.(this.isChatLocked);
      });

      this.socket.on("chatPin", (payload: any) => {
        this.pinnedMessage = payload?.message || null;
        console.log("[MathsyMeet Engine] Received chatPin:", this.pinnedMessage);
        this.onChatPinChange?.(this.pinnedMessage);
      });

      this.socket.on("whiteboard:drawingPermission", (payload: any) => {
        this.letStudentsDraw = Boolean(payload?.allowed);
        console.log("[MathsyMeet Engine] Received whiteboard:drawingPermission:", this.letStudentsDraw);
        this.onDrawingPermissionChange?.(this.letStudentsDraw);
      });

      this.socket.on("whiteboard:myDrawPermission", (payload: any) => {
        this.canDrawSelf = Boolean(payload?.allowed);
        this.onMyDrawPermissionChange?.(this.canDrawSelf);
      });

      this.socket.on("whiteboard:drawRequest", (payload: any) => {
        if (payload?.peerId) this.onDrawRequest?.(String(payload.peerId), String(payload.name || "A student"));
      });

      this.socket.on("whiteboard:drawAllowedList", (payload: any) => {
        this.drawAllowedPeers = Array.isArray(payload?.peers) ? payload.peers : [];
        this.onDrawAllowedListChange?.(this.drawAllowedPeers);
      });

      this.socket.on("cameraOffRequest", (payload: any) => {
        console.log("[MathsyMeet Engine] Received cameraOffRequest:", payload);
        this.onCameraOffRequest?.(payload);
      });

      this.socket.on("cameraOffResponse", (payload: any) => {
        console.log("[MathsyMeet Engine] Received cameraOffResponse:", payload);
        this.onCameraOffResponse?.(payload);
      });

      // Handle peer left events (peerLeft / peer-left / userLeft / participantLeft)
      const finalizePeerLeft = (data: any, opts?: { exact?: boolean }) => {
        if (!data) return;
        const targetId = typeof data === "string" ? data : (data?.id || data?.peerId || data?.userId || data?.baseUserId || data?.studentId);
        const targetUserId = typeof data === "object" ? (data?.userId || data?.baseUserId || data?.id) : (typeof data === "string" ? data : undefined);
        const targetName = typeof data === "object" ? data?.name : undefined;

        console.log("[MathsyMeet Engine] Peer left room event received:", { targetId, targetUserId, targetName, raw: data });

        const keysToDelete: string[] = [];
        for (const [key, part] of this.participants.entries()) {
          const isMatch = opts?.exact
            ? key === targetId
            : key === targetId ||
            key === targetUserId ||
            part.id === targetId ||
            part.id === targetUserId ||
            part.userId === targetId ||
            part.userId === targetUserId ||
            (part as any).peerId === targetId ||
            (part as any).peerId === targetUserId ||
            (part as any).baseUserId === targetId ||
            (part as any).baseUserId === targetUserId ||
            // Base-id match (id with/without the per-connection suffix). No substring or display-name matching
            // when an id is known: those removed other people who merely shared a name or an id fragment.
            (Boolean(targetId) && stripPeerSuffix(key) === stripPeerSuffix(targetId)) ||
            (!targetId && !targetUserId && Boolean(targetName) && Boolean(part.name) &&
              part.name.trim().toLowerCase() === String(targetName).trim().toLowerCase());

          if (isMatch) {
            keysToDelete.push(key);
            // Close any consumers matching this peer
            for (const [cId, consumer] of this.consumers.entries()) {
              if (
                consumer.appData?.peerId === key ||
                consumer.appData?.peerId === targetId ||
                consumer.appData?.peerId === targetUserId ||
                consumer.appData?.userId === targetUserId
              ) {
                try { consumer.close(); } catch {}
                this.consumers.delete(cId);
              }
            }
          }
        }

        for (const k of keysToDelete) {
          this.participants.delete(k);
          this.peerLastSeen.delete(k);
        }
        if (targetId) {
          this.participants.delete(targetId);
          this.peerLastSeen.delete(targetId);
        }
        if (targetUserId) {
          this.participants.delete(targetUserId);
          this.peerLastSeen.delete(targetUserId);
        }
        if (targetName) {
          this.peerLastSeen.delete(targetName.trim().toLowerCase());
        }

        this.notifyParticipants();
        this.onPeerLeft?.(targetId || targetUserId || "", targetUserId, targetName);
      };

      /**
       * Peer-left signals can be stale. The SFU reuses the same peer id when a browser tab reconnects
       * (refresh, network blip, a remounted meeting page), and the *old* connection's "left" is broadcast
       * up to 10s later, after the person is already back. Acting on it immediately removed live
       * participants for good (their heartbeats kept arriving, but nothing re-adds a peer).
       * So: if the person was heard from in the last few seconds, wait briefly and only remove them if no
       * heartbeat arrives after the "left" signal. Silent peers are removed immediately, as before.
       */
      const handlePeerLeft = (data: any) => {
        if (!data) return;
        if (this.serverRoster && this.socket?.connected) {
          // The server's room list is the truth. One "left" message cannot tell an old connection from
          // the person's new one, so ask for the list instead of guessing who to remove.
          this.requestRoomState();
          return;
        }
        const ids = [typeof data === "string" ? data : data?.id, data?.peerId, data?.userId, data?.baseUserId]
          .filter((v): v is string => typeof v === "string" && v.length > 0);
        const matches = Array.from(this.participants.values()).filter((part) =>
          ids.some((id) => stripPeerSuffix(id) === stripPeerSuffix(part.id) || (part.userId && stripPeerSuffix(id) === stripPeerSuffix(part.userId)))
        );
        const leftAt = Date.now();
        const recentlyAlive = matches.some((part) => leftAt - this.getPeerLastSeen(part) < 4500);
        if (!recentlyAlive) {
          finalizePeerLeft(data);
          return;
        }
        const key = stripPeerSuffix(ids[0] || "");
        const existing = this.pendingPeerLeftTimers.get(key);
        if (existing) clearTimeout(existing);
        this.pendingPeerLeftTimers.set(
          key,
          setTimeout(() => {
            this.pendingPeerLeftTimers.delete(key);
            const stillAlive = matches.some((part) => this.getPeerLastSeen(part) > leftAt);
            if (stillAlive) {
              console.log("[MathsyMeet Engine] Ignored stale peer-left signal (peer is still sending heartbeats):", key);
              return;
            }
            finalizePeerLeft(data);
          }, 5000)
        );
      };

      this.handlePeerLeftFn = handlePeerLeft;
      this.finalizePeerLeftFn = finalizePeerLeft;
      this.socket.on("peerLeft", handlePeerLeft);
      this.socket.on("peer-left", handlePeerLeft);
      this.socket.on("peer:left", handlePeerLeft);
      this.socket.on("userLeft", handlePeerLeft);
      this.socket.on("user-left", handlePeerLeft);
      this.socket.on("participantLeft", handlePeerLeft);
      this.socket.on("participant:left", handlePeerLeft);
      this.socket.on("peerClosed", handlePeerLeft);
      this.socket.on("peer-closed", handlePeerLeft);
      this.socket.on("peerDisconnected", handlePeerLeft);
      this.socket.on("userDisconnected", handlePeerLeft);

      // Handle incoming media producers
      const handleNewProducer = async (data: any) => {
        console.log("[MathsyMeet Engine] newProducer received:", data);
        if (!data || typeof data !== "object") return;
        const producerId = data.producerId || data.id;
        const peerId =
          data.producerPeerId ||
          data.peerId ||
          data.producerBaseUserId ||
          data.baseUserId ||
          data.userId ||
          data.producerUserId ||
          data.appData?.peerId ||
          data.appData?.userId ||
          "";
        const kind = data.kind;
        const source = data.appData?.mediaType || data.appData?.source || data.source || data.mediaType;
        if (producerId && kind) {
          await this.consumeTrack(producerId, peerId, kind, source);
        }
      };
      this.socket.on("newProducer", handleNewProducer);
      this.socket.on("new-producer", handleNewProducer);

      // Handle initial active producers when joining (handles nested array [[p1, p2]])
      const handleActiveProducers = async (producers: any) => {
        console.log("[MathsyMeet Engine] activeProducers received:", producers);
        if (!this.recvTransport && this.device?.loaded) {
          await this.createTransports(roomId);
        }
        const list: any[] = Array.isArray(producers) ? producers.flat(2) : [];
        for (const p of list) {
          if (!p || typeof p !== "object") continue;
          const producerId = p.producerId || p.id;
          const peerId =
            p.producerPeerId ||
            p.peerId ||
            p.producerBaseUserId ||
            p.baseUserId ||
            p.userId ||
            p.producerUserId ||
            p.appData?.peerId ||
            p.appData?.userId ||
            "";
          const kind = p.kind;
          const source = p.appData?.mediaType || p.appData?.source || p.source || p.mediaType;
          if (producerId && kind) {
            await this.consumeTrack(producerId, peerId, kind, source);
          }
        }
      };
      this.socket.on("activeProducers", handleActiveProducers);
      this.socket.on("active-producers", handleActiveProducers);

      // Handle tutor status event when tutor is in room or joins
      this.socket.on("tutorStatus", (data: any) => {
        if (!data || data.status !== "connected") return;
        const pId = data.peerId || data.baseUserId;
        if (!pId || pId === sanitizedUserId || pId === userId) return;
        if (!this.participants.has(pId)) {
          this.participants.set(pId, {
            id: pId,
            name: data.name || "Tutor",
            role: "host",
            isSpeaking: false,
            isHandRaised: false,
            isAudioMuted: true,
            isVideoMuted: true,
          });
          this.notifyParticipants();
        }
      });

      // A stream ended on the server: stop receiving it and clear it from its owner's tile. Only the
      // exact track is cleared; a stale stream ending must never blank the person's live camera or mic.
      const closeConsumerForProducer = (producerId: string, peerId?: string) => {
        const consumer = Array.from(this.consumers.values()).find((c: any) => c.producerId === producerId);
        if (!consumer) return;
        const trackId = consumer.track?.id;
        try { consumer.close(); } catch {}
        this.consumers.delete(consumer.id);
        if (!trackId) return;
        const ownerId = peerId || consumer.appData?.peerId;
        const owner = ownerId ? this.participants.get(ownerId) : undefined;
        const candidates = owner ? [owner] : Array.from(this.participants.values());
        for (const participant of candidates) {
          if (participant.screenTrack?.id === trackId) {
            participant.screenTrack = undefined;
            console.log(`[MathsyMeet Engine] Cleared remote SCREEN track for peer:`, participant.id);
          } else if (participant.screenAudioTrack?.id === trackId) {
            participant.screenAudioTrack = undefined;
            console.log(`[MathsyMeet Engine] Cleared remote SCREEN AUDIO track for peer:`, participant.id);
          } else if (participant.videoTrack?.id === trackId) {
            participant.videoTrack = undefined;
            participant.isVideoMuted = true;
            console.log(`[MathsyMeet Engine] Cleared remote VIDEO track for peer:`, participant.id);
          } else if (participant.audioTrack?.id === trackId) {
            participant.audioTrack = undefined;
            participant.isAudioMuted = true;
          } else {
            continue;
          }
          this.notifyParticipants();
          return;
        }
      };
      this.closeConsumerForProducerFn = closeConsumerForProducer;
      this.socket.on("producerClosed", ({ producerId, peerId }: any) => closeConsumerForProducer(producerId, peerId));

      // Handle real-time peer mute state notifications
      const handlePeerMuteState = (data: any) => {
        if (!data) return;
        const targetId = data.peerId || data.userId;
        if (!targetId || targetId === this.currentUserId) return;
        let p = this.participants.get(targetId);
        if (!p) {
          for (const [k, item] of this.participants.entries()) {
            if (item.id === targetId || k === targetId || (item as any).baseUserId === targetId) {
              p = item;
              break;
            }
          }
        }
        if (p) {
          if (data.isAudioMuted !== undefined) {
            p.isAudioMuted = data.isAudioMuted;
            if (data.isAudioMuted) {
              p.audioTrack = undefined;
            }
          }
          if (data.isVideoMuted !== undefined) {
            p.isVideoMuted = data.isVideoMuted;
            if (data.isVideoMuted) {
              p.videoTrack = undefined;
            }
          }
          this.notifyParticipants();
        }
      };
      this.socket.on("peerMuteState", handlePeerMuteState);
      this.socket.on("peer:mute", handlePeerMuteState);

      // In-meeting signaling: Chat & Meeting Control Channel
      const recentMicRequests = new Map<string, number>();
      const dispatchMicRequest = (userId: string, name: string, correlationId?: string, roomCode?: string) => {
        const cId = correlationId || `mic-req-${Date.now()}`;
        const now = Date.now();
        const last = recentMicRequests.get(userId) || 0;
        if (now - last < 2000) {
          console.log(`[MicFlow][${cId}] Debounced duplicate mic request for user:`, userId);
          return;
        }
        recentMicRequests.set(userId, now);
        console.log(`[MicFlow][${cId}] Dispatching onUnmuteRequest to UI:`, {
          userId,
          name,
          roomCode: roomCode || this.roomId,
          isHostUser: this.isHostUser,
        });
        this.onUnmuteRequest?.({ userId, name, timestamp: now, correlationId: cId, roomCode: roomCode || this.roomId });
      };

      const handleChatMessage = (msg: any) => {
        // Intercept real-time control signals (mic request/response, force mute, mute state, class ended)
        if (msg?.isControl) {
          // Each control message is relayed on two channels; the key includes what the message says so
          // only true copies are dropped (not, e.g., "camera on" followed at once by "mic on").
          const cId = controlDedupeKey(msg, Date.now());
          const isHeartbeat = msg.controlAction === "PEER_HEARTBEAT";

          // Deduplicate multi-channel signaling (chatMessage + dedicated events)
          if (this.processedControlIds.has(cId)) {
            if (!isHeartbeat) console.log(`[MicFlow][${cId}] Ignored duplicate control action:`, msg.controlAction);
            return;
          }
          this.processedControlIds.add(cId);
          if (this.processedControlIds.size > 200) {
            const first = this.processedControlIds.values().next().value;
            if (first) this.processedControlIds.delete(first);
          }

          // Heartbeats arrive from everyone every few seconds: not worth a log line each.
          if (!isHeartbeat) {
            console.log(`[MicFlow][${cId}] Control message received:`, {
              controlAction: msg.controlAction,
              senderId: msg.senderId || msg.userId,
              targetUserId: msg.targetUserId,
              roomCode: msg.roomCode,
              currentRoom: this.roomId,
            });
          }

          // Refresh sender liveness
          const sender = msg.senderId || msg.userId || msg.peerId;
          const now = Date.now();
          if (sender) this.peerLastSeen.set(sender, now);
          if (msg.name) this.peerLastSeen.set(msg.name.trim().toLowerCase(), now);

          if (msg.controlAction === "PEER_HEARTBEAT") {
            const q = msg.netQuality;
            if (sender && (q === "good" || q === "fair" || q === "poor" || q === "offline")) {
              let changed = false;
              for (const [key, part] of Array.from(this.participants.entries())) {
                if (key === sender || stripPeerSuffix(key) === sender || part.userId === sender) {
                  if (part.netQuality !== q) {
                    part.netQuality = q;
                    changed = true;
                  }
                }
              }
              if (changed) this.notifyParticipants();
            }
            return;
          }

          if (msg.controlAction === "CLASS_ENDED") {
            this.chatMessages = [];
            this.onClassEnded?.();
            return;
          }

          // Room code isolation check (normalized)
          const msgRoom = (msg.roomCode || "").toLowerCase().trim();
          const curRoom = (this.roomId || "").toLowerCase().trim();
          if (msgRoom && curRoom && msgRoom !== curRoom) {
            console.warn(`[MicFlow][${cId}] Dropped control action for different room: received ${msgRoom}, expected ${curRoom}`);
            return;
          }

          // Privileged control actions security check (FORCE_MUTE, MIC_RESPONSE)
          if (msg.controlAction === "FORCE_MUTE" || msg.controlAction === "MIC_RESPONSE") {
            const senderId = msg.senderId || msg.userId;

            // Student can never self-authorize speaking or force mute other students
            if (!this.isHostUser && senderId === this.currentUserId) {
              console.warn(`[MicFlow][${cId}] Rejected student self-authorized control action:`, msg.controlAction);
              return;
            }

            // Verify tutor / host authorization
            let isSenderAuthorized = false;
            if (this.authorizedTutorId && (senderId === this.authorizedTutorId || senderId?.toLowerCase() === this.authorizedTutorId.toLowerCase())) {
              isSenderAuthorized = true;
            } else {
              const peer = this.participants.get(senderId);
              if (peer && (peer.role === "host" || peer.role === "tutor")) {
                isSenderAuthorized = true;
              } else if (msg.isHost || msg.senderRole === "tutor" || msg.senderRole === "host") {
                isSenderAuthorized = true;
              }
            }

            if (!isSenderAuthorized) {
              console.warn(`[MicFlow][${cId}] Dropped unauthorized control action from non-host:`, msg.controlAction, "senderId:", senderId);
              return;
            }
          }

          this.onControlMessage?.(msg);
          if (msg.controlAction === "PEER_LEFT") {
            console.log("[MathsyMeet Engine] Intercepted PEER_LEFT control message:", msg);
            handlePeerLeft({
              id: msg.userId || msg.peerId || msg.senderId,
              userId: msg.userId || msg.senderId,
              peerId: msg.peerId,
              name: msg.name,
            });
            return;
          } else if (msg.controlAction === "REQUEST_MIC") {
            dispatchMicRequest(msg.userId || msg.senderId || "unknown", msg.name || "Student", cId, msg.roomCode);
          } else if (msg.controlAction === "PEER_MUTE_STATE") {
            handlePeerMuteState(msg);
          } else if (msg.controlAction === "WHITEBOARD_DIFF" && msg.whiteboardData) {
            // Room isolation check
            const msgSender = msg.senderId || msg.userId;
            if (msgSender !== this.currentUserId) {
              if (msg.whiteboardData.snapshot) {
                this.whiteboardSnapshot = msg.whiteboardData.snapshot;
              }
              if (!this.isDuplicateWhiteboardUpdate(msg.whiteboardData)) this.onWhiteboardData?.(msg.whiteboardData);
            }
          } else if (msg.controlAction === "HAND_RAISE") {
            const targetId = msg.peerId || msg.userId || msg.senderId;
            const isRaised = Boolean(msg.isHandRaised ?? msg.raised);
            if (targetId) {
              const p = this.participants.get(targetId);
              if (p) p.isHandRaised = isRaised;
              for (const [key, part] of this.participants.entries()) {
                if (key.includes(targetId) || targetId.includes(key)) {
                  part.isHandRaised = isRaised;
                }
              }
              this.notifyParticipants();
            }
          } else if (msg.controlAction === "HAND_LOWER") {
            const targetId = msg.targetUserId || msg.studentId || msg.userId;
            if (!targetId || targetId === "all") {
              for (const p of this.participants.values()) {
                p.isHandRaised = false;
              }
            } else {
              const p = this.participants.get(targetId);
              if (p) p.isHandRaised = false;
              for (const [key, part] of this.participants.entries()) {
                if (key.includes(targetId) || targetId.includes(key)) {
                  part.isHandRaised = false;
                }
              }
            }
            this.notifyParticipants();
            this.onHandLowered?.(targetId);
          }
          return;
        }

        const normalized: ChatMessage = {
          id: msg.id || msg._id || msg.clientMessageId || Math.random().toString(36).substring(2, 9),
          clientMessageId: msg.clientMessageId,
          senderId: msg.senderId || msg.from?.identity || "remote",
          senderName: msg.senderName || msg.from?.name || "Student",
          senderRole: msg.senderRole,
          text: msg.text || msg.message || msg.content || "",
          timestamp: msg.timestamp || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
          isHost: Boolean(msg.isHost || msg.senderRole === "tutor" || msg.senderRole === "host"),
        };
        if (!this.chatMessages.some((m) => m.id === normalized.id)) {
          this.chatMessages.push(normalized);
        }
        this.onChatMessage?.(normalized);
      };
      this.socket.on("chatMessage", handleChatMessage);
      this.socket.on("chat:message", handleChatMessage);

      // In-meeting signaling: Dedicated Unmute Response & Force Mute events
      const handleDedicatedControl = (data: any) => {
        if (data && typeof data === "object") {
          handleChatMessage({ isControl: true, ...data });
        }
      };
      this.socket.on("unmuteResponse", handleDedicatedControl);
      this.socket.on("unmute:response", handleDedicatedControl);
      this.socket.on("mic:response", handleDedicatedControl);
      this.socket.on("peerMuteForce", handleDedicatedControl);
      this.socket.on("mute:force", handleDedicatedControl);

      // In-meeting signaling: Chat locking & notices
      this.socket.on("chatLock", ({ locked }: any) => {
        this.onChatLockChange?.(Boolean(locked));
      });
      this.socket.on("chatPin", ({ message }: any) => {
        this.onPinnedMessageChange?.(message || null);
      });

      // In-meeting signaling: Class ended
      const handleClassEnded = () => {
        this.chatMessages = [];
        this.onClassEnded?.();
      };
      this.socket.on("classEnded", handleClassEnded);
      this.socket.on("class:ended", handleClassEnded);

      // In-meeting signaling: Microphone Unmute Request (Server-routed from student to tutor)
      const handleUnmuteRequest = (req: any) => {
        const cId = req?.correlationId || `mic-req-${Date.now()}`;
        console.log(`[MicFlow][${cId}] Tutor socket received unmuteRequest event:`, {
          req,
          currentRoom: this.roomId,
          isHostUser: this.isHostUser,
        });

        // Room code isolation check (normalized)
        const reqRoom = (req?.roomCode || "").toLowerCase().trim();
        const curRoom = (this.roomId || "").toLowerCase().trim();
        if (reqRoom && curRoom && reqRoom !== curRoom) {
          console.warn(`[MicFlow][${cId}] Rejected: roomCode mismatch. Received ${reqRoom}, expected ${curRoom}`);
          return;
        }

        const userId = req.userId || req.peerId || req.id || req.senderId || "unknown";
        const name = req.name || req.senderName || "Student";
        dispatchMicRequest(userId, name, cId, reqRoom || this.roomId);
      };
      this.socket.on("unmuteRequest", handleUnmuteRequest);
      this.socket.on("unmute:request", handleUnmuteRequest);
      this.socket.on("unmute:request", handleUnmuteRequest);

      // In-meeting signaling: the class poll. The server holds it and sends it when the tutor starts
      // it, on each vote and when it ends ("pollUpdate" carries the same thing for older clients).
      this.socket.on("poll:update", (poll: unknown) => {
        if (this.serverPolls) this.onPollUpdate?.(poll);
      });

      // In-meeting signaling: Reactions
      const handleReaction = (reaction: ReactionEvent) => {
        this.onReaction?.(reaction);
      };
      this.socket.on("reaction", handleReaction);
      this.socket.on("reaction:receive", handleReaction);

      // In-meeting signaling: Whiteboard
      const handleWhiteboard = (data: any) => {
        if (this.isDuplicateWhiteboardUpdate(data)) return;
        this.onWhiteboardData?.(data);
      };
      this.socket.on("whiteboardDraw", handleWhiteboard);
      this.socket.on("whiteboard:broadcast", handleWhiteboard);
      this.socket.on("whiteboard:state", (data: any) => {
        if (data && typeof data === "object") {
          this.onControlMessage?.({
            isControl: true,
            controlAction: "WHITEBOARD_STATE",
            ...data,
          });
        }
      });
      this.socket.on("screenshare:state", (data: any) => {
        if (data && typeof data === "object") {
          this.onControlMessage?.({
            isControl: true,
            controlAction: "SCREENSHARE_STATE",
            ...data,
          });
        }
      });

      // In-meeting signaling: Raise Hand
      const handleRaiseHand = ({ peerId, id, raised, isHandRaised }: any) => {
        const targetId = peerId || id;
        const isRaised = isHandRaised ?? raised ?? false;
        const p = this.participants.get(targetId);
        if (p) {
          p.isHandRaised = isRaised;
          this.notifyParticipants();
        }
      };
      this.socket.on("raiseHand", handleRaiseHand);
      this.socket.on("hand:state", handleRaiseHand);
    });
  }

  private createTransportsPromise: Promise<void> | null = null;

  private async createTransports(roomId: string): Promise<void> {
    if (!this.device || !this.device.loaded) return;
    if (this.createTransportsPromise) {
      return this.createTransportsPromise;
    }
    this.createTransportsPromise = this._doCreateTransports(roomId).finally(() => {
      this.createTransportsPromise = null;
    });
    return this.createTransportsPromise;
  }

  private async _doCreateTransports(roomId: string) {
    if (!this.device || !this.device.loaded) return;

    try {
      if (this.sendTransport) {
        try { this.sendTransport.close(); } catch {}
        this.sendTransport = null;
      }
      if (this.recvTransport) {
        try { this.recvTransport.close(); } catch {}
        this.recvTransport = null;
      }

      // Create both send and receive transports concurrently for minimal latency
      const [sendRes, recvRes] = await Promise.all([
        this.request("createWebRtcTransport", { producing: true, consuming: false }),
        this.request("createWebRtcTransport", { producing: false, consuming: true }),
      ]);

      // 1. Initialize Send Transport
      const rawSendData = sendRes?.params || sendRes;
      const sendTransportData = sanitizeTransportData(rawSendData, this.signalingUrl);
      if (sendTransportData && sendTransportData.id) {
        this.sendTransport = this.device.createSendTransport(sendTransportData);

        const sendTransportRef = this.sendTransport;
        this.sendTransport.on("connectionstatechange", (state: string) => {
          console.log(`[MathsyMeet Engine] Send transport connection state: ${state}`);
          this.handleTransportState(sendTransportRef, state, "send");
        });

        this.sendTransport.on("connect", async ({ dtlsParameters }: any, callback: any, errback: any) => {
          try {
            await this.request("connectWebRtcTransport", {
              transportId: this.sendTransport.id,
              dtlsParameters,
            });
            callback();
          } catch (e) {
            console.error("[MathsyMeet Engine] sendTransport connect error:", e);
            errback(e);
          }
        });

        this.sendTransport.on("produce", async ({ kind, rtpParameters, appData }: any, callback: any, errback: any) => {
          try {
            const res = await this.request("produce", {
              transportId: this.sendTransport.id,
              kind,
              rtpParameters,
              appData,
            });
            // The SFU answers { id } on success and { error } when it refuses (e.g. a student whose camera
            // the tutor hasn't approved). Treating the error object as an id made the app believe it was
            // publishing while nothing was sent.
            const producerId = typeof res === "string" ? res : res?.id;
            if (!producerId || res?.error) {
              const reason = res?.error || "SFU did not accept the media track";
              const source = appData?.source || appData?.mediaType || kind;
              this.onPublishRejected?.(source, reason);
              errback(new Error(reason));
              return;
            }
            callback({ id: producerId });
            this.onPublished?.(appData?.source || appData?.mediaType || kind);
          } catch (e) {
            console.error("[MathsyMeet Engine] sendTransport produce error:", e);
            errback(e);
          }
        });

        // Produce any already-active local tracks that were enabled prior to transport readiness
        if (this.localVideoTrack && !this.producers.has("video")) {
          try {
            const videoEncodings = [
              { scaleResolutionDownBy: 4, maxBitrate: 150000, maxFramerate: 15 },
              { scaleResolutionDownBy: 2, maxBitrate: 350000, maxFramerate: 20 },
              { scaleResolutionDownBy: 1, maxBitrate: 800000, maxFramerate: 30 }
            ];
            const prod = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
              track: this.localVideoTrack,
              encodings: videoEncodings,
              appData: { mediaType: "video" }
            });
            this.producers.set("video", prod);
            console.log("[MathsyMeet Engine] Auto-produced local video track with simulcast:", prod.id);
            this.broadcastMuteState(undefined, false);
          } catch (e: any) {
            console.warn("[MathsyMeet Engine] Auto-produce video note:", e.message);
            this.releaseRejectedTrack("video");
          }
        }

        if (this.localAudioTrack && !this.producers.has("audio")) {
          try {
            const prod = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
              track: this.localAudioTrack,
              appData: { mediaType: "audio" }
            });
            this.producers.set("audio", prod);
            console.log("[MathsyMeet Engine] Auto-produced local audio track:", prod.id);
            this.broadcastMuteState(false, undefined);
          } catch (e: any) {
            console.warn("[MathsyMeet Engine] Auto-produce audio note:", e.message);
            this.releaseRejectedTrack("audio");
          }
        }

        if (this.localScreenTrack && !this.producers.has("screen")) {
          try {
            const syncStreamId = `screen-sync-${this.currentUserId || "shared"}`;
            const prod = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
              track: this.localScreenTrack,
              streamId: syncStreamId,
              encodings: [
                { scaleResolutionDownBy: 2, maxBitrate: 400000, maxFramerate: 10 },
                // No per-layer priority/networkPriority: Chrome throws "unimplemented parameter" for priority on
                // simulcast encodings, which made every screen share fail to publish.
                { scaleResolutionDownBy: 1, maxBitrate: 1500000, maxFramerate: 20 },
              ],
              appData: { mediaType: "screen", source: "screen", syncStreamId }
            });
            this.producers.set("screen", prod);
            console.log("[MathsyMeet Engine] Auto-produced screen track:", prod.id);
          } catch (e: any) {
            console.warn("[MathsyMeet Engine] Auto-produce screen note:", e.message);
          }
        }

        if (this.localScreenAudioTrack && !this.producers.has("screenAudio")) {
          try {
            const syncStreamId = `screen-sync-${this.currentUserId || "shared"}`;
            const prod = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
              track: this.localScreenAudioTrack,
              streamId: syncStreamId,
              appData: { mediaType: "screenAudio", source: "screenAudio", syncStreamId }
            });
            this.producers.set("screenAudio", prod);
            console.log("[MathsyMeet Engine] Auto-produced screenAudio track:", prod.id);
          } catch (e: any) {
            console.warn("[MathsyMeet Engine] Auto-produce screenAudio note:", e.message);
          }
        }
      }

      // 2. Initialize Receive Transport
      const rawRecvData = recvRes?.params || recvRes;
      const recvTransportData = sanitizeTransportData(rawRecvData, this.signalingUrl);
      if (recvTransportData && recvTransportData.id) {
        this.recvTransport = this.device.createRecvTransport(recvTransportData);

        const recvTransportRef = this.recvTransport;
        this.recvTransport.on("connectionstatechange", (state: string) => {
          console.log(`[MathsyMeet Engine] Recv transport connection state: ${state}`);
          this.handleTransportState(recvTransportRef, state, "recv");
        });

        this.recvTransport.on("connect", async ({ dtlsParameters }: any, callback: any, errback: any) => {
          try {
            await this.request("connectWebRtcTransport", {
              transportId: this.recvTransport.id,
              dtlsParameters,
            });
            callback();
          } catch (e) {
            console.error("[MathsyMeet Engine] recvTransport connect error:", e);
            errback(e);
          }
        });
      }
    } catch (err: any) {
      console.warn("[MathsyMeet Engine] Create transports notice:", err.message);
    }
  }

  private async consumeTrack(producerId: string, peerId: string, kind: "audio" | "video", source?: string, attempt = 0) {
    // Wait briefly if receive transport is currently being initialized
    if (!this.recvTransport || !this.device) {
      let retries = 0;
      while ((!this.recvTransport || !this.device) && retries < 40) {
        await new Promise((r) => setTimeout(r, 150));
        retries++;
      }
      if (!this.recvTransport || !this.device) {
        // Don't lose the track: retry later while still connected (e.g. transport recreated after reconnect)
        if (this.socket && attempt < 5) {
          console.warn(`[MathsyMeet Engine] recvTransport not ready; retrying consume (${attempt + 1}/5)`);
          setTimeout(() => {
            void this.consumeTrack(producerId, peerId, kind, source, attempt + 1);
          }, 2000);
        } else {
          console.warn("[MathsyMeet Engine] consumeTrack dropped: recvTransport not initialized in time");
        }
        return;
      }
    }

    // Never receive my own streams back (this connection, or me in another tab or frame): no echo of
    // myself and no stray tile.
    if (peerId && isSamePerson(peerId, this.currentUserId)) return;
    // One tile per person: streams from an older connection of someone already shown are not theirs to show.
    if (peerId && !this.participants.has(peerId) && Array.from(this.participants.keys()).some((k) => isSamePerson(k, peerId))) {
      return;
    }

    // Skip if this producer is already consumed or being consumed (join list, live event and room list
    // can all mention the same stream).
    if (this.consumingProducers.has(producerId)) return;
    if (Array.from(this.consumers.values()).some((c) => c.producerId === producerId && !c.closed)) {
      return;
    }

    this.consumingProducers.add(producerId);
    try {
      const res = await this.request("consume", {
        transportId: this.recvTransport.id,
        producerId,
        rtpCapabilities: this.device.rtpCapabilities,
      });

      const data = res?.params || res;
      if (!data || !data.id || res?.error) {
        const errStr = String(res?.error || "");
        if (errStr.toLowerCase().includes("transport") && errStr.toLowerCase().includes("not found")) {
          console.warn("[MathsyMeet Engine] Stale transport detected on consume, recreating transports and retrying...", res.error);
          this.recvTransport = null;
          await this.createTransports(this.roomId || "");
          if (this.recvTransport && this.device) {
            return this.consumeTrack(producerId, peerId, kind, source);
          }
        }
        console.warn("[MathsyMeet Engine] consume failed: server response missing consumer id:", res);
        return;
      }

      const isScreenMedia =
        source === "screen" ||
        source === "screenAudio" ||
        source === "screen-audio" ||
        data?.appData?.mediaType === "screen" ||
        data?.appData?.mediaType === "screenAudio" ||
        data?.appData?.source === "screen" ||
        data?.appData?.source === "screenAudio";

      const syncStreamId = isScreenMedia
        ? `screen-sync-${peerId || "shared"}`
        : undefined;

      const consumer = await this.recvTransport.consume({
        id: data.id,
        producerId: data.producerId,
        kind: data.kind,
        rtpParameters: data.rtpParameters,
        streamId: syncStreamId,
        appData: { ...data.appData, peerId: peerId || data?.appData?.peerId, source, mediaType: source || data?.appData?.mediaType },
      });

      // Optimize receiver jitter buffer and playout delay for immediate lip-sync A/V rendering
      if (consumer.rtpReceiver) {
        try {
          if ("playoutDelayHint" in consumer.rtpReceiver) {
            (consumer.rtpReceiver as any).playoutDelayHint = 0;
          }
          if ("jitterBufferTarget" in consumer.rtpReceiver) {
            (consumer.rtpReceiver as any).jitterBufferTarget = 0;
          }
        } catch (e) {
          console.warn("[MathsyMeet Engine] Receiver playout hint note:", e);
        }
      }

      this.consumers.set(consumer.id, consumer);
      if (this.isAudioOnlyMode && kind === "video" && !isScreenMedia) {
        try {
          consumer.pause();
          await this.request("pauseConsumer", { consumerId: consumer.id });
        } catch {}
      } else {
        await this.request("resumeConsumer", { consumerId: consumer.id });
        try {
          consumer.resume();
        } catch {}
      }

      if (kind === "video" && !isScreenMedia && !this.isHostUser) {
        // Students consume spatial layer 1 (middle ~360p) by default to save server egress CPU & bandwidth
        this.setPreferredLayers(consumer.id, 1, 2);
      }

      // Whose track is this? Only the id the server attached to the stream decides. Guessing ("the only
      // other person", "probably the tutor", "whoever has no video yet", ids that merely contain each
      // other) put voices and cameras on the wrong tile, and a second camera became a "screen share".
      let participant: RemoteParticipant | undefined = peerId ? this.participants.get(peerId) : undefined;
      if (!participant && peerId) {
        // The stream arrived before this person was listed; the room list fills in name and role.
        participant = {
          id: peerId,
          userId: peerId,
          name: "Participant",
          role: "student",
          isSpeaking: false,
          isHandRaised: false,
          isAudioMuted: true,
          isVideoMuted: true,
        };
        this.participants.set(peerId, participant);
      }
      if (!participant && this.participants.size === 1) {
        // A server that does not say whose stream it is: with exactly one other person there is no doubt.
        participant = Array.from(this.participants.values())[0];
      }
      if (!participant) {
        console.warn("[MathsyMeet Engine] Ignoring a stream with no owner id:", producerId);
        try { consumer.close(); } catch {}
        this.consumers.delete(consumer.id);
        return;
      }

      const slot = trackSlotFor(kind, source, data?.appData?.source, data?.appData?.mediaType);
      if (slot === "screen") {
        participant.screenTrack = consumer.track;
        console.log(`[MathsyMeet Engine] Attached remote SCREEN track for peer:`, participant.id);
      } else if (slot === "screenAudio") {
        participant.screenAudioTrack = consumer.track;
        console.log(`[MathsyMeet Engine] Attached remote SCREEN AUDIO track for peer:`, participant.id);
      } else if (slot === "video") {
        participant.videoTrack = consumer.track;
        participant.isVideoMuted = false;
        console.log(`[MathsyMeet Engine] Attached remote VIDEO track for peer:`, participant.id);
      } else {
        participant.audioTrack = consumer.track;
        participant.isAudioMuted = false;
        console.log(`[MathsyMeet Engine] Attached remote AUDIO track for peer:`, participant.id);
      }

      consumer.track.addEventListener("unmute", () => {
        console.log(`[MathsyMeet Engine] Remote ${kind} track UNMUTED from peer:`, participant?.id);
        if (participant) {
          if (slot === "video") participant.isVideoMuted = false;
          if (slot === "audio") participant.isAudioMuted = false;
          this.notifyParticipants();
        }
      });

      console.log(`[MathsyMeet Engine] Consumed remote ${kind} track from peer:`, participant.id);
      this.notifyParticipants();
    } catch (err: any) {
      console.warn("[MathsyMeet Engine] consumeTrack error:", err.message);
    } finally {
      this.consumingProducers.delete(producerId);
    }
  }

  public async enableAudio(): Promise<MediaStreamTrack | null> {
    if (this.isEnablingAudio) {
      console.log("[MathsyMeet Engine] enableAudio already in progress, awaiting existing run");
      return this.localAudioTrack;
    }
    if (this.localAudioTrack && this.localAudioTrack.readyState === "live" && this.producers.has("audio")) {
      console.log("[MathsyMeet Engine] Audio track is already active and producing");
      this.broadcastMuteState(false, undefined);
      return this.localAudioTrack;
    }

    this.isEnablingAudio = true;
    try {
      if (this.localAudioTrack) {
        this.disableAudio();
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const track = stream.getAudioTracks()[0];
      this.localAudioTrack = track;

      if (this.sendTransport) {
        try {
          const producer = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false, track, appData: { mediaType: "audio" } });
          this.producers.set("audio", producer);
          console.log("[MathsyMeet Engine] Audio producer created:", producer.id);
          this.broadcastMuteState(false, undefined);
        } catch (prodErr: any) {
          console.warn("[MathsyMeet Engine] Produce audio error:", prodErr.message);
          // Don't keep the microphone open when the SFU refused it.
          this.releaseRejectedTrack("audio");
          return null;
        }
      }
      return track;
    } catch (e: any) {
      console.error("[MathsyMeet] enableAudio error:", e.message);
      throw e;
    } finally {
      this.isEnablingAudio = false;
    }
  }

  public disableAudio() {
    if (this.localAudioTrack) {
      this.localAudioTrack.stop();
      this.localAudioTrack = null;
    }
    const producer = this.producers.get("audio");
    if (producer) {
      const prodId = producer.id;
      producer.close();
      this.producers.delete("audio");
      this.request("closeProducer", { producerId: prodId }).catch(() => {});
      this.socket?.emit("producerClose", { producerId: prodId });
    }
    this.broadcastMuteState(true, undefined);
  }

  public async enableVideo(deviceId?: string): Promise<MediaStreamTrack | null> {
    try {
      if (this.localVideoTrack) {
        this.disableVideo();
      }
      const constraints: MediaStreamConstraints = {
        video: deviceId ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 1280 }, height: { ideal: 720 } }
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const track = stream.getVideoTracks()[0];
      this.localVideoTrack = track;

      if (this.sendTransport) {
        try {
          const videoEncodings = [
            { scaleResolutionDownBy: 4, maxBitrate: 150000, maxFramerate: 15 },
            { scaleResolutionDownBy: 2, maxBitrate: 350000, maxFramerate: 20 },
            { scaleResolutionDownBy: 1, maxBitrate: 800000, maxFramerate: 30 }
          ];
          const producer = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
            track,
            encodings: videoEncodings,
            appData: { mediaType: "video" }
          });
          this.producers.set("video", producer);
          console.log("[MathsyMeet Engine] Video producer created with simulcast:", producer.id);
          this.broadcastMuteState(undefined, false);
        } catch (prodErr: any) {
          console.warn("[MathsyMeet Engine] Produce video error:", prodErr.message);
          // Don't keep the camera light on when the SFU refused it.
          this.releaseRejectedTrack("video");
          return null;
        }
      }
      return track;
    } catch (e: any) {
      console.error("[MathsyMeet] enableVideo error:", e.message);
      return null;
    }
  }

  /**
   * Media-path recovery. If the network changes (Wi-Fi to mobile data, router blip) while the signalling
   * socket stays up, the WebRTC transport goes "disconnected"/"failed" and media would stay frozen.
   * Ask the SFU for fresh ICE parameters and restart ICE on the same transport. "disconnected" often
   * heals on its own, so wait 3s first; retry a few times with growing gaps.
   */
  private iceRestartTimers = new Map<string, any>();
  private iceRestartAttempts = new Map<string, number>();

  private handleTransportState(transport: any, state: string, label: "send" | "recv") {
    if (!transport || transport.closed) return;
    const id = transport.id;
    const clearTimer = () => {
      const t = this.iceRestartTimers.get(id);
      if (t) clearTimeout(t);
      this.iceRestartTimers.delete(id);
    };
    if (state === "connected" || state === "completed") {
      clearTimer();
      this.iceRestartAttempts.delete(id);
      return;
    }
    if (state !== "disconnected" && state !== "failed") return;
    if (this.iceRestartTimers.has(id)) return;
    const attempt = this.iceRestartAttempts.get(id) || 0;
    if (attempt >= 5) {
      console.warn(`[MathsyMeet Engine] ${label} transport still ${state} after ${attempt} ICE restarts; waiting for socket reconnect.`);
      return;
    }
    const delay = state === "failed" ? 500 * (attempt + 1) : 3000;
    this.iceRestartTimers.set(
      id,
      setTimeout(async () => {
        this.iceRestartTimers.delete(id);
        const current = transport.connectionState;
        if (transport.closed || !this.socket?.connected || (current !== "disconnected" && current !== "failed")) return;
        this.iceRestartAttempts.set(id, attempt + 1);
        try {
          const res = await this.request("restartIce", { transportId: id });
          const iceParameters = res?.iceParameters || res?.params?.iceParameters;
          if (!iceParameters || res?.error) throw new Error(res?.error || "No ICE parameters returned");
          await transport.restartIce({ iceParameters });
          console.log(`[MathsyMeet Engine] ${label} transport ICE restarted (attempt ${attempt + 1})`);
        } catch (err: any) {
          console.warn(`[MathsyMeet Engine] ${label} transport ICE restart failed:`, err?.message || err);
          // Try again if it's still down.
          this.handleTransportState(transport, transport.connectionState, label);
        }
      }, delay)
    );
  }

  /** Stops a local camera/mic track that the SFU refused, so the device isn't left running unseen. */
  private releaseRejectedTrack(kind: "audio" | "video") {
    if (kind === "video" && this.localVideoTrack && !this.producers.has("video")) {
      this.localVideoTrack.stop();
      this.localVideoTrack = null;
      this.broadcastMuteState(undefined, true);
    }
    if (kind === "audio" && this.localAudioTrack && !this.producers.has("audio")) {
      this.localAudioTrack.stop();
      this.localAudioTrack = null;
      this.broadcastMuteState(true, undefined);
    }
  }

  public disableVideo() {
    if (this.localVideoTrack) {
      this.localVideoTrack.stop();
      this.localVideoTrack = null;
    }
    const producer = this.producers.get("video");
    if (producer) {
      const prodId = producer.id;
      producer.close();
      this.producers.delete("video");
      this.request("closeProducer", { producerId: prodId }).catch(() => {});
      this.socket?.emit("producerClose", { producerId: prodId });
    }
    this.broadcastMuteState(undefined, true);
  }

  public async startScreenShare(controller?: any): Promise<MediaStreamTrack | null> {
    try {
      const displayMediaOptions: any = {
        video: true,
        audio: {
          autoGainControl: false,
          echoCancellation: false,
          noiseSuppression: false,
        },
        systemAudio: "include",
        surfaceSwitching: "include",
        selfBrowserSurface: "exclude",
      };
      if (controller) {
        displayMediaOptions.controller = controller;
      }

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);
      } catch (err: any) {
        console.warn("[MathsyMeet Engine] Advanced getDisplayMedia options failed, retrying with simple audio:true...", err.message);
        const fallbackOptions: any = { video: true, audio: true };
        if (controller) {
          fallbackOptions.controller = controller;
        }
        stream = await navigator.mediaDevices.getDisplayMedia(fallbackOptions);
      }

      const track = stream.getVideoTracks()[0];
      this.localScreenTrack = track;

      // Configure low-latency motion hint to prevent encoder frame queue lag behind live audio
      if ("contentHint" in track) {
        track.contentHint = "motion";
      }

      track.onended = () => {
        this.stopScreenShare();
      };

      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length > 0) {
        const audioTrack = audioTracks[0];
        this.localScreenAudioTrack = audioTrack;
        if ("contentHint" in audioTrack) {
          audioTrack.contentHint = "music";
        }
        audioTrack.onended = () => {
          this.stopScreenAudio();
        };
        console.log("[MathsyMeet Engine] Screen share audio track captured:", audioTrack.id, audioTrack.label);
      } else {
        console.log("[MathsyMeet Engine] Screen share started without tab/system audio");
      }

      const syncStreamId = `screen-sync-${this.currentUserId || "shared"}`;

      if (this.sendTransport) {
        let producer: any;
        try {
          producer = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
          track,
          streamId: syncStreamId,
          encodings: [
            { scaleResolutionDownBy: 2, maxBitrate: 400000, maxFramerate: 10 },
            // No per-layer priority/networkPriority: Chrome throws "unimplemented parameter" for priority on
                // simulcast encodings, which made every screen share fail to publish.
                { scaleResolutionDownBy: 1, maxBitrate: 1500000, maxFramerate: 20 },
          ],
          appData: { mediaType: "screen", source: "screen", syncStreamId }
          });
        } catch (prodErr: any) {
          // Stop the capture too, otherwise the browser keeps showing "sharing" while nobody receives it.
          console.warn("[MathsyMeet Engine] Produce screen error:", prodErr.message);
          stream.getTracks().forEach((t) => t.stop());
          this.localScreenTrack = null;
          this.localScreenAudioTrack = null;
          return null;
        }
        this.producers.set("screen", producer);

        if (this.localScreenAudioTrack) {
          try {
            const audioProducer = await this.sendTransport.produce({
              // Keep the device running when the connection is torn down (socket drop / reconnect): the
              // engine stops tracks itself when the user turns a device off, and re-publishes on rejoin.
              stopTracks: false,
              track: this.localScreenAudioTrack,
              streamId: syncStreamId,
              appData: { mediaType: "screenAudio", source: "screenAudio", syncStreamId }
            });
            this.producers.set("screenAudio", audioProducer);
            console.log("[MathsyMeet Engine] Produced screenAudio track with synchronized streamId:", audioProducer.id, syncStreamId);
          } catch (audioErr: any) {
            console.warn("[MathsyMeet Engine] Produce screen audio error:", audioErr.message);
          }
        }
      }
      return track;
    } catch (e: any) {
      console.error("[MathsyMeet] startScreenShare error:", e.message);
      return null;
    }
  }

  public stopScreenAudio() {
    if (this.localScreenAudioTrack) {
      this.localScreenAudioTrack.stop();
      this.localScreenAudioTrack = null;
    }
    const audioProducer = this.producers.get("screenAudio");
    if (audioProducer) {
      const prodId = audioProducer.id;
      audioProducer.close();
      this.producers.delete("screenAudio");
      this.request("closeProducer", { producerId: prodId }).catch(() => {});
      this.socket?.emit("producerClose", { producerId: prodId });
      console.log("[MathsyMeet Engine] Stopped screen audio producer:", prodId);
    }
  }

  public stopScreenShare() {
    // This also runs for everybody who leaves the class. Only somebody who was sharing has a share
    // to call off: a student's "stopped" used to take the others out of the tutor's shared screen.
    const wasSharing = Boolean(this.localScreenTrack || this.producers.get("screen"));
    if (this.localScreenTrack) {
      this.localScreenTrack.stop();
      this.localScreenTrack = null;
    }
    const producer = this.producers.get("screen");
    if (producer) {
      const prodId = producer.id;
      producer.close();
      this.producers.delete("screen");
      this.request("closeProducer", { producerId: prodId }).catch(() => {});
      this.socket?.emit("producerClose", { producerId: prodId });
    }
    this.stopScreenAudio();
    if (wasSharing) this.broadcastScreenShareState(this.roomId, false, this.isHostUser);
    this.onScreenShareEnded?.();
  }

  public broadcastScreenShareState(roomCode: string, isOpen: boolean, isHost: boolean = true) {
    const payload: ControlMessageEvent = {
      isControl: true,
      controlAction: "SCREENSHARE_STATE",
      roomCode: roomCode || this.roomId,
      isOpen,
      layoutMode: isOpen ? "screenshare" : "grid",
      isHost,
      senderId: this.currentUserId,
      timestamp: Date.now(),
    };
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("screenshare:state", payload);
  }

  public broadcastMuteState(isAudioMuted?: boolean, isVideoMuted?: boolean) {
    const payload = {
      peerId: this.currentUserId,
      userId: this.currentUserId,
      isAudioMuted,
      isVideoMuted,
    };
    this.socket?.emit("peerMuteState", payload);
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "PEER_MUTE_STATE",
      ...payload,
    });
  }

  public sendChatMessage(senderName: string, text: string, isHost = false) {
    const msg: ChatMessage = {
      id: Math.random().toString(36).substring(2, 10),
      senderId: this.currentUserId || this.socket?.id || "local",
      senderName,
      text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      isHost
    };
    if (!this.chatMessages.some((m) => m.id === msg.id)) {
      this.chatMessages.push(msg);
    }
    this.socket?.emit("chatMessage", msg);
  }

  public broadcastChatMessage(msg: ChatMessage) {
    if (!this.chatMessages.some((m) => m.id === msg.id)) {
      this.chatMessages.push(msg);
    }
    this.socket?.emit("chatMessage", msg);
  }

  public emitChatLock(locked: boolean) {
    this.socket?.emit("chatLock", { locked });
  }

  public emitChatPin(message: { text: string; senderName: string } | null) {
    this.socket?.emit("chatPin", { message });
  }

  public broadcastClassEnded() {
    this.chatMessages = [];
    this.socket?.emit("classEnded");
    this.socket?.emit("class:ended");
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "CLASS_ENDED",
    });
  }

  public sendReaction(senderName: string, emoji: string) {
    const reaction: ReactionEvent = {
      id: Math.random().toString(36).substring(2, 10),
      senderName,
      emoji
    };
    this.socket?.emit("reaction", reaction);
    this.socket?.emit("reaction:send", reaction);
    this.onReaction?.(reaction);
  }

  public toggleHandRaise(senderName: string, isRaised: boolean) {
    const payload = { peerId: this.currentUserId, isHandRaised: isRaised, raised: isRaised, name: senderName };
    this.socket?.emit("raiseHand", payload);
    this.socket?.emit("hand:toggle", payload);
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "HAND_RAISE",
      peerId: this.currentUserId,
      userId: this.currentUserId,
      name: senderName,
      isHandRaised: isRaised,
      raised: isRaised,
      roomCode: this.roomId,
      timestamp: Date.now(),
    });
  }

  public requestMic(userId: string, name: string, correlationId?: string) {
    const cId = correlationId || `mic-req-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const payload = {
      type: "REQUEST_UNMUTE",
      correlationId: cId,
      userId,
      name,
      senderId: this.currentUserId,
      roomCode: this.roomId,
      timestamp: Date.now(),
    };
    console.log(`[MicFlow][${cId}] Student emitting requestMic:`, {
      roomCode: this.roomId,
      userId,
      name,
      senderId: this.currentUserId,
      socketConnected: this.socket?.connected,
    });
    this.socket?.emit("unmuteRequest", payload);
    this.socket?.emit("unmute:request", payload);
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "REQUEST_MIC",
      correlationId: cId,
      userId,
      name,
      senderId: this.currentUserId,
      roomCode: this.roomId,
      timestamp: Date.now(),
    });
    return cId;
  }

  public cancelMicRequest(userId: string, correlationId?: string) {
    const cId = correlationId || `mic-cancel-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const payload = {
      isControl: true,
      controlAction: "CANCEL_REQUEST",
      correlationId: cId,
      userId,
      senderId: this.currentUserId,
      roomCode: this.roomId,
      timestamp: Date.now(),
    };
    console.log(`[MicFlow][${cId}] Student emitting cancelMicRequest:`, {
      roomCode: this.roomId,
      userId,
      senderId: this.currentUserId,
    });
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("mic:cancel", payload);
  }

  public respondMicRequest(targetUserId: string, approved: boolean, tutorName: string, correlationId?: string) {
    const cId = correlationId || `mic-resp-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const payload: ControlMessageEvent = {
      isControl: true,
      controlAction: "MIC_RESPONSE",
      correlationId: cId,
      targetUserId,
      userId: targetUserId,
      approved,
      tutorName,
      senderId: this.currentUserId,
      senderRole: "tutor",
      isHost: true,
      roomCode: this.roomId,
      timestamp: Date.now(),
    };
    console.log(`[MicFlow][${cId}] Tutor emitting respondMicRequest:`, {
      roomCode: this.roomId,
      targetUserId,
      approved,
      tutorName,
      senderId: this.currentUserId,
    });
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("mic:response", payload);
    this.socket?.emit("unmuteResponse", payload);
  }

  public forceMuteParticipant(targetUserId: string) {
    const payload: ControlMessageEvent = {
      isControl: true,
      controlAction: "FORCE_MUTE",
      targetUserId,
      all: false,
      senderId: this.currentUserId,
      senderRole: "tutor",
      isHost: true,
      roomCode: this.roomId,
      timestamp: Date.now(),
    };
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("peerMuteForce", payload);
    this.socket?.emit("peerMuteState", { peerId: targetUserId, muted: true, forced: true });
  }

  public forceMuteAll() {
    const payload: ControlMessageEvent = {
      isControl: true,
      controlAction: "FORCE_MUTE",
      all: true,
      senderId: this.currentUserId,
      senderRole: "tutor",
      isHost: true,
      roomCode: this.roomId,
      timestamp: Date.now(),
    };
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("peerMuteForce", payload);
    this.socket?.emit("forceMuteAll");
  }

  public broadcastWhiteboard(data: any) {
    if (data?.snapshot) {
      this.whiteboardSnapshot = data.snapshot;
    }
    // Sent once on the whiteboard channel; the media server relays it to the room. (It used to go out on
    // four channels, and the server relayed most of them twice, so peers got ~6 copies of every update.)
    const wbId = data?.wbId || `${this.currentUserId || "local"}:${Date.now().toString(36)}:${++this.whiteboardSeq}`;
    this.socket?.emit("whiteboardDraw", { ...data, wbId });
  }

  private whiteboardSeq = 0;
  private recentWhiteboardIds = new Set<string>();

  /** True when this update was already delivered (the server can relay one update on two events). */
  private isDuplicateWhiteboardUpdate(data: any): boolean {
    const id = data?.wbId;
    if (!id) return false;
    if (this.recentWhiteboardIds.has(id)) return true;
    this.recentWhiteboardIds.add(id);
    if (this.recentWhiteboardIds.size > 500) {
      const oldest = this.recentWhiteboardIds.values().next().value;
      if (oldest !== undefined) this.recentWhiteboardIds.delete(oldest);
    }
    return false;
  }

  public broadcastWhiteboardState(roomCode: string, isOpen: boolean, isHost: boolean = true) {
    const payload: ControlMessageEvent = {
      isControl: true,
      controlAction: "WHITEBOARD_STATE",
      roomCode,
      isOpen,
      layoutMode: isOpen ? "whiteboard" : "grid",
      isHost,
      senderId: this.currentUserId,
      timestamp: Date.now(),
    };
    this.socket?.emit("chatMessage", payload);
    this.socket?.emit("whiteboard:state", payload);
  }

  public toggleWhiteboardDrawing(allowed: boolean) {
    this.letStudentsDraw = allowed;
    this.socket?.emit("whiteboard:toggleDrawing", { allowed });
  }

  /** Student asks the tutor for permission to draw. */
  public requestDrawing() {
    this.socket?.emit("whiteboard:requestDraw");
  }

  /** Tutor allows or stops one student's drawing. */
  public setStudentDrawing(peerId: string, allowed: boolean) {
    this.socket?.emit("whiteboard:setStudentDraw", { peerId, allowed });
  }

  public forceMuteStudent(studentId: string) {
    this.socket?.emit("forceMute", { studentId });
  }

  public expelStudent(studentId: string, reason?: string) {
    this.socket?.emit("expelStudent", { studentId, reason });
  }

  public lowerStudentHand(studentId?: string) {
    this.socket?.emit("hand:lower", { studentId });
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "HAND_LOWER",
      targetUserId: studentId,
      studentId,
      roomCode: this.roomId,
      timestamp: Date.now(),
      isHost: true,
    });
  }

  public lowerAllHands() {
    this.socket?.emit("hand:lowerAll");
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "HAND_LOWER",
      targetUserId: "all",
      all: true,
      roomCode: this.roomId,
      timestamp: Date.now(),
      isHost: true,
    });
  }

  public setChatLock(locked: boolean) {
    this.isChatLocked = locked;
    this.socket?.emit("chatLock", { locked });
  }

  public setChatPin(message: any) {
    this.pinnedMessage = message;
    this.socket?.emit("chatPin", { message });
  }

  public requestCameraOff(reason?: string) {
    this.socket?.emit("cameraOffRequest", { reason });
  }

  public respondCameraOff(studentId: string, approved: boolean) {
    this.socket?.emit("cameraOffResponse", { studentId, approved });
  }

  public createPoll(question: string, options: string[], creatorName: string) {
    const newPoll: Poll = {
      id: "poll_" + Date.now(),
      question,
      options: options.map((opt, i) => ({ id: `opt_${i}`, text: opt, votes: 0 })),
      creatorName,
      isActive: true,
      totalVotes: 0
    };
    this.activePolls.unshift(newPoll);
    this.socket?.emit("pollUpdate", this.activePolls);
    this.socket?.emit("poll:create", newPoll);
    this.onPollsChange?.(this.activePolls);
  }

  public votePoll(pollId: string, optionId: string) {
    const poll = this.activePolls.find(p => p.id === pollId);
    if (!poll || poll.userVotedId) return;

    poll.userVotedId = optionId;
    const opt = poll.options.find(o => o.id === optionId);
    if (opt) {
      opt.votes += 1;
      poll.totalVotes += 1;
    }
    this.socket?.emit("pollUpdate", this.activePolls);
    this.socket?.emit("poll:vote", { pollId, optionId });
    this.onPollsChange?.(this.activePolls);
  }

  public emitSignal(event: string, payload: any, ack?: (res: any) => void): void {
    if (this.socket) {
      if (ack) {
        this.socket.emit(event, payload, ack);
      } else {
        this.socket.emit(event, payload);
      }
    }
  }

  public onSignal(event: string, callback: (payload: any) => void): () => void {
    if (this.socket) {
      this.socket.off(event, callback);
      this.socket.on(event, callback);
    }
    return () => {
      this.socket?.off(event, callback);
    };
  }

  /**
   * Broadcasts an immediate departure signal to the room across multiple signaling channels.
   * Ensures instant elimination of participant tiles on peers' screens before the socket terminates.
   */
  public leaveRoom() {
    try {
      const leavePayload: ControlMessageEvent = {
        isControl: true,
        controlAction: "PEER_LEFT",
        peerId: this.socket?.id,
        userId: this.currentUserId,
        name: this.myName || (this.isHostUser ? "Tutor" : "Student"),
        roomCode: this.roomId,
        senderId: this.currentUserId,
        timestamp: Date.now(),
      };
      if (this.socket && this.socket.connected) {
        this.socket.emit("chatMessage", leavePayload);
        this.socket.emit("peerLeft", {
          peerId: this.socket.id,
          id: this.currentUserId,
          userId: this.currentUserId,
          name: leavePayload.name,
        });
        this.socket.emit("peer-left", {
          peerId: this.socket.id,
          id: this.currentUserId,
          userId: this.currentUserId,
        });
        this.socket.emit("peer:left", {
          peerId: this.socket.id,
          userId: this.currentUserId,
        });
        this.socket.emit("leaveRoom", {
          roomId: this.roomId,
          peerId: this.socket.id,
          userId: this.currentUserId,
        });
      }
    } catch (e) {
      console.warn("[MathsyMeet Engine] leaveRoom emit note:", e);
    }
  }

  public disconnect() {
    this.connectGeneration++;
    clearTimeout(this.authRetryTimer);
    this.authRetryTimer = null;
    this.consumingProducers.clear();
    for (const t of this.iceRestartTimers.values()) clearTimeout(t);
    for (const t of this.pendingPeerLeftTimers.values()) clearTimeout(t);
    this.pendingPeerLeftTimers.clear();
    this.iceRestartTimers.clear();
    this.iceRestartAttempts.clear();
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.netStatsInterval) {
      clearInterval(this.netStatsInterval);
      this.netStatsInterval = null;
    }
    if (typeof window !== "undefined") window.removeEventListener("online", this.onBrowserOnline);
    if (this.livenessWatchdogInterval) {
      clearInterval(this.livenessWatchdogInterval);
      this.livenessWatchdogInterval = null;
    }
    this.peerLastSeen.clear();

    if (!this.replacedByNewerSession) {
      // (When a newer connection of this same identity took over, there is nobody to say goodbye for:
      // a "left" message now would be about the person who is still in the class.)
      try {
        this.leaveRoom();
      } catch {}
    }
    this.disableAudio();
    this.disableVideo();
    this.stopScreenShare();
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      // Allow brief 150ms buffer flush so outbound PEER_LEFT/leave packets exit before socket termination
      setTimeout(() => {
        try {
          sock.disconnect();
          sock.close();
        } catch {}
      }, 150);
    }
    this.participants.clear();
    this.producers.clear();
    this.consumers.clear();
  }

  private notifyParticipants() {
    this.onParticipantsChange?.(Array.from(this.participants.values()));
  }

  private setNetQuality(q: NetQuality) {
    if (this.netQuality === q) return;
    this.netQuality = q;
    this.onNetQualityChange?.(q);
  }

  /** Reads round-trip time and packet loss from the media connections and grades them. */
  private async measureNetQuality() {
    if (!this.socket?.connected || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      return this.setNetQuality("offline");
    }
    let rtt = 0;
    let lost = 0;
    let received = 0;
    let remoteLossFraction = 0;
    for (const transport of [this.recvTransport, this.sendTransport]) {
      if (!transport || transport.closed) continue;
      try {
        const stats: RTCStatsReport = await transport.getStats();
        stats.forEach((r: any) => {
          if (r.type === "candidate-pair" && r.nominated && typeof r.currentRoundTripTime === "number") {
            rtt = Math.max(rtt, r.currentRoundTripTime);
          } else if (r.type === "inbound-rtp") {
            lost += r.packetsLost || 0;
            received += r.packetsReceived || 0;
          } else if (r.type === "remote-inbound-rtp" && typeof r.fractionLost === "number") {
            remoteLossFraction = Math.max(remoteLossFraction, r.fractionLost);
          }
        });
      } catch {}
    }
    // Loss over the last interval only.
    const dLost = Math.max(0, lost - this.lastInbound.lost);
    const dRecv = Math.max(0, received - this.lastInbound.received);
    this.lastInbound = { lost, received };
    const loss = Math.max(dLost + dRecv > 0 ? dLost / (dLost + dRecv) : 0, remoteLossFraction);
    this.setNetQuality(rtt > 0.4 || loss > 0.08 ? "poor" : rtt > 0.2 || loss > 0.03 ? "fair" : "good");
  }

  public async pauseConsumer(consumerId: string) {
    const consumer = this.consumers.get(consumerId);
    if (consumer && !consumer.paused) {
      try {
        consumer.pause();
        await this.request("pauseConsumer", { consumerId });
      } catch (e: any) {
        console.warn("[MathsyMeet Engine] pauseConsumer error:", e.message);
      }
    }
  }

  public async resumeConsumer(consumerId: string) {
    const consumer = this.consumers.get(consumerId);
    if (consumer && consumer.paused) {
      try {
        await this.request("resumeConsumer", { consumerId });
        consumer.resume();
      } catch (e: any) {
        console.warn("[MathsyMeet Engine] resumeConsumer error:", e.message);
      }
    }
  }

  public async setPreferredLayers(consumerId: string, spatialLayer: number, temporalLayer?: number) {
    try {
      await this.request("setConsumerPreferredLayers", { consumerId, spatialLayer, temporalLayer });
    } catch (e: any) {
      console.warn("[MathsyMeet Engine] setPreferredLayers error:", e.message);
    }
  }

  public setAudioOnlyMode(enabled: boolean) {
    this.isAudioOnlyMode = enabled;
    for (const [id, consumer] of this.consumers.entries()) {
      if (consumer.kind === "video" && consumer.appData?.mediaType !== "screen") {
        if (enabled) {
          this.pauseConsumer(id);
        } else {
          this.resumeConsumer(id);
        }
      }
    }
  }

  public allowStudentCamera(peerId: string) {
    this.socket?.emit("camera:allow", { peerId });
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "CAMERA_RESPONSE",
      peerId,
      allowed: true,
      timestamp: Date.now()
    });
  }

  public revokeStudentCamera(peerId: string) {
    this.socket?.emit("camera:revoke", { peerId });
    this.socket?.emit("chatMessage", {
      isControl: true,
      controlAction: "FORCE_CAMERA_OFF",
      peerId,
      timestamp: Date.now()
    });
  }

  public getConsumerForTrack(trackId: string): string | undefined {
    for (const [id, consumer] of this.consumers.entries()) {
      if (consumer.track.id === trackId) {
        return id;
      }
    }
    return undefined;
  }

  private request(type: string, data = {}): Promise<any> {
    return new Promise((resolve) => {
      if (!this.socket) return resolve(null);
      this.socket.emit(type, data, (response: any) => {
        resolve(response);
      });
    });
  }
}
