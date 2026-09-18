# 前端接入指南

面向做这个平台前端的人。所有接口的真实响应都在 [`api.md`](api.md) 里有完整参考，
本文讲**怎么把它拼成页面**：参数表单怎么渲染、进度怎么做、错误怎么提示、有哪些坑。

- Base URL：开发环境 `http://127.0.0.1:8787`
- 全部 JSON（`charset=utf-8`），时间都是 **ISO 8601 UTC 字符串**（前端自己转本地时区）
- 配了 `DTOOL_API_KEY` 时，所有 `/api/**` 请求要带 `x-api-key` 头；
  **SSE 的 `EventSource` 不能自定义请求头，用 `?apiKey=xxx`**
- 成功：`2xx` + 业务数据；失败：`4xx/5xx` + `{"error":{"code","message","details?"},"requestId"}`

---

## 1. 三个页面 → 六个接口

```
① 工具列表页
   GET /api/v1/tools                       工具卡片列表（含 category/tags/参数个数）
② 新建任务页（选中某个工具后）
   GET /api/v1/tools/{id}/params           参数 Schema + 表单字段描述 + 默认值
   POST /api/v1/tools/{id}/params/validate 提交前预校验（可选）
   POST /api/v1/tasks                      提交任务 → 拿 taskId
③ 任务详情页 / 任务列表页
   GET /api/v1/tasks?status=&page=         任务列表（分页/过滤）
   GET /api/v1/tasks/{id}/progress         进度查询（轮询）
   GET /api/v1/tasks/{id}/events           实时进度（SSE，推荐详情页用）
   GET /api/v1/tasks/{id}                  任务详情（参数/结果/产物/错误）
   GET /api/v1/tasks/{id}/logs             日志（tail + 过滤）
   GET /api/v1/tasks/{id}/artifacts        产物列表（完整路径/下载地址/是否可发布）
   POST /api/v1/tasks/{id}/artifacts/reveal   在（服务端机器的）文件管理器里选中产物  §5.3
   POST /api/v1/publishes                     发布产物 → 拿到可访问的 URL         §5.4
   GET  /api/v1/publishes                     已发布列表；DELETE /{id} 取消发布
   POST /api/v1/tasks/{id}/cancel|retry    取消 / 重试
   DELETE /api/v1/tasks/{id}               删除（仅已结束的任务）
```

---

## 2. TypeScript 类型（可直接复制到项目里）

