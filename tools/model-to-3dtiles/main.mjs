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
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { copyToDocument, dequantize, flatten, meshopt, simplify, transformMesh, weld } from '@gltf-transform/functions';
import draco3d from 'draco3d';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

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
    // 写侧：EXT_meshopt_compression 通过依赖表取编码器（只传给 meshopt() 还不够）
    await MeshoptEncoder.ready;
    dependencies['meshopt.encoder'] = MeshoptEncoder;
  } catch (err) {
    ctx.warn(`meshopt 编码器不可用，无法压缩瓦片几何：${err.message}`);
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

/** 与 tool.json 里的 default 保持一致：参数缺省时用默认值，而不是最小值 */
const DEFAULTS = {
  maxTrianglesPerTile: 50000,
  maxDepth: 8,
  geometricErrorFactor: 0.25,
  simplifyError: 1,
  weldTolerance: 0.00001,
  rootContent: 'coarse',
  rootTriangles: 5000,
};

/**
 * 取值并夹到 [min, max]；缺省/非法时回落到 fallback。
 * 注意别写成"取不到就返回 min"——那会让 maxDepth 默认变成 0（一层都不切）。
 */
function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  const base = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(max, Math.max(min, base));
}

/** 从已烘焙变换的文档里抽出扁平化的三角形表（尽量省内存） */
function collectTriangles(document, ctx) {
  const primitives = [];
  const materialIds = new Map();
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
      const material = prim.getMaterial();
      if (material && !materialIds.has(material)) materialIds.set(material, materialIds.size);
      const primIndex = primitives.push({
        attributes,
        material,
        materialIndex: material ? materialIds.get(material) : -1,
        attributeKey: attributes.map((item) => item.name).sort().join(','),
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
/**
 * 给 GLB 的 images[] 补上外部 uri。
 *
 * 为什么要打补丁：gltf-transform 的写出器只在 Texture **有图像数据**时才决定 uri/bufferView，
 * 我们为了让贴图共享已把数据清空（setImage(null)），结果 images 里既没有 bufferView 也没有 uri
 * → 无效 glTF（校验器直接报 63 个错）。这里在写出后直接改 GLB 的 JSON 块：
 * 补 uri、重算块长度。图像数据本来就不在 BIN 块里，所以不需要动偏移。
 */
function patchGlbImageUris(glbInput, uriOf) {
  // io.writeBinary() 返回 Uint8Array，包成 Buffer 才有 readUInt32LE 等方法
  const glb = Buffer.from(glbInput.buffer, glbInput.byteOffset, glbInput.byteLength);
  const jsonLength = glb.readUInt32LE(12);
  const jsonStart = 20;
  const json = JSON.parse(glb.subarray(jsonStart, jsonStart + jsonLength).toString('utf8'));
  if (!Array.isArray(json.images) || json.images.length === 0) return glb;

  let changed = false;
  for (const image of json.images) {
    if (image.uri || image.bufferView !== undefined) continue;
    const uri = uriOf(image);
    if (!uri) continue;
    image.uri = uri;
    changed = true;
  }
  if (!changed) return glb;

  const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadded = Buffer.alloc(Math.ceil(jsonBytes.length / 4) * 4, 0x20); // 用空格补齐 4 字节对齐
  jsonBytes.copy(jsonPadded);
  const tail = glb.subarray(jsonStart + jsonLength); // BIN 块头 + 数据（原样搬）

  const header = Buffer.alloc(12);
  header.write('glTF', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonPadded.length + tail.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonPadded.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4); // 'JSON'
  return Buffer.concat([header, jsonHeader, jsonPadded, tail]);
}
/** 图片格式 → 扩展名 */
function imageExtension(mimeType) {
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/ktx2') return 'ktx2';
  if (mimeType === 'image/avif') return 'avif';
  return 'png';
}

/**
 * 把瓦片里内嵌的贴图改成"共享目录 + 相对 URI"引用。
 *
 * 不共享的话，同一张贴图会在每个用到它的瓦片里各存一份 —— 实测某模型 63 个瓦片、
 * 贴图占了输出体积的 50%（163 MB / 322 MB）。改成 `<输出>/textures/<hash>.<ext>` 后，
 * 每张图只存一份，瓦片里只留 `../textures/xxx.webp` 这样的相对引用。
 *
 * 依然是单文件 GLB 瓦片（几何在 GLB 的 BIN 块里），只是图片改为外部引用 ——
 * glTF 规范允许 GLB 的 image 使用外部 uri，CesiumJS 会按瓦片 URL 解析相对路径。
 */
function externalizeTextures(tileDocument, sharedImages, texturesDir) {
  for (const texture of tileDocument.getRoot().listTextures()) {
    // glTF-Transform v4：Texture 自己持有图像字节（getImage()/setImage()）
    const data = texture.getImage();
    if (!data || data.length === 0) continue;
    const mimeType = texture.getMimeType() ?? 'image/png';
    const hash = createHash('sha1').update(data).digest('hex').slice(0, 16);
    const fileName = `${hash}.${imageExtension(mimeType)}`;
    if (!sharedImages.has(fileName)) {
      fs.writeFileSync(path.join(texturesDir, fileName), data);
      sharedImages.set(fileName, data.length);
    }
    // 清掉内嵌数据并指向共享文件（否则写出时会把数据又塞回 GLB）
    texture.setImage(null).setURI(`../textures/${fileName}`).setMimeType(mimeType).setName(fileName);
  }
}
/** 把一个瓦片的三角形按「材质 + 属性集合」分组 */
function groupTriangles(mesh, ids) {
  const groups = new Map();
  for (const id of ids) {
    const primIndex = mesh.triPrim[id];
    const source = mesh.primitives[primIndex];
    const key = `${source.materialIndex}|${source.attributeKey}`;
    let group = groups.get(key);
    if (!group) {
      group = { material: source.material, members: new Map() };
      groups.set(key, group);
    }
    let list = group.members.get(primIndex);
    if (!list) {
      list = [];
      group.members.set(primIndex, list);
    }
    list.push(id);
  }
  return [...groups.values()];
}

/**
 * 把一个分组（多个源图元）合并成一份连续的顶点/索引数组。
 * 真实模型动辄上千个碎图元（本项目实测 2931 个、中位仅 20 面），
 * 逐图元简化等于没简化，所以先按材质合并。
 */
function concatGroup(group, mesh) {
  const parts = [];
  let totalVertices = 0;
  let totalIndices = 0;
  for (const [primIndex, triangleIds] of group.members) {
    const source = mesh.primitives[primIndex];
    const remap = new Map();
    const origIndices = [];
    const local = new Uint32Array(triangleIds.length * 3);
    let cursor = 0;
    for (const triId of triangleIds) {
      for (let k = 0; k < 3; k += 1) {
        const origIndex = mesh.triVerts[triId * 3 + k];
        let mapped = remap.get(origIndex);
        if (mapped === undefined) {
          mapped = origIndices.length;
          remap.set(origIndex, mapped);
          origIndices.push(origIndex);
        }
        local[cursor++] = mapped;
      }
    }
    parts.push({ source, origIndices: Uint32Array.from(origIndices), local });
    totalVertices += origIndices.length;
    totalIndices += local.length;
  }

  const merged = new Map();
  for (const attribute of parts[0].source.attributes) {
    merged.set(attribute.name, {
      itemSize: attribute.itemSize,
      type: attribute.type,
      normalized: attribute.normalized,
      data: new attribute.array.constructor(totalVertices * attribute.itemSize),
    });
  }

  const indices = new Uint32Array(totalIndices);
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const part of parts) {
    for (const attribute of part.source.attributes) {
      const target = merged.get(attribute.name);
      const stride = attribute.itemSize;
      const source = attribute.array;
      let write = vertexOffset * stride;
      for (const origIndex of part.origIndices) {
        const base = origIndex * stride;
        for (let k = 0; k < stride; k += 1) target.data[write++] = source[base + k];
      }
    }
    for (let i = 0; i < part.local.length; i += 1) indices[indexOffset + i] = part.local[i] + vertexOffset;
    vertexOffset += part.origIndices.length;
    indexOffset += part.local.length;
  }
  return { attributes: merged, indices, vertexCount: totalVertexOffset(parts) };
}

function totalVertexOffset(parts) {
  let total = 0;
  for (const part of parts) total += part.origIndices.length;
  return total;
}

/**
 * 简化一个分组：**先按位置焊接**再交给 meshopt。
 *
 * meshoptimizer 官方文档明确说：网格"有大量接缝/面片化"时简化器会卡住，必须先焊接唯一顶点。
 * 而 BIM/倾斜摄影导出的模型大量顶点是"位置相同、法线/UV 不同"的接缝顶点（本项目实测 83%），
 * 逐位焊接（gltf-transform 的 weld）合不上它们，导致简化完全不生效 —— 这里改成按位置焊接，
 * 简化后把索引映射回"代表原始顶点"来保留 UV/法线（等价 gltfpack 的 --permissive 模式）。
 *
 * 返回 { indices, vertexIndices }（后者是压缩后的"代表原始顶点"下标），失败时返回 null。
 */
function simplifyByWelding(merged, targetTriangles, targetError, weldTolerance) {
  const positions = merged.attributes.get('POSITION').data;
  const quantize = weldTolerance > 0 ? 1 / weldTolerance : 0;
  const seen = new Map();
  const weldedOf = new Uint32Array(merged.vertexCount);
  const representative = [];
  const weldedPositions = [];

  for (let i = 0; i < merged.vertexCount; i += 1) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const key = quantize > 0
      ? `${Math.round(x * quantize)},${Math.round(y * quantize)},${Math.round(z * quantize)}`
      : `${x},${y},${z}`;
    let welded = seen.get(key);
    if (welded === undefined) {
      welded = representative.length;
      seen.set(key, welded);
      representative.push(i);
      weldedPositions.push(x, y, z);
    }
    weldedOf[i] = welded;
  }

  // 顶点本来就唯一（网格已焊接）时不需要焊接，直接用原索引简化；
  // 有重复顶点时才用"焊接后的索引 + 位置"，简化完再映射回代表顶点。
  const alreadyUnique = representative.length >= merged.vertexCount;
  const simplifyIndices = alreadyUnique ? merged.indices : Uint32Array.from(merged.indices, (index) => weldedOf[index]);
  const simplifyPositions = alreadyUnique ? positions : new Float32Array(weldedPositions);

  // 目标索引数必须小于输入，否则 meshopt 会断言失败
  const targetIndexCount = Math.max(3, Math.min(Math.floor(targetTriangles) * 3, merged.indices.length - 3));
  if (targetIndexCount >= merged.indices.length) return null;

  const result = MeshoptSimplifier.simplify(
    simplifyIndices,
    simplifyPositions,
    3,
    targetIndexCount,
    targetError,
    [],
  );
  const simplified = result[0];
  // 简化失败或没减下来就不要（避免白白重写顶点）
  if (!simplified || simplified.length < 3 || simplified.length >= merged.indices.length) return null;

  const remap = new Map();
  const vertexIndices = [];
  const indices = new Uint32Array(simplified.length);
  for (let i = 0; i < simplified.length; i += 1) {
    const original = alreadyUnique ? simplified[i] : representative[simplified[i]];
    let mapped = remap.get(original);
    if (mapped === undefined) {
      mapped = vertexIndices.length;
      remap.set(original, mapped);
      vertexIndices.push(original);
    }
    indices[i] = mapped;
  }
  return { indices, vertexIndices };
}

/**
 * 构建"低模预览"瓦片（根节点用）：单材质、只保留 POSITION/NORMAL、全局焊接后简化。
 *
 * 为什么要单独做：按材质分组时，每个小组都有简化下限（实测 235 个材质分组只能从 105 万面压到
 * 7 万面），做不到"几十 KB 的首屏预览"。低模预览按"整体一个网格"简化，才能压到几千面级别。
 * 代价是预览不带贴图（单色），但它只在首屏/远视距短暂显示，随后会被带贴图的子瓦片替换。
 */
function buildPreviewDocument(sourceDocument, mesh, ids, options) {
  // 单遍收集：按源图元分组，同时把三角形重映射到图元内的紧凑下标
  const partMap = new Map();
  let totalVertices = 0;
  let totalIndices = 0;
  for (const id of ids) {
    const primIndex = mesh.triPrim[id];
    let part = partMap.get(primIndex);
    if (!part) {
      part = { primIndex, source: mesh.primitives[primIndex], remap: new Map(), origIndices: [], local: [] };
      partMap.set(primIndex, part);
    }
    for (let k = 0; k < 3; k += 1) {
      const origIndex = mesh.triVerts[id * 3 + k];
      let mapped = part.remap.get(origIndex);
      if (mapped === undefined) {
        mapped = part.origIndices.length;
        part.remap.set(origIndex, mapped);
        part.origIndices.push(origIndex);
      }
      part.local.push(mapped);
    }
    totalIndices += 3;
  }
  const parts = [...partMap.values()];
  for (const part of parts) totalVertices += part.origIndices.length;

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const indices = new Uint32Array(totalIndices);
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const part of parts) {
    const positionArray = part.source.attributes.find((item) => item.name === 'POSITION').array;
    const normalArray = part.source.attributes.find((item) => item.name === 'NORMAL')?.array ?? null;
    let write = vertexOffset * 3;
    for (const origIndex of part.origIndices) {
      positions[write] = positionArray[origIndex * 3];
      positions[write + 1] = positionArray[origIndex * 3 + 1];
      positions[write + 2] = positionArray[origIndex * 3 + 2];
      if (normalArray) {
        normals[write] = normalArray[origIndex * 3];
        normals[write + 1] = normalArray[origIndex * 3 + 1];
        normals[write + 2] = normalArray[origIndex * 3 + 2];
      }
      write += 3;
    }
    for (let i = 0; i < part.local.length; i += 1) indices[indexOffset + i] = part.local[i] + vertexOffset;
    vertexOffset += part.origIndices.length;
    indexOffset += part.local.length;
  }

  const merged = {
    attributes: new Map([
      ['POSITION', { itemSize: 3, type: 'VEC3', normalized: false, data: positions }],
      ['NORMAL', { itemSize: 3, type: 'VEC3', normalized: false, data: normals }],
    ]),
    indices,
    vertexCount: totalVertices,
  };

  const document = new Document();
  document.createBuffer();
  const simplified = simplifyByWelding(merged, options.targetTriangles, options.targetError, options.weldTolerance);
  const sourceIndices = simplified ? simplified.vertexIndices : null;
  const outIndices = simplified ? simplified.indices : merged.indices;
  const vertexCount = sourceIndices ? sourceIndices.length : merged.vertexCount;
  if (vertexCount === 0 || outIndices.length < 3) return { document, trianglesWritten: 0, simplifiedGroups: 0 };

  const primitive = document.createPrimitive();
  for (const [name, attribute] of merged.attributes) {
    const data = new attribute.data.constructor(vertexCount * attribute.itemSize);
    let write = 0;
    for (let i = 0; i < vertexCount; i += 1) {
      const source = sourceIndices ? sourceIndices[i] : i;
      for (let k = 0; k < 3; k += 1) data[write++] = attribute.data[source * 3 + k];
    }
    primitive.setAttribute(name, document.createAccessor(name).setType('VEC3').setArray(data));
  }
  primitive.setIndices(document.createAccessor().setArray(outIndices));
  // 预览用中性灰材质（glTF 默认材质 metallic=1，在 Cesium 里会发黑，必须显式给）
  primitive.setMaterial(
    document.createMaterial('preview').setBaseColorFactor([0.78, 0.78, 0.8, 1]).setMetallicFactor(0).setRoughnessFactor(1),
  );
  const target = document.createMesh().addPrimitive(primitive);
  document.createScene().addChild(document.createNode().setMesh(target));
  return {
    document,
    trianglesWritten: Math.floor(outIndices.length / 3),
    simplifiedGroups: simplified ? 1 : 0,
  };
}
/**
 * 构建一个瓦片的 GLB 文档。
 * options.simplify=true 时对每个分组做"焊接 + 简化"，用来生成父节点的低模 LOD；
 * 叶子瓦片按原样写出（只做图元合并，保证精度）。
 */
