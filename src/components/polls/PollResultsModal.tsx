import React, { useCallback, useEffect, useRef, useState } from "react";
import { BarChart2, Loader2, X } from "lucide-react";
import { dbClient } from "../../lib/dbClient";
import { parsePollResults, type SavedPollResult } from "../meet/pollResults";
import { PollResultsList } from "./PollResultsList";

/** Past Classes: the saved poll results of one class, for its tutor. */
interface PollResultsModalProps {
  roomCode: string;
  title: string;
  onClose: () => void;
}

type LoadState = { kind: "loading" } | { kind: "ready"; polls: SavedPollResult[] } | { kind: "error"; text: string };

export const PollResultsModal: React.FC<PollResultsModalProps> = ({ roomCode, title, onClose }) => {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const closeRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    const res = await dbClient.getPollResults(roomCode);
    if (res.ok) {
      setState({ kind: "ready", polls: parsePollResults(res.json) });
    } else if (res.status === 404) {
      // The class never ran (nothing was saved for it).
      setState({ kind: "ready", polls: [] });
    } else if (res.status === 401 || res.status === 403) {
      setState({ kind: "error", text: "Only the class's tutor can see its poll results." });
    } else {
      setState({ kind: "error", text: "The poll results could not be loaded." });
    }
  }, [roomCode]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-3"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="poll-results-title"
        className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-2xl border border-white/10 bg-zinc-950 p-4 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="min-w-0">
            <h2 id="poll-results-title" className="flex items-center gap-1.5 text-sm font-bold text-white">
              <BarChart2 className="w-4 h-4 text-[#f59e0b]" aria-hidden="true" />
              Poll results
            </h2>
            <p className="text-[11px] text-zinc-400 break-words">{title}</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close poll results"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#f59e0b]"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {state.kind === "loading" && (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-400" role="status">
            <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            Loading poll results…
          </div>
        )}
        {state.kind === "error" && (
          <div className="py-8 text-center space-y-3" role="alert">
            <p className="text-xs text-zinc-300">{state.text}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="px-3 py-1.5 rounded-lg bg-white/10 text-xs font-semibold text-white hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#f59e0b]"
            >
              Try again
            </button>
          </div>
        )}
        {state.kind === "ready" &&
          (state.polls.length === 0 ? (
            <p className="py-10 text-center text-xs text-zinc-400">No polls were saved for this class.</p>
          ) : (
            <PollResultsList polls={state.polls} showDate />
          ))}
      </div>
    </div>
  );
};
