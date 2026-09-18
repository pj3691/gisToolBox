import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir } from '../utils/fsx.js';

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timeout';

export const TASK_STATUSES: TaskStatus[] = ['queued', 'running', 'succeeded', 'failed', 'canceled', 'timeout'];
export const FINAL_STATUSES: TaskStatus[] = ['succeeded', 'failed', 'canceled', 'timeout'];
export const ACTIVE_STATUSES: TaskStatus[] = ['queued', 'running'];

export function isFinalStatus(status: string): status is TaskStatus {
  return (FINAL_STATUSES as string[]).includes(status);
}

export interface TaskProgress {
  percent: number | null;
  stage: string | null;
  message: string | null;
  current: number | null;
  total: number | null;
  updatedAt: string | null;
}

export interface TaskError {
  code: string;
  message: string;
  detail?: string | null;
}

export interface Artifact {
  name: string;
  /** 相对任务目录的路径，下载接口用它定位文件 */
  relPath: string;
  /** 服务端磁盘上的完整路径（前端"打开所在文件夹"、复制路径等都用它） */
  absolutePath: string;
  mime: string | null;
  size: number | null;
  at: string;
  /** true=工具主动上报，false=结束后自动扫描产物目录得到的 */
  declared: boolean;
  /** file=单文件（可下载）；directory=目录型产物（瓦片集/金字塔等，不可直接下载） */
  kind: 'file' | 'directory';
  /** kind=directory 时的文件数量与总体积（登记时统计一次，避免接口每次遍历） */
  fileCount: number | null;
  totalSize: number | null;
  /** 目录文件数超过统计上限，数字是下限 */
  truncated?: boolean;
}

/** 发布记录：把某个任务产物代理成 HTTP 可访问的 URL */
export interface PublishRecord {
  id: string;
  /** URL 中的标识：/published/{slug}/... */
  slug: string;
  name: string | null;
  taskId: string | null;
  relPath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  fileCount: number;
  totalSize: number;
  /** 文件数超过统计上限：fileCount/totalSize 是下限（发布本身不受影响） */
  truncated: boolean;
  createdAt: string;
  createdBy: string | null;
  /** null = 永久有效 */
  expiresAt: string | null;
  hits: number;
  lastAccessedAt: string | null;
}

export interface TaskRecord {
  id: string;
  toolId: string;
  toolName: string;
  status: TaskStatus;
  priority: number;
  params: unknown;
  progress: TaskProgress;
  result: unknown | null;
  artifacts: Artifact[];
  error: TaskError | null;
  exitCode: number | null;
  pid: number | null;
  attempt: number;
  parentTaskId: string | null;
  createdBy: string | null;
  createdAt: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  workDir: string;
  timeoutMs: number | null;
  cancelRequested: boolean;
}

export interface ProgressPoint {
  at: string;
  percent: number | null;
  stage: string | null;
  message: string | null;
}

export interface TaskQuery {
  status?: TaskStatus[];
  toolId?: string;
  keyword?: string;
  createdFrom?: string;
  createdTo?: string;
  page?: number;
  pageSize?: number;
  order?: 'asc' | 'desc';
}

export interface TaskStats {
  total: number;
  queued: number;
  running: number;
  byStatus: Record<string, number>;
  byTool: Array<{ toolId: string; toolName: string; total: number; running: number; failed: number }>;
  oldestQueuedAt: string | null;
  last24h: { succeeded: number; failed: number; canceled: number; timeout: number };
}

const emptyProgress: TaskProgress = {
  percent: null,
  stage: null,
  message: null,
  current: null,
  total: null,
  updatedAt: null,
};

