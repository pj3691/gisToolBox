import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 运行时定义：某种工具用哪个命令去跑 */
export interface RuntimeSpec {
  /** 命令前缀，例如 ["uv","run","python"] 或 ["node"]；runtime=exe 时留空 */
  command: string[];
  /** 追加在命令前缀与入口之间，例如 python 的 ["-u"] */
  argsPrefix: string[];
  /** 追加环境变量 */
  env: Record<string, string>;
}

export interface AppConfig {
  server: {
    host: string;
    port: number;
    bodyLimit: number;
    apiKey: string | null;
    cors: { enabled: boolean; origins: string[] };
  };
  paths: {
    root: string;
    configDir: string;
    toolsDir: string;
    dataDir: string;
    schemaDir: string;
    tasksDir: string;
    dbFile: string;
  };
  queue: {
    maxConcurrent: number;
    defaultToolConcurrency: number;
  };
  task: {
    defaultTimeoutMs: number;
    maxTimeoutMs: number;
    maxParamsBytes: number;
    maxLogFileBytes: number;
    logTailDefault: number;
    logTailMax: number;
    progressHistoryLimit: number;
  };
  publish: {
    /** 是否允许发布产物为 HTTP 地址 */
    enabled: boolean;
    /** 发布默认有效期（秒）；null = 永久有效 */
    defaultTtlSeconds: number | null;
    /** 静态发布路由是否也要校验 API Key（默认 false：靠不可猜测的 slug 保护） */
    requireApiKey: boolean;
    /**
     * 发布时统计文件数的上限（**不是发布数量的硬限制**）。
     * 超过上限只会把 fileCount/totalSize 标成下限（truncated=true），发布照常成功。
     * 统计是同步遍历（约 13µs/文件），调大会增加发布请求耗时。
     */
    statFileLimit: number;
  };
  runtimes: Record<string, RuntimeSpec>;
  logging: { level: string };
  registry: { watch: boolean; reloadDebounceMs: number };
  /** 实际生效的配置文件列表（排查用） */
  sourceFiles: string[];
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 从当前文件向上找 package.json，得到项目根目录（dist/ 与 src/ 下都能正确定位） */
export function projectRoot(): string {
  let dir = HERE;
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return HERE;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深合并：对象递归合并，数组与标量直接覆盖 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base;
  if (!isPlainObject(base)) return patch as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] = isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return out as T;
}

function defaults(root: string, configDir: string): AppConfig {
  return {
    server: {
      host: '127.0.0.1',
      port: 8787,
      bodyLimit: 4 * 1024 * 1024,
      apiKey: null,
      cors: { enabled: true, origins: ['*'] },
    },
    paths: {
      root,
      configDir,
      toolsDir: path.join(root, 'tools'),
      dataDir: path.join(root, 'data'),
      schemaDir: path.join(root, 'schema'),
      tasksDir: path.join(root, 'data', 'tasks'),
      dbFile: path.join(root, 'data', 'dtool.db'),
    },
    queue: { maxConcurrent: 4, defaultToolConcurrency: 2 },
    task: {
      defaultTimeoutMs: 30 * 60 * 1000,
      maxTimeoutMs: 24 * 60 * 60 * 1000,
      maxParamsBytes: 1024 * 1024,
      maxLogFileBytes: 20 * 1024 * 1024,
      logTailDefault: 200,
      logTailMax: 2000,
      progressHistoryLimit: 500,
    },
    publish: {
      enabled: true,
      defaultTtlSeconds: null,
      requireApiKey: false,
      statFileLimit: 50000,
    },
    runtimes: {
      python: { command: ['uv', 'run', 'python'], argsPrefix: ['-u'], env: {} },
      node: { command: ['node'], argsPrefix: [], env: {} },
      exe: { command: [], argsPrefix: [], env: {} },
      command: { command: [], argsPrefix: [], env: {} },
    },
    logging: { level: 'info' },
    registry: { watch: true, reloadDebounceMs: 300 },
    sourceFiles: [],
  };
}

function splitCommand(value: string): string[] {
  return value.trim().split(/\s+/).filter((part) => part.length > 0);
}

