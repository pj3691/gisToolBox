/**
 * gis-imagery —— 栅格影像 → 金字塔图片切片（JPEG/PNG，XYZ 瓦片约定）
 *
 * 用法:
 *   gis-imagery -i image.tif -o ./imagery-out [选项]
 *
 * 选项:
 *   -i <文件>           输入影像（GeoTIFF 等 GDAL 支持格式）
 *   -o <目录>           输出目录（生成 {z}/{x}/{y}.jpg，XYZ 约定 y 自北起算）
 *   --min-level <n>     最小层级（默认 0）
 *   --max-level <n>     最大层级（默认按源分辨率自动推算）
 *   --tile-size <n>     瓦片边长像素（默认 256）
 *   --format <f>        jpeg|png（默认 jpeg）
 *   --quality <n>       JPEG 质量 1~100（默认 90）
 *   --profile <p>       geodetic|mercator（默认 geodetic）
 *   --resampling <算法> nearest|bilinear|cubic|cubicspline|average（默认 average）
 *   --threads <n>       并行线程数（默认 = CPU 核数）
 *   --help              显示帮助
 */
#include <algorithm>
#include <atomic>
#include <climits>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <cpl_string.h>
#include <gdal_priv.h>
#include <gdalwarper.h>
#include <ogr_spatialref.h>

#include "cli.h"
#include "dataset.h"
#include "profile.h"

namespace fs = std::filesystem;
using namespace gis;

namespace {

const char *kHelp =
    "gis-imagery: 栅格影像 -> XYZ 金字塔图片切片 (JPEG/PNG)\n"
    "用法: gis-imagery -i <image.tif> -o <输出目录> [选项]\n"
    "  --min-level <n>      最小层级（默认 0）\n"
    "  --max-level <n>      最大层级（默认自动）\n"
    "  --tile-size <n>      瓦片边长像素（默认 256）\n"
    "  --format <f>         jpeg|png（默认 jpeg）\n"
    "  --quality <n>        JPEG 质量 1~100（默认 90）\n"
    "  --profile <p>        geodetic|mercator（默认 geodetic）\n"
    "  --resampling <算法>  nearest|bilinear|cubic|cubicspline|average（默认 average）\n"
    "  --threads <n>        并行线程数（默认 = CPU 核数）\n"
    "  --help               显示本帮助\n"
    "输出: {z}/{x}/{y}.jpg|png（XYZ 约定，y 自北）+ layer.json\n";

int autoMaxLevel(double srcResDeg, int tileSize, Profile p) {
    for (int z = 0; z <= 22; ++z) {
        double tileRes = 360.0 / (tileCountX(z, p) * tileSize);
        if (tileRes <= srcResDeg) return z;
    }
    return 22;
}

std::string wkt4326() {
    OGRSpatialReference srs;
    srs.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
    srs.SetWellKnownGeogCS("WGS84");
    char *wkt = nullptr;
    srs.exportToWkt(&wkt);
    std::string result = wkt ? wkt : "";
    CPLFree(wkt);
    return result;
}

} // namespace

