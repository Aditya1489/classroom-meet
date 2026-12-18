import { Router, Request, Response } from "express";
import crypto from "crypto";
import { query } from "../db";
import { requireAuth, authMiddleware } from "./auth";
import { getChatCollection, getSessionsCollection } from "../db/mongo";
import {
  invalidateRoomCache,
  authorizeRoomAccess,
  isClassTutor,
  mayManageExistingClass,
  ownerSnapshot,
  ownerUnchangedSql,
  CLASS_METADATA_OBJECT_SQL,
  freshSessionMetadataSql,
} from "../middleware/roomAuth";
import { isUuid } from "../services/validation";
import { issueParticipantToken } from "../services/participantTokenService";
import { createRateLimiter, InMemorySlidingWindowStore } from "../middleware/rateLimiter";

export const roomsRouter = Router();

export const knockRateLimitStore = new InMemorySlidingWindowStore();

/** Limits admission requests per signed-in user (falls back to IP) to stop waiting-list flooding. */
export const knockRateLimiter = createRateLimiter({
  windowMs: 60000,
  max: 20,
  store: knockRateLimitStore,
  keyGenerator: (req) => `knock:${(req as any).user?.id || req.ip || "unknown"}`,
  errorCode: "KNOCK_RATE_LIMIT_EXCEEDED",
  errorMessage: "Too many requests to join. Please wait a moment and try again.",
});

/**
 * Generate a cryptographically secure random room code (e.g. ptq-rtvq-rox)
 */
function generateSecureRoomCode(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz";
  const getChunk = (len: number) => {
    const bytes = crypto.randomBytes(len);
    let str = "";
    for (let i = 0; i < len; i++) {
      str += chars[bytes[i] % chars.length];
    }
    return str;
  };
  return `${getChunk(3)}-${getChunk(4)}-${getChunk(3)}`;
}

function sanitizeCode(code: any): string {
  return String(Array.isArray(code) ? code[0] : (code || "")).trim().toLowerCase();
}

/**
 * Checks whether the given user is the authoritative host/owner of the room.
 */
export function isUserRoomHost(room: any, user: any): boolean {
  if (!room || !user) return false;
  const userId = user.id;
  if (user.role === "admin") {
    return true;
  }
  // A class token is host only of the one class, in the one organization, it was issued for; its person id
  // is chosen by that organization, so it is never compared with the class's tutor account.
  if (user.isParticipantToken) {
    return isClassTutor(room, user);
  }
  if (room.tutor_id && String(room.tutor_id) === String(userId)) {
    return true;
  }
  if (room.metadata?.tutor_id && String(room.metadata?.tutor_id) === String(userId)) {
    return true;
  }
  return false;
}

/**
 * GET /api/rooms/:roomCode/role
 * Returns { exists: boolean, isOwner: boolean, tutorId?: string, isActive?: boolean }
 */
roomsRouter.get("/:roomCode/role", authMiddleware, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;

    const roomRes = await query(
      "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, started_at, organization_id FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    const schedRes = await query(
      "SELECT id, room_code, title, tutor_id, status FROM class_schedules WHERE room_code = $1",
      [sanitizedCode]
    );

    if (roomRes.rows.length === 0 && schedRes.rows.length === 0) {
      return res.json({ exists: false, isOwner: false });
    }

    const room = roomRes.rows[0] || null;
    const sched = schedRes.rows[0] || null;

    let isOwner = false;
    if (user) {
      if (user.role === "admin") {
        isOwner = true;
      } else if (room && isUserRoomHost(room, user)) {
        isOwner = true;
      } else if (sched && !user.isParticipantToken && String(sched.tutor_id) === String(user.id)) {
        isOwner = true;
      }
    }

    const tutorId = room?.tutor_id || sched?.tutor_id;
    const tutorName = room?.tutor_name || "Tutor";
    const isActive = Boolean(room?.is_active);

    return res.json({
      exists: true,
      isOwner,
      tutorId,
      tutorName,
      isActive,
      isScheduled: Boolean(sched),
    });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to get room role", details: err.message });
  }
});

/**
 * GET /api/rooms/:roomCode
 * Retrieves room status and metadata.
 * Returns 404 if the room does not exist or has ended.
 */
