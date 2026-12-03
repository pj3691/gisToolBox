# DTool Hub — 数据处理工具集成后端

把散落在各处的数据处理工具（**js / python / exe / 任意命令行**）统一注册成"任务"，对外提供三件事：

| 能力 | 接口 | 说明 |
| --- | --- | --- |
| **任务管理** | `POST/GET /api/v1/tasks`、取消、重试、删除、清理 | 提交、排队、并发控制、状态流转、历史查询 |
| **任务进度查询** | `GET /api/v1/tasks/{id}/progress`、`GET .../events`(SSE) | 百分比 / 阶段 / 消息 / 进度历史，支持实时推送与轮询 |
| **参数查询接口** | `GET /api/v1/tools/{id}/params` | 工具用 JSON 自己声明参数，后端转成前端可直接渲染的表单描述 |
| **产物与发布** | `GET .../artifacts`、`POST .../reveal`、`POST /api/v1/publishes` | 产物带**完整磁盘路径**、可**在资源管理器里打开**、可**发布成 URL**（切片目录给 Cesium 直接用） |

核心设计：**工具不需要改造成服务，只要按本项目定义的 JSON 格式"说话"**。

---

## 1. 快速开始

前置：**Node ≥ 22.5**（用到内置 `node:sqlite`）、**uv**（Python 工具默认走 `uv run python`，装 uv 后无需单独装 Python）。

```bash
npm install
npm run build
npm start                 # 默认 http://127.0.0.1:8787
```

开发模式（改代码自动重启）：

```bash
npm run dev               # tsx watch
npm run typecheck
npm run smoke             # 端到端测试：真起服务、真跑工具、真读接口（32 项）
npm run test:gis          # GIS 工具集成测试：真切片/真校验（12 项）
npm run tools:sync        # 从 DataProcessing 同步工具产物到 tools/（改了 C++ 之后跑）
```

跑一遍看看：

```bash
# 有哪些工具
curl http://127.0.0.1:8787/api/v1/tools

# 参数查询接口（前端表单就靠它）
curl http://127.0.0.1:8787/api/v1/tools/demo-js-report/params

# 提交任务
curl -X POST http://127.0.0.1:8787/api/v1/tasks -H "Content-Type: application/json" \
  -d '{"toolId":"demo-js-report","params":{"inputPath":"D:/data/a.csv","rows":500}}'

# 查进度
curl http://127.0.0.1:8787/api/v1/tasks/<taskId>/progress

# 实时进度（SSE）
curl -N http://127.0.0.1:8787/api/v1/tasks/<taskId>/events
```

---

## 2. 目录结构

