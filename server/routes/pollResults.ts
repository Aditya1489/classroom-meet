import { Router, Request, Response, NextFunction } from "express";
import { pool, query } from "../db";
import { requireAuth } from "./auth";
import { isClassTutor, sanitizeRoomCode } from "../middleware/roomAuth";
import { createRateLimiter } from "../middleware/rateLimiter";
import { isUuid } from "../services/validation";

/**
 * Saved class poll results.
 *
 * The class poll runs on the media server, which counts the votes. When a poll ends, the tutor's app
 * sends its result here, and the tutor reads the saved results back - in the class and after it (Past
 * Classes). Only the class's own tutor can do either, also once the class has ended.
 *
 * Counts and "correct" marks are worked out here from the votes; what a message says about them is
 * ignored. The limits match the media server's (see its socket/polls.ts).
 */
export const pollResultsRouter = Router();

export const POLL_RESULT_LIMITS = {
  idChars: 80,
  questionChars: 1000,
  options: 20,
  optionChars: 300,
  timerSeconds: 3600,
  voters: 300,
  nameChars: 80,
  voterIdChars: 120,
  /** New saved polls per class in a day, and the most a read returns: plenty for a real class. */
  pollsPerClass: 500,
  /** A class takes new results while it runs and for this long after it ended (late retries). */
  saveWindowAfterEndMs: 24 * 3600 * 1000,
  /** Saves of one class waiting their turn in this process; more are told to retry. */
  queuedSavesPerClass: 10,
} as const;

const POLL_TYPES = ["mcq", "multi_correct", "subjective"] as const;
type PollType = (typeof POLL_TYPES)[number];
/** The ids the class uses ("poll_" + a time); nothing that needs escaping anywhere. */
const POLL_ID = /^[A-Za-z0-9_.:-]{1,80}$/;

interface SavedVoter {
  userId: string;
  name: string;
  optionIndex: number;
  votedAt: Date | null;
}

interface ResultToSave {
  question: string;
  options: string[];
  pollType: PollType;
  correctOptionIndex: number | null;
  timerSeconds: number | null;
  voters: SavedVoter[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Text as it is kept: Postgres cannot store the NUL character. */
const withoutNul = (value: string) => value.replace(/\u0000/g, "");

/** A name as it is kept: one short line; "Participant" when there is none. */
function voterName(value: unknown): string {
  if (typeof value !== "string") return "Participant";
  const name = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, POLL_RESULT_LIMITS.nameChars)
    .trim();
  return name || "Participant";
}

/** When the vote was cast, if the time given is a believable one; otherwise the save time is used. */
function voteTime(value: unknown, now: number): Date | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < now - 7 * 24 * 3600 * 1000 || value > now + 3600 * 1000) return null;
  return new Date(value);
}

