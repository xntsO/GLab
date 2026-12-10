/* Adapter around the unmodified upstream distribution. All emcc work runs here. */
importScripts(
  './emception.worker.bundle.worker.js',
  './native-js-compiler.js',
  './pch-cache.js',
  './fast-pipeline.js'
);

(function () {
  'use strict';

  const channel = 'gl-lab-compiler';
  const engine = globalThis.emception;
  const NativeJSCompiler = self.GLLabNativeJSCompiler;
  const PchCache = self.GLLabPchCache;
  const FastPipeline = self.GLLabFastPipeline;

  let ready;
  let queue = Promise.resolve();
  let stdout = [];
  let stderr = [];
  let initializationDurationMs;
  let initTimings = {};
  let activeCompileContext = null;

  // --- 1. WebAssembly.Module compilation cache (deduplicates python.wasm x2) ---
  const origWasmInstantiate = WebAssembly.instantiate.bind(WebAssembly);
  const wasmModulePromiseCache = new Map();

  function fingerprintWasm(bytes) {
    const len = bytes.byteLength;
    let h1 = len >>> 0;
    let h2 = 0x811c9dc5 >>> 0;
    const step = Math.max(1, (len / 64) | 0);
    for (let i = 0; i < len; i += step) {
      h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ bytes[len - 1 - i], 0x85ebca6b) >>> 0;
    }
    return len + ':' + h1.toString(16) + ':' + h2.toString(16);
  }

  WebAssembly.instantiate = async function (source, importObject) {
    if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
      const bytes = source instanceof Uint8Array
        ? source
        : new Uint8Array(source.buffer || source, source.byteOffset || 0, source.byteLength);
      if (bytes.byteLength >= 65536) {
        const key = fingerprintWasm(bytes);
        let modPromise = wasmModulePromiseCache.get(key);
        if (!modPromise) {
          modPromise = WebAssembly.compile(bytes);
          wasmModulePromiseCache.set(key, modPromise);
        }
        const mod = await modPromise;
        const instance = await origWasmInstantiate(mod, importObject);
        return { module: mod, instance };
      }
    }
    return origWasmInstantiate(source, importObject);
  };

  // --- 2. Compressed .a.br lazy archive XHR adapter (unchanged contract) ---
  const NativeArchiveXHR = self.XMLHttpRequest;
  let archiveTemporarySequence = 0;
  self.XMLHttpRequest = class CompressedArchiveXHR extends NativeArchiveXHR {
    open(method, url, async = true, ...rest) {
      this.archiveURL = undefined;
      this.archiveBytes = undefined;
      if (method.toUpperCase() === 'GET' && async === false && /\.a(?:[?#]|$)/.test(String(url))) {
        this.archiveURL = String(url);
        url = String(url).replace(/\.a(?=[?#]|$)/, '.a.br');
      }
      return super.open(method, url, async, ...rest);
    }
    send(body) {
      super.send(body);
      if (!this.archiveURL || this.status < 200 || this.status >= 300) return;
      const compressed = new Uint8Array(super.response);
      // A host may advertise Content-Encoding: br and let XHR inflate it itself.
      const archiveMagic = [33, 60, 97, 114, 99, 104, 62, 10];
      if (archiveMagic.every((byte, index) => compressed[index] === byte)) {
        this.archiveBytes = compressed.buffer;
        return;
      }
      const filesystem = engine.fileSystem;
      const brotli = filesystem?._brotli;
      if (!filesystem || typeof brotli?.exec !== 'function') {
        throw new Error('Brotli compiler helper is not initialized for ' + this.archiveURL);
      }
      const temporary = `/tmp/public-archive-${++archiveTemporarySequence}.a`;
      const packed = temporary + '.br';
      try {
        filesystem.writeFile(packed, compressed);
        const result = brotli.exec(['brotli', '--decompress', packed], { cwd: '/tmp/' });
        if (result.returncode !== 0) {
          throw new Error(`Cannot decompress ${this.archiveURL}: ${result.stderr || 'Brotli exit ' + result.returncode}`);
        }
        const bytes = filesystem.readFile(temporary).slice();
        if (!archiveMagic.every((byte, index) => bytes[index] === byte)) {
          throw new Error('Invalid decompressed archive ' + this.archiveURL);
        }
        this.archiveBytes = bytes.buffer;
      } finally {
        if (filesystem.exists(packed)) filesystem.unlink(packed);
        if (filesystem.exists(temporary)) filesystem.unlink(temporary);
      }
    }
    get response() { return this.archiveBytes ?? super.response; }
  };

  // --- 3. OPFS cache for decompressed root.pack + debounced IDBFS push() ---
  const ROOT_PACK_OPFS_NAME = 'gllab-root-pack-39c2281aaa4a773df15a4532deb9d010.bin';
  const ROOT_PACK_OPFS_META = ROOT_PACK_OPFS_NAME + '.meta';
  let opfsRootPackChecked = false;
  let opfsRootPackHandle = null;
  let rootPackUrl = null;
  let rootPackMd5 = null;
  let pendingOpfsPackSave = false;

  async function tryOpenOpfsRootPack() {
    if (opfsRootPackChecked) return opfsRootPackHandle;
    opfsRootPackChecked = true;
    try {
      if (!self.navigator?.storage?.getDirectory) return null;
      const root = await self.navigator.storage.getDirectory();
      const metaHandle = await root.getFileHandle(ROOT_PACK_OPFS_META, { create: false });
      const expectedSize = Number(await (await metaHandle.getFile()).text());
      if (!Number.isFinite(expectedSize) || expectedSize < 20 * 1024 * 1024) return null;
      const handle = await root.getFileHandle(ROOT_PACK_OPFS_NAME, { create: false });
      const file = await handle.getFile();
      if (file.size === expectedSize) {
        opfsRootPackHandle = handle;
        return handle;
      }
    } catch {}
    return null;
  }

  async function saveOpfsRootPack(bytes) {
    try {
      if (!self.navigator?.storage?.getDirectory) return;
      const root = await self.navigator.storage.getDirectory();
      const finalHandle = await root.getFileHandle(ROOT_PACK_OPFS_NAME, { create: true });
      if (typeof finalHandle.createSyncAccessHandle === 'function') {
        const access = await finalHandle.createSyncAccessHandle();
        try {
          access.truncate(0);
          access.write(bytes, { at: 0 });
          access.flush();
        } finally {
          access.close();
        }
        const metaHandle = await root.getFileHandle(ROOT_PACK_OPFS_META, { create: true });
        const metaAccess = await metaHandle.createSyncAccessHandle();
        try {
          const metaBytes = new TextEncoder().encode(String(bytes.byteLength));
          metaAccess.truncate(0);
          metaAccess.write(metaBytes, { at: 0 });
          metaAccess.flush();
        } finally {
          metaAccess.close();
        }
      } else if (typeof finalHandle.createWritable === 'function') {
        const w = await finalHandle.createWritable();
        await w.write(bytes);
        await w.close();
        const metaHandle = await root.getFileHandle(ROOT_PACK_OPFS_META, { create: true });
        const mw = await metaHandle.createWritable();
        await mw.write(String(bytes.byteLength));
        await mw.close();
      }
    } catch {}
  }

  let cacheDirty = false;
  let pushTimer = null;
  let pendingPushResolvers = [];

  function patchFileSystem(fs) {
    const origWriteFile = fs.writeFile.bind(fs);
    const origPush = fs.push.bind(fs);
    const origCachedLazyFile = fs.cachedLazyFile.bind(fs);
    const origUnpack = fs.unpack.bind(fs);

    fs.writeFile = function (path, data, opts) {
      if (typeof path === 'string' && path.startsWith('/cache/')) {
        cacheDirty = true;
      }
      return origWriteFile(path, data, opts);
    };

    // Debounce IDBFS syncfs(false) and skip completely when /cache wasn't modified!
    fs.push = function () {
      if (!cacheDirty) return Promise.resolve();
      return new Promise((resolve) => {
        pendingPushResolvers.push(resolve);
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
          pushTimer = null;
          if (!cacheDirty) {
            const cbs = pendingPushResolvers;
            pendingPushResolvers = [];
            cbs.forEach(fn => fn());
            return;
          }
          cacheDirty = false;
          origPush().catch(() => {}).finally(() => {
            const cbs = pendingPushResolvers;
            pendingPushResolvers = [];
            cbs.forEach(fn => fn());
          });
        }, 400);
      });
    };

    // Keep /root.pack.br out of IDBFS /cache so warm reloads don't pull 23.5 MB from IDB!
    fs.cachedLazyFile = async function (path, size, md5, url) {
      if (path === '/root.pack.br') {
        rootPackUrl = url;
        rootPackMd5 = md5;
        // Clean up any legacy 23.5 MB root.pack.br entry from IDBFS /cache if OPFS is available
        if (self.navigator?.storage?.getDirectory) {
          return;
        }
      }
      return origCachedLazyFile(path, size, md5, url);
    };

    // Accelerate root.pack.br unpack using OPFS decompressed cache on warm reloads!
    fs.unpack = async function (...paths) {
      const flat = paths.flat();
      if (flat.length === 1 && flat[0] === '/root.pack.br') {
        const tUnpackStart = performance.now();
        const handle = await tryOpenOpfsRootPack();
        if (handle) {
          try {
            const tRead0 = performance.now();
            let packBytes;
            if (typeof handle.createSyncAccessHandle === 'function') {
              const access = await handle.createSyncAccessHandle();
              try {
                const size = access.getSize();
                packBytes = new Uint8Array(size);
                access.read(packBytes, { at: 0 });
              } finally {
                access.close();
              }
            } else {
              const file = await handle.getFile();
              packBytes = new Uint8Array(await file.arrayBuffer());
            }
            initTimings.opfsReadMs = +(performance.now() - tRead0).toFixed(1);
            const tPack0 = performance.now();
            fs.FS.writeFile('/tmp/archive.pack', packBytes);
            packBytes = null;
            const res = await fs.exec(['wasm-package', 'unpack', '/tmp/archive.pack'], { cwd: '/' });
            try { if (fs.exists('/tmp/archive.pack')) fs.unlink('/tmp/archive.pack'); } catch {}
            initTimings.wasmPackageUnpackMs = +(performance.now() - tPack0).toFixed(1);
            initTimings.rootPackSource = 'opfs';
            if (res.returncode === 0 && fs.exists('/wasm/llvm-box.wasm')) {
              // Remove any stale compressed copy from IDBFS /cache in background
              if (rootPackMd5 && fs.exists('/cache/' + rootPackMd5)) {
                try { fs.unlink('/cache/' + rootPackMd5); cacheDirty = true; fs.push(); } catch {}
              }
              return [res];
            }
          } catch {
            try { if (fs.exists('/tmp/archive.pack')) fs.unlink('/tmp/archive.pack'); } catch {}
          }
        }

        // Cold path (or OPFS unavailable): fetch compressed root.pack.br via async fetch (HTTP cache!)
        const tFetch0 = performance.now();
        let rawCompressed;
        if (rootPackUrl) {
          const resp = await fetch(rootPackUrl);
          if (!resp.ok) throw new Error(`Cannot load root.pack.br: HTTP ${resp.status}`);
          rawCompressed = new Uint8Array(await resp.arrayBuffer());
        } else {
          rawCompressed = fs.FS.readFile('/root.pack.br', { encoding: 'binary' });
        }
        initTimings.rootPackFetchMs = +(performance.now() - tFetch0).toFixed(1);

        const tBr0 = performance.now();
        const brotli = await fs._brotli;
        fs.FS.writeFile('/tmp/archive.pack.br', rawCompressed);
        rawCompressed = null;
        await brotli.exec(['brotli', '--decompress', '/tmp/archive.pack.br'], { cwd: '/tmp/' });
        fs.unlink('/tmp/archive.pack.br');
        initTimings.brotliDecompressMs = +(performance.now() - tBr0).toFixed(1);

        const tPack0 = performance.now();
        const unpackRes = await fs.exec(['wasm-package', 'unpack', '/tmp/archive.pack'], { cwd: '/' });
        initTimings.wasmPackageUnpackMs = +(performance.now() - tPack0).toFixed(1);
        initTimings.rootPackSource = 'brotli';
        initTimings.totalUnpackMs = +(performance.now() - tUnpackStart).toFixed(1);

        // Defer OPFS save until AFTER initialize() finishes so cold tInitMs pays zero I/O cost!
        if (self.navigator?.storage?.getDirectory && fs.exists('/tmp/archive.pack')) {
          pendingOpfsPackSave = true;
        } else {
          try { if (fs.exists('/tmp/archive.pack')) fs.unlink('/tmp/archive.pack'); } catch {}
        }
        return [unpackRes];
      }
      return origUnpack(...paths);
    };
  }

  // Intercept engine.fileSystem assignment BEFORE engine.init() runs!
  let _engineFileSystem = engine.fileSystem;
  Object.defineProperty(engine, 'fileSystem', {
    configurable: true,
    enumerable: true,
    get() { return _engineFileSystem; },
    set(fs) {
      _engineFileSystem = fs;
      if (fs) patchFileSystem(fs);
    }
  });

  // --- 4. Subprocess acceleration: probe cache, native V8 compiler.js, PCH, RecipeRecorder ---
  const probeCache = new Map();
  const PROBE_EXES = new Set([
    '/usr/bin/clang', '/usr/bin/clang++', '/usr/bin/wasm-opt',
    '/usr/bin/node', '/usr/bin/wasm-ld', '/usr/bin/llvm-nm',
    '/usr/bin/wasm-emscripten-finalize', '/usr/bin/llvm-objcopy'
  ]);

  const origRunProcessImpl = engine._run_process_impl.bind(engine);

  function isPchFallbackError(stderrText) {
    return /PCH|precompiled header|AST file|cannot be used|was compiled with|has been modified/i.test(stderrText || '');
  }

  engine._run_process_impl = function (argv, opts = {}) {
    if (!Array.isArray(argv) || argv.length === 0) {
      return origRunProcessImpl(argv, opts);
    }

    const exe = argv[0];

    // Record tool invocations during full em++/emcc run for direct fast-path recipes!
    if (activeCompileContext?.recorder) {
      activeCompileContext.recorder.onProcess(argv, engine.fileSystem);
    }

    // (A) Fast-path probe cache: --version and node -e console.log("hello")
    if (argv.length === 2 && argv[1] === '--version' && PROBE_EXES.has(exe)) {
      const key = exe + '\0--version';
      const cached = probeCache.get(key);
      if (cached) return { ...cached };
      const res = origRunProcessImpl(argv, opts);
      if (res && res.returncode === 0) probeCache.set(key, { ...res });
      return res;
    }
    if (exe === '/usr/bin/node' && argv.length === 3 && argv[1] === '-e' && argv[2] === 'console.log("hello")') {
      return { returncode: 0, stdout: 'hello\n', stderr: '' };
    }

    // (B) Native V8 execution of /emscripten/src/compiler.js!
    if (exe === '/usr/bin/node' && argv.length === 3 && argv[1] === '/emscripten/src/compiler.js' && NativeJSCompiler) {
      const nativeRes = NativeJSCompiler.runCompilerJS(engine.fileSystem, {
        scriptPath: argv[1],
        settingsFile: argv[2],
        cwd: opts.cwd || '/emscripten/src',
        env: opts.env || {}
      });
      if (nativeRes) {
        if (activeCompileContext?.recorder) {
          activeCompileContext.recorder.onCompilerResult(nativeRes.stdout);
        }
        if (nativeRes.stdout && opts.print) opts.print(nativeRes.stdout);
        if (nativeRes.stderr && opts.printErr) opts.printErr(nativeRes.stderr);
        return { returncode: nativeRes.returncode, stdout: nativeRes.stdout, stderr: nativeRes.stderr };
      }
      // Transparent fallback to QuickJS node
      const fallbackRes = origRunProcessImpl(argv, opts);
      if (fallbackRes && fallbackRes.returncode === 0 && activeCompileContext?.recorder) {
        activeCompileContext.recorder.onCompilerResult(fallbackRes.stdout);
      }
      return fallbackRes;
    }

    // (C) Dynamic per-preamble PCH acceleration for clang / clang++ compiling user input!
    if (
      activeCompileContext &&
      activeCompileContext.allowPch &&
      PchCache &&
      (exe === '/usr/bin/clang++' || exe === '/usr/bin/clang') &&
      argv.includes('-c') &&
      argv.includes(activeCompileContext.inputPath)
    ) {
      const ctx = activeCompileContext;
      const fs = engine.fileSystem;
      const objIdx = argv.indexOf('-o');
      const objPath = objIdx >= 0 ? argv[objIdx + 1] : null;
      const preamble = PchCache.extractPreamble(ctx.source);
      if (preamble && objPath) {
        const pchInfo = PchCache.getOrBuildPch({
          fs,
          llvmTool: engine.tools['llvm-box'],
          language: ctx.language,
          clangArgv: argv,
          inputPath: ctx.inputPath,
          objPath,
          preambleText: preamble.preambleText,
          cwd: opts.cwd || '/working'
        });
        if (pchInfo) {
          fs.writeFile(ctx.inputPath, preamble.strippedSource);
          const pchArgv = [argv[0], '-include-pch', pchInfo.pchPath, ...argv.slice(1)];
          const res = origRunProcessImpl(pchArgv, opts);
          if (res.returncode === 0) {
            return res;
          }
          if (isPchFallbackError(res.stderr)) {
            PchCache.invalidateEntry(fs, pchInfo.key);
            fs.writeFile(ctx.inputPath, ctx.source);
            return origRunProcessImpl(argv, opts);
          }
          return res;
        }
      }
    }

    return origRunProcessImpl(argv, opts);
  };

  function log(text, stream = 'status') {
    self.postMessage({ channel, event: 'log', text: String(text), stream });
  }

  engine.onstdout = (...parts) => {
    const text = parts.join(' ');
    stdout.push(text);
    log(text, 'stdout');
  };
  engine.onstderr = (...parts) => {
    const text = parts.join(' ');
    stderr.push(text);
    log(text, 'stderr');
  };
  engine.onprocessstart = argv => log(argv.join(' '), 'process');

  async function initialize() {
    if (!ready) ready = (async () => {
      const started = performance.now();
      initTimings = {};
      log('Loading the browser Emscripten tools and sysroot.');
      await engine.init();
      const fs = engine.fileSystem;
      fs.mkdirTree('/working');
      const version = fs.exists('/emscripten/emscripten-version.txt')
        ? fs.readFile('/emscripten/emscripten-version.txt', { encoding: 'utf8' }).trim() : 'unknown';
      log(`Browser Emscripten ${version} initialized.`);
      initializationDurationMs = performance.now() - started;
      initTimings.totalMs = +initializationDurationMs.toFixed(1);
      if (pendingOpfsPackSave && fs.exists('/tmp/archive.pack')) {
        pendingOpfsPackSave = false;
        setTimeout(async () => {
          try {
            if (!fs.exists('/tmp/archive.pack')) return;
            const packCopy = fs.readFile('/tmp/archive.pack', { encoding: 'binary' }).slice();
            try { fs.unlink('/tmp/archive.pack'); } catch {}
            await saveOpfsRootPack(packCopy);
          } catch {
            try { if (fs.exists('/tmp/archive.pack')) fs.unlink('/tmp/archive.pack'); } catch {}
          }
        }, 300);
      }
      return { version, driver: '/emscripten/emcc.py', sysroot: '/emscripten/cache/sysroot' };
    })();
    return ready;
  }

  async function compile({ source, language = 'cpp', args = [], flags, basename = 'visitor', files = [] } = {}) {
    if (typeof source !== 'string') throw new Error('source must be a string');
    if (!['c', 'cpp'].includes(language)) throw new Error('language must be c or cpp');
    if (!/^[a-zA-Z0-9_-]+$/.test(basename)) throw new Error('Invalid output basename');
    const options = flags || args;
    if (!Array.isArray(options) || options.some(arg => typeof arg !== 'string')) throw new Error('Compiler arguments must be strings');
    await initialize();
    const fs = engine.fileSystem;
    const directory = `/working/job-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.mkdirTree(directory);
    const input = `${directory}/input.${language === 'c' ? 'c' : 'cpp'}`;
    fs.writeFile(input, source);
    for (const file of files) {
      if (!file.path || file.path.startsWith('/') || file.path.split('/').includes('..')) throw new Error('Input file path must be relative');
      const path = `${directory}/${file.path}`;
      fs.mkdirTree(path.slice(0, path.lastIndexOf('/')));
      fs.writeFile(path, file.bytes || file.content);
    }
    stdout = [];
    stderr = [];
    log(`Compiling ${language === 'c' ? 'C' : 'C++'} visitor source.`, 'status');
    const command = [language === 'c' ? 'emcc' : 'em++', input, language === 'c' ? '-std=gnu11' : '-std=gnu++17', ...options, '-o', `${directory}/${basename}.js`];

    let exitCode;
    let usedFastPath = false;
    let fastTimings = null;

    // Try Direct Fast-Path Pipeline if we already have a recorded recipe for this signature!
    if (FastPipeline && NativeJSCompiler && files.length === 0) {
      const fastRes = FastPipeline.tryFastCompile({
        engine,
        nativeCompiler: NativeJSCompiler,
        pchCache: PchCache,
        language,
        options,
        basename,
        source,
        inputPath: input,
        directory,
        allowPch: true
      });
      if (fastRes) {
        usedFastPath = true;
        fastTimings = fastRes.timings || null;
        exitCode = fastRes.exitCode;
        if (fastRes.stdout?.length) stdout.push(...fastRes.stdout);
        if (fastRes.stderr?.length) stderr.push(...fastRes.stderr);
      }
    }

    if (!usedFastPath) {
      const recorder = (FastPipeline && files.length === 0)
        ? FastPipeline.createRecorder({
            language,
            options,
            basename,
            inputPath: input,
            wasmPath: `${directory}/${basename}.wasm`,
            jsPath: `${directory}/${basename}.js`
          })
        : null;

      activeCompileContext = {
        inputPath: input,
        source,
        language,
        allowPch: files.length === 0,
        recorder
      };
      let result;
      try {
        result = await engine.run(...command);
      } finally {
        activeCompileContext = null;
      }

      exitCode = typeof result === 'number' ? result : result?.returncode ?? result?.exitCode ?? 1;
      if (exitCode === 0 && recorder) {
        recorder.commit(fs);
      }
    }

    const outputFiles = [];
    function collect(path, relative = '') {
      for (const name of fs.FS.readdir(path)) {
        if (name === '.' || name === '..' || (!relative && name.startsWith('input.'))) continue;
        const absolute = `${path}/${name}`;
        const output = relative ? `${relative}/${name}` : name;
        if (fs.FS.isDir(fs.FS.stat(absolute).mode)) collect(absolute, output);
        else outputFiles.push({ path: output, bytes: fs.readFile(absolute).slice() });
      }
    }
    collect(directory);
    removeDirectory(fs.FS, directory);
    return {
      exitCode,
      stdout: stdout.slice(),
      stderr: stderr.slice(),
      files: outputFiles,
      command,
      stats: { ...stats(), usedFastPath, fastTimings }
    };
  }

  function removeDirectory(fs, path) {
    for (const name of fs.readdir(path)) {
      if (name === '.' || name === '..') continue;
      const child = `${path}/${name}`;
      if (fs.isDir(fs.stat(child).mode)) removeDirectory(fs, child);
      else fs.unlink(child);
    }
    fs.rmdir(path);
  }

  function stats() {
    const resources = performance.getEntriesByType('resource').map(entry => ({
      name: entry.name, encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize, transferSize: entry.transferSize,
      durationMs: entry.duration
    }));
    const heapBytes = {};
    for (const [name, tool] of Object.entries(engine.tools)) {
      const bytes = tool?._module?.HEAPU8?.byteLength || tool?.module?.HEAP8?.byteLength || tool?.Module?.HEAP8?.byteLength || tool?.HEAP8?.byteLength;
      if (bytes) heapBytes[name] = bytes;
    }
    const filesystemHeapBytes = engine.fileSystem?._module?.HEAPU8?.byteLength;
    if (filesystemHeapBytes) heapBytes.filesystem = filesystemHeapBytes;
    return {
      initializationDurationMs, initTimings, resources, heapBytes,
      encodedBodyBytes: resources.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
      transferBytes: resources.reduce((sum, entry) => sum + entry.transferSize, 0)
    };
  }

  async function writeFiles(files) {
    await initialize();
    const fs = engine.fileSystem;
    let headersOrLibsChanged = false;
    for (const file of files) {
      if (typeof file.path !== 'string' || !file.path.startsWith('/working/') || file.path.split('/').includes('..')) {
        throw new Error('writeFiles paths must be beneath /working/');
      }
      if (/\.(?:h|hpp|hh|hxx|inc|js|a)$/i.test(file.path)) {
        headersOrLibsChanged = true;
      }
      fs.mkdirTree(file.path.slice(0, file.path.lastIndexOf('/')));
      fs.writeFile(file.path, file.bytes ?? file.content);
    }
    if (headersOrLibsChanged) {
      PchCache?.invalidateAll(fs);
      NativeJSCompiler?.clearCache();
      FastPipeline?.clearRecipes();
    }
    return { count: files.length };
  }

  async function runCommand(argv) {
    if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string')) throw new Error('Command arguments must be strings');
    if (!['emcc', 'em++', 'emar', 'emranlib'].includes(argv[0])) throw new Error('Unsupported Emscripten driver');
    await initialize();
    stdout = [];
    stderr = [];
    const result = await engine.run(...argv);
    return {
      exitCode: typeof result === 'number' ? result : result?.returncode ?? result?.exitCode ?? 1,
      stdout: stdout.slice(), stderr: stderr.slice(), stats: stats()
    };
  }

  self.addEventListener('message', ({ data }) => {
    if (data.channel !== channel) return;
    queue = queue.then(async () => {
      try {
        let result;
        if (data.action === 'initialize') result = await initialize();
        else if (data.action === 'compile') result = await compile(data.options);
        else if (data.action === 'writeFiles') result = await writeFiles(data.options.files);
        else if (data.action === 'runCommand') result = await runCommand(data.options.argv);
        else if (data.action === 'stats') result = stats();
        else if (data.action === 'readFile') {
          await initialize();
          result = engine.fileSystem.readFile(data.options.path).slice();
        } else throw new Error(`Unknown compiler action ${data.action}`);
        const transfer = result?.files?.map(file => file.bytes.buffer) || [];
        self.postMessage({ channel, id: data.id, result }, transfer);
      } catch (error) {
        self.postMessage({ channel, id: data.id, error: error.stack || String(error) });
      }
    }).catch(error => {
      self.postMessage({ channel, id: data.id, error: error.stack || String(error) });
    });
  });
})();
