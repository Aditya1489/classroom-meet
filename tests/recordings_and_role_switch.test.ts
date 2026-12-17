/**
 * Backend features committed on 18-23 Nov and first released together with saved poll results:
 * class recordings (RC-xx) and a tutor switching back from Student (RS-xx). Local backend and database.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const suffix = Math.random().toString(36).slice(2, 7);

const tutor = { id: "6b6b6b6b-0000-4000-8000-00000000000a", email: `rr-tutor-${suffix}@test.local` };
const other = { id: "6b6b6b6b-0000-4000-8000-00000000000b", email: `rr-other-${suffix}@test.local` };
const student = { id: "6b6b6b6b-0000-4000-8000-00000000000c", email: `rr-student-${suffix}@test.local` };
const switcher = { id: "6b6b6b6b-0000-4000-8000-00000000000d", email: `rr-switch-${suffix}@test.local` };
const room = `rr-${suffix}-a`;
const orgRoom = `rr-${suffix}-o`;
const orgRoom2 = `rr-${suffix}-p`;
let orgId = "";

const sign = (u: { id: string; email: string }, role: string) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.email.split("@")[0], role }, JWT_SECRET, { expiresIn: "1h" });

async function call(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

describe("Recordings and switching back to Tutor", () => {
  before(async () => {
    for (const [u, role] of [[tutor, "tutor"], [other, "tutor"], [student, "student"], [switcher, "tutor"]] as const) {
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed, can_teach) VALUES ($1, $2, $3, $4, TRUE, $5) ON CONFLICT DO NOTHING;`,
        [u.id, u.email, u.email.split("@")[0], role, role === "tutor"]
      );
    }
    orgId = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`RR Org ${suffix}`, `rr-${suffix}`])).rows[0].id;
    await query(`INSERT INTO live_classes (room_code, title, tutor_id) VALUES ($1, 'RR class', $2);`, [room, tutor.id]);
    for (const code of [orgRoom, orgRoom2]) {
      await query(`INSERT INTO live_classes (room_code, title, organization_id) VALUES ($1, 'RR org class', $2);`, [code, orgId]);
    }
  });

  after(async () => {
    await query(`DELETE FROM room_recordings WHERE room_code = ANY($1);`, [[room, orgRoom, orgRoom2]]);
    await query(`DELETE FROM live_classes WHERE room_code = ANY($1);`, [[room, orgRoom, orgRoom2]]);
    await query(`DELETE FROM organizations WHERE id = $1;`, [orgId]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[tutor.id, other.id, student.id, switcher.id]]);
    await pool.end();
  });

  it("RC-01: the class's tutor saves where the recording is, and it is listed", async () => {
    const saved = await call("POST", `/rooms/${room}/recordings`, sign(tutor, "tutor"), { url: "https://drive.google.com/file/d/abc/view", source: "drive", title: "Lesson 1" });
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.equal(saved.json.recording.source, "drive");
    const list = await call("GET", `/rooms/${room}/recordings`, sign(tutor, "tutor"));
    assert.equal(list.status, 200);
    assert.equal(list.json.recordings.length, 1);
    assert.equal(list.json.recordings[0].title, "Lesson 1");
  });

  it("RC-02: only an https link is accepted", async () => {
    for (const url of ["http://example.com/v.mp4", "javascript:alert(1)", "notaurl", `https://e.com/${"a".repeat(2040)}`, 42, "https://e.com/a\u0000b"]) {
      const r = await call("POST", `/rooms/${room}/recordings`, sign(tutor, "tutor"), { url, source: "link" });
      assert.equal(r.status, 400, `url ${String(url).slice(0, 30)}`);
    }
  });

  it("RC-03: nobody else can add a recording to the class", async () => {
    assert.equal((await call("POST", `/rooms/${room}/recordings`, null, { url: "https://e.com/v" })).status, 401);
    assert.equal((await call("POST", `/rooms/${room}/recordings`, sign(other, "tutor"), { url: "https://e.com/v" })).status, 403);
    assert.equal((await call("POST", `/rooms/${room}/recordings`, sign(student, "student"), { url: "https://e.com/v" })).status, 403);
    assert.equal((await call("POST", `/rooms/rr-${suffix}-nope/recordings`, sign(tutor, "tutor"), { url: "https://e.com/v" })).status, 404);
  });

  it("RC-04: a host participant token counts only for its own class", async () => {
    const r = { id: "00000000-0000-4000-8000-000000000002", room_code: orgRoom, is_active: true };
    const host = issueParticipantToken({ organizationId: orgId, room: r, participantId: "h1", name: "Host", role: "tutor" }).token;
    assert.equal((await call("POST", `/rooms/${orgRoom}/recordings`, host, { url: "https://e.com/own" })).status, 201);
    assert.equal((await call("POST", `/rooms/${orgRoom2}/recordings`, host, { url: "https://e.com/other" })).status, 403, "not another class of the organization");
    assert.equal((await call("POST", `/rooms/${room}/recordings`, host, { url: "https://e.com/foreign" })).status, 403, "not a class outside the organization");
  });

  it("RC-05: a class keeps at most 100 recording links", async () => {
    await query(
      `INSERT INTO room_recordings (room_code, url, source) SELECT $1, 'https://e.com/r' || g, 'link' FROM generate_series(1, 99) g;`,
      [room]
    );
    const before = (await query(`SELECT COUNT(*)::int AS n FROM room_recordings WHERE room_code = $1;`, [room])).rows[0].n;
    assert.equal(before, 100);
    const r = await call("POST", `/rooms/${room}/recordings`, sign(tutor, "tutor"), { url: "https://e.com/one-more" });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "TOO_MANY_RECORDINGS");
  });

  it("RS-01: a tutor who switched to Student can switch back", async () => {
    const t = sign(switcher, "tutor");
    const toStudent = await call("PATCH", "/auth/role", t, { role: "student" });
    assert.equal(toStudent.status, 200, JSON.stringify(toStudent.json));
    const me = await call("GET", "/auth/me", toStudent.json.token || t);
    assert.equal(me.json.user?.canTeach ?? me.json.canTeach, true);
    const back = await call("PATCH", "/auth/role", toStudent.json.token || t, { role: "tutor" });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const row = await query(`SELECT role, can_teach FROM users WHERE id = $1;`, [switcher.id]);
    assert.deepEqual(row.rows[0], { role: "tutor", can_teach: true });
  });

  it("RS-02: a student who was never a tutor still cannot make themselves one", async () => {
    const r = await call("PATCH", "/auth/role", sign(student, "student"), { role: "tutor" });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "FORBIDDEN_ROLE_ELEVATION");
    const me = await call("GET", "/auth/me", sign(student, "student"));
    assert.equal(me.json.user?.canTeach ?? me.json.canTeach, false);
  });
});
