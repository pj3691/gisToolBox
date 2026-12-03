/**
 * profile.h —— 瓦片数学（geodetic = EPSG:4326 根级两块 / mercator = EPSG:3857）
 * 内部 y 一律从北起算（与图片行序一致），写盘时由调用方按需转成 TMS。
 */
#pragma once

#include <cstddef>

namespace gis {

enum class Profile { Geodetic, Mercator };

struct GeoBounds {
    double west = 0, south = 0, east = 0, north = 0;
    bool valid() const { return west < east && south < north; }
    double width() const { return east - west; }
    double height() const { return north - south; }
    bool overlaps(const GeoBounds &o) const {
        return west < o.east && o.west < east && south < o.north && o.south < north;
    }
};

struct TileXY {
    int z = 0, x = 0, y = 0; // y 从北起算（0 = 最北）
};

struct TileRange {
    int minX = 0, maxX = 0, minY = 0, maxY = 0;
    size_t count() const {
        return (size_t)(maxX - minX + 1) * (size_t)(maxY - minY + 1);
    }
};

int tileCountX(int z, Profile p);
int tileCountY(int z, Profile p);

// 瓦片地理范围（经纬度）
GeoBounds tileBounds(const TileXY &t, Profile p);

// 覆盖给定范围的瓦片区间（自动裁剪到网格内）
TileRange tileRangeForBounds(int z, const GeoBounds &b, Profile p);

// Web Mercator 辅助
double latToMercatorY(double latDeg); // 米
double mercatorYToLat(double yMeters);

} // namespace gis