```
config/            默认配置 + 本地覆盖（config/local.json，已 gitignore）
schema/            ★ 本项目定义的 JSON 格式（机器可读）
  tool-manifest.schema.json   工具清单 tool.json 的结构
  tool-protocol.schema.json   工具运行时上报 进度/日志/结果/产物 的结构
src/
  config.ts        配置加载：内置默认 < config/default.json < config/local.json < 环境变量 < 命令行
  registry/        工具注册中心：扫描工具目录、校验清单、编译参数 Schema、热重载
  core/
    task-store.ts    任务持久化（node:sqlite，免编译）
    task-queue.ts    调度：全局并发 + 单工具并发 + 优先级
    task-runner.ts   ★ 启动子进程、解析 JSONL 协议、进度/日志/产物/超时/取消
    command-builder.ts 命令与环境变量组装（占位符替换）
    process-killer.ts  进程树终止（Windows taskkill /T /F，POSIX 进程组）
    event-bus.ts     任务事件总线（喂给 SSE）
  services/        业务编排（提交/取消/重试/清理/进度视图/产物视图/发布）
  routes/          HTTP 接口
sdk/
  node/dtool-sdk.mjs    Node 工具 SDK
  python/dtool_sdk.py   Python 工具 SDK
tools/             工具目录：一个工具一个子目录，目录里必须有 tool.json（指定格式的清单）
  demo-js-report/      Node 示例：进度+日志+产物+结果
  demo-python-clean/   Python 示例（uv run python）
  demo-long-task/      长任务示例：用来验证实时进度/取消/超时/失败
  demo-param-showcase/ 参数能力大全（枚举/嵌套/数组/UI 分组）
  gis-terrain/         GIS：DEM → Cesium quantized-mesh 地形切片（exe 自包含）
  gis-imagery/         GIS：栅格 → XYZ 金字塔影像瓦片
  terrain-info/        GIS：地形瓦片校验 / 高程探测 / 导出 GeoTIFF
  optimize-model/      GIS：glTF/GLB 模型优化（gltfpack.exe + 适配脚本，42 个参数）
  model-to-3dtiles/    GIS：模型 → 3D Tiles 1.1 瓦片集（自研切片器：kd 切分 + LOD 简化）
  _shared/gdal/        上面三个 GIS 工具共享的 GDAL 运行时（DLL + proj_data + gdal_data）
  _templates/exe-tool/ exe 接入模板（把 tool.json.template 改名即生效）
DataProcessing/    工具源码库（原先与平台同级，现移入平台根目录；源码入库，构建与测试产物不入库）
  Terrain/          C++：gis-terrain / gis-imagery / terrain-info（CMake + MSYS2 UCRT64）
  Model/            gltfpack 与其封装脚本
  RefSourceCode/    第三方参考源码（cesium-terrain-builder，自带 .git）
scripts/sync-tools.ps1 从 DataProcessing 同步工具产物到 tools/（npm run tools:sync）
data/              运行数据（gitignore）：tasks/<taskId>/ 与 dtool.db
test/smoke.mjs     端到端测试
docs/              接口文档、前端接入指南、协议文档、接工具指南、GIS 工具接入记录
  api.md                 逐接口字段参考
  frontend-guide.md      ★ 前端接入指南（参数表单/进度/错误处理/坑清单）
  tool-protocol.md       工具清单与运行时通信协议（本项目定义的 JSON 格式）
  adding-a-tool.md       如何接一个新工具
  gis-tools-integration.md  DataProcessing 里的 GIS 工具接入记录（含 C++ 改动清单）
  3dtiles-ecosystem.md   3D Tiles 开源生态调研与接入记录（含实测版本与坑）
```

---

## 3. 数据流

```
前端 ──POST /api/v1/tasks──► TaskService ──校验参数(ajv)──► TaskStore(SQLite, status=queued)
                                  │                              ▲
                                  └──► TaskQueue.pump() ─────────┘ 取优先级最高的排队任务
                                            │ 受 maxConcurrent / concurrency 限制
                                            ▼
                                     TaskRunner.start()
                        ┌────────────────────┴─────────────────────┐
                        │ 建任务目录，写 params.json                │
                        │ spawn(命令, cwd=工具目录, env=DTOOL_*)    │
                        └────────────────────┬─────────────────────┘
                                             ▼
                                     工具进程 (js/python/exe)
                            stdout 逐行 JSON: progress/log/result/artifact/error
                                             │
                        ┌────────────────────┴─────────────────────┐
                        │ 解析 JSONL → 更新进度、写日志、登记产物    │
                        │ 落库 + EventBus 广播 ──► SSE /events      │
                        └────────────────────┬─────────────────────┘
                                             ▼
                              进程退出 → 判定 succeeded/failed/timeout/canceled
                                             │
                                    TaskQueue 释放并发额度，继续调度
```

要点：

- **任务状态以数据库为准**，队列只是"当前占用几路并发"的内存视图，所以重启不会丢队列语义；
- 服务重启时，上次残留的 `queued/running` 任务会被标记为 `failed`（错误码 `SERVICE_RESTARTED`），用户可调重试接口重新执行；
- 工具进程与后端通过**任务目录**交换数据，后端不做任何业务数据处理，只做编排。

