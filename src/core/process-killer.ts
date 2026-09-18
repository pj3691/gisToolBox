import { spawn } from 'node:child_process';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function runTaskkill(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 杀掉整个进程树。
 * Windows 上没有进程组信号，必须用 taskkill /T /F，否则 python/node 拉起子进程会变成孤儿；
 * POSIX 上以 detached 方式启动，负号 pid 即整个进程组，先 SIGTERM 给机会清理，超时再 SIGKILL。
 */
export async function killProcessTree(pid: number | null | undefined, options: { graceMs?: number } = {}): Promise<boolean> {
  if (!pid || pid <= 0) return false;
  const graceMs = options.graceMs ?? 3000;

  if (process.platform === 'win32') {
    if (!isAlive(pid)) return false;
    const ok = await runTaskkill(pid);
    if (!ok && isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  let signalled = false;
  try {
    process.kill(-pid, 'SIGTERM');
    signalled = true;
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
      signalled = true;
    } catch {
      return false;
    }
  }
  if (!signalled) return false;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await delay(100);
    try {
      process.kill(-pid, 0);
    } catch {
      return true;
    }
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经退出 */
    }
  }
  return true;
}