function toInt(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) ? num : fallback;
}

function readJsonIfExists(file: string): unknown {
  if (!fs.existsSync(file)) return undefined;
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置文件解析失败：${file}\n${(err as Error).message}`);
  }
}

interface CliOptions {
  host?: string;
  port?: number;
  toolsDir?: string;
  dataDir?: string;
  configDir?: string;
  logLevel?: string;
  maxConcurrent?: number;
  watch?: boolean;
}

function parseArgv(argv: string[]): CliOptions {
  const out: CliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const key = (eq >= 0 ? arg.slice(2, eq) : arg.slice(2)).trim();
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const next = inlineValue ?? argv[i + 1];
    const takeValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      if (next && !next.startsWith('--')) {
        i += 1;
        return next;
      }
      return undefined;
    };
    switch (key) {
      case 'host': out.host = takeValue(); break;
      case 'port': out.port = toInt(takeValue(), Number.NaN); break;
      case 'tools-dir': out.toolsDir = takeValue(); break;
      case 'data-dir': out.dataDir = takeValue(); break;
      case 'config-dir': out.configDir = takeValue(); break;
      case 'log-level': out.logLevel = takeValue(); break;
      case 'max-concurrent': out.maxConcurrent = toInt(takeValue(), Number.NaN); break;
      case 'watch': out.watch = true; break;
      case 'no-watch': out.watch = false; break;
      default: break;
    }
  }
  return out;
}

export interface LoadConfigOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * 配置优先级（后面覆盖前面）：
 *   内置默认值 < config/default.json < config/local.json < 环境变量 DTOOL_* < 命令行参数
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const cli = parseArgv(argv);
  const root = projectRoot();
  const configDir = path.resolve(cli.configDir ?? env.DTOOL_CONFIG_DIR ?? path.join(root, 'config'));

  let config = defaults(root, configDir);
  const sourceFiles: string[] = [];

  for (const name of ['default.json', 'local.json']) {
    const file = path.join(configDir, name);
    const parsed = readJsonIfExists(file);
    if (parsed !== undefined) {
      config = deepMerge(config, parsed);
      sourceFiles.push(file);
    }
  }

  // ---- 环境变量 ----
  if (env.DTOOL_HOST) config.server.host = env.DTOOL_HOST;
  if (env.DTOOL_PORT) config.server.port = toInt(env.DTOOL_PORT, config.server.port);
  if (env.DTOOL_BODY_LIMIT) config.server.bodyLimit = toInt(env.DTOOL_BODY_LIMIT, config.server.bodyLimit);
  if (env.DTOOL_API_KEY !== undefined) config.server.apiKey = env.DTOOL_API_KEY.length > 0 ? env.DTOOL_API_KEY : null;
  if (env.DTOOL_CORS_ORIGINS) {
    const origins = env.DTOOL_CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
    config.server.cors.origins = origins.length > 0 ? origins : ['*'];
  }
  if (env.DTOOL_TOOLS_DIR) config.paths.toolsDir = env.DTOOL_TOOLS_DIR;
  if (env.DTOOL_DATA_DIR) config.paths.dataDir = env.DTOOL_DATA_DIR;
  if (env.DTOOL_SCHEMA_DIR) config.paths.schemaDir = env.DTOOL_SCHEMA_DIR;
  if (env.DTOOL_MAX_CONCURRENT) config.queue.maxConcurrent = toInt(env.DTOOL_MAX_CONCURRENT, config.queue.maxConcurrent);
  if (env.DTOOL_DEFAULT_TOOL_CONCURRENCY) {
    config.queue.defaultToolConcurrency = toInt(env.DTOOL_DEFAULT_TOOL_CONCURRENCY, config.queue.defaultToolConcurrency);
  }
  if (env.DTOOL_DEFAULT_TIMEOUT_MS) config.task.defaultTimeoutMs = toInt(env.DTOOL_DEFAULT_TIMEOUT_MS, config.task.defaultTimeoutMs);
  if (env.DTOOL_MAX_PARAMS_BYTES) config.task.maxParamsBytes = toInt(env.DTOOL_MAX_PARAMS_BYTES, config.task.maxParamsBytes);
  if (env.DTOOL_PUBLISH_ENABLED !== undefined) {
    config.publish.enabled = env.DTOOL_PUBLISH_ENABLED !== '0' && env.DTOOL_PUBLISH_ENABLED !== 'false';
  }
  if (env.DTOOL_PUBLISH_REQUIRE_API_KEY !== undefined) {
    config.publish.requireApiKey = env.DTOOL_PUBLISH_REQUIRE_API_KEY === '1' || env.DTOOL_PUBLISH_REQUIRE_API_KEY === 'true';
  }
  if (env.DTOOL_PUBLISH_TTL_SECONDS) {
    const ttl = toInt(env.DTOOL_PUBLISH_TTL_SECONDS, 0);
    config.publish.defaultTtlSeconds = ttl > 0 ? ttl : null;
  }
  if (env.DTOOL_PUBLISH_STAT_FILE_LIMIT) {
    config.publish.statFileLimit = toInt(env.DTOOL_PUBLISH_STAT_FILE_LIMIT, config.publish.statFileLimit);
  } else if (env.DTOOL_PUBLISH_MAX_FILES) {
    // 兼容旧环境变量名
    config.publish.statFileLimit = toInt(env.DTOOL_PUBLISH_MAX_FILES, config.publish.statFileLimit);
  }
  if (env.DTOOL_LOG_LEVEL) config.logging.level = env.DTOOL_LOG_LEVEL;
  if (env.DTOOL_WATCH_TOOLS !== undefined) config.registry.watch = env.DTOOL_WATCH_TOOLS !== '0' && env.DTOOL_WATCH_TOOLS !== 'false';
  if (env.DTOOL_PYTHON) config.runtimes.python = { ...config.runtimes.python, command: splitCommand(env.DTOOL_PYTHON) };
  if (env.DTOOL_NODE) config.runtimes.node = { ...config.runtimes.node, command: splitCommand(env.DTOOL_NODE) };

  // ---- 命令行 ----
  if (cli.host) config.server.host = cli.host;
  if (cli.port !== undefined && Number.isFinite(cli.port)) config.server.port = cli.port;
  if (cli.toolsDir) config.paths.toolsDir = cli.toolsDir;
  if (cli.dataDir) config.paths.dataDir = cli.dataDir;
  if (cli.logLevel) config.logging.level = cli.logLevel;
  if (cli.maxConcurrent !== undefined && Number.isFinite(cli.maxConcurrent)) config.queue.maxConcurrent = cli.maxConcurrent;
  if (cli.watch !== undefined) config.registry.watch = cli.watch;

  // ---- 路径归一化 ----
  config.paths.root = root;
  config.paths.configDir = configDir;
  config.paths.toolsDir = path.resolve(root, config.paths.toolsDir);
  config.paths.dataDir = path.resolve(root, config.paths.dataDir);
  config.paths.schemaDir = path.resolve(root, config.paths.schemaDir);
  config.paths.tasksDir = path.join(config.paths.dataDir, 'tasks');
  config.paths.dbFile = path.join(config.paths.dataDir, 'dtool.db');

  // ---- 兜底校正 ----
  config.queue.maxConcurrent = Math.max(1, config.queue.maxConcurrent);
  config.queue.defaultToolConcurrency = Math.max(1, config.queue.defaultToolConcurrency);
  config.task.defaultTimeoutMs = Math.max(1000, config.task.defaultTimeoutMs);
  config.task.maxTimeoutMs = Math.max(config.task.defaultTimeoutMs, config.task.maxTimeoutMs);
  config.server.port = Math.max(0, config.server.port);
  config.sourceFiles = sourceFiles;

  return config;
}

/** 启动时打印用：把敏感字段摘掉 */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    server: { ...config.server, apiKey: config.server.apiKey ? '***' : null },
    paths: config.paths,
    queue: config.queue,
    task: config.task,
    publish: config.publish,
    runtimes: config.runtimes,
    logging: config.logging,
    registry: config.registry,
    sourceFiles: config.sourceFiles,
  };
}
