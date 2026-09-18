/**
 * gltfpack 适配层（main.mjs）
 *
 * gltfpack.exe 是第三方二进制，没法改造它的输出；这类工具用「适配层」接入平台是标准做法：
 *   - 把平台参数翻译成 gltfpack 命令行（gltfpack 1.2 的选项都做了映射）
 *   - 把 gltfpack 的输出转成平台协议的日志
 *   - 结束后上报产物（优化后的模型 + 统计报告）与结构化结果
 *
 * gltfpack 是一次性处理，没有细粒度进度，所以进度上报为「不确定进度」（只有 stage，
 * 不带 percent），前端会显示成转圈而不是假百分比。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** gltfpack.exe 与本脚本同目录（工具目录自包含），可用环境变量 GLTFPACK_EXE 覆盖 */
const DEFAULT_EXE = path.join(HERE, 'gltfpack.exe');

/** gltfpack 的默认值：与默认值相同的参数不传，命令行更干净 */
const DEFAULTS = {
  positionBits: 14,
  texcoordBits: 12,
  normalBits: 8,
  colorBits: 8,
  translationBits: 16,
  rotationBits: 12,
  scaleBits: 16,
  animationRate: 30,
  textureQuality: 8,
  simplifyError: 0.01,
};

const COMPRESSION_FLAGS = {
  meshopt: '-c',
  'meshopt-high': '-cc',
  'meshopt-max': '-cz',
  'meshopt-fallback': '-cf',
};

/** 纹理相关参数的默认值（用于判断用户是否真的动过它们） */
const TEXTURE_DEFAULTS = {
  textureQuality: 8,
  textureScale: 1,
  textureLimit: 0,
  texturePowerOfTwo: false,
  textureFlipY: false,
  textureKeepPaths: false,
  textureThreads: 0,
  textureClasses: [],
};

const TEXTURE_FLAGS = {
  ktx2: '-tc',
  'ktx2-uastc': '-tu',
  webp: '-tw',
};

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

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function pushIf(args, condition, ...values) {
  if (condition) args.push(...values);
}

/**
 * 参数 → gltfpack 命令行。
 * 返回 { args, notes }：notes 是"前置条件不满足所以没生效"的提示，会写进任务日志。
 */
