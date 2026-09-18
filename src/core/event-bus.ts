export type TaskEventType = 'snapshot' | 'status' | 'progress' | 'log' | 'artifact' | 'result' | 'done';

export interface TaskEvent {
  type: TaskEventType;
  taskId: string;
  at: string;
  data: unknown;
}

type Listener = (event: TaskEvent) => void;

/**
 * 极简任务事件总线：任务运行时把进度/日志/状态变化推给订阅者（主要是 SSE 接口）。
 * 订阅者抛错不能影响任务本身，所以这里统一 try/catch。
 */
export class TaskEventBus {
  private readonly byTask = new Map<string, Set<Listener>>();
  private readonly global = new Set<Listener>();

  emit(event: TaskEvent): void {
    const listeners = this.byTask.get(event.taskId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          /* 忽略订阅者异常 */
        }
      }
    }
    for (const listener of [...this.global]) {
      try {
        listener(event);
      } catch {
        /* 忽略订阅者异常 */
      }
    }
  }

  subscribe(taskId: string, listener: Listener): () => void {
    let listeners = this.byTask.get(taskId);
    if (!listeners) {
      listeners = new Set();
      this.byTask.set(taskId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.byTask.get(taskId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.byTask.delete(taskId);
    };
  }

  subscribeAll(listener: Listener): () => void {
    this.global.add(listener);
    return () => this.global.delete(listener);
  }

  subscriberCount(taskId: string): number {
    return this.byTask.get(taskId)?.size ?? 0;
  }
}
