# 接入 DataProcessing 里的 GIS 工具

本文记录把 `D:\1-WorkFile\program\1-demo\gisToolBox\DataProcessing` 下的工具接进平台时**做了什么改动**，
便于后续维护与重新编译。

## 1. 接进来的工具

| 工具 ID | 名称 | 类型 | 说明 |
| --- | --- | --- | --- |
| `gis-terrain` | 地形切片：DEM → Cesium quantized-mesh | exe（已改造） | `.terrain` 瓦片 + `layer.json`，y 轴 TMS |
| `gis-imagery` | 影像切片：栅格 → XYZ 金字塔瓦片 | exe（已改造） | `{z}/{x}/{y}.jpg\|png` + `layer.json`，y 轴 XYZ |
| `terrain-info` | 地形瓦片校验 / 导出 | exe（已改造） | 解码校验瓦片、高程探测、导出 GeoTIFF |
| `optimize-model` | 3D 模型优化（glTF/GLB） | Node 适配层 | 调用第三方 `gltfpack.exe` |

> `RefSourceCode/cesium-terrain-builder` 只是参考代码，未接入。

## 2. 两类工具，两种接法

```
① 自有源码的工具（gis-terrain / gis-imagery / terrain-info）
   直接改 C++ 源码，加「JSON 事件协议」，重新编译 → 原生支持，进度最准

② 第三方二进制（gltfpack.exe）
   不动它，写一层 Node 适配脚本：翻译参数、转发日志、上报产物
   → 这正是平台设计里"老工具不改造也能接"的标准做法
```

## 3. C++ 源码改动清单（DataProcessing/Terrain）

**总原则：默认行为完全不变。** 只有设置了环境变量 `DTOOL_PROTOCOL=jsonl` 时才输出 JSON 事件；
手动在命令行运行、以及原有的 `test\run-tests.ps1` 全部照旧（已跑通 25 项回归）。

### `src/lib/cli.h` / `src/lib/cli.cpp`

| 改动 | 原因 |
| --- | --- |
| 新增 `jsonEvents()` / `setJsonEvents()` | JSON 模式开关，读环境变量 `DTOOL_PROTOCOL=jsonl\|json` |
| 新增 `jsonEscape()` | 转义 JSON 字符串（中文 UTF-8 原样保留，Windows 路径的 `\` 正确转义） |
| 新增 `setLevelPlan(min, max)` / `setCurrentLevel(z)` | 工具知道层级范围，用它把「第 z 层 + 层内百分比」换算成**整个任务**的总体百分比 |
| 新增 `emitResult(json)` / `emitArtifact(path, kind, fileCount)` / `emitError(code, msg)` | 上报结构化结果 / 目录型产物 / 业务错误码 |
| `info()` / `warn()` / `progress()` 增加 JSON 分支 | 输出协议事件；`warn` 在 JSON 模式下走 stdout（否则平台会按 error 级别收集，语义就错了） |
| `fail(msg)` 增加可选 `code` 参数 | 让"不是合法瓦片"能报 `TILE_INVALID` 而不是通用的 `TOOL_ERROR`（默认值保持兼容） |

### `src/terrain/main.cpp`、`src/imagery/main.cpp`

| 改动 | 原因 |
| --- | --- |
| `setLevelPlan(minLevel, maxLevel)` | 算出层级总数，用于总体进度 |
| 层级循环里加 `setCurrentLevel(z)` | 标记当前层级 |
| 结尾 `emitResult(...)` + `emitArtifact(output, "directory", totalWritten)` | 上报结构化结果与目录型产物 |
| **`done.fetch_add(1)` 从锁外移到锁内** | **修 bug**：原来"取号在锁外、上报在锁内"，多线程下先取号的线程可能后上报，导致进度回退（人读输出里也有，只是不明显） |

### `src/tools/terrain_info.cpp`

| 改动 | 原因 |
| --- | --- |
| 新增 `emitSummary()`，在成功/校验失败两个出口调用 | 让平台拿到结构化质检结果（顶点数、三角形数、高度范围、`verify: pass/fail`） |
| 解码失败改为 `fail(..., "TILE_INVALID")` | 与校验失败统一语义：文件不是合法瓦片 |

### `Publish.ps1`

把 `terrain-info.exe` 一并纳入发布（原来只发布 gis-terrain / gis-imagery），
这样 `release/` 目录自带 GDAL 运行时与 `proj_data`，`terrain-info` 才能独立运行。

## 4. 目录布局：工具都在 tools/ 下自包含

平台只认 `tools/` 目录，**一个工具一个子目录，目录里必须有 `tool.json`（指定格式的清单，
见 `schema/tool-manifest.schema.json`）**：

```
tools/
├── gis-terrain/
│   ├── tool.json          ← 工具自己声明：怎么启动、要什么参数
│   └── gis-terrain.exe
├── gis-imagery/
│   ├── tool.json
│   └── gis-imagery.exe
├── terrain-info/
│   ├── tool.json
│   └── terrain-info.exe
├── optimize-model/
│   ├── tool.json
│   ├── gltfpack.exe
│   └── main.mjs           ← 适配层：把 gltfpack 输出转成平台协议
└── _shared/gdal/          ← 三个 GIS 工具共享的 GDAL 运行时（297MB）
    ├── *.dll              （173 个）
    ├── proj_data/         （PROJ 坐标系库，别丢）
    └── gdal_data/
