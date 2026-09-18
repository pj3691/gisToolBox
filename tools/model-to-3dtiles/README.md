# model-to-3dtiles —— 模型切片为 3D Tiles

把单个 3D 模型（GLB / glTF）切成 **3D Tiles 1.1** 瓦片集，供 Cesium 按需加载：
kd 树递归切分，父节点用 meshoptimizer 简化成低模 LOD，叶子保持原始精度。

```
输入 grid.glb（3200 面）
 └─► 输出/
      ├── tileset.json          asset.version = 1.1，refine = REPLACE
      └── tiles/tile-0000.glb … 15 个瓦片（7 个是简化后的 LOD 父节点 + 8 个叶子）
```

## 为什么自己写

官方 `3d-tiles-tools` **不做切片**（只做格式转换/合并/升级/分析），点云有 `py3dtiles`，
而任意网格的"空间切分 + LOD"目前没有成熟开源实现 —— 详细调研见
[`docs/3dtiles-ecosystem.md`](../../docs/3dtiles-ecosystem.md)。

## 参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `input` | 必填 | GLB / glTF 路径；建议先用 `optimize-model`(gltfpack) 压缩纹理与量化 |
| `maxTrianglesPerTile` | 50000 | 单瓦片三角面上限，超过就继续切 |
| `maxDepth` | 8 | 最大切分深度 |
| `geometricErrorFactor` | 0.25 | 父瓦片 geometricError = 包围盒对角线 × 系数 |
| `simplifyParents` | true | 父节点是否生成低模 LOD |
| `simplifyError` | 0.01 | 简化误差上限（占包围球半径比例） |
| `upAxis` | yUpToZUp | 3D Tiles 1.1 要求 glTF 内容为 Z-up，默认做一次 Y-up→Z-up 旋转 |

## 在 Cesium 里加载

```js
viewer.scene.primitives.add(
  await Cesium.Cesium3DTileset.fromUrl('http://127.0.0.1:8787/published/<slug>/tileset.json'),
);
```

先用平台的**发布接口**把 `output` 目录发布成 URL（见 `docs/frontend-guide.md` §5.4），
Cesium 才能按需拉取 `tiles/*.glb`。

> 模型没有地理坐标：现在输出的是**局部坐标系**的瓦片集（Cesium 会把它放在原点）。
> 要做地理配准（贴到经纬度/地形上），需要给根节点加 `transform` 或用 `Cesium.Transforms` 摆放。

## 算法

1. `@gltf-transform` 读模型 → `prune()` + `flatten()`（把节点变换烘进几何，便于按世界坐标切分）；
2. 按 `upAxis` 做 Y-up→Z-up 旋转（3D Tiles 1.1 对 glTF 内容的要求）；
3. 抽出扁平的三角形表（质心 + 逐面 AABB，用 TypedArray 存，省内存）；
4. 递归二分：每次取**质心跨度最大的轴**按**中位数**切，直到面数 ≤ `maxTrianglesPerTile` 或到达 `maxDepth`；
5. 每个节点导出独立 GLB：顶点按本瓦片用到的索引重映射压缩，父节点额外跑一次
   `weld()` + `simplify()`（meshoptimizer）得到低模；
6. 生成 `tileset.json`：轴对齐 `box` 包围盒、`geometricError`（父 > 子，叶子为 0）、`refine: REPLACE`。

## 读取端：扩展与压缩模型

切片器要能读 `optimize-model` 压过的模型，所以 I/O 层做了三件事（缺一个就会踩坑）：

| 处理 | 不做的后果 |
| --- | --- |
| `registerExtensions(ALL_EXTENSIONS)` | 模型声明 `extensionsRequired` 时直接报 **`Missing required extension, "EXT_texture_webp"`**；未注册的扩展还会被**静默丢弃**（贴图丢失） |
| `registerDependencies({ 'meshopt.decoder', 'draco3d.decoder' })` | 读不了 `-c/-cc` 压过的模型（`EXT_meshopt_compression`）和 Draco 模型 |
| `dequantize()` | gltfpack 默认输出**量化顶点**（Int16），不反量化会报"顶点位置不是 float32" |

瓦片输出侧还有两条规则：

- **继承扩展**：gltf-transform 只写出「在本文件上创建过」的扩展，所以每张瓦片都要把源文档的
  **非几何类扩展**（`EXT_texture_webp` / `KHR_texture_basisu` / `KHR_texture_transform` …）继承过去，
  否则会出现「图片是 image/webp 但没声明扩展」的无效文件；
- **不继承几何类扩展**：`EXT_meshopt_compression` / `KHR_draco_mesh_compression` / `KHR_mesh_quantization`
  描述的是已压缩的几何，而瓦片是从原始数组重建的（已解压/反量化），声明它们反而是错的。

工具会读取模型的 `extensionsRequired` 并在日志里提示「加载端必须支持这些扩展」
（CesiumJS 支持 `EXT_texture_webp` / `KHR_texture_basisu` / `EXT_meshopt_compression` / `KHR_draco_mesh_compression`）。

> ⚠️ **上游坑（已绕开）**：`@gltf-transform/functions` v4 的 `prune()` 不遍历 `EXT_texture_webp` 的引用，
> 会把 WebP 贴图当"未使用"删掉（实测 prune 后 纹理 1→0）。所以切片流程里**不要用 `prune()`** ——
> 本工具的瓦片是按需复制材质的，本来也不需要它。

## 已知限制

- **纹理会被每个瓦片重复内嵌**：模型带贴图时体积会放大，建议先用 `optimize-model`
  （gltfpack `-tl`/`-tq`/`-tw`）把纹理压小再切片；
- **动画/蒙皮**：静态瓦片不支持，工具会警告并忽略动画（蒙皮按静态姿态处理）；
- **内存**：三角形表全量驻留内存，百万面级别的模型建议先减面（`simplifyRatio`）；
- **无地理配准**：输出是局部坐标系，需要自己给根节点 `transform` 来定位；
- **量化过的模型**：顶点位置必须是 float32（KHR_mesh_quantization 量化的模型请先反量化）。

## 验收：官方 3d-tiles-validator

```powershell
# 一次性安装（注意 --ignore-scripts，否则 native 依赖 sharp 会走 node-gyp 失败）
npm install 3d-tiles-tools@0.5.4 3d-tiles-validator@0.6.1 --ignore-scripts
npm install sharp --platform=win32 --arch=x64        # 校验器运行时要 sharp
Remove-Item -Recurse node_modules\3d-tiles-validator\node_modules\sharp  # 删掉装坏的内层副本

# 校验输出
node_modules\.bin\3d-tiles-validator.cmd -t <输出>\tileset.json
# → Validation result: { "numErrors": 0, "numWarnings": 0, "numInfos": 0 }
```

平台测试会自动用它（装了就跑，没装则跳过并提示）：

```bash
npm run test:gis        # 第 7 节：切片 + 结构断言 + 官方校验
```

## 依赖

```jsonc
"@gltf-transform/core": "4.5.0",        // glTF SDK（读写 GLB/glTF）
"@gltf-transform/functions": "4.5.0",   // 变换/焊接/简化/反量化
"@gltf-transform/extensions": "4.5.0",  // 扩展注册（WebP / KTX2 / meshopt / draco …）
"meshoptimizer": "*",                   // 简化器 + meshopt 解码器（WASM，无原生依赖）
"draco3d": "*"                          // Draco 解码器（WASM）
```

装在工具自己的 `node_modules/` 里（工具目录自包含），改依赖后跑
`npm install --prefix tools/model-to-3dtiles`。