/** 字段 -> 数据库列。updateTask 只接受这里的字段，避免拼 SQL 出问题 */
const COLUMNS: Record<string, string> = {
  toolId: 'tool_id',
  toolName: 'tool_name',
  status: 'status',
  priority: 'priority',
  params: 'params_json',
  progress: 'progress_json',
  result: 'result_json',
  artifacts: 'artifacts_json',
  error: 'error_json',
  exitCode: 'exit_code',
  pid: 'pid',
  attempt: 'attempt',
  parentTaskId: 'parent_task_id',
  createdBy: 'created_by',
  queuedAt: 'queued_at',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  durationMs: 'duration_ms',
  workDir: 'work_dir',
  timeoutMs: 'timeout_ms',
  cancelRequested: 'cancel_requested',
};

const JSON_FIELDS = new Set(['params', 'progress', 'result', 'artifacts', 'error']);

type SqlValue = string | number | null;

export class TaskStore {
  private db: DatabaseSync;

  constructor(private readonly dbFile: string) {
    ensureDir(path.dirname(dbFile));
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        tool_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        params_json TEXT NOT NULL DEFAULT '{}',
        progress_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        error_json TEXT,
        exit_code INTEGER,
        pid INTEGER,
        attempt INTEGER NOT NULL DEFAULT 1,
        parent_task_id TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        duration_ms INTEGER,
        work_dir TEXT NOT NULL,
        timeout_ms INTEGER,
        cancel_requested INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_tool ON tasks(tool_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, priority DESC, created_at ASC);

      CREATE TABLE IF NOT EXISTS task_progress (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        at TEXT NOT NULL,
        percent REAL,
        stage TEXT,
        message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_progress_task ON task_progress(task_id, seq DESC);

      CREATE TABLE IF NOT EXISTS publishes (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT,
        task_id TEXT,
        rel_path TEXT NOT NULL,
        absolute_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_count INTEGER NOT NULL DEFAULT 0,
        total_size INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        created_by TEXT,
        expires_at TEXT,
        hits INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_publishes_slug ON publishes(slug);
    `);

    // 轻量迁移：老库补齐后加的列（CREATE TABLE IF NOT EXISTS 不会改已存在的表）
    this.ensureColumn('publishes', 'truncated', 'INTEGER NOT NULL DEFAULT 0');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    try {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (columns.some((item) => item.name === column)) return;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch {
      /* 迁移失败不阻塞启动：查询侧都对缺列做了兜底 */
    }
  }

  // ---------------------------------------------------------------- 写

  insertTask(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, tool_id, tool_name, status, priority, params_json, progress_json, result_json,
          artifacts_json, error_json, exit_code, pid, attempt, parent_task_id, created_by,
          created_at, queued_at, started_at, finished_at, updated_at, duration_ms, work_dir,
          timeout_ms, cancel_requested
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        task.id,
        task.toolId,
        task.toolName,
        task.status,
        task.priority,
        JSON.stringify(task.params ?? null),
        JSON.stringify(task.progress ?? emptyProgress),
        task.result === undefined || task.result === null ? null : JSON.stringify(task.result),
        JSON.stringify(task.artifacts ?? []),
        task.error ? JSON.stringify(task.error) : null,
        task.exitCode ?? null,
        task.pid ?? null,
        task.attempt,
        task.parentTaskId ?? null,
        task.createdBy ?? null,
        task.createdAt,
        task.queuedAt,
        task.startedAt ?? null,
        task.finishedAt ?? null,
        task.updatedAt,
        task.durationMs ?? null,
        task.workDir,
        task.timeoutMs ?? null,
        task.cancelRequested ? 1 : 0,
      );
  }

  updateTask(id: string, patch: Partial<TaskRecord> & { updatedAt?: string }): void {
    const sets: string[] = [];
    const values: SqlValue[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'updatedAt' || key === 'id') continue;
      const column = COLUMNS[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      values.push(encodeValue(key, value));
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    values.push(patch.updatedAt ?? new Date().toISOString());
    this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  deleteTask(id: string): boolean {
    this.db.prepare('DELETE FROM task_progress WHERE task_id = ?').run(id);
    const info = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(info.changes ?? 0) > 0;
  }

  /** 服务重启后，把中断时的 queued/running 任务标记为失败；返回受影响条数 */
  markInterrupted(error: TaskError): number {
    const now = new Date().toISOString();
    const info = this.db
      .prepare(
        `UPDATE tasks SET status='failed', error_json=?, finished_at=?, updated_at=?
         WHERE status IN ('queued','running')`,
      )
      .run(JSON.stringify(error), now, now);
    return Number(info.changes ?? 0);
  }

  /** 优雅停机：把正在跑的任务标记为失败 */
  markTasksFailed(ids: string[], error: TaskError): number {
    if (ids.length === 0) return 0;
    const now = new Date().toISOString();
    const statement = this.db.prepare(
      `UPDATE tasks SET status='failed', error_json=?, finished_at=?, updated_at=?, cancel_requested=1
       WHERE id = ? AND status IN ('queued','running')`,
    );
    let changed = 0;
    for (const id of ids) {
      const info = statement.run(JSON.stringify(error), now, now, id);
      changed += Number(info.changes ?? 0);
    }
    return changed;
  }

  addProgressPoint(taskId: string, point: ProgressPoint, keepLimit: number): void {
    this.db
      .prepare('INSERT INTO task_progress (task_id, at, percent, stage, message) VALUES (?,?,?,?,?)')
      .run(taskId, point.at, point.percent ?? null, point.stage ?? null, point.message ?? null);
    if (keepLimit > 0 && Math.random() < 0.05) {
      // 偶发清理，避免进度点无限增长（低频执行，成本可忽略）
      this.db
        .prepare(
          `DELETE FROM task_progress WHERE task_id = ? AND seq NOT IN (
             SELECT seq FROM task_progress WHERE task_id = ? ORDER BY seq DESC LIMIT ?
           )`,
        )
        .run(taskId, taskId, keepLimit);
    }
  }

  // ---------------------------------------------------------------- 读

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  listTasks(query: TaskQuery = {}): { items: TaskRecord[]; total: number; page: number; pageSize: number } {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, query.pageSize ?? 20));
    const where: string[] = [];
    const values: SqlValue[] = [];

    if (query.status && query.status.length > 0) {
      where.push(`status IN (${query.status.map(() => '?').join(',')})`);
      values.push(...query.status);
    }
    if (query.toolId) {
      where.push('tool_id = ?');
      values.push(query.toolId);
    }
    if (query.keyword) {
      where.push('(id LIKE ? OR tool_name LIKE ? OR params_json LIKE ?)');
      const like = `%${query.keyword}%`;
      values.push(like, like, like);
    }
    if (query.createdFrom) {
      where.push('created_at >= ?');
      values.push(query.createdFrom);
    }
    if (query.createdTo) {
      where.push('created_at <= ?');
      values.push(query.createdTo);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM tasks ${whereSql}`).get(...values) as { c: number };
    const total = Number(totalRow?.c ?? 0);

    const order = query.order === 'asc' ? 'ASC' : 'DESC';
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${whereSql} ORDER BY created_at ${order} LIMIT ? OFFSET ?`)
      .all(...values, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;

    return { items: rows.map(mapRow), total, page, pageSize };
  }

  /** 排队中的任务，按优先级与创建时间排序（调度器取候选用） */
  nextQueued(limit = 50): TaskRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE status='queued' ORDER BY priority DESC, created_at ASC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  /** 前面还有多少个排队任务（1 表示下一个就是它） */
  queuePosition(id: string): number | null {
    const task = this.getTask(id);
    if (!task || task.status !== 'queued') return null;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM tasks
         WHERE status='queued' AND id <> ?
           AND (priority > ? OR (priority = ? AND created_at < ?))`,
      )
      .get(id, task.priority, task.priority, task.createdAt) as { c: number };
    return Number(row?.c ?? 0) + 1;
  }

