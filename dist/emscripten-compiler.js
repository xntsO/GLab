import {createCompiler} from './emscripten/toolchain/compiler-client.js?v=11';
import {installGL4ES, gl4esLinkArguments} from './emscripten/runtime/build-gl4es.js?v=2';
import {installLegacyGL, legacyGLLinkArguments} from './emscripten/toolchain/legacy-gl.js?v=6';

const runtimeArgs = [
  '-sMODULARIZE=1', '-sEXPORT_NAME=GLLabModule', '-sINVOKE_RUN=0',
  '-sEXPORTED_RUNTIME_METHODS=["callMain","FS","Browser"]',
  '-sEXIT_RUNTIME=1', '-sENVIRONMENT=web', '-sALLOW_MEMORY_GROWTH=1',
  '-sASSERTIONS=1', '-sFILESYSTEM=1',
  '-sWASM=1', '-sEXPORT_ES6=0', '-sSINGLE_FILE=0', '-sSTANDALONE_WASM=0', '-sSIDE_MODULE=0', '-sMAIN_MODULE=0'
];
const compatibilityDirectory='/working/gl-lab-compat';
const windowsShimContent = [
  '#ifndef GL_LAB_WINDOWS_H',
  '#define GL_LAB_WINDOWS_H',
  '/* Minimal Windows compatibility shim for desktop OpenGL/GLUT labs. */',
  '#ifndef GL_LAB_WINDOWS_TYPES_DEFINED',
  '#define GL_LAB_WINDOWS_TYPES_DEFINED',
  'typedef unsigned long DWORD;',
  'typedef int BOOL;',
  '#endif',
  '#ifndef TRUE',
  '#define TRUE 1',
  '#endif',
  '#ifndef FALSE',
  '#define FALSE 0',
  '#endif',
  '#ifndef Sleep',
  'static inline void Sleep(unsigned long ms) { (void)ms; }',
  '#endif',
  '#endif',
  ''
].join('\n');
const conioShimContent = [
  '#ifndef GL_LAB_CONIO_H',
  '#define GL_LAB_CONIO_H',
  '#include <stdio.h>',
  '#ifndef getch',
  'static inline int getch(void) { return getchar(); }',
  '#endif',
  '#ifndef getche',
  'static inline int getche(void) { return getchar(); }',
  '#endif',
  '#ifndef kbhit',
  'static inline int kbhit(void) { return 0; }',
  '#endif',
  '#ifndef clrscr',
  'static inline void clrscr(void) {}',
  '#endif',
  '#endif',
  ''
].join('\n');
const compatibilityHeaders=[
  ...['windows.h','Windows.h','WINDOWS.h'].map(name=>({path:compatibilityDirectory+'/'+name,content:windowsShimContent})),
  {path:compatibilityDirectory+'/conio.h',content:conioShimContent},
  ...[
    ['GL/Gl.h','GL/gl.h'], ['GL/GL.h','GL/gl.h'],
    ['GL/Glu.h','GL/glu.h'], ['GL/GLU.h','GL/glu.h'],
    ['GL/Glut.h','GL/glut.h'], ['GL/GLUT.h','GL/glut.h'],
    ['GL/FreeGLUT.h','GL/freeglut.h'], ['GL/Freeglut.h','GL/freeglut.h'], ['GL/freeglut_ext.h','GL/freeglut.h'],
    ['gl/gl.h','GL/gl.h'], ['gl/Gl.h','GL/gl.h'], ['gl/GL.h','GL/gl.h'],
    ['gl/glu.h','GL/glu.h'], ['gl/Glu.h','GL/glu.h'], ['gl/GLU.h','GL/glu.h'],
    ['gl/glut.h','GL/glut.h'], ['gl/Glut.h','GL/glut.h'], ['gl/GLUT.h','GL/glut.h'],
    ['gl/freeglut.h','GL/freeglut.h'], ['gl/FreeGLUT.h','GL/freeglut.h'], ['gl/Freeglut.h','GL/freeglut.h'], ['gl/freeglut_ext.h','GL/freeglut.h'],
    ['gl/orbit.h','GL/orbit.h'],
    ['OpenGL/gl.h','GL/gl.h'], ['OpenGL/glu.h','GL/glu.h'],
    ['GLUT/glut.h','GL/glut.h'],
    ['glut.h','GL/glut.h'], ['freeglut.h','GL/freeglut.h']
  ].map(([alias,target])=>({path:compatibilityDirectory+'/'+alias,content:`#include <${target}>\n`}))
];

