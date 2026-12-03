cmake_minimum_required(VERSION 3.16)
project(gis-tools CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

# ------------------------------------------------------------------
# GDAL：通过 gdal-config 获取编译/链接参数（MSYS2 UCRT64 环境）
# 注意 gdal-config 是 bash 脚本，需经 bash 调用
# ------------------------------------------------------------------
find_program(GDAL_CONFIG_EXECUTABLE NAMES gdal-config REQUIRED)
find_program(BASH_EXECUTABLE NAMES bash REQUIRED)
execute_process(COMMAND ${BASH_EXECUTABLE} -lc "gdal-config --version"
                OUTPUT_VARIABLE GDAL_VERSION OUTPUT_STRIP_TRAILING_WHITESPACE)
message(STATUS "GDAL version: ${GDAL_VERSION}")

execute_process(COMMAND ${BASH_EXECUTABLE} -lc "gdal-config --cflags"
                OUTPUT_VARIABLE _GDAL_CFLAGS OUTPUT_STRIP_TRAILING_WHITESPACE)
execute_process(COMMAND ${BASH_EXECUTABLE} -lc "gdal-config --libs"
                OUTPUT_VARIABLE _GDAL_LIBS OUTPUT_STRIP_TRAILING_WHITESPACE)
separate_arguments(_GDAL_CFLAGS UNIX_COMMAND "${_GDAL_CFLAGS}")
separate_arguments(_GDAL_LIBS UNIX_COMMAND "${_GDAL_LIBS}")

add_library(gdal_iface INTERFACE)
target_compile_options(gdal_iface INTERFACE ${_GDAL_CFLAGS})
# 必须用 target_link_libraries（而非 link_options），保证 -lgdal 位于目标文件之后（GNU ld 顺序敏感）
target_link_libraries(gdal_iface INTERFACE ${_GDAL_LIBS})

# ------------------------------------------------------------------
# giscore 静态库
# ------------------------------------------------------------------
file(GLOB GISCORE_SOURCES ${CMAKE_CURRENT_SOURCE_DIR}/src/lib/*.cpp)
add_library(giscore STATIC ${GISCORE_SOURCES})
target_include_directories(giscore PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src/lib)
target_link_libraries(giscore PUBLIC gdal_iface)

# ------------------------------------------------------------------
# 交付工具（对标 gltfpack.exe 的独立命令行产物）
# ------------------------------------------------------------------
add_executable(gis-terrain src/terrain/main.cpp)
target_link_libraries(gis-terrain PRIVATE giscore)

add_executable(gis-imagery src/imagery/main.cpp)
target_link_libraries(gis-imagery PRIVATE giscore)

# ------------------------------------------------------------------
# 内部测试工具
# ------------------------------------------------------------------
add_executable(gen-test-data src/tools/gen_test_data.cpp)
target_link_libraries(gen-test-data PRIVATE giscore)

add_executable(terrain-info src/tools/terrain_info.cpp)
target_link_libraries(terrain-info PRIVATE giscore)
