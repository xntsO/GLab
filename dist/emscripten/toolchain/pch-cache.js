/* Dynamic per-preamble Precompiled Header (PCH) manager for Emception clang/clang++.
 * Extracts the contiguous top #include <...> preamble of a C/C++ translation unit,
 * compiles it once into a Clang PCH under /working/pch/, and replaces the preamble
 * lines with blank lines so compiler error line numbers remain 100% identical. */
(function () {
  'use strict';

  const PCH_DIR = '/working/pch';
  const MAX_PCH_ENTRIES = 8;
  const MAX_PCH_BYTES = 48 * 1024 * 1024;
  const OPFS_PCH_DIR = 'gllab-pch-v1';
  const OPFS_PCH_INDEX = 'index.json';
  const OPFS_PCH_SCHEMA_VERSION = 1;
  const MAX_PERSISTED_PCH_ENTRIES = 6;
  const MAX_PERSISTED_PCH_BYTES = 48 * 1024 * 1024;
  const DETERMINISTIC_BASE_MS = 1735689600000; // 2025-01-01T00:00:00Z
  // Map<pchKey, { pchPath, headerPath, language, sizeBytes, headerMtimeMs, lastUsed }>
  const entries = new Map();
  let totalBytes = 0;
  let opfsWriteQueue = Promise.resolve();

  function fastHash(str) {
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = 0x9e3779b9 >>> 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i * 31), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + '_' + str.length.toString(16);
  }

  /**
   * Extract the safe top preamble of C/C++ source up to and including the last
   * contiguous `#include <...>` line before any non-preamble code.
   * Returns null if there is no eligible preamble.
   */
  function extractPreamble(source) {
    if (typeof source !== 'string' || !source) return null;
    const normalized = source.indexOf('\r') !== -1 ? source.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : source;
    const lines = normalized.split('\n');

    let inBlockComment = false;
    let inMacroContinuation = false;
    let lastIncludeLine = -1;
    let includeCount = 0;

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];

      if (inMacroContinuation) {
        if (/\b(?:__LINE__|__FILE__)\b/.test(raw)) break;
        inMacroContinuation = /\\\s*$/.test(raw);
        continue;
      }

      // Strip comments on this line while tracking multi-line /* ... */ comments.
      let code = '';
      let j = 0;
      const len = raw.length;
      while (j < len) {
        if (inBlockComment) {
          const end = raw.indexOf('*/', j);
          if (end === -1) { j = len; break; }
          inBlockComment = false;
          j = end + 2;
        } else if (raw[j] === '/' && raw[j + 1] === '/') {
          break;
        } else if (raw[j] === '/' && raw[j + 1] === '*') {
          inBlockComment = true;
          j += 2;
        } else {
          code += raw[j++];
        }
      }

      const trimmed = code.trim();
      if (!trimmed) continue;

      if (trimmed[0] !== '#') {
        // First non-preprocessor code line: stop scanning.
        break;
      }

      // Angle-bracket system/library include: safe for PCH!
      if (/^#\s*include\s*<[^>\n]+>\s*$/.test(trimmed)) {
        includeCount++;
        lastIncludeLine = i;
        continue;
      }

      // #define or #undef before an #include (e.g. #define GLFW_INCLUDE_NONE)
      if (/^#\s*(?:define|undef)\b/.test(trimmed)) {
        if (/\b(?:__LINE__|__FILE__)\b/.test(trimmed)) break;
        inMacroContinuation = /\\\s*$/.test(raw);
        continue;
      }

      // Any other preprocessor directive (#if, #ifdef, #ifndef, #error, #pragma, #include "...")
      // stops preamble extraction so conditional guards / local includes are untouched.
      break;
    }

    if (includeCount === 0 || lastIncludeLine < 0) return null;

    const preambleLines = lines.slice(0, lastIncludeLine + 1);
    const bodyLines = lines.slice(lastIncludeLine + 1);
    const preambleText = preambleLines.join('\n') + '\n';
    // Preserve exact 1-based line numbers by replacing preamble lines with empty lines!
    const strippedSource = '\n'.repeat(lastIncludeLine + 1) + bodyLines.join('\n');

    return {
      preambleText,
      strippedSource,
      includeCount,
      lineCount: lastIncludeLine + 1
    };
  }

  /**
   * Extract invariant frontend flags from a clang/clang++ argv array so the PCH
   * is built with identical target, sysroot, -std, -O, -D, -U, -I, -f flags.
   */
  function extractPchBuildFlags(clangArgv, inputPath, objPath) {
    const out = [];
    for (let i = 1; i < clangArgv.length; i++) {
      const arg = clangArgv[i];
      if (arg === '-c') continue;
      if (arg === '-o') { i++; continue; }
      if (arg === '-include-pch') { i++; continue; }
      if (arg === '-MF' || arg === '-MT' || arg === '-MQ') { i++; continue; }
      if (arg === '-MD' || arg === '-MMD' || arg === '-MP') continue;
      if (arg === '-mllvm') { i++; continue; } // backend LLVM pass flags aren't used for PCH emission
      if (arg === inputPath || arg === objPath) continue;
      out.push(arg);
    }
    return out;
  }

  function deterministicTimestampMs(str) {
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
    }
    return DETERMINISTIC_BASE_MS + ((h % 8640000) * 1000);
  }

  function setNodeTimestamp(fs, filePath, timestampMs) {
    try {
      const looked = fs.FS.lookupPath(filePath);
      if (looked?.node) looked.node.timestamp = timestampMs;
    } catch {}
  }

  function statFileSize(fs, filePath) {
    try {
      return fs.FS.stat(filePath).size || 0;
    } catch {
      return 0;
    }
  }

  function computePchKey({ clangArgv, inputPath, objPath, language, preambleText }) {
    const exe = clangArgv[0];
    const buildFlags = extractPchBuildFlags(clangArgv, inputPath, objPath);
    return fastHash(exe + '\0' + language + '\0' + buildFlags.join('\0') + '\0' + preambleText);
  }

  function computePersistKey(envFingerprint, key) {
    return fastHash(String(envFingerprint || '') + '\0' + key);
  }

  function evictIfNeeded(fs, incomingBytes = 0) {
    while (entries.size > 0 && (entries.size >= MAX_PCH_ENTRIES || totalBytes + incomingBytes > MAX_PCH_BYTES)) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, v] of entries.entries()) {
        if (v.lastUsed < oldestTime) {
          oldestTime = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = entries.get(oldestKey);
      entries.delete(oldestKey);
      totalBytes = Math.max(0, totalBytes - (victim.sizeBytes || 0));
      try { if (fs.exists(victim.pchPath)) fs.unlink(victim.pchPath); } catch {}
      try { if (fs.exists(victim.headerPath)) fs.unlink(victim.headerPath); } catch {}
    }
  }

  function getOrBuildPch({ fs, llvmTool, language, clangArgv, inputPath, objPath, preambleText, cwd }) {
    const exe = clangArgv[0];
    const buildFlags = extractPchBuildFlags(clangArgv, inputPath, objPath);
    const key = fastHash(exe + '\0' + language + '\0' + buildFlags.join('\0') + '\0' + preambleText);

    const existing = entries.get(key);
    if (existing && fs.exists(existing.pchPath)) {
      existing.lastUsed = performance.now();
      return { pchPath: existing.pchPath, key, hit: true, sizeBytes: existing.sizeBytes };
    }

    evictIfNeeded(fs, 0);
    if (!fs.exists(PCH_DIR)) fs.mkdirTree(PCH_DIR);

    const headerExt = language === 'c' ? 'h' : 'hpp';
    const headerPath = `${PCH_DIR}/p_${key}.${headerExt}`;
    const pchPath = `${PCH_DIR}/p_${key}.pch`;
    const headerMtimeMs = deterministicTimestampMs(preambleText);
    fs.writeFile(headerPath, preambleText);
    setNodeTimestamp(fs, headerPath, headerMtimeMs);

    // Read Emception's executable shim (e.g. "llvm-box;clang++" or "llvm-box")
    // so argv[0..k] matches _run_process_impl verbatim.
    const shim = fs.readFile(exe, { encoding: 'utf8' }).split(';');
    const prefix = shim.slice(1);
    const headerMode = language === 'c' ? 'c-header' : 'c++-header';
    const pchArgv = [
      ...prefix,
      exe,
      ...buildFlags,
      '-Qunused-arguments',
      '-x', headerMode,
      headerPath,
      '-o', pchPath
    ];

    const res = llvmTool.exec(pchArgv, { cwd: cwd || '/working', path: ['/emscripten'] });
    if (res.returncode !== 0 || !fs.exists(pchPath)) {
      try { if (fs.exists(headerPath)) fs.unlink(headerPath); } catch {}
      try { if (fs.exists(pchPath)) fs.unlink(pchPath); } catch {}
      return null;
    }

    const sizeBytes = statFileSize(fs, pchPath) + statFileSize(fs, headerPath);
    if (sizeBytes > MAX_PCH_BYTES) {
      // Too large to retain in MEMFS cache; clean up and let clang compile directly.
      try { if (fs.exists(headerPath)) fs.unlink(headerPath); } catch {}
      try { if (fs.exists(pchPath)) fs.unlink(pchPath); } catch {}
      return null;
    }

    evictIfNeeded(fs, sizeBytes);
    entries.set(key, { pchPath, headerPath, language, sizeBytes, headerMtimeMs, lastUsed: performance.now() });
    totalBytes += sizeBytes;
    return { pchPath, key, hit: false, sizeBytes };
  }

  // --- Bounded OPFS Persistence for Cross-Reload PCH Hydration ---

  async function getOpfsPchDir(create = false) {
    if (!self.navigator?.storage?.getDirectory) return null;
    try {
      const root = await self.navigator.storage.getDirectory();
      return await root.getDirectoryHandle(OPFS_PCH_DIR, { create });
    } catch {
      return null;
    }
  }

  async function readOpfsBytes(handle) {
    if (typeof handle.createSyncAccessHandle === 'function') {
      const access = await handle.createSyncAccessHandle();
      try {
        const size = access.getSize();
        const bytes = new Uint8Array(size);
        access.read(bytes, { at: 0 });
        return bytes;
      } finally {
        access.close();
      }
    }
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async function writeOpfsBytes(handle, bytes) {
    if (typeof handle.createSyncAccessHandle === 'function') {
      const access = await handle.createSyncAccessHandle();
      try {
        access.truncate(0);
        access.write(bytes, { at: 0 });
        access.flush();
      } finally {
        access.close();
      }
      return;
    }
    if (typeof handle.createWritable === 'function') {
      const w = await handle.createWritable();
      await w.write(bytes);
      await w.close();
    }
  }

  async function readOpfsIndex(dir) {
    try {
      const handle = await dir.getFileHandle(OPFS_PCH_INDEX, { create: false });
      const bytes = await readOpfsBytes(handle);
      const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
      if (parsed && parsed.version === OPFS_PCH_SCHEMA_VERSION && parsed.entries && typeof parsed.entries === 'object') {
        return parsed;
      }
    } catch {}
    return { version: OPFS_PCH_SCHEMA_VERSION, entries: {} };
  }

  async function writeOpfsIndex(dir, indexObj) {
    const handle = await dir.getFileHandle(OPFS_PCH_INDEX, { create: true });
    const bytes = new TextEncoder().encode(JSON.stringify(indexObj));
    await writeOpfsBytes(handle, bytes);
  }

  async function tryRestoreFromOpfs({ fs, envFingerprint, clangArgv, inputPath, objPath, language, preambleText }) {
    if (!fs || !envFingerprint || !clangArgv || !preambleText) return null;
    const key = computePchKey({ clangArgv, inputPath, objPath, language, preambleText });
    const existing = entries.get(key);
    if (existing && fs.exists(existing.pchPath)) {
      existing.lastUsed = performance.now();
      return { key, pchPath: existing.pchPath, source: 'memfs' };
    }
    const persistKey = computePersistKey(envFingerprint, key);
    const dir = await getOpfsPchDir(false);
    if (!dir) return null;
    try {
      const indexObj = await readOpfsIndex(dir);
      const meta = indexObj.entries[persistKey];
      if (!meta || !Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > MAX_PCH_BYTES) {
        return null;
      }
      const fileName = `p_${persistKey}.pch`;
      const handle = await dir.getFileHandle(fileName, { create: false });
      const pchBytes = await readOpfsBytes(handle);
      if (pchBytes.byteLength !== meta.sizeBytes) {
        return null;
      }

      if (!fs.exists(PCH_DIR)) fs.mkdirTree(PCH_DIR);
      const headerExt = language === 'c' ? 'h' : 'hpp';
      const headerPath = `${PCH_DIR}/p_${key}.${headerExt}`;
      const pchBaseName = `p_${key}.pch`;
      const pchPath = `${PCH_DIR}/${pchBaseName}`;
      const headerMtimeMs = Number.isFinite(meta.headerMtimeMs)
        ? meta.headerMtimeMs
        : deterministicTimestampMs(preambleText);

      const headerByteLen = new TextEncoder().encode(preambleText).byteLength;
      const totalEntryBytes = pchBytes.byteLength + headerByteLen;
      if (totalEntryBytes > MAX_PCH_BYTES) return null;
      evictIfNeeded(fs, totalEntryBytes);

      fs.writeFile(headerPath, preambleText);
      setNodeTimestamp(fs, headerPath, headerMtimeMs);
      if (fs.exists(pchPath)) fs.unlink(pchPath);
      fs.FS.createDataFile(PCH_DIR, pchBaseName, pchBytes, true, true, true);

      entries.set(key, {
        pchPath,
        headerPath,
        language,
        sizeBytes: totalEntryBytes,
        headerMtimeMs,
        lastUsed: performance.now()
      });
      totalBytes += totalEntryBytes;

      // Touch LRU timestamp in background
      opfsWriteQueue = opfsWriteQueue.then(async () => {
        try {
          const d = await getOpfsPchDir(false);
          if (!d) return;
          const idx = await readOpfsIndex(d);
          if (idx.entries[persistKey]) {
            idx.entries[persistKey].updatedAt = Date.now();
            await writeOpfsIndex(d, idx);
          }
        } catch {}
      }).catch(() => {});

      return { key, pchPath, source: 'opfs', sizeBytes: totalEntryBytes };
    } catch {
      return null;
    }
  }

  function persistToOpfs({ fs, envFingerprint, key }) {
    if (!fs || !envFingerprint || !key) return Promise.resolve(false);
    const entry = entries.get(key);
    if (!entry || !fs.exists(entry.pchPath)) return Promise.resolve(false);
    let pchBytes;
    try {
      pchBytes = fs.readFile(entry.pchPath, { encoding: 'binary' }).slice();
    } catch {
      return Promise.resolve(false);
    }
    if (pchBytes.byteLength <= 0 || pchBytes.byteLength > MAX_PERSISTED_PCH_BYTES) {
      return Promise.resolve(false);
    }
    const persistKey = computePersistKey(envFingerprint, key);
    const headerMtimeMs = entry.headerMtimeMs;
    const language = entry.language;

    opfsWriteQueue = opfsWriteQueue.then(async () => {
      try {
        const dir = await getOpfsPchDir(true);
        if (!dir) return false;
        const fileName = `p_${persistKey}.pch`;
        const handle = await dir.getFileHandle(fileName, { create: true });
        await writeOpfsBytes(handle, pchBytes);

        const idx = await readOpfsIndex(dir);
        idx.entries[persistKey] = {
          sizeBytes: pchBytes.byteLength,
          headerMtimeMs,
          language,
          updatedAt: Date.now()
        };

        // Prune persisted OPFS PCH entries by count and total byte budget (LRU)
        const all = Object.entries(idx.entries);
        let sumBytes = 0;
        for (let i = 0; i < all.length; i++) sumBytes += all[i][1].sizeBytes || 0;
        if (all.length > MAX_PERSISTED_PCH_ENTRIES || sumBytes > MAX_PERSISTED_PCH_BYTES) {
          all.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
          let remaining = all.length;
          for (let i = 0; i < all.length; i++) {
            if (remaining <= MAX_PERSISTED_PCH_ENTRIES && sumBytes <= MAX_PERSISTED_PCH_BYTES) break;
            const [victimKey, victimMeta] = all[i];
            if (victimKey === persistKey) continue;
            delete idx.entries[victimKey];
            sumBytes -= victimMeta.sizeBytes || 0;
            remaining--;
            try { await dir.removeEntry(`p_${victimKey}.pch`); } catch {}
          }
        }
        await writeOpfsIndex(dir, idx);
        return true;
      } catch {
        return false;
      }
    }).catch(() => false);
    return opfsWriteQueue;
  }

  function deletePersistedFromOpfs(envFingerprint, key) {
    if (!envFingerprint || !key) return Promise.resolve();
    const persistKey = computePersistKey(envFingerprint, key);
    opfsWriteQueue = opfsWriteQueue.then(async () => {
      try {
        const dir = await getOpfsPchDir(false);
        if (!dir) return;
        try { await dir.removeEntry(`p_${persistKey}.pch`); } catch {}
        const idx = await readOpfsIndex(dir);
        if (idx.entries[persistKey]) {
          delete idx.entries[persistKey];
          await writeOpfsIndex(dir, idx);
        }
      } catch {}
    }).catch(() => {});
    return opfsWriteQueue;
  }

  function invalidateEntry(fs, key, envFingerprint) {
    const item = entries.get(key);
    if (item) {
      entries.delete(key);
      totalBytes = Math.max(0, totalBytes - (item.sizeBytes || 0));
      try { if (fs.exists(item.pchPath)) fs.unlink(item.pchPath); } catch {}
      try { if (fs.exists(item.headerPath)) fs.unlink(item.headerPath); } catch {}
    }
    if (envFingerprint) {
      deletePersistedFromOpfs(envFingerprint, key);
    }
  }

  function invalidateAll(fs) {
    for (const item of entries.values()) {
      try { if (fs && fs.exists(item.pchPath)) fs.unlink(item.pchPath); } catch {}
      try { if (fs && fs.exists(item.headerPath)) fs.unlink(item.headerPath); } catch {}
    }
    entries.clear();
    totalBytes = 0;
  }

  function getStats() {
    return {
      entries: entries.size,
      totalBytes,
      maxEntries: MAX_PCH_ENTRIES,
      maxBytes: MAX_PCH_BYTES
    };
  }

  self.GLLabPchCache = {
    extractPreamble,
    computePchKey,
    getOrBuildPch,
    tryRestoreFromOpfs,
    persistToOpfs,
    invalidateEntry,
    invalidateAll,
    getStats
  };
})();
