# 接入一个数据处理工具

目标：把你已有的 JS / Python / exe 工具挂到平台上，让它能被前端提交、看到进度、下载产物。

## 0. 目录约定

**一个工具一个目录，放在 `tools/` 下，目录里必须有 `tool.json`** —— 这是本项目的指定格式
（机器可读定义：`schema/tool-manifest.schema.json`），工具用它自己声明"怎么启动我、要什么参数"。
平台启动时扫描 `tools/`，加载并校验每个 `tool.json`。

```
tools/
└── my-tool/
    ├── tool.json        ← 必须：工具信息（启动方式 + 参数声明 + UI 提示）
    ├── main.py          ← 你的工具本体（脚本、exe、依赖文件都放这个目录）
    └── lib/             ← 需要的话
```

写完不用重启：平台默认监听 `tools/`，也可以手动
`curl -X POST http://127.0.0.1:8787/api/v1/system/tools/reload`。

整体就三步：

1. 在 `tools/` 下建个目录，写一份 `tool.json`（怎么启动、要什么参数）；
2. 让工具能读到参数（`--params <file>` 或 `DTOOL_PARAMS_FILE`）；
3. 想显示进度就往 stdout 打几行 JSON（不打也能跑，只是进度条转圈）。

改完不用重启：默认会监听工具目录，也可以手动 `curl -X POST http://127.0.0.1:8787/api/v1/system/tools/reload`。

---

## 一、Python 工具（推荐，uv 管依赖）

```
tools/my-python-tool/
├── tool.json
└── main.py
```

```json
{
  "id": "my-python-tool",
  "name": "我的数据处理",
  "runtime": "python",
  "entry": "main.py",
  "timeoutMs": 1800000,
  "concurrency": 1,
  "params": {
    "type": "object",
    "required": ["inputPath"],
    "additionalProperties": false,
    "properties": {
      "inputPath": { "type": "string", "title": "输入文件", "minLength": 1, "x-widget": "filePath" },
      "epsg": { "type": "integer", "title": "坐标系", "default": 4326 },
      "method": { "type": "string", "title": "算法", "enum": ["a", "b"], "default": "a" }
    }
  },
  "ui": { "order": ["inputPath", "epsg", "method"] }
}
```

```python
# main.py
from dtool_sdk import run_main

def work(ctx):
    p = ctx.params
    ctx.log(f"读取 {p['inputPath']}")
    ctx.stage("解析")

    total = 100
    for i in range(1, total + 1):
        if i % 10 == 0:
            ctx.step(i, total, stage="计算", message=f"{i}/{total}")
        # ... 真正干活 ...

    ctx.write_artifact("result.csv", "a,b\n1,2\n")     # 落到 output/ 并登记为产物
    ctx.write_result({"rows": total, "epsg": p["epsg"]})  # 结构化结果

if __name__ == "__main__":
    run_main(work)
```

要点：

- **依赖**：在工具目录放 `pyproject.toml` 或 `requirements.txt`，`uv run python` 会自动准备环境；临时带包可以覆盖命令：
  ```json
  "command": ["uv", "run", "--with", "pandas", "--with", "pyproj", "python"]
  ```
- **不需要装 Python**：uv 会自己准备（本仓库默认 `uv run python`）。想换成系统 Python：`DTOOL_PYTHON=python` 或 `DTOOL_PYTHON=py -3`。
- **import 路径**：后端已把 `sdk/python` 挂到 `PYTHONPATH`，直接 `from dtool_sdk import run_main`；工具要被拷走单独用时，可 `sys.path.insert(0, os.environ["DTOOL_SDK_PY"])`。
- **不要 `print` 大段非 JSON 的表格**：会被当日志收集，占日志体积。要输出就 `ctx.log(...)`。
- 进度不上报也行，但不报的话前端只能显示"运行中"。

---

## 二、Node 工具

```
tools/my-node-tool/
├── tool.json
└── main.mjs
```

```json
{
  "id": "my-node-tool",
  "name": "我的 Node 工具",
  "runtime": "node",
  "entry": "main.mjs",
  "concurrency": 2,
  "params": {
    "type": "object",
    "required": ["inputPath"],
    "properties": {
      "inputPath": { "type": "string", "title": "输入", "minLength": 1 },
      "level": { "type": "integer", "title": "层级", "default": 1, "minimum": 1, "maximum": 9 }
    }
  }
}
```