---

## 4. 核心概念

### 4.1 工具清单 `tools/<工具>/tool.json`

每个工具一个目录，里面的 `tool.json` 描述"怎么启动我、需要什么参数"：

```json
{
  "id": "csv-report",
  "name": "报表生成",
  "runtime": "node",
  "entry": "main.mjs",
  "concurrency": 2,
  "timeoutMs": 60000,
  "params": {
    "type": "object",
    "required": ["inputPath"],
    "additionalProperties": false,
    "properties": {
      "inputPath": { "type": "string", "title": "输入文件", "x-widget": "filePath" },
      "rows": { "type": "integer", "title": "行数", "default": 1000, "minimum": 1 }
    }
  },
  "ui": {
    "order": ["inputPath", "rows"],
    "groups": [{ "title": "数据源", "fields": ["inputPath", "rows"] }]
  }
}
```

完整字段见 [`schema/tool-manifest.schema.json`](schema/tool-manifest.schema.json)；改完无需重启（默认监听工具目录自动重载，也可 `POST /api/v1/system/tools/reload`）。

### 4.2 运行时通信协议（工具 → 后端）

工具往 **stdout 打一行一个 JSON** 即可上报进度（也可加 `#dtool: ` 前缀标记，其余输出行会被当普通日志收集）：

```jsonl
{"type":"progress","percent":10,"stage":"读取数据","message":"共 12000 条"}
{"type":"progress","current":5500,"total":10000,"stage":"计算"}
{"type":"log","level":"warn","message":"发现 3 条空记录"}
{"type":"artifact","path":"result.csv","name":"清洗结果"}
{"type":"result","data":{"rows":10000}}
{"type":"error","code":"E_NO_DISK","message":"磁盘空间不足"}
```

不想改造老工具也没问题：协议行之外的输出全部当日志存下来，结果写 `<产物目录>/result.json`、产物丢进 `<产物目录>` 会被自动登记。

### 4.3 任务目录与注入的环境变量

每个任务一个目录 `data/tasks/<taskId>/`：

```
params.json             后端校验并补默认值后的参数
manifest.snapshot.json  本次运行用的工具清单快照（复现问题用）
task.log                日志（JSONL：{ts,stream,level,msg}）
output/                 ★ 约定产物目录，里面的文件自动登记为产物
```

工具进程一定会拿到这些变量，连命令行都不用解析：

| 变量 | 含义 |
| --- | --- |
| `DTOOL_PARAMS_FILE` | 参数文件绝对路径 |
| `DTOOL_OUTPUT_DIR` | 产物目录 |
| `DTOOL_TASK_DIR` / `DTOOL_TASK_ID` / `DTOOL_TOOL_ID` | 任务目录与 ID |
| `DTOOL_RESULT_FILE` | 结果文件路径（默认 `<output>/result.json`） |
| `DTOOL_SDK_PY` / `DTOOL_SDK_NODE` | 本仓库 SDK 路径，工具可直接 import |

### 4.4 任务状态机

```
queued ──► running ──┬──► succeeded   退出码 0 且工具未上报 error
   │                 ├──► failed      非 0 退出 / 工具上报 error / 启动失败
   │                 ├──► timeout     超过 timeoutMs 被强制终止
   └──► canceled ◄───┘               取消（排队中直接取消，运行中杀进程树）
```

---