int main(int argc, char **argv) {
    GdalInit gdal;

    Options opts = parseArgs(argc, argv, {"help"});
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

    std::string format = opts.get("format", "jpeg");
    if (format != "jpeg" && format != "jpg" && format != "png")
        fail("--format 仅支持 jpeg|png");
    if (format == "jpg") format = "jpeg";
    std::string ext = format == "jpeg" ? "jpg" : "png";

    int tileSize = opts.getInt("tile-size", 256);
    if (tileSize < 16 || tileSize > 2048) fail("--tile-size 需在 16~2048 之间");
    int quality = opts.getInt("quality", 90);
    int minLevel = opts.getInt("min-level", 0);
    Profile profile = Profile::Geodetic;
    if (opts.get("profile", "geodetic") == "mercator") profile = Profile::Mercator;
    else if (opts.get("profile", "geodetic") != "geodetic") fail("--profile 仅支持 geodetic|mercator");
    GDALResampleAlg resamp;
    if (!parseResampling(opts.get("resampling", "average"), resamp))
        fail("未知重采样算法: " + opts.get("resampling"));
    int threads = opts.getInt("threads", (int)std::thread::hardware_concurrency());
    if (threads < 1) threads = 1;

    // ---------- 打开源数据，确定波段与层级 ----------
    GDALDataset *src = GDALDataset::Open(input.c_str(), GDAL_OF_RASTER | GDAL_OF_READONLY);
    if (!src) fail("无法打开影像: " + input);

    int srcBands = src->GetRasterCount();
    int useBands = std::min(srcBands, format == "jpeg" ? 3 : 4);
    if (format == "jpeg" && srcBands > 3)
        warn("JPEG 不支持 alpha，仅使用前 3 个波段");
    if (useBands < 1) fail("影像没有波段");

    RasterDem meta(input); // 复用其范围/分辨率计算（只用元信息）
    const GeoBounds dataBounds = meta.bounds();
    int maxLevel = opts.hasValue("max-level")
                       ? opts.getInt("max-level", 0)
                       : autoMaxLevel(meta.resolutionDeg(), tileSize, profile);
    if (maxLevel < minLevel) fail("--max-level 不能小于 --min-level");
    // 告知进度模块层级计划：JSON 模式下才能把「层内百分比」换算成整个任务的总体百分比
    setLevelPlan(minLevel, maxLevel);

    info("输入: " + input + "  (" + std::to_string(src->GetRasterXSize()) + "x" +
         std::to_string(src->GetRasterYSize()) + ", " + std::to_string(useBands) + " 波段)");
    info("输出格式: " + format + ", 瓦片 " + std::to_string(tileSize) + "px, 层级 " +
         std::to_string(minLevel) + "~" + std::to_string(maxLevel));

    GDALDriver *outDriver = GetGDALDriverManager()->GetDriverByName(
        format == "jpeg" ? "JPEG" : "PNG");
    if (!outDriver) fail(std::string("GDAL 缺少 ") + format + " 驱动");
    std::string wktDst = wkt4326();
    GDALClose(src);

    struct LevelStat {
        int minX = 0, maxX = -1;
        std::atomic<int> minY{INT_MAX};
        std::atomic<int> maxY{-1};
        std::atomic<size_t> written{0};
    };
    std::vector<LevelStat> stats(maxLevel + 1);
    std::mutex logMutex;

    auto processLevel = [&](int z) {
        TileRange range = tileRangeForBounds(z, dataBounds, profile);
        LevelStat &stat = stats[z];
        stat.minX = range.minX;
        stat.maxX = range.maxX;

        std::atomic<int> next{0};
        std::atomic<size_t> done{0};
        size_t total = range.count();

        auto worker = [&]() {
            GDALDataset *localSrc =
                GDALDataset::Open(input.c_str(), GDAL_OF_RASTER | GDAL_OF_READONLY);
            GDALDriver *mem = GetGDALDriverManager()->GetDriverByName("MEM");

            while (true) {
                int idx = next.fetch_add(1);
                if (idx >= (int)total) break;
                int w = range.maxX - range.minX + 1;
                int x = range.minX + idx % w;
                int y = range.minY + idx / w; // y 自北，即 XYZ 约定

                TileXY t{z, x, y};
                GeoBounds tb = tileBounds(t, profile);

                // 目标 MEM 数据集（地理配准为 EPSG:4326 经纬度网格；
                // mercator 切片同样以地理坐标配准，由 GDAL 完成投影变换）
                GDALDataset *dst = mem->Create("", tileSize, tileSize, useBands, GDT_Byte, nullptr);
                double gt[6] = {tb.west, tb.width() / tileSize, 0,
                                tb.north, 0, -tb.height() / tileSize};
                dst->SetGeoTransform(gt);
                dst->SetProjection(wktDst.c_str());

                GDALWarpOptions *wo = GDALCreateWarpOptions();
                wo->hSrcDS = localSrc;
                wo->hDstDS = dst;
                wo->nBandCount = useBands;
                wo->panSrcBands = (int *)CPLMalloc(sizeof(int) * useBands);
                wo->panDstBands = (int *)CPLMalloc(sizeof(int) * useBands);
                for (int b = 0; b < useBands; ++b) {
                    wo->panSrcBands[b] = b + 1;
                    wo->panDstBands[b] = b + 1;
                }
                wo->eResampleAlg = resamp;
                wo->dfWarpMemoryLimit = 64.0 * 1024 * 1024;
                wo->papszWarpOptions = CSLSetNameValue(wo->papszWarpOptions, "INIT_DEST", "0");
                wo->pTransformerArg = GDALCreateGenImgProjTransformer2(localSrc, dst, nullptr);
                if (wo->pTransformerArg) {
                    wo->pfnTransformer = GDALGenImgProjTransform;
                    GDALWarpOperation op;
                    if (op.Initialize(wo) == CE_None) op.ChunkAndWarpImage(0, 0, tileSize, tileSize);
                }
                if (wo->pTransformerArg) GDALDestroyGenImgProjTransformer(wo->pTransformerArg);
                wo->pTransformerArg = nullptr;
                GDALDestroyWarpOptions(wo);

                // 编码写出
                std::string dir = output + "/" + std::to_string(z) + "/" + std::to_string(x);
                std::string path = dir + "/" + std::to_string(y) + "." + ext;
                std::error_code ec;
                fs::create_directories(dir, ec);

                char **createOptions = nullptr;
                if (format == "jpeg") {
                    char qbuf[32];
                    std::snprintf(qbuf, sizeof(qbuf), "%d", quality);
                    createOptions = CSLSetNameValue(createOptions, "QUALITY", qbuf);
                }
                GDALDataset *written =
                    outDriver->CreateCopy(path.c_str(), dst, FALSE, createOptions, nullptr, nullptr);
                CSLDestroy(createOptions);
                if (written) {
                    GDALClose(written);
                    stat.written++;
                    int prev = stat.minY.load();
                    while (prev > y && !stat.minY.compare_exchange_weak(prev, y)) {}
                    prev = stat.maxY.load();
                    while (prev < y && !stat.maxY.compare_exchange_weak(prev, y)) {}
                } else {
                    std::lock_guard<std::mutex> lock(logMutex);
                    warn("写瓦片失败: " + path);
                }
                GDALClose(dst);

                // 取号与上报必须放进同一把锁：否则多线程下先取号的后上报，进度会回退
                std::lock_guard<std::mutex> lock(logMutex);
                size_t d = done.fetch_add(1) + 1;
                progress("层级 " + std::to_string(z), d, total);
            }
            GDALClose(localSrc);
        };

        std::vector<std::thread> pool;
        for (int i = 0; i < threads; ++i) pool.emplace_back(worker);
        for (auto &t : pool) t.join();

        if (stat.maxY < stat.minY) {
            stat.minY = 0;
            stat.maxY = -1;
        }
    };

    for (int z = minLevel; z <= maxLevel; ++z) {
        setCurrentLevel(z);
        processLevel(z);
    }

    // ---------- layer.json ----------
    std::string json = "{\n";
    json += "  \"format\": \"xyz-tiles\",\n";
    json += "  \"version\": \"1.0.0\",\n";
    json += "  \"scheme\": \"slippyMap\",\n";
    json += "  \"tiles\": [\"{z}/{x}/{y}." + ext + "\"],\n";
    json += "  \"minzoom\": " + std::to_string(minLevel) + ",\n";
    json += "  \"maxzoom\": " + std::to_string(maxLevel) + ",\n";
    json += std::string("  \"projection\": \"") +
            (profile == Profile::Geodetic ? "EPSG:4326" : "EPSG:3857") + "\",\n";
    char buf[256];
    std::snprintf(buf, sizeof(buf), "%.10g, %.10g, %.10g, %.10g",
                  dataBounds.west, dataBounds.south, dataBounds.east, dataBounds.north);
    json += std::string("  \"bounds\": [") + buf + "],\n";
    json += "  \"available\": [\n";
    bool firstLevel = true;
    for (int z = minLevel; z <= maxLevel; ++z) {
        LevelStat &s = stats[z];
        if (!firstLevel) json += ",\n";
        firstLevel = false;
        if (s.maxX >= s.minX && s.maxY >= s.minY && s.written > 0) {
            json += "    [{\"startX\": " + std::to_string(s.minX) +
                    ", \"startY\": " + std::to_string(s.minY) +
                    ", \"endX\": " + std::to_string(s.maxX) +
                    ", \"endY\": " + std::to_string(s.maxY) + "}]";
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
    info("完成: 共写入 " + std::to_string(totalWritten) + " 个瓦片 -> " + output);
    info("layer.json 已生成");

    // JSON 模式：上报结构化结果 + 目录型产物（整个瓦片目录）
    {
        char boundsBuf[256];
        std::snprintf(boundsBuf, sizeof(boundsBuf), "%.10g, %.10g, %.10g, %.10g",
                      dataBounds.west, dataBounds.south, dataBounds.east, dataBounds.north);
        emitResult(std::string("{\"tool\":\"gis-imagery\",\"input\":\"") + jsonEscape(input) +
                   "\",\"output\":\"" + jsonEscape(output) +
                   "\",\"minzoom\":" + std::to_string(minLevel) +
                   ",\"maxzoom\":" + std::to_string(maxLevel) +
                   ",\"tileSize\":" + std::to_string(tileSize) +
                   ",\"format\":\"" + format + "\",\"quality\":" + std::to_string(quality) +
                   ",\"bands\":" + std::to_string(useBands) +
                   ",\"tilesWritten\":" + std::to_string(totalWritten) +
                   ",\"scheme\":\"slippyMap\",\"projection\":\"" +
                   (profile == Profile::Geodetic ? "EPSG:4326" : "EPSG:3857") + "\"" +
                   ",\"bounds\":[" + boundsBuf + "]" +
                   ",\"layerJson\":\"" + jsonEscape(output + "/layer.json") + "\"}");
        emitArtifact(output, "directory", (long long)totalWritten);
    }
    return 0;
}