/** Reads a poll result from a request body. Returns why it cannot be used, or the result. */
export function parsePollResult(body: unknown, now: number = Date.now()): { error: string } | { result: ResultToSave } {
  if (!isRecord(body)) return { error: "The poll result must be an object" };

  const question = typeof body.question === "string" ? withoutNul(body.question).trim() : "";
  if (!question || question.length > POLL_RESULT_LIMITS.questionChars) return { error: "The question is missing or too long" };

  const pollType = POLL_TYPES.find((type) => type === body.pollType);
  if (!pollType) return { error: "Unknown poll type" };

  if (!Array.isArray(body.options) || body.options.length > POLL_RESULT_LIMITS.options) return { error: "Bad options" };
  const options: string[] = [];
  for (const option of body.options) {
    const text = typeof option === "string" ? withoutNul(option).trim() : "";
    if (!text || text.length > POLL_RESULT_LIMITS.optionChars) return { error: "An option is empty or too long" };
    options.push(text);
  }
  if (pollType !== "subjective" && options.length < 2) return { error: "A poll needs at least two options" };

  const isOption = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value < options.length;

  let correctOptionIndex: number | null = null;
  if (body.correctOptionIndex !== null && body.correctOptionIndex !== undefined) {
    if (!isOption(body.correctOptionIndex)) return { error: "The answer is not one of the options" };
    correctOptionIndex = body.correctOptionIndex;
  }

  let timerSeconds: number | null = null;
  if (body.timerSeconds !== null && body.timerSeconds !== undefined) {
    const t = body.timerSeconds;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > POLL_RESULT_LIMITS.timerSeconds) {
      return { error: "Bad time limit" };
    }
    timerSeconds = t;
  }

  if (!Array.isArray(body.voters) || body.voters.length > POLL_RESULT_LIMITS.voters) return { error: "Bad voters" };
  const seen = new Set<string>();
  const voters: SavedVoter[] = [];
  for (const raw of body.voters) {
    if (!isRecord(raw)) return { error: "Bad voter" };
    const userId = typeof raw.userId === "string" ? raw.userId.trim() : "";
    if (!userId || userId.length > POLL_RESULT_LIMITS.voterIdChars || /[\u0000-\u001f\u007f]/.test(userId)) {
      return { error: "A voter has no usable id" };
    }
    if (seen.has(userId)) return { error: "A voter is listed twice" };
    seen.add(userId);
    if (!isOption(raw.optionIndex)) return { error: "A vote is not for one of the options" };
    voters.push({ userId, name: voterName(raw.userName), optionIndex: raw.optionIndex, votedAt: voteTime(raw.timestamp, now) });
  }

  return { result: { question, options, pollType, correctOptionIndex, timerSeconds, voters } };
}

/** Loads the class and lets only its tutor through - also after the class has ended. */
async function requireClassTutor(req: Request, res: Response, next: NextFunction) {
  try {
    const roomCode = sanitizeRoomCode(req.params.roomCode);
    if (!roomCode || roomCode.length > 64) return res.status(404).json({ error: "Class not found", code: "ROOM_NOT_FOUND" });
    const roomRes = await query(
      "SELECT room_code, tutor_id, metadata, organization_id, is_active, started_at, ended_at FROM live_classes WHERE room_code = $1;",
      [roomCode]
    );
    const room = roomRes.rows[0];
    if (!room) return res.status(404).json({ error: "Class not found", code: "ROOM_NOT_FOUND" });
    if (!isClassTutor(room, (req as any).user)) {
      return res.status(403).json({ error: "Only the class's tutor can see or save its poll results", code: "FORBIDDEN_TUTOR_REQUIRED" });
    }
    (req as any).room = room;
    return next();
  } catch (err: any) {
    console.error("[PollResults] class check failed:", err.message);
    return res.status(500).json({ error: "Could not check the class" });
  }
}

/** One key per person: their account, or their participant token's organization and id. */
const personKey = (req: Request) => {
  const user = (req as any).user || {};
  return user.isParticipantToken ? `pt:${user.tenant_id || ""}:${user.id || ""}` : `u:${user.id || ""}`;
};

// After the tutor check, so nobody else can use up a class's allowance.
const saveLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  keyGenerator: (req) => `poll-results:${(req as any).room?.room_code || sanitizeRoomCode(req.params.roomCode)}`,
  errorCode: "POLL_RESULTS_RATE_LIMITED",
  errorMessage: "Too many poll results saved for this class at once. Please wait a moment.",
});
// Per person too, so one tutor cannot spread a flood over many classes.
const personSaveLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 300,
  keyGenerator: (req) => `poll-results-save:${personKey(req)}`,
  errorCode: "POLL_RESULTS_RATE_LIMITED",
  errorMessage: "Too many poll results saved at once. Please wait a moment.",
});
const readLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  keyGenerator: (req) => `poll-results-read:${personKey(req)}`,
  errorCode: "POLL_RESULTS_RATE_LIMITED",
  errorMessage: "Too many requests for poll results. Please wait a moment.",
});

/**
 * Saves of one class run one after another in this process, before they take a database connection,
 * so a burst for one class cannot hold every connection while they wait on each other. Returns null
 * when too many are already waiting (the app retries a little later).
 */
