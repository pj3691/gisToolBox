<#
.SYNOPSIS
  端到端测试：合成数据生成 → 地形/影像切片 → 解码回读校验
.EXAMPLE
  .\run-tests.ps1
#>
param(
    [string]$Msys2Root = "C:\msys64"
)

$ErrorActionPreference = "Stop"

# build 目录下的 exe 动态链接 GDAL，需要 UCRT64 运行时目录在 PATH 中
$env:Path = "$(Join-Path $Msys2Root 'ucrt64\bin');$env:Path"

$root = Split-Path $PSScriptRoot -Parent
$build = Join-Path $root "build"
$exeTerrain = Join-Path $build "gis-terrain.exe"
$exeImagery = Join-Path $build "gis-imagery.exe"
$exeGen = Join-Path $build "gen-test-data.exe"
$exeInfo = Join-Path $build "terrain-info.exe"

foreach ($e in @($exeTerrain, $exeImagery, $exeGen, $exeInfo)) {
    if (-not (Test-Path $e)) { throw "缺少 $(Split-Path $e -Leaf)，请先运行 ..\Build.ps1" }
}

# 测试专用子目录：只清理本脚本自己生成的产物，绝不触碰 tmp 下用户放入的文件（如自备 DEM）
$tmp = Join-Path $PSScriptRoot "tmp\run-tests"
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

$script:failures = 0
function Assert-True([bool]$cond, [string]$msg) {
    if ($cond) { Write-Host "  [PASS] $msg" -ForegroundColor Green }
    else { Write-Host "  [FAIL] $msg" -ForegroundColor Red; $script:failures++ }
}

# ---------- 1. 生成合成测试数据 ----------
Write-Host "== 生成合成测试数据 ==" -ForegroundColor Cyan
& $exeGen dem -o "$tmp\dem.tif"
Assert-True (Test-Path "$tmp\dem.tif") "合成 DEM dem.tif 已生成"
& $exeGen imagery -o "$tmp\imagery.tif"
Assert-True (Test-Path "$tmp\imagery.tif") "合成影像 imagery.tif 已生成"

# ---------- 2. 地形切片 ----------
Write-Host "== 地形切片 ==" -ForegroundColor Cyan
& $exeTerrain -i "$tmp\dem.tif" -o "$tmp\terrain-out"
Assert-True ($LASTEXITCODE -eq 0) "gis-terrain 退出码 0"
Assert-True (Test-Path "$tmp\terrain-out\layer.json") "layer.json 已生成"
$layer = Get-Content "$tmp\terrain-out\layer.json" -Raw | ConvertFrom-Json
Assert-True ($layer.format -eq "quantized-mesh-1.0") "layer.json format = quantized-mesh-1.0"
Assert-True ($layer.scheme -eq "tms") "layer.json scheme = tms"
Assert-True ($layer.maxzoom -eq 12) "自动最大层级 = 12（实际 $($layer.maxzoom)）"
Assert-True ($layer.minzoom -eq 0) "最小层级 = 0"
$tiles = (Get-ChildItem "$tmp\terrain-out" -Recurse -Filter *.terrain).Count
Assert-True ($tiles -gt 0) "地形瓦片数量 $tiles > 0"
# 根层级：数据全部位于东半球，level 0（全球两块）中仅 1 块与数据相交
$rootTiles = @(Get-ChildItem "$tmp\terrain-out\0" -Recurse -Filter *.terrain -ErrorAction SilentlyContinue)
Assert-True ($rootTiles.Count -eq 1) "level 0 有 1 个瓦片（数据在东半球，实际 $($rootTiles.Count)）"

# ---------- 3. 探测高程与解析函数比对 ----------
Write-Host "== 高程精度校验 ==" -ForegroundColor Cyan
$lon = 116.1; $lat = 39.1; $z = 12
$tw = 360.0 / (2 * [math]::Pow(2, $z))
$th = 180.0 / [math]::Pow(2, $z)
$x = [math]::Floor(($lon + 180) / $tw)
$yN = [math]::Floor((90 - $lat) / $th)
$yTms = [int][math]::Pow(2, $z) - 1 - $yN
$tilePath = "$tmp\terrain-out\$z\$x\$yTms.terrain"
Assert-True (Test-Path $tilePath) "探测点瓦片存在 ($z/$x/$yTms)"

$west = -180 + $x * $tw; $north = 90 - $yN * $th
$east = $west + $tw; $south = $north - $th
$info = & $exeInfo -i $tilePath --probe-lon $lon --probe-lat $lat --west $west --south $south --east $east --north $north
Assert-True ($LASTEXITCODE -eq 0) "terrain-info 结构校验通过"
$m = ($info | Select-String '^PROBE ([\-\d\.]+)').Matches
Assert-True ($m.Count -eq 1) "terrain-info 输出探测值"
$probe = [double]$m[0].Groups[1].Value
$expected = 120.0 + 600.0 * [math]::Sin(($lon - 116.0) * 4.0 * [math]::PI) * [math]::Cos(($lat - 39.0) * 4.0 * [math]::PI)
$err = [math]::Abs($probe - $expected)
Assert-True ($err -lt 1.0) ("高程误差 {0:N3} m < 1 m（实测 {1:N3}，期望 {2:N3}）" -f $err, $probe, $expected)

