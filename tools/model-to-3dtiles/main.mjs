/**
 * model-to-3dtiles —— 把单个 3D 模型（GLB/glTF）切成 3D Tiles 1.1 瓦片集
 *
 * 为什么自己实现：官方 3d-tiles-tools 只做格式转换（glbToB3dm / merge / upgrade / analyze），
 * 不做"模型 → 空间切分 + LOD"；点云有 py3dtiles，而任意网格的切片目前没有成熟开源实现。
 * 这里用 @gltf-transform（成熟的 glTF SDK，内含 meshoptimizer 简化器）做几何处理：
 *
 *   读模型 → 烘焙节点变换 → 按最长轴中位数递归切分（kd 树）
 *   → 每个瓦片导出独立 GLB（叶子=原始精度，父节点=简化后的低模）
 *   → 生成 3D Tiles 1.1 tileset.json（glTF 内容，refine=REPLACE）
 *
 * 输出可直接用 Cesium 加载：viewer.scene.primitives.add(await Cesium.Cesium3DTileset.fromUrl(...))
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { copyToDocument, dequantize, flatten, simplify, transformMesh, weld } from '@gltf-transform/functions';
import draco3d from 'draco3d';
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';

/**
 * 读取端必须注册 glTF 扩展与解码器，否则：
 *   - 模型声明了 extensionsRequired 时会直接报 `Missing required extension, "X"`；
 *   - 未注册的扩展还会被**静默丢弃**（例如 WebP 贴图丢失）。
 * 这里把官方扩展全量注册，并接上 meshopt / draco 解码器（gltfpack 默认就会产出
 * KHR_mesh_quantization，用 -c/-cc 会再加 EXT_meshopt_compression）。
 */
async function createIO(ctx) {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const dependencies = {};
  try {
    await MeshoptDecoder.ready;
    dependencies['meshopt.decoder'] = MeshoptDecoder;
  } catch (err) {
    ctx.warn(`meshopt 解码器不可用，无法读取 meshopt 压缩的模型：${err.message}`);
  }
  try {
    dependencies['draco3d.decoder'] = await draco3d.createDecoderModule();
  } catch (err) {
    ctx.warn(`draco 解码器不可用，无法读取 Draco 压缩的模型：${err.message}`);
  }
  return io.registerDependencies(dependencies);
}

/** glTF(Y-up) → 3D Tiles 1.1 要求的 Z-up（列主序 mat4） */
const Y_UP_TO_Z_UP = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];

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

function clamp(value, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return min;
  return Math.min(max, Math.max(min, parsed));
}

