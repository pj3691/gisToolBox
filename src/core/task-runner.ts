import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { ResolvedTool } from '../registry/types.js';
import { ensureDir, fileSize, formatBytes, isInside, summarizeDirectory, walkFiles, writeJsonAtomic } from '../utils/fsx.js';
import { LineSplitter } from '../utils/line-splitter.js';
import { guessMime } from '../utils/mime.js';
import { buildCommand, buildEnv, resolveWorkdir, type SpawnContext } from './command-builder.js';
import type { TaskEventBus, TaskEventType } from './event-bus.js';
import { killProcessTree } from './process-killer.js';
import type { Artifact, TaskError, TaskProgress, TaskRecord, TaskStatus, TaskStore } from './task-store.js';

export type LogStream = 'stdout' | 'stderr' | 'system';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  ts: string;
  stream: LogStream;
  level: LogLevel;
  msg: string;
}

interface RunningTask {
  task: TaskRecord;
  tool: ResolvedTool;
  child: ChildProcess | null;
  pid: number | null;
  taskDir: string;
  outputDir: string;
  paramsFile: string;
  resultFile: string;
  timeoutMs: number;
  stdout: LineSplitter;
  stderr: LineSplitter;
  logStream: fs.WriteStream;
  logBytes: number;
  logTruncated: boolean;
  artifacts: Map<string, Artifact>;
  lastResult: unknown;
  hasResult: boolean;
  toolError: TaskError | null;
  stderrTail: string[];
  /** 最近一次成功上报的百分比，用于把进度单调化（防止多线程工具乱序上报导致进度回退） */
  lastPercent: number | null;
  /** 最近一次的完整进度快照：任务结束时要把 stage/message 保留下来，而不是回退到初始值 */
  lastProgress: TaskProgress;
  cancelRequested: boolean;
  cancelReason: string | null;
  timedOut: boolean;
  shutdown: boolean;
  spawnError: Error | null;
  finished: boolean;
  startedAt: number;
  timeoutTimer: NodeJS.Timeout | null;
}

export interface TaskRunnerDeps {
  config: AppConfig;
  store: TaskStore;
  bus: TaskEventBus;
  logger: Logger;
  /** 任务结束后回调（交给队列释放并发额度） */
  onFinished: (taskId: string, toolId: string) => void;
}

export interface RunningSummary {
  taskId: string;
  toolId: string;
  pid: number | null;
  startedAt: string;
  elapsedMs: number;
}

/**
 * 任务运行器：把工具清单变成真实进程，并把子进程的 stdout/stderr 按本项目定义的
 * JSONL 协议解析成 进度 / 日志 / 结果 / 产物，落库 + 广播给 SSE。
 *
 * 任务目录结构（<dataDir>/tasks/<taskId>/）：
 *   params.json            传给工具的参数（校验并补默认值后的）
 *   manifest.snapshot.json 本次运行用的工具清单快照，便于事后复现
 *   output/                工具产物的约定目录
 *   task.log               日志（JSONL，每行 {ts,stream,level,msg}）
 */
export class TaskRunner {
  private readonly active = new Map<string, RunningTask>();

  constructor(private readonly deps: TaskRunnerDeps) {}

  isRunning(taskId: string): boolean {
    const running = this.active.get(taskId);
    return !!running && !running.finished;
  }

  get size(): number {
    return this.active.size;
  }

  listRunning(): RunningSummary[] {
    return [...this.active.values()]
      .filter((running) => !running.finished)
      .map((running) => ({
        taskId: running.task.id,
        toolId: running.task.toolId,
        pid: running.pid,
        startedAt: new Date(running.startedAt).toISOString(),
        elapsedMs: Date.now() - running.startedAt,
      }));
  }

  // ---------------------------------------------------------------- 启动

