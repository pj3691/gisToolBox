/**
 * 生成测试用模型：N×N 的起伏网格。
 *
 *   node make-test-model.mjs <输出文件> [N] [选项]
 *
 * 选项：
 *   --png-texture  给材质挂一张 1×1 PNG 贴图（配合 gltfpack -tw 可得到带 EXT_texture_webp 的模型）
 *   --noise        顶点加高频抖动（模拟真实 BIM/倾斜摄影网格：简化更容易触及误差上限）
 *   --unwelded     每个三角形用 3 个独立顶点（不共享 index），模拟"未焊接"的导出结果
 */
import fs from 'node:fs';
import path from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';

const outFile = process.argv[2] ?? path.resolve('test-model.glb');
const N = Number(process.argv[3] ?? 40);
const withTexture = process.argv.includes('--png-texture');
const withNoise = process.argv.includes('--noise');
const unwelded = process.argv.includes('--unwelded');
/** --jitter：未焊接顶点的副本带微小浮点差异（模拟导出器精度损失，weld(tolerance=0) 合不上） */
const jitterWeld = process.argv.includes('--jitter');

/** 1×1 的最小 PNG */
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
  0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const gridPositions = [];
const gridUvs = [];
for (let y = 0; y <= N; y += 1) {
  for (let x = 0; x <= N; x += 1) {
    const px = (x / N) * 1000 - 500;
    const pz = (y / N) * 1000 - 500;
    const jitter = withNoise ? (Math.random() - 0.5) * 80 : 0;
    const py =
      Math.sin((x / N) * Math.PI * 2) * 40 + Math.cos((y / N) * Math.PI * 2) * 40 + (x / N) * 30 + jitter;
    gridPositions.push(px, py, pz);
    gridUvs.push(x / N, y / N);
  }
}

const positions = [];
const normals = [];
const uvs = [];
const indices = [];
for (let y = 0; y < N; y += 1) {
  for (let x = 0; x < N; x += 1) {
    const a = y * (N + 1) + x;
    const b = a + 1;
    const c = a + (N + 1);
    const d = c + 1;
    if (!unwelded) {
      indices.push(a, c, b, b, c, d);
      continue;
    }
    // 未焊接：每个三角形重建 3 个独立顶点（属性原样复制，只是不共享 index）
    for (const vertex of [a, c, b, b, c, d]) {
      const eps = jitterWeld ? (Math.random() - 0.5) * 2e-4 : 0;
      indices.push(positions.length / 3);
      positions.push(
        gridPositions[vertex * 3] + eps,
        gridPositions[vertex * 3 + 1] + eps,
        gridPositions[vertex * 3 + 2] + eps,
      );
      normals.push(0, 1, 0);
      uvs.push(gridUvs[vertex * 2], gridUvs[vertex * 2 + 1]);
    }
  }
}
if (!unwelded) {
  // 共享顶点：直接复用网格顶点（注意别用 push(...arr)，大数组会爆栈）
  for (const value of gridPositions) positions.push(value);
  for (const value of gridUvs) uvs.push(value);
  for (let i = 0; i < gridPositions.length / 3; i += 1) normals.push(0, 1, 0);
}

const document = new Document();
document.createBuffer();
const position = document.createAccessor('POSITION').setType('VEC3').setArray(new Float32Array(positions));
const normal = document.createAccessor('NORMAL').setType('VEC3').setArray(new Float32Array(normals));
const texcoord = document.createAccessor('TEXCOORD_0').setType('VEC2').setArray(new Float32Array(uvs));
const index = document.createAccessor('indices').setArray(new Uint32Array(indices));
const primitive = document
  .createPrimitive()
  .setAttribute('POSITION', position)
  .setAttribute('NORMAL', normal)
  .setAttribute('TEXCOORD_0', texcoord)
  .setIndices(index);
const material = document.createMaterial('default').setBaseColorFactor([0.6, 0.7, 0.8, 1]);
primitive.setMaterial(material);
if (withTexture) {
  material.setBaseColorTexture(document.createTexture('tex').setImage(TINY_PNG).setMimeType('image/png'));
}
const mesh = document.createMesh('grid').addPrimitive(primitive);
document.createScene().addChild(document.createNode('grid').setMesh(mesh));

const io = new NodeIO();
const glb = await io.writeBinary(document);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, glb);
console.log(
  `已生成 ${outFile}：${positions.length / 3} 个顶点 / ${indices.length / 3} 个三角面` +
    `${withNoise ? '（带噪声）' : ''}${unwelded ? '（未焊接）' : ''}${withTexture ? '（带贴图）' : ''}`,
);