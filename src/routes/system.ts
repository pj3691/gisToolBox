import { spawn } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { describeConfig } from '../config.js';

interface ProbeResult {
  key: string;
  command: string[];
  available: boolean;
  version: string | null;
  error: string | null;
  checkedAt: string;
}

const probeCache = new Map<string, { at: number; result: ProbeResult }>();
const PROBE_TTL_MS = 60_000;

function probeCommand(key: string, command: string[], timeoutMs = 10_000): Promise<ProbeResult> {
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return Promise.resolve(cached.result);

  return new Promise<ProbeResult>((resolve) => {
    const finish = (result: Omit<ProbeResult, 'key' | 'command' | 'checkedAt'>): void => {
      const full: ProbeResult = { key, command, checkedAt: new Date().toISOString(), ...result };
      probeCache.set(key, { at: Date.now(), result: full });
      resolve(full);
    };

    if (!command || command.length === 0 || command[0].length === 0) {
      finish({ available: false, version: null, error: '未配置命令（runtime 需要依赖工具自带的 command）' });
      return;
    }

    let settled = false;
    let output = '';
    const child = spawn(command[0], [...command.slice(1), '--version'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      finish({ available: false, version: null, error: '探测超时' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish({ available: false, version: null, error: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const firstLine = output.trim().split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? null;
      finish({
        available: code === 0,
        version: firstLine,
        error: code === 0 ? null : `命令退出码 ${String(code)}`,
      });
    });
  });
}

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 健康检查（不需要鉴权） */
  app.get('/healthz', async () => ({
    status: 'ok',
    uptimeMs: Math.round(process.uptime() * 1000),
    tools: ctx.registry.size,
    running: ctx.runner.size,
    queued: ctx.store.stats().queued,
  }));

  /** 系统信息：配置 + 队列 + 存储 + 运行时 */
  app.get('/api/v1/system/info', async () => ({
    name: 'dtool-hub',
    version: process.env.npm_package_version ?? '0.1.0',
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    pid: process.pid,
    uptimeMs: Math.round(process.uptime() * 1000),
    now: new Date().toISOString(),
    config: describeConfig(ctx.config),
    tools: {
      count: ctx.registry.size,
      loadedAt: ctx.registry.getLastLoadedAt(),
      diagnostics: ctx.registry.getDiagnostics(),
    },
    queue: { ...ctx.queue.stats(), pending: ctx.store.stats().queued },
    running: ctx.runner.listRunning(),
  }));

  /** 工具目录扫描诊断（清单写错时会出现在这里） */
  app.get('/api/v1/system/tools/diagnostics', async () => ({
    loadedAt: ctx.registry.getLastLoadedAt(),
    items: ctx.registry.getDiagnostics(),
  }));

  /** 手动重新扫描工具目录 */
  app.post('/api/v1/system/tools/reload', async () => {
    const result = ctx.registry.load();
    return {
      loaded: result.count,
      errors: result.diagnostics.filter((d) => d.level === 'error').length,
      warnings: result.diagnostics.filter((d) => d.level === 'warn').length,
      diagnostics: result.diagnostics,
    };
  });

  /** 运行时探测：确认 python/node 命令是否真的可用（排障用） */
  app.get('/api/v1/system/runtimes', async () => {
    const entries = Object.entries(ctx.config.runtimes).filter(([, spec]) => spec.command.length > 0);
    const results = await Promise.all(entries.map(([key, spec]) => probeCommand(key, spec.command)));
    return {
      items: results,
      hint:
        'python 默认走 uv：uv run python。如果探测失败，请确认 uv 已安装并在 PATH 中，' +
        '或通过 DTOOL_PYTHON 环境变量 / config 里的 runtimes.python.command 改成 python / py -3。',
    };
  });
}
