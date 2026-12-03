import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  type ChromeCookieRow,
  type ExecFn,
  chromeTimeToEpochMs,
  decryptValue,
  deriveKey,
  epochMsToChromeTime,
  hostMatches,
  pathMatches,
  readChromeCookie,
  resetKeychainCache,
  runCommand,
} from './chrome-cookies.js';

const PASSWORD = 'test-safe-storage-password';
const NOW = Date.UTC(2026, 11, 1);
const DAY = 24 * 60 * 60 * 1000;

function encrypt(value: string, hostKey: string, dbVersion: number, password = PASSWORD): string {
  const cipher = crypto.createCipheriv('aes-128-cbc', deriveKey(password), Buffer.alloc(16, 0x20));
  const prefix =
    dbVersion >= 24 ? crypto.createHash('sha256').update(hostKey).digest() : Buffer.alloc(0);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([prefix, Buffer.from(value)])),
    cipher.final(),
  ]);
  return Buffer.concat([Buffer.from('v10'), body])
    .toString('hex')
    .toUpperCase();
}

function row(overrides: Partial<ChromeCookieRow> & { host_key: string }): ChromeCookieRow {
  return {
    expires_utc: epochMsToChromeTime(NOW + 7 * DAY),
    has_expires: 1,
    value: '',
    encrypted_hex: encrypt('cookie-value', overrides.host_key, 24),
    db_version: '24',
    path: '/',
    is_secure: 1,
    top_frame_site_key: '',
    ...overrides,
  };
}

describe('hostMatches', () => {
  it('matches exact hosts and parent domains only', () => {
    assert.equal(hostMatches('gemindex.example.com', 'gemindex.example.com'), true);
    assert.equal(hostMatches('.example.com', 'gemindex.example.com'), true);
    assert.equal(hostMatches('.example.com', 'example.com'), true);
    assert.equal(hostMatches('example.com', 'gemindex.example.com'), false);
    assert.equal(hostMatches('.ample.com', 'gemindex.example.com'), false);
    assert.equal(hostMatches('other.example.com', 'gemindex.example.com'), false);
  });
});

describe('pathMatches', () => {
  it('follows RFC 6265 path matching', () => {
    assert.equal(pathMatches('/', '/mcp'), true);
    assert.equal(pathMatches('/mcp', '/mcp'), true);
    assert.equal(pathMatches('/gem', '/gem/mcp'), true);
    assert.equal(pathMatches('/gem/', '/gem/mcp'), true);
    assert.equal(pathMatches('/ge', '/gem/mcp'), false);
    assert.equal(pathMatches('/admin', '/mcp'), false);
  });
});

describe('chrome timestamps', () => {
  it('round-trips epoch milliseconds through the 1601-based microsecond format', () => {
    assert.equal(chromeTimeToEpochMs(epochMsToChromeTime(NOW)), NOW);
    assert.equal(chromeTimeToEpochMs('11644473600000000'), 0);
  });
});

describe('decryptValue', () => {
  const key = deriveKey(PASSWORD);

  it('strips the SHA-256 domain prefix for DB version 24+', () => {
    const hex = encrypt('abc|123', '.example.com', 24);
    assert.equal(decryptValue(Buffer.from(hex, 'hex'), key, '.example.com', 24), 'abc|123');
  });

  it('reads older DB versions without the domain prefix', () => {
    const hex = encrypt('abc|123', '.example.com', 23);
    assert.equal(decryptValue(Buffer.from(hex, 'hex'), key, '.example.com', 23), 'abc|123');
  });

  it('rejects a cookie encrypted for another domain', () => {
    const hex = encrypt('abc', '.evil.com', 24);
    assert.throws(() => decryptValue(Buffer.from(hex, 'hex'), key, '.example.com', 24));
  });

  it('rejects a wrong key', () => {
    const hex = encrypt('abc', '.example.com', 24, 'other-password');
    assert.throws(() => decryptValue(Buffer.from(hex, 'hex'), key, '.example.com', 24));
  });

  it('rejects unknown prefixes', () => {
    assert.throws(() => decryptValue(Buffer.from('v20xxxxxxxxxxxxxxxx'), key, 'a', 24));
  });
});

