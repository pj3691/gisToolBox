/**
 * cli.h —— 极简参数解析 / 日志 / 进度输出（无第三方依赖）
 */
#pragma once

#include <initializer_list>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace gis {

struct Options {
    std::map<std::string, std::string> values;
    std::set<std::string> flags;
    std::vector<std::string> positional;

    bool hasFlag(const std::string &name) const { return flags.count(name) > 0; }
    bool hasValue(const std::string &name) const { return values.count(name) > 0; }
    std::string get(const std::string &name, const std::string &def = "") const;
    int getInt(const std::string &name, int def) const;
    double getDouble(const std::string &name, double def) const;
};

/**
 * 解析命令行："-x v" 与 "--x v" 均识别为值项；出现在 flagNames 中的 "--name"
 * 识别为布尔开关；其余为位置参数。值项缺少取值时报错退出。
 */
Options parseArgs(int argc, char **argv, std::initializer_list<const char *> flagNames);

// 输出错误并以退出码 1 结束。code 用于 JSON 模式下上报业务错误码（默认通用 TOOL_ERROR），
// 例如地形瓦片解码/校验失败传 "TILE_INVALID"，让平台与前端能区分具体原因。
[[noreturn]] void fail(const std::string &msg, const std::string &code = "TOOL_ERROR");
void info(const std::string &msg);
void warn(const std::string &msg);
// 单行进度刷新（百分比变化时输出）
void progress(const std::string &label, size_t done, size_t total);

// ---------------------------------------------------------------------------
// JSON 事件协议（可选）—— 供上层任务平台消费。默认关闭，命令行行为与以往完全一致。
//
// 启用：环境变量 DTOOL_PROTOCOL=jsonl（或 json），或调用 setJsonEvents(true)。
// 事件格式见 gisToolBox/schema/tool-protocol.schema.json：
//   {"type":"log","level":"info","message":"..."}
//   {"type":"progress","percent":12.5,"stage":"层级 3","current":42,"total":100,"message":"42/100"}
//   {"type":"result","data":{...}}
//   {"type":"artifact","path":"...","kind":"directory","fileCount":123}
//   {"type":"error","code":"...","message":"..."}
// ---------------------------------------------------------------------------
bool jsonEvents();
void setJsonEvents(bool on);
// 转义成 JSON 字符串内容（UTF-8 中文原样保留，只转义引号/反斜杠/控制字符）
std::string jsonEscape(const std::string &s);
// 声明层级计划：让 progress() 能把「第 z 层 + 层内百分比」换算成整个任务的总体百分比
void setLevelPlan(int minLevel, int maxLevel);
void setCurrentLevel(int level);
// 任务结束时上报结构化结果（jsonBody 为 JSON 对象正文，如 "{\"tiles\":123}"）
void emitResult(const std::string &jsonBody);
// 上报错误事件（非 fail() 的失败路径也可用；任务成败最终仍由进程退出码决定）
void emitError(const std::string &code, const std::string &message);
// 上报产物；kind 传 "directory" 表示目录型产物（瓦片集）
void emitArtifact(const std::string &path, const std::string &kind = "", long long fileCount = -1);

} // namespace gis
