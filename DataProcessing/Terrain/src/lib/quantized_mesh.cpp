#include "quantized_mesh.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

#include "ecef.h"

namespace gis {

namespace {

constexpr uint16_t kQuantMax = 32767;

// zigzag 编码：(-1→1, -2→3, 0→0, 1→2, 2→4)
inline uint16_t zigzagEncode(int n) { return (uint16_t)((n << 1) ^ (n >> 31)); }
inline int zigzagDecode(uint16_t v) { return (v >> 1) ^ (-(v & 1)); }

class ByteWriter {
public:
    void u8(uint8_t v) { buf_.push_back(v); }
    void u16(uint16_t v) { writeRaw(&v, 2); }
    void u32(uint32_t v) { writeRaw(&v, 4); }
    void f32(float v) { writeRaw(&v, 4); }
    void f64(double v) { writeRaw(&v, 8); }
    void padTo(size_t alignment) {
        while (buf_.size() % alignment != 0) buf_.push_back(0);
    }
    std::vector<uint8_t> take() { return std::move(buf_); }
    size_t size() const { return buf_.size(); }

private:
    void writeRaw(const void *p, size_t n) {
        const uint8_t *b = static_cast<const uint8_t *>(p);
        buf_.insert(buf_.end(), b, b + n);
    }
    std::vector<uint8_t> buf_;
};

// 条带遍历的顶点编号：保证三角形按生成顺序输出时，
// 每个顶点的首次出现顺序恰好为 0,1,2,...（高水位编码的前提）
struct StripLayout {
    int n;
    std::vector<int> idOfGrid; // [r*n + c] -> 顶点 id
    std::vector<int> rowOfId;  // 顶点 id -> r
    std::vector<int> colOfId;  // 顶点 id -> c

    explicit StripLayout(int gridSize) : n(gridSize) {
        int v = n * n;
        idOfGrid.assign(v, -1);
        rowOfId.resize(v);
        colOfId.resize(v);
        auto assign = [&](int r, int c, int id) {
            idOfGrid[r * n + c] = id;
            rowOfId[id] = r;
            colOfId[id] = c;
        };
        // 行 0/1：首条带，自西向东 (0,0),(1,0),(0,1),(1,1)...
        for (int c = 0; c < n; ++c) {
            assign(0, c, 2 * c);
            assign(1, c, 2 * c + 1);
        }
        // 行 2..n-1：每个条带引入一整行新顶点，方向交替
        for (int r = 2; r < n; ++r) {
            int base = 2 * n + (r - 2) * n;
            bool rightToLeft = ((r - 1) % 2) == 1;
            for (int c = 0; c < n; ++c) {
                int col = rightToLeft ? (n - 1 - c) : c;
                assign(r, col, base + c);
            }
        }
    }

    int id(int r, int c) const { return idOfGrid[r * n + c]; }