## 5. 接口总览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 健康检查（不校验 API Key） |
| GET | `/api/v1/tools` | 工具列表（含加载诊断） |
| GET | `/api/v1/tools/{toolId}` | 工具详情（含 `commandPreview`：后端实际拼出的命令） |
| GET | `/api/v1/tools/{toolId}/params` | **参数查询接口**：Schema + 表单字段 + 默认值 + 示例 |
| POST | `/api/v1/tools/{toolId}/params/validate` | 只校验参数不提交 |
| GET | `/api/v1/tools/{toolId}/docs` | 工具自带的 Markdown 说明 |
| POST | `/api/v1/tasks` | **创建任务** |
| GET | `/api/v1/tasks` | 任务列表（状态/工具/关键字/时间过滤 + 分页） |
| GET | `/api/v1/tasks/stats` | 统计（按状态、按工具、队列水位） |
| GET | `/api/v1/tasks/{taskId}` | 任务详情（含参数、结果、产物、错误） |
| GET | `/api/v1/tasks/{taskId}/progress` | **进度查询**（`?history=true` 带进度曲线数据） |
| GET | `/api/v1/tasks/{taskId}/events` | **实时进度（SSE）**：snapshot/status/progress/log/artifact/done |
| GET | `/api/v1/tasks/{taskId}/logs` | 日志 tail（可按 level/stream/关键字过滤） |
| GET | `/api/v1/tasks/{taskId}/logs/download` | 下载原始日志 |
| GET | `/api/v1/tasks/{taskId}/result` | 结构化结果 |
| GET | `/api/v1/tasks/{taskId}/artifacts` | 产物列表（完整路径 / 下载地址 / 是否可发布） |
| GET | `/api/v1/tasks/{taskId}/artifacts/download/*` | 下载产物（防路径穿越） |
| POST | `/api/v1/tasks/{taskId}/reveal` | 在服务端机器的文件管理器里打开任务目录 |
| POST | `/api/v1/tasks/{taskId}/artifacts/reveal` | 在文件管理器里选中产物（`dryRun` 只回显命令） |
| POST | `/api/v1/publishes` | **发布产物**：把文件/目录代理成 URL |
| GET | `/api/v1/publishes` | 已发布列表（含访问次数、有效期） |
| DELETE | `/api/v1/publishes/{publishId}` | 取消发布（URL 立刻失效） |
| GET | `/published/{slug}/…` | **发布内容的静态代理**（切片目录可直接给 Cesium 用） |
| POST | `/api/v1/tasks/{taskId}/cancel` | 取消 |
| POST | `/api/v1/tasks/{taskId}/retry` | 重试（复用参数，生成新任务，记录父子关系） |
| DELETE | `/api/v1/tasks/{taskId}` | 删除任务（记录 + 目录，运行中拒绝） |
| POST | `/api/v1/tasks/cleanup` | 批量清理历史任务（支持 dryRun） |
| GET | `/api/v1/system/info` | 配置、队列、存储、运行中任务 |
| GET | `/api/v1/system/runtimes` | 运行时探测（python/node 命令是否可用，排障用） |
| GET | `/api/v1/system/tools/diagnostics` | 工具清单校验结果 |
| POST | `/api/v1/system/tools/reload` | 重新扫描工具目录 |

详细请求/响应示例见 [`docs/api.md`](docs/api.md)。

**统一错误响应**（HTTP 状态码 + 业务错误码）：

```json
{ "error": { "code": "PARAMS_INVALID", "message": "参数校验未通过",
  "details": [{ "path": "/rows", "message": "不能大于 200000", "keyword": "maximum" }] },
  "requestId": "req-1" }
```

`details` 是字段级错误，前端可直接标红对应表单项。

---

## 6. 前端怎么接

> 完整的前端接入指南（表单渲染、进度展示、错误映射、坑清单、可直接复制的 TS 类型）见
> [`docs/frontend-guide.md`](docs/frontend-guide.md)。下面是最核心的两段。

### 参数表单：一次请求搞定

`GET /api/v1/tools/{id}/params` 返回的是**已经加工过的表单描述**，不用前端自己递归解析 JSON Schema：

