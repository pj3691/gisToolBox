/**
 * terrain-info —— 解码并检查 .terrain 瓦片（内部测试工具，类 ctb-info）
 *
 * 用法:
 *   terrain-info -i <tile.terrain>
 *       打印头部、顶点/三角形统计、索引完整性校验结果
 *   terrain-info -i <tile.terrain> --probe-lon <经度> --probe-lat <纬度>
 *       --west <w> --south <s> --east <e> --north <n>
 *       在瓦片网格上双线性插值输出指定经纬度的高程（米，6 位小数）
 */
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include <cpl_conv.h>
#include <gdal_priv.h>
#include <ogr_spatialref.h>

#include "cli.h"
#include "dataset.h"
#include "ecef.h"
#include "profile.h"
#include "quantized_mesh.h"

using namespace gis;

namespace {

// 校验索引合法性与网格覆盖完整性；返回错误描述（空 = 通过）
std::string validate(const DecodedTile &t) {
    int n = t.gridSize();
    if (n < 2) return "顶点数不是完全平方数，无法推断网格边长";
    if (t.indices.size() % 3 != 0) return "索引数不是 3 的倍数";
    for (uint32_t idx : t.indices) {
        if (idx >= t.vertexCount) return "存在越界索引: " + std::to_string(idx);
    }
    // 依据 u/v 重建网格覆盖（每个格点应恰好出现一次）
    std::vector<int> seen((size_t)n * n, 0);
    for (uint32_t i = 0; i < t.vertexCount; ++i) {
        int c = (int)std::lround((double)t.u[i] / 32767.0 * (n - 1));
        int r = (n - 1) - (int)std::lround((double)t.v[i] / 32767.0 * (n - 1));
        if (r < 0 || r >= n || c < 0 || c >= n) return "顶点量化坐标超出网格范围";
        seen[(size_t)r * n + c]++;
    }
    for (int i = 0; i < n * n; ++i) {
        if (seen[i] != 1) return "网格覆盖不完整（格点 " + std::to_string(i) +
                            " 出现 " + std::to_string(seen[i]) + " 次）";
    }
    // 三角形数应为 2*(n-1)^2（全网格条带三角化）
    if (t.triangleCount != (uint32_t)(2 * (n - 1) * (n - 1)))
        return "三角形数量异常: " + std::to_string(t.triangleCount) +
               "（期望 " + std::to_string(2 * (n - 1) * (n - 1)) + "）";
    return "";
}

} // namespace

// JSON 模式下的结构化结果：平台用来做瓦片质检的返回值（人读输出仍走上面的 printf）
void emitSummary(const std::string &path, size_t bytes, const DecodedTile &t, int n,
                 const std::string &verify, int code) {
    if (!jsonEvents()) return;
    char nums[256];
    std::snprintf(nums, sizeof(nums),
                  ",\"minHeight\":%.3f,\"maxHeight\":%.3f,\"indices32Bit\":%s",
                  t.header.minHeight, t.header.maxHeight, t.indices32Bit ? "true" : "false");
    emitResult(std::string("{\"tool\":\"terrain-info\",\"file\":\"") + jsonEscape(path) +
               "\",\"bytes\":" + std::to_string(bytes) +
               ",\"gridSize\":" + std::to_string(n) +
               ",\"vertexCount\":" + std::to_string(t.vertexCount) +
               ",\"triangleCount\":" + std::to_string(t.triangleCount) +
               ",\"exitCode\":" + std::to_string(code) +
               ",\"verify\":\"" + jsonEscape(verify) + "\"" + nums + "}");
}

