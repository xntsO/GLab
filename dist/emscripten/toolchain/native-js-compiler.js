/* Native V8 runner for Emscripten's /emscripten/src/compiler.js.
 * Executes compiler.js synchronously inside the Web Worker's native V8 engine
 * instead of Emception's Wasm QuickJS binary, with full global restoration and
 * an LRU cache for identical settings + user JS libraries. */
(function () {
  'use strict';

  const textDecoder = new TextDecoder('utf-8');
  const immutableFileCache = new Map();
  let immutableFileBytes = 0;
  const MAX_IMMUTABLE_FILES = 256;
  const MAX_IMMUTABLE_BYTES = 16 * 1024 * 1024;
  const outputCache = new Map();
  let outputCacheBytes = 0;
  const MAX_OUTPUT_CACHE = 16;
  const MAX_OUTPUT_CACHE_BYTES = 8 * 1024 * 1024;
  const compiledRunnerCache = new Map();
  const MAX_COMPILED_RUNNERS = 4;

  // POSIX path helpers matching Node's path module for Emscripten's JS compiler.
  function normalizePath(p) {
    if (!p) return '.';
    const isAbs = p.charCodeAt(0) === 47; // '/'
    const trailingSlash = p.length > 1 && p.charCodeAt(p.length - 1) === 47;
    const parts = p.split('/');
    const stack = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') {
        if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
        else if (!isAbs) stack.push('..');
      } else {
        stack.push(part);
      }
    }
    let out = stack.join('/');
    if (!out && !isAbs) out = '.';
    if (out && trailingSlash) out += '/';
    return (isAbs ? '/' : '') + out;
  }

  const nodePath = {
    sep: '/',
    delimiter: ':',
    isAbsolute(p) {
      return typeof p === 'string' && p.length > 0 && p.charCodeAt(0) === 47;
    },
    normalize: normalizePath,
    join(...segments) {
      let joined = '';
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        if (!s) continue;
        joined = joined ? joined + '/' + s : s;
      }
      return joined ? normalizePath(joined) : '.';
    },
    resolve(...segments) {
      let resolved = '';
      for (let i = segments.length - 1; i >= 0; i--) {
        const s = segments[i];
        if (!s) continue;
        resolved = resolved ? s + '/' + resolved : s;
        if (s.charCodeAt(0) === 47) break;
      }
      if (!resolved || resolved.charCodeAt(0) !== 47) {
        resolved = '/' + resolved;
      }
      const norm = normalizePath(resolved);
      return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
    },
    dirname(p) {
      if (!p) return '.';
      let end = p.length;
      while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
      const idx = p.lastIndexOf('/', end - 1);
      if (idx === -1) return '.';
      if (idx === 0) return '/';
      return p.slice(0, idx);
    },
    basename(p, ext) {
      if (!p) return '';
      let end = p.length;
      while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
      const idx = p.lastIndexOf('/', end - 1);
      let base = p.slice(idx + 1, end);
      if (ext && base.endsWith(ext)) base = base.slice(0, base.length - ext.length);
      return base;
    },
    extname(p) {
      const base = nodePath.basename(p);
      const idx = base.lastIndexOf('.');
      return idx > 0 ? base.slice(idx) : '';
    }
  };

  function makeBufferLike(bytes, cachedStr) {
    return {
      _bytes: bytes,
      length: bytes.byteLength,
      toString(enc) {
        if (cachedStr !== undefined && (!enc || enc === 'utf8' || enc === 'utf-8')) {
          return cachedStr;
        }
        return textDecoder.decode(bytes);
      }
    };
  }

  function fastHashString(str) {
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = 0x9e3779b9 >>> 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return str.length.toString(16) + ':' + h1.toString(16) + ':' + h2.toString(16);
  }

  function putImmutableFileCache(absPath, text) {
    const sizeBytes = text.length * 2;
    if (sizeBytes > MAX_IMMUTABLE_BYTES) return;
    const prev = immutableFileCache.get(absPath);
    if (prev !== undefined) {
      immutableFileBytes = Math.max(0, immutableFileBytes - prev.length * 2);
      immutableFileCache.delete(absPath);
    }
    immutableFileCache.set(absPath, text);
    immutableFileBytes += sizeBytes;
    while (immutableFileCache.size > MAX_IMMUTABLE_FILES || immutableFileBytes > MAX_IMMUTABLE_BYTES) {
      const oldestKey = immutableFileCache.keys().next().value;
      if (oldestKey === undefined || oldestKey === absPath) break;
      const victim = immutableFileCache.get(oldestKey);
      immutableFileCache.delete(oldestKey);
      immutableFileBytes = Math.max(0, immutableFileBytes - (victim ? victim.length * 2 : 0));
    }
  }

  function readMemfsText(fileSystem, absPath) {
    const isImmutable = absPath.startsWith('/emscripten/');
    if (isImmutable && immutableFileCache.has(absPath)) {
      const cached = immutableFileCache.get(absPath);
      immutableFileCache.delete(absPath);
      immutableFileCache.set(absPath, cached);
      return cached;
    }
    const text = fileSystem.readFile(absPath, { encoding: 'utf8' });
    if (isImmutable) putImmutableFileCache(absPath, text);
    return text;
  }

  function createNodeFs(fileSystem, cwd) {
    function resolvePath(p) {
      const s = String(p);
      return nodePath.isAbsolute(s) ? normalizePath(s) : nodePath.resolve(cwd, s);
    }
    return {
      existsSync(p) {
        const abs = resolvePath(p);
        if (abs.startsWith('/emscripten/') && immutableFileCache.has(abs)) return true;
        return fileSystem.exists(abs);
      },
      readFileSync(p, opts) {
        const abs = resolvePath(p);
        const enc = typeof opts === 'string' ? opts : opts?.encoding;
        if (enc === 'utf8' || enc === 'utf-8') {
          return readMemfsText(fileSystem, abs);
        }
        if (abs.startsWith('/emscripten/')) {
          const text = readMemfsText(fileSystem, abs);
          return {
            length: text.length,
            toString() { return text; }
          };
        }
        const bytes = fileSystem.readFile(abs, { encoding: 'binary' });
        return makeBufferLike(bytes, undefined);
      },
      readdirSync(p) {
        const abs = resolvePath(p);
        return fileSystem.FS.readdir(abs).filter(n => n !== '.' && n !== '..');
      },
      statSync(p) {
        const abs = resolvePath(p);
        const st = fileSystem.FS.stat(abs);
        return {
          size: st.size,
          isDirectory: () => fileSystem.FS.isDir(st.mode),
          isFile: () => fileSystem.FS.isFile(st.mode)
        };
      }
    };
  }

  function createAssert() {
    function assertFn(condition, message) {
      if (!condition) {
        throw new Error(message || 'Assertion failed');
      }
    }
    assertFn.ok = assertFn;
    assertFn.equal = (a, b, msg) => { if (a != b) throw new Error(msg || `Expected ${a} == ${b}`); };
    assertFn.strictEqual = (a, b, msg) => { if (a !== b) throw new Error(msg || `Expected ${a} === ${b}`); };
    assertFn.notEqual = (a, b, msg) => { if (a == b) throw new Error(msg || `Expected ${a} != ${b}`); };
    return assertFn;
  }

  function computeCacheKey(fileSystem, settingsText, settingsObj) {
    let key = fastHashString(settingsText);
    const libs = settingsObj?.JS_LIBRARIES;
    if (Array.isArray(libs)) {
      for (let i = 0; i < libs.length; i++) {
        const lib = libs[i];
        if (typeof lib === 'string' && !lib.startsWith('/emscripten/') && lib.startsWith('/')) {
          if (fileSystem.exists(lib)) {
            const content = fileSystem.readFile(lib, { encoding: 'utf8' });
            key += '|' + lib + ':' + fastHashString(content);
          }
        }
      }
    }
    return key;
  }

  function putOutputCache(key, value) {
    const sizeBytes = ((value.stdout?.length || 0) + (value.stderr?.length || 0)) * 2;
    if (sizeBytes > MAX_OUTPUT_CACHE_BYTES) return;
    const prev = outputCache.get(key);
    if (prev) {
      outputCacheBytes = Math.max(0, outputCacheBytes - (prev.sizeBytes || 0));
      outputCache.delete(key);
    }
    outputCache.set(key, { stdout: value.stdout, stderr: value.stderr, sizeBytes });
    outputCacheBytes += sizeBytes;
    while (outputCache.size > MAX_OUTPUT_CACHE || outputCacheBytes > MAX_OUTPUT_CACHE_BYTES) {
      const oldest = outputCache.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      const victim = outputCache.get(oldest);
      outputCache.delete(oldest);
      outputCacheBytes = Math.max(0, outputCacheBytes - (victim?.sizeBytes || 0));
    }
  }

  function getCompiledRunner(fileSystem, scriptPath) {
    const isImmutable = scriptPath.startsWith('/emscripten/');
    if (isImmutable && compiledRunnerCache.has(scriptPath)) {
      const runner = compiledRunnerCache.get(scriptPath);
      compiledRunnerCache.delete(scriptPath);
      compiledRunnerCache.set(scriptPath, runner);
      return runner;
    }
    const compilerSource = stripShebang(readMemfsText(fileSystem, scriptPath));
    const runner = new Function('exports', 'require', 'module', '__filename', '__dirname', compilerSource);
    if (isImmutable) {
      compiledRunnerCache.set(scriptPath, runner);
      while (compiledRunnerCache.size > MAX_COMPILED_RUNNERS) {
        compiledRunnerCache.delete(compiledRunnerCache.keys().next().value);
      }
    }
    return runner;
  }

  function stripShebang(code) {
    return code.startsWith('#!') ? code.slice(code.indexOf('\n') + 1) : code;
  }

  /**
   * Execute /emscripten/src/compiler.js synchronously in native V8.
   * Accepts either a settingsFile path in MEMFS or an in-memory settingsObj.
   * Returns { returncode, stdout, stderr, cached } or null if caller should fallback.
   */
  function runCompilerJS(fileSystem, { scriptPath = '/emscripten/src/compiler.js', settingsFile, settingsObj, cwd = '/emscripten/src', env = {} } = {}) {
    if (!fileSystem || !fileSystem.exists(scriptPath)) return null;

    let settingsText;
    let parsedSettings = settingsObj;
    let effectiveSettingsFile = settingsFile;

    if (parsedSettings) {
      settingsText = JSON.stringify(parsedSettings);
      effectiveSettingsFile = '/__native_virtual_settings__.json';
    } else if (settingsFile && fileSystem.exists(settingsFile)) {
      const rawSettingsText = fileSystem.readFile(settingsFile, { encoding: 'utf8' });
      try {
        parsedSettings = JSON.parse(rawSettingsText);
        // Canonical compact serialization so em++.py indented JSON and fast-pipeline JSON share cache keys!
        settingsText = JSON.stringify(parsedSettings);
      } catch {
        return null;
      }
    } else {
      return null;
    }

    // Check output LRU cache first!
    const cacheKey = computeCacheKey(fileSystem, settingsText, parsedSettings);
    const cached = outputCache.get(cacheKey);
    if (cached) {
      outputCache.delete(cacheKey);
      outputCache.set(cacheKey, cached);
      return { returncode: 0, stdout: cached.stdout, stderr: cached.stderr, cached: true };
    }

    const dirName = nodePath.dirname(scriptPath);
    const baseFs = createNodeFs(fileSystem, cwd);
    const nodeFs = {
      ...baseFs,
      existsSync(p) {
        if (String(p) === effectiveSettingsFile && settingsObj) return true;
        return baseFs.existsSync(p);
      },
      readFileSync(p, opts) {
        if (String(p) === effectiveSettingsFile && settingsObj) {
          const enc = typeof opts === 'string' ? opts : opts?.encoding;
          if (enc === 'utf8' || enc === 'utf-8') return settingsText;
          return { length: settingsText.length, toString() { return settingsText; } };
        }
        return baseFs.readFileSync(p, opts);
      }
    };

    const assertFn = createAssert();
    const outChunks = [];
    const errChunks = [];
    const EXIT_SENTINEL = Symbol('native-compiler-exit');

    const nodeProcess = {
      argv: ['/usr/bin/node', scriptPath, effectiveSettingsFile],
      cwd: () => cwd,
      env: Object.assign({ EMCC_BUILD_DIR: '/working' }, env),
      platform: 'linux',
      versions: { node: '16.14.0' },
      stdout: {
        write(chunk) { outChunks.push(String(chunk)); return true; },
        once() {},
        on() {}
      },
      stderr: {
        write(chunk) { errChunks.push(String(chunk)); return true; },
        once() {},
        on() {}
      },
      exit(code) {
        const err = new Error('process.exit(' + code + ')');
        err[EXIT_SENTINEL] = code | 0;
        throw err;
      }
    };

    const nodeRequire = (id) => {
      if (id === 'fs') return nodeFs;
      if (id === 'path') return nodePath;
      if (id === 'assert') return assertFn;
      throw new Error('Unsupported require() in native compiler.js: ' + id);
    };

    // Snapshot ALL configurable/writable own properties on globalThis so we leave ZERO residue.
    const G = globalThis;
    const preKeyList = Object.getOwnPropertyNames(G);
    const preKeys = new Set(preKeyList);
    const savedDescriptors = new Map();
    for (let i = 0; i < preKeyList.length; i++) {
      const k = preKeyList[i];
      const desc = Object.getOwnPropertyDescriptor(G, k);
      if (desc && (desc.configurable || desc.writable)) {
        savedDescriptors.set(k, desc);
      }
    }

    let returncode = 0;
    try {
      G.global = G;
      G.process = nodeProcess;

      const runner = getCompiledRunner(fileSystem, scriptPath);
      const mod = { exports: {} };
      runner(mod.exports, nodeRequire, mod, scriptPath, dirName);

      if (G.abortExecution) {
        returncode = 1;
      }
    } catch (err) {
      if (err && typeof err === 'object' && EXIT_SENTINEL in err) {
        returncode = err[EXIT_SENTINEL];
      } else {
        // Unexpected failure — signal caller to fall back cleanly to QuickJS node.
        return null;
      }
    } finally {
      // Delete every own property newly created on globalThis during compiler.js execution.
      const postKeys = Object.getOwnPropertyNames(G);
      for (let i = 0; i < postKeys.length; i++) {
        const k = postKeys[i];
        if (!preKeys.has(k)) {
          try { delete G[k]; } catch {}
        }
      }
      // Restore any pre-existing descriptors we saved.
      for (const [k, desc] of savedDescriptors.entries()) {
        try {
          if (desc === undefined) delete G[k];
          else Object.defineProperty(G, k, desc);
        } catch {}
      }
    }

    const stdout = outChunks.join('');
    const stderr = errChunks.join('');

    if (returncode !== 0 || !stdout.includes('//FORWARDED_DATA:')) {
      // Fall back to QuickJS so error messages / edge cases remain 100% upstream-identical.
      return null;
    }

    putOutputCache(cacheKey, { stdout, stderr });
    return { returncode: 0, stdout, stderr, cached: false };
  }

  function clearCache() {
    outputCache.clear();
    outputCacheBytes = 0;
  }

  function getCacheStats() {
    return {
      outputEntries: outputCache.size,
      outputBytes: outputCacheBytes,
      immutableEntries: immutableFileCache.size,
      immutableBytes: immutableFileBytes,
      runnerEntries: compiledRunnerCache.size
    };
  }

  self.GLLabNativeJSCompiler = {
    runCompilerJS,
    clearCache,
    getCacheStats,
    fastHashString,
    nodePath
  };
})();
