/**
 * Test suites that create accounts, organizations or API keys call this before they write anything.
 * `.env.local` points at the production database, so a suite started without a local DATABASE_URL would
 * otherwise write there (this happened on 2026-11-13). `server/db` already refuses this during test runs;
 * this second check reads the pool's real target, after dotenv has run, and also covers a suite that is
 * started some other way.
 */
import { isLocalDatabaseUrl } from "../server/db/localDatabase";

export function assertLocalDatabase(pool: unknown, suite: string): void {
  const target = String((pool as { options?: { connectionString?: string } })?.options?.connectionString || "");
  if (!isLocalDatabaseUrl(target)) {
    throw new Error(`${suite} tests run only against a local database; set DATABASE_URL to a localhost database`);
  }
}