```ts
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timeout';

/** 终态：可以删除 / 重试 */
export const FINAL_STATUSES: TaskStatus[] = ['succeeded', 'failed', 'canceled', 'timeout'];

export interface TaskProgress {
  /** 0-100；null = 工具没上报百分比，前端显示"不确定进度"（转圈）而不是 0% */
  percent: number | null;
  /** 阶段名，如「层级 9」「清洗」「压缩中」 */
  stage: string | null;
  /** 一句话说明，如「9/9」「已生成 300/500 行」 */
  message: string | null;
  current: number | null;
  total: number | null;
  updatedAt: string | null;
}

export interface TaskError {
  code: string;      // 业务错误码，见 §7
  message: string;   // 可直接展示
  detail?: string | null; // 工具原始输出（stderr 尾部等），放折叠面板里
}

export interface Artifact {
  name: string;
  relPath: string;             // 相对任务目录，下载/发布接口用
  /** 服务端磁盘上的完整路径：用于"打开所在文件夹"、复制路径 */
  absolutePath: string;
  kind: 'file' | 'directory';  // directory = 瓦片集这类目录型产物
  mime: string | null;
  size: number | null;
  fileCount: number | null;    // 目录型：文件数
  totalSize: number | null;    // 目录型：总体积
  truncated?: boolean;         // 文件太多时统计被截断，数字是下限
  at: string;
  declared: boolean;           // true=工具主动上报，false=结束后自动登记
  exists: boolean;             // 文件/目录现在还在不在
  downloadUrl: string | null;  // 目录型为 null
  /** 是否可以发布（路径合法且存在） */
  publishable: boolean;
  /** 给用户看的说明，如"目录型产物：可用发布接口代理成 URL 目录" */
  note: string;
}

/** 发布记录：产物被代理成 HTTP 地址后的形态 */
export interface Publish {
  id: string;
  slug: string;                // URL 片段：/published/{slug}/...
  name: string | null;
  taskId: string | null;
  relPath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  fileCount: number;
  totalSize: number;
  /** 文件数超过服务端统计上限：fileCount/totalSize 是**下限**（不影响发布与访问） */
  truncated: boolean;
  /** 截断说明文案（未截断时为 null），可直接展示给用户 */
  statNote: string | null;
  createdAt: string;
  createdBy: string | null;
  expiresAt: string | null;    // null = 永久
  hits: number;                // 访问次数（5 秒节流，非精确计数）
  lastAccessedAt: string | null;
  url: string;                 // 相对地址：/published/{slug}
  absoluteUrl: string;         // 绝对地址：http://host/published/{slug}
  entryUrl: string;            // 入口地址：文件=自身，目录=目录清单
  expired: boolean;
}

export interface Task {
  id: string;                  // t_20260918140459_6b49c1
  toolId: string;
  toolName: string;
  status: TaskStatus;
  priority: number;
  params: Record<string, unknown>;
  progress: TaskProgress;
  result: unknown | null;      // 工具返回的结构化结果，形状由工具决定
  artifacts: Artifact[];
  error: TaskError | null;
  exitCode: number | null;
  pid: number | null;
  attempt: number;             // 重试次数，首次为 1
  parentTaskId: string | null; // 重试来源任务
  createdBy: string | null;
  createdAt: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  elapsedMs: number | null;    // 运行中=已运行时长，结束=总耗时
  workDir: string;             // 服务端本地路径，一般不用展示
  timeoutMs: number | null;
  cancelRequested: boolean;
  artifactCount: number;
}

/** 参数查询接口（/tools/{id}/params）返回的表单字段描述 */
export interface FormField {
  name: string;
  title: string;
  description: string | null;
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object' | null;
  format: string | null;
  widget: string | null;          // filePath|dirPath|bbox|list|textarea|fieldset…
  unit: string | null;
  required: boolean;
  default: unknown;
  enum: unknown[] | null;
  enumNames: string[] | null;     // 与 enum 一一对应的展示文案
  minimum: number | null;
  maximum: number | null;
  minLength: number | null;
  maxLength: number | null;
  pattern: string | null;
  rows: number | null;            // 文本域行数
  hidden: boolean;                // 内部字段，可折叠
  group: string | null;           // 所属分组标题
  /** 文件类参数允许的后缀（小写、带点）；null = 不限 */
  fileExtensions: string[] | null;
  /** 可直接给 <input type="file" accept="...">；null = 不限 */
  accept: string | null;
  /** 该字段的原始 JSON Schema（嵌套对象/数组字段的渲染用它） */
  schema: Record<string, unknown>;
}

export interface ToolParams {
  toolId: string;
  name: string;
  version: string | null;
  description: string | null;
  enabled: boolean;
  schema: Record<string, unknown>;
  ui: {
    order?: string[];
    groups?: Array<{ title: string; description?: string; fields?: string[] }>;
    widgets?: Record<string, string>;
  };
  fields: FormField[];
  groups: Array<{ title: string; description?: string; fields?: string[] }>;
  required: string[];
  defaults: Record<string, unknown>;
  example: unknown;
  timeoutMs: number;
  maxTimeoutMs: number;
}

/** 参数校验失败时的字段级错误（PARAMS_INVALID 的 details / validate 接口的 issues） */
export interface ParamIssue {
  path: string;      // JSON Pointer：/input、/advanced/retry；'/' 表示整体
  message: string;
  keyword?: string;  // required | type | enum | maximum | x-file-extensions …
  params?: Record<string, unknown>;
}

/** 进度查询接口的返回（详情页轮询用这个，比整个任务对象轻） */
export interface ProgressView {
  taskId: string;
  toolId: string;
  toolName: string;
  status: TaskStatus;
  percent: number | null;
  stage: string | null;
  message: string | null;
  current: number | null;
  total: number | null;
  progressUpdatedAt: string | null;
  queuePosition: number | null;  // 排队中：第几个（1 = 下一个就跑）
  queueLength: number;           // 当前排队总数
  attempt: number;
  parentTaskId: string | null;
  createdAt: string;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  durationMs: number | null;
  error: TaskError | null;
  history?: Array<{ at: string; percent: number | null; stage: string | null; message: string | null }>;
}

export interface LogItem {
  ts: string;
  stream: 'stdout' | 'stderr' | 'system';
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
}

export interface ApiError {
  error: { code: string; message: string; details?: unknown };
  requestId: string;
}
```

---

## 3. 参数表单：一次请求就能渲染完

`GET /api/v1/tools/{id}/params` 返回的是**加工好的表单描述**，不需要前端递归解析 JSON Schema：

```jsonc
{
  "toolId": "gis-terrain",
  "name": "地形切片：DEM → Cesium quantized-mesh",
  "enabled": true,
  "fields": [
    {
      "name": "input",                       // 提交时的 key
      "title": "输入 DEM",                    // 标签
      "description": "单波段高程栅格（GeoTIFF 等 GDAL 支持格式），取第一波段作为高程",
      "type": "string",                      // string|integer|number|boolean|array|object
      "format": null,                        // JSON Schema format，如 date/date-time
      "widget": "filePath",                  // 建议控件（见下表）
      "unit": null,                          // 单位后缀，如 "行" "秒" "像素"
      "required": true,
      "default": null,
      "enum": null, "enumNames": null,       // 有 enum 就用下拉/单选
      "minimum": null, "maximum": null,       // number/integer 的范围
      "minLength": 1, "maxLength": null,      // string 长度
      "pattern": null,
      "rows": null,                          // 文本域行数（x-rows）
      "hidden": false,                       // true = 内部字段，可折叠或隐藏
      "group": "输入 / 输出",                 // 所属分组（来自 ui.groups）
      "fileExtensions": [".tif", ".tiff"],   // 文件类参数：允许的后缀（小写带点）；null = 不限
      "accept": ".tif,.tiff",                // 可直接给 <input type="file" accept="...">
      "schema": { "...": "该字段的原始 JSON Schema（要做高级渲染时用）" }
    }
    // ...
  ],
  "groups": [{ "title": "输入 / 输出", "fields": ["input"] }],
  "required": ["input"],
  "defaults": { "minLevel": 0, "tileSize": 65, "resampling": "average", "fillDistance": 100, "noFill": false, "resume": false },
  "example": { "input": "" },
  "timeoutMs": 7200000,
  "maxTimeoutMs": 86400000
}
```

