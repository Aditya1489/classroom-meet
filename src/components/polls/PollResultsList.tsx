import React, { useState } from "react";
import { CheckCircle2, ChevronDown, Users, XCircle } from "lucide-react";
import type { SavedPollResult } from "../meet/pollResults";
import { timeLimitLabel } from "../meet/pollSync";

/**
 * Saved poll results, one card per poll: the question, each option's share (the answer marked), and on
 * request who chose what. Used in the class ("Earlier polls") and in Past Classes.
 */
interface PollResultsListProps {
  polls: SavedPollResult[];
  /** Past Classes: show the date too. In the class the time is enough. */
  showDate?: boolean;
}

const letter = (index: number) => String.fromCharCode(65 + index);

function endedText(endedAt: string | null, showDate: boolean): string {
  if (!endedAt) return "";
  const when = new Date(endedAt);
  if (Number.isNaN(when.getTime())) return "";
  return showDate
    ? when.toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
    : when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

const PollResultCard: React.FC<{ poll: SavedPollResult; showDate: boolean }> = ({ poll, showDate }) => {
  const [showVoters, setShowVoters] = useState(false);
  const ended = endedText(poll.endedAt, showDate);
  const meta = [
    ended && `Ended ${ended}`,
    `${poll.totalVotes} ${poll.totalVotes === 1 ? "vote" : "votes"}`,
    poll.timerSeconds ? `${timeLimitLabel(poll.timerSeconds)} limit` : "",
  ].filter(Boolean);
  const votersId = `poll-voters-${poll.id}`;

  return (
    <li className="bg-zinc-900 border border-white/10 rounded-xl p-3 space-y-2">
      <div>
        <p className="text-[13px] font-bold text-white leading-snug break-words">{poll.question}</p>
        <p className="text-[11px] text-zinc-400 mt-0.5">{meta.join(" · ")}</p>
      </div>

      {poll.options.length > 0 ? (
        <ul className="space-y-1.5" aria-label="Results">
          {poll.options.map((option, index) => {
            const count = poll.votes[index] || 0;
            const percent = poll.totalVotes > 0 ? Math.round((count / poll.totalVotes) * 100) : 0;
            const isAnswer = poll.correctOptionIndex === index;
            return (
              <li
                key={index}
                className={`relative overflow-hidden rounded-lg border px-2.5 py-1.5 text-xs ${
                  isAnswer ? "border-emerald-500/40" : "border-white/10"
                } bg-zinc-950/60`}
              >
                <div
                  aria-hidden="true"
                  className={`absolute inset-y-0 left-0 ${isAnswer ? "bg-emerald-500/20" : "bg-[#1a73e8]/20"}`}
                  style={{ width: `${percent}%` }}
                />
                <div className="relative flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="font-bold text-zinc-300 shrink-0">{letter(index)}</span>
                    <span className="text-white break-words min-w-0">{option}</span>
                    {isAnswer && (
                      <span className="flex items-center gap-0.5 text-emerald-400 font-semibold shrink-0">
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Answer
                      </span>
                    )}
                  </span>
                  <span className="font-bold text-zinc-300 shrink-0">
                    {percent}% <span className="font-normal text-zinc-400">({count})</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[11px] text-zinc-400">A written-answer poll: there were no choices to count.</p>
      )}

      {poll.voters.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowVoters((open) => !open)}
            aria-expanded={showVoters}
            aria-controls={votersId}
            className="flex items-center gap-1 text-[11px] font-semibold text-[#8ab4f8] hover:text-white rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#8ab4f8] py-1"
          >
            <Users className="w-3.5 h-3.5" aria-hidden="true" />
            Who chose what ({poll.voters.length})
            <ChevronDown className={`w-3.5 h-3.5 ${showVoters ? "rotate-180" : ""}`} aria-hidden="true" />
          </button>
          {showVoters && (
            <ul id={votersId} className="mt-1 space-y-1">
              {poll.voters.map((voter, index) => (
                <li
                  key={`${voter.name}-${index}`}
                  className="flex items-center justify-between gap-2 rounded-md bg-zinc-950/80 border border-white/5 px-2 py-1 text-[11px]"
                >
                  <span className="text-white break-words min-w-0">{voter.name}</span>
                  <span className="flex items-center gap-1 shrink-0">
                    <span className="text-zinc-300">{letter(voter.optionIndex)}</span>
                    {voter.isCorrect === true && (
                      <span className="flex items-center gap-0.5 text-emerald-400 font-semibold">
                        <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                        Correct
                      </span>
                    )}
                    {voter.isCorrect === false && (
                      <span className="flex items-center gap-0.5 text-red-300 font-semibold">
                        <XCircle className="w-3 h-3" aria-hidden="true" />
                        Wrong
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
};

export const PollResultsList: React.FC<PollResultsListProps> = ({ polls, showDate = false }) => (
  <ul className="space-y-2">
    {polls.map((poll) => (
      <PollResultCard key={poll.id} poll={poll} showDate={showDate} />
    ))}
  </ul>
);
