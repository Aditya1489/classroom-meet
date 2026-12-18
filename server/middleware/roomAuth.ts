import { Request, Response, NextFunction } from "express";
import { query } from "../db";
import { requireAuth } from "../routes/auth";
import { isUuid } from "../services/validation";

export interface RoomAuthOptions {
  requireTutor?: boolean;
  requireParticipant?: boolean;
}

/**
 * Normalizes a room code for database queries.
 */
export function sanitizeRoomCode(code: any): string {
  if (!code) return "";
  const raw = Array.isArray(code) ? code[0] : code;
  return String(raw).trim().toLowerCase();
}

/** Mathsy's own organization (migration 002 put the older Mathsy classes under it). */
const FIRST_PARTY_ORG_ID = "00000000-0000-0000-0000-000000000001";

/**
 * Whether the signed-in user may open, update or reopen a class that already exists (class create and
 * reactivate). An account: its owner, as before. A class token: only one for this class, of its organization. A class with no owner
 * that belongs to a partner organization (made through its API) is that organization's alone: nobody
 * from outside it may claim it by having their id written on it. An unowned Mathsy class is as before.
 */
export function mayManageExistingClass(room: any, user: any): boolean {
  if (!room || !user) return false;
  if (user.isParticipantToken) {
    // A class token counts only for its own class, in that class's organization. The person id inside it
    // is chosen by whoever issued the token, so matching it against the class's recorded owner proves nothing.
    const tokenRoom = typeof user.room_code === "string" ? user.room_code.trim().toLowerCase() : "";
    if (!tokenRoom || tokenRoom !== String(room.room_code || "").toLowerCase()) return false;
    return Boolean(user.tenant_id && room.organization_id && String(user.tenant_id) === String(room.organization_id));
  }
  const userTenant = user.tenant_id || user.organization_id;
  const sameOrganization = Boolean(
    room.organization_id && userTenant && String(room.organization_id) === String(userTenant)
  );
  const owner = room.tutor_id || room.metadata?.tutor_id;
  if (owner) return String(owner) === String(user.id) || sameOrganization;
  const partnerClass = Boolean(room.organization_id) && String(room.organization_id) !== FIRST_PARTY_ORG_ID;
  return partnerClass ? sameOrganization : true;
}

/**
 * The owner fields of a class as read for a permission decision, as parameters for `ownerUnchangedSql`. A
 * change that carries both applies only if nobody changed the class's owner or organization since then.
 */
export function ownerSnapshot(room: any): [string | null, string | null, string | null] {
  const meta = room?.metadata;
  const hasMetaOwner =
    meta && typeof meta === "object" && !Array.isArray(meta) && Object.prototype.hasOwnProperty.call(meta, "tutor_id");
  return [room?.tutor_id ?? null, room?.organization_id ?? null, hasMetaOwner ? JSON.stringify(meta.tutor_id) : null];
}

/** SQL condition for `ownerSnapshot`'s three values at placeholders $first, $first+1 and $first+2. */
export function ownerUnchangedSql(first: number): string {
  return `tutor_id IS NOT DISTINCT FROM $${first}::uuid
         AND organization_id IS NOT DISTINCT FROM $${first + 1}::uuid
         AND (metadata->'tutor_id') IS NOT DISTINCT FROM $${first + 2}::jsonb`;
}

/** A class's metadata as an object (an odd non-object value counts as empty), for merging new keys into. */
export const CLASS_METADATA_OBJECT_SQL = "(CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)";

/**
 * SQL for a class's metadata in a new session: its own keys kept (a partner's settings, for one), with the
 * new session id from placeholder $param, chat unlocked, nothing pinned and the whiteboard closed.
 */
export function freshSessionMetadataSql(param: number): string {
  return `${CLASS_METADATA_OBJECT_SQL} || jsonb_build_object('session_id', $${param}::text, 'is_chat_locked', false, 'pinned_message', NULL::jsonb, 'is_whiteboard_open', false)`;
}

/**
 * Whether the signed-in user is this class's own tutor: the account that owns the class, or a host
 * participant token issued for this very class in the class's organization. Unlike the general host
 * check, a host token of one class gives nothing in another. `room` needs room_code, tutor_id, metadata
 * and organization_id. Works for ended classes too.
 *
 * A partner organization's class (made through its API) has no Mathsy account as its tutor, so there only
 * the class's host token counts - even if an account id has been written on the class.
 */
export function isClassTutor(room: any, user: any): boolean {
  if (!room || !user) return false;
  if (user.isParticipantToken) {
    if (user.role !== "tutor" || user.permissions?.isHost !== true) return false;
    if (typeof user.room_code !== "string" || user.room_code.trim().toLowerCase() !== String(room.room_code).toLowerCase()) return false;
    return Boolean(user.tenant_id && room.organization_id && String(user.tenant_id) === String(room.organization_id));
  }
  const id = String(user.id || "");
  if (!id) return false;
  if (room.organization_id && String(room.organization_id) !== FIRST_PARTY_ORG_ID) return false;
  return Boolean(
    (room.tutor_id && String(room.tutor_id) === id) || (room.metadata?.tutor_id && String(room.metadata.tutor_id) === id)
  );
}

