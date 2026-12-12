// Development only. With the dist directory served locally, run
// node tools/build-starters.cjs http://127.0.0.1:8000/
// Requires Playwright and Chrome. No generated program executes in Node.
'use strict';
const {chromium} = require('playwright');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {gzipSync} = require('node:zlib');

async function build(base) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['localhost','127.0.0.1'].includes(url.hostname)) {
    throw new Error('Use the local dist server.');
  }
  const browser = await chromium.launch({channel:'chrome',headless:true});
  const dir = path.resolve(__dirname, '../dist/prebuilt');
  const manifest = {};
  try {
    const page = await browser.newPage();
    // Build from scratch even if a previous manifest is already served.
    await page.context().route('**/graphics-recipes.json*', route =>
      route.fulfill({status:200, contentType:'application/json', body:'[]'}));
    await page.goto(new URL('emscripten/tests/merged-integration.html', url).href);
    await fs.mkdir(dir, {recursive:true});
    for (const nativeI64 of [true,false]) {
      await page.evaluate(async nativeI64 => {
        const {Compiler} = await import('../../emscripten-compiler.js');
        window.compiler?.stop();
        window.compiler = new Compiler({nativeI64});
        if (nativeI64 && !window.compiler.nativeI64) throw new Error('Build needs native WebAssembly i64 support.');
      }, nativeI64);
      for (const language of ['cpp','c']) {
        for (const kind of ['2d','3d','animation','console']) {
          if (!nativeI64 && kind === 'console') continue;
          const {key, js, wasm} = await page.evaluate(async ({language, kind}) => {
            const {newSource} = await import('../../starters.js');
            const result = await window.compiler.compile(newSource(kind,language), {language});
            if (result.stats?.cacheHit || result.stats?.fastTimings?.bundledRecipe ||
                result.diagnostics.trim().match(/(?:error|warning):/)) {
              throw new Error('Only fresh, clean compiles can be bundled. ' + result.diagnostics);
            }
            const encode = name => new Promise((resolve, reject) => {
              const file = result.artifact.files.find(f => f.path === name);
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result.split(',')[1]);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(new Blob([file.bytes]));
            });
            return {key:result.cacheKey, js:await encode('visitor.js'), wasm:await encode('visitor.wasm')};
          }, {language,kind});
          if (!/^[0-9a-f]{64}$/.test(key) || manifest[key]) throw new Error('Invalid or duplicate build key.');
          const script = Buffer.from(js, 'base64'), binary = Buffer.from(wasm, 'base64');
          if (!script.length || !WebAssembly.validate(binary)) throw new Error('Invalid starter files.');
          const length = Buffer.alloc(4);
          length.writeUInt32LE(script.length);
          const bytes = Buffer.concat([length,script,binary]);
          const digest = createHash('sha256').update(bytes).digest('hex');
          const payload = gzipSync(bytes, {level:9});
          await fs.writeFile(path.join(dir,digest.slice(0,20)+'.gz'),payload);
          manifest[key] = digest;
          console.log(kind, language, nativeI64 && kind !== 'console' ? 'native' : 'legacy', payload.length, digest.slice(0,20));
        }
      }
    }
    const records = await page.evaluate(() => new Promise((resolve,reject) => {
      const request = indexedDB.open('gllab-fast-recipes-v1',1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const all = db.transaction('recipes').objectStore('recipes').getAll();
        all.onerror = () => reject(all.error);
        all.onsuccess = () => {
          db.close();
          resolve(all.result.filter(({key}) => JSON.parse(key)[2].includes('/working/gl4es/libGL.a'))
            .map(({key,schemaVersion,recipe}) => ({key,schemaVersion,recipe})));
        };
      };
    }));
    const modes = records.map(({key,recipe}) => {
      const [,language,flags] = JSON.parse(key);
      const native = flags.includes('-sWASM_BIGINT=1');
      if (native !== Boolean(recipe.baseSettings.WASM_BIGINT) || native !== (recipe.finalizeArgv.length === 0)) {
        throw new Error('Unexpected graphics compiler mode for ' + language);
      }
      return language + '-' + native;
    });
    if (modes.length !== 4 || new Set(modes).size !== 4 || JSON.stringify(records).includes('/working/job-')) {
      throw new Error('Expected native and compatibility graphics configurations for each language.');
    }
    const recipes = path.join(dir,'../emscripten/toolchain/graphics-recipes.json');
    await fs.writeFile(recipes, JSON.stringify(records,null,2)+'\n');
    await fs.writeFile(path.join(dir,'manifest.json'), JSON.stringify(manifest,null,2)+'\n');
  } finally {
    await browser.close();
  }
}

module.exports = {build};
if (require.main === module) build(process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
