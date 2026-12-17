/**
 * A class token (participant token) is issued by an organization for one class, with a person id the
 * organization chooses. It is not a Mathsy account: routes that act on an account (its role and login,
 * its organizations, API keys, webhooks, SSO settings, schedules, platform admin) must refuse it, even
 * when its person id equals a real account's id. Class routes keep taking it. AO-xx; local backend and DB.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { query, pool } from "../server/db";
import { issueParticipantToken } from "../server/services/participantTokenService";

const JWT_SECRET = process.env.JWT_SECRET || "mathsy_meet_jwt_secret_dev_key_2026";
const API_BASE = process.env.API_BASE || "http://localhost:5001/api";
const suffix = Math.random().toString(36).slice(2, 7);
const SYSTEM_ORG = "00000000-0000-0000-0000-000000000001";

const victim = { id: "9f9f9f9f-0000-4000-8000-00000000000a", email: `ao-victim-${suffix}@test.local`, name: "AO Victim", role: "tutor" };
const admin = { id: "9f9f9f9f-0000-4000-8000-00000000000b", email: `ao-admin-${suffix}@test.local`, name: "AO Admin", role: "admin" };
const partnerClass = `ao-${suffix}-pc`;
let victimOrg = "";
let outsiderOrg = "";

const accountToken = (u: typeof victim) =>
  jwt.sign({ id: u.id, sub: u.id, email: u.email, name: u.name, role: u.role }, JWT_SECRET, { expiresIn: "1h" });
const classToken = (participantId: string, role: "tutor" | "student" = "tutor", code = partnerClass) =>
  issueParticipantToken({
    organizationId: outsiderOrg,
    room: { id: "00000000-0000-4000-8000-000000000006", room_code: code, is_active: true },
    participantId,
    name: "Outsider",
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

const keyCount = async (org: string) =>
  Number((await query(`SELECT COUNT(*)::int AS n FROM api_keys WHERE organization_id = $1;`, [org])).rows[0].n);

describe("Account-only routes refuse class tokens", () => {
  before(async () => {
    await query(
      `INSERT INTO users (id, email, full_name, role, onboarding_completed, can_teach) VALUES ($1, $2, $3, 'tutor', TRUE, TRUE) ON CONFLICT DO NOTHING;`,
      [victim.id, victim.email, victim.name]
    );
    await query(
      `INSERT INTO users (id, email, full_name, role, onboarding_completed, is_platform_superadmin, is_active)
       VALUES ($1, $2, $3, 'admin', TRUE, TRUE, TRUE) ON CONFLICT DO NOTHING;`,
      [admin.id, admin.email, admin.name]
    );
    await query(`INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, 'owner');`, [SYSTEM_ORG, admin.id]);
    victimOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`AO Victim Org ${suffix}`, `ao-v-${suffix}`])).rows[0].id;
    await query(`INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, 'owner');`, [victimOrg, victim.id]);
    outsiderOrg = (await query(`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id;`, [`AO Outsider ${suffix}`, `ao-o-${suffix}`])).rows[0].id;
    await query(
      `INSERT INTO live_classes (organization_id, room_code, title, tutor_name, is_active, started_at, metadata)
       VALUES ($1, $2, 'Outsider lesson', 'Outsider', TRUE, NOW(), '{}'::jsonb);`,
      [outsiderOrg, partnerClass]
    );
  });

  after(async () => {
    await query(`DELETE FROM room_participants WHERE room_code = $1;`, [partnerClass]);
    await query(`DELETE FROM live_classes WHERE room_code = $1;`, [partnerClass]);
    await query(`DELETE FROM api_keys WHERE organization_id = ANY($1);`, [[victimOrg, outsiderOrg]]);
    await query(`DELETE FROM organization_members WHERE user_id = ANY($1);`, [[victim.id, admin.id]]);
    await query(`DELETE FROM organizations WHERE id = ANY($1);`, [[victimOrg, outsiderOrg]]);
    await query(`DELETE FROM users WHERE id = ANY($1);`, [[victim.id, admin.id]]);
    await pool.end();
  });

  it("AO-01: a class token carrying an account's id gets no login for it and cannot change its role", async () => {
    for (const role of ["tutor", "student"] as const) {
      const r = await call("PATCH", "/auth/role", classToken(victim.id, role), { role: "student" });
      assert.equal(r.status, 403, JSON.stringify(r.json));
      assert.equal(r.json?.token, undefined, "no login token");
    }
    assert.equal((await query(`SELECT role FROM users WHERE id = $1;`, [victim.id])).rows[0].role, "tutor");
  });

  it("AO-02: nor act in that account's organizations: no API keys, webhooks, SSO settings or listing", async () => {
    const t = classToken(victim.id);
    const before = await keyCount(victimOrg);
    assert.equal((await call("POST", `/organizations/${victimOrg}/keys`, t, { name: "stolen" })).status, 403);
    assert.equal(await keyCount(victimOrg), before, "no key was made");
    assert.equal((await call("GET", "/organizations", t)).status, 403);
    assert.equal((await call("GET", `/organizations/${victimOrg}`, t)).status, 403);
    assert.equal((await call("GET", `/organizations/${victimOrg}/keys`, t)).status, 403);
    assert.equal((await call("GET", `/organizations/${victimOrg}/webhooks`, t)).status, 403);
    assert.equal((await call("POST", `/organizations/${victimOrg}/webhooks`, t, { url: "https://example.com/hook", events: ["room.ended"] })).status, 403);
    assert.equal((await call("GET", `/organizations/${victimOrg}/sso/config`, t)).status, 403);
    assert.equal((await call("POST", "/organizations", t, { name: "Made by a token" })).status, 403);
  });

  it("AO-03: nor become a platform admin by carrying an admin's id", async () => {
    const t = classToken(admin.id);
    assert.equal((await call("GET", "/admin/organizations", t)).status, 403);
    const check = await call("GET", "/admin/check", t);
    assert.ok(check.status === 403 || check.json?.isSuperadmin === false, JSON.stringify(check.json));
    const me = await call("GET", "/auth/me", t);
    assert.equal(me.json?.user?.isPlatformSuperadmin ?? false, false);
  });

  it("AO-04: nor read that account's class schedule", async () => {
    assert.equal((await call("GET", "/classes/my-schedule", classToken(victim.id))).status, 403);
  });

  it("AO-05: the accounts themselves keep working", async () => {
    const v = accountToken(victim);
    const role = await call("PATCH", "/auth/role", v, { role: "tutor" });
    assert.equal(role.status, 200, JSON.stringify(role.json));
    assert.ok(role.json.token);
    assert.equal((await call("GET", "/organizations", v)).status, 200);
    const key = await call("POST", `/organizations/${victimOrg}/keys`, v, { name: "own key", environment: "test" });
    assert.equal(key.status, 201, JSON.stringify(key.json));
    assert.equal((await call("GET", `/organizations/${victimOrg}/keys`, v)).status, 200);
    assert.equal((await call("GET", `/organizations/${victimOrg}/webhooks`, v)).status, 200);
    assert.equal((await call("GET", "/classes/my-schedule", v)).status, 200);
    const a = accountToken(admin);
    assert.equal((await call("GET", "/admin/check", a)).json?.isSuperadmin, true);
    assert.equal((await call("GET", "/admin/organizations", a)).status, 200);
    assert.equal((await call("GET", "/auth/me", a)).json?.user?.isPlatformSuperadmin, true);
  });

  it("AO-06: class routes still take class tokens (embedded classes keep working)", async () => {
    const host = classToken(`host-${partnerClass}`);
    const joined = await call("POST", `/rooms/${partnerClass}/participants`, host);
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.isHost, true);
    assert.equal((await call("GET", "/auth/me", host)).status, 200, "the class page can still ask who it is");
  });
});