### 3.1 字段 → 控件

| 条件 | 控件建议 |
| --- | --- |
| `enum` 有值且 `type !== 'array'` | 下拉/单选，文案优先用 `enumNames`（与 `enum` 一一对应），没有就用原值 |
| `enum` 有值且 `type === 'array'` | 多选（checkbox 组 / 多选下拉） |
| `type === 'boolean'` | 开关/复选框 |
| `type === 'integer' / 'number'` | 数字输入，配 `minimum`/`maximum` 做 min/max；`unit` 作为后缀 |
| `type === 'array'` 且无 `enum` | 标签式多值输入（回车添加） |
| `type === 'string'` 且 `widget === 'filePath'` | **文件路径输入框**（见 §3.3）+ 选择按钮；有 `fileExtensions` 时用 `accept` 过滤 |
| `type === 'string'` 且 `widget === 'dirPath'` | 目录路径输入框 |
| `type === 'array'` 且 `widget === 'bbox'` | 四个数字框（minX/minY/maxX/maxY），对应 `minItems=4, maxItems=4` |
| `widget === 'textarea'` 或 `rows` 有值 | 多行文本（`rows` 为行数） |
| `type === 'object'` | 分组/折叠面板，内部字段递归渲染（子 schema 见 `field.schema.properties`） |

`widget` 的取值来自工具清单的 `ui.widgets` 或字段上的 `x-widget`，是**建议**不是强制：
认不出来就当普通输入框处理。

### 3.2 默认值怎么用

- `defaults` 里有的字段，进页面时**直接填进表单**（不用用户点"恢复默认"）；
- 其实不填也没关系：后端提交时会按 Schema 的 `default` 自动补全，返回的任务 `params` 里能看到最终值；
- 但填上体验更好（用户能看见自己将要提交什么）。

### 3.3 文件路径字段（当前设计）

平台目前是**路径传参**而不是文件上传：`filePath` 字段要填的是**服务进程能看到的路径**
（本机部署就是磁盘路径，如 `D:/data/dem.tif`）。所以：

- 前端给它一个普通输入框 + 文件选择器（如果部署在同机，可以用 `<input type="file">` 配合
  Electron/本地代理拿到真实路径；纯浏览器拿不到，只能手填或做一个"服务端文件浏览"接口）；
- 提交前对必填路径做个非空校验（`minLength` 已经能挡住空串）；
- **不要**把文件内容塞进参数：参数体积上限 1MB（`PARAMS_TOO_LARGE`）。

**可接受的扩展名（`fileExtensions` / `accept`）**：工具可以声明该字段只接受哪些后缀：

```jsonc
{
  "name": "input", "title": "输入影像", "widget": "filePath", "required": true,
  "fileExtensions": [".tif", ".tiff", ".img", ".vrt", ".jp2", ".png", ".jpg"],
  "accept": ".tif,.tiff,.img,.vrt,.jp2,.png,.jpg"
}
```

```html
<!-- 1) 浏览器文件选择器：直接吃 accept -->
<input type="file" :accept="field.accept" />
```

```ts
// 2) Electron / 桌面壳：title 当过滤器名字，fileExtensions 去掉点当 extensions
dialog.showOpenDialog({
  filters: [{ name: field.title, extensions: field.fileExtensions.map((e) => e.slice(1)) }],
});

// 3) 手填路径时给提示
const hint = field.fileExtensions ? `支持 ${field.fileExtensions.join(' / ')}` : '';

// 4) 提交前自己再过一遍（选择器不一定严格）
function extensionOk(value: string, field: FormField): boolean {
  if (!field.fileExtensions || !value) return true;              // 没声明 = 不限
  const lower = value.toLowerCase();
  return field.fileExtensions.some((ext) => lower.endsWith(ext)); // 大小写不敏感，支持 .tar.gz 多段后缀
}
```

- **服务端也会校验**：提交时后缀不符返回 `400 PARAMS_INVALID`，`details[].keyword === 'x-file-extensions'`、
  `params.allowedExtensions` 是允许列表 —— 前端漏判只是体验问题，不会把错误数据跑起来；
- `fileExtensions` / `accept` 为 `null` 表示不限后缀；
- 扩展名由工具清单（`x-file-extensions`）声明，前端不要写死。

### 3.4 提交前预校验（可选但推荐）

`POST /api/v1/tools/{id}/params/validate`，body `{"params": {...}}`，**总是返回 200**：

