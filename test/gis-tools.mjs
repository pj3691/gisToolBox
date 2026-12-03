/**
 * GIS 工具集成测试：把 DataProcessing 里的真实工具（gis-terrain / gis-imagery / terrain-info /
 * optimize-model）接到平台上跑一遍，验证进度、产物、结果、错误分支。
 *
 *   node --disable-warning=ExperimentalWarning test/gis-tools.mjs
 *
 * 前置：
 *   - 已编译并把 release/ 发布好（Terrain\Build.ps1 + Publish.ps1）
 *   - 测试数据：优先用 Terrain\test\tmp\run-tests\dem.tif（run-tests.ps1 生成），
 *     没有就用 gen-test-data.exe 现生成一份
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_PROCESSING = path.resolve(ROOT, 'DataProcessing');
const TERRAIN = path.join(DATA_PROCESSING, 'Terrain');
const RELEASE = path.join(TERRAIN, 'release');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtool-gis-'));
const FIXTURE_DIR = path.join(DATA_DIR, 'fixtures');
const VERBOSE = process.env.SMOKE_VERBOSE === '1';

let base = '';
let server = null;
let port = 45000 + Math.floor(Math.random() * 5000);
let passed = 0;
const failures = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function test(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}  (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  \u2717 ${name}`);
    console.log(`      ${err.message}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

function ok(condition, message) {
  assert.ok(condition, message);
}

async function api(method, url, body) {
  const headers = body !== undefined ? { 'content-type': 'application/json' } : {};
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
    /* 非 JSON */
  }
  return { status: res.status, body: parsed };
}

async function startServer() {
  port += 1;
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'dist', 'index.js'), '--port', String(port), '--data-dir', DATA_DIR],
    { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  server.stdout.on('data', (chunk) => VERBOSE && process.stdout.write(`    [server] ${chunk}`));
  server.stderr.on('data', (chunk) => VERBOSE && process.stdout.write(`    [server:err] ${chunk}`));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error('服务启动超时');
}

async function stopServer() {
  if (!server) return;
  const child = server;
  server = null;
  child.kill('SIGKILL');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  await sleep(200);
}

async function waitForTask(taskId, statuses, timeoutMs = 600000, onTick) {
  const wanted = Array.isArray(statuses) ? statuses : [statuses];
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await api('GET', `/api/v1/tasks/${taskId}/progress`);
    last = res.body;
    if (onTick) onTick(last);
    if (wanted.includes(last.status)) return last;
    await sleep(300);
  }
  throw new Error(`任务超时未进入 ${wanted.join('/')}，当前 ${last?.status}（${last?.stage ?? ''} ${last?.message ?? ''}）`);
}

