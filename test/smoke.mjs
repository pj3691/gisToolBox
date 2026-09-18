/**
 * 端到端冒烟测试：真的起服务、真的跑工具、真的读接口。
 *
 *   node --disable-warning=ExperimentalWarning test/smoke.mjs
 *
 * 覆盖：工具清单与参数接口、参数校验、任务提交/进度/SSE/取消/超时/失败/重试/删除、
 *      并发排队、产物下载、日志、exe 运行时、鉴权、服务重启恢复。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtool-smoke-'));
const VERBOSE = process.env.SMOKE_VERBOSE === '1';

let base = '';
let server = null;
let portSeed = 41000 + Math.floor(Math.random() * 10000);
let currentApiKey = null;
let exeToolsRoot = null;

let passed = 0;
const failures = [];

function ok(condition, message) {
  assert.ok(condition, message);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  \u2717 ${name}`);
    console.log(`      ${err.message}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- HTTP

async function api(method, url, body, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (currentApiKey) headers['x-api-key'] = currentApiKey;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* 非 JSON 响应（比如下载文件） */
  }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 服务进程

async function startServer({ env = {}, dataDir = DATA_DIR, toolsDir } = {}) {
  portSeed += 1;
  const port = portSeed;
  base = `http://127.0.0.1:${port}`;
  const childEnv = { ...process.env, ...env };
  if (toolsDir) childEnv.DTOOL_TOOLS_DIR = toolsDir;
  currentApiKey = env.DTOOL_API_KEY ?? null;
  server = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'dist', 'index.js'), '--port', String(port), '--data-dir', dataDir],
    { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  server.stdout.on('data', (chunk) => VERBOSE && process.stdout.write(`    [server] ${chunk}`));
  server.stderr.on('data', (chunk) => VERBOSE && process.stdout.write(`    [server:err] ${chunk}`));

  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return server;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error('服务在 40 秒内没有就绪');
}

async function stopServer({ hard = false } = {}) {
  if (!server) return;
  const child = server;
  server = null;
  if (!hard) {
    child.kill('SIGTERM');
  } else {
    child.kill('SIGKILL');
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, 8000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await sleep(300);
}

/** 等任务进入某个终态 */
async function waitForTask(taskId, statuses, timeoutMs = 90000) {
  const wanted = Array.isArray(statuses) ? statuses : [statuses];
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await api('GET', `/api/v1/tasks/${taskId}/progress`);
    last = res.body;
    if (wanted.includes(last.status)) return last;
    await sleep(200);
  }
  throw new Error(`任务 ${taskId} 超时未进入 ${wanted.join('/')}，当前状态：${last?.status}（${last?.stage ?? ''} ${last?.message ?? ''}）`);
}

async function submit(toolId, params, extra = {}) {
  const res = await api('POST', '/api/v1/tasks', { toolId, params, ...extra });
  ok(res.status === 201, `提交任务应返回 201，实际 ${res.status}：${JSON.stringify(res.body)}`);
  return res.body;
}

// ---------------------------------------------------------------- SSE

function parseSseFrame(frame) {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return { event, data: null };
  try {
    return { event, data: JSON.parse(data) };
  } catch {
    return { event, data };
  }
}

