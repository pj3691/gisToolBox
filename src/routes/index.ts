import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { registerPublishRoutes } from './publishes.js';
import { registerSystemRoutes } from './system.js';
import { registerTaskRoutes } from './tasks.js';
import { registerToolRoutes } from './tools.js';

export function registerRoutes(app: FastifyInstance, ctx: AppContext): void {
  registerSystemRoutes(app, ctx);
  registerToolRoutes(app, ctx);
  registerTaskRoutes(app, ctx);
  registerPublishRoutes(app, ctx);
}
