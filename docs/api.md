# 接口文档

> 做前端的话建议先看 [`frontend-guide.md`](frontend-guide.md)：参数表单怎么渲染、进度怎么做、
> 错误怎么提示，那里是照着 UI 写的。本文是逐接口的字段参考。

- Base URL：`http://127.0.0.1:8787`
- 全部返回 `application/json; charset=utf-8`
- 配了 `DTOOL_API_KEY` 时，所有 `/api/**` 请求都要带 `x-api-key: <key>`（`/healthz` 除外；SSE 可用 `?apiKey=`）
- 成功：HTTP 2xx + 业务数据；失败：HTTP 4xx/5xx + `{"error":{"code","message","details?"},"requestId"}`
- 有 body 的请求要带 `content-type: application/json`；
  `cancel`/`retry`/`cleanup` 这类无 body 的 POST 带不带都行 —— 服务端把空 body 当作 `{}`
  （避免前端的共享 fetch 封装无条件加 `content-type` 时白挨一个 400）

## 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400 | 请求体/查询串不符合接口 schema（Fastify 校验） |
| `BAD_REQUEST` | 400 | 参数语义错误（如 `status` 取值非法） |
| `PARAMS_INVALID` | 400 | 工具参数校验没通过，`details` 是字段级错误 |
| `PARAMS_TOO_LARGE` | 413 | 参数体积超过 `task.maxParamsBytes`（大文件传路径，别传内容） |
| `UNAUTHORIZED` | 401 | 缺少/错误的 `x-api-key` |
| `NOT_FOUND` | 404 | 通用 404 |
| `TOOL_NOT_FOUND` | 404 | 工具不存在 |
| `TASK_NOT_FOUND` | 404 | 任务不存在 |
| `ARTIFACT_NOT_FOUND` | 404 | 产物不存在或路径越界 |
| `TOOL_DISABLED` | 409 | 工具被禁用 |
| `TASK_NOT_CANCELABLE` | 409 | 任务状态不允许取消（已结束） |
| `TASK_NOT_DELETABLE` | 409 | 任务还在排队/运行，先取消 |
| `CONFLICT` | 409 | 其它状态冲突（如重试一个正在运行的任务） |
| `RUNTIME_NOT_CONFIGURED` | 400 | 清单里的 runtime 没有对应配置 |
| `TOOL_CONFIG_INVALID` | 400 | 工具清单配置有问题（如 runtime=command 但没给 command） |
| `INTERNAL` | 500 | 服务端异常，看服务日志 |

任务里 `error.code` 还会出现这些**运行时错误码**：

| code | 含义 |
| --- | --- |
| `TASK_CANCELED` | 被取消 |
| `TASK_TIMEOUT` | 超时被强杀 |
| `TOOL_EXIT_NONZERO` | 进程非 0 退出 |
| `TOOL_ERROR` | 工具自己用 `{"type":"error"}` 上报（可自定义 code） |
| `COMMAND_NOT_FOUND` | 找不到可执行文件（多半是 runtime 命令没配好） |
| `SPAWN_FAILED` | 进程启动失败 |
| `SERVICE_RESTARTED` | 服务重启导致中断（可重试） |
| `SERVICE_STOPPED` | 服务正常停机导致中断 |

---

## 系统

### GET /healthz

```json
{ "status": "ok", "uptimeMs": 12345, "tools": 4, "running": 1, "queued": 2 }
```

### GET /api/v1/system/info

返回配置（API Key 已脱敏）、工具加载情况、队列水位、运行中的任务列表。

```bash
curl http://127.0.0.1:8787/api/v1/system/info
```

### GET /api/v1/system/runtimes

探测各运行时命令是否真的可用（默认结果缓存 60 秒）。

```json
{
  "items": [
    { "key": "python", "command": ["uv","run","python"], "available": true, "version": "Python 3.12.14", "error": null,
      "checkedAt": "2025-01-01T00:00:00.000Z" },
    { "key": "node", "command": ["node"], "available": true, "version": "v24.9.0", "error": null, "checkedAt": "..." }
  ],
  "hint": "python 默认走 uv：uv run python。..."
}
```

