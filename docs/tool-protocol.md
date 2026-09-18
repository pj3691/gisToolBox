# 工具协议（本项目定义的 JSON 格式）

数据处理工具与后端之间有两份约定，都是 JSON：

| 协议 | 方向 | 载体 | 机器可读定义 |
| --- | --- | --- | --- |
| **① 工具清单** | 工具 → 后端（静态声明） | `tools/<工具>/tool.json` | [`schema/tool-manifest.schema.json`](../schema/tool-manifest.schema.json) |
| **② 运行时通信** | 工具 → 后端（动态上报） | 进程 stdout 的逐行 JSON | [`schema/tool-protocol.schema.json`](../schema/tool-protocol.schema.json) |

外加一份**运行约定**（目录、环境变量、命令行占位符），三者合起来就能把任意语言、任意形态的工具接进来。

---

## ① 工具清单 `tool.json`

### 字段总表

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | string | ✅ | — | 唯一 ID，`[A-Za-z0-9][A-Za-z0-9_.-]{1,63}`，同时是接口路径参数 |
| `name` | string | ✅ | — | 展示名 |
| `runtime` | string | ✅ | — | `node` / `python` / `exe` / `command` / 自定义（取 `config.runtimes` 里的键） |
| `entry` | string | ✅* | — | 入口文件（`runtime=command` 时可不填），相对 tool.json 所在目录，支持绝对路径 |
| `command` | string[] | — | — | 完整命令前缀，填了就覆盖 runtime 的解释器 |
| `args` | (string\|string[])[] | — | `[]` | 追加参数，支持占位符与「可选参数组」，见下方 §①.2 |
| `passParamsArgs` | boolean | — | `true` | 是否自动追加 `--params <参数文件>`（`args` 里已含 `{paramsFile}` 时不追加） |
| `workdir` | string | — | 工具目录 | 进程工作目录，支持占位符 |
| `env` | object | — | `{}` | 追加环境变量，值支持占位符 |
| `pathPrepend` | string[] | — | `[]` | 运行时依赖目录：渲染后**前置到 PATH**（exe 与 DLL/.so 不同目录时必填），如 `["{toolsDir}/_shared/gdal"]` |
| `encoding` | string | — | `utf8` | stdout/stderr 解码方式：`utf8`/`gbk`/`gb18030`/`big5`/`latin1`/`utf16le` |
| `timeoutMs` | integer | — | 全局默认 | 该工具默认超时（≥1000） |
| `concurrency` | integer | — | 全局默认（2） | 该工具**同时运行**的最大任务数 |
| `priority` | integer | — | 0 | 默认优先级，越大越先调度 |
| `enabled` | boolean | — | `true` | false 时仍能查参数，但不能提交任务（返回 `TOOL_DISABLED`） |
| `hidden` | boolean | — | `false` | 列表接口默认不返回 |
| `params` | object | — | `{}` | **参数声明：标准 JSON Schema（draft-07）** |
| `ui` | object | — | `{}` | 表单渲染提示：`order` / `groups` / `widgets` |
| `output` | object | — | 见下 | `resultFile`（默认 `result.json`）、`collectArtifacts`（默认 true）、`maxArtifacts`（默认 200） |
| `version` | string | — | — | 版本，仅展示 |
| `description` | string | — | — | 说明 |
| `category` | string | — | — | 分类，列表可过滤 |
| `tags` | string[] | — | `[]` | 标签 |
| `owner` | string | — | — | 维护人 |
| `docs` | string | — | — | Markdown 说明文件（相对工具目录），供 `GET /tools/{id}/docs` |

加载时后端会用上面那份 Schema 校验清单本身；不合法的工具会被**跳过并记录到诊断接口**（`GET /api/v1/system/tools/diagnostics`），不会拖垮整个服务。

### `params`：参数就是一份 JSON Schema

后端用它做三件事：**校验提交上来的参数**、**补默认值**、**转成前端表单描述**。

