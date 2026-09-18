import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import type { AppContext } from './context.js';
import { TaskEventBus } from './core/event-bus.js';
import { TaskQueue } from './core/task-queue.js';
import { TaskRunner } from './core/task-runner.js';
import { TaskStore } from './core/task-store.js';
import { AppError } from './errors.js';
import { loggerOptions } from './logger.js';
import { ToolRegistry } from './registry/tool-registry.js';
import { registerRoutes } from './routes/index.js';
import { PublishService } from './services/publish-service.js';
import { TaskService } from './services/task-service.js';

/**
 * 组装整个应用：存储 -> 注册表 -> 运行器 -> 队列 -> 业务服务 -> HTTP 路由。
 * 顺序很重要：运行器结束任务时要回调队列释放并发额度，而队列派发时又要调运行器，
 * 这里用一个 ref 解开这个环。
 */
export async function buildApp(config: AppConfig): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const app = Fastify({
    logger: loggerOptions(config),
    bodyLimit: config.server.bodyLimit,
    trustProxy: true,
    requestIdHeader: 'x-request-id',
  });
  const logger = app.log;

  const store = new TaskStore(config.paths.dbFile);
  const registry = new ToolRegistry(config, logger);
  registry.load();

  const bus = new TaskEventBus();
  const queueRef: { current: TaskQueue | null } = { current: null };

  const runner = new TaskRunner({
    config,
    store,
    bus,
    logger,
    onFinished: (taskId, toolId) => queueRef.current?.onFinished(taskId, toolId),
  });

  const queue = new TaskQueue({
    config,
    store,
    bus,
    logger,
    getTool: (toolId) => registry.get(toolId),
    startTask: (task, tool) => runner.start(task, tool),
  });
  queueRef.current = queue;

  const tasks = new TaskService({ config, store, registry, queue, runner, bus, logger });
  const publishes = new PublishService({ config, store, logger });
  const ctx: AppContext = { config, logger, store, registry, bus, queue, runner, tasks, publishes };

  // ---------------- 跨域 ----------------
  if (config.server.cors.enabled) {
    await app.register(cors, {
      origin: config.server.cors.origins.includes('*') ? true : config.server.cors.origins,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      exposedHeaders: ['Content-Disposition', 'Location', 'x-request-id'],
      credentials: false,
    });
  }

  // ---------------- 请求体解析 ----------------
  // 取消/重试这类接口没有 body，但前端的共享 fetch 封装常常无条件加
  // `content-type: application/json`，此时 Fastify 默认会以 "Body cannot be empty" 拒绝（400）。
  // 这里把空 body 一律当成 {}，避免这种白挨的 400；JSON 语法错误仍然返回 400。
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body.trim() : '';
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      const error = err as Error & { statusCode?: number };
      error.statusCode = 400;
      done(error, undefined);
    }
  });

  // ---------------- 鉴权 ----------------
  app.addHook('onRequest', async (req, reply) => {
    const apiKey = config.server.apiKey;
    if (!apiKey) return;
    const rawUrl = req.raw.url ?? '';
    const path = rawUrl.split('?')[0];
    if (path === '/healthz') return;
    // 发布出去的静态内容默认不校验 API Key（靠不可猜测的 slug 保护）；
    // 需要更严的管控时把 publish.requireApiKey 设为 true
    if (path.startsWith('/published/') && !config.publish.requireApiKey) return;

    const header = req.headers['x-api-key'];
    const provided = Array.isArray(header) ? header[0] : header;
    if (provided === apiKey) return;

    // EventSource 不能自定义请求头，SSE 允许用 ?apiKey= 传
    try {
      const query = new URL(rawUrl, 'http://localhost').searchParams;
      if (query.get('apiKey') === apiKey) return;
    } catch {
      /* ignore */
    }

    await reply.code(401).send({
      error: {
        code: 'UNAUTHORIZED',
        message: '缺少或错误的 x-api-key（SSE 端点可用 ?apiKey= 传入）',
      },
    });
  });

  // ---------------- 统一错误响应 ----------------
  app.setErrorHandler(async (error: unknown, req, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.status).send({ error: error.toBody(), requestId: req.id });
    }
    const err = error as { message?: string; validation?: unknown; statusCode?: number };
    if (err.validation) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_FAILED', message: err.message ?? '请求参数不合法', details: err.validation },
        requestId: req.id,
      });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      req.log.error({ err: error }, '未处理的服务端异常');
    }
    return reply.code(status).send({
      error: {
        code: status >= 500 ? 'INTERNAL' : 'BAD_REQUEST',
        message: status >= 500 ? '服务端内部错误，请查看服务日志' : (err.message ?? '请求不合法'),
      },
      requestId: req.id,
    });
  });

  app.setNotFoundHandler(async (req, reply) =>
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: `接口不存在：${req.method} ${req.url}` },
      requestId: req.id,
    }),
  );

  registerRoutes(app, ctx);

  app.addHook('onClose', async () => {
    registry.stopWatching();
    store.close();
  });

  return { app, ctx };
}