### GET /api/v1/system/tools/diagnostics

工具目录扫描结果。清单写错时看这里：

```json
{
  "loadedAt": "2025-01-01T00:00:00.000Z",
  "items": [
    { "level": "error", "file": "D:/tools/foo/tool.json", "toolId": "foo",
      "message": "清单格式不合法：/runtime 必须是字符串" },
    { "level": "warn", "file": "D:/tools/bar/tool.json", "toolId": "bar",
      "message": "ui.order 中的字段 \"rows\" 不在 params.properties 中" }
  ]
}
```

### POST /api/v1/system/tools/reload

重新扫描工具目录（改完 `tool.json` 不想重启时用；默认也会自动监听）。

```json
{ "loaded": 4, "errors": 0, "warnings": 0, "diagnostics": [] }
```

---

## 工具 / 参数

### GET /api/v1/tools

查询参数：`includeHidden`、`includeParams`、`enabled`、`category`、`tag`、`runtime`、`q`

```bash
curl "http://127.0.0.1:8787/api/v1/tools?category=示例&includeParams=true"
```

```json
{
  "items": [
    { "id": "demo-js-report", "name": "示例：报表生成（Node）", "version": "1.0.0",
      "description": "...", "category": "示例", "tags": ["demo","node","csv"], "owner": null,
      "runtime": "node", "enabled": true, "hidden": false,
      "concurrency": 2, "timeoutMs": 60000, "priority": null,
      "paramCount": 5, "requiredParams": ["inputPath"], "hasDocs": false }
  ],
  "total": 1,
  "loadedAt": "2025-01-01T00:00:00.000Z",
  "diagnostics": []
}
```

### GET /api/v1/tools/{toolId}

工具详情。`commandPreview` 是后端**实际会拼出来的命令行**（占位符形态），接 exe 时先看它最省事。

```bash
curl http://127.0.0.1:8787/api/v1/tools/gis-terrain
```

```jsonc
{
  "id": "gis-terrain", "name": "地形切片：DEM → Cesium quantized-mesh",
  "version": "1.0.0", "description": "...", "category": "地形 / 影像切片",
  "tags": ["terrain", "cesium", "dem", "gdal"], "owner": "DataProcessing/Terrain",
  "runtime": "exe", "enabled": true, "hidden": false,
  "concurrency": 1, "timeoutMs": 7200000, "priority": null,
  "paramCount": 10, "requiredParams": ["input"], "hasDocs": false,

  "params": { "type": "object", "properties": { "...": "原始 JSON Schema" } },
  "ui": { "order": ["input", "..."], "groups": [ "...": "" ] },
  "defaults": { "minLevel": 0, "tileSize": 65, "resampling": "average", "fillDistance": 100 },
  "example": { "input": "" },
  "output": { "resultFile": null, "collectArtifacts": false, "maxArtifacts": 200 },

  // 启动方式（排障用）
  "entry": "D:/repo/tools/gis-terrain/gis-terrain.exe",
  "command": null,
  "args": ["-i", "{params.input}", "-o", "{outputDir}/terrain", ["--max-level", "{params.maxLevel}"]],
  "passParamsArgs": false,
  "workdir": null,
  "envKeys": ["DTOOL_PROTOCOL", "PROJ_DATA", "GDAL_DATA"],
  "pathPrepend": ["{toolsDir}/_shared/gdal"],
  "encoding": "utf8",
  "manifestPath": "D:/repo/tools/gis-terrain/tool.json",
  "toolDir": "D:/repo/tools/gis-terrain",

  "commandPreview": ["D:/repo/tools/gis-terrain/gis-terrain.exe", "-i", "<input>",
                     "-o", "<taskDir>/output/terrain", "--min-level", "0", "--tile-size", "65"]
}
```

字段说明（前端常用的是上面那组，下面这组主要给排障/运维看）：