describe('readChromeCookie', () => {
  let chromeDir: string;
  let calls: string[];

  function fakeExec(rows: ChromeCookieRow[], keychain: () => string = () => PASSWORD): ExecFn {
    return async (file, args) => {
      calls.push(path.basename(file));
      if (file.endsWith('sqlite3')) {
        if (args.some((a) => a.includes('pragma_table_info'))) {
          return 'host_key\nname\npath\nis_secure\ntop_frame_site_key\n';
        }
        return JSON.stringify(rows);
      }
      if (file.endsWith('security')) return keychain() + '\n';
      throw new Error(`unexpected exec ${file}`);
    };
  }

  const read = (exec: ExecFn, extra: object = {}, host = 'https://gemindex.example.com') =>
    readChromeCookie(host, {
      chromeDir,
      platform: 'darwin',
      exec,
      now: () => NOW,
      ...extra,
    });

  beforeEach(() => {
    resetKeychainCache();
    calls = [];
    chromeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-chrome-test-'));
    fs.mkdirSync(path.join(chromeDir, 'Default'));
    fs.writeFileSync(path.join(chromeDir, 'Default', 'Cookies'), 'db');
  });

  afterEach(() => fs.rmSync(chromeDir, { recursive: true, force: true }));

  it('returns the decrypted cookie for the host with its expiry', async () => {
    const cookie = await read(fakeExec([row({ host_key: '.example.com' })]));
    assert.deepEqual(cookie, { value: 'cookie-value', expires: NOW + 7 * DAY });
  });

  it('skips the Keychain entirely when no matching cookie exists', async () => {
    const cookie = await read(fakeExec([row({ host_key: '.other.com' })]));
    assert.equal(cookie, null);
    assert.deepEqual(calls, ['sqlite3', 'sqlite3']);
  });

  it('ignores expired cookies', async () => {
    const expired = row({
      host_key: '.example.com',
      expires_utc: epochMsToChromeTime(NOW - 1000),
    });
    assert.equal(await read(fakeExec([expired])), null);
    assert.deepEqual(calls, ['sqlite3', 'sqlite3']);
  });

  it('prefers the most specific domain over a later-expiring parent-domain cookie', async () => {
    const rows = [
      row({
        host_key: '.example.com',
        expires_utc: epochMsToChromeTime(NOW + 7 * DAY),
        encrypted_hex: encrypt('other-app', '.example.com', 24),
      }),
      row({
        host_key: 'gemindex.example.com',
        expires_utc: epochMsToChromeTime(NOW + DAY),
        encrypted_hex: encrypt('gemindex', 'gemindex.example.com', 24),
      }),
    ];
    assert.equal((await read(fakeExec(rows)))?.value, 'gemindex');
  });

  it('breaks ties on the same domain by latest expiry', async () => {
    const rows = [
      row({
        host_key: '.example.com',
        expires_utc: epochMsToChromeTime(NOW + DAY),
        encrypted_hex: encrypt('older', '.example.com', 24),
      }),
      row({
        host_key: '.example.com',
        expires_utc: epochMsToChromeTime(NOW + 3 * DAY),
        encrypted_hex: encrypt('newer', '.example.com', 24),
      }),
    ];
    assert.equal((await read(fakeExec(rows)))?.value, 'newer');
  });

  it('skips a candidate the server already rejected and uses the next one', async () => {
    const rows = [
      row({
        host_key: '.example.com',
        expires_utc: epochMsToChromeTime(NOW + 3 * DAY),
        encrypted_hex: encrypt('rejected', '.example.com', 24),
      }),
      row({
        host_key: '.example.com',
        expires_utc: epochMsToChromeTime(NOW + DAY),
        encrypted_hex: encrypt('good', '.example.com', 24),
      }),
    ];
    const accept = (value: string) => value !== 'rejected';
    assert.equal((await read(fakeExec(rows), { accept }))?.value, 'good');
  });

  it('asks the Keychain again after an unanswered prompt, but not right away', async () => {
    let attempts = 0;
    const exec = fakeExec([row({ host_key: '.example.com' })], () => {
      if (++attempts === 1) throw Object.assign(new Error('timeout'), { killed: true });
      return PASSWORD;
    });
    assert.equal(await read(exec), null);
    assert.equal(await read(exec), null); // still within the retry delay: no new prompt
    assert.equal(attempts, 1);
    const later = NOW + 11 * 60 * 1000;
    assert.equal((await read(exec, { now: () => later }))?.value, 'cookie-value');
    assert.equal(attempts, 2);
  });

  it('never sends a Secure cookie to an http:// host', async () => {
    const exec = fakeExec([row({ host_key: '.example.com', is_secure: 1 })]);
    assert.equal(await read(exec, {}, 'http://gemindex.example.com'), null);
    const plain = fakeExec([row({ host_key: '.example.com', is_secure: 0 })]);
    assert.equal((await read(plain, {}, 'http://gemindex.example.com'))?.value, 'cookie-value');
  });

  it('skips cookies scoped to a path the /mcp endpoint is not under', async () => {
    const rows = [row({ host_key: '.example.com', path: '/admin' })];
    assert.equal(await read(fakeExec(rows)), null);
    const scoped = [row({ host_key: '.example.com', path: '/gem' })];
    assert.equal(
      (await read(fakeExec(scoped), {}, 'https://gemindex.example.com/gem'))?.value,
      'cookie-value'
    );
  });

  it('skips partitioned (CHIPS) cookies', async () => {
    const rows = [row({ host_key: '.example.com', top_frame_site_key: 'https://other.com' })];
    assert.equal(await read(fakeExec(rows)), null);
  });

  it('returns null when Keychain access is denied', async () => {
    const exec = fakeExec([row({ host_key: '.example.com' })], () => {
      throw new Error('User canceled');
    });
    assert.equal(await read(exec), null);
  });

  it('asks the Keychain at most once per process', async () => {
    const exec = fakeExec([row({ host_key: '.example.com' })]);
    await read(exec);
    await read(exec);
    assert.equal(calls.filter((c) => c === 'security').length, 1);
  });

  it('returns null on non-macOS without touching anything', async () => {
    const exec = fakeExec([row({ host_key: '.example.com' })]);
    assert.equal(await read(exec, { platform: 'linux' }), null);
    assert.deepEqual(calls, []);
  });

  it('returns null when the profile does not exist', async () => {
    const exec = fakeExec([row({ host_key: '.example.com' })]);
    assert.equal(await read(exec, { profile: 'Profile 9' }), null);
    assert.deepEqual(calls, []);
  });

  it('returns null when sqlite output is not what we expect', async () => {
    const exec: ExecFn = async () => 'not json';
    assert.equal(await read(exec), null);
  });

  it('returns null when decryption fails (format change)', async () => {
    const exec = fakeExec([row({ host_key: '.example.com', encrypted_hex: 'DEADBEEF' })]);
    assert.equal(await read(exec), null);
  });
});

