import type { ServerResponse } from 'node:http';

/** SSE 响应头。注意 X-Accel-Buffering 是为了经过 nginx 反代时不被缓冲 */
export function initSse(res: ServerResponse, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...extraHeaders,
  });
  res.write(': connected\n\n');
}

export function sseSend(res: ServerResponse, event: string, data: unknown, id?: string | number): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = typeof data === 'string' ? data : JSON.stringify(data ?? null);
  let frame = '';
  if (id !== undefined) frame += `id: ${id}\n`;
  frame += `event: ${event}\n`;
  // 多行数据必须逐行加 data: 前缀，否则会被当成两个字段
  for (const line of payload.split('\n')) frame += `data: ${line}\n`;
  frame += '\n';
  res.write(frame);
}

export function sseComment(res: ServerResponse, text: string): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`: ${text}\n\n`);
}