```json
{
  "params": {
    "type": "object",
    "required": ["inputPath", "scene"],
    "additionalProperties": false,
    "properties": {
      "inputPath": { "type": "string", "title": "输入文件", "minLength": 1, "x-widget": "filePath" },
      "scene": { "type": "string", "title": "业务场景", "enum": ["vector", "raster"], "x-enumNames": ["矢量", "栅格"] },
      "rows": { "type": "integer", "title": "行数", "default": 1000, "minimum": 1, "maximum": 200000, "x-unit": "行" },
      "epsg": { "type": "integer", "title": "坐标系", "enum": [4326, 3857], "default": 4326 },
      "startDate": { "type": "string", "title": "开始日期", "format": "date" },
      "bbox": { "type": "array", "title": "范围框", "items": { "type": "number" }, "minItems": 4, "maxItems": 4, "x-widget": "bbox" },
      "layers": { "type": "array", "title": "图层", "items": { "type": "string" }, "minItems": 1, "default": ["default"] },
      "advanced": {
        "type": "object", "title": "高级选项",
        "properties": {
          "retry": { "type": "integer", "title": "重试次数", "default": 0 },
          "notify": { "type": "boolean", "title": "完成后通知", "default": false }
        }
      },
      "dryRun": { "type": "boolean", "title": "只预览", "default": true },
      "internal": { "type": "string", "x-hidden": true, "default": "x" }
    }
  }
}
```

**行为约定**

| 场景 | 行为 |
| --- | --- |
| 必填缺失 / 类型不对 / 枚举越界 | 提交返回 400 `PARAMS_INVALID`，`details[]` 带 `path`（如 `/advanced/retry`）+ 人话 message |
| 有 `default` 但没传 | 后端自动补上（递归补嵌套对象，对象本来不存在且没默认值就**不会**凭空生成空对象） |
| 多余的字段 | 只有明确写了 `"additionalProperties": false` 才拒绝；否则原样透传 |
| 参数体积 | 超过 `task.maxParamsBytes`（默认 1MB）返回 413 —— **大文件请传路径，不要传内容** |
| 数值类型 | 不做字符串→数字的隐式转换，前端表单里的数字要转成 number 再提交 |

**UI 扩展键**（都是可选，不影响校验）

| 键 | 位置 | 说明 |
| --- | --- | --- |
| `x-widget` | 字段 | 建议控件：`filePath` / `dirPath` / `bbox` / `list` / `textarea` / `fieldset` |
| `x-unit` | 字段 | 单位文案，如 `行`、`米`、`秒` |
| `x-rows` | 字段 | 文本域行数 |
| `x-hidden` | 字段 | 内部字段，前端可隐藏 |
| `x-order` | 字段 | 排序提示（同 `ui.order`） |
| `x-enumNames` | 字段 | 枚举的展示文案，与 `enum` 一一对应 |
| `x-file-extensions` | 字段 | **文件类参数**（`x-widget: filePath`）声明允许的后缀，如 `[".tif",".tiff"]`。`/params` 会返回 `fileExtensions`（小写带点的数组）与 `accept`（逗号拼接的字符串，直接给 `<input type="file" accept>`），并在**提交时校验后缀**（不符返回 `PARAMS_INVALID`，`keyword=x-file-extensions`）。支持 `["*"]` 表示不限，匹配大小写不敏感、按后缀匹配（`.tar.gz` 这类多段后缀也对） |
| `ui.order` | 顶层 | 字段渲染顺序 |
| `ui.groups` | 顶层 | `[{ "title": "分组名", "fields": ["a","b"] }]` |
| `ui.widgets` | 顶层 | `{ "字段名": "控件类型" }`，优先级高于 `x-widget` |

### ①.2 参数 → 命令行映射（`args`）

很多既有工具只认命令行参数（`-i xxx --max-level 5`），本平台用 `args` 模板把参数值映射过去。

```json
{
  "args": [
    "-i", "{params.input}",
    "-o", "{outputDir}/terrain",
    ["--max-level", "{params.maxLevel}"],
    ["--resampling", "{params.resampling}"],
    ["--resume", "{params.resume}"]
  ],
  "passParamsArgs": false
}
```

