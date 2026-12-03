/**
 * Cross-process single-flight for the browser login.
 *
 * Every Claude/Codex session starts its own gemindex-mcp process. Only the process holding
 * `~/.gemindex/login.lock` may launch a browser; the others wait for a cookie to show up.
 */
import fs from 'fs';
import path from 'path';

/** A lock older than this is abandoned even if its pid is alive (pids get reused). */
export const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;

interface LockInfo {
  pid: number;
  createdAt: number;
}

export interface LoginFailure {
  at: number;
  reason: string;
}

export interface LoginLockOptions {
  staleMs?: number;
  now?: () => number;
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class LoginLock {
  readonly file: string;
  readonly failureFile: string;
  private readonly staleMs: number;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  private held = false;

  constructor(
    readonly dir: string,
    options: LoginLockOptions = {}
  ) {
    this.file = path.join(dir, 'login.lock');
    this.failureFile = path.join(dir, 'login-failed.json');
    this.staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.isAlive = options.isAlive ?? isProcessAlive;
  }

  private read(): LockInfo | null {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf-8')) as LockInfo;
    } catch {
      return null;
    }
  }

  private isStale(info: LockInfo | null): boolean {
    // Unreadable content means a holder died mid-write (or garbage): treat as stale.
    if (!info || typeof info.pid !== 'number') return true;
    return !this.isAlive(info.pid) || this.now() - info.createdAt > this.staleMs;
  }

  /** Whether another live process currently holds the lock. */
  isHeldByOther(): boolean {
    if (!fs.existsSync(this.file)) return false;
    const info = this.read();
    return !this.isStale(info) && info?.pid !== this.pid;
  }

  /** Tries to take the lock without waiting. Clears a stale lock first. */
  tryAcquire(): boolean {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      // Write the content to a private temp file, then hard-link it into place: link() fails
      // if the lock exists, and a lock never appears empty to other processes.
      const tmp = `${this.file}.${this.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: this.pid, createdAt: this.now() }), {
        mode: 0o600,
      });
      try {
        fs.linkSync(tmp, this.file);
        this.held = true;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      const stale = this.read();
      if (!this.isStale(stale)) return false;
      if (!this.clearStale(stale)) return false;
    }
    return false;
  }

  /**
   * Removes the lock file only if it is still the stale lock we inspected. Another process
   * may have cleared it and written a fresh lock in between; that one is put back untouched.
   * Returns false when the lock now belongs to someone else.
   */
  private clearStale(stale: LockInfo | null): boolean {
    const aside = `${this.file}.stale.${this.pid}`;
    try {
      fs.renameSync(this.file, aside);
    } catch {
      return true; // Already cleared by someone else; retry the create.
    }
    let moved: LockInfo | null = null;
    try {
      moved = JSON.parse(fs.readFileSync(aside, 'utf-8')) as LockInfo;
    } catch {
      // Unreadable: locks are written atomically, so this is garbage, i.e. stale.
    }
    const same = moved?.pid === stale?.pid && moved?.createdAt === stale?.createdAt;
    if (same || this.isStale(moved)) {
      fs.rmSync(aside, { force: true });
      return true;
    }
    // We grabbed someone's fresh lock: restore it without overwriting a newer one.
    try {
      fs.linkSync(aside, this.file);
    } catch {
      // A newer lock already exists; the fresh one we moved is lost, but its owner still
      // believes it holds the lock and release() checks the pid, so nothing is deleted.
    }
    fs.rmSync(aside, { force: true });
    return false;
  }

  /**
   * Refreshes the lock's timestamp while we hold it, so a long login (slow launch plus the
   * full login timeout) is never mistaken for a stale lock by a waiting process.
   */
  touch(): void {
    if (!this.held || this.read()?.pid !== this.pid) return;
    const tmp = `${this.file}.${this.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ pid: this.pid, createdAt: this.now() }), {
        mode: 0o600,
      });
      fs.renameSync(tmp, this.file);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    if (this.read()?.pid === this.pid) fs.rmSync(this.file, { force: true });
  }

  recordFailure(reason: string): void {
    try {
      fs.writeFileSync(this.failureFile, JSON.stringify({ at: this.now(), reason }), {
        mode: 0o600,
      });
    } catch {
      // Best effort: waiters fall back to their own timeout.
    }
  }

  /** The last login failure recorded by any process, if it happened at or after `since`. */
  failureSince(since: number): LoginFailure | null {
    try {
      const failure = JSON.parse(fs.readFileSync(this.failureFile, 'utf-8')) as LoginFailure;
      return failure.at >= since ? failure : null;
    } catch {
      return null;
    }
  }
}