/**
 * Room authorization is strictly authoritative and queries PostgreSQL directly on every
 * request to eliminate security risks with stale active/ended status, revoked access,
 * or cross-instance cache drift in clustered deployments.
 * 
 * invalidateRoomCache is retained as a safe no-op for backward compatibility.
 */
/**
 * True when this account joined the room during its current session.
 * Matches on the verified account id only: display names are user-chosen and not unique, so matching
 * on them would let any account with the same name in. Joins from earlier sessions of a reused room
 * code don't count. Callers handle hosts and participant tokens before calling this.
 */
export async function isCurrentSessionParticipant(
  roomCode: string,
  userId: unknown,
  roomStartedAt: Date | string | null | undefined
): Promise<boolean> {
  if (!isUuid(String(userId ?? ""))) return false;
  const res = await query(
    `SELECT 1 FROM room_participants
     WHERE room_code = $1
       AND user_id = $2::uuid
       AND joined_at >= COALESCE($3::timestamptz, '-infinity'::timestamptz)
     LIMIT 1;`,
    [roomCode, String(userId), roomStartedAt ?? null]
  );
  return res.rows.length > 0;
}

export function invalidateRoomCache(_roomCode?: string): void {
  // No-op: Room authorization is strictly stateless and authoritative
}

/**
 * Authoritative Room Authorization Middleware.
 * 
 * Verifies that the authenticated caller (user JWT or participant token) has
 * legitimate access to the room specified in params/body, strictly enforcing:
 * 1. Room existence and active status.
 * 2. Cross-tenant isolation (participant token tenant matching room tenant).
 * 3. Room binding (token room code matching requested room code).
 * 4. Tutor-only restrictions for administrative/destructive actions.
 * 5. Participant membership for in-meeting actions (whiteboard, polls, chat).
 */
export function authorizeRoomAccess(options: RoomAuthOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // 1. Ensure user is authenticated via Bearer token
    await requireAuth(req, res, async () => {
      try {
        const user = (req as any).user;
        if (!user) {
          return res.status(401).json({ error: "Authentication required", code: "UNAUTHORIZED" });
        }

        const rawCode =
          req.params.roomCode ||
          req.body.room_code ||
          req.body.roomCode ||
          req.query.roomCode ||
          req.query.room_code;

        const roomCode = sanitizeRoomCode(rawCode);
        if (!roomCode) {
          return res.status(400).json({ error: "Missing roomCode parameter", code: "MISSING_ROOM_CODE" });
        }

        // 2. Fetch room record
        const roomRes = await query(
          `SELECT id, room_code, title, tutor_id, tutor_name, organization_id, is_active, metadata, started_at
           FROM live_classes
           WHERE room_code = $1;`,
          [roomCode]
        );

        if (roomRes.rows.length === 0 || !roomRes.rows[0].is_active) {
          return res.status(404).json({
            error: "Room not found or class has ended",
            code: "ROOM_NOT_FOUND",
          });
        }

        const room = roomRes.rows[0];

        // 3. Handle Participant Tokens (SaaS Tokens)
        if (user.isParticipantToken) {
          // Verify room binding
          if (user.room_code && user.room_code.toLowerCase() !== roomCode) {
            return res.status(403).json({
              error: "Participant token is not valid for this room",
              code: "ROOM_MISMATCH",
            });
          }

          // Verify tenant binding
          if (user.tenant_id && room.organization_id && user.tenant_id !== room.organization_id) {
            return res.status(403).json({
              error: "Participant token tenant does not match room tenant",
              code: "TENANT_MISMATCH",
            });
          }

          const isTutorToken = user.role === "tutor" && Boolean(user.permissions?.isHost);

          if (options.requireTutor && !isTutorToken) {
            return res.status(403).json({
              error: "Only the meeting host is authorized to perform this operation",
              code: "FORBIDDEN_TUTOR_REQUIRED",
            });
          }

          (req as any).room = room;
          (req as any).isHost = isTutorToken;
          return next();
        }

        // 4. Handle Standard User Accounts (Google OAuth / DB Users)
        const isOwner = Boolean(
          (room.tutor_id && String(room.tutor_id) === String(user.id)) ||
          (room.metadata?.tutor_id && String(room.metadata?.tutor_id) === String(user.id))
        );

        if (options.requireTutor && !isOwner) {
          return res.status(403).json({
            error: "Only the meeting tutor/host is authorized to perform this operation",
            code: "FORBIDDEN_TUTOR_REQUIRED",
          });
        }

        // 5. Verify Participant Membership if required
        if (options.requireParticipant && !isOwner) {
          const isParticipant = await isCurrentSessionParticipant(roomCode, user.id, room.started_at);

          if (!isParticipant) {
            return res.status(403).json({
              error: "You must be a registered participant in this room to perform this action",
              code: "FORBIDDEN_NOT_IN_ROOM",
            });
          }
        }

        (req as any).room = room;
        (req as any).isHost = isOwner;
        return next();
      } catch (err: any) {
        return res.status(500).json({ error: "Error verifying room access", details: err.message });
      }
    });
  };
}