// --- Compiled Artifact Cache (In-Memory LRU + Persistent IndexedDB) ---
const CACHE_VERSION = 'gllab-build-cache-v2';
const IDB_NAME = 'gllab-build-cache-v1';
const IDB_VERSION = 2;
const IDB_STORE = 'artifacts';
const IDB_META_STORE = 'meta';
const MAX_MEM_ENTRIES = 20;
const MAX_MEM_BYTES = 24 * 1024 * 1024;
const MAX_IDB_ENTRIES = 30;
const MAX_IDB_BYTES = 50 * 1024 * 1024;
const memoryCache = new Map();
let memoryCacheBytes = 0;
let idbPromise = null;
let idbWriteQueue = Promise.resolve();

function cloneFiles(files) {
  return files.map(file => ({
    path: file.path,
    bytes: file.bytes instanceof Uint8Array ? file.bytes.slice() : new Uint8Array(file.bytes).slice()
  }));
}

function filesByteLength(files) {
  let total = 0;
  for (const file of files) total += file.bytes?.byteLength ?? file.bytes?.length ?? 0;
  return total;
}

async function computeCacheKey(language, source, flags) {
  const payload = JSON.stringify([CACHE_VERSION, language, source, flags]);
  const bytes = new TextEncoder().encode(payload);
  if (globalThis.crypto?.subtle?.digest) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    const arr = new Uint8Array(hashBuffer);
    let hex = '';
    for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
    return hex;
  }
  // Fallback deterministic 64-bit hash when crypto.subtle is unavailable
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b) >>> 0;
  }
  return `fb-${bytes.length.toString(16)}-${h1.toString(16)}-${h2.toString(16)}`;
}

function putMemoryCache(key, entry) {
  const sizeBytes = entry.sizeBytes ?? filesByteLength(entry.files);
  if (sizeBytes > MAX_MEM_BYTES) return;
  const existing = memoryCache.get(key);
  if (existing) {
    memoryCacheBytes -= existing.sizeBytes || 0;
    memoryCache.delete(key);
  }
  const stored = { ...entry, sizeBytes };
  memoryCache.set(key, stored);
  memoryCacheBytes += sizeBytes;
  while (memoryCache.size > MAX_MEM_ENTRIES || memoryCacheBytes > MAX_MEM_BYTES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    const victim = memoryCache.get(oldestKey);
    memoryCache.delete(oldestKey);
    memoryCacheBytes = Math.max(0, memoryCacheBytes - (victim?.sizeBytes || 0));
  }
}

function getMemoryCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry;
}