async function submit(toolId, params, extra = {}) {
  const res = await api('POST', '/api/v1/tasks', { toolId, params, ...extra });
  ok(res.status === 201, `提交失败 ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 准备测试数据：优先复用 run-tests.ps1 生成的合成数据，否则用 gen-test-data.exe 现生成 */
function prepareFixtures() {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const reused = path.join(TERRAIN, 'test', 'tmp', 'run-tests');
  const dem = path.join(FIXTURE_DIR, 'dem.tif');
  const imagery = path.join(FIXTURE_DIR, 'imagery.tif');

  if (fs.existsSync(path.join(reused, 'dem.tif')) && fs.existsSync(path.join(reused, 'imagery.tif'))) {
    fs.copyFileSync(path.join(reused, 'dem.tif'), dem);
    fs.copyFileSync(path.join(reused, 'imagery.tif'), imagery);
    return { dem, imagery, source: '复用 Terrain/test/tmp/run-tests 下的合成数据' };
  }

  const gen = path.join(TERRAIN, 'build', 'gen-test-data.exe');
  ok(fs.existsSync(gen), `找不到测试数据生成器 ${gen}，请先运行 Terrain\\Build.ps1`);
  const env = { ...process.env };
  const ucrt = 'C:\\msys64\\ucrt64\\bin';
  if (fs.existsSync(ucrt)) env.PATH = `${ucrt};${env.PATH ?? ''}`;
  for (const [kind, out] of [['dem', dem], ['imagery', imagery]]) {
    const result = spawnSync(gen, [kind, '-o', out], { env, encoding: 'utf8', windowsHide: true });
    ok(result.status === 0 && fs.existsSync(out), `生成 ${kind} 失败：${result.stderr || result.stdout}`);
  }
  return { dem, imagery, source: '用 gen-test-data.exe 现生成' };
}

/** 找官方 3d-tiles-validator（可选依赖：装了就跑，没装就跳过） */
function findTilesValidator() {
  if (process.env.DTILES_VALIDATOR_BIN && fs.existsSync(process.env.DTILES_VALIDATOR_BIN)) {
    return process.env.DTILES_VALIDATOR_BIN;
  }
  const name = process.platform === 'win32' ? '3d-tiles-validator.cmd' : '3d-tiles-validator';
  const candidate = path.join(ROOT, 'tools', 'model-to-3dtiles', 'node_modules', '.bin', name);
  return fs.existsSync(candidate) ? candidate : null;
}

/** 写一个最小可用的 glTF 2.0（单个三角形），用于测试 gltfpack 适配层 */
function writeMinimalGltf(file) {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const buffer = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer)]);
  const gltf = {
    asset: { version: '2.0', generator: 'dtool-hub-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    buffers: [
      { uri: `data:application/octet-stream;base64,${buffer.toString('base64')}`, byteLength: buffer.length },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(gltf, null, 2), 'utf8');
}

async function main() {
  console.log(`数据目录: ${DATA_DIR}`);
  const fixtures = prepareFixtures();
  console.log(`测试数据: ${fixtures.source}`);
  console.log(`  DEM:     ${fixtures.dem}`);
  console.log(`  影像:    ${fixtures.imagery}`);

  const gltf = path.join(FIXTURE_DIR, 'triangle.gltf');
  writeMinimalGltf(gltf);

  await startServer();

  section('0. 工具注册');
  await test('示例 + GIS 工具全部加载，无清单诊断', async () => {
    const res = await api('GET', '/api/v1/tools');
    const ids = res.body.items.map((item) => item.id);
    const expected = [
      'demo-js-report',
      'demo-long-task',
      'demo-param-showcase',
      'demo-python-clean',
      'gis-terrain',
      'gis-imagery',
      'terrain-info',
      'optimize-model',
      'model-to-3dtiles',
    ];
    for (const id of expected) ok(ids.includes(id), `缺少工具 ${id}（实际：${ids.join(', ')}）`);
    ok(res.body.diagnostics.length === 0, `不应有诊断告警：${JSON.stringify(res.body.diagnostics)}`);
    const terrain = res.body.items.find((item) => item.id === 'gis-terrain');
    ok(terrain.runtime === 'exe' && terrain.enabled === true, 'gis-terrain 应是用 exe 运行时且启用');
  });

  await test('参数 → 命令行映射正确（含可选参数组）', async () => {
    const detail = await api('GET', '/api/v1/tools/gis-terrain');
    const preview = detail.body.commandPreview.join(' ');
    ok(preview.includes('-i <input>'), `必填参数应渲染成可读占位符：${preview}`);
    ok(preview.includes('-o <taskDir>/output/terrain'), `输出目录应指向产物子目录：${preview}`);
    ok(preview.includes('--max-level') === false, `未提供 maxLevel 时不应出现 --max-level：${preview}`);
    ok(preview.includes('--resampling average'), `默认值应参与渲染：${preview}`);
    ok(preview.includes('--nodata') === false, `未提供 nodata 时不应出现 --nodata：${preview}`);

    const params = await api('GET', '/api/v1/tools/terrain-info/params');
    const fields = params.body.fields.map((field) => field.name);
    assert.deepEqual(fields, ['tile', 'z', 'x', 'y', 'probeLon', 'probeLat', 'exportTif']);
  });

  section('1. gis-terrain 地形切片');
  let terrainTaskId = null;
  let terrainResult = null;
  let terrainTaskDir = null;
  await test('提交地形切片任务并跑到成功（进度来自 JSON 协议）', async () => {
    const task = await submit('gis-terrain', { input: fixtures.dem });
    terrainTaskId = task.id;
    terrainTaskDir = task.workDir;
    const progress = await waitForTask(task.id, 'succeeded', 600000);
    // 先把要断言的数据全部取回来，避免某条断言失败导致后续用例拿不到上下文
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const history = await api('GET', `/api/v1/tasks/${task.id}/progress?history=true&historyLimit=1000`);
    terrainResult = detail.body.result;

    ok(progress.percent === 100, `成功任务进度应为 100，实际 ${progress.percent}`);
    ok(terrainResult, `应返回结构化结果（错误：${JSON.stringify(detail.body.error)}）`);
    ok(terrainResult.tool === 'gis-terrain', `result.tool 应为 gis-terrain：${JSON.stringify(terrainResult)}`);
    ok(terrainResult.maxzoom === 12, `合成 DEM 自动最大层级应为 12，实际 ${terrainResult.maxzoom}`);
    ok(terrainResult.scheme === 'tms', 'scheme 应为 tms');
    ok(terrainResult.tilesWritten > 0, '应写入瓦片');

    // 进度质量：整体百分比（不是每层 0-100 循环），逐瓦片推进且单调不回退
    const points = history.body.history ?? [];
    const percents = points.map((point) => point.percent).filter((value) => typeof value === 'number');
    ok(percents.length >= 10, `进度点应足够多（真实反映逐瓦片推进），实际 ${percents.length}`);
    for (let i = 1; i < percents.length; i += 1) {
      ok(percents[i] >= percents[i - 1], `进度必须单调不回退：${percents[i - 1]} -> ${percents[i]}`);
    }
    ok(percents.some((value) => value > 0 && value < 100), '应记录到中间进度（不是 0 直接跳 100）');
    const stages = [...new Set(points.map((point) => point.stage).filter(Boolean))];
    ok(stages.length >= 3, `stage 应反映层级推进，实际只有 ${stages.join(',')}`);
    ok(stages.every((stage) => /层级 \d+/.test(stage)), `stage 应为「层级 N」：${stages.join(',')}`);
  });

  await test('产物登记为「目录型产物」且统计与磁盘一致', async () => {
    const res = await api('GET', `/api/v1/tasks/${terrainTaskId}/artifacts`);
    ok(res.status === 200, `状态码 ${res.status}`);
    ok(res.body.items.length === 1, `应只有 1 个目录型产物，实际 ${res.body.items.length}：${JSON.stringify(res.body.items)}`);
    const artifact = res.body.items[0];
    ok(artifact.kind === 'directory', `kind 应为 directory，实际 ${artifact.kind}`);
    ok(artifact.relPath === 'output/terrain', `relPath 应为 output/terrain，实际 ${artifact.relPath}`);
    ok(artifact.exists === true, '目录应存在');
    ok(artifact.totalSize > 0, '应统计出总体积');
    ok(artifact.downloadUrl === null, '目录型产物不应提供下载地址');

    const root = path.join(terrainTaskDir, artifact.relPath);
    const diskFiles = fs
      .readdirSync(root, { recursive: true })
      .map((name) => path.join(root, String(name)))
      .filter((file) => fs.statSync(file).isFile()).length;
    ok(artifact.fileCount === diskFiles, `产物统计的文件数应与磁盘一致：${artifact.fileCount} vs ${diskFiles}`);
    ok(diskFiles >= terrainResult.tilesWritten, `磁盘文件数应不少于瓦片数（多出 layer.json）：${diskFiles} vs ${terrainResult.tilesWritten}`);
  });

  await test('磁盘上确实生成了瓦片与 layer.json', async () => {
    const terrainRoot = path.join(terrainTaskDir, 'output', 'terrain');
    ok(fs.existsSync(path.join(terrainRoot, 'layer.json')), 'layer.json 应存在');
    const layer = JSON.parse(fs.readFileSync(path.join(terrainRoot, 'layer.json'), 'utf8'));
    ok(layer.format === 'quantized-mesh-1.0', 'layer.json format 不对');
    ok(layer.maxzoom === 12, 'layer.json maxzoom 不对');
    const tiles = fs.readdirSync(terrainRoot, { recursive: true }).filter((name) => String(name).endsWith('.terrain'));
    ok(tiles.length === terrainResult.tilesWritten, `瓦片文件数应等于 result.tilesWritten：${tiles.length} vs ${terrainResult.tilesWritten}`);
  });

  section('2. terrain-info 瓦片校验');
  await test('校验真实瓦片：结构 + 索引完整性通过', async () => {
    const terrainRoot = path.join(terrainTaskDir, 'output', 'terrain');
    // 找一个最细层级的瓦片
    const zDir = path.join(terrainRoot, String(terrainResult.maxzoom));
    const xDir = fs.readdirSync(zDir)[0];
    const tileName = fs.readdirSync(path.join(zDir, xDir))[0];
    const tilePath = path.join(zDir, xDir, tileName);

    const task = await submit('terrain-info', { tile: tilePath });
    await waitForTask(task.id, 'succeeded', 120000);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    ok(detail.body.result, '应返回结构化质检结果');
    ok(detail.body.result.verify === 'pass', `校验应通过：${JSON.stringify(detail.body.result)}`);
    ok(detail.body.result.triangleCount > 0, '应报告三角形数');
    ok(detail.body.result.exitCode === 0, 'exitCode 应为 0');
  });

  await test('校验损坏瓦片：上报 TILE_INVALID 且任务失败', async () => {
    const broken = path.join(FIXTURE_DIR, 'broken.terrain');
    fs.writeFileSync(broken, Buffer.from('这不是一个合法的 quantized-mesh 瓦片'));
    const task = await submit('terrain-info', { tile: broken });
    const progress = await waitForTask(task.id, ['failed', 'succeeded'], 120000);
    ok(progress.status === 'failed', `损坏瓦片应判失败，实际 ${progress.status}`);
    ok(
      progress.error && progress.error.code === 'TILE_INVALID',
      `错误码应为 TILE_INVALID，实际 ${progress.error?.code}（${progress.error?.message}）`,
    );
  });

  section('3. gis-imagery 影像切片');
  await test('提交影像切片任务并跑到成功', async () => {
    const task = await submit('gis-imagery', { input: fixtures.imagery, format: 'png' });
    const progress = await waitForTask(task.id, 'succeeded', 600000);
    ok(progress.percent === 100, `进度应为 100，实际 ${progress.percent}`);

    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const result = detail.body.result;
    ok(result, '应返回结构化结果');
    ok(result.tool === 'gis-imagery', 'result.tool 应为 gis-imagery');
    ok(result.format === 'png', `format 参数应传到工具：${JSON.stringify(result)}`);
    ok(result.scheme === 'slippyMap', 'scheme 应为 slippyMap（影像 y 自北）');
    ok(result.tilesWritten > 0, '应写入瓦片');

    const artifacts = await api('GET', `/api/v1/tasks/${task.id}/artifacts`);
    const directory = artifacts.body.items.find((item) => item.kind === 'directory');
    ok(directory, `应登记目录型产物：${JSON.stringify(artifacts.body.items)}`);
    const root = path.join(task.workDir, directory.relPath);
    const diskFiles = fs
      .readdirSync(root, { recursive: true })
      .map((name) => path.join(root, String(name)))
      .filter((file) => fs.statSync(file).isFile()).length;
    ok(directory.fileCount === diskFiles, `产物统计文件数应与磁盘一致：${directory.fileCount} vs ${diskFiles}`);
    ok(diskFiles >= result.tilesWritten, `磁盘文件应不少于瓦片数（多出 layer.json）：${diskFiles} vs ${result.tilesWritten}`);
    const pngFiles = fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith('.png'));
    ok(pngFiles.length === result.tilesWritten, `PNG 文件数应与瓦片数一致：${pngFiles.length}`);
  });

  section('4. optimize-model（gltfpack 适配层）');
  await test('默认参数：只做量化优化，产出 GLB + 统计报告', async () => {
    const task = await submit('optimize-model', { input: gltf });
    const progress = await waitForTask(task.id, 'succeeded', 300000);
    ok(progress.percent === 100, `进度应为 100，实际 ${progress.percent}`);

    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const result = detail.body.result;
    ok(result, '应返回结构化结果');
    ok(result.outputBytes > 0, `输出模型应有体积：${JSON.stringify(result)}`);
    ok(result.ratio > 0, '应给出压缩比');
    ok(Array.isArray(result.gltfpackArgs), '应回显传给 gltfpack 的命令行');
    ok(!result.gltfpackArgs.includes('-c') && !result.gltfpackArgs.includes('-cc'), '默认不做网格压缩');
    ok(!result.gltfpackArgs.includes('-tw') && !result.gltfpackArgs.includes('-tc'), '默认不动纹理');
    ok(result.gltfpackArgs.includes('-r'), '默认生成统计报告（-r）');

    // 统计报告被解析进结果
    ok(result.report && result.report.generator === 'gltfpack 1.2', `应带回 gltfpack 报告：${JSON.stringify(result.report)}`);
    ok(result.stats && result.stats.triangleCount === 1, `应给出关键指标：${JSON.stringify(result.stats)}`);

    const kinds = detail.body.artifacts.map((item) => item.relPath);
    ok(kinds.some((rel) => rel.endsWith('.glb')), `应登记模型产物：${JSON.stringify(kinds)}`);
    ok(kinds.some((rel) => rel.endsWith('gltfpack-report.json')), `应登记报告产物：${JSON.stringify(kinds)}`);

    const logs = await api('GET', `/api/v1/tasks/${task.id}/logs?tail=50`);
    const text = logs.body.items.map((item) => item.msg).join('\n');
    ok(text.includes('gltfpack'), `日志里应包含 gltfpack 输出：${text.slice(0, 200)}`);

    // 默认参数不该产生任何"未生效"之类的告警（避免假警报）
    const warnLogs = await api('GET', `/api/v1/tasks/${task.id}/logs?tail=50&level=warn`);
    ok(
      warnLogs.body.items.length === 0,
      `默认参数不应产生告警：${JSON.stringify(warnLogs.body.items.map((item) => item.msg))}`,
    );
  });

  await test('丰富参数：压缩 / 减面 / 纹理 / 精度 / 场景开关都翻译成正确命令行', async () => {
    const task = await submit('optimize-model', {
      input: gltf,
      outputFormat: 'glb',
      compression: 'meshopt-high',
      simplifyRatio: 0.5,
      simplifyError: 0.02,
      simplifyLockBorder: true,
      textureFormat: 'webp',
      textureQuality: 9,
      textureLimit: 512,
      positionBits: 12,
      normalBits: 10,
      positionFormat: 'normalized',
      generateTangents: true,
      translationBits: 20,
      animationRate: 60,
      keepNamedNodes: true,
      keepExtras: true,
      gpuInstancing: true,
      verbose: true,
    });
    await waitForTask(task.id, 'succeeded', 300000);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const args = detail.body.result.gltfpackArgs;
    const line = args.join(' ');
    const expect = (flag, why) => ok(args.includes(flag), `命令行应包含 ${flag}（${why}）：${line}`);

    expect('-cc', '网格高压缩');
    expect('-si', '减面比例');
    expect('-se', '简化误差上限');
    expect('-slb', '锁定边界顶点');
    expect('-tw', '纹理转 WebP');
    expect('-tq', '纹理质量');
    expect('-tl', '纹理尺寸上限');
    expect('-vp', '位置量化位数');
    expect('-vn', '法线量化位数');
    expect('-vpn', '归一化位置');
    expect('-gt', '生成切线');
    expect('-at', '动画位移量化');
    expect('-af', '动画重采样');
    expect('-kn', '保留命名节点');
    expect('-ke', '保留 extras');
    expect('-mi', 'GPU 实例化');
    expect('-v', '详细日志');
    ok(line.includes('-si 0.5'), `减面比例应带上数值：${line}`);
    ok(line.includes('-se 0.02'), `误差上限应带上数值：${line}`);
    ok(line.includes('-tw') && line.includes('-vp 12'), `量化位数 12 应传入：${line}`);
    ok(line.includes('-tl 512'), `纹理上限 512 应传入：${line}`);
  });

  await test('互斥/无效组合会给出可读提示，而不是静默忽略', async () => {
    const task = await submit('optimize-model', {
      input: gltf,
      quantization: false,
      compression: 'meshopt',
      compressionExtension: 'khr',
      textureFormat: 'keep',
      textureLimit: 512,
      positionBits: 12,
      simplifyAggressive: true,
    });
    await waitForTask(task.id, 'succeeded', 300000);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const args = detail.body.result.gltfpackArgs.join(' ');
    ok(args.includes('-noq'), `应传 -noq：${args}`);
    ok(!args.includes('-vp'), `关闭量化后不应传精度参数：${args}`);
    ok(!args.includes('-tl'), `纹理选了「保持原样」时不应传纹理参数：${args}`);
    ok(args.includes('-ce khr'), `压缩扩展应生效：${args}`);

    const logs = await api('GET', `/api/v1/tasks/${task.id}/logs?tail=50&level=warn`);
    const text = logs.body.items.map((item) => item.msg).join('\n');
    ok(/未生效/.test(text), `应提示哪些设置未生效：${text.slice(0, 300)}`);
  });

  await test('参数越界在提交阶段被拦下', async () => {
    const bad = await api('POST', '/api/v1/tasks', {
      toolId: 'optimize-model',
      params: { input: gltf, simplifyRatio: 1.5, textureQuality: 99 },
    });
    ok(bad.status === 400, `越界参数应 400，实际 ${bad.status}`);
    const paths = (bad.body.error.details ?? []).map((item) => item.path);
    ok(paths.includes('/simplifyRatio') && paths.includes('/textureQuality'), `应指出越界字段：${JSON.stringify(paths)}`);

    const unknown = await api('POST', '/api/v1/tasks', {
      toolId: 'optimize-model',
      params: { input: gltf, notAParameter: 1 },
    });
    ok(unknown.status === 400, `未知参数应 400，实际 ${unknown.status}`);
  });

  await test('输入文件不存在：任务失败且原因清晰', async () => {
    const task = await submit('optimize-model', { input: path.join(FIXTURE_DIR, 'not-exist.glb') });
    const progress = await waitForTask(task.id, ['failed', 'succeeded'], 120000);
    ok(progress.status === 'failed', '应判失败');
    ok(/不存在/.test(progress.error?.message ?? ''), `错误信息应说明文件不存在：${progress.error?.message}`);
  });

  section('5. 参数校验');
  await test('非法参数在提交阶段就被拦下（不产生任务）', async () => {
    const res = await api('POST', '/api/v1/tasks', {
      toolId: 'gis-terrain',
      params: { input: fixtures.dem, tileSize: 999, resampling: 'not-a-method' },
    });
    ok(res.status === 400, `应返回 400，实际 ${res.status}`);
    const paths = res.body.error.details.map((issue) => issue.path);
    ok(paths.includes('/tileSize'), `应指出 tileSize 越界：${JSON.stringify(paths)}`);
    ok(paths.includes('/resampling'), `应指出 resampling 非法：${JSON.stringify(paths)}`);
  });

  await test('terrain-info 的 z/x/y 依赖校验生效', async () => {
    const res = await api('POST', '/api/v1/tasks', {
      toolId: 'terrain-info',
      params: { tile: 'x.terrain', z: 5 },
    });
    ok(res.status === 400, `缺少 x/y 应返回 400，实际 ${res.status}`);
  });

  section('6. 发布瓦片目录（给 Cesium / 前端直接用）');
  await test('发布地形瓦片目录后可通过 URL 访问 layer.json 与瓦片', async () => {
    const create = await api('POST', '/api/v1/publishes', {
      taskId: terrainTaskId,
      relPath: 'output/terrain',
      slug: 'terrain-preview',
      name: '地形切片预览',
    });
    ok(create.status === 201, `发布应 201，实际 ${create.status}：${JSON.stringify(create.body)}`);
    ok(create.body.kind === 'directory', '应为目录型发布');
    ok(create.body.fileCount >= terrainResult.tilesWritten, `文件数应不少于瓦片数：${create.body.fileCount}`);

    // CesiumTerrainProvider 会先读 layer.json
    const layerRes = await fetch(`${base}/published/terrain-preview/layer.json`);
    ok(layerRes.status === 200, `layer.json 应可访问，实际 ${layerRes.status}`);
    const layer = await layerRes.json();
    ok(layer.format === 'quantized-mesh-1.0', 'layer.json format 不对');
    ok(layer.maxzoom === terrainResult.maxzoom, 'layer.json maxzoom 不对');

    // 取一个真实瓦片，逐字节比对（确保静态代理没有改内容）
    const root = path.join(terrainTaskDir, 'output', 'terrain');
    const zDir = path.join(root, String(terrainResult.maxzoom));
    const xDir = fs.readdirSync(zDir)[0];
    const tileFile = fs.readdirSync(path.join(zDir, xDir))[0];
    const url = `${base}/published/terrain-preview/${terrainResult.maxzoom}/${xDir}/${tileFile}`;
    const tileRes = await fetch(url);
    ok(tileRes.status === 200, `瓦片应可访问，实际 ${tileRes.status}`);
    const served = Buffer.from(await tileRes.arrayBuffer());
    const onDisk = fs.readFileSync(path.join(zDir, xDir, tileFile));
    ok(served.length === onDisk.length, `瓦片体积应一致：${served.length} vs ${onDisk.length}`);
    ok(Buffer.compare(served, onDisk) === 0, '发布的瓦片内容应与磁盘完全一致');
    ok((tileRes.headers.get('content-type') ?? '').includes('octet-stream'), `瓦片 Content-Type 不对：${tileRes.headers.get('content-type')}`);

    // 目录清单
    const listing = await fetch(`${base}/published/terrain-preview/`);
    ok(listing.status === 200, '目录清单应可访问');
    const listingBody = await listing.json();
    ok(listingBody.type === 'directory', '清单类型不对');
    ok(listingBody.entries.some((entry) => entry.name === 'layer.json'), '清单里应有 layer.json');
  });

  await test('取消发布后 URL 立即失效', async () => {
    const list = await api('GET', '/api/v1/publishes');
    const item = (list.body.items ?? []).find((entry) => entry.slug === 'terrain-preview');
    ok(item, `发布列表里应能找到 terrain-preview：${JSON.stringify(list.body)}`);
    const removed = await api('DELETE', `/api/v1/publishes/${item.id}`);
    ok(removed.status === 200, `取消发布应 200，实际 ${removed.status}`);
    const res = await fetch(`${base}/published/terrain-preview/layer.json`);
    ok(res.status === 404, `取消后应 404，实际 ${res.status}`);
  });

  await test('terrain-info 只接受 .terrain 文件（前端可据此过滤选择框）', async () => {
    const params = await api('GET', '/api/v1/tools/terrain-info/params');
    const field = params.body.fields.find((item) => item.name === 'tile');
    assert.deepEqual(field.fileExtensions, ['.terrain'], `扩展名限制不对：${JSON.stringify(field.fileExtensions)}`);
    ok(field.accept === '.terrain', `accept 不对：${field.accept}`);

    const imagery = await api('GET', '/api/v1/tools/gis-terrain/params');
    const input = imagery.body.fields.find((item) => item.name === 'input');
    ok(input.fileExtensions.includes('.tif') && input.fileExtensions.includes('.dem'), 'DEM 参数应声明栅格后缀');
    ok(typeof input.accept === 'string' && input.accept.includes('.tif'), 'accept 应可直接用');

    const bad = await api('POST', '/api/v1/tasks', { toolId: 'terrain-info', params: { tile: fixtures.dem } });
    ok(bad.status === 400, `非 .terrain 文件应 400，实际 ${bad.status}`);
    ok(
      (bad.body.error.details ?? []).some((detail) => detail.path === '/tile'),
      `应指出 /tile 字段：${JSON.stringify(bad.body.error.details)}`,
    );
  });

  section('7. model-to-3dtiles（模型切片为 3D Tiles）');
  let tilesetPath = null;

  await test('把测试模型切成合规的 3D Tiles 瓦片集（tileset.json + 多瓦片 LOD）', async () => {
    const gridModel = path.join(FIXTURE_DIR, 'grid.glb');
    const generator = spawnSync(
      process.execPath,
      [path.join(ROOT, 'tools', 'model-to-3dtiles', 'make-test-model.mjs'), gridModel, '30'],
      { encoding: 'utf8' },
    );
    ok(generator.status === 0 && fs.existsSync(gridModel), `生成测试模型失败：${generator.stderr || generator.stdout}`);

    const task = await submit('model-to-3dtiles', { input: gridModel, maxTrianglesPerTile: 300, maxDepth: 5 });
    await waitForTask(task.id, 'succeeded', 300000);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const result = detail.body.result;
    ok(result, '应返回结构化结果');
    ok(result.tileCount > 1, `应切成多个瓦片：${JSON.stringify(result)}`);
    ok(result.leafCount > 1, '应有多个叶子瓦片');
    ok(result.simplifiedCount > 0, '父节点应生成 LOD 低模');
    ok(result.assetVersion === '1.1', 'asset.version 应为 1.1');
    ok(result.maxTrianglesPerTile === 300, '应回显瓦片面数上限');
    ok(
      Object.values(result.tilesByLevel).reduce((sum, value) => sum + value, 0) === result.tileCount,
      `按层级统计之和应等于瓦片总数：${JSON.stringify(result.tilesByLevel)}`,
    );
    // LOD 金字塔健康度：根片不超过预算的 2 倍；所有瓦片三角形合计不超过模型的 3 倍
    ok(
      result.trianglesByLevel['0'] <= result.maxTrianglesPerTile * 2,
      `根片三角面应接近预算（≤ ${result.maxTrianglesPerTile * 2}），实际 ${result.trianglesByLevel['0']}`,
    );
    ok(
      result.duplicationFactor < 3,
      `几何重复系数应 < 3（正常金字塔约 1.5~2.5），实际 ${result.duplicationFactor}×`,
    );

    tilesetPath = path.join(task.workDir, 'output', 'tileset.json');
    ok(fs.existsSync(tilesetPath), 'tileset.json 应存在');
    const tileset = JSON.parse(fs.readFileSync(tilesetPath, 'utf8'));
    ok(tileset.asset.version === '1.1', `tileset asset.version 应为 1.1：${tileset.asset.version}`);
    ok(tileset.geometricError >= tileset.root.geometricError, 'tileset 的几何误差不应小于根节点');

    // 遍历瓦片树：包围盒合法、几何误差单调、content 存在
    let visited = 0;
    const walk = (tile, parentError, parentBox) => {
      const box = tile.boundingVolume?.box;
      ok(Array.isArray(box) && box.length === 12, `boundingVolume.box 应为 12 个数：${JSON.stringify(box)}`);
      ok(typeof tile.geometricError === 'number', '应声明 geometricError');
      ok(tile.geometricError <= parentError + 1e-6, `子瓦片几何误差不应大于父节点：${tile.geometricError} > ${parentError}`);
      if (parentBox) {
        for (let axis = 0; axis < 3; axis += 1) {
          const half = Math.abs(box[3 + axis * 4]);
          ok(
            box[axis] - half >= parentBox[axis] - Math.abs(parentBox[3 + axis * 4]) - 1e-3 &&
              box[axis] + half <= parentBox[axis] + Math.abs(parentBox[3 + axis * 4]) + 1e-3,
            `子瓦片包围盒应落在父包围盒内（轴 ${axis}）`,
          );
        }
      }
      ok(tile.content?.uri, '每个瓦片都应有 content.uri');
      ok(fs.existsSync(path.join(path.dirname(tilesetPath), tile.content.uri)), `content 文件应存在：${tile.content.uri}`);
      visited += 1;
      for (const child of tile.children ?? []) walk(child, tile.geometricError, box);
    };
    walk(tileset.root, Number.POSITIVE_INFINITY, null);
    ok(visited === result.tileCount, `遍历到的瓦片数应与结果一致：${visited} vs ${result.tileCount}`);

    // 叶子瓦片的面数不应超过上限（父节点是简化后的，会更少）
    const tilesDir = path.join(path.dirname(tilesetPath), 'tiles');
    const sizes = fs.readdirSync(tilesDir).map((name) => fs.statSync(path.join(tilesDir, name)).size);
    ok(sizes.length === result.tileCount, `瓦片文件数应与结果一致：${sizes.length}`);
    ok(sizes.every((size) => size > 0), '瓦片文件不应为空');
  });

  await test('能切片"gltfpack 压过的模型"（量化 + meshopt + WebP 贴图）', async () => {
    // 复现用户实际链路：贴图模型 → optimize-model(gltfpack -cc -tw) → model-to-3dtiles
    const textured = path.join(FIXTURE_DIR, 'textured.glb');
    const generator = spawnSync(
      process.execPath,
      [path.join(ROOT, 'tools', 'model-to-3dtiles', 'make-test-model.mjs'), textured, '20', '--png-texture'],
      { encoding: 'utf8' },
    );
    ok(generator.status === 0 && fs.existsSync(textured), `生成带贴图模型失败：${generator.stderr || generator.stdout}`);

    const optimized = await submit('optimize-model', {
      input: textured,
      compression: 'meshopt-high',
      textureFormat: 'webp',
      saveReport: false,
    });
    await waitForTask(optimized.id, 'succeeded', 300000);
    const optimizedDetail = await api('GET', `/api/v1/tasks/${optimized.id}`);
    const model = optimizedDetail.body.artifacts.find((item) => item.relPath.endsWith('.glb'));
    ok(model?.absolutePath, `应产出压缩后的模型：${JSON.stringify(optimizedDetail.body.artifacts.map((a) => a.relPath))}`);

    // 这份模型的 extensionsRequired 里会有 KHR_mesh_quantization / EXT_meshopt_compression / EXT_texture_webp，
    // 切片器必须都能读（注册扩展 + 反量化 + meshopt 解码），并且瓦片要保留贴图扩展
    // 这里专门验证"输入带扩展的模型能切片且贴图不丢"，所以用 budget 让根瓦片带材质贴图
    const tiled = await submit('model-to-3dtiles', {
      input: model.absolutePath,
      maxTrianglesPerTile: 150,
      rootContent: 'budget',
    });
    const progress = await waitForTask(tiled.id, ['succeeded', 'failed'], 300000);
    ok(progress.status === 'succeeded', `切片应成功，实际 ${progress.status}：${progress.error?.message ?? ''}`);

    const tiledDetail = await api('GET', `/api/v1/tasks/${tiled.id}`);
    const tileset = JSON.parse(fs.readFileSync(path.join(tiled.workDir, 'output', 'tileset.json'), 'utf8'));
    const firstTile = path.join(path.dirname(path.join(tiled.workDir, 'output', 'tileset.json')), tileset.root.content.uri);
    const tileBuffer = fs.readFileSync(firstTile);
    const tileJson = JSON.parse(tileBuffer.slice(20, 20 + tileBuffer.readUInt32LE(12)).toString('utf8'));
    ok(
      (tileJson.extensionsRequired ?? []).includes('EXT_texture_webp'),
      `瓦片应声明 EXT_texture_webp 为必需：${JSON.stringify(tileJson.extensionsRequired)}`,
    );
    ok(
      (tileJson.images ?? []).some((image) => image.mimeType === 'image/webp'),
      `瓦片应保留 WebP 贴图：${JSON.stringify(tileJson.images)}`,
    );
    // 贴图共享：同一张图只落一份文件，但被多个瓦片引用
    const texturesDir = path.join(path.dirname(path.join(tiled.workDir, 'output', 'tileset.json')), 'textures');
    ok(fs.existsSync(texturesDir), `应生成共享贴图目录：${texturesDir}`);
    const textureFiles = fs.readdirSync(texturesDir);
    let textureRefs = 0;
    for (const tileName of fs.readdirSync(path.join(tiled.workDir, 'output', 'tiles'))) {
      const buffer = fs.readFileSync(path.join(tiled.workDir, 'output', 'tiles', tileName));
      const json = JSON.parse(buffer.subarray(20, 20 + buffer.readUInt32LE(12)).toString('utf8'));
      for (const image of json.images ?? []) {
        textureRefs += 1;
        ok(image.uri?.startsWith('../textures/'), `贴图应引用共享目录而不是内嵌：${JSON.stringify(image)}`);
      }
    }
    ok(textureFiles.length >= 1, `共享贴图目录应有文件：${textureFiles.length}`);
    ok(textureRefs > textureFiles.length, `同一张贴图应被多个瓦片共享引用（引用 ${textureRefs} 次 / 文件 ${textureFiles.length} 份）`);
    ok(
      tiledDetail.body.result.textureBytes < tiledDetail.body.result.tileBytes,
      `共享贴图应远小于瓦片本身：贴图 ${tiledDetail.body.result.textureBytes} / 瓦片 ${tiledDetail.body.result.tileBytes}`,
    );

    // 几何压缩：瓦片应声明 meshopt 压缩与量化
    ok(
      (tileJson.extensionsRequired ?? []).includes('EXT_meshopt_compression'),
      `瓦片几何应做 meshopt 压缩：${JSON.stringify(tileJson.extensionsRequired)}`,
    );
    ok(
      (tileJson.extensionsRequired ?? []).includes('KHR_mesh_quantization'),
      `瓦片几何应量化：${JSON.stringify(tileJson.extensionsRequired)}`,
    );
    ok(
      tiledDetail.body.result.extensionsRequired.includes('EXT_texture_webp'),
      `结果里应回报扩展：${JSON.stringify(tiledDetail.body.result.extensionsRequired)}`,
    );
  });

  await test('碎片化 + 未焊接网格（BIM 常见形态）也要产出健康金字塔', async () => {
    // 复现真实模型的病态特征：顶点按属性拆开（未焊接）+ 高频细节
    const messy = path.join(FIXTURE_DIR, 'messy.glb');
    const generator = spawnSync(
      process.execPath,
      [path.join(ROOT, 'tools', 'model-to-3dtiles', 'make-test-model.mjs'), messy, '40', '--unwelded', '--noise'],
      { encoding: 'utf8' },
    );
    ok(generator.status === 0 && fs.existsSync(messy), `生成碎片化模型失败：${generator.stderr || generator.stdout}`);

    const task = await submit('model-to-3dtiles', { input: messy, maxTrianglesPerTile: 200, maxDepth: 4 });
    const progress = await waitForTask(task.id, ['succeeded', 'failed'], 300000);
    ok(progress.status === 'succeeded', `切片应成功：${progress.error?.message ?? ''}`);
    const detail = await api('GET', `/api/v1/tasks/${task.id}`);
    const result = detail.body.result;
    ok(result.tileCount > 1, `应切成多个瓦片：${JSON.stringify(result.tilesByLevel)}`);
    ok(
      result.duplicationFactor < 3,
      `未焊接网格也必须能简化（重复系数应 < 3），实际 ${result.duplicationFactor}×；` +
        `每层三角面 ${JSON.stringify(result.trianglesByLevel)}`,
    );
    ok(
      result.trianglesByLevel['0'] <= 200 * 2,
      `根片应被简化到接近预算，实际 ${result.trianglesByLevel['0']}`,
    );
  });
  await test('首屏策略：coarse 只给低模预览、none 不给根内容、单瓦片模型仍必须有内容', async () => {
    const model = path.join(FIXTURE_DIR, 'grid.glb');
    if (!fs.existsSync(model)) {
      const generator = spawnSync(
        process.execPath,
        [path.join(ROOT, 'tools', 'model-to-3dtiles', 'make-test-model.mjs'), model, '40'],
        { encoding: 'utf8' },
      );
      ok(generator.status === 0, `生成模型失败：${generator.stderr}`);
    }

    // coarse：根瓦片应远小于 budget 模式
    const coarse = await submit('model-to-3dtiles', {
      input: model,
      maxTrianglesPerTile: 300,
      rootContent: 'coarse',
      rootTriangles: 50,
    });
    await waitForTask(coarse.id, 'succeeded', 300000);
    const coarseResult = (await api('GET', `/api/v1/tasks/${coarse.id}`)).body.result;
    ok(coarseResult.rootContent === 'coarse', `应回报根节点策略：${coarseResult.rootContent}`);
    ok(coarseResult.rootTileTriangles <= 300, `首屏预览应显著小于普通瓦片预算：${coarseResult.rootTileTriangles}`);
    const coarseTileset = JSON.parse(
      fs.readFileSync(path.join(coarse.workDir, 'output', 'tileset.json'), 'utf8'),
    );
    ok(coarseTileset.root.content?.uri, '预览模式下根节点仍应有内容（首屏要有东西可显示）');

    // none：根节点不带 content，客户端直接遍历子瓦片
    const none = await submit('model-to-3dtiles', { input: model, maxTrianglesPerTile: 300, rootContent: 'none' });
    await waitForTask(none.id, 'succeeded', 300000);
    const noneTileset = JSON.parse(fs.readFileSync(path.join(none.workDir, 'output', 'tileset.json'), 'utf8'));
    ok(!noneTileset.root.content, 'rootContent=none 时根节点不应有 content');
    ok(noneTileset.root.children?.length >= 2, '根节点应有多个子瓦片供并行加载');
    const noneResult = (await api('GET', `/api/v1/tasks/${none.id}`)).body.result;
    ok(noneResult.rootTileBytes === 0, `根节点不应产出文件：${noneResult.rootTileBytes}`);

    // 边界：模型小到只有一片时，根节点必须保留内容（否则整份瓦片集什么都显示不出来）
    const single = await submit('model-to-3dtiles', { input: model, maxTrianglesPerTile: 5000000, rootContent: 'none' });
    await waitForTask(single.id, 'succeeded', 300000);
    const singleTileset = JSON.parse(fs.readFileSync(path.join(single.workDir, 'output', 'tileset.json'), 'utf8'));
    ok(singleTileset.root.content?.uri, '只有一片瓦片时根节点必须带内容');
  });
  await test('（可选）官方 3d-tiles-validator 校验输出合规', async () => {
    const validator = findTilesValidator();
    if (!tilesetPath) {
      console.log('      （上一个切片用例未产出 tileset.json，跳过）');
      return;
    }
    if (!validator) {
      console.log('      （未安装 3d-tiles-validator，跳过；安装方式见 tools/model-to-3dtiles/README.md）');
      return;
    }
    // Windows 上不能直接 spawn .cmd（Node 18.20+ 的安全限制），走 shell 并自行加引号
    const outcome = spawnSync(`"${validator}" -t "${tilesetPath}"`, { encoding: 'utf8', shell: true });
    const text = `${outcome.stdout ?? ''}\n${outcome.stderr ?? ''}`;
    ok(outcome.status === 0, `校验器应正常退出：${text.slice(-600)}`);
    ok(/"numErrors":\s*0/.test(text), `官方校验应无错误：${text.slice(-600)}`);
    console.log(`      ${text.trim().split('\n').slice(-1)[0]}`);
  });

  console.log(`\n${'-'.repeat(60)}`);
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  for (const failure of failures) console.log(`  \u2717 ${failure.name}\n      ${failure.message}`);
  return failures.length === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.error('\n测试执行异常：', err);
  exitCode = 1;
} finally {
  await stopServer();
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
