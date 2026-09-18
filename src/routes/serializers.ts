import { buildCommand, type SpawnContext } from '../core/command-builder.js';
import type { AppConfig } from '../config.js';
import type { TaskRecord } from '../core/task-store.js';
import type { ResolvedTool } from '../registry/types.js';
import { buildArtifactViews } from '../services/artifact-view.js';
import { extensionsOf } from '../utils/params.js';

/** 任务对象序列化：补上前端常用的派生字段，产物用统一视图（含完整路径/下载地址/可发布标记） */
export function serializeTask(task: TaskRecord): Record<string, unknown> {
  const elapsedMs =
    task.status === 'running' && task.startedAt
      ? Math.max(0, Date.now() - new Date(task.startedAt).getTime())
      : task.durationMs;
  return {
    ...task,
    artifacts: buildArtifactViews(task),
    elapsedMs,
    artifactCount: task.artifacts.length,
  };
}

/** 列表用的精简版：参数与结果可能很大，列表里不带；产物只留数量（避免每行都去 stat 文件） */
export function serializeTaskSummary(task: TaskRecord): Record<string, unknown> {
  const { params: _params, result: _result, ...rest } = task;
  const elapsedMs =
    task.status === 'running' && task.startedAt
      ? Math.max(0, Date.now() - new Date(task.startedAt).getTime())
      : task.durationMs;
  return {
    ...rest,
    params: undefined,
    result: null,
    elapsedMs,
    artifactCount: task.artifacts.length,
    paramsPreview: previewParams(task.params),
  };
}

function previewParams(params: unknown): string | null {
  if (params === null || params === undefined) return null;
  try {
    const raw = JSON.stringify(params);
    return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
  } catch {
    return null;
  }
}


/** 工具列表项：轻量，不含完整参数 Schema */
export function toolSummary(tool: ResolvedTool): Record<string, unknown> {
  const properties = (tool.params.properties as Record<string, unknown>) ?? {};
  const required = (tool.params.required as string[]) ?? [];
  return {
    id: tool.id,
    name: tool.name,
    version: tool.version ?? null,
    description: tool.description ?? null,
    category: tool.category ?? null,
    tags: tool.tags ?? [],
    owner: tool.owner ?? null,
    runtime: tool.runtime,
    enabled: tool.enabled,
    hidden: tool.hidden,
    concurrency: tool.concurrency ?? null,
    timeoutMs: tool.timeoutMs ?? null,
    priority: tool.priority ?? null,
    paramCount: Object.keys(properties).length,
    requiredParams: required,
    hasDocs: !!tool.docsPath,
  };
}

/** 工具详情：含参数 Schema、默认值、示例与"实际会执行的命令"预览 */
export function toolDetail(tool: ResolvedTool, config: AppConfig): Record<string, unknown> {
  return {
    ...toolSummary(tool),
    params: tool.params,
    ui: tool.ui,
    defaults: collectDefaults(tool),
    example: buildExampleParams(tool),
    output: tool.output,
    entry: tool.entryPath,
    command: tool.command ?? null,
    args: tool.args ?? [],
    passParamsArgs: tool.passParamsArgs ?? true,
    workdir: tool.workdir ?? null,
    envKeys: Object.keys(tool.env ?? {}),
    pathPrepend: tool.pathPrepend ?? [],
    encoding: tool.encoding ?? 'utf8',
    manifestPath: tool.manifestPath,
    toolDir: tool.dir,
    commandPreview: commandPreview(tool, config),
  };
}

