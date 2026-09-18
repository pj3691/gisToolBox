import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { PublishRecord, TaskStore } from '../core/task-store.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import { isInside, summarizeDirectory } from '../utils/fsx.js';

export interface PublishInput {
  taskId?: string;
  /** 相对任务目录的产物路径；缺省或 '.' 表示任务目录本身 */
  relPath?: string;
  /** 自定义 URL 标识（不填则随机生成不可猜测的 slug） */
  slug?: string;
  name?: string;
  /** 有效期（秒）；不填用配置默认值，0 或 null 表示永久 */
  ttlSeconds?: number | null;
  createdBy?: string | null;
}

export interface ServingTarget {
  record: PublishRecord;
  /** 请求最终对应的绝对路径 */
  absolutePath: string;
  isDirectory: boolean;
}

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

/** 访问计数节流窗口：瓦片目录一次加载会打几十上百个请求，没必要每个都写库 */
const TOUCH_INTERVAL_MS = 5000;

/**
 * 发布服务：把任务产物（文件或目录）代理成一个 HTTP 地址，
 * 让前端/Cesium 能直接通过 URL 访问，而不是只能下载。
 *
 * 安全模型：发布是**显式动作**，slug 默认随机不可猜测；发布范围严格限制在任务目录内。
 * 内容敏感时请设置 publish.requireApiKey = true（静态路由也会校验 API Key）。
 */
export class PublishService {
  private readonly touchedAt = new Map<string, number>();

  constructor(private readonly deps: { config: AppConfig; store: TaskStore; logger: Logger }) {}

  get enabled(): boolean {
    return this.deps.config.publish.enabled;
  }

  create(input: PublishInput): PublishRecord {
    const { store, config } = this.deps;
    if (!config.publish.enabled) {
      throw new AppError('PUBLISH_DISABLED', '服务端已关闭发布功能（publish.enabled=false）');
    }
    if (!input.taskId) throw new AppError('BAD_REQUEST', '发布必须指定 taskId');

    const task = store.getTask(input.taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', `任务 ${input.taskId} 不存在`);

    const relPath = normalizeRelPath(input.relPath);
    const absolute = path.resolve(task.workDir, relPath);
    if (!isInside(task.workDir, absolute)) {
      throw new AppError('BAD_REQUEST', '发布路径越界：只能发布任务目录内的产物');
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new AppError('ARTIFACT_NOT_FOUND', `路径不存在：${relPath || '.'}`);
    }
    const kind: 'file' | 'directory' = stat.isDirectory() ? 'directory' : 'file';
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new AppError('BAD_REQUEST', '只支持发布普通文件或目录');
    }

    // 统计文件数/体积，用于展示与排查。
    // 注意：**这里不设发布数量上限** —— 切片目录动辄几万到几十万文件，拦下来毫无道理；
    // 而且访问是"按路径 stat 单个文件"，文件数不影响访问性能。
    // 只限制同步遍历的规模（约 13µs/文件），超过上限就把数字标成下限（truncated）。
    const summary =
      kind === 'directory'
        ? summarizeDirectory(absolute, { maxFiles: config.publish.statFileLimit })
        : { fileCount: 1, totalSize: stat.size, truncated: false };
    if (summary.truncated) {
      this.deps.logger.warn(
        { absolutePath: absolute, statFileLimit: config.publish.statFileLimit },
        '目录文件数超过统计上限，发布继续，但文件数/体积为下限',
      );
    }

    const slug = input.slug ? validateSlug(input.slug) : this.uniqueSlug();
    if (store.getPublishBySlug(slug)) {
      throw new AppError('CONFLICT', `标识 ${slug} 已被占用，请换一个`);
    }

    const ttl = input.ttlSeconds === undefined ? config.publish.defaultTtlSeconds : input.ttlSeconds;
    const expiresAt = typeof ttl === 'number' && ttl > 0 ? new Date(Date.now() + ttl * 1000).toISOString() : null;
    const now = new Date().toISOString();

    const record: PublishRecord = {
      id: `p_${crypto.randomBytes(6).toString('hex')}`,
      slug,
      name: input.name ?? (path.basename(absolute) || task.id),
      taskId: task.id,
      relPath: relPath || '.',
      absolutePath: absolute,
      kind,
      fileCount: summary.fileCount,
      totalSize: summary.totalSize,
      truncated: summary.truncated,
      createdAt: now,
      createdBy: input.createdBy ?? null,
      expiresAt,
      hits: 0,
      lastAccessedAt: null,
    };
    store.insertPublish(record);
    this.deps.logger.info(
      { publishId: record.id, slug, taskId: task.id, relPath: record.relPath, kind, fileCount: record.fileCount },
      '产物已发布',
    );
    return record;
  }

