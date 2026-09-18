import type { AppConfig } from './config.js';
import type { TaskEventBus } from './core/event-bus.js';
import type { TaskQueue } from './core/task-queue.js';
import type { TaskRunner } from './core/task-runner.js';
import type { TaskStore } from './core/task-store.js';
import type { Logger } from './logger.js';
import type { ToolRegistry } from './registry/tool-registry.js';
import type { PublishService } from './services/publish-service.js';
import type { TaskService } from './services/task-service.js';

/** 应用上下文：把配置、存储、注册表、队列、运行器、业务服务串在一起，路由通过它取依赖 */
export interface AppContext {
  config: AppConfig;
  logger: Logger;
  store: TaskStore;
  registry: ToolRegistry;
  bus: TaskEventBus;
  queue: TaskQueue;
  runner: TaskRunner;
  tasks: TaskService;
  publishes: PublishService;
}