```js
// main.mjs
import { pathToFileURL } from 'node:url';

const sdk = process.env.DTOOL_SDK_NODE
  ? await import(pathToFileURL(process.env.DTOOL_SDK_NODE).href)
  : await import('../../../sdk/node/dtool-sdk.mjs');   // 只在本仓库里可用

sdk.runMain(async (ctx) => {
  ctx.log(`输入：${ctx.params.inputPath}`);
  for (let i = 1; i <= 5; i += 1) {
    ctx.progress({ current: i, total: 5, stage: '处理', message: `第 ${i} 轮` });
    await new Promise((r) => setTimeout(r, 200));
  }
  ctx.writeArtifact('out.json', JSON.stringify({ ok: true }));
  ctx.writeResult({ ok: true });
});
```

要点：

- 用 `<repo>/sdk/node/dtool-sdk.mjs` 的**绝对路径**最稳（`process.env.DTOOL_SDK_NODE` 就是它）；
- 工具自身的依赖：在工具目录跑 `npm install` 即可，进程 cwd 默认就是工具目录；
- 也可以完全不用 SDK，自己 `console.log(JSON.stringify({type:'progress',percent:50}))` —— 但记得 `console.log` 是带缓冲的，进度密集时建议用 `fs.writeSync(1, line)`。

---

## 3. exe / 其它命令行程序

见 [`tools/_templates/exe-tool/README.md`](../tools/_templates/exe-tool/README.md)，核心四点：

```json
{
  "runtime": "exe",
  "entry": "bin/MyTool.exe",
  "encoding": "gbk",
  "args": ["-i", "{params.inputPath}", "-o", "{outputDir}", ["--mode", "{params.mode}"]],
  "passParamsArgs": false
}
```

1. `entry` 指 exe（相对 `tool.json` 所在目录，或绝对路径）；
2. 参数用 `{params.x}` 映射到命令行，或让它读环境变量 `DTOOL_PARAMS_FILE`；
3. 中文乱码加 `"encoding": "gbk"`；
4. 结果写 `{outputDir}` 或 `DTOOL_OUTPUT_DIR`，会自动登记为产物。

### exe 依赖 DLL / 运行时目录

exe 与依赖库不在同一目录时，用 `pathPrepend` 把运行时目录前置到 PATH
（Windows 加载 DLL 只认 exe 所在目录和 PATH）：

```json
"pathPrepend": ["{toolsDir}/_shared/gdal"],
"env": {
  "PROJ_DATA": "{toolsDir}/_shared/gdal/proj_data",
  "GDAL_DATA": "{toolsDir}/_shared/gdal/gdal_data"
}
```

`{toolsDir}` 是 `tools/` 根目录，适合放多个工具共享的运行时（见 `tools/_shared/gdal/README.md`）。
反过来，**想让工具目录完全自包含**，就把依赖目录放进工具目录，路径改成 `{toolDir}/...`。

任意命令行程序（含 powershell、java -jar 等）用 `runtime: "command"`：

```json
{
  "id": "java-tool",
  "name": "Java 工具",
  "runtime": "command",
  "command": ["java", "-jar", "D:/tools/etl.jar", "--params", "{paramsFile}"],
  "entry": ""
}
```

---

## 四、参数怎么写才好用

后端把 `params` 直接转成前端表单，所以**Schema 写得越清楚，前端体验越好**：

```json
{
  "properties": {
    "inputPath": {
      "type": "string",
      "title": "输入文件",              // ← 一定要写，不然前端显示字段名
      "description": "支持 .shp / .gpkg",  // ← 补充说明，会显示成帮助文本
      "minLength": 1,                    // ← 让"空字符串"这种无效输入在提交前就被挡掉
      "x-widget": "filePath",
      "x-file-extensions": [".shp", ".gpkg"]  // ← 前端文件选择框按此过滤，提交时也会校验后缀
    },
    "unit": { "type": "string", "title": "单位", "enum": ["m", "km"], "default": "m",
              "x-enumNames": ["米", "千米"] },
    "workers": { "type": "integer", "title": "并行数", "default": 4, "minimum": 1, "maximum": 32 },
    "overwrite": { "type": "boolean", "title": "覆盖已有文件", "default": false },
    "extent": { "type": "array", "title": "范围", "items": { "type": "number" },
                "minItems": 4, "maxItems": 4, "x-widget": "bbox" }
  },
  "required": ["inputPath"]
}
```

常见坑：

