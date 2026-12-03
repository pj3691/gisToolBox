#include "ecef.h"

#include <algorithm>
#include <limits>

namespace gis {

namespace {
// WGS84 椭球常数
constexpr double kWgs84A = 6378137.0;                // 长半轴
constexpr double kWgs84B = 6356752.3142451793;       // 短半轴
constexpr double kWgs84E2 = 0.0066943799901975848;   // 第一偏心率平方
constexpr double kPi = 3.14159265358979323846;

double primeVerticalRadius(double latRad) {
    double s = std::sin(latRad);
    return kWgs84A / std::sqrt(1.0 - kWgs84E2 * s * s);
}
} // namespace

Vec3 geodeticToEcef(double lonDeg, double latDeg, double heightMeters) {
    double lon = lonDeg * kPi / 180.0;
    double lat = latDeg * kPi / 180.0;
    double n = primeVerticalRadius(lat);
    return {
        (n + heightMeters) * std::cos(lat) * std::cos(lon),
        (n + heightMeters) * std::cos(lat) * std::sin(lon),
        (n * (1.0 - kWgs84E2) + heightMeters) * std::sin(lat),
    };
}

namespace {
// 椭球缩放帧下单点的遮挡幅值（移植自 ctb MeshTile.cpp）
double computeMagnitude(const Vec3 &position, const Vec3 &sphereCenter) {
    double magnitudeSquared = position.magnitudeSquared();
    double magnitude = std::sqrt(magnitudeSquared);
    Vec3 direction = position * (1.0 / magnitude);

    // 椭球下方的点视为位于椭球面上
    magnitudeSquared = std::fmax(1.0, magnitudeSquared);
    magnitude = std::fmax(1.0, magnitude);

    double cosAlpha = direction.dot(sphereCenter);
    double sinAlpha = direction.cross(sphereCenter).magnitude();
    double cosBeta = 1.0 / magnitude;
    double sinBeta = std::sqrt(magnitudeSquared - 1.0) * cosBeta;

    return 1.0 / (cosAlpha * cosBeta - sinAlpha * sinBeta);
}
} // namespace

Vec3 horizonOcclusionPoint(const std::vector<Vec3> &points, const Vec3 &boundingSphereCenter) {
    // 换算到椭球缩放坐标系
    Vec3 scaledCenter{boundingSphereCenter.x / kWgs84A,
                      boundingSphereCenter.y / kWgs84A,
                      boundingSphereCenter.z / kWgs84B};

    double maxMagnitude = -std::numeric_limits<double>::infinity();
    for (const Vec3 &p : points) {
        Vec3 scaledPoint{p.x / kWgs84A, p.y / kWgs84A, p.z / kWgs84B};
        maxMagnitude = std::max(maxMagnitude, computeMagnitude(scaledPoint, scaledCenter));
    }
    return scaledCenter * maxMagnitude;
}

} // namespace gis
