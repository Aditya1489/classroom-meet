/**
 * Helpers that keep test runs off any database that is not on this machine. `.env.local` can point at the
 * production database, and test suites create and delete accounts, organizations and API keys.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * True when a Postgres connection string points at this machine. Checks the URL's host and also the
 * `host` / `hostaddr` parameters, which pg prefers over the URL's host. Anything it cannot read is not local.
 */
export function isLocalDatabaseUrl(connectionString: string): boolean {
  let hosts: string[];
  try {
    const url = new URL(connectionString);
    hosts = [url.hostname, ...url.searchParams.getAll("host"), ...url.searchParams.getAll("hostaddr")];
  } catch {
    return false;
  }
  return hosts.length > 0 && hosts.every((h) => LOCAL_HOSTS.has(h));
}

/** True inside a `node --test` / `tsx --test` worker (which sets NODE_TEST_CONTEXT) or when NODE_ENV=test. */
export function isTestRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" || Boolean(env.NODE_TEST_CONTEXT);
}
