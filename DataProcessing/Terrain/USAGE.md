# gis-terrain / gis-imagery 使用文档

Cesium 切片命令行工具集，产物形态对齐 `gltfpack.exe`：两个**独立可执行文件**，只负责数据处理，不含任何调用编排与 UI，可被任意上层项目 / 脚本 / 服务以命令行方式调用。

| 工具 | 作用 | 输入 | 输出 |
|---|---|---|---|
| `gis-terrain.exe` | DEM → Cesium 地形切片 | 单波段高程栅格（GeoTIFF 等） | `quantized-mesh-1.0` 的 `.terrain` + `layer.json` |
| `gis-imagery.exe` | 影像 → 金字塔图片切片 | 多波段栅格影像（GeoTIFF 等） | `{z}/{x}/{y}.jpg\|png` + `layer.json` |

---

## 1. 运行环境与分发

两个 exe **动态链接 GDAL**，必须与随附的运行时放在一起，采用「绿色目录」方式分发——把整个 `release/` 目录整体拷贝给调用方即可，**目标机器无需安装任何环境**。

```
release/
├── gis-terrain.exe
├── gis-imagery.exe
├── gdal39.dll / proj25.dll / …        # GDAL 及其传递依赖（约 170 个 DLL）
├── proj_data/                          # PROJ 坐标系数据库（重投影必需）
├── gdal_data/                          # GDAL 数据文件
└── version.txt                         # 构建时间 / GDAL 版本 / 工具清单
```

- 程序启动时会自动探测 **exe 同目录**下的 `proj_data/`、`gdal_data/`，因此**不要把 exe 单独拷走**，需连同 DLL 与数据目录一起移动。
- 无需配置任何环境变量；已验证在只含 `C:\Windows\system32` 的纯净 `PATH` 下可独立运行。
- 若目标机器开启了 Windows **智能应用控制（Smart App Control）**，未签名的 exe 与 DLL 会被拦截——需在关闭 SAC 的环境使用，或对发布包做代码签名。
- 如需自行从源码编译出这两个 exe，见文末 **§10 从源码构建（开发者）**。

---

## 2. 快速开始

在 `release/` 目录下打开 PowerShell / CMD：

```powershell
# 地形：把 dem.tif 切成 .terrain，层级自动推算
.\gis-terrain.exe -i D:\data\dem.tif -o D:\out\terrain

# 影像：把 image.tif 切成 JPEG 瓦片
.\gis-imagery.exe -i D:\data\image.tif -o D:\out\imagery

# 查看任意一个工具的内置帮助
.\gis-terrain.exe --help
```

---

## 3. 命令行约定

- 值参数：`-i 值` 与 `--i 值` 等价（前导 `-`/`--` 会被归一），如 `-o out` / `--o out`。
- 布尔开关：`--help`、`--no-fill`、`--resume`（后两个仅 `gis-terrain` 有）不带取值。
- 输入 / 输出路径含空格时用引号包裹。
- **退出码**：成功为 `0`；任何错误（缺参数、文件不存在、参数越界等）打印 `[错误] …` 到 stderr 并返回 `1`。
- **日志**：进度信息（`层级 N` + `XX% (done/total)`）输出到 stdout；警告 `[警告] …` 输出到 stderr。

---

## 4. gis-terrain.exe —— 地形切片（TIFF → .terrain）

将 DEM 高程栅格切分为 Cesium 原生的 **quantized-mesh-1.0** 地形瓦片。重投影与重采样全部交由 GDAL 完成，可接受任意坐标系（含投影坐标系）的源数据，自动转换到 EPSG:4326 瓦片网格。

### 4.1 参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-i <文件>` | 必填 | 输入 DEM，取**第一波段**作为高程；GeoTIFF 等 GDAL 支持格式 |
| `-o <目录>` | 必填 | 输出目录，自动创建 `{z}/{x}/` 层级子目录 |
| `--min-level <n>` | `0` | 最小（最粗）层级 |
| `--max-level <n>` | 自动 | 最大层级；缺省时按源分辨率自动推算到「网格分辨率不粗于源数据」的最细层级 |
| `--tile-size <n>` | `65` | 每个瓦片的高程网格边长（含边界重叠顶点），范围 **5~256** |
| `--nodata <v>` | 跟随源文件 | 覆盖源文件的 nodata 值（源无 nodata 标记时用此项指定） |
| `--resampling <算法>` | `average` | 重采样算法，见 §6 |
| `--fill-distance <n>` | `100` | nodata 预填充搜索半径（像素），见 §4.3 |
| `--no-fill` | 关 | 跳过数据级 nodata 预填充，空洞就地置 0（CesiumLab 同款） |
| `--resume` | 关 | 跳过输出目录中已存在的瓦片，用于大任务中断后续切 |
| `--threads <n>` | CPU 核数 | 并行线程数 |
| `--help` | — | 显示帮助 |