  start(task: TaskRecord, tool: ResolvedTool): void {
    const { config, store } = this.deps;
    const taskDir = path.join(config.paths.tasksDir, task.id);
    const outputDir = path.join(taskDir, 'output');
    ensureDir(outputDir);

    const paramsFile = path.join(taskDir, 'params.json');
    writeJsonAtomic(paramsFile, task.params ?? {});
    writeJsonAtomic(path.join(taskDir, 'manifest.snapshot.json'), {
      ...tool,
      paramValidator: undefined,
      loadedAt: new Date().toISOString(),
    });

    const resultFile = path.join(outputDir, tool.output.resultFile ?? 'result.json');
    const ctx: SpawnContext = {
      taskId: task.id,
      taskDir,
      outputDir,
      paramsFile,
      resultFile,
      toolDir: tool.dir,
      toolsDir: config.paths.toolsDir,
      entry: tool.entryPath,
    };

    const timeoutMs = task.timeoutMs ?? tool.timeoutMs ?? config.task.defaultTimeoutMs;

    const taskParams = (task.params ?? {}) as Record<string, unknown>;
    let argv: string[];
    let cwd: string;
    let env: Record<string, string>;
    try {
      argv = buildCommand(tool, ctx, config, taskParams);
      cwd = resolveWorkdir(tool, ctx, taskParams);
      env = buildEnv(tool, ctx, config, taskParams);
      if (!fs.existsSync(cwd)) ensureDir(cwd);
    } catch (err) {
      this.failBeforeSpawn(task, err);
      return;
    }

    const logStream = fs.createWriteStream(path.join(taskDir, 'task.log'), { flags: 'a' });
    const encoding = tool.encoding ?? 'utf-8';
    const running: RunningTask = {
      task,
      tool,
      child: null,
      pid: null,
      taskDir,
      outputDir,
      paramsFile,
      resultFile,
      timeoutMs,
      stdout: new LineSplitter(encoding),
      stderr: new LineSplitter(encoding),
      logStream,
      logBytes: fileSize(path.join(taskDir, 'task.log')) ?? 0,
      logTruncated: false,
      artifacts: new Map(),
      lastResult: null,
      hasResult: false,
      toolError: null,
      stderrTail: [],
      lastPercent: typeof task.progress?.percent === 'number' ? task.progress.percent : null,
      lastProgress: task.progress ?? {
        percent: null,
        stage: null,
        message: null,
        current: null,
        total: null,
        updatedAt: null,
      },
      cancelRequested: false,
      cancelReason: null,
      timedOut: false,
      shutdown: false,
      spawnError: null,
      finished: false,
      startedAt: Date.now(),
      timeoutTimer: null,
    };
    this.active.set(task.id, running);

    this.appendLog(running, 'system', 'info', `开始执行：${argv.join(' ')}`);
    this.appendLog(running, 'system', 'debug', `工作目录：${cwd}`);

    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      running.spawnError = err as Error;
      this.finish(running, { code: null, signal: null });
      return;
    }
    running.child = child;
    child.stdin?.end();

    child.on('spawn', () => {
      running.pid = child.pid ?? null;
      this.deps.store.updateTask(task.id, { pid: running.pid, startedAt: new Date(running.startedAt).toISOString() });
      if (running.cancelRequested || running.shutdown) void killProcessTree(running.pid);
    });