  list(): PublishRecord[] {
    return this.deps.store.listPublishes();
  }

  get(publishId: string): PublishRecord {
    const record = this.deps.store.getPublish(publishId);
    if (!record) throw new AppError('PUBLISH_NOT_FOUND', `发布 ${publishId} 不存在`);
    return record;
  }

  remove(publishId: string): { id: string; slug: string } {
    const record = this.get(publishId);
    this.deps.store.deletePublish(publishId);
    this.touchedAt.delete(record.id);
    this.deps.logger.info({ publishId, slug: record.slug }, '发布已取消');
    return { id: record.id, slug: record.slug };
  }

  /** 清理过期发布；返回条数 */
  cleanupExpired(): number {
    const count = this.deps.store.deleteExpiredPublishes(new Date().toISOString());
    if (count > 0) this.deps.logger.info({ count }, '已清理过期发布');
    return count;
  }

  /** 静态路由用：slug + 子路径 → 真实路径；不合法/过期一律 PUBLISH_NOT_FOUND */
  resolve(slug: string, subPath: string | undefined): ServingTarget {
    const record = this.deps.store.getPublishBySlug(slug);
    if (!record) throw new AppError('PUBLISH_NOT_FOUND', `发布不存在：${slug}`);
    if (record.expiresAt && record.expiresAt <= new Date().toISOString()) {
      this.deps.store.deletePublish(record.id);
      throw new AppError('PUBLISH_NOT_FOUND', '该发布已过期');
    }

    const sub = normalizeSubPath(subPath);
    let absolute = record.absolutePath;
    if (record.kind === 'directory') {
      if (sub.length > 0) absolute = path.resolve(record.absolutePath, sub);
      if (!isInside(record.absolutePath, absolute)) {
        throw new AppError('PUBLISH_NOT_FOUND', '路径越界');
      }
    } else if (sub.length > 0) {
      throw new AppError('PUBLISH_NOT_FOUND', '该发布是单个文件，不接受子路径');
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new AppError('PUBLISH_NOT_FOUND', `文件不存在：${sub || record.name}`);
    }
    return { record, absolutePath: absolute, isDirectory: stat.isDirectory() };
  }

  /** 访问计数（节流） */
  touch(record: PublishRecord): void {
    const now = Date.now();
    const last = this.touchedAt.get(record.id) ?? 0;
    if (now - last < TOUCH_INTERVAL_MS) return;
    this.touchedAt.set(record.id, now);
    try {
      this.deps.store.touchPublish(record.id, new Date(now).toISOString());
    } catch {
      /* 计数失败不影响访问 */
    }
    if (this.touchedAt.size > 500) {
      for (const [key, at] of this.touchedAt) {
        if (now - at > TOUCH_INTERVAL_MS * 4) this.touchedAt.delete(key);
      }
    }
  }

  private uniqueSlug(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const slug = crypto.randomBytes(9).toString('base64url');
      if (!this.deps.store.getPublishBySlug(slug)) return slug;
    }
    throw new AppError('INTERNAL', '生成发布标识失败，请重试');
  }
}

function normalizeRelPath(raw: string | undefined): string {
  if (!raw || raw === '.' || raw === './') return '';
  return raw.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
}

function normalizeSubPath(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function validateSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!SLUG_PATTERN.test(trimmed)) {
    throw new AppError('BAD_REQUEST', 'slug 只能包含字母数字与 . _ -，长度 2~64，且以字母数字开头');
  }
  return trimmed;
}