```jsonc
// 失败：把 issues[].path 映射到表单项标红
{ "valid": false, "issues": [
    { "path": "/tileSize", "message": "不能大于 2048", "keyword": "maximum", "params": { "limit": 2048 } },
    { "path": "/format",   "message": "取值必须是以下之一：jpeg / png", "keyword": "enum" },
    { "path": "/input",    "message": "文件后缀必须是 .tif / .tiff（当前：a.shp）",
      "keyword": "x-file-extensions", "params": { "allowedExtensions": [".tif", ".tiff"] } }
] }

// 通过：params 是补完默认值后的最终参数
{ "valid": true, "params": { "input": "D:/a.tif", "format": "jpeg" } }
```

`path` 是 JSON Pointer：`/input`、`/advanced/retry`；空串或 `/` 表示整体。

**注意**：提交接口 `POST /api/v1/tasks` 也会做同样的校验，失败返回 **400 `PARAMS_INVALID`**，
`error.details` 的形状和上面的 `issues` 完全一样 —— 所以直接提交也能拿到字段级错误，
预校验只是让用户少点一次。

### 3.5 字段之间的依赖

有些工具的参数有联动（例如 `terrain-info` 的 `z/x/y` 必须同时填）。
这类约束在字段的 `schema` 里以标准 JSON Schema 表达，例如：

```jsonc
"dependencies": { "z": ["x", "y"], "x": ["z", "y"], "y": ["z", "x"] }
```

前端可以做简单联动提示（填了 z 就提示还要填 x/y），但不做也不会错——后端会拦下并给出
`PARAMS_INVALID`。想做得细一点，可以读 `field.schema` 里的 `dependencies` / `if-then` 等关键字。

### 3.6 提交任务

```ts
const res = await fetch('/api/v1/tasks', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    toolId: 'gis-terrain',
    params: formValues,          // 注意类型：数字要 number，布尔要 boolean，数组要真数组
    priority: 0,                 // 可选，越大越先调度
    timeoutMs: 7200000,          // 可选，不传用工具默认值
    createdBy: 'web',            // 可选，记录提交人
  }),
});
// 201 + Location: /api/v1/tasks/{id}，body 是任务对象
```

**类型必须是 JSON 原生类型**：`"tileSize": "65"`（字符串）会被判为类型错误 400，
`"noFill": "false"` 同理。表单绑定记得 `Number(value)` / `Boolean(value)`。
空的可选字段建议**直接不传**或传 `null`，不要传 `""`（空串会被当成"没提供"，一般没问题，
但数字/布尔字段传空串会报类型错误）。

---

## 4. 进度：怎么把进度条做对

### 4.1 状态机

```
queued ──► running ──┬──► succeeded   成功（percent 会被补成 100）
   │                 ├──► failed      失败（看 error.code / error.message）
   │                 ├──► timeout     超时被强杀
   └──► canceled ◄───┘                取消
```

判断"结束了"：`status` ∈ `succeeded | failed | canceled | timeout`（`FINAL_STATUSES`）。
只有终态才能删除/重试。

### 4.2 三种进度显示形态

| 情况 | 显示 |
| --- | --- |
| `percent` 是数字 | 普通进度条 + `stage` + `message` |
| `percent === null` 且 `status === 'running'` | **不确定进度**：转圈/条纹动画 + `stage`（例：gltfpack 压缩没有细粒度进度） |
| `status === 'queued'` | 排队中：显示 `queuePosition`（「排队第 2 位」），不要显示进度条 |

补充字段：`elapsedMs`（已运行时长，配个计时器每秒刷新更自然）、
`startedAt`（开始时间）、`durationMs`（结束后的总耗时）。

平台保证 `percent` **单调不回退**（多线程工具上报顺序抖动时会被钳住），
所以前端不用自己兜底。

### 4.3 实时刷新：SSE（推荐详情页）

```ts
const es = new EventSource(`/api/v1/tasks/${id}/events?logTail=50`);
// 配了 API Key 时：`/api/v1/tasks/${id}/events?apiKey=${key}`

// 所有事件的 data 都是统一信封：{ taskId, at, data }
es.addEventListener('snapshot', (e) => renderTask(JSON.parse(e.data).data));   // 连接即发的任务快照
es.addEventListener('status',   (e) => setStatus(JSON.parse(e.data).data));    // { status, finishedAt?, durationMs?, error? }
es.addEventListener('progress', (e) => renderProgress(JSON.parse(e.data).data)); // TaskProgress
es.addEventListener('log',      (e) => appendLog(JSON.parse(e.data).data));    // LogItem
es.addEventListener('artifact', (e) => addArtifact(JSON.parse(e.data).data));  // Artifact
es.addEventListener('result',   (e) => setResult(JSON.parse(e.data).data));
es.addEventListener('done',     (e) => { es.close(); refreshTask(); });        // 任务结束，连接随后关闭
// 服务端每 15 秒发一次注释心跳（: ping），不用处理
```

要点：

