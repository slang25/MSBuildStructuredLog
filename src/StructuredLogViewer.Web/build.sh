#!/usr/bin/env bash
# Builds the web viewer: gpui UI (Rust → wasm32 via trunk) plus the engine, staged into dist/.
# The engine comes in two builds of the same C# code, and dist/ carries whichever were built:
#   csharpc  engine-wasi/build.sh: compiled ahead of time to wasm32-wasip1 (engine.wasm). The UI
#            uses it wherever the browser has WebAssembly JSPI.
#   dotnet   engine/build.sh: browser-wasm on dotnet.js (_framework/). The fallback without JSPI.
#   ?engine=csharpc|dotnet in the page URL overrides the choice.
#
#   ./build.sh              build everything, then serve http://127.0.0.1:8780/
#   ./build.sh --no-serve   build only
#   ./build.sh --ui-only    skip both engine builds (reuse the last ones)
#   ./build.sh --no-dotnet  skip the dotnet.js engine (engine/build.sh is pinned to a macOS install)
#   ./build.sh --no-csharpc skip the csharpc engine
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UI="$HERE/../StructuredLogViewer.Gpui"
DIST="$HERE/dist"
PORT="${PORT:-8780}"

UI_ONLY=0; SERVE=1; DOTNET=1; CSHARPC=1
for arg in "$@"; do
  case "$arg" in
    --ui-only) UI_ONLY=1 ;;
    --no-serve) SERVE=0 ;;
    --no-dotnet) DOTNET=0 ;;
    --no-csharpc) CSHARPC=0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# 1. Engines: dotnet.js publish to engine/**/publish/wwwroot; csharpc to engine-wasi/bin/wwwroot.
if [ "$UI_ONLY" = 0 ]; then
  [ "$DOTNET" = 1 ] && ( cd "$HERE/engine" && ./build.sh )
  [ "$CSHARPC" = 1 ] && "$HERE/engine-wasi/build.sh"
fi
ENGINE_WWWROOT=""
[ "$DOTNET" = 1 ] && ENGINE_WWWROOT="$(find "$HERE/engine" -type d -path '*publish/wwwroot' | head -1)"
WASI_WWWROOT=""
[ "$CSHARPC" = 1 ] && [ -f "$HERE/engine-wasi/bin/wwwroot/engine.wasm" ] && WASI_WWWROOT="$HERE/engine-wasi/bin/wwwroot"
if [ -z "$ENGINE_WWWROOT" ] && [ -z "$WASI_WWWROOT" ]; then
  echo "no engine build found (engine/**/publish/wwwroot or engine-wasi/bin/wwwroot)" >&2; exit 1
fi

# 2. UI: trunk writes dist/ (index.html, the wasm, the wasm-bindgen shim).
( cd "$UI" && trunk build --release )

# 3. Stage the engines next to the UI so one static server serves everything.
if [ -n "$ENGINE_WWWROOT" ]; then
  cp -R "$ENGINE_WWWROOT/_framework" "$DIST/_framework"
  cp "$ENGINE_WWWROOT/engine-worker.js" "$DIST/engine-worker.js"
fi
if [ -n "$WASI_WWWROOT" ]; then
  cp "$WASI_WWWROOT/engine.wasm" "$WASI_WWWROOT/engine-wasi-worker.js" "$WASI_WWWROOT/wasi-engine.js" "$DIST/"
else
  # JSPI browsers still ask for engine-wasi-worker.js; without a csharpc build, it runs dotnet.js.
  printf "// No csharpc engine in this build: run the dotnet.js one.\nimport './engine-worker.js';\n" \
    > "$DIST/engine-wasi-worker.js"
fi
cp "$HERE/engine/wwwroot/binlog-source.js" "$DIST/binlog-source.js"
cp "$HERE/engine/wwwroot/sample.binlog" "$DIST/sample.binlog"
# The engine's protocol self-test. test.html?url=/gha/owner/repo/123 exercises the Actions path
# without the UI (or WebGPU); add &engine=csharpc to run it against engine.wasm.
cp "$HERE/engine/wwwroot/test.html" "$DIST/test.html"
du -sh "$DIST"/*.wasm "$DIST/_framework" 2>/dev/null || true

if [ "$SERVE" = 1 ]; then
  echo "Serving $DIST on http://127.0.0.1:$PORT/?binlog=sample.binlog  (Ctrl-C to stop)"
  exec python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$DIST"
fi
