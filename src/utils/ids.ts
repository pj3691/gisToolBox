import crypto from 'node:crypto';

export function randomHex(length = 6): string {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/**
 * 任务 ID 形如 t_20250101123045_ab12cd
 * 前缀带时间戳，便于人工排查与按时间排序；后缀随机避免同秒冲突；整体可直接当目录名用。
 */
export function newTaskId(date: Date = new Date()): string {
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `t_${stamp}_${randomHex(6)}`;
}