- **任务已结束时不会有 SSE**：请求会立刻收到 `snapshot` + `done` 然后关闭 ——
  所以详情页可以无脑先建 SSE，不需要先判断状态；
- `logTail=50` 会在连接时补最近 50 条日志，避免刚进页面日志区是空的；
- 组件卸载时记得 `es.close()`（服务端也会在连接断开时回收订阅）；
- 断线重连：`EventSource` 自带重连，但因为服务端不回放历史事件，重连后请重新拉一次
  `GET /progress` 对齐状态（或重新建立连接拿 `snapshot`）。

### 4.4 轮询（推荐列表页 / 简单场景）

```ts
const timer = setInterval(async () => {
  const p: ProgressView = await fetch(`/api/v1/tasks/${id}/progress`).then(r => r.json());
  render(p);
  if (FINAL_STATUSES.includes(p.status)) {
    clearInterval(timer);
    refreshTaskDetail();     // 结束后再拉一次完整对象拿 result/artifacts
  }
}, 1000);
```

- 运行中的任务 1 秒一次足够（后端进度本身也是秒级变化）；排队中 2~3 秒一次；
- 列表页别对每行都轮询：拉一次 `GET /api/v1/tasks?status=running,queued` 批量刷新即可。

### 4.5 进度曲线（可选）

`GET /api/v1/tasks/{id}/progress?history=true&historyLimit=200` 会带上 `history`：

```jsonc
"history": [
  { "at": "...06:04:59.777Z", "percent": 94.44, "stage": "层级 9", "message": "4/9" },
  { "at": "...06:04:59.778Z", "percent": 95.56, "stage": "层级 9", "message": "5/9" }
]
```

按时间升序，可直接喂给折线图。注意上报频率取决于工具（可能很密），画图前建议按秒聚合。

---

## 5. 结果与产物

### 5.1 结构化结果

`task.result` 是**工具自己定义**的 JSON，形状随工具而变：

```jsonc
// gis-terrain
{ "tool": "gis-terrain", "maxzoom": 12, "tilesWritten": 245, "scheme": "tms",
  "projection": "EPSG:4326", "bounds": [116, 39, 116.5, 39.5], "layerJson": ".../layer.json" }

// optimize-model（gltfpack）
{ "input": "...", "output": "...", "outName": "tri-optimized.glb",
  "inputBytes": 596, "outputBytes": 1248,
  "savedBytes": -652,            // 正数=变小；负数=输出比输入大（文本 glTF → GLB 时可能）
  "ratio": 2.094,                // 输出/输入 体积比，<1 才是变小
  "elapsedMs": 19,
  "gltfpackArgs": ["-i", "...", "-o", "...", "-cc", "-si", "0.5", "-tw", "-kn", "-r", "..."],
  "report": { "generator": "gltfpack 1.2", "scene": { "nodeCount": 2, "meshCount": 1, "textureCount": 0 },
              "render": { "drawCount": 1, "triangleCount": 1, "instanceCount": 1 },
              "data": { "json": 1030, "binary": 80 } },
  "stats": { "nodeCount": 2, "meshCount": 1, "materialCount": 0, "textureCount": 0, "animationCount": 0,
             "drawCount": 1, "instanceCount": 1, "triangleCount": 1, "jsonBytes": 1030, "binaryBytes": 80 } }

// terrain-info（瓦片质检）
{ "tool": "terrain-info", "verify": "pass", "gridSize": 65, "vertexCount": 4225,
  "triangleCount": 8192, "minHeight": 191.8, "maxHeight": 501.6, "exitCode": 0 }
```

前端建议：**按 `result.tool` 做分支渲染**（或先渲染通用 KV 表，再对认识的工具做定制卡片）。
`result` 只在任务成功时有值；失败任务的半成品请从产物里取。

### 5.2 产物

```jsonc
{
  "items": [
    // 普通文件产物：可直接下载
    { "kind": "file", "name": "report.csv", "relPath": "output/report.csv", "mime": "text/csv",
      "size": 12345, "fileCount": 1, "exists": true,
      "downloadUrl": "/api/v1/tasks/t_xxx/artifacts/download/output/report.csv" },

    // 目录型产物（切片瓦片集）：不给下载地址
    { "kind": "directory", "name": "terrain", "relPath": "output/terrain",
      "fileCount": 25, "totalSize": 1804068, "truncated": false, "exists": true,
      "downloadUrl": null,
      "note": "目录型产物（瓦片集等），请通过静态文件服务访问该目录，或直接在磁盘上取用" }
  ],
  "total": 2
}
```

前端处理：

- `kind === 'file'`：下载按钮 `<a :href="downloadUrl" download>`。带 `?inline=1` 可在浏览器里直接
  预览（PDF/图片）。文件名从 `Content-Disposition` 里能取到（已同时提供 ASCII 与 UTF-8 两种形式，中文名不会乱码）；
- `kind === 'directory'`：**不要给下载按钮**，展示成「瓦片集：246 个文件 / 83 MB」，
  并提供「发布」按钮（见 §5.4）；也可以展示 `absolutePath` 供运维复制；