const classSaveQueues = new Map<string, { tail: Promise<unknown>; size: number }>();
function inClassQueue<T>(roomCode: string, work: () => Promise<T>): Promise<T> | null {
  let queue = classSaveQueues.get(roomCode);
  if (!queue) {
    queue = { tail: Promise.resolve(), size: 0 };
    classSaveQueues.set(roomCode, queue);
  }
  if (queue.size >= POLL_RESULT_LIMITS.queuedSavesPerClass) return null;
  const current = queue;
  current.size += 1;
  const run = current.tail.then(work);
  current.tail = run.catch(() => undefined);
  return run.finally(() => {
    current.size -= 1;
    if (current.size === 0 && classSaveQueues.get(roomCode) === current) classSaveQueues.delete(roomCode);
  });
}

/**
 * The saved results of a class, oldest first, as the app shows them: the newest 500, or one poll, or
 * those saved since a time (the current session of the class).
 */
async function readResults(roomCode: string, filter: { clientPollId?: string; since?: Date | null } = {}) {
  const params: unknown[] = [roomCode];
  let where = "room_code = $1 AND is_active = FALSE";
  if (filter.clientPollId) {
    params.push(filter.clientPollId);
    where += ` AND client_poll_id = $${params.length}`;
  }
  if (filter.since) {
    params.push(filter.since);
    where += ` AND created_at >= $${params.length}`;
  }
  const pollsRes = await query(
    `SELECT id, client_poll_id, question, poll_type, correct_option_index, timer_seconds, created_at, ended_at
     FROM polls
     WHERE ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT ${POLL_RESULT_LIMITS.pollsPerClass};`,
    params
  );
  if (pollsRes.rows.length === 0) return [];
  pollsRes.rows.reverse();
  const ids = pollsRes.rows.map((p: any) => p.id);
  const optionsRes = await query(
    "SELECT poll_id, option_index, option_text FROM poll_options WHERE poll_id = ANY($1) ORDER BY poll_id, option_index;",
    [ids]
  );
  const votesRes = await query(
    `SELECT pv.poll_id, po.option_index, pv.is_correct, pv.voted_at,
            COALESCE(pv.voter_name, u.full_name, 'Participant') AS name
     FROM poll_votes pv
     JOIN poll_options po ON po.id = pv.option_id
     LEFT JOIN users u ON u.id = pv.user_id
     WHERE pv.poll_id = ANY($1)
     ORDER BY pv.poll_id, pv.vote_order ASC NULLS LAST, pv.voted_at ASC, pv.id ASC;`,
    [ids]
  );

  // Grouped by poll in one pass (a class can have many polls and votes).
  const optionsByPoll = new Map<string, string[]>();
  for (const o of optionsRes.rows as any[]) {
    const list = optionsByPoll.get(o.poll_id) || [];
    list.push(o.option_text as string);
    optionsByPoll.set(o.poll_id, list);
  }
  type Voter = { name: string; optionIndex: number; isCorrect: boolean | null; votedAt: string | null };
  const votersByPoll = new Map<string, Voter[]>();
  for (const v of votesRes.rows as any[]) {
    const list = votersByPoll.get(v.poll_id) || [];
    list.push({
      name: v.name as string,
      optionIndex: v.option_index as number,
      isCorrect: typeof v.is_correct === "boolean" ? v.is_correct : null,
      votedAt: v.voted_at ? new Date(v.voted_at).toISOString() : null,
    });
    votersByPoll.set(v.poll_id, list);
  }

  return pollsRes.rows.map((p: any) => {
    const options = optionsByPoll.get(p.id) || [];
    const voters = votersByPoll.get(p.id) || [];
    const votes: Record<number, number> = {};
    options.forEach((_, index) => (votes[index] = 0));
    for (const voter of voters) votes[voter.optionIndex] = (votes[voter.optionIndex] || 0) + 1;
    return {
      id: (p.client_poll_id as string | null) || (p.id as string),
      question: p.question as string,
      options,
      pollType: p.poll_type as PollType,
      correctOptionIndex: typeof p.correct_option_index === "number" ? p.correct_option_index : null,
      timerSeconds: typeof p.timer_seconds === "number" ? p.timer_seconds : null,
      votes,
      totalVotes: voters.length,
      voters,
      endedAt: p.ended_at ? new Date(p.ended_at).toISOString() : null,
    };
  });
}

