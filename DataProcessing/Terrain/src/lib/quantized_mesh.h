/**
 * quantized_mesh.h —— quantized-mesh-1.0 .terrain 二进制编码/解码
 *
 * 格式规范: https://github.com/CesiumGS/quantized-mesh
 * 编码细节对齐 CesiumJS 解码器与 ctb-quantized-mesh (MeshTile.cpp)：
 *   - 头部 88 字节：中心（笛卡尔包围盒中点）、高度范围、包围球、地平线遮挡点
 *   - 顶点：u/v/height 三个 uint16 数组，量化范围 0~32767，zigzag 差分编码
 *   - 顶点按三角条带遍历顺序编号，保证索引"高水位编码"的首次出现顺序递增
 *   - 索引：高水位编码（code = highest - idx；code==0 时 highest++）
 *   - 索引后写 W/S/E/N 四条边的原始顶点索引（Cesium 用于接边裙边）
 */
#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "profile.h"

namespace gis {

// N x N 高程网格（自西北角起按行存储），用于编码一个瓦片
struct HeightGrid {
    int size = 65;               // 网格边长（含边界重叠顶点，默认 65）
    std::vector<double> heights; // size*size
    GeoBounds bounds;            // 瓦片经纬度范围
    // 有效值高程范围（对齐 CesiumLab fillTile：minH/maxH 只统计有效采样，
    // 见 docs/reverse-engineering/terrain-slice/地形切片-算法逆向分析.md §4.3）；空洞置 0 的点
    // 不参与统计，避免空洞把量化区间拉宽、压缩真实地形的量化精度。
    // hasRange=false 时编码器回退为从 heights 全量统计。
    double minH = 0, maxH = 0;
    bool hasRange = false;
};

// 编码为一个完整的 .terrain 二进制（未 gzip 压缩）
std::vector<uint8_t> encodeQuantizedMesh(const HeightGrid &grid);

// ---------------- 解码（调试 / 测试验证用） ----------------

struct QuantizedMeshHeader {
    double centerX, centerY, centerZ;
    float minHeight, maxHeight;
    double bsCenterX, bsCenterY, bsCenterZ, bsRadius;
    double horizonX, horizonY, horizonZ;
};

struct DecodedTile {
    QuantizedMeshHeader header{};
    uint32_t vertexCount = 0;
    std::vector<uint16_t> u, v, height; // 解码后的量化值（0~32767）
    uint32_t triangleCount = 0;
    std::vector<uint32_t> indices; // 高水位解码后的三角形索引
    bool indices32Bit = false;
    std::vector<uint32_t> westIndices, southIndices, eastIndices, northIndices;
    // 依据 vertexCount 推断的网格边长（N*N == vertexCount 时有效）
    int gridSize() const;
};

// 解析失败时返回 false 并填充错误信息
bool decodeQuantizedMesh(const std::vector<uint8_t> &data, DecodedTile &out, std::string &error);

} // namespace gis
