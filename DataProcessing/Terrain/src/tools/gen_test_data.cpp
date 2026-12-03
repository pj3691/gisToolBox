/**
 * gen-test-data —— 生成合成测试数据（内部测试工具）
 *
 * 用法:
 *   gen-test-data dem     -o <dem.tif>     [--size 500] [--west 116] [--south 39]
 *                                              [--east 116.5] [--north 39.5]
 *   gen-test-data imagery -o <image.tif>   [--size 512] [同上范围参数]
 *
 * DEM: Float32 GeoTIFF (EPSG:4326)，高程为解析函数（见 analyticHeight），
 *      中心含一个半径 0.04 度的 nodata(-9999) 圆形空洞，用于测试空洞填充。
 * Imagery: RGB Byte GeoTIFF，渐变 + 棋盘图案，便于目视检查切片对齐。
 */
#include <cmath>
#include <string>
#include <vector>

#include <gdal_priv.h>

#include "cli.h"
#include "dataset.h"

using namespace gis;

namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kNoData = -9999.0;

// 解析高程函数（与 test/run-tests.ps1 中保持一致）
double analyticHeight(double lon, double lat, double west, double south) {
    return 120.0 +
           600.0 * std::sin((lon - west) * 4.0 * kPi) *
               std::cos((lat - south) * 4.0 * kPi);
}

} // namespace

int main(int argc, char **argv) {
    GdalInit gdal;

    Options opts = parseArgs(argc, argv, {"help"});
    if (opts.hasFlag("help") || opts.positional.empty()) {
        std::printf(
            "gen-test-data: 生成合成测试数据\n"
            "用法:\n"
            "  gen-test-data dem     -o <dem.tif>   [--size 500] [--west 116] [--south 39] [--east 116.5] [--north 39.5]\n"
            "  gen-test-data imagery -o <image.tif> [--size 512] [同上]\n");
        return opts.hasFlag("help") ? 0 : 1;
    }

    std::string kind = opts.positional[0];
    std::string out = opts.get("o");
    if (out.empty()) fail("必须指定 -o");

    double west = opts.getDouble("west", 116.0);
    double south = opts.getDouble("south", 39.0);
    double east = opts.getDouble("east", 116.5);
    double north = opts.getDouble("north", 39.5);
    int size = opts.getInt("size", kind == "dem" ? 500 : 512);

    GDALDriver *drv = GetGDALDriverManager()->GetDriverByName("GTiff");
    if (!drv) fail("GDAL 缺少 GTiff 驱动");

    double gt[6] = {west, (east - west) / size, 0, north, 0, -(north - south) / size};

    if (kind == "dem") {
        GDALDataset *ds = drv->Create(out.c_str(), size, size, 1, GDT_Float32, nullptr);
        ds->SetGeoTransform(gt);
        OGRSpatialReference srs;
        srs.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
        srs.SetWellKnownGeogCS("WGS84");
        char *wkt = nullptr;
        srs.exportToWkt(&wkt);
        ds->SetProjection(wkt);
        CPLFree(wkt);

        GDALRasterBand *band = ds->GetRasterBand(1);
        band->SetNoDataValue(kNoData);

        double holeLon = (west + east) * 0.5, holeLat = (south + north) * 0.5;
        double holeR = 0.04;

        std::vector<float> row(size);
        for (int r = 0; r < size; ++r) {
            double lat = north - (r + 0.5) * (north - south) / size;
            for (int c = 0; c < size; ++c) {
                double lon = west + (c + 0.5) * (east - west) / size;
                double dx = lon - holeLon, dy = lat - holeLat;
                if (dx * dx + dy * dy < holeR * holeR) {
                    row[c] = (float)kNoData;
                } else {
                    row[c] = (float)analyticHeight(lon, lat, west, south);
                }
            }
            if (band->RasterIO(GF_Write, 0, r, size, 1, row.data(), size, 1, GDT_Float32, 0, 0) != CE_None) {
                fail("写入 DEM 行失败");
            }
        }
        GDALClose(ds);
        info("已生成合成 DEM: " + out + " (" + std::to_string(size) + "x" +
             std::to_string(size) + ", Float32, EPSG:4326, nodata=" +
             std::to_string((int)kNoData) + ", 中心含半径 0.04° 空洞)");
    } else if (kind == "imagery") {
        GDALDataset *ds = drv->Create(out.c_str(), size, size, 3, GDT_Byte, nullptr);
        ds->SetGeoTransform(gt);
        OGRSpatialReference srs;
        srs.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
        srs.SetWellKnownGeogCS("WGS84");
        char *wkt = nullptr;
        srs.exportToWkt(&wkt);
        ds->SetProjection(wkt);
        CPLFree(wkt);

        std::vector<unsigned char> rRow(size), gRow(size), bRow(size);
        for (int r = 0; r < size; ++r) {
            for (int c = 0; c < size; ++c) {
                rRow[c] = (unsigned char)(255.0 * c / (size - 1));
                gRow[c] = (unsigned char)(255.0 * r / (size - 1));
                int checker = ((c / 32) + (r / 32)) % 2;
                bRow[c] = checker ? 200 : 60;
            }
            if (ds->GetRasterBand(1)->RasterIO(GF_Write, 0, r, size, 1, rRow.data(), size, 1, GDT_Byte, 0, 0) != CE_None ||
                ds->GetRasterBand(2)->RasterIO(GF_Write, 0, r, size, 1, gRow.data(), size, 1, GDT_Byte, 0, 0) != CE_None ||
                ds->GetRasterBand(3)->RasterIO(GF_Write, 0, r, size, 1, bRow.data(), size, 1, GDT_Byte, 0, 0) != CE_None) {
                fail("写入影像行失败");
            }
        }
        GDALClose(ds);
        info("已生成合成影像: " + out + " (" + std::to_string(size) + "x" +
             std::to_string(size) + ", RGB Byte, EPSG:4326)");
    } else {
        fail("未知数据类型: " + kind + "（支持 dem|imagery）");
    }
    return 0;
}