    // 生成全部三角形（网格坐标），顺序满足首次出现递增；绕向统一为逆时针。
    // 注意：三角条带中相邻三角形的朝向天然相反，必须每隔一个翻转一次，
    // 否则一半三角形背面朝外（Cesium 背面剔除后呈棋盘状空洞）
    std::vector<std::array<int, 3>> triangles() const {
        std::vector<std::array<int, 3>> tris;
        tris.reserve(2 * (n - 1) * (n - 1));
        auto emitStrip = [&](const std::vector<std::pair<int, int>> &seq, bool rightToLeft) {
            for (size_t k = 0; k + 2 < seq.size(); ++k) {
                int a = id(seq[k].first, seq[k].second);
                int b = id(seq[k + 1].first, seq[k + 1].second);
                int c = id(seq[k + 2].first, seq[k + 2].second);
                if (rightToLeft) std::swap(b, c); // 条带行进方向决定基础绕向
                if (k % 2 == 1) std::swap(b, c);  // 条带相邻三角形朝向交替
                tris.push_back({a, b, c});
            }
        };
        // 条带 1：行 0/1，自西向东
        {
            std::vector<std::pair<int, int>> seq;
            for (int c = 0; c < n; ++c) {
                seq.push_back({0, c});
                seq.push_back({1, c});
            }
            emitStrip(seq, false);
        }
        // 条带 b：行 b/b+1（b = 1..n-2），方向交替（与条带 1 首尾相接）
        for (int b = 1; b <= n - 2; ++b) {
            bool rightToLeft = (b % 2) == 1;
            std::vector<std::pair<int, int>> seq;
            if (rightToLeft) {
                for (int c = n - 1; c >= 0; --c) {
                    seq.push_back({b, c});
                    seq.push_back({b + 1, c});
                }
            } else {
                for (int c = 0; c < n; ++c) {
                    seq.push_back({b, c});
                    seq.push_back({b + 1, c});
                }
            }
            emitStrip(seq, rightToLeft);
        }
        return tris;
    }
};

} // namespace

std::vector<uint8_t> encodeQuantizedMesh(const HeightGrid &grid) {
    const int n = grid.size;
    const int vertexCount = n * n;
    const GeoBounds &b = grid.bounds;

    StripLayout layout(n);

    // ---------- 顶点量化与 ECEF 坐标 ----------
    // 高度范围优先取调用方给定的有效值范围（CesiumLab fillTile 语义：
    // minH/maxH 只统计有效采样），未提供时从 heights 全量统计
    double minH, maxH;
    if (grid.hasRange) {
        minH = grid.minH;
        maxH = grid.maxH;
    } else {
        minH = maxH = grid.heights.empty() ? 0.0 : grid.heights[0];
        for (double h : grid.heights) {
            minH = std::fmin(minH, h);
            maxH = std::fmax(maxH, h);
        }
    }
    double hRange = maxH - minH;

    std::vector<uint16_t> u(vertexCount), v(vertexCount), hq(vertexCount);
    std::vector<Vec3> ecef(vertexCount);
    Vec3 aabbMin{1e300, 1e300, 1e300}, aabbMax{-1e300, -1e300, -1e300};

    for (int r = 0; r < n; ++r) {
        double lat = b.north - (b.north - b.south) * r / (n - 1);
        for (int c = 0; c < n; ++c) {
            double lon = b.west + (b.east - b.west) * c / (n - 1);
            double h = grid.heights[r * n + c];
            int id = layout.id(r, c);
            u[id] = (uint16_t)std::lround((double)c / (n - 1) * kQuantMax);
            v[id] = (uint16_t)std::lround((double)(n - 1 - r) / (n - 1) * kQuantMax);
            // 量化并钳制到 0..32767：空洞置 0 的点在有效值范围之下时
            // 量化值为负，未钳制会回绕成大 uint16（顶点高度错乱）
            long q = hRange > 1e-9 ? std::lround((h - minH) / hRange * kQuantMax) : 0L;
            hq[id] = (uint16_t)std::clamp(q, 0L, (long)kQuantMax);
            Vec3 p = geodeticToEcef(lon, lat, h);
            ecef[id] = p;
            aabbMin.x = std::fmin(aabbMin.x, p.x);
            aabbMin.y = std::fmin(aabbMin.y, p.y);
            aabbMin.z = std::fmin(aabbMin.z, p.z);
            aabbMax.x = std::fmax(aabbMax.x, p.x);
            aabbMax.y = std::fmax(aabbMax.y, p.y);
            aabbMax.z = std::fmax(aabbMax.z, p.z);
        }
    }

    // 中心：笛卡尔包围盒中点（与 ctb 一致）
    Vec3 center{(aabbMin.x + aabbMax.x) * 0.5,
                (aabbMin.y + aabbMax.y) * 0.5,
                (aabbMin.z + aabbMax.z) * 0.5};

    // 包围球：质心 + 最大距离
    Vec3 bsCenter{0, 0, 0};
    for (const Vec3 &p : ecef) bsCenter = bsCenter + p;
    bsCenter = bsCenter * (1.0 / vertexCount);
    double bsRadius = 0;
    for (const Vec3 &p : ecef) {
        bsRadius = std::fmax(bsRadius, (p - bsCenter).magnitude());
    }

    Vec3 horizon = horizonOcclusionPoint(ecef, bsCenter);

    // ---------- 写文件 ----------
    ByteWriter w;
    // 头部 88 字节
    w.f64(center.x);
    w.f64(center.y);
    w.f64(center.z);
    w.f32((float)minH);
    w.f32((float)maxH);
    w.f64(bsCenter.x);
    w.f64(bsCenter.y);
    w.f64(bsCenter.z);
    w.f64(bsRadius);
    w.f64(horizon.x);
    w.f64(horizon.y);
    w.f64(horizon.z);

    // 顶点数据（zigzag 差分）
    w.u32((uint32_t)vertexCount);
    for (int component = 0; component < 3; ++component) {
        const std::vector<uint16_t> &arr =
            component == 0 ? u : (component == 1 ? v : hq);
        int prev = 0;
        for (int i = 0; i < vertexCount; ++i) {
            int d = (int)arr[i] - prev;
            w.u16(zigzagEncode(d));
            prev = (int)arr[i];
        }
    }

    // 索引数据（2/4 字节对齐）
    bool indices32 = vertexCount > 65536;
    w.padTo(indices32 ? 4 : 2);

    auto triangles = layout.triangles();
    w.u32((uint32_t)triangles.size());
    uint32_t highest = 0;
    for (const auto &t : triangles) {
        for (int idx : t) {
            uint32_t code = highest - (uint32_t)idx;
            if (indices32) w.u32(code);
            else w.u16((uint16_t)code);
            if (code == 0) ++highest;
        }
    }

    // 边索引（原始顶点 id，Cesium 用于裙边）
    auto writeEdge = [&](auto predicate) {
        std::vector<uint32_t> ids;
        for (int id = 0; id < vertexCount; ++id) {
            if (predicate(layout.rowOfId[id], layout.colOfId[id])) ids.push_back(id);
        }
        w.u32((uint32_t)ids.size());
        for (uint32_t id : ids) {
            if (indices32) w.u32(id);
            else w.u16((uint16_t)id);
        }
    };
    writeEdge([&](int, int c) { return c == 0; });         // west
    writeEdge([&](int r, int) { return r == n - 1; });     // south
    writeEdge([&](int, int c) { return c == n - 1; });     // east
    writeEdge([&](int r, int) { return r == 0; });         // north

    return w.take();
}

// ---------------- 解码 ----------------

int DecodedTile::gridSize() const {
    int n = (int)std::lround(std::sqrt((double)vertexCount));
    return (size_t)n * n == vertexCount ? n : 0;
}

namespace {
struct ByteReader {
    const uint8_t *data;
    size_t size, pos = 0;
    bool ok = true;