function buildTileDocument(sourceDocument, mesh, ids, options) {
  const document = new Document();
  document.createBuffer();

  // 源文档用到的扩展要"继承"到瓦片文档：gltf-transform 只写出在本文档上创建过的扩展，
  // 否则贴图会以 image/webp 写进去却不声明 EXT_texture_webp（无效文件）。
  // 几何压缩类扩展例外：瓦片几何已解压/反量化，声明它反而是错的。
  for (const extension of sourceDocument.getRoot().listExtensionsUsed()) {
    if (GEOMETRY_ONLY_EXTENSIONS.has(extension.extensionName)) continue;
    if (document.getRoot().listExtensionsUsed().some((item) => item.extensionName === extension.extensionName)) continue;
    const created = document.createExtension(extension.constructor);
    if (typeof extension.isRequired === 'function' && extension.isRequired()) created.setRequired(true);
  }

  const scene = document.createScene();
  const materialCopies = new Map();
  let trianglesWritten = 0;
  let simplifiedGroups = 0;

  for (const group of groupTriangles(mesh, ids)) {
    const merged = concatGroup(group, mesh);
    let vertexIndices = null;
    let indices = merged.indices;

    if (options.simplify) {
      // 按分组大小分配面数预算：不能把整片的目标（可能 5 万）直接给一个只有几十面的材质分组，
      // 目标大于输入会让 meshopt 直接断言失败
      const groupTriangles = Math.floor(merged.indices.length / 3);
      const share = ids.length > 0 ? groupTriangles / ids.length : 0;
      const groupTarget = Math.max(1, Math.min(Math.round(options.targetTriangles * share), groupTriangles - 1));
      const result = groupTriangles > groupTarget
        ? simplifyByWelding(merged, groupTarget, options.targetError, options.weldTolerance)
        : null;
      if (result) {
        vertexIndices = result.vertexIndices;
        indices = result.indices;
        simplifiedGroups += 1;
      }
    }

    const vertexCount = vertexIndices ? vertexIndices.length : merged.vertexCount;
    if (vertexCount === 0 || indices.length < 3) continue;
    const primitive = document.createPrimitive();
    for (const [name, attribute] of merged.attributes) {
      const data = new attribute.data.constructor(vertexCount * attribute.itemSize);
      let write = 0;
      for (let i = 0; i < vertexCount; i += 1) {
        const source = vertexIndices ? vertexIndices[i] : i;
        const base = source * attribute.itemSize;
        for (let k = 0; k < attribute.itemSize; k += 1) data[write++] = attribute.data[base + k];
      }
      primitive.setAttribute(
        name,
        document.createAccessor(name).setType(attribute.type).setArray(data).setNormalized(attribute.normalized),
      );
    }
    primitive.setIndices(document.createAccessor().setArray(indices));

    if (group.material) {
      // 材质（连同贴图）每个瓦片只复制一次：同一材质的多个图元共用一份，避免贴图被反复内嵌
      let copied = materialCopies.get(group.material);
      if (copied === undefined) {
        copied = copyToDocument(document, sourceDocument, [group.material]).get(group.material) ?? null;
        materialCopies.set(group.material, copied);
      }
      if (copied) primitive.setMaterial(copied);
    }

    const target = document.createMesh().addPrimitive(primitive);
    scene.addChild(document.createNode().setMesh(target));
    trianglesWritten += Math.floor(indices.length / 3);
  }

  return { document, trianglesWritten, simplifiedGroups };
}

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

  const maxTrianglesPerTile = Math.round(
    clampNumber(params.maxTrianglesPerTile, DEFAULTS.maxTrianglesPerTile, 100, 5000000),
  );
  const maxDepth = Math.round(clampNumber(params.maxDepth, DEFAULTS.maxDepth, 0, 24));
  const errorFactor = clampNumber(params.geometricErrorFactor, DEFAULTS.geometricErrorFactor, 0.001, 10);
  const simplifyError = clampNumber(params.simplifyError, DEFAULTS.simplifyError, 0.0001, 1);
  const simplifyParents = params.simplifyParents !== false;
  // 焊接容差 = 模型对角线 × 本比例（默认 1e-5：100 米模型约 1 毫米）
  const weldToleranceRatio = clampNumber(params.weldTolerance, DEFAULTS.weldTolerance, 0, 0.01);
  const rootContent = ['none', 'coarse', 'budget'].includes(params.rootContent) ? params.rootContent : DEFAULTS.rootContent;
  const rootTriangles = Math.round(clampNumber(params.rootTriangles, DEFAULTS.rootTriangles, 4, 1000000));
  const shareTextures = params.shareTextures !== false;
  const compressTiles = params.compressTiles !== false;
  const compressLevel = params.compressLevel === 'medium' ? 'medium' : 'high';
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
  if (textureCount > 0 && !shareTextures) {
    ctx.warn(
      `模型含 ${textureCount} 张纹理，且已关闭贴图共享：每个瓦片都会内嵌一份用到的纹理，纹理会随瓦片重复。` +
        '建议开启「共享贴图」，或先跑 optimize-model（gltfpack）压缩/降分辨率纹理再切片',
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
  const modelDiagonal = Math.hypot(root.bounds.size[0], root.bounds.size[1], root.bounds.size[2]);
  const weldTolerance = modelDiagonal * weldToleranceRatio;
  ctx.log(`按位置焊接容差 ${weldTolerance.toFixed(6)}（模型对角线 ${modelDiagonal.toFixed(1)} × ${weldToleranceRatio}）`);
  ctx.log(`切分完成：${leafCount} 个叶子瓦片，最大深度 ${maxDepthUsed}`);

  // ---------------- 导出瓦片 ----------------
  ctx.stage('导出瓦片');
  const outputDir = ctx.outputDir;
  const tilesDir = path.join(outputDir, 'tiles');
  fs.mkdirSync(tilesDir, { recursive: true });
  const texturesDir = path.join(outputDir, 'textures');
  const sharedImages = new Map();
  if (shareTextures) fs.mkdirSync(texturesDir, { recursive: true });
  await MeshoptSimplifier.ready;

  let counter = 0;
  let simplifiedCount = 0;
  let trianglesWrittenTotal = 0;
  const tilesByLevel = {};
  const trianglesByLevel = {};

  const exportNode = async (node) => {
    const isRoot = node.depth === 0;
    const hasChildren = node.children.length > 0;
    // 根节点内容策略：
    //   none   —— 根不给内容：客户端拿到 tileset 后直接按子瓦片包围盒并行/剔除加载（看局部就不必先下全局）
    //   coarse —— 根只给一层极粗预览（默认 5000 面，几十 KB）：先出一张全局快照，再流式细化
    //   budget —— 与普通瓦片同预算（旧行为）
    const skipContent = isRoot && hasChildren && rootContent === 'none';
    let targetTriangles = Math.min(maxTrianglesPerTile, node.triangleCount);
    if (isRoot && hasChildren && rootContent === 'coarse') {
      targetTriangles = Math.min(rootTriangles, targetTriangles);
    }

    if (!skipContent) {
      const name = `tile-${String(counter).padStart(4, '0')}.glb`;
      counter += 1;
      const usePreview = isRoot && hasChildren && rootContent === 'coarse';
      const built = usePreview
        ? buildPreviewDocument(document, mesh, node.ids, {
            targetTriangles,
            targetError: simplifyError,
            weldTolerance,
          })
        : buildTileDocument(document, mesh, node.ids, {
            simplify: hasChildren && simplifyParents && targetTriangles < node.triangleCount * 0.999,
            targetTriangles,
            targetError: simplifyError,
            weldTolerance,
          });
      const tileDocument = built.document;
      if (built.simplifiedGroups > 0) simplifiedCount += 1;

      // 贴图改成共享目录引用（同一张贴图只存一份）
      if (shareTextures) externalizeTextures(tileDocument, sharedImages, path.join(outputDir, 'textures'));

      // 几何压缩：量化（位置 14bit 等）+ EXT_meshopt_compression
      if (compressTiles) {
        await MeshoptEncoder.ready;
        await tileDocument.transform(meshopt({ encoder: MeshoptEncoder, level: compressLevel }));
      }

      const glb = await io.writeBinary(tileDocument);
      // 共享贴图时给 images 补外部 uri（写出的 GLB 里贴图数据已不在，只差 uri）
      const tileBytesOut = shareTextures
        ? patchGlbImageUris(glb, (image) => (image.name ? `../textures/${image.name}` : null))
        : glb;
      fs.writeFileSync(path.join(tilesDir, name), tileBytesOut);
      node.contentUri = `tiles/${name}`;
      node.trianglesWritten = built.trianglesWritten;
    } else {
      node.contentUri = null;
      node.trianglesWritten = 0;
    }

    tilesByLevel[node.depth] = (tilesByLevel[node.depth] ?? 0) + 1;
    trianglesByLevel[node.depth] = (trianglesByLevel[node.depth] ?? 0) + node.trianglesWritten;
    trianglesWrittenTotal += node.trianglesWritten;

    // 简化是否真的达到目标面数：没达到就说明父节点白存了一份全量几何（LOD 金字塔不成立）
    if (hasChildren && simplifyParents && !skipContent && node.trianglesWritten > targetTriangles * 1.5) {
      ctx.warn(
        `瓦片 ${node.contentUri} 简化后仍有 ${node.trianglesWritten} 面（目标 ≤ ${targetTriangles}）：简化未达标。` +
          '常见原因：① simplifyError 设得太小（误差上限会让 meshopt 提前退出，默认 1 = 只按面数简化）；' +
          '② 模型碎片化（大量互不相连的小构件，每个连通块都有拓扑下限，压不下去）。' +
          '前者调大 simplifyError，后者只能减少构件数或接受该下限',
      );
    }

    for (const child of node.children) await exportNode(child);
  };
  await exportNode(root);

  // ---------------- tileset.json ----------------
  const toTileJson = (node) => {
    const tile = {
      boundingVolume: { box: toTilesBox(node.bounds) },
      geometricError: Number(node.geometricError.toFixed(4)),
      refine: 'REPLACE',
    };
    // 无内容的瓦片（如 rootContent=none 的根）不写 content 字段：客户端会直接继续遍历子瓦片
    if (node.contentUri) tile.content = { uri: node.contentUri };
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
  const textureFiles = fs.existsSync(texturesDir) ? fs.readdirSync(texturesDir) : [];
  const fileCount = tileFiles.length + textureFiles.length + 1;
  const tileBytes = tileFiles.reduce((sum, name) => sum + fs.statSync(path.join(tilesDir, name)).size, 0);
  const textureBytes = textureFiles.reduce((sum, name) => sum + fs.statSync(path.join(texturesDir, name)).size, 0);
  const totalBytes = tileBytes + textureBytes + fs.statSync(tilesetPath).size;
  ctx.progress(100, '完成');
  ctx.artifact(outputDir, { name: 'tileset', kind: 'directory', fileCount, size: totalBytes });
  const duplicationFactor = Number((trianglesWrittenTotal / Math.max(1, mesh.count)).toFixed(2));
  ctx.log(`已生成 ${counter} 个瓦片（其中 ${simplifiedCount} 个做了 LOD 简化），合计 ${(totalBytes / 1048576).toFixed(2)} MB`);
  if (root.contentUri) {
    const rootBytes = fs.statSync(path.join(outputDir, root.contentUri)).size;
    ctx.log(
      `首屏瓦片（根节点）：${root.trianglesWritten} 面 / ${(rootBytes / 1024).toFixed(0)} KB` +
        `（策略 rootContent=${rootContent}${rootContent === 'coarse' ? `，rootTriangles=${rootTriangles}` : ''}）`,
    );
  } else {
    ctx.log(`根节点不含内容（rootContent=none）：客户端拿到 tileset 后会直接按子瓦片包围盒并行加载`);
  }
  ctx.log(`几何重复系数 ${duplicationFactor}×（瓦片三角面合计 ${trianglesWrittenTotal} / 模型 ${mesh.count}）`);
  if (shareTextures) {
    ctx.log(
      `贴图共享：${textureFiles.length} 张，${(textureBytes / 1048576).toFixed(1)} MB` +
        (textureBytes > 0 ? `（若每瓦片内嵌，约需 ${((textureBytes * counter) / 1048576).toFixed(0)} MB）` : ''),
    );
  }
  if (compressTiles) ctx.log(`瓦片几何已压缩（meshopt ${compressLevel} + 量化）`);
  if (duplicationFactor > 3) {
    ctx.warn(
      `几何重复系数偏高（${duplicationFactor}×）：父节点基本没被简化，LOD 金字塔不健康。` +
        '请把 simplifyError 调大（默认 1 = 只按目标比例简化），或检查模型是否由大量硬边/独立面构成',
    );
  }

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
    trianglesByLevel,
    trianglesWrittenTotal,
    duplicationFactor,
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
    tileBytes,
    textureBytes,
    sharedTextureCount: textureFiles.length,
    shareTextures,
    compressTiles,
    compressLevel: compressTiles ? compressLevel : null,
    rootContent,
    rootTriangles: rootContent === 'coarse' ? rootTriangles : null,
    rootTileTriangles: root.trianglesWritten,
    rootTileBytes: root.contentUri ? fs.statSync(path.join(outputDir, root.contentUri)).size : 0,
  });
});