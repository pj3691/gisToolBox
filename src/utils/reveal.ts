import { spawn } from 'node:child_process';
import path from 'node:path';

export interface RevealCommand {
  command: string[];
  supported: boolean;
  /** 平台能力差异说明（例如 Linux 没有"选中文件"这个动作） */
  note?: string;
}

/**
 * 生成"在文件管理器里打开/选中"的命令。
 *
 * 注意：它打开的是**服务端所在机器**的文件管理器 —— 仅适用于平台与浏览器在同一台机器
 * （本机/内网工具台的典型部署）。如果服务端跑在无人值守的服务器上（尤其是 Windows 服务
 * 的 Session 0），不会有人看到窗口，此时应改用发布接口拿 URL。
 */
export function buildRevealCommand(target: string, kind: 'file' | 'directory'): RevealCommand {
  if (process.platform === 'win32') {
    // explorer 的 /select 会打开父目录并选中目标；目录则直接打开该目录
    return kind === 'file'
      ? { command: ['explorer.exe', `/select,${target}`], supported: true }
      : { command: ['explorer.exe', target], supported: true };
  }
  if (process.platform === 'darwin') {
    return kind === 'file'
      ? { command: ['open', '-R', target], supported: true }
      : { command: ['open', target], supported: true };
  }
  if (process.platform === 'linux') {
    return {
      command: ['xdg-open', kind === 'file' ? path.dirname(target) : target],
      supported: true,
      note: 'Linux 没有「选中文件」能力，已退化为打开所在目录',
    };
  }
  return { command: [], supported: false, note: `当前平台（${process.platform}）不支持打开文件管理器` };
}

export interface RevealResult {
  ok: boolean;
  command: string[];
  error?: string;
  note?: string;
}

/** 真正去打开；spawn 失败不会抛异常，结果由接口回显 */
export function revealInFileManager(target: string, kind: 'file' | 'directory'): RevealResult {
  const built = buildRevealCommand(target, kind);
  const result: RevealResult = { ok: built.supported, command: built.command };
  if (built.note) result.note = built.note;
  if (!built.supported) {
    result.error = built.note ?? '当前平台不支持';
    return result;
  }
  try {
    // explorer 是 GUI 程序：不要隐藏窗口（windowsHide 显式给 false），detached + unref 避免拖住事件循环
    const child = spawn(built.command[0], built.command.slice(1), {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', () => {
      /* 异步错误无法同步返回，接口已返回"已请求打开" */
    });
    child.unref();
  } catch (err) {
    result.ok = false;
    result.error = (err as Error).message;
  }
  return result;
}
