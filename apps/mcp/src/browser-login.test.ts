import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  type BrowserCookie,
  type BrowserLoginOptions,
  type LaunchFn,
  type LoginContext,
  LoginTimeoutError,
  browserLogin,
} from './browser-login.js';
import type { FoundCookie } from './cookie-store.js';

const HOST = 'https://gemindex.example.com';

interface FakeContext extends LoginContext {
  headless: boolean;
  closed: boolean;
  /** Seconds of polling after which the cookie appears; Infinity = never. */
  cookieAfterPolls: number;
  polls: number;
  cleared: string[];
  closeByUser(): void;
}

describe('browserLogin', () => {
  let now: number;
  let contexts: FakeContext[];
  let plan: { headless: number; interactive: number };
  let external: FoundCookie | null;
  let launches: Parameters<LaunchFn>[0][];
  let onSleep: () => void;
  let cookieExpiresSec: number;

  const launch: LaunchFn = async (opts) => {
    launches.push(opts);
    let closeListener = () => {};
    const ctx: FakeContext = {
      headless: opts.headless,
      closed: false,
      cookieAfterPolls: opts.headless ? plan.headless : plan.interactive,
      polls: 0,
      cleared: [],
      async clearCookies({ name }) {
        ctx.cleared.push(name);
      },
      async cookies() {
        ctx.polls++;
        const cookies: BrowserCookie[] = [];
        if (ctx.polls > ctx.cookieAfterPolls) {
          cookies.push({
            name: '_oauth2_proxy',
            value: `cookie-${ctx.headless}`,
            expires: cookieExpiresSec,
          });
        }
        return cookies;
      },
      async newPage() {
        return { goto: async () => undefined };
      },
      async close() {
        ctx.closed = true;
      },
      on(_event, listener) {
        closeListener = listener;
      },
      closeByUser() {
        ctx.closed = true;
        closeListener();
      },
    };
    contexts.push(ctx);
    return ctx;
  };

  const run = (extra: Partial<BrowserLoginOptions> = {}) =>
    browserLogin({
      host: HOST,
      profileDir: '/tmp/profile',
      browserPath: '/Applications/Chrome',
      checkExternal: async () => external,
      launch,
      pollMs: 1000,
      headlessTimeoutMs: 5000,
      loginTimeoutMs: 20_000,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        onSleep();
      },
      log: () => {},
      ...extra,
    });

  beforeEach(() => {
    now = 0;
    contexts = [];
    launches = [];
    external = null;
    onSleep = () => {};
    cookieExpiresSec = 2e9;
    plan = { headless: Infinity, interactive: Infinity };
  });

  it('uses headless mode on the persistent profile first and stops if it works', async () => {
    plan.headless = 1;
    const result = await run();
    assert.equal(result.source, 'headless');
    assert.deepEqual(result.cookie, { value: 'cookie-true', expires: 2e12 });
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0], {
      userDataDir: '/tmp/profile',
      headless: true,
      executablePath: '/Applications/Chrome',
    });
    assert.equal(contexts[0]?.closed, true);
  });

  it('opens a visible window on the same profile only after headless fails', async () => {
    plan.interactive = 3;
    const result = await run();
    assert.equal(result.source, 'interactive');
    assert.deepEqual(
      launches.map((l) => [l.headless, l.userDataDir]),
      [
        [true, '/tmp/profile'],
        [false, '/tmp/profile'],
      ]
    );
    assert.ok(contexts.every((c) => c.closed));
  });

  it('closes the login window when another process saves a cookie', async () => {
    onSleep = () => {
      if (now > 8000) external = { value: 'from-other', expires: 1 };
    };
    const result = await run();
    assert.equal(result.source, 'external');
    assert.equal(result.cookie.value, 'from-other');
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1]?.closed, true);
  });

  it('times out with LoginTimeoutError and closes the browser', async () => {
    await assert.rejects(run(), LoginTimeoutError);
    assert.ok(contexts.every((c) => c.closed));
  });

  it('fails fast when the owner closes the login window', async () => {
    onSleep = () => {
      if (contexts[1] && !contexts[1].closed) contexts[1].closeByUser();
    };
    await assert.rejects(run(), /window was closed/);
  });

  it('stops and closes the browser when shutdown aborts the login', async () => {
    const controller = new AbortController();
    onSleep = () => {
      if (contexts.length === 2) controller.abort();
    };
    await assert.rejects(run({ signal: controller.signal }), /aborted/);
    assert.ok(contexts.every((c) => c.closed));
  });

  it('drops the old oauth2-proxy cookie from the profile before navigating', async () => {
    plan.headless = 0;
    await run();
    assert.deepEqual(contexts[0]?.cleared, ['_oauth2_proxy']);
  });

  it('ignores a cookie that is about to expire and keeps waiting', async () => {
    plan.headless = 0;
    cookieExpiresSec = 30; // now is 0 ms, so this expires within the 60 s safety margin
    await assert.rejects(run(), LoginTimeoutError);
  });

  it('closes a browser that finishes launching after shutdown began', async () => {
    const controller = new AbortController();
    const slowLaunch: LaunchFn = async (opts) => {
      controller.abort(); // shutdown arrives while Chrome is still starting
      return launch(opts);
    };
    await assert.rejects(run({ signal: controller.signal, launch: slowLaunch }), /aborted/);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0]?.closed, true);
  });

  it('cancels and waits for a Chrome read still running before it returns', async () => {
    plan.headless = 2;
    let seenSignal: AbortSignal | undefined;
    let finished = false;
    const result = await run({
      checkExternal: (signal) => {
        seenSignal = signal;
        // A slow read (e.g. a Keychain prompt) that only ends when cancelled.
        return new Promise((resolve) =>
          signal.addEventListener('abort', () =>
            setTimeout(() => {
              finished = true;
              resolve({ value: 'late-chrome', expires: 2e12 });
            }, 5)
          )
        );
      },
    });
    assert.equal(result.source, 'headless');
    assert.equal(seenSignal?.aborted, true);
    assert.equal(finished, true, 'the read finished before browserLogin returned');
  });

  it('ignores a browser cookie the server already rejected', async () => {
    plan.headless = 0;
    plan.interactive = 0;
    const result = await run({
      accept: (value) => value !== 'cookie-true',
      headlessTimeoutMs: 2000,
    });
    assert.equal(result.cookie.value, 'cookie-false');
    assert.equal(result.source, 'interactive');
  });

  it('reads the cookie the browser would send to the MCP endpoint', async () => {
    plan.headless = 0;
    const urls: unknown[] = [];
    await run({
      launch: async (opts) => {
        const ctx = await launch(opts);
        const cookies = ctx.cookies.bind(ctx);
        ctx.cookies = async (url) => {
          urls.push(url);
          return cookies(url);
        };
        return ctx;
      },
    });
    assert.deepEqual(urls, [`${HOST}/mcp`]);
  });

  it('keeps a Chrome read (Keychain prompt) running from headless into the window', async () => {
    plan.interactive = 3;
    const signals: AbortSignal[] = [];
    let abortedAtWindow: boolean | undefined;
    await run({
      checkExternal: (signal) => {
        signals.push(signal);
        // An unanswered prompt: it ends only when cancelled.
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve(null)));
      },
      launch: async (opts) => {
        if (!opts.headless) abortedAtWindow = signals[0]?.aborted;
        return launch(opts);
      },
    });
    assert.equal(signals.length, 1, 'one read for the whole login');
    assert.equal(abortedAtWindow, false);
  });

  it('uses a good cookie even when a rejected one with the same name comes first', async () => {
    plan.headless = 0;
    const result = await run({
      accept: (value) => value !== 'stale',
      launch: async (opts) => {
        const ctx = await launch(opts);
        const cookies = ctx.cookies.bind(ctx);
        ctx.cookies = async (url) => [
          { name: '_oauth2_proxy', value: 'stale', expires: cookieExpiresSec },
          ...(await cookies(url)),
        ];
        return ctx;
      },
    });
    assert.equal(result.cookie.value, 'cookie-true');
  });
});