roomsRouter.get("/:roomCode", async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);

    let result = await query(
      `SELECT id, room_code, title, tutor_id, tutor_name, is_active, is_live_streaming, metadata, started_at, ended_at, created_at 
       FROM live_classes 
       WHERE room_code = $1`,
      [sanitizedCode]
    );

    if (result.rows.length === 0) {
      const sched = await query(
        `SELECT id, room_code, title, tutor_id, scheduled_at, duration_minutes, status, created_at
         FROM class_schedules
         WHERE room_code = $1`,
        [sanitizedCode]
      );
      if (sched.rows.length === 0) {
        return res.status(404).json({ error: "Room not found", room: null });
      }
      const s = sched.rows[0];
      return res.json({
        room: {
          id: s.id,
          room_code: s.room_code,
          title: s.title,
          tutor_id: s.tutor_id,
          is_active: false,
          isScheduled: true,
          status: s.status,
          scheduled_at: s.scheduled_at,
          duration_minutes: s.duration_minutes,
        },
      });
    }

    const room = result.rows[0];
    if (!room.is_active) {
      if (room.ended_at) {
        return res.status(404).json({
          error: "Class has ended",
          room: {
            id: room.id,
            room_code: room.room_code,
            title: room.title,
            tutor_id: room.tutor_id,
            tutor_name: room.tutor_name,
            is_active: false,
            ended_at: room.ended_at,
          },
          isEnded: true,
        });
      }

      // Scheduled or unstarted room waiting for tutor
      return res.json({
        room: {
          ...room,
          is_active: false,
          isWaitingForHost: true,
        },
      });
    }

    return res.json({ room });
  } catch (err: any) {
    console.error("[Rooms GET Error]:", err.message);
    return res.status(500).json({ error: "Failed to get room", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/reactivate
 * Allows authenticated tutor/host to reopen an ended or reaped class they own.
 */
roomsRouter.post("/:roomCode/reactivate", requireAuth, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!user || user.role !== "tutor") {
      return res.status(403).json({ error: "Only tutors are authorized to reactivate meetings", code: "FORBIDDEN" });
    }

    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);

    const roomSelect =
      "SELECT id, room_code, title, tutor_id, tutor_name, organization_id, metadata, is_active FROM live_classes WHERE room_code = $1;";
    const roomRes = await query(roomSelect, [sanitizedCode]);

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: "Room not found", code: "ROOM_NOT_FOUND" });
    }

    let room = roomRes.rows[0];
    const notOwner = () =>
      res.status(403).json({ error: "Unauthorized: Only the room tutor or host organization can reactivate this meeting", code: "NOT_ROOM_OWNER" });
    if (!mayManageExistingClass(room, user)) {
      return notOwner();
    }

    const newSessionId = crypto.randomUUID();
    // Only a Mathsy account becomes the class's tutor; a partner's host token is not an account here.
    const accountId = !user.isParticipantToken && isUuid(String(user.id || "")) ? String(user.id) : null;
    // An ended class reopens as a new session: chat unlocked, nothing pinned, whiteboard closed; its own
    // settings are kept. A class that is still running (the host coming back in through the lobby) keeps
    // its chat lock, pin and whiteboard as they are. The change applies only if nobody changed the class's
    // owner since the check above; if someone did, decide once more on the class as it is now.
    let updateRes: any = null;
    for (let attempt = 0; attempt < 2 && !updateRes?.rows.length; attempt++) {
      if (attempt > 0) {
        room = (await query(roomSelect, [sanitizedCode])).rows[0];
        if (!room) {
          return res.status(404).json({ error: "Room not found", code: "ROOM_NOT_FOUND" });
        }
        if (!mayManageExistingClass(room, user)) {
          return notOwner();
        }
      }
      updateRes = await query(
        `UPDATE live_classes
         SET is_active = TRUE, ended_at = NULL, started_at = NOW(),
             tutor_id = COALESCE(tutor_id, $3),
             tutor_name = COALESCE(tutor_name, $4),
             metadata = CASE
               WHEN is_active THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{session_id}', to_jsonb($2::text))
               ELSE ${freshSessionMetadataSql(2)}
             END
         WHERE id = $1
           AND ${ownerUnchangedSql(5)}
         RETURNING id, room_code, title, tutor_id, tutor_name, is_active, metadata;`,
        [room.id, newSessionId, accountId, user.full_name || user.name || "Tutor", ...ownerSnapshot(room)]
      );
    }
    if (!updateRes?.rows.length) {
      return res.status(409).json({ error: "This class changed while it was being reopened. Please try again.", code: "ROOM_CHANGED" });
    }

    // Invalidate stale admitted knocks and aged pending knocks from prior sessions so new session requires fresh admission.
    // Preserve fresh pending knocks (created within last 15 minutes) from students waiting in lobby.
    await query(
      `UPDATE room_knocks 
       SET status = 'cancelled' 
       WHERE room_code = $1 
         AND (status = 'admitted' OR (status = 'pending' AND created_at < NOW() - INTERVAL '15 minutes'));`,
      [sanitizedCode]
    );

    // Prune prior participant attendance from previous sessions
    await query(
      "UPDATE room_participants SET left_at = NOW() WHERE room_code = $1 AND left_at IS NULL;",
      [sanitizedCode]
    );

    // Initialize/sync active session in MongoDB
    const sessionsCol = getSessionsCollection();
    if (sessionsCol) {
      const now = new Date();
      await sessionsCol.updateOne(
        { sessionId: newSessionId },
        {
          $set: {
            sessionId: newSessionId,
            roomCode: sanitizedCode,
            tutorId: user.id,
            status: "active",
            isChatLocked: false,
            pinnedMessage: null,
            startedAt: now,
            endedAt: null,
          },
        },
        { upsert: true }
      );
    }

    return res.json({ success: true, room: updateRes.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to reactivate room", details: err.message });
  }
});

/**
 * POST /api/rooms
 * Creates or updates a room.
 * Strictly requires authentication and tutor role. Room ownership is strictly enforced.
 */