describe(
  'readChromeCookie with a real SQLite cookie DB',
  { skip: !fs.existsSync('/usr/bin/sqlite3') },
  () => {
    it('queries a Chrome-shaped DB copy through the sqlite3 CLI', async () => {
      resetKeychainCache();
      const chromeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-chrome-sqlite-'));
      try {
        fs.mkdirSync(path.join(chromeDir, 'Profile 1'));
        const db = path.join(chromeDir, 'Profile 1', 'Cookies');
        const expires = epochMsToChromeTime(NOW + 7 * DAY);
        const sql = [
          'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);',
          "INSERT INTO meta VALUES ('version', '24');",
          'CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,',
          '  expires_utc INTEGER, has_expires INTEGER, path TEXT, is_secure INTEGER);',
          `INSERT INTO cookies VALUES ('.example.com', '_oauth2_proxy', '',`,
          `  X'${encrypt('real-sqlite-cookie', '.example.com', 24)}', ${expires}, 1, '/', 1);`,
          `INSERT INTO cookies VALUES ('.example.com', 'other', 'x', X'', ${expires}, 1, '/', 0);`,
        ].join('\n');
        const { execFileSync } = await import('child_process');
        execFileSync('/usr/bin/sqlite3', [db, sql]);

        const realExec: ExecFn = async (file, args) => {
          if (file.endsWith('security')) return PASSWORD;
          return execFileSync(file, args, { encoding: 'utf-8' });
        };
        const cookie = await readChromeCookie('https://gemindex.example.com', {
          chromeDir,
          profile: 'Profile 1',
          platform: 'darwin',
          exec: realExec,
          now: () => NOW,
        });
        assert.deepEqual(cookie, { value: 'real-sqlite-cookie', expires: NOW + 7 * DAY });
      } finally {
        fs.rmSync(chromeDir, { recursive: true, force: true });
      }
    });
  }
);

describe('runCommand', () => {
  it('settles only after a cancelled child has exited', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-exec-test-'));
    try {
      const marker = path.join(dir, 'exited');
      // The child takes a moment to exit after SIGTERM, like a Keychain prompt being torn down.
      const script = `trap 'sleep 0.3; touch "${marker}"; exit 1' TERM; sleep 5 & wait`;
      const abort = new AbortController();
      const running = runCommand('/bin/sh', ['-c', script], 10_000, abort.signal);
      await new Promise((resolve) => setTimeout(resolve, 200));
      abort.abort();
      await assert.rejects(running);
      assert.equal(fs.existsSync(marker), true, 'settled before the child exited');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
