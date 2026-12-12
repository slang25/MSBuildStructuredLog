# StructuredLogViewer.Web (spike)

The gpui viewer in the browser, with the .NET engine running in a Web
Worker. Same Rust UI as `../StructuredLogViewer.Gpui` (it is the same
crate, compiled for `wasm32-unknown-unknown` with `gpui_web`), same engine
as the native app (`StructuredLogger` behind the bridge's
`BridgeSession`/`NodeFormatter`/`SearchExecution`). The engine ships in two
builds of the same C# (`engine/EngineCore.cs`):

- **csharpc** (`engine-wasi/`): compiled ahead of time to one `engine.wasm`
  (wasm32-wasip1) by [csharpc](https://github.com/jonathanperis/csharpc), with
  no .NET runtime in the page. It needs WebAssembly JSPI, which Chrome has had
  since 137. This is the default wherever JSPI exists. See
  `engine-wasi/README.md`.
- **dotnet.js** (`engine/`): browser-wasm on Mono. It is the fallback without
  JSPI.

`?engine=csharpc` or `?engine=dotnet` in the page URL overrides the choice.

```
browser tab
 ├─ main thread: gpui UI (Rust → wasm32, WebGPU canvas)      dist/structured-log-viewer-gpui_bg.wasm
 │     src/engine.rs `web` backend: {id, method, args} ⇄ {id, ok, result}
 └─ Web Worker, one of:
     csharpc: engine.wasm under a JSPI WASI shim               dist/engine.wasm, dist/engine-wasi-worker.js
       engine-wasi/Program.cs  stdin "method\targs" → stdout JSON
     dotnet.js + engine (browser-wasm)                         dist/_framework/, dist/engine-worker.js
       engine/Engine.cs  [JSExport] Call(method, argsJson)
   both → EngineCore.Call(method, argsJson) → mslog.h-shaped JSON
```

The page's JavaScript is the engine worker. The dotnet.js one is
`engine/wwwroot/engine-worker.js`; the csharpc one is
`engine-wasi/wwwroot/engine-wasi-worker.js` plus its WASI shim. Both share
`engine/wwwroot/binlog-source.js`. The dotnet.js worker boots the runtime, writes the chosen binlog into the in-memory filesystem
(unpacking it first if it arrived zipped), and forwards messages to the one
exported C# method. Inside each module the
calls are direct; the seam is the worker's message port, which is also what
keeps a multi-second load or search from freezing the page. `open` and
`close` are serialized there so an overlapping pair cannot reach the
singleton engine out of order, and a staged binlog is unlinked from MEMFS
once its session is superseded or closed — MEMFS lives in the wasm heap and
never shrinks on its own.

## Build and run

```sh
cd src/StructuredLogViewer.Web
./build.sh                # both engines + trunk build (~1 min) → dist/, then serves :8780
./build.sh --no-dotnet    # csharpc engine only (engine/build.sh is pinned to a macOS install)
./build.sh --no-csharpc   # dotnet.js engine only
./build.sh --ui-only      # reuse the last engine builds
# open http://127.0.0.1:8780/?binlog=sample.binlog
```

Prerequisites (all user-level, already on this machine): Rust 1.100.0 with the
`wasm32-unknown-unknown` target (both pinned by the UI crate's
`rust-toolchain.toml`), `trunk` (Homebrew, or the release binary), the .NET 10.0.203 SDK
with the wasm-tools workload (engine/build.sh pins the workload manifest so
it resolves without sudo — see engine/README.md). The csharpc engine fetches
its own toolchain on first build and needs the .NET 11 SDK to build csharpc
(engine-wasi/README.md).

URL parameters stand in for the command line: `binlog=<url>`, `search=`,
`reveal=<nodeId>`, `source=<path>&line=N`, `timeline`. The "Open…" button
uses a hidden `<input type=file>`; the file is handed to the worker and never
touches the main thread's memory.

Deployed to Cloudflare Pages as <https://structured-log-viewer.pages.dev>
by `.github/workflows/web.yml` on every push to `gpui-viewer` (pull requests
that touch the viewer or the engine get it built, not deployed). That
workflow runs the same scripts; `./deploy.sh` still deploys from a dev
machine, after `npx wrangler login`. CI installs the wasm-tools workload with
the SDK it builds with, so it runs the engine build with `WORKLOAD_PIN=0`
(see `engine/build.sh`).

## Binlogs from GitHub Actions

One click from a workflow run's summary page to the binlog open in the
viewer. In the workflow:

```yaml
- run: dotnet build -bl:build.binlog
- uses: slang25/MSBuildStructuredLog/.github/actions/binlog@gpui-viewer
  if: always()
  with:
    path: build.binlog
```

The action (`.github/actions/binlog`) uploads the file unzipped
(`upload-artifact@v7`, `archive: false`) and writes
`?binlog=/gha/{owner}/{repo}/{artifactId}` into the job summary. This repo's
own CI does exactly that for its `dotnet` job.

`/gha/*` is a Pages Function (`functions/gha/[[path]].js`). GitHub's artifact
API needs a token even for public repositories, so the Function asks as the
[Structured Log Viewer GitHub App](https://github.com/apps/structured-log-viewer)
and answers with a 302 to the signed, 10-minute, read-only blob URL GitHub
returns. The browser follows it itself, because the blob serves
`Access-Control-Allow-Origin: *`, so the binlog's bytes never pass through
Cloudflare. The Function serves **public repositories only**, and checks
visibility itself, because the app's token *can* read any private repo the app
is installed on. It serves only
artifacts with "binlog" in the name, and explains any refusal (expired,
private, not a binlog) in a body the viewer shows as-is.

What the Function never does: return or log a token (the browser only ever
sees the blob's signed URL, which grants read access to that one public
artifact for ten minutes), or send the app's token anywhere but
`api.github.com`. The host is fixed, and names are validated, dot segments
included. The one real exposure is the binlog's own content. It records the
build's command line and every environment variable the build read, and GitHub
masks secrets in logs, not in artifacts. So never pass a secret to a recorded
build. The action's header says the same.

The worker names the staged file from the blob's `Content-Disposition`,
because StructuredLogger picks its reader by extension and `/gha/…/123` has
none. It also unzips zipped artifacts, so workflows that upload binlogs the
default way work too, as do zips downloaded from the Actions UI.

### The GitHub App

`structured-log-viewer` (app id 5058784) is a private app owned by slang25,
with *Actions: read* and *Metadata: read* permissions and no webhooks. It is
installed once, on slang25's account (installation 164371732), for
`MSBuildStructuredLog` only. That installation's token reads the artifacts of
**any** public repository, installed on or not (verified against
`dotnet/maui`), so one installation serves every public repo and nobody using
the action has to install anything. Rate limit is 5,000 requests/hour. The
Function caches the installation token for its hour, so each click costs three
API calls and no extra token.

The Function signs the app's JWT with WebCrypto and takes the private key as
GitHub hands it out (PKCS#1) or as PKCS#8. Three secrets on the Pages project,
each set with `npx wrangler pages secret put <NAME> --project-name structured-log-viewer`:

| secret | value |
|---|---|
| `GITHUB_APP_ID` | `5058784` |
| `GITHUB_APP_INSTALLATION_ID` | `164371732` |
| `GITHUB_APP_PRIVATE_KEY` | a `.pem` from the app's settings page, piped in as downloaded |

Pages applies secrets only to new deployments, so redeploy after changing one
(`./deploy.sh --skip-build`). To rotate the key, generate a new one in the app's
settings, put it, redeploy, then delete the old key there. No copy of the key is
kept anywhere else.

Locally, `npx wrangler pages dev dist` runs the Function too, reading the same
three names from `.dev.vars` (gitignored; the key can go on one line without its
`-----` header and footer). `/test?url=/gha/…` runs the
engine's whole protocol test against an artifact without the UI or WebGPU.

Private repositories need the viewer to act as the user. The natural route is
"Sign in with GitHub" through this same app, with the Function doing the code
exchange (GitHub's token endpoint has no CORS). Not built yet; the action says so in the
summary instead of linking.

## Verified in Chrome (DevTools MCP, 2026-09-04)

Load of the sample
(357,856 nodes) through the worker with progress, the build tree with
reveal, details, search (`$warning`: 6 results in 32 ms round trip), the
source tab with highlighting, gutter, the 15-evaluation context bar,
skipped-import inlays and the hover quick-info popover, and the timeline.
No console errors.

Driven with synthetic events from DevTools: ⌘-click on an import opened `Microsoft.NET.SupportedPlatforms.props`
in a new tab with the evaluation context carried over; a plain click pinned
quick info; clicking `$(MSBuildEnableWorkloadResolver)` resolved it through
the worker (`true`, with the property-tracking note); typing `$task Csc` with
real key events ran the debounced search (1 result, 43 ms); setting the hidden
file input's `files` from a fetched blob loaded `picked-from-disk.binlog`.

A second input, `avalonia-sln.binlog` (a non-incremental build of the
Avalonia solution: 1.2 MB, 826,487 nodes, 11 worker nodes), loaded through
the AOT engine and rendered the multi-node timeline.
Nothing larger was to hand; the memory ceiling is still untested.

Automation gotchas worth knowing: gpui_web reads `offsetX/Y`, which Chrome
derives as `clientX / devicePixelRatio` for untrusted pointer events, so
synthetic coordinates must be multiplied by the DPR; and gpui's
`InteractiveText` arms its mouse-up handler on the frame *after* mouse-down,
so a synthetic click needs a frame between down and up (macOS System Events
clicks don't leave one either, which is why the native click tests earlier
in this spike never fired).

Sizes: UI wasm 13 MB uncompressed on gpui-fast (11 MB on zed's gpui
before it; no wasm-opt; 4.2 MB gzip, was ~3.5 MB). csharpc engine:
`engine.wasm` 14.7 MB (4.6 MB gzip). dotnet.js engine `_framework`: 31 MB
with Mono AOT (the default), 9.7 MB interpreter (`AOT=0 engine/build.sh`).

dotnet.js engine timings on the sample binlog, measured back to back on the
engine's own `test.html` in the same Chrome session, warm cache (page-side
round trip through the worker). The csharpc engine opens the same binlog in
about 200 ms; its table is in engine-wasi/README.md (measured on a different
machine):

| call | interpreter | AOT |
| --- | --- | --- |
| worker ready | 161 ms | 298 ms |
| open (357k nodes) | 5,205 ms | 1,079 ms |
| node_children root | 130 ms | 59 ms |
| search `$warning` | 121 ms | 63 ms |
| search `Csc` | 370 ms | 74 ms |
| timeline | 300 ms | 92 ms |
| preprocess (1.5 M chars) | 423 ms | 311 ms |

AOT publishes in about 65 s. The two publish modes do not overwrite each
other cleanly (a mixed `_framework` fails at runtime boot with a Mono
assertion), so `engine/build.sh` now deletes the publish folder first.

## What it took

- `engine.rs` became an async seam with two backends; every view awaits
  `session.x()` instead of spawning a blocking call. On native the backend
  still hops to the background executor; on web it posts to the worker.
- gpui_web with `default-features = false` (single-threaded, stable Rust).
  `Application::run_embedded` + a leaked handle, not `run`.
- The embedded web fonts have no symbol glyphs, so `web/fonts/DejaVuSans.ttf`
  is registered with `text_system().add_fonts` on web only.
- Fonts: `theme::MONO` is Lilex on web, Menlo on macOS.
- No native menus, file dialog or drag-drop on web; the title strip loses
  its traffic-light gap; the welcome copy changes.

## Not done

Large-binlog memory
(2 GB wasm cap plus MEMFS copy of the file); cancellation of a superseded
search inside the worker (it runs one call at a time and the UI discards
stale results); COOP/COEP + multithreaded gpui_web (needs nightly).
