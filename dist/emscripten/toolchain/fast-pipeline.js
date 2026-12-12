/* Direct fast-path Emscripten compile pipeline for GL Lab.
 * After a single full em++/emcc compile records the exact tool argv recipe and
 * base settings for a (language, flags, basename) signature, subsequent edit-compiles
 * execute: clang(+PCH) -> wasm-ld -> wasm-emscripten-finalize -> native V8 compiler.js
 * -> JS glue assembly -> llvm-objcopy directly in-worker, completely bypassing
 * Python em++.py startup, version probes, and llvm-nm archive scans.
 * Any unexpected condition transparently falls back to full em++/emcc. */
(function () {
  'use strict';

  const textDecoder = new TextDecoder('utf-8');
  const recipes = new Map();
  const MAX_RECIPES = 16;
  const RECIPE_IDB_NAME = 'gllab-fast-recipes-v1';
  const RECIPE_IDB_STORE = 'recipes';
  const RECIPE_SCHEMA_VERSION = 1;
  const MAX_PERSISTED_RECIPES = 12;
  let recipeDbPromise = null;
  let recipeWriteQueue = Promise.resolve();

  // =========================================================================
  // 1. Minimal WebAssembly binary reader matching Emscripten extract_metadata.py
  // =========================================================================

  const ExternKind = { FUNC: 0, TABLE: 1, MEMORY: 2, GLOBAL: 3, TAG: 4 };
  const ValType = { I32: 0x7f, I64: 0x7e, F32: 0x7d, F64: 0x7c };

  class WasmReader {
    constructor(bytes) {
      this.bytes = bytes;
      this.pos = 0;
      this.len = bytes.byteLength;
    }
    readByte() {
      return this.bytes[this.pos++];
    }
    readUleb() {
      let result = 0;
      let shift = 0;
      for (;;) {
        const b = this.bytes[this.pos++];
        result |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) return result >>> 0;
        shift += 7;
      }
    }
    readSleb32() {
      let result = 0;
      let shift = 0;
      let b;
      do {
        b = this.bytes[this.pos++];
        result |= (b & 0x7f) << shift;
        shift += 7;
      } while (b & 0x80);
      if (shift < 32 && (b & 0x40)) result |= (~0 << shift);
      return result;
    }
    readSleb64AsNumber() {
      let result = 0n;
      let shift = 0n;
      let b;
      do {
        b = this.bytes[this.pos++];
        result |= BigInt(b & 0x7f) << shift;
        shift += 7n;
      } while (b & 0x80);
      if (b & 0x40) result |= (~0n << shift);
      return Number(result);
    }
    readString() {
      const n = this.readUleb();
      const s = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + n));
      this.pos += n;
      return s;
    }
    skipLimits() {
      const flags = this.readByte();
      this.readUleb(); // min
      if (flags & 1) this.readUleb(); // max
    }
    readConstExpr() {
      const op = this.readByte();
      let val = 0;
      if (op === 0x41) { // i32.const
        val = this.readSleb32();
      } else if (op === 0x42) { // i64.const
        val = this.readSleb64AsNumber();
      } else if (op === 0x43) { // f32.const
        this.pos += 4;
      } else if (op === 0x44) { // f64.const
        this.pos += 8;
      } else if (op === 0x23) { // global.get
        this.readUleb();
        val = 0;
      } else if (op === 0xd0) { // ref.null
        this.readByte();
      } else if (op === 0xd2) { // ref.func
        this.readUleb();
      } else {
        throw new Error('Unsupported const expr opcode: 0x' + op.toString(16));
      }
      const end = this.readByte();
      if (end !== 0x0b) {
        throw new Error('Expected END (0x0b) in const expr, got 0x' + end.toString(16));
      }
      return val;
    }
  }

  function parseWasmModule(bytes, { onlyImportsExports = false } = {}) {
    if (bytes.byteLength < 8 ||
        bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
      throw new Error('Invalid WebAssembly magic header');
    }
    const r = new WasmReader(bytes);
    r.pos = 8;

    const types = [];
    const imports = [];
    const definedFuncTypes = [];
    const definedGlobals = [];
    const exportsList = [];
    const codeBodies = [];
    const segments = [];
    const features = [];
    let startFunc = null;
    let importedFuncCount = 0;
    let importedGlobalCount = 0;

    while (r.pos < r.len) {
      const sectionId = r.readByte();
      const sectionSize = r.readUleb();
      const sectionEnd = r.pos + sectionSize;

      if (sectionId === 0 && !onlyImportsExports) {
        const name = r.readString();
        if (name === 'target_features') {
          const count = r.readUleb();
          for (let i = 0; i < count; i++) {
            const prefix = String.fromCharCode(r.readByte());
            const feat = r.readString();
            features.push([prefix, feat]);
          }
        }
      } else if (sectionId === 1 && !onlyImportsExports) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const form = r.readByte(); // 0x60
          if (form !== 0x60) throw new Error('Unsupported type form: ' + form);
          const pCount = r.readUleb();
          const params = [];
          for (let j = 0; j < pCount; j++) params.push(r.readByte());
          const rCount = r.readUleb();
          const returns = [];
          for (let j = 0; j < rCount; j++) returns.push(r.readByte());
          types.push({ params, returns });
        }
      } else if (sectionId === 2) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const mod = r.readString();
          const field = r.readString();
          const kind = r.readByte();
          let typeIdx = -1;
          if (kind === ExternKind.FUNC) {
            typeIdx = r.readUleb();
            importedFuncCount++;
          } else if (kind === ExternKind.TABLE) {
            r.readByte(); // elemType
            r.skipLimits();
          } else if (kind === ExternKind.MEMORY) {
            r.skipLimits();
          } else if (kind === ExternKind.GLOBAL) {
            r.readByte(); // valType
            r.readByte(); // mut
            importedGlobalCount++;
          } else if (kind === ExternKind.TAG) {
            r.readByte(); // attribute
            typeIdx = r.readUleb();
          } else {
            throw new Error('Unknown import kind: ' + kind);
          }
          imports.push({ module: mod, field, kind, typeIdx });
        }
      } else if (sectionId === 3 && !onlyImportsExports) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) definedFuncTypes.push(r.readUleb());
      } else if (sectionId === 6 && !onlyImportsExports) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const valType = r.readByte();
          const mut = r.readByte();
          const value = r.readConstExpr();
          definedGlobals.push({ valType, mut, value });
        }
      } else if (sectionId === 7) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const name = r.readString();
          const kind = r.readByte();
          const index = r.readUleb();
          exportsList.push({ name, kind, index });
        }
      } else if (sectionId === 8 && !onlyImportsExports) {
        startFunc = r.readUleb();
      } else if (sectionId === 10 && !onlyImportsExports) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const bodySize = r.readUleb();
          const offset = r.pos;
          codeBodies.push({ offset, size: bodySize });
          r.pos += bodySize;
        }
      } else if (sectionId === 11 && !onlyImportsExports) {
        const count = r.readUleb();
        for (let i = 0; i < count; i++) {
          const mode = r.readUleb();
          if (mode === 0) {
            const addr = r.readConstExpr();
            const size = r.readUleb();
            segments.push({ active: true, addr, offset: r.pos, size });
            r.pos += size;
          } else if (mode === 1) {
            const size = r.readUleb();
            segments.push({ active: false, addr: -1, offset: r.pos, size });
            r.pos += size;
          } else if (mode === 2) {
            r.readUleb(); // memidx
            const addr = r.readConstExpr();
            const size = r.readUleb();
            segments.push({ active: true, addr, offset: r.pos, size });
            r.pos += size;
          } else {
            throw new Error('Unsupported data segment mode: ' + mode);
          }
        }
      }

      r.pos = sectionEnd;
    }

    return {
      bytes, types, imports, definedFuncTypes, definedGlobals,
      exports: exportsList, codeBodies, segments, features,
      startFunc, importedFuncCount, importedGlobalCount
    };
  }

  function getGlobalValue(mod, globalIndex) {
    if (globalIndex < mod.importedGlobalCount) return 0;
    return mod.definedGlobals[globalIndex - mod.importedGlobalCount].value;
  }

  function getFunctionType(mod, funcIndex) {
    if (funcIndex < mod.importedFuncCount) {
      let seen = 0;
      for (let i = 0; i < mod.imports.length; i++) {
        if (mod.imports[i].kind === ExternKind.FUNC) {
          if (seen === funcIndex) return mod.types[mod.imports[i].typeIdx];
          seen++;
        }
      }
    }
    return mod.types[mod.definedFuncTypes[funcIndex - mod.importedFuncCount]];
  }

  function isOrigMainWrapper(mod, funcIndex) {
    if (funcIndex < mod.importedFuncCount) return false;
    const body = mod.codeBodies[funcIndex - mod.importedFuncCount];
    if (!body) return false;
    const r = new WasmReader(mod.bytes);
    r.pos = body.offset;
    const end = body.offset + body.size;
    // Skip locals header
    let numLocalDecls = r.readUleb();
    while (numLocalDecls--) {
      r.readUleb(); // count
      r.readByte(); // valtype
    }
    let lastOp = -1;
    while (r.pos < end) {
      lastOp = r.readByte();
      if (lastOp === 0x10) { // CALL
        const callee = r.readUleb();
        const calleeType = getFunctionType(mod, callee);
        if (!calleeType || calleeType.params.length !== 0) return false;
      } else if (lastOp === 0x20 || lastOp === 0x21) { // LOCAL_GET, LOCAL_SET
        r.readUleb();
      } else if (lastOp === 0x0b || lastOp === 0x0f) { // END, RETURN
        // ok
      } else {
        return false;
      }
    }
    return lastOp === 0x0b;
  }

  function findSegmentWithAddress(mod, address) {
    for (let i = 0; i < mod.segments.length; i++) {
      const seg = mod.segments[i];
      if (!seg.active) continue;
      if (address >= seg.addr && address < seg.addr + seg.size) {
        return { seg, offset: address - seg.addr };
      }
    }
    // Passive segments (only used with pthreads/bulk-memory init) -> trigger safe fallback
    throw new Error('Data segment not found for address ' + address);
  }

  function dataToString(subarray) {
    return textDecoder.decode(subarray).replace(/\\\\/g, '\\');
  }

  function getStringAt(mod, address) {
    const { seg, offset } = findSegmentWithAddress(mod, address);
    const data = mod.bytes.subarray(seg.offset, seg.offset + seg.size);
    let end = offset;
    while (end < data.length && data[end] !== 0) end++;
    return dataToString(data.subarray(offset, end));
  }

  function getSectionStrings(mod, exportMap, sectionName) {
    const startExp = exportMap.get('__start_' + sectionName);
    const stopExp = exportMap.get('__stop_' + sectionName);
    if (!startExp || !stopExp) return {};
    const startAddr = getGlobalValue(mod, startExp.index);
    const endAddr = getGlobalValue(mod, stopExp.index);
    if (endAddr <= startAddr) return {};
    const { seg, offset: segOffset } = findSegmentWithAddress(mod, startAddr);
    const data = mod.bytes.subarray(seg.offset, seg.offset + seg.size);
    const result = {};
    let strStart = segOffset;
    const end = segOffset + (endAddr - startAddr);
    while (strStart < end) {
      let strEnd = strStart;
      while (strEnd < data.length && data[strEnd] !== 0) strEnd++;
      result[String(startAddr - segOffset + strStart)] = dataToString(data.subarray(strStart, strEnd));
      strStart = strEnd + 1;
    }
    return result;
  }

  function extractMetadata(wasmBytes) {
    const mod = parseWasmModule(wasmBytes);
    const exportMap = new Map();
    for (const e of mod.exports) exportMap.set(e.name, e);

    const emJsFuncs = {};
    const emJsFuncTypes = {};
    for (const e of mod.exports) {
      if (e.kind === ExternKind.GLOBAL && e.name.startsWith('__em_js__')) {
        const name = e.name.slice('__em_js__'.length);
        const addr = getGlobalValue(mod, e.index);
        emJsFuncs[name] = getStringAt(mod, addr);
      }
    }

    const importNames = [];
    const invokeFuncs = [];
    for (const imp of mod.imports) {
      if (imp.kind === ExternKind.FUNC) {
        if (imp.field.startsWith('invoke_')) {
          invokeFuncs.push(imp.field);
        } else if (imp.field in emJsFuncs) {
          emJsFuncTypes[imp.field] = mod.types[imp.typeIdx];
        } else {
          importNames.push(imp.field);
        }
      } else if (imp.kind === ExternKind.GLOBAL || imp.kind === ExternKind.TAG) {
        importNames.push(imp.field);
      }
    }

    const features = mod.features
      .filter(([prefix]) => prefix === '+')
      .map(([, name]) => {
        let f = '--enable-' + name;
        f = f.replace('--enable-atomics', '--enable-threads');
        f = f.replace('--enable-simd128', '--enable-simd');
        f = f.replace('--enable-nontrapping-fptoint', '--enable-nontrapping-float-to-int');
        return f;
      });

    const exports = mod.exports
      .filter(e => e.kind === ExternKind.FUNC || e.kind === ExternKind.TAG)
      .map(e => e.name);

    const asmConsts = getSectionStrings(mod, exportMap, 'em_asm');
    const jsDepsObj = getSectionStrings(mod, exportMap, 'em_lib_deps');
    const jsDeps = Object.values(jsDepsObj).filter(Boolean);

    const mainExp = exportMap.get('main') || exportMap.get('__main_argc_argv');
    let mainReadsParams = false;
    if (mainExp && mainExp.kind === ExternKind.FUNC) {
      mainReadsParams = !isOrigMainWrapper(mod, mainExp.index);
    }

    const internalStartStop = new Set([
      '__start_em_asm', '__stop_em_asm',
      '__start_em_lib_deps', '__stop_em_lib_deps',
      '__em_lib_deps'
    ]);
    const namedGlobals = {};
    for (const e of mod.exports) {
      if (e.kind === ExternKind.GLOBAL) {
        if (internalStartStop.has(e.name) || e.name.startsWith('__em_js__') || e.name.startsWith('__em_lib_deps')) {
          continue;
        }
        namedGlobals[e.name] = String(getGlobalValue(mod, e.index));
      }
    }

    return {
      imports: importNames,
      exports,
      asmConsts,
      jsDeps,
      emJsFuncs,
      emJsFuncTypes,
      features,
      invokeFuncs,
      mainReadsParams,
      namedGlobals
    };
  }

  function updateMetadata(postFinalizeBytes, metadata) {
    const mod = parseWasmModule(postFinalizeBytes, { onlyImportsExports: true });
    const emJsSet = new Set(Object.keys(metadata.emJsFuncs));
    const imports = [];
    const invokeFuncs = [];
    for (const imp of mod.imports) {
      if (imp.kind === ExternKind.FUNC) {
        if (imp.field.startsWith('invoke_')) {
          invokeFuncs.push(imp.field);
        } else if (!emJsSet.has(imp.field)) {
          imports.push(imp.field);
        }
      } else if (imp.kind === ExternKind.GLOBAL || imp.kind === ExternKind.TAG) {
        imports.push(imp.field);
      }
    }
    metadata.imports = imports;
    metadata.invokeFuncs = invokeFuncs;
    metadata.exports = mod.exports
      .filter(e => e.kind === ExternKind.FUNC || e.kind === ExternKind.TAG)
      .map(e => e.name);
  }

  // =========================================================================
  // 2. Exact JS glue generator matching emscripten.py + js_manipulation.py
  // =========================================================================

  function toNiceIdent(ident) {
    return ident.replace(/%/g, '$').replace(/@/g, '_').replace(/\./g, '_');
  }

  function treatAsUserFunction(name, wasmSystemExports) {
    if (name.startsWith('dynCall_')) return false;
    if (wasmSystemExports.has(name)) return false;
    return true;
  }

  function asmjsMangle(name, wasmSystemExports) {
    if (name === '__main_argc_argv') name = 'main';
    if (treatAsUserFunction(name, wasmSystemExports)) return '_' + name;
    return name;
  }

  function legalizeSig(sig, wasmBigint) {
    if (wasmBigint) return sig;
    const legal = [sig[0] === 'j' ? 'i' : sig[0]];
    for (let i = 1; i < sig.length; i++) {
      if (sig[i] !== 'j') legal.push(sig[i]);
      else legal.push('i', 'i');
    }
    return legal.join('');
  }

  function makeDynCall(sig, args, settings) {
    const isLegal = settings.WASM_BIGINT || sig === legalizeSig(sig, false);
    if (settings.DYNCALLS || !isLegal) {
      return `dynCall_${sig}(${args.join(',')})`;
    }
    return `getWasmTableEntry(${args[0]})(${args.slice(1).join(',')})`;
  }

  function makeInvoke(sig, settings) {
    const legalSig = legalizeSig(sig, settings.WASM_BIGINT);
    const args = ['index'];
    for (let i = 1; i < legalSig.length; i++) args.push('a' + i);
    const ret = sig[0] !== 'v' ? 'return ' : '';
    const exceptionalRet = legalSig[0] === 'j' ? '\n    return 0n;' : '';
    const body = `${ret}${makeDynCall(sig, args, settings)};`;
    return (
`function invoke_${sig}(${args.join(',')}) {
  var sp = stackSave();
  try {
    ${body}
  } catch(e) {
    stackRestore(sp);
    if (e !== e+0) throw e;
    _setThrew(1, 0);${exceptionalRet}
  }
}`
    );
  }

  function parenthesesMatch(body, openIdx, closeIdx) {
    if (closeIdx < 0) closeIdx += body.length;
    let count = 1;
    for (let i = openIdx + 1; i <= closeIdx; i++) {
      if (body[i] === body[openIdx]) count++;
      else if (body[i] === body[closeIdx]) {
        count--;
        if (count <= 0) return i === closeIdx;
      }
    }
    return false;
  }

  function trimAsmConstBody(body) {
    body = body.trim();
    let orig = null;
    while (orig !== body) {
      orig = body;
      if (body.length > 1 && body[0] === '"' && body[body.length - 1] === '"') {
        body = body.slice(1, -1).replace(/\\"/g, '"').trim();
      }
      if (body.length > 1 && body[0] === '{' && body[body.length - 1] === '}' && parenthesesMatch(body, 0, -1)) {
        body = body.slice(1, -1).trim();
      }
      if (body.length > 1 && body[0] === '(' && body[body.length - 1] === ')' && parenthesesMatch(body, 0, -1)) {
        body = body.slice(1, -1).trim();
      }
    }
    return body;
  }

  function createAsmConsts(metadata) {
    const entries = [];
    for (const [addr, raw] of Object.entries(metadata.asmConsts)) {
      const body = trimAsmConstBody(raw);
      let arity = 0;
      for (let i = 0; i < 16; i++) {
        if (raw.includes('$' + i)) arity = i + 1;
      }
      const args = [];
      for (let i = 0; i < arity; i++) args.push('$' + i);
      const argList = args.join(', ');
      const func = body.includes('arguments')
        ? `function(${argList}) { ${body} }`
        : `(${argList}) => { ${body} }`;
      entries.push([Number(addr), func]);
    }
    entries.sort((a, b) => a[0] - b[0]);
    return entries;
  }

  function createEmJs(metadata) {
    const funcs = [];
    const sep = '<::>';
    for (const [name, raw] of Object.entries(metadata.emJsFuncs)) {
      const idx = raw.indexOf(sep);
      if (idx < 0) throw new Error('Malformed EM_JS entry: ' + name);
      let args = raw.slice(0, idx).slice(1, -1);
      const body = raw.slice(idx + sep.length);
      const argList = args === 'void' || !args
        ? []
        : args.split(',').map(a => a.trim().split(/\s+/).pop().replace(/\*/g, '')).filter(Boolean);
      funcs.push(`function ${name}(${argList.join(',')}) ${body}`);
    }
    return funcs;
  }

  function buildUpdatedSettings(recipe, metadata) {
    const s = JSON.parse(JSON.stringify(recipe.baseSettings));
    const wasmSystemExports = new Set(s.WASM_SYSTEM_EXPORTS || []);

    // 1. finalize_wasm: unexpected user exports
    const expectedExports = new Set(recipe.staticExportedFunctions);
    for (const req of (s.REQUIRED_EXPORTS || [])) expectedExports.add(asmjsMangle(req, wasmSystemExports));
    const exportedFuncs = recipe.staticExportedFunctions.slice();
    for (const e of metadata.exports) {
      if (treatAsUserFunction(e, wasmSystemExports)) {
        const mangled = asmjsMangle(e, wasmSystemExports);
        if (!expectedExports.has(mangled)) exportedFuncs.push(mangled);
      }
    }
    s.EXPORTED_FUNCTIONS = exportedFuncs;

    // 2. optimize_syscalls
    if (!s.FORCE_FILESYSTEM && !s.INCLUDE_FULL_LIBRARY && !s.MAIN_MODULE) {
      if (s.FILESYSTEM === 0) {
        s.SYSCALLS_REQUIRE_FILESYSTEM = 0;
      } else {
        const limited = new Set(['__syscall_ioctl', 'fd_seek', 'fd_write', 'fd_close', 'fd_fdstat_get']);
        let allLimited = true;
        for (const d of metadata.imports) {
          if ((d.startsWith('__syscall_') || d.startsWith('fd_')) && !limited.has(d)) {
            allLimited = false;
            break;
          }
        }
        s.SYSCALLS_REQUIRE_FILESYSTEM = allLimited ? 0 : 1;
      }
    }

    // 3. DEFAULT_LIBRARY_FUNCS_TO_INCLUDE
    const exportSet = new Set(metadata.exports);
    const symSet = new Set(recipe.staticDefaultLibFuncs);
    for (const d of metadata.imports) symSet.add(toNiceIdent(d));
    for (const ex of exportSet) symSet.delete(ex);
    const defaultLibs = Array.from(symSet).sort();

    s.WASM_EXPORTS = metadata.exports.concat(Object.keys(metadata.namedGlobals));
    s.WASM_FUNCTION_EXPORTS = metadata.exports.slice();
    s.BINARYEN_FEATURES = ['--mvp-features'].concat(metadata.features);

    s.HAS_MAIN = Boolean(s.MAIN_MODULE) || Boolean(s.PROXY_TO_PTHREAD) || Boolean(s.STANDALONE_WASM) ||
      s.WASM_EXPORTS.includes('main') || s.WASM_EXPORTS.includes('__main_argc_argv');
    if (s.HAS_MAIN && !s.MINIMAL_RUNTIME) {
      defaultLibs.push('$exitJS', '$handleException');
    }

    s.MAIN_READS_PARAMS = Boolean(metadata.mainReadsParams) || Boolean(s.MAIN_MODULE);
    if (s.MAIN_READS_PARAMS && !s.STANDALONE_WASM) {
      defaultLibs.push('$allocateUTF8OnStack');
    }

    for (const deps of metadata.jsDeps) {
      for (const part of deps.split(',')) defaultLibs.push(part);
    }

    if (metadata.invokeFuncs.length > 0) {
      defaultLibs.push('$getWasmTableEntry');
    }

    s.DEFAULT_LIBRARY_FUNCS_TO_INCLUDE = defaultLibs;
    return s;
  }

  function replaceAllLiteral(str, needle, value) {
    if (!str.includes(needle)) return str;
    return str.split(needle).join(value);
  }

  function assembleEmscriptenJs(settings, metadata, compilerStdout) {
    const marker = '//FORWARDED_DATA:';
    const markerIdx = compilerStdout.indexOf(marker);
    if (markerIdx < 0) throw new Error('Missing //FORWARDED_DATA: in compiler.js output');
    const glue = compilerStdout.slice(0, markerIdx);
    const forwardedJson = JSON.parse(compilerStdout.slice(markerIdx + marker.length));

    const endFuncsMarker = '// EMSCRIPTEN_END_FUNCS';
    const endIdx = glue.indexOf(endFuncsMarker);
    if (endIdx < 0) throw new Error('Missing // EMSCRIPTEN_END_FUNCS in compiler.js output');
    let pre = glue.slice(0, endIdx);
    const post = glue.slice(endIdx + endFuncsMarker.length);

    if (settings.ASSERTIONS) {
      const incoming = new Set(settings.INCOMING_MODULE_JS_API || []);
      let checkFn = 'function checkIncomingModuleAPI() {\n';
      for (const sym of (settings.ALL_INCOMING_MODULE_JS_API || [])) {
        if (!incoming.has(sym)) checkFn += `  ignoredModuleProp('${sym}');\n`;
      }
      checkFn += '}\n';
      pre += checkFn;
    }

    // Check missing main when EXPECT_MAIN is true
    if (!settings.STANDALONE_WASM && !settings.IGNORE_MISSING_MAIN && settings.EXPECT_MAIN) {
      if (!settings.WASM_EXPORTS.includes('main') && !settings.WASM_EXPORTS.includes('__main_argc_argv')) {
        throw new Error('entry symbol not defined: main');
      }
    }

    // Static code hooks (regular runtime)
    pre = replaceAllLiteral(pre, '<<< ATINITS >>>', String(forwardedJson.ATINITS));
    if (settings.HAS_MAIN) {
      pre = replaceAllLiteral(pre, '<<< ATMAINS >>>', String(forwardedJson.ATMAINS));
    }
    if (settings.EXIT_RUNTIME) {
      pre = replaceAllLiteral(pre, '<<< ATEXITS >>>', String(forwardedJson.ATEXITS));
    }

    // Body: ASM_CONSTS + EM_JS
    const asmConstPairs = createAsmConsts(metadata).map(([k, v]) => `${k}: ${v}`);
    const asmConstMap = 'var ASM_CONSTS = {\n  ' + asmConstPairs.join(',  \n ') + '\n};\n';
    const emJsFuncs = createEmJs(metadata);
    const bodyMarker = '// === Body ===';
    pre = pre.replace(bodyMarker, bodyMarker + '\n\n' + asmConstMap + emJsFuncs.join('\n') + '\n');

    // Sending map
    const wasmSystemExports = new Set(settings.WASM_SYSTEM_EXPORTS || []);
    const sendMap = {};
    for (const name of Object.keys(metadata.emJsFuncs)) sendMap[name] = name;
    for (const name of metadata.invokeFuncs) sendMap[name] = name;
    for (const name of metadata.imports) sendMap[name] = asmjsMangle(name, wasmSystemExports);
    if (settings.IMPORTED_MEMORY) sendMap.memory = 'wasmMemory';
    const sendKeys = Object.keys(sendMap).sort();
    const sending = '{\n  ' + sendKeys.map(k => `"${k}": ${sendMap[k]}`).join(',\n  ') + '\n}';

    // Receiving wrappers
    const wrappers = [];
    const delayAssignment = Boolean(settings.WASM_ASYNC_COMPILATION) && !settings.MINIMAL_RUNTIME;
    if (settings.DECLARE_ASM_MODULE_EXPORTS) {
      for (const name of metadata.exports) {
        if (name === '__cpp_exception') continue;
        const mangled = asmjsMangle(name, wasmSystemExports);
        if (settings.ASSERTIONS && !name.startsWith('emscripten_stack_') && name !== '__trap') {
          if (delayAssignment) {
            wrappers.push(`/** @type {function(...*):?} */\nvar ${mangled} = Module["${mangled}"] = createExportWrapper("${name}");\n`);
          } else {
            wrappers.push(`/** @type {function(...*):?} */\nvar ${mangled} = Module["${mangled}"] = createExportWrapper("${name}", asm);\n`);
          }
        } else if (delayAssignment) {
          wrappers.push(`/** @type {function(...*):?} */\nvar ${mangled} = Module["${mangled}"] = function() {\n  return (${mangled} = Module["${mangled}"] = Module["asm"]["${name}"]).apply(null, arguments);\n};\n`);
        } else {
          wrappers.push(`/** @type {function(...*):?} */\nvar ${mangled} = Module["${mangled}"] = asm["${name}"]\n`);
        }
      }
    }
    let receiving = wrappers.join('\n') + '\n';

    // Named globals
    const namedGlobalLines = [];
    for (const [k, v] of Object.entries(metadata.namedGlobals)) {
      const mangled = asmjsMangle(k, wasmSystemExports);
      namedGlobalLines.push(`var ${mangled} = Module['${mangled}'] = ${parseInt(v, 10)};`);
    }
    receiving += namedGlobalLines.join('\n');

    // Invoke wrappers
    let invokeWrappers = '';
    for (const inv of metadata.invokeFuncs) {
      const sig = inv.slice('invoke_'.length);
      invokeWrappers += '\n' + makeInvoke(sig, settings) + '\n';
    }

    const modulePart =
      `var asmLibraryArg = ${sending};\n` +
      `var asm = createWasm();\n` +
      receiving +
      invokeWrappers;

    return pre + modulePart + post;
  }

  // =========================================================================
  // 3. Recipe recording during full em++/emcc runs & Direct Fast-Path runner
  // =========================================================================

  function settingsEligibleForFastPath(s) {
    if (!s || typeof s !== 'object') return false;
    if (s.SIDE_MODULE || s.MAIN_MODULE || s.RELOCATABLE) return false;
    if (s.ASYNCIFY || s.MEMORY64 || s.MINIMAL_RUNTIME || s.USE_PTHREADS) return false;
    if (s.SINGLE_FILE || s.STANDALONE_WASM || s.WASM2JS) return false;
    if (s.GENERATE_SOURCE_MAP || s.AUTODEBUG || s.SAFE_HEAP) return false;
    if (s.DYNCALLS) return false;
    if (!s.WASM) return false;
    return true;
  }

  function makeRecipeKey({ envFingerprint = '', language, options, basename }) {
    return JSON.stringify([envFingerprint, language, options, basename]);
  }

  function putRecipeInMemory(key, recipe) {
    if (recipes.has(key)) recipes.delete(key);
    recipes.set(key, recipe);
    while (recipes.size > MAX_RECIPES) {
      recipes.delete(recipes.keys().next().value);
    }
  }

  function isValidPersistedRecipe(r) {
    return Boolean(
      r &&
      Array.isArray(r.clangArgv) &&
      Array.isArray(r.ldArgv) &&
      Array.isArray(r.finalizeArgv) &&
      r.baseSettings && typeof r.baseSettings === 'object' &&
      (r.finalizeArgv.length > 0 || r.baseSettings.WASM_BIGINT) &&
      Array.isArray(r.staticDefaultLibFuncs) &&
      Array.isArray(r.staticExportedFunctions) &&
      typeof r.jsPrefix === 'string' &&
      typeof r.jsSuffix === 'string' &&
      settingsEligibleForFastPath(r.baseSettings)
    );
  }

  function openRecipeDb() {
    if (recipeDbPromise) return recipeDbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    const pendingOpen = new Promise(resolve => {
      try {
        const req = indexedDB.open(RECIPE_IDB_NAME, 1);
        // Another tab might be holding a pending IDB operation. Don't queue
        // further opens behind it or hold up an ordinary compiler build.
        let bypassed = false;
        const bypass = () => { bypassed = true; resolve(null); };
        const timeout = setTimeout(bypass, 1500);
        req.onblocked = bypass;
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(RECIPE_IDB_STORE)) {
            const store = db.createObjectStore(RECIPE_IDB_STORE, { keyPath: 'key' });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          clearTimeout(timeout);
          const db = req.result;
          const connection = bypassed ? Promise.resolve(db) : pendingOpen;
          recipeDbPromise = connection;
          const clearOnClose = () => {
            if (recipeDbPromise === connection) recipeDbPromise = null;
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
          if (recipeDbPromise === pendingOpen) recipeDbPromise = null;
          resolve(null);
        };
      } catch {
        resolve(null);
      }
    });
    recipeDbPromise = pendingOpen;
    return pendingOpen;
  }

  function persistRecipe(key, recipe) {
    recipeWriteQueue = recipeWriteQueue.then(async () => {
      const db = await openRecipeDb();
      if (!db) return;
      try {
        const updatedAt = Date.now();
        await new Promise(resolve => {
          const tx = db.transaction(RECIPE_IDB_STORE, 'readwrite');
          const store = tx.objectStore(RECIPE_IDB_STORE);
          store.put({ key, schemaVersion: RECIPE_SCHEMA_VERSION, recipe, updatedAt });
          const idxReq = store.index('updatedAt').openKeyCursor();
          const orderedKeys = [];
          idxReq.onsuccess = () => {
            const cursor = idxReq.result;
            if (cursor) {
              orderedKeys.push(cursor.primaryKey);
              cursor.continue();
            } else if (orderedKeys.length > MAX_PERSISTED_RECIPES) {
              let toDelete = orderedKeys.length - MAX_PERSISTED_RECIPES;
              for (let i = 0; i < orderedKeys.length && toDelete > 0; i++) {
                if (orderedKeys[i] === key) continue;
                store.delete(orderedKeys[i]);
                toDelete--;
              }
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {}
    }).catch(() => {});
    return recipeWriteQueue;
  }

  function getRecipe({ envFingerprint = '', language, options, basename }) {
    const key = makeRecipeKey({ envFingerprint, language, options, basename });
    return recipes.get(key) || null;
  }

  let graphicsRecipes;
  async function readGraphicsRecipes() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1800);
    try {
      const response = await fetch('./graphics-recipes.json?v=2', {signal:controller.signal});
      if (!response.ok) return [];
      const entries = await response.json();
      return Array.isArray(entries) ? entries : [];
    } catch { return []; }
    finally { clearTimeout(timeout); }
  }

  // The full compiler recorded both i64 modes for each graphics language.
  // Changed flags, headers, libraries or SDK skip the bundled settings.
  // Every source still goes through Clang, linking and module generation.
  async function bundledRecipe(key, options) {
    const miss = {recipe:null, hydrated:false};
    if (!options.includes('/working/gl4es/libGL.a')) return miss;
    graphicsRecipes ??= readGraphicsRecipes();
    const record = (await graphicsRecipes).find(entry => entry?.key === key);
    if (!record || record.schemaVersion !== RECIPE_SCHEMA_VERSION || !isValidPersistedRecipe(record.recipe)) return miss;
    putRecipeInMemory(key, record.recipe);
    persistRecipe(key, record.recipe);
    return {recipe:record.recipe, hydrated:true, bundled:true};
  }

  async function ensureRecipeLoaded({ envFingerprint = '', language, options, basename }) {
    const key = makeRecipeKey({ envFingerprint, language, options, basename });
    const existing = recipes.get(key);
    if (existing) return { recipe: existing, hydrated: false };
    const db = await openRecipeDb();
    if (!db) return bundledRecipe(key, options);
    const record = await new Promise(resolve => {
      try {
        const tx = db.transaction(RECIPE_IDB_STORE, 'readonly');
        const req = tx.objectStore(RECIPE_IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!record || record.schemaVersion !== RECIPE_SCHEMA_VERSION || !isValidPersistedRecipe(record.recipe)) {
      return bundledRecipe(key, options);
    }
    putRecipeInMemory(key, record.recipe);
    // Touch updatedAt asynchronously for LRU
    recipeWriteQueue = recipeWriteQueue.then(async () => {
      try {
        const tx = db.transaction(RECIPE_IDB_STORE, 'readwrite');
        tx.objectStore(RECIPE_IDB_STORE).put({
          key,
          schemaVersion: RECIPE_SCHEMA_VERSION,
          recipe: record.recipe,
          updatedAt: Date.now()
        });
      } catch {}
    }).catch(() => {});
    return { recipe: record.recipe, hydrated: true };
  }

  const EMSCRIPTEN_LICENSE_RE = /\/\*\*?(\s*\*?\s*@license)?(\s*\*?\s*Copyright \d+ The Emscripten Authors\s*\*?\s*SPDX-License-Identifier: MIT)+\s*\*\//g;

  function stripEmscriptenLicense(js) {
    return js.replace(EMSCRIPTEN_LICENSE_RE, '');
  }

  function createRecorder({ envFingerprint = '', language, options, basename, inputPath, wasmPath, jsPath }) {
    return {
      key: makeRecipeKey({ envFingerprint, language, options, basename }),
      inputPath,
      wasmPath,
      jsPath,
      objPath: null,
      clangArgv: null,
      ldArgv: null,
      finalizeArgv: null,
      objcopyArgv: null,
      baseSettings: null,
      preMetadata: null,
      postMetadata: null,
      recordedCompilerStdout: null,
      disqualified: false,

      onProcess(argv, fs) {
        if (this.disqualified || !Array.isArray(argv) || !argv.length) return;
        const exe = argv[0];

        // Ignore version/hello probes and llvm-nm
        if (argv.length === 2 && argv[1] === '--version') return;
        if (exe === '/usr/bin/node' && argv[1] === '-e') return;
        if (exe === '/usr/bin/llvm-nm') return;

        if ((exe === '/usr/bin/clang++' || exe === '/usr/bin/clang') && argv.includes('-c') && argv.includes(this.inputPath)) {
          if (this.clangArgv) { this.disqualified = true; return; }
          const oIdx = argv.indexOf('-o');
          if (oIdx < 0 || !argv[oIdx + 1]) { this.disqualified = true; return; }
          this.objPath = argv[oIdx + 1];
          // Strip any -include-pch we injected during recording
          const clean = [];
          for (let i = 0; i < argv.length; i++) {
            if (argv[i] === '-include-pch') { i++; continue; }
            clean.push(argv[i]);
          }
          this.clangArgv = clean.map(a => a === this.inputPath ? '__INPUT__' : a === this.objPath ? '__OBJ__' : a);
          return;
        }

        if (exe === '/usr/bin/wasm-ld') {
          if (this.ldArgv || !this.objPath) { this.disqualified = true; return; }
          // Verify no other temp /tmp/emscripten_temp_ files besides objPath!
          for (let i = 1; i < argv.length; i++) {
            const a = argv[i];
            if (a !== this.objPath && a !== this.wasmPath && a.startsWith('/tmp/emscripten_temp_')) {
              this.disqualified = true;
              return;
            }
          }
          this.ldArgv = argv.map(a => a === this.objPath ? '__OBJ__' : a === this.wasmPath ? '__WASM__' : a);
          return;
        }

        if (exe === '/usr/bin/wasm-emscripten-finalize') {
          if (this.finalizeArgv) { this.disqualified = true; return; }
          // Capture pre-finalize metadata right BEFORE wasm-emscripten-finalize modifies wasmPath!
          try {
            if (fs.exists(this.wasmPath)) {
              this.preMetadata = extractMetadata(fs.readFile(this.wasmPath, { encoding: 'binary' }));
            }
          } catch {
            this.disqualified = true;
            return;
          }
          this.finalizeArgv = argv.map(a => a === this.wasmPath ? '__WASM__' : a);
          return;
        }

        if (exe === '/usr/bin/node' && argv[1] === '/emscripten/src/compiler.js' && argv.length === 3) {
          if (this.baseSettings) { this.disqualified = true; return; }
          try {
            this.baseSettings = JSON.parse(fs.readFile(argv[2], { encoding: 'utf8' }));
            // With native i64, emcc can go straight from wasm-ld to compiler.js.
            // Only record that path when the full driver actually took it.
            if (this.ldArgv && !this.finalizeArgv && this.baseSettings.WASM_BIGINT && fs.exists(this.wasmPath)) {
              this.finalizeArgv = [];
              this.postMetadata = extractMetadata(fs.readFile(this.wasmPath, { encoding: 'binary' }));
            }
            if (this.preMetadata && fs.exists(this.wasmPath)) {
              const postMeta = JSON.parse(JSON.stringify(this.preMetadata));
              updateMetadata(fs.readFile(this.wasmPath, { encoding: 'binary' }), postMeta);
              this.postMetadata = postMeta;
            }
          } catch {
            this.disqualified = true;
          }
          return;
        }

        if (exe === '/usr/bin/llvm-objcopy') {
          if (this.objcopyArgv) { this.disqualified = true; return; }
          this.objcopyArgv = argv.map(a => a === this.wasmPath ? '__WASM__' : a);
          return;
        }

        // Any other tool (e.g. wasm-opt, acorn-optimizer, etc.) disqualifies fast-path for this flag combo.
        this.disqualified = true;
      },

      onCompilerResult(stdoutText) {
        this.recordedCompilerStdout = stdoutText;
      },

      commit(fs) {
        if (this.disqualified) return false;
        if (!this.clangArgv || !this.ldArgv || !this.finalizeArgv || !this.baseSettings || !this.postMetadata || !this.recordedCompilerStdout) {
          return false;
        }
        if (!settingsEligibleForFastPath(this.baseSettings)) return false;
        if (!this.jsPath || !fs.exists(this.jsPath)) return false;

        // Self-verify byte-for-byte against em++'s emitted visitor.js and capture MODULARIZE/license wrapper!
        const actualJs = fs.readFile(this.jsPath, { encoding: 'utf8' });
        let assembled;
        try {
          assembled = assembleEmscriptenJs(this.baseSettings, this.postMetadata, this.recordedCompilerStdout);
        } catch {
          return false;
        }

        let jsPrefix = '';
        let jsSuffix = '';
        let stripLicense = false;
        let idx = actualJs.indexOf(assembled);
        if (idx >= 0) {
          jsPrefix = actualJs.slice(0, idx);
          jsSuffix = actualJs.slice(idx + assembled.length);
        } else {
          const noLic = stripEmscriptenLicense(assembled);
          idx = actualJs.indexOf(noLic);
          if (idx >= 0) {
            stripLicense = true;
            jsPrefix = actualJs.slice(0, idx);
            jsSuffix = actualJs.slice(idx + noLic.length);
          } else {
            return false; // Did not match byte-for-byte -> do not enable fast-path for this recipe!
          }
        }

        // Recover staticDefaultLibFuncs by subtracting the dynamic symbols added during the recorded run!
        const recMeta = this.postMetadata;
        const dynamicSet = new Set();
        for (const d of recMeta.imports) dynamicSet.add(toNiceIdent(d));
        for (const deps of recMeta.jsDeps) {
          for (const part of deps.split(',')) dynamicSet.add(part);
        }
        dynamicSet.add('$exitJS');
        dynamicSet.add('$handleException');
        dynamicSet.add('$allocateUTF8OnStack');
        dynamicSet.add('$getWasmTableEntry');

        const staticDefaultLibFuncs = [];
        for (const sym of (this.baseSettings.DEFAULT_LIBRARY_FUNCS_TO_INCLUDE || [])) {
          if (!dynamicSet.has(sym) && !staticDefaultLibFuncs.includes(sym)) {
            staticDefaultLibFuncs.push(sym);
          }
        }

        // Recover staticExportedFunctions by subtracting unexpected user exports from the recorded run!
        const wasmSystemExports = new Set(this.baseSettings.WASM_SYSTEM_EXPORTS || []);
        const recUserExports = new Set(
          recMeta.exports
            .filter(e => treatAsUserFunction(e, wasmSystemExports))
            .map(e => asmjsMangle(e, wasmSystemExports))
        );
        const keepAlways = new Set(['_main', '_malloc', '_free']);
        const staticExportedFunctions = (this.baseSettings.EXPORTED_FUNCTIONS || []).filter(
          sym => keepAlways.has(sym) || !recUserExports.has(sym)
        );

        const recipe = {
          clangArgv: this.clangArgv,
          ldArgv: this.ldArgv,
          finalizeArgv: this.finalizeArgv,
          objcopyArgv: this.objcopyArgv,
          baseSettings: this.baseSettings,
          staticDefaultLibFuncs,
          staticExportedFunctions,
          jsPrefix,
          jsSuffix,
          stripLicense
        };

        putRecipeInMemory(this.key, recipe);
        persistRecipe(this.key, recipe);
        return true;
      }
    };
  }

  function execToolDirect(engine, argv, cwd = '/working') {
    const fs = engine.fileSystem;
    const exe = argv[0];
    const shim = fs.readFile(exe, { encoding: 'utf8' });
    const [toolName, ...prefix] = shim.split(';');
    const tool = engine.tools[toolName];
    if (!tool) throw new Error('Tool not found: ' + toolName);
    return tool.exec([...prefix, ...argv], { cwd, path: ['/emscripten'] });
  }

  /**
   * Attempt a direct fast-path compile using a learned recipe.
   * Returns:
   *  - { status: 'ok', exitCode: 0, stdout, stderr } on success
   *  - { status: 'compile_error', exitCode, stdout, stderr } on genuine clang/clang++ syntax/type error
   *  - null to signal caller to transparently fall back to full em++/emcc
   */
  function tryFastCompile({
    engine,
    nativeCompiler,
    pchCache,
    envFingerprint = '',
    language,
    options,
    basename,
    source,
    inputPath,
    directory,
    allowPch
  }) {
    const key = makeRecipeKey({ envFingerprint, language, options, basename });
    const recipe = recipes.get(key);
    if (!recipe) return null;
    // Promote LRU on hit
    recipes.delete(key);
    recipes.set(key, recipe);

    const fs = engine.fileSystem;
    const objPath = `${directory}/input_0.o`;
    const wasmPath = `${directory}/${basename}.wasm`;
    const jsPath = `${directory}/${basename}.js`;

    const clangArgv = recipe.clangArgv.map(a =>
      a === '__INPUT__' ? inputPath : a === '__OBJ__' ? objPath : a
    );

    // --- Step 1: clang / clang++ (with dynamic per-preamble PCH!) ---
    const timings = {};
    let t0 = performance.now();
    let clangRes = null;
    let builtPchKey = null;
    const preamble = (allowPch && pchCache) ? pchCache.extractPreamble(source) : null;
    if (preamble) {
      const tPch0 = performance.now();
      const pchInfo = pchCache.getOrBuildPch({
        fs,
        llvmTool: engine.tools['llvm-box'],
        language,
        clangArgv,
        inputPath,
        objPath,
        preambleText: preamble.preambleText,
        cwd: '/working'
      });
      timings.pchLookupMs = +(performance.now() - tPch0).toFixed(1);
      timings.pchHit = Boolean(pchInfo?.hit);
      if (pchInfo) {
        if (!pchInfo.hit) builtPchKey = pchInfo.key;
        fs.writeFile(inputPath, preamble.strippedSource);
        const pchArgv = [clangArgv[0], '-include-pch', pchInfo.pchPath, ...clangArgv.slice(1)];
        const tC0 = performance.now();
        clangRes = execToolDirect(engine, pchArgv, '/working');
        timings.clangMs = +(performance.now() - tC0).toFixed(1);
        if (clangRes.returncode !== 0 && /PCH|precompiled header|AST file|cannot be used|was compiled with|has been modified/i.test(clangRes.stderr || '')) {
          pchCache.invalidateEntry(fs, pchInfo.key, envFingerprint);
          builtPchKey = null;
          fs.writeFile(inputPath, source);
          clangRes = null;
        }
      }
    }

    if (!clangRes) {
      const tC0 = performance.now();
      clangRes = execToolDirect(engine, clangArgv, '/working');
      timings.clangMs = +(performance.now() - tC0).toFixed(1);
    }

    if (clangRes.returncode !== 0) {
      // Genuine C/C++ compile error with exact line numbers! Return immediately (~150ms)!
      return {
        status: 'compile_error',
        exitCode: clangRes.returncode,
        stdout: clangRes.stdout ? clangRes.stdout.split('\n') : [],
        stderr: clangRes.stderr ? clangRes.stderr.split('\n') : [],
        timings,
        builtPchKey
      };
    }

    const cleanupAndFallback = () => {
      try { fs.writeFile(inputPath, source); } catch {}
      try { if (fs.exists(objPath)) fs.unlink(objPath); } catch {}
      try { if (fs.exists(wasmPath)) fs.unlink(wasmPath); } catch {}
      try { if (fs.exists(jsPath)) fs.unlink(jsPath); } catch {}
      return null;
    };

    try {
      // --- Step 2: wasm-ld ---
      t0 = performance.now();
      const ldArgv = recipe.ldArgv.map(a =>
        a === '__OBJ__' ? objPath : a === '__WASM__' ? wasmPath : a
      );
      const ldRes = execToolDirect(engine, ldArgv, '/working');
      timings.ldMs = +(performance.now() - t0).toFixed(1);
      if (ldRes.returncode !== 0 || !fs.exists(wasmPath)) {
        return cleanupAndFallback(); // Fall back to full em++ (e.g. new undefined symbol / linker flag)
      }

      // --- Step 3: Extract pre-finalize metadata ---
      t0 = performance.now();
      const preWasmBytes = fs.readFile(wasmPath, { encoding: 'binary' });
      const metadata = extractMetadata(preWasmBytes);
      timings.preMetaMs = +(performance.now() - t0).toFixed(1);

      // --- Steps 4–5: replay the driver's finalizer and refresh its metadata ---
      timings.finalizeMs = timings.postMetaMs = 0;
      if (recipe.finalizeArgv.length) {
        t0 = performance.now();
        const finalizeArgv = recipe.finalizeArgv.map(a => a === '__WASM__' ? wasmPath : a);
        const finRes = execToolDirect(engine, finalizeArgv, '/working');
        timings.finalizeMs = +(performance.now() - t0).toFixed(1);
        if (finRes.returncode !== 0 || !fs.exists(wasmPath)) return cleanupAndFallback();
        t0 = performance.now();
        updateMetadata(fs.readFile(wasmPath, { encoding: 'binary' }), metadata);
        timings.postMetaMs = +(performance.now() - t0).toFixed(1);
      } else if (!recipe.baseSettings.WASM_BIGINT) {
        return cleanupAndFallback();
      }

      // --- Step 6: Native V8 compiler.js + JS glue assembly ---
      t0 = performance.now();
      const updatedSettings = buildUpdatedSettings(recipe, metadata);
      const compRes = nativeCompiler.runCompilerJS(fs, {
        scriptPath: '/emscripten/src/compiler.js',
        settingsObj: updatedSettings,
        cwd: '/emscripten/src',
        env: { EMCC_BUILD_DIR: '/working' }
      });
      timings.compilerJsMs = +(performance.now() - t0).toFixed(1);
      timings.compilerJsCached = Boolean(compRes?.cached);
      if (!compRes || compRes.returncode !== 0 || /undefined symbol/i.test(compRes.stderr || '')) {
        return cleanupAndFallback(); // Fall back to full em++ (e.g. unresolved JS library symbol)
      }

      t0 = performance.now();
      let assembledJs = assembleEmscriptenJs(updatedSettings, metadata, compRes.stdout);
      if (recipe.stripLicense) assembledJs = stripEmscriptenLicense(assembledJs);
      const finalJs = recipe.jsPrefix + assembledJs + recipe.jsSuffix;
      fs.writeFile(jsPath, finalJs);
      timings.assembleMs = +(performance.now() - t0).toFixed(1);

      // --- Step 7: llvm-objcopy (strip debug/producers sections) ---
      if (recipe.objcopyArgv) {
        t0 = performance.now();
        const objcopyArgv = recipe.objcopyArgv.map(a => a === '__WASM__' ? wasmPath : a);
        const objcopyRes = execToolDirect(engine, objcopyArgv, '/working');
        timings.objcopyMs = +(performance.now() - t0).toFixed(1);
        if (objcopyRes.returncode !== 0) return cleanupAndFallback();
      }

      // Clean up temporary .o file so collect() only sees visitor.js & visitor.wasm
      if (fs.exists(objPath)) fs.unlink(objPath);

      const outLines = clangRes.stdout ? [clangRes.stdout] : [];
      const errLines = [];
      if (clangRes.stderr) errLines.push(clangRes.stderr);
      if (compRes.stderr) errLines.push(compRes.stderr);

      return {
        status: 'ok',
        exitCode: 0,
        stdout: outLines,
        stderr: errLines,
        timings,
        builtPchKey
      };
    } catch {
      return cleanupAndFallback();
    }
  }

  function clearRecipes() {
    recipes.clear();
  }

  self.GLLabFastPipeline = {
    createRecorder,
    tryFastCompile,
    getRecipe,
    ensureRecipeLoaded,
    clearRecipes,
    extractMetadata,
    updateMetadata
  };
})();
