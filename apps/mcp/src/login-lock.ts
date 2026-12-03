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
/** A takeover lock older than this (or whose pid is dead) was abandoned mid-takeover. */
const TAKEOVER_STALE_MS = 30 * 1000;

interface LockInfo {
  pid: number;
  createdAt: number;
}

export interface LoginFailure {
  at: number;
  reason: string;
  /** The GemIndex host whose login failed; the browser profile is shared by all hosts. */
  host?: string;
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
  private readonly takeoverFile: string;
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
    this.takeoverFile = path.join(dir, 'login.lock.takeover');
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
    if (this.create(this.file)) {
      this.held = true;
      return true;
    }
    if (!this.isStale(this.read())) return false;
    // Stale: remove it, but only while holding the takeover lock. Every removal of a lock
    // that is not ours happens under it, so two processes can never both "clear" the same
    // stale lock and end up deleting a fresh one (rename-aside cannot guarantee that).
    if (!this.create(this.takeoverFile)) {
      this.clearAbandonedTakeover();
      return false;
    }
    try {
      // Re-check under the takeover lock: someone may have already replaced it, or released
      // it (then a normal create may land at any moment, so never unlink a missing path).
      let raw: string | null = null;
      try {
        raw = fs.readFileSync(this.file, 'utf-8');
      } catch {
        // Gone: just try the normal create below.
      }
      if (raw !== null) {
        let info: LockInfo | null = null;
        try {
          info = JSON.parse(raw) as LockInfo;
        } catch {
          // Unreadable: garbage, i.e. stale.
        }
        if (!this.isStale(info)) return false;
        try {
          if (fs.readFileSync(this.file, 'utf-8') === raw) fs.rmSync(this.file);
        } catch {
          // Already gone.
        }
      }
      if (!this.create(this.file)) return false;
      this.held = true;
      return true;
    } finally {
      fs.rmSync(this.takeoverFile, { force: true });
    }
  }

  /**
   * Atomically creates `target` with our lock content: write a private temp file, then
   * hard-link it into place. link() fails if `target` exists, and the file never appears
   * empty to other processes.
   */
  private create(target: string): boolean {
    const tmp = `${target}.${this.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: this.pid, createdAt: this.now() }), {
      mode: 0o600,
    });
    try {
      fs.linkSync(tmp, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /**
   * A takeover takes milliseconds; one left behind means its process died mid-takeover.
   * Remove it once it is clearly abandoned so stale locks can be taken over again.
   */
  private clearAbandonedTakeover(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.takeoverFile, 'utf-8');
    } catch {
      return; // Gone already; never delete a path we have not just inspected.
    }
    let info: LockInfo | null = null;
    try {
      info = JSON.parse(raw) as LockInfo;
    } catch {
      // Takeover locks are written atomically, so unreadable content is garbage.
    }
    if (info && this.isAlive(info.pid) && this.now() - info.createdAt < TAKEOVER_STALE_MS) return;
    // Remove it only if it still holds what we read. A process that died mid-takeover is
    // rare; the remaining window (it is replaced between this read and the unlink) needs a
    // second crash-and-race at the same moment.
    try {
      if (fs.readFileSync(this.takeoverFile, 'utf-8') === raw) fs.rmSync(this.takeoverFile);
    } catch {
      // Already removed by someone else.
    }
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

  recordFailure(reason: string, host?: string): void {
    try {
      fs.writeFileSync(this.failureFile, JSON.stringify({ at: this.now(), reason, host }), {
        mode: 0o600,
      });
    } catch {
      // Best effort: waiters fall back to their own timeout.
    }
  }

  /**
   * The last login failure recorded by any process, if it happened at or after `since`
   * and (when given) for the same host: a stage login timing out says nothing about prod.
   */
  failureSince(since: number, host?: string): LoginFailure | null {
    try {
      const failure = JSON.parse(fs.readFileSync(this.failureFile, 'utf-8')) as LoginFailure;
      if (failure.at < since) return null;
      if (host && failure.host && failure.host !== host) return null;
      return failure;
    } catch {
      return null;
    }
  }
}