| 字段 | 说明 |
| --- | --- |
| `output.resultFile` | 工具会写的结构化结果文件名；`null` 表示结果只走事件上报 |
| `output.collectArtifacts` | 是否自动收集产物目录里的文件 |
| `output.maxArtifacts` | 自动收集的文件数上限；超过就退化成一条目录型产物 |
| `entry` / `command` / `args` | 启动方式（`args` 里保留占位符原文） |
| `passParamsArgs` | 是否自动追加 `--params <参数文件>` |
| `envKeys` | 注入的环境变量名（值不回显） |
| `pathPrepend` | 前置到 PATH 的运行时依赖目录 |
| `commandPreview` | 用「默认值 + 必填占位符」渲染出的实际命令行 |

### GET /api/v1/tools/{toolId}/params — 参数查询接口

给前端渲染表单用。`fields` 是按 `ui.order` 排好序的扁平字段描述，嵌套的原始结构保留在 `schema` 里。

```json
{
  "toolId": "demo-param-showcase",
  "name": "示例：参数能力展示",
  "enabled": true,
  "schema": { "...": "原始 JSON Schema（draft-07）" },
  "fields": [
    { "name": "name", "title": "任务名称", "description": "必填，2-50 个字符",
      "type": "string", "format": null, "widget": null, "unit": null,
      "required": true, "default": null, "enum": null, "enumNames": null,
      "minimum": null, "maximum": null, "minLength": 2, "maxLength": 50,
      "pattern": null, "rows": null, "hidden": false, "group": "基础信息",
      "schema": { "type": "string", "title": "任务名称" } },
    { "name": "scene", "title": "业务场景", "type": "string", "required": true,
      "enum": ["vector","raster","table"], "enumNames": ["矢量","栅格","表格"],
      "group": "基础信息" },
    // ↓ 文件类参数示例（来自 gis-terrain）：fileExtensions 供前端过滤，accept 可直接用
    { "name": "input", "title": "输入 DEM", "type": "string", "widget": "filePath",
      "required": true, "fileExtensions": [".tif", ".tiff", ".dem"],
      "accept": ".tif,.tiff,.dem", "group": "输入 / 输出", "schema": { "...": "原始 Schema" } }
  ],
  "groups": [{ "title": "基础信息", "fields": ["name","scene","algorithm","epsg"] }],
  "required": ["name","scene"],
  "defaults": { "algorithm": "buffer", "epsg": 4326, "tolerance": 0.5 },
  "example": { "name": "", "scene": "vector" },
  "timeoutMs": 1800000,
  "maxTimeoutMs": 86400000
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `type` | JSON Schema 基础类型：`string`/`integer`/`number`/`boolean`/`array`/`object` |
| `widget` | 建议控件：`filePath`、`dirPath`、`bbox`、`list`、`textarea`、`fieldset` 等，来自 `ui.widgets` 或 `x-widget` |
| `fileExtensions` | 文件类参数允许的后缀（小写、带点，如 `[".tif",".tiff"]`）；`null` = 不限。工具在 Schema 里用 `x-file-extensions` 声明 |
| `accept` | 上述后缀逗号拼接，可直接用于 `<input type="file" accept="...">`；`null` = 不限 |
| `unit` | 单位（`x-unit`），拼在输入框后面 |
| `required` | 是否必填 |
| `default` | 默认值（提交时后端会自动补，前端也可以直接填上） |
| `enum` / `enumNames` | 枚举值与展示文案（`x-enumNames`） |
| `group` | 所属分组标题（来自 `ui.groups`） |
| `hidden` | `x-hidden=true`，内部字段，前端可折叠或隐藏 |

### POST /api/v1/tools/{toolId}/params/validate

只校验、不提交。**总是返回 200**，用 `valid` 区分。

```bash
curl -X POST http://127.0.0.1:8787/api/v1/tools/demo-param-showcase/params/validate \
  -H "Content-Type: application/json" \
  -d '{"params":{"name":"x","scene":"bad"}}'