    child.on('error', (err) => {
      running.spawnError = err;
      this.appendLog(running, 'system', 'error', `进程启动失败：${err.message}`);
      this.finish(running, { code: null, signal: null });
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of running.stdout.push(chunk)) this.handleLine(running, 'stdout', line);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of running.stderr.push(chunk)) this.handleLine(running, 'stderr', line);
    });

    child.on('close', (code, signal) => {
      this.finish(running, { code, signal });
    });

    if (timeoutMs > 0) {
      running.timeoutTimer = setTimeout(() => {
        if (running.finished) return;
        running.timedOut = true;
        this.appendLog(running, 'system', 'error', `任务超时（${timeoutMs} ms），正在终止进程`);
        void killProcessTree(running.pid);
      }, timeoutMs);
      running.timeoutTimer.unref?.();
    }
  }

  private failBeforeSpawn(task: TaskRecord, err: unknown): void {
    const error: TaskError =
      err instanceof AppError
        ? { code: err.code, message: err.message }
        : { code: 'TOOL_START_FAILED', message: (err as Error).message ?? '任务启动失败' };
    const now = new Date().toISOString();
    this.deps.store.updateTask(task.id, {
      status: 'failed',
      error,
      finishedAt: now,
      durationMs: 0,
      startedAt: now,
    });
    this.deps.logger.error({ taskId: task.id, toolId: task.toolId, err: error.message }, '任务启动失败');
    this.deps.bus.emit({ type: 'status', taskId: task.id, at: now, data: { status: 'failed', error } });
    this.deps.bus.emit({ type: 'done', taskId: task.id, at: now, data: { status: 'failed', error } });
    this.deps.onFinished(task.id, task.toolId);
  }

  // ---------------------------------------------------------------- 取消 / 停机

  /** 取消正在运行的任务；返回 false 表示当前没有在跑（可能是排队中，由 service 处理） */
  cancel(taskId: string, reason = '任务已被取消'): boolean {
    const running = this.active.get(taskId);
    if (!running || running.finished) return false;
    if (running.cancelRequested) return true;
    running.cancelRequested = true;
    running.cancelReason = reason;
    this.deps.store.updateTask(taskId, { cancelRequested: true });
    this.appendLog(running, 'system', 'warn', '收到取消请求，正在终止进程树…');
    void killProcessTree(running.pid).then((killed) => {
      if (!killed && running.pid) {
        this.deps.logger.warn({ taskId, pid: running.pid }, '进程可能已自行退出');
      }
    });
    return true;
  }

  /** 服务停机：终止所有进程并标记为失败 */
  async stopAll(reason = '服务已停止，任务被中断'): Promise<void> {
    const items = [...this.active.values()].filter((running) => !running.finished);
    if (items.length === 0) return;
    const error: TaskError = { code: 'SERVICE_STOPPED', message: reason };
    this.deps.store.markTasksFailed(
      items.map((running) => running.task.id),
      error,
    );
    await Promise.allSettled(
      items.map(async (running) => {
        running.shutdown = true;
        running.cancelReason = reason;
        try {
          this.appendLog(running, 'system', 'warn', reason);
        } catch {
          /* ignore */
        }
        await killProcessTree(running.pid, { graceMs: 800 });
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  // ---------------------------------------------------------------- 输出处理

  private handleLine(running: RunningTask, stream: 'stdout' | 'stderr', rawLine: string): void {
    const line = rawLine.replace(/\u0000/g, '');
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    if (this.tryProtocol(running, stream, trimmed)) return;

    if (stream === 'stderr') {
      running.stderrTail.push(trimmed);
      if (running.stderrTail.length > 30) running.stderrTail.shift();
    }
    this.appendLog(running, stream, stream === 'stderr' ? 'error' : 'info', trimmed);
  }

  /** 识别协议行：形如 {"type":"progress",...} 或 "#dtool: {...}" */
  private tryProtocol(running: RunningTask, stream: 'stdout' | 'stderr', trimmed: string): boolean {
    let payload = trimmed;
    const prefixed = /^#?dtool:\s*(.+)$/is.exec(trimmed);
    if (prefixed) {
      payload = prefixed[1].trim();
    } else if (!trimmed.startsWith('{')) {
      return false;
    }
    if (!payload.startsWith('{')) return false;

    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      if (typeof (parsed as Record<string, unknown>).type !== 'string') return false;
      message = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
    this.handleMessage(running, stream, message);
    return true;
  }

  private handleMessage(running: RunningTask, stream: 'stdout' | 'stderr', message: Record<string, unknown>): void {
    const type = String(message.type);
    switch (type) {
      case 'progress':
      case 'stage': {
        // 进度单调化：多线程工具（如切片器）的上报顺序可能略有抖动，
        // 进度条绝不能回退，所以按"只增不减"处理；stage/message 仍按最新值更新
        const previousPercent = running.lastPercent;
        let percent = resolvePercent(message);
        if (percent !== null && previousPercent !== null && percent < previousPercent) {
          percent = previousPercent;
        }
        if (percent !== null) running.lastPercent = percent;

        const progress: TaskProgress = {
          percent,
          stage: asString(message.stage),
          message: asString(message.message),
          current: asNumber(message.current),
          total: asNumber(message.total),
          updatedAt: new Date().toISOString(),
        };
        this.deps.store.updateTask(running.task.id, { progress });
        running.lastProgress = progress;
        this.deps.store.addProgressPoint(
          running.task.id,
          { at: progress.updatedAt!, percent: progress.percent, stage: progress.stage, message: progress.message },
          this.deps.config.task.progressHistoryLimit,
        );
        this.emit(running, 'progress', progress);
        break;
      }
      case 'log': {
        const level = normalizeLevel(message.level);
        this.appendLog(running, stream, level, String(message.message ?? ''));
        break;
      }
      case 'result': {
        running.lastResult = message.data ?? message.result ?? null;
        running.hasResult = true;
        this.emit(running, 'result', running.lastResult);
        break;
      }
      case 'artifact': {
        this.registerArtifact(running, message);
        break;
      }
      case 'error': {
        const error: TaskError = {
          code: asString(message.code) ?? 'TOOL_ERROR',
          message: asString(message.message) ?? '工具上报了未知错误',
          detail: asString(message.detail),
        };
        running.toolError = error;
        this.appendLog(running, stream, 'error', `[工具错误 ${error.code}] ${error.message}`);
        break;
      }
      case 'done': {
        this.appendLog(running, 'system', 'info', '工具上报 done');
        break;
      }
      default: {
        this.appendLog(running, stream, 'debug', JSON.stringify(message));
        break;
      }
    }
  }

  private registerArtifact(running: RunningTask, message: Record<string, unknown>): void {
    const raw = asString(message.path);
    if (!raw) return;
    let absolute: string;
    if (path.isAbsolute(raw)) {
      absolute = raw;
    } else {
      const candidates = [path.join(running.outputDir, raw), path.join(running.taskDir, raw)];
      absolute = candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
    }
    if (!isInside(running.taskDir, absolute)) {
      this.appendLog(running, 'system', 'warn', `产物路径越过任务目录，已忽略：${absolute}`);
      return;
    }
    const relPath = path.relative(running.taskDir, absolute).split(path.sep).join('/');
    const declaredKind = asString(message.kind);
    const kind: 'file' | 'directory' =
      declaredKind === 'directory' || (declaredKind === null && isDirectory(absolute)) ? 'directory' : 'file';

    if (kind === 'directory') {
      // 目录型产物（切片瓦片集等）：只记一条 + 汇总信息，不逐个列文件
      const summary = summarizeDirectory(absolute);
      const artifact: Artifact = {
        name: asString(message.name) ?? path.basename(absolute),
        relPath,
        absolutePath: absolute,
        mime: null,
        size: summary.totalSize,
        at: new Date().toISOString(),
        declared: true,
        kind: 'directory',
        fileCount: summary.fileCount,
        totalSize: summary.totalSize,
        truncated: summary.truncated,
      };
      running.artifacts.set(relPath, artifact);
      this.deps.store.updateTask(running.task.id, { artifacts: [...running.artifacts.values()] });
      this.appendLog(
        running,
        'system',
        'info',
        `登记产物目录 ${relPath}：${summary.fileCount}${summary.truncated ? '+' : ''} 个文件，${formatBytes(summary.totalSize)}`,
      );
      this.emit(running, 'artifact', artifact);
      return;
    }

    const artifact: Artifact = {
      name: asString(message.name) ?? path.basename(absolute),
      relPath,
      absolutePath: absolute,
      mime: asString(message.mime) ?? guessMime(absolute),
      size: fileSize(absolute) ?? asNumber(message.size),
      at: new Date().toISOString(),
      declared: true,
      kind: 'file',
      fileCount: 1,
      totalSize: fileSize(absolute) ?? asNumber(message.size),
    };
    running.artifacts.set(relPath, artifact);
    this.deps.store.updateTask(running.task.id, { artifacts: [...running.artifacts.values()] });
    this.emit(running, 'artifact', artifact);
  }

  private appendLog(running: RunningTask, stream: LogStream, level: LogLevel, msg: string): void {
    const record: LogRecord = { ts: new Date().toISOString(), stream, level, msg };
    this.emit(running, 'log', record);

    if (running.logTruncated) return;
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    const limit = this.deps.config.task.maxLogFileBytes;
    if (running.logBytes + bytes > limit) {
      running.logTruncated = true;
      const note: LogRecord = {
        ts: new Date().toISOString(),
        stream: 'system',
        level: 'warn',
        msg: `日志文件已达上限 ${limit} 字节，后续日志不再写盘（SSE 实时推送不受影响）`,
      };
      running.logStream.write(`${JSON.stringify(note)}\n`);
      return;
    }
    running.logBytes += bytes;
    running.logStream.write(line);
  }

  private emit(running: RunningTask, type: TaskEventType, data: unknown): void {
    this.deps.bus.emit({ type, taskId: running.task.id, at: new Date().toISOString(), data });
  }

  // ---------------------------------------------------------------- 结束

  private finish(running: RunningTask, outcome: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (running.finished) return;
    running.finished = true;
    if (running.timeoutTimer) clearTimeout(running.timeoutTimer);

    for (const line of running.stdout.flush()) this.handleLine(running, 'stdout', line);
    for (const line of running.stderr.flush()) this.handleLine(running, 'stderr', line);

    const now = new Date().toISOString();
    const durationMs = Date.now() - running.startedAt;
    const { code, signal } = outcome;

    let status: TaskStatus;
    let error: TaskError | null = null;
    let result: unknown = null;

    if (running.shutdown) {
      status = 'failed';
      error = { code: 'SERVICE_STOPPED', message: running.cancelReason ?? '服务停止导致任务中断' };
    } else if (running.cancelRequested) {
      status = 'canceled';
      error = { code: 'TASK_CANCELED', message: running.cancelReason ?? '任务已取消' };
    } else if (running.timedOut) {
      status = 'timeout';
      error = { code: 'TASK_TIMEOUT', message: `任务超过 ${running.timeoutMs} ms 未完成，已终止`, detail: tailDetail(running) };
    } else if (running.spawnError) {
      status = 'failed';
      const message = running.spawnError.message ?? String(running.spawnError);
      error = {
        code: /ENOENT/.test(message) ? 'COMMAND_NOT_FOUND' : 'SPAWN_FAILED',
        message: /ENOENT/.test(message) ? `找不到可执行文件或命令：${message}` : message,
      };
    } else if (code === 0 && !running.toolError) {
      status = 'succeeded';
    } else if (running.toolError) {
      status = 'failed';
      error = { ...running.toolError, detail: running.toolError.detail ?? tailDetail(running) };
    } else {
      status = 'failed';
      error = {
        code: 'TOOL_EXIT_NONZERO',
        message: `工具进程异常退出（退出码 ${String(code)}${signal ? `，信号 ${signal}` : ''}）`,
        detail: tailDetail(running),
      };
    }

    if (status === 'succeeded') {
      result = this.readResultFile(running) ?? (running.hasResult ? running.lastResult : null);
    }
    this.collectArtifacts(running);

    // 成功时把百分比补成 100，但保留工具最后上报的 stage/message
    const progress: TaskProgress = status === 'succeeded'
      ? { ...running.lastProgress, percent: 100, updatedAt: now }
      : running.lastProgress;

    this.deps.store.updateTask(running.task.id, {
      status,
      error,
      result,
      progress,
      artifacts: [...running.artifacts.values()],
      exitCode: code,
      pid: null,
      finishedAt: now,
      durationMs,
    });

    const tail = status === 'succeeded' ? '任务完成' : `任务结束：${error?.message ?? status}`;
    this.appendLog(running, 'system', status === 'succeeded' ? 'info' : 'error', `${tail}（耗时 ${durationMs} ms）`);
    running.logStream.end();
    this.active.delete(running.task.id);

    this.emit(running, 'status', { status, finishedAt: now, durationMs, error });
    this.emit(running, 'done', { status, finishedAt: now, durationMs, error });

    this.deps.logger.info(
      { taskId: running.task.id, toolId: running.task.toolId, status, durationMs, exitCode: code },
      '任务结束',
    );
    this.deps.onFinished(running.task.id, running.task.toolId);
  }

  private readResultFile(running: RunningTask): unknown | undefined {
    if (!running.tool.output.resultFile) return undefined;
    try {
      if (!fs.existsSync(running.resultFile)) return undefined;
      const raw = fs.readFileSync(running.resultFile, 'utf8');
      if (raw.trim().length === 0) return undefined;
      return JSON.parse(raw);
    } catch (err) {
      this.appendLog(running, 'system', 'warn', `结果文件解析失败：${(err as Error).message}`);
      return undefined;
    }
  }

  private collectArtifacts(running: RunningTask): void {
    if (!running.tool.output.collectArtifacts) return;
    const maxArtifacts = running.tool.output.maxArtifacts;
    if (maxArtifacts <= 0) return;
    const now = new Date().toISOString();

    // 多取一个用于判断是否超限
    const files = walkFiles(running.outputDir, { maxFiles: maxArtifacts + 1, maxDepth: 8 });
    if (files.length > maxArtifacts) {
      // 文件太多（典型：切片瓦片集上万文件）：登记一个目录型产物即可，
      // 否则产物列表与任务记录会被瞬间撑爆
      const summary = summarizeDirectory(running.outputDir);
      running.artifacts.set('output', {
        name: 'output',
        relPath: 'output',
        absolutePath: running.outputDir,
        mime: null,
        size: summary.totalSize,
        at: now,
        declared: false,
        kind: 'directory',
        fileCount: summary.fileCount,
        totalSize: summary.totalSize,
        truncated: summary.truncated,
      });
      this.appendLog(
        running,
        'system',
        'info',
        `产物文件数超过 ${maxArtifacts}，已按目录整体登记（${summary.fileCount}${summary.truncated ? '+' : ''} 个文件，${formatBytes(summary.totalSize)}）`,
      );
      return;
    }

    for (const file of files) {
      const relPath = path.relative(running.taskDir, file).split(path.sep).join('/');
      if (running.artifacts.has(relPath)) continue;
      const size = fileSize(file);
      running.artifacts.set(relPath, {
        name: path.relative(running.outputDir, file).split(path.sep).join('/'),
        relPath,
        absolutePath: file,
        mime: guessMime(file),
        size,
        at: now,
        declared: false,
        kind: 'file',
        fileCount: 1,
        totalSize: size,
      });
    }
  }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeLevel(value: unknown): LogLevel {
  return value === 'debug' || value === 'warn' || value === 'error' || value === 'info' ? value : 'info';
}

function resolvePercent(message: Record<string, unknown>): number | null {
  const percent = asNumber(message.percent);
  if (percent !== null) return Math.max(0, Math.min(100, Math.round(percent * 100) / 100));
  const current = asNumber(message.current);
  const total = asNumber(message.total);
  if (current !== null && total !== null && total > 0) {
    return Math.max(0, Math.min(100, Math.round((current / total) * 10000) / 100));
  }
  return null;
}

function tailDetail(running: RunningTask): string | null {
  const lines = running.stderrTail.slice(-10);
  return lines.length > 0 ? lines.join('\n') : null;
}
