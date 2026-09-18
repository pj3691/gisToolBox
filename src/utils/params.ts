import type { ErrorObject } from 'ajv';
import path from 'node:path';
import type { ParamIssue } from '../errors.js';

type JsonSchema = Record<string, any>;

function clone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 按 JSON Schema 里的 default 递归补全参数，只补"缺失"的字段：
 *  - 顶层对象逐字段补；
 *  - 嵌套对象若本来不存在、且没有任何子字段有默认值，则保持不出现（不生成空对象）；
 *  - 数组元素按 items 递归。
 */
export function applyDefaults(schema: JsonSchema | undefined, value: unknown): unknown {
  if (!schema || typeof schema !== 'object') return value;

  if (value === undefined && schema.default !== undefined) return clone(schema.default);

  if (value === undefined || value === null) {
    if (schema.properties && typeof schema.properties === 'object') {
      const result: Record<string, unknown> = {};
      let filled = false;
      for (const [key, sub] of Object.entries<JsonSchema>(schema.properties)) {
        const child = applyDefaults(sub, undefined);
        if (child !== undefined) {
          result[key] = child;
          filled = true;
        }
      }
      return filled ? result : value;
    }
    return value;
  }

  if (Array.isArray(value) && schema.items) {
    return value.map((item) => applyDefaults(schema.items, item));
  }

  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    schema.properties &&
    typeof schema.properties === 'object'
  ) {
    const input = value as Record<string, unknown>;
    const result: Record<string, unknown> = { ...input };
    for (const [key, sub] of Object.entries<JsonSchema>(schema.properties)) {
      if (input[key] === undefined) {
        const child = applyDefaults(sub, undefined);
        if (child !== undefined) result[key] = child;
      } else {
        result[key] = applyDefaults(sub, input[key]);
      }
    }
    return result;
  }

  return value;
}

/** 把 ajv 的报错转成前端能直接用的字段级提示 */
export function toParamIssues(errors: ErrorObject[] | null | undefined): ParamIssue[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((err) => {
    const path = err.keyword === 'required' ? joinPath(err.instancePath, (err.params as any)?.missingProperty) : err.instancePath || '/';
    const issue: ParamIssue = { path, message: describe(err), keyword: err.keyword };
    if (err.params && Object.keys(err.params).length > 0) issue.params = err.params as Record<string, unknown>;
    return issue;
  });
}

function joinPath(base: string, leaf: string | undefined): string {
  if (!leaf) return base || '/';
  return `${base}/${leaf}`.replace(/^\/+/, '/');
}

function describe(err: ErrorObject): string {
  switch (err.keyword) {
    case 'required':
      return `缺少必填参数 ${(err.params as any)?.missingProperty}`;
    case 'type':
      return `类型应为 ${(err.params as any)?.type}`;
    case 'enum':
      return `取值必须是以下之一：${((err.params as any)?.allowedValues ?? []).join(' / ')}`;
    case 'minimum':
      return `不能小于 ${(err.params as any)?.limit}`;
    case 'maximum':
      return `不能大于 ${(err.params as any)?.limit}`;
    case 'minLength':
      return `长度不能少于 ${(err.params as any)?.limit}`;
    case 'maxLength':
      return `长度不能超过 ${(err.params as any)?.limit}`;
    case 'minItems':
      return `至少需要 ${(err.params as any)?.limit} 项`;
    case 'maxItems':
      return `最多 ${(err.params as any)?.limit} 项`;
    case 'pattern':
      return `格式不匹配 ${(err.params as any)?.pattern}`;
    case 'format':
      return `格式应为 ${(err.params as any)?.format}`;
    case 'additionalProperties':
      return `不支持的参数 ${(err.params as any)?.additionalProperty}`;
    case 'const':
      return `取值必须为 ${(err.params as any)?.allowedValue}`;
    case 'anyOf':
    case 'oneOf':
      return '不符合任何一种允许的取值形式';
    default:
      return err.message ?? '参数不合法';
  }
}

/** 规范化为 [".csv", ".tsv"]：统一小写、带前导点、去重；支持 "*" 表示不限 */
export function normalizeExtensions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed.length === 0) continue;
    if (trimmed === '*') return ['*'];
    out.push(trimmed.startsWith('.') ? trimmed : `.${trimmed}`);
  }
  return [...new Set(out)];
}

/** 参数 Schema 里声明的文件扩展名限制（x-file-extensions） */
export function extensionsOf(schema: Record<string, any> | undefined): string[] {
  return normalizeExtensions(schema?.['x-file-extensions']);
}

/**
 * 校验"文件类参数"的扩展名。
 *
 * 与 JSON Schema 的 pattern 相比，这样写清单更直观（x-file-extensions 直接写 [".tif",".tiff"]），
 * 报错信息也能说清楚允许哪些后缀；支持 .tar.gz 这种多段后缀（按后缀匹配而不是 path.extname）。
 */
export function collectFileExtensionIssues(schema: JsonSchema | undefined, params: unknown): ParamIssue[] {
  const issues: ParamIssue[] = [];
  walk(schema, params, '');
  return issues;

  /** pointer = 与 ajv 一致的 JSON Pointer（/input、/advanced/retry）；注意别用 path 当参数名，会遮蔽 node:path */
  function walk(node: JsonSchema | undefined, value: unknown, pointer: string): void {
    if (!node || typeof node !== 'object' || value === undefined || value === null) return;

    const extensions = extensionsOf(node);
    if (extensions.length > 0 && typeof value === 'string' && value.length > 0) {
      const lower = value.toLowerCase();
      const matched = extensions.includes('*') || extensions.some((extension) => lower.endsWith(extension));
      if (!matched) {
        issues.push({
          path: pointer || '/',
          message: `文件后缀必须是 ${extensions.join(' / ')}（当前：${path.basename(value)}）`,
          keyword: 'x-file-extensions',
          params: { allowedExtensions: extensions },
        });
      }
    }

    if (node.properties && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, sub] of Object.entries<JsonSchema>(node.properties)) {
        walk(sub, (value as Record<string, unknown>)[key], `${pointer}/${key}`);
      }
    }
    if (node.items && Array.isArray(value)) {
      value.forEach((item, index) => walk(node.items as JsonSchema, item, `${pointer}/${index}`));
    }
  }
}

/** 从 schema 生成一个"最小可提交"的示例参数，方便前端做调试/自动填充 */
export function buildExample(schema: JsonSchema | undefined, depth = 0): unknown {
  if (!schema || depth > 6) return null;
  if (schema.default !== undefined) return clone(schema.default);
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return clone(schema.examples[0]);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return clone(schema.enum[0]);

  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) {
        const sub = schema.properties?.[key];
        if (sub) out[key] = buildExample(sub, depth + 1);
      }
      return out;
    }
    case 'array':
      return schema.items ? [buildExample(schema.items, depth + 1)] : [];
    case 'integer':
    case 'number':
      return schema.minimum ?? 0;
    case 'boolean':
      return false;
    case 'string':
      if (schema.format === 'date-time') return new Date().toISOString();
      if (schema.format === 'date') return new Date().toISOString().slice(0, 10);
      return schema.minLength ? 'x'.repeat(schema.minLength) : '';
    default:
      return null;
  }
}