### 4.2 输出

```
terrain-out/
├── layer.json            # 图层描述，供 Cesium 自动读取
└── {z}/{x}/{y}.terrain   # 未压缩的 quantized-mesh-1.0 二进制
```

- 层级方案固定为 **geodetic**（EPSG:4326，level 0 = 东西两块）。
- **y 采用 TMS 约定：自南向北编号**（y=0 在最南），已写入 `layer.json` 的 `"scheme": "tms"`。这一点与影像切片**相反**，见 §7。
- `layer.json` 关键字段：`format=quantized-mesh-1.0`、`scheme=tms`、`projection=EPSG:4326`、`bounds=[west,south,east,north]`、`minzoom/maxzoom`、`available`（逐级有效瓦片范围）。

### 4.3 nodata 空洞处理与无接缝保证

工具默认执行 **数据级预填充**（等价于 ctb 官方要求用户在切片前自行运行的 `gdal_fillnodata`，此处已自动化）：

1. 检测到源数据含 nodata 时，用 `GDALFillNodata` 在临时副本上一次性把空洞按搜索半径填平；
2. 所有瓦片随后都从这份填好的副本读取，空洞的填充值与瓦片无关；
3. 预填充未覆盖的残余空洞（数据边界外、超出搜索半径）就地置 0——与 CesiumLab `TileData::mesh` 的 NODATA→0.0 同款；
4. 结束后自动删除临时副本。

**无接缝三保证**（缺一不可；任何"逐瓦片统计/求解"类操作都是接缝凸起的根源，伪代码依据见 `docs/reverse-engineering/terrain-slice/地形切片-算法逆向分析.md` §4/§7）：

| 保证 | 本工具机制 | 对应 CesiumLab 实现 |
|---|---|---|
| 共享边同位置采样 | 瓦片网格顶点对齐（像素中心=顶点位置），相邻瓦片共享边读到相同源位置，GDAL warp 逐位置确定性 → 两侧输出逐位一致 | `fillTile` 整层共用整数像素原点 `(ix0,iy0)` |
| 空洞处理与瓦片无关 | 数据级一次性预填充 + 残余就地置 0，不做逐瓦片调和填充 | 金字塔 `average` NODATA 感知均值 + `mesh` 的 NODATA→0 |
| 量化范围只含有效值 | 瓦片 minH/maxH 只统计有效采样，空洞 0 不拉宽量化区间 | `fillTile` 中 `if (v != NODATA)` 才更新 minH/maxH |

调优：空洞较大填不满时增大 `--fill-distance`；确认数据无 nodata 或想自行预处理时用 `--no-fill` 关闭（空洞将置 0，大空洞区域可能出现平坦台地）。

### 4.4 在 CesiumJS 中加载

`CesiumTerrainProvider` 会自动读取目录下的 `layer.json`（含 TMS 方案与 available）：

```js
const viewer = new Cesium.Viewer("cesiumContainer", { baseLayer: false });
viewer.scene.terrainProvider = await Cesium.CesiumTerrainProvider.fromUrl(
  "http://<host>/terrain-out/"
);
```

> 静态文件服务需对 `.terrain` 提供正确的 MIME 或允许 `application/octet-stream`；`layer.json` 需可被访问。

---

## 5. gis-imagery.exe —— 影像切片（栅格 → 金字塔图片）

将影像栅格切分为标准 XYZ 瓦片金字塔，编码交由 GDAL 的 JPEG / PNG 驱动完成。

### 5.1 参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-i <文件>` | 必填 | 输入影像，GeoTIFF 等 GDAL 支持格式 |
| `-o <目录>` | 必填 | 输出目录 |
| `--min-level <n>` | `0` | 最小层级 |
| `--max-level <n>` | 自动 | 最大层级，缺省按源分辨率自动推算 |
| `--tile-size <n>` | `256` | 瓦片边长（像素），范围 **16~2048** |
| `--format <f>` | `jpeg` | 输出编码：`jpeg`（或 `jpg`）/ `png` |
| `--quality <n>` | `90` | JPEG 质量 1~100（PNG 忽略此项） |
| `--profile <p>` | `geodetic` | 瓦片方案：`geodetic`(EPSG:4326) / `mercator`(EPSG:3857) |
| `--resampling <算法>` | `average` | 重采样算法，见 §6 |
| `--threads <n>` | CPU 核数 | 并行线程数 |
| `--help` | — | 显示帮助 |

### 5.2 波段与透明

- `jpeg`：不支持 alpha，最多取前 **3 个波段**（源波段 >3 会告警并丢弃 alpha）。
- `png`：最多取前 **4 个波段**，保留 alpha 通道。

### 5.3 输出

