/**
 * Opening a class (POST /api/rooms) must not wipe the class's own metadata (a partner's settings), must not
 * let a class token choose who is written down as the tutor, and must stay correct when two people open
 * the same class code at the same moment. The partner API answers 409, not 500, when its code is taken at
 * that moment. The web app sends a class's own token on that class's End, chat, pin and poll calls.
 * CS-xx; local only.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { createApiKey } from "../server/services/apiKeyService";
import { issueParticipantToken } from "../server/services/participantTokenService";

// This file makes accounts, an organization and API keys: never against anything but a local database.
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || "")) {
  throw new Error("class_open_safety tests run only against a local DATABASE_URL");
}

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const FIRST_PARTY = "00000000-0000-0000-0000-000000000001";
const s = Math.random().toString(36).slice(2, 7);

const tutorA = { id: randomUUID(), email: `cs-a-${s}@test.local`, name: "CS Tutor A" };
const tutorB = { id: randomUUID(), email: `cs-b-${s}@test.local`, name: "CS Tutor B" };
const bystander = { id: randomUUID(), email: `cs-x-${s}@test.local`, name: "CS Bystander" };
const pupil = { id: randomUUID(), email: `cs-s-${s}@test.local`, name: "CS Student" };
const prefix = `cs-${s}-`;
let partnerOrg = "";
let partnerKey = "";
let partnerKey2 = "";

const account = (u: typeof tutorA, role = "tutor") =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.name, role }, JWT_SECRET, { expiresIn: "1h" });
const hostToken = (code: string, participantId: string) =>
  issueParticipantToken({
    organizationId: partnerOrg,
    room: { id: "00000000-0000-4000-8000-000000000007", room_code: code, is_active: true },
    participantId,
    name: "Partner Host",
    role: "tutor",
  }).token;

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${API_BASE}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const openClass = (t: string, code: string, metadata: Record<string, unknown> = {}) =>
  call("POST", "/rooms", bearer(t), { room_code: code, title: `Class ${code}`, is_active: true, metadata });
const partnerCreate = (key: string, code: string) =>
  call("POST", "/v1/rooms", { "X-API-Key": key }, {
    roomCode: code,
    title: "Partner lesson",
    settings: { cameraDefault: true },
    metadata: { department: "Maths", let_students_draw: true },
  });
const row = async (code: string) =>
  (await query(`SELECT tutor_id, organization_id, is_active, metadata FROM live_classes WHERE room_code = $1;`, [code])).rows[0];

describe("Opening a class keeps its metadata and its owner", () => {
  before(async () => {
    for (const u of [tutorA, tutorB, bystander, pupil]) {
      const isTutor = u !== pupil;
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed, can_teach) VALUES ($1, $2, $3, $4, TRUE, $5);`,
        [u.id, u.email, u.name, isTutor ? "tutor" : "student", isTutor]
      );
    }
    partnerOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`CS Partner ${s}`, `cs-p-${s}`])).rows[0].id;
    partnerKey = (await createApiKey({ organizationId: partnerOrg, name: `CS key ${s}` })).rawKey;
    partnerKey2 = (await createApiKey({ organizationId: partnerOrg, name: `CS key2 ${s}` })).rawKey;
  });

  after(async () => {
    const like = `${prefix}%`;
    await query(`DELETE FROM room_knocks WHERE room_code LIKE $1;`, [like]);
    await query(`DELETE FROM room_participants WHERE room_code LIKE $1;`, [like]);
    await query(`DELETE FROM class_schedules WHERE room_code LIKE $1;`, [like]);
    await query(`DELETE FROM live_classes WHERE room_code LIKE $1;`, [like]);
    if (partnerOrg) {
      await query(`DELETE FROM live_classes WHERE organization_id = $1;`, [partnerOrg]);
      await query(`DELETE FROM api_key_audit_logs WHERE organization_id = $1;`, [partnerOrg]);
      await query(`DELETE FROM api_keys WHERE organization_id = $1;`, [partnerOrg]);
      await query(`DELETE FROM organizations WHERE id = $1;`, [partnerOrg]);
    }
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[tutorA.id, tutorB.id, bystander.id, pupil.id]]);
    await pool.end();
  });

  it("CS-01: a partner's host opening its class from the lobby keeps the partner's own metadata", async () => {
    const code = `${prefix}p1`;
    const made = await partnerCreate(partnerKey, code);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const before = await row(code);

    const opened = await openClass(hostToken(code, `host-${s}`), code);
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const after = await row(code);
    assert.deepEqual(after.metadata.settings, { cameraDefault: true }, "settings kept");
    assert.equal(after.metadata.environment, before.metadata.environment, "environment kept");
    assert.equal(after.metadata.created_via, "api_key", "created_via kept");
    assert.equal(after.metadata.department, "Maths", "the partner's own key kept");
    assert.equal(after.metadata.let_students_draw, true, "the partner's drawing setting kept");
    assert.notEqual(after.metadata.session_id, before.metadata.session_id, "a new session");
    assert.equal(after.metadata.is_chat_locked, false);
    assert.equal(after.metadata.pinned_message, null);
    assert.equal("tutor_id" in after.metadata, false, "a class token is not written down as the tutor");
    assert.equal(after.tutor_id, null);
    assert.equal(after.organization_id, partnerOrg);
  });

  it("CS-02: the request cannot choose the class's tutor or where the class came from", async () => {
    const code = `${prefix}p2`;
    assert.equal((await partnerCreate(partnerKey, code)).status, 201);
    // A host token whose person id is a Mathsy account's id, also naming that account in the metadata.
    const opened = await openClass(hostToken(code, bystander.id), code, {
      tutor_id: bystander.id,
      environment: "test",
      created_via: "lobby",
      note: "kept",
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const after = await row(code);
    assert.equal("tutor_id" in after.metadata, false, JSON.stringify(after.metadata));
    assert.equal(after.metadata.environment, "live");
    assert.equal(after.metadata.created_via, "api_key");
    assert.equal(after.metadata.note, "kept", "other keys from the request still go in");
    assert.equal(after.tutor_id, null);

    // So that account gained nothing in the partner's class.
    const role = await call("GET", `/rooms/${code}/role`, bearer(account(bystander)));
    assert.equal(role.json?.isOwner, false, JSON.stringify(role.json));
    assert.equal((await openClass(account(bystander), code)).status, 403);
  });

  it("CS-03: a tutor reopening their own class keeps its settings and gets a fresh session", async () => {
    const code = `${prefix}a1`;
    const first = await openClass(account(tutorA), code, { let_students_draw: true });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    await query(
      `UPDATE live_classes SET is_active = FALSE, ended_at = NOW(),
         metadata = metadata || '{"is_chat_locked": true, "pinned_message": {"text": "old"}, "is_whiteboard_open": true}'::jsonb
       WHERE room_code = $1;`,
      [code]
    );
    const oldSession = (await row(code)).metadata.session_id;

    const again = await openClass(account(tutorA), code);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    const after = await row(code);
    assert.equal(after.is_active, true);
    assert.equal(after.metadata.let_students_draw, true, "the class's own setting kept");
    assert.equal(after.metadata.is_chat_locked, false);
    assert.equal(after.metadata.pinned_message, null);
    assert.equal(after.metadata.is_whiteboard_open, false);
    assert.notEqual(after.metadata.session_id, oldSession);
    assert.equal(after.tutor_id, tutorA.id);
    assert.equal(after.metadata.tutor_id, tutorA.id);
    // Someone else still cannot open it.
    assert.equal((await openClass(account(tutorB), code)).status, 403);
  });

  it("CS-04: two tutors opening the same new code at the same moment: exactly one owns it", async () => {
    for (let i = 0; i < 12; i++) {
      const code = `${prefix}n${i}`;
      const [a, b] = await Promise.all([openClass(account(tutorA), code), openClass(account(tutorB), code)]);
      const winners = [a, b].filter((r) => r.status === 200);
      assert.equal(winners.length, 1, `${code}: ${a.status}/${b.status}`);
      for (const r of [a, b]) assert.ok([200, 403, 409].includes(r.status), `${code}: ${r.status}`);
      const after = await row(code);
      const owner = a.status === 200 ? tutorA.id : tutorB.id;
      assert.equal(after.tutor_id, owner, code);
      assert.equal(after.metadata.tutor_id, owner, `${code}: one owner, not two`);
    }
  });

  it("CS-05: two tutors claiming the same unowned Mathsy class at the same moment: exactly one owns it", async () => {
    for (let i = 0; i < 12; i++) {
      const code = `${prefix}u${i}`;
      await query(
        `INSERT INTO live_classes (organization_id, room_code, title, is_active, metadata) VALUES ($1, $2, 'Unowned', FALSE, '{}'::jsonb);`,
        [FIRST_PARTY, code]
      );
      const [a, b] = await Promise.all([openClass(account(tutorA), code), openClass(account(tutorB), code)]);
      const winners = [a, b].filter((r) => r.status === 200);
      assert.equal(winners.length, 1, `${code}: ${a.status}/${b.status}`);
      const after = await row(code);
      const owner = a.status === 200 ? tutorA.id : tutorB.id;
      assert.equal(after.tutor_id, owner, code);
      assert.equal(after.metadata.tutor_id, owner, `${code}: one owner, not two`);
    }
  });

  it("CS-06: a partner and a Mathsy tutor using one code at the same moment never share the class", async () => {
    for (let i = 0; i < 8; i++) {
      const code = `${prefix}m${i}`;
      const [p, t] = await Promise.all([partnerCreate(partnerKey, code), openClass(account(tutorA), code)]);
      assert.ok([201, 409].includes(p.status), `${code}: partner got ${p.status} ${JSON.stringify(p.json)}`);
      assert.ok([200, 403, 409].includes(t.status), `${code}: tutor got ${t.status}`);
      assert.equal(Number(p.status === 201) + Number(t.status === 200), 1, `${code}: ${p.status}/${t.status}`);
      const after = await row(code);
      if (p.status === 201) {
        assert.equal(after.organization_id, partnerOrg, code);
        assert.equal(after.tutor_id, null, `${code}: the partner's class has no Mathsy tutor`);
        assert.equal("tutor_id" in after.metadata, false, code);
        assert.deepEqual(after.metadata.settings, { cameraDefault: true }, `${code}: settings intact`);
      } else {
        assert.equal(after.tutor_id, tutorA.id, code);
        assert.equal(after.organization_id, null, code);
      }
    }
  });

  it("CS-07: the partner API answers 409, never 500, when its code is taken at the same moment", async () => {
    const code = `${prefix}v1`;
    const answers = await Promise.all(Array.from({ length: 10 }, () => partnerCreate(partnerKey2, code)));
    const statuses = answers.map((r) => r.status).sort();
    assert.equal(statuses.filter((x) => x === 201).length, 1, statuses.join(","));
    assert.equal(statuses.filter((x) => x === 409).length, 9, statuses.join(","));
    assert.ok(answers.every((r) => r.status !== 201 ? r.json?.code === "ROOM_CODE_ALREADY_EXISTS" : true));
  });

  it("CS-09: a class token cannot make a class that does not exist", async () => {
    const code = `${prefix}t1`;
    const r = await openClass(hostToken(code, `host-${s}-t1`), code);
    assert.equal(r.status, 404, JSON.stringify(r.json));
    assert.equal(await row(code), undefined, "no class was made");
  });

  it("CS-10: reopening a class (the lobby's way) starts a fresh session and keeps its own settings", async () => {
    // A Mathsy tutor's class, ended with chat locked, a pin and the whiteboard open.
    const code = `${prefix}r1`;
    assert.equal((await openClass(account(tutorA), code, { let_students_draw: true })).status, 200);
    const lockedUp = `{"is_chat_locked": true, "pinned_message": {"text": "old"}, "is_whiteboard_open": true}`;
    await query(`UPDATE live_classes SET is_active = FALSE, ended_at = NOW(), metadata = metadata || $2::jsonb WHERE room_code = $1;`, [code, lockedUp]);
    const oldSession = (await row(code)).metadata.session_id;
    const r = await call("POST", `/rooms/${code}/reactivate`, bearer(account(tutorA)));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    let after = await row(code);
    assert.equal(after.is_active, true);
    assert.equal(after.metadata.is_chat_locked, false);
    assert.equal(after.metadata.pinned_message, null);
    assert.equal(after.metadata.is_whiteboard_open, false);
    assert.equal(after.metadata.let_students_draw, true);
    assert.notEqual(after.metadata.session_id, oldSession);
    assert.equal(after.tutor_id, tutorA.id);

    // A partner's class reopened by its own host token: the partner's settings stay.
    const pcode = `${prefix}r2`;
    assert.equal((await partnerCreate(partnerKey, pcode)).status, 201);
    await query(`UPDATE live_classes SET is_active = FALSE, ended_at = NOW(), metadata = metadata || $2::jsonb WHERE room_code = $1;`, [pcode, lockedUp]);
    const pr = await call("POST", `/rooms/${pcode}/reactivate`, bearer(hostToken(pcode, `host-${s}-r2`)));
    assert.equal(pr.status, 200, JSON.stringify(pr.json));
    after = await row(pcode);
    assert.equal(after.metadata.is_chat_locked, false);
    assert.equal(after.metadata.pinned_message, null);
    assert.deepEqual(after.metadata.settings, { cameraDefault: true });
    assert.equal(after.metadata.created_via, "api_key");
    assert.equal(after.tutor_id, null);
  });

  it("CS-13: the host coming back into a running class through the lobby leaves its whiteboard, pin and chat lock alone", async () => {
    const code = `${prefix}r3`;
    assert.equal((await openClass(account(tutorA), code)).status, 200);
    const midClass = `{"is_chat_locked": true, "pinned_message": {"text": "now"}, "is_whiteboard_open": true}`;
    await query(`UPDATE live_classes SET metadata = metadata || $2::jsonb WHERE room_code = $1;`, [code, midClass]);
    const r = await call("POST", `/rooms/${code}/reactivate`, bearer(account(tutorA)));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const after = await row(code);
    assert.equal(after.is_active, true);
    assert.equal(after.metadata.is_whiteboard_open, true);
    assert.deepEqual(after.metadata.pinned_message, { text: "now" });
    assert.equal(after.metadata.is_chat_locked, true);
  });

  it("CS-11: two tutors reopening the same unowned ended class at the same moment: exactly one owns it", async () => {
    for (let i = 0; i < 12; i++) {
      const code = `${prefix}w${i}`;
      await query(
        `INSERT INTO live_classes (organization_id, room_code, title, is_active, ended_at, metadata) VALUES ($1, $2, 'Unowned', FALSE, NOW(), '{}'::jsonb);`,
        [FIRST_PARTY, code]
      );
      const [a, b] = await Promise.all([
        call("POST", `/rooms/${code}/reactivate`, bearer(account(tutorA))),
        call("POST", `/rooms/${code}/reactivate`, bearer(account(tutorB))),
      ]);
      const winners = [a, b].filter((r) => r.status === 200);
      assert.equal(winners.length, 1, `${code}: ${a.status}/${b.status}`);
      const after = await row(code);
      assert.equal(after.tutor_id, a.status === 200 ? tutorA.id : tutorB.id, code);
    }
  });

  it("CS-12: a tutor opening their scheduled class while a student's knock makes its row still gets in", async () => {
    for (let i = 0; i < 10; i++) {
      const code = `${prefix}s${i}`;
      await query(
        `INSERT INTO class_schedules (room_code, title, tutor_id, scheduled_at, duration_minutes) VALUES ($1, 'Scheduled', $2, NOW() + INTERVAL '5 minutes', 45);`,
        [code, tutorA.id]
      );
      const [t] = await Promise.all([
        openClass(account(tutorA), code),
        call("POST", `/rooms/${code}/knock`, bearer(account(pupil, "student")), { displayName: "CS Student" }),
      ]);
      assert.equal(t.status, 200, `${code}: ${t.status} ${JSON.stringify(t.json)}`);
      const after = await row(code);
      assert.equal(after.is_active, true, code);
      assert.equal(after.tutor_id, tutorA.id, code);
      assert.equal(after.metadata.tutor_id, tutorA.id, code);
    }
  });
});

describe("The web app sends a class's own token on that class's calls", () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), "src/lib/dbClient.ts"), "utf-8");
  const body = (name: string) => {
    const start = src.indexOf(`  async ${name}(`);
    assert.ok(start >= 0, name);
    const next = src.indexOf("\n  async ", start + 10);
    return src.slice(start, next < 0 ? undefined : next);
  };

  it("CS-08: End, chat, chat lock, pin and polls send the token stored for that class", () => {
    for (const name of ["endMeeting", "saveChatMessage", "getChatHistory", "setChatLock", "setPinnedMessage", "getPolls", "createPoll"]) {
      const b = body(name);
      assert.match(b, /getAuthHeaders\(undefined, roomCode\)/, name);
      assert.doesNotMatch(b, /getAuthHeaders\(\)/, name);
    }
  });
});
