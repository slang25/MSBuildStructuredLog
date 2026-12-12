# engine-wasi: the web engine compiled ahead of time by csharpc

The same engine as `../engine` (`EngineCore.Call(method, argsJson)` over
`StructuredLogger` and the bridge's `BridgeSession`/`NodeFormatter`/`SearchExecution`),
compiled to a single `engine.wasm` (wasm32-wasip1) by
[csharpc](https://github.com/jonathanperis/csharpc), an IL → LLVM compiler. There is no
.NET runtime in the browser: no Mono, no dotnet.js, no `_framework/`.

```
Web Worker: engine-wasi-worker.js            dist/engine-wasi-worker.js
 ├─ binlog-source.js   fetch / File / unzip  (shared with engine-worker.js)
 └─ wasi-engine.js     WASI preview1 + in-memory FS, JSPI
       engine.wasm     Program.cs: stdin "method\targs" → stdout "result"   dist/engine.wasm
```

csharpc has no way to export a function on wasm, so the engine is a WASI *command*:
`Program.cs` reads one request per line from stdin and writes one JSON reply per line to
stdout (progress goes to stderr). Between requests it blocks in `fd_read(0)`; in the
browser that import is a JSPI `WebAssembly.Suspending` function, so the read parks the
wasm stack and gives the worker its event loop back until the next message arrives.
The worker speaks exactly the protocol of `engine-worker.js`, so the UI cannot tell the
two apart. It picks this one wherever `WebAssembly.Suspending` exists (Chrome 137+); see
`engine_worker` in `../../StructuredLogViewer.Gpui/src/web.rs`.

## Build

```sh
./build.sh               # toolchain on first run, then dotnet build + csharpc → bin/wwwroot/
./build.sh --toolchain   # toolchain only
```

`../build.sh` runs this and stages `bin/wwwroot/` into `dist/`. The toolchain goes into
`$CSHARPC_WASI_HOME` (default `~/.cache/csharpc-wasm`):

- **wasi-sdk 24** (LLVM 18, which csharpc's wasm target is built against).
- **The csharpc 0.1.0-alpha release**, for the `libLLVM-18` it ships (checksummed).
- **csharpc built from source** at the commit pinned in `build.sh`, with
  `csharpc-wasi.patch` applied. Building it needs the .NET 11 SDK.
- **Compression shims**: `shims/build-shims.sh` builds zlib 1.3.1 and .NET 11's
  `pal_zlib.c` for wasm32-wasip1. These replace the `libSystem.IO.Compression.Native`
  that a NativeAOT runtime pack would provide, which is needed because binlogs are
  gzip streams. .NET ships zlib-ng, so data the engine compresses comes out byte-for-byte
  different, though it still round-trips. The engine only decompresses, so this doesn't
  matter here.

libLLVM 18 links `libxml2.so.2`, which Ubuntu 26.04 no longer ships. Put a `libxml2.so.2`
and the `libicuuc.so.76`/`libicudata.so.76` it needs (Debian's `libxml2` 2.9.14 and
`libicu76` packages) in `$CSHARPC_WASI_HOME/compat/lib`, and `build.sh` adds that folder
to `LD_LIBRARY_PATH`.

The csharpc step takes about two minutes and peaks near 4 GB of memory. The engine's IL
build is `StructuredLogViewer.WasiEngine.csproj`. It compiles `../engine/EngineCore.cs`
and the bridge sources directly instead of referencing the NativeAOT bridge project, and
defines `NO_NUGET_SEARCH`.

## Sizes and speed

`engine.wasm` is 14.7 MB, or 4.6 MB gzipped, and it is the whole engine. The dotnet.js AOT
`_framework/` is 31 MB.

`test.html?engine=csharpc` on `sample.binlog` (357,856 nodes), headless Chrome 158 on a
Ryzen 7 8845HS under Linux. Each figure is the median of three runs, timed as the
page round trip through the worker:

| call | csharpc |
| --- | --- |
| worker ready | 40 ms |
| open | 207 ms |
| node_children root | 9 ms |
| node_preprocess (1.5 M chars) | 76 ms |
| search `$warning` | 4.8 ms |
| search `Csc` | 11 ms |
| timeline | 12 ms |

The dotnet.js table in `../README.md` was measured on a different machine (macOS), so
compare it only roughly: AOT open was 1,079 ms there, against 207 ms here.

One known slow spot: a `$secret` search over `src/StructuredLogViewer.Gpui/testdata/msbuild.binlog`
takes 1.2–3 s, against 0.5 s on CoreCLR.

## Parity

`EngineCore` is shared code, so the check is the engine's output: the same requests sent
to the CoreCLR build of `StructuredLogViewer.WasiEngine` and to `engine.wasm`, compared
reply by reply. The run covered:

- open, build_info, node_children in all three sorts, timeline, project_graph,
  build_stats and files_list;
- ten searches;
- every node_* call on ten nodes;
- file_read and semantic_file on eight files;
- files_search, semantic_resolve, close, and build_info after close.

All 120 replies (23 MB) were identical, with `elapsedMs` excluded.

Run through `engine-wasi-worker.js`, 116 of the 120 replies matched. The four that
differed are expected:

- Three replies show the staged `/binlogs/…` path where the CoreCLR run shows the host
  path.
- One is a `$secret` search. Its results depend on the user name (next section).

## Differences from the dotnet.js engine

- **NuGet search is compiled out** (`NO_NUGET_SEARCH`), which means there is no `$nuget`
  search and no NuGet node. NuGet.ProjectModel needs Newtonsoft.Json, and
  Newtonsoft.Json uses Reflection.Emit, which an ahead-of-time compiler cannot support.
- **`--allow-unsupported`**. A few framework paths that csharpc cannot compile become
  stubs that trap if they are reached. When a trap happens, the worker reports
  `EngineCrashed` for that request and starts a fresh engine, which drops the open
  session. Nothing the parity run exercises reaches a stub.
- **User name.** `$secret` searches flag the current user name wherever it appears as a
  substring. The worker sets `USER=x-binlog-viewer`, a name no build log contains. If
  `USER` is left unset, `Environment.UserName` is `""`, and the search hangs:
  `UserNameDetector` in DotUtils.MsBuild.SensitiveDataDetector loops on `IndexOf("")`,
  advancing by the name's length. On Linux, CoreCLR takes the name from passwd instead and
  ignores `USER`.
- **The monotonic clock** counts from when the worker started. If it is given an
  epoch-sized value, csharpc's `Stopwatch` overflows.
- **Memory.** The staged binlog is a JS `Uint8Array` (MemFs) outside the wasm heap, so it
  does not count against the wasm heap limit. The engine's own heap still grows and
  never shrinks.

## csharpc-wasi.patch

The patch is against csharpc `5ba69a44`. Every change is a csharpc bug or gap that the
engine ran into. Each one is up for review upstream, as jonathanperis/csharpc #796–#800, in
the order of the table below. #796 takes the shim folder as a `--framework-native-path` CLI
option rather than the environment variable used here. Once those merge, the patch can go
and `CSHARPC_REV` can move forward.

| file | what |
| --- | --- |
| `Frontend/NativeAotPack.cs` | For wasm targets, use `CSHARPC_WASI_SHIM_DIR` as the native library folder (rid `wasi-wasm`). There is no NativeAOT runtime pack for wasm, so without this, `System.IO.Compression` cannot link. |
| `CodeGen/ModuleCodeGen.PInvoke.cs` | Bind CoreLib's `memmove`/`memset` QCalls straight to libc. Before this, every program that touched `SpanHelpers.Memmove` failed with "runtime entry point 'memmove' is not supported". |
| `corelib/Reflection/Fields.cs` | `GetField(name, NonPublic)` on a type whose base has no IL (BuildEventArgs : System.EventArgs) threw "non-public fields … are not available" even when the field had been kept. StructuredLogger's `Reflector` relies on this. |
| `runtime/gc.c` | On WASI, `chunk_map` used `aligned_alloc` and assumed the memory was zeroed. Reused malloc memory left garbage headers in claimed slots, and the GC trapped in `drain`. The fix zeroes the chunk. |
| `corelib/Globalization/GlobalizationMode.cs`, `corelib/UpstreamWasiCollation.cs` | Honour `InvariantGlobalization` / `System.Globalization.Invariant`. The WASI build always used root collation, so string sorting differed from .NET's ordinal invariant mode (property lists came out in a different order). |