/**
 * GET /api/rooms/:roomCode/poll-results[?session=current]
 * The class's saved poll results, oldest first. Its tutor only (also after the class). With
 * session=current, only those saved since the class was last opened (the class's own list).
 */
pollResultsRouter.get("/:roomCode/poll-results", requireAuth, requireClassTutor, readLimiter, async (req: Request, res: Response) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const room = (req as any).room;
    const since = req.query.session === "current" && room.started_at ? new Date(room.started_at) : null;
    return res.json({ polls: await readResults(room.room_code, { since }) });
  } catch (err: any) {
    console.error("[PollResults GET]:", err.message);
    return res.status(500).json({ error: "Could not load the poll results" });
  }
});

/** Saves one poll's result in one transaction. Returns the HTTP status and body to send. */
async function saveResult(roomCode: string, pollId: string, result: ResultToSave, user: any): Promise<{ status: number; body: any }> {
  const client = await pool.connect();
  let keptExisting = false;
  try {
    await client.query("BEGIN;");
    // One save per class at a time across processes too, so the cap holds when saves arrive together.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1));", [`poll-results:${roomCode}`]);

    const existing = await client.query(
      `SELECT id, (SELECT COUNT(*)::int FROM poll_votes v WHERE v.poll_id = polls.id) AS votes
       FROM polls WHERE room_code = $1 AND client_poll_id = $2 FOR UPDATE;`,
      [roomCode, pollId]
    );
    let dbPollId: string;
    if (existing.rows.length > 0) {
      dbPollId = existing.rows[0].id;
      // Votes are never taken back, so a copy with fewer of them is an older one arriving late.
      if (result.voters.length < existing.rows[0].votes) {
        keptExisting = true;
        await client.query("ROLLBACK;");
      } else {
        await client.query(
          `UPDATE polls SET question = $2, poll_type = $3, correct_option_index = $4, timer_seconds = $5,
                  is_active = FALSE, ended_at = COALESCE(ended_at, NOW())
           WHERE id = $1;`,
          [dbPollId, result.question, result.pollType, result.correctOptionIndex, result.timerSeconds]
        );
      }
    } else {
      const count = await client.query(
        `SELECT COUNT(*)::int AS n FROM polls
         WHERE room_code = $1 AND client_poll_id IS NOT NULL AND created_at > NOW() - INTERVAL '24 hours';`,
        [roomCode]
      );
      if (count.rows[0].n >= POLL_RESULT_LIMITS.pollsPerClass) {
        await client.query("ROLLBACK;");
        return { status: 409, body: { error: "This class has saved as many polls as it can", code: "TOO_MANY_POLLS" } };
      }
      const creator = !user?.isParticipantToken && isUuid(String(user?.id || "")) ? String(user.id) : null;
      const inserted = await client.query(
        `INSERT INTO polls (room_code, created_by, question, poll_type, correct_option_index, timer_seconds, is_active, ended_at, client_poll_id)
         VALUES ($1, (SELECT id FROM users WHERE id = $2::uuid), $3, $4, $5, $6, FALSE, NOW(), $7)
         RETURNING id;`,
        [roomCode, creator, result.question, result.pollType, result.correctOptionIndex, result.timerSeconds, pollId]
      );
      dbPollId = inserted.rows[0].id;
    }

    if (!keptExisting) {
      // The options and votes are replaced as a whole (votes go with their options).
      await client.query("DELETE FROM poll_options WHERE poll_id = $1;", [dbPollId]);
      const optionIds: string[] = [];
      if (result.options.length > 0) {
        const optionsRes = await client.query(
          `INSERT INTO poll_options (poll_id, option_index, option_text)
           SELECT $1, i - 1, t FROM unnest($2::text[]) WITH ORDINALITY AS o(t, i)
           RETURNING id, option_index;`,
          [dbPollId, result.options]
        );
        for (const row of optionsRes.rows) optionIds[row.option_index] = row.id;
      }

      if (result.voters.length > 0) {
        // A voter is linked to their account only if that account was in this class (once per account).
        const accountIds = result.voters.map((v) => v.userId).filter((id) => isUuid(id));
        const known = new Set<string>();
        if (accountIds.length > 0) {
          const inClass = await client.query(
            `SELECT DISTINCT u.id::text AS id
             FROM room_participants rp JOIN users u ON u.id = rp.user_id
             WHERE rp.room_code = $1 AND rp.user_id = ANY($2::uuid[]);`,
            [roomCode, accountIds]
          );
          for (const row of inClass.rows) known.add(String(row.id).toLowerCase());
        }
        const linked = new Set<string>();
        const now = new Date();
        const rows = result.voters.map((v, order) => {
          const account = isUuid(v.userId) && known.has(v.userId.toLowerCase()) && !linked.has(v.userId.toLowerCase());
          if (account) linked.add(v.userId.toLowerCase());
          return {
            optionId: optionIds[v.optionIndex],
            userId: account ? v.userId : null,
            isCorrect: result.correctOptionIndex === null ? null : v.optionIndex === result.correctOptionIndex,
            votedAt: v.votedAt || now,
            key: v.userId,
            name: v.name,
            order,
          };
        });
        await client.query(
          `INSERT INTO poll_votes (poll_id, option_id, user_id, is_correct, voted_at, voter_key, voter_name, vote_order)
           SELECT $1, * FROM unnest($2::uuid[], $3::uuid[], $4::boolean[], $5::timestamptz[], $6::text[], $7::text[], $8::int[]);`,
          [
            dbPollId,
            rows.map((r) => r.optionId),
            rows.map((r) => r.userId),
            rows.map((r) => r.isCorrect),
            rows.map((r) => r.votedAt.toISOString()),
            rows.map((r) => r.key),
            rows.map((r) => r.name),
            rows.map((r) => r.order),
          ]
        );
      }

      await client.query("COMMIT;");
    }
  } catch (err: any) {
    try {
      await client.query("ROLLBACK;");
    } catch {}
    console.error("[PollResults PUT]:", err.message);
    return { status: 500, body: { error: "Could not save the poll result" } };
  } finally {
    client.release();
  }

  try {
    const [poll] = await readResults(roomCode, { clientPollId: pollId });
    return { status: 200, body: { saved: true, ...(keptExisting ? { kept: "existing" } : {}), poll: poll || null } };
  } catch {
    return { status: 200, body: { saved: true, poll: null } };
  }
}

