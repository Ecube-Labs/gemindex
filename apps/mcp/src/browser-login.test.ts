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
  closeByUser(): void;
}

describe('browserLogin', () => {
  let now: number;
  let contexts: FakeContext[];
  let plan: { headless: number; interactive: number };
  let external: FoundCookie | null;
  let launches: Parameters<LaunchFn>[0][];
  let onSleep: () => void;
  let cleared: Parameters<LoginContext['clearCookies']>[0][];

  const launch: LaunchFn = async (opts) => {
    launches.push(opts);
    let closeListener = () => {};
    const ctx: FakeContext = {
      headless: opts.headless,
      closed: false,
      cookieAfterPolls: opts.headless ? plan.headless : plan.interactive,
      polls: 0,
      async cookies() {
        ctx.polls++;
        const cookies: BrowserCookie[] = [];
        if (ctx.polls > ctx.cookieAfterPolls) {
          cookies.push({
            name: '_oauth2_proxy',
            value: `cookie-${ctx.headless}`,
            expires: 2e9,
            domain: 'gemindex.example.com',
            path: '/',
          });
        }
        return cookies;
      },
      async newPage() {
        return { goto: async () => undefined };
      },
      async clearCookies(filter) {
        cleared.push(filter);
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
    cleared = [];
    external = null;
    onSleep = () => {};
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

  it('clears only the target OAuth cookie before re-authenticating', async () => {
    plan.headless = 0;
    await run({ clear: true });
    assert.deepEqual(cleared, [
      { name: '_oauth2_proxy', domain: 'gemindex.example.com', path: '/' },
    ]);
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
});
