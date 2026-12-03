/**
 * Reads the `_oauth2_proxy` cookie straight from the owner's own Chrome profile (macOS only).
 *
 * Chrome keeps cookies in `<profile>/Cookies`, an SQLite DB it holds locked while running,
 * so we copy it to a temp dir and query the copy with the system `sqlite3` CLI. Values are
 * AES-128-CBC encrypted with a key derived from the "Chrome Safe Storage" Keychain password.
 *
 * Every failure (non-macOS, missing profile, Keychain denied, format change) returns null so
 * the caller falls through to the next cookie source.
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { onShutdown } from './shutdown.js';
import { COOKIE_NAME, type FoundCookie, isFresh } from './cookie-store.js';

export const DEFAULT_CHROME_PROFILE = 'Default';
export const DEFAULT_CHROME_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'Google',
  'Chrome'
);

/** Microseconds between 1601-01-01 (Chrome/Windows epoch) and 1970-01-01. */
const CHROME_EPOCH_OFFSET_US = 11644473600000000n;
/** Since cookie DB version 24 (Chrome 130), plaintext is prefixed with SHA-256(host_key). */
const DOMAIN_HASH_DB_VERSION = 24;
/** Session cookies have no expiry in the DB; trust them for this long. */
const SESSION_COOKIE_TTL_MS = 60 * 60 * 1000;
/** Long enough for the owner to answer a Keychain "allow access" prompt. */
const KEYCHAIN_TIMEOUT_MS = 60 * 1000;

export interface ChromeCookieRow {
  host_key: string;
  /** Microseconds since 1601-01-01, as text (it exceeds Number.MAX_SAFE_INTEGER). */
  expires_utc: string;
  has_expires: number;
  value: string;
  encrypted_hex: string;
  db_version: string | null;
  path: string;
  is_secure: number;
  /** Non-empty for partitioned (CHIPS) cookies; absent on old schemas. */
  top_frame_site_key?: string | null;
}

export type ExecFn = (
  file: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<string>;

export interface ChromeCookieOptions {
  profile?: string;
  chromeDir?: string;
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  now?: () => number;
  log?: (message: string) => void;
  /** Kills a running sqlite3 / Keychain lookup (the login lock is about to be released). */
  signal?: AbortSignal;
  /** Returns false for a value the server already rejected, so the next candidate is tried. */
  accept?: (value: string) => boolean;
}

/**
 * Runs `file` and settles only once the child has exited ('close'), even when it is killed by
 * the timeout or `signal`: execFile's callback can fire on an abort before the child is gone,
 * and the caller releases the login lock right after.
 */
export const runCommand: ExecFn = (file, args, timeoutMs, signal) =>
  new Promise((resolve, reject) => {
    let outcome: { error: Error | null; stdout: string } | null = null;
    let closed = false;
    const settle = () => {
      if (!outcome || !closed) return;
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.stdout);
    };
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, signal },
      (error, stdout) => {
        outcome = { error, stdout };
        settle();
      }
    );
    child.on('close', () => {
      closed = true;
      settle();
    });
  });

export function chromeTimeToEpochMs(expiresUtc: string): number {
  return Number((BigInt(expiresUtc) - CHROME_EPOCH_OFFSET_US) / 1000n);
}

export function epochMsToChromeTime(ms: number): string {
  return (BigInt(Math.round(ms)) * 1000n + CHROME_EPOCH_OFFSET_US).toString();
}

/** Whether a cookie stored under `hostKey` is sent to `hostname` (RFC 6265 domain match). */
export function hostMatches(hostKey: string, hostname: string): boolean {
  const host = hostname.toLowerCase();
  const key = hostKey.toLowerCase();
  if (!key.startsWith('.')) return key === host;
  const domain = key.slice(1);
  return host === domain || host.endsWith(key);
}