| 坑 | 结果 | 正确做法 |
| --- | --- | --- |
| 数字字段前端传字符串 `"10"` | 400 `PARAMS_INVALID`（后端不做隐式转换） | 前端提交前 `Number(v)` |
| 必填字段没写进 `required` | 工具收到 `undefined` 直接崩 | 该必填就写进数组 |
| 没写 `additionalProperties: false` | 前端多传的字段会原样落到工具 | 想严格就显式写上 |
| 大文件内容塞进参数 | 413（默认上限 1MB） | 传文件路径 |
| 默认值只在文档里写了、Schema 里没写 | 不传就没有该键 | 用 `default` 让后端自动补 |
| 文件路径参数没告诉前端能选什么格式 | 用户随便选文件、提交后才报错 | 文件类参数加 `"x-file-extensions": [".tif",".tiff"]`，接口会返回 `accept`/`fileExtensions` 供前端过滤，提交时后端也会校验 |

---

## 五、让进度条真的动起来

```python
total = len(files)
for i, f in enumerate(files, 1):
    process(f)
    if i % max(1, total // 100) == 0 or i == total:   # 别每个文件都上报，几百次就够了
        ctx.step(i, total, stage="处理文件", message=os.path.basename(f))
```

原则：

- **上报频率**：整任务 100~500 次足够。太密会写库 + 推 SSE，得不偿失（后端会限流式落盘，但没必要）；
- **`stage`** 用来分段（读取 → 清洗 → 计算 → 导出），前端可以用它显示当前阶段；
- **长时间没进度**：前端仍显示"运行中"，SSE 有 15 秒心跳；超时看 `timeoutMs`；
- **取消**：后端会杀整个进程树（Windows `taskkill /T /F`），所以工具里能加 `try/finally` 清理临时文件更好；
- **不要用 stdout 打进度条**（`\r` 刷新的那种），因为进度按行解析，用 `ctx.progress` 或 stderr。

---

## 六、自测清单

```bash
# 1) 清单有没有写对（看 errors/warnings）
curl http://127.0.0.1:8787/api/v1/system/tools/diagnostics

# 2) 工具能不能被识别、命令拼得对不对
curl http://127.0.0.1:8787/api/v1/tools/my-tool | grep -A3 commandPreview

# 3) 参数接口（前端会怎么渲染）
curl http://127.0.0.1:8787/api/v1/tools/my-tool/params

# 4) 提交一个任务
curl -X POST http://127.0.0.1:8787/api/v1/tasks -H "Content-Type: application/json" \
  -d '{"toolId":"my-tool","params":{"inputPath":"D:/data/a.csv"}}'

# 5) 看进度 / 日志 / 结果 / 产物
curl http://127.0.0.1:8787/api/v1/tasks/<id>/progress
curl http://127.0.0.1:8787/api/v1/tasks/<id>/logs?tail=50
curl http://127.0.0.1:8787/api/v1/tasks/<id>/artifacts
```

不用起服务也能单测工具（把工具当普通脚本跑）：

```bash
# 手动造一个 params.json，然后
node tools/my-node-tool/main.mjs --params ./params.json
uv run python tools/my-python-tool/main.py --params ./params.json
```

---

## 七、排障

| 现象 | 原因 / 处理 |
| --- | --- |
| 工具不出现在列表 | `GET /api/v1/system/tools/diagnostics` 看错误：清单 JSON 语法、必填字段缺失、`entry` 路径不存在、ID 重复、runtime 未配置 |
| `COMMAND_NOT_FOUND` | 运行时命令不可用：`GET /api/v1/system/runtimes` 看探测结果；改 `DTOOL_PYTHON` / `DTOOL_NODE` |
| 任务秒失败、日志一片空白 | 看 `GET /api/v1/tasks/{id}` 的 `error.detail`（存放 stderr 尾部） |
| 中文乱码 | exe 工具加 `"encoding": "gbk"`；Python 已在后端强制 `PYTHONIOENCODING=utf-8` |
| Python 报 `ModuleNotFoundError` | 依赖没装在工具目录的环境里：加 `pyproject.toml`/`requirements.txt`，或在 `command` 里 `--with 包名` |
| 提交后一直 `queued` | 并发满了：看 `GET /api/v1/tasks/stats` 的 `queue`；调整 `queue.maxConcurrent` 或工具清单的 `concurrency` |
| 进度一直不动 | 工具没上报，或者缓冲没刷（Python 加 `flush=True`／用 SDK；Node 用 `fs.writeSync`） |
| 服务重启后任务变失败 | 设计如此（`SERVICE_RESTARTED`），用 `POST /api/v1/tasks/{id}/retry` 重跑 |
| 产物列表为空 | 工具没写进 `DTOOL_OUTPUT_DIR`；或清单里关了 `output.collectArtifacts` |
