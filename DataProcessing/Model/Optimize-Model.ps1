<#
.SYNOPSIS
  gltfpack 模型优化辅助脚本（调用同目录下的 gltfpack.exe）
.EXAMPLE
  .\Optimize-Model.ps1 -Input .\in.glb -Output .\out.glb
  .\Optimize-Model.ps1 -Input .\in.glb -Output .\out.glb -SimplifyRatio 0.5
  .\Optimize-Model.ps1 -Input .\in.glb -Output .\out.glb -MaxTextureSize 2048 -NoQuantize
#>
param(
    [Parameter(Mandatory = $true)][string]$Input,
    [Parameter(Mandatory = $true)][string]$Output,
    # 减面比例 0~1，例如 0.5 表示保留约一半三角面；0 表示不减面
    [double]$SimplifyRatio = 0,
    # 限制纹理最大边长（像素），0 表示不限制
    [int]$MaxTextureSize = 0,
    # 跳过纹理压缩（保持原纹理）
    [switch]$NoTextureCompress,
    # 禁用顶点量化：输出不含 KHR_mesh_quantization，兼容不支持该扩展的旧引擎
    [switch]$NoQuantize
)

$ErrorActionPreference = "Stop"

$exe = Join-Path $PSScriptRoot "gltfpack.exe"
if (-not (Test-Path $exe)) { throw "未找到 $exe" }
if (-not (Test-Path $Input)) { throw "输入文件不存在: $Input" }

$arguments = @("-i", $Input, "-o", $Output)
if ($SimplifyRatio -gt 0) { $arguments += @("-si", "$SimplifyRatio") }
if ($MaxTextureSize -gt 0) { $arguments += @("-tl", "$MaxTextureSize") }
if (-not $NoTextureCompress) { $arguments += "-tc" }
if ($NoQuantize) { $arguments += "-noq" }

Write-Host "gltfpack $($arguments -join ' ')" -ForegroundColor Cyan
& $exe @arguments
if ($LASTEXITCODE -ne 0) { throw "gltfpack 处理失败，退出码: $LASTEXITCODE" }

$srcSize = (Get-Item $Input).Length / 1MB
$dstSize = (Get-Item $Output).Length / 1MB
Write-Host ("完成: {0:N2} MB -> {1:N2} MB (压缩率 {2:P1})" -f $srcSize, $dstSize, (1 - $dstSize / $srcSize)) -ForegroundColor Green
