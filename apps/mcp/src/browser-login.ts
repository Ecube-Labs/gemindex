/**
 * Browser-based login using a dedicated persistent profile (`~/.gemindex/browser-profile`).
 *
 * The profile keeps the Google SSO session between runs. Headless login can reuse it
 * when the identity provider does not require interaction.
 */
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { COOKIE_NAME, isFresh, type FoundCookie } from './cookie-store.js';

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since epoch; -1 for a session cookie. */
  expires: number;
}

/** The subset of Playwright's BrowserContext we use (kept small so tests can fake it). */
export interface LoginContext {
  cookies(urls?: string | string[]): Promise<BrowserCookie[]>;
  clearCookies(filter: { name: string; domain: string; path: string }): Promise<void>;
  newPage(): Promise<{ goto(url: string): Promise<unknown> }>;
  close(): Promise<void>;
  on(event: 'close', listener: () => void): unknown;
}

export type LaunchFn = (options: {
  userDataDir: string;
  headless: boolean;
  executablePath?: string;
}) => Promise<LoginContext>;

export interface BrowserLoginOptions {
  host: string;
  profileDir: string;
  browserPath?: string;
  /** Called every poll to check for a cookie written by another process. */
  checkExternal: () => Promise<FoundCookie | null>;
  clear?: boolean;
  signal?: AbortSignal;
  launch?: LaunchFn;
  headlessTimeoutMs?: number;
  loginTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export type BrowserLoginSource = 'headless' | 'interactive' | 'external';

export class LoginTimeoutError extends Error {}

const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const defaultLaunch: LaunchFn = async ({ userDataDir, headless, executablePath }) => {
  await mkdir(userDataDir, { recursive: true, mode: 0o700 });
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(userDataDir, {
    headless,
    channel: executablePath ? undefined : 'chromium',
    executablePath,
    timeout: 15_000,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
};

function toFoundCookie(cookie: BrowserCookie, now: number): FoundCookie {
  return {
    value: cookie.value,
    expires: cookie.expires > 0 ? cookie.expires * 1000 : now + DEFAULT_SESSION_TTL_MS,
  };
}

/**
 * Runs one browser phase: open `host`, then poll until the cookie appears, another source
 * delivers one, the window is closed, the deadline passes, or shutdown aborts.
 * The context is always closed (awaited) before returning.
 */
async function runPhase(
  headless: boolean,
  timeoutMs: number,
  opts: Required<Pick<BrowserLoginOptions, 'launch' | 'pollMs' | 'sleep' | 'now' | 'log'>> &
    BrowserLoginOptions
): Promise<{ cookie: FoundCookie; source: BrowserLoginSource } | null> {
  opts.signal?.throwIfAborted();
  const context = await opts.launch({
    userDataDir: opts.profileDir,
    headless,
    executablePath: opts.browserPath,
  });
  let closedByUser = false;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= context.close().catch(() => {}));
  const abort = () => void close();
  context.on('close', () => {
    closedByUser = true;
  });
  opts.signal?.addEventListener('abort', abort, { once: true });

  try {
    opts.signal?.throwIfAborted();
    if (opts.clear && headless) {
      for (const { name, domain, path } of await context.cookies(opts.host)) {
        if (name === COOKIE_NAME) await context.clearCookies({ name, domain, path });
      }
    }
    const page = await context.newPage();
    // Navigation goes through Google SSO redirects; failures here are not fatal, we poll cookies.
    page.goto(opts.host).catch(() => {});

    const deadline = opts.now() + timeoutMs;
    while (opts.now() < deadline) {
      if (opts.signal?.aborted) throw new Error('Login aborted');
      if (closedByUser) {
        if (headless) return null;
        throw new LoginTimeoutError('Login window was closed before login completed');
      }

      const found = (await context.cookies(opts.host).catch(() => [])).find(
        (c) => c.name === COOKIE_NAME
      );
      if (found) {
        const cookie = toFoundCookie(found, opts.now());
        if (isFresh(cookie, opts.now())) {
          return { cookie, source: headless ? 'headless' : 'interactive' };
        }
      }

      const external = await opts.checkExternal();
      if (external) return { cookie: external, source: 'external' };

      await opts.sleep(opts.pollMs);
    }
    if (headless) return null;
    throw new LoginTimeoutError('Login timeout - please try again');
  } finally {
    opts.signal?.removeEventListener('abort', abort);
    if (!closedByUser || closing) await close();
  }
}

export async function browserLogin(
  options: BrowserLoginOptions
): Promise<{ cookie: FoundCookie; source: BrowserLoginSource }> {
  const opts = {
    launch: defaultLaunch,
    pollMs: 1000,
    sleep: (ms: number) => delay(ms, undefined, { signal: options.signal }),
    now: Date.now,
    log: (message: string) => console.error(message),
    ...options,
  };
  const headlessTimeoutMs = options.headlessTimeoutMs ?? 15_000;
  const loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60 * 1000;

  opts.log('Trying headless re-login with the saved browser profile...');
  try {
    const result = await runPhase(true, headlessTimeoutMs, opts);
    if (result) return result;
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    opts.log(`Headless re-login failed: ${(error as Error).message}`);
  }

  opts.log('Opening browser for OAuth login...');
  opts.log(`Target: ${opts.host}`);
  opts.log('Please complete the login in the browser...');
  const result = await runPhase(false, loginTimeoutMs, opts);
  if (!result) throw new LoginTimeoutError('Login timeout - please try again');
  return result;
}