```

```json
{
  "valid": false,
  "issues": [
    { "path": "/scene", "message": "取值必须是以下之一：vector / raster / table",
      "keyword": "enum", "params": { "allowedValues": ["vector","raster","table"] } },
    { "path": "/name", "message": "长度不能少于 2", "keyword": "minLength", "params": { "limit": 2 } }
  ]
}
```

通过时：

```json
{ "valid": true, "params": { "name": "测试任务", "scene": "vector", "algorithm": "buffer", "epsg": 4326 } }
```

### GET /api/v1/tools/{toolId}/docs

返回工具目录里 `docs` 指向的 Markdown 原文（`text/markdown`）；没配就是 404。

---

## 任务

### POST /api/v1/tasks — 提交任务

```bash
curl -X POST http://127.0.0.1:8787/api/v1/tasks \
  -H "Content-Type: application/json" \
  -d '{
        "toolId": "demo-js-report",
        "params": { "inputPath": "D:/data/a.csv", "rows": 500 },
        "priority": 0,
        "timeoutMs": 60000,
        "createdBy": "web"
      }'
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `toolId` | 是 | 工具 ID |
| `params` | 否 | 工具参数，按该工具的 Schema 校验并自动补默认值 |
| `priority` | 否 | 优先级，越大越先调度（默认取工具清单里的 `priority`，再默认 0） |
| `timeoutMs` | 否 | 覆盖默认超时（下限 1000，上限 `task.maxTimeoutMs`） |
| `createdBy` | 否 | 提交人标识，仅做记录 |

返回 **201** + `Location: /api/v1/tasks/{id}`，body 是任务对象：

```json
{
  "id": "t_20250101123045_ab12cd",
  "toolId": "demo-js-report",
  "toolName": "示例：报表生成（Node）",
  "status": "queued",
  "priority": 0,
  "params": { "inputPath": "D:/data/a.csv", "rows": 500, "format": "csv", "title": "示例报表", "includeHeader": true },
  "progress": { "percent": null, "stage": null, "message": "任务已创建，等待调度",
                "current": null, "total": null, "updatedAt": "2025-01-01T04:30:45.000Z" },
  "result": null, "artifacts": [], "error": null,
  "exitCode": null, "pid": null, "attempt": 1, "parentTaskId": null, "createdBy": "web",
  "createdAt": "2025-01-01T04:30:45.000Z", "queuedAt": "...", "startedAt": null, "finishedAt": null,
  "updatedAt": "...", "durationMs": null, "elapsedMs": null, "artifactCount": 0,
  "workDir": "D:/repo/data/tasks/t_20250101123045_ab12cd", "timeoutMs": 60000, "cancelRequested": false
}
```

几点注意：

- 返回的 `status` 可能**直接就是 `running`**（并发额度没满时会被立刻调度），也可能是 `queued`，前端两种都要能渲染；
- `params` 是**校验并补完默认值之后**的最终参数（用户没填的项也会出现在这里）；
- `Location` 响应头是任务详情地址。

### GET /api/v1/tasks — 任务列表

| 查询参数 | 说明 |
| --- | --- |
| `status` | 逗号分隔，可选 `queued,running,succeeded,failed,canceled,timeout`；非法值 400 |
| `toolId` | 按工具过滤 |
| `keyword` | 在 id / 工具名 / 参数 JSON 里模糊匹配 |
| `createdFrom` / `createdTo` | ISO 时间范围 |
| `order` | `asc`/`desc`（按创建时间，默认 desc） |
| `page` / `pageSize` | 分页，`pageSize` 上限 200 |

```json
{ "items": [ { "id": "t_...", "status": "succeeded", "paramsPreview": "{\"inputPath\":\"D:/data/a.csv\"...}",
               "artifactCount": 1, "...": "同上（不含 params / result 全量，避免响应过大）" } ],
  "total": 42, "page": 1, "pageSize": 20, "totalPages": 3 }
```

### GET /api/v1/tasks/{taskId} — 任务详情

