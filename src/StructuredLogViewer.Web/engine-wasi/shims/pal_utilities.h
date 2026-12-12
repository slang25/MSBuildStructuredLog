// Stand-in for dotnet/runtime's src/native/libs/Common/pal_utilities.h when building pal_zlib.c for
// wasm32-wasip1 (build-shims.sh). The real header pulls in the runtime's configure-generated
// pal_config.h; pal_zlib.c only needs c_static_assert, which pal_compiler.h already defines.
#pragma once
