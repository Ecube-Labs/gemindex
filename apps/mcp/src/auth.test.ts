import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  type AuthDeps,
  defaultAuthDeps,
  ensureAuthenticated,
  resolveCookie,
  sourceMessage,
} from './auth.js';
import { LoginTimeoutError } from './browser-login.js';
import { CookieStore, type FoundCookie } from './cookie-store.js';
import { LoginLock } from './login-lock.js';

const HOST = 'https://gemindex.example.com';
const DAY = 24 * 60 * 60 * 1000;

describe('resolveCookie', () => {
  let dir: string;
  let now: number;
  let chromeCookie: FoundCookie | null;
  let chromeReads: number;
  let browserCalls: number;
  let browserResult: () => Promise<{ cookie: FoundCookie; source: 'interactive' }>;
  let onSleep: () => void;
  let logs: string[];
  let deps: AuthDeps;
  const otherAlive = new Set<number>();

  const fresh = (value: string, ttl = DAY): FoundCookie => ({ value, expires: now + ttl });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-auth-test-'));
    now = Date.UTC(2026, 11, 1);
    chromeCookie = null;
    chromeReads = 0;
    browserCalls = 0;
    browserResult = async () => ({ cookie: fresh('from-browser'), source: 'interactive' });
    onSleep = () => {};
    logs = [];
    otherAlive.clear();
    deps = {
      store: new CookieStore(dir),
      lock: new LoginLock(dir, {
        pid: 100,
        now: () => now,
        isAlive: (pid) => pid === 100 || otherAlive.has(pid),
      }),
      readChrome: async () => {
        chromeReads++;
        return chromeCookie;
      },
      browserLogin: async () => {
        browserCalls++;
        assert.equal(fs.existsSync(path.join(dir, 'login.lock')), true, 'browser runs under lock');
        return browserResult();
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        onSleep();
      },
      log: (m) => logs.push(m),
      pollMs: 1000,
      chromePollMs: 5000,
      waitTimeoutMs: 60_000,
    };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Simulates another live gemindex-mcp process holding the login lock. */
  function otherProcessHoldsLock(pid = 200) {
    otherAlive.add(pid);
    const other = new LoginLock(dir, { pid, now: () => now, isAlive: () => true });
    assert.equal(other.tryAcquire(), true);
    return other;
  }

  describe('fallback order', () => {
    it('1. uses the Chrome profile cookie first and caches it', async () => {
      chromeCookie = fresh('from-chrome');
      deps.store.save(HOST, fresh('from-cache'));
      const result = await resolveCookie(HOST, deps);
      assert.deepEqual(result, { cookie: chromeCookie, source: 'chrome' });
      assert.equal(deps.store.load(HOST, now)?.value, 'from-chrome');
      assert.equal(browserCalls, 0);
    });

    it('2. falls back to the cache when Chrome has nothing', async () => {
      deps.store.save(HOST, fresh('from-cache'));
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.source, 'cache');
      assert.equal(result.cookie.value, 'from-cache');
      assert.equal(browserCalls, 0);
    });

    it('3/4. runs the browser login only when both are missing, then caches and unlocks', async () => {
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-browser');
      assert.equal(browserCalls, 1);
      assert.equal(deps.store.load(HOST, now)?.value, 'from-browser');
      assert.equal(fs.existsSync(path.join(dir, 'login.lock')), false);
    });
  });

  describe('expiry handling', () => {
    it('ignores an expired Chrome cookie and an expired cache entry', async () => {
      chromeCookie = { value: 'old-chrome', expires: now - 1 };
      deps.store.save(HOST, { value: 'old-cache', expires: now - 1 });
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-browser');
    });

    it('treats a cookie expiring within the safety margin as expired', async () => {
      deps.store.save(HOST, fresh('almost-expired', 30_000));
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-browser');
    });

    it('keeps cookies of other hosts when caching', async () => {
      deps.store.save('https://other.example.com', fresh('other'));
      await resolveCookie(HOST, deps);
      assert.equal(deps.store.load('https://other.example.com', now)?.value, 'other');
    });
  });

  describe('single-flight across processes', () => {
    it('waits for the lock holder and uses the cookie it caches, without a browser', async () => {
      otherProcessHoldsLock();
      let polls = 0;
      onSleep = () => {
        if (++polls === 3) new CookieStore(dir).save(HOST, fresh('from-other-process'));
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-other-process');
      assert.equal(result.source, 'external');
      assert.equal(browserCalls, 0);
      assert.ok(logs.some((l) => l.includes('waiting')));
    });

    it('also picks up a cookie that appears in Chrome while waiting', async () => {
      otherProcessHoldsLock();
      onSleep = () => {
        if (now > Date.UTC(2026, 11, 1) + 6000) chromeCookie = fresh('chrome-later');
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.source, 'chrome');
      assert.equal(browserCalls, 0);
    });

    it('throttles Chrome reads while waiting', async () => {
      otherProcessHoldsLock();
      let polls = 0;
      onSleep = () => {
        if (++polls === 20) new CookieStore(dir).save(HOST, fresh('x'));
      };
      await resolveCookie(HOST, deps);
      // 1 initial read + one per 5 s over 20 s of polling.
      assert.ok(chromeReads <= 6, `chrome read ${chromeReads} times`);
    });

    it('takes over when the holder exits without a cookie', async () => {
      const other = otherProcessHoldsLock();
      onSleep = () => other.release();
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-browser');
      assert.equal(browserCalls, 1);
    });

    it('takes over a stale lock left by a dead process', async () => {
      otherProcessHoldsLock(300);
      otherAlive.delete(300);
      const result = await resolveCookie(HOST, deps);
      assert.equal(browserCalls, 1);
      assert.equal(result.cookie.value, 'from-browser');
    });

    it('gives up when the holder records a login failure', async () => {
      const other = otherProcessHoldsLock();
      onSleep = () => {
        other.recordFailure('Login timeout - please try again');
        other.release();
      };
      await assert.rejects(resolveCookie(HOST, deps), /Login failed in another/);
      assert.equal(browserCalls, 0);
    });

    it('ignores failures recorded before it started waiting', async () => {
      const other = otherProcessHoldsLock();
      other.recordFailure('old failure');
      now += 1000;
      onSleep = () => other.release();
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'from-browser');
    });

    it('times out waiting for a holder that never finishes', async () => {
      otherProcessHoldsLock();
      await assert.rejects(resolveCookie(HOST, deps), /Timed out waiting/);
    });

    it('records a failure and releases the lock when its own login times out', async () => {
      browserResult = async () => {
        throw new LoginTimeoutError('Login timeout - please try again');
      };
      await assert.rejects(resolveCookie(HOST, deps), LoginTimeoutError);
      assert.equal(fs.existsSync(path.join(dir, 'login.lock')), false);
      assert.ok(deps.lock.failureSince(now));
    });

    it('does not record a failure when aborted, so a waiter can take over', async () => {
      browserResult = async () => {
        throw new Error('Login aborted');
      };
      await assert.rejects(resolveCookie(HOST, deps), /aborted/);
      assert.equal(deps.lock.failureSince(0), null);
      assert.equal(fs.existsSync(path.join(dir, 'login.lock')), false);
    });

    it('re-checks the sources after acquiring the lock', async () => {
      let first = true;
      deps.readChrome = async () => {
        // Nothing on the first look; the cookie lands just before we take the lock.
        if (first) {
          first = false;
          return null;
        }
        return fresh('landed-late');
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'landed-late');
      assert.equal(browserCalls, 0);
    });
  });

  describe('log lines', () => {
    it('names the source and Chrome profile the cookie came from', async () => {
      deps.chromeProfile = 'Profile 1';
      chromeCookie = fresh('from-chrome');
      assert.equal(await ensureAuthenticated(HOST, {}, deps), 'from-chrome');
      assert.ok(logs.includes('[gemindex-mcp] cookie from chrome profile "Profile 1"'));
    });

    it('says when it falls through to the browser login', async () => {
      deps.chromeProfile = 'Default';
      await ensureAuthenticated(HOST, {}, deps);
      assert.ok(
        logs.some((l) => l.includes('no valid cookie in chrome profile "Default" or cache'))
      );
      assert.ok(logs.includes(sourceMessage('interactive')));
    });
  });

  describe('edge cases from review', () => {
    it('does not open a window when a failure lands between its check and tryAcquire', async () => {
      const other = otherProcessHoldsLock();
      const real = deps.lock.failureSince.bind(deps.lock);
      let calls = 0;
      // The loop's own check misses the failure; it is recorded right after.
      deps.lock.failureSince = (since) => (++calls === 1 ? null : real(since));
      onSleep = () => {
        other.recordFailure('Login timeout - please try again');
        other.release();
      };
      await assert.rejects(resolveCookie(HOST, deps), /Login failed in another/);
      assert.equal(browserCalls, 0);
      assert.equal(fs.existsSync(path.join(dir, 'login.lock')), false);
    });

    it('--clear (forceLogin) skips the Chrome source for the run', async () => {
      const forced = defaultAuthDeps({ configDir: dir, forceLogin: true });
      assert.equal(await forced.readChrome(HOST), null);
      assert.equal(forced.chromeProfile, undefined);
      assert.equal(defaultAuthDeps({ configDir: dir }).chromeProfile, 'Default');
    });
  });
});