```
imagery-out/
├── layer.json
└── {z}/{x}/{y}.jpg      # 或 .png，取决于 --format
```

- `--profile geodetic`：level 0 东西两块，`layer.json` 记 `projection=EPSG:4326`。
- `--profile mercator`：level 0 单块，`layer.json` 记 `projection=EPSG:3857`。
- **y 采用 XYZ / slippyMap 约定：自北向南编号**（y=0 在最北），`layer.json` 记 `"scheme": "slippyMap"`。与地形的 TMS 相反。

### 5.4 在 CesiumJS 中加载

瓦片 y 自北起算，正好契合 Cesium 影像瓦片的默认行序；按 `--profile` 选择对应的瓦片方案：

```js
// geodetic（EPSG:4326）
viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
  url: "http://<host>/imagery-out/{z}/{x}/{y}.jpg",
  tilingScheme: new Cesium.GeographicTilingScheme(),   // mercator 时改用 WebMercatorTilingScheme 或省略
  minimumLevel: 0,
  maximumLevel: 15,
}));
```

---

## 6. 重采样算法（两个工具通用）

`--resampling` 可选值：

`nearest`、`bilinear`、`cubic`、`cubicspline`、`average`（默认）、`mode`、`min`、`max`、`med`、`q1`、`q3`。

- 地形 / 连续数据推荐默认的 `average`；需要极值保真（如最大建筑高度）用 `max`/`min`。
- 分类 / 标签数据用 `nearest` 或 `mode`，避免插值产生不存在的新类别。

---

## 7. 关键差异对照

| 维度 | gis-terrain | gis-imagery |
|---|---|---|
| 输出格式 | `.terrain`（quantized-mesh-1.0，二进制） | `.jpg` / `.png` |
| **y 轴约定** | **TMS，自南**（`scheme: tms`） | **XYZ，自北**（`scheme: slippyMap`） |
| 瓦片方案 | 固定 geodetic(EPSG:4326) | 可选 geodetic / mercator |
| 默认 tile-size | 65（网格顶点数） | 256（像素） |
| tile-size 范围 | 5~256 | 16~2048 |
| nodata 处理 | 自动预填充（`--fill-distance`/`--no-fill`） | 不适用 |
| 断点续切 | 支持 `--resume` | 不支持 |
| 波段处理 | 取第一波段 | 前 3（jpeg）/ 4（png）波段 |

> ⚠️ 最易踩的坑：**两个工具的 y 轴方向相反**。拼接、二次发布或自写加载器时，务必以各自 `layer.json` 的 `scheme` 为准，不要假设一致。

---

## 8. 常见问题

**Q：运行时报「无法打开 / 缺少 DLL / 找不到 proj.db」？**
exe 未与运行时放在同一目录。请整体使用 `release/` 目录，勿单独拷贝 exe。

**Q：`--max-level` 不填，切出来的层级不够细？**
自动层级以源数据分辨率上限为准，若确需更细可显式指定 `--max-level`（会更慢、更占空间，且不增加真实细节）。

**Q：地形在 Cesium 里显示为黑色棋盘 / 空洞？**
多为源 DEM 的 nodata 未被正确识别，用 `--nodata <值>` 显式指定空洞哨兵值；空洞跨瓦片仍有轻微起伏时可增大 `--fill-distance`。

**Q：任务中断想接着切？**
`gis-terrain` 加 `--resume`，已存在的 `.terrain` 会被跳过，`layer.json` 仍会重新汇总。

**Q：想要带透明的影像瓦片？**
用 `--format png`（JPEG 无 alpha）。

---

## 9. 参数速查

```
gis-terrain -i <dem> -o <out> [--min-level 0] [--max-level 自动] [--tile-size 65]
            [--nodata v] [--resampling average] [--fill-distance 100] [--no-fill]
            [--resume] [--threads N] [--help]

gis-imagery -i <img> -o <out> [--min-level 0] [--max-level 自动] [--tile-size 256]
            [--format jpeg|png] [--quality 90] [--profile geodetic|mercator]
            [--resampling average] [--threads N] [--help]
```

---

## 10. 从源码构建（开发者）

面向需要自行编译 `gis-terrain.exe` / `gis-imagery.exe` 的开发者。工具链为 **MSYS2 UCRT64（MinGW-w64 GCC）+ CMake + Ninja + GDAL**，全部由 PowerShell 脚本一键完成；产物形态与 `gltfpack.exe` 相同——独立可执行文件 + 随附 GDAL 运行时。

### 10.1 前置条件

