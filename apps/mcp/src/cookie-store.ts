import fs from 'fs';
import path from 'path';
import os from 'os';

export const COOKIE_NAME = '_oauth2_proxy';

/** Directory holding the cookie cache, the lock file, and the dedicated browser profile. */
export const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.gemindex');

/** Treat a cookie as expired this long before its real expiry, so a request never races it. */
const EXPIRY_MARGIN_MS = 60 * 1000;

export interface FoundCookie {
  value: string;
  /** Expiry as epoch milliseconds. */
  expires: number;
}

interface StoredCookie {
  host: string;
  value: string;
  expires: number;
}

export function isFresh(
  cookie: FoundCookie | null | undefined,
  now = Date.now()
): cookie is FoundCookie {
  return !!cookie && !!cookie.value && cookie.expires - EXPIRY_MARGIN_MS > now;
}

export class CookieStore {
  readonly file: string;

  constructor(readonly configDir: string = DEFAULT_CONFIG_DIR) {
    this.file = path.join(configDir, 'cookies.json');
  }

  private readAll(): StoredCookie[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return Array.isArray(parsed)
        ? parsed.filter(
            (cookie) =>
              cookie &&
              typeof cookie.host === 'string' &&
              typeof cookie.value === 'string' &&
              typeof cookie.expires === 'number'
          )
        : [];
    } catch {
      return [];
    }
  }

  private writeAll(cookies: StoredCookie[]): void {
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    // Write to a temp file then rename, so a process polling the cache never reads half a file.
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cookies, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Returns the cached cookie for `host` when it has not expired. */
  load(host: string, now = Date.now()): FoundCookie | null {
    const cookie = this.readAll().find((c) => c.host === host);
    if (!cookie) return null;
    const found = { value: cookie.value, expires: cookie.expires };
    return isFresh(found, now) ? found : null;
  }

  save(host: string, cookie: FoundCookie): void {
    const cookies = this.readAll().filter((c) => c.host !== host);
    cookies.push({ host, value: cookie.value, expires: cookie.expires });
    this.writeAll(cookies);
  }

  clear(host?: string): void {
    if (!fs.existsSync(this.file)) return;
    if (host) {
      this.writeAll(this.readAll().filter((c) => c.host !== host));
    } else {
      fs.unlinkSync(this.file);
    }
  }
}
