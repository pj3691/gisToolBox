/** 示例工具：长任务，用于验证进度上报、取消、超时、失败与重试 */
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const { seconds = 20, steps = 20, label = '长任务示例', failAtStep = null } = ctx.params;
  const perStep = Math.max(20, Math.round((seconds * 1000) / steps));

  ctx.log(`任务开始：${label}，预计 ${seconds} 秒，共 ${steps} 步`);
  ctx.log(`任务目录：${ctx.taskDir}`);

  for (let step = 1; step <= steps; step += 1) {
    if (failAtStep !== null && step === Number(failAtStep)) {
      ctx.error(`按要求在第 ${step} 步注入失败`);
      ctx.fail(`注入的失败：第 ${step} 步`, 'DEMO_INJECTED_FAILURE', `label=${label}`);
      process.exitCode = 3;
      return 3;
    }
    ctx.progress({
      current: step,
      total: steps,
      stage: step / steps <= 0.5 ? '前半程' : '后半程',
      message: `${label}：第 ${step}/${steps} 步`,
    });
    if (step % 5 === 0) ctx.log(`已完成 ${step}/${steps} 步`);
    await sleep(perStep);
  }

  ctx.writeResult({ label, seconds, steps, finishedAt: new Date().toISOString() });
  ctx.progress(100, '完成');
});
