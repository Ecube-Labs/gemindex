/**
 * Resolves the oauth2-proxy `_oauth2_proxy` cookie for a GemIndex host.
 *
 * Fallback order:
 *   1. The owner's own Chrome profile cookie DB (macOS; silent on any failure)
 *   2. The `~/.gemindex/cookies.json` cache
 *   3. Headless browser on the dedicated profile `~/.gemindex/browser-profile`
 *   4. A visible login window on the same profile
 *
 * Steps 3-4 are single-flight across processes: only the holder of `~/.gemindex/login.lock`
 * launches a browser; every other process polls steps 1-2 until a cookie appears.
 */
import path from 'path';
import { browserLogin, LoginTimeoutError, type BrowserLoginOptions } from './browser-login.js';
import { readChromeCookie, DEFAULT_CHROME_PROFILE } from './chrome-cookies.js';
import { CookieStore, DEFAULT_CONFIG_DIR, isFresh, type FoundCookie } from './cookie-store.js';
import { LoginLock } from './login-lock.js';
import { onShutdown, shutdownSignal } from './shutdown.js';

export interface AuthOptions {
  browserPath?: string;
  /** Chrome profile directory name to read cookies from (default `Default`). */
  chromeProfile?: string;
  /** Set false to skip reading the owner's Chrome cookie DB. */
  useChromeCookies?: boolean;
  /**
   * Re-login in the browser even if Chrome has a cookie (`--clear`): the Chrome source is
   * skipped for this run, so a cookie the server rejects is not simply picked up again.
   */
  forceLogin?: boolean;
  configDir?: string;
}

export type CookieSource = 'chrome' | 'cache' | 'headless' | 'interactive' | 'external';

export interface AuthDeps {
  store: CookieStore;
  lock: LoginLock;
  readChrome: (host: string) => Promise<FoundCookie | null>;
  browserLogin: (
    options: Pick<BrowserLoginOptions, 'host' | 'checkExternal' | 'signal'>
  ) => Promise<{ cookie: FoundCookie; source: CookieSource }>;
  signal?: AbortSignal;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  /** Chrome profile being read, for log lines; undefined when Chrome cookies are disabled. */
  chromeProfile?: string;
  /** How often waiting processes poll for a cookie. */
  pollMs: number;
  /** Chrome DB reads are heavier (file copy + sqlite3); do them at most this often while waiting. */
  chromePollMs: number;
  /** Give up waiting for another process after this long. */
  waitTimeoutMs: number;
}

export function defaultAuthDeps(options: AuthOptions = {}): AuthDeps {
  const configDir = options.configDir ?? DEFAULT_CONFIG_DIR;
  const log = (message: string) => console.error(message);
  const profile = options.chromeProfile ?? DEFAULT_CHROME_PROFILE;
  const useChrome = options.useChromeCookies !== false && !options.forceLogin;
  return {
    store: new CookieStore(configDir),
    lock: new LoginLock(configDir),
    readChrome: !useChrome ? async () => null : (host) => readChromeCookie(host, { profile, log }),
    browserLogin: (opts) =>
      browserLogin({
        ...opts,
        profileDir: path.join(configDir, 'browser-profile'),
        browserPath: options.browserPath,
        log,
      }),
    signal: shutdownSignal,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
    chromeProfile: useChrome ? profile : undefined,
    pollMs: 1000,
    chromePollMs: 5000,
    waitTimeoutMs: 15 * 60 * 1000,
  };
}

/**
 * Checks the passive cookie sources (Chrome DB, then cache). Chrome reads are throttled to
 * `chromePollMs` so polling loops do not copy the DB every second.
 */
function passiveSources(host: string, deps: AuthDeps) {
  let lastChromeCheck = -Infinity;
  return async (): Promise<{ cookie: FoundCookie; source: CookieSource } | null> => {
    const now = deps.now();
    if (now - lastChromeCheck >= deps.chromePollMs) {
      lastChromeCheck = now;
      const chrome = await deps.readChrome(host);
      if (isFresh(chrome, now)) {
        deps.store.save(host, chrome);
        return { cookie: chrome, source: 'chrome' };
      }
    }
    const cached = deps.store.load(host, now);
    return cached ? { cookie: cached, source: 'cache' } : null;
  };
}

const LOG_PREFIX = '[gemindex-mcp]';

export function sourceMessage(source: CookieSource, chromeProfile?: string): string {
  const detail: Record<CookieSource, string> = {
    chrome: `chrome profile "${chromeProfile ?? '?'}"`,
    cache: 'cache (~/.gemindex/cookies.json)',
    headless: 'headless re-auth (~/.gemindex/browser-profile)',
    interactive: 'login window',
    external: 'another gemindex-mcp process (via cache)',
  };
  return `${LOG_PREFIX} cookie from ${detail[source]}`;
}

export async function resolveCookie(
  host: string,
  deps: AuthDeps
): Promise<{ cookie: FoundCookie; source: CookieSource }> {
  const check = passiveSources(host, deps);
  const quick = await check();
  if (quick) return quick;

  deps.log(
    `${LOG_PREFIX} no valid cookie in ` +
      (deps.chromeProfile ? `chrome profile "${deps.chromeProfile}" or ` : '') +
      'cache; starting browser login'
  );

  const waitStart = deps.now();
  let announcedWait = false;

  for (;;) {
    if (deps.signal?.aborted) throw new Error('Authentication aborted');

    if (deps.lock.tryAcquire()) {
      const unregister = onShutdown(() => deps.lock.release());
      try {
        // Another process may have finished just before we got the lock.
        const late = await passiveSources(host, deps)();
        if (late) return late;

        // The previous holder may have recorded a failure and released the lock between our
        // last failure check and tryAcquire; do not open another window in that case.
        const failure = announcedWait ? deps.lock.failureSince(waitStart) : null;
        if (failure) {
          throw new Error(`Login failed in another gemindex-mcp process: ${failure.reason}`);
        }

        const result = await deps.browserLogin({
          host,
          signal: deps.signal,
          checkExternal: async () => (await check())?.cookie ?? null,
        });
        deps.store.save(host, result.cookie);
        return result;
      } catch (error) {
        // Let waiting processes give up instead of each opening its own window in turn.
        // An abort (session closed) is not a failure: a waiter should take over the login.
        if (error instanceof LoginTimeoutError) deps.lock.recordFailure(error.message);
        throw error;
      } finally {
        deps.lock.release();
        unregister();
      }
    }

    if (!announcedWait) {
      deps.log(
        '[gemindex-mcp] another gemindex-mcp process is handling the login; waiting for it...'
      );
      announcedWait = true;
    }

    await deps.sleep(deps.pollMs);

    const found = await check();
    if (found) return { ...found, source: found.source === 'cache' ? 'external' : found.source };

    const failure = deps.lock.failureSince(waitStart);
    if (failure) throw new Error(`Login failed in another gemindex-mcp process: ${failure.reason}`);

    if (deps.now() - waitStart > deps.waitTimeoutMs) {
      throw new Error('Timed out waiting for another gemindex-mcp process to finish login');
    }
  }
}

export async function ensureAuthenticated(
  host: string,
  options: AuthOptions = {},
  deps: AuthDeps = defaultAuthDeps(options)
): Promise<string> {
  const { cookie, source } = await resolveCookie(host, deps);
  deps.log(sourceMessage(source, deps.chromeProfile));
  return cookie.value;
}

export function clearCookie(host?: string, configDir?: string): void {
  new CookieStore(configDir).clear(host);
  console.error(host ? `Cleared cookie for ${host}` : 'Cleared all cookies');
}
