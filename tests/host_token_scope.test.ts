/**
 * A class's host token (participant token with role tutor and isHost) is issued by one organization for one
 * class. It must count as host only in that class: not in a Mathsy class, not in another organization's
 * class. A class token whose person id equals a Mathsy tutor's account id must not count as that tutor
 * either. Covers the waiting list, admitting, the class role answer and ending polls. HS-xx; local only.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const FIRST_PARTY = "00000000-0000-0000-0000-000000000001";
const s = Math.random().toString(36).slice(2, 7);

const owner = { id: "8e8e8e8e-0000-4000-8000-00000000000a", email: `hs-owner-${s}@test.local`, name: "HS Owner" };
const student = { id: "8e8e8e8e-0000-4000-8000-00000000000b", email: `hs-student-${s}@test.local`, name: "HS Student" };
const mathsyClass = `hs-${s}-m`;
const partnerClass = `hs-${s}-p`;
const outsiderClass = `hs-${s}-o`;
const scheduledClass = `hs-${s}-s`; // the Mathsy tutor's scheduled class, not started yet
let partnerOrg = "";
let outsiderOrg = "";

const account = (u: typeof owner, role: string) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.name, role }, JWT_SECRET, { expiresIn: "1h" });
const classToken = (org: string, code: string, participantId: string, role: "tutor" | "student") =>
  issueParticipantToken({
    organizationId: org,
    room: { id: "00000000-0000-4000-8000-000000000007", room_code: code, is_active: true },
    participantId,
    name: `Token ${participantId.slice(0, 6)}`,
    role,
  }).token;

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

const knockStatus = async (id: string) => (await query(`SELECT status FROM room_knocks WHERE id = $1;`, [id])).rows[0]?.status;
const pollActive = async (id: string) => (await query(`SELECT is_active FROM polls WHERE id = $1;`, [id])).rows[0]?.is_active;

describe("A host token is host only in its own class", () => {
  let outsiderHost = "";
  let partnerHost = "";
  let mathsyKnock = "";
  let partnerKnock = "";

  before(async () => {
    for (const u of [owner, student]) {
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed, can_teach) VALUES ($1, $2, $3, $4, TRUE, $5) ON CONFLICT DO NOTHING;`,
        [u.id, u.email, u.name, u === owner ? "tutor" : "student", u === owner]
      );
    }
    partnerOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`HS Partner ${s}`, `hs-p-${s}`])).rows[0].id;
    outsiderOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`HS Outsider ${s}`, `hs-o-${s}`])).rows[0].id;
    await query(
      `INSERT INTO live_classes (organization_id, room_code, title, tutor_id, tutor_name, is_active, started_at, metadata)
       VALUES ($1, $2, 'Mathsy lesson', $3, $4, TRUE, NOW(), jsonb_build_object('tutor_id', $5::text, 'waiting_room', true));`,
      [FIRST_PARTY, mathsyClass, owner.id, owner.name, owner.id]
    );
    for (const [org, code] of [[partnerOrg, partnerClass], [outsiderOrg, outsiderClass]]) {
      await query(
        `INSERT INTO live_classes (organization_id, room_code, title, tutor_name, is_active, started_at, metadata)
         VALUES ($1, $2, 'Partner lesson', 'Partner', TRUE, NOW(), '{"waiting_room": true}'::jsonb);`,
        [org, code]
      );
    }
    await query(
      `INSERT INTO live_classes (organization_id, room_code, title, tutor_id, tutor_name, is_active, metadata)
       VALUES ($1, $2, 'Scheduled lesson', $3, $4, FALSE, '{}'::jsonb);`,
      [FIRST_PARTY, scheduledClass, owner.id, owner.name]
    );
    await query(
      `INSERT INTO class_schedules (room_code, title, tutor_id, scheduled_at, duration_minutes) VALUES ($1, 'Scheduled lesson', $2, NOW() + INTERVAL '1 hour', 45);`,
      [scheduledClass, owner.id]
    );
    outsiderHost = classToken(outsiderOrg, outsiderClass, `host-${s}-o`, "tutor");
    partnerHost = classToken(partnerOrg, partnerClass, `host-${s}-p`, "tutor");

    const k1 = await call("POST", `/rooms/${mathsyClass}/knock`, account(student, "student"));
    assert.equal(k1.status, 200, `setup: student knocks on the Mathsy class ${JSON.stringify(k1.json)}`);
    mathsyKnock = k1.json.knock.id;
    const k2 = await call("POST", `/rooms/${partnerClass}/knock`, classToken(partnerOrg, partnerClass, `kid-${s}`, "student"));
    assert.equal(k2.status, 200, `setup: student knocks on the partner class ${JSON.stringify(k2.json)}`);
    partnerKnock = k2.json.knock.id;
  });

  after(async () => {
    const codes = [mathsyClass, partnerClass, outsiderClass, scheduledClass];
    await query(`DELETE FROM class_schedules WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM polls WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM room_knocks WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM room_participants WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM live_classes WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM organizations WHERE id = ANY($1);`, [[partnerOrg, outsiderOrg]]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[owner.id, student.id]]);
    await pool.end();
  });

  it("HS-01: another organization's host token cannot see a class's waiting list", async () => {
    assert.equal((await call("GET", `/rooms/${mathsyClass}/knocks`, outsiderHost)).status, 403);
    assert.equal((await call("GET", `/rooms/${partnerClass}/knocks`, outsiderHost)).status, 403);
  });

  it("HS-02: nor admit anyone into it", async () => {
    assert.equal((await call("POST", `/rooms/${mathsyClass}/knock/${mathsyKnock}/respond`, outsiderHost, { action: "admit" })).status, 403);
    assert.equal((await call("POST", `/rooms/${mathsyClass}/knocks/respond-all`, outsiderHost, { action: "admit" })).status, 403);
    assert.equal((await call("POST", `/rooms/${partnerClass}/knock/${partnerKnock}/respond`, outsiderHost, { action: "admit" })).status, 403);
    assert.equal((await call("POST", `/rooms/${partnerClass}/knocks/respond-all`, outsiderHost, { action: "admit" })).status, 403);
    assert.equal(await knockStatus(mathsyKnock), "pending");
    assert.equal(await knockStatus(partnerKnock), "pending");
  });

  it("HS-03: a class token carrying the Mathsy tutor's account id is not that tutor", async () => {
    for (const role of ["tutor", "student"] as const) {
      const t = classToken(outsiderOrg, outsiderClass, owner.id, role);
      assert.equal((await call("GET", `/rooms/${mathsyClass}/knocks`, t)).status, 403, role);
      assert.equal((await call("POST", `/rooms/${mathsyClass}/knock/${mathsyKnock}/respond`, t, { action: "admit" })).status, 403, role);
      const r = await call("GET", `/rooms/${mathsyClass}/role`, t);
      assert.equal(r.json?.isOwner, false, `${role}: ${JSON.stringify(r.json)}`);
    }
    assert.equal(await knockStatus(mathsyKnock), "pending");
  });

  it("HS-04: nor end polls in another class", async () => {
    const mPoll = await call("POST", `/rooms/${mathsyClass}/polls`, account(owner, "tutor"), { question: "2+2?", options: ["3", "4"] });
    assert.equal(mPoll.status, 200, JSON.stringify(mPoll.json));
    const pPoll = await call("POST", `/rooms/${partnerClass}/polls`, partnerHost, { question: "3+3?", options: ["6", "7"] });
    assert.equal(pPoll.status, 200, JSON.stringify(pPoll.json));
    for (const id of [mPoll.json.poll.id, pPoll.json.poll.id]) {
      assert.equal((await call("POST", `/polls/${id}/end`, outsiderHost)).status, 403);
      assert.equal((await call("POST", `/polls/${id}/end`, classToken(outsiderOrg, outsiderClass, owner.id, "tutor"))).status, 403);
      assert.equal(await pollActive(id), true);
    }
    // Each class's own host ends its own poll.
    assert.equal((await call("POST", `/polls/${mPoll.json.poll.id}/end`, account(owner, "tutor"))).status, 200);
    assert.equal((await call("POST", `/polls/${pPoll.json.poll.id}/end`, partnerHost)).status, 200);
  });

  it("HS-06: a class token carrying the tutor's account id cannot start the tutor's scheduled class", async () => {
    const state = async () =>
      (await query(
        `SELECT lc.is_active, cs.status FROM live_classes lc JOIN class_schedules cs ON cs.room_code = lc.room_code WHERE lc.room_code = $1;`,
        [scheduledClass]
      )).rows[0];
    for (const role of ["tutor", "student"] as const) {
      const t = classToken(outsiderOrg, outsiderClass, owner.id, role);
      assert.equal((await call("POST", `/rooms/${scheduledClass}/participants`, t)).status, 403, role);
      assert.equal((await call("POST", `/rooms/${scheduledClass}/knock`, t)).status, 403, role);
      assert.deepEqual(await state(), { is_active: false, status: "scheduled" }, role);
    }
    // The tutor's own account still starts it.
    const joined = await call("POST", `/rooms/${scheduledClass}/participants`, account(owner, "tutor"));
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.isHost, true);
    assert.deepEqual(await state(), { is_active: true, status: "in_progress" });
  });

  it("HS-05: each class's own host keeps every host power", async () => {
    const o = account(owner, "tutor");
    assert.equal((await call("GET", `/rooms/${mathsyClass}/role`, o)).json?.isOwner, true);
    assert.equal((await call("GET", `/rooms/${partnerClass}/role`, partnerHost)).json?.isOwner, true);
    assert.equal((await call("GET", `/rooms/${outsiderClass}/role`, outsiderHost)).json?.isOwner, true);
    const mList = await call("GET", `/rooms/${mathsyClass}/knocks`, o);
    assert.equal(mList.status, 200, JSON.stringify(mList.json));
    const pList = await call("GET", `/rooms/${partnerClass}/knocks`, partnerHost);
    assert.equal(pList.status, 200, JSON.stringify(pList.json));
    assert.equal((await call("POST", `/rooms/${mathsyClass}/knock/${mathsyKnock}/respond`, o, { action: "admit" })).status, 200);
    assert.equal((await call("POST", `/rooms/${partnerClass}/knock/${partnerKnock}/respond`, partnerHost, { action: "admit" })).status, 200);
    assert.equal(await knockStatus(mathsyKnock), "admitted");
    assert.equal(await knockStatus(partnerKnock), "admitted");
    assert.equal((await call("POST", `/rooms/${partnerClass}/knocks/respond-all`, partnerHost, { action: "admit" })).status, 200);
  });
});
