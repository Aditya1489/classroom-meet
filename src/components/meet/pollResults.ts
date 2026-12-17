/**
 * Saved class poll results, the app's side.
 *
 * The class server runs the poll and counts the votes. When a poll ends, the tutor's app sends its
 * result to the backend (PUT /api/rooms/:code/poll-results/:pollId) so the tutor can read it again,
 * in the class ("Earlier polls") and after it (Past Classes). The backend counts and marks the votes
 * itself; the app sends the poll, the answer and who chose what.
 */
import type { PollItem } from "./ClassFeedSidepanel";

/** The class server holds at most this many voters per poll; the backend accepts no more. */
export const MAX_SAVED_VOTERS = 300;
/** The backend keeps names up to this length; longer ones only make the request bigger. */
export const MAX_SAVED_NAME_CHARS = 80;

/** Browsers refuse a keepalive request whose body is over 64 KB; stay under it. */
export const POLL_RESULT_KEEPALIVE_BYTES = 60_000;

/**
 * Whether a save can go with keepalive (so it still finishes if the tutor closes the tab). A very large
 * class's result is over the browsers' keepalive limit and is sent as a normal request instead.
 */
export function fitsKeepalive(payload: string): boolean {
  return new TextEncoder().encode(payload).length < POLL_RESULT_KEEPALIVE_BYTES;
}

export interface PollResultBody {
  question: string;
  options: string[];
  pollType: "mcq" | "multi_correct" | "subjective";
  correctOptionIndex: number | null;
  timerSeconds: number | null;
  voters: { userId: string; userName: string; optionIndex: number; timestamp: number }[];
}

export interface SavedPollVoter {
  name: string;
  optionIndex: number;
  isCorrect: boolean | null;
  votedAt: string | null;
}

export interface SavedPollResult {
  id: string;
  question: string;
  options: string[];
  pollType: "mcq" | "multi_correct" | "subjective";
  correctOptionIndex: number | null;
  timerSeconds: number | null;
  votes: Record<number, number>;
  totalVotes: number;
  voters: SavedPollVoter[];
  endedAt: string | null;
}

const POLL_TYPES = ["mcq", "multi_correct", "subjective"] as const;

const isOptionOf = (value: unknown, options: string[]): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < options.length;

/** The answer to save: the one the tutor gave at launch (`answer`) when it is an option, else the poll's. */
function answerFor(poll: PollItem, answer: number | null | undefined): number | null {
  if (isOptionOf(answer, poll.options)) return answer;
  if (isOptionOf(poll.correctOptionIndex, poll.options)) return poll.correctOptionIndex as number;
  return null;
}

/** What is sent to save a poll's result; null when there is nothing that could be saved. */
export function pollResultBody(poll: PollItem | null | undefined, answer: number | null | undefined): PollResultBody | null {
  if (!poll || typeof poll.id !== "string" || !poll.id || typeof poll.question !== "string" || !poll.question.trim()) {
    return null;
  }
  const options = Array.isArray(poll.options) ? poll.options : [];
  const seen = new Set<string>();
  const voters: PollResultBody["voters"] = [];
  for (const voter of Array.isArray(poll.voters) ? poll.voters : []) {
    if (voters.length >= MAX_SAVED_VOTERS) break;
    const userId = typeof voter?.userId === "string" ? voter.userId : "";
    if (!userId || seen.has(userId) || !isOptionOf(voter.optionIndex, options)) continue;
    seen.add(userId);
    voters.push({
      userId,
      userName: typeof voter.userName === "string" ? voter.userName.slice(0, MAX_SAVED_NAME_CHARS) : "",
      optionIndex: voter.optionIndex as number,
      timestamp: typeof voter.timestamp === "number" ? voter.timestamp : 0,
    });
  }
  return {
    question: poll.question,
    options,
    pollType: POLL_TYPES.find((t) => t === poll.pollType) ?? "mcq",
    correctOptionIndex: answerFor(poll, answer),
    timerSeconds: typeof poll.timerSeconds === "number" ? poll.timerSeconds : null,
    voters,
  };
}

/** One poll's result as text: the same result saved twice need only be sent once. */
export function pollResultKey(pollId: string, body: PollResultBody): string {
  return `${pollId}\n${JSON.stringify(body)}`;
}