roomsRouter.post("/", requireAuth, async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!user || user.role !== "tutor") {
      return res.status(403).json({ error: "Only tutors are authorized to create or host meetings" });
    }

    const { title, is_active = true, is_live_streaming = false, metadata = {} } = req.body;
    const reqCode = req.body.room_code || req.body.roomCode;

    const finalRoomCode = (reqCode && typeof reqCode === "string" && reqCode.trim().length > 0)
      ? reqCode.trim().toLowerCase()
      : generateSecureRoomCode();

    if (!/^[a-z0-9-_]{3,50}$/.test(finalRoomCode)) {
      return res.status(400).json({
        error: "Invalid roomCode format. Must be 3-50 characters of lowercase letters, numbers, hyphens, or underscores.",
        code: "INVALID_ROOM_CODE_FORMAT",
      });
    }

    // A class token is issued for one class; it cannot open or create any other.
    if (user.isParticipantToken && String(user.room_code || "").trim().toLowerCase() !== finalRoomCode) {
      return res.status(403).json({ error: "Unauthorized: this class token is for another class", code: "TOKEN_ROOM_MISMATCH" });
    }

    const roomTitle = (title && typeof title === "string" && title.trim().length > 0)
      ? title.trim()
      : `Class ${finalRoomCode}`;

    // Verify ownership if room already exists
    const roomSelect = "SELECT id, room_code, tutor_id, organization_id, metadata, is_active FROM live_classes WHERE room_code = $1";
    let existingRoom = (await query(roomSelect, [finalRoomCode])).rows[0] || null;
    const notOwner = () => res.status(403).json({ error: "Unauthorized: only the room owner can update this meeting" });

    if (existingRoom && !mayManageExistingClass(existingRoom, user)) {
      return notOwner();
    }
    // A class token is issued for a class its organization has already made; it does not make classes.
    const noSuchClass = () =>
      res.status(404).json({ error: "This class does not exist. A class link can only open the class it was made for.", code: "ROOM_NOT_FOUND" });
    if (!existingRoom && user.isParticipantToken) {
      return noSuchClass();
    }

    // Verify ownership if class schedule exists
    const schedRes = await query(
      "SELECT id, tutor_id FROM class_schedules WHERE room_code = $1",
      [finalRoomCode]
    );
    if (schedRes.rows.length > 0) {
      const sched = schedRes.rows[0];
      if (sched.tutor_id && String(sched.tutor_id) !== String(user.id) && user.role !== "admin") {
        return res.status(403).json({ error: "Unauthorized: only the host who scheduled this meeting can launch it" });
      }
    }

    // Only a Mathsy account is written down as the tutor (and its name refreshed). The person id in a class
    // token is chosen by whoever issued it; it must never create or rename an account.
    const isTutorUUID =
      !user.isParticipantToken &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(user.id));
    let validTutorId: string | null = null;

    if (isTutorUUID) {
      // Ensure user exists in users table to satisfy foreign key constraint
      try {
        await query(
          `INSERT INTO users (id, email, full_name, role, auth_provider)
           VALUES ($1, $2, $3, 'tutor', 'google')
           ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name;`,
          [user.id, user.email || `${user.id}@mathsy.in`, user.full_name || user.name || "Tutor"]
        );
        validTutorId = user.id;
      } catch (uErr) {
        // Fallback
      }
    }

    const sessionId = crypto.randomUUID();
    // Keys the request may set. Who the class's tutor is, and where the class came from (stamped by the
    // partner API when it made the class), are not the opener's to choose.
    const requestMeta: Record<string, any> =
      typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? { ...metadata } : {};
    delete requestMeta.tutor_id;
    delete requestMeta.environment;
    delete requestMeta.created_via;
    // A fresh session: chat unlocked, nothing pinned, whiteboard closed. Only a Mathsy account is written
    // down as the class's tutor; the person id in a class token is chosen by whoever issued it.
    const metaObj = {
      ...requestMeta,
      ...(isTutorUUID ? { tutor_id: user.id } : {}),
      session_id: sessionId,
      is_chat_locked: false,
      pinned_message: null,
      is_whiteboard_open: false,
    };

    const returning = "RETURNING id, room_code, title, tutor_id, tutor_name, is_active, is_live_streaming, metadata, created_at";
    const tutorName = user.full_name || user.name || "Tutor";
    let savedRoom: any = null;
    // Save, changing only the class that was checked, and only if nobody changed its owner or organization
    // since (or made a class with this code meanwhile). If someone did, decide once more on the class as it
    // is now - a student's join can make the row of a scheduled class at the very moment its tutor opens it.
    for (let attempt = 0; attempt < 2 && !savedRoom; attempt++) {
      if (attempt > 0) {
        existingRoom = (await query(roomSelect, [finalRoomCode])).rows[0] || null;
        if (existingRoom && !mayManageExistingClass(existingRoom, user)) {
          return notOwner();
        }
        if (!existingRoom && user.isParticipantToken) {
          return noSuchClass();
        }
      }
      if (existingRoom) {
        // The class's own metadata (a partner's settings, for one) is kept; the request's keys go on top.
        const updated = await query(
          `UPDATE live_classes SET
             title = $2,
             tutor_id = COALESCE(tutor_id, $3::uuid),
             tutor_name = COALESCE(tutor_name, $4),
             is_active = $5::boolean,
             ended_at = CASE WHEN $5::boolean THEN NULL ELSE ended_at END,
             started_at = CASE WHEN $5::boolean AND is_active = FALSE THEN NOW() ELSE started_at END,
             is_live_streaming = $6::boolean,
             metadata = ${CLASS_METADATA_OBJECT_SQL} || $7::jsonb
           WHERE id = $1
             AND ${ownerUnchangedSql(8)}
           ${returning};`,
          [
            existingRoom.id,
            roomTitle,
            validTutorId,
            tutorName,
            is_active,
            is_live_streaming,
            JSON.stringify(metaObj),
            ...ownerSnapshot(existingRoom),
          ]
        );
        savedRoom = updated.rows[0] || null;
      } else {
        // A new class. If someone else made a class with this code a moment ago, theirs stays as it is.
        const inserted = await query(
          `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, is_live_streaming, metadata, started_at, ended_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NULL)
           ON CONFLICT (room_code) DO NOTHING
           ${returning};`,
          [finalRoomCode, roomTitle, validTutorId, tutorName, is_active, is_live_streaming, JSON.stringify(metaObj)]
        );
        savedRoom = inserted.rows[0] || null;
      }
    }
    if (!savedRoom) {
      return res.status(409).json({ error: "This class changed while it was being opened. Please try again.", code: "ROOM_CHANGED" });
    }

    // Initialize active session in MongoDB
    const sessionsCol = getSessionsCollection();
    if (sessionsCol) {
      const now = new Date();
      await sessionsCol.updateOne(
        { sessionId },
        {
          $set: {
            sessionId,
            roomCode: finalRoomCode,
            tutorId: user.id,
            status: "active",
            isChatLocked: false,
            pinnedMessage: null,
            startedAt: now,
            lastActivityAt: now,
            expireAt: new Date(now.getTime() + 24 * 3600 * 1000), // 24h fallback
          },
        },
        { upsert: true }
      );
    }

    return res.json({ room: { ...savedRoom, sessionId } });
  } catch (err: any) {
    console.error("[Rooms Upsert Error]:", err.message);
    return res.status(500).json({ error: "Failed to upsert room", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/participants
 * Records participant entry into classroom.
 * Strictly requires authentication; derives user identity and role server-side.
 * Rejects nonexistent or inactive rooms with 404 (NEVER auto-creates room records).
 */
roomsRouter.post("/:roomCode/participants", requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const user = (req as any).user;
    const { camera_allowed = false } = req.body;

    const sanitizedCode = sanitizeCode(roomCode);

    // 1. Verify that the room exists and is active
    let roomRes = await query(
      "SELECT id, room_code, title, tutor_id, metadata, is_active, organization_id, started_at FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    let room = roomRes.rows[0];

    // If not in live_classes, check class_schedules
    if (!room) {
      const sched = await query(
        "SELECT id, room_code, title, tutor_id, scheduled_at, duration_minutes, status FROM class_schedules WHERE room_code = $1",
        [sanitizedCode]
      );
      if (sched.rows.length > 0) {
        const s = sched.rows[0];
        await query(
          `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, metadata)
           VALUES ($1, $2, $3, 'Tutor', FALSE, $4)
           ON CONFLICT (room_code) DO NOTHING;`,
          [sanitizedCode, s.title, s.tutor_id, JSON.stringify({ isScheduled: true, scheduledAt: s.scheduled_at })]
        );
        roomRes = await query(
          "SELECT id, room_code, title, tutor_id, metadata, is_active, organization_id, started_at FROM live_classes WHERE room_code = $1",
          [sanitizedCode]
        );
        room = roomRes.rows[0];
      }
    }

    if (!room) {
      return res.status(404).json({ error: "Room not found or class has ended" });
    }

    // A class token joins only the class, in the organization, it was issued for. Checked before anything
    // else, so a token for another class cannot start this one.
    if (user.isParticipantToken) {
      if (String(user.room_code || "").trim().toLowerCase() !== sanitizedCode) {
        return res.status(403).json({ error: "Participant token is not valid for this room" });
      }
      if (user.tenant_id && room.organization_id && user.tenant_id !== room.organization_id) {
        return res.status(403).json({ error: "Participant token tenant does not match room tenant" });
      }
    }

    // Determine host status. A scheduled class's tutor is an account; a class token's person id is chosen
    // by the organization that issued it, so it is never matched against the schedule.
    let isHost = isUserRoomHost(room, user);
    if (!isHost && user && !user.isParticipantToken) {
      const sched = await query("SELECT tutor_id FROM class_schedules WHERE room_code = $1", [sanitizedCode]);
      if (sched.rows.length > 0 && String(sched.rows[0].tutor_id) === String(user.id)) {
        isHost = true;
      }
    }

    // Auto-activate inactive room when host joins
    if (!room.is_active) {
      if (isHost) {
        await query(
          `UPDATE live_classes 
           SET is_active = TRUE, started_at = NOW(), ended_at = NULL 
           WHERE room_code = $1;`,
          [sanitizedCode]
        );
        await query(
          `UPDATE class_schedules 
           SET status = 'in_progress' 
           WHERE room_code = $1 AND status = 'scheduled';`,
          [sanitizedCode]
        );
        room.is_active = true;
        room.started_at = new Date();
      } else {
        return res.status(403).json({
          error: "Class has not started yet. Please wait for the host to start the call.",
          code: "CLASS_NOT_STARTED",
        });
      }
    }

    // 2. Identity and Role derivation:
    // Derives user_id and display_name strictly from the verified session, never trusting client parameters.
    const userId = user.id;
    const displayName = user.full_name || "Participant";

    // 3. Trustworthy Host check:
    // A user is ONLY a tutor/host if their verified user ID matches the room's tutor_id,
    // or if they present a verified participant token with role: tutor and isHost: true.
    // Client-supplied role and display names containing 'tutor' or 'host' confer ZERO privileges.

    const role: "tutor" | "student" = isHost ? "tutor" : "student";
    const isUserUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(userId));

    // 3b. Google Meet Host Admission Gate:
    // Non-hosts cannot join until the room host has explicitly admitted them during the active session.
    if (!isHost) {
      const admissionRes = await query(
        `SELECT id, status FROM room_knocks 
         WHERE room_code = $1 
           AND (
             ($2::uuid IS NOT NULL AND user_id = $2::uuid) OR 
             ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text))
           )
           AND status = 'admitted'
           AND responded_at >= COALESCE($4::timestamptz, NOW())
           AND responded_at >= NOW() - INTERVAL '6 hours'
         ORDER BY responded_at DESC LIMIT 1;`,
        [sanitizedCode, isUserUUID ? userId : null, user.email || null, room.started_at || null]
      );

      if (admissionRes.rows.length === 0) {
        return res.status(403).json({
          error: "Admission required: The meeting host must admit you before you can enter this call.",
          code: "ADMISSION_REQUIRED",
        });
      }
    }

    let validUserId: string | null = null;

    if (isUserUUID) {
      try {
        // The person id in a class token is chosen by whoever issued it: the row the class records need may be
        // added, but an account that already has this id is never renamed.
        await query(
          `INSERT INTO users (id, email, full_name, role, auth_provider)
           VALUES ($1, $2, $3, $4, 'google')
           ON CONFLICT (id) DO ${user.isParticipantToken ? "NOTHING" : "UPDATE SET full_name = EXCLUDED.full_name"};`,
          [userId, user.email || `${userId}@mathsy.in`, displayName, role]
        );
        validUserId = userId;
      } catch (uErr) {
        // Fallback
      }
    }

    // 4. Mark prior active attendance for this user in this room as left to prevent ghost duplicates
    if (validUserId) {
      await query(
        `UPDATE room_participants 
         SET left_at = NOW() 
         WHERE room_code = $1 AND user_id = $2 AND left_at IS NULL;`,
        [sanitizedCode, validUserId]
      );
    } else {
      await query(
        `UPDATE room_participants 
         SET left_at = NOW() 
         WHERE room_code = $1 AND display_name = $2 AND left_at IS NULL;`,
        [sanitizedCode, displayName]
      );
    }

    // 5. Insert clean, verified participant record with organization_id
    const insertSql = `
      INSERT INTO room_participants (room_code, user_id, display_name, role, camera_allowed, organization_id, joined_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      RETURNING id, room_code, user_id, display_name, role, camera_allowed, organization_id, joined_at;
    `;

    const result = await query(insertSql, [
      sanitizedCode,
      validUserId,
      displayName,
      role,
      isHost ? true : camera_allowed,
      room.organization_id || null,
    ]);

    const sessionId = String(room.metadata?.session_id || room.id);
    return res.json({
      participant: result.rows[0],
      isHost,
      sessionId,
      tutorId: room.tutor_id,
    });
  } catch (err: any) {
    console.error("[Participants Join Error]:", err.message);
    return res.status(500).json({ error: "Failed to record participant", details: err.message });
  }
});

/**
 * GET /api/rooms/:roomCode/participants
 * Fetches active participants currently in the room.
 */
roomsRouter.get("/:roomCode/participants", authorizeRoomAccess({ requireParticipant: true }), async (req: Request, res: Response) => {
  try {
    const sanitizedCode = (req as any).room.room_code;

    // De-duplicate per person. Rows without an account (user_id NULL) are keyed by display name so they
    // don't all collapse into a single row.
    const result = await query(
      `SELECT DISTINCT ON (COALESCE(user_id::text, 'name:' || display_name))
              id, room_code, user_id, display_name, role, camera_allowed, joined_at, left_at
       FROM room_participants
       WHERE room_code = $1 AND left_at IS NULL
       ORDER BY COALESCE(user_id::text, 'name:' || display_name), joined_at DESC;`,
      [sanitizedCode]
    );

    return res.json({ participants: result.rows });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to fetch participants", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/leave
 * Records participant departure.
 */
/**
 * navigator.sendBeacon (used when a tab closes) cannot set an Authorization header, so the leave
 * endpoint also accepts the caller's own session token as `token` in the JSON body.
 */
function beaconBodyTokenToHeader(req: Request, _res: Response, next: () => void) {
  const bodyToken = req.body?.token;
  if (!req.headers.authorization && typeof bodyToken === "string" && bodyToken.length > 0) {
    req.headers.authorization = `Bearer ${bodyToken}`;
  }
  next();
}

roomsRouter.post("/:roomCode/leave", beaconBodyTokenToHeader, requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;

    // Identity comes only from the verified token. Body user_id / display_name are ignored so a caller
    // can never mark someone else as having left.
    if (isUuid(String(user.id))) {
      await query(
        `UPDATE room_participants
         SET left_at = NOW()
         WHERE room_code = $1 AND user_id = $2 AND left_at IS NULL;`,
        [sanitizedCode, user.id]
      );
    } else if (user.isParticipantToken && user.full_name) {
      // Participant-token users have no account row; their attendance row is keyed by their token name.
      if (user.room_code && String(user.room_code).toLowerCase() !== sanitizedCode) {
        return res.status(403).json({ error: "Participant token is not valid for this room" });
      }
      await query(
        `UPDATE room_participants
         SET left_at = NOW()
         WHERE room_code = $1 AND user_id IS NULL AND display_name = $2 AND left_at IS NULL;`,
        [sanitizedCode, user.full_name]
      );
    }

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to record leave", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/knock
 * Non-host participant asks to join the room ("Knocking").
 */
roomsRouter.post("/:roomCode/knock", requireAuth, knockRateLimiter, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;

    let roomRes = await query(
      "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, ended_at, started_at, organization_id FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    let room = roomRes.rows[0];

    // If not in live_classes, check class_schedules
    if (!room) {
      const sched = await query(
        "SELECT id, room_code, title, tutor_id, scheduled_at, duration_minutes, status FROM class_schedules WHERE room_code = $1",
        [sanitizedCode]
      );
      if (sched.rows.length > 0) {
        const s = sched.rows[0];
        await query(
          `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, metadata)
           VALUES ($1, $2, $3, 'Tutor', FALSE, $4)
           ON CONFLICT (room_code) DO NOTHING;`,
          [sanitizedCode, s.title, s.tutor_id, JSON.stringify({ isScheduled: true, scheduledAt: s.scheduled_at })]
        );
        roomRes = await query(
          "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, ended_at, started_at, organization_id FROM live_classes WHERE room_code = $1",
          [sanitizedCode]
        );
        room = roomRes.rows[0];
      }
    }

    if (!room) {
      return res.status(404).json({ error: "Class room does not exist", code: "ROOM_NOT_FOUND" });
    }

    // A class token knocks only on its own class, as when joining.
    if (user?.isParticipantToken) {
      if (String(user.room_code || "").trim().toLowerCase() !== sanitizedCode) {
        return res.status(403).json({ error: "Participant token is not valid for this room" });
      }
      if (user.tenant_id && room.organization_id && String(user.tenant_id) !== String(room.organization_id)) {
        return res.status(403).json({ error: "Participant token tenant does not match room tenant" });
      }
    }

    let isHost = Boolean(user && isUserRoomHost(room, user));
    if (!isHost && user && !user.isParticipantToken) {
      const sched = await query("SELECT tutor_id FROM class_schedules WHERE room_code = $1", [sanitizedCode]);
      if (sched.rows.length > 0 && String(sched.rows[0].tutor_id) === String(user.id)) {
        isHost = true;
      }
    }

    // If caller is host, no knock needed
    if (isHost) {
      return res.json({ status: "host", isHost: true, message: "Host joins directly without admission" });
    }

    // Identity is taken only from the verified session. Body fields (display_name, email, role, user_id)
    // are ignored so nobody can appear in the host's waiting list as someone else.
    const userId = user.id;
    const isUserUUID = isUuid(String(userId));
    let validUserId: string | null = null;

    const displayName = String(user.full_name || user.name || "Participant").trim() || "Participant";
    const email = (typeof user.email === "string" && user.email.trim() ? user.email.trim().toLowerCase() : null);
    const avatarUrl = user.avatar_url || null;
    // A knocking user is by definition not the host, so the request is always recorded as a student.
    const role = "student";

    if (isUserUUID) {
      try {
        // As in joining: a class token never renames an account that already has its person id.
        await query(
          `INSERT INTO users (id, email, full_name, role, auth_provider)
           VALUES ($1, $2, $3, $4, 'google')
           ON CONFLICT (id) DO ${user.isParticipantToken ? "NOTHING" : "UPDATE SET full_name = EXCLUDED.full_name"};`,
          [userId, email || `${userId}@mathsy.in`, displayName, role]
        );
        validUserId = userId;
      } catch (uErr) {
        // Fallback
      }
    }

    // If room is inactive
    if (!room.is_active) {
      if (room.ended_at) {
        return res.status(404).json({ error: "This class session has ended", code: "ROOM_ENDED" });
      }

      // Check if student already submitted a pending knock
      const existingPending = await query(
        `SELECT id, room_code, user_id, display_name, email, avatar_url, role, status, created_at
         FROM room_knocks
         WHERE room_code = $1
           AND (
             ($2::uuid IS NOT NULL AND user_id = $2::uuid) OR
             ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text))
           )
           AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1;`,
        [sanitizedCode, validUserId, email]
      );

      let pendingKnock = existingPending.rows[0];
      if (!pendingKnock) {
        const insertRes = await query(
          `INSERT INTO room_knocks (room_code, user_id, display_name, email, avatar_url, role, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending')
           RETURNING id, room_code, user_id, display_name, email, avatar_url, role, status, created_at;`,
          [sanitizedCode, validUserId, displayName, email, avatarUrl, role]
        );
        pendingKnock = insertRes.rows[0];
      }

      // Room has not started yet -> keep student waiting inside lobby gracefully with their knock attached
      return res.json({
        status: "waiting_for_host",
        isWaitingForHost: true,
        message: "Class has not started yet. Waiting for tutor to start the class.",
        room_code: sanitizedCode,
        knock: pendingKnock,
      });
    }

    // 1. Anti-spam check: If denied in the last 60 seconds, reject with cooldown
    const recentDenied = await query(
      `SELECT id, responded_at, EXTRACT(EPOCH FROM (NOW() - responded_at)) as seconds_ago
       FROM room_knocks
       WHERE room_code = $1
         AND (
           ($2::uuid IS NOT NULL AND user_id = $2::uuid) OR
           ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text))
         )
         AND status = 'denied'
         AND responded_at > NOW() - INTERVAL '60 seconds'
       ORDER BY responded_at DESC LIMIT 1;`,
      [sanitizedCode, validUserId, email]
    );

    if (recentDenied.rows.length > 0) {
      const secondsAgo = Math.floor(Number(recentDenied.rows[0].seconds_ago || 0));
      const cooldownRemaining = Math.max(1, 60 - secondsAgo);
      return res.status(429).json({
        error: `The meeting host declined your request. You can try again in ${cooldownRemaining} seconds.`,
        code: "KNOCK_COOLDOWN",
        cooldownRemaining,
      });
    }

    // 2. Check if already admitted in this active session
    const alreadyAdmitted = await query(
      `SELECT id, room_code, user_id, display_name, email, avatar_url, role, status, responded_at
       FROM room_knocks
       WHERE room_code = $1
         AND (
           ($2::uuid IS NOT NULL AND user_id = $2::uuid) OR
           ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text))
         )
         AND status = 'admitted'
         AND responded_at >= COALESCE($4::timestamptz, NOW())
         AND responded_at >= NOW() - INTERVAL '6 hours'
       ORDER BY responded_at DESC LIMIT 1;`,
      [sanitizedCode, validUserId, email, room.started_at || null]
    );

    if (alreadyAdmitted.rows.length > 0) {
      return res.json({
        knock: alreadyAdmitted.rows[0],
        status: "admitted",
        isAdmitted: true,
      });
    }

    // 3. Check if there is already a pending knock
    const existingPending = await query(
      `SELECT id, room_code, user_id, display_name, email, avatar_url, role, status, created_at
       FROM room_knocks
       WHERE room_code = $1
         AND (
           ($2::uuid IS NOT NULL AND user_id = $2::uuid) OR
           ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text))
         )
         AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1;`,
      [sanitizedCode, validUserId, email]
    );

    if (existingPending.rows.length > 0) {
      return res.json({
        knock: existingPending.rows[0],
        status: "pending",
      });
    }

    // 4. Create new pending knock
    const insertRes = await query(
      `INSERT INTO room_knocks (room_code, user_id, display_name, email, avatar_url, role, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending')
       RETURNING id, room_code, user_id, display_name, email, avatar_url, role, status, created_at;`,
      [sanitizedCode, validUserId, displayName, email, avatarUrl, role]
    );

    return res.json({
      knock: insertRes.rows[0],
      status: "pending",
    });
  } catch (err: any) {
    console.error("[Knock Submit Error]:", err.message);
    return res.status(500).json({ error: "Failed to submit knock request", details: err.message });
  }
});

/**
 * GET /api/rooms/:roomCode/knock/:knockId
 * Checks status of participant's knock.
 */
roomsRouter.get("/:roomCode/knock/:knockId", async (req: Request, res: Response) => {
  try {
    const { roomCode, knockId } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);

    if (!isUuid(knockId)) {
      return res.status(404).json({ error: "Knock request not found", code: "KNOCK_NOT_FOUND" });
    }

    const knockRes = await query(
      `SELECT id, room_code, user_id, display_name, email, avatar_url, role, status, responded_at, created_at
       FROM room_knocks
       WHERE id = $1 AND room_code = $2;`,
      [knockId, sanitizedCode]
    );

    if (knockRes.rows.length === 0) {
      return res.status(404).json({ error: "Knock request not found", code: "KNOCK_NOT_FOUND" });
    }

    return res.json({ knock: knockRes.rows[0], status: knockRes.rows[0].status });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to check knock status", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/knock/:knockId/cancel
 * Participant cancels their pending knock request.
 */
roomsRouter.post("/:roomCode/knock/:knockId/cancel", async (req: Request, res: Response) => {
  try {
    const { roomCode, knockId } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);

    if (!isUuid(knockId)) {
      return res.status(404).json({ error: "Knock request not found", code: "KNOCK_NOT_FOUND" });
    }

    await query(
      `UPDATE room_knocks
       SET status = 'cancelled'
       WHERE id = $1 AND room_code = $2 AND status = 'pending';`,
      [knockId, sanitizedCode]
    );

    return res.json({ success: true, message: "Knock request cancelled" });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to cancel knock request", details: err.message });
  }
});

/**
 * GET /api/rooms/:roomCode/knocks
 * Host only: Lists active pending knocks for this room.
 */
roomsRouter.get("/:roomCode/knocks", requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;

    const roomRes = await query(
      "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, started_at, organization_id FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: "Room not found" });
    }

    const room = roomRes.rows[0];
    if (!isUserRoomHost(room, user)) {
      return res.status(403).json({ error: "Only the meeting host can view waiting participants", code: "FORBIDDEN" });
    }

    const result = await query(
      `SELECT id, room_code, user_id, display_name, email, avatar_url, role, status, created_at
       FROM room_knocks
       WHERE room_code = $1 AND status = 'pending'
       ORDER BY created_at ASC;`,
      [sanitizedCode]
    );

    return res.json({ knocks: result.rows });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to list knocks", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/sfu-token
 * Direct /meet joins: exchange the signed-in app session for a short-lived participant token
 * the SFU accepts. Hosts get a tutor token; others only after the host has admitted them.
 */
roomsRouter.post("/:roomCode/sfu-token", requireAuth, async (req: Request, res: Response) => {
  try {
    const sanitizedCode = sanitizeCode(req.params.roomCode);
    const user = (req as any).user;

    // Embedded/SaaS participants already hold an SFU-verifiable token
    if (user?.isParticipantToken) {
      return res.status(400).json({ error: "Participant tokens are already SFU tokens", code: "ALREADY_PARTICIPANT" });
    }

    const roomRes = await query(
      "SELECT id, room_code, tutor_id, organization_id, metadata, is_active, started_at FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );
    const room = roomRes.rows[0];
    if (!room) {
      return res.status(404).json({ error: "Class room does not exist", code: "ROOM_NOT_FOUND" });
    }

    let isHost = isUserRoomHost(room, user);
    if (!isHost) {
      const sched = await query("SELECT tutor_id FROM class_schedules WHERE room_code = $1", [sanitizedCode]);
      isHost = sched.rows.length > 0 && String(sched.rows[0].tutor_id) === String(user.id);
    }

    if (!room.is_active) {
      if (!isHost) {
        return res.status(403).json({ error: "Class has not started yet.", code: "CLASS_NOT_STARTED" });
      }
      await query(
        "UPDATE live_classes SET is_active = TRUE, started_at = NOW(), ended_at = NULL WHERE room_code = $1;",
        [sanitizedCode]
      );
      room.is_active = true;
      room.started_at = new Date();
    }

    if (!isHost) {
      const isUserUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(user.id));
      const admitted = await query(
        `SELECT 1 FROM room_knocks
         WHERE room_code = $1
           AND (($2::uuid IS NOT NULL AND user_id = $2::uuid) OR ($3::text IS NOT NULL AND LOWER(email) = LOWER($3::text)))
           AND status = 'admitted'
           AND responded_at >= COALESCE($4::timestamptz, NOW())
           AND responded_at >= NOW() - INTERVAL '6 hours'
         LIMIT 1;`,
        [sanitizedCode, isUserUUID ? user.id : null, user.email || null, room.started_at || null]
      );
      if (admitted.rows.length === 0) {
        return res.status(403).json({
          error: "Admission required: The meeting host must admit you before you can enter this call.",
          code: "ADMISSION_REQUIRED",
        });
      }
    }

    const issued = issueParticipantToken({
      organizationId: room.organization_id ? String(room.organization_id) : "direct",
      room: { id: String(room.id), room_code: sanitizedCode, is_active: true },
      participantId: String(user.id),
      name: String(user.full_name || user.name || user.email || "Participant"),
      role: isHost ? "tutor" : "student",
      expiresInSeconds: 14400,
    });

    return res.json({ token: issued.token, expiresAt: issued.expiresAt, role: isHost ? "tutor" : "student" });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to issue classroom token", details: err.message });
  }
});


/**
 * POST /api/rooms/:roomCode/knock/:knockId/respond
 * Host only: Admits or denies a knocking participant.
 */
roomsRouter.post("/:roomCode/knock/:knockId/respond", requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode, knockId } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;
    const { action } = req.body;

    if (action !== "admit" && action !== "deny") {
      return res.status(400).json({ error: "Action must be 'admit' or 'deny'" });
    }

    const roomRes = await query(
      "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, started_at, organization_id FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: "Room not found" });
    }

    const room = roomRes.rows[0];
    if (!isUserRoomHost(room, user)) {
      return res.status(403).json({ error: "Only the meeting host can admit or deny participants", code: "FORBIDDEN" });
    }

    if (!isUuid(knockId)) {
      return res.status(404).json({ error: "Pending knock request not found or already handled", code: "KNOCK_NOT_FOUND" });
    }

    const newStatus = action === "admit" ? "admitted" : "denied";
    const responderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(user.id))
      ? user.id
      : null;

    const updateRes = await query(
      `UPDATE room_knocks
       SET status = $1, responded_by = $2, responded_at = NOW()
       WHERE id = $3 AND room_code = $4 AND status = 'pending'
       RETURNING id, room_code, user_id, display_name, email, role, status, responded_at;`,
      [newStatus, responderId, knockId, sanitizedCode]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: "Pending knock request not found or already handled", code: "KNOCK_NOT_FOUND" });
    }

    return res.json({
      success: true,
      knock: updateRes.rows[0],
      status: newStatus,
    });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to respond to knock request", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/knocks/respond-all
 * Host only: Batch admits or denies all pending knocks.
 */
roomsRouter.post("/:roomCode/knocks/respond-all", requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;
    const { action } = req.body;

    if (action !== "admit" && action !== "deny") {
      return res.status(400).json({ error: "Action must be 'admit' or 'deny'" });
    }

    const roomRes = await query(
      "SELECT id, room_code, title, tutor_id, tutor_name, metadata, is_active, started_at, organization_id FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: "Room not found" });
    }

    const room = roomRes.rows[0];
    if (!isUserRoomHost(room, user)) {
      return res.status(403).json({ error: "Only the meeting host can admit or deny participants", code: "FORBIDDEN" });
    }

    const newStatus = action === "admit" ? "admitted" : "denied";
    const responderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(user.id))
      ? user.id
      : null;

    const updateRes = await query(
      `UPDATE room_knocks
       SET status = $1, responded_by = $2, responded_at = NOW()
       WHERE room_code = $3 AND status = 'pending'
       RETURNING id, room_code, user_id, display_name, status;`,
      [newStatus, responderId, sanitizedCode]
    );

    return res.json({
      success: true,
      action: newStatus,
      updatedCount: updateRes.rows.length,
      knocks: updateRes.rows,
    });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to respond to all knock requests", details: err.message });
  }
});

