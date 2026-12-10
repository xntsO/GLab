/* This classic script runs only inside a disposable, opaque-origin sandbox. */
const {token, origin} = window.gllabFrame;
const send = (type, data, transfer = []) => parent.postMessage({token, type, ...data}, origin, transfer);
const canvas = document.getElementById('canvas');
let module, graphicsContext, running = false, framePending = false, lastFrame = -Infinity;
let dirty = false, microtaskScheduled = false, rafScheduled = false;
let frames = 0, lastWidth = canvas.width, lastHeight = canvas.height, lastTitle = document.title;
let exitSent = false, fatalErrorSent = false, inUserInput = false, lastExitCode = null, glutLoop = false, hadBrowserLoop = false, terminalFrameCaptured = false;
let stdoutBuffer = '', stdoutScheduled = false;
const urls = [];

function flushStdout() {
  stdoutScheduled = false;
  if (!stdoutBuffer) return;
  const data = stdoutBuffer;
  stdoutBuffer = '';
  send('stdout', {data});
}

function queueStdout(...values) {
  stdoutBuffer += values.join(' ') + '\n';
  if (!stdoutScheduled) {
    stdoutScheduled = true;
    queueMicrotask(flushStdout);
  }
}

function queueStderr(...values) {
  const text = values.join(' ');
  if (/^program exited \(with status: -?\d+\), but keepRuntimeAlive\(\)/.test(text)) return;
  queueStdout(text);
}

const DRAW_METHODS = [
  'clear', 'drawArrays', 'drawElements', 'flush', 'finish',
  'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements',
  'blitFramebuffer', 'clearBufferfv', 'clearBufferiv', 'clearBufferuiv', 'clearBufferfi'
];

function scheduleMicrotaskCapture() {
  if (microtaskScheduled || framePending || !graphicsContext) return;
  if (frames === 0 || !running || performance.now() - lastFrame >= 12) {
    microtaskScheduled = true;
    queueMicrotask(flushMicrotaskCapture);
  }
}

function flushMicrotaskCapture() {
  microtaskScheduled = false;
  if (!graphicsContext || framePending) return;
  if (!dirty && !(frames === 0 && !running)) return;
  captureFrame(performance.now());
}

function markDirty() {
  if (dirty) return;
  dirty = true;
  scheduleMicrotaskCapture();
}

function wrapWebGLContext(context) {
  if (context._gllabTracked) return;
  context._gllabTracked = true;
  for (const name of DRAW_METHODS) {
    const orig = context[name];
    if (typeof orig !== 'function') continue;
    context[name] = function() {
      if (!dirty) markDirty();
      return orig.apply(this, arguments);
    };
  }
}

const nativeGetContext = canvas.getContext.bind(canvas);
canvas.getContext = (type, attributes) => {
  const webgl = ['webgl', 'webgl2', 'experimental-webgl'].includes(type);
  const context = nativeGetContext(type, webgl ? {...attributes, preserveDrawingBuffer: true} : attributes);
  if (context && webgl) {
    graphicsContext = context;
    wrapWebGLContext(context);
  }
  return context;
};

function isExitStatus(error) {
  return !!error && typeof error === 'object' && error.name === 'ExitStatus';
}

function haltLoops() {
  try { module?._glutLeaveMainLoop?.(); } catch {}
  try { module?._emscripten_cancel_main_loop?.(); } catch {}
  try {
    if (module?.Browser?.mainLoop) {
      module.Browser.mainLoop.pause?.();
      module.Browser.mainLoop.func = null;
    }
  } catch {}
}

function exit(code) {
  running = false;
  flushStdout();
  // Native main-loop cancellation may invoke onExit with no status argument.
  lastExitCode = Number.isInteger(code) ? code : 0;
  if (exitSent) return;
  exitSent = true;
  send('exit', {code:lastExitCode});
}

function handleExitStatus(error) {
  const alreadyExited = exitSent;
  exit(error?.status);
  if (!alreadyExited) haltLoops();
}