**占位符**

| 占位符 | 含义 |
| --- | --- |
| `{params.字段名}` | 参数值，支持点号取嵌套：`{params.advanced.retry}` |
| `{entry}` `{toolDir}` `{taskDir}` `{outputDir}` `{paramsFile}` `{resultFile}` `{taskId}` | 运行上下文，见 §③ |

**「没提供」的判定**：`{params.x}` 在值为 `undefined` / `null` / `false` / 空字符串时算作"没提供"。

**可选参数组（数组元素）**——解决"可选参数怎么传"这个最容易踩的坑：

```json
["--max-level", "{params.maxLevel}"]
```

- 组里任何一个 `{params.x}` 没提供 → **整组都不出现在命令行**（不会出现 `--max-level` 后面跟空值，也不会留下没有取值的悬空开关）；
- 组里全部提供了 → 整组展开。

**布尔开关**：值为 `true` 时，该占位符**不产生 token**，只保留组里的字面量：

```json
["--resume", "{params.resume}"]        // resume=true  → --resume
                                        // resume=false → 整组省略
["--export", "{outputDir}/t", "{params.exportTif}"]   // 开关 + 取值混用也成立
```

**注意**：顶层（不在数组里）的 `["--flag", "{params.optional}"]` 不要写成两个独立元素 —— 一旦参数缺省就会留下悬空开关。写成数组形式的可选参数组即可，工具清单加载时会对这种写法给出告警提示。

> 需要传 JSON 参数文件的工具（用 SDK 的）保持默认 `passParamsArgs: true` 即可，平台会自动追加 `--params <参数文件>`。

### ①.3 占位符

`args`、`command`、`workdir`、`env` 的值里都能用：

| 占位符 | 含义 |
| --- | --- |
| `{params.字段名}` | 工具参数值（支持 `{params.a.b}` 嵌套，语义见 §①.2） |
| `{entry}` | 入口文件绝对路径 |
| `{toolDir}` | 工具目录 |
| `{toolsDir}` | 工具根目录（`tools/`），共享运行时放在这里，如 `{toolsDir}/_shared/gdal` |
| `{taskDir}` | 任务目录 |
| `{outputDir}` | 产物目录（`{taskDir}/output`） |
| `{paramsFile}` | 参数文件（`{taskDir}/params.json`） |
| `{resultFile}` | 结果文件（`{outputDir}/result.json`） |
| `{taskId}` | 任务 ID |

### 命令是怎么拼出来的

```
1) 有 command           → 用 command（逐项替换占位符）
   否则 runtime=exe     → [entry]
   否则 runtime=自定义  → config.runtimes[runtime].command + argsPrefix + entry
   否则 runtime=command → 报错（必须提供 command）
2) 追加 args（替换占位符）
3) 若 passParamsArgs !== false 且 args 里没有 {paramsFile} → 追加 ["--params", "<paramsFile>"]
```

不确定的话，调 `GET /api/v1/tools/{id}` 看 `commandPreview`，那就是最终命令行的样子。

---

## ② 运行时通信协议（stdout JSONL）

### 传输约定

- 工具把消息写到 **stdout**，**一行一个 JSON 对象**，必须带 `type` 字段；
- 行首可加 `#dtool: ` 前缀显式标记（大小写不敏感），适合日志和协议混着打的场景；
- **其它行**（不是合法 JSON、或没有 `type`）会被当作普通日志收集，能在 `GET /tasks/{id}/logs` 看到；
- stderr 的每一行都会作为 `level=error`、`stream=stderr` 的日志收集（不会让任务失败）；
- 输出编码默认按 UTF-8 解码，中文 Windows 的老 exe 用 `"encoding": "gbk"`；
- 单行超过 1MB 会被截断，避免打爆内存；
- Python 建议 `flush`（后端会强制 `PYTHONUNBUFFERED=1`），否则进度会攒到最后一起出来。

### 消息类型

#### `progress` — 进度