# ---------- 3b. terrain-info 瓦片坐标与 GeoTIFF 导出（类 ctb-export） ----------
Write-Host "== terrain-info 瓦片坐标/导出 ==" -ForegroundColor Cyan
$info2 = & $exeInfo -i $tilePath -z $z -x $x -y $yTms --probe-lon $lon --probe-lat $lat
Assert-True ($LASTEXITCODE -eq 0) "terrain-info -z/-x/-y（TMS）执行成功"
$m2 = ($info2 | Select-String '^PROBE ([\-\d\.]+)').Matches
Assert-True ($m2.Count -eq 1 -and [math]::Abs([double]$m2[0].Groups[1].Value - $probe) -lt 1e-6) ("瓦片坐标探测与手动范围一致（{0}）" -f $m2[0].Groups[1].Value)
& $exeInfo -i $tilePath -z $z -x $x -y $yTms --export "$tmp\tile-export.tif" | Out-Null
Assert-True ((Test-Path "$tmp\tile-export.tif") -and (Get-Item "$tmp\tile-export.tif").Length -gt 1000) "terrain-info --export 生成 GeoTIFF"

# ---------- 3c. --resume 断点续切 ----------
Write-Host "== --resume 断点续切 ==" -ForegroundColor Cyan
& $exeTerrain -i "$tmp\dem.tif" -o "$tmp\terrain-out" --resume | Out-Null
Assert-True ($LASTEXITCODE -eq 0) "--resume 重跑成功"
$tiles2 = (Get-ChildItem "$tmp\terrain-out" -Recurse -Filter *.terrain).Count
Assert-True ($tiles2 -eq $tiles) "--resume 后瓦片数不变（$tiles2）"

# ---------- 4. nodata 空洞填充校验 ----------
Write-Host "== 空洞填充校验 ==" -ForegroundColor Cyan
$hLon = 116.25; $hLat = 39.25
$hx = [math]::Floor(($hLon + 180) / $tw)
$hyN = [math]::Floor((90 - $hLat) / $th)
$hyTms = [int][math]::Pow(2, $z) - 1 - $hyN
$hTile = "$tmp\terrain-out\$z\$hx\$hyTms.terrain"
Assert-True (Test-Path $hTile) "空洞中心瓦片存在 ($z/$hx/$hyTms)"
$hWest = -180 + $hx * $tw; $hNorth = 90 - $hyN * $th
$hInfo = & $exeInfo -i $hTile --probe-lon $hLon --probe-lat $hLat --west $hWest --south ($hNorth - $th) --east ($hWest + $tw) --north $hNorth
$hm = ($hInfo | Select-String '^PROBE ([\-\d\.]+)').Matches
Assert-True ($hm.Count -eq 1) "空洞瓦片可解码"
$hProbe = [double]$hm[0].Groups[1].Value
# 调和扩散填充值取决于空洞边界分布，无法精确预测；
# 只校验：值有限、在数据合理范围内（解析函数值域 120±600）、绝非 nodata(-9999)
Assert-True ($hProbe -gt -800 -and $hProbe -lt 800) ("空洞已填充且值在合理范围（实测 {0:N3}，值域 ±720）" -f $hProbe)

# ---------- 5. 影像切片 ----------
Write-Host "== 影像切片 ==" -ForegroundColor Cyan
& $exeImagery -i "$tmp\imagery.tif" -o "$tmp\imagery-out" --format jpeg
Assert-True ($LASTEXITCODE -eq 0) "gis-imagery 退出码 0"
$imgLayer = Get-Content "$tmp\imagery-out\layer.json" -Raw | ConvertFrom-Json
Assert-True ($imgLayer.tiles[0] -eq "{z}/{x}/{y}.jpg") "layer.json tiles 模板正确"
$jpgs = @(Get-ChildItem "$tmp\imagery-out" -Recurse -Filter *.jpg)
Assert-True ($jpgs.Count -gt 0) "影像瓦片数量 $($jpgs.Count) > 0"
$broken = @($jpgs | Where-Object { $_.Length -lt 200 })
Assert-True ($broken.Count -eq 0) "无过小（疑似损坏）的 JPEG（$($broken.Count) 个）"

# ---------- 汇总 ----------
Write-Host ""
if ($script:failures -eq 0) {
    Write-Host "全部测试通过" -ForegroundColor Green
    exit 0
} else {
    Write-Host "失败 $script:failures 项" -ForegroundColor Red
    exit 1
}
