/** Real browser-side Emscripten, using the vendored upstream Emception worker. */
const WORKER_SCRIPT = './compiler-worker.js?v=10';

export function createCompiler({ onLog = () => {}, onReset = () => {} } = {}) {
  let worker;
  let sequence = 0;
  let initialization;
  const pending = new Map();

  function resetWorker(error) {
    const activeWorker = worker;
    worker = undefined;
    initialization = undefined;
    if (activeWorker) {
      activeWorker.onmessage = null;
      activeWorker.onerror = null;
      activeWorker.onmessageerror = null;
      try { activeWorker.terminate(); } catch {}
    }
    if (pending.size > 0) {
      const rejection = error || new Error('Compiler worker reset');
      const callbacks = Array.from(pending.values());
      pending.clear();
      for (const promise of callbacks) promise.reject(rejection);
    }
    try { onReset(error); } catch {}
  }

  const compiler = {
    info: { implementation: 'jprendes/emception', execution: 'browser WebAssembly' },
    initialize() {
      if (!initialization) {
        const initPromise = request('initialize').then(info => {
          Object.assign(compiler.info, info);
          return compiler.info;
        }).catch(error => {
          if (initialization === initPromise) {
            resetWorker(error);
          }
          throw error;
        });
        initialization = initPromise;
      }
      return initialization;
    },
    async compile(options) {
      await compiler.initialize();
      return request('compile', options);
    },
    async readFile(path) {
      await compiler.initialize();
      return request('readFile', { path });
    },
    async writeFiles(files) {
      await compiler.initialize();
      return request('writeFiles', { files });
    },
    async runCommand(argv) {
      await compiler.initialize();
      return request('runCommand', { argv });
    },
    async stats() {
      await compiler.initialize();
      return request('stats');
    },
    cancel() {
      resetWorker(new Error('Compiler worker cancelled'));
    },
    dispose() { compiler.cancel(); }
  };

  function request(action, options) {
    if (!worker) {
      let created;
      try {
        created = new Worker(new URL(WORKER_SCRIPT, import.meta.url));
      } catch (error) {
        resetWorker(error);
        return Promise.reject(error);
      }
      worker = created;
      created.onmessage = ({ data }) => {
        if (worker !== created || !data || data.channel !== 'gl-lab-compiler') return;
        if (data.event === 'log') { onLog(data.text, data.stream); return; }
        const promise = pending.get(data.id);
        if (!promise) return;
        pending.delete(data.id);
        if (data.error) promise.reject(new Error(data.error));
        else promise.resolve(data.result);
      };
      created.onerror = event => {
        if (worker !== created) return;
        const error = new Error(event?.message || 'Compiler worker failed');
        resetWorker(error);
      };
      created.onmessageerror = () => {
        if (worker !== created) return;
        resetWorker(new Error('Compiler worker message deserialization failed'));
      };
    }
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ channel: 'gl-lab-compiler', id, action, options });
      } catch (error) {
        pending.delete(id);
        resetWorker(error);
        reject(error);
      }
    });
  }
  return compiler;
}
