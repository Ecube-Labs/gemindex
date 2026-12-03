/**
 * Resolves the oauth2-proxy `_oauth2_proxy` cookie for a GemIndex host.
 *
 * Fallback order:
 *   1. The `~/.gemindex/cookies.json` cache
 *   2. The owner's own Chrome profile cookie DB (macOS; silent on any failure)
 *   3. Headless browser on the dedicated profile `~/.gemindex/browser-profile`
 *   4. A visible login window on the same profile
 *
 * Steps 2-4 are single-flight across processes: only the holder of `~/.gemindex/login.lock`
 * reads Chrome (the Keychain prompt) or launches a browser; every other process polls the
 * cache until a cookie appears. So the Keychain is asked only when the cache is missing or
 * expired, and by one process at a time.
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
  /**
   * Cookie values known to be bad (the one `--clear` removed, ones the server refused);
   * never accepted again from any source during this run.
   */
  rejectedValues?: string[];
  configDir?: string;
}

export type CookieSource = 'chrome' | 'cache' | 'headless' | 'interactive' | 'external';

export interface AuthDeps {
  store: CookieStore;
  lock: LoginLock;
  readChrome: (host: string, signal?: AbortSignal) => Promise<FoundCookie | null>;
  browserLogin: (
    options: Pick<BrowserLoginOptions, 'host' | 'checkExternal' | 'accept' | 'signal'>
  ) => Promise<{ cookie: FoundCookie; source: CookieSource }>;
  signal?: AbortSignal;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  /** Chrome profile being read, for log lines; undefined when Chrome cookies are disabled. */
  chromeProfile?: string;
  /** Cookie values known to be bad; skipped wherever they show up, the browser included. */
  rejectedValues: string[];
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
    readChrome: !useChrome
      ? async () => null
      : (host, signal) =>
          readChromeCookie(host, {
            profile,
            log,
            signal,
            accept: (value) => !options.rejectedValues?.includes(value),
          }),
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
    rejectedValues: options.rejectedValues ?? [],
    pollMs: 1000,
    chromePollMs: 5000,
    waitTimeoutMs: 15 * 60 * 1000,
  };
}

const usable = (cookie: FoundCookie | null | undefined, deps: AuthDeps, now: number) =>
  isFresh(cookie, now) && !deps.rejectedValues.includes(cookie.value);

function readCache(host: string, deps: AuthDeps) {
  const now = deps.now();
  const cached = deps.store.load(host, now);
  return usable(cached, deps, now) ? { cookie: cached!, source: 'cache' as const } : null;
}

/**
 * Lock holder only: checks the cache, then the Chrome DB (which may prompt the Keychain).
 * Chrome reads are throttled to `chromePollMs` so the login loop does not copy the DB
 * every second.
 */
function holderSources(host: string, deps: AuthDeps) {
  let lastChromeCheck = -Infinity;
  return async (
    signal?: AbortSignal
  ): Promise<{ cookie: FoundCookie; source: CookieSource } | null> => {
    const cached = readCache(host, deps);
    if (cached) return cached;
    const now = deps.now();
    if (now - lastChromeCheck < deps.chromePollMs) return null;
    lastChromeCheck = now;
    const chrome = await deps.readChrome(host, signal);
    // A read cancelled because the browser login already finished must not overwrite the
    // cookie that login just saved.
    if (signal?.aborted || !usable(chrome, deps, now)) return null;
    deps.store.save(host, chrome!);
    return { cookie: chrome!, source: 'chrome' };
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
  const quick = readCache(host, deps);
  if (quick) return quick;

  const waitStart = deps.now();
  let announcedWait = false;

  for (;;) {
    if (deps.signal?.aborted) throw new Error('Authentication aborted');

    if (deps.lock.tryAcquire()) {
      // Every Chrome read (sqlite3, the Keychain prompt) runs under the lock. On shutdown the
      // signal kills them, and the lock is released only after they have exited.
      const inflight = new Set<Promise<unknown>>();
      const sources = holderSources(host, deps);
      const check: typeof sources = (signal) => {
        const run = sources(signal);
        inflight.add(run);
        void run.catch(() => {}).finally(() => inflight.delete(run));
        return run;
      };
      const unregister = onShutdown(async () => {
        await Promise.allSettled([...inflight]);
        deps.lock.release();
      });
      try {
        // The cache again (another process may have just finished), then the Chrome DB.
        const passive = await check(deps.signal);
        if (passive)
          return passive.source === 'cache' ? { ...passive, source: 'external' } : passive;

        deps.log(
          `${LOG_PREFIX} no valid cookie in cache` +
            (deps.chromeProfile ? ` or chrome profile "${deps.chromeProfile}"` : '') +
            '; starting browser login'
        );

        // The previous holder may have recorded a failure and released the lock between our
        // last failure check and tryAcquire; do not open another window in that case.
        const failure = announcedWait ? deps.lock.failureSince(waitStart, host) : null;
        if (failure) {
          throw new Error(`Login failed in another gemindex-mcp process: ${failure.reason}`);
        }

        const result = await deps.browserLogin({
          host,
          signal: deps.signal,
          checkExternal: async (signal) => (await check(signal))?.cookie ?? null,
          accept: (value) => !deps.rejectedValues.includes(value),
        });
        deps.store.save(host, result.cookie);
        return result;
      } catch (error) {
        // Let waiting processes give up instead of each opening its own window in turn.
        // An abort (session closed) is not a failure: a waiter should take over the login.
        if (error instanceof LoginTimeoutError) deps.lock.recordFailure(error.message, host);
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

    const found = readCache(host, deps);
    if (found) return { ...found, source: 'external' };

    const failure = deps.lock.failureSince(waitStart, host);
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

/** Clears the cache; returns the value that was cached for `host`, if any. */
export function clearCookie(host?: string, configDir?: string): string | undefined {
  const store = new CookieStore(configDir);
  const previous = host ? store.loadAny(host)?.value : undefined;
  store.clear(host);
  console.error(host ? `Cleared cookie for ${host}` : 'Cleared all cookies');
  return previous;
}
