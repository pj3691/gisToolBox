import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function exists(target: string): boolean {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/**
 * 判断 child 是否等于 parent 或位于 parent 目录内。
 * 用于挡住 ../ 路径穿越，下载产物、读日志都必须先过这一关。
 */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === '') return true;
  if (rel.startsWith('..')) return false;
  return !path.isAbsolute(rel);
}

export function rmrf(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

export interface WalkOptions {
  maxDepth?: number;
  maxFiles?: number;
  skipDirs?: Set<string>;
}

/** 递归列出目录下的普通文件（跳过符号链接与常见噪音目录） */
export function walkFiles(root: string, options: WalkOptions = {}): string[] {
  const maxDepth = options.maxDepth ?? 6;
  const maxFiles = options.maxFiles ?? 500;
  const skipDirs = options.skipDirs ?? new Set(['node_modules', '.git', '__pycache__', '.venv', '.cache']);
  const out: string[] = [];

  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        visit(full, depth + 1);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };

  visit(root, 0);
  return out;
}

export function fileSize(file: string): number | null {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

export interface DirSummary {
  fileCount: number;
  totalSize: number;
  /** 文件数超过统计上限，fileCount/totalSize 是下限 */
  truncated: boolean;
}

/**
 * 统计目录的文件数与总体积。
 * 瓦片集动辄上万文件，这里用上限截断，保证任务结束时的登记成本可控。
 */
export function summarizeDirectory(dir: string, options: { maxFiles?: number } = {}): DirSummary {
  const maxFiles = options.maxFiles ?? 20000;
  const files = walkFiles(dir, { maxFiles: maxFiles + 1, maxDepth: 10 });
  const truncated = files.length > maxFiles;
  const limited = truncated ? files.slice(0, maxFiles) : files;
  let totalSize = 0;
  for (const file of limited) totalSize += fileSize(file) ?? 0;
  return { fileCount: limited.length, totalSize, truncated };
}

/** 读取文件尾部内容（日志 tail 用，避免把几十 MB 的日志整个读进内存） */
export function tailText(file: string, maxBytes = 512 * 1024): { text: string; truncated: boolean; size: number } {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { text: '', truncated: false, size: 0 };
  }
  if (size <= maxBytes) {
    return { text: fs.readFileSync(file, 'utf8'), truncated: false, size };
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, size - maxBytes);
    let text = buffer.toString('utf8');
    const firstNewline = text.indexOf('\n');
    if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    return { text, truncated: true, size };
  } finally {
    fs.closeSync(fd);
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