完整任务对象（同提交返回，另含 `result`、`artifacts`、`error`、`exitCode`、`durationMs`）。

### GET /api/v1/tasks/{taskId}/progress — 进度查询

```bash
curl "http://127.0.0.1:8787/api/v1/tasks/t_xxx/progress?history=true&historyLimit=200"
```

```json
{
  "taskId": "t_xxx", "toolId": "demo-js-report", "toolName": "示例：报表生成（Node）",
  "status": "running",
  "percent": 60, "stage": "生成数据", "message": "已生成 300/500 行",
  "current": 6, "total": 10, "progressUpdatedAt": "2025-01-01T04:31:00.000Z",
  "queuePosition": null, "queueLength": 0,
  "attempt": 1, "parentTaskId": null,
  "createdAt": "...", "queuedAt": "...", "startedAt": "...", "finishedAt": null,
  "elapsedMs": 15000, "durationMs": null,
  "error": null,
  "history": [ { "at": "...", "percent": 0, "stage": "准备", "message": null },
               { "at": "...", "percent": 60, "stage": "生成数据", "message": "已生成 300/500 行" } ]
}
```

说明：

- `percent` 可能是 `null`（工具没上报百分比），前端应显示"不确定进度"（转圈）而不是 0%；
- **`percent` 保证单调不回退**：多线程工具的上报顺序可能抖动，平台会把回退的值钳住，`stage`/`message` 仍按最新值更新；
- 排队中会带 `queuePosition`（1 表示下一个就是它）与 `queueLength`；
- `elapsedMs`：运行中=已运行时长，已结束=总耗时；
- 任务成功结束时后端会把 `percent` 补成 100，并保留工具最后上报的 `stage`/`message`；
- `history` 需要 `?history=true` 才返回（按时间升序），可用于画进度曲线；
- `historyLimit` 默认 200、上限 1000。

`history` 真实样本（`gis-terrain` 切到第 9 层）：

```jsonc
"history": [
  { "at": "2026-09-18T06:04:59.777Z", "percent": 94.44, "stage": "层级 9", "message": "4/9" },
  { "at": "2026-09-18T06:04:59.778Z", "percent": 95.56, "stage": "层级 9", "message": "5/9" },
  { "at": "2026-09-18T06:04:59.784Z", "percent": 100,   "stage": "层级 9", "message": "9/9" }
]
```

### GET /api/v1/tasks/{taskId}/events — 实时进度（SSE）

```bash
curl -N "http://127.0.0.1:8787/api/v1/tasks/t_xxx/events?logTail=50"
```

查询参数：`logTail`（0-500，连接时补发最近 N 条日志）、`follow`（false=只拿快照后断开）。

事件类型：`snapshot`（连接即发）、`status`、`progress`、`log`、`artifact`、`result`、`done`、`ping`（15 秒心跳注释）。

```
event: snapshot
data: {"taskId":"t_xxx","at":"...","data":{ ...完整任务对象... }}

event: progress
data: {"taskId":"t_xxx","at":"2025-01-01T04:31:00.000Z","data":{"percent":60,"stage":"生成数据","message":"...","current":6,"total":10,"updatedAt":"..."}}

event: log
data: {"taskId":"t_xxx","at":"2025-01-01T04:31:00.000Z","data":{"ts":"...","stream":"stdout","level":"info","msg":"已写入 ..."}}

event: done
data: {"taskId":"t_xxx","at":"...","data":{"status":"succeeded","finishedAt":"...","durationMs":15123,"error":null}}
```

任务已结束时：发 `snapshot`（+可选历史日志）后立刻发 `done` 并关闭连接。

### GET /api/v1/tasks/{taskId}/logs

| 参数 | 说明 |
| --- | --- |
| `tail` | 末尾 N 行（1-2000，默认 200） |
| `level` | `debug` / `info` / `warn` / `error` |
| `stream` | `stdout` / `stderr` / `system` |
| `keyword` | 内容包含（忽略大小写） |

