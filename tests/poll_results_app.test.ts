/**
 * The app side of saved poll results (PRA-xx): what the tutor's app saves and when, and where the
 * saved results are shown. Pure helpers are run; the wiring in the React files is checked in the source.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  pollResultBody,
  pollResultKey,
  pollsToSave,
  parsePollResults,
  upsertPollResult,
  localPollResult,
  MAX_SAVED_VOTERS,
} from "../src/components/meet/pollResults";
import type { PollItem } from "../src/components/meet/ClassFeedSidepanel";

const read = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");

const live = (overrides: Partial<PollItem> = {}): PollItem => ({
  id: "poll_1",
  question: "Which colour is the sky?",
  options: ["Green", "Blue"],
  pollType: "mcq",
  correctOptionIndex: null,
  timerSeconds: null,
  isActive: true,
  votes: { 1: 1 },
  totalVotes: 1,
  voters: [{ userId: "u-asha", userName: "Asha", optionIndex: 1, timestamp: 1000 }],
  ...overrides,
});
const ended = (overrides: Partial<PollItem> = {}): PollItem => live({ isActive: false, correctOptionIndex: 1, ...overrides });

describe("Saved poll results: the app", () => {
  it("PRA-01: the saved result carries the poll, the answer and each vote - never counts or marks", () => {
    const body = pollResultBody(ended({ votes: { 0: 50 }, totalVotes: 50 }), undefined)!;
    assert.deepEqual(body, {
      question: "Which colour is the sky?",
      options: ["Green", "Blue"],
      pollType: "mcq",
      correctOptionIndex: 1,
      timerSeconds: null,
      voters: [{ userId: "u-asha", userName: "Asha", optionIndex: 1, timestamp: 1000 }],
    });
    assert.equal(pollResultBody(live(), 0)!.correctOptionIndex, 0, "the answer the tutor gave at launch wins");
    assert.equal(pollResultBody(ended({ correctOptionIndex: 1 }), 7)!.correctOptionIndex, 1, "an answer that is no option is ignored");
    assert.equal(pollResultBody(live({ correctOptionIndex: null }), null)!.correctOptionIndex, null);
    assert.equal(pollResultBody(live({ id: "" }), null), null, "a poll without an id is not saved");
  });

  it("PRA-02: voters that cannot be saved are left out; one person counts once; at most 300", () => {
    const voters = [
      { userId: "a", userName: "A", optionIndex: 0, timestamp: 1 },
      { userId: "a", userName: "A again", optionIndex: 1, timestamp: 2 },
      { userId: "", userName: "No id", optionIndex: 0, timestamp: 3 },
      { userId: "b", userName: "No choice", timestamp: 4 },
      { userId: "c", userName: "Bad choice", optionIndex: 5, timestamp: 5 },
      ...Array.from({ length: 400 }, (_, i) => ({ userId: `g${i}`, userName: `G${i}`, optionIndex: 1, timestamp: 10 + i })),
    ] as PollItem["voters"];
    const body = pollResultBody(ended({ voters }), undefined)!;
    assert.equal(body.voters.length, MAX_SAVED_VOTERS);
    assert.equal(MAX_SAVED_VOTERS, 300);
    assert.deepEqual(body.voters[0], { userId: "a", userName: "A", optionIndex: 0, timestamp: 1 });
    assert.ok(!body.voters.some((v) => v.userId === "" || v.userId === "b" || v.userId === "c"));
    const long = pollResultBody(ended({ voters: [{ userId: "x", userName: "N".repeat(500), optionIndex: 0, timestamp: 1 }] as PollItem["voters"] }), undefined)!;
    assert.equal(long.voters[0].userName.length, 80, "a long name is cut to what the backend keeps");
  });

  it("PRA-03: which polls the tutor's app saves when the class poll changes", () => {
    const A = live({ id: "A" });
    const B = live({ id: "B" });
    const names = (list: PollItem[]) => list.map((p) => `${p.id}:${p.isActive ? "live" : "ended"}`);
    assert.deepEqual(names(pollsToSave(null, A)), [], "launching saves nothing yet");
    assert.deepEqual(names(pollsToSave(A, { ...A, totalVotes: 2 })), [], "a vote saves nothing yet");
    assert.deepEqual(names(pollsToSave(A, { ...A, isActive: false })), ["A:ended"], "ending it saves it");
    assert.deepEqual(names(pollsToSave({ ...A, isActive: false }, { ...A, isActive: false })), ["A:ended"], "the server's copy of the end (same content is skipped later)");
    assert.deepEqual(names(pollsToSave(A, B)), ["A:ended"], "a live poll replaced by another is saved as it last stood");
    assert.deepEqual(names(pollsToSave(A, null)), ["A:ended"], "a live poll the server no longer holds is saved as it last stood");
    assert.deepEqual(names(pollsToSave({ ...A, isActive: false }, null)), [], "dismissing an ended poll saves nothing more");
    assert.deepEqual(names(pollsToSave({ ...A, isActive: false }, B)), [], "it was saved when it ended");
  });

  it("PRA-04: the same result is recognised, a changed one is not", () => {
    const a = pollResultBody(ended(), undefined)!;
    const b = pollResultBody(ended(), undefined)!;
    const c = pollResultBody(ended({ voters: [...ended().voters, { userId: "u2", userName: "B", optionIndex: 0, timestamp: 2 }] }), undefined)!;
    assert.equal(pollResultKey("poll_1", a), pollResultKey("poll_1", b));
    assert.notEqual(pollResultKey("poll_1", a), pollResultKey("poll_1", c));
    assert.notEqual(pollResultKey("poll_1", a), pollResultKey("poll_2", a));
  });

  it("PRA-05: saved results from the server are read carefully", () => {
    const good = {
      id: "poll_1",
      question: "Q",
      options: ["A", "B"],
      pollType: "mcq",
      correctOptionIndex: 1,
      timerSeconds: 60,
      votes: { 0: 1, 1: 2 },
      totalVotes: 3,
      voters: [{ name: "Asha", optionIndex: 1, isCorrect: true, votedAt: "2026-12-17T10:00:00Z" }],
      endedAt: "2026-12-17T10:01:00Z",
    };
    const parsed = parsePollResults({ polls: [good, { id: 5 }, null, "x", { ...good, id: "poll_2", options: "no" }] });
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].votes, { 0: 1, 1: 2 });
    assert.equal(parsed[0].voters[0].name, "Asha");
    assert.deepEqual(parsePollResults(null), []);
    assert.deepEqual(parsePollResults({ polls: "none" }), []);
  });

  it("PRA-06: the list keeps one entry per poll", () => {
    const one = localPollResult(ended(), undefined);
    const list = upsertPollResult([], one);
    assert.equal(list.length, 1);
    const again = upsertPollResult(list, { ...one, totalVotes: 9 });
    assert.equal(again.length, 1);
    assert.equal(again[0].totalVotes, 9);
    assert.equal(upsertPollResult(again, { ...one, id: "poll_2" }).length, 2);
  });

  it("PRA-07: a result shown before the server has it is counted and marked from the votes", () => {
    const r = localPollResult(
      ended({
        voters: [
          { userId: "a", userName: "A", optionIndex: 1, timestamp: 1 },
          { userId: "b", userName: "B", optionIndex: 0, timestamp: 2 },
        ],
        votes: { 0: 40 },
        totalVotes: 40,
      }),
      undefined
    );
    assert.deepEqual(r.votes, { 0: 1, 1: 1 });
    assert.equal(r.totalVotes, 2);
    assert.deepEqual(r.voters.map((v) => [v.name, v.isCorrect]), [["A", true], ["B", false]]);
  });

  it("PRA-08: the app talks to the backend for this", () => {
    const db = read("src/lib/dbClient.ts");
    assert.match(db, /async savePollResult\(/);
    assert.match(db, /poll-results\/\$\{encodeURIComponent\(pollId\)\}/);
    assert.match(db, /method: "PUT"/);
    // keepalive only below the browsers' 64 KB keepalive limit, or a very large class's save would fail
    assert.match(db, /const keepalive = fitsKeepalive\(payload\)/);
    assert.match(db, /send\(keepalive\)\.catch\(/, "a refused keepalive save is sent again as a normal request");
    assert.match(db, /\?session=current/);
    assert.match(db, /async getPollResults\(/);
  });

  it("PRA-09: only the tutor's app of a real class saves; class end saves a live poll first", () => {
    const src = read("src/components/meet/MeetingRoom.tsx");
    assert.match(src, /pollsToSave\(/);
    assert.match(src, /if \(!isHostRef\.current\) return;/);
    assert.match(src, /isDemoClass/);
    const end = src.slice(src.indexOf("const handleEndClassClick"), src.indexOf("// All participants list"));
    assert.ok(end.indexOf("saveLivePollAtClassEnd") > -1, "class end saves a live poll");
    assert.ok(end.indexOf("saveLivePollAtClassEnd") < end.indexOf("dbClient.endMeeting"), "before the class is ended on the backend");
    assert.match(src, /dbClient\.getPollResults\(meetingCode, \{ currentSession: true \}\)/, "in the class: this session's polls only");
    assert.match(src, /earlierPolls=\{/);
  });

  it("PRA-10: earlier polls are shown to the tutor only, without the poll on the card above", () => {
    const panel = read("src/components/meet/ClassFeedSidepanel.tsx");
    assert.match(panel, /earlierPolls\?: SavedPollResult\[\]/);
    assert.match(panel, /isHost && shownEarlierPolls\.length > 0/);
    assert.match(panel, /<PollResultsList/);
  });

  it("PRA-11: Past Classes offers the results for classes the user taught", () => {
    const sched = read("src/components/schedule/MyScheduleView.tsx");
    assert.match(sched, /PollResultsModal/);
    assert.match(sched, /c\.tutor_id === profile\?\.id/);
    assert.match(sched, /Poll results/);
  });
});

describe("Saved poll results: keepalive", () => {
  it("PRA-12: a typical result goes with keepalive; one over the browsers' 64 KB limit does not", async () => {
    const { fitsKeepalive, POLL_RESULT_KEEPALIVE_BYTES } = await import("../src/components/meet/pollResults");
    const body = (idLen: number, name: string) => JSON.stringify({
      question: "Q", options: ["a", "b"], pollType: "mcq", correctOptionIndex: 0, timerSeconds: null,
      voters: Array.from({ length: 300 }, (_, i) => ({ userId: `u${i}`.padEnd(idLen, "x"), userName: name, optionIndex: i % 2, timestamp: 1 })),
    });
    const typical = body(20, "Student name");
    const huge = body(120, "N".repeat(80));
    assert.ok(POLL_RESULT_KEEPALIVE_BYTES < 64 * 1024);
    assert.equal(fitsKeepalive(typical), true, `typical 300-student class: ${Buffer.byteLength(typical)} bytes`);
    assert.equal(fitsKeepalive(huge), false, `largest allowed: ${Buffer.byteLength(huge)} bytes`);
    // counted in bytes, not characters: 25,000 Hindi letters are 75,000 bytes
    assert.equal(fitsKeepalive("\u0915".repeat(25_000)), false);
    assert.equal(fitsKeepalive("a".repeat(25_000)), true);
  });
});