/** 参数查询接口的返回值：给前端表单渲染用 */
export function toolParams(tool: ResolvedTool, config: AppConfig): Record<string, unknown> {
  const properties = (tool.params.properties as Record<string, any>) ?? {};
  const required = new Set<string>((tool.params.required as string[]) ?? []);
  const order = tool.ui.order && tool.ui.order.length > 0 ? tool.ui.order : Object.keys(properties);
  const groupOf = new Map<string, string>();
  for (const group of tool.ui.groups ?? []) {
    for (const field of group.fields ?? []) groupOf.set(field, group.title);
  }

  const fields = order
    .filter((name) => properties[name])
    .map((name) => {
      const schema = properties[name];
      // 文件类参数：把可接受的扩展名一并给前端（文件选择框过滤 + 提交前预校验）
      const extensions = extensionsOf(schema);
      return {
        name,
        title: schema.title ?? name,
        description: schema.description ?? null,
        type: Array.isArray(schema.type) ? schema.type[0] : (schema.type ?? null),
        format: schema.format ?? null,
        widget: tool.ui.widgets?.[name] ?? schema['x-widget'] ?? null,
        unit: schema['x-unit'] ?? null,
        required: required.has(name),
        default: schema.default ?? null,
        enum: schema.enum ?? null,
        enumNames: schema['x-enumNames'] ?? null,
        minimum: schema.minimum ?? null,
        maximum: schema.maximum ?? null,
        minLength: schema.minLength ?? null,
        maxLength: schema.maxLength ?? null,
        pattern: schema.pattern ?? null,
        rows: schema['x-rows'] ?? null,
        hidden: schema['x-hidden'] === true,
        group: groupOf.get(name) ?? null,
        /** 允许的文件扩展名（小写、带点）；null = 不限 */
        fileExtensions: extensions.length > 0 ? extensions : null,
        /** 可直接塞进 <input type="file" accept="..."> 的字符串；null = 不限 */
        accept: extensions.length > 0 && !extensions.includes('*') ? extensions.join(',') : null,
        schema,
      };
    });

  return {
    toolId: tool.id,
    name: tool.name,
    version: tool.version ?? null,
    description: tool.description ?? null,
    enabled: tool.enabled,
    schema: tool.params,
    ui: tool.ui,
    fields,
    groups: tool.ui.groups ?? [],
    required: [...required],
    defaults: collectDefaults(tool),
    example: buildExampleParams(tool),
    timeoutMs: tool.timeoutMs ?? config.task.defaultTimeoutMs,
    maxTimeoutMs: config.task.maxTimeoutMs,
  };
}

function collectDefaults(tool: ResolvedTool): Record<string, unknown> {
  const properties = (tool.params.properties as Record<string, any>) ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries<any>(properties)) {
    if (schema && schema.default !== undefined) out[name] = schema.default;
  }
  return out;
}

function buildExampleParams(tool: ResolvedTool): unknown {
  const properties = (tool.params.properties as Record<string, any>) ?? {};
  const required = (tool.params.required as string[]) ?? [];
  const example: Record<string, unknown> = {};
  for (const name of required) {
    const schema = properties[name];
    if (!schema) continue;
    if (schema.default !== undefined) example[name] = schema.default;
    else if (Array.isArray(schema.enum) && schema.enum.length > 0) example[name] = schema.enum[0];
    else if (schema.type === 'number' || schema.type === 'integer') example[name] = schema.minimum ?? 1;
    else if (schema.type === 'boolean') example[name] = true;
    else if (schema.type === 'array') example[name] = [];
    else example[name] = '';
  }
  return example;
}

/** 用占位符 + 参数默认值渲染一遍命令，方便前端/运维确认"这个工具到底会被怎么拉起" */
function commandPreview(tool: ResolvedTool, config: AppConfig): string[] | null {
  const ctx: SpawnContext = {
    taskId: '<taskId>',
    taskDir: '<taskDir>',
    outputDir: '<taskDir>/output',
    paramsFile: '<taskDir>/params.json',
    resultFile: '<taskDir>/output/result.json',
    toolDir: tool.dir,
    toolsDir: config.paths.toolsDir,
    entry: tool.entryPath,
  };
  try {
    return buildCommand(tool, ctx, config, buildPreviewParams(tool));
  } catch {
    return null;
  }
}

/**
 * 预览参数：默认值照搬，必填项用可读占位符（<input> 之类）。
 * 不能直接用空串——那会让 {params.input} 判定为"未提供"，预览里就只剩一个悬空的 -i。
 */
function buildPreviewParams(tool: ResolvedTool): Record<string, unknown> {
  const properties = (tool.params.properties as Record<string, any>) ?? {};
  const required = new Set<string>((tool.params.required as string[]) ?? []);
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries<any>(properties)) {
    if (schema && schema.default !== undefined) {
      out[name] = schema.default;
      continue;
    }
    if (!required.has(name)) continue;
    const type = Array.isArray(schema?.type) ? schema.type[0] : schema?.type;
    if (type === 'integer' || type === 'number') out[name] = schema.minimum ?? 1;
    else if (type === 'boolean') out[name] = true; // 布尔开关为真 → 组里只保留 --flag 本身
    else if (type === 'array') out[name] = ['<items>'];
    else out[name] = `<${name}>`;
  }
  return out;
}