/** 从已烘焙变换的文档里抽出扁平化的三角形表（尽量省内存） */
function collectTriangles(document, ctx) {
  const primitives = [];
  const triPrim = [];
  const triVerts = [];
  const triCentroid = [];
  const triMin = [];
  const triMax = [];

  for (const mesh of document.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) {
        ctx.warn(`跳过非三角网格图元（mode=${prim.getMode()}）`);
        continue;
      }
      const position = prim.getAttribute('POSITION');
      if (!position) continue;
      const posArray = position.getArray();
      if (!(posArray instanceof Float32Array)) {
        throw new Error('顶点位置不是 float32（模型可能用了 KHR_mesh_quantization 量化）；请先用 gltfpack 或 gltf-transform 反量化后再切片');
      }
      const indexAccessor = prim.getIndices();
      const indexArray = indexAccessor ? indexAccessor.getArray() : null;
      const vertexCount = position.getCount();
      const triangleCount = Math.floor((indexArray ? indexArray.length : vertexCount) / 3);

      // 注意 gltf-transform v4：listAttributes() 返回 Accessor 对象，语义名要用 listSemantics()
      const semantics = prim.listSemantics();
      const accessors = prim.listAttributes();
      const attributes = semantics.map((name, index) => {
        const accessor = accessors[index] ?? prim.getAttribute(name);
        const array = accessor.getArray();
        if (!array) throw new Error(`顶点属性 ${name} 没有可读数据（稀疏访问器暂不支持），请先用 gltfpack 或 gltf-transform 处理后再切片`);
        return {
          name,
          type: accessor.getType(),
          array,
          itemSize: accessor.getElementSize(),
          normalized: accessor.getNormalized(),
        };
      });
      const primIndex = primitives.push({
        attributes,
        material: prim.getMaterial(),
        triangleCount,
        vertexCount,
      }) - 1;

      for (let t = 0; t < triangleCount; t += 1) {
        const a = indexArray ? indexArray[t * 3] : t * 3;
        const b = indexArray ? indexArray[t * 3 + 1] : t * 3 + 1;
        const c = indexArray ? indexArray[t * 3 + 2] : t * 3 + 2;
        triPrim.push(primIndex);
        triVerts.push(a, b, c);
        const ax = posArray[a * 3], ay = posArray[a * 3 + 1], az = posArray[a * 3 + 2];
        const bx = posArray[b * 3], by = posArray[b * 3 + 1], bz = posArray[b * 3 + 2];
        const cx = posArray[c * 3], cy = posArray[c * 3 + 1], cz = posArray[c * 3 + 2];
        triCentroid.push((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3);
        triMin.push(Math.min(ax, bx, cx), Math.min(ay, by, cy), Math.min(az, bz, cz));
        triMax.push(Math.max(ax, bx, cx), Math.max(ay, by, cy), Math.max(az, bz, cz));
      }
    }
  }

  return {
    primitives,
    triPrim: Uint32Array.from(triPrim),
    triVerts: Uint32Array.from(triVerts),
    triCentroid: Float32Array.from(triCentroid),
    triMin: Float32Array.from(triMin),
    triMax: Float32Array.from(triMax),
    count: triPrim.length,
  };
}