```json
{
  "items": [
    { "ts": "2025-01-01T04:30:46.100Z", "stream": "system", "level": "info", "msg": "开始执行：node ... --params ..." },
    { "ts": "2025-01-01T04:30:46.150Z", "stream": "stdout", "level": "info", "msg": "输入路径：D:/data/a.csv" }
  ],
  "total": 12, "truncated": false, "fileSize": 2048
}
```

`total` 是**本次读取范围内**（最多 1MB 尾部）过滤后的条数，`truncated=true` 表示日志文件很大、只读了尾部。

### GET /api/v1/tasks/{taskId}/result

```json
{ "taskId": "t_xxx", "status": "succeeded",
  "result": { "rows": 500, "format": "csv", "...": "..." },
  "error": null, "finishedAt": "...", "durationMs": 15123 }
```

结果来源优先级：`<产物目录>/<output.resultFile>`（默认 `result.json`）→ 最后一条 `{"type":"result"}` 协议消息 → `null`。
**只在任务成功时读取**；失败任务的半成品请从产物接口取。

### GET /api/v1/tasks/{taskId}/artifacts

```json
{
  "items": [
    { "name": "report.csv", "relPath": "output/report.csv",
      "absolutePath": "D:\\repo\\data\\tasks\\t_xxx\\output\\report.csv",
      "kind": "file", "mime": "text/csv", "size": 12345, "fileCount": 1, "totalSize": 12345,
      "at": "2025-01-01T04:30:58.000Z", "declared": false, "exists": true,
      "downloadUrl": "/api/v1/tasks/t_xxx/artifacts/download/output/report.csv",
      "publishable": true,
      "note": "文件型产物：可直接下载，或发布成 URL" },
    { "name": "terrain", "relPath": "output/terrain",
      "absolutePath": "D:\\repo\\data\\tasks\\t_xxx\\output\\terrain",
      "kind": "directory", "mime": null, "size": 87234567, "fileCount": 246, "totalSize": 87234567,
      "at": "2025-01-01T04:35:00.000Z", "declared": true, "exists": true,
      "downloadUrl": null, "publishable": true,
      "note": "目录型产物（瓦片集等）：调用发布接口可把它代理成一个 URL 目录，供前端/Cesium 直接访问" }
  ],
  "total": 2
}
```

| 字段 | 说明 |
| --- | --- |
| `kind` | `file`=单文件（可下载）；`directory`=目录型产物（切片瓦片集等，**不提供下载**，用发布接口） |
| `absolutePath` | **服务端磁盘完整路径**：展示/复制路径、"打开所在文件夹"、运维定位都用它 |
| `relPath` | 相对任务目录的路径（下载、发布接口入参） |
| `fileCount` / `totalSize` | 目录型产物的文件数与总体积（登记时统计一次）；`truncated=true` 表示文件数超过统计上限，数值是下限 |
| `declared` | `true`=工具主动上报；`false`=任务结束后从产物目录自动收集 |
| `exists` | 文件/目录当前是否还在磁盘上 |
| `downloadUrl` | 单文件为下载地址（带 `?inline=1` 可在浏览器打开）；目录型为 `null` |
| `publishable` | 能否发布（路径合法且存在） |
| `note` | 给用户看的状态说明 |

> 任务详情 `GET /api/v1/tasks/{id}` 与 SSE `snapshot` 里的 `artifacts` 也是**同一套字段**。
>
> 产物类型的选择逻辑：**文件数 ≤ `output.maxArtifacts` 时逐文件登记；
> 超过上限（典型是切片产生上万瓦片）时自动退化成一条目录型产物**，避免任务记录被撑爆。

### GET /api/v1/tasks/{taskId}/artifacts/download/{相对任务目录的路径}

返回文件流。`Content-Disposition` 同时给了 `filename`（ASCII 兜底）和 `filename*=UTF-8''`（中文名）。
`?inline=1` 可在浏览器里直接打开（PDF、图片等）。路径越界一律 404。

### POST /api/v1/tasks/{taskId}/cancel

