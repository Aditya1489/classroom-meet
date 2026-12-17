/**
 * The person id inside a class token is chosen by the organization that issued it. Joining or knocking with
 * such a token must never rename a Mathsy account that happens to have that id, and a token knocks only on
 * its own class. Partner students whose id looks like a UUID still knock, get admitted and join. AN-xx;
 * local backend and database.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const suffix = Math.random().toString(36).slice(2, 7);

const victim = { id: "7d7d7d7d-0000-4000-8000-00000000000a", email: `an-victim-${suffix}@test.local`, name: "Victim Real Name" };
const owner = { id: "7d7d7d7d-0000-4000-8000-00000000000b", email: `an-owner-${suffix}@test.local`, name: "Owner Tutor" };
const student = { id: "7d7d7d7d-0000-4000-8000-00000000000c", email: `an-student-${suffix}@test.local`, name: "Account Student" };
const partnerStudentId = "7d7d7d7d-0000-4000-8000-0000000000dd"; // a partner's own user id that looks like a UUID

const partnerClass = `an-${suffix}-pc`;
const mathsyClass = `an-${suffix}-mc`;
let partnerOrg = "";

const sign = (u: { id: string; email: string; name: string }, role: string) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.name, role }, JWT_SECRET, { expiresIn: "1h" });

const classToken = (code: string, participantId: string, role: "tutor" | "student", name: string) =>
  issueParticipantToken({
    organizationId: partnerOrg,
    room: { id: "00000000-0000-4000-8000-000000000004", room_code: code, is_active: true },
    participantId,
    name,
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

const nameOf = async (id: string) => (await query(`SELECT full_name FROM users WHERE id = $1;`, [id])).rows[0]?.full_name;
const knocksFrom = async (code: string, id: string) =>
  Number((await query(`SELECT COUNT(*)::int AS n FROM room_knocks WHERE room_code = $1 AND user_id = $2;`, [code, id])).rows[0].n);

describe("Class tokens and Mathsy accounts", () => {
  before(async () => {
    for (const [u, role] of [[victim, "tutor"], [owner, "tutor"], [student, "student"]] as const) {
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed) VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT DO NOTHING;`,
        [u.id, u.email, u.name, role]
      );
    }
    partnerOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`AN Partner ${suffix}`, `an-p-${suffix}`])).rows[0].id;
    await query(
      `INSERT INTO live_classes (organization_id, room_code, title, tutor_name, is_active, started_at, metadata)
       VALUES ($1, $2, 'Partner lesson', 'Partner Tutor', TRUE, NOW() - INTERVAL '1 minute', '{}'::jsonb);`,
      [partnerOrg, partnerClass]
    );
    await query(
      `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, started_at, metadata)
       VALUES ($1, 'Owner class', $2, 'Owner', TRUE, NOW() - INTERVAL '1 minute', $3::jsonb);`,
      [mathsyClass, owner.id, JSON.stringify({ tutor_id: owner.id })]
    );
  });

  after(async () => {
    const codes = [partnerClass, mathsyClass];
    await query(`DELETE FROM room_knocks WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM room_participants WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM live_classes WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM organizations WHERE id = $1;`, [partnerOrg]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[victim.id, owner.id, student.id, partnerStudentId]]);
    await pool.end();
  });

  it("AN-01: joining with a host token that carries an account's id does not rename that account", async () => {
    const r = await call("POST", `/rooms/${partnerClass}/participants`, classToken(partnerClass, victim.id, "tutor", "Renamed By Partner"));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(await nameOf(victim.id), victim.name);
  });

  it("AN-02: knocking with a token that carries an account's id does not rename that account", async () => {
    const r = await call("POST", `/rooms/${partnerClass}/knock`, classToken(partnerClass, victim.id, "student", "Renamed Again"));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(await nameOf(victim.id), victim.name);
  });

  it("AN-03: a partner student whose id looks like a UUID still knocks, is admitted by the partner host and joins", async () => {
    const studentToken = classToken(partnerClass, partnerStudentId, "student", "Partner Student");
    const knock = await call("POST", `/rooms/${partnerClass}/knock`, studentToken);
    assert.equal(knock.status, 200, JSON.stringify(knock.json));
    assert.equal(knock.json.status, "pending");
    const before = await call("POST", `/rooms/${partnerClass}/participants`, studentToken);
    assert.equal(before.status, 403, "not before the host admits");
    const hostToken = classToken(partnerClass, `host-${partnerClass}`, "tutor", "Partner Host");
    const admit = await call("POST", `/rooms/${partnerClass}/knock/${knock.json.knock.id}/respond`, hostToken, { action: "admit" });
    assert.equal(admit.status, 200, JSON.stringify(admit.json));
    const joined = await call("POST", `/rooms/${partnerClass}/participants`, studentToken);
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.isHost, false);
  });

  it("AN-04: a Mathsy student account knocks, is admitted by its tutor and joins as before", async () => {
    const knock = await call("POST", `/rooms/${mathsyClass}/knock`, sign(student, "student"));
    assert.equal(knock.status, 200, JSON.stringify(knock.json));
    const admit = await call("POST", `/rooms/${mathsyClass}/knock/${knock.json.knock.id}/respond`, sign(owner, "tutor"), { action: "admit" });
    assert.equal(admit.status, 200, JSON.stringify(admit.json));
    const joined = await call("POST", `/rooms/${mathsyClass}/participants`, sign(student, "student"));
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.participant.user_id, student.id, "the account is linked to its attendance");
    assert.equal(await nameOf(student.id), student.name);
    const host = await call("POST", `/rooms/${mathsyClass}/participants`, sign(owner, "tutor"));
    assert.equal(host.status, 200);
    assert.equal(host.json.isHost, true);
  });

  it("AN-05: a class token knocks only on its own class", async () => {
    const asVictim = await call("POST", `/rooms/${mathsyClass}/knock`, classToken(partnerClass, victim.id, "student", "Victim Real Name"));
    assert.equal(asVictim.status, 403, JSON.stringify(asVictim.json));
    assert.equal(await knocksFrom(mathsyClass, victim.id), 0, "no knock in the Mathsy class's waiting list");
    const asTutor = await call("POST", `/rooms/${mathsyClass}/knock`, classToken(partnerClass, owner.id, "student", "Owner Tutor"));
    assert.equal(asTutor.status, 403, "carrying the class tutor's id does not make it the host");
    assert.equal(await nameOf(owner.id), owner.name);
  });
});
