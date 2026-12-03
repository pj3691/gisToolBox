<#
.SYNOPSIS
  一次性引导脚本：安装 MSYS2 UCRT64 编译工具链与 GDAL
.DESCRIPTION
  1. 通过 winget 安装 MSYS2（若不存在）
  2. 安装 UCRT64 GCC 工具链与 Ninja
  3. 获取 GDAL：默认用 pacman 预编译包；-GdalFromSource 则下载源码编译
  4. 校验 gcc / ninja / cmake / gdal-config 全部可用
.EXAMPLE
  .\Bootstrap.ps1
  .\Bootstrap.ps1 -Msys2Root D:\msys64
  .\Bootstrap.ps1 -GdalFromSource
#>
param(
    [string]$Msys2Root = "C:\msys64",
    # 复用本机已有的 CMake；传空则用 pacman 安装的 cmake
    [string]$CmakePath = "D:\ProgramFiles\cmake\bin\cmake.exe",
    # 下载 GDAL 源码编译（约 1~2 小时），默认使用预编译包
    [switch]$GdalFromSource
)

$ErrorActionPreference = "Stop"
$bash = Join-Path $Msys2Root "usr\bin\bash.exe"
$envExe = Join-Path $Msys2Root "usr\bin\env.exe"

function Invoke-Ucrt64([string]$Command) {
    Write-Host "[ucrt64] $Command" -ForegroundColor DarkGray
    & $envExe MSYSTEM=UCRT64 $bash -lc $Command
    if ($LASTEXITCODE -ne 0) { throw "命令执行失败 (退出码 $LASTEXITCODE): $Command" }
}

# ---------- 1. MSYS2 ----------
if (-not (Test-Path $bash)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "未检测到 MSYS2，通过 winget 安装（约 300MB）..." -ForegroundColor Cyan
        winget install --id MSYS2.MSYS2 -e --silent --accept-source-agreements --accept-package-agreements
    } else {
        # 无 winget：下载官方 base 压缩包（免安装版）并解压
        Write-Host "未检测到 MSYS2 与 winget，下载官方 base 包（约 100MB）..." -ForegroundColor Cyan
        $url = "https://github.com/msys2/msys2-installer/releases/download/nightly-x86_64/msys2-base-x86_64-latest.sfx.exe"
        $sfx = Join-Path $env:TEMP "msys2-base-x86_64-latest.sfx.exe"
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $url -OutFile $sfx -UseBasicParsing
        # 自解压（7z 格式），-o<目录> 指定目标；msys2-base 解压后带一层 msys64 目录
        $extractRoot = Split-Path $Msys2Root -Parent
        & $sfx -y "-o$extractRoot" | Out-Null
        Remove-Item $sfx -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path $bash)) {
        throw "MSYS2 安装失败，请手动安装到 $Msys2Root 后重试（官方下载: https://www.msys2.org/）"
    }
    # base 包首次需要初始化（注册系统、清理遗留标记）
    & $envExe MSYSTEM=MSYS $bash -lc "rm -rf /etc/pacman.d/gnupg; pacman-key --init; pacman-key --populate msys2 || true"
}
Write-Host "MSYS2 位置: $Msys2Root" -ForegroundColor Green

# ---------- 2. 系统包更新 + 工具链 ----------
# 首次更新可能替换 pacman 自身导致第一次非零退出，重试一次
Invoke-Ucrt64 "pacman -Syu --noconfirm || true"
Invoke-Ucrt64 "pacman -Syu --noconfirm"
Invoke-Ucrt64 "pacman -S --needed --noconfirm mingw-w64-ucrt-x86_64-toolchain mingw-w64-ucrt-x86_64-ninja mingw-w64-ucrt-x86_64-make"

# ---------- 3. GDAL ----------
if ($GdalFromSource) {
    Write-Host "从源码编译 GDAL（依赖较多，耗时约 1~2 小时）..." -ForegroundColor Yellow
    Invoke-Ucrt64 "pacman -S --needed --noconfirm mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-sqlite3 mingw-w64-ucrt-x86_64-libgeotiff mingw-w64-ucrt-x86_64-hdf5 mingw-w64-ucrt-x86_64-netcdf mingw-w64-ucrt-x86_64-libpng mingw-w64-ucrt-x86_64-libjpeg-turbo mingw-w64-ucrt-x86_64-zlib mingw-w64-ucrt-x86_64-xz mingw-w64-ucrt-x86_64-zstd mingw-w64-ucrt-x86_64-libwebp mingw-w64-ucrt-x86_64-curl mingw-w64-ucrt-x86_64-geos mingw-w64-ucrt-x86_64-proj mingw-w64-ucrt-x86_64-libtiff mingw-w64-ucrt-x86_64-expat mingw-w64-ucrt-x86_64-libxml2 mingw-w64-ucrt-x86_64-json-c mingw-w64-ucrt-x86_64-pcre2"
    Invoke-Ucrt64 "cd ~ && rm -rf gdal-src && git clone --depth 1 https://github.com/OSGeo/gdal.git gdal-src"
    Invoke-Ucrt64 "cd ~/gdal-src && cmake -G Ninja -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF -DBUILD_APPS=OFF -DBUILD_PYTHON_BINDINGS=OFF && cmake --build build -j && cmake --install build"
} else {
    Write-Host "安装预编译 GDAL..." -ForegroundColor Cyan
    Invoke-Ucrt64 "pacman -S --needed --noconfirm mingw-w64-ucrt-x86_64-gdal"
}

# ---------- 4. 校验 ----------
$cmakeCheck = if ($CmakePath -and (Test-Path $CmakePath)) {
    "`$(cygpath -u '$CmakePath') --version"
} else {
    "pacman -S --needed --noconfirm mingw-w64-ucrt-x86_64-cmake && cmake --version"
}
Invoke-Ucrt64 "gcc --version | head -1 && ninja --version && $cmakeCheck | head -1 && gdal-config --version && echo '---- 引导完成 ----'"

Write-Host ""
Write-Host "工具链就绪。下一步: .\Build.ps1" -ForegroundColor Green