```jsonc
{
  "type": "progress",
  "percent": 42.5,        // 0-100，与 current/total 给一个即可
  "current": 3,           // 第几步
  "total": 10,            // 共几步（后端自动算 percent = current/total*100）
  "stage": "清洗",        // 阶段名（前端进度条上方的分类）
  "message": "已处理 3/10 批"  // 给用户看的一句话
}
```

- 只需要 `stage` 也能发（例如 `{"type":"progress","stage":"加载中"}`），此时 `percent` 为 `null`，前端应显示"不确定进度"；
- 进度点会进 `task_progress` 表，`GET /progress?history=true` 可取出来画曲线；
- **平台保证进度只增不减**：多线程工具的上报顺序可能抖动（先取号的后上报），平台会把回退的百分比钳住，`stage` 仍按最新值更新；
- 任务成功结束时后端会把最终 `percent` 补成 100。

#### `log` — 日志

```json
{ "type": "log", "level": "info", "message": "发现 3 条空记录" }
```

`level` ∈ `debug|info|warn|error`（缺省 `info`）。

#### `result` — 结构化结果

```json
{ "type": "result", "data": { "rows": 10000, "output": "cleaned.csv" } }
```

`data` 是任意 JSON，任务成功后原样返回给前端（`GET /tasks/{id}/result`）。
注意：**如果产物目录里有 `result.json`，以后者为准**（文件便于大结果，也方便工具单独跑时复用）。

#### `artifact` — 产物

```json
{ "type": "artifact", "path": "report.csv", "name": "清洗结果", "mime": "text/csv", "size": 12345 }
```

**目录型产物**：切片类工具会产出成千上万个瓦片文件，逐个登记没有意义。把 `kind` 设为 `directory`，平台只记一条 + 汇总文件数与体积：

```json
{ "type": "artifact", "path": "D:/tasks/t_x/output/terrain", "kind": "directory", "fileCount": 246 }
```

- `path` 相对**产物目录**解析（找不到时再按任务目录解析），也允许任务目录内的绝对路径；越界会被忽略；
- 目录型产物在 `GET /tasks/{id}/artifacts` 里 `kind=directory`、`downloadUrl=null`（前端应展示为"瓦片集/目录"）；
- 不报也没关系：任务结束后产物目录里的文件会被自动登记；**当文件数超过清单里的 `output.maxArtifacts` 时，平台会自动退化成"登记一个目录型产物"**，不会把任务记录撑爆。

#### `error` — 业务错误

```json
{ "type": "error", "code": "E_NO_DISK", "message": "磁盘空间不足", "detail": "需要 2GB" }
```

工具主动说明失败原因。**上报了 error 就视为任务失败**（即使进程退出码是 0）。

#### `done` — 完成（可选）

```json
{ "type": "done" }
```

只是"我干完了"的信号，后端仍以**进程退出码**判定成败。

### 判定规则

| 进程退出码 | 是否上报过 `error` | 最终状态 |
| --- | --- | --- |
| 0 | 否 | `succeeded` |
| 0 | 是 | `failed`（用上报的 code） |
| 非 0 | 任意 | `failed`（`TOOL_EXIT_NONZERO` 或上报的 code） |
| 被取消 | — | `canceled`（`TASK_CANCELED`） |
| 超时被杀 | — | `timeout`（`TASK_TIMEOUT`） |

### 完整时序示例

```
后端                                    工具进程
 │  spawn(node main.mjs --params ...)     │
 │◄──────── {"type":"progress","percent":0,"stage":"准备"}
 │◄──────── {"type":"log","level":"info","message":"共 500 行"}
 │◄──────── {"type":"progress","current":5,"total":10,"stage":"生成数据"}
 │  ... 实时写库 + SSE 推送 ...            │
 │◄──────── {"type":"artifact","path":"report.csv"}
 │◄──────── {"type":"result","data":{"rows":500}}
 │◄──────── {"type":"done"}
 │  进程退出码 0                          │
 │  读 output/result.json（有则覆盖 result）
 │  扫描 output/ 收集产物
 │  status=succeeded, percent=100, 广播 done
```

