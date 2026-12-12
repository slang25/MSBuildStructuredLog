// Runs engine.wasm, the csharpc build of the engine, as a WASI command inside a worker. The program
// (engine-wasi/Program.cs) reads requests from stdin and answers on stdout, one line each:
//
//   stdin:  method TAB argsJson LF
//   stdout: resultJson LF
//   stderr: "\x1eprogress <ratio>" LF while `open` reads a binlog; anything else is logged
//
// Between requests the program sits in fd_read(0). That import is a JSPI `WebAssembly.Suspending`
// function, so the read parks the wasm stack and hands the worker's event loop back until the next
// request arrives. The engine therefore needs JSPI (Chrome 137+). Without it,
// engine-wasi-worker.js reports BootFailed, and the page uses the dotnet.js engine instead.
//
// The file system is a small in-memory tree (MemFs below) with one preopened directory, "/".
// Binlogs are staged into it as whole Uint8Arrays; nothing in the engine writes to disk.
//
//   const engine = await WasiEngine.start(module, { onProgress, onLog });
//   engine.fs.writeFile('/binlogs/x.binlog', bytes);
//   const json = await engine.call('open', '{"path":"/binlogs/x.binlog"}');

export class EngineExited extends Error {
    constructor(message) { super(message); this.name = 'EngineCrashed'; }
}

export class WasiEngine {
    // module: a compiled WebAssembly.Module for engine.wasm.
    static async start(module, { onProgress = () => {}, onLog = (line) => console.warn('[engine]', line), fs = new MemFs() } = {}) {
        const engine = new WasiEngine(module, fs, onProgress, onLog);
        await engine.#boot();
        return engine;
    }

    #module; #onProgress; #onLog;
    #wasi = null;
    #pending = null;       // { resolve, reject } of the request inside the program
    #queue = Promise.resolve();
    #dead = null;          // Error once the program has stopped

    constructor(module, fs, onProgress, onLog) {
        this.#module = module;
        this.fs = fs;
        this.#onProgress = onProgress;
        this.#onLog = onLog;
    }

    async #boot() {
        if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
            throw new Error('this browser lacks WebAssembly JSPI (WebAssembly.Suspending), which the csharpc engine needs');
        }
        const wasi = new Wasi(this.fs, {
            args: ['engine'],
            // USER is Environment.UserName, which `$secret` searches flag wherever it appears as a
            // substring, so it must be a name no build log contains. Leaving it unset is worse: the
            // name is then "", and the detector (DotUtils.MsBuild.SensitiveDataDetector) loops
            // forever on IndexOf("") because it advances by the name's length.
            env: ['USER=x-binlog-viewer', 'HOME=/home', 'TMPDIR=/tmp'],
            stdout: (line) => this.#reply(line),
            stderr: (line) => this.#stderr(line),
        });
        this.#wasi = wasi;
        const instance = await WebAssembly.instantiate(this.#module, { wasi_snapshot_preview1: wasi.imports });
        wasi.memory = instance.exports.memory;
        const start = WebAssembly.promising(instance.exports._start);
        // _start runs until stdin closes; it never resolves in normal use. Its first fd_read(0)
        // suspends it, which is what lets this function return.
        const stopped = start().then(
            () => this.#stop(new EngineExited('the engine exited')),
            (err) => this.#stop(err instanceof ProcExit
                ? new EngineExited(`the engine exited with code ${err.code}`)
                : new EngineExited(`the engine crashed: ${err?.message ?? err}`)));
        await Promise.race([wasi.waitingForInput, stopped]);
        if (this.#dead) throw this.#dead;
    }

    get dead() { return this.#dead; }

    // One request at a time: the program is single-threaded and answers in order.
    call(method, argsJson) {
        const run = () => {
            if (this.#dead) return Promise.reject(this.#dead);
            return new Promise((resolve, reject) => {
                this.#pending = { resolve, reject };
                this.#wasi.pushInput(method + '\t' + argsJson.replace(/[\r\n]/g, ' ') + '\n');
            });
        };
        const result = this.#queue.then(run, run);
        this.#queue = result.catch(() => {});
        return result;
    }

    #reply(line) {
        const p = this.#pending;
        this.#pending = null;
        if (p) p.resolve(line); else this.#onLog('unexpected output: ' + line.slice(0, 200));
    }

    #stderr(line) {
        if (line.startsWith('\x1eprogress ')) this.#onProgress(Number(line.slice(10)));
        else if (line.length) this.#onLog(line);
    }

    #stop(err) {
        this.#dead ??= err;
        this.#wasi.closeInput();
        const p = this.#pending;
        this.#pending = null;
        p?.reject(this.#dead);
    }
}

