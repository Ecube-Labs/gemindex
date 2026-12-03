import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { guardPath, isProcessAlive, LoginLock } from './login-lock.js';

const LOCK_MODULE = fileURLToPath(new URL('./login-lock.ts', import.meta.url));

describe('LoginLock', () => {
  let dir: string;
  let now: number;
  const alive = new Set<number>();
  /** Pids now used by a process that started at this time (a reused pid). */
  const startedAt = new Map<number, number>();
  const isAlive = (p: number, since: number) => alive.has(p) && (startedAt.get(p) ?? 0) <= since;
  const lock = (pid: number) => new LoginLock(dir, { pid, now: () => now, isAlive });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-lock-test-'));
    now = 1_000_000;
    alive.clear();
    startedAt.clear();
    alive.add(1).add(2);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lets only one live process hold the lock', () => {
    const a = lock(1);
    const b = lock(2);
    assert.equal(a.tryAcquire(), true);
    assert.equal(b.tryAcquire(), false);
    assert.equal(b.isHeldByOther(), true);
    a.release();
    assert.equal(b.isHeldByOther(), false);
    assert.equal(b.tryAcquire(), true);
  });

  it('takes over a lock whose holder died', () => {
    assert.equal(lock(1).tryAcquire(), true);
    alive.delete(1);
    assert.equal(lock(2).tryAcquire(), true);
  });

  it('takes over a lock whose pid now belongs to a newer process', () => {
    assert.equal(lock(1).tryAcquire(), true);
    startedAt.set(1, now + 5_000); // 1 died and its pid was reused
    assert.equal(lock(2).tryAcquire(), true);
  });

  it('never takes a lock from a live holder, however long it holds it', () => {
    assert.equal(lock(1).tryAcquire(), true);
    now += 24 * 60 * 60 * 1000; // e.g. the Mac slept with a login window open
    assert.equal(lock(2).tryAcquire(), false);
  });

  it('treats an unreadable lock file as stale', () => {
    fs.writeFileSync(path.join(dir, 'login.lock'), '');
    assert.equal(lock(2).tryAcquire(), true);
  });

  it('never deletes a lock another process took over', () => {
    const a = lock(1);
    assert.equal(a.tryAcquire(), true);
    alive.delete(1);
    assert.equal(lock(2).tryAcquire(), true);
    a.release();
    assert.equal(fs.existsSync(path.join(dir, 'login.lock')), true);
    assert.equal(lock(3).isHeldByOther(), true);
  });

  it('reports failures recorded at or after a given time', () => {
    const a = lock(1);
    a.recordFailure('Login timeout');
    assert.deepEqual(lock(2).failureSince(now), { at: now, reason: 'Login timeout' });
    assert.equal(lock(2).failureSince(now + 1), null);
  });

  it('does not delete a fresh lock written by another process during stale takeover', () => {
    assert.equal(lock(300).tryAcquire(), true); // holder 300 then dies
    const file = path.join(dir, 'login.lock');
    let swapped = false;
    const b = new LoginLock(dir, {
      pid: 2,
      now: () => now,
      isAlive: (pid) => {
        if (pid === 300 && !swapped) {
          // Between B reading the stale lock and renaming it, process 1 clears it and
          // writes a fresh lock of its own.
          swapped = true;
          fs.writeFileSync(file, JSON.stringify({ pid: 1, createdAt: now }));
        }
        return pid !== 300 && alive.has(pid);
      },
    });
    assert.equal(b.tryAcquire(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).pid, 1);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.startsWith('login.lock')),
      ['login.lock']
    );
  });

  it('a paused live takeover keeps its guard, so nobody else replaces the lock meanwhile', () => {
    assert.equal(lock(300).tryAcquire(), true); // holder 300 then dies
    const file = path.join(dir, 'login.lock');
    const guard = guardPath(file, fs.readFileSync(file, 'utf-8'));
    // Process 1 took the guard and was then paused (long past any timeout) mid-takeover.
    fs.writeFileSync(guard, JSON.stringify({ pid: 1, createdAt: now }));
    now += 10 * 60 * 1000;
    assert.equal(lock(2).tryAcquire(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).pid, 300);
  });

  it('does not touch a stale lock while another process holds its takeover guard', () => {
    assert.equal(lock(300).tryAcquire(), true); // holder 300 then dies
    const file = path.join(dir, 'login.lock');
    const guard = guardPath(file, fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(guard, JSON.stringify({ pid: 1, createdAt: now }));
    assert.equal(lock(2).tryAcquire(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).pid, 300);
    assert.equal(fs.existsSync(guard), true);
  });

  it('recovers a takeover guard abandoned by a dead process and takes over', () => {
    assert.equal(lock(300).tryAcquire(), true);
    const file = path.join(dir, 'login.lock');
    const guard = guardPath(file, fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(guard, JSON.stringify({ pid: 301, createdAt: now }));
    assert.equal(lock(2).tryAcquire(), true);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.startsWith('login.lock')),
      ['login.lock']
    );
  });

  it('a guard for an older lock content never removes the lock that replaced it', () => {
    assert.equal(lock(300).tryAcquire(), true);
    const file = path.join(dir, 'login.lock');
    const oldRaw = fs.readFileSync(file, 'utf-8');
    alive.delete(300);
    assert.equal(lock(1).tryAcquire(), true); // 1 took over; the lock now has new content
    // A slow remover that read the old content holds the old content's guard: it must not
    // be able to remove the new lock (the guard names differ, and the content check fails).
    fs.writeFileSync(guardPath(file, oldRaw), JSON.stringify({ pid: 2, createdAt: now }));
    assert.equal(lock(2).tryAcquire(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).pid, 1);
  });

  it('only one of several processes wins a stale-lock takeover', () => {
    assert.equal(lock(300).tryAcquire(), true);
    alive.add(3).add(4);
    const winners = [1, 2, 3, 4].filter((pid) => lock(pid).tryAcquire());
    assert.equal(winners.length, 1);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.startsWith('login.lock')),
      ['login.lock']
    );
  });

  it('never has two holders when real processes race over stale locks and abandoned guards', async () => {
    // Each process loops: take the lock, mark entry/exit in a log, release; and often leave
    // a stale lock (dead pid), sometimes with an abandoned takeover guard, to force the
    // takeover and guard-recovery paths to race each other.
    const script = path.join(dir, 'contend.mts');
    fs.writeFileSync(
      script,
      `
import fs from 'fs';
import { guardPath, LoginLock } from ${JSON.stringify(LOCK_MODULE)};
const dir = process.argv[2];
const lockDir = dir + '/locks';
const lock = new LoginLock(lockDir);
const end = Date.now() + 1500;
while (Date.now() < end) {
  if (!lock.tryAcquire()) continue;
  fs.appendFileSync(dir + '/log', 'in\\n');
  const until = Date.now() + 1;
  while (Date.now() < until) {}
  fs.appendFileSync(dir + '/log', 'out\\n');
  lock.release();
  if (Math.random() < 0.5) {
    const raw = JSON.stringify({ pid: 999999, createdAt: Date.now(), n: Math.random() });
    try {
      fs.writeFileSync(lockDir + '/login.lock', raw, { flag: 'wx' });
      if (Math.random() < 0.5) {
        fs.writeFileSync(guardPath(lockDir + '/login.lock', raw), JSON.stringify({ pid: 999998, createdAt: Date.now() }), { flag: 'wx' });
      }
    } catch {}
  }
}
`
    );
    fs.mkdirSync(path.join(dir, 'locks'));
    fs.writeFileSync(path.join(dir, 'log'), '');
    const runs = Array.from({ length: 8 }, () =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, ['--import', 'tsx', script, dir], {
          stdio: 'inherit',
        });
        child.on('exit', (code) => resolve(code ?? 1));
      })
    );
    assert.deepEqual(await Promise.all(runs), Array(8).fill(0));

    let depth = 0;
    let acquisitions = 0;
    for (const line of fs.readFileSync(path.join(dir, 'log'), 'utf-8').split('\n')) {
      if (line === 'in') {
        depth += 1;
        acquisitions += 1;
        assert.equal(depth, 1, 'two processes held the lock at once');
      } else if (line === 'out') {
        depth -= 1;
      }
    }
    assert.ok(acquisitions > 20, `only ${acquisitions} acquisitions`);
  });

  it('reads a real process start time whatever the locale', () => {
    const saved = process.env.LC_ALL;
    process.env.LC_ALL = 'ko_KR.UTF-8';
    try {
      assert.equal(isProcessAlive(process.pid, Date.now()), true);
      // A file written before this process started cannot be ours: the pid was reused.
      assert.equal(isProcessAlive(process.pid, 0), false);
    } finally {
      if (saved === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = saved;
    }
  });
});