function buildArgs(params, outputFile, reportFile) {
  const args = ['-i', String(params.input), '-o', outputFile];
  const notes = [];

  // ---------------- 网格压缩 ----------------
  const compression = String(params.compression ?? 'none');
  pushIf(args, Boolean(COMPRESSION_FLAGS[compression]), COMPRESSION_FLAGS[compression]);
  const extension = String(params.compressionExtension ?? 'default');
  const extensionApplies = ['meshopt', 'meshopt-high', 'meshopt-fallback'].includes(compression);
  if (extension !== 'default' && extensionApplies) args.push('-ce', extension);
  if (extension !== 'default' && !extensionApplies) {
    notes.push('「压缩扩展版本」只在 meshopt / 高压缩 / 回退模式下生效，本次已忽略');
  }

  // ---------------- 量化 ----------------
  const quantize = params.quantization !== false;
  if (!quantize) {
    args.push('-noq');
    // 只在用户确实调过量化参数时才提示，避免默认值下产生无意义的告警
    const ignoredQuantization = [
      ['positionBits', DEFAULTS.positionBits],
      ['texcoordBits', DEFAULTS.texcoordBits],
      ['normalBits', DEFAULTS.normalBits],
      ['colorBits', DEFAULTS.colorBits],
      ['translationBits', DEFAULTS.translationBits],
      ['rotationBits', DEFAULTS.rotationBits],
      ['scaleBits', DEFAULTS.scaleBits],
    ]
      .filter(([key, fallback]) => num(params[key], fallback) !== fallback)
      .map(([key]) => key);
    if (ignoredQuantization.length > 0) {
      notes.push(`已关闭顶点量化（-noq），以下量化参数未生效：${ignoredQuantization.join(', ')}`);
    }
  } else {
    for (const [key, flag] of [
      ['positionBits', '-vp'],
      ['texcoordBits', '-vt'],
      ['normalBits', '-vn'],
      ['colorBits', '-vc'],
    ]) {
      const value = num(params[key], DEFAULTS[key]);
      if (value !== DEFAULTS[key]) args.push(flag, String(value));
    }
    for (const [key, flag] of [
      ['translationBits', '-at'],
      ['rotationBits', '-ar'],
      ['scaleBits', '-as'],
    ]) {
      const value = num(params[key], DEFAULTS[key]);
      if (value !== DEFAULTS[key]) args.push(flag, String(value));
    }
  }

  const positionFormat = String(params.positionFormat ?? 'integer');
  if (positionFormat === 'normalized') args.push('-vpn');
  else if (positionFormat === 'float') args.push('-vpf');
  pushIf(args, params.texcoordFloat === true, '-vtf');
  pushIf(args, params.normalFloat === true, '-vnf');
  pushIf(args, params.interleaved === true, '-vi');
  pushIf(args, params.generateTangents === true, '-gt');
  pushIf(args, params.keepAttributes === true, '-kv');

  // ---------------- 简化（减面比例 < 1 才触发） ----------------
  const simplifyRatio = num(params.simplifyRatio, 1);
  if (simplifyRatio < 1) {
    args.push('-si', String(simplifyRatio));
    const error = num(params.simplifyError, DEFAULTS.simplifyError);
    if (error !== DEFAULTS.simplifyError) args.push('-se', String(error));
    pushIf(args, params.simplifyAggressive === true, '-sa');
    pushIf(args, params.simplifyPermissive === true, '-sp');
    pushIf(args, params.simplifyLockBorder === true, '-slb');
  } else if (params.simplifyAggressive || params.simplifyPermissive || params.simplifyLockBorder) {
    notes.push('减面比例为 1（不减面），简化相关开关未生效');
  }

  // ---------------- 纹理 ----------------
  const textureFormat = String(params.textureFormat ?? 'keep');
  const textureFlag = TEXTURE_FLAGS[textureFormat];
  if (textureFlag) {
    /**
     * gltfpack 的类别语法把「类别」和「数值」当成两个独立参数：
     *   -tw                   全部纹理转 WebP
     *   -tw color,normal      只转这两类
     *   -tq color,normal 9    只给这两类设质量 9
     */
    const classes = Array.isArray(params.textureClasses)
      ? params.textureClasses.filter((item) => typeof item === 'string' && item.length > 0).join(',')
      : '';
    const withClasses = (flag, value) =>
      args.push(flag, ...(classes ? [classes, String(value)] : [String(value)]));

    args.push(...(classes ? [textureFlag, classes] : [textureFlag]));
    const quality = num(params.textureQuality, DEFAULTS.textureQuality);
    if (quality !== DEFAULTS.textureQuality) withClasses('-tq', quality);

    const scale = num(params.textureScale, 1);
    if (scale !== 1) withClasses('-ts', scale);
    const limit = num(params.textureLimit, 0);
    if (limit > 0) withClasses('-tl', limit);
    pushIf(args, params.texturePowerOfTwo === true, '-tp');
    pushIf(args, params.textureFlipY === true, '-tfy');
    pushIf(args, params.textureKeepPaths === true, '-tr');
    const threads = num(params.textureThreads, 0);
    if (threads > 0) args.push('-tj', String(threads));
  } else {
    const touched = Object.entries(TEXTURE_DEFAULTS)
      .filter(([key, fallback]) => {
        const value = params[key];
        if (Array.isArray(fallback)) return Array.isArray(value) && value.length > 0;
        if (typeof fallback === 'boolean') return value === true;
        if (value === undefined || value === null || value === '') return false;
        return Number(value) !== Number(fallback);
      })
      .map(([key]) => key);
    if (touched.length > 0) {
      notes.push(`纹理压缩选了「保持原样」，纹理相关设置（${touched.join(', ')}）未生效`);
    }
  }

  // ---------------- 动画 ----------------
  const animationRate = num(params.animationRate, DEFAULTS.animationRate);
  if (animationRate !== DEFAULTS.animationRate) args.push('-af', String(animationRate));
  pushIf(args, params.keepConstantTracks === true, '-ac');

  // ---------------- 场景结构 ----------------
  pushIf(args, params.keepNamedNodes === true, '-kn');
  pushIf(args, params.keepMaterials === true, '-km');
  pushIf(args, params.keepExtras === true, '-ke');
  pushIf(args, params.mergeInstances === true, '-mm');
  pushIf(args, params.gpuInstancing === true, '-mi');

  // ---------------- 其它 ----------------
  pushIf(args, params.verbose === true, '-v');
  if (reportFile) args.push('-r', reportFile);

  return { args, notes };
}