    template <typename T>
    bool read(T &out) {
        if (pos + sizeof(T) > size) {
            ok = false;
            return false;
        }
        std::memcpy(&out, data + pos, sizeof(T));
        pos += sizeof(T);
        return true;
    }
    bool skip(size_t n) {
        if (pos + n > size) {
            ok = false;
            return false;
        }
        pos += n;
        return true;
    }
};
} // namespace

bool decodeQuantizedMesh(const std::vector<uint8_t> &data, DecodedTile &out, std::string &error) {
    ByteReader r{data.data(), data.size()};
    auto &h = out.header;

    if (!r.read(h.centerX) || !r.read(h.centerY) || !r.read(h.centerZ) ||
        !r.read(h.minHeight) || !r.read(h.maxHeight) ||
        !r.read(h.bsCenterX) || !r.read(h.bsCenterY) || !r.read(h.bsCenterZ) ||
        !r.read(h.bsRadius) ||
        !r.read(h.horizonX) || !r.read(h.horizonY) || !r.read(h.horizonZ)) {
        error = "文件过小，无法读取头部";
        return false;
    }
    if (!r.read(out.vertexCount) || out.vertexCount == 0) {
        error = "顶点数无效";
        return false;
    }

    auto readComponent = [&](std::vector<uint16_t> &arr) {
        arr.resize(out.vertexCount);
        int acc = 0;
        for (uint32_t i = 0; i < out.vertexCount; ++i) {
            uint16_t raw;
            if (!r.read(raw)) return false;
            acc += zigzagDecode(raw);
            arr[i] = (uint16_t)acc;
        }
        return true;
    };
    if (!readComponent(out.u) || !readComponent(out.v) || !readComponent(out.height)) {
        error = "顶点数据不完整";
        return false;
    }

    out.indices32Bit = out.vertexCount > 65536;
    size_t align = out.indices32Bit ? 4 : 2;
    if (!r.skip((align - r.pos % align) % align)) {
        error = "索引对齐越界";
        return false;
    }
    if (!r.read(out.triangleCount)) {
        error = "缺少三角形计数";
        return false;
    }

    out.indices.resize((size_t)out.triangleCount * 3);
    uint32_t highest = 0;
    for (uint32_t i = 0; i < (uint32_t)out.indices.size(); ++i) {
        uint32_t code;
        if (out.indices32Bit) {
            if (!r.read(code)) { error = "索引数据不完整"; return false; }
        } else {
            uint16_t c16;
            if (!r.read(c16)) { error = "索引数据不完整"; return false; }
            code = c16;
        }
        out.indices[i] = highest - code;
        if (code == 0) ++highest;
    }

    auto readEdge = [&](std::vector<uint32_t> &ids) {
        uint32_t count;
        if (!r.read(count)) return false;
        ids.resize(count);
        for (uint32_t i = 0; i < count; ++i) {
            if (out.indices32Bit) {
                if (!r.read(ids[i])) return false;
            } else {
                uint16_t v16;
                if (!r.read(v16)) return false;
                ids[i] = v16;
            }
        }
        return true;
    };
    if (!readEdge(out.westIndices) || !readEdge(out.southIndices) ||
        !readEdge(out.eastIndices) || !readEdge(out.northIndices)) {
        error = "边索引不完整";
        return false;
    }
    return true;
}

} // namespace gis
