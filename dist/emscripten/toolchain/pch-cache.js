/* Dynamic per-preamble Precompiled Header (PCH) manager for Emception clang/clang++.
 * Extracts the contiguous top #include <...> preamble of a C/C++ translation unit,
 * compiles it once into a Clang PCH under /working/pch/, and replaces the preamble
 * lines with blank lines so compiler error line numbers remain 100% identical. */
(function () {
  'use strict';

  const PCH_DIR = '/working/pch';
  const MAX_PCH_ENTRIES = 12;
  // Map<pchKey, { pchPath, headerPath, language, lastUsed }>
  const entries = new Map();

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

  function evictIfNeeded(fs) {
    while (entries.size >= MAX_PCH_ENTRIES) {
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
      return { pchPath: existing.pchPath, key, hit: true };
    }

    evictIfNeeded(fs);
    if (!fs.exists(PCH_DIR)) fs.mkdirTree(PCH_DIR);

    const headerExt = language === 'c' ? 'h' : 'hpp';
    const headerPath = `${PCH_DIR}/p_${key}.${headerExt}`;
    const pchPath = `${PCH_DIR}/p_${key}.pch`;
    fs.writeFile(headerPath, preambleText);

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

    entries.set(key, { pchPath, headerPath, language, lastUsed: performance.now() });
    return { pchPath, key, hit: false };
  }

  function invalidateEntry(fs, key) {
    const item = entries.get(key);
    if (!item) return;
    entries.delete(key);
    try { if (fs.exists(item.pchPath)) fs.unlink(item.pchPath); } catch {}
    try { if (fs.exists(item.headerPath)) fs.unlink(item.headerPath); } catch {}
  }

  function invalidateAll(fs) {
    for (const item of entries.values()) {
      try { if (fs && fs.exists(item.pchPath)) fs.unlink(item.pchPath); } catch {}
      try { if (fs && fs.exists(item.headerPath)) fs.unlink(item.headerPath); } catch {}
    }
    entries.clear();
  }

  self.GLLabPchCache = {
    extractPreamble,
    getOrBuildPch,
    invalidateEntry,
    invalidateAll
  };
})();
