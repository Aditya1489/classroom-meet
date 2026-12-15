export interface RoomRoleResponse {
  exists: boolean;
  isOwner: boolean;
  isDemo?: boolean;
  remainingSec?: number;
}

export interface DemoRoomResponse {
  code: string;
  token: string;
  hostUserId: string;
  isDemo: boolean;
  maxDurationMinutes: number;
  maxParticipants: number;
}

const getServerUrl = (): string => {
  const envMediasoupUrl = import.meta.env.VITE_MEDIASOUP_SERVER_URL || "";
  const envApiBase = import.meta.env.VITE_API_BASE_URL || "";
  let derivedFromApi = "";
  try {
    if (envApiBase) {
      derivedFromApi = new URL(
        envApiBase,
        typeof window !== "undefined" && window.location ? window.location.origin : "http://localhost:5001"
      ).origin;
    }
  } catch {}

  const url =
    envMediasoupUrl ||
    derivedFromApi ||
    (typeof window !== "undefined" && window.location ? window.location.origin : "");
  return url.replace(/\/$/, "");
};

/**
 * Creates a new meeting room on the server.
 * Requires a verified Supabase session access token.
 */
export async function createRoom(accessToken: string): Promise<{ code: string }> {
  const serverUrl = getServerUrl();
  if (!serverUrl) {
    throw new Error("Server not configured: VITE_MEDIASOUP_SERVER_URL is missing.");
  }

  const res = await fetch(`${serverUrl}/api/rooms`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken.trim()}`,
    },
  });

  if (!res.ok) {
    let errorMsg = `Failed to create meeting room (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) errorMsg = data.error;
    } catch {}
    throw new Error(errorMsg);
  }

  return res.json();
}

/**
 * Queries the role for the caller in a given room.
 * Returns { exists, isOwner }.
 */
export async function getRoomRole(code: string, accessToken?: string): Promise<RoomRoleResponse> {
  const serverUrl = getServerUrl();
  if (!serverUrl) {
    return { exists: false, isOwner: false };
  }

  const headers: Record<string, string> = {};
  if (accessToken && accessToken.trim().length > 0) {
    headers["Authorization"] = `Bearer ${accessToken.trim()}`;
  }

  try {
    const res = await fetch(`${serverUrl}/api/rooms/${encodeURIComponent(code)}/role`, {
      headers,
    });

    if (!res.ok) {
      return { exists: false, isOwner: false };
    }

    return res.json();
  } catch {
    return { exists: false, isOwner: false };
  }
}


/**
 * Asks the media server about a demo room: does it exist, how much of its 30 minutes is left, and is
 * the caller (shown by the demo host token) the one who started it.
 * Returns null when the server could not be asked (a network hiccup, or a media server that does not
 * have this endpoint yet), so that is not mistaken for "no such demo".
 *
 * The address matters: on the live server /api/rooms/* is routed to the backend, which has no record of
 * demo rooms and would answer "does not exist". /api/demo-room/* reaches the media server.
 */
export async function getDemoRoomStatus(code: string, hostToken?: string): Promise<RoomRoleResponse | null> {
  const serverUrl = getServerUrl();
  if (!serverUrl) return null;
  try {
    const res = await fetch(`${serverUrl}/api/demo-room/${encodeURIComponent(code)}`, {
      headers: hostToken ? { Authorization: `Bearer ${hostToken}` } : {},
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data.exists === "boolean" ? (data as RoomRoleResponse) : null;
  } catch {
    return null;
  }
}


/**
 * Creates an instant 30-minute demo room on the server (max 5 participants).
 * Rate-limited per IP, does not require Google sign-in.
 */
export async function createDemoRoom(): Promise<DemoRoomResponse> {
  const serverUrl = getServerUrl();
  if (!serverUrl) {
    throw new Error("Server not configured: VITE_MEDIASOUP_SERVER_URL is missing.");
  }

  const res = await fetch(`${serverUrl}/api/demo-room`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });

  if (!res.ok) {
    let errorMsg = `Failed to create demo room (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) errorMsg = data.error;
    } catch {}
    throw new Error(errorMsg);
  }

  return res.json();
}
