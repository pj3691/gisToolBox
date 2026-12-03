# model-to-3dtiles —— 模型切片为 3D Tiles

把单个 3D 模型（GLB / glTF）切成 **3D Tiles 1.1** 瓦片集，供 Cesium 按需加载：
kd 树递归切分，父节点用 meshoptimizer 简化成低模 LOD，叶子保持原始精度。

```
输入 grid.glb（3200 面）
 └─► 输出/
      ├── tileset.json          asset.version = 1.1，refine = REPLACE
      ├── tiles/tile-0000.glb … 瓦片（叶子原始精度 + 父节点低模 LOD，已 meshopt 压缩）
      └── textures/<hash>.webp   贴图只存一份，瓦片用 ../textures/xxx 相对引用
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
| `simplifyError` | 1 | 简化误差上限（占模型范围比例）。1 = 不设上限、只按目标面数简化（推荐）；调小更保守但可能达不到目标面数 |`n| `weldTolerance` | 1e-5 | 简化前按位置合并顶点的容差（占模型对角线比例）。见下方「LOD 为什么曾经失效」 |
| `upAxis` | yUpToZUp | 3D Tiles 1.1 要求 glTF 内容为 Z-up，默认做一次 Y-up→Z-up 旋转 |
| `shareTextures` | true | 贴图写到 `textures/` 目录、瓦片用相对路径引用（同一张只存一份） |
| `compressTiles` | true | 瓦片几何做量化 + `EXT_meshopt_compression` |
| `compressLevel` | high | meshopt 压缩级别（high/medium） |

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

## LOD 为什么曾经失效（真实 BIM 模型案例）

用一个真实建筑模型（`build.glb`，1,046,364 面、235 材质、131 张 WebP 贴图、2931 个图元）实测，
第一版切片器输出 **每层都是全量几何**：全部瓦片三角形合计 5,486,367 ≈ 5.24 × 模型量，
根片 871,460 面（预算 50,000），总体积 765.8 MB —— 也就是"把同一份数据按层各存一遍"。

两个叠加的根因：

**① 图元碎片化**：模型有 **2931 个 primitive，中位数只有 20 个三角面**。
而 `@gltf-transform` 的 `simplify` 是**逐图元**简化的，20 面的小图元压不动 → 聚合后等于没简化。

**② 顶点未焊接（接缝）**：顶点/三角形 = **2.275**（1.0 = 完全共享、3.0 = 完全独立），
其中 **83% 是"位置完全相同、但法线/UV 不同"的接缝顶点**。meshoptimizer 官方文档明确说：

> "For meshes with inconsistent topology or **many seams, such as faceted meshes**, it can result in
> simplifier getting **stuck** and not being able to simplify the mesh fully. Therefore it's critical
> that identical vertices are **welded** together."

而 `gltf-transform` 的 `weld()` 只合并**所有属性逐位相同**的顶点 → 这些接缝顶点合不上 → 没有拓扑 → 简化空转。

### 修复

1. **按「材质 + 属性集合」合并图元**（2931 → 235 个 primitive/片），让简化器看到更大的网格；
2. **简化前按位置焊接**（`weldTolerance`，只按位置合并、忽略法线/UV 差异），
   简化后再把索引**映射回代表原始顶点**以保留 UV/法线 —— 等价 gltfpack 的 `--permissive` 模式；
3. 每个瓦片的面数预算**按分组比例分配**（否则给 20 面的分组传 5 万的目标会让 meshopt 断言失败）；
4. 结果里新增 `duplicationFactor` / `trianglesByLevel`，并对"简化未达标"的瓦片直接告警。

### 实测效果（同一模型、同参数）

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 全部瓦片三角形 / 模型 | 5,486,367（**5.24×**） | 2,655,000（**2.54×**） |
| 根片三角形（预算 5 万） | 871,460 | **89,000** |
| 每层三角形 | 871k→872k→873k→882k→942k→1046k | **89k→126k→208k→397k→796k→1046k** |
| 输出体积 | 765.8 MB | **322.2 MB** |
| 官方 3d-tiles-validator | 0 错误 | 0 错误 |
| 再加「贴图共享 + 几何压缩」 | — | **49.8 MB（总降幅 15.4×）** |

2.5× 是二叉 LOD 金字塔的正常量级（叶子 1.0 + 各级父节点 0.1+0.2+0.4+0.8 ≈ 2.5）。

### 贴图共享与几何压缩（已实现）

322 MB 的构成是 **贴图 163 MB（50%）+ 几何 157 MB（48%）+ JSON 4 MB**，两项都做了处理：