function unionBounds(mesh, ids) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const id of ids) {
    for (let k = 0; k < 3; k += 1) {
      if (mesh.triMin[id * 3 + k] < min[k]) min[k] = mesh.triMin[id * 3 + k];
      if (mesh.triMax[id * 3 + k] > max[k]) max[k] = mesh.triMax[id * 3 + k];
    }
  }
  return { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** 这些扩展描述的是"已压缩的几何"，瓦片几何是从原始数组重建的（已解压/反量化），不能照搬 */
const GEOMETRY_ONLY_EXTENSIONS = new Set([
  'EXT_meshopt_compression',
  'KHR_draco_mesh_compression',
  'KHR_mesh_quantization',
]);

/** 用一组三角形构建一个瓦片文档；不简化（简化在调用处按需做） */
function buildTileDocument(sourceDocument, mesh, ids) {
  const document = new Document();
  document.createBuffer();

  // 源文档用到的扩展要"继承"到瓦片文档：gltf-transform 只写出在本文档上创建过的扩展，
  // 否则贴图会以 image/webp 写进去却不声明 EXT_texture_webp（无效文件）。
  // 几何压缩类扩展例外：瓦片几何已解压/反量化，声明它反而是错的。
  for (const extension of sourceDocument.getRoot().listExtensionsUsed()) {
    if (GEOMETRY_ONLY_EXTENSIONS.has(extension.extensionName)) continue;
    if (document.getRoot().listExtensionsUsed().some((item) => item.extensionName === extension.extensionName)) continue;
    const created = document.createExtension(extension.constructor);
    // 源文件把它标成必需（如 EXT_texture_webp：贴图只有 WebP 一份，没有回退图），瓦片要一致
    if (typeof extension.isRequired === 'function' && extension.isRequired()) created.setRequired(true);
  }

  const byPrimitive = new Map();
  for (const id of ids) {
    const primIndex = mesh.triPrim[id];
    let list = byPrimitive.get(primIndex);
    if (!list) {
      list = [];
      byPrimitive.set(primIndex, list);
    }
    list.push(id);
  }

  const scene = document.createScene();
  for (const [primIndex, triangleIds] of byPrimitive) {
    const source = mesh.primitives[primIndex];
    // 顶点重映射：只保留本瓦片用到的顶点
    const remap = new Map();
    const indices = new Uint32Array(triangleIds.length * 3);
    let cursor = 0;
    for (const id of triangleIds) {
      for (let k = 0; k < 3; k += 1) {
        const oldIndex = mesh.triVerts[id * 3 + k];
        let newIndex = remap.get(oldIndex);
        if (newIndex === undefined) {
          newIndex = remap.size;
          remap.set(oldIndex, newIndex);
        }
        indices[cursor++] = newIndex;
      }
    }
    const vertexCount = remap.size;
    const primitive = document.createPrimitive();
    for (const attribute of source.attributes) {
      const array = new attribute.array.constructor(vertexCount * attribute.itemSize);
      let write = 0;
      for (const oldIndex of remap.keys()) {
        const base = oldIndex * attribute.itemSize;
        for (let k = 0; k < attribute.itemSize; k += 1) array[write++] = attribute.array[base + k];
      }
      const accessor = document
        .createAccessor(attribute.name)
        .setType(attribute.type)
        .setArray(array)
        .setNormalized(attribute.normalized);
      primitive.setAttribute(attribute.name, accessor);
    }
    primitive.setIndices(document.createAccessor().setArray(indices));
    if (source.material) {
      // copyToDocument(target, source, properties)：把材质连同它引用的纹素一起复制到瓦片文档
      const copied = copyToDocument(document, sourceDocument, [source.material]);
      primitive.setMaterial(copied.get(source.material) ?? null);
    }
    const target = document.createMesh().addPrimitive(primitive);
    scene.addChild(document.createNode().setMesh(target));
  }
  return document;
}

/** 3D Tiles 的 box：中心 + 三个半轴（这里用轴对齐盒） */
function toTilesBox(bounds) {
  const center = [0, 1, 2].map((k) => (bounds.min[k] + bounds.max[k]) / 2);
  const half = [0, 1, 2].map((k) => Math.max((bounds.max[k] - bounds.min[k]) / 2, 1e-6));
  return [...center, half[0], 0, 0, 0, half[1], 0, 0, 0, half[2]];
}

await runMain(async (ctx) => {
  const params = ctx.params ?? {};
  const input = String(params.input ?? '').trim();
  if (!input) throw new Error('缺少必填参数 input');
  if (!fs.existsSync(input)) throw new Error(`输入模型不存在：${input}`);

  const maxTrianglesPerTile = Math.round(clamp(params.maxTrianglesPerTile, 100, 5000000)) || 50000;
  const maxDepth = Math.round(clamp(params.maxDepth, 0, 24));
  const errorFactor = clamp(params.geometricErrorFactor, 0.001, 10);
  const simplifyError = clamp(params.simplifyError, 0.0001, 1);
  const simplifyParents = params.simplifyParents !== false;
  const upAxis = String(params.upAxis ?? 'yUpToZUp');

  ctx.stage('读取模型', `解析 ${path.basename(input)}`);
  const io = await createIO(ctx);
  let document;
  try {
    document = await io.read(input);
  } catch (err) {
    const message = String(err?.message ?? err);
    if (/required extension/i.test(message)) {
      throw new Error(
        `${message} —— 模型用到了本工具未注册的 glTF 扩展。` +
          '请先升级 tools/model-to-3dtiles 的依赖，或用 optimize-model 以「不压缩纹理 / 不压缩网格」重新导出后再切片',
      );
    }
    throw err;
  }

  // 模型声明的扩展：瓦片会保留它们，加载端必须支持
  const extensionsUsed = document.getRoot().listExtensionsUsed().map((extension) => extension.extensionName);
  const requiredExtensions = document
    .getRoot()
    .listExtensionsRequired()
    .map((extension) => extension.extensionName);
  if (extensionsUsed.length > 0) ctx.log(`模型扩展：${extensionsUsed.join(', ')}`);
  if (requiredExtensions.length > 0) {
    ctx.warn(
      `模型声明了必需扩展 ${requiredExtensions.join(', ')}：切出的瓦片会保留它们，` +
        '加载端必须支持（CesiumJS 支持 EXT_texture_webp / KHR_texture_basisu / EXT_meshopt_compression / KHR_draco_mesh_compression）；' +
        '若目标加载器不支持，请用 optimize-model 的「不压缩纹理 / 不压缩网格」重新导出',
    );
  }

  const animationCount = document.getRoot().listAnimations().length;
  if (animationCount > 0) {
    ctx.warn(`模型含 ${animationCount} 条动画：3D Tiles 静态瓦片不支持动画，已忽略`);
    for (const animation of document.getRoot().listAnimations()) animation.dispose();
  }
  const skinCount = document.getRoot().listSkins().length;
  if (skinCount > 0) ctx.warn(`模型含 ${skinCount} 个蒙皮：切片按静态姿态处理`);

  ctx.log(`材质 ${document.getRoot().listMaterials().length} 个 / 纹理 ${document.getRoot().listTextures().length} 张`);
  ctx.stage('烘焙变换');
  // 顺序：反量化（gltfpack 默认输出量化位置，切片需要 float）→ 把节点变换烘进几何。
  // 注意：这里**不能**用 prune()——gltf-transform v4 的 prune 不遍历 EXT_texture_webp 的引用，
  // 会把 WebP 贴图当"未使用"删掉（实测：prune 后纹理 1→0）。瓦片是按需复制材质的，不需要它。
  await document.transform(dequantize(), flatten());

  if (upAxis === 'yUpToZUp') {
    ctx.log('按 3D Tiles 1.1 要求把 glTF 的 Y-up 坐标转成 Z-up');
    for (const mesh of document.getRoot().listMeshes()) transformMesh(mesh, Y_UP_TO_Z_UP);
  }
  await document.transform(weld({ tolerance: 0 }));

  const textureCount = document.getRoot().listTextures().length;
  if (textureCount > 0) {
    ctx.warn(
      `模型含 ${textureCount} 张纹理：每个瓦片会内嵌它用到的纹理，纹理会随瓦片重复。` +
        '大模型建议先跑 optimize-model（gltfpack）压缩/降分辨率纹理再切片',
    );
  }

  ctx.stage('统计三角形');
  const mesh = collectTriangles(document, ctx);
  if (mesh.count === 0) throw new Error('模型里没有可用的三角网格');
  ctx.log(`共 ${mesh.count} 个三角形，最大瓦片三角形数 ${maxTrianglesPerTile}`);

  // ---------------- 递归切分 ----------------
  const allIds = Array.from({ length: mesh.count }, (_value, index) => index);
  let leafCount = 0;
  let maxDepthUsed = 0;

  const buildNode = (ids, depth) => {
    const bounds = unionBounds(mesh, ids);
    const node = { ids, bounds, depth, children: [], geometricError: 0, contentUri: null, triangleCount: ids.length };
    if (depth > maxDepthUsed) maxDepthUsed = depth;
    if (ids.length <= maxTrianglesPerTile || depth >= maxDepth) {
      leafCount += 1;
      return node;
    }
    // 选质心跨度最大的轴，按中位数二分（保证两侧数量均衡）
    let axis = 0;
    let best = -1;
    for (let k = 0; k < 3; k += 1) {
      let min = Infinity;
      let max = -Infinity;
      for (const id of ids) {
        const value = mesh.triCentroid[id * 3 + k];
        if (value < min) min = value;
        if (value > max) max = value;
      }
      if (max - min > best) {
        best = max - min;
        axis = k;
      }
    }
    if (best <= 0) {
      leafCount += 1;
      return node;
    }
    const sorted = ids.slice().sort((a, b) => mesh.triCentroid[a * 3 + axis] - mesh.triCentroid[b * 3 + axis]);
    const mid = Math.floor(sorted.length / 2);
    node.children = [buildNode(sorted.slice(0, mid), depth + 1), buildNode(sorted.slice(mid), depth + 1)];
    const diagonal = Math.hypot(bounds.size[0], bounds.size[1], bounds.size[2]);
    // 父节点的几何误差：与自身包围盒尺度成正比（越靠近根越大）
    node.geometricError = Math.max(
      diagonal * errorFactor,
      Math.max(...node.children.map((child) => child.geometricError)) * 1.0001,
    );
    return node;
  };

  ctx.stage('空间切分');
  const root = buildNode(allIds, 0);
  ctx.log(`切分完成：${leafCount} 个叶子瓦片，最大深度 ${maxDepthUsed}`);

  // ---------------- 导出瓦片 ----------------
  ctx.stage('导出瓦片');
  const outputDir = ctx.outputDir;
  const tilesDir = path.join(outputDir, 'tiles');
  fs.mkdirSync(tilesDir, { recursive: true });
  await MeshoptSimplifier.ready;

  let counter = 0;
  let simplifiedCount = 0;
  const tilesByLevel = {};

  const exportNode = async (node) => {
    const name = `tile-${String(counter).padStart(4, '0')}.glb`;
    counter += 1;
    const tileDocument = buildTileDocument(document, mesh, node.ids);

    // 父节点：简化到"单瓦片预算"，作为低模 LOD（叶子保持原始精度）
    if (node.children.length > 0 && simplifyParents) {
      const ratio = Math.min(1, maxTrianglesPerTile / node.triangleCount);
      if (ratio < 0.999) {
        try {
          await tileDocument.transform(
            weld({ tolerance: 0 }),
            simplify({ simplifier: MeshoptSimplifier, ratio, error: simplifyError }),
          );
          simplifiedCount += 1;
        } catch (err) {
          ctx.warn(`瓦片 ${name} 简化失败，保持原始精度：${err.message}`);
        }
      }
    }

    const glb = await io.writeBinary(tileDocument);
    fs.writeFileSync(path.join(tilesDir, name), glb);
    node.contentUri = `tiles/${name}`;
    node.trianglesWritten = tileDocument
      .getRoot()
      .listMeshes()
      .flatMap((item) => item.listPrimitives())
      .reduce((sum, prim) => sum + Math.floor((prim.getIndices()?.getCount() ?? prim.getAttribute('POSITION').getCount()) / 3), 0);
    tilesByLevel[node.depth] = (tilesByLevel[node.depth] ?? 0) + 1;

    for (const child of node.children) await exportNode(child);
  };
  await exportNode(root);

  // ---------------- tileset.json ----------------
  const toTileJson = (node) => {
    const tile = {
      boundingVolume: { box: toTilesBox(node.bounds) },
      geometricError: Number(node.geometricError.toFixed(4)),
      refine: 'REPLACE',
      content: { uri: node.contentUri },
    };
    if (node.children.length > 0) tile.children = node.children.map(toTileJson);
    return tile;
  };

  const tileset = {
    asset: { version: '1.1', generator: 'dtool-hub model-to-3dtiles' },
    geometricError: Number((root.geometricError > 0 ? root.geometricError * 2 : 0).toFixed(4)),
    root: toTileJson(root),
  };
  const tilesetPath = path.join(outputDir, 'tileset.json');
  fs.writeFileSync(tilesetPath, JSON.stringify(tileset, null, 2), 'utf8');

  const tileFiles = fs.readdirSync(tilesDir);
  const fileCount = tileFiles.length + 1;
  const totalBytes =
    tileFiles.reduce((sum, name) => sum + fs.statSync(path.join(tilesDir, name)).size, 0) + fs.statSync(tilesetPath).size;
  ctx.progress(100, '完成');
  ctx.artifact(outputDir, { name: 'tileset', kind: 'directory', fileCount, size: totalBytes });
  ctx.log(`已生成 ${counter} 个瓦片（其中 ${simplifiedCount} 个做了 LOD 简化），合计 ${(totalBytes / 1048576).toFixed(2)} MB`);

  ctx.writeResult({
    tool: 'model-to-3dtiles',
    input,
    tileset: tilesetPath,
    tilesetUri: 'tileset.json',
    assetVersion: '1.1',
    tileCount: counter,
    leafCount,
    simplifiedCount,
    maxDepth: maxDepthUsed,
    tilesByLevel,
    totalTriangles: mesh.count,
    maxTrianglesPerTile,
    upAxis,
    extensionsUsed,
    extensionsRequired: requiredExtensions,
    rootGeometricError: tileset.geometricError,
    bounds: {
      min: root.bounds.min.map((value) => Number(value.toFixed(6))),
      max: root.bounds.max.map((value) => Number(value.toFixed(6))),
    },
    totalBytes,
  });
});
