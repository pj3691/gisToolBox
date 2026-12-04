/**
 * gis-terrain —— DEM TIFF → Cesium quantized-mesh (.terrain) 地形切片
 *
 * 用法:
 *   gis-terrain -i dem.tif -o ./terrain-out [选项]
 *
 * 选项:
 *   -i <文件>           输入 DEM（GeoTIFF 等 GDAL 支持格式，取第一波段）
 *   -o <目录>           输出目录（生成 {z}/{x}/{y}.terrain，y 为 TMS 约定，自南起算）
 *   --min-level <n>     最小层级（默认 0）
 *   --max-level <n>     最大层级（默认按源分辨率自动推算）
 *   --tile-size <n>     网格边长（默认 65，含边界重叠顶点）
 *   --nodata <v>        覆盖源文件的 nodata 值
 *   --resampling <算法> nearest|bilinear|cubic|cubicspline|average|mode|
 *                       min|max|med|q1|q3（默认 average，与 ctb 一致）
 *   --threads <n>       并行线程数（默认 = CPU 核数）
 *   --help              显示帮助
 *
 * 输出: {z}/{x}/{y}.terrain（quantized-mesh-1.0，未压缩）+ layer.json
 */
#include <atomic>
#include <climits>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "cli.h"
#include "dataset.h"
#include "profile.h"
#include "quantized_mesh.h"

namespace fs = std::filesystem;
using namespace gis;

namespace {

const char *kHelp =
    "gis-terrain: DEM TIFF -> Cesium quantized-mesh (.terrain) 切片\n"
    "用法: gis-terrain -i <dem.tif> -o <输出目录> [选项]\n"
    "  --min-level <n>      最小层级（默认 0）\n"
    "  --max-level <n>      最大层级（默认按源分辨率自动推算）\n"
    "  --tile-size <n>      网格边长（默认 65）\n"
    "  --nodata <v>         覆盖源文件 nodata 值\n"
    "  --resampling <算法>  nearest|bilinear|cubic|cubicspline|average|...\n"
    "                       （默认 average）\n"
    "  --fill-distance <n>  nodata 预填充搜索半径（像素，默认 100）\n"
    "  --no-fill            跳过 nodata 预填充（空洞就地置 0，CesiumLab 同款）\n"
    "  --resume             跳过已存在的瓦片（断点续切）\n"
    "  --threads <n>        并行线程数（默认 = CPU 核数）\n"
    "  --help               显示本帮助\n"
    "输出: {z}/{x}/{y}.terrain（y 为 TMS 约定）+ layer.json\n";

// 自动最大层级：第一个网格分辨率不粗于源分辨率的层级
int autoMaxLevel(double srcResDeg, int tileSize) {
    for (int z = 0; z <= 22; ++z) {
        double tileRes = 360.0 / (tileCountX(z, Profile::Geodetic) * (tileSize - 1));
        if (tileRes <= srcResDeg) return z;
    }
    return 22;
}

struct LevelStat {
    int minX = 0, maxX = -1;
    std::atomic<int> minYTms{INT_MAX};
    std::atomic<int> maxYTms{-1}; // TMS 坐标（自南）
    std::atomic<size_t> written{0};
};

} // namespace

