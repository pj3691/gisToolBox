/**
 * dataset.h —— GDAL 数据集封装（读取第一波段，任意源 CRS → 瓦片网格）
 */
#pragma once

#include <gdal_priv.h>
#include <gdalwarper.h>

#include <string>
#include <vector>

#include "profile.h"

namespace gis {

// GDAL 全局初始化（驱动注册、错误静默、便携目录的 PROJ_DATA 探测）
// 在各工具 main() 开头构造一次即可
class GdalInit {
public:
    GdalInit();
};

// 重采样算法名 → GDAL Warp 枚举；不识别时返回 false
bool parseResampling(const std::string &name, GDALResampleAlg &out);

// 高程栅格（只用第一波段）
class RasterDem {
public:
    explicit RasterDem(const std::string &path);

    int width() const { return ds_->GetRasterXSize(); }
    int height() const { return ds_->GetRasterYSize(); }

    // 数据范围（EPSG:4326 经纬度）
    const GeoBounds &bounds() const { return bounds_; }

    // 近似原生分辨率（度/像素），用于自动推算最大层级
    double resolutionDeg() const { return resolutionDeg_; }

    bool hasNoData() const { return hasNoData_; }
    double noDataValue() const { return noData_; }
    void overrideNoData(double v) { hasNoData_ = true; noData_ = v; }

    // 将瓦片地理范围重投影/重采样为 n x n 网格（自西北角按行）；
    // 数据外区域输出 NaN 并在 invalid 中标记
    struct Grid {
        std::vector<double> heights; // n*n
        std::vector<char> invalid;   // n*n，1 = 无数据
        double minH = 0, maxH = 0;   // 有效值范围
        int validCount = 0;
    };
    Grid readGrid(const GeoBounds &window, int n, GDALResampleAlg resamp);

    GDALDataset *handle() { return ds_.get(); }

private:
    GDALDatasetUniquePtr ds_;
    GeoBounds bounds_;
    double resolutionDeg_ = 0;
    bool hasNoData_ = false;
    double noData_ = 0;
    bool srcHasSrs_ = true;
};

// 空洞填充：以有效值为 Dirichlet 边界，对 invalid 区域做 Gauss-Seidel
// 调和扩散（拉普拉斯平滑），得到连续无跳变的补面；返回填充像素数。
// 相比最近邻填充，可避免边界高程剧烈变化时洞内出现块状陡壁。
// 仅作为"瓦片部分落在数据范围外"时的兜底；数据内部的 nodata 空洞
// 应由 createFilledTempCopy 在数据级一次性填充（保证跨瓦片一致）。
int fillHarmonic(std::vector<double> &heights, std::vector<char> &invalid, int n,
                 int iterations = 300);

/**
 * 数据级 nodata 预填充（ctb 官方要求用户自行完成的预处理，此处自动化）：
 * 生成源数据的 GTiff 临时副本，用 GDALFillNodata 按掩膜一次性填平所有
 * 搜索半径内的空洞。所有瓦片随后从该副本读取，保证跨瓦片边界完全一致。
 * 失败或跳过时返回空字符串。
 */
std::string createFilledTempCopy(GDALDataset *src, double noData,
                                 double maxSearchDistPixels,
                                 const std::string &tempPath);

} // namespace gis
