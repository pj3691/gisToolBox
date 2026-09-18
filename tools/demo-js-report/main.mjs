/**
 * 示例工具：报表生成（Node 运行时）
 *
 * 两种加载 SDK 的方式都写在这里，任选其一：
 *   1. 部署到别处时用环境变量 DTOOL_SDK_NODE 指向 dtool-sdk.mjs
 *   2. 放在本仓库里时用相对路径
 */
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadSdk() {
  const fromEnv = process.env.DTOOL_SDK_NODE;
  if (fromEnv) {
    try {
      return await import(pathToFileURL(fromEnv).href);
    } catch {
      /* 落回相对路径 */
    }
  }
  return import('../../sdk/node/dtool-sdk.mjs');
}

const { runMain } = await loadSdk();

await runMain(async (ctx) => {
  const { inputPath, title, rows, format, includeHeader } = ctx.params;
  const separator = format === 'tsv' ? '\t' : ',';

  ctx.stage('准备', { percent: 0 });
  ctx.log(`输入路径：${inputPath}`);
  ctx.log(`准备生成 ${rows} 行 ${format.toUpperCase()} 数据`);
  await sleep(150);

  const lines = [];
  if (includeHeader) lines.push(['id', 'name', 'value', 'ts'].join(separator));

  const totalSteps = 10;
  for (let step = 1; step <= totalSteps; step += 1) {
    const from = Math.floor(((step - 1) / totalSteps) * rows);
    const to = Math.floor((step / totalSteps) * rows);
    for (let index = from; index < to; index += 1) {
      lines.push([index + 1, `row-${index + 1}`, ((index * 37) % 1000) / 10, new Date().toISOString()].join(separator));
    }
    // 用 current/total 上报，后端会自动换算百分比
    ctx.progress({ current: step, total: totalSteps, stage: '生成数据', message: `已生成 ${to}/${rows} 行` });
    await sleep(60);
  }

  if (rows > 5000) {
    ctx.warn(`行数较多（${rows}），导出阶段可能较慢`);
  }

  ctx.stage('导出', { percent: 90, message: '写入产物目录' });
  const file = ctx.writeArtifact(`report.${format}`, lines.join('\n'));
  ctx.log(`已写入 ${file}`);

  // 写 output/result.json：任务成功后后端优先读它作为结构化结果
  ctx.writeResult({
    title,
    rows,
    format,
    includeHeader,
    inputPath,
    generatedAt: new Date().toISOString(),
    preview: lines.slice(0, 3),
  });

  ctx.progress(100, '完成');
});