```

为什么不把 300MB 运行时在每个工具里各放一份：三个工具用同一套 GDAL，
共享一份既省空间又只需更新一处。工具清单通过 `pathPrepend` + `PROJ_DATA`/`GDAL_DATA`
指过去即可（Windows 加载 DLL 只认 exe 所在目录和 PATH，所以必须前置 PATH）。

> 实测：exe 单独放、只给 PATH 不给 `PROJ_DATA`，切片会在重投影阶段失败（`Cannot find proj.db`）。
>
> 要把某个工具单独拷给别人：连 `tools/_shared/gdal` 一起拷（保持相对位置），
> 或把它复制进工具目录并把清单里三处路径改成 `{toolDir}/gdal/...`。

## 5. 重新编译 / 发布 / 同步

```powershell
# ① 编译工具（需要 MSYS2 UCRT64 + CMake）
cd D:\1-WorkFile\program\1-demo\gisToolBox\DataProcessing\Terrain
.\test\run-tests.ps1        # 改 C++ 后先跑原有 25 项回归
.\Build.ps1
.\Publish.ps1               # 刷新 release/（exe + DLL + proj_data/gdal_data）

# ② 同步到平台
cd D:\1-WorkFile\program\1-demo\gisToolBox
npm run tools:sync              # 全量：exe + 共享运行时
npm run tools:sync -- -SkipRuntime   # 只更新 exe（运行时没变时用，快）
npm run test:gis            # 验证