int main(int argc, char **argv) {
    GdalInit gdal;

    Options opts = parseArgs(argc, argv, {"help", "no-fill", "resume"});
    if (opts.hasFlag("help")) {
        std::printf("%s", kHelp);
        return 0;
    }
    std::string input = opts.get("i"), output = opts.get("o");
    if (input.empty() || output.empty()) {
        std::fprintf(stderr, "%s", kHelp);
        fail("必须指定 -i 与 -o");
    }
    if (!fs::exists(input)) fail("输入文件不存在: " + input);

    int tileSize = opts.getInt("tile-size", 65);
    if (tileSize < 5 || tileSize > 256) fail("--tile-size 需在 5~256 之间");
    int minLevel = opts.getInt("min-level", 0);
    GDALResampleAlg resamp;
    if (!parseResampling(opts.get("resampling", "average"), resamp))
        fail("未知重采样算法: " + opts.get("resampling"));
    int threads = opts.getInt("threads", (int)std::thread::hardware_concurrency());
    if (threads < 1) threads = 1;
    bool resume = opts.hasFlag("resume");

    RasterDem dem(input);
    if (opts.hasValue("nodata")) dem.overrideNoData(opts.getDouble("nodata", 0));

    // 数据级 nodata 预填充（ctb 要求用户自行完成的预处理，此处自动化）：
    // 用 GDALFillNodata 一次性填平空洞，所有线程从填好的副本读取。
    // 无接缝的关键：空洞填充与瓦片无关（位置的纯函数）——逐瓦片独立
    // 填充/求解会因两侧有效数据不同产生接缝台阶。配套保证见 readGrid
    // 的顶点对齐采样与切片循环内的残余空洞置 0。
    std::string workPath = input;
    std::string tempFill;
    if (dem.hasNoData() && !opts.hasFlag("no-fill")) {
        double fillDist = opts.getDouble("fill-distance", 100);
        std::string tmpName = "gis-terrain-fill-" +
                              std::to_string((long long)std::time(nullptr)) + ".tif";
        tempFill = createFilledTempCopy(
            dem.handle(), dem.noDataValue(), fillDist,
            (fs::temp_directory_path() / tmpName).string());
        if (!tempFill.empty()) {
            workPath = tempFill;
            info("检测到 nodata：已用 GDALFillNodata 生成预填充临时副本（搜索半径 " +
                 std::to_string((int)fillDist) + " 像素）");
        } else {
            warn("nodata 预填充失败，空洞将就地置 0（CesiumLab 同款），大空洞区域可能出现平坦台地");
        }
    }

    int maxLevel = opts.hasValue("max-level")
                       ? opts.getInt("max-level", 0)
                       : autoMaxLevel(dem.resolutionDeg(), tileSize);
    if (maxLevel < minLevel) fail("--max-level 不能小于 --min-level");
    // 告知进度模块层级计划：JSON 模式下才能把「层内百分比」换算成整个任务的总体百分比
    setLevelPlan(minLevel, maxLevel);

    const GeoBounds dataBounds = dem.bounds();
    info("输入: " + input + "  (" + std::to_string(dem.width()) + "x" +
         std::to_string(dem.height()) + ", 分辨率≈" +
         std::to_string(dem.resolutionDeg()) + " 度/像素)");
    info("数据范围: [" + std::to_string(dataBounds.west) + ", " +
         std::to_string(dataBounds.south) + "] - [" +
         std::to_string(dataBounds.east) + ", " +
         std::to_string(dataBounds.north) + "]");
    info("层级: " + std::to_string(minLevel) + " ~ " + std::to_string(maxLevel) +
         "，网格 " + std::to_string(tileSize) + "x" + std::to_string(tileSize) +
         "，线程 " + std::to_string(threads));

    std::vector<LevelStat> stats(maxLevel + 1);
    std::mutex logMutex;

    auto processLevel = [&](int z) {
        TileRange range = tileRangeForBounds(z, dataBounds, Profile::Geodetic);
        int ny = tileCountY(z, Profile::Geodetic);
        LevelStat &stat = stats[z];
        stat.minX = range.minX;
        stat.maxX = range.maxX;

        std::atomic<int> next{0};
        std::atomic<size_t> done{0};
        size_t total = range.count();

        // 登记瓦片写入/跳过（维护 layer.json 的 TMS y 范围）
        auto noteTile = [&](int yTms) {
            stat.written++;
            int prev = stat.minYTms.load();
            while (prev > yTms && !stat.minYTms.compare_exchange_weak(prev, yTms)) {}
            prev = stat.maxYTms.load();
            while (prev < yTms && !stat.maxYTms.compare_exchange_weak(prev, yTms)) {}
        };

        auto worker = [&]() {
            // 每线程独立打开数据集（GDAL 只读数据集跨线程各自持有句柄是安全的）
            RasterDem local(workPath);
            if (opts.hasValue("nodata")) local.overrideNoData(opts.getDouble("nodata", 0));

            while (true) {
                int idx = next.fetch_add(1);
                if (idx >= (int)total) break;
                int w = range.maxX - range.minX + 1;
                int x = range.minX + idx % w;
                int yNorth = range.minY + idx / w; // 内部 y 自北

                TileXY t{z, x, yNorth};
                GeoBounds tb = tileBounds(t, Profile::Geodetic);
                int yTms = ny - 1 - yNorth;
                std::string path = output + "/" + std::to_string(z) + "/" +
                                   std::to_string(x) + "/" + std::to_string(yTms) +
                                   ".terrain";

                // --resume：跳过已存在的瓦片（大任务中断后可续切）
                if (resume && fs::exists(path)) {
                    noteTile(yTms);
                    // 取号与上报必须放进同一把锁：否则多线程下先取号的后上报，进度会回退
                    std::lock_guard<std::mutex> lock(logMutex);
                    size_t d = done.fetch_add(1) + 1;
                    progress("层级 " + std::to_string(z), d, total);
                    continue;
                }

                RasterDem::Grid grid = local.readGrid(tb, tileSize, resamp);

                if (grid.validCount == 0) {
                    // 完全无数据的瓦片跳过
                } else {
                    // 残余空洞就地置 0（对齐 CesiumLab TileData::mesh 的
                    // NODATA→0.0，docs/reverse-engineering/terrain-slice §4.4）：预填充已处理数据
                    // 内部空洞，此处兜底数据边界外/超搜索半径的部分。
                    // 不做逐瓦片调和填充——调和面依赖整块瓦片的有效数据，
                    // 空洞跨缝时两侧边界条件不同 → 接缝凸起；置 0 只依赖
                    // 位置，两侧结果恒一致。
                    for (size_t i = 0; i < grid.heights.size(); ++i) {
                        if (grid.invalid[i]) grid.heights[i] = 0.0;
                    }
                    HeightGrid hg;
                    hg.size = tileSize;
                    hg.heights = std::move(grid.heights);
                    hg.bounds = tb;
                    // 量化范围只统计有效值（CesiumLab fillTile 语义），
                    // 空洞 0 不拉宽量化区间
                    hg.minH = grid.minH;
                    hg.maxH = grid.maxH;
                    hg.hasRange = true;
                    std::vector<uint8_t> blob = encodeQuantizedMesh(hg);

                    std::error_code ec;
                    fs::create_directories(fs::path(path).parent_path(), ec);
                    std::ofstream f(path, std::ios::binary);
                    if (!f) {
                        std::lock_guard<std::mutex> lock(logMutex);
                        warn("无法写入: " + path);
                    } else {
                        f.write((const char *)blob.data(), (std::streamsize)blob.size());
                        noteTile(yTms);
                    }
                }
                // 取号与上报必须放进同一把锁：否则多线程下先取号的后上报，进度会回退
                std::lock_guard<std::mutex> lock(logMutex);
                size_t d = done.fetch_add(1) + 1;
                progress("层级 " + std::to_string(z), d, total);
            }
        };

        std::vector<std::thread> pool;
        for (int i = 0; i < threads; ++i) pool.emplace_back(worker);
        for (auto &t : pool) t.join();

        if (stat.maxYTms < stat.minYTms) {
            stat.minYTms = 0;
            stat.maxYTms = -1;
        }
    };

    for (int z = minLevel; z <= maxLevel; ++z) {
        setCurrentLevel(z);
        processLevel(z);
    }

    // ---------- layer.json ----------
    std::string json = "{\n";
    json += "  \"format\": \"quantized-mesh-1.0\",\n";
    json += "  \"version\": \"1.0.0\",\n";
    json += "  \"scheme\": \"tms\",\n";
    json += "  \"tiles\": [\"{z}/{x}/{y}.terrain\"],\n";
    json += "  \"minzoom\": " + std::to_string(minLevel) + ",\n";
    json += "  \"maxzoom\": " + std::to_string(maxLevel) + ",\n";
    char buf[256];
    std::snprintf(buf, sizeof(buf), "%.10g, %.10g, %.10g, %.10g",
                  dataBounds.west, dataBounds.south, dataBounds.east, dataBounds.north);
    json += std::string("  \"projection\": \"EPSG:4326\",\n  \"bounds\": [") + buf + "],\n";
    json += "  \"available\": [\n";
    bool firstLevel = true;
    for (int z = minLevel; z <= maxLevel; ++z) {
        LevelStat &s = stats[z];
        if (!firstLevel) json += ",\n";
        firstLevel = false;
        if (s.maxX >= s.minX && s.maxYTms >= s.minYTms && s.written > 0) {
            json += "    [{\"startX\": " + std::to_string(s.minX) +
                    ", \"startY\": " + std::to_string(s.minYTms) +
                    ", \"endX\": " + std::to_string(s.maxX) +
                    ", \"endY\": " + std::to_string(s.maxYTms) + "}]";
        } else {
            json += "    []";
        }
    }
    json += "\n  ]\n}\n";

    fs::create_directories(output);
    std::ofstream layerJson(output + "/layer.json");
    layerJson << json;
    layerJson.close();

    size_t totalWritten = 0;
    for (int z = minLevel; z <= maxLevel; ++z) totalWritten += stats[z].written;
    if (!tempFill.empty()) {
        std::error_code ec;
        fs::remove(tempFill, ec);
    }
    info("完成: 共写入 " + std::to_string(totalWritten) + " 个瓦片 -> " + output);
    info("layer.json 已生成");

    // JSON 模式：上报结构化结果 + 目录型产物（整个瓦片目录，逐文件登记没有意义）
    {
        char boundsBuf[256];
        std::snprintf(boundsBuf, sizeof(boundsBuf), "%.10g, %.10g, %.10g, %.10g",
                      dataBounds.west, dataBounds.south, dataBounds.east, dataBounds.north);
        emitResult(std::string("{\"tool\":\"gis-terrain\",\"input\":\"") + jsonEscape(input) +
                   "\",\"output\":\"" + jsonEscape(output) +
                   "\",\"minzoom\":" + std::to_string(minLevel) +
                   ",\"maxzoom\":" + std::to_string(maxLevel) +
                   ",\"tileSize\":" + std::to_string(tileSize) +
                   ",\"tilesWritten\":" + std::to_string(totalWritten) +
                   ",\"scheme\":\"tms\",\"projection\":\"EPSG:4326\"" +
                   ",\"bounds\":[" + boundsBuf + "]" +
                   ",\"layerJson\":\"" + jsonEscape(output + "/layer.json") + "\"}");
        emitArtifact(output, "directory", (long long)totalWritten);
    }
    return 0;
}
