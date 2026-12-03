// Process helpers (R4-11): kill a whole process tree, portable.
import { execFile } from 'node:child_process';

/** Kill a process and its descendants. win32: `taskkill /T /F /PID`; POSIX: the process group, then the pid. */
export function killTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 15_000 }, () => resolve());
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* not a group leader */
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* gone */
  }
  return Promise.resolve();
}