- 排队中：直接置为 `canceled`；
- 运行中：杀整个进程树（Windows `taskkill /T /F`，POSIX 进程组），状态由进程退出事件收敛为 `canceled`；
- 已结束：409 `TASK_NOT_CANCELABLE`。

返回更新后的任务对象（运行中时可能还是 `running`，稍后再查一次 /progress 或订阅 SSE 的 `done`）。

### POST /api/v1/tasks/{taskId}/retry

用原任务的工具与参数创建一个新任务，`attempt = 原attempt + 1`、`parentTaskId = 原任务`。
仅限已结束的任务，否则 409。返回 **201** + 新任务对象。

### DELETE /api/v1/tasks/{taskId}

删除任务记录与任务目录。运行中/排队中返回 409 `TASK_NOT_DELETABLE`。

```json
{ "taskId": "t_xxx", "removedFiles": true }
```

### POST /api/v1/tasks/cleanup

```bash
curl -X POST http://127.0.0.1:8787/api/v1/tasks/cleanup \
  -H "Content-Type: application/json" \
  -d '{"olderThanDays":7,"statuses":["succeeded","failed"],"dryRun":true}'
```

```json
{ "matched": 12, "removed": 0, "deletedIds": ["t_a","t_b"], "cutoff": "2024-12-25T00:00:00.000Z", "dryRun": true }
```

### GET /api/v1/tasks/stats

```json
{
  "total": 120, "queued": 2, "running": 3,
  "byStatus": { "queued": 2, "running": 3, "succeeded": 100, "failed": 10, "canceled": 4, "timeout": 1 },
  "byTool": [ { "toolId": "demo-js-report", "toolName": "示例：报表生成（Node）", "total": 60, "running": 1, "failed": 3 } ],
  "oldestQueuedAt": "2025-01-01T04:30:00.000Z",
  "last24h": { "succeeded": 12, "failed": 2, "canceled": 0, "timeout": 0 },
  "queue": { "running": 3, "maxConcurrent": 4, "runningByTool": { "demo-js-report": 1, "demo-long-task": 2 } },
  "running": [ { "taskId": "t_xxx", "toolId": "demo-js-report", "pid": 1234, "startedAt": "...", "elapsedMs": 5000 } ],
  "maxConcurrent": 4
}
```

---

## 打开文件夹（在服务端机器上）

### POST /api/v1/tasks/{taskId}/reveal

在**服务端所在机器**的文件管理器里打开该任务目录。

```jsonc
// 请求 body（可省略）
{ "dryRun": false }
```

### POST /api/v1/tasks/{taskId}/artifacts/reveal

在文件管理器里选中某个产物（文件 → 打开父目录并选中；目录 → 打开该目录）。
`relPath` 省略 = 打开任务目录本身；`dryRun: true` 只回显命令、不弹窗。

```jsonc
// 请求
{ "relPath": "output/terrain", "dryRun": false }

// 响应
{
  "ok": true, "dryRun": false,
  "path": "D:\\repo\\data\\tasks\\t_xxx\\output\\terrain",
  "kind": "directory",            // file | directory
  "supported": true,
  "command": ["explorer.exe", "D:\\repo\\data\\tasks\\t_xxx\\output\\terrain"],
  "note": null, "error": null
}
```

| 平台 | 文件 | 目录 |
| --- | --- | --- |
| Windows | `explorer.exe /select,<路径>` | `explorer.exe <路径>` |
| macOS | `open -R <路径>` | `open <路径>` |
| Linux | 退化为打开所在目录（`note` 里说明） | `xdg-open <路径>` |

- 路径越界（任务目录之外）→ 404 `ARTIFACT_NOT_FOUND`；
- 平台不支持 → 501 `REVEAL_UNSUPPORTED`；
- 它打开的是**服务端机器**的窗口：平台与浏览器同机时才有意义；服务端在远端或 Windows
  服务（Session 0）时应改用下面的发布接口。

---

## 产物发布（代理成 URL）