- `exists === false`：文件被清理了，显示为灰色/不可用；
- `declared`：`true` 表示工具主动上报的产物，`false` 是任务结束后自动扫描产物目录得到的；
- `truncated === true`：文件太多，`fileCount`/`totalSize` 是**下限**；
- `absolutePath`：服务端磁盘完整路径 —— 用于"打开所在文件夹"按钮、复制路径、给运维定位文件。

---

### 5.3 打开所在文件夹（资源管理器 / 访达）

产物带了 `absolutePath`，可以让**服务端机器**的文件管理器把它打开/选中：

```ts
// 选中某个产物（文件会选中它，目录会打开该目录）
POST /api/v1/tasks/{taskId}/artifacts/reveal
{ "relPath": "output/report.csv", "dryRun": false }

// 打开任务目录本身（例如任务还没产出具体文件时）
POST /api/v1/tasks/{taskId}/reveal
{ "dryRun": false }
```

```jsonc
// 响应
{
  "ok": true, "dryRun": false,
  "path": "D:\\data\\tasks\\t_x\\output\\report.csv",
  "kind": "file",              // file | directory（决定是"选中文件"还是"打开目录"）
  "supported": true,
  "command": ["explorer.exe", "/select,D:\\data\\tasks\\t_x\\output\\report.csv"],
  "note": null, "error": null
}
```

- **`dryRun: true`** 只回显将要执行的命令，不真的弹窗 —— 适合做"预览"、或在不支持弹窗的部署里
  让用户手抄路径；
- 平台差异：Windows `explorer /select,`（选中文件）、macOS `open -R`、Linux 只能打开所在目录
  （`note` 里会说明）；完全不支持的平台返回 `501 REVEAL_UNSUPPORTED`；
- **前提**：打开的是**服务端所在机器**的窗口 —— 平台与浏览器同机（内网工具台）才有意义。
  服务端跑在服务器上、或 Windows 服务（Session 0）里，不会有人看到窗口，这种情况请用 §5.4 的发布接口；
- 前端建议：「打开文件」下拉按钮里放两项：`打开所在文件夹`（用产物路径）、`复制完整路径`。

---

### 5.4 发布：把产物代理成可访问的 URL

切片结果（几万个瓦片）没法"下载"给前端用，所以提供发布接口：把某个产物代理成一个 HTTP 地址。

```ts
const res = await fetch('/api/v1/publishes', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    taskId: 't_20260918152211_16d85f',
    relPath: 'output/terrain',    // 产物列表里的 relPath；不传 = 整个任务目录
    slug: 'terrain-demo',         // 可选：自定义 URL 片段；不传则随机生成不可猜测的 slug
    name: '地形切片预览',          // 可选：展示名
    ttlSeconds: 604800,           // 可选：有效期（秒）；不传用服务端默认（默认永久）
  }),
});
// 201
{
  "id": "p_7f3a...", "slug": "terrain-demo", "kind": "directory",
  "fileCount": 246, "totalSize": 87234567,
  "url": "/published/terrain-demo",                            // 相对地址
  "absoluteUrl": "http://127.0.0.1:8787/published/terrain-demo", // 直接可用（iframe/Cesium）
  "entryUrl": "http://127.0.0.1:8787/published/terrain-demo/",   // 入口（文件=自身，目录=清单）
  "expiresAt": null, "hits": 0, "expired": false
}
```

发布之后：

| 请求 | 结果 |
| --- | --- |
| `GET /published/{slug}/layer.json` | 直接返回该文件（Content-Type 按扩展名） |
| `GET /published/{slug}/7/100/50.terrain` | 目录下的任意层级文件 |
| `GET /published/{slug}/` | 目录清单（JSON，一层 `entries`：name/kind/size/mime/url，最多 2000 条） |

前端用法示例：

```js
// 1) 地形：Cesium 直接读发布的绝对地址
viewer.scene.terrainProvider = await Cesium.CesiumTerrainProvider.fromUrl(publish.absoluteUrl + '/');

// 2) 影像瓦片
viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
  url: `${publish.absoluteUrl}/{z}/{x}/{y}.png`,
  tilingScheme: new Cesium.GeographicTilingScheme(),
}));

// 3) 普通文件：iframe / 新窗口 / 图片直链
window.open(publish.absoluteUrl);
```

其它行为：

- 支持 `ETag` / `Last-Modified` / `304`，也支持 `Range`（返回 `206`，可断点续传）；
- `?download=1` 强制下载而不是浏览器内联打开；
- 取消发布：`DELETE /api/v1/publishes/{id}` → URL **立刻** 404；
- 发布列表：`GET /api/v1/publishes`（带 `hits` / `lastAccessedAt`，方便看哪些还在被使用）；
- 过期清理：带 `ttlSeconds` 的发布到期后访问直接 404，服务重启时也会清理过期记录；
- `slug` 冲突返回 409（换一个，或不传让服务端随机生成）；
- **没有文件数上限**：几万、几十万瓦片都能直接发布（访问是按路径取单个文件，和总数无关）。
  `fileCount`/`totalSize` 只是统计值，超过 `publish.statFileLimit`（默认 5 万）时
  `truncated: true` + `statNote` 说明"是下限"，前端展示成「≥ 5 万个文件」即可；