| 组件 | 说明 |
|---|---|
| Windows 10/11 x64 | — |
| 管理员 PowerShell | 用于通过 winget 安装 MSYS2 |
| 关闭 Smart App Control | SAC 会拦截 MSYS2 的未签名程序，导致 Bootstrap 失败；需先关闭 |
| CMake ≥ 3.16 | 脚本默认复用本机 `D:\ProgramFiles\cmake\bin\cmake.exe`；该路径不存在时改用 pacman 安装的 cmake |
| GDAL | 默认 pacman 预编译包（当前 3.13.2）；`-GdalFromSource` 可改为下载源码编译（约 1~2 小时） |

### 10.2 三步构建

**① `Bootstrap.ps1` —— 一次性安装工具链与 GDAL**

```powershell
.\Bootstrap.ps1
```

引导安装 MSYS2 → UCRT64 GCC 工具链 + Ninja → GDAL（pacman 预编译），最后校验 `gcc / ninja / cmake / gdal-config` 全部可用。**只需运行一次**。

| 参数 | 默认 | 说明 |
|---|---|---|
| `-Msys2Root` | `C:\msys64` | MSYS2 安装根目录 |
| `-CmakePath` | `D:\ProgramFiles\cmake\bin\cmake.exe` | 复用的本机 CMake；传空串则改用 pacman 的 cmake |
| `-GdalFromSource` | 关 | 改为下载 GDAL 源码编译（GDAL 的第三方依赖仍由 pacman 提供） |

**② `Build.ps1` —— CMake 配置 + 编译**

```powershell
.\Build.ps1                 # Release（默认）
.\Build.ps1 -BuildType Debug
.\Build.ps1 -Clean          # 先删除 build\ 再重新配置构建
```

在 UCRT64 环境中执行 `cmake -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=<类型>` 再 `--build build`，产物输出到 `Terrain\build\`。

| 参数 | 默认 | 说明 |
|---|---|---|
| `-Msys2Root` | `C:\msys64` | 同 Bootstrap |
| `-CmakePath` | `D:\ProgramFiles\cmake\bin\cmake.exe` | 同 Bootstrap；路径不存在则用环境内 cmake |
| `-BuildType` | `Release` | `Release` / `Debug` / `RelWithDebInfo` |
| `-Clean` | 关 | 构建前删除 `build\` 目录 |

编译目标：`giscore`（静态库）、`gis-terrain.exe`、`gis-imagery.exe`（交付物），以及内部测试工具 `gen-test-data.exe`、`terrain-info.exe`。

**③ `Publish.ps1` —— 打包绿色发布目录**

```powershell
.\Publish.ps1                            # 输出到 Terrain\release
.\Publish.ps1 -OutDir D:\dist\gis-tools
```

收集两个交付 exe + 递归分析出的全部 GDAL 运行时 DLL + `proj_data/`、`gdal_data/`，生成可整体拷贝分发的 `release\` 目录（结构见 §1）。exe 运行时的数据目录探测逻辑见 [dataset.cpp](../src/lib/dataset.cpp) 的 `GdalInit`。

| 参数 | 默认 | 说明 |
|---|---|---|
| `-Msys2Root` | `C:\msys64` | 同 Bootstrap |
| `-OutDir` | `<Terrain>\release` | 发布输出目录（会先清空重建） |

### 10.3 手动构建（不用 PS1 封装）

等价于 `Build.ps1` 的核心，需在 **MSYS2 UCRT64 终端**中执行（保证 `gdal-config`、`gcc`、`ninja` 在 PATH）：

```bash
cmake -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build
```

`CMakeLists.txt` 通过 bash 调用 `gdal-config --cflags/--libs` 取得 GDAL 的编译与链接参数，无需手写包含 / 库路径。

### 10.4 验证

```powershell
.\test\run-tests.ps1
```

生成合成 DEM / 影像 → 切片 → 用 `terrain-info` 解码回读校验（结构、高程精度、三角绕向、nodata 填充、影像瓦片）。

> ⚠️ 该脚本会清空并重建 `test\tmp\run-tests\`。**不要把真实输入数据放在 `test\tmp` 下**，请放到 tmp 之外（如 `Terrain\data\`）。

### 10.5 常见构建 / 运行问题

| 现象 | 原因与解决 |
|---|---|
| Bootstrap 报 MSYS2 程序被拦截 | Smart App Control 开启，先关闭再重试 |
| `build\*.exe` 直接运行报缺 DLL / 退出码 `0xC0000135` | build 下的 exe 依赖 UCRT64 的 GDAL DLL；把 `C:\msys64\ucrt64\bin` 加入 `PATH`，或直接使用 `Publish.ps1` 生成的 `release\` |
| 运行 `release` 的 exe 报 `Cannot find proj.db` | 数据目录探测必须在 GDAL/PROJ 初始化前完成（已在 `GdalInit` 中前置 `setupPortableDataDirs()` 并用 `OSRSetPROJSearchPaths` 覆盖缓存路径）；请确认用的是最新构建，或临时设置环境变量 `PROJ_DATA=<release>\proj_data` |
