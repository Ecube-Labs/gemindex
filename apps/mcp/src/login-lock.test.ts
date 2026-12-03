import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LoginLock } from './login-lock.js';

describe('LoginLock', () => {
  let dir: string;
  let now: number;
  const alive = new Set<number>();
  const lock = (pid: number, staleMs = 60_000) =>
    new LoginLock(dir, { pid, staleMs, now: () => now, isAlive: (p) => alive.has(p) });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemindex-lock-test-'));
    now = 1_000_000;
    alive.clear();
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

  it('takes over a lock older than the stale age even if the pid is alive', () => {
    assert.equal(lock(1).tryAcquire(), true);
    now += 60_001;
    assert.equal(lock(2).tryAcquire(), true);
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

  it('stays fresh past the stale age while the holder keeps touching it', () => {
    const a = lock(1);
    assert.equal(a.tryAcquire(), true);
    now += 50_000;
    a.touch();
    now += 50_000; // 100 s after acquiring, 50 s after the last touch (stale age 60 s)
    assert.equal(lock(2).tryAcquire(), false);
  });

  it('does not touch a stale lock while another process is mid-takeover', () => {
    assert.equal(lock(300).tryAcquire(), true); // holder 300 then dies
    const takeover = path.join(dir, 'login.lock.takeover');
    fs.writeFileSync(takeover, JSON.stringify({ pid: 1, createdAt: now }));
    assert.equal(lock(2).tryAcquire(), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'login.lock'), 'utf-8')).pid, 300);
    assert.equal(fs.existsSync(takeover), true);
  });

  it('clears a takeover lock abandoned by a dead process, then takes over', () => {
    assert.equal(lock(300).tryAcquire(), true);
    const takeover = path.join(dir, 'login.lock.takeover');
    fs.writeFileSync(takeover, JSON.stringify({ pid: 301, createdAt: now }));
    assert.equal(lock(2).tryAcquire(), false); // clears the abandoned takeover
    assert.equal(fs.existsSync(takeover), false);
    assert.equal(lock(2).tryAcquire(), true);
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
});