**安全提示**：发布是显式动作，slug 默认随机不可猜测；`/published/*` **默认不校验 API Key**
（否则 Cesium 每个瓦片请求都要带 key，不现实）。内容敏感时：
设 `DTOOL_PUBLISH_REQUIRE_API_KEY=true` 让静态路由也校验（此时前端给 URL 拼上 `?apiKey=`），
或用 `ttlSeconds` 限制有效期。

---

## 6. 日志

`GET /api/v1/tasks/{id}/logs?tail=200&level=error&stream=stderr&keyword=xxx`

```jsonc
{ "items": [
    { "ts": "...", "stream": "stdout", "level": "info", "msg": "层级: 0 ~ 12，网格 65x65，线程 20" },
    { "ts": "...", "stream": "system", "level": "info", "msg": "任务完成（耗时 239 ms）" }
  ],
  "total": 10, "truncated": false, "fileSize": 1809 }
```

- `stream`：`stdout`（工具打印）/ `stderr`（工具报错输出）/ `system`（平台自己写的，如"开始执行…"）；
- 详情页日志区推荐：默认 `tail=200`，按 `level` 上色（error 红 / warn 黄 / info 常规 / debug 灰），
  提供"只看错误"开关（`level=error`）和"下载完整日志"按钮
  （`GET /api/v1/tasks/{id}/logs/download`）；
- `truncated=true` 表示日志文件很大、只取了尾部 1MB 内符合条件的内容。

---

## 7. 错误处理

### 7.1 接口错误（HTTP 层）

```jsonc
{ "error": { "code": "PARAMS_INVALID", "message": "参数校验未通过",
             "details": [{ "path": "/tileSize", "message": "不能大于 2048", "keyword": "maximum" }] },
  "requestId": "req-9" }
```

| code | HTTP | 前端建议 |
| --- | --- | --- |
| `PARAMS_INVALID` | 400 | 用 `details[].path` 标红表单项并显示 message（最常见的错误） |
| `VALIDATION_FAILED` | 400 | 请求体结构不对（一般是自己代码写错了），`details` 是 Fastify 的原始校验信息 |
| `BAD_REQUEST` | 400 | 参数语义错误（如 `status` 传了非法值），直接弹 message |
| `PARAMS_TOO_LARGE` | 413 | "参数过大，请改为传文件路径" |
| `UNAUTHORIZED` | 401 | 跳登录 / 提示配置 API Key |
| `TOOL_NOT_FOUND` / `TASK_NOT_FOUND` / `ARTIFACT_NOT_FOUND` | 404 | "资源不存在"，任务不存在时回列表页 |
| `TOOL_DISABLED` | 409 | 该工具已停用，禁止提交（按钮置灰） |
| `TASK_NOT_CANCELABLE` / `TASK_NOT_DELETABLE` / `CONFLICT` | 409 | 状态冲突：刷新一下任务当前状态再操作 |
| `INTERNAL` | 500 | 提示"服务端错误"并把 `requestId` 显示出来（便于查日志） |

### 7.2 任务失败（业务层）

任务失败时 `task.error.code` 是**工具侧**的错误码，前端可以映射成更友好的文案：

| code | 含义 | 建议文案 |
| --- | --- | --- |
| `TASK_CANCELED` | 被取消 | 任务已取消 |
| `TASK_TIMEOUT` | 超时被强杀 | 任务超时（可调大 timeoutMs 后重试） |
| `TOOL_EXIT_NONZERO` | 工具非 0 退出 | 工具异常退出，详情见 error.detail |
| `TOOL_ERROR` | 工具主动上报的通用错误 | 直接显示 `error.message` |
| `TILE_INVALID` | 瓦片文件非法（GIS 校验工具） | 不是合法的 quantized-mesh 瓦片 |
| `GLTFPACK_FAILED` | gltfpack 处理失败 | 模型优化失败：见 message |
| `COMMAND_NOT_FOUND` / `SPAWN_FAILED` | 启动不了工具 | 环境问题，请联系运维 |
| `SERVICE_RESTARTED` | 服务重启导致中断 | 服务重启导致中断，可重试 |
| `SERVICE_STOPPED` | 服务停机导致中断 | 同上 |

`error.detail` 里是工具的原始输出（stderr 尾部），放在"查看详情"折叠面板里，
不要直接糊在主界面上。

### 7.3 操作反馈

- **取消**：`POST /cancel` 立即返回（运行中的任务状态会异步变成 `canceled`），
  所以按钮点完要置"取消中…"，靠 SSE 的 `done` 或轮询确认；
- **重试**：`POST /retry` 返回 **201 + 新任务对象**（新 id，`parentTaskId` 指向原任务，
  `attempt` 加 1），直接跳到新任务详情页；
- **删除**：`DELETE` 只在终态可用，成功返回 `{"taskId":"...","removedFiles":true}`。

**请求体约定**：