class ProcExit extends Error {
    constructor(code) { super(`proc_exit(${code})`); this.code = code; }
}

// ---------------------------------------------------------------------------------------------
// In-memory file system

const DIR = 3, FILE = 4, CHAR = 2;   // WASI filetype values

class Node {
    static #nextIno = 1n;
    constructor(kind) {
        this.kind = kind;
        this.ino = Node.#nextIno++;
        this.mtime = BigInt(Date.now()) * 1000000n;
        if (kind === DIR) this.entries = new Map();
        else { this.data = new Uint8Array(0); this.size = 0; }
    }
    get bytes() { return this.data.subarray(0, this.size); }
    resize(size) {
        if (size > this.data.length) {
            const grown = new Uint8Array(Math.max(size, this.data.length * 2, 4096));
            grown.set(this.data.subarray(0, this.size));
            this.data = grown;
        } else if (size < this.size) {
            this.data.fill(0, size, this.size);
        }
        this.size = size;
    }
}

export class MemFs {
    constructor() {
        this.root = new Node(DIR);
        for (const d of ['/tmp', '/home', '/binlogs']) this.mkdir(d);
    }

    // Returns { node } or { errno }. `parent: true` stops one short and also returns the leaf name.
    lookup(path, { from = this.root, parent = false } = {}) {
        const parts = path.split('/').filter((p) => p && p !== '.');
        const stack = [path.startsWith('/') ? this.root : from];
        const leaf = parent ? parts.pop() : null;
        if (parent && (leaf === undefined || leaf === '..')) return { errno: E.INVAL };
        for (const part of parts) {
            const dir = stack[stack.length - 1];
            if (part === '..') { if (stack.length > 1) stack.pop(); continue; }
            if (dir.kind !== DIR) return { errno: E.NOTDIR };
            const next = dir.entries.get(part);
            if (!next) return { errno: E.NOENT };
            stack.push(next);
        }
        const node = stack[stack.length - 1];
        if (parent && node.kind !== DIR) return { errno: E.NOTDIR };
        return { node, leaf };
    }

    mkdir(path) {
        let dir = this.root;
        for (const part of path.split('/').filter(Boolean)) {
            let next = dir.entries.get(part);
            if (!next) dir.entries.set(part, next = new Node(DIR));
            dir = next;
        }
        return dir;
    }

    writeFile(path, bytes) {
        const { node: dir, leaf, errno } = this.lookup(path, { parent: true });
        if (errno) throw new Error(`writeFile ${path}: errno ${errno}`);
        const file = new Node(FILE);
        file.data = bytes;
        file.size = bytes.length;
        dir.entries.set(leaf, file);
    }

    unlink(path) {
        const { node: dir, leaf, errno } = this.lookup(path, { parent: true });
        if (!errno && dir.entries.get(leaf)?.kind === FILE) dir.entries.delete(leaf);
    }
}

// ---------------------------------------------------------------------------------------------
// WASI preview1, the subset engine.wasm imports

const E = { SUCCESS: 0, ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, SPIPE: 70 };
const O_CREAT = 1, O_DIRECTORY = 2, O_EXCL = 4, O_TRUNC = 8;
const FD_APPEND = 1;
const RIGHTS_ALL = 0x1fffffffn;

class Wasi {
    memory = null;
    #fs; #args; #env;
    #fds = new Map();
    #nextFd = 4;
    #input = [];           // pending stdin bytes (Uint8Array chunks)
    #inputWaiter = null;
    #inputClosed = false;
    #waitingResolve;
    #out; #err;

