/**
 * Test runs must never reach a database that is not on this machine: `.env.local` can point at production,
 * and the suites create and delete accounts, organizations and API keys. `server/db` refuses such a
 * database whenever it is loaded by a test run. DG-xx; needs no database (the child processes below are
 * given unreachable `.invalid` hosts, so nothing can connect even if the check were missing).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isLocalDatabaseUrl, isTestRun } from "../server/db/localDatabase";

const root = process.cwd();
const dbModule = path.join(root, "server/db/index.ts");
const tsxLoader = pathToFileURL(path.join(root, "node_modules/tsx/dist/loader.mjs")).href;
const workDirs: string[] = [];

/** Loads server/db in a fresh process, from a folder whose .env.local holds `envFile`, with only `env` set. */
function loadDb(env: Record<string, string>, envFile = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-guard-"));
  workDirs.push(dir);
  fs.writeFileSync(path.join(dir, ".env.local"), envFile);
  const res = spawnSync(
    process.execPath,
    ["--import", tsxLoader, "--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(dbModule).href)}); console.log("DB-MODULE-LOADED"); process.exit(0);`],
    { cwd: dir, env: { PATH: process.env.PATH || "", HOME: process.env.HOME || "", ...env }, encoding: "utf8", timeout: 60000 }
  );
  return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
}

const REFUSED = "Tests run only against a local database";

after(() => {
  for (const dir of workDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("database guard for test runs", () => {
  it("DG-01: only connection strings that point at this machine count as local", () => {
    const cases: [string, boolean][] = [
      ["postgresql://postgres:pw@localhost:5432/mathsy_meet", true],
      ["postgresql://u:p@127.0.0.1:5432/x", true],
      ["postgresql://u:p@[::1]:5432/x", true],
      ["postgres://u:p@localhost/x?sslmode=disable", true],
      ["postgresql://u:p@db.example.invalid:5432/x", false],
      ["postgresql://u:p@localhost.evil.invalid:5432/x", false],
      ["postgresql://u:p@localhost:5432/x?host=db.example.invalid", false],
      ["postgresql://u:p@localhost:5432/x?hostaddr=10.0.0.1", false],
      ["postgresql://u:p@db.example.invalid:5432/x?host=localhost", false],
      ["postgresql:///x", false],
      ["not a url", false],
      ["", false],
    ];
    for (const [url, local] of cases) assert.equal(isLocalDatabaseUrl(url), local, url.replace(/\/\/[^@]*@/, "//"));
  });

  it("DG-02: a test run is NODE_ENV=test or a node --test worker", () => {
    assert.equal(isTestRun({ NODE_ENV: "test" }), true);
    assert.equal(isTestRun({ NODE_TEST_CONTEXT: "child-v8" }), true);
    assert.equal(isTestRun({ NODE_ENV: "production" }), false);
    assert.equal(isTestRun({ NODE_ENV: "development" }), false);
    assert.equal(isTestRun({}), false);
    assert.equal(isTestRun(), true, "this file itself runs under node --test");
  });

  it("DG-03: a test worker with no DATABASE_URL, whose .env.local points elsewhere, is refused without the URL in the error", () => {
    const r = loadDb({ NODE_TEST_CONTEXT: "child-v8" }, "POSTGRES_URL=postgresql://u:secret-pw@db.example.invalid:5432/x\n");
    assert.notEqual(r.code, 0, r.out);
    assert.ok(r.out.includes(REFUSED), r.out);
    assert.ok(!r.out.includes("DB-MODULE-LOADED"), r.out);
    assert.ok(!r.out.includes("secret-pw") && !r.out.includes("db.example.invalid"), "the connection string must not be printed");
    assert.ok(!/ENOTFOUND|getaddrinfo|ECONNREFUSED/.test(r.out), "no connection may be tried");
  });

  it("DG-04: NODE_ENV=test with a remote DATABASE_URL, or one hidden in ?host=, is refused", () => {
    for (const url of ["postgresql://u:p@db.example.invalid:5432/x", "postgresql://u:p@localhost:5432/x?host=db.example.invalid"]) {
      const r = loadDb({ NODE_ENV: "test", DATABASE_URL: url });
      assert.notEqual(r.code, 0, r.out);
      assert.ok(r.out.includes(REFUSED), r.out);
    }
  });

  it("DG-05: a test run with a local DATABASE_URL loads normally", () => {
    const r = loadDb({ NODE_TEST_CONTEXT: "child-v8", DATABASE_URL: "postgresql://postgres:pw@localhost:5432/mathsy_meet" });
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes("DB-MODULE-LOADED"), r.out);
  });

  it("DG-06: outside test runs nothing changes: production with a remote database loads normally", () => {
    const r = loadDb({ NODE_ENV: "production", DATABASE_URL: "postgresql://u:p@db.example.invalid:5432/x" });
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes("DB-MODULE-LOADED"), r.out);
    assert.ok(!r.out.includes(REFUSED), r.out);
  });
});
