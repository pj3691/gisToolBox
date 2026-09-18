/**
 * 把流式字节块切成"行"，并按指定编码解码。
 *
 * 两个容易踩的坑这里都处理了：
 *  1. 一个 UTF-8/GBK 汉字可能被拆到两个 chunk 里 —— 用 TextDecoder 的 stream 模式处理；
 *  2. 有的工具输出一行超长内容（比如整张表打一行）—— 超过上限就截断，避免内存被打爆。
 */
export class LineSplitter {
  private readonly decoder: TextDecoder;
  private buffer = '';

  constructor(encoding = 'utf-8', private readonly maxLineLength = 1024 * 1024) {
    try {
      this.decoder = new TextDecoder(encoding);
    } catch {
      this.decoder = new TextDecoder('utf-8');
    }
  }

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  /** 进程结束时调用，吐出最后一行（如果文件末尾没有换行） */
  flush(): string[] {
    this.buffer += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const lines: string[] = [];
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
      index = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > this.maxLineLength) {
      lines.push(`${this.buffer.slice(0, this.maxLineLength)} …[单行超长已截断]`);
      this.buffer = '';
    }
    if (final && this.buffer.length > 0) {
      let line = this.buffer;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
      this.buffer = '';
    }
    return lines;
  }
}