- 有 body 的请求要带 `content-type: application/json`；
- `cancel` / `retry` / `cleanup` 这类是**无 body 的 POST** —— 带不带 `content-type` 都行，
  服务端把空 body 当作 `{}` 处理（所以共享的 fetch 封装里无条件加 `content-type` 也不会踩坑）；
- JSON 语法错误返回 400。

---

## 8. 典型页面流

### 工具列表页

```
GET /api/v1/tools?enabled=true           → 卡片：name / description / category / tags / paramCount
                                          → enabled=false 的工具置灰且禁用"新建任务"
```
`items[].hasDocs === true` 时可以给个"查看说明"链接 → `GET /api/v1/tools/{id}/docs`（Markdown 原文）。

### 新建任务页

```
1. GET /api/v1/tools/{id}/params     拿 fields/groups/defaults/example
2. 用户填完 → （可选）POST /api/v1/tools/{id}/params/validate 标红
3. POST /api/v1/tasks                201 → 跳转任务详情页 /api/v1/tasks/{newId}
```

### 任务详情页

```
1. GET /api/v1/tasks/{id}            首屏：参数、状态、产物、结果、错误
2. EventSource /api/v1/tasks/{id}/events?logTail=50   实时进度 + 日志
   （不想用 SSE 就 1 秒轮询 /progress）
3. done 事件 → 关闭 SSE → 重新 GET /api/v1/tasks/{id} 拿最终 result/artifacts
4. 终态时显示操作按钮：取消（运行中才显示）/ 重试 / 删除
```

### 任务列表页

```
GET /api/v1/tasks?status=running,queued&page=1&pageSize=20
  → 状态标签、工具名、进度条（percent 或排队位次）、耗时（elapsedMs）、参数摘要（paramsPreview）
  → 注意：列表项**不含**完整 params 与 result（响应体控制），需要详情再单独拉
GET /api/v1/tasks/stats                顶部看板：各状态数量、队列水位、按工具统计
```

---

## 9. 坑清单

| 坑 | 说明 |
| --- | --- |
| 数字/布尔传成字符串 | `"tileSize": "65"` → 400。表单绑定必须转 `Number` / `Boolean` |
| 可选字段传空串 | 数字/布尔字段传 `""` 会报类型错误；建议不传或传 `null` |
| `percent` 为 null 当成 0% | 那是"不确定进度"，该转圈，不要显示 0% |
| 排队中显示进度条 | 排队没有进度，显示"排队第 N 位" |
| 结束后还连着 SSE | 任务结束时服务端会发 `done` 并关闭连接，前端要 `es.close()` 并刷新详情 |
| 列表页拿 `params`/`result` | 列表接口不返回完整字段（可能很大），用 `paramsPreview` 或拉详情 |
| 目录型产物给下载按钮 | `kind === 'directory'` 时 `downloadUrl` 是 `null` |
| EventSource 带不了请求头 | 配了 API Key 时用 `?apiKey=` |
| 目录型产物给下载按钮 | `kind === 'directory'` 时 `downloadUrl` 是 `null`；应改成「发布」按钮（§5.4） |
| 把发布的相对地址给 Cesium | 用响应里的 `absoluteUrl`，相对地址在 Cesium/iframe 里没法解析 |
| 以为"打开文件夹"能远程生效 | 它打开的是**服务端机器**的窗口；服务端在远端或 Session 0 时应改用发布接口 |
| 发布后忘了取消 | 长期有效的发布会一直可访问；给用户一个"已发布"列表 + 取消入口，或提交时用 `ttlSeconds` |
| 只靠 `accept` 过滤文件 | 浏览器/系统对话框不一定严格；提交前用 `fileExtensions` 再判一次（服务端也会拦） |
| 把扩展名列表写死在前端 | 它来自工具清单（`x-file-extensions`），各工具不同，用后端返回的 `fileExtensions` |
| 无 body 的 POST 带了 content-type | `cancel`/`retry` 无 body，服务端已把空 body 当 `{}` 处理，不会 400 |
| 大参数 | 参数体积上限 1MB，大文件请传路径 |
| 时区 | 所有时间是 UTC ISO 串，展示前转本地时区 |
| 各工具结果形状不同 | `result` 由工具定义，按 `result.tool` 分支渲染，别写死结构 |

---

## 10. 拿示例工具练手

`tools/` 里的 4 个 demo 工具专门用来看各种 UI 状态：

| 工具 | 用途 |
| --- | --- |
| `demo-js-report` | 正常流程：多次进度、日志、单文件产物、结构化结果（默认约 1 秒跑完） |
| `demo-long-task` | 长任务：`seconds` 控制时长，用来调试进度条/取消按钮/排队；`failAtStep` 注入失败 |
| `demo-python-clean` | Python 工具、数组型参数、`dryRun` 布尔开关 |
| `demo-param-showcase` | **参数渲染大全**：枚举/枚举文案/嵌套对象/数组/日期/长度/范围/隐藏字段/UI 分组 |

`demo-param-showcase` 提交后会把后端补完默认值的参数原样返回，最适合用来核对表单提交的数据是否正确。