    constructor(fs, { args, env, stdout, stderr }) {
        this.#fs = fs;
        this.#args = args;
        this.#env = env;
        this.#out = new LineSink(stdout);
        this.#err = new LineSink(stderr);
        this.#fds.set(0, { kind: CHAR }).set(1, { kind: CHAR }).set(2, { kind: CHAR });
        this.#fds.set(3, { kind: DIR, node: fs.root, preopen: '/' });
        this.waitingForInput = new Promise((resolve) => { this.#waitingResolve = resolve; });
        this.imports = this.#makeImports();
    }

    pushInput(text) {
        this.#input.push(new TextEncoder().encode(text));
        const w = this.#inputWaiter;
        this.#inputWaiter = null;
        w?.();
    }

    closeInput() {
        this.#inputClosed = true;
        const w = this.#inputWaiter;
        this.#inputWaiter = null;
        w?.();
    }

    get #u8() { return new Uint8Array(this.memory.buffer); }
    get #dv() { return new DataView(this.memory.buffer); }
    #str(ptr, len) { return new TextDecoder().decode(this.#u8.subarray(ptr, ptr + len)); }

    // Calls fn(bufPtr, bufLen) for each iovec until it returns fewer bytes than asked. Returns the total.
    #iovecs(iovs, count, fn) {
        let total = 0;
        for (let i = 0; i < count; i++) {
            const dv = this.#dv;
            const ptr = dv.getUint32(iovs + i * 8, true);
            const len = dv.getUint32(iovs + i * 8 + 4, true);
            const n = fn(ptr, len);
            total += n;
            if (n < len) break;
        }
        return total;
    }

    #readInto(file, iovs, count, position) {
        const src = file.node.bytes;
        let pos = position;
        const n = this.#iovecs(iovs, count, (ptr, len) => {
            const chunk = src.subarray(pos, Math.min(pos + len, src.length));
            this.#u8.set(chunk, ptr);
            pos += chunk.length;
            return chunk.length;
        });
        return n;
    }

    #writeFrom(file, iovs, count, position) {
        const node = file.node;
        let pos = position;
        return this.#iovecs(iovs, count, (ptr, len) => {
            if (pos + len > node.size) node.resize(pos + len);
            node.data.set(this.#u8.subarray(ptr, ptr + len), pos);
            pos += len;
            return len;
        });
    }

    #stat(node, buf) {
        const dv = this.#dv;
        dv.setBigUint64(buf, 0n, true);
        dv.setBigUint64(buf + 8, node ? node.ino : 0n, true);
        dv.setUint8(buf + 16, node ? node.kind : CHAR);
        for (let i = 17; i < 24; i++) dv.setUint8(buf + i, 0);
        dv.setBigUint64(buf + 24, 1n, true);
        dv.setBigUint64(buf + 32, BigInt(node?.kind === FILE ? node.size : 0), true);
        const t = node ? node.mtime : 0n;
        dv.setBigUint64(buf + 40, t, true);
        dv.setBigUint64(buf + 48, t, true);
        dv.setBigUint64(buf + 56, t, true);
    }

    #dirFd(fd) {
        const d = this.#fds.get(fd);
        return d && d.kind === DIR ? d : null;
    }

    #makeImports() {
        const self = this;
        const strings = (list, ptrs, buf) => {
            const enc = new TextEncoder();
            for (const s of list) {
                const bytes = enc.encode(s + '\0');
                self.#dv.setUint32(ptrs, buf, true);
                self.#u8.set(bytes, buf);
                ptrs += 4;
                buf += bytes.length;
            }
            return E.SUCCESS;
        };
        const sizes = (list, countPtr, sizePtr) => {
            self.#dv.setUint32(countPtr, list.length, true);
            self.#dv.setUint32(sizePtr, list.reduce((n, s) => n + new TextEncoder().encode(s).length + 1, 0), true);
            return E.SUCCESS;
        };

        // stdin: hands out what has arrived, or parks the wasm stack until a request does.
        const readStdin = (iovs, count, nreadPtr) => {
            if (self.#input.length === 0) {
                if (self.#inputClosed) { self.#dv.setUint32(nreadPtr, 0, true); return E.SUCCESS; }
                self.#waitingResolve?.();
                self.#waitingResolve = null;
                return new Promise((resolve) => { self.#inputWaiter = resolve; })
                    .then(() => readStdin(iovs, count, nreadPtr));
            }
            const n = self.#iovecs(iovs, count, (ptr, len) => {
                let copied = 0;
                while (copied < len && self.#input.length) {
                    const head = self.#input[0];
                    const take = Math.min(len - copied, head.length);
                    self.#u8.set(head.subarray(0, take), ptr + copied);
                    copied += take;
                    if (take === head.length) self.#input.shift(); else self.#input[0] = head.subarray(take);
                }
                return copied;
            });
            self.#dv.setUint32(nreadPtr, n, true);
            return E.SUCCESS;
        };

        return {
            args_get: (argv, buf) => strings(self.#args, argv, buf),
            args_sizes_get: (count, size) => sizes(self.#args, count, size),
            environ_get: (env, buf) => strings(self.#env, env, buf),
            environ_sizes_get: (count, size) => sizes(self.#env, count, size),

            clock_res_get: (id, resPtr) => { self.#dv.setBigUint64(resPtr, 1000n, true); return E.SUCCESS; },
            clock_time_get: (id, precision, timePtr) => {
                // The monotonic clock counts from worker start, as native hosts count from boot: an
                // epoch-sized value here sends csharpc's Stopwatch arithmetic out of range.
                const ns = id === 0
                    ? BigInt(Date.now()) * 1000000n
                    : BigInt(Math.round(performance.now() * 1e6));
                self.#dv.setBigUint64(timePtr, ns, true);
                return E.SUCCESS;
            },

            fd_read: new WebAssembly.Suspending((fd, iovs, count, nreadPtr) => {
                if (fd === 0) return readStdin(iovs, count, nreadPtr);
                const f = self.#fds.get(fd);
                if (!f) return E.BADF;
                if (f.kind !== FILE) return f.kind === DIR ? E.ISDIR : E.BADF;
                const n = self.#readInto(f, iovs, count, f.pos);
                f.pos += n;
                self.#dv.setUint32(nreadPtr, n, true);
                return E.SUCCESS;
            }),
            fd_pread: (fd, iovs, count, offset, nreadPtr) => {
                const f = self.#fds.get(fd);
                if (!f || f.kind !== FILE) return f ? E.SPIPE : E.BADF;
                self.#dv.setUint32(nreadPtr, self.#readInto(f, iovs, count, Number(offset)), true);
                return E.SUCCESS;
            },
            fd_write: (fd, iovs, count, nwrittenPtr) => {
                let n;
                if (fd === 1 || fd === 2) {
                    const sink = fd === 1 ? self.#out : self.#err;
                    n = self.#iovecs(iovs, count, (ptr, len) => { sink.write(self.#u8.subarray(ptr, ptr + len)); return len; });
                } else {
                    const f = self.#fds.get(fd);
                    if (!f || f.kind !== FILE) return f ? E.BADF : E.BADF;
                    if (f.append) f.pos = f.node.size;
                    n = self.#writeFrom(f, iovs, count, f.pos);
                    f.pos += n;
                }
                self.#dv.setUint32(nwrittenPtr, n, true);
                return E.SUCCESS;
            },
            fd_pwrite: (fd, iovs, count, offset, nwrittenPtr) => {
                const f = self.#fds.get(fd);
                if (!f || f.kind !== FILE) return f ? E.SPIPE : E.BADF;
                self.#dv.setUint32(nwrittenPtr, self.#writeFrom(f, iovs, count, Number(offset)), true);
                return E.SUCCESS;
            },
            fd_seek: (fd, offset, whence, newPtr) => {
                const f = self.#fds.get(fd);
                if (!f) return E.BADF;
                if (f.kind !== FILE) return E.SPIPE;
                const base = whence === 0 ? 0 : whence === 1 ? f.pos : whence === 2 ? f.node.size : NaN;
                const pos = base + Number(offset);
                if (!(pos >= 0)) return E.INVAL;
                f.pos = pos;
                self.#dv.setBigUint64(newPtr, BigInt(pos), true);
                return E.SUCCESS;
            },
            fd_tell: (fd, ptr) => {
                const f = self.#fds.get(fd);
                if (!f || f.kind !== FILE) return f ? E.SPIPE : E.BADF;
                self.#dv.setBigUint64(ptr, BigInt(f.pos), true);
                return E.SUCCESS;
            },
            fd_close: (fd) => {
                if (!self.#fds.has(fd)) return E.BADF;
                if (fd > 3) self.#fds.delete(fd);
                return E.SUCCESS;
            },
            fd_sync: () => E.SUCCESS,
            fd_datasync: () => E.SUCCESS,
            fd_advise: () => E.SUCCESS,
            fd_allocate: () => E.SUCCESS,
            fd_fdstat_set_flags: (fd, flags) => {
                const f = self.#fds.get(fd);
                if (!f) return E.BADF;
                f.append = (flags & FD_APPEND) !== 0;
                return E.SUCCESS;
            },
            fd_fdstat_get: (fd, buf) => {
                const f = self.#fds.get(fd);
                if (!f) return E.BADF;
                const dv = self.#dv;
                dv.setUint8(buf, f.kind);
                dv.setUint8(buf + 1, 0);
                dv.setUint16(buf + 2, f.append ? FD_APPEND : 0, true);
                dv.setUint32(buf + 4, 0, true);
                dv.setBigUint64(buf + 8, RIGHTS_ALL, true);
                dv.setBigUint64(buf + 16, RIGHTS_ALL, true);
                return E.SUCCESS;
            },
            fd_filestat_get: (fd, buf) => {
                const f = self.#fds.get(fd);
                if (!f) return E.BADF;
                self.#stat(f.node ?? null, buf);
                return E.SUCCESS;
            },
            fd_filestat_set_size: (fd, size) => {
                const f = self.#fds.get(fd);
                if (!f || f.kind !== FILE) return f ? E.INVAL : E.BADF;
                f.node.resize(Number(size));
                return E.SUCCESS;
            },
            fd_filestat_set_times: () => E.SUCCESS,
            fd_prestat_get: (fd, buf) => {
                const f = self.#fds.get(fd);
                if (!f?.preopen) return E.BADF;
                self.#dv.setUint8(buf, 0);
                self.#dv.setUint32(buf + 4, new TextEncoder().encode(f.preopen).length, true);
                return E.SUCCESS;
            },
            fd_prestat_dir_name: (fd, ptr, len) => {
                const f = self.#fds.get(fd);
                if (!f?.preopen) return E.BADF;
                self.#u8.set(new TextEncoder().encode(f.preopen).subarray(0, len), ptr);
                return E.SUCCESS;
            },
            fd_readdir: (fd, buf, bufLen, cookie, usedPtr) => {
                const d = self.#dirFd(fd);
                if (!d) return E.NOTDIR;
                const names = ['.', '..', ...d.node.entries.keys()];
                const enc = new TextEncoder();
                let used = 0;
                for (let i = Number(cookie); i < names.length && used < bufLen; i++) {
                    const name = enc.encode(names[i]);
                    const child = i < 2 ? d.node : d.node.entries.get(names[i]);
                    const ent = new Uint8Array(24 + name.length);
                    const dv = new DataView(ent.buffer);
                    dv.setBigUint64(0, BigInt(i + 1), true);
                    dv.setBigUint64(8, child.ino, true);
                    dv.setUint32(16, name.length, true);
                    dv.setUint8(20, child.kind);
                    ent.set(name, 24);
                    const take = Math.min(ent.length, bufLen - used);
                    self.#u8.set(ent.subarray(0, take), buf + used);
                    used += take;
                }
                self.#dv.setUint32(usedPtr, used, true);
                return E.SUCCESS;
            },
            fd_renumber: () => E.NOSYS,

            path_open: (dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInh, fdflags, fdPtr) => {
                const d = self.#dirFd(dirfd);
                if (!d) return E.BADF;
                const path = self.#str(pathPtr, pathLen);
                let { node, errno } = self.#fs.lookup(path, { from: d.node });
                if (errno === E.NOENT && (oflags & O_CREAT)) {
                    const p = self.#fs.lookup(path, { from: d.node, parent: true });
                    if (p.errno) return p.errno;
                    node = new Node(FILE);
                    p.node.entries.set(p.leaf, node);
                } else if (errno) {
                    return errno;
                } else if ((oflags & O_CREAT) && (oflags & O_EXCL)) {
                    return E.EXIST;
                }
                if ((oflags & O_DIRECTORY) && node.kind !== DIR) return E.NOTDIR;
                if (node.kind === FILE && (oflags & O_TRUNC)) node.resize(0);
                const fd = self.#nextFd++;
                self.#fds.set(fd, { kind: node.kind, node, pos: 0, append: (fdflags & FD_APPEND) !== 0 });
                self.#dv.setUint32(fdPtr, fd, true);
                return E.SUCCESS;
            },
            path_filestat_get: (dirfd, flags, pathPtr, pathLen, buf) => {
                const d = self.#dirFd(dirfd);
                if (!d) return E.BADF;
                const { node, errno } = self.#fs.lookup(self.#str(pathPtr, pathLen), { from: d.node });
                if (errno) return errno;
                self.#stat(node, buf);
                return E.SUCCESS;
            },
            path_filestat_set_times: () => E.SUCCESS,
            path_create_directory: (dirfd, pathPtr, pathLen) => {
                const d = self.#dirFd(dirfd);
                if (!d) return E.BADF;
                const { node, leaf, errno } = self.#fs.lookup(self.#str(pathPtr, pathLen), { from: d.node, parent: true });
                if (errno) return errno;
                if (node.entries.has(leaf)) return E.EXIST;
                node.entries.set(leaf, new Node(DIR));
                return E.SUCCESS;
            },
            path_remove_directory: (dirfd, pathPtr, pathLen) => {
                const d = self.#dirFd(dirfd);
                if (!d) return E.BADF;
                const { node, leaf, errno } = self.#fs.lookup(self.#str(pathPtr, pathLen), { from: d.node, parent: true });
                if (errno) return errno;
                const target = node.entries.get(leaf);
                if (!target) return E.NOENT;
                if (target.kind !== DIR) return E.NOTDIR;
                if (target.entries.size) return E.NOTEMPTY;
                node.entries.delete(leaf);
                return E.SUCCESS;
            },
            path_unlink_file: (dirfd, pathPtr, pathLen) => {
                const d = self.#dirFd(dirfd);
                if (!d) return E.BADF;
                const { node, leaf, errno } = self.#fs.lookup(self.#str(pathPtr, pathLen), { from: d.node, parent: true });
                if (errno) return errno;
                const target = node.entries.get(leaf);
                if (!target) return E.NOENT;
                if (target.kind === DIR) return E.ISDIR;
                node.entries.delete(leaf);
                return E.SUCCESS;
            },
            path_rename: (fd, oldPtr, oldLen, newFd, newPtr, newLen) => {
                const a = self.#dirFd(fd), b = self.#dirFd(newFd);
                if (!a || !b) return E.BADF;
                const from = self.#fs.lookup(self.#str(oldPtr, oldLen), { from: a.node, parent: true });
                const to = self.#fs.lookup(self.#str(newPtr, newLen), { from: b.node, parent: true });
                if (from.errno || to.errno) return from.errno || to.errno;
                const node = from.node.entries.get(from.leaf);
                if (!node) return E.NOENT;
                from.node.entries.delete(from.leaf);
                to.node.entries.set(to.leaf, node);
                return E.SUCCESS;
            },
            path_readlink: () => E.INVAL,   // no symlinks here
            path_symlink: () => E.NOSYS,
            path_link: () => E.NOSYS,

            poll_oneoff: (inPtr, outPtr, count, neventsPtr) => {
                // Only clock subscriptions matter (Thread.Sleep); report them all as due at once.
                const dv = self.#dv;
                for (let i = 0; i < count; i++) {
                    const sub = inPtr + i * 48, ev = outPtr + i * 32;
                    dv.setBigUint64(ev, dv.getBigUint64(sub, true), true);
                    dv.setUint16(ev + 8, 0, true);
                    dv.setUint8(ev + 10, dv.getUint8(sub + 8));
                    for (let j = 11; j < 32; j++) dv.setUint8(ev + j, 0);
                }
                dv.setUint32(neventsPtr, count, true);
                return E.SUCCESS;
            },
            proc_exit: (code) => { throw new ProcExit(code); },
            proc_raise: () => E.NOSYS,
            sched_yield: () => E.SUCCESS,
            random_get: (ptr, len) => {
                for (let off = 0; off < len; off += 65536) {
                    crypto.getRandomValues(self.#u8.subarray(ptr + off, ptr + Math.min(len, off + 65536)));
                }
                return E.SUCCESS;
            },
            sock_accept: () => E.NOSYS,
            sock_recv: () => E.NOSYS,
            sock_send: () => E.NOSYS,
            sock_shutdown: () => E.NOSYS,
        };
    }
}

// Collects bytes written to stdout or stderr and hands back complete lines, decoded. A reply can run
// to megabytes, so chunks are kept as they come and joined once, when the newline arrives.
class LineSink {
    #chunks = [];
    #onLine;
    constructor(onLine) { this.#onLine = onLine; }
    write(bytes) {
        let start = 0;
        for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, start)) {
            this.#chunks.push(bytes.slice(start, nl));
            const whole = this.#chunks.length === 1 ? this.#chunks[0] : concat(this.#chunks);
            this.#chunks = [];
            this.#onLine(new TextDecoder().decode(whole));
            start = nl + 1;
        }
        if (start < bytes.length) this.#chunks.push(bytes.slice(start));
    }
}

function concat(chunks) {
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
}
