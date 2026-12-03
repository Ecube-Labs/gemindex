/**
 * Cross-process single-flight for the browser login.
 *
 * Every Claude/Codex session starts its own gemindex-mcp process. Only the process holding
 * `~/.gemindex/login.lock` may launch a browser; the others wait for a cookie to show up.
 */
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** Each level is one process that crashed mid-takeover; give up beyond a few. */
const MAX_GUARD_DEPTH = 3;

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
  now?: () => number;
  pid?: number;
  /** Whether `pid` is still the process that wrote a file at `since` (epoch ms). */
  isAlive?: (pid: number, since: number) => boolean;
}

/** The guard a process must hold to remove `target` while it contains `raw`. */
export function guardPath(target: string, raw: string): string {
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${target}.takeover-${hash}`;
}

function readRaw(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

function parseInfo(raw: string): LockInfo | null {
  try {
    return JSON.parse(raw) as LockInfo;
  } catch {
    return null; // Garbage (a holder died mid-write in an older version): stale.
  }
}

/** Makes every lock file unique, so two writes never produce the same content (and guard). */
function nonce(): string {
  return crypto.randomBytes(6).toString('hex');
}

/** Start time of `pid` in epoch ms (1 s resolution), or null when it cannot be read. */
function processStartTime(pid: number): number | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      // lstart follows the locale (e.g. Korean month names), which Date.parse cannot read.
      env: { ...process.env, LC_ALL: 'C' },
    });
    const started = Date.parse(out.trim());
    return Number.isNaN(started) ? null : started;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote a lock at `since` is still running. A live pid that started
 * after `since` is a different process that reused the pid. There is deliberately no age
 * limit: a live holder (even one paused, or a Mac that slept) keeps its lock, so it can never
 * resume and act on a lock someone else already took over.
 */
export function isProcessAlive(pid: number, since: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  const started = processStartTime(pid);
  // lstart is truncated to the second, so it never reads later than the true start.
  return started === null || started <= since;
}

export class LoginLock {
  readonly file: string;
  readonly failureFile: string;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly isAlive: (pid: number, since: number) => boolean;
  private held = false;

  constructor(
    readonly dir: string,
    options: LoginLockOptions = {}
  ) {
    this.file = path.join(dir, 'login.lock');
    this.failureFile = path.join(dir, 'login-failed.json');
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.isAlive = options.isAlive ?? isProcessAlive;
  }

  private read(): LockInfo | null {
    const raw = readRaw(this.file);
    return raw === null ? null : parseInfo(raw);
  }

  /** Stale: written by a process that is gone. Lock and guard files use the same rule. */
  private isStale(info: LockInfo | null): boolean {
    // Unreadable content means garbage (files are written atomically): treat as stale.
    if (!info || typeof info.pid !== 'number') return true;
    return !this.isAlive(info.pid, info.createdAt);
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
    if (this.create(this.file)) return (this.held = true);
    const raw = readRaw(this.file);
    if (raw === null) {
      // Released between our create and read: one more normal attempt.
      return this.create(this.file) ? (this.held = true) : false;
    }
    if (!this.isStale(parseInfo(raw))) return false;
    if (!this.removeIfUnchanged(this.file, raw, (r) => this.isStale(parseInfo(r)))) return false;
    return this.create(this.file) ? (this.held = true) : false;
  }

  /**
   * Removes `target` only if it still holds exactly `raw`, and only while holding a guard
   * named after that content (`<target>.takeover-<hash>`). Guards are never shared between
   * two generations of `target`: a remover that read an older content contends on a
   * different guard, finds the content changed, and leaves the file alone. So two processes
   * can never both "clear" one stale lock and then delete the fresh lock that replaced it.
   *
   * A guard left behind by a process that died mid-removal is removed the same way (with its
   * own guard), so recovery has no read-then-unlink race either. Returns true when `target`
   * is gone (removed by us, or already missing).
   */
  private removeIfUnchanged(
    target: string,
    raw: string,
    stillRemovable: (raw: string) => boolean,
    depth = 0
  ): boolean {
    if (depth > MAX_GUARD_DEPTH) return false;
    const guard = guardPath(target, raw);
    let ours = this.create(guard);
    if (!ours) {
      const guardRaw = readRaw(guard);
      // A guard is held for milliseconds; one whose process is gone was abandoned mid-takeover.
      const abandoned = (r: string) => this.isStale(parseInfo(r));
      if (guardRaw === null || !abandoned(guardRaw)) return false;
      if (!this.removeIfUnchanged(guard, guardRaw, abandoned, depth + 1)) return false;
      ours = this.create(guard);
      if (!ours) return false;
    }
    try {
      const current = readRaw(target);
      if (current === null) return true;
      if (current !== raw || !stillRemovable(current)) return false;
      fs.rmSync(target, { force: true });
      return true;
    } finally {
      // Only we can remove our guard while we run (we are alive), so this is still ours.
      fs.rmSync(guard, { force: true });
    }
  }

  /**
   * Atomically creates `target` with our lock content: write a private temp file, then
   * hard-link it into place. link() fails if `target` exists, and the file never appears
   * empty to other processes. Returns the content written, or null if `target` exists.
   */
  private create(target: string): string | null {
    const tmp = `${target}.${this.pid}.tmp`;
    const content = JSON.stringify({ pid: this.pid, createdAt: this.now(), nonce: nonce() });
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try {
      fs.linkSync(tmp, target);
      return content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return null;
    } finally {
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
