# 3D Tiles 开源生态调研与接入记录

调研时间：2026-09-18，结论都在本机实测过（版本、能不能装、跑不跑得起来）。

## 一句话结论

**没有"任意网格模型一键切成 3D Tiles"的成熟开源库** —— 这是 Cesium ion 的商业能力。
但开源生态里各有分工，可以拼出一条完整链路：

| 方向 | 开源方案 | 能做什么 | 本项目状态 |
| --- | --- | --- | --- |
| **网格模型切片**（GLB/glTF → 3D Tiles + LOD） | 无成熟实现 | — | ✅ **自研**：`tools/model-to-3dtiles`（@gltf-transform + meshoptimizer） |
| **点云 / 矢量面切片** | **py3dtiles** 12.1.1（Oslandia，Python） | LAS/LAZ/XYZ 点云 → `pnts`（八叉树 LOD）；GeoJSON/WKB 面 → 拉伸 `b3dm` | ⏳ 已验证可装（`uv run --with py3dtiles`），待接 |
| **倾斜摄影（OSGB）→ 3D Tiles** | **fanvanzh/3dtiles**（C++，Windows exe） | ContextCapture OSGB → b3dm 瓦片集，国内主流 | ⏳ 需单独下载二进制 |
| **格式转换 / 组装 / 校验** | **CesiumGS/3d-tiles-tools** 0.5.4（官方，Node） | `glbToB3dm`、`b3dmToGlb`、`merge`、`combine`、`gzip`、`upgrade`(1.0→1.1)、`analyze`、`pipeline` | ⏳ 已验证可装可用，待接 |
| **瓦片集校验** | **CesiumGS/3d-tiles-validator** 0.6.1（官方，Node） | 按规范校验 tileset.json + content，输出错误/警告/信息条数 | ✅ 已用于本项目的切片器验收 |
| **模型压缩 / 减面**（切片的前置步骤） | **gltfpack**（meshoptimizer） | 量化、meshopt 压缩、纹理压缩、简化 | ✅ 已接：`tools/optimize-model` |
| **glTF 程序化处理** | **@gltf-transform** 4.5.0（donmccurdy，Node） | 读写 GLB/glTF、烘焙变换、焊接、**meshoptimizer 简化**、纹理处理 | ✅ 已用于 `model-to-3dtiles` |
| 模型格式互转 | obj2gltf 3.2.0 / gltf-pipeline 4.3.1 | OBJ→glTF、glTF 优化 | ⏳ 需要时可接 |

## 为什么"网格切片"必须自己做

真正把一个大网格切成 3D Tiles 需要同时解决三件事，而开源工具只覆盖了其中零散环节：

1. **空间切分**：按八叉树/kd 树把几何分块（`3d-tiles-tools` 不做，它只搬运已有的瓦片）；
2. **LOD 生成**：每级父瓦片要有一条简化后的低模，否则前端只是"分块加载"、没有"按距离降级"（需要简化器，如 meshoptimizer）；
3. **tileset.json 组装**：包围盒、geometricError、refine 策略（`3d-tiles-tools` 的 `merge`/`combine` 可做局部工作）。

本项目的 `model-to-3dtiles` 用 **kd 树切分 + meshoptimizer 简化 + 3D Tiles 1.1 glTF 内容** 把三步串起来，
并用官方校验器验收（0 errors / 0 warnings）。

## 实测记录（可复现）

```powershell
# 官方工具（注意：直接 npm install 会因 native 依赖 sharp 走 node-gyp 失败）
npm install 3d-tiles-tools@0.5.4 3d-tiles-validator@0.6.1 --ignore-scripts
# 校验器运行时要 sharp，补一个预编译版本（否则报 Cannot find module sharp-win32-x64.node）
npm install sharp --platform=win32 --arch=x64
# 若嵌套目录里还残留 --ignore-scripts 装坏的 sharp，删掉让它复用外层这份
Remove-Item -Recurse node_modules\3d-tiles-validator\node_modules\sharp

# 校验我们的切片输出
node_modules\.bin\3d-tiles-validator.cmd -t <输出目录>\tileset.json
# → { "numErrors": 0, "numWarnings": 0, "numInfos": 0 }

# py3dtiles（Python 侧，uv 直接拉起，不用预装）
uv run --no-project --with py3dtiles py3dtiles convert --help
```

## 后续可以怎么扩

1. **`py3dtiles` 工具**（点云 + 建筑面拉伸）——收益最大：点云是 3D Tiles 的另一大主战场，社区实现成熟。
2. **`3dtiles-tools` 工具包装**（官方转换/合并/升级/校验）——b3dm ↔ glb 互转、老瓦片升级到 1.1 很常用。
3. **`model-to-3dtiles` 增强**：纹理共享（现在每瓦片内嵌一份）、按材质分区、独立的地表贴合/地理配准（Region + transform）。
4. **OSGB 路线**：若要做倾斜摄影，接 `fanvanzh/3dtiles` 的 exe（`runtime=exe` 即可，参数简单）。
