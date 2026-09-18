/** 示例工具：把后端校验并补全默认值后的参数原样返回，用于核对参数查询/校验接口 */
import { pathToFileURL } from 'node:url';

async function loadSdk() {
  if (process.env.DTOOL_SDK_NODE) {
    try {
      return await import(pathToFileURL(process.env.DTOOL_SDK_NODE).href);
    } catch {
      /* 落回相对路径 */
    }
  }
  return import('../../sdk/node/dtool-sdk.mjs');
}

const { runMain } = await loadSdk();

await runMain(async (ctx) => {
  const names = Object.keys(ctx.params);
  ctx.stage('回显参数');
  ctx.log(`后端共传入 ${names.length} 个字段：${names.join(', ')}`);
  // JSON.stringify 也能直接打日志，但会带上字符串前后缀，这里用 JSON 行更直观
  ctx.emit({ type: 'log', level: 'debug', message: JSON.stringify(ctx.params) });
  ctx.progress(50, '整理结果');

  ctx.writeResult({
    received: ctx.params,
    fieldCount: names.length,
    taskId: ctx.taskId,
    toolId: ctx.toolId,
    taskDir: ctx.taskDir,
    outputDir: ctx.outputDir,
    receivedAt: new Date().toISOString(),
  });
  ctx.progress(100, '完成');
});