function formatError(error) {
  let ptr = typeof error === 'number' ? error : null;
  if (ptr === null && typeof error === 'string') {
    const match = error.trim().match(/^Uncaught (\d+)$/);
    if (match) ptr = Number(match[1]);
  }
  if (ptr !== null) {
    try {
      const info = module?.getExceptionMessage?.(ptr);
      if (Array.isArray(info)) {
        const [type, message] = info;
        if (type && message) return `Uncaught C++ exception (${type}): ${message}`;
        if (type) return `Uncaught C++ exception (${type})`;
        if (message) return `Uncaught C++ exception: ${message}`;
      } else if (typeof info === 'string' && info) {
        return `Uncaught C++ exception: ${info}`;
      }
    } catch {}
    return 'Uncaught C++ exception (check throw statements or out-of-bounds container access like vector::at()).';
  }
  if (error instanceof Error) {
    const msg = error.message || error.name || String(error);
    if (!error.stack) return msg;
    const lines = String(error.stack).split('\n').map(line => line.trim()).filter(Boolean);
    const first = lines[0] || '';
    const hasMsg = first.includes(msg);
    const frames = (hasMsg ? lines.slice(1) : lines).slice(0, 6);
    return frames.length ? `${hasMsg ? first : msg}\n${frames.join('\n')}` : (hasMsg ? first : msg);
  }
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  return String(error);
}

function reportError(error) {
  running = false;
  flushStdout();
  if (fatalErrorSent) return;
  fatalErrorSent = true;
  haltLoops();
  send('error', {message: formatError(error)});
}

function syncMetadata() {
  if (running && hadBrowserLoop && !module?.Browser?.mainLoop?.func) {
    running = false;
    flushStdout();
    send('loopEnd', {data:{reason:'Browser main loop ended.'}});
  }
  if (canvas.width !== lastWidth || canvas.height !== lastHeight) {
    lastWidth = canvas.width;
    lastHeight = canvas.height;
    dirty = true;
    send('resize', {data: {width: lastWidth, height: lastHeight}});
  }
  if (document.title && document.title !== lastTitle) {
    lastTitle = document.title;
    send('title', {data: lastTitle});
  }
}

async function captureFrame(time) {
  syncMetadata();
  if (!graphicsContext || framePending || (!running && terminalFrameCaptured) || !canvas.width || !canvas.height) return;
  if (!dirty && (frames > 0 || running)) return;
  dirty = false;
  framePending = true;
  lastFrame = time;
  try {
    const bitmap = await createImageBitmap(canvas);
    if (!running) terminalFrameCaptured = true;
    send('frame', {bitmap, width: canvas.width, height: canvas.height, stats: {frames: ++frames, time, active:running}}, [bitmap]);
  } catch (error) {
    framePending = false;
    reportError(error);
  }
}

function capture(time) {
  rafScheduled = false;
  syncMetadata();
  if (dirty && !framePending && graphicsContext && (running || !terminalFrameCaptured) && canvas.width && canvas.height) {
    captureFrame(time);
  }
  if (running || (graphicsContext && !terminalFrameCaptured)) {
    rafScheduled = true;
    requestAnimationFrame(capture);
  }
}

function ensureRaf() {
  if (!rafScheduled && (running || (graphicsContext && !terminalFrameCaptured))) {
    rafScheduled = true;
    requestAnimationFrame(capture);
  }
}

