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
      rejectedValues: [],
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
    it('1. uses a valid cached cookie without touching Chrome (no Keychain prompt)', async () => {
      chromeCookie = fresh('from-chrome');
      deps.store.save(HOST, fresh('from-cache'));
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.source, 'cache');
      assert.equal(result.cookie.value, 'from-cache');
      assert.equal(chromeReads, 0);
      assert.equal(browserCalls, 0);
    });

    it('2. reads Chrome under the lock when the cache misses, and caches it', async () => {
      chromeCookie = fresh('from-chrome');
      deps.readChrome = async () => {
        chromeReads++;
        assert.equal(fs.existsSync(path.join(dir, 'login.lock')), true, 'Chrome read under lock');
        return chromeCookie;
      };
      const result = await resolveCookie(HOST, deps);
      assert.deepEqual(result, { cookie: chromeCookie, source: 'chrome' });
      assert.equal(deps.store.load(HOST, now)?.value, 'from-chrome');
      assert.equal(browserCalls, 0);
      assert.equal(fs.existsSync(path.join(dir, 'login.lock')), false);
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

    it('never reads Chrome (or the Keychain) while waiting for the lock holder', async () => {
      otherProcessHoldsLock();
      chromeCookie = fresh('in-chrome');
      let polls = 0;
      onSleep = () => {
        if (++polls === 20) new CookieStore(dir).save(HOST, fresh('x'));
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.source, 'external');
      assert.equal(chromeReads, 0);
    });

    it('throttles Chrome reads while the holder waits in the login window', async () => {
      deps.browserLogin = async ({ checkExternal }) => {
        browserCalls++;
        for (let i = 0; i < 20; i++) {
          await checkExternal(new AbortController().signal);
          now += 1000;
        }
        return { cookie: fresh('from-browser'), source: 'interactive' };
      };
      await resolveCookie(HOST, deps);
      // 1 read before the browser + one per 5 s over 20 s in the login loop.
      assert.ok(chromeReads <= 6, `chrome read ${chromeReads} times`);
    });

    it('closes the login loop on a cookie that appears in Chrome', async () => {
      deps.browserLogin = async ({ checkExternal }) => {
        browserCalls++;
        chromeCookie = fresh('chrome-later');
        now += 10_000;
        const cookie = await checkExternal(new AbortController().signal);
        assert.equal(cookie?.value, 'chrome-later');
        return { cookie: cookie!, source: 'external' };
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'chrome-later');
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

    it('re-checks the cache after acquiring the lock', async () => {
      const realAcquire = deps.lock.tryAcquire.bind(deps.lock);
      deps.lock.tryAcquire = () => {
        // The previous holder saved a cookie just before we took the lock.
        new CookieStore(dir).save(HOST, fresh('landed-late'));
        return realAcquire();
      };
      const result = await resolveCookie(HOST, deps);
      assert.equal(result.cookie.value, 'landed-late');
      assert.equal(result.source, 'external');
      assert.equal(chromeReads, 0);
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
        logs.some((l) => l.includes('no valid cookie in cache or chrome profile "Default"'))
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

  it('tightens permissions of an existing cookie cache from older versions', () => {
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(path.join(dir, 'cookies.json'), '[]', { mode: 0o644 });
    fs.chmodSync(path.join(dir, 'cookies.json'), 0o644);
    new CookieStore(dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, 'cookies.json')).mode & 0o777, 0o600);
  });

  it('never accepts the cookie --clear just removed, from any source', async () => {
    deps.rejectedValues = ['bad'];
    chromeCookie = fresh('bad'); // Chrome still has it
    let polls = 0;
    deps.browserLogin = async ({ checkExternal }) => {
      browserCalls++;
      // Another process puts the bad cookie back in the cache meanwhile.
      new CookieStore(dir).save(HOST, fresh('bad'));
      now += 10_000;
      assert.equal(await checkExternal(new AbortController().signal), null);
      polls++;
      return { cookie: fresh('good'), source: 'interactive' };
    };
    const result = await resolveCookie(HOST, deps);
    assert.equal(result.cookie.value, 'good');
    assert.equal(polls, 1);
  });

  it('tells the browser login to refuse every rejected value', async () => {
    deps.rejectedValues = ['cleared', 'refused-by-server'];
    let accept: ((value: string) => boolean) | undefined;
    deps.browserLogin = async (opts) => {
      accept = opts.accept;
      return { cookie: fresh('good'), source: 'interactive' };
    };
    await resolveCookie(HOST, deps);
    assert.equal(accept?.('cleared'), false);
    assert.equal(accept?.('refused-by-server'), false);
    assert.equal(accept?.('good'), true);
  });

  it('does not save a Chrome cookie whose read was cancelled', async () => {
    chromeCookie = fresh('late-chrome');
    deps.browserLogin = async ({ checkExternal }) => {
      now += 10_000; // past the Chrome throttle, so this poll really reads Chrome
      const cancelled = new AbortController();
      cancelled.abort();
      assert.equal(await checkExternal(cancelled.signal), null);
      assert.equal(chromeReads, 1);
      return { cookie: fresh('from-browser'), source: 'headless' };
    };
    // The first holder check reads Chrome too; make that miss so the browser path runs.
    let first = true;
    const read = deps.readChrome;
    deps.readChrome = async (host, signal) => {
      if (first) {
        first = false;
        return null;
      }
      return read(host, signal);
    };
    const result = await resolveCookie(HOST, deps);
    assert.equal(result.cookie.value, 'from-browser');
    assert.equal(new CookieStore(dir).load(HOST, now)?.value, 'from-browser');
  });

  it('ignores a login failure recorded for another host', async () => {
    const other = otherProcessHoldsLock();
    onSleep = () => {
      other.recordFailure('Login timeout - please try again', 'https://stage.example.com');
      other.release();
    };
    const result = await resolveCookie(HOST, deps);
    assert.equal(result.cookie.value, 'from-browser');
    assert.equal(browserCalls, 1);
  });
});