/**
 * PUT /api/rooms/:roomCode/poll-results/:pollId
 * Saves (or updates) one poll's result. Its tutor only, while the class runs and for a day after.
 */
pollResultsRouter.put(
  "/:roomCode/poll-results/:pollId",
  requireAuth,
  requireClassTutor,
  saveLimiter,
  personSaveLimiter,
  async (req: Request, res: Response) => {
    const pollId = String(req.params.pollId || "");
    if (!POLL_ID.test(pollId)) return res.status(400).json({ error: "Bad poll id", code: "BAD_POLL_RESULT" });
    const parsed = parsePollResult(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error, code: "BAD_POLL_RESULT" });
    const room = (req as any).room;
    const endedLongAgo =
      !room.is_active &&
      (!room.ended_at || Date.now() - new Date(room.ended_at).getTime() > POLL_RESULT_LIMITS.saveWindowAfterEndMs);
    if (endedLongAgo) {
      return res.status(409).json({ error: "This class ended too long ago to save new results", code: "CLASS_CLOSED" });
    }

    const queued = inClassQueue(room.room_code, () => saveResult(room.room_code, pollId, parsed.result, (req as any).user));
    if (!queued) {
      res.setHeader("Retry-After", "2");
      return res.status(429).json({ error: "This class is saving other results. Please retry.", code: "POLL_RESULTS_BUSY" });
    }
    try {
      const { status, body } = await queued;
      return res.status(status).json(body);
    } catch (err: any) {
      console.error("[PollResults PUT]:", err?.message);
      return res.status(500).json({ error: "Could not save the poll result" });
    }
  }
);