function forwardInput(event) {
  if (exitSent || fatalErrorSent) return;
  if (typeof module?.gllabInput === 'function' && module.gllabInput(event)) return;
  const modifiers = {shiftKey: !!(event.modifiers & 1), ctrlKey: !!(event.modifiers & 2), altKey: !!(event.modifiers & 4), metaKey: !!(event.modifiers & 8)};
  if (['keydown', 'keyup'].includes(event.type)) {
    const keyCodes = {ArrowLeft:37, ArrowUp:38, ArrowRight:39, ArrowDown:40, Escape:27, Enter:13, Tab:9, Backspace:8, Delete:46, Home:36, End:35, PageUp:33, PageDown:34, Insert:45, Shift:16, Control:17, Alt:18, Meta:91, ';':186, ':':186, '=':187, '+':187, ',':188, '<':188, '-':189, '_':189, '.':190, '>':190, '/':191, '?':191, '`':192, '~':192, '[':219, '{':219, '\\':220, '|':220, ']':221, '}':221, "'":222, '"':222};
    const key = event.key || '';
    const physical = event.code || '';
    const shifted = ')!@#$%^&*(';
    const keyCode = (/^Key[A-Z]$/.test(physical) ? physical.charCodeAt(3) : /^Digit[0-9]$/.test(physical) ? physical.charCodeAt(5) : 0) || keyCodes[key] || (shifted.includes(key) && key.length===1 ? 48+shifted.indexOf(key) : 0) || (/^F\d+$/.test(key) ? 111 + Number(key.slice(1)) : (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0));
    canvas.dispatchEvent(new KeyboardEvent(event.type, {key, code: event.code || (key.length === 1 ? `Key${key.toUpperCase()}` : key), repeat:!!event.repeat, keyCode, which: keyCode, charCode: key.length === 1 ? key.charCodeAt(0) : 0, bubbles: true, cancelable: true, ...modifiers}));
    if (!exitSent && !fatalErrorSent && event.type === 'keydown' && key.length === 1) canvas.dispatchEvent(new KeyboardEvent('keypress', {key, keyCode:key.charCodeAt(0), which:key.charCodeAt(0), charCode:key.charCodeAt(0), bubbles:true, ...modifiers}));
  } else if (['mouse', 'motion', 'passive', 'wheel', 'entry'].includes(event.type)) {
    const rect = canvas.getBoundingClientRect();
    const options = {clientX: rect.left + event.x * rect.width / canvas.width, clientY: rect.top + event.y * rect.height / canvas.height, button:event.button || 0, buttons:event.type === 'motion' ? (event.buttons ?? 1) : event.type === 'mouse' && event.state === 0 ? [1,4,2][event.button || 0] : 0, bubbles:true, cancelable:true, ...modifiers};
    const type = event.type === 'entry' ? event.state ? 'mouseenter' : 'mouseleave' : event.type === 'mouse' ? event.state === 0 ? 'mousedown' : 'mouseup' : event.type === 'wheel' ? 'wheel' : 'mousemove';
    canvas.dispatchEvent(type === 'wheel' ? new WheelEvent(type, {...options, deltaX:event.deltaX || 0, deltaY:event.deltaY || 0, deltaMode:event.deltaMode || 0}) : new MouseEvent(type, options));
  }
}

