/**
 * DTool Hub 工具 SDK（Node）
 *
 * 用法（工具脚本 main.mjs）：
 *   import { runMain } from 'dtool-sdk';
 *   runMain(async (ctx) => {
 *     ctx.log('开始处理');
 *     for (let i = 1; i <= 10; i++) {
 *       ctx.progress(i, '处理中');       // 也可以 ctx.progress({current: i, total: 10})
 *       await doSomething();
 *     }
 *     ctx.writeResult({ ok: true });
 *   });
 *
 * 不想用 SDK 也完全可以，直接往 stdout 打 JSON 行即可：
 *   {"type":"progress","percent":50,"stage":"清洗"}
 *
 * 协议定义见 schema/tool-protocol.schema.json
 */
import fs from 'node:fs';
import path from 'node:path';

/** 从命令行解析 --params <file> */
export function parseParamsArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--params' && argv[i + 1]) return argv[i + 1];
    if (typeof arg === 'string' && arg.startsWith('--params=')) return arg.slice('--params='.length);
  }
  return null;
}

/** 参数文件优先级：命令行 > DTOOL_PARAMS_FILE > 当前目录 params.json */
export function resolveParamsFile(argv = process.argv.slice(2)) {
  const fromArgv = parseParamsArg(argv);
  if (fromArgv) return fromArgv;
  if (process.env.DTOOL_PARAMS_FILE) return process.env.DTOOL_PARAMS_FILE;
  const local = path.resolve('params.json');
  return fs.existsSync(local) ? local : null;
}

export function loadParams(argv = process.argv.slice(2)) {
  const file = resolveParamsFile(argv);
  if (!file || !fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  return raw.length > 0 ? JSON.parse(raw) : {};
}

/** 返回 undefined 表示"不上报百分比"（不确定进度，前端显示转圈） */
function clampPercent(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Math.max(0, Math.min(100, num));
}

export class ToolContext {
  constructor(options = {}) {
    this.taskId = options.taskId ?? process.env.DTOOL_TASK_ID ?? null;
    this.toolId = options.toolId ?? process.env.DTOOL_TOOL_ID ?? null;
    this.taskDir = options.taskDir ?? process.env.DTOOL_TASK_DIR ?? process.cwd();
    this.outputDir = options.outputDir ?? process.env.DTOOL_OUTPUT_DIR ?? path.join(this.taskDir, 'output');
    this.params = options.params ?? loadParams(options.argv);
    try {
      fs.mkdirSync(this.outputDir, { recursive: true });
    } catch {
      /* ignore */
    }
  }

  /** 直接发一条协议消息（一般不用手写，下面都有封装） */
  emit(payload) {
    // 用 writeSync 而不是 process.stdout.write：保证进度一写出去就到达后端，不被缓冲
    fs.writeSync(1, `${JSON.stringify(payload)}\n`);
  }

  /**
   * 上报进度，三种写法：
   *   ctx.progress(42)
   *   ctx.progress(42, '清洗', '正在清洗第 3 批')
   *   ctx.progress({ current: 3, total: 10, stage: '清洗' })
   */
  progress(percentOrOptions, stage, message) {
    const payload = { type: 'progress' };
    if (typeof percentOrOptions === 'number') {
      payload.percent = clampPercent(percentOrOptions);
    } else if (percentOrOptions && typeof percentOrOptions === 'object') {
      const { percent, current, total, stage: s, message: m } = percentOrOptions;
      if (percent !== undefined) payload.percent = clampPercent(percent);
      if (current !== undefined) payload.current = Number(current);
      if (total !== undefined) payload.total = Number(total);
      if (s !== undefined) payload.stage = String(s);
      if (m !== undefined) payload.message = String(m);
    }
    if (stage !== undefined) payload.stage = String(stage);
    if (message !== undefined) payload.message = String(message);
    this.emit(payload);
    return this;
  }

  /** 只切换阶段名 */
  stage(name, options = {}) {
    this.progress({ stage: name, ...options });
    return this;
  }

  /** 第 current 步 / 共 total 步 */
  step(current, total, options = {}) {
    this.progress({ current, total, ...options });
    return this;
  }

  log(message, level = 'info') {
    this.emit({ type: 'log', level, message: String(message) });
    return this;
  }

  warn(message) {
    return this.log(message, 'warn');
  }

  error(message) {
    return this.log(message, 'error');
  }

  /** 结构化结果：会原样返回给前端（也可同时写 result.json） */
  result(data) {
    this.emit({ type: 'result', data });
    return this;
  }

  /** 登记产物文件（或目录：传 kind='directory'） */
  artifact(filePath, options = {}) {
    const payload = { type: 'artifact', path: String(filePath) };
    if (options.name) payload.name = options.name;
    if (options.mime) payload.mime = options.mime;
    // kind='directory'：切片/瓦片集这类目录型产物，只登记一条 + 汇总信息
    if (options.kind) payload.kind = String(options.kind);
    if (Number.isInteger(options.fileCount)) payload.fileCount = options.fileCount;
    if (typeof options.size === 'number') payload.size = options.size;
    this.emit(payload);
    return this;
  }

  /** 主动上报业务错误（进程退出码非 0 时后端也会判失败，这里是给前端更准确的原因） */
  fail(message, code = 'TOOL_ERROR', detail) {
    this.emit({ type: 'error', code, message: String(message), detail });
    return this;
  }

  done() {
    this.emit({ type: 'done' });
    return this;
  }

  /** 产物目录下的路径 */
  pathOf(...parts) {
    return path.join(this.outputDir, ...parts);
  }

  /** 写文件到产物目录并自动登记为产物 */
  writeArtifact(name, content) {
    const file = this.pathOf(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    this.artifact(file);
    return file;
  }

  /** 写 output/result.json 并上报结果 */
  writeResult(data) {
    const file = this.pathOf('result.json');
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    this.result(data);
    return file;
  }
}

export function createContext(options = {}) {
  return new ToolContext(options);
}

/**
 * 推荐入口：自动创建上下文，捕获异常并上报，返回非 0 退出码。
 *   runMain(async (ctx) => { ... })
 */
export async function runMain(fn) {
  const ctx = createContext();
  try {
    const result = await fn(ctx, ctx.params);
    ctx.done();
    process.exitCode = Number.isInteger(result) ? result : 0;
    return result;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    ctx.fail(message, (err && err.code) || 'TOOL_ERROR', err && err.stack);
    process.exitCode = 1;
    return undefined;
  }
}
