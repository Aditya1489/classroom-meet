/**
 * The class poll comes from the media server: it holds the poll, counts each vote once and keeps the
 * answer to itself until the tutor ends the poll. These helpers are the page's side of that.
 */
import type { PollItem } from "./ClassFeedSidepanel";

const POLL_TYPES = ["mcq", "multi_correct", "subjective"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optionIndexIn = (value: unknown, optionCount: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < optionCount ? value : null;

/**
 * The poll in a server message, ready to show. `null`: the message is not a poll (the page then keeps
 * what it shows). Counts and voters that make no sense are dropped rather than shown.
 */
export function pollFromServer(payload: unknown, now: number = Date.now()): PollItem | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.id !== "string" || !payload.id) return null;
  if (typeof payload.question !== "string" || !payload.question.trim()) return null;
  if (!Array.isArray(payload.options) || !payload.options.every((option) => typeof option === "string")) return null;
  const options = payload.options as string[];

  const votes: Record<number, number> = {};
  if (isRecord(payload.votes)) {
    for (const [key, count] of Object.entries(payload.votes)) {
      const index = optionIndexIn(Number(key), options.length);
      if (index !== null && typeof count === "number" && Number.isFinite(count) && count >= 1) votes[index] = Math.floor(count);
    }
  }
  const counted = Object.values(votes).reduce((sum, count) => sum + count, 0);
  const total = payload.totalVotes;

  const voters: PollItem["voters"] = [];
  if (Array.isArray(payload.voters)) {
    for (const voter of payload.voters) {
      if (!isRecord(voter) || typeof voter.userId !== "string" || typeof voter.userName !== "string") continue;
      voters.push({
        userId: voter.userId,
        userName: voter.userName,
        optionIndex: optionIndexIn(voter.optionIndex, options.length) ?? undefined,
        timestamp: typeof voter.timestamp === "number" && Number.isFinite(voter.timestamp) ? voter.timestamp : 0,
        isCorrect: typeof voter.isCorrect === "boolean" ? voter.isCorrect : undefined,
      });
    }
  }

  const timer = payload.timerSeconds;
  // The server sends how long is left, not its own clock (which may differ from this device's).
  const left = payload.endsInMs;
  const endsAt =
    payload.isActive === true && typeof left === "number" && Number.isFinite(left) && left >= 0 && left <= MAX_TIME_LIMIT_MS
      ? now + left
      : null;
  return {
    id: payload.id,
    question: payload.question,
    options,
    pollType: POLL_TYPES.find((type) => type === payload.pollType) ?? "mcq",
    timerSeconds: typeof timer === "number" && Number.isFinite(timer) && timer > 0 ? timer : null,
    endsAt,
    isActive: payload.isActive === true,
    correctOptionIndex: optionIndexIn(payload.correctOptionIndex, options.length),
    votes,
    totalVotes: typeof total === "number" && Number.isFinite(total) && total >= 0 ? Math.floor(total) : counted,
    voters,
  };
}

/** What to tell somebody whose vote the server did not count (`code` is the server's reason). */
export function voteRefusedMessage(code: unknown): string {
  if (code === "ALREADY_VOTED") return "You have already voted in this poll.";
  if (code === "POLL_CLOSED") return "This poll has ended.";
  if (code === "TIME_UP") return "Time is up for this poll.";
  if (code === "WRONG_POLL" || code === "NO_POLL") return "This poll is no longer open.";
  return "Your vote was not counted. Please try again.";
}

/** The longest time limit the media server keeps (an hour). */
const MAX_TIME_LIMIT_MS = 3600 * 1000;

/**
 * The time limits a tutor can choose, in seconds (null: none - the tutor ends the poll). When the time
 * is up the media server ends the poll itself and everybody sees the result.
 */
export const POLL_TIME_LIMITS: ReadonlyArray<number | null> = [null, 30, 60, 120, 300];

export function timeLimitLabel(seconds: number | null): string {
  if (seconds === null) return "No limit";
  return seconds < 60 ? `${seconds} s` : `${seconds / 60} min`;
}

/** The countdown, as m:ss. */
export function timeLeftText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** What the media server accepts in a new poll (see its socket/polls.ts). */
export const POLL_FORM_LIMITS = { questionChars: 1000, optionChars: 300, options: 20 } as const;

/**
 * Why this poll cannot be sent to the class, in words for the tutor; null when it can. Checked before
 * anything is sent, so the tutor's form stays as typed and can be shortened.
 */
export function pollTooLongMessage(question: string, options: string[]): string | null {
  if (question.length > POLL_FORM_LIMITS.questionChars) {
    return "The question is too long. Please keep it under 1,000 characters.";
  }
  if (options.length > POLL_FORM_LIMITS.options) return "A poll can have 20 options at most.";
  if (options.some((option) => option.length > POLL_FORM_LIMITS.optionChars)) {
    return "An option is too long. Please keep each option under 300 characters.";
  }
  return null;
}