**① 贴图共享**（`shareTextures`，默认开）
同一张贴图不再每个瓦片内嵌一份，而是写到 `<输出>/textures/<sha1前16位>.<ext>`，
瓦片里只留 `../textures/xxx.webp` 相对引用。仍是单文件 GLB 瓦片（几何在 GLB 的 BIN 块里），
只是图片改成外部引用（glTF 规范允许 GLB 的 image 用 uri）。
→ **163 MB → 3.1 MB（131 张，只存一份）**

> 实现注意：`@gltf-transform` 的写出器**只在 Texture 有图像数据时才写 uri/bufferView**，
> 把数据清空后 images 会既没有 bufferView 也没有 uri（无效 glTF，校验器直接报 63 个错）。
> 所以这里在写出后直接改 GLB 的 JSON 块补 `uri` 并重算块长度（图像数据本来就不在 BIN 块里，不用动偏移）。

**② 瓦片几何压缩**（`compressTiles`，默认开）
对每张瓦片做 `quantize`（位置 14 bit 等）+ `EXT_meshopt_compression`，由 `meshopt()` 变换完成。
→ **157 MB → 46.6 MB**

| 阶段 | 输出体积 | 瓦片几何 | 贴图 |
| --- | --- | --- | --- |
| 初版（无 LOD） | 765.8 MB | ~600 MB | 163 MB（每片内嵌） |
| 修好 LOD 金字塔 | 322.2 MB | 157 MB | 163 MB（每片内嵌） |
| **+ 贴图共享 + 几何压缩** | **49.8 MB** | **46.6 MB** | **3.1 MB（共享）** |

**加载端要求**（切片输出用到的扩展）：`EXT_meshopt_compression`、`KHR_mesh_quantization`、
`EXT_texture_webp` —— CesiumJS 都支持；另外**必须整个输出目录一起发布/部署**，
瓦片里的 `../textures/...` 是相对瓦片 URL 解析的（平台发布接口一次发布整个目录即可）。

### 还剩什么

- 2.54× 的几何重复是二叉 LOD 金字塔的固有代价（叶子 1.0 + 各级父节点 0.1+0.2+0.4+0.8）；要再降只能减少层数或加大单瓦片预算；
- 源模型**没有 TANGENT**（235 个材质用到法线贴图），校验器给出 37 条
  `Material requires a tangent space` 警告 —— 这是**模型自带**的问题，
  切片前用 `optimize-model` 勾「生成切线（-gt）」即可消除（不是切片器引入的）。

## 首屏：根节点内容策略（rootContent）

第一版把"整个模型的简化版"放在根节点，问题不只是首屏大：

- 首屏必须**下完一个覆盖全局的瓦片**才能显示任何东西；
- 更关键的是**看局部也要先下全局** —— 根瓦片的包围盒是整个模型，永远不会被视锥剔除。

实测案例（任务 `t_20260920101539_3800b7`，同一个 build.glb）：首屏瓦片 **36.1 MB**，
构成是 214,781 面（目标是 5 万，**简化没达标**）+ BIN 里 **16.9 MB 内嵌贴图**。
那次任务还传着旧参数 `simplifyError: 0.01`（误差上限 1%，meshopt 会提前退出），
并且跑在"还没有贴图共享/几何压缩/根节点策略"的版本上。

三种策略（`rootContent`，实测同一模型 1,046,364 面）：

| 策略 | 根节点内容 | 首屏瓦片 | 适用场景 |
| --- | --- | --- | --- |
| `coarse`（默认） | 单色低模预览：不分材质、无 UV/贴图、目标 `rootTriangles` 面 | **287 KB** | 通用：先出一张全局快照，再流式细化 |
| `none` | **无内容** | **0 KB** | 只看局部：客户端直接按子瓦片包围盒**并行 + 视锥剔除**加载 |
| `budget` | 与普通瓦片同预算（带贴图） | 1,205 KB | 需要"根节点也精细"的场景 |

`none` 就是"首屏直接切成多个瓦片"：根节点只做分组，客户端拿到 `tileset.json` 后
并行拉取可见的顶层子瓦片（根节点无内容时渲染器会继续遍历，不会停在根）。

⚠️ `coarse` 的预览面数受**拓扑下限**限制：这个模型由几千个互不相连的小构件组成
（235 个材质、图元中位仅 20 面），meshopt 无法把每个连通块压到 4 面以下，
所以预览停在 ~7 万面而不是目标 5,000 面 —— 但它没有 UV/贴图，体积仍然只有 287 KB。

### 与前端的约定

> ⚠️ 表单会把当前值原样回传：如果页面是在清单更新**之前**打开的，会继续提交旧的
> `simplifyError: 0.01` 之类的参数（表现为 LOD 很弱、首屏瓦片很大）。
> 换了清单/默认值之后记得**刷新页面**，或让表单只提交用户改动过的字段。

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