/**
 * POST /api/rooms/:roomCode/end
 * Allows authorized room owner (tutor) to end class.
 */
roomsRouter.post("/:roomCode/end", requireAuth, async (req: Request, res: Response) => {
  try {
    const { roomCode } = req.params;
    const sanitizedCode = sanitizeCode(roomCode);
    const user = (req as any).user;

    const roomRes = await query(
      "SELECT id, room_code, tutor_id, organization_id, metadata FROM live_classes WHERE room_code = $1",
      [sanitizedCode]
    );

    if (roomRes.rows.length === 0) {
      return res.status(404).json({ error: "Room not found" });
    }

    // An account: the class's tutor, as before. A class token: the host token of this very class, of its own
    // organization. The person id inside a token is chosen by whoever issued it, so it is not compared with tutor_id.
    const mayEnd = user.isParticipantToken
      ? isClassTutor(roomRes.rows[0], user)
      : roomRes.rows[0].tutor_id === user.id;
    if (!mayEnd) {
      return res.status(403).json({ error: "Only the meeting host can end the meeting" });
    }

    const room = roomRes.rows[0];
    const sessionId = String(room.metadata?.session_id || room.id);

    await query(
      "UPDATE live_classes SET is_active = false, ended_at = NOW() WHERE room_code = $1",
      [sanitizedCode]
    );
    invalidateRoomCache(sanitizedCode);

    // Mark all remaining participants as left
    await query(
      "UPDATE room_participants SET left_at = NOW() WHERE room_code = $1 AND left_at IS NULL",
      [sanitizedCode]
    );

    // Invalidate all pending and admitted knocks so prior permissions do not leak into future sessions
    await query(
      "UPDATE room_knocks SET status = 'cancelled' WHERE room_code = $1 AND status NOT IN ('cancelled', 'denied')",
      [sanitizedCode]
    );

    // Authoritative cleanup: Purge all temporary in-class chat messages from MongoDB
    let deletedCount = 0;
    const chatCol = getChatCollection();
    if (chatCol) {
      const delRes = await chatCol.deleteMany({ sessionId });
      deletedCount = delRes.deletedCount;
      console.log(`[Chat Cleanup] Class ended for room ${sanitizedCode} (session ${sessionId}). Purged ${deletedCount} temporary messages.`);
    }

    const sessionsCol = getSessionsCollection();
    if (sessionsCol) {
      await sessionsCol.updateOne(
        { sessionId },
        { $set: { status: "ended", endedAt: new Date() } }
      );
    }

    return res.json({
      success: true,
      message: "Class ended successfully and temporary chat purged",
      sessionId,
      deletedCount,
    });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to end room", details: err.message });
  }
});

