# 接入一个 exe 数据处理工具

把 `tool.json.template` 复制到 `tools/<你的目录>/tool.json`，然后按下面四步改。

## 1. `entry` 指向 exe

```json
"runtime": "exe",
"entry": "bin/MyTool.exe"
```

- 相对路径按 **tool.json 所在目录** 解析，也支持绝对路径（例如 `"D:/tools/MyTool.exe"`）。
- `runtime: "exe"` 时后端直接用这个文件启动进程，不会套任何解释器。

## 2. 参数怎么传

### 方式一：映射到命令行（CLI 工具首选）

```json
"args": [
  "-i", "{params.inputPath}",
  "-o", "{outputDir}",
  ["--mode", "{params.mode}"],
  ["--threads", "{params.threads}"],
  ["--resume", "{params.resume}"]
],
"passParamsArgs": false
```

- `{params.字段名}` 取参数值，支持点号取嵌套（`{params.advanced.retry}`）；
- **数组元素是「可选参数组」**：组里任何一个参数没填，整组都不输出 —— 不会出现 `--threads` 后面跟空值，也不会留下悬空开关；
- 布尔开关：`["--resume", "{params.resume}"]`，为 `true` 时输出 `--resume`，为 `false` 时整组省略；
- 必填参数直接展开即可（如 `-i`）；
- `passParamsArgs: false` 表示不要再追加 `--params <参数文件>`。

### 方式二：传 JSON 参数文件

exe 若能读 JSON，就让平台把参数写成文件（更省事，参数再多也不用改 args）：

```json
"args": ["--params", "{paramsFile}", "--out", "{outputDir}"]
```

`{paramsFile}` 是参数文件绝对路径（内容 = 校验并补默认值后的参数）。
args 里出现 `{paramsFile}` 时，平台不再自动追加 `--params`。

### 其它可用占位符

`{entry}` `{taskDir}` `{outputDir}` `{resultFile}` `{taskId}` `{toolDir}`。

### exe 还能直接读环境变量

| 变量 | 含义 |
| --- | --- |
| `DTOOL_PARAMS_FILE` | 参数文件绝对路径 |
| `DTOOL_OUTPUT_DIR` | 产物目录（把结果写这里会被自动登记为产物） |
| `DTOOL_TASK_DIR` | 任务目录 |
| `DTOOL_RESULT_FILE` | 结果文件路径（默认 `<产物目录>/result.json`） |
| `DTOOL_TASK_ID` / `DTOOL_TOOL_ID` | 任务与工具 ID |

## 3. 中文乱码

中文 Windows 上很多 exe 输出的是 GBK，默认按 UTF-8 解码会变乱码。加一行就行：

```json
"encoding": "gbk"
```

可选值：`utf8` / `gbk` / `gb18030` / `big5` / `latin1` / `utf16le`。

## 4. 进度与结果（可选但强烈建议）

exe 往 stdout 打 **一行一个 JSON** 就能获得实时进度（协议见 `schema/tool-protocol.schema.json`）：

```
{"type":"progress","percent":10,"stage":"读取数据"}
{"type":"log","level":"info","message":"共 12000 条"}
{"type":"progress","percent":55,"stage":"计算","current":5500,"total":10000}
{"type":"artifact","path":"result.csv"}
{"type":"result","data":{"rows":10000}}
```

打不出干净 JSON 的 exe 也没关系：

- 其他行会被当作普通日志收集，`GET /api/v1/tasks/{id}/logs` 能查到；
- 结果可以写在 `<产物目录>/result.json`，任务成功后后端会读它；
- 产物目录里的文件会被自动登记为产物，可用 `GET /api/v1/tasks/{id}/artifacts` 下载。

## 5. 依赖 DLL / 运行时目录

exe 和依赖库不在同一目录时，用 `pathPrepend` 把运行时目录**前置到 PATH**
（Windows 加载 DLL 只认「exe 所在目录」和 PATH 两处）：

```json
"pathPrepend": ["{toolsDir}/_shared/gdal"],
"env": {
  "PROJ_DATA": "{toolsDir}/_shared/gdal/proj_data",
  "GDAL_DATA": "{toolsDir}/_shared/gdal/gdal_data"
}
```

- `{toolsDir}` = `tools/` 根目录（适合放多个工具共享的运行时，如 `tools/_shared/gdal/`）；
- `{toolDir}` = 当前工具自己的目录；
- 想让工具目录**完全自包含**：把依赖目录放进工具目录，路径写成 `{toolDir}/gdal/...`。

> 实测提醒：像 GDAL/PROJ 这类库，光给 PATH 还不够 —— exe 旁边没有 `proj_data/` 时必须同时给
> `PROJ_DATA`，否则重投影阶段会报 `Cannot find proj.db`。

## 6. 自测

```bash
# 1) 让后端重新扫描工具目录
curl -X POST http://127.0.0.1:8787/api/v1/system/tools/reload
# 2) 看看参数接口是否正常
curl http://127.0.0.1:8787/api/v1/tools/my-exe-tool/params

# 3) 提交一个任务
curl -X POST http://127.0.0.1:8787/api/v1/tasks \
  -H "Content-Type: application/json" \
  -d "{\"toolId\":\"my-exe-tool\",\"params\":{\"inputPath\":\"D:/data/a.shp\"}}"
```

工具详情接口（`GET /api/v1/tools/my-exe-tool`）里的 `commandPreview` 字段会显示后端实际拼出来的命令行，
接 exe 时先用它核对一遍最省事。
