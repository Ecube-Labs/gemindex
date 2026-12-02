import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserLogin, LoginTimeoutError } from './browser-login.js';
import { CookieStore, DEFAULT_CONFIG_DIR } from './cookie-store.js';
import { tryLoginLock } from './login-lock.js';

const POLL_MS = 1000;
const WAIT_TIMEOUT_MS = 10 * 60 * 1000;

interface AuthOptions {
  browserPath?: string;
  configDir?: string;
  clear?: boolean;
  signal?: AbortSignal;
}

export async function ensureAuthenticated(
  host: string,
  options: AuthOptions = {},
  login = browserLogin,
  pollMs = POLL_MS
): Promise<string> {
  const { browserPath, configDir = DEFAULT_CONFIG_DIR, clear, signal } = options;
  const store = new CookieStore(configDir);
  const startedAt = Date.now();
  const hostKey = createHash('sha256').update(host).digest('hex');
  const failureFile = path.join(configDir, `login-failed-${hostKey}`);
  let waited = false;

  for (;;) {
    signal?.throwIfAborted();
    if (!clear) {
      const cached = store.load(host);
      if (cached) {
        console.error('Using cached OAuth cookie');
        return cached.value;
      }
    }

    if (waited && failedSince(failureFile, startedAt)) {
      throw new Error(
        'Login in another gemindex-mcp process did not complete. Start a new session to retry.'
      );
    }

    const release = tryLoginLock(configDir);
    if (release) {
      try {
        if (waited && failedSince(failureFile, startedAt)) {
          throw new Error(
            'Login in another gemindex-mcp process did not complete. Start a new session to retry.'
          );
        }
        if (clear) {
          store.clear(host);
        } else {
          const cached = store.load(host);
          if (cached) return cached.value;
        }
        fs.rmSync(failureFile, { force: true });

        const { cookie, source } = await login({
          host,
          profileDir: path.join(configDir, 'browser-profile'),
          browserPath,
          clear,
          signal,
          checkExternal: async () => store.load(host),
        });
        signal?.throwIfAborted();
        store.save(host, cookie);
        console.error(
          source === 'headless' ? 'Reused saved browser login' : 'OAuth cookie captured'
        );
        return cookie.value;
      } catch (error) {
        if (error instanceof LoginTimeoutError && !signal?.aborted) {
          fs.writeFileSync(failureFile, String(Date.now()), { mode: 0o600 });
        }
        throw error;
      } finally {
        release();
      }
    }

    if (!waited) console.error('Waiting for another gemindex-mcp process to finish login...');
    waited = true;
    if (Date.now() - startedAt >= WAIT_TIMEOUT_MS)
      throw new Error('Timed out waiting for GemIndex login');
    await delay(pollMs, undefined, { signal });
  }
}

function failedSince(file: string, startedAt: number): boolean {
  try {
    return Number(fs.readFileSync(file, 'utf8')) >= startedAt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