```json
{
  "schema": { "...": "原始 JSON Schema（想自己渲染时用）" },
  "fields": [
    { "name": "inputPath", "title": "输入文件", "type": "string", "widget": "filePath",
      "required": true, "default": null, "enum": null, "minLength": 1, "group": "数据源" },
    { "name": "rows", "title": "行数", "type": "integer", "required": false, "default": 1000,
      "minimum": 1, "maximum": 200000, "unit": "行", "group": "数据源" }
  ],
  "groups": [{ "title": "数据源", "fields": ["inputPath", "rows"] }],
  "required": ["inputPath"],
  "defaults": { "rows": 1000 },
  "example": { "inputPath": "" }
}
```

支持的 UI 扩展键（写在参数 Schema 里或 `ui.widgets` 里）：
`x-widget` / `x-unit` / `x-rows` / `x-hidden` / `x-order` / `x-enumNames`，
`ui.order`（渲染顺序）、`ui.groups`（分组）、`ui.widgets`（控件类型）。

提交前可以先调 `POST /api/v1/tools/{id}/params/validate` 做一次预校验（总是返回 200，看 `valid` 字段）。

### 进度刷新：两种都支持

```js
// 1) 轮询：简单可靠，适合列表页
const timer = setInterval(async () => {
  const p = await fetch(`/api/v1/tasks/${id}/progress`).then(r => r.json());
  if (['succeeded', 'failed', 'canceled', 'timeout'].includes(p.status)) clearInterval(timer);
  render(p.percent, p.stage, p.message, p.status);
}, 1000);

// 2) SSE：实时推送进度与日志，适合详情页
const es = new EventSource(`/api/v1/tasks/${id}/events?logTail=50`);
es.addEventListener('snapshot', e => renderTask(JSON.parse(e.data).data));
es.addEventListener('progress', e => render(JSON.parse(e.data).data));
es.addEventListener('log', e => appendLog(JSON.parse(e.data).data));
es.addEventListener('done', e => { es.close(); refresh(); });
```

> 所有 SSE 事件的 data 都是统一信封：`{ taskId, at, data }`。
> 如果服务端配了 API Key，EventSource 不能自定义请求头，用 `?apiKey=xxx` 传。

---

## 7. 配置

优先级：内置默认值 < `config/default.json` < `config/local.json` < 环境变量 < 命令行参数。

| 配置项 | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `server.host` / `server.port` | `DTOOL_HOST` / `DTOOL_PORT` | `127.0.0.1:8787` | 对外服务要改 `0.0.0.0` |
| `server.apiKey` | `DTOOL_API_KEY` | 空（不校验） | 设置后所有接口需 `x-api-key` |
| `server.cors.origins` | `DTOOL_CORS_ORIGINS` | `*` | 逗号分隔 |
| `paths.toolsDir` | `DTOOL_TOOLS_DIR` | `./tools` | 相对路径基于项目根目录 |
| `paths.dataDir` | `DTOOL_DATA_DIR` | `./data` | 任务目录与 SQLite 都在这 |
| `queue.maxConcurrent` | `DTOOL_MAX_CONCURRENT` | 4 | 全局同时运行的任务数 |
| `queue.defaultToolConcurrency` | `DTOOL_DEFAULT_TOOL_CONCURRENCY` | 2 | 单工具默认并发（可被清单 `concurrency` 覆盖） |
| `task.defaultTimeoutMs` | `DTOOL_DEFAULT_TIMEOUT_MS` | 30 分钟 | 单任务默认超时 |
| `task.maxLogFileBytes` | — | 20 MB | 落盘日志上限，超出后 SSE 仍实时可看 |
| `publish.enabled` | `DTOOL_PUBLISH_ENABLED` | true | 是否允许发布产物为 URL |
| `publish.defaultTtlSeconds` | `DTOOL_PUBLISH_TTL_SECONDS` | 空（永久） | 发布默认有效期（秒） |
| `publish.requireApiKey` | `DTOOL_PUBLISH_REQUIRE_API_KEY` | false | 静态发布路由是否也校验 API Key |
| `publish.statFileLimit` | `DTOOL_PUBLISH_STAT_FILE_LIMIT` | 50000 | 发布时**统计**文件数的上限（不是发布数量限制）；超过只把数字标成下限 |
| `runtimes.python.command` | `DTOOL_PYTHON` | `uv run python` | 可改成 `python` / `py -3` |
| `logging.level` | `DTOOL_LOG_LEVEL` | `info` | pino 日志级别 |
| `registry.watch` | `DTOOL_WATCH_TOOLS` | true | 工具目录热重载 |

