import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import type { PublishRecord } from '../core/task-store.js';
import { AppError } from '../errors.js';
import { guessMime } from '../utils/mime.js';

const publishIdParams = {
  type: 'object',
  required: ['publishId'],
  properties: { publishId: { type: 'string', minLength: 1 } },
} as const;

/** 发布对象的接口形态：补上前端直接能用的 URL */
function publishView(record: PublishRecord, baseUrl: string) {
  const expired = record.expiresAt !== null && record.expiresAt <= new Date().toISOString();
  return {
    ...record,
    url: `/published/${record.slug}`,
    absoluteUrl: `${baseUrl}/published/${record.slug}`,
    /** 直接可访问的入口：文件=自身，目录=目录清单 */
    entryUrl: `${baseUrl}/published/${record.slug}${record.kind === 'directory' ? '/' : ''}`,
    expired,
    /** 文件数/体积是否为下限（目录文件数超过统计上限时为 true；不影响发布与访问） */
    statNote: record.truncated ? `文件数超过统计上限，fileCount/totalSize 为下限` : null,
  };
}

function baseUrlOf(req: FastifyRequest): string {
  const host = req.headers.host ?? 'localhost';
  return `${req.protocol}://${host}`;
}

export function registerPublishRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------------------------------------------------------------- 发布管理接口

  /** 发布一个任务产物（文件或目录），返回 URL */
  app.post(
    '/api/v1/publishes',
    {
      schema: {
        body: {
          type: 'object',
          required: ['taskId'],
          additionalProperties: false,
          properties: {
            taskId: { type: 'string', minLength: 1 },
            /** 相对任务目录的产物路径；不填表示任务目录本身 */
            relPath: { type: 'string' },
            slug: { type: 'string', minLength: 2, maxLength: 64 },
            name: { type: 'string', maxLength: 200 },
            ttlSeconds: { type: ['integer', 'null'], minimum: 1 },
            createdBy: { type: ['string', 'null'] },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as {
        taskId: string;
        relPath?: string;
        slug?: string;
        name?: string;
        ttlSeconds?: number | null;
        createdBy?: string | null;
      };
      const record = ctx.publishes.create(body);
      reply.code(201).header('Location', `/api/v1/publishes/${record.id}`);
      return publishView(record, baseUrlOf(req));
    },
  );

  /** 已发布列表 */
  app.get('/api/v1/publishes', async (req) => {
    const base = baseUrlOf(req);
    const items = ctx.publishes.list().map((record) => publishView(record, base));
    return { items, total: items.length, enabled: ctx.publishes.enabled };
  });

  /** 发布详情 */
  app.get('/api/v1/publishes/:publishId', { schema: { params: publishIdParams } }, async (req) => {
    const { publishId } = req.params as { publishId: string };
    return publishView(ctx.publishes.get(publishId), baseUrlOf(req));
  });

  /** 取消发布 */
  app.delete('/api/v1/publishes/:publishId', { schema: { params: publishIdParams } }, async (req) => {
    const { publishId } = req.params as { publishId: string };
    return ctx.publishes.remove(publishId);
  });

  /** 清理过期发布 */
  app.post('/api/v1/publishes/cleanup', async () => ({ removed: ctx.publishes.cleanupExpired() }));

  // ---------------------------------------------------------------- 静态代理
  // 注意：这两个路由不在 /api 下，默认也不校验 API Key（靠不可猜测的 slug 保护；
  // 需要更严的管控时设置 publish.requireApiKey = true）。

  app.get('/published/:slug', (req, reply) => servePublished(req, reply, ctx));
  app.get('/published/:slug/*', (req, reply) => servePublished(req, reply, ctx));
}

function servePublished(req: FastifyRequest, reply: FastifyReply, ctx: AppContext): unknown {
  const params = req.params as { slug: string; '*': string };
  let subPath = params['*'] ?? '';
  try {
    subPath = decodeURIComponent(subPath);
  } catch {
    /* 保持原样，交给越界检查处理 */
  }

  const target = ctx.publishes.resolve(params.slug, subPath);
  ctx.publishes.touch(target.record);

  // 目录：返回一层文件清单（不做递归，避免上万瓦片把响应撑爆）
  if (target.isDirectory) {
    const urlBase = `/published/${target.record.slug}${subPath ? `/${subPath}` : ''}`;
    const listing = listEntries(target.absolutePath, urlBase);
    reply.header('Cache-Control', 'no-cache');
    return {
      type: 'directory',
      name: path.basename(target.absolutePath),
      path: urlBase,
      taskId: target.record.taskId,
      ...listing,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(target.absolutePath);
  } catch {
    throw new AppError('PUBLISH_NOT_FOUND', '文件不存在');
  }

  const name = path.basename(target.absolutePath);
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const query = req.query as { download?: string | boolean } | undefined;
  const forceDownload = query?.download === '1' || query?.download === 'true' || query?.download === true;
  const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");

  reply.header('Content-Type', guessMime(target.absolutePath));
  reply.header('ETag', etag);
  reply.header('Last-Modified', new Date(stat.mtimeMs).toUTCString());
  reply.header('Cache-Control', 'public, max-age=300');
  reply.header('Accept-Ranges', 'bytes');
  reply.header(
    'Content-Disposition',
    `${forceDownload ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  );

  if (req.headers['if-none-match'] === etag) {
    reply.code(304);
    return null;
  }

  const range = parseRangeHeader(req.headers.range, stat.size);
  if (range === 'invalid') {
    reply.code(416).header('Content-Range', `bytes */${stat.size}`);
    return { error: { code: 'RANGE_NOT_SATISFIABLE', message: `Range 超出文件大小（${stat.size} 字节）` } };
  }
  if (range) {
    reply
      .code(206)
      .header('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`)
      .header('Content-Length', String(range.end - range.start + 1));
    return reply.send(fs.createReadStream(target.absolutePath, { start: range.start, end: range.end }));
  }

  reply.header('Content-Length', String(stat.size));
  return reply.send(fs.createReadStream(target.absolutePath));
}

function listEntries(dir: string, urlBase: string, limit = 2000): {
  entries: Array<{ name: string; kind: 'file' | 'directory'; size: number | null; mime: string | null; url: string }>;
  total: number;
  truncated: boolean;
} {
  const dirents = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .sort((a, b) => a.name.localeCompare(b.name));

  const entries = [];
  let truncated = false;
  for (const dirent of dirents) {
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    const isDir = dirent.isDirectory();
    let size: number | null = null;
    if (!isDir) {
      try {
        size = fs.statSync(path.join(dir, dirent.name)).size;
      } catch {
        size = null;
      }
    }
    entries.push({
      name: dirent.name,
      kind: isDir ? ('directory' as const) : ('file' as const),
      size,
      mime: isDir ? null : guessMime(dirent.name),
      url: `${urlBase}/${encodeURIComponent(dirent.name)}`,
    });
  }
  return { entries, total: dirents.length, truncated };
}

/** 只支持单段 bytes=start-end / bytes=start- / bytes=-suffix，够静态文件用 */
function parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const rawStart = match[1] ?? '';
  const rawEnd = match[2] ?? '';
  if (rawStart === '' && rawEnd === '') return 'invalid';

  let start: number;
  let end: number;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid';
  }
  if (size === 0) return 'invalid';
  if (start > end || start >= size) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}
