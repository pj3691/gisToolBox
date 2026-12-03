#include "profile.h"

#include <algorithm>
#include <cmath>

namespace gis {

namespace {
constexpr double kPi = 3.14159265358979323846;
constexpr double kMercatorMax = 20037508.342789244; // EPSG:3857 半球周长（米）

double clampTileIndex(double v, int count) {
    int i = (int)std::floor(v);
    return std::max(0.0, std::min((double)(count - 1), (double)i));
}
} // namespace

int tileCountX(int z, Profile p) {
    return p == Profile::Geodetic ? (2 << z) : (1 << z);
}

int tileCountY(int z, Profile p) {
    (void)p;
    return 1 << z;
}

GeoBounds tileBounds(const TileXY &t, Profile p) {
    GeoBounds b;
    if (p == Profile::Geodetic) {
        int nx = tileCountX(t.z, p), ny = tileCountY(t.z, p);
        double w = 360.0 / nx, h = 180.0 / ny;
        b.west = -180.0 + t.x * w;
        b.east = b.west + w;
        b.north = 90.0 - t.y * h;
        b.south = b.north - h;
    } else {
        int n = 1 << t.z;
        double world = 2.0 * kMercatorMax;
        double tile = world / n;
        double x0 = -kMercatorMax + t.x * tile;
        double yTop = kMercatorMax - t.y * tile; // 瓦片顶边（北向）
        b.west = x0 / kMercatorMax * 180.0;
        b.east = (x0 + tile) / kMercatorMax * 180.0;
        b.north = mercatorYToLat(yTop);
        b.south = mercatorYToLat(yTop - tile);
    }
    return b;
}

TileRange tileRangeForBounds(int z, const GeoBounds &b, Profile p) {
    TileRange r;
    int nx = tileCountX(z, p), ny = tileCountY(z, p);

    double lonW = std::max(-180.0, std::min(180.0, b.west));
    double lonE = std::max(-180.0, std::min(180.0, b.east));

    if (p == Profile::Geodetic) {
        double latS = std::max(-90.0, std::min(90.0, b.south));
        double latN = std::max(-90.0, std::min(90.0, b.north));
        double tileW = 360.0 / nx, tileH = 180.0 / ny;
        r.minX = (int)clampTileIndex((lonW + 180.0) / tileW, nx);
        r.maxX = (int)clampTileIndex((lonE + 180.0) / tileW - 1e-9, nx);
        r.minY = (int)clampTileIndex((90.0 - latN) / tileH, ny);
        r.maxY = (int)clampTileIndex((90.0 - latS) / tileH - 1e-9, ny);
    } else {
        double tile = 2.0 * kMercatorMax / nx;
        // 纬度限幅到墨卡托有效范围
        double latLimit = 85.05112877980659;
        double latS = std::max(-latLimit, std::min(latLimit, b.south));
        double latN = std::max(-latLimit, std::min(latLimit, b.north));
        double yN = latToMercatorY(latN), yS = latToMercatorY(latS);
        r.minX = (int)clampTileIndex((lonW + 180.0) / 360.0 * nx, nx);
        r.maxX = (int)clampTileIndex((lonE + 180.0) / 360.0 * nx - 1e-9, nx);
        r.minY = (int)clampTileIndex((kMercatorMax - yN) / tile, ny);
        r.maxY = (int)clampTileIndex((kMercatorMax - yS) / tile - 1e-9, ny);
    }
    if (r.maxX < r.minX) r.maxX = r.minX;
    if (r.maxY < r.minY) r.maxY = r.minY;
    return r;
}

double latToMercatorY(double latDeg) {
    double lat = std::max(-85.05112877980659, std::min(85.05112877980659, latDeg));
    double s = std::sin(lat * kPi / 180.0);
    return 6378137.0 * 0.5 * std::log((1.0 + s) / (1.0 - s));
}

double mercatorYToLat(double yMeters) {
    return std::atan(std::sinh(yMeters / 6378137.0)) * 180.0 / kPi;
}

} // namespace gis