  listProgress(taskId: string, limit = 200): ProgressPoint[] {
    const rows = this.db
      .prepare('SELECT at, percent, stage, message FROM task_progress WHERE task_id = ? ORDER BY seq DESC LIMIT ?')
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows
      .map((row) => ({
        at: String(row.at),
        percent: row.percent === null || row.percent === undefined ? null : Number(row.percent),
        stage: (row.stage as string | null) ?? null,
        message: (row.message as string | null) ?? null,
      }))
      .reverse();
  }

  stats(): TaskStats {
    const byStatusRows = this.db.prepare('SELECT status, COUNT(*) AS c FROM tasks GROUP BY status').all() as Array<{
      status: string;
      c: number;
    }>;
    const byStatus: Record<string, number> = {};
    for (const status of TASK_STATUSES) byStatus[status] = 0;
    for (const row of byStatusRows) byStatus[row.status] = Number(row.c);

    const byToolRows = this.db
      .prepare(
        `SELECT tool_id, tool_name,
                COUNT(*) AS total,
                SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running,
                SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
         FROM tasks GROUP BY tool_id, tool_name ORDER BY total DESC LIMIT 50`,
      )
      .all() as Array<{ tool_id: string; tool_name: string; total: number; running: number; failed: number }>;

    const oldest = this.db
      .prepare(`SELECT created_at FROM tasks WHERE status='queued' ORDER BY created_at ASC LIMIT 1`)
      .get() as { created_at: string } | undefined;

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentRows = this.db
      .prepare(`SELECT status, COUNT(*) AS c FROM tasks WHERE created_at >= ? GROUP BY status`)
      .all(since) as Array<{ status: string; c: number }>;
    const recent: Record<string, number> = {};
    for (const row of recentRows) recent[row.status] = Number(row.c);

    return {
      total: Object.values(byStatus).reduce((sum, value) => sum + value, 0),
      queued: byStatus.queued ?? 0,
      running: byStatus.running ?? 0,
      byStatus,
      byTool: byToolRows.map((row) => ({
        toolId: row.tool_id,
        toolName: row.tool_name,
        total: Number(row.total),
        running: Number(row.running ?? 0),
        failed: Number(row.failed ?? 0),
      })),
      oldestQueuedAt: oldest?.created_at ?? null,
      last24h: {
        succeeded: recent.succeeded ?? 0,
        failed: recent.failed ?? 0,
        canceled: recent.canceled ?? 0,
        timeout: recent.timeout ?? 0,
      },
    };
  }

