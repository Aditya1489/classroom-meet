/**
 * A partner organization's class (made through its API) has no Mathsy account as its tutor. Nobody from
 * outside that organization may take it over through the class routes (create/update and reopen), which
 * would write their id on it and make them its host. TK-xx; local backend and database.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const suffix = Math.random().toString(36).slice(2, 7);

const intruder = { id: "6c6c6c6c-0000-4000-8000-00000000000a", email: `tk-intruder-${suffix}@test.local` };
const owner = { id: "6c6c6c6c-0000-4000-8000-00000000000b", email: `tk-owner-${suffix}@test.local` };
const student = { id: "6c6c6c6c-0000-4000-8000-00000000000c", email: `tk-student-${suffix}@test.local` };

const partnerLive = `tk-${suffix}-pl`; // partner class, running
const partnerEnded = `tk-${suffix}-pe`; // partner class, ended
const partnerOwn = `tk-${suffix}-po`; // partner class its own host token opens
const partnerForeignLive = `tk-${suffix}-fl`; // partner classes another organization tries
const partnerForeignEnded = `tk-${suffix}-fe`;
const mathsyEnded = `tk-${suffix}-me`; // the owner's own Mathsy class, ended
const mathsyNew = `tk-${suffix}-mn`; // a new Mathsy class code
const legacyOwned = `tk-${suffix}-lo`; // an older Mathsy class (first-party organization), owned
const tokenNew = `tk-${suffix}-tn`; // new codes opened with a class token
const tokenNew2 = `tk-${suffix}-t2`;
const madeUp = "6c6c6c6c-0000-4000-8000-0000000000ff"; // an id that is no account
const stray = `tk-${suffix}-sx`; // a code a token of another class tries to open
const partnerEnd = `tk-${suffix}-pd`; // partner class its UUID-id host opens and ends
const mathsyLive = `tk-${suffix}-ml`; // the owner's running Mathsy class
const partnerHostUuid = "6c6c6c6c-0000-4000-8000-0000000000ee"; // a partner's own user id that looks like a UUID
const FIRST_PARTY_ORG = "00000000-0000-0000-0000-000000000001";
let partnerOrg = "";
let otherOrg = "";

const sign = (u: { id: string; email: string }, role: string) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.email.split("@")[0], role }, JWT_SECRET, { expiresIn: "1h" });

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

const row = async (code: string) =>
  (await query(`SELECT tutor_id, tutor_name, metadata, is_active, title FROM live_classes WHERE room_code = $1;`, [code])).rows[0];

const hostToken = (org: string, code: string, participantId = `host-${code}`) =>
  issueParticipantToken({
    organizationId: org,
    room: { id: "00000000-0000-4000-8000-000000000003", room_code: code, is_active: true },
    participantId,
    name: "Partner Host",
    role: "tutor",
  }).token;

describe("Partner classes cannot be taken over", () => {
  before(async () => {
    for (const [u, role] of [[intruder, "tutor"], [owner, "tutor"], [student, "student"]] as const) {
      await query(
        `INSERT INTO users (id, email, full_name, role, onboarding_completed) VALUES ($1, $2, $3, $4, TRUE) ON CONFLICT DO NOTHING;`,
        [u.id, u.email, u.email.split("@")[0], role]
      );
    }
    partnerOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`TK Partner ${suffix}`, `tk-p-${suffix}`])).rows[0].id;
    otherOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`TK Other ${suffix}`, `tk-o-${suffix}`])).rows[0].id;
    // As the partner API makes them: no tutor account, the partner's own metadata.
    for (const [code, active] of [
      [partnerLive, true],
      [partnerEnded, false],
      [partnerOwn, false],
      [partnerForeignLive, true],
      [partnerForeignEnded, false],
      [partnerEnd, false],
    ] as const) {
      await query(
        `INSERT INTO live_classes (organization_id, room_code, title, tutor_name, is_active, metadata)
         VALUES ($1, $2, 'Partner lesson', 'Partner Tutor', $3, '{"course":"algebra-7"}'::jsonb);`,
        [partnerOrg, code, active]
      );
    }
    await query(
      `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, metadata, ended_at)
       VALUES ($1, 'Owner class', $2, 'Owner', FALSE, $3::jsonb, NOW());`,
      [mathsyEnded, owner.id, JSON.stringify({ tutor_id: owner.id })]
    );
    await query(
      `INSERT INTO live_classes (organization_id, room_code, title, tutor_id, tutor_name, is_active, metadata, ended_at)
       VALUES ($1, $2, 'Legacy class', $3, 'Owner', FALSE, $4::jsonb, NOW());`,
      [FIRST_PARTY_ORG, legacyOwned, owner.id, JSON.stringify({ tutor_id: owner.id })]
    );
    await query(
      `INSERT INTO live_classes (room_code, title, tutor_id, tutor_name, is_active, metadata)
       VALUES ($1, 'Owner live class', $2, 'Owner', TRUE, $3::jsonb);`,
      [mathsyLive, owner.id, JSON.stringify({ tutor_id: owner.id })]
    );
  });

  after(async () => {
    const codes = [partnerLive, partnerEnded, partnerOwn, partnerForeignLive, partnerForeignEnded, mathsyEnded, mathsyNew, legacyOwned, tokenNew, tokenNew2, partnerEnd, mathsyLive, stray];
    await query(`DELETE FROM room_knocks WHERE room_code = ANY($1);`, [codes]).catch(() => {});
    await query(`DELETE FROM room_participants WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM live_classes WHERE room_code = ANY($1);`, [codes]);
    await query(`DELETE FROM organizations WHERE id = ANY($1);`, [[partnerOrg, otherOrg]]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[intruder.id, owner.id, student.id, madeUp, partnerHostUuid]]);
    await pool.end();
  });

  it("TK-01: a Mathsy tutor account cannot take over a running partner class through class create/update", async () => {
    const before = await row(partnerLive);
    const r = await call("POST", "/rooms", sign(intruder, "tutor"), { room_code: partnerLive, is_active: true, title: "Mine now" });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.deepEqual(await row(partnerLive), before, "the class is unchanged");
  });

  it("TK-02: nor can it reopen an ended partner class", async () => {
    const before = await row(partnerEnded);
    const r = await call("POST", `/rooms/${partnerEnded}/reactivate`, sign(intruder, "tutor"));
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.equal(r.json.code, "NOT_ROOM_OWNER");
    assert.deepEqual(await row(partnerEnded), before);
    const viaCreate = await call("POST", "/rooms", sign(intruder, "tutor"), { room_code: partnerEnded, is_active: false });
    assert.equal(viaCreate.status, 403, "not even leaving it ended");
    assert.deepEqual(await row(partnerEnded), before);
  });

  it("TK-03: a host token of another organization cannot either", async () => {
    const beforeLive = await row(partnerForeignLive);
    const beforeEnded = await row(partnerForeignEnded);
    const foreign = hostToken(otherOrg, partnerForeignLive);
    assert.equal((await call("POST", "/rooms", foreign, { room_code: partnerForeignLive, is_active: true })).status, 403);
    assert.equal((await call("POST", `/rooms/${partnerForeignEnded}/reactivate`, hostToken(otherOrg, partnerForeignEnded))).status, 403);
    assert.deepEqual(await row(partnerForeignLive), beforeLive);
    assert.deepEqual(await row(partnerForeignEnded), beforeEnded);
  });

  it("TK-04: the partner's own host token still opens and reopens its class (embedded classes keep working)", async () => {
    const own = hostToken(partnerOrg, partnerOwn);
    const reopened = await call("POST", `/rooms/${partnerOwn}/reactivate`, own);
    assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
    const upserted = await call("POST", "/rooms", own, { room_code: partnerOwn, is_active: true, title: "Partner lesson" });
    assert.equal(upserted.status, 200, JSON.stringify(upserted.json));
    assert.equal((await row(partnerOwn)).is_active, true);
  });

  it("TK-05: Mathsy classes behave as before: the owner reopens theirs, another tutor cannot, a new code is free", async () => {
    assert.equal((await call("POST", `/rooms/${mathsyEnded}/reactivate`, sign(intruder, "tutor"))).status, 403);
    assert.equal((await call("POST", "/rooms", sign(intruder, "tutor"), { room_code: mathsyEnded, is_active: true })).status, 403);
    assert.equal((await call("POST", `/rooms/${mathsyEnded}/reactivate`, sign(owner, "tutor"))).status, 200);
    assert.equal((await call("POST", "/rooms", sign(owner, "tutor"), { room_code: mathsyEnded, is_active: true })).status, 200);
    const created = await call("POST", "/rooms", sign(intruder, "tutor"), { room_code: mathsyNew, is_active: true, title: "Fresh" });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal((await row(mathsyNew)).tutor_id, intruder.id);
  });

  it("TK-07: a class token whose person id copies the class's recorded owner still gets nothing", async () => {
    // Opening a class no longer writes a class token's person id on it, but classes opened before still
    // carry their partner host's id: put one on partnerOwn the way the older code did.
    assert.equal("tutor_id" in (await row(partnerOwn)).metadata, false, "TK-04 wrote no host id on the class");
    await query(`UPDATE live_classes SET metadata = metadata || jsonb_build_object('tutor_id', $2::text) WHERE room_code = $1;`, [
      partnerOwn,
      `host-${partnerOwn}`,
    ]);
    const recorded = (await row(partnerOwn)).metadata.tutor_id;
    assert.ok(recorded, "the partner class has a recorded host id");
    const beforePartner = await row(partnerOwn);
    const copy = hostToken(otherOrg, partnerOwn, String(recorded));
    assert.equal((await call("POST", "/rooms", copy, { room_code: partnerOwn, is_active: false, title: "Gone" })).status, 403);
    assert.equal((await call("POST", `/rooms/${partnerOwn}/reactivate`, copy)).status, 403);
    assert.deepEqual(await row(partnerOwn), beforePartner);

    // A Mathsy tutor's id is visible to anyone; a token carrying it does not make the holder that tutor.
    const beforeMathsy = await row(mathsyEnded);
    const asOwner = hostToken(otherOrg, mathsyEnded, owner.id);
    assert.equal((await call("POST", "/rooms", asOwner, { room_code: mathsyEnded, is_active: true })).status, 403);
    assert.equal((await call("POST", `/rooms/${mathsyEnded}/reactivate`, asOwner)).status, 403);
    assert.deepEqual(await row(mathsyEnded), beforeMathsy);

    // An older Mathsy class sits in the first-party organization: a first-party token of another class does not count.
    const beforeLegacy = await row(legacyOwned);
    const otherClassToken = hostToken(FIRST_PARTY_ORG, mathsyNew, intruder.id);
    assert.equal((await call("POST", "/rooms", otherClassToken, { room_code: legacyOwned, is_active: true })).status, 403);
    assert.equal((await call("POST", `/rooms/${legacyOwned}/reactivate`, otherClassToken)).status, 403);
    assert.deepEqual(await row(legacyOwned), beforeLegacy);
  });

  it("TK-08: a class token cannot create or rename a Mathsy account", async () => {
    const name = async (id: string) => (await query(`SELECT full_name FROM users WHERE id = $1;`, [id])).rows[0]?.full_name;
    const ownerName = await name(owner.id);
    const r = await call("POST", "/rooms", hostToken(otherOrg, tokenNew, owner.id), { room_code: tokenNew, is_active: true });
    assert.ok([200, 403, 404].includes(r.status), JSON.stringify(r.json));
    assert.equal(await name(owner.id), ownerName, "the account's name is unchanged");
    if (r.status === 200) assert.equal((await row(tokenNew)).tutor_id, null, "no account is written down as its tutor");
    await call("POST", "/rooms", hostToken(otherOrg, tokenNew2, madeUp), { room_code: tokenNew2, is_active: true });
    assert.equal(await name(madeUp), undefined, "no account is made up from a token");
  });

  it("TK-09: ending a class: the partner's own host token can, a token carrying the tutor's id cannot", async () => {
    // A partner host whose own user id looks like a UUID opens its class from the lobby, then ends it.
    const own = hostToken(partnerOrg, partnerEnd, partnerHostUuid);
    assert.equal((await call("POST", "/rooms", own, { room_code: partnerEnd, is_active: true })).status, 200);
    const ended = await call("POST", `/rooms/${partnerEnd}/end`, own);
    assert.equal(ended.status, 200, JSON.stringify(ended.json));
    assert.equal((await row(partnerEnd)).is_active, false);

    // Another organization's token cannot end the partner's class, nor a Mathsy tutor's class by carrying their id.
    assert.equal((await call("POST", `/rooms/${partnerLive}/end`, hostToken(otherOrg, partnerLive))).status, 403);
    assert.equal((await row(partnerLive)).is_active, true);
    assert.equal((await call("POST", `/rooms/${mathsyLive}/end`, hostToken(otherOrg, mathsyLive, owner.id))).status, 403);
    assert.equal((await row(mathsyLive)).is_active, true, "the tutor's class keeps running");
    assert.equal((await call("POST", `/rooms/${mathsyLive}/end`, sign(intruder, "tutor"))).status, 403);
    // Its own tutor still ends it.
    assert.equal((await call("POST", `/rooms/${mathsyLive}/end`, sign(owner, "tutor"))).status, 200);
    assert.equal((await row(mathsyLive)).is_active, false);
  });

  it("TK-10: a class token cannot open or create a class other than its own", async () => {
    const r = await call("POST", "/rooms", hostToken(partnerOrg, partnerOwn), { room_code: stray, is_active: true });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.equal(await row(stray), undefined, "no class was made");
  });

  it("TK-06: a student cannot open any class", async () => {
    assert.equal((await call("POST", "/rooms", sign(student, "student"), { room_code: partnerLive })).status, 403);
    assert.equal((await call("POST", `/rooms/${partnerEnded}/reactivate`, sign(student, "student"))).status, 403);
  });
});