export function deriveKey(password: string): Buffer {
  return crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

const IV = Buffer.alloc(16, 0x20);

/** Decrypts a macOS Chrome `encrypted_value`. Throws when the format is not recognised. */
export function decryptValue(
  encrypted: Buffer,
  key: Buffer,
  hostKey: string,
  dbVersion: number
): string {
  const prefix = encrypted.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`Unsupported cookie encryption prefix: ${prefix}`);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
  let plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);

  if (dbVersion >= DOMAIN_HASH_DB_VERSION) {
    const domainHash = crypto.createHash('sha256').update(hostKey).digest();
    if (plain.length < 32 || !plain.subarray(0, 32).equals(domainHash)) {
      throw new Error('Cookie domain hash mismatch');
    }
    plain = plain.subarray(32);
  }

  const value = plain.toString('utf-8');
  // Cookie values are printable ASCII; anything else means a wrong key or a format change.
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error('Decrypted cookie is not printable');
  return value;
}

/** RFC 6265 path-match: whether a cookie scoped to `cookiePath` is sent for `requestPath`. */
export function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (!cookiePath || cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

/**
 * Picks the rows Chrome itself would send to `requestUrl` (domain, path, Secure only over
 * https, never partitioned) that are unexpired, most specific first: a host-only cookie,
 * then longer (closer) domains, so a parent-domain `_oauth2_proxy` from another
 * oauth2-proxy deployment never beats GemIndex's own. Ties go to the latest expiry.
 */
export function candidateRows(rows: ChromeCookieRow[], requestUrl: URL, now: number) {
  const specificity = (hostKey: string) =>
    hostKey.startsWith('.') ? hostKey.length - 1 : Number.MAX_SAFE_INTEGER;
  const secureRequest = requestUrl.protocol === 'https:';
  return rows
    .filter(
      (row) =>
        hostMatches(row.host_key, requestUrl.hostname) &&
        pathMatches(row.path, requestUrl.pathname) &&
        (!row.is_secure || secureRequest) &&
        !row.top_frame_site_key
    )
    .map((row) => ({
      row,
      expires: row.has_expires ? chromeTimeToEpochMs(row.expires_utc) : now + SESSION_COOKIE_TTL_MS,
    }))
    .filter((c) => c.expires > now)
    .sort(
      (a, b) => specificity(b.row.host_key) - specificity(a.row.host_key) || b.expires - a.expires
    );
}

export function cookieDbPath(chromeDir: string, profile: string): string | null {
  for (const candidate of [
    path.join(chromeDir, profile, 'Cookies'),
    path.join(chromeDir, profile, 'Network', 'Cookies'),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function queryRows(
  dbPath: string,
  exec: ExecFn,
  signal?: AbortSignal
): Promise<ChromeCookieRow[]> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-cookies-'));
  // The copy holds every Chrome cookie; remove it even if the process exits mid-query.
  const removeCopy = () => fs.rmSync(tmpDir, { recursive: true, force: true });
  const unregister = onShutdown(removeCopy);
  try {
    const copy = path.join(tmpDir, 'Cookies');
    fs.copyFileSync(dbPath, copy);
    // Copy the rollback journal / WAL too, so SQLite sees a consistent snapshot.
    for (const suffix of ['-journal', '-wal']) {
      if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, copy + suffix);
    }
    // Partitioned cookies (top_frame_site_key) only exist in newer schemas; select the
    // column when present so older Chrome versions keep working.
    const columns = await exec(
      '/usr/bin/sqlite3',
      [copy, "SELECT name FROM pragma_table_info('cookies')"],
      10_000,
      signal
    );
    const partitionColumn = columns.split('\n').some((c) => c.trim() === 'top_frame_site_key')
      ? ', top_frame_site_key'
      : '';
    const sql =
      'SELECT host_key, CAST(expires_utc AS TEXT) AS expires_utc, has_expires, value, ' +
      `hex(encrypted_value) AS encrypted_hex, path, is_secure${partitionColumn}, ` +
      "(SELECT value FROM meta WHERE key = 'version') AS db_version " +
      `FROM cookies WHERE name = '${COOKIE_NAME}'`;
    const out = await exec('/usr/bin/sqlite3', ['-json', copy, sql], 10_000, signal);
    return out.trim() ? (JSON.parse(out) as ChromeCookieRow[]) : [];
  } finally {
    removeCopy();
    unregister();
  }
}

/**
 * Keychain lookups are cached per process so we prompt at most once. A denial stays cached;
 * an unanswered prompt (timeout) may be asked again, but not before this much time passed,
 * so an ignored dialog does not keep reappearing while the login window is open.
 */
const KEYCHAIN_RETRY_AFTER_TIMEOUT_MS = 10 * 60 * 1000;
let keyPromise: Promise<Buffer | null> | null = null;
let keyRetryAt = 0;

export function resetKeychainCache(): void {
  keyPromise = null;
  keyRetryAt = 0;
}

function getKey(exec: ExecFn, now: number, signal?: AbortSignal): Promise<Buffer | null> {
  if (keyRetryAt && now >= keyRetryAt) {
    keyPromise = null;
    keyRetryAt = 0;
  }
  keyPromise ??= exec(
    '/usr/bin/security',
    ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'],
    KEYCHAIN_TIMEOUT_MS,
    signal
  )
    .then((out) => (out.trim() ? deriveKey(out.trim()) : null))
    .catch((error: NodeJS.ErrnoException & { killed?: boolean }) => {
      // Cancelled because the login ended: nothing was answered, so do not cache anything.
      if (signal?.aborted) {
        keyPromise = null;
        return null;
      }
      // A timeout (prompt left unanswered) is not a denial: ask again on a later poll.
      // An explicit denial or missing item stays cached so we do not prompt repeatedly.
      if (error.killed) keyRetryAt = now + KEYCHAIN_RETRY_AFTER_TIMEOUT_MS;
      return null;
    });
  return keyPromise;
}

/**
 * Returns the owner's `_oauth2_proxy` cookie for `host` from their Chrome profile,
 * or null when it is absent, expired, or cannot be read.
 */
export async function readChromeCookie(
  host: string,
  options: ChromeCookieOptions = {}
): Promise<FoundCookie | null> {
  const {
    profile = DEFAULT_CHROME_PROFILE,
    chromeDir = DEFAULT_CHROME_DIR,
    platform = process.platform,
    exec = runCommand,
    now = Date.now,
    log = () => {},
    signal,
    accept = () => true,
  } = options;

  if (platform !== 'darwin') return null;

  try {
    // The proxy sends the cookie to `${host}/mcp`; pick only cookies Chrome would send there.
    const requestUrl = new URL(`${host}/mcp`);
    const dbPath = cookieDbPath(chromeDir, profile);
    if (!dbPath) return null;

    const candidates = candidateRows(await queryRows(dbPath, exec, signal), requestUrl, now());
    if (candidates.length === 0 || signal?.aborted) return null;

    for (const { row, expires } of candidates) {
      let value = row.value;
      if (row.encrypted_hex) {
        // Only touch the Keychain once we know there is a cookie worth decrypting.
        const key = await getKey(exec, now(), signal);
        if (!key || signal?.aborted) return null;
        try {
          value = decryptValue(
            Buffer.from(row.encrypted_hex, 'hex'),
            key,
            row.host_key,
            Number(row.db_version ?? 0)
          );
        } catch (error) {
          log(`Could not decrypt Chrome cookie: ${(error as Error).message}`);
          continue;
        }
      }
      const cookie = { value, expires };
      if (isFresh(cookie, now()) && accept(value)) return cookie;
    }
    return null;
  } catch (error) {
    log(`Could not read Chrome cookies: ${(error as Error).message}`);
    return null;
  }
}
