<#
.SYNOPSIS
  构建脚本：在 MSYS2 UCRT64 环境中用 CMake + Ninja 构建全部工具
.EXAMPLE
  .\Build.ps1
  .\Build.ps1 -BuildType Debug
  .\Build.ps1 -Msys2Root D:\msys64 -CmakePath D:\ProgramFiles\cmake\bin\cmake.exe
#>
param(
    [string]$Msys2Root = "C:\msys64",
    [string]$CmakePath = "D:\ProgramFiles\cmake\bin\cmake.exe",
    [ValidateSet("Release", "Debug", "RelWithDebInfo")]
    [string]$BuildType = "Release",
    # 清理后重新配置
    [switch]$Clean
)

$ErrorActionPreference = "Stop"
$bash = Join-Path $Msys2Root "usr\bin\bash.exe"
$envExe = Join-Path $Msys2Root "usr\bin\env.exe"
if (-not (Test-Path $bash)) { throw "未找到 MSYS2，请先运行 .\Bootstrap.ps1" }

$projectDir = $PSScriptRoot
if ($Clean -and (Test-Path (Join-Path $projectDir "build"))) {
    Remove-Item -Recurse -Force (Join-Path $projectDir "build")
}

# CMake 位置：优先用本机已有，否则用环境内的
$cmakeExpr = if ($CmakePath -and (Test-Path $CmakePath)) {
    "`$(cygpath -u '$CmakePath')"
} else { "cmake" }

$command = "cd `$(cygpath -u '$projectDir') && $cmakeExpr -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=$BuildType && $cmakeExpr --build build"
Write-Host "构建 ($BuildType): $command" -ForegroundColor Cyan
& $envExe MSYSTEM=UCRT64 $bash -lc $command
if ($LASTEXITCODE -ne 0) { throw "构建失败，退出码: $LASTEXITCODE" }

Write-Host ""
Write-Host "构建完成，产物位于: $(Join-Path $projectDir 'build')" -ForegroundColor Green
Get-ChildItem (Join-Path $projectDir "build") -Filter *.exe | ForEach-Object { Write-Host "  $($_.Name)  $([math]::Round($_.Length/1KB)) KB" }