把任务产物（文件或目录）代理成一个 HTTP 地址，供前端 / Cesium / iframe 直接访问。

### POST /api/v1/publishes

```jsonc
// 请求
{
  "taskId": "t_20260918152211_16d85f",   // 必填
  "relPath": "output/terrain",            // 相对任务目录；省略 = 整个任务目录
  "slug": "terrain-demo",                 // 可选，自定义 URL 片段（不填则随机生成不可猜测的）
  "name": "地形切片预览",                  // 可选，展示名
  "ttlSeconds": 604800,                   // 可选，有效期（秒）；不填用服务端默认（null=永久）
  "createdBy": "web"                      // 可选
}

// 201 + Location: /api/v1/publishes/{id}
{
  "id": "p_7f3a...", "slug": "terrain-demo", "name": "地形切片预览",
  "taskId": "t_2026...", "relPath": "output/terrain",
  "absolutePath": "D:\\repo\\data\\tasks\\t_2026...\\output\\terrain",
  "kind": "directory", "fileCount": 246, "totalSize": 87234567, "truncated": false,
  "createdAt": "...", "createdBy": "web", "expiresAt": null,
  "hits": 0, "lastAccessedAt": null,
  "url": "/published/terrain-demo",
  "absoluteUrl": "http://127.0.0.1:8787/published/terrain-demo",
  "entryUrl": "http://127.0.0.1:8787/published/terrain-demo/",
  "expired": false,
  "statNote": null
}
```

失败：`409 CONFLICT`（slug 已占用）、`400 BAD_REQUEST`（路径越界）、
`403 PUBLISH_DISABLED`（服务端关了发布）、`404 ARTIFACT_NOT_FOUND`（路径不存在）。

> **发布没有文件数上限**：切片目录几万、几十万文件都能直接发布（访问是"按路径 stat 单个文件"，
> 和文件总数无关）。
> `fileCount` / `totalSize` 只是**统计值**，服务端同步遍历到 `publish.statFileLimit`（默认 5 万）
> 就停止，此时 `truncated: true`、`statNote` 会说明"这是下限"。
> 想要精确数字可以调大 `publish.statFileLimit`（遍历是同步的，约 13µs/文件，调大会增加发布请求耗时）。

### GET /api/v1/publishes

```json
{ "items": [ { "...": "同上" } ], "total": 1, "enabled": true }
```

### GET /api/v1/publishes/{publishId} · DELETE /api/v1/publishes/{publishId}

详情 / 取消发布（取消后 URL 立刻 404）。

```json
{ "id": "p_7f3a...", "slug": "terrain-demo" }
```

### POST /api/v1/publishes/cleanup

清理已过期的发布：`{ "removed": 3 }`

### GET /published/{slug}[/{子路径}]

静态代理，**不在 `/api` 下**，默认不校验 API Key（`publish.requireApiKey=true` 时才校验）。

| 请求 | 响应 |
| --- | --- |
| `/published/{slug}` 或 `/published/{slug}/`（目录型，或文件的父目录） | 目录清单 JSON |
| `/published/{slug}/{子路径}` | 文件内容 |

目录清单：

```json
{
  "type": "directory", "name": "terrain", "path": "/published/terrain-demo",
  "taskId": "t_2026...",
  "entries": [
    { "name": "layer.json", "kind": "file", "size": 1234, "mime": "application/json",
      "url": "/published/terrain-demo/layer.json" },
    { "name": "7", "kind": "directory", "size": null, "mime": null,
      "url": "/published/terrain-demo/7" }
  ],
  "total": 2, "truncated": false
}
```

文件响应头：`Content-Type`（按扩展名推断）、`Content-Length`、`ETag`、`Last-Modified`、
`Accept-Ranges: bytes`、`Content-Disposition`（默认 `inline`，`?download=1` 变 `attachment`）。
支持 `If-None-Match` → `304`，支持单段 `Range` → `206`（越界返回 `416`）。

路径穿越、过期发布、不存在的文件一律 404 `PUBLISH_NOT_FOUND`。