  /** 清理历史任务进度点 */
  pruneProgress(beforeIso: string): number {
    const info = this.db.prepare('DELETE FROM task_progress WHERE at < ?').run(beforeIso);
    return Number(info.changes ?? 0);
  }

  // ---------------------------------------------------------------- 发布记录

  insertPublish(record: PublishRecord): void {
    this.db
      .prepare(
        `INSERT INTO publishes (id, slug, name, task_id, rel_path, absolute_path, kind,
                                file_count, total_size, truncated, created_at, created_by, expires_at, hits, last_accessed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        record.id,
        record.slug,
        record.name ?? null,
        record.taskId ?? null,
        record.relPath,
        record.absolutePath,
        record.kind,
        record.fileCount,
        record.totalSize,
        record.truncated ? 1 : 0,
        record.createdAt,
        record.createdBy ?? null,
        record.expiresAt ?? null,
        record.hits,
        record.lastAccessedAt ?? null,
      );
  }

  getPublish(id: string): PublishRecord | null {
    const row = this.db.prepare('SELECT * FROM publishes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapPublishRow(row) : null;
  }

  getPublishBySlug(slug: string): PublishRecord | null {
    const row = this.db.prepare('SELECT * FROM publishes WHERE slug = ?').get(slug) as Record<string, unknown> | undefined;
    return row ? mapPublishRow(row) : null;
  }

  listPublishes(): PublishRecord[] {
    const rows = this.db.prepare('SELECT * FROM publishes ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(mapPublishRow);
  }

  deletePublish(id: string): boolean {
    const info = this.db.prepare('DELETE FROM publishes WHERE id = ?').run(id);
    return Number(info.changes ?? 0) > 0;
  }

  /** 清理已过期的发布；返回删除条数 */
  deleteExpiredPublishes(nowIso: string): number {
    const info = this.db
      .prepare('DELETE FROM publishes WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .run(nowIso);
    return Number(info.changes ?? 0);
  }

  /** 静态路由命中时累加访问计数（调用方需自行节流） */
  touchPublish(id: string, at: string): void {
    this.db.prepare('UPDATE publishes SET hits = hits + 1, last_accessed_at = ? WHERE id = ?').run(at, id);
  }

  /** 发布时刷新一次统计（目录内容可能变了） */
  updatePublishStats(id: string, stats: { fileCount: number; totalSize: number }): void {
    this.db
      .prepare('UPDATE publishes SET file_count = ?, total_size = ? WHERE id = ?')
      .run(stats.fileCount, stats.totalSize, id);
  }

  vacuum(): void {
    this.db.exec('VACUUM;');
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- 内部工具

function encodeValue(key: string, value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (key === 'cancelRequested') return value ? 1 : 0;
  if (JSON_FIELDS.has(key)) return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return JSON.stringify(value);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/** 兼容升级前写入的历史记录（没有 kind/absolutePath 字段） */
function normalizeArtifact(artifact: Artifact, workDir: string): Artifact {
  if (!artifact || typeof artifact !== 'object') return artifact;
  const kind = artifact.kind === 'directory' ? 'directory' : 'file';
  return {
    ...artifact,
    kind,
    fileCount: artifact.fileCount ?? (kind === 'file' ? 1 : null),
    totalSize: artifact.totalSize ?? artifact.size ?? null,
    absolutePath: artifact.absolutePath ?? (workDir ? path.join(workDir, artifact.relPath) : artifact.relPath),
  };
}

function mapPublishRow(row: Record<string, unknown>): PublishRecord {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: (row.name as string | null) ?? null,
    taskId: (row.task_id as string | null) ?? null,
    relPath: String(row.rel_path),
    absolutePath: String(row.absolute_path),
    kind: row.kind === 'directory' ? 'directory' : 'file',
    fileCount: Number(row.file_count ?? 0),
    totalSize: Number(row.total_size ?? 0),
    truncated: Number(row.truncated ?? 0) === 1,
    createdAt: String(row.created_at),
    createdBy: (row.created_by as string | null) ?? null,
    expiresAt: (row.expires_at as string | null) ?? null,
    hits: Number(row.hits ?? 0),
    lastAccessedAt: (row.last_accessed_at as string | null) ?? null,
  };
}

function mapRow(row: Record<string, unknown>): TaskRecord {
  const progress = parseJson<TaskProgress>(row.progress_json, emptyProgress);
  const workDir = String(row.work_dir);
  return {
    id: String(row.id),
    toolId: String(row.tool_id),
    toolName: String(row.tool_name),
    status: row.status as TaskStatus,
    priority: Number(row.priority ?? 0),
    params: parseJson<unknown>(row.params_json, {}),
    progress: { ...emptyProgress, ...progress },
    result: parseJson<unknown>(row.result_json, null),
    artifacts: parseJson<Artifact[]>(row.artifacts_json, []).map((artifact) => normalizeArtifact(artifact, workDir)),
    error: parseJson<TaskError | null>(row.error_json, null),
    exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
    attempt: Number(row.attempt ?? 1),
    parentTaskId: (row.parent_task_id as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: String(row.created_at),
    queuedAt: String(row.queued_at),
    startedAt: (row.started_at as string | null) ?? null,
    finishedAt: (row.finished_at as string | null) ?? null,
    updatedAt: String(row.updated_at),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    workDir: String(row.work_dir),
    timeoutMs: row.timeout_ms === null || row.timeout_ms === undefined ? null : Number(row.timeout_ms),
    cancelRequested: Number(row.cancel_requested ?? 0) === 1,
  };
}