window.addEventListener('error', event => {
  const error = event.error !== undefined && event.error !== null ? event.error : event.message;
  if (isExitStatus(error)) {
    event.preventDefault();
    if (inUserInput || !glutLoop || exitSent) handleExitStatus(error);
    return;
  }
  event.preventDefault();
  reportError(error);
});
window.addEventListener('unhandledrejection', event => {
  if (isExitStatus(event.reason)) {
    event.preventDefault();
    if (inUserInput || !glutLoop || exitSent) handleExitStatus(event.reason);
    return;
  }
  event.preventDefault();
  reportError(event.reason);
});
window.addEventListener('pagehide', () => urls.forEach(url => URL.revokeObjectURL(url)));
window.addEventListener('message', async event => {
  if (event.source !== parent || event.origin !== origin || event.data?.token !== token) return;
  const data = event.data;
  if (data.type === 'frameAck') {
    framePending = false;
    if (dirty && (!running && !terminalFrameCaptured || frames === 0)) {
      scheduleMicrotaskCapture();
    }
    return;
  }
  if (data.type === 'event') {
    inUserInput = true;
    try {
      forwardInput(data.event);
    } catch (error) {
      if (isExitStatus(error)) handleExitStatus(error);
      else reportError(error);
    } finally {
      inUserInput = false;
    }
    return;
  }
  if (data.type === 'resize') {
    canvas.width = Math.max(1, Math.min(8192, Math.floor(data.width)));
    canvas.height = Math.max(1, Math.min(8192, Math.floor(data.height)));
    dirty = true;
    window.dispatchEvent(new Event('resize'));
    ensureRaf();
    return;
  }
  if (data.type !== 'run' || module) return;
  try {
    const {files, exportName, stdin} = data;
    const javascript = files.find(file => /\.js$/.test(file.path));
    const wasm = files.find(file => /\.wasm$/.test(file.path));
    if (!javascript || !wasm) throw new Error('Missing emitted Emscripten JavaScript or WebAssembly.');
    const input = new TextEncoder().encode(stdin || '');
    let inputOffset = 0;

    // Overlap background Wasm compilation with synchronous Emscripten JS evaluation.
    const wasmCompile = WebAssembly.compile(wasm.bytes);
    const jsSource = typeof javascript.bytes === 'string'
      ? javascript.bytes
      : new TextDecoder().decode(javascript.bytes);
    const script = document.createElement('script');
    script.textContent = jsSource;
    document.body.append(script);

    const factory = window[exportName];
    if (typeof factory !== 'function') throw new Error(`The emitted program has no ${exportName} factory.`);
    module = await factory({
      canvas, wasmBinary: wasm.bytes, noInitialRun:true,
      instantiateWasm: (imports, receiveInstance) => {
        wasmCompile
          .then(compiled => WebAssembly.instantiate(compiled, imports))
          .then(instance => receiveInstance(instance))
          .catch(reportError);
        return {};
      },
      stdin: () => inputOffset < input.length ? input[inputOffset++] : null,
      print: queueStdout,
      printErr: queueStderr,
      onExit: exit,
      onAbort: reason => reportError(reason instanceof Error ? reason : new Error(String(reason))),
      gllabEvent: (type, value) => {
        if (type === 'loopStart') {glutLoop = true; running = true;}
        if (type === 'loopEnd') {
          glutLoop = false; running = false; flushStdout();
          if (exitSent || fatalErrorSent) return;
        }
        send(type, {data:value});
      },
      locateFile: path => {
        const file = files.find(file => file.path.split('/').at(-1) === path.split('/').at(-1));
        if (!file) throw new Error(`Missing compiler output dependency ${path}.`);
        const url = URL.createObjectURL(new Blob([file.bytes]));
        urls.push(url);
        return url;
      }
    });
    if (typeof module.callMain !== 'function') throw new Error('Emscripten callMain runtime API was not exported.');
    running = true;
    let code = null;
    try {
      module.callMain([]);
      hadBrowserLoop = !!module.Browser?.mainLoop?.func;
      running = !exitSent && (glutLoop || hadBrowserLoop);
      if (!running) code = lastExitCode ?? module.EXITSTATUS ?? 0;
    }
    catch (error) {
      if (error === 'unwind') running = !exitSent;
      else if (error?.name === 'ExitStatus') {running = false; code = error.status;}
      else throw error;
    }
    hadBrowserLoop = !!module.Browser?.mainLoop?.func;
    if (!running && code === null) code = lastExitCode ?? module.EXITSTATUS ?? 0;
    syncMetadata();
    flushStdout();
    send('started', {active:running, exitCode:running ? null : code, runtime:{factory:exportName, callMain:typeof module.callMain, heapBytes:module.HEAPU8?.byteLength, FS:typeof module.FS, isolation:'opaque-origin sandbox'}});
    if (graphicsContext && (dirty || (!running && !terminalFrameCaptured))) {
      captureFrame(performance.now());
    }
    ensureRaf();
  } catch (error) {reportError(error);}
});
send('ready');
