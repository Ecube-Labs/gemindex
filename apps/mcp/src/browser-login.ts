/**
 * Browser-based login using a dedicated persistent profile (`~/.gemindex/browser-profile`).
 *
 * The profile keeps the Google SSO session between runs, so after the first interactive
 * login a headless run can usually refresh the oauth2-proxy cookie without any window.
 * Only when that fails do we show a visible window on the same profile.
 */
import { COOKIE_NAME, type FoundCookie, isFresh } from './cookie-store.js';
import { onShutdown } from './shutdown.js';

export interface BrowserCookie {
  name: string;
  value: string;
  /** Seconds since epoch; -1 for a session cookie. */
  expires: number;
}

/** The subset of Playwright's BrowserContext we use (kept small so tests can fake it). */
export interface LoginContext {
  cookies(urls?: string | string[]): Promise<BrowserCookie[]>;
  clearCookies(options: { name: string }): Promise<void>;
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
  /**
   * Called every poll; returns a cookie another source (another process, Chrome) produced.
   * `signal` aborts when the phase ends; the phase waits for the call before returning, so a
   * Chrome read (and its Keychain prompt) never outlives the login lock.
   */
  checkExternal: (signal: AbortSignal) => Promise<FoundCookie | null>;
  /** Returns false for a cookie value the server already rejected; such a cookie is ignored. */
  accept?: (value: string) => boolean;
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
/**
 * A launch that takes longer fails instead of hanging. Kept well under the shutdown budget
 * (shutdown.ts), so a shutdown during launch can still wait for it and close the browser.
 */
export const LAUNCH_TIMEOUT_MS = 20_000;

const defaultLaunch: LaunchFn = async ({ userDataDir, headless, executablePath }) => {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(userDataDir, {
    headless,
    executablePath,
    timeout: LAUNCH_TIMEOUT_MS,
    // Our shutdown handler owns signals and closes the browser gracefully; Playwright's own
    // handlers would race it and could force-kill Chrome (leaving its code_sign_clone).
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function toFoundCookie(cookie: BrowserCookie, now: number): FoundCookie {
  return {
    value: cookie.value,
    expires: cookie.expires > 0 ? cookie.expires * 1000 : now + DEFAULT_SESSION_TTL_MS,
  };
}

/**
 * Polls `checkExternal` in the background for the whole login (both phases), so a Keychain
 * prompt never stalls polling the browser's own cookie and is not cut off when the headless
 * phase hands over to the window. `stop()` cancels a read still running and waits for it.
 */
function externalPoller(opts: BrowserLoginOptions) {
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  opts.signal?.addEventListener('abort', onAbort);
  let cookie: FoundCookie | null = null;
  let pending: Promise<void> | null = null;
  return {
    get cookie() {
      return cookie;
    },
    poll() {
      pending ??= opts
        .checkExternal(abort.signal)
        .then((found) => {
          if (found && !abort.signal.aborted) cookie = found;
        })
        .catch(() => {})
        .finally(() => {
          pending = null;
        });
    },
    async stop() {
      abort.abort();
      opts.signal?.removeEventListener('abort', onAbort);
      await pending;
    },
  };
}

type ExternalPoller = ReturnType<typeof externalPoller>;

/**
 * Runs one browser phase: open `host`, then poll until the cookie appears, another source
 * delivers one, the window is closed, the deadline passes, or shutdown aborts.
 * The context is always closed (awaited) before returning.
 */
async function runPhase(
  headless: boolean,
  timeoutMs: number,
  opts: Required<Pick<BrowserLoginOptions, 'launch' | 'pollMs' | 'sleep' | 'now' | 'log'>> &
    BrowserLoginOptions,
  external: ExternalPoller
): Promise<{ cookie: FoundCookie; source: BrowserLoginSource } | null> {
  const launching = opts.launch({
    userDataDir: opts.profileDir,
    headless,
    executablePath: opts.browserPath,
  });
  // One close shared by shutdown and the normal exit path, and always awaited, so callers
  // (e.g. the lock release) run only after Chrome has fully exited. It is registered before
  // the launch finishes, so a shutdown during launch still waits for Chrome and closes it.
  let closing: Promise<void> | null = null;
  const closeContext = () => (closing ??= launching.then((ctx) => ctx.close()).catch(() => {}));
  const unregister = onShutdown(closeContext);
  let context: LoginContext;
  try {
    context = await launching;
  } catch (error) {
    unregister();
    throw error;
  }
  if (opts.signal?.aborted) {
    await closeContext();
    unregister();
    throw new Error('Login aborted');
  }
  let closedByUser = false;
  context.on('close', () => {
    closedByUser = true;
  });

  try {
    // Drop the oauth2-proxy cookie left in the profile by an earlier run, so the cookie we
    // pick up below is the one the server issues now (the Google session cookies stay).
    await context.clearCookies({ name: COOKIE_NAME });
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

      // Ask for the cookies the browser would send to the MCP endpoint itself (domain,
      // path and Secure all checked), which is where the proxy sends this cookie.
      // Check every same-name candidate: a stale or rejected one must not hide a good one.
      const cookie = (await context.cookies(`${opts.host}/mcp`).catch(() => []))
        .filter((c) => c.name === COOKIE_NAME)
        .map((c) => toFoundCookie(c, opts.now()))
        .find((c) => isFresh(c, opts.now()) && (opts.accept?.(c.value) ?? true));
      if (cookie) {
        return { cookie, source: headless ? 'headless' : 'interactive' };
      }

      external.poll();
      if (external.cookie) return { cookie: external.cookie, source: 'external' };

      await opts.sleep(opts.pollMs);
    }
    if (headless) return null;
    throw new LoginTimeoutError('Login timeout - please try again');
  } finally {
    // Close first, then unregister: a shutdown arriving mid-close must still wait for it.
    await closeContext();
    unregister();
  }
}

export async function browserLogin(
  options: BrowserLoginOptions
): Promise<{ cookie: FoundCookie; source: BrowserLoginSource }> {
  const opts = {
    launch: defaultLaunch,
    pollMs: 1000,
    sleep: defaultSleep,
    now: Date.now,
    log: (message: string) => console.error(message),
    ...options,
  };
  const headlessTimeoutMs = options.headlessTimeoutMs ?? 15_000;
  const loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60 * 1000;

  const external = externalPoller(opts);
  try {
    opts.log('[gemindex-mcp] trying headless re-auth with ~/.gemindex/browser-profile...');
    try {
      const result = await runPhase(true, headlessTimeoutMs, opts, external);
      if (result) return result;
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      opts.log(`[gemindex-mcp] headless re-auth failed: ${(error as Error).message}`);
    }

    opts.log('[gemindex-mcp] headless re-auth got no cookie; opening login window...');
    opts.log(`Target: ${opts.host}`);
    opts.log('Please complete the login in the browser...');
    const result = await runPhase(false, loginTimeoutMs, opts, external);
    // runPhase only returns null for headless runs.
    return result!;
  } finally {
    // Cancel and wait for a Chrome read still running, so it cannot prompt the Keychain or
    // save a late cookie after we return (and the caller releases the lock).
    await external.stop();
  }
}
