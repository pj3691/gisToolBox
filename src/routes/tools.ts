import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { AppError } from '../errors.js';
import { toolDetail, toolParams, toolSummary } from './serializers.js';

const toolIdParams = {
  type: 'object',
  required: ['toolId'],
  properties: { toolId: { type: 'string', minLength: 1 } },
} as const;

export function registerToolRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 工具列表 */
  app.get(
    '/api/v1/tools',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            includeHidden: { type: 'boolean', default: false },
            includeParams: { type: 'boolean', default: false },
            enabled: { type: 'boolean' },
            category: { type: 'string' },
            tag: { type: 'string' },
            runtime: { type: 'string' },
            q: { type: 'string' },
          },
        },
      },
    },
    async (req) => {
      const query = req.query as {
        includeHidden?: boolean;
        includeParams?: boolean;
        enabled?: boolean;
        category?: string;
        tag?: string;
        runtime?: string;
        q?: string;
      };
      let tools = ctx.registry.list({ includeHidden: query.includeHidden ?? false });
      if (query.enabled !== undefined) tools = tools.filter((tool) => tool.enabled === query.enabled);
      if (query.category) tools = tools.filter((tool) => tool.category === query.category);
      if (query.tag) tools = tools.filter((tool) => (tool.tags ?? []).includes(query.tag as string));
      if (query.runtime) tools = tools.filter((tool) => tool.runtime === query.runtime);
      if (query.q) {
        const keyword = query.q.toLowerCase();
        tools = tools.filter(
          (tool) =>
            tool.id.toLowerCase().includes(keyword) ||
            tool.name.toLowerCase().includes(keyword) ||
            (tool.description ?? '').toLowerCase().includes(keyword),
        );
      }

      return {
        items: tools.map((tool) =>
          query.includeParams ? { ...toolSummary(tool), params: tool.params, ui: tool.ui } : toolSummary(tool),
        ),
        total: tools.length,
        loadedAt: ctx.registry.getLastLoadedAt(),
        /** 扫描工具目录时发现的问题（清单格式错误等），前端可以提示运维 */
        diagnostics: ctx.registry.getDiagnostics().filter((d) => d.level === 'error'),
      };
    },
  );

  /** 工具详情 */
  app.get('/api/v1/tools/:toolId', { schema: { params: toolIdParams } }, async (req) => {
    const { toolId } = req.params as { toolId: string };
    const tool = ctx.registry.get(toolId);
    if (!tool) throw new AppError('TOOL_NOT_FOUND', `工具 ${toolId} 不存在`);
    return toolDetail(tool, ctx.config);
  });

  /**
   * 参数查询接口：返回参数 Schema + 派生出来的表单字段描述 + 默认值 + 示例。
   * 前端可以直接按 fields 渲染表单，不用自己解析 JSON Schema。
   */
  app.get('/api/v1/tools/:toolId/params', { schema: { params: toolIdParams } }, async (req) => {
    const { toolId } = req.params as { toolId: string };
    const tool = ctx.registry.get(toolId);
    if (!tool) throw new AppError('TOOL_NOT_FOUND', `工具 ${toolId} 不存在`);
    return toolParams(tool, ctx.config);
  });

  /** 只校验参数、不提交任务。始终返回 200，用 valid 字段区分结果 */
  app.post(
    '/api/v1/tools/:toolId/params/validate',
    {
      schema: {
        params: toolIdParams,
        body: {
          type: 'object',
          properties: { params: { type: 'object' } },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const { toolId } = req.params as { toolId: string };
      const body = (req.body ?? {}) as { params?: unknown };
      return ctx.tasks.validateOnly(toolId, body.params ?? {});
    },
  );

  /** 工具自带说明文档（Markdown） */
  app.get('/api/v1/tools/:toolId/docs', { schema: { params: toolIdParams } }, async (req, reply) => {
    const { toolId } = req.params as { toolId: string };
    const tool = ctx.registry.get(toolId);
    if (!tool) throw new AppError('TOOL_NOT_FOUND', `工具 ${toolId} 不存在`);
    if (!tool.docsPath || !fs.existsSync(tool.docsPath)) {
      throw new AppError('NOT_FOUND', `工具 ${toolId} 没有提供说明文档`);
    }
    const markdown = fs.readFileSync(tool.docsPath, 'utf8');
    reply.header('Content-Type', 'text/markdown; charset=utf-8');
    return markdown;
  });
}
