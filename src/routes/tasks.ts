import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../context.js';
import { TASK_STATUSES, isFinalStatus, type TaskStatus } from '../core/task-store.js';
import { AppError } from '../errors.js';
import { isInside } from '../utils/fsx.js';
import { buildRevealCommand, revealInFileManager } from '../utils/reveal.js';
import { initSse, sseComment, sseSend } from '../utils/sse.js';
import { serializeTask, serializeTaskSummary } from './serializers.js';

const taskIdParams = {
  type: 'object',
  required: ['taskId'],
  properties: { taskId: { type: 'string', minLength: 1 } },
} as const;

function parseStatuses(raw?: string): TaskStatus[] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  for (const part of parts) {
    if (!(TASK_STATUSES as string[]).includes(part)) {
      throw new AppError('BAD_REQUEST', `status 取值非法：${part}（可选值：${TASK_STATUSES.join('/')}）`);
    }
  }
  return parts as TaskStatus[];
}

export function registerTaskRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 创建任务（提交） */
  app.post(
    '/api/v1/tasks',
    {
      schema: {
        body: {
          type: 'object',
          required: ['toolId'],
          additionalProperties: false,
          properties: {
            toolId: { type: 'string', minLength: 1 },
            params: { type: 'object' },
            priority: { type: 'integer', minimum: -1000, maximum: 1000 },
            timeoutMs: { type: 'integer', minimum: 1000 },
            createdBy: { type: ['string', 'null'] },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        toolId: string;
        params?: unknown;
        priority?: number;
        timeoutMs?: number;
        createdBy?: string | null;
      };
      const task = ctx.tasks.submit(body);
      reply.code(201).header('Location', `/api/v1/tasks/${task.id}`);
      return serializeTask(task);
    },
  );

  /** 任务列表 */
  app.get(
    '/api/v1/tasks',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            toolId: { type: 'string' },
            keyword: { type: 'string' },
            createdFrom: { type: 'string' },
            createdTo: { type: 'string' },
            order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
          },
        },
      },
    },
    async (req) => {
      const query = req.query as Record<string, string | number | undefined>;
      const result = ctx.tasks.listTasks({
        status: parseStatuses(query.status as string | undefined),
        toolId: query.toolId as string | undefined,
        keyword: query.keyword as string | undefined,
        createdFrom: query.createdFrom as string | undefined,
        createdTo: query.createdTo as string | undefined,
        order: (query.order as 'asc' | 'desc') ?? 'desc',
        page: Number(query.page ?? 1),
        pageSize: Number(query.pageSize ?? 20),
      });
      return {
        items: result.items.map(serializeTaskSummary),
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
        totalPages: result.totalPages,
      };
    },
  );

  /** 任务统计（看板用） */
  app.get('/api/v1/tasks/stats', async () => {
    const stats = ctx.tasks.stats();
    return {
      ...stats,
      queue: ctx.queue.stats(),
      running: ctx.runner.listRunning(),
      maxConcurrent: ctx.config.queue.maxConcurrent,
    };
  });

  /** 清理历史任务 */
  app.post(
    '/api/v1/tasks/cleanup',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            olderThanDays: { type: 'integer', minimum: 0, default: 7 },
            statuses: { type: 'array', items: { type: 'string', enum: TASK_STATUSES } },
            dryRun: { type: 'boolean', default: false },
            limit: { type: 'integer', minimum: 1, maximum: 2000, default: 500 },
          },
        },
      },
    },
    async (req) => {
      const body = (req.body ?? {}) as {
        olderThanDays?: number;
        statuses?: TaskStatus[];
        dryRun?: boolean;
        limit?: number;
      };
      const result = ctx.tasks.cleanup(body);
      ctx.logger.info({ ...result, deletedIds: result.deletedIds.length }, '历史任务清理');
      return result;
    },
  );

  /** 任务详情 */
  app.get('/api/v1/tasks/:taskId', { schema: { params: taskIdParams } }, async (req) => {
    const { taskId } = req.params as { taskId: string };
    return serializeTask(ctx.tasks.getTask(taskId));
  });

  /** 进度查询（前端轮询主接口） */
  app.get(
    '/api/v1/tasks/:taskId/progress',
    {
      schema: {
        params: taskIdParams,
        querystring: {
          type: 'object',
          properties: { history: { type: 'boolean', default: false }, historyLimit: { type: 'integer', minimum: 1, maximum: 1000 } },
        },
      },
    },
    async (req) => {
      const { taskId } = req.params as { taskId: string };
      const query = req.query as { history?: boolean; historyLimit?: number };
      return ctx.tasks.getProgress(taskId, { history: query.history ?? false, historyLimit: query.historyLimit });
    },
  );

  /** 结构化结果 */
  app.get('/api/v1/tasks/:taskId/result', { schema: { params: taskIdParams } }, async (req) => {
    const { taskId } = req.params as { taskId: string };
    const task = ctx.tasks.getTask(taskId);
    return {
      taskId: task.id,
      status: task.status,
      result: task.result,
      error: task.error,
      finishedAt: task.finishedAt,
      durationMs: task.durationMs,
    };
  });

  /** 日志（尾部 N 行，可按级别/来源/关键字过滤） */
  app.get(
    '/api/v1/tasks/:taskId/logs',
    {
      schema: {
        params: taskIdParams,
        querystring: {
          type: 'object',
          properties: {
            tail: { type: 'integer', minimum: 1, maximum: 2000 },
            level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
            stream: { type: 'string', enum: ['stdout', 'stderr', 'system'] },
            keyword: { type: 'string' },
          },
        },
      },
    },
    async (req) => {
      const { taskId } = req.params as { taskId: string };
      return ctx.tasks.getLogs(taskId, req.query as Record<string, never>);
    },
  );

  /** 下载原始日志文件 */
  app.get('/api/v1/tasks/:taskId/logs/download', { schema: { params: taskIdParams } }, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const task = ctx.tasks.getTask(taskId);
    const file = `${task.workDir}/task.log`;
    if (!fs.existsSync(file)) throw new AppError('NOT_FOUND', '该任务还没有日志文件');
    reply.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${taskId}.log"`);
    return reply.send(fs.createReadStream(file));
  });

  /** 产物列表 */
  app.get('/api/v1/tasks/:taskId/artifacts', { schema: { params: taskIdParams } }, async (req) => {
    const { taskId } = req.params as { taskId: string };
    const items = ctx.tasks.getArtifacts(taskId);
    return { items, total: items.length };
  });

  /** 在服务端机器的文件管理器里打开任务目录（Windows 资源管理器 / macOS 访达 / Linux 文件管理器） */
  app.post(
    '/api/v1/tasks/:taskId/reveal',
    {
      schema: {
        params: taskIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { dryRun: { type: 'boolean', default: false } },
        },
      },
    },
    async (req) => {
      const { taskId } = req.params as { taskId: string };
      const task = ctx.tasks.getTask(taskId);
      const dryRun = (req.body as { dryRun?: boolean } | undefined)?.dryRun === true;
      return revealPath(task.workDir, task.workDir, dryRun);
    },
  );

  /**
   * 在文件管理器里选中某个产物（文件）或打开产物目录。
   * `relPath` 不填 = 打开任务目录本身；`dryRun=true` 只回显将要执行的命令（前端可用来提示）。
   */
  app.post(
    '/api/v1/tasks/:taskId/artifacts/reveal',
    {
      schema: {
        params: taskIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { relPath: { type: 'string' }, dryRun: { type: 'boolean', default: false } },
        },
      },
    },
    async (req) => {
      const { taskId } = req.params as { taskId: string };
      const task = ctx.tasks.getTask(taskId);
      const body = (req.body ?? {}) as { relPath?: string; dryRun?: boolean };
      const relPath = (body.relPath ?? '').trim();
      const absolute = relPath.length > 0 ? path.resolve(task.workDir, relPath) : task.workDir;
      return revealPath(absolute, task.workDir, body.dryRun === true);
    },
  );

  /**
   * 下载产物：/api/v1/tasks/{taskId}/artifacts/download/output/report.csv
   * 路径必须落在任务目录内，越界一律 404。
   */
  app.get('/api/v1/tasks/:taskId/artifacts/download/*', async (req, reply) => {
    const params = req.params as { taskId: string; '*': string };
    const query = req.query as { inline?: boolean | string };
    let relPath = params['*'] ?? '';
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      /* 保持原样 */
    }
    const artifact = ctx.tasks.resolveArtifact(params.taskId, relPath);
    const inline = query.inline === true || query.inline === '1' || query.inline === 'true';
    return sendFile(reply, artifact.absolute, artifact.name, artifact.mime, artifact.size, inline);
  });

  /** 事件流：进度/日志/状态实时推送（SSE） */
  app.get(
    '/api/v1/tasks/:taskId/events',
    {
      schema: {
        params: taskIdParams,
        querystring: {
          type: 'object',
          properties: {
            logTail: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            follow: { type: 'boolean', default: true },
          },
        },
      },
    },
    (req, reply) => {
      const { taskId } = req.params as { taskId: string };
      const query = req.query as { logTail?: number; follow?: boolean };
      const task = ctx.tasks.findTask(taskId);
      if (!task) {
        void reply.code(404).send({ error: { code: 'TASK_NOT_FOUND', message: `任务 ${taskId} 不存在` } });
        return reply;
      }

      reply.hijack();
      const res = reply.raw;
      initSse(res);

      sseSend(res, 'snapshot', { taskId, at: new Date().toISOString(), data: serializeTask(task) });

      const logTail = query.logTail ?? 0;
      if (logTail > 0) {
        for (const record of ctx.tasks.getLogs(taskId, { tail: logTail }).items) {
          sseSend(res, 'log', { taskId, at: record.ts || new Date().toISOString(), data: record });
        }
      }

      if (isFinalStatus(task.status) || query.follow === false) {
        sseSend(res, 'done', {
          taskId,
          at: new Date().toISOString(),
          data: { status: task.status, finishedAt: task.finishedAt, durationMs: task.durationMs, error: task.error },
        });
        res.end();
        return reply;
      }

      let closed = false;
      const unsubscribe = ctx.bus.subscribe(taskId, (event) => {
        if (closed) return;
        sseSend(res, event.type, { taskId: event.taskId, at: event.at, data: event.data });
        if (event.type === 'done') {
          setTimeout(() => {
            if (!closed) res.end();
          }, 30);
        }
      });
      const ping = setInterval(() => sseComment(res, 'ping'), 15000);
      ping.unref?.();

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        unsubscribe();
      };
      req.raw.on('close', cleanup);
      req.raw.on('error', cleanup);
      res.on('close', cleanup);
      return reply;
    },
  );

  /** 取消任务 */
  app.post('/api/v1/tasks/:taskId/cancel', { schema: { params: taskIdParams } }, async (req) => {
    const { taskId } = req.params as { taskId: string };
    return serializeTask(ctx.tasks.cancel(taskId));
  });

  /** 重试（复制原任务参数，生成一个新任务） */
  app.post('/api/v1/tasks/:taskId/retry', { schema: { params: taskIdParams } }, async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    const task = ctx.tasks.retry(taskId);
    reply.code(201).header('Location', `/api/v1/tasks/${task.id}`);
    return serializeTask(task);
  });

  /** 删除任务记录（含任务目录） */
  app.delete('/api/v1/tasks/:taskId', { schema: { params: taskIdParams } }, async (req) => {
    const { taskId } = req.params as { taskId: string };
    return ctx.tasks.remove(taskId);
  });
}

