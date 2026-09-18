import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { TaskEventBus } from '../core/event-bus.js';
import type { TaskQueue } from '../core/task-queue.js';
import type { LogRecord, TaskRunner } from '../core/task-runner.js';
import {
  FINAL_STATUSES,
  isFinalStatus,
  type ProgressPoint,
  type TaskError,
  type TaskQuery,
  type TaskRecord,
  type TaskStats,
  type TaskStatus,
  type TaskStore,
} from '../core/task-store.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { ToolRegistry } from '../registry/tool-registry.js';
import type { ResolvedTool } from '../registry/types.js';
import { ensureDir, isInside, rmrf, tailText } from '../utils/fsx.js';
import { newTaskId } from '../utils/ids.js';
import { guessMime } from '../utils/mime.js';
import { applyDefaults, collectFileExtensionIssues, toParamIssues } from '../utils/params.js';
import type { ParamIssue } from '../errors.js';
import { buildArtifactViews, type ArtifactView } from './artifact-view.js';

export interface SubmitInput {
  toolId: string;
  params?: unknown;
  priority?: number;
  timeoutMs?: number;
  createdBy?: string | null;
  attempt?: number;
  parentTaskId?: string | null;
}

export interface ProgressView {
  taskId: string;
  toolId: string;
  toolName: string;
  status: TaskStatus;
  percent: number | null;
  stage: string | null;
  message: string | null;
  current: number | null;
  total: number | null;
  progressUpdatedAt: string | null;
  queuePosition: number | null;
  queueLength: number;
  attempt: number;
  parentTaskId: string | null;
  createdAt: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  durationMs: number | null;
  error: TaskError | null;
  history?: ProgressPoint[];
}

export interface LogQuery {
  tail?: number;
  level?: LogRecord['level'];
  stream?: LogRecord['stream'];
  keyword?: string;
}

export interface TaskServiceDeps {
  config: AppConfig;
  store: TaskStore;
  registry: ToolRegistry;
  queue: TaskQueue;
  runner: TaskRunner;
  bus: TaskEventBus;
  logger: Logger;
}

export class TaskService {
  constructor(private readonly deps: TaskServiceDeps) {}

  // ---------------------------------------------------------------- 提交

  submit(input: SubmitInput): TaskRecord {
    const { config, store, registry, queue } = this.deps;
    const tool = this.requireTool(input.toolId);
    if (!tool.enabled) {
      throw new AppError('TOOL_DISABLED', `工具 ${tool.id} 已被禁用，无法提交任务`);
    }

    const params = this.validateParams(tool, input.params);
    const raw = JSON.stringify(params ?? {});
    if (Buffer.byteLength(raw, 'utf8') > config.task.maxParamsBytes) {
      throw new AppError(
        'PARAMS_TOO_LARGE',
        `参数体积 ${Buffer.byteLength(raw, 'utf8')} 字节，超过上限 ${config.task.maxParamsBytes} 字节；大文件请传路径而不是内容`,
      );
    }

    const requestedTimeout = input.timeoutMs ?? tool.timeoutMs ?? config.task.defaultTimeoutMs;
    const timeoutMs = Math.min(Math.max(1000, requestedTimeout), config.task.maxTimeoutMs);
    const priority = Math.trunc(input.priority ?? tool.priority ?? 0);

    const id = newTaskId();
    const now = new Date().toISOString();
    const workDir = path.join(config.paths.tasksDir, id);
    ensureDir(workDir);

    const task: TaskRecord = {
      id,
      toolId: tool.id,
      toolName: tool.name,
      status: 'queued',
      priority,
      params,
      progress: {
        percent: null,
        stage: null,
        message: '任务已创建，等待调度',
        current: null,
        total: null,
        updatedAt: now,
      },
      result: null,
      artifacts: [],
      error: null,
      exitCode: null,
      pid: null,
      attempt: input.attempt ?? 1,
      parentTaskId: input.parentTaskId ?? null,
      createdBy: input.createdBy ?? null,
      createdAt: now,
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      updatedAt: now,
      durationMs: null,
      workDir,
      timeoutMs,
      cancelRequested: false,
    };

    store.insertTask(task);
    this.deps.logger.info({ taskId: id, toolId: tool.id, priority, timeoutMs }, '任务已创建');

    queue.enqueue(id);
    return store.getTask(id) ?? task;
  }

  private requireTool(toolId: string): ResolvedTool {
    const tool = this.deps.registry.get(toolId);
    if (!tool) {
      throw new AppError('TOOL_NOT_FOUND', `工具 ${toolId} 不存在（可调用 GET /api/v1/tools 查看可用工具）`);
    }
    return tool;
  }

