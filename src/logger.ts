import type { FastifyBaseLogger } from 'fastify';
import pino from 'pino';
import type { AppConfig } from './config.js';

/**
 * 统一日志类型。用 Fastify 的结构化基类而不是 pino.Logger：
 * Fastify 的 `app.log` 类型是 FastifyBaseLogger，两者结构兼容，避免各模块之间来回断言。
 */
export type Logger = FastifyBaseLogger;
export { pino };

/** pino 选项；Fastify 的 logger 选项最终交给 pino，所以两边共用一份配置 */
export function loggerOptions(config: AppConfig): Record<string, unknown> {
  return {
    level: config.logging.level,
    base: { service: 'dtool-hub' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label: string) => ({ level: label }),
    },
  };
}

export function createLogger(config: AppConfig): pino.Logger {
  return pino(loggerOptions(config) as pino.LoggerOptions);
}
