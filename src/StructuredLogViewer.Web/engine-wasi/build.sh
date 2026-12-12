#!/usr/bin/env bash
# Builds engine.wasm: the web engine compiled ahead of time to wasm32-wasip1 by csharpc
# (https://github.com/jonathanperis/csharpc), and stages it with its worker in bin/wwwroot/.
#
#   ./build.sh                 set up the toolchain if needed, then build
#   ./build.sh --toolchain     set up the toolchain only
#
# The toolchain lives in $CSHARPC_WASI_HOME (default ~/.cache/csharpc-wasm) and is fetched once:
#   wasi-sdk 24 (LLVM 18, what csharpc's wasm target expects)
#   the csharpc 0.1.0-alpha release, used only for the libLLVM 18 it ships
#   csharpc built from source at CSHARPC_REV with csharpc-wasi.patch applied (needs the .NET 11 SDK)
#   the compression shims from shims/build-shims.sh
# See README.md for what the patch changes and why.
#
# Compiling takes about two minutes and peaks near 4 GB of memory.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
TOOLS="${CSHARPC_WASI_HOME:-$HOME/.cache/csharpc-wasm}"
OUT="$HERE/bin/wwwroot"

CSHARPC_REV=5ba69a44018295088f2a9a3c59b72629b9a352fd
CSHARPC_RELEASE=0.1.0-alpha
WASI_SDK_MAJOR=24

TOOLCHAIN_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --toolchain) TOOLCHAIN_ONLY=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  WASI_HOST=x86_64-linux; CSHARPC_HOST=linux-x64
                 CSHARPC_SHA=2e1540a7484acc9489cb483b876fa600190900fa8891010c8b8f1d544a435663 ;;
  Linux-aarch64) WASI_HOST=arm64-linux;  CSHARPC_HOST=linux-arm64
                 CSHARPC_SHA=3f3a1685595300cf6c1c525a5bdf74fa2c40ede3cea197109452f81b4b077a5c ;;
  Darwin-arm64)  WASI_HOST=arm64-macos;  CSHARPC_HOST=osx-arm64
                 CSHARPC_SHA=47bc674d0970ba133e6abaaff72f66704d99329b1a9fceb8f6ffc7a9395ad3e0 ;;
  *) echo "no csharpc release for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

mkdir -p "$TOOLS"

# --- wasi-sdk -------------------------------------------------------------------------------------
export WASI_SDK_PATH="$TOOLS/wasi-sdk-$WASI_SDK_MAJOR.0-$WASI_HOST"
if [ ! -x "$WASI_SDK_PATH/bin/clang" ]; then
  echo "fetching wasi-sdk $WASI_SDK_MAJOR"
  curl -fsSL "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$WASI_SDK_MAJOR/wasi-sdk-$WASI_SDK_MAJOR.0-$WASI_HOST.tar.gz" \
    | tar xz -C "$TOOLS"
fi

# --- libLLVM, from the csharpc release --------------------------------------------------------------
RELEASE_DIR="$TOOLS/csharpc-$CSHARPC_RELEASE-$CSHARPC_HOST"
if [ ! -d "$RELEASE_DIR/lib" ]; then
  echo "fetching csharpc $CSHARPC_RELEASE for libLLVM"
  tgz="$TOOLS/csharpc-$CSHARPC_RELEASE-$CSHARPC_HOST.tar.gz"
  curl -fsSL -o "$tgz" "https://github.com/jonathanperis/csharpc/releases/download/v$CSHARPC_RELEASE/csharpc-$CSHARPC_RELEASE-$CSHARPC_HOST.tar.gz"
  [ "$(sha256 "$tgz")" = "$CSHARPC_SHA" ] || { echo "checksum mismatch: $tgz" >&2; rm -f "$tgz"; exit 1; }
  tar xzf "$tgz" -C "$TOOLS"
fi
if [ -z "${CSHARPC_LIBLLVM:-}" ]; then
  CSHARPC_LIBLLVM="$(ls "$RELEASE_DIR"/lib/libLLVM*.so* "$RELEASE_DIR"/lib/libLLVM*.dylib 2>/dev/null | head -1 || true)"
  [ -n "$CSHARPC_LIBLLVM" ] || { echo "no libLLVM in $RELEASE_DIR/lib; set CSHARPC_LIBLLVM" >&2; exit 1; }
fi
export CSHARPC_LIBLLVM
# libLLVM 18 links libxml2.so.2, which newer distributions (Ubuntu 26.04) no longer ship. Put a
# libxml2.so.2 and the libicu it needs in $TOOLS/compat/lib (README.md) and they are picked up here.
if [ -d "$TOOLS/compat/lib" ]; then
  export LD_LIBRARY_PATH="$TOOLS/compat/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

# --- csharpc, patched, from source ------------------------------------------------------------------
SRC="$TOOLS/csharpc-src"
CSHARPC_DLL="$SRC/src/Csharpc/bin/Release/net11.0/csharpc.dll"
PATCH="$HERE/csharpc-wasi.patch"
STAMP="$SRC/.engine-wasi-patch.sha256"
if [ ! -d "$SRC/.git" ]; then
  git clone --quiet https://github.com/jonathanperis/csharpc.git "$SRC"
fi
want="$CSHARPC_REV $(sha256 "$PATCH")"
if [ "$(cat "$STAMP" 2>/dev/null)" != "$want" ] || [ ! -f "$CSHARPC_DLL" ]; then
  echo "building csharpc $CSHARPC_REV with csharpc-wasi.patch"
  git -C "$SRC" fetch --quiet origin "$CSHARPC_REV" 2>/dev/null || true
  git -C "$SRC" checkout --quiet --force "$CSHARPC_REV"
  git -C "$SRC" clean --quiet -fd src
  git -C "$SRC" apply "$PATCH"
  ( cd "$SRC" && dotnet build src/Csharpc -c Release -nologo -v quiet )
  echo "$want" > "$STAMP"
fi

# --- compression shims ------------------------------------------------------------------------------
export CSHARPC_WASI_SHIM_DIR="$TOOLS/shims"
if [ ! -f "$CSHARPC_WASI_SHIM_DIR/libSystem.IO.Compression.Native.a" ]; then
  "$HERE/shims/build-shims.sh" "$CSHARPC_WASI_SHIM_DIR"
fi

[ "$TOOLCHAIN_ONLY" = 1 ] && { echo "toolchain ready in $TOOLS"; exit 0; }

# --- the engine -------------------------------------------------------------------------------------
dotnet build "$HERE/StructuredLogViewer.WasiEngine.csproj" -c Release -nologo -v quiet
IL="$REPO/bin/StructuredLogViewer.WasiEngine/Release/net10.0"
[ -f "$IL/StructuredLogViewer.WasiEngine.dll" ] || { echo "build output not found in $IL" >&2; exit 1; }

mkdir -p "$OUT"
# --allow-unsupported: the few framework paths csharpc cannot compile become stubs that trap if
# reached (README.md lists the ones the engine is known to carry). The engine never reaches them on
# the requests the parity check covers.
( cd "$IL" && dotnet "$CSHARPC_DLL" --target wasm32-wasip1 -c Release --allow-unsupported \
    StructuredLogViewer.WasiEngine.dll -o "$OUT/engine.wasm" )

cp "$HERE/wwwroot/engine-wasi-worker.js" "$HERE/wwwroot/wasi-engine.js" "$HERE/../engine/wwwroot/binlog-source.js" "$OUT/"
echo
ls -la "$OUT"