---

## ③ 运行约定

### 命令行

默认会追加 `--params <参数文件>`，参数文件是一份 JSON（内容 = 校验并补默认值后的 `params`）。

### 环境变量（一定有）

| 变量 | 含义 |
| --- | --- |
| `DTOOL_TASK_ID` / `DTOOL_TOOL_ID` | 任务 ID / 工具 ID |
| `DTOOL_TASK_DIR` | 任务目录 |
| `DTOOL_OUTPUT_DIR` | 产物目录（推荐把结果都写这里） |
| `DTOOL_PARAMS_FILE` | 参数文件路径 |
| `DTOOL_RESULT_FILE` | 结果文件路径 |
| `DTOOL_TOOL_DIR` | 工具目录 |
| `DTOOL_SDK_PY` / `DTOOL_SDK_NODE` | 本仓库 SDK 所在目录/文件 |

### 任务目录

```
data/tasks/<taskId>/
├── params.json              参数（后端写入）
├── manifest.snapshot.json   本次运行的清单快照（后端写入，复现问题用）
├── task.log                 日志（后端写入，JSONL）
└── output/                  ★ 工具往这里写产物
    └── result.json          （可选）结构化结果
```

---

## ④ 三种运行时的最小实现

### Node（`runtime: "node"`）

```js
// main.mjs
import fs from 'node:fs';
const argv = process.argv.slice(2);
const params = JSON.parse(fs.readFileSync(argv[argv.indexOf('--params') + 1], 'utf8'));

process.stdout.write(JSON.stringify({ type: 'progress', percent: 50, stage: '处理中' }) + '\n');
fs.mkdirSync(process.env.DTOOL_OUTPUT_DIR, { recursive: true });
fs.writeFileSync(`${process.env.DTOOL_OUTPUT_DIR}/out.txt`, 'done');
process.stdout.write(JSON.stringify({ type: 'result', data: params }) + '\n');
```

或者直接用 SDK，省掉样板：

```js
import { runMain } from 'dtool-sdk';
runMain(async (ctx) => {
  ctx.progress(50, '处理中');
  ctx.writeArtifact('out.txt', 'done');
  ctx.writeResult({ ok: true });
});
```

### Python（`runtime: "python"`，解释器来自 uv）

```python
# main.py
from dtool_sdk import run_main   # 后端已把 sdk/python 挂到 PYTHONPATH

def work(ctx):
    ctx.progress(50, "处理中")
    ctx.write_artifact("out.txt", "done")
    ctx.write_result({"ok": True})

if __name__ == "__main__":
    run_main(work)
```

### exe（`runtime: "exe"`）

命令行：`bin/MyTool.exe --params <参数文件> --out <产物目录>`（由 `args` 模板决定）。

C# 侧最小实现（伪代码）：

```csharp
var paramsPath = args[args.ToList().IndexOf("--params") + 1];
var json = File.ReadAllText(paramsPath, Encoding.UTF8);
Console.WriteLine("{\"type\":\"progress\",\"percent\":10,\"stage\":\"读取\"}");
Console.Out.Flush();
var outDir = Environment.GetEnvironmentVariable("DTOOL_OUTPUT_DIR");
File.WriteAllText(Path.Combine(outDir, "result.json"), "{\"ok\":true}",
                  new UTF8Encoding(false));   // 注意：别写 BOM，且输出用 UTF-8
```

C/C++/Go/Rust 同理：读 `--params` 或 `DTOOL_PARAMS_FILE`，结果写 `DTOOL_OUTPUT_DIR`。

---

## ⑤ 兼容性与演进

- `progress` / `log` / `result` / `artifact` / `error` / `done` 之外的 `type` 会被当作 debug 日志丢弃，**老工具不会因为新字段而失败**；
- 协议消息允许带额外字段（`additionalProperties: true`），后端只取自己认识的；
- 新增消息类型属于**向后兼容**变更；删除或改名属于破坏性变更，会体现在 `schema/tool-protocol.schema.json` 的版本里。
