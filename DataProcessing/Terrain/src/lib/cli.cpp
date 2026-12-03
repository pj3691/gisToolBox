#include "cli.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace gis {

namespace {
// JSON 事件模式状态（默认关闭，命令行行为完全不变）
bool g_jsonProbed = false;
bool g_jsonEnabled = false;
int g_planMinLevel = -1;   // 层级计划：最小层级
int g_planLevelCount = 0;  // 层级计划：总层数（0 = 未知，退化为层内百分比）
int g_currentLevel = -1;   // 当前正在切的层级

// 往 stdout 打一行 JSON 并立即刷新：进度必须实时到达调用方
void emitRaw(const std::string &line) {
    std::printf("%s\n", line.c_str());
    std::fflush(stdout);
}
} // namespace

std::string Options::get(const std::string &name, const std::string &def) const {
    auto it = values.find(name);
    return it == values.end() ? def : it->second;
}

int Options::getInt(const std::string &name, int def) const {
    auto it = values.find(name);
    if (it == values.end()) return def;
    try {
        return std::stoi(it->second);
    } catch (...) {
        fail("参数 " + name + " 不是合法整数: " + it->second);
    }
}

double Options::getDouble(const std::string &name, double def) const {
    auto it = values.find(name);
    if (it == values.end()) return def;
    try {
        return std::stod(it->second);
    } catch (...) {
        fail("参数 " + name + " 不是合法数值: " + it->second);
    }
}

Options parseArgs(int argc, char **argv, std::initializer_list<const char *> flagNames) {
    Options opts;
    std::set<std::string> knownFlags;
    for (const char *f : flagNames) knownFlags.insert(f);

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg.size() > 1 && arg[0] == '-' && arg != "-") {
            std::string name = arg;
            while (!name.empty() && name[0] == '-') name.erase(0, 1);
            if (name.empty()) fail("非法参数: " + arg);
            if (knownFlags.count(name)) {
                opts.flags.insert(name);
            } else {
                if (i + 1 >= argc) fail("参数 " + arg + " 缺少取值");
                opts.values[name] = argv[++i];
            }
        } else {
            opts.positional.push_back(arg);
        }
    }
    return opts;
}

void fail(const std::string &msg, const std::string &code) {
    // JSON 模式下额外上报一条 error 事件，让平台拿到准确原因；stderr 仍保留人类可读副本便于排查
    if (jsonEvents())
        emitRaw("{\"type\":\"error\",\"code\":\"" + jsonEscape(code) + "\",\"message\":\"" + jsonEscape(msg) + "\"}");
    std::fprintf(stderr, "[错误] %s\n", msg.c_str());
    std::exit(1);
}

void info(const std::string &msg) {
    if (jsonEvents()) {
        emitRaw("{\"type\":\"log\",\"level\":\"info\",\"message\":\"" + jsonEscape(msg) + "\"}");
        return;
    }
    std::printf("%s\n", msg.c_str());
    std::fflush(stdout);
}

void warn(const std::string &msg) {
    if (jsonEvents()) {
        // 警告是非致命信息：JSON 模式下走 stdout 的 log 事件，
        // 若仍写 stderr，平台会按 error 级别收集，语义就错了
        emitRaw("{\"type\":\"log\",\"level\":\"warn\",\"message\":\"" + jsonEscape(msg) + "\"}");
        return;
    }
    std::fprintf(stderr, "[警告] %s\n", msg.c_str());
}

void progress(const std::string &label, size_t done, size_t total) {
    static int lastPct = -1;
    static std::string lastLabel;
    if (total == 0) return;
    int pct = (int)((done * 100) / total);

    if (jsonEvents()) {
        // 上报频率与人类可读模式完全一致：层内整数百分比变化时输出一次
        bool labelChanged = (label != lastLabel);
        if (!labelChanged && pct == lastPct) return;
        lastLabel = label;
        lastPct = pct;

        double ratio = (double)done / (double)total;
        double overall = (double)pct;
        if (g_planLevelCount > 0 && g_currentLevel >= g_planMinLevel) {
            // 「第几层 + 层内进度」换算成总体百分比：
            // 层级是串行处理的，所以已完成层数 + 当前层内的比例 就是总体比例
            double levelIndex = (double)(g_currentLevel - g_planMinLevel) + ratio;
            overall = levelIndex * 100.0 / (double)g_planLevelCount;
        }
        if (overall < 0.0) overall = 0.0;
        if (overall > 100.0) overall = 100.0;

        char line[1024];
        std::snprintf(line, sizeof(line),
                      "{\"type\":\"progress\",\"percent\":%.2f,\"stage\":\"%s\","
                      "\"current\":%zu,\"total\":%zu,\"message\":\"%zu/%zu\"}",
                      overall, jsonEscape(label).c_str(), done, total, done, total);
        emitRaw(line);
        return;
    }

    if (label != lastLabel) {
        lastPct = -1;
        lastLabel = label;
        std::printf("%s ...\n", label.c_str());
    }
    if (pct != lastPct) {
        lastPct = pct;
        std::printf("  %3d%% (%zu/%zu)\r", pct, done, total);
        std::fflush(stdout);
        if (done == total) std::printf("\n");
    }
}

// ---------------------------------------------------------------- JSON 事件协议

bool jsonEvents() {
    if (!g_jsonProbed) {
        g_jsonProbed = true;
        const char *mode = std::getenv("DTOOL_PROTOCOL");
        if (mode && (std::strcmp(mode, "jsonl") == 0 || std::strcmp(mode, "json") == 0))
            g_jsonEnabled = true;
    }
    return g_jsonEnabled;
}

void setJsonEvents(bool on) {
    g_jsonProbed = true;
    g_jsonEnabled = on;
}

std::string jsonEscape(const std::string &s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8];
                std::snprintf(buf, sizeof(buf), "\\u%04x", (unsigned)c);
                out += buf;
            } else {
                out += (char)c; // UTF-8 字节原样保留
            }
        }
    }
    return out;
}

void setLevelPlan(int minLevel, int maxLevel) {
    g_planMinLevel = minLevel;
    g_planLevelCount = (maxLevel >= minLevel) ? (maxLevel - minLevel + 1) : 0;
}

void setCurrentLevel(int level) {
    g_currentLevel = level;
}

void emitResult(const std::string &jsonBody) {
    if (!jsonEvents()) return;
    emitRaw("{\"type\":\"result\",\"data\":" + (jsonBody.empty() ? std::string("null") : jsonBody) + "}");
}

void emitError(const std::string &code, const std::string &message) {
    if (!jsonEvents()) return;
    emitRaw("{\"type\":\"error\",\"code\":\"" + jsonEscape(code) +
            "\",\"message\":\"" + jsonEscape(message) + "\"}");
}

void emitArtifact(const std::string &path, const std::string &kind, long long fileCount) {
    if (!jsonEvents()) return;
    std::string line = "{\"type\":\"artifact\",\"path\":\"" + jsonEscape(path) + "\"";
    if (!kind.empty()) line += ",\"kind\":\"" + jsonEscape(kind) + "\"";
    if (fileCount >= 0) line += ",\"fileCount\":" + std::to_string(fileCount);
    line += "}";
    emitRaw(line);
}

} // namespace gis