命令行：`--port` `--host` `--tools-dir` `--data-dir` `--log-level` `--max-concurrent` `--no-watch`。

---

## 8. 接入自己的工具

三种方式，详见 [`docs/adding-a-tool.md`](docs/adding-a-tool.md)：

- **Python**：`runtime: "python"`，默认命令 `uv run python -u main.py --params <file>`；工具目录里放 `pyproject.toml` / `requirements.txt`，uv 会自己装依赖，也可以 `"command": ["uv","run","--with","pandas","python"]` 临时带包。
- **Node**：`runtime: "node"`，`node main.mjs --params <file>`。
- **exe**：`runtime: "exe"`，直接启动二进制（参数用 `args` 里的 `{params.x}` 映射到命令行，中文 Windows 记得 `"encoding": "gbk"`）。模板见 `tools/_templates/exe-tool/`。
- **任意命令行**：`runtime: "command"` + `"command": ["D:/bin/tool.exe","--flag"]`。

### 参数怎么传给工具

| 方式 | 适用 | 写法 |
| --- | --- | --- |
| `--params <参数文件>`（默认） | 配合 SDK 的新工具 | 平台自动追加，工具里 `ctx.params` 读取 |
| 环境变量 | exe / 任何语言 | `DTOOL_PARAMS_FILE`、`DTOOL_OUTPUT_DIR`… |
| **映射到命令行** | 既有 CLI 工具 | `"args": ["-i", "{params.input}", ["--max-level", "{params.maxLevel}"]]` |

```jsonc
"args": [
  "-i", "{params.input}",                    // 必填参数直接展开
  "-o", "{outputDir}/terrain",
  ["--max-level", "{params.maxLevel}"],      // ← 数组 = 可选参数组：没填则整组不传
  ["--resume", "{params.resume}"]            // ← 布尔开关：true → --resume
],
"passParamsArgs": false
```

`{params.字段名}` 支持点号取嵌套（`{params.advanced.retry}`）。
**可选参数一定要写成数组**，否则参数缺省时会留下一个没有取值的悬空开关（清单加载时会对这种写法告警）。

最短路径：复制一个 demo 工具目录 → 改 `tool.json` → `POST /api/v1/system/tools/reload` → 调 `/params` 确认渲染 → 提交任务。

## 9. 运维

- **日志**：服务日志是 pino JSON（stdout）；任务日志在 `data/tasks/<id>/task.log`，按行 JSON，`GET .../logs` 查 tail，`.../logs/download` 下全量。
- **清理**：`POST /api/v1/tasks/cleanup {"olderThanDays":7,"dryRun":true}` 先看会删多少；生产环境可以挂个定时任务。
- **排障顺序**：`GET /api/v1/system/runtimes`（命令是否可用）→ `GET /api/v1/system/tools/diagnostics`（清单是否合法）→ `GET /api/v1/tools/{id}`（看 `commandPreview`）→ 任务日志。
- **备份**：整个 `data/` 目录拷走即可（SQLite + 任务目录）。

## 10. 已知边界

- 存储用的是 Node 内置 `node:sqlite`（同步 API，主线程）。任务量在几万条量级没问题；如果要做几十万条以上的复杂统计，建议换 PostgreSQL——存储层已封装在 `TaskStore` 里，替换只影响一个文件。
- 后端自身不做数据处理，只做编排；需要后端内计算时用 `worker_threads` 或（更推荐）把它做成一个工具。
- 服务重启时正在跑的任务会被中断并标记失败，不做自动续跑（数据处理往往不幂等），请用重试接口。
