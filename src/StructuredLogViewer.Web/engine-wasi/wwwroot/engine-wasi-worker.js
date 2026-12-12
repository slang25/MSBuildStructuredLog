// The csharpc engine's worker: an ES-module Web Worker that runs engine.wasm (the engine compiled
// ahead of time to wasm32-wasip1 by csharpc; see engine-wasi/README.md) and speaks the same protocol
// as engine-worker.js, the dotnet.js engine's worker, so the page can use either:
//   new Worker('./engine-wasi-worker.js', { type: 'module' })
// Events posted to the page: {event:'ready'}, {event:'progress', ratio, id}, {event:'error', error}
// on a boot failure, and replies {id, ok:true, result} / {id, ok:false, error:{code, message}}.
//
// Needs WebAssembly JSPI; without it boot fails with BootFailed and the page should use
// engine-worker.js instead.
import { readBinlog } from './binlog-source.js';
import { WasiEngine } from './wasi-engine.js';

const queue = [];
let module = null;
let engine = null;
let ready = false;
// The id of the `open` currently inside the engine, so progress events reach the right request.
let activeOpenId = null;

// Opens and closes run one at a time, in arrival order, so overlapping opens cannot reach the engine
// out of order while one of them is still fetching. Every call then queues inside WasiEngine, which
// answers in order.
let lifecycle = Promise.resolve();

// The in-memory file backing the open session, when this worker staged it. Unlinked once the
// session goes away, as in engine-worker.js, so opening several binlogs in a row does not pile
// copies up in memory.
let stagedPath = null;

self.onmessage = (e) => { ready ? dispatch(e.data) : queue.push(e.data); };

async function boot() {
    engine = await WasiEngine.start(module, {
        onProgress: (ratio) => postMessage({ event: 'progress', ratio, id: activeOpenId }),
    });
    stagedPath = null;
}

try {
    if (typeof WebAssembly.Suspending !== 'function') {
        throw new Error('this browser lacks WebAssembly JSPI (WebAssembly.Suspending); use engine-worker.js');
    }
    const url = new URL('./engine.wasm', import.meta.url);
    module = await WebAssembly.compileStreaming(fetch(url)).catch(async (err) => {
        // compileStreaming insists on Content-Type: application/wasm, which some static hosts omit.
        const res = await fetch(url);
        if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
        if (res.headers.get('content-type')?.startsWith('application/wasm')) throw err;
        return WebAssembly.compile(await res.arrayBuffer());
    });
    await boot();
    ready = true;
    postMessage({ event: 'ready' });
    for (const m of queue.splice(0)) dispatch(m);
} catch (err) {
    postMessage({ event: 'error', error: { code: 'BootFailed', message: String(err?.message ?? err) } });
}

function dispatch(msg) {
    if (msg.method === 'open' || msg.method === 'close') {
        lifecycle = lifecycle.then(() => handle(msg), () => handle(msg));
        return lifecycle;
    }
    return handle(msg);
}

function unlink(path) {
    if (path) engine.fs.unlink(path);
}

async function handle(msg) {
    const { id, method } = msg;
    let args = msg.args ?? {};
    let staged = null;
    let reachedEngine = false;
    try {
        // A crashed engine (a trap in an unsupported code path) takes its session with it. Start a
        // fresh one, so the page can at least open a binlog again.
        if (engine.dead) await boot();
        if (method === 'open') {
            staged = await stage(args);
            args = { path: staged.path };
        }
        reachedEngine = true;
        if (method === 'open') activeOpenId = id;
        let result;
        try {
            result = JSON.parse(await engine.call(method, JSON.stringify(args)));
        } finally {
            if (method === 'open') activeOpenId = null;
        }
        if (result && typeof result === 'object' && 'error' in result) {
            retire(method, staged, reachedEngine);
            postMessage({ id, ok: false, error: result.error });
            return;
        }
        if (method === 'open') {
            // EngineCore.Open closes the previous session before opening this one, so the file it
            // was reading is now dead weight, unless this open is re-reading that very file.
            const ours = staged.owned || stagedPath === staged.path;
            if (stagedPath !== staged.path) unlink(stagedPath);
            stagedPath = ours ? staged.path : null;
        } else if (method === 'close') {
            unlink(stagedPath);
            stagedPath = null;
        }
        postMessage({ id, ok: true, result });
    } catch (err) {
        if (!engine.dead) retire(method, staged, reachedEngine);
        postMessage({ id, ok: false, error: { code: err?.name ?? 'Error', message: String(err?.message ?? err) } });
    }
}

// Drops what a failed request left behind (see engine-worker.js).
function retire(method, staged, reachedEngine) {
    if (staged?.owned) unlink(staged.path);
    if (method === 'open' && reachedEngine) {
        if (stagedPath !== staged?.path) unlink(stagedPath);
        stagedPath = null;
    }
}

// open: {url} or {file} (a File) or {path} (already in the engine's file system).
async function stage(args) {
    if (args.path && !args.url && !args.file) return { path: args.path, owned: false };
    const { bytes, name } = await readBinlog(args);
    const path = '/binlogs/' + name;
    unlink(path);
    engine.fs.writeFile(path, bytes);
    return { path, owned: true };
}