/**
 * The polls the tutor's app saves when the class poll changes from `prev` to `next`:
 * - a poll that has ended (also when the server's copy of the end arrives: unchanged ones are skipped);
 * - a live poll that went without ending - replaced by a new one, or no longer held by the server -
 *   as it last stood.
 */
export function pollsToSave(prev: PollItem | null, next: PollItem | null): PollItem[] {
  const out: PollItem[] = [];
  if (prev && prev.isActive && (!next || next.id !== prev.id)) out.push({ ...prev, isActive: false });
  if (next && !next.isActive) out.push(next);
  return out;
}

/** A poll's result as the list shows it, worked out here (before the backend has it, or without one). */
export function localPollResult(poll: PollItem, answer: number | null | undefined): SavedPollResult {
  const body = pollResultBody(poll, answer);
  const options = body?.options ?? [];
  const correct = body?.correctOptionIndex ?? null;
  const votes: Record<number, number> = {};
  options.forEach((_, index) => (votes[index] = 0));
  const voters: SavedPollVoter[] = (body?.voters ?? []).map((v) => {
    votes[v.optionIndex] = (votes[v.optionIndex] || 0) + 1;
    return {
      name: v.userName.trim() || "Participant",
      optionIndex: v.optionIndex,
      isCorrect: correct === null ? null : v.optionIndex === correct,
      votedAt: v.timestamp > 0 ? new Date(v.timestamp).toISOString() : null,
    };
  });
  return {
    id: poll.id,
    question: poll.question,
    options,
    pollType: body?.pollType ?? "mcq",
    correctOptionIndex: correct,
    timerSeconds: body?.timerSeconds ?? null,
    votes,
    totalVotes: voters.length,
    voters,
    endedAt: new Date().toISOString(),
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Reads one saved result from the backend's answer; null when it is not usable. */
function parseOne(raw: any): SavedPollResult | null {
  if (!raw || typeof raw !== "object" || !isText(raw.id) || !isText(raw.question)) return null;
  if (!Array.isArray(raw.options) || !raw.options.every(isText)) return null;
  const options: string[] = raw.options;
  const voters: SavedPollVoter[] = Array.isArray(raw.voters)
    ? raw.voters
        .filter((v: any) => v && isText(v.name) && isOptionOf(v.optionIndex, options))
        .map((v: any) => ({
          name: v.name,
          optionIndex: v.optionIndex,
          isCorrect: typeof v.isCorrect === "boolean" ? v.isCorrect : null,
          votedAt: isText(v.votedAt) ? v.votedAt : null,
        }))
    : [];
  const votes: Record<number, number> = {};
  options.forEach((_, index) => {
    const count = raw.votes && typeof raw.votes === "object" ? raw.votes[index] : 0;
    votes[index] = isWhole(count) ? count : 0;
  });
  return {
    id: raw.id,
    question: raw.question,
    options,
    pollType: POLL_TYPES.find((t) => t === raw.pollType) ?? "mcq",
    correctOptionIndex: isOptionOf(raw.correctOptionIndex, options) ? raw.correctOptionIndex : null,
    timerSeconds: isWhole(raw.timerSeconds) ? raw.timerSeconds : null,
    votes,
    totalVotes: isWhole(raw.totalVotes) ? raw.totalVotes : voters.length,
    voters,
    endedAt: isText(raw.endedAt) ? raw.endedAt : null,
  };
}

/** The saved results in the backend's answer (`{ polls: [...] }`), leaving out any it cannot read. */
export function parsePollResults(json: unknown): SavedPollResult[] {
  const list = json && typeof json === "object" ? (json as any).polls : null;
  if (!Array.isArray(list)) return [];
  return list.map(parseOne).filter((p): p is SavedPollResult => p !== null);
}

/** One saved result from a save answer (`{ poll }`), or null. */
export function parseSavedPoll(json: unknown): SavedPollResult | null {
  return json && typeof json === "object" ? parseOne((json as any).poll) : null;
}

/** The list with this result in it: in place of the same poll, otherwise at the end. */
export function upsertPollResult(list: SavedPollResult[], item: SavedPollResult): SavedPollResult[] {
  const at = list.findIndex((p) => p.id === item.id);
  if (at === -1) return [...list, item];
  const next = list.slice();
  next[at] = item;
  return next;
}