function sendFile(
  reply: FastifyReply,
  absolute: string,
  name: string,
  mime: string,
  size: number | null,
  inline: boolean,
): FastifyReply {
  const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  reply.header('Content-Type', mime);
  if (size !== null) reply.header('Content-Length', String(size));
  reply.header(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  );
  return reply.send(fs.createReadStream(absolute));
}

/** 打开任务目录 / 选中产物：校验路径、生成命令、按需执行 */
function revealPath(
  target: string,
  taskWorkDir: string,
  dryRun: boolean,
): {
  ok: boolean;
  dryRun: boolean;
  path: string;
  kind: 'file' | 'directory';
  supported: boolean;
  command: string[];
  note: string | null;
  error: string | null;
} {
  if (!isInside(taskWorkDir, target)) {
    throw new AppError('ARTIFACT_NOT_FOUND', '路径越界：只能打开任务目录内的内容');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new AppError('ARTIFACT_NOT_FOUND', `路径不存在：${target}`);
  }
  const kind: 'file' | 'directory' = stat.isDirectory() ? 'directory' : 'file';
  const built = buildRevealCommand(target, kind);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      path: target,
      kind,
      supported: built.supported,
      command: built.command,
      note: built.note ?? null,
      error: null,
    };
  }
  if (!built.supported) {
    throw new AppError('REVEAL_UNSUPPORTED', built.note ?? '当前平台不支持打开文件管理器');
  }
  const result = revealInFileManager(target, kind);
  return {
    ok: result.ok,
    dryRun: false,
    path: target,
    kind,
    supported: true,
    command: result.command,
    note: result.note ?? null,
    error: result.error ?? null,
  };
}
