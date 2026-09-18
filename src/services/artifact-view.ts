import fs from 'node:fs';
import path from 'node:path';
import type { Artifact, TaskRecord } from '../core/task-store.js';
import { fileSize, isInside } from '../utils/fsx.js';
import { guessMime } from '../utils/mime.js';

/** 产物在接口里的形态：原始记录 + 运行时探测出来的信息（是否存在、下载地址等） */
export interface ArtifactView extends Artifact {
  exists: boolean;
  size: number | null;
  mime: string | null;
  /** 单文件可下载；目录型产物为 null（要访问请用发布接口） */
  downloadUrl: string | null;
  /** 是否可以发布（路径合法且在任务目录内） */
  publishable: boolean;
  note: string;
}

/**
 * 把任务记录里的产物补成给前端用的视图。
 * 产物列表接口与任务详情共用这一份逻辑，避免两处返回的字段不一致。
 */
export function buildArtifactViews(task: TaskRecord): ArtifactView[] {
  return (task.artifacts ?? []).map((artifact) => {
    const absolute = artifact.absolutePath && artifact.absolutePath.length > 0
      ? artifact.absolutePath
      : path.join(task.workDir, artifact.relPath);
    const kind = artifact.kind === 'directory' ? 'directory' : 'file';
    const inside = isInside(task.workDir, absolute);

    if (kind === 'directory') {
      let exists = false;
      try {
        exists = inside && fs.statSync(absolute).isDirectory();
      } catch {
        exists = false;
      }
      return {
        ...artifact,
        kind,
        absolutePath: absolute,
        exists,
        size: artifact.totalSize,
        mime: null,
        fileCount: artifact.fileCount,
        totalSize: artifact.totalSize,
        downloadUrl: null,
        publishable: inside && exists,
        note: exists
          ? '目录型产物（瓦片集等）：调用发布接口可把它代理成一个 URL 目录，供前端/Cesium 直接访问'
          : '目录已不存在',
      };
    }

    const exists = inside && fs.existsSync(absolute);
    const downloadPath = artifact.relPath.split('/').map(encodeURIComponent).join('/');
    return {
      ...artifact,
      kind,
      absolutePath: absolute,
      exists,
      size: exists ? fileSize(absolute) ?? artifact.size : artifact.size,
      mime: artifact.mime ?? guessMime(absolute),
      fileCount: artifact.fileCount ?? 1,
      totalSize: artifact.totalSize ?? artifact.size,
      downloadUrl: `/api/v1/tasks/${task.id}/artifacts/download/${downloadPath}`,
      publishable: inside && exists,
      note: exists ? '文件型产物：可直接下载，或发布成 URL' : '文件已不存在',
    };
  });
}
