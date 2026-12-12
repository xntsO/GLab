import {Runner} from './emscripten-adapter.js?v=11';
import {starter} from './programs.js?v=2';

// Use the editor's worker so the tested headers and build settings remain
// warm. The check gets its own disposable runtime and a separate canvas.
export function setupCheck(compiler) {
  const dialog = document.getElementById('compilerOptionsDialog');
  const button = document.getElementById('checkSetup');
  const status = document.getElementById('checkResult');
  const canvas = document.getElementById('checkPreview');
  const language = document.getElementById('language');
  let current = null;
  const label = () => language.value === 'c' ? 'C11' : 'C++17';
  function show(message, state = '') {
    status.textContent = message;
    status.dataset.state = state;
    canvas.hidden = state !== 'pass';
  }
  function reset() {
    show('Test ' + label() + ' and WebGL with default flags. Your code and output stay open.');
    status.removeAttribute('title');
  }
  function finish(job) {
    clearTimeout(job.timeout);
    job.runner?.stop();
    if (current !== job) return;
    current = null;
    compiler.onProgress = job.previous;
    button.textContent = 'Check setup';
  }
  function cancel() {
    if (!current) return;
    const job = current;
    finish(job);
    if (job.compiling) compiler.stop();
    reset();
  }
  async function check() {
    if (current) return cancel();
    if (!dialog.open || button.disabled) return;
    const job = {compiling:true, previous:compiler.onProgress};
    current = job;
    const start = performance.now(), name = label();
    button.textContent = 'Cancel check';
    status.removeAttribute('title');
    show('Preparing the compiler. First use can take a little longer…');
    compiler.onProgress = message => {
      if (current !== job) return;
      if (/GL4ES|graphics librar/i.test(message)) show('Loading graphics libraries…');
      if (/^Compiling/i.test(message)) show('Compiling a ' + name + ' test program…');
    };
    try {
      const result = await compiler.compile(starter, {language:language.value, rebuild:true});
      if (job !== current) return;
      job.compiling = false;
      show('Drawing a triangle and checking its pixels…');
      canvas.width = canvas.height = 500;
      let passed, failed;
      const pixels = new Promise((resolve,reject) => { passed = resolve; failed = reject; });
      job.runner = new Runner(canvas, {
        onError:message => failed(new Error(message)),
        onFrame:() => {
          const ctx = canvas.getContext('2d');
          const [r,g,b,a] = ctx.getImageData(250,250,1,1).data;
          const [r2,g2,b2] = ctx.getImageData(10,10,1,1).data;
          if (a > 240 && b > 240 && r < 15 && g < 15 && Math.min(r2,g2,b2) > 240) passed();
        }
      });
      job.timeout = setTimeout(() => failed(new Error('No matching triangle received.')), 15000);
      await Promise.all([pixels,job.runner.run(result.artifact)]);
      if (current === job) {
        const time = ((performance.now() - start) / 1000).toFixed(1);
        show(name + ' and WebGL passed in ' + time + ' s. The compiler is ready.', 'pass');
      }
    } catch (error) {
      if (job !== current) return;
      const reason = String(error?.message || error);
      status.title = reason.slice(0,500);
      const network = /fetch|load failed|network|HTTP [45]\d\d/i.test(reason);
      const message = network ? 'A download failed. Check your connection and try again.' :
        job.compiling ? 'The compiler could not start the test. Retry or open GL Lab in a fresh tab.' :
        'The graphics test failed. Check WebGL support or try another browser.';
      show(message, 'error');
    } finally { finish(job); }
  }
  button.addEventListener('click', check);
  dialog.addEventListener('close', () => { if (!dialog.open) cancel(); });
  language.addEventListener('change', reset);
  reset();
  return {cancel, reset, get active() { return Boolean(current); }};
}
