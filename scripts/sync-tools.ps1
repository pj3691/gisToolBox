<#
.SYNOPSIS
  把 DataProcessing 里的工具产物同步到本平台的 tools/ 目录（工具目录自包含）。

.DESCRIPTION
  工作流：改了 C++ 源码 → 在 DataProcessing\Terrain 里 Build + Publish → 跑本脚本，
  平台的 tools/ 就更新到最新。

  - 三个 exe 分别进各自的工具目录（tools/gis-terrain/gis-terrain.exe …）
  - GDAL 运行时（173 个 DLL + proj_data + gdal_data，约 300MB）放共享目录
    tools/_shared/gdal/，由各工具清单的 pathPrepend + PROJ_DATA/GDAL_DATA 指向
  - gltfpack.exe 进 tools/optimize-model/（自包含）

.EXAMPLE
  .\scripts\sync-tools.ps1                 # 全量同步
  .\scripts\sync-tools.ps1 -SkipRuntime    # 只更新 exe（改了 C++ 代码、运行时没变时用）
#>
param(
    # DataProcessing 项目目录（已移入本平台根目录下）
    [string]$DataProcessing = (Join-Path (Split-Path $PSScriptRoot -Parent) 'DataProcessing'),
    # 跳过 GDAL 运行时（300MB）的同步
    [switch]$SkipRuntime
)

$ErrorActionPreference = 'Stop'

$platformRoot = Split-Path $PSScriptRoot -Parent
$toolsDir = Join-Path $platformRoot 'tools'
$release = Join-Path $DataProcessing 'Terrain\release'
$modelDir = Join-Path $DataProcessing 'Model'

Write-Host "平台工具目录: $toolsDir" -ForegroundColor Cyan
Write-Host "工具产物来源: $release" -ForegroundColor Cyan

if (-not (Test-Path $release)) {
    throw "找不到 $release，请先在 DataProcessing\Terrain 里运行 .\Build.ps1 与 .\Publish.ps1"
}

# ---------- 1. 各工具自己的可执行文件 ----------
$exeMap = @{
    'gis-terrain'  = 'gis-terrain.exe'
    'gis-imagery'  = 'gis-imagery.exe'
    'terrain-info' = 'terrain-info.exe'
}
foreach ($tool in $exeMap.Keys) {
    $source = Join-Path $release $exeMap[$tool]
    if (-not (Test-Path $source)) { throw "缺少 $source（Publish.ps1 是否已发布该 exe？）" }
    $targetDir = Join-Path $toolsDir $tool
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    Copy-Item $source $targetDir -Force
    Write-Host ("  {0,-14} <- {1}" -f $tool, $exeMap[$tool]) -ForegroundColor Green
}

# ---------- 2. gltfpack（第三方二进制，随 Model 目录） ----------
$gltfpack = Join-Path $modelDir 'gltfpack.exe'
if (Test-Path $gltfpack) {
    $targetDir = Join-Path $toolsDir 'optimize-model'
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    Copy-Item $gltfpack $targetDir -Force
    Write-Host ("  {0,-14} <- gltfpack.exe" -f 'optimize-model') -ForegroundColor Green
} else {
    Write-Host "  跳过 optimize-model：找不到 $gltfpack" -ForegroundColor Yellow
}

# ---------- 3. 共享 GDAL 运行时 ----------
if ($SkipRuntime) {
    Write-Host "  跳过共享运行时（-SkipRuntime）" -ForegroundColor Yellow
} else {
    $shared = Join-Path $toolsDir '_shared\gdal'
    New-Item -ItemType Directory -Path $shared -Force | Out-Null
    Copy-Item (Join-Path $release '*.dll') $shared -Force
    foreach ($dataDir in @('proj_data', 'gdal_data')) {
        $source = Join-Path $release $dataDir
        $target = Join-Path $shared $dataDir
        if (Test-Path $source) {
            if (Test-Path $target) { Remove-Item $target -Recurse -Force }
            Copy-Item $source $target -Recurse -Force
        }
    }
    $summary = Get-ChildItem $shared -Recurse -File | Measure-Object -Property Length -Sum
    Write-Host ("  {0,-14} <- {1} 个文件, {2} MB" -f '_shared/gdal', $summary.Count, [math]::Round($summary.Sum / 1MB, 1)) -ForegroundColor Green
}

Write-Host ''
Write-Host '同步完成。工具清单（tool.json）里的路径无需修改，它们是相对工具目录与 {toolsDir} 的。' -ForegroundColor Cyan
Write-Host '验证：npm run test:gis' -ForegroundColor Cyan
