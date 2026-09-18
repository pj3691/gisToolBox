import type { ValidateFunction } from 'ajv';

export type JsonSchema = Record<string, any>;

export interface ToolUiGroup {
  title: string;
  description?: string;
  fields?: string[];
}

export interface ToolUiConfig {
  order?: string[];
  groups?: ToolUiGroup[];
  widgets?: Record<string, string>;
}

export interface ToolOutputConfig {
  resultFile: string | null;
  collectArtifacts: boolean;
  maxArtifacts: number;
}

/**
 * 工具清单（tool.json）—— 本项目定义的"工具如何描述自己"的格式。
 * 机器可读的 schema 见 schema/tool-manifest.schema.json
 */
export interface ToolManifest {
  id: string;
  name: string;
  runtime: string;
  entry?: string;
  version?: string;
  description?: string;
  category?: string;
  tags?: string[];
  owner?: string;
  hidden?: boolean;
  command?: string[];
  /**
   * 追加参数模板。支持占位符 {entry} {taskDir} {outputDir} {paramsFile} {resultFile} {taskId} {toolDir}
   * 以及参数占位符 {params.字段名}（支持点号取嵌套，如 {params.advanced.retry}）。
   * 数组形式的元素是「可选参数组」：组内任一 {params.x} 未提供则整组省略，例如
   *   ["--max-level", "{params.maxLevel}"]
   */
  args?: Array<string | string[]>;
  passParamsArgs?: boolean;
  workdir?: string;
  env?: Record<string, string>;
  /**
   * 运行时依赖目录：渲染后**前置**到 PATH。
   * 用于 exe 与依赖库（DLL/.so）不在同一目录的情况 —— Windows 加载 DLL 只认
   * exe 所在目录与 PATH，所以共享运行时必须靠这个字段。
   * 支持占位符，例如 ["{toolsDir}/_shared/gdal"]
   */
  pathPrepend?: string[];
  encoding?: string;
  timeoutMs?: number;
  concurrency?: number;
  priority?: number;
  enabled?: boolean;
  params?: JsonSchema;
  ui?: ToolUiConfig;
  output?: Partial<ToolOutputConfig>;
  docs?: string;
}

/** 解析后的工具：清单字段 + 绝对路径 + 归一化默认值 */
export interface ResolvedTool extends ToolManifest {
  dir: string;
  manifestPath: string;
  entryPath: string;
  params: JsonSchema;
  ui: ToolUiConfig;
  output: ToolOutputConfig;
  enabled: boolean;
  hidden: boolean;
  docsPath: string | null;
  /** 编译好的参数校验器（ajv） */
  paramValidator: ValidateFunction;
}

export interface ToolDiagnostic {
  level: 'error' | 'warn';
  file: string;
  toolId?: string;
  message: string;
}
