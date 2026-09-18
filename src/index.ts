import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, ctx } = await buildApp(config);

  // 上次进程退出时残留的任务：标记为失败，避免永远停在 running
  ctx.tasks.recoverInterrupted();
  // 顺带清掉过期的发布
  ctx.publishes.cleanupExpired();
  ctx.registry.startWatching();

  try {
    await app.listen({ host: config.server.host, port: config.server.port });
  } catch (err) {
    const message = (err as Error).message;
    if (/EADDRINUSE/.test(message)) {
      ctx.logger.error({ port: config.server.port }, '端口已被占用，请用 --port 或 DTOOL_PORT 换一个端口');
    } else {
      ctx.logger.error({ err: message }, '服务启动失败');
    }
    process.exitCode = 1;
    return;
  }

  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.server.port;
  const host = config.server.host === '0.0.0.0' ? '127.0.0.1' : config.server.host;

  ctx.logger.info(
    {
      host: config.server.host,
      port,
      tools: ctx.registry.size,
      maxConcurrent: config.queue.maxConcurrent,
      dataDir: config.paths.dataDir,
      toolsDir: config.paths.toolsDir,
      configFiles: config.sourceFiles,
    },
    '服务已启动',
  );

  // eslint-disable-next-line no-console
  console.log(
    [
      '',
      '  DTool Hub 已启动',
      `  接口地址   http://${host}:${port}`,
      `  健康检查   http://${host}:${port}/healthz`,
      `  工具数量   ${ctx.registry.size}`,
      `  工具目录   ${config.paths.toolsDir}`,
      `  数据目录   ${config.paths.dataDir}`,
      '  按 Ctrl+C 停止',
      '',
    ].join('\n'),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.logger.info({ signal }, '收到退出信号，正在停止服务…');
    ctx.registry.stopWatching();
    await ctx.runner.stopAll(`服务收到 ${signal} 信号，任务执行被中断`);
    await app.close();
    ctx.logger.info('服务已停止');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    ctx.logger.error({ err: err.message, stack: err.stack }, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    ctx.logger.error({ reason: reason instanceof Error ? reason.message : String(reason) }, 'unhandledRejection');
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('启动失败：', err);
  process.exit(1);
});
