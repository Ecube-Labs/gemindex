import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureAuthenticated } from './auth.js';
import { LoginTimeoutError } from './browser-login.js';
import { CookieStore } from './cookie-store.js';
import { tryLoginLock } from './login-lock.js';

const host = 'https://gemindex.example.test';
const cookie = { value: 'fixture-cookie', expires: Date.now() + 3_600_000 };

test('concurrent authentication rejects expired cache and shares one browser login', async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'gemindex-auth-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  new CookieStore(configDir).save(host, { value: 'expired', expires: Date.now() - 1000 });
  let launches = 0;
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => (complete = resolve));
  const login = async () => {
    launches++;
    await pending;
    return { cookie, source: 'headless' as const };
  };

  const first = ensureAuthenticated(host, { configDir }, login, 5);
  const second = ensureAuthenticated(host, { configDir }, login, 5);
  assert.equal(launches, 1);
  complete();
  assert.deepEqual(await Promise.all([first, second]), [cookie.value, cookie.value]);
  assert.equal(await ensureAuthenticated(host, { configDir }, login), cookie.value);
  assert.equal(launches, 1);
});

test('waiters do not open another window after the active login times out', async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'gemindex-auth-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  let launches = 0;
  const login = async () => {
    launches++;
    throw new LoginTimeoutError('login timed out');
  };

  const active = assert.rejects(
    ensureAuthenticated(host, { configDir }, login, 5),
    LoginTimeoutError
  );
  const waiting = assert.rejects(
    ensureAuthenticated(host, { configDir }, login, 5),
    /Login in another/
  );
  await Promise.all([active, waiting]);
  assert.equal(launches, 1);
});

test('reclaims a lock left by an exited process without releasing the new owner', (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'gemindex-lock-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const module = new URL('./login-lock.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      'const { tryLoginLock } = await import(process.argv[1]); process.exit(tryLoginLock(process.argv[2]) ? 0 : 1);',
      module,
      configDir,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(child.status, 0, child.stderr);
  tryLoginLock(configDir)?.();
  const release = tryLoginLock(configDir);
  assert.ok(release);
  assert.equal(tryLoginLock(configDir), null);
  release();
  const next = tryLoginLock(configDir);
  assert.ok(next);
  release();
  assert.equal(tryLoginLock(configDir), null);
  next();
});