int main(int argc, char **argv) {
    GdalInit gdalInit;

    Options opts = parseArgs(argc, argv, {"help"});
    if (opts.hasFlag("help") || !opts.hasValue("i")) {
        std::printf(
            "terrain-info: 解码检查 .terrain 瓦片\n"
            "用法:\n"
            "  terrain-info -i <tile.terrain>\n"
            "  terrain-info -i <tile.terrain> (-z <层级> -x <列> -y <行,TMS> | "
            "--west <w> --south <s> --east <e> --north <n>)\n"
            "      [--probe-lon <经度> --probe-lat <纬度>]   双线性插值输出高程\n"
            "      [--export <out.tif>]                      导出为地理配准 GeoTIFF（类 ctb-export）\n");
        return opts.hasFlag("help") ? 0 : 1;
    }

    std::string path = opts.get("i");
    std::ifstream f(path, std::ios::binary);
    if (!f) fail("无法打开文件: " + path);
    std::vector<uint8_t> data((std::istreambuf_iterator<char>(f)),
                              std::istreambuf_iterator<char>());

    DecodedTile t;
    std::string error;
    if (!decodeQuantizedMesh(data, t, error)) fail("解码失败: " + error, "TILE_INVALID");

    int n = t.gridSize();
    std::printf("文件: %s (%zu 字节)\n", path.c_str(), data.size());
    std::printf("中心(ECEF): %.3f, %.3f, %.3f\n", t.header.centerX, t.header.centerY, t.header.centerZ);
    std::printf("高度范围: %.3f ~ %.3f m\n", t.header.minHeight, t.header.maxHeight);
    std::printf("包围球: 中心(%.1f, %.1f, %.1f) 半径 %.1f m\n",
                t.header.bsCenterX, t.header.bsCenterY, t.header.bsCenterZ, t.header.bsRadius);
    std::printf("地平线遮挡点: %.3f, %.3f, %.3f\n", t.header.horizonX, t.header.horizonY, t.header.horizonZ);
    std::printf("顶点数: %u (网格 %dx%d)\n", t.vertexCount, n, n);
    std::printf("三角形数: %u (%s 位索引)\n", t.triangleCount, t.indices32Bit ? "32" : "16");
    std::printf("边索引: W=%zu S=%zu E=%zu N=%zu\n",
                t.westIndices.size(), t.southIndices.size(),
                t.eastIndices.size(), t.northIndices.size());

    std::string verror = validate(t);
    if (!verror.empty()) {
        std::printf("校验: 失败 —— %s\n", verror.c_str());
        // JSON 模式：让平台拿到明确的业务错误码与结构化质检结果
        emitError("TILE_INVALID", verror);
        emitSummary(path, data.size(), t, n, "fail: " + verror, 2);
        return 2;
    }
    std::printf("校验: 通过\n");

    // ---- 范围：优先瓦片坐标 -z/-x/-y（TMS 约定，与磁盘命名一致），否则手动范围 ----
    double west = 0, south = 0, east = 0, north = 0;
    bool haveBounds = false;
    if (opts.hasValue("z") && opts.hasValue("x") && opts.hasValue("y")) {
        int z = opts.getInt("z", 0), x = opts.getInt("x", 0), yTms = opts.getInt("y", 0);
        int yNorth = tileCountY(z, Profile::Geodetic) - 1 - yTms;
        GeoBounds b = tileBounds({z, x, yNorth}, Profile::Geodetic);
        west = b.west;
        south = b.south;
        east = b.east;
        north = b.north;
        haveBounds = true;
    } else if (opts.hasValue("west") && opts.hasValue("south") &&
               opts.hasValue("east") && opts.hasValue("north")) {
        west = opts.getDouble("west", 0);
        south = opts.getDouble("south", 0);
        east = opts.getDouble("east", 0);
        north = opts.getDouble("north", 0);
        haveBounds = true;
    }

    bool wantProbe = opts.hasValue("probe-lon") && opts.hasValue("probe-lat");
    bool wantExport = opts.hasValue("export");
    if ((wantProbe || wantExport) && !haveBounds)
        fail("--probe/--export 需要范围：-z/-x/-y（TMS）或 --west/--south/--east/--north");

    if (wantProbe || wantExport) {
        double probeLon = opts.getDouble("probe-lon", 0);
        double probeLat = opts.getDouble("probe-lat", 0);

        // 重建高程网格（行 = 自北）
        double minH = t.header.minHeight, maxH = t.header.maxHeight;
        std::vector<double> heights((size_t)n * n, 0);
        for (uint32_t i = 0; i < t.vertexCount; ++i) {
            int c = (int)std::lround((double)t.u[i] / 32767.0 * (n - 1));
            int r = (n - 1) - (int)std::lround((double)t.v[i] / 32767.0 * (n - 1));
            heights[(size_t)r * n + c] =
                minH + (double)t.height[i] / 32767.0 * (maxH - minH);
        }

        // 绕向校验：每个三角形法向应与外法向同侧（逆时针），
        // 否则 Cesium 背面剔除后会出现棋盘状空洞
        {
            std::vector<Vec3> pos(t.vertexCount);
            for (uint32_t i = 0; i < t.vertexCount; ++i) {
                double lon = west + (east - west) * t.u[i] / 32767.0;
                double lat = south + (north - south) * t.v[i] / 32767.0;
                pos[i] = geodeticToEcef(lon, lat, heights[i]);
            }
            size_t flipped = 0;
            for (size_t i = 0; i + 2 < t.indices.size(); i += 3) {
                const Vec3 &v0 = pos[t.indices[i]];
                const Vec3 &v1 = pos[t.indices[i + 1]];
                const Vec3 &v2 = pos[t.indices[i + 2]];
                Vec3 normal = (v1 - v0).cross(v2 - v0);
                if (normal.dot(v0) < 0) ++flipped;
            }
            if (flipped > 0) {
                std::printf("绕向校验: 失败 —— %zu/%u 个三角形反向\n",
                            flipped, t.triangleCount);
                return 2;
            }
            std::printf("绕向校验: 通过（%u 个三角形全部逆时针）\n", t.triangleCount);
        }

        if (wantProbe) {
            // 双线性插值
            double fx = (probeLon - west) / (east - west) * (n - 1);
            double fy = (north - probeLat) / (north - south) * (n - 1);
            int x0 = (int)std::floor(fx), y0 = (int)std::floor(fy);
            x0 = std::max(0, std::min(n - 2, x0));
            y0 = std::max(0, std::min(n - 2, y0));
            double tx = std::max(0.0, std::min(1.0, fx - x0));
            double ty = std::max(0.0, std::min(1.0, fy - y0));
            double h00 = heights[(size_t)y0 * n + x0];
            double h10 = heights[(size_t)y0 * n + x0 + 1];
            double h01 = heights[(size_t)(y0 + 1) * n + x0];
            double h11 = heights[(size_t)(y0 + 1) * n + x0 + 1];
            double h = h00 * (1 - tx) * (1 - ty) + h10 * tx * (1 - ty) +
                       h01 * (1 - tx) * ty + h11 * tx * ty;
            std::printf("PROBE %.6f\n", h);
        }

        if (wantExport) {
            // 导出为地理配准 GeoTIFF（等价 ctb-export），供 GIS 软件质检
            GDALDriver *drv = GetGDALDriverManager()->GetDriverByName("GTiff");
            if (!drv) fail("GDAL 缺少 GTiff 驱动");
            std::string outPath = opts.get("export");
            GDALDataset *ds = drv->Create(outPath.c_str(), n, n, 1, GDT_Float32, nullptr);
            if (!ds) fail("无法创建导出文件: " + outPath);
            double gt[6] = {west, (east - west) / n, 0, north, 0, -(north - south) / n};
            ds->SetGeoTransform(gt);
            OGRSpatialReference srs;
            srs.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
            srs.SetWellKnownGeogCS("WGS84");
            char *wkt = nullptr;
            srs.exportToWkt(&wkt);
            ds->SetProjection(wkt);
            CPLFree(wkt);
            std::vector<float> frow((size_t)n);
            for (int r = 0; r < n; ++r) {
                for (int c = 0; c < n; ++c) frow[c] = (float)heights[(size_t)r * n + c];
                if (ds->GetRasterBand(1)->RasterIO(GF_Write, 0, r, n, 1, frow.data(),
                                                   n, 1, GDT_Float32, 0, 0) != CE_None) {
                    GDALClose(ds);
                    fail("导出写入失败: " + outPath);
                }
            }
            GDALClose(ds);
            std::printf("EXPORT %s\n", outPath.c_str());
        }
    }
    emitSummary(path, data.size(), t, n, "pass", 0);
    return 0;
}
