import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ValidateFunction } from 'ajv';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { JsonSchema, ResolvedTool, ToolDiagnostic, ToolManifest } from './types.js';

// ajv / ajv-formats 是 CJS 包，类型声明却是 ESM 风格（export default），
// 在 NodeNext 下 `import Ajv from 'ajv'` 会被 TS 当成命名空间对象。这里走 createRequire，
// 运行时拿到的一定是构造函数，类型用 import() 形式精确对齐。
const require = createRequire(import.meta.url);
const Ajv: typeof import('ajv').Ajv = require('ajv');
const addFormats: typeof import('ajv-formats').default = require('ajv-formats');

const MANIFEST_FILENAMES = ['tool.json', 'index.tool.json'];

/**
 * 工具注册中心：扫描工具目录 -> 校验 tool.json -> 编译参数 Schema。
 * 工具目录改动后（可选）自动重新扫描；也可以调 POST /api/v1/system/tools/reload 手动刷新。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ResolvedTool>();
  private diagnostics: ToolDiagnostic[] = [];
  private ajv: InstanceType<typeof Ajv>;
  private manifestValidator: ValidateFunction | null = null;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastLoadedAt: string | null = null;

  constructor(private readonly config: AppConfig, private readonly logger: Logger) {
    this.ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true, coerceTypes: false });
    addFormats(this.ajv);
    this.manifestValidator = this.compileManifestSchema();
  }

  // ---------------------------------------------------------------- 加载

  /** 全量重新扫描，返回本次结果 */
  load(): { count: number; diagnostics: ToolDiagnostic[] } {
    this.tools.clear();
    this.diagnostics = [];
    const toolsDir = this.config.paths.toolsDir;

    if (!fs.existsSync(toolsDir)) {
      this.diagnostics.push({
        level: 'error',
        file: toolsDir,
        message: '工具目录不存在，请检查 paths.toolsDir 或环境变量 DTOOL_TOOLS_DIR',
      });
      this.logger.error({ toolsDir }, '工具目录不存在');
      return this.result();
    }

    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(toolsDir, { withFileTypes: true });
    } catch (err) {
      this.diagnostics.push({ level: 'error', file: toolsDir, message: `工具目录读取失败：${(err as Error).message}` });
      return this.result();
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(toolsDir, entry.name);
      if (entry.isDirectory()) {
        const manifestPath = this.findManifest(full);
        if (manifestPath) this.loadManifest(manifestPath);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.tool.json')) {
        this.loadManifest(full);
      }
    }

    this.lastLoadedAt = new Date().toISOString();
    this.logger.info(
      { count: this.tools.size, errors: this.diagnostics.filter((d) => d.level === 'error').length },
      '工具注册表加载完成',
    );
    return this.result();
  }

  private findManifest(dir: string): string | null {
    for (const name of MANIFEST_FILENAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    // 兜底：目录下唯一的 *.tool.json
    try {
      const found = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.tool.json'))
        .map((e) => path.join(dir, e.name));
      if (found.length === 1) return found[0];
    } catch {
      /* ignore */
    }
    return null;
  }

  private loadManifest(manifestPath: string): void {
    const dir = path.dirname(manifestPath);
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      this.diagnostics.push({ level: 'error', file: manifestPath, message: `JSON 解析失败：${(err as Error).message}` });
      return;
    }

    if (this.manifestValidator && !this.manifestValidator(raw)) {
      const message = (this.manifestValidator.errors ?? [])
        .map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim())
        .join('; ');
      this.diagnostics.push({ level: 'error', file: manifestPath, message: `清单格式不合法：${message}` });
      return;
    }

    const manifest = raw as ToolManifest;
    if (this.tools.has(manifest.id)) {
      this.diagnostics.push({
        level: 'error',
        file: manifestPath,
        toolId: manifest.id,
        message: `工具 ID 重复：${manifest.id} 已被 ${this.tools.get(manifest.id)?.manifestPath} 使用`,
      });
      return;
    }

    const runtime = manifest.runtime;
    const hasCustomCommand = Array.isArray(manifest.command) && manifest.command.length > 0;
    if (!hasCustomCommand && runtime !== 'command' && !this.config.runtimes[runtime]) {
      this.diagnostics.push({
        level: 'error',
        file: manifestPath,
        toolId: manifest.id,
        message: `未配置名为 "${runtime}" 的运行时，请在 config 的 runtimes 中增加，或在清单里直接写 command`,
      });
      return;
    }

    const entryPath = manifest.entry
      ? path.isAbsolute(manifest.entry)
        ? manifest.entry
        : path.resolve(dir, manifest.entry)
      : '';
    if (entryPath && !fs.existsSync(entryPath)) {
      this.diagnostics.push({
        level: 'error',
        file: manifestPath,
        toolId: manifest.id,
        message: `入口文件不存在：${entryPath}`,
      });
      return;
    }

    const paramsSchema = (manifest.params ?? { type: 'object', properties: {} }) as JsonSchema;
    let paramValidator: ValidateFunction;
    try {
      paramValidator = this.compileParams(paramsSchema);
    } catch (err) {
      this.diagnostics.push({
        level: 'error',
        file: manifestPath,
        toolId: manifest.id,
        message: `参数 Schema 无法编译：${(err as Error).message}`,
      });
      return;
    }

    const docsPath = manifest.docs ? path.resolve(dir, manifest.docs) : null;
    if (docsPath && !fs.existsSync(docsPath)) {
      this.diagnostics.push({ level: 'warn', file: manifestPath, toolId: manifest.id, message: `说明文档不存在：${docsPath}` });
    }

    // ui.order / ui.groups 里引用了不存在的字段时给出提示，便于工具作者自查
    const propertyNames = new Set(Object.keys((paramsSchema.properties as Record<string, unknown>) ?? {}));
    for (const field of manifest.ui?.order ?? []) {
      if (!propertyNames.has(field)) {
        this.diagnostics.push({ level: 'warn', file: manifestPath, toolId: manifest.id, message: `ui.order 中的字段 "${field}" 不在 params.properties 中` });
      }
    }
    for (const group of manifest.ui?.groups ?? []) {
      for (const field of group.fields ?? []) {
        if (!propertyNames.has(field)) {
          this.diagnostics.push({ level: 'warn', file: manifestPath, toolId: manifest.id, message: `ui.groups["${group.title}"] 中的字段 "${field}" 不在 params.properties 中` });
        }
      }
    }

    // 命令行模板静态检查：顶层（非可选参数组）里的 {params.x} 若引用了非必填参数，
    // 一旦该参数没提供，这个 token 会被省略，前面就留下一个没有取值的悬空开关
    const requiredNames = new Set<string>((paramsSchema.required as string[]) ?? []);
    for (const item of (manifest.args ?? []) as Array<string | string[]>) {
      if (Array.isArray(item)) continue; // 可选参数组本就是干这个的
      if (!/^--?[A-Za-z]/.test(item)) continue;
      const index = (manifest.args as Array<string | string[]>).indexOf(item);
      const next = (manifest.args as Array<string | string[]>)[index + 1];
      if (typeof next !== 'string') continue;
      const referenced = [...next.matchAll(/\{params\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
      for (const name of referenced) {
        if (!requiredNames.has(name)) {
          this.diagnostics.push({
            level: 'warn',
            file: manifestPath,
            toolId: manifest.id,
            message: `args 里 "${item} ${next}" 引用了非必填参数 "${name}"，该参数缺省时会变成没有取值的悬空开关；请改写成可选参数组 ["${item}", "${next}"]`,
          });
        }
      }
    }

    const tool: ResolvedTool = {
      ...manifest,
      dir,
      manifestPath,
      entryPath,
      params: paramsSchema,
      ui: manifest.ui ?? {},
      output: {
        resultFile: manifest.output?.resultFile === undefined ? 'result.json' : manifest.output.resultFile,
        collectArtifacts: manifest.output?.collectArtifacts ?? true,
        maxArtifacts: manifest.output?.maxArtifacts ?? 200,
      },
      enabled: manifest.enabled ?? true,
      hidden: manifest.hidden ?? false,
      docsPath: docsPath ?? null,
      paramValidator,
    };

    this.tools.set(tool.id, tool);
  }

  /** 编译工具自带的参数 Schema；丢掉 $id/$schema 避免多个工具之间互相冲突 */
  private compileParams(schema: JsonSchema): ValidateFunction {
    const copy: JsonSchema = { ...schema };
    delete copy.$id;
    delete copy.$schema;
    return this.ajv.compile(copy);
  }

  private compileManifestSchema(): ValidateFunction | null {
    const file = path.join(this.config.paths.schemaDir, 'tool-manifest.schema.json');
    try {
      const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
      return this.ajv.compile(schema);
    } catch (err) {
      this.logger.warn({ file, err: (err as Error).message }, '工具清单 Schema 加载失败，本次跳过清单结构校验');
      return null;
    }
  }

  private result(): { count: number; diagnostics: ToolDiagnostic[] } {
    return { count: this.tools.size, diagnostics: [...this.diagnostics] };
  }

  // ---------------------------------------------------------------- 查询

  get(toolId: string): ResolvedTool | undefined {
    return this.tools.get(toolId);
  }

  list(options: { includeHidden?: boolean } = {}): ResolvedTool[] {
    const all = [...this.tools.values()];
    const filtered = options.includeHidden ? all : all.filter((tool) => !tool.hidden);
    return filtered.sort((a, b) => a.id.localeCompare(b.id));
  }

  get size(): number {
    return this.tools.size;
  }

  getDiagnostics(): ToolDiagnostic[] {
    return [...this.diagnostics];
  }

  getLastLoadedAt(): string | null {
    return this.lastLoadedAt;
  }

  // ---------------------------------------------------------------- 热更新

  startWatching(): void {
    if (!this.config.registry.watch || this.watcher) return;
    const toolsDir = this.config.paths.toolsDir;
    if (!fs.existsSync(toolsDir)) return;
    try {
      this.watcher = fs.watch(toolsDir, { recursive: true }, () => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => this.load(), this.config.registry.reloadDebounceMs);
      });
      this.watcher.on('error', (err) => {
        this.logger.warn({ err: err.message }, '工具目录监听失败，已停止自动重载（可手动调用 reload 接口）');
        this.stopWatching();
      });
      this.logger.info({ toolsDir }, '已开启工具目录监听（改动 tool.json 会自动生效）');
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, '无法监听工具目录，跳过自动重载');
    }
  }

  stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }
}