async function collectSse(url, { until, onEvent, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events = [];
  try {
    const res = await fetch(`${base}${url}`, {
      signal: controller.signal,
      headers: { accept: 'text/event-stream', ...(currentApiKey ? { 'x-api-key': currentApiKey } : {}) },
    });
    ok(res.status === 200, `SSE 应返回 200，实际 ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = parseSseFrame(frame);
        if (event.data !== null || event.event === 'ping') {
          events.push(event);
          if (onEvent) await onEvent(event);
          if (until && until(event, events)) {
            controller.abort();
            clearTimeout(timer);
            return events;
          }
        }
        index = buffer.indexOf('\n\n');
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

// ---------------------------------------------------------------- 测试主体

async function main() {
  console.log(`数据目录: ${DATA_DIR}`);

  section('0. 启动服务');
  await startServer();
  await test('healthz 返回 ok', async () => {
    const res = await api('GET', '/healthz');
    ok(res.status === 200 && res.body.status === 'ok', '健康检查异常');
  });

  section('1. 工具与参数查询接口');
  await test('工具列表加载出 4 个示例工具且无诊断错误', async () => {
    const res = await api('GET', '/api/v1/tools');
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(res.body.total >= 4, `至少应有 4 个示例工具，实际 ${res.body.total}`);
    ok(res.body.diagnostics.length === 0, `不应有清单诊断错误：${JSON.stringify(res.body.diagnostics)}`);
    const ids = new Set(res.body.items.map((item) => item.id));
    for (const id of ['demo-js-report', 'demo-long-task', 'demo-param-showcase', 'demo-python-clean']) {
      ok(ids.has(id), `缺少示例工具 ${id}（实际：${[...ids].join(', ')}）`);
    }
  });

  await test('工具详情包含实际命令预览', async () => {
    const res = await api('GET', '/api/v1/tools/demo-js-report');
    ok(res.status === 200, `状态码 ${res.status}`);
    const preview = res.body.commandPreview.join(' ');
    ok(preview.includes('main.mjs'), `命令预览里应包含入口文件：${preview}`);
    ok(preview.includes('--params'), `命令预览里应包含 --params：${preview}`);
    ok(res.body.entry.endsWith('main.mjs'), 'entry 应是绝对路径');
  });

  await test('参数查询接口返回字段/默认值/分组', async () => {
    const res = await api('GET', '/api/v1/tools/demo-param-showcase/params');
    ok(res.status === 200, `状态码 ${res.status}`);
    const body = res.body;
    ok(Array.isArray(body.fields) && body.fields.length === 13, `期望 13 个字段，实际 ${body.fields?.length}`);
    assert.deepEqual(body.required, ['name', 'scene']);
    ok(body.defaults.algorithm === 'buffer', '应带出默认值 algorithm=buffer');
    ok(body.defaults.epsg === 4326, '应带出默认值 epsg=4326');
    ok(body.groups.length === 3, '应有 3 个分组');
    const scene = body.fields.find((field) => field.name === 'scene');
    ok(scene.enum.join(',') === 'vector,raster,table', 'scene 枚举不正确');
    ok(scene.required === true, 'scene 应为必填');
    const name = body.fields.find((field) => field.name === 'name');
    ok(name.title === '任务名称' && name.minLength === 2, 'name 字段描述不正确');
    const bbox = body.fields.find((field) => field.name === 'bbox');
    ok(bbox.widget === 'bbox', 'bbox 的 widget 应来自 ui.widgets');
  });

  await test('参数校验接口：非法参数返回字段级错误', async () => {
    const res = await api('POST', '/api/v1/tools/demo-param-showcase/params/validate', {
      params: { name: 'x', scene: 'unknown', epsg: 999 },
    });
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(res.body.valid === false, '应判定为不合法');
    const paths = res.body.issues.map((issue) => issue.path);
    ok(paths.includes('/name'), `应指出 /name 太短：${JSON.stringify(paths)}`);
    ok(paths.includes('/scene'), `应指出 /scene 枚举非法：${JSON.stringify(paths)}`);
    ok(paths.includes('/epsg'), `应指出 /epsg 枚举非法：${JSON.stringify(paths)}`);
  });

  await test('参数校验接口：合法参数自动补默认值', async () => {
    const res = await api('POST', '/api/v1/tools/demo-param-showcase/params/validate', {
      params: { name: '测试任务', scene: 'vector' },
    });
    ok(res.body.valid === true, `应通过校验：${JSON.stringify(res.body)}`);
    ok(res.body.params.algorithm === 'buffer', '应补默认值 algorithm');
    ok(res.body.params.epsg === 4326, '应补默认值 epsg');
    ok(res.body.params.advanced && res.body.params.advanced.retry === 0, '应补嵌套对象默认值');
    ok(res.body.params.dryRun === true, '应补默认值 dryRun');
  });

  await test('提交非法参数的任务被拒绝（400 + PARAMS_INVALID）', async () => {
    const res = await api('POST', '/api/v1/tasks', { toolId: 'demo-param-showcase', params: { name: 'a' } });
    ok(res.status === 400, `状态码应为 400，实际 ${res.status}`);
    ok(res.body.error.code === 'PARAMS_INVALID', `错误码应为 PARAMS_INVALID，实际 ${res.body.error?.code}`);
    ok(Array.isArray(res.body.error.details) && res.body.error.details.length > 0, '应带字段级错误明细');
  });

  await test('不存在的工具返回 404 TOOL_NOT_FOUND', async () => {
    const res = await api('POST', '/api/v1/tasks', { toolId: 'not-exist-tool', params: {} });
    ok(res.status === 404, `状态码应为 404，实际 ${res.status}`);
    ok(res.body.error.code === 'TOOL_NOT_FOUND', `错误码应为 TOOL_NOT_FOUND，实际 ${res.body.error?.code}`);
  });

  section('2. Node 工具：进度 / 日志 / 产物 / 结果');
  let reportTaskId = null;
  await test('提交 demo-js-report 并跑到成功', async () => {
    const task = await submit('demo-js-report', { inputPath: 'D:/data/demo.csv', rows: 200, format: 'csv' });
    reportTaskId = task.id;
    ok(task.status === 'queued' || task.status === 'running', `创建后状态应为 queued/running，实际 ${task.status}`);
    const progress = await waitForTask(task.id, 'succeeded');
    ok(progress.percent === 100, `成功后进度应为 100，实际 ${progress.percent}`);
    ok(typeof progress.durationMs === 'number' && progress.durationMs >= 0, '应有耗时');
  });

  await test('任务详情包含结构化结果与产物', async () => {
    const res = await api('GET', `/api/v1/tasks/${reportTaskId}`);
    ok(res.body.status === 'succeeded', '状态应为 succeeded');
    ok(res.body.result && res.body.result.rows === 200, `结果应包含 rows=200：${JSON.stringify(res.body.result)}`);
    ok(res.body.error === null, '不应有错误');
    ok(res.body.exitCode === 0, `退出码应为 0，实际 ${res.body.exitCode}`);
    ok(res.body.artifacts.length >= 1, '应至少有一个产物');
  });

  await test('产物列表可列出并下载（内容正确）', async () => {
    const list = await api('GET', `/api/v1/tasks/${reportTaskId}/artifacts`);
    ok(list.status === 200 && list.body.items.length >= 1, '产物列表为空');
    const artifact = list.body.items.find((item) => item.relPath.endsWith('.csv'));
    ok(artifact, `应能找到 csv 产物：${JSON.stringify(list.body.items)}`);
    ok(artifact.exists === true, '产物文件应存在');
    ok(artifact.downloadUrl.startsWith(`/api/v1/tasks/${reportTaskId}/artifacts/download/`), '下载地址不正确');
    const download = await fetch(`${base}${artifact.downloadUrl}`);
    ok(download.status === 200, `下载状态码 ${download.status}`);
    const text = await download.text();
    ok(text.split('\n')[0].startsWith('id,name,value,ts'), `CSV 表头不正确：${text.slice(0, 40)}`);
    ok(text.split('\n').length > 200, 'CSV 行数不足');
  });

  await test('产物下载拒绝路径穿越', async () => {
    const res = await fetch(`${base}/api/v1/tasks/${reportTaskId}/artifacts/download/..%2F..%2F..%2Fdtool.db`);
    ok(res.status === 404, `越界访问应返回 404，实际 ${res.status}`);
  });

  await test('日志接口能读到工具的日志与系统日志', async () => {
    const res = await api('GET', `/api/v1/tasks/${reportTaskId}/logs?tail=100`);
    ok(res.status === 200 && res.body.items.length > 0, '日志为空');
    const messages = res.body.items.map((item) => item.msg).join('\n');
    ok(messages.includes('输入路径'), `应包含工具日志：${messages.slice(0, 200)}`);
    ok(messages.includes('任务完成'), '应包含系统日志');
    const filtered = await api('GET', `/api/v1/tasks/${reportTaskId}/logs?level=error`);
    ok(filtered.body.items.length === 0, '成功任务不应有 error 级别日志');
  });

  await test('进度历史可查询', async () => {
    const res = await api('GET', `/api/v1/tasks/${reportTaskId}/progress?history=true`);
    ok(res.body.history.length >= 3, `进度点太少：${res.body.history.length}`);
    ok(res.body.history.at(-1).percent === 100, '最后一个进度点应为 100');
  });

  await test('SSE 能拿到快照与完成事件（任务已结束的情况）', async () => {
    const events = await collectSse(`/api/v1/tasks/${reportTaskId}/events?logTail=5`, {
      until: (event) => event.event === 'done',
      timeoutMs: 15000,
    });
    ok(events[0].event === 'snapshot', `第一个事件应为 snapshot，实际 ${events[0].event}`);
    ok(events.some((event) => event.event === 'log'), '应带出历史日志');
    const done = events.find((event) => event.event === 'done');
    ok(done.data, '缺少 done 事件数据');
  });

  section('3. Python 工具（uv run python）');
  await test('Python 工具执行成功并产出文件', async () => {
    const task = await submit('demo-python-clean', {
      source: 'D:/data/points.shp',
      rules: ['trim', 'dedupe'],
      outputName: 'cleaned.json',
      dryRun: false,
    });
    const progress = await waitForTask(task.id, 'succeeded', 120000);
    ok(progress.percent === 100, '进度应为 100');
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(detail.body.result && detail.body.result.recordCount > 0, `结果异常：${JSON.stringify(detail.body.result)}`);
    ok(detail.body.result.dryRun === false, 'dryRun 应为 false');
    const artifact = detail.body.artifacts.find((item) => item.relPath.endsWith('cleaned.json'));
    ok(artifact, `应产出 cleaned.json：${JSON.stringify(detail.body.artifacts)}`);
  });

  await test('Python 工具 dryRun 模式：成功但无产物', async () => {
    const task = await submit('demo-python-clean', { source: 'demo', rules: ['normalize'], dryRun: true });
    await waitForTask(task.id, 'succeeded', 120000);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(detail.body.artifacts.length === 0, `dryRun 不应有产物：${JSON.stringify(detail.body.artifacts)}`);
    ok(detail.body.result.dryRun === true, '结果应标记 dryRun');
  });

  section('4. 实时进度 / 取消 / 超时 / 失败 / 重试');
  await test('SSE 实时推送进度，且能在运行中取消任务', async () => {
    const task = await submit('demo-long-task', { label: '取消测试', seconds: 30, steps: 30 });
    let progressCount = 0;
    let cancelIssued = false;
    const events = await collectSse(`/api/v1/tasks/${task.id}/events`, {
      onEvent: async (event) => {
        if (event.event !== 'progress') return;
        progressCount += 1;
        if (progressCount === 2 && !cancelIssued) {
          cancelIssued = true;
          const res = await api('POST', `/api/v1/tasks/${task.id}/cancel`);
          ok(res.status === 200, `取消接口应返回 200，实际 ${res.status}`);
        }
      },
      until: (event) => event.event === 'done',
      timeoutMs: 40000,
    });
    ok(progressCount >= 2, `SSE 应推送至少 2 次进度，实际 ${progressCount}`);
    const done = events.find((event) => event.event === 'done');
    ok(done && done.data.data.status === 'canceled', `应收到 canceled 的完成事件：${JSON.stringify(done?.data)}`);
    const progress = await waitForTask(task.id, 'canceled', 20000);
    ok(progress.error.code === 'TASK_CANCELED', `错误码应为 TASK_CANCELED，实际 ${progress.error?.code}`);
  });

  await test('超时任务被标记为 timeout', async () => {
    const task = await submit('demo-long-task', { label: '超时测试', seconds: 30, steps: 30 }, { timeoutMs: 2500 });
    const progress = await waitForTask(task.id, 'timeout', 30000);
    ok(progress.error.code === 'TASK_TIMEOUT', `错误码应为 TASK_TIMEOUT，实际 ${progress.error?.code}`);
  });

  let failedTaskId = null;
  await test('工具主动上报错误 -> failed 且保留错误码与退出码', async () => {
    const task = await submit('demo-long-task', { label: '失败测试', seconds: 4, steps: 8, failAtStep: 2 });
    failedTaskId = task.id;
    const progress = await waitForTask(task.id, 'failed', 40000);
    ok(progress.error.code === 'DEMO_INJECTED_FAILURE', `错误码应为 DEMO_INJECTED_FAILURE，实际 ${progress.error?.code}`);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(detail.body.exitCode === 3, `退出码应为 3，实际 ${detail.body.exitCode}`);
  });

  await test('失败任务可以重试，且保留父子关系', async () => {
    const res = await api('POST', `/api/v1/tasks/${failedTaskId}/retry`);
    ok(res.status === 201, `重试应返回 201，实际 ${res.status}`);
    ok(res.body.parentTaskId === failedTaskId, '应记录 parentTaskId');
    ok(res.body.attempt === 2, `attempt 应为 2，实际 ${res.body.attempt}`);
    const progress = await waitForTask(res.body.id, ['failed', 'succeeded'], 40000);
    ok(progress.status === 'failed', '同样的参数应再次失败');
    await api('DELETE', `/api/v1/tasks/${res.body.id}`);
  });

  await test('正在运行的任务不能删除（409）', async () => {
    const task = await submit('demo-long-task', { label: '删除保护', seconds: 20, steps: 20 });
    await waitForTask(task.id, 'running', 15000);
    const res = await api('DELETE', `/api/v1/tasks/${task.id}`);
    ok(res.status === 409, `应返回 409，实际 ${res.status}`);
    ok(res.body.error.code === 'TASK_NOT_DELETABLE', `错误码应为 TASK_NOT_DELETABLE，实际 ${res.body.error?.code}`);
    await api('POST', `/api/v1/tasks/${task.id}/cancel`);
    await waitForTask(task.id, 'canceled', 20000);
  });

  await test('不带 body 的 POST（取消/重试）不会因为 content-type 而 400', async () => {
    // 模拟前端共享 fetch 封装：无条件加 content-type，但没有 body
    const task = await submit('demo-long-task', { label: '空 body 测试', seconds: 20, steps: 20 });
    await waitForTask(task.id, 'running', 15000);
    const cancel = await fetch(`${base}/api/v1/tasks/${task.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    ok(cancel.status === 200, `带 content-type 但无 body 的取消应成功，实际 ${cancel.status}`);
    await waitForTask(task.id, 'canceled', 20000);

    const retry = await fetch(`${base}/api/v1/tasks/${task.id}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    ok(retry.status === 201, `带 content-type 但无 body 的重试应成功，实际 ${retry.status}`);
    const created = await retry.json();
    await api('POST', `/api/v1/tasks/${created.id}/cancel`);
    await waitForTask(created.id, ['canceled', 'succeeded'], 25000);
    await api('DELETE', `/api/v1/tasks/${created.id}`);
  });

  await test('JSON 语法错误仍然返回 400', async () => {
    const res = await fetch(`${base}/api/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"toolId": "demo-js-report",',
    });
    ok(res.status === 400, `非法 JSON 应返回 400，实际 ${res.status}`);
  });

  section('5. 并发与排队');
  await test('单工具并发上限生效，超出的任务排队并给出排队位次', async () => {
    const tasks = [];
    for (let index = 0; index < 4; index += 1) {
      tasks.push(await submit('demo-long-task', { label: `并发-${index}`, seconds: 12, steps: 12 }));
      await sleep(80);
    }
    await sleep(1200);
    const statuses = [];
    for (const task of tasks) {
      const res = await api('GET', `/api/v1/tasks/${task.id}/progress`);
      statuses.push(res.body);
    }
    const running = statuses.filter((item) => item.status === 'running').length;
    const queued = statuses.filter((item) => item.status === 'queued').length;
    ok(running === 3, `demo-long-task 并发上限是 3，应有 3 个在跑，实际 ${running}（${statuses.map((s) => s.status).join(',')}）`);
    ok(queued === 1, `应有 1 个排队，实际 ${queued}`);
    const queuedTask = statuses.find((item) => item.status === 'queued');
    ok(queuedTask.queuePosition === 1, `排队位次应为 1，实际 ${queuedTask.queuePosition}`);
    ok(statuses.some((item) => item.stage !== null) || statuses.some((item) => item.percent !== null), '运行中的任务应有进度');

    for (const task of tasks) {
      await api('POST', `/api/v1/tasks/${task.id}/cancel`);
    }
    for (const task of tasks) {
      await waitForTask(task.id, ['canceled', 'succeeded'], 25000);
    }
  });

  section('6. 列表 / 统计 / 清理');
  await test('任务列表支持状态过滤与分页', async () => {
    const res = await api('GET', '/api/v1/tasks?status=succeeded&page=1&pageSize=2');
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(res.body.items.length <= 2, '分页条数不对');
    ok(res.body.items.every((item) => item.status === 'succeeded'), '过滤结果包含非成功任务');
    ok(res.body.totalPages >= 1, 'totalPages 不正确');
    ok(res.body.items[0].paramsPreview !== undefined, '列表应带参数摘要');
    ok(res.body.items[0].params === undefined, '列表不应带完整参数');
  });

  await test('非法状态过滤返回 400', async () => {
    const res = await api('GET', '/api/v1/tasks?status=running,oops');
    ok(res.status === 400, `应返回 400，实际 ${res.status}`);
    ok(res.body.error.code === 'BAD_REQUEST', `错误码应为 BAD_REQUEST，实际 ${res.body.error?.code}`);
  });

  await test('统计接口返回队列与按状态汇总', async () => {
    const res = await api('GET', '/api/v1/tasks/stats');
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(typeof res.body.total === 'number' && res.body.total > 5, '总数不对');
    ok(res.body.byStatus.succeeded >= 3, '成功数不对');
    ok(Array.isArray(res.body.byTool) && res.body.byTool.length >= 2, 'byTool 不对');
    ok(res.body.queue.maxConcurrent === 4, `全局并发应为 4，实际 ${res.body.queue.maxConcurrent}`);
  });

  await test('清理接口 dryRun 不会删数据', async () => {
    const res = await api('POST', '/api/v1/tasks/cleanup', { olderThanDays: 0, dryRun: true });
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(res.body.dryRun === true && res.body.matched >= 0, 'dryRun 返回结构不对');
    const before = await api('GET', '/api/v1/tasks?pageSize=1');
    ok(before.body.total > 0, 'dryRun 后任务不应被删除');
  });

  await test('删除已完成任务：记录与目录一起清掉', async () => {
    const task = await submit('demo-param-showcase', { name: '待删除', scene: 'table' });
    await waitForTask(task.id, 'succeeded', 30000);
    const workDir = path.join(DATA_DIR, 'tasks', task.id);
    ok(fs.existsSync(workDir), '任务目录应存在');
    const res = await api('DELETE', `/api/v1/tasks/${task.id}`);
    ok(res.status === 200 && res.body.removedFiles === true, `删除返回异常：${JSON.stringify(res.body)}`);
    const after = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(after.status === 404, `删除后应 404，实际 ${after.status}`);
    ok(!fs.existsSync(workDir), '任务目录应被删除');
  });

  section('7. 服务重启恢复');
  await test('重启后残留的 running 任务被标记为失败', async () => {
    const task = await submit('demo-long-task', { label: '重启测试', seconds: 6, steps: 6 });
    await waitForTask(task.id, 'running', 15000);
    await stopServer({ hard: true });
    await startServer();
    const res = await api('GET', `/api/v1/tasks/${task.id}/progress`);
    ok(res.body.status === 'failed', `应被标记为 failed，实际 ${res.body.status}`);
    ok(res.body.error.code === 'SERVICE_RESTARTED', `错误码应为 SERVICE_RESTARTED，实际 ${res.body.error?.code}`);
    await stopServer();
  });

  section('8. 产物完整路径 / 打开文件夹 / 发布');
  // 上一节（服务重启恢复）结束时把服务停掉了，这里重新起一个（同一个数据目录）
  await startServer();
  let publishTaskId = null;
  let publishArtifact = null;
  let publishTaskDir = null;

  await test('产物返回服务端完整磁盘路径', async () => {
    const task = await submit('demo-js-report', { inputPath: 'D:/data/demo.csv', rows: 20 });
    publishTaskId = task.id;
    publishTaskDir = task.workDir;
    const progress = await waitForTask(task.id, 'succeeded', 30000);
    ok(progress.percent === 100, '任务应成功');
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    publishArtifact = detail.body.artifacts.find((item) => item.kind === 'file');
    ok(publishArtifact, `应有文件产物：${JSON.stringify(detail.body.artifacts)}`);
    ok(
      typeof publishArtifact.absolutePath === 'string' && publishArtifact.absolutePath.length > 0,
      '产物应带 absolutePath',
    );
    ok(fs.existsSync(publishArtifact.absolutePath), `absolutePath 指向的文件应真实存在：${publishArtifact.absolutePath}`);
    ok(
      path.resolve(publishArtifact.absolutePath) === path.resolve(path.join(detail.body.workDir, publishArtifact.relPath)),
      'absolutePath 应等于 workDir + relPath',
    );
    ok(publishArtifact.publishable === true, '文件产物应标记为可发布');
  });

  await test('打开文件夹接口：回显命令、拒绝越界路径', async () => {
    const reveal = await api('POST', `/api/v1/tasks/${publishTaskId}/artifacts/reveal`, {
      relPath: publishArtifact.relPath,
      dryRun: true,
    });
    ok(reveal.status === 200, `打开文件夹应 200，实际 ${reveal.status}：${JSON.stringify(reveal.body)}`);
    ok(reveal.body.path === publishArtifact.absolutePath, 'path 应为产物完整路径');
    ok(reveal.body.kind === 'file', 'kind 应为 file');
    ok(Array.isArray(reveal.body.command) && reveal.body.command.length > 0, '应回显将执行的命令');
    if (process.platform === 'win32') {
      ok(reveal.body.command[0] === 'explorer.exe', `Windows 下应调用 explorer：${reveal.body.command.join(' ')}`);
      ok(reveal.body.command[1].startsWith('/select,'), `应使用 /select 选中文件：${reveal.body.command.join(' ')}`);
      ok(reveal.body.command[1].includes(publishArtifact.absolutePath), '命令里应包含完整路径');
    }

    const dirReveal = await api('POST', `/api/v1/tasks/${publishTaskId}/reveal`, { dryRun: true });
    ok(dirReveal.body.kind === 'directory' && dirReveal.body.path === publishTaskDir, '打开任务目录应回显目录');

    const escaped = await api('POST', `/api/v1/tasks/${publishTaskId}/artifacts/reveal`, {
      relPath: '../../../../Windows/System32',
      dryRun: true,
    });
    ok(escaped.status === 404, `越界路径应 404，实际 ${escaped.status}`);
  });

  await test('发布文件产物：URL 可直接访问，支持 Range 与取消', async () => {
    const create = await api('POST', '/api/v1/publishes', {
      taskId: publishTaskId,
      relPath: publishArtifact.relPath,
      slug: 'smoke-report',
      name: '冒烟测试报表',
    });
    ok(create.status === 201, `发布应 201，实际 ${create.status}：${JSON.stringify(create.body)}`);
    ok(create.body.url === '/published/smoke-report', `url 不正确：${create.body.url}`);
    ok(create.body.absoluteUrl.startsWith('http://127.0.0.1:'), 'absoluteUrl 应是绝对地址');
    ok(create.body.kind === 'file', 'kind 应为 file');

    const fetched = await fetch(`${base}${create.body.url}`);
    ok(fetched.status === 200, `发布后应能访问，实际 ${fetched.status}`);
    ok((fetched.headers.get('content-type') ?? '').startsWith('text/csv'), 'Content-Type 应为 text/csv');
    const text = await fetched.text();
    ok(text.split('\n')[0].startsWith('id,name,value,ts'), `响应内容应是 CSV：${text.slice(0, 40)}`);

    const ranged = await fetch(`${base}${create.body.url}`, { headers: { range: 'bytes=0-9' } });
    ok(ranged.status === 206, `Range 应返回 206，实际 ${ranged.status}`);
    ok((await ranged.text()).length === 10, 'Range 返回的字节数不对');

    const duplicate = await api('POST', '/api/v1/publishes', {
      taskId: publishTaskId,
      relPath: publishArtifact.relPath,
      slug: 'smoke-report',
    });
    ok(duplicate.status === 409, `重复 slug 应 409，实际 ${duplicate.status}`);

    const list = await api('GET', '/api/v1/publishes');
    ok(list.body.items.some((item) => item.slug === 'smoke-report'), '发布列表里应有该记录');

    const removed = await api('DELETE', `/api/v1/publishes/${create.body.id}`);
    ok(removed.status === 200, '取消发布应 200');
    const afterRemove = await fetch(`${base}${create.body.url}`);
    ok(afterRemove.status === 404, `取消后应 404，实际 ${afterRemove.status}`);
  });

  await test('发布目录产物：目录清单 + 子文件可访问 + 防路径穿越', async () => {
    const create = await api('POST', '/api/v1/publishes', { taskId: publishTaskId, slug: 'smoke-dir' });
    ok(create.status === 201, `发布任务目录应 201，实际 ${create.status}`);
    ok(create.body.kind === 'directory', '应为目录型发布');

    const listing = await fetch(`${base}/published/smoke-dir/`);
    ok(listing.status === 200, `目录清单应可访问，实际 ${listing.status}`);
    const body = await listing.json();
    ok(body.type === 'directory' && Array.isArray(body.entries), '目录清单结构不对');
    ok(body.entries.some((entry) => entry.name === 'output'), `清单里应有 output：${JSON.stringify(body.entries)}`);

    const sub = await fetch(`${base}/published/smoke-dir/${publishArtifact.relPath}`);
    ok(sub.status === 200, `子文件应可访问，实际 ${sub.status}`);

    const escaped = await fetch(`${base}/published/smoke-dir/..%2F..%2F..%2Fdtool.db`);
    ok(escaped.status === 404, `路径穿越应 404，实际 ${escaped.status}`);

    await api('DELETE', `/api/v1/publishes/${create.body.id}`);
  });

  await test('发布有效期：到期后立即失效', async () => {
    const create = await api('POST', '/api/v1/publishes', {
      taskId: publishTaskId,
      relPath: publishArtifact.relPath,
      ttlSeconds: 1,
    });
    ok(create.status === 201, `发布应 201，实际 ${create.status}`);
    ok(typeof create.body.expiresAt === 'string', '应返回 expiresAt');
    await sleep(1500);
    const res = await fetch(`${base}${create.body.url}`);
    ok(res.status === 404, `过期后应 404，实际 ${res.status}`);
  });

  await test('文件类参数返回扩展名限制，并在提交时校验', async () => {
    const params = await api('GET', '/api/v1/tools/demo-js-report/params');
    const field = params.body.fields.find((item) => item.name === 'inputPath');
    ok(field, '应能找到 inputPath 字段');
    assert.deepEqual(field.fileExtensions, ['.csv', '.tsv', '.txt'], `应返回扩展名限制：${JSON.stringify(field.fileExtensions)}`);
    ok(field.accept === '.csv,.tsv,.txt', `accept 应是逗号拼接的字符串：${field.accept}`);

    // 非文件类参数不应带扩展名限制
    const rows = params.body.fields.find((item) => item.name === 'rows');
    ok(rows.fileExtensions === null && rows.accept === null, '数字参数不应有扩展名限制');

    const bad = await api('POST', '/api/v1/tasks', {
      toolId: 'demo-js-report',
      params: { inputPath: 'D:/data/tool.exe' },
    });
    ok(bad.status === 400, `后缀不符应 400，实际 ${bad.status}`);
    const issue = (bad.body.error.details ?? []).find((detail) => detail.path === '/inputPath');
    ok(issue, `应给出 /inputPath 的字段级错误：${JSON.stringify(bad.body.error.details)}`);
    ok(/\.csv/.test(issue.message), `错误信息里应包含允许的后缀：${issue.message}`);

    const good = await api('POST', '/api/v1/tasks', {
      toolId: 'demo-js-report',
      params: { inputPath: 'D:/data/report.CSV', rows: 5 },
    });
    ok(good.status === 201, `大写后缀也应通过，实际 ${good.status}：${JSON.stringify(good.body)}`);
    await waitForTask(good.body.id, 'succeeded', 30000);
    await api('DELETE', `/api/v1/tasks/${good.body.id}`);
  });

  section('9. exe 运行时 + 鉴权');
  const exeToolsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtool-exe-tools-'));
  exeToolsRoot = exeToolsDir;
  const exeToolDir = path.join(exeToolsDir, 'exe-demo');
  fs.mkdirSync(exeToolDir, { recursive: true });
  fs.writeFileSync(
    path.join(exeToolDir, 'shim.mjs'),
    [
      "import fs from 'node:fs';",
      'const argv = process.argv.slice(2);',
      "const index = argv.indexOf('--params');",
      "const paramsFile = index >= 0 ? argv[index + 1] : process.env.DTOOL_PARAMS_FILE;",
      "const params = JSON.parse(fs.readFileSync(paramsFile, 'utf8'));",
      "process.stdout.write(JSON.stringify({ type: 'log', level: 'info', message: 'argv=' + argv.join('|') }) + '\\n');",
      "process.stdout.write(JSON.stringify({ type: 'progress', percent: 50, stage: 'exe-运行中', current: 1, total: 2 }) + '\\n');",
      'fs.mkdirSync(process.env.DTOOL_OUTPUT_DIR, { recursive: true });',
      "fs.writeFileSync(process.env.DTOOL_OUTPUT_DIR + '/exe-result.json', JSON.stringify({ from: 'exe', params }));",
      "process.stdout.write(JSON.stringify({ type: 'result', data: { from: 'exe', mode: params.mode } }) + '\\n');",
      "process.stdout.write('#dtool: {\"type\":\"progress\",\"percent\":100,\"stage\":\"exe-完成\"}\\n');",
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(exeToolDir, 'tool.json'),
    JSON.stringify(
      {
        id: 'exe-demo',
        name: 'EXE 运行时示例',
        runtime: 'exe',
        entry: process.execPath,
        args: ['shim.mjs'],
        concurrency: 1,
        params: {
          type: 'object',
          required: ['mode'],
          additionalProperties: false,
          properties: { mode: { type: 'string', enum: ['fast', 'full'], default: 'fast' } },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  await startServer({
    toolsDir: exeToolsDir,
    // DTOOL_PUBLISH_STAT_FILE_LIMIT 压到 2：用来验证"发布不设文件数硬限制"
    env: { DTOOL_API_KEY: 'smoke-secret', DTOOL_PUBLISH_STAT_FILE_LIMIT: '2' },
  });
  await test('配置 API Key 后未带凭据返回 401', async () => {
    const res = await fetch(`${base}/api/v1/tools`);
    ok(res.status === 401, `应返回 401，实际 ${res.status}`);
    const health = await fetch(`${base}/healthz`);
    ok(health.status === 200, 'healthz 不应要求鉴权');
  });

  await test('带正确 x-api-key 可以正常访问', async () => {
    const res = await api('GET', '/api/v1/tools', undefined, { headers: { 'x-api-key': 'smoke-secret' } });
    ok(res.status === 200, `应返回 200，实际 ${res.status}`);
    ok(res.body.total === 1 && res.body.items[0].id === 'exe-demo', '自定义工具目录未生效');
  });

  await test('exe 运行时：直接启动二进制、自动追加 --params、支持 #dtool 前缀', async () => {
    const task = await submit('exe-demo', { mode: 'full' });
    const progress = await waitForTask(task.id, 'succeeded', 60000);
    ok(progress.percent === 100, `进度应为 100，实际 ${progress.percent}`);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(detail.body.result && detail.body.result.from === 'exe', `结果应来自协议行：${JSON.stringify(detail.body.result)}`);
    ok(detail.body.result.mode === 'full', '参数应传进 exe');
    const logs = await api('GET', `/api/v1/tasks/${task.id}/logs`);
    const argvLine = logs.body.items.find((item) => item.msg.startsWith('argv='));
    ok(argvLine, '应记录到 exe 的启动参数');
    ok(argvLine.msg.includes('--params'), `应自动追加 --params：${argvLine.msg}`);
    ok(detail.body.artifacts.some((item) => item.relPath.endsWith('exe-result.json')), '应自动收集产物目录中的文件');
  });

  await test('目录文件数超过统计上限也能发布（只把数字标成下限）', async () => {
    const info = await api('GET', '/api/v1/system/info');
    ok(
      info.body.config.publish.statFileLimit === 2,
      `这个实例的统计上限应为 2，实际 ${info.body.config.publish.statFileLimit}`,
    );

    const task = await submit('exe-demo', { mode: 'fast' });
    await waitForTask(task.id, 'succeeded', 60000);

    // 任务目录里有 params.json / task.log / manifest.snapshot.json / output/…（> 2 个文件）
    const create = await api('POST', '/api/v1/publishes', { taskId: task.id, slug: 'multi-file' });
    ok(create.status === 201, `超过统计上限也应发布成功，实际 ${create.status}：${JSON.stringify(create.body)}`);
    ok(create.body.truncated === true, '应标记 truncated=true');
    ok(create.body.fileCount >= 2, `fileCount 应是下限：${create.body.fileCount}`);
    ok(typeof create.body.statNote === 'string', `应给出数字下限的说明：${JSON.stringify(create.body.statNote)}`);

    const listing = await fetch(`${base}/published/multi-file/`);
    ok(listing.status === 200, `发布后目录清单仍应可访问，实际 ${listing.status}`);
    const body = await listing.json();
    ok(body.type === 'directory' && Array.isArray(body.entries), '目录清单结构不对');
  });
  await stopServer();

  // ---------------------------------------------------------------- 收尾
  console.log(`\n${'-'.repeat(60)}`);
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  if (failures.length > 0) {
    for (const failure of failures) console.log(`  \u2717 ${failure.name}\n      ${failure.message}`);
  }
  return failures.length === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.error('\n测试执行异常：', err);
  exitCode = 1;
} finally {
  await stopServer({ hard: true });
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    if (exeToolsRoot) fs.rmSync(exeToolsRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
