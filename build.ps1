$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "Building huffstream_server.exe..."
& g++ -std=c++17 -O2 -Wall -Wextra `
    -I"$Root\include" -I"$Root\third_party" `
    "$Root\src\huff_engine.cpp" "$Root\src\server_main.cpp" `
    -o "$Root\huffstream_server.exe" -lws2_32 -pthread

Write-Host "Building engine_unit_tests.exe..."
& g++ -std=c++17 -O2 -Wall -Wextra `
    -I"$Root\include" `
    "$Root\src\huff_engine.cpp" "$Root\tests\engine_unit_tests.cpp" `
    -o "$Root\engine_unit_tests.exe"

Write-Host "Build succeeded."