  /** 参数校验：补默认值 -> ajv 校验 -> 文件后缀校验 -> 失败时抛出字段级错误，前端可直接标红表单项 */
  validateParams(tool: ResolvedTool, input: unknown): unknown {
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
      throw new AppError('PARAMS_INVALID', 'params 必须是一个 JSON 对象', {
        details: [{ path: '/', message: '应为对象' }],
      });
    }
    const withDefaults = applyDefaults(tool.params, input ?? {}) ?? {};
    const valid = tool.paramValidator(withDefaults);
    const issues: ParamIssue[] = valid ? [] : toParamIssues(tool.paramValidator.errors);
    // 文件类参数（声明了 x-file-extensions）额外校验后缀，错误信息比 pattern 更好懂
    issues.push(...collectFileExtensionIssues(tool.params, withDefaults));
    if (issues.length > 0) {
      throw new AppError('PARAMS_INVALID', '参数校验未通过', { details: issues });
    }
    return withDefaults;
  }

  /** 只校验不落库，供前端「点提交前先验一遍」 */
  validateOnly(toolId: string, input: unknown): { valid: true; params: unknown } | { valid: false; issues: unknown } {
    const tool = this.requireTool(toolId);
    try {
      return { valid: true, params: this.validateParams(tool, input) };
    } catch (err) {
      if (err instanceof AppError && err.code === 'PARAMS_INVALID') {
        return { valid: false, issues: err.details ?? [] };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- 查询

  findTask(taskId: string): TaskRecord | null {
    return this.deps.store.getTask(taskId);
  }

  getTask(taskId: string): TaskRecord {
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', `任务 ${taskId} 不存在`);
    return task;
  }

  listTasks(query: TaskQuery): { items: TaskRecord[]; total: number; page: number; pageSize: number; totalPages: number } {
    const result = this.deps.store.listTasks(query);
    return { ...result, totalPages: Math.max(1, Math.ceil(result.total / result.pageSize)) };
  }

  getProgress(taskId: string, options: { history?: boolean; historyLimit?: number } = {}): ProgressView {
    const task = this.getTask(taskId);
    const store = this.deps.store;
    const queuePosition = task.status === 'queued' ? store.queuePosition(taskId) : null;
    const stats = task.status === 'queued' ? store.stats() : null;

    const elapsedMs =
      task.status === 'running' && task.startedAt
        ? Math.max(0, Date.now() - new Date(task.startedAt).getTime())
        : task.durationMs;

    const view: ProgressView = {
      taskId: task.id,
      toolId: task.toolId,
      toolName: task.toolName,
      status: task.status,
      percent: task.progress.percent,
      stage: task.progress.stage,
      message: task.progress.message,
      current: task.progress.current,
      total: task.progress.total,
      progressUpdatedAt: task.progress.updatedAt,
      queuePosition,
      queueLength: stats?.queued ?? 0,
      attempt: task.attempt,
      parentTaskId: task.parentTaskId,
      createdAt: task.createdAt,
      queuedAt: task.queuedAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      elapsedMs,
      durationMs: task.durationMs,
      error: task.error,
    };
    if (options.history) {
      view.history = store.listProgress(taskId, Math.min(1000, options.historyLimit ?? 200));
    }
    return view;
  }

  getLogs(taskId: string, query: LogQuery = {}): {
    items: LogRecord[];
    total: number;
    truncated: boolean;
    fileSize: number;
  } {
    const task = this.getTask(taskId);
    const file = path.join(task.workDir, 'task.log');
    const { text, truncated, size } = tailText(file, 1024 * 1024);
    const records: LogRecord[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as LogRecord;
        if (parsed && typeof parsed === 'object' && typeof parsed.msg === 'string') records.push(parsed);
      } catch {
        records.push({ ts: '', stream: 'system', level: 'info', msg: trimmed });
      }
    }
    let filtered = records;
    if (query.level) filtered = filtered.filter((record) => record.level === query.level);
    if (query.stream) filtered = filtered.filter((record) => record.stream === query.stream);
    if (query.keyword) {
      const keyword = query.keyword.toLowerCase();
      filtered = filtered.filter((record) => record.msg.toLowerCase().includes(keyword));
    }
    const tail = Math.max(1, Math.min(this.deps.config.task.logTailMax, query.tail ?? this.deps.config.task.logTailDefault));
    return {
      items: filtered.slice(-tail),
      total: filtered.length,
      truncated,
      fileSize: size,
    };
  }

  /** 产物列表（含完整路径、是否存在、下载地址、是否可发布） */
  getArtifacts(taskId: string): ArtifactView[] {
    return buildArtifactViews(this.getTask(taskId));
  }

  resolveArtifact(taskId: string, relPath: string): { absolute: string; name: string; mime: string; size: number | null } {
    const task = this.getTask(taskId);
    const absolute = path.resolve(task.workDir, relPath);
    if (!isInside(task.workDir, absolute)) {
      throw new AppError('ARTIFACT_NOT_FOUND', '产物路径越界，已拒绝访问');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new AppError('ARTIFACT_NOT_FOUND', `产物不存在：${relPath}`);
    }
    if (stat.isDirectory()) {
      throw new AppError('ARTIFACT_NOT_FOUND', `「${relPath}」是目录型产物（瓦片集），不支持直接下载`);
    }
    if (!stat.isFile()) throw new AppError('ARTIFACT_NOT_FOUND', `不是文件：${relPath}`);
    return { absolute, name: path.basename(absolute), mime: guessMime(absolute), size: stat.size };
  }

  // ---------------------------------------------------------------- 操作

  cancel(taskId: string): TaskRecord {
    const task = this.getTask(taskId);
    if (this.deps.runner.isRunning(taskId)) {
      this.deps.runner.cancel(taskId, '用户取消任务');
      return this.getTask(taskId);
    }
    if (task.status === 'queued') {
      const now = new Date().toISOString();
      const error: TaskError = { code: 'TASK_CANCELED', message: '任务在排队阶段被取消' };
      this.deps.store.updateTask(taskId, {
        status: 'canceled',
        error,
        finishedAt: now,
        durationMs: 0,
        cancelRequested: true,
      });
      this.deps.bus.emit({ type: 'status', taskId, at: now, data: { status: 'canceled', error } });
      this.deps.bus.emit({ type: 'done', taskId, at: now, data: { status: 'canceled', error } });
      return this.getTask(taskId);
    }
    throw new AppError('TASK_NOT_CANCELABLE', `任务状态为 ${task.status}，无法取消`);
  }

  retry(taskId: string): TaskRecord {
    const task = this.getTask(taskId);
    if (!isFinalStatus(task.status)) {
      throw new AppError('CONFLICT', `任务状态为 ${task.status}，只有已结束的任务才能重试`);
    }
    return this.submit({
      toolId: task.toolId,
      params: task.params,
      priority: task.priority,
      timeoutMs: task.timeoutMs ?? undefined,
      createdBy: task.createdBy,
      attempt: task.attempt + 1,
      parentTaskId: task.id,
    });
  }

  remove(taskId: string): { taskId: string; removedFiles: boolean } {
    const task = this.getTask(taskId);
    if (!isFinalStatus(task.status)) {
      throw new AppError('TASK_NOT_DELETABLE', `任务状态为 ${task.status}，请先取消再删除`);
    }
    this.deps.store.deleteTask(taskId);
    let removedFiles = false;
    if (isInside(this.deps.config.paths.tasksDir, task.workDir)) {
      try {
        rmrf(task.workDir);
        removedFiles = true;
      } catch (err) {
        this.deps.logger.warn({ taskId, err: (err as Error).message }, '任务目录删除失败');
      }
    }
    this.deps.logger.info({ taskId }, '任务记录已删除');
    return { taskId, removedFiles };
  }

  /** 清理历史任务（默认清理 7 天前已结束的任务） */
  cleanup(options: { olderThanDays?: number; statuses?: TaskStatus[]; dryRun?: boolean; limit?: number } = {}): {
    matched: number;
    removed: number;
    deletedIds: string[];
    cutoff: string;
    dryRun: boolean;
  } {
    const days = Math.max(0, options.olderThanDays ?? 7);
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const statuses = options.statuses && options.statuses.length > 0 ? options.statuses : (FINAL_STATUSES as TaskStatus[]);
    const limit = Math.max(1, Math.min(2000, options.limit ?? 500));
    const dryRun = options.dryRun ?? false;

    const matched = this.deps.store.listTasks({ status: statuses, createdTo: cutoff, page: 1, pageSize: limit, order: 'asc' });
    const deletedIds: string[] = [];
    if (dryRun) {
      return { matched: matched.total, removed: 0, deletedIds: matched.items.map((task) => task.id), cutoff, dryRun };
    }
    for (const task of matched.items) {
      try {
        this.remove(task.id);
        deletedIds.push(task.id);
      } catch (err) {
        this.deps.logger.warn({ taskId: task.id, err: (err as Error).message }, '清理任务失败');
      }
    }
    return { matched: matched.total, removed: deletedIds.length, deletedIds, cutoff, dryRun };
  }

  stats(): TaskStats {
    return this.deps.store.stats();
  }

  /** 服务启动时调用：把上次进程退出时残留的 queued/running 任务标记为失败 */
  recoverInterrupted(): number {
    const count = this.deps.store.markInterrupted({
      code: 'SERVICE_RESTARTED',
      message: '服务重启，该任务执行已中断；如需继续请调用重试接口',
    });
    if (count > 0) {
      this.deps.logger.warn({ count }, '检测到上次未完成的任务，已标记为失败（可通过重试接口重新执行）');
    }
    return count;
  }
}
