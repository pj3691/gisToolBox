<#
.SYNOPSIS
  发布脚本：收集 exe + GDAL 运行时 DLL + proj/gdal 数据 → release/ 绿色目录
.DESCRIPTION
  分发方式与 CesiumLab 相同：调用方整体拷贝 release/ 目录即可，无需安装任何环境。
  exe 运行时会自动探测同目录下的 proj_data / gdal_data（见 lib/dataset.cpp）。
.EXAMPLE
  .\Publish.ps1
  .\Publish.ps1 -OutDir D:\dist\gis-tools
#>
param(
    [string]$Msys2Root = "C:\msys64",
    [string]$OutDir = (Join-Path $PSScriptRoot "release")
)

$ErrorActionPreference = "Stop"
$build = Join-Path $PSScriptRoot "build"

foreach ($exe in @("gis-terrain.exe", "gis-imagery.exe", "terrain-info.exe")) {
    if (-not (Test-Path (Join-Path $build $exe))) { throw "缺少 $exe，请先运行 .\Build.ps1" }
}

if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
New-Item -ItemType Directory -Path $OutDir | Out-Null
Copy-Item (Join-Path $build "gis-terrain.exe"), (Join-Path $build "gis-imagery.exe"), (Join-Path $build "terrain-info.exe") $OutDir

$bash = Join-Path $Msys2Root "usr\bin\bash.exe"
$envExe = Join-Path $Msys2Root "usr\bin\env.exe"
if (-not (Test-Path $bash)) { throw "未找到 MSYS2，请先运行 .\Bootstrap.ps1" }

# 在 UCRT64 环境中用 ldd 递归收集依赖 DLL（5 轮保证传递依赖收敛）并拷贝数据目录。
# 注意：PowerShell 5.1 传多行字符串给原生命令会破坏内嵌引号，故写入临时 .sh 执行
$collectScript = @"
set -e
export PATH=/usr/bin:/ucrt64/bin:`$PATH
REL="`$(cygpath -u '$OutDir')"
cd "`$REL"
for pass in 1 2 3 4 5; do
  for f in *.exe *.dll; do
    [ -e "`$f" ] || continue
    ldd "`$f" 2>/dev/null | grep -oE '/ucrt64/bin/[^ ]+\.dll' | while read -r d; do
      bn=`$(basename "`$d")
      [ -e "`$bn" ] || cp "`$d" .
    done
  done
done
mkdir -p proj_data gdal_data
if [ -d /ucrt64/share/proj ]; then cp -r /ucrt64/share/proj/. proj_data/; fi
if [ -d /ucrt64/share/gdal ]; then cp -r /ucrt64/share/gdal/. gdal_data/; fi
"@
$shFile = Join-Path $env:TEMP "gis-collect-deps.sh"
[System.IO.File]::WriteAllText($shFile, $collectScript.Replace("`r`n", "`n"))

Write-Host "收集 GDAL 运行时依赖..." -ForegroundColor Cyan
& $envExe MSYSTEM=UCRT64 $bash $shFile
if ($LASTEXITCODE -ne 0) { throw "依赖收集失败" }
Remove-Item $shFile -ErrorAction SilentlyContinue

# version.txt
$gdalVersion = (& $envExe MSYSTEM=UCRT64 $bash -lc "gdal-config --version").Trim()
$gccVersion = (& $envExe MSYSTEM=UCRT64 $bash -lc "gcc --version | head -1").Trim()
$lines = @(
    "gis-tools release",
    "构建时间: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')",
    "GDAL: $gdalVersion",
    "GCC: $gccVersion",
    "产物: gis-terrain.exe, gis-imagery.exe, terrain-info.exe"
)
$lines | Set-Content (Join-Path $OutDir "version.txt") -Encoding UTF8

$dlls = @(Get-ChildItem $OutDir -Filter *.dll)
$totalMB = [math]::Round((Get-ChildItem $OutDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1)
Write-Host ""
Write-Host "发布完成: $OutDir" -ForegroundColor Green
Write-Host "  可执行文件: gis-terrain.exe, gis-imagery.exe"
Write-Host "  运行时 DLL: $($dlls.Count) 个"
Write-Host "  数据目录: proj_data/, gdal_data/"
Write-Host "  总大小: $totalMB MB"
Write-Host "  调用方整体拷贝该目录即可，无需安装任何环境"
