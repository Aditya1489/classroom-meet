/**
 * The class poll comes from the media server.
 *
 * Before, the class page only ever showed a poll its own tab had made: the tutor's poll never reached
 * a student, and a vote was sent as the voter's whole edited copy of the poll (counts, names and all).
 * Now the server holds the poll. The page shows what the server sends (after checking its shape), and a
 * vote is two things only: which poll and which option.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  pollFromServer,
  voteRefusedMessage,
  pollTooLongMessage,
  POLL_FORM_LIMITS,
  POLL_TIME_LIMITS,
  timeLimitLabel,
  timeLeftText,
} from "../src/components/meet/pollSync";

const read = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf8");
const serverPoll = (extra: Record<string, unknown> = {}) => ({
  id: "poll_1",
  question: "2 + 2 = ?",
  options: ["3", "4", "5"],
  pollType: "mcq",
  timerSeconds: 30,
  isActive: true,
  correctOptionIndex: null,
  votes: { 1: 2, 0: 1 },
  totalVotes: 3,
  voters: [
    { userId: "u1", userName: "Asha", optionIndex: 1, timestamp: 10 },
    { userId: "u2", userName: "Ravi", optionIndex: 0, timestamp: 11 },
    { userId: "u3", userName: "Meera", optionIndex: 1, timestamp: 12 },
  ],
  ...extra,
});

describe("Class poll: what the page takes from the server", () => {
  it("PS-01: the server's poll is shown as it is", () => {
    const poll = pollFromServer(serverPoll());
    assert.ok(poll);
    assert.equal(poll.id, "poll_1");
    assert.equal(poll.question, "2 + 2 = ?");
    assert.deepEqual(poll.options, ["3", "4", "5"]);
    assert.equal(poll.isActive, true);
    assert.equal(poll.correctOptionIndex, null);
    assert.deepEqual(poll.votes, { 0: 1, 1: 2 });
    assert.equal(poll.totalVotes, 3);
    assert.deepEqual(poll.voters.map((v) => v.userName), ["Asha", "Ravi", "Meera"]);
  });

  it("PS-02: an ended poll keeps its answer and who was right", () => {
    const poll = pollFromServer(
      serverPoll({ isActive: false, correctOptionIndex: 1, voters: [{ userId: "u1", userName: "Asha", optionIndex: 1, timestamp: 10, isCorrect: true }, { userId: "u2", userName: "Ravi", optionIndex: 0, timestamp: 11, isCorrect: false }] })
    );
    assert.ok(poll);
    assert.equal(poll.isActive, false);
    assert.equal(poll.correctOptionIndex, 1);
    assert.deepEqual(poll.voters.map((v) => v.isCorrect), [true, false]);
  });

  it("PS-03: anything that is not a poll is ignored (the page keeps what it shows)", () => {
    const notPolls: unknown[] = [
      null, undefined, "poll", 7, true, [], [serverPoll()],
      {}, { id: "poll_1", optionIndex: 1 },                                   // a bare vote, as an older server would pass it on
      serverPoll({ id: "" }), serverPoll({ id: 5 }),
      serverPoll({ question: "" }), serverPoll({ question: "   " }), serverPoll({ question: { html: "<b>" } }),
      serverPoll({ options: "3,4,5" }), serverPoll({ options: ["3", 4] }), serverPoll({ options: [{ id: "a", text: "3" }] }),
    ];
    for (const value of notPolls) assert.equal(pollFromServer(value), null, JSON.stringify(value)?.slice(0, 70));
  });

  it("PS-04: odd numbers and odd voters cannot break the page", () => {
    const poll = pollFromServer(
      serverPoll({
        votes: { 0: -4, 1: 2.9, 2: "many", 7: 100, x: 3 },
        totalVotes: Number.NaN,
        correctOptionIndex: 9,
        timerSeconds: "soon",
        pollType: "weird",
        voters: [null, "voter", { userId: "u1" }, { userId: "u1", userName: "Asha", optionIndex: 1, timestamp: 5, isCorrect: "yes" }, { userId: 3, userName: "X" }],
      })
    );
    assert.ok(poll);
    assert.deepEqual(poll.votes, { 1: 2 });
    assert.equal(poll.totalVotes, 2, "a missing total is the sum of the counts");
    assert.equal(poll.correctOptionIndex, null);
    assert.equal(poll.timerSeconds, null);
    assert.equal(poll.pollType, "mcq");
    assert.equal(poll.voters.length, 1);
    assert.equal(poll.voters[0].userName, "Asha");
    assert.equal(poll.voters[0].isCorrect, undefined);
    const bare = pollFromServer({ id: "p", question: "Explain.", options: [], isActive: true });
    assert.ok(bare);
    assert.deepEqual([bare.votes, bare.totalVotes, bare.voters], [{}, 0, []]);
    assert.equal(pollFromServer(serverPoll({ isActive: "yes" }))?.isActive, false, "only a real true is live");
  });

  it("PS-05: each reason the server gives for not counting a vote has a plain sentence", () => {
    assert.match(voteRefusedMessage("ALREADY_VOTED"), /already voted/i);
    assert.match(voteRefusedMessage("POLL_CLOSED"), /ended/i);
    assert.match(voteRefusedMessage("WRONG_POLL"), /no longer open/i);
    assert.match(voteRefusedMessage("NO_POLL"), /no longer open/i);
    for (const code of ["BAD_OPTION", "REFUSED", "POLL_FULL", "", undefined, null, 5]) assert.match(voteRefusedMessage(code as any), /not counted/i);
  });

  it("PS-06: the engine hands the server's poll to the class page", () => {
    const engine = read("src/engine/mediasoupClient.ts");
    assert.match(engine, /public onPollUpdate\?: \(poll: unknown\) => void;/);
    assert.match(engine, /this\.socket\.on\("poll:update", \(poll: unknown\) => \{\s*if \(this\.serverPolls\) this\.onPollUpdate\?\.\(poll\);\s*\}\);/);
  });

  it("PS-06b: polls are shown only from a server that holds the poll itself", () => {
    // An older media server passed on any poll a student sent. The page must not start showing those.
    const engine = read("src/engine/mediasoupClient.ts");
    assert.match(engine, /public serverPolls = false;/);
    assert.match(engine, /this\.serverPolls = false;\n/, "forgotten on every new connection");
    assert.match(engine, /this\.serverPolls = Boolean\(data\?\.features\?\.polls\);/);
    const room = read("src/components/meet/MeetingRoom.tsx");
    assert.match(room, /const joinedPoll = roomData\?\.features\?\.polls \? pollFromServer\(roomData\?\.activePoll\) : null;/);
    // ...and nothing about polls is sent to a server that would pass it on as "the class poll".
    const launch = room.slice(room.indexOf("const handleLaunchPoll = "), room.indexOf("// Vote Poll"));
    assert.ok(launch.indexOf("if (!engineRef.current?.serverPolls) {") > 0 && launch.indexOf("if (!engineRef.current?.serverPolls) {") < launch.indexOf('emitSignal("poll:update"'));
    const vote = room.slice(room.indexOf("const handleVotePoll = "), room.indexOf("// End Poll"));
    assert.ok(vote.indexOf("if (!engineRef.current?.serverPolls) {") > 0 && vote.indexOf("if (!engineRef.current?.serverPolls) {") < vote.indexOf('"poll:vote"'));
  });

  it("PS-07: the class page shows the server's poll - live, and when joining", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    assert.match(room, /import \{ pollFromServer, voteRefusedMessage, pollTooLongMessage \} from "\.\/pollSync";/);
    const start = room.indexOf("engine.onPollUpdate = (payload) => {");
    assert.ok(start > 0, "the page listens for the poll");
    const block = room.slice(start, start + 1200);
    assert.match(block, /const poll = pollFromServer\(payload\);\s*if \(!poll\) return;/);
    assert.match(block, /setActivePoll\(poll\);/);
    assert.match(block, /setHasVotedPoll\(false\);/, "a new poll can be answered again");
    assert.match(block, /setActiveSideTab\("polls"\);/, "a student is taken to a new poll");
    assert.match(block, /toast\.dismiss\("poll-launch"\);/, "no message is left lying over the poll");
    assert.doesNotMatch(block, /toast\.(info|success|message)\(/, "the open panel is the notice (a message would cover the vote button on a phone)");
    assert.match(room, /setHasVotedPoll\(roomData\?\.pollVoted === true\);/);
    assert.doesNotMatch(room, /setActivePoll\(roomData\.activePoll\)/, "the joiner's poll is checked like any other");
  });

  it("PS-08: a vote sends only the poll and the option - no counts, no names", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    const start = room.indexOf("const handleVotePoll = (optionIndex: number) => {");
    const block = room.slice(start, room.indexOf("// End Poll", start));
    assert.match(block, /emitSignal\(\s*"poll:vote",\s*\{ id: pollId, optionIndex \},/);
    assert.doesNotMatch(block, /voters|totalVotes|userName|myUserId|currentVotes/);
    assert.match(block, /voteRefusedMessage\(/);
  });

  it("PS-09: the choice made in one poll does not carry over to the next", () => {
    const panel = read("src/components/meet/ClassFeedSidepanel.tsx");
    assert.match(panel, /useEffect\(\(\) => \{\s*setSelectedVoteIndex\(null\);\s*\}, \[activePoll\?\.id\]\);/);
  });
  it("PS-10: a poll that cannot be sent keeps the tutor's form as typed", () => {
    // The media server accepts a question up to 1000 characters, options up to 300, 20 options.
    assert.deepEqual(POLL_FORM_LIMITS, { questionChars: 1000, optionChars: 300, options: 20 });
    assert.equal(pollTooLongMessage("2 + 2?", ["3", "4"]), null);
    assert.equal(pollTooLongMessage("q".repeat(1000), ["o".repeat(300), "b"]), null);
    assert.match(String(pollTooLongMessage("q".repeat(1001), ["a", "b"])), /question is too long/i);
    assert.match(String(pollTooLongMessage("q", ["a", "o".repeat(301)])), /option is too long/i);
    assert.match(String(pollTooLongMessage("q", Array.from({ length: 21 }, (_, i) => `o${i}`))), /20 options/);

    // The class page says whether the poll went out; the form is only cleared when it did.
    const room = read("src/components/meet/MeetingRoom.tsx");
    const launch = room.slice(room.indexOf("const handleLaunchPoll = "), room.indexOf("// Vote Poll"));
    assert.match(launch, /\}\): boolean => \{/);
    assert.match(launch, /if \(!engineRef\.current\?\.serverPolls\) \{[\s\S]*?return false;\s*\}/);
    assert.match(launch, /const tooLong = pollTooLongMessage\(pollData\.question, pollData\.options\);\s*if \(tooLong\) \{[\s\S]*?return false;\s*\}/);
    assert.ok(launch.indexOf("pollTooLongMessage(") < launch.indexOf('emitSignal("poll:update"'), "checked before anything is sent");
    assert.match(launch, /return true;\s*\};\s*$/);
    const panel = read("src/components/meet/ClassFeedSidepanel.tsx");
    assert.match(panel, /const launched = onLaunchPoll\(\{[\s\S]*?\}\);\s*\/\/[^\n]*\n\s*if \(launched === false\) return;\s*\n\s*setNewQuestion\(""\);/);
  });
  it("PS-11: the answer goes to the server at launch; ending sends three fields and listens for the answer", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    // Launch: the server keeps the answer to itself while the poll is live, and still has it if the
    // tutor's page is reloaded before the poll ends. (Launch is refused for a server that would pass it on.)
    const launch = room.slice(room.indexOf("const handleLaunchPoll = "), room.indexOf("// Vote Poll"));
    // (the whole poll with the answer; only this page's own clock is left out - see PS-17)
    assert.match(launch, /correctOptionIndex: pollData\.correctOptionIndex,/);
    assert.match(launch, /const \{ endsAt: _endsAt, \.\.\.toSend \} = newPoll;/);
    assert.match(launch, /emitSignal\("poll:update", \{ \.\.\.toSend, timeLimitSeconds: timeLimit \}, \(answer: any\) => \{/);
    assert.doesNotMatch(launch, /correctOptionIndex: null \}/);

    // End: not the whole poll with every voter's name (a class could make that too big to be accepted).
    const end = room.slice(room.indexOf("const handleEndPoll = "), room.indexOf("// Approve speaking request"));
    assert.match(end, /emitSignal\(\s*"poll:update",\s*\{ id: before\.id, isActive: false, correctOptionIndex: answerKey \},\s*\(answer: any\) => \{/);
    assert.doesNotMatch(end, /emitSignal\("poll:update", endedPoll\)/);
    assert.match(end, /if \(!engineRef\.current\?\.serverPolls\) return;/, "nothing is sent to a server that would pass it on as the class poll");
    assert.match(end, /if \(answer\?\.ok !== false \|\| answer\?\.code === "BAD_POLL"\) return;/);
    assert.match(end, /setActivePoll\(\(current\) => \(current\?\.id === before\.id \? before : current\)\);/, "not ended for the class: the tutor's page says so and shows it open again");
    assert.match(end, /toast\.error\("The poll could not be ended for the class\. Please try again\.", \{ id: "poll-end" \}\);/);
  });

  it("PS-12: a poll the server no longer holds is not left open on the page", () => {
    // The server was restarted, or the class was ended and started again: nobody can answer that poll.
    const room = read("src/components/meet/MeetingRoom.tsx");
    const start = room.indexOf("const joinedPoll = ");
    const block = room.slice(start, start + 2000);
    assert.match(block, /\} else if \(roomData\?\.features\?\.polls\) \{[\s\S]*?setActivePoll\(\(current\) => \(current\?\.isActive \? null : current\)\);\s*\}/);
  });
  it("PS-13: a student sees the bars and percentages only after voting (or once the poll has ended)", () => {
    // Before voting a student would otherwise just copy the majority. The tutor always sees them.
    const panel = read("src/components/meet/ClassFeedSidepanel.tsx");
    const view = panel.slice(panel.indexOf("{/* Voting Options */}"), panel.indexOf("{/* Submit Vote Button"));
    assert.ok(view.length > 0, "the live poll's options are where they were");
    assert.match(panel, /const showResults = isHost \|\| !activePoll\?\.isActive \|\| hasVoted;/);
    assert.match(view, /\{showResults && \(\s*<div\s+className="absolute inset-y-0 left-0 bg-\[#f59e0b\]\/20/, "the bar only then");
    assert.match(view, /\{showResults && \(\s*<span className="font-bold text-zinc-300 text-\[11px\]">\s*\{percent\}%/, "the percentage only then");
    assert.equal((view.match(/(?<!\$)\{percent\}%/g) || []).length, 1, "no other place shows the percentage");
    assert.equal((view.match(/width: `\$\{percent\}%`/g) || []).length, 1, "no other bar");
  });
  it("PS-14: the time left the server sends becomes a deadline on this page's clock", () => {
    // The server sends how long is left (not its own clock, which may differ from this device's).
    assert.equal(pollFromServer(serverPoll({ endsInMs: 25000 }), 1000)?.endsAt, 26000);
    assert.equal(pollFromServer(serverPoll({ endsInMs: 0 }), 1000)?.endsAt, 1000);
    assert.equal(pollFromServer(serverPoll({ isActive: false, endsInMs: 25000 }), 1000)?.endsAt, null, "ended: no deadline");
    assert.equal(pollFromServer(serverPoll(), 1000)?.endsAt, null, "an older server (only timerSeconds 30): no deadline");
    for (const bad of [-1, NaN, Infinity, "25000", 3600001, null, {}]) {
      assert.equal(pollFromServer(serverPoll({ endsInMs: bad }), 1000)?.endsAt, null, `not a time left: ${String(bad)}`);
    }
  });

  it("PS-15: the time limit's words: the choices, the countdown and a late vote", () => {
    assert.deepEqual([...POLL_TIME_LIMITS], [null, 30, 60, 120, 300]);
    assert.deepEqual(POLL_TIME_LIMITS.map(timeLimitLabel), ["No limit", "30 s", "1 min", "2 min", "5 min"]);
    assert.deepEqual([0, 5, 59, 60, 65, 300, -3, 7.9].map(timeLeftText), ["0:00", "0:05", "0:59", "1:00", "1:05", "5:00", "0:00", "0:07"]);
    assert.equal(voteRefusedMessage("TIME_UP"), "Time is up for this poll.");
  });

  it("PS-16: the tutor may choose a time limit (none by default); everybody sees the countdown", () => {
    const panel = read("src/components/meet/ClassFeedSidepanel.tsx");
    assert.match(panel, /const \[newTimer, setNewTimer\] = useState<number \| null>\(null\);/, "no limit unless the tutor chooses one");
    assert.match(panel, /\{pollTimerAvailable && \(/, "the choice only with a server that keeps the time");
    assert.match(panel, /POLL_TIME_LIMITS\.map\(\(limit\) =>/);
    assert.match(panel, /onClick=\{\(\) => setNewTimer\(limit\)\}/);
    assert.match(panel, /timerSeconds: pollTimerAvailable \? newTimer : null,/);
    assert.match(panel, /setNewCorrectOption\(null\);\s*setNewTimer\(null\);/, "after a launch the next poll starts with no limit again");
    assert.match(panel, /role="timer"/);
    // the ticking countdown is its own component: the panel around it (chat included) is not redrawn twice a second
    const countdown = panel.slice(panel.indexOf("const PollCountdown: React.FC"), panel.indexOf("export const ClassFeedSidepanel"));
    const rest = panel.replace(countdown, "");
    assert.ok(countdown.length > 0);
    assert.match(countdown, /useLayoutEffect\(\(\) => \{\s*setClockNow\(Date\.now\(\)\);\s*const tick = setInterval\(\(\) => setClockNow\(Date\.now\(\)\), 500\);/, "the clock is set before a new deadline is painted");
    assert.match(countdown, /Math\.min\(limit \?\? Infinity, /, "never more time than the limit the tutor chose");
    assert.doesNotMatch(rest, /clockNow|setInterval\(/, "no ticking clock in the panel itself");
    assert.match(rest, /const at = setTimeout\(\(\) => setTimeUp\(true\), left\);/, "the panel learns once that the time is up");
    assert.match(rest, /<PollCountdown deadline=\{pollDeadline\} limit=\{activePoll\.timerSeconds \?\? null\} \/>/);
    assert.match(panel, /\{timeUp \? "Time up" : timeLeftText\(secondsLeft\)\}/);
    assert.match(panel, /if \(!hasVoted && activePoll\.isActive && !timeUp\)/, "no choosing once the time is up");
    assert.match(panel, /\{activePoll\.isActive && !hasVoted && !timeUp && selectedVoteIndex !== null && \(/, "no Submit once the time is up");
  });

  it("PS-17: the class page sends the chosen limit only to a server that keeps it, and never its own clock", () => {
    const room = read("src/components/meet/MeetingRoom.tsx");
    assert.match(room, /setPollTimerAvailable\(roomData\?\.features\?\.pollTimer === true\);/);
    assert.match(room, /pollTimerAvailable=\{pollTimerAvailable\}/);
    assert.match(room, /const timeLimit =\s*pollTimerAvailable && typeof pollData\.timerSeconds === "number" \? pollData\.timerSeconds : null;/);
    assert.match(room, /const \{ endsAt: _endsAt, \.\.\.toSend \} = newPoll;/);
    assert.match(room, /emitSignal\("poll:update", \{ \.\.\.toSend, timeLimitSeconds: timeLimit \}, /);
  });
});
