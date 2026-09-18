import path from 'node:path';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { ResolvedTool } from '../registry/types.js';

/** 提供给占位符替换与子进程的上下文 */
export interface SpawnContext {
  taskId: string;
  taskDir: string;
  outputDir: string;
  paramsFile: string;
  resultFile: string;
  toolDir: string;
  toolsDir: string;
  entry: string;
}

export type Params = Record<string, unknown>;

const PLACEHOLDER = /\{(entry|taskDir|outputDir|paramsFile|resultFile|taskId|toolDir|toolsDir)\}/g;
/** 参数占位符：{params.input} / {params.advanced.retry}（支持点号取嵌套字段） */
const PARAM_PLACEHOLDER = /\{params\.([A-Za-z0-9_.$]+)\}/g;

function lookupParam(params: Params | undefined, expression: string): unknown {
  if (!params) return undefined;
  let current: unknown = params;
  for (const key of expression.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * 渲染一个参数模板。
 *
 * 返回值约定：
 *   string  → 直接放进命令行（空字符串表示"这个 token 不产生输出"，用于布尔开关）
 *   null    → 模板里引用的参数"没提供"，调用方应省略整个 token（可选参数组则整组省略）
 *
 * 规则：
 *   - {params.x} 未提供 / null / false / 空字符串 → 视为"没提供"
 *   - {params.x} 值为 true（布尔开关，如 --resume）→ 输出空串，只保留同组里的字面量 token
 *   - 数组 → 用逗号连接
 */
export function renderTemplate(template: string, ctx: SpawnContext, params: Params = {}): string | null {
  let missing = false;
  let text = template.replace(PARAM_PLACEHOLDER, (_match, expression: string) => {
    const value = lookupParam(params, expression);
    if (value === undefined || value === null || value === false) {
      missing = true;
      return '';
    }
    if (value === true) return '';
    if (typeof value === 'string' && value.length === 0) {
      missing = true;
      return '';
    }
    if (Array.isArray(value)) return value.join(',');
    return String(value);
  });
  text = text.replace(PLACEHOLDER, (_match, key: keyof SpawnContext) => ctx[key] ?? '');
  return missing ? null : text;
}

/**
 * 展开 args 模板。
 *
 *   "args": ["-i", "{params.input}", "-o", "{outputDir}/terrain",
 *            ["--max-level", "{params.maxLevel}"],      // ← 数组=可选参数组
 *            ["--resume", "{params.resume}"]]
 *
 * 数组形式的元素是"可选参数组"：只要组内有任何一个 {params.x} 没提供，整组都不输出。
 * 这样可选参数既不会传成空值，也不会留下没有取值的悬空开关。
 */
export function expandArgs(rawArgs: Array<string | string[]>, ctx: SpawnContext, params: Params): string[] {
  const out: string[] = [];
  for (const item of rawArgs) {
    if (Array.isArray(item)) {
      const rendered = item.map((part) => renderTemplate(part, ctx, params));
      if (rendered.some((value) => value === null)) continue; // 组内有缺省项 → 整组省略
      out.push(...rendered.filter((value): value is string => typeof value === 'string' && value.length > 0));
    } else {
      const rendered = renderTemplate(item, ctx, params);
      if (rendered === null || rendered.length === 0) continue;
      out.push(rendered);
    }
  }
  return out;
}

/** 兼容旧接口：纯上下文字符串替换（不做参数判断） */
export function substitute(template: string, ctx: SpawnContext): string {
  return template.replace(PLACEHOLDER, (_match, key: keyof SpawnContext) => ctx[key] ?? '');
}

export function substituteRecord(
  record: Record<string, string> | undefined,
  ctx: SpawnContext,
  params: Params = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    out[key] = renderTemplate(value, ctx, params) ?? '';
  }
  return out;
}

/**
 * 组装最终命令行。
 *
 * 规则：
 *  1. 有 command 时以它为准；否则按 runtime 拼：runtime=exe 直接用入口文件，其他用 config.runtimes[runtime].command + argsPrefix + 入口
 *  2. args 里的占位符会被替换（{params.x} 见 expandArgs；数组元素是可选参数组）
 *  3. 默认追加 `--params <参数文件>`；若 args 里已经出现 {paramsFile}，或 passParamsArgs=false，则不追加
 */
export function buildCommand(
  tool: ResolvedTool,
  ctx: SpawnContext,
  config: AppConfig,
  params: Params = {},
): string[] {
  const rawArgs = tool.args ?? [];
  const args = expandArgs(rawArgs as Array<string | string[]>, ctx, params);

  let argv: string[];
  if (tool.command && tool.command.length > 0) {
    argv = expandArgs(tool.command as Array<string | string[]>, ctx, params);
  } else if (tool.runtime === 'exe') {
    argv = [ctx.entry];
  } else if (tool.runtime === 'command') {
    throw new AppError('TOOL_CONFIG_INVALID', `工具 ${tool.id} 的 runtime=command，必须在清单里提供 command 数组`);
  } else {
    const runtime = config.runtimes[tool.runtime];
    if (!runtime || runtime.command.length === 0) {
      throw new AppError('RUNTIME_NOT_CONFIGURED', `未配置运行时 "${tool.runtime}"，请在 config 的 runtimes 中增加`);
    }
    argv = [...runtime.command, ...runtime.argsPrefix, ctx.entry];
  }

  argv.push(...args);

  const usesParamsPlaceholder = rawArgs.some(
    (arg) => (typeof arg === 'string' && arg.includes('{paramsFile}')) ||
      (Array.isArray(arg) && arg.some((part) => part.includes('{paramsFile}'))),
  );
  if (tool.passParamsArgs !== false && !usesParamsPlaceholder) {
    argv.push('--params', ctx.paramsFile);
  }

  if (argv.length === 0 || argv[0].length === 0) {
    throw new AppError('TOOL_CONFIG_INVALID', `工具 ${tool.id} 解析出的命令为空，请检查清单配置`);
  }
  return argv;
}

export function resolveWorkdir(tool: ResolvedTool, ctx: SpawnContext, params: Params = {}): string {
  if (!tool.workdir) return tool.dir;
  return path.resolve(tool.dir, renderTemplate(tool.workdir, ctx, params) ?? '');
}

/**
 * 组装子进程环境变量。
 * 顺序：进程环境 < runtime.env < 工具 env < 语言运行时强制项 < DTOOL_* 契约变量（永远由服务端说了算）
 * 所有工具都会拿到 DTOOL_* 变量，所以即使不解析 --params 也能找到参数文件与产物目录。
 */
export function buildEnv(tool: ResolvedTool, ctx: SpawnContext, config: AppConfig, params: Params = {}): Record<string, string> {
  const root = config.paths.root;
  const sdkPython = path.join(root, 'sdk', 'python');
  const sdkNode = path.join(root, 'sdk', 'node', 'dtool-sdk.mjs');

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }

  const runtime = config.runtimes[tool.runtime];
  Object.assign(env, runtime?.env ?? {});
  Object.assign(env, substituteRecord(tool.env, ctx, params));

  if (tool.runtime === 'python') {
    // 不缓冲才能让进度实时到达；编码固定 UTF-8 避免中文乱码
    env.PYTHONUNBUFFERED = env.PYTHONUNBUFFERED ?? '1';
    env.PYTHONIOENCODING = env.PYTHONIOENCODING ?? 'utf-8';
    env.PYTHONUTF8 = env.PYTHONUTF8 ?? '1';
    // 把 sdk/python 挂到 PYTHONPATH，工具里可以直接 import dtool_sdk
    const existing = env.PYTHONPATH ? env.PYTHONPATH.split(path.delimiter).filter(Boolean) : [];
    if (!existing.includes(sdkPython)) existing.unshift(sdkPython);
    env.PYTHONPATH = existing.join(path.delimiter);
  }

  env.DTOOL_TASK_ID = ctx.taskId;
  env.DTOOL_TOOL_ID = tool.id;
  env.DTOOL_TOOL_DIR = tool.dir;
  env.DTOOL_TASK_DIR = ctx.taskDir;
  env.DTOOL_OUTPUT_DIR = ctx.outputDir;
  env.DTOOL_PARAMS_FILE = ctx.paramsFile;
  env.DTOOL_RESULT_FILE = ctx.resultFile;
  env.DTOOL_SDK_PY = sdkPython;
  env.DTOOL_SDK_NODE = sdkNode;

  // 运行时依赖目录前置到 PATH。
  // 注意 Windows 上环境变量名大小写不敏感，父进程里的键可能叫 Path/PATH，必须先找到真实键名，
  // 否则会出现两个只差大小写的键，spawn 时的行为就不确定了。
  if (tool.pathPrepend && tool.pathPrepend.length > 0) {
    const directories = tool.pathPrepend
      .map((item) => renderTemplate(item, ctx, params))
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .map((value) => path.resolve(value));
    if (directories.length > 0) {
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
      const inherited = env[pathKey] ? env[pathKey].split(path.delimiter).filter(Boolean) : [];
      env[pathKey] = [...directories, ...inherited].join(path.delimiter);
    }
  }

  return env;
}