/** 跑一次 gltfpack：stdout/stderr 逐行转成平台日志，返回退出码与输出尾部 */
function runGltfpack(exe, args, ctx) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const forward = (chunk) => {
      for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        tail = `${tail}\n${line}`.slice(-4000);
        const suspicious = /error|failed|invalid|warn/i.test(line);
        ctx.log(line, suspicious ? 'warn' : 'info');
      }
    };
    child.stdout.on('data', forward);
    child.stderr.on('data', forward);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, tail }));
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

await runMain(async (ctx) => {
  const params = ctx.params ?? {};
  const input = String(params.input ?? '').trim();
  if (!input) throw new Error('缺少必填参数 input');
  if (!fs.existsSync(input)) throw new Error(`输入模型不存在：${input}`);

  const exe = process.env.GLTFPACK_EXE ?? DEFAULT_EXE;
  if (!fs.existsSync(exe)) {
    throw new Error(`找不到 gltfpack：${exe}（可用环境变量 GLTFPACK_EXE 指定）`);
  }

  const parsed = path.parse(input);
  const format = String(params.outputFormat ?? 'glb') === 'gltf' ? 'gltf' : 'glb';
  const outName = String(params.outputName ?? '').trim() || `${parsed.name}-optimized.${format}`;
  const output = path.join(ctx.outputDir, outName);
  const reportFile = params.saveReport === false ? null : path.join(ctx.outputDir, 'gltfpack-report.json');

  const { args, notes } = buildArgs({ ...params, input }, output, reportFile);
  for (const note of notes) ctx.warn(note);

  const inputBytes = fs.statSync(input).size;
  ctx.stage('压缩中', 'gltfpack 处理中（该工具不提供细粒度进度）');
  ctx.log(`gltfpack ${args.join(' ')}`);

  const startedAt = Date.now();
  const { code, tail } = await runGltfpack(exe, args, ctx);
  const elapsedMs = Date.now() - startedAt;

  if (code !== 0) {
    ctx.fail(`gltfpack 退出码 ${code}`, 'GLTFPACK_FAILED', tail.slice(-1500));
    return typeof code === 'number' ? code : 1;
  }
  if (!fs.existsSync(output)) {
    ctx.fail('gltfpack 未生成输出文件', 'GLTFPACK_NO_OUTPUT', tail.slice(-1500));
    return 1;
  }

  const report = reportFile ? readJson(reportFile) : null;
  const outputBytes = fs.statSync(output).size;
  ctx.artifact(output, { name: outName, mime: 'model/gltf-binary' });
  if (report && fs.existsSync(reportFile)) {
    ctx.artifact(reportFile, { name: path.basename(reportFile), mime: 'application/json' });
  }
  ctx.progress(100, '完成');

  ctx.writeResult({
    input,
    output,
    outName,
    inputBytes,
    outputBytes,
    /** 正数=变小了，负数=输出比输入还大（源文件是文本 glTF、输出 GLB 时可能发生） */
    savedBytes: inputBytes - outputBytes,
    ratio: inputBytes > 0 ? Number((outputBytes / inputBytes).toFixed(4)) : null,
    elapsedMs,
    gltfpackArgs: args,
    /** gltfpack -r 的统计报告（原样带回） */
    report,
    /** 报告里的关键指标，前端可直接做对比卡片 */
    stats: report
      ? {
          nodeCount: report.scene?.nodeCount ?? null,
          meshCount: report.scene?.meshCount ?? null,
          materialCount: report.scene?.materialCount ?? null,
          textureCount: report.scene?.textureCount ?? null,
          animationCount: report.scene?.animationCount ?? null,
          drawCount: report.render?.drawCount ?? null,
          instanceCount: report.render?.instanceCount ?? null,
          triangleCount: report.render?.triangleCount ?? null,
          jsonBytes: report.data?.json ?? null,
          binaryBytes: report.data?.binary ?? null,
        }
      : null,
  });
});
