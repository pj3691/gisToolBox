import type { AppConfig } from '../config.js';
import type { ErrorCode } from '../errors.js';
import type { Logger } from '../logger.js';
import type { ResolvedTool } from '../registry/types.js';
import type { TaskEventBus } from './event-bus.js';
import type { TaskError, TaskRecord, TaskStore } from './task-store.js';

export interface TaskQueueDeps {
  config: AppConfig;
  store: TaskStore;
  bus: TaskEventBus;
  logger: Logger;
  getTool: (toolId: string) => ResolvedTool | undefined;
  startTask: (task: TaskRecord, tool: ResolvedTool) => void;
}

export interface QueueStats {
  running: number;
  maxConcurrent: number;
  runningByTool: Record<string, number>;
}

/**
 * 任务调度器：全局并发 + 单工具并发双重限制，优先级高的先跑，同优先级按创建时间先来先服务。
 *
 * 说明：任务队列状态以数据库为准（status='queued'），队列对象只保存"当前占用了几路并发"，
 * 所以服务重启后队列不会丢（重启时未完成的任务会被标记为中断失败，由用户决定是否重试）。
 */
export class TaskQueue {
  private readonly runningIds = new Set<string>();
  private readonly runningByTool = new Map<string, number>();
  private pumping = false;

  constructor(private readonly deps: TaskQueueDeps) {}

  /** 尝试把排队任务派发出去；可重复调用 */
  pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const { config, store } = this.deps;
      let guard = 0;
      while (this.runningIds.size < config.queue.maxConcurrent && guard < 1000) {
        guard += 1;
        const candidates = store.nextQueued(200);
        if (candidates.length === 0) break;
        const picked = candidates.find(
          (task) => !this.runningIds.has(task.id) && (this.runningByTool.get(task.toolId) ?? 0) < this.concurrencyFor(task.toolId),
        );
        if (!picked) break;

        const tool = this.deps.getTool(picked.toolId);
        if (!tool || !tool.enabled) {
          this.abort(
            picked,
            tool ? 'TOOL_DISABLED' : 'TOOL_NOT_FOUND',
            tool ? `工具 ${picked.toolId} 已被禁用` : `工具 ${picked.toolId} 不存在或已被移除`,
          );
          continue;
        }

        this.runningIds.add(picked.id);
        this.runningByTool.set(picked.toolId, (this.runningByTool.get(picked.toolId) ?? 0) + 1);
        const startedAt = new Date().toISOString();
        store.updateTask(picked.id, { status: 'running', startedAt });
        this.deps.bus.emit({ type: 'status', taskId: picked.id, at: startedAt, data: { status: 'running', startedAt } });

        try {
          this.deps.startTask({ ...picked, status: 'running', startedAt }, tool);
        } catch (err) {
          this.deps.logger.error({ taskId: picked.id, err: (err as Error).message }, '任务派发失败');
          this.abort(picked, 'INTERNAL', `任务派发失败：${(err as Error).message}`);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** 新任务入队后调用：数据以数据库为准，这里只负责触发一次调度 */
  enqueue(_taskId: string): void {
    this.pump();
  }

  /** 任务结束后释放并发额度 */
  onFinished(taskId: string, toolId: string): void {
    if (this.runningIds.delete(taskId)) {
      const remaining = (this.runningByTool.get(toolId) ?? 1) - 1;
      if (remaining <= 0) this.runningByTool.delete(toolId);
      else this.runningByTool.set(toolId, remaining);
    }
    this.pump();
  }

  isRunning(taskId: string): boolean {
    return this.runningIds.has(taskId);
  }

  stats(): QueueStats {
    return {
      running: this.runningIds.size,
      maxConcurrent: this.deps.config.queue.maxConcurrent,
      runningByTool: Object.fromEntries(this.runningByTool),
    };
  }

  private concurrencyFor(toolId: string): number {
    const tool = this.deps.getTool(toolId);
    const limit = tool?.concurrency ?? this.deps.config.queue.defaultToolConcurrency;
    return Math.max(1, limit);
  }

  /** 派发前发现工具已不可用：直接把任务置为失败，避免卡在队列里 */
  private abort(task: TaskRecord, code: ErrorCode, message: string): void {
    const now = new Date().toISOString();
    const error: TaskError = { code, message };
    this.deps.store.updateTask(task.id, { status: 'failed', error, finishedAt: now, durationMs: 0 });
    this.deps.bus.emit({ type: 'status', taskId: task.id, at: now, data: { status: 'failed', error } });
    this.deps.bus.emit({ type: 'done', taskId: task.id, at: now, data: { status: 'failed', error } });
  }
}
