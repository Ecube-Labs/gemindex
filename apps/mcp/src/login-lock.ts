import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function tryLoginLock(configDir: string): (() => void) | null {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lock = path.join(configDir, 'browser-login.lock');
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = fs.mkdtempSync(path.join(configDir, 'browser-login-'));

  try {
    fs.writeFileSync(path.join(candidate, owner), '', { mode: 0o600 });
    try {
      // Install the owner and directory at once. A nonempty directory cannot be replaced.
      fs.renameSync(candidate, lock);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EPERM') throw error;
      reapDeadOwner(lock);
      return null;
    }
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }

  return () => removeOwner(lock, owner);
}

function reapDeadOwner(lock: string): void {
  let owners: string[];
  try {
    owners = fs.readdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  for (const owner of owners) {
    const match = /^(\d+)-[a-f0-9-]{36}$/.exec(owner);
    if (match && Number(match[1]) > 0 && !isProcessAlive(Number(match[1]))) {
      removeOwner(lock, owner);
    }
  }
  if (owners.length === 0) removeEmptyLock(lock);
}

function removeOwner(lock: string, owner: string): void {
  try {
    // The unique owner name prevents a late release from touching a newer owner.
    fs.unlinkSync(path.join(lock, owner));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  removeEmptyLock(lock);
}

function removeEmptyLock(lock: string): void {
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
  }
}