# 或者让平台直接跑 build/ 下的 exe？—— 不行，它们依赖 MSYS2 环境，必须用 release/ 的绿色版本
```

改了 C++ 后**必须同步**，否则平台上跑的还是旧 exe（`tools/` 里是副本，不是软链）。

> `release/` 是绿色目录：exe 必须和同目录的 DLL 一起分发，exe 会按自身路径探测
> `proj_data/`、`gdal_data/`（与工作目录无关，所以平台把 cwd 设成工具目录也没问题）。

## 5. 手动验证 JSON 模式

用平台实际运行的那份 exe 验证最真实（注意它依赖共享运行时，比直接跑 release/ 多了三个环境变量）：

```powershell
$tools = 'D:\1-WorkFile\program\1-demo\gisToolBox\tools'
$env:DTOOL_PROTOCOL = 'jsonl'
$env:PROJ_DATA      = "$tools\_shared\gdal\proj_data"
$env:GDAL_DATA      = "$tools\_shared\gdal\gdal_data"
$env:PATH           = "$tools\_shared\gdal;$env:PATH"
& "$tools\gis-terrain\gis-terrain.exe" -i dem.tif -o out
```

（如果直接跑 `DataProcessing\Terrain\release\` 下的 exe，它自带 DLL 与 proj_data，不需要这三个变量。）

输出（节选）：

```jsonl
{"type":"log","level":"info","message":"层级: 0 ~ 12，网格 65x65，线程 20"}
{"type":"progress","percent":7.69,"stage":"层级 0","current":1,"total":1,"message":"1/1"}
{"type":"progress","percent":53.85,"stage":"层级 6","current":2,"total":2,"message":"2/2"}
{"type":"progress","percent":100.00,"stage":"层级 12","current":156,"total":156,"message":"156/156"}
{"type":"result","data":{"tool":"gis-terrain","maxzoom":12,"tilesWritten":245,"scheme":"tms",...}}
{"type":"artifact","path":"...\\out","kind":"directory","fileCount":245}
```

注意 `percent` 是**总体百分比**（0→100 走一遍），而不是每层都 0→100 循环。

## 6. 工具清单里的关键配置

```jsonc
{
  "runtime": "exe",
  "entry": "gis-terrain.exe",                // ← 相对 tool.json 所在目录，工具自包含
  "env": {
    "DTOOL_PROTOCOL": "jsonl",               // ← 打开 JSON 事件协议
    "PROJ_DATA": "{toolsDir}/_shared/gdal/proj_data",
    "GDAL_DATA": "{toolsDir}/_shared/gdal/gdal_data"
  },
  "pathPrepend": ["{toolsDir}/_shared/gdal"], // ← 共享运行时前置到 PATH
  "passParamsArgs": false,                    // ← 这些工具不认 --params，参数全走命令行
  "args": [
    "-i", "{params.input}",
    "-o", "{outputDir}/terrain",             // ← 产物落到任务目录的 output/terrain
    ["--max-level", "{params.maxLevel}"],    // ← 可选参数组：没填就不传
    ...
  ],
  "output": { "resultFile": null, "collectArtifacts": false }
  //            ↑ 工具不写 result.json（结果走 JSON 事件）
  //                              ↑ 产物由工具主动上报，不用平台扫描上万瓦片
}
```

## 7. 平台为此新增的能力

| 能力 | 说明 |
| --- | --- |
| **`{params.x}` 参数映射 + 可选参数组** | `args` 里写 `["--max-level", "{params.maxLevel}"]`，参数缺省则整组省略，不会留下悬空开关（见 `docs/tool-protocol.md` §①.2） |
| **`pathPrepend` + `{toolsDir}` 占位符** | exe 与依赖库不同目录时把运行时目录前置到 PATH，共享运行时放在 `tools/_shared/` 下 |
| **目录型产物** | `{"type":"artifact","kind":"directory"}`：上万瓦片只登记一条 + 文件数/体积；产物列表返回 `kind=directory`、`downloadUrl=null` |
| **进度单调化** | 多线程工具上报顺序抖动时，平台保证进度只增不减（本次就是靠它发现并修掉了工具侧的竞态） |
| **清单静态检查** | 顶层 `args` 引用了非必填参数时给出告警，提示改写成可选参数组 |

## 8. 验证

```bash
cd D:\1-WorkFile\program\1-demo\gisToolBox
npm run build
npm run test:gis     # 12 项：真切片、真校验、真产物、真错误分支
npm run smoke        # 32 项：平台自身的端到端回归
```

`test/gis-tools.mjs` 覆盖：

- 4 个工具加载且无清单诊断、参数→命令行映射正确
- 地形切片：跑到成功、进度**单调**且有中间值、`stage` 反映层级、结果 `maxzoom=12`
- 产物：登记为目录型产物、统计与磁盘一致、`layer.json` 存在、瓦片数与 `tilesWritten` 一致
- 瓦片校验：真实瓦片 `verify=pass`；损坏瓦片上报 `TILE_INVALID` 且任务失败
- 影像切片：PNG 瓦片数量一致、`scheme=slippyMap`
- 模型优化：产出 GLB、给出压缩比、`-si` 参数确实传给 gltfpack；输入不存在时失败原因清晰
- 参数校验：越界/枚举非法在提交阶段被拦下；`z/x/y` 依赖校验生效

## 9. 注意事项

1. **y 轴方向相反**：地形是 TMS（自南），影像是 XYZ（自北）——以各自 `layer.json` 的 `scheme` 为准，拼接/二次发布时最容易踩。
2. **输入路径**：平台传的是服务进程可见的绝对路径，前端需要保证该路径对服务端可读（本机部署通常没问题；跨机部署要改成"上传文件"模式）。
3. **并发**：切片工具自身吃满 CPU（`--threads` 默认 = 核数），所以清单里 `concurrency: 1`，避免多个切片任务互相抢核。
4. **`--resume`**：平台每个任务一个独立输出目录，所以 `--resume` 在平台场景下基本用不上（它用于人工重跑同一目录）。
5. **超时**：地形/影像清单里给到 2 小时；大地形切片建议按数据量调大 `timeoutMs`。
