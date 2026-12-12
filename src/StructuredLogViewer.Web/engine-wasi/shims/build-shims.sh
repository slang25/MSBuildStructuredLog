#!/usr/bin/env bash
# Builds the native shim System.IO.Compression's IL calls (libSystem.IO.Compression.Native) for
# wasm32-wasip1, as the static archives csharpc links in place of the NativeAOT runtime pack's
# (there is no NativeAOT pack for WebAssembly). csharpc finds them through CSHARPC_WASI_SHIM_DIR,
# which our csharpc patch adds (../csharpc-wasi.patch).
#
#   build-shims.sh <out-dir>        needs $WASI_SDK_PATH (wasi-sdk 24, LLVM 18 like csharpc)
#
# What goes in:
#   libz.a                            zlib 1.3.1 (NativeAOT links zlib-ng; the zlib API is the same)
#   libSystem.IO.Compression.Native.a .NET 11's pal_zlib.c, unchanged, over that zlib
#   libbrotli*.a, libzstd.a           empty: csharpc wants every archive of the shim to exist, and
#                                     nothing the engine runs reaches Brotli or Zstandard
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$(mkdir -p "$1" && cd "$1" && pwd)"
: "${WASI_SDK_PATH:?set WASI_SDK_PATH to a wasi-sdk 24 install}"
CC="$WASI_SDK_PATH/bin/clang"
AR="$WASI_SDK_PATH/bin/llvm-ar"
CFLAGS=(--target=wasm32-wasip1 "--sysroot=$WASI_SDK_PATH/share/wasi-sysroot" -O2 -DNDEBUG)

RUNTIME_TAG="v11.0.0"
ZLIB_VERSION="1.3.1"
SRC="$OUT/src"
mkdir -p "$SRC"

fetch() { # url dest
  [ -s "$2" ] || curl -fsSL -o "$2" "$1"
}

# --- zlib --------------------------------------------------------------------------------------
fetch "https://github.com/madler/zlib/releases/download/v$ZLIB_VERSION/zlib-$ZLIB_VERSION.tar.gz" "$SRC/zlib.tar.gz"
echo "9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23  $SRC/zlib.tar.gz" | sha256sum -c --quiet
rm -rf "$SRC/zlib" && mkdir -p "$SRC/zlib" && tar xzf "$SRC/zlib.tar.gz" -C "$SRC/zlib" --strip-components=1
ZLIB_FILES=(adler32 crc32 deflate infback inffast inflate inftrees trees zutil compress uncompr)
OBJS=()
for f in "${ZLIB_FILES[@]}"; do
  "$CC" "${CFLAGS[@]}" -DHAVE_UNISTD_H -c "$SRC/zlib/$f.c" -o "$SRC/zlib/$f.o"
  OBJS+=("$SRC/zlib/$f.o")
done
rm -f "$OUT/libz.a" && "$AR" rcs "$OUT/libz.a" "${OBJS[@]}"

# --- .NET's zlib shim ------------------------------------------------------------------------------
RT="https://raw.githubusercontent.com/dotnet/runtime/$RUNTIME_TAG/src/native/libs"
mkdir -p "$SRC/pal"
fetch "$RT/System.IO.Compression.Native/pal_zlib.c" "$SRC/pal/pal_zlib.c"
fetch "$RT/System.IO.Compression.Native/pal_zlib.h" "$SRC/pal/pal_zlib.h"
fetch "$RT/Common/pal_types.h" "$SRC/pal/pal_types.h"
fetch "$RT/Common/pal_compiler.h" "$SRC/pal/pal_compiler.h"
mkdir -p "$SRC/pal/minipal"
fetch "https://raw.githubusercontent.com/dotnet/runtime/$RUNTIME_TAG/src/native/minipal/types.h" "$SRC/pal/minipal/types.h"
# pal_utilities.h pulls in the runtime's configure-generated pal_config.h, and pal_zlib.c needs
# nothing from it that pal_compiler.h doesn't already give; this stand-in is empty.
cp "$HERE/pal_utilities.h" "$SRC/pal/pal_utilities.h"
"$CC" "${CFLAGS[@]}" -I"$SRC/pal" -I"$SRC/zlib" -c "$SRC/pal/pal_zlib.c" -o "$SRC/pal/pal_zlib.o"
rm -f "$OUT/libSystem.IO.Compression.Native.a" && "$AR" rcs "$OUT/libSystem.IO.Compression.Native.a" "$SRC/pal/pal_zlib.o"

# --- placeholders ------------------------------------------------------------------------------------
for a in libbrotlienc.a libbrotlidec.a libbrotlicommon.a libzstd.a; do
  rm -f "$OUT/$a" && "$AR" rcs "$OUT/$a"
done

ls -la "$OUT"/*.a