// ── Class recordings ─────────────────────────────────────────────────────────
const isSafeRecordingUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

const MAX_RECORDINGS_PER_CLASS = 100;

// Host saves where the recording lives (Drive upload or a pasted link).
roomsRouter.post("/:roomCode/recordings", requireAuth, async (req: Request, res: Response) => {
  try {
    const roomCode = String(req.params.roomCode || "").trim().toLowerCase();
    const roomRes = await query("SELECT room_code, tutor_id, metadata, organization_id FROM live_classes WHERE room_code = $1", [roomCode]);
    const room = roomRes.rows[0];
    if (!room) return res.status(404).json({ error: "Room not found", code: "ROOM_NOT_FOUND" });
    const user = (req as any).user;
    // The class's own tutor only: a host token of another class (even in the same organization) is not enough.
    if (!isClassTutor(room, user)) return res.status(403).json({ error: "Only the host can add recordings", code: "HOST_ONLY" });

    const { url, source, title } = req.body || {};
    if (!isSafeRecordingUrl(url)) return res.status(400).json({ error: "A valid https link is required", code: "INVALID_URL" });
    // At most MAX_RECORDINGS_PER_CLASS links per class; NUL cannot be stored, so it is dropped from the title.
    const result = await query(
      `INSERT INTO room_recordings (room_code, url, source, title, created_by)
       SELECT $1, $2, $3, $4, $5
       WHERE (SELECT COUNT(*) FROM room_recordings WHERE room_code = $1) < $6
       RETURNING id, room_code, url, source, title, created_at;`,
      [
        roomCode,
        url,
        source === "drive" ? "drive" : "link",
        typeof title === "string" ? title.replace(/\u0000/g, "").slice(0, 200) : null,
        String(user?.id || ""),
        MAX_RECORDINGS_PER_CLASS,
      ]
    );
    if (result.rows.length === 0) {
      return res.status(409).json({ error: "This class has as many recordings as it can keep", code: "TOO_MANY_RECORDINGS" });
    }
    return res.status(201).json({ recording: result.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to save recording" });
  }
});

// Anyone in the room (tutor or admitted student) can list its recordings.
roomsRouter.get("/:roomCode/recordings", authorizeRoomAccess({ requireParticipant: true }), async (req: Request, res: Response) => {
  try {
    const result = await query(
      "SELECT id, url, source, title, created_at FROM room_recordings WHERE room_code = $1 ORDER BY created_at DESC;",
      [(req as any).room.room_code]
    );
    return res.json({ recordings: result.rows });
  } catch {
    return res.status(500).json({ error: "Failed to fetch recordings" });
  }
});
