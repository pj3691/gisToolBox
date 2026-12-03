#include "dataset.h"

#include <cpl_conv.h>
#include <cpl_string.h>
#include <gdal_alg.h>
#include <ogr_spatialref.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <limits>

#include "cli.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

namespace gis {

namespace {

// GDAL 错误处理：仅输出 Failure/Fatal 级别（CPLSetErrorHandler 全局生效，
// 与线程无关；CPLPushErrorHandler 是线程局部的，工作线程不会继承）
void CPLErrorHandlerFiltered(CPLErr err, CPLErrorNum, const char *msg) {
    if (err >= CE_Failure) std::fprintf(stderr, "[GDAL] %s\n", msg);
}

#ifdef _WIN32
// 宽字符路径转 UTF-8（PROJ 的搜索路径接口按 UTF-8 解析）
std::string toUtf8(const std::wstring &w) {
    if (w.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0,
                                nullptr, nullptr);
    std::string s((size_t)n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr,
                        nullptr);
    return s;
}
#endif

// 便携分发探测：若 exe 旁存在 proj_data/proj.db，则设置 PROJ_DATA。
// 必须在任何 GDAL/PROJ 初始化之前调用——PROJ 默认上下文在 libproj 加载时
// 即缓存搜索路径（MSYS2 版编译进去的是无效的 /ucrt64/share/proj），
// 之后再改环境变量不会生效；因此额外用 OSRSetPROJSearchPaths 强制覆盖。
void setupPortableDataDirs() {
#ifdef _WIN32
    wchar_t exePath[MAX_PATH * 4];
    DWORD len = GetModuleFileNameW(nullptr, exePath, MAX_PATH * 4 - 1);
    if (len == 0) return;
    std::wstring dir(exePath, len);
    size_t slash = dir.find_last_of(L"\\/");
    if (slash == std::wstring::npos) return;
    dir.resize(slash);

    auto probe = [&](const wchar_t *sub, const wchar_t *file) -> std::wstring {
        std::wstring path = dir + L"\\" + sub;
        if (GetFileAttributesW((path + L"\\" + file).c_str()) ==
            INVALID_FILE_ATTRIBUTES)
            return {};
        return path;
    };
    std::wstring projDir = probe(L"proj_data", L"proj.db");
    std::wstring gdalDir = probe(L"gdal_data", L"gt_datum.csv");

    if (!projDir.empty() && GetEnvironmentVariableW(L"PROJ_DATA", nullptr, 0) == 0) {
        SetEnvironmentVariableW(L"PROJ_DATA", projDir.c_str());
        SetEnvironmentVariableW(L"PROJ_LIB", projDir.c_str()); // 兼容旧版 PROJ
    }
    if (!gdalDir.empty() && GetEnvironmentVariableW(L"GDAL_DATA", nullptr, 0) == 0)
        SetEnvironmentVariableW(L"GDAL_DATA", gdalDir.c_str());

    // 关键：显式覆盖 PROJ 已缓存的搜索路径，解决 "Cannot find proj.db"
    if (!projDir.empty()) {
        std::string u8 = toUtf8(projDir);
        const char *paths[] = {u8.c_str(), nullptr};
        OSRSetPROJSearchPaths(paths);
    }
#endif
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

GdalInit::GdalInit() {
    // 顺序关键：便携数据目录探测必须在 GDAL/PROJ 初始化之前完成，
    // 否则 PROJ 已按无效路径缓存，重投影时报 "Cannot find proj.db"
    setupPortableDataDirs();
    GDALAllRegister();
    OGRRegisterAll();
    CPLSetErrorHandler(CPLErrorHandlerFiltered);
}

bool parseResampling(const std::string &name, GDALResampleAlg &out) {
    if (name == "nearest") out = GRA_NearestNeighbour;
    else if (name == "bilinear") out = GRA_Bilinear;
    else if (name == "cubic") out = GRA_Cubic;
    else if (name == "cubicspline") out = GRA_CubicSpline;
    else if (name == "average") out = GRA_Average;
    else if (name == "mode") out = GRA_Mode;
    else if (name == "min") out = GRA_Min;
    else if (name == "max") out = GRA_Max;
    else if (name == "med") out = GRA_Med;
    else if (name == "q1") out = GRA_Q1;
    else if (name == "q3") out = GRA_Q3;
    else return false;
    return true;
}

RasterDem::RasterDem(const std::string &path) {
    ds_.reset(GDALDataset::Open(path.c_str(), GDAL_OF_RASTER | GDAL_OF_READONLY));
    if (!ds_) fail("无法打开栅格文件: " + path);
    if (ds_->GetRasterCount() < 1) fail("栅格没有波段: " + path);

    GDALRasterBand *band = ds_->GetRasterBand(1);
    int hasNd = 0;
    noData_ = band->GetNoDataValue(&hasNd);
    hasNoData_ = hasNd != 0;

    // 源坐标系：缺失时按 EPSG:4326 处理
    const OGRSpatialReference *srcSrs = ds_->GetSpatialRef();
    srcHasSrs_ = srcSrs != nullptr;
    if (!srcHasSrs_) {
        warn("源数据缺少坐标系定义，按 EPSG:4326 处理");
    }

    double gt[6];
    if (ds_->GetGeoTransform(gt) != CE_None) {
        gt[0] = -180; gt[1] = 360.0 / width(); gt[2] = 0;
        gt[3] = 90;   gt[4] = 0;                 gt[5] = -180.0 / height();
        warn("源数据缺少地理变换，按全球范围处理");
    }

    // 采样边界点求 4326 范围与分辨率
    OGRSpatialReference dstSrs;
    dstSrs.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
    dstSrs.SetWellKnownGeogCS("WGS84");

    OGRSpatialReference srcCopy;
    if (srcHasSrs_) {
        srcCopy = *srcSrs;
        srcCopy.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
    } else {
        srcCopy.SetAxisMappingStrategy(OAMS_TRADITIONAL_GIS_ORDER);
        srcCopy.SetWellKnownGeogCS("WGS84");
    }

    OGRCoordinateTransformation *ct =
        OGRCreateCoordinateTransformation(&srcCopy, &dstSrs);

    double lonMin = 1e300, lonMax = -1e300, latMin = 1e300, latMax = -1e300;
    auto sample = [&](double px, double py) {
        double x = gt[0] + px * gt[1] + py * gt[2];
        double y = gt[3] + px * gt[4] + py * gt[5];
        if (ct && !ct->Transform(1, &x, &y)) return;
        lonMin = std::fmin(lonMin, x); lonMax = std::fmax(lonMax, x);
        latMin = std::fmin(latMin, y); latMax = std::fmax(latMax, y);
    };
    int w = width(), h = height();
    for (int i = 0; i <= 8; ++i) {
        double fx = i / 8.0;
        sample(fx * w, 0);
        sample(fx * w, h);
        sample(0, fx * h);
        sample(w, fx * h);
    }
    OGRCoordinateTransformation::DestroyCT(ct);
    bounds_ = {lonMin, latMin, lonMax, latMax};
    resolutionDeg_ = std::fmax((lonMax - lonMin) / w, (latMax - latMin) / h);
    if (resolutionDeg_ <= 0) resolutionDeg_ = 1.0;
}

RasterDem::Grid RasterDem::readGrid(const GeoBounds &window, int n, GDALResampleAlg resamp) {
    Grid grid;
    grid.heights.assign((size_t)n * n, std::numeric_limits<double>::quiet_NaN());
    grid.invalid.assign((size_t)n * n, 1);

    GDALDriver *mem = GetGDALDriverManager()->GetDriverByName("MEM");
    if (!mem) fail("GDAL MEM 驱动不可用");
    GDALDatasetUniquePtr dst(
        mem->Create("", n, n, 1, GDT_Float64, nullptr));

    double gt[6] = {window.west, window.width() / n, 0,
                    window.north, 0, -window.height() / n};
    dst->SetGeoTransform(gt);
    std::string wkt = wkt4326();
    dst->SetProjection(wkt.c_str());

    GDALWarpOptions *wo = GDALCreateWarpOptions();
    wo->hSrcDS = ds_.get();
    wo->hDstDS = dst.get();
    wo->nBandCount = 1;
    wo->panSrcBands = (int *)CPLMalloc(sizeof(int) * 1);
    wo->panDstBands = (int *)CPLMalloc(sizeof(int) * 1);
    wo->panSrcBands[0] = 1;
    wo->panDstBands[0] = 1;
    wo->eResampleAlg = resamp;
    wo->dfWarpMemoryLimit = 64.0 * 1024 * 1024;
    // INIT_DEST=NO_DATA 需配合 padfDstNoDataReal 字段才会真正初始化目标缓冲；
    // 源数据未覆盖区域将被置为 NaN（warp option 字符串 SRC_NODATA/DST_NODATA
    // 仅对 gdalwarp 应用有效，对 GDALWarpOperation 无效）
    wo->papszWarpOptions = CSLSetNameValue(wo->papszWarpOptions, "INIT_DEST", "NO_DATA");
    wo->padfDstNoDataReal = (double *)CPLMalloc(sizeof(double) * 1);
    wo->padfDstNoDataReal[0] = std::nan("");
    if (hasNoData_) {
        wo->padfSrcNoDataReal = (double *)CPLMalloc(sizeof(double) * 1);
        wo->padfSrcNoDataReal[0] = noData_;
    }

    char **transformOptions = nullptr;
    if (!srcHasSrs_) {
        transformOptions = CSLSetNameValue(transformOptions, "SRC_SRS", "EPSG:4326");
    }
    wo->pTransformerArg = GDALCreateGenImgProjTransformer2(
        ds_.get(), dst.get(), transformOptions);
    CSLDestroy(transformOptions);
    if (!wo->pTransformerArg) {
        GDALDestroyWarpOptions(wo);
        warn("瓦片窗口变换器创建失败，跳过");
        return grid;
    }
    wo->pfnTransformer = GDALGenImgProjTransform;

    // 注意：GDALWarpOperation 必须在其包装的 transformer 销毁之前析构
    // （多线程 warp 路径会创建持有内层 transformer 的 wrapper），故限制在内层作用域
    {
        GDALWarpOperation op;
        if (op.Initialize(wo) == CE_None) {
            op.ChunkAndWarpImage(0, 0, n, n);
        }
    }
    GDALDestroyGenImgProjTransformer(wo->pTransformerArg);
    wo->pTransformerArg = nullptr;
    GDALDestroyWarpOptions(wo);

    // 读回并统计
    CPLErr err = dst->GetRasterBand(1)->RasterIO(
        GF_Read, 0, 0, n, n, grid.heights.data(), n, n, GDT_Float64, 0, 0);
    if (err != CE_None) return grid;

    double minH = 1e300, maxH = -1e300;
    int valid = 0;
    for (size_t i = 0; i < grid.heights.size(); ++i) {
        double h = grid.heights[i];
        bool bad = std::isnan(h) || (hasNoData_ && h == noData_);
        grid.invalid[i] = bad ? 1 : 0;
        if (!bad) {
            ++valid;
            minH = std::fmin(minH, h);
            maxH = std::fmax(maxH, h);
        }
    }
    grid.validCount = valid;
    if (valid > 0) {
        grid.minH = minH;
        grid.maxH = maxH;
    }
    return grid;
}

int fillHarmonic(std::vector<double> &heights, std::vector<char> &invalid, int n,
                 int iterations) {
    int holeCount = 0;
    double sum = 0;
    for (int i = 0; i < n * n; ++i) {
        if (!invalid[i]) sum += heights[i];
        else ++holeCount;
    }
    if (holeCount == 0) return 0;
    // 初值：有效值均值（无有效值时无法填充）
    double init = sum / (double)(n * n - holeCount);
    for (int i = 0; i < n * n; ++i) {
        if (invalid[i]) heights[i] = init;
    }
    // Gauss-Seidel 迭代：invalid 单元取四邻均值，逐步收敛到调和面
    for (int it = 0; it < iterations; ++it) {
        double maxDelta = 0;
        for (int r = 0; r < n; ++r) {
            for (int c = 0; c < n; ++c) {
                int i = r * n + c;
                if (!invalid[i]) continue;
                double acc = 0;
                int cnt = 0;
                if (r > 0) { acc += heights[i - n]; ++cnt; }
                if (r < n - 1) { acc += heights[i + n]; ++cnt; }
                if (c > 0) { acc += heights[i - 1]; ++cnt; }
                if (c < n - 1) { acc += heights[i + 1]; ++cnt; }
                if (cnt == 0) continue;
                double nv = acc / cnt;
                maxDelta = std::fmax(maxDelta, std::fabs(nv - heights[i]));
                heights[i] = nv;
            }
        }
        if (maxDelta < 1e-4) break;
    }
    return holeCount;
}

std::string createFilledTempCopy(GDALDataset *src, double noData,
                                 double maxSearchDistPixels,
                                 const std::string &tempPath) {
    GDALDriver *gtiff = GetGDALDriverManager()->GetDriverByName("GTiff");
    if (!gtiff) return "";
    const char *createOptions[] = {"BIGTIFF=IF_SAFER", nullptr};
    GDALDataset *copy =
        gtiff->CreateCopy(tempPath.c_str(), src, FALSE, createOptions, nullptr, nullptr);
    if (!copy) return "";
    GDALClose(copy);

    GDALDataset *up = (GDALDataset *)GDALOpenEx(
        tempPath.c_str(), GDAL_OF_RASTER | GDAL_OF_UPDATE, nullptr, nullptr, nullptr);
    if (!up) return "";

    int w = up->GetRasterXSize(), h = up->GetRasterYSize();
    GDALRasterBand *band = up->GetRasterBand(1);

    // 掩膜：255 = 有效，0 = 待填充
    GDALDriver *mem = GetGDALDriverManager()->GetDriverByName("MEM");
    GDALDataset *maskDs = mem->Create("", w, h, 1, GDT_Byte, nullptr);
    if (!maskDs) {
        GDALClose(up);
        return "";
    }
    std::vector<float> frow((size_t)w);
    std::vector<unsigned char> mrow((size_t)w);
    for (int r = 0; r < h; ++r) {
        if (band->RasterIO(GF_Read, 0, r, w, 1, frow.data(), w, 1, GDT_Float32, 0, 0) != CE_None) {
            GDALClose(maskDs);
            GDALClose(up);
            return "";
        }
        for (int c = 0; c < w; ++c) {
            mrow[c] = (frow[c] == (float)noData || std::isnan(frow[c])) ? 0 : 255;
        }
        if (maskDs->GetRasterBand(1)->RasterIO(GF_Write, 0, r, w, 1, mrow.data(), w, 1,
                                                GDT_Byte, 0, 0) != CE_None) {
            GDALClose(maskDs);
            GDALClose(up);
            return "";
        }
    }

    // GDAL 官方 nodata 填充算法（gdal_fillnodata.py 的内核）
    CPLErr err = GDALFillNodata(band, maskDs->GetRasterBand(1),
                                maxSearchDistPixels, 0, 0, nullptr, nullptr, nullptr);
    GDALClose(maskDs);
    GDALClose(up);
    return err == CE_None ? tempPath : std::string();
}

} // namespace gis