function openCacheDb() {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  const pendingOpen = new Promise(resolve => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      // A previous release can hold v1 open indefinitely. Reuse the same
      // pending upgrade, since another open request queued behind it will
      // never receive a blocked event. Builds can continue in memory.
      let bypassed = false;
      const bypass = () => {
        bypassed = true;
        resolve(null);
      };
      const timeout = setTimeout(bypass, 1500);
      req.onblocked = bypass;
      req.onupgradeneeded = event => {
        const db = req.result;
        const tx = req.transaction;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        }
        const metaStore = db.objectStoreNames.contains(IDB_META_STORE)
          ? tx.objectStore(IDB_META_STORE)
          : db.createObjectStore(IDB_META_STORE, { keyPath: 'key' });
        if (!metaStore.indexNames.contains('updatedAt')) {
          metaStore.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        // One-time v1 -> v2 migration: backfill lightweight metadata via streaming cursor.
        if (event.oldVersion > 0 && event.oldVersion < 2 && db.objectStoreNames.contains(IDB_STORE)) {
          const cursorReq = tx.objectStore(IDB_STORE).openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const item = cursor.value;
            if (item && typeof item.key === 'string') {
              const sizeBytes = Number.isFinite(item.sizeBytes)
                ? item.sizeBytes
                : filesByteLength(Array.isArray(item.files) ? item.files : []);
              metaStore.put({
                key: item.key,
                sizeBytes,
                updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0
              });
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => {
        clearTimeout(timeout);
        const db = req.result;
        const connection = bypassed ? Promise.resolve(db) : pendingOpen;
        idbPromise = connection;
        const clearOnClose = () => {
          if (idbPromise === connection) idbPromise = null;
        };
        db.onversionchange = () => {
          try { db.close(); } catch {}
          clearOnClose();
        };
        db.onclose = clearOnClose;
        resolve(db);
      };
      req.onerror = () => {
        clearTimeout(timeout);
        if (idbPromise === pendingOpen) idbPromise = null;
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
  idbPromise = pendingOpen;
  return pendingOpen;
}

function touchIdbMeta(db, key, sizeBytes) {
  if (!db || !db.objectStoreNames.contains(IDB_META_STORE)) return;
  try {
    const tx = db.transaction(IDB_META_STORE, 'readwrite');
    tx.objectStore(IDB_META_STORE).put({ key, sizeBytes, updatedAt: Date.now() });
  } catch {}
}

async function getIdbCache(key) {
  const db = await openCacheDb();
  if (!db) return null;
  const record = await new Promise(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (record && Array.isArray(record.files) && record.files.length >= 2) {
    const sizeBytes = Number.isFinite(record.sizeBytes) ? record.sizeBytes : filesByteLength(record.files);
    touchIdbMeta(db, key, sizeBytes);
  }
  return record;
}

async function writeAndPruneIdbCache(key, entry) {
  const sizeBytes = entry.sizeBytes ?? filesByteLength(entry.files);
  if (sizeBytes > MAX_IDB_BYTES) return;
  const db = await openCacheDb();
  if (!db) return;
  try {
    const updatedAt = Date.now();
    const record = {
      key,
      files: entry.files,
      diagnostics: entry.diagnostics,
      command: entry.command,
      engine: entry.engine,
      sizeBytes,
      updatedAt
    };
    const hasMeta = db.objectStoreNames.contains(IDB_META_STORE);
    await new Promise(resolve => {
      const stores = hasMeta ? [IDB_STORE, IDB_META_STORE] : [IDB_STORE];
      const tx = db.transaction(stores, 'readwrite');
      const artifactStore = tx.objectStore(IDB_STORE);
      artifactStore.put(record);
      if (hasMeta) {
        const metaStore = tx.objectStore(IDB_META_STORE);
        metaStore.put({ key, sizeBytes, updatedAt });
        // Read ONLY lightweight metadata records (~80 B each), never Wasm artifacts!
        const metaReq = metaStore.getAll();
        metaReq.onsuccess = () => {
          const all = metaReq.result || [];
          let totalBytes = 0;
          for (let i = 0; i < all.length; i++) totalBytes += all[i].sizeBytes || 0;
          if (all.length > MAX_IDB_ENTRIES || totalBytes > MAX_IDB_BYTES) {
            all.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
            let remaining = all.length;
            for (let i = 0; i < all.length; i++) {
              if (remaining <= MAX_IDB_ENTRIES && totalBytes <= MAX_IDB_BYTES) break;
              const item = all[i];
              if (item.key === key) continue;
              artifactStore.delete(item.key);
              metaStore.delete(item.key);
              totalBytes -= (item.sizeBytes || 0);
              remaining--;
            }
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
}

function putIdbCache(key, entry) {
  idbWriteQueue = idbWriteQueue
    .then(() => writeAndPruneIdbCache(key, entry))
    .catch(() => {});
  return idbWriteQueue;
}

// Check the JS/Wasm boundary, since BigInt alone doesn't guarantee i64 support.
function supportsNativeI64() {
  try {
    if (typeof BigInt64Array !== 'function' || typeof BigUint64Array !== 'function') return false;
    const value = BigInt(1);
    return new WebAssembly.Global({value:'i64'},value).value === value;
  } catch { return false; }
}

/** Compile the editor's original source with the browser Emscripten toolchain. */
export class Compiler {
  constructor({nativeI64=true}={}) {
    this.nativeI64=nativeI64 && supportsNativeI64();
    this.ready=false; this.initializing=null; this.onProgress=()=>{};
    this.graphicsInstalled=false; this.graphicsInstalling=null;
    this.lifetime=new AbortController();
    this.client=createCompiler({
      onLog:(text,stream)=>{
        if(stream==='status')this.onProgress(text);
      },
      onReset:()=>{
        this.ready=false;this.initializing=null;
        this.graphicsInstalled=false;this.graphicsInstalling=null;
      }
    });
  }
  async init(onProgress=()=>{}) {
    this.onProgress=onProgress;
    if(this.ready)return this;
    if(!this.initializing) {
      const task=this.client.initialize().then(async info=>{
        if(this.initializing!==task)throw new Error('Compilation stopped.');
        await this.client.writeFiles(compatibilityHeaders);
        if(this.initializing===task){this.ready=true;this.info=info;}
        return this;
      }).finally(()=>{if(this.initializing===task)this.initializing=null;});
      this.initializing=task;
    }
    return this.initializing;
  }
  async ensureGraphics(signal=this.lifetime.signal) {
    if(this.graphicsInstalled)return;
    if(!this.graphicsInstalling) {
      const task=(async()=>{
        await installGL4ES(this.client,{signal,onProgress:text=>this.onProgress(text)});
        await installLegacyGL(this.client,{signal,onProgress:text=>this.onProgress(text)});
        signal.throwIfAborted();
        if(this.graphicsInstalling===task)this.graphicsInstalled=true;
      })().finally(()=>{if(this.graphicsInstalling===task)this.graphicsInstalling=null;});
      this.graphicsInstalling=task;
    }
    return this.graphicsInstalling;
  }
  async prewarm({graphics=true}={}) {
    const signal=this.lifetime.signal;
    if(signal.aborted)return false;
    try {
      await this.init(this.onProgress);
      if(signal.aborted)return false;
      if(graphics)await this.ensureGraphics(signal);
      return !signal.aborted;
    } catch {
      return false;
    }
  }
  async prewarmGraphics() {
    return this.prewarm({graphics:true});
  }
  async compile(source,{language='cpp',args=[],readStarter,rebuild=false}={}) {
    if(typeof source!=='string')throw new Error('Source must be text.');
    if(!['c','cpp'].includes(language))throw new Error('Language must be C or C++.');
    if(!Array.isArray(args)||args.some(arg=>typeof arg!=='string'))throw new Error('Compiler arguments must be strings.');
    const started=performance.now();
    const signal=this.lifetime.signal;
    signal.throwIfAborted();

    const graphics=/#\s*include\s*[<"](?:(?:GL|GLFW|GLUT|OpenGL)\/|gl4es|(?:free)?glut(?:_ext)?\.h[>"])|\b(?:glut|glfw|glBegin|initialize_gl4es)\w*\s*\(/i.test(source);
    // em++ must enable catching during both compilation and linking. The pinned
    // SDK ships the JS exception libraries; C keeps its existing configuration.
    // Let the SDK skip splitting i64 into pairs of JS numbers for normal GL
    // programs. Preserve the original ABI for custom JS hooks and build options.
    const nativeI64=this.nativeI64 && graphics && !args.length &&
      !/\b(?:EM_(?:ASM\w*|JS|ASYNC_JS)|emscripten_asm_const\w*|EMSCRIPTEN_KEEPALIVE)\b/.test(source);
    const flags=['-O0',...(language==='cpp'?['-fexceptions']:[]),
      ...(nativeI64?['-sWASM_BIGINT=1']:[]),...args,'-I'+compatibilityDirectory,
      ...(graphics?[...gl4esLinkArguments,...legacyGLLinkArguments]:[]),...runtimeArgs];

    // Check compiled artifact cache (in-memory LRU -> persistent IndexedDB) before running Emscripten!
    const cacheKey=await computeCacheKey(language,source,flags);
    signal.throwIfAborted();

    let cached=rebuild?null:getMemoryCache(cacheKey);
    let cacheHitSource=cached?'memory':null;
    if(!rebuild&&!cached) {
      const idbRecord=await getIdbCache(cacheKey);
      signal.throwIfAborted();
      if(idbRecord&&Array.isArray(idbRecord.files)&&idbRecord.files.length>=2) {
        cached={
          files:cloneFiles(idbRecord.files),
          diagnostics:idbRecord.diagnostics||'',
          command:idbRecord.command||[],
          engine:idbRecord.engine||'Emscripten/GL4ES'
        };
        putMemoryCache(cacheKey,cached);
        cacheHitSource='indexeddb';
      }
    }
    if (!rebuild && !cached && !args.length && readStarter && cacheKey.length === 64) {
      // The editor can supply a shipped build of an unchanged starter. A
      // miss, offline fetch failure or integrity error falls through to Clang.
      const files = await readStarter(cacheKey, signal);
      signal.throwIfAborted();
      if (files) {
        cached = {files, diagnostics:'', command:[], engine:'Emscripten/GL4ES'};
        putMemoryCache(cacheKey, cached);
        putIdbCache(cacheKey, cached);
        cacheHitSource = 'starter';
      }
    }
    if(cached) {
      const artifact={files:cloneFiles(cached.files),exportName:'GLLabModule',engine:cached.engine};
      return {
        artifact,wasm:artifact,diagnostics:cached.diagnostics,
        elapsedMs:performance.now()-started,command:cached.command,
        engine:artifact.engine,stats:{cacheHit:cacheHitSource}
      };
    }

    await this.init(this.onProgress);
    signal.throwIfAborted();
    if(graphics&&!this.graphicsInstalled) {
      await this.ensureGraphics(signal);
      signal.throwIfAborted();
    }
    const result=await this.client.compile({source,language,args:flags,basename:'visitor'});
    const diagnostics=[...result.stdout,...result.stderr].join('\n');
    if(result.exitCode!==0) {
      const error=new Error(diagnostics||'Emscripten compilation failed.');
      error.diagnostics=diagnostics;error.compilerMessage='Emscripten compilation failed.';
      error.command=result.command;throw error;
    }
    if(!result.files.some(file=>file.path==='visitor.js')||!result.files.some(file=>file.path==='visitor.wasm'))throw new Error('Emscripten did not emit the program JavaScript and WebAssembly.');

    // Store successful build in memory LRU + persistent IndexedDB (with fresh cloned buffers)
    const entry={
      files:cloneFiles(result.files),
      diagnostics,
      command:result.command,
      engine:'Emscripten/GL4ES'
    };
    putMemoryCache(cacheKey,entry);
    putIdbCache(cacheKey,entry);

    const artifact={files:result.files,exportName:'GLLabModule',engine:'Emscripten/GL4ES'};
    return {artifact,wasm:artifact,diagnostics,elapsedMs:performance.now()-started,command:result.command,engine:artifact.engine,stats:result.stats,cacheKey};
  }
  stop() {
    this.lifetime.abort();this.lifetime=new AbortController();
    this.client.cancel();this.ready=false;this.initializing=null;this.graphicsInstalled=false;this.graphicsInstalling=null;
  }
}
