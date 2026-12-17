/**
 * Saved class poll results (PR-xx): the tutor's app saves each poll's result when it ends; the tutor
 * reads them back in the class and after it (Past Classes). Runs against a local backend and database.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";

const suffix = Math.random().toString(36).slice(2, 7);
// New ids every run: the per-person rate limits live in the backend process and would otherwise carry
// over from a run a minute earlier.
const tutorA = { id: randomUUID(), email: `pollres-tutor-a-${suffix}@test.local` };
const tutorB = { id: randomUUID(), email: `pollres-tutor-b-${suffix}@test.local` };
const student = { id: randomUUID(), email: `pollres-student-${suffix}@test.local` };
// Floods its own class in PR-15. A separate tutor, so the flood does not also use up tutor A's per-person
// allowance (300 saves a minute) that the tests after it need: on a fast machine all of it falls in one minute.
const tutorR = { id: randomUUID(), email: `pollres-tutor-r-${suffix}@test.local` };

const roomA = `pr-${suffix}-a`; // tutor A's class
const roomB = `pr-${suffix}-b`; // tutor B's class
const roomEnded = `pr-${suffix}-e`; // tutor A's class that has ended
const roomCap = `pr-${suffix}-c`; // tutor A's class that has many saved polls
const roomRate = `pr-${suffix}-r`; // tutor R's class for the rate limit
const roomOrg = `pr-${suffix}-o`; // an organization's class (participant tokens)
const roomOrg2 = `pr-${suffix}-p`; // another class of the same organization
const roomFirstParty = `pr-${suffix}-f`; // tutor A's class kept under Mathsy's own (first-party) organization
const roomOld = `pr-${suffix}-x`; // tutor A's class that ended two days ago
const roomSession = `pr-${suffix}-s`; // tutor A's class that was opened again today
const roomBurst = `pr-${suffix}-u`; // tutor B's class for many saves at the same moment
const FIRST_PARTY_ORG = "00000000-0000-0000-0000-000000000001";
let orgId = "";
let otherOrgId = "";

const sign = (u: { id: string; email: string }, role: string, name: string) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name, role }, JWT_SECRET, { expiresIn: "1h" });

let tokenA = "";
let tokenB = "";
let tokenR = "";
let tokenStudent = "";

const url = (room: string, pollId?: string) =>
  `${API_BASE}/rooms/${encodeURIComponent(room)}/poll-results${pollId ? `/${encodeURIComponent(pollId)}` : ""}`;

async function put(room: string, pollId: string, body: unknown, token: string | null) {
  const res = await fetch(url(room, pollId), {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

async function list(room: string, token: string | null) {
  const res = await fetch(url(room), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

const goodPoll = (overrides: Record<string, unknown> = {}) => ({
  question: "Which colour is the sky?",
  options: ["Green", "Blue", "Red"],
  pollType: "mcq",
  correctOptionIndex: 1,
  timerSeconds: 30,
  voters: [
    { userId: student.id, userName: "Asha", optionIndex: 1, timestamp: Date.now() - 5000 },
    { userId: "guest-zz9-tab01", userName: "Ravi", optionIndex: 0, timestamp: Date.now() - 3000 },
  ],
  ...overrides,
});

describe("Saved class poll results", () => {
  before(async () => {
    for (const [u, role, name] of [
      [tutorA, "tutor", "Tutor A"],
      [tutorB, "tutor", "Tutor B"],
      [student, "student", "Asha"],
      [tutorR, "tutor", "Tutor R"],
    ] as const) {
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed) VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT DO NOTHING;`,
        [u.id, u.email, name, role]
      );
    }
    const org = await query(
      `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`,
      [`PollRes Org ${suffix}`, `pollres-${suffix}`]
    );
    orgId = org.rows[0].id;
    const org2 = await query(
      `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`,
      [`PollRes Org2 ${suffix}`, `pollres2-${suffix}`]
    );
    otherOrgId = org2.rows[0].id;
    await query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Mathsy Classroom (First-Party)', 'mathsy-first-party') ON CONFLICT DO NOTHING;`,
      [FIRST_PARTY_ORG]
    );
    // [code, tutor, active, organization, ended hours ago]
    for (const [code, tutor, active, org, endedHoursAgo] of [
      [roomA, tutorA.id, true, null, null],
      [roomB, tutorB.id, true, null, null],
      [roomEnded, tutorA.id, false, null, 1],
      [roomCap, tutorA.id, true, null, null],
      [roomRate, tutorR.id, true, null, null],
      [roomOrg, null, true, orgId, null],
      [roomOrg2, null, true, orgId, null],
      [roomFirstParty, tutorA.id, true, FIRST_PARTY_ORG, null],
      [roomOld, tutorA.id, false, null, 48],
      [roomSession, tutorA.id, true, null, null],
      [roomBurst, tutorB.id, true, null, null],
    ] as const) {
      await query(
        `INSERT INTO live_classes (room_code, title, tutor_id, is_active, organization_id, ended_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int IS NULL THEN NULL ELSE NOW() - make_interval(hours => $6::int) END);`,
        [code, `Poll results test ${code}`, tutor, active, org, endedHoursAgo]
      );
    }
    // The student was in tutor A's class (the app records this when they join).
    await query(
      `INSERT INTO room_participants (room_code, user_id, display_name, role) VALUES ($1, $2, 'Asha', 'student');`,
      [roomA, student.id]
    );
    tokenA = sign(tutorA, "tutor", "Tutor A");
    tokenB = sign(tutorB, "tutor", "Tutor B");
    tokenR = sign(tutorR, "tutor", "Tutor R");
    tokenStudent = sign(student, "student", "Asha");
  });

  after(async () => {
    const codes = [roomA, roomB, roomEnded, roomCap, roomRate, roomOrg, roomOrg2, roomFirstParty, roomOld, roomSession, roomBurst];
    await query(`DELETE FROM polls WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM room_participants WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM live_classes WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM organizations WHERE id = ANY($1);`, [[orgId, otherOrgId]]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[tutorA.id, tutorB.id, student.id, tutorR.id]]);
    await pool.end();
  });

  it("PR-01: nobody can save or read results without signing in", async () => {
    assert.equal((await put(roomA, "poll_1", goodPoll(), null)).status, 401);
    assert.equal((await list(roomA, null)).status, 401);
  });

  it("PR-02: the class's tutor saves an ended poll and reads it back, counted and marked by the server", async () => {
    const saved = await put(roomA, "poll_1001", goodPoll({ votes: { 0: 99 }, totalVotes: 99 }), tokenA);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const { status, json } = await list(roomA, tokenA);
    assert.equal(status, 200);
    assert.equal(json.polls.length, 1);
    const p = json.polls[0];
    assert.equal(p.id, "poll_1001");
    assert.equal(p.question, "Which colour is the sky?");
    assert.deepEqual(p.options, ["Green", "Blue", "Red"]);
    assert.equal(p.pollType, "mcq");
    assert.equal(p.correctOptionIndex, 1);
    assert.equal(p.timerSeconds, 30);
    assert.deepEqual(p.votes, { 0: 1, 1: 1, 2: 0 }, "counts come from the voters, not from the message");
    assert.equal(p.totalVotes, 2);
    assert.deepEqual(
      p.voters.map((v: any) => [v.name, v.optionIndex, v.isCorrect]),
      [
        ["Asha", 1, true],
        ["Ravi", 0, false],
      ]
    );
    assert.ok(p.endedAt, "it has the time it was saved at");
    assert.ok(!JSON.stringify(p).includes(student.id) && !JSON.stringify(p).includes("guest-zz9"), "no voter ids are handed out");
  });

  it("PR-03: saving the same poll again updates it instead of adding a second copy", async () => {
    const first = await list(roomA, tokenA);
    const firstEnded = first.json.polls[0].endedAt;
    const more = goodPoll({
      voters: [...goodPoll().voters, { userId: "guest-aa1-tab02", userName: "Meera", optionIndex: 1, timestamp: Date.now() }],
    });
    assert.equal((await put(roomA, "poll_1001", more, tokenA)).status, 200);
    const { json } = await list(roomA, tokenA);
    assert.equal(json.polls.length, 1);
    assert.equal(json.polls[0].totalVotes, 3);
    assert.deepEqual(json.polls[0].votes, { 0: 1, 1: 2, 2: 0 });
    assert.equal(json.polls[0].endedAt, firstEnded, "the end time stays the first one");
    const rows = await query(`SELECT COUNT(*)::int AS n FROM polls WHERE room_code = $1 AND client_poll_id = 'poll_1001';`, [roomA]);
    assert.equal(rows.rows[0].n, 1);
  });

  it("PR-04: another tutor and a student can neither save nor read this class's results", async () => {
    assert.equal((await put(roomA, "poll_2", goodPoll(), tokenB)).status, 403);
    assert.equal((await put(roomA, "poll_2", goodPoll(), tokenStudent)).status, 403);
    assert.equal((await list(roomA, tokenB)).status, 403);
    assert.equal((await list(roomA, tokenStudent)).status, 403);
    const rows = await query(`SELECT COUNT(*)::int AS n FROM polls WHERE room_code = $1 AND client_poll_id = 'poll_2';`, [roomA]);
    assert.equal(rows.rows[0].n, 0);
  });

  it("PR-05: a class that does not exist", async () => {
    assert.equal((await put(`pr-${suffix}-nope`, "poll_1", goodPoll(), tokenA)).status, 404);
    assert.equal((await list(`pr-${suffix}-nope`, tokenA)).status, 404);
  });

  it("PR-06: after the class has ended its tutor can still save (class ended mid-poll) and read the results", async () => {
    assert.equal((await put(roomEnded, "poll_9", goodPoll(), tokenA)).status, 200);
    const { status, json } = await list(roomEnded, tokenA);
    assert.equal(status, 200);
    assert.equal(json.polls.length, 1);
  });

  it("PR-07: a result that does not make sense is refused and nothing is saved", async () => {
    const tooManyVoters = Array.from({ length: 301 }, (_, i) => ({ userId: `g-${i}`, userName: `S${i}`, optionIndex: 0 }));
    const bad: Array<[string, string, unknown]> = [
      ["no question", "poll_b1", goodPoll({ question: "  " })],
      ["question too long", "poll_b2", goodPoll({ question: "q".repeat(1001) })],
      ["question not text", "poll_b3", goodPoll({ question: 42 })],
      ["one option", "poll_b4", goodPoll({ options: ["Only"] })],
      ["21 options", "poll_b5", goodPoll({ options: Array.from({ length: 21 }, (_, i) => `O${i}`) })],
      ["option too long", "poll_b6", goodPoll({ options: ["a", "b".repeat(301)] })],
      ["empty option", "poll_b7", goodPoll({ options: ["a", " "] })],
      ["unknown poll type", "poll_b8", goodPoll({ pollType: "essay" })],
      ["answer out of range", "poll_b9", goodPoll({ correctOptionIndex: 3 })],
      ["answer not whole", "poll_b10", goodPoll({ correctOptionIndex: 0.5 })],
      ["time limit too long", "poll_b11", goodPoll({ timerSeconds: 3601 })],
      ["voters not a list", "poll_b12", goodPoll({ voters: "all" })],
      ["301 voters", "poll_b13", goodPoll({ voters: tooManyVoters })],
      ["vote for no option", "poll_b14", goodPoll({ voters: [{ userId: "g1", userName: "A", optionIndex: 3 }] })],
      ["one person twice", "poll_b15", goodPoll({ voters: [{ userId: "g1", userName: "A", optionIndex: 0 }, { userId: "g1", userName: "A", optionIndex: 1 }] })],
      ["voter without id", "poll_b16", goodPoll({ voters: [{ userName: "A", optionIndex: 0 }] })],
      ["voter id too long", "poll_b17", goodPoll({ voters: [{ userId: "x".repeat(121), userName: "A", optionIndex: 0 }] })],
      ["body not an object", "poll_b18", ["not", "a", "poll"]],
    ];
    for (const [what, id, body] of bad) {
      const res = await put(roomA, id, body, tokenA);
      assert.equal(res.status, 400, `${what}: ${JSON.stringify(res.json)}`);
    }
    for (const id of ["x".repeat(81), "bad id with spaces", "poll<script>"]) {
      const res = await put(roomA, id, goodPoll(), tokenA);
      assert.ok(res.status === 400 || res.status === 404, `poll id "${id.slice(0, 20)}": ${res.status}`);
    }
    const rows = await query(`SELECT COUNT(*)::int AS n FROM polls WHERE room_code = $1;`, [roomA]);
    assert.equal(rows.rows[0].n, 1, "only PR-02's poll is saved");
  });

  it("PR-08: names are kept as one short line; a blank one becomes Participant", async () => {
    const res = await put(
      roomA,
      "poll_names",
      goodPoll({
        voters: [
          { userId: "g-n1", userName: "Line\none\u0000two", optionIndex: 0 },
          { userId: "g-n2", userName: "N".repeat(200), optionIndex: 1 },
          { userId: "g-n3", userName: "   ", optionIndex: 1 },
          { userId: "g-n4", userName: 7, optionIndex: 2 },
        ],
      }),
      tokenA
    );
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const { json } = await list(roomA, tokenA);
    const p = json.polls.find((x: any) => x.id === "poll_names");
    assert.deepEqual(
      p.voters.map((v: any) => v.name),
      ["Line one two", "N".repeat(80), "Participant", "Participant"]
    );
  });

  it("PR-09: a poll with no answer, and a subjective poll, are saved as they are", async () => {
    assert.equal((await put(roomA, "poll_noanswer", goodPoll({ correctOptionIndex: null, timerSeconds: null }), tokenA)).status, 200);
    assert.equal(
      (await put(roomA, "poll_subj", { question: "Explain why", options: [], pollType: "subjective", correctOptionIndex: null, timerSeconds: null, voters: [] }, tokenA)).status,
      200
    );
    const { json } = await list(roomA, tokenA);
    const noAnswer = json.polls.find((x: any) => x.id === "poll_noanswer");
    assert.equal(noAnswer.correctOptionIndex, null);
    assert.deepEqual(noAnswer.voters.map((v: any) => v.isCorrect), [null, null]);
    assert.equal(noAnswer.timerSeconds, null);
    const subj = json.polls.find((x: any) => x.id === "poll_subj");
    assert.equal(subj.pollType, "subjective");
    assert.equal(subj.totalVotes, 0);
  });

  it("PR-10: results come back oldest first, and only this class's", async () => {
    await put(roomB, "poll_other", goodPoll(), tokenB);
    const { json } = await list(roomA, tokenA);
    const ids = json.polls.map((x: any) => x.id);
    assert.deepEqual(ids, ["poll_1001", "poll_names", "poll_noanswer", "poll_subj"]);
  });

  it("PR-11: a person with an account is linked to their account; other ids are not", async () => {
    const rows = await query(
      `SELECT pv.voter_key, pv.user_id::text AS user_id, pv.voter_name FROM poll_votes pv JOIN polls p ON p.id = pv.poll_id
       WHERE p.room_code = $1 AND p.client_poll_id = 'poll_1001' ORDER BY pv.voted_at;`,
      [roomA]
    );
    const byName = Object.fromEntries(rows.rows.map((r: any) => [r.voter_name, r]));
    assert.equal(byName.Asha.user_id, student.id);
    assert.equal(byName.Ravi.user_id, null);
    assert.equal(byName.Ravi.voter_key, "guest-zz9-tab01");
    const outsider = await put(roomA, "poll_outsider", goodPoll({ voters: [{ userId: tutorB.id, userName: "Not here", optionIndex: 0 }] }), tokenA);
    assert.equal(outsider.status, 200);
    const outsiderRow = await query(
      `SELECT pv.user_id FROM poll_votes pv JOIN polls p ON p.id = pv.poll_id WHERE p.room_code = $1 AND p.client_poll_id = 'poll_outsider';`,
      [roomA]
    );
    assert.equal(outsiderRow.rows[0].user_id, null, "an account that was not in the class is not linked to the vote");
    const unknownUuid = randomUUID();
    assert.equal(
      (await put(roomA, "poll_ghost", goodPoll({ voters: [{ userId: unknownUuid, userName: "Ghost", optionIndex: 0 }] }), tokenA)).status,
      200,
      "an id that looks like an account but is none is saved without the link"
    );
  });

  it("PR-12: a saved result cannot be voted on through the old poll vote route", async () => {
    const row = await query(`SELECT id FROM polls WHERE room_code = $1 AND client_poll_id = 'poll_1001';`, [roomA]);
    const res = await fetch(`${API_BASE}/polls/${row.rows[0].id}/vote`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenStudent}` },
      body: JSON.stringify({ option_index: 0 }),
    });
    assert.equal(res.status, 404);
  });

  it("PR-13: participant tokens: only the host token of this very class may save and read", async () => {
    const room = { id: "00000000-0000-4000-8000-000000000001", room_code: roomOrg, is_active: true };
    const host = issueParticipantToken({ organizationId: orgId, room, participantId: "host-1", name: "Org Host", role: "tutor" }).token;
    const studentTok = issueParticipantToken({ organizationId: orgId, room, participantId: "kid-1", name: "Kid", role: "student" }).token;
    const otherRoomHost = issueParticipantToken({
      organizationId: orgId,
      room: { ...room, room_code: roomOrg2 },
      participantId: "host-2",
      name: "Other Host",
      role: "tutor",
    }).token;
    const otherOrgHost = issueParticipantToken({ organizationId: otherOrgId, room, participantId: "host-3", name: "Foreign Host", role: "tutor" }).token;
    const tutorNotHost = issueParticipantToken({
      organizationId: orgId,
      room,
      participantId: "co-1",
      name: "Co Tutor",
      role: "tutor",
      permissions: { isHost: false },
    }).token;

    assert.equal((await put(roomOrg, "poll_org", goodPoll(), host)).status, 200);
    assert.equal((await list(roomOrg, host)).status, 200);
    for (const [who, tok] of [
      ["student token", studentTok],
      ["host token of another class", otherRoomHost],
      ["host token of another organization", otherOrgHost],
      ["tutor token that is not the host", tutorNotHost],
    ] as const) {
      assert.equal((await put(roomOrg, "poll_org_x", goodPoll(), tok)).status, 403, `save: ${who}`);
      assert.equal((await list(roomOrg, tok)).status, 403, `read: ${who}`);
    }
    // A host token of this organization's other class cannot write here, nor can a token for the class
    // write into a different class that the same tutor does not hold.
    assert.equal((await put(roomOrg2, "poll_org_y", goodPoll(), host)).status, 403);
  });

  it("PR-14: a class keeps at most 500 saved polls; an existing one can still be updated", async () => {
    await query(
      `INSERT INTO polls (room_code, question, poll_type, is_active, client_poll_id, ended_at)
       SELECT $1, 'Filler ' || g, 'mcq', FALSE, 'fill_' || g, NOW() FROM generate_series(1, 500) g;`,
      [roomCap]
    );
    const refused = await put(roomCap, "poll_501", goodPoll(), tokenA);
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, "TOO_MANY_POLLS");
    assert.equal((await put(roomCap, "fill_7", goodPoll(), tokenA)).status, 200);
  });

  it("PR-15: saving is limited per class to stop a flood", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 125; i++) codes.push((await put(roomRate, `poll_r${i % 3}`, goodPoll(), tokenR)).status);
    assert.ok(codes.slice(0, 100).every((c) => c === 200), "normal saving is not limited");
    assert.ok(codes.includes(429), "a flood is limited");
    assert.equal((await put(roomA, "poll_1001", goodPoll(), tokenA)).status, 200, "other classes are not affected");
  });
  it("PR-16: in a partner organization's class only that class's host token counts, not a Mathsy account", async () => {
    // A tutor account may get its id written on a partner class through the old class route; it still
    // gets nothing here. (That route itself is a separate, older issue.)
    const claim = await fetch(`${API_BASE}/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ room_code: roomOrg, is_active: true }),
    });
    await claim.arrayBuffer();
    assert.equal((await list(roomOrg, tokenB)).status, 403);
    assert.equal((await put(roomOrg, "poll_claim", goodPoll(), tokenB)).status, 403);
    const rec = await fetch(`${API_BASE}/rooms/${roomOrg}/recordings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ url: "https://example.com/x", source: "link" }),
    });
    assert.equal(rec.status, 403, "nor can it add recordings there");
    // Mathsy's own classes kept under the first-party organization still work for their tutor.
    assert.equal((await put(roomFirstParty, "poll_fp", goodPoll(), tokenA)).status, 200);
    assert.equal((await list(roomFirstParty, tokenA)).json.polls.length, 1);
    assert.equal((await list(roomFirstParty, tokenB)).status, 403);
  });

  it("PR-17: students cannot read saved results through the old class poll list", async () => {
    const res = await fetch(`${API_BASE}/rooms/${roomA}/polls`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.equal(json.polls.length, 0, "saved results are not part of the old list");
  });

  it("PR-18: a class that ended more than a day ago takes no new results, but they can still be read", async () => {
    const late = await put(roomOld, "poll_late", goodPoll(), tokenA);
    assert.equal(late.status, 409);
    assert.equal(late.json.code, "CLASS_CLOSED");
    assert.equal((await list(roomOld, tokenA)).status, 200);
  });

  it("PR-19: a NUL character is removed from the text; a voter id with control characters is refused", async () => {
    const saved = await put(roomA, "poll_nul", goodPoll({ question: "Sky\u0000 colour?", options: ["Gre\u0000en", "Blue"] , correctOptionIndex: 1, voters: [] }), tokenA);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.poll.question, "Sky colour?");
    assert.deepEqual(saved.json.poll.options, ["Green", "Blue"]);
    const bad = await put(roomA, "poll_nul2", goodPoll({ voters: [{ userId: "guest\u0000x", userName: "X", optionIndex: 0 }] }), tokenA);
    assert.equal(bad.status, 400);
  });

  it("PR-20: an older copy with fewer votes, arriving late, does not replace the saved result", async () => {
    const three = goodPoll({
      voters: [...goodPoll().voters, { userId: "guest-aa1-tab02", userName: "Meera", optionIndex: 1, timestamp: Date.now() }],
    });
    assert.equal((await put(roomA, "poll_late_copy", three, tokenA)).status, 200);
    const older = await put(roomA, "poll_late_copy", goodPoll(), tokenA);
    assert.equal(older.status, 200);
    assert.equal(older.json.poll.totalVotes, 3, "the result with all three votes is kept");
  });

  it("PR-21: in the class, only this session's polls; in Past Classes, all of them", async () => {
    await query(
      `INSERT INTO polls (room_code, question, poll_type, is_active, client_poll_id, ended_at, created_at)
       VALUES ($1, 'Last week', 'mcq', FALSE, 'poll_last_week', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days');`,
      [roomSession]
    );
    assert.equal((await put(roomSession, "poll_today", goodPoll(), tokenA)).status, 200);
    const res = await fetch(`${url(roomSession)}?session=current`, { headers: { Authorization: `Bearer ${tokenA}` } });
    const current: any = await res.json();
    assert.deepEqual(current.polls.map((p: any) => p.id), ["poll_today"]);
    assert.deepEqual((await list(roomSession, tokenA)).json.polls.map((p: any) => p.id), ["poll_last_week", "poll_today"]);
  });

  it("PR-22: many saves for one class at once wait their turn or are told to retry, without holding up others", async () => {
    const tokenB2 = sign(tutorB, "tutor", "Tutor B");
    const burst = Array.from({ length: 40 }, (_, i) => put(roomBurst, `poll_burst${i % 4}`, goodPoll(), tokenB2));
    const t0 = Date.now();
    const other = await list(roomA, tokenA);
    const otherMs = Date.now() - t0;
    const codes = (await Promise.all(burst)).map((r) => r.status);
    assert.equal(other.status, 200);
    assert.ok(otherMs < 2000, `another class answered in ${otherMs} ms`);
    assert.ok(codes.every((c) => c === 200 || c === 429), codes.join(","));
    assert.ok(codes.includes(429), "a burst beyond the queue is told to retry");
    const rows = await query(`SELECT COUNT(*)::int AS n FROM polls WHERE room_code = $1;`, [roomBurst]);
    assert.ok(rows.rows[0].n <= 4);
  });

  it("PR-23: reading results is limited per person", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 70; i++) codes.push((await list(roomB, tokenB)).status);
    assert.ok(codes.slice(0, 50).every((c) => c === 200), "normal reading is not limited");
    assert.ok(codes.includes(429), "a flood of reads is limited");
  });
});
