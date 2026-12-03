/**
 * ecef.h —— WGS84 地心坐标转换与地平线遮挡点计算
 * 地平线遮挡点算法移植自 Cesium 官方博客
 * (https://cesiumjs.org/2013/05/09/Computing-the-horizon-occlusion-point)，
 * 与 ctb-quantized-mesh 的实现一致。
 */
#pragma once

#include <cmath>
#include <vector>

namespace gis {

struct Vec3 {
    double x = 0, y = 0, z = 0;
    Vec3 operator-(const Vec3 &o) const { return {x - o.x, y - o.y, z - o.z}; }
    Vec3 operator+(const Vec3 &o) const { return {x + o.x, y + o.y, z + o.z}; }
    Vec3 operator*(double s) const { return {x * s, y * s, z * s}; }
    double dot(const Vec3 &o) const { return x * o.x + y * o.y + z * o.z; }
    Vec3 cross(const Vec3 &o) const {
        return {y * o.z - z * o.y, z * o.x - x * o.z, x * o.y - y * o.x};
    }
    double magnitudeSquared() const { return dot(*this); }
    double magnitude() const { return std::sqrt(magnitudeSquared()); }
};

// 经纬度（度）+ 椭球高（米）→ ECEF（米）
Vec3 geodeticToEcef(double lonDeg, double latDeg, double heightMeters);

// 地平线遮挡点（椭球缩放帧），输入为瓦片全部顶点的 ECEF 坐标与包围球中心
Vec3 horizonOcclusionPoint(const std::vector<Vec3> &points, const Vec3 &boundingSphereCenter);

} // namespace gis
