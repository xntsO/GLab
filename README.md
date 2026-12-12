# GLab

A C/C++ and OpenGL workspace that compiles and runs programs in your browser.

**Try it:** [gl-lab.fhas.sa](https://gl-lab.fhas.sa)

GLab uses Emscripten through Emception to compile C11 and C++17 to WebAssembly. GL4ES translates supported legacy OpenGL calls to WebGL. Compilation runs in a worker; generated programs run in a sandboxed frame. Source code is not sent to a compilation server.

## Features

- C11 and C++17 starters for 2D drawings, 3D scenes, animation, console programs and blank files.
- Find and replace, jump to line, clickable compiler diagnostics and reviewable fixes for common mistakes.
- Local completions for graphics calls and constants, common C/C++ names, headers and simple declarations in the current file. Inline previews and argument hints stay out of the source.
- A searchable OpenGL reference with editable examples, plus a canvas inspector for colors and coordinates.
- Browser-local drafts, checkpoints, recovery of a working version, import and source downloads.
- Desktop and mobile layouts, resizable and collapsible panels, and dark/light themes.
- GLUT/GLFW graphics, supported GLU helpers, keyboard and mouse input, PNG capture, and a separate output window.
- Standard input supplied before each run, console output, build arguments, and JS/Wasm export.
- English and Arabic getting-started guides.

## Working on a lab

Choose **Build options → Check setup** while connected. This compiles a fresh program in the selected language with default flags and verifies the triangle and background pixels in a separate runtime. The test warms the compiler without replacing your source or drawing. Unmodified starters can also run from bundled builds before the full compiler is available.

Choose **New** to select a starter. Click the filename to name your download. **Versions** keeps one manual checkpoint, the last successful run and the program from before a replacement for each workspace. The editor saves drafts separately. These copies belong to this browser and site. Storage limits can restrict them to the current tab. Download a source file before changing devices, clearing browser data or closing a private window.

| In the editor | Action |
| --- | --- |
| Ctrl+Enter | Compile and run |
| Ctrl+S | Download the current source file |
| ↑, ↓ | Select a suggestion while the list is open. Type more letters to narrow matches |
| Tab | Accept the highlighted suggestion, indent selected lines or insert four spaces |
| Shift+Tab | Outdent selected lines |
| Esc | Dismiss suggestions and parameter hints |
| Ctrl+Space | Look up a function by name or purpose, starting with the word under the cursor |
| Ctrl+F, Ctrl+H | Find or replace text |
| Ctrl+G | Go to a line |
| F8, Shift+F8 | Jump to the next or previous error |
| Ctrl+/ | Toggle a line comment |

After running a drawing, choose **Inspect**. Click or tap to pin a point. The arrow keys move by one pixel and Shift moves by ten. Inspect can map points to a single literal, full-window orthographic projection. It does not reverse object transforms. Other views show pixels measured from the bottom left. Choose an insertion, check its destination in the editor and confirm it. The inspection grid stays out of downloaded PNGs.

## C++ and game classes

C++17 supports classes, inheritance and virtual interfaces, RTTI, templates, STL containers, smart pointers, moves and lambdas. C++ builds enable `-fexceptions` during compilation and linking so `try`/`catch`, stack unwinding and standard-library exceptions work. This uses Emscripten's JavaScript exception handling and the bundled libc++/libc++abi variants. It adds code size and call overhead; it does not require native Wasm exception support. C builds omit C++ exception handling. Advanced build arguments can override this default, for example `-fno-exceptions` for code that does not throw or catch.

GLUT takes plain function pointers. Use a static member callback or a captureless lambda that forwards to a static/global `Game` instance. A capturing lambda or non-static member function cannot be passed directly. Keep callback state alive after `glutMainLoop()`, which does not return in the browser. Global and local static constructors run normally; their destructors run on normal console-program exit. GLUT keeps the runtime alive, so `std::exit` in a GLUT callback does not run static destructors or stop the loop. Use `emscripten_force_exit(0)` from `<emscripten.h>` when a true runtime shutdown and static cleanup are required. Neither exit function unwinds automatic objects in `main`; the editor's Stop discards the sandbox without C++ cleanup. Release resources explicitly before stopping if cleanup matters. See the [callback example and limitations](dist/compatibility.html).

## Drag to rotate: `<GL/orbit.h>`

The compiler supplies a header-only helper, `dist/emscripten/toolchain/compat/GL/orbit.h`, that works in C and C++. Add `#include <GL/orbit.h>`, call `orbitApply()` in `display()` after the camera transform and before drawing (between `glPushMatrix()`/`glPopMatrix()`), and call `orbitInstall(NULL)` in `main()`. To keep your own click handling, pass your mouse function instead: `orbitInstall(mouse)`. Left drag rotates. Right drag, or Shift + left drag, moves the scene under the pointer, including in perspective. The wheel zooms. A click without a drag still reaches your function as `GLUT_DOWN` then `GLUT_UP`. The helper takes over `glutMouseFunc` and `glutMotionFunc`; a program with its own motion callback can call `orbitMotion(x, y)` from it. Copy the header next to your program to build it outside the browser.

## Editor completions

Type `GL` or `gl` and select a row with the arrow keys or a tap. Calls with parameters place the caret between parentheses. Existing argument lists and GLUT callbacks are preserved. The list uses prefix matching and a lightweight local index. It does not perform C++ type inference or check that a header is included.

Run `node tools/build-completions.cjs` after updating graphics libraries to regenerate `dist/gl-symbols.js` from the bundled headers, archives and JavaScript bindings. Use `--check` to detect a stale index. Open `tests/editor-completions.html` using a fresh localhost origin served from the repository root to exercise the editor.

## Run locally

Clone the repository and serve the static directory with Python 3:

```sh
git clone https://github.com/xntsO/GLab.git
cd GLab
python -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open <http://127.0.0.1:8000>. No Node package installation or build step is required. Use HTTP or HTTPS, not a `file://` URL. Keep the checked-in compiler assets and license notices together. The repository contains roughly 133 MB of assets; first use downloads the compiler tools plus the libraries needed by your program.

## Source map

| Path | Purpose |
| --- | --- |
| `dist/index.html`, `style.css`, `app.js`, `workspace-ui.js` | Workspace UI, editor, drafts, and controls |
| `dist/editor-tools.js`, `gl-reference.js`, `starters.js` | Source navigation, fixes, OpenGL examples and starter programs |
| `dist/inspector.js`, `versions.js` | Graphics inspection and source recovery |
| `dist/prebuilt/`, `tools/build-starters.cjs` | Verified starter builds and the script that regenerates them |
| `dist/setup-check.js` | On-demand compiler and WebGL check |
| `dist/emscripten-compiler.js` | Browser compiler integration |
| `dist/emscripten-adapter.js` | Compiler/runner interface used by the editor |
| `dist/emscripten/toolchain/` | Compiler worker, compressed SDK, and native compatibility helpers |
| `dist/emscripten/runtime/` | Sandboxed program execution and GL4ES source/archive |
| `dist/output*` | Separate graphics window and message protocol |
| `dist/emscripten/tests/` | Compiler/runtime integration checks |
| `dist/about.html`, `dist/ar/`, `dist/compatibility.html` | Guides and compatibility information |

Older compiler and graphics assets remain in the tree for historical compatibility. The editor's active backend is selected by its import of `emscripten-adapter.js`.

## Verify a change

With the local server running, open:

```text
http://127.0.0.1:8000/emscripten/tests/merged-integration.html?autorun
```

The suite checks compilation, C++ OOP/RTTI/templates/ownership/exceptions, standard-library behavior, graphics pixels, GLUT class callbacks and object lifetime, input, error recovery, and the output mirror. `cpp-oop-cases.js` also exports `runCppOopDiagnostics(compiler)` for five expected compile failures in class code; run it with an initialized editor `Compiler`. The suite does not replace testing the actual editor. For UI changes, also exercise desktop and phone layouts, Run/Stop, draft preservation, build options, and the pop-out window. Report the browser used and the checks actually run.

For the additional regression pages, serve the **repository root** on a fresh localhost port for each test. For example, run `python -m http.server 8010 --bind 127.0.0.1` from the repository root and open `http://127.0.0.1:8010/tests/workspace-tools.html`. Use separate test profiles or ports to keep existing drafts and compiler caches out of these tests.

| Test page under `tests/` | Coverage |
| --- | --- |
| `editor-completions.html` | Prefixes, ghost text, call arguments, arrow keys, Tab, scrolling and undo |
| `workspace-tools.html` | Search, diagnostics, starter programs, naming, undo and recovery |
| `workspace-navigation.html` | Navigation and draft isolation |
| `workspace-run.html` | Setup check, live pixel sampling, confirmed edits, error recovery and Stop |
| `compiler-performance-regression.html` | Initialization retry, archive unpacking, editor builds, header caching, diagnostics, eviction and recovery after Stop |
| `upgrade-while-open.html` | Building with a previous database version held open and resuming persistent writes |
| `starter-builds.html` | Byte-for-byte comparison of all 14 shipped builds with fresh compiler output and fallback on mismatch |
| `graphics-i64.html` | Native and compatibility builds with precise 64-bit integers, C++ exceptions, clock access and GLUT display callbacks |

### Regenerate the optional starter builds

The editor can run a bundled build for an unchanged starter with default options. Its key covers the source, language, build arguments and compiler cache version. If the source or options change, the editor looks for that exact build or compiles it locally. Unavailable or damaged starter files fall back to the regular compiler.

The default graphics build uses native WebAssembly 64-bit integers on browsers that can pass them to JavaScript via BigInt. This allows the pinned Emscripten driver to skip a conversion pass. Console programs, extra build arguments, explicit Emscripten JS hooks and browsers without native support retain the previous defaults. To explicitly request compatibility mode, use `["-sWASM_BIGINT=0"]` in Build options. Both modes have their own compiler keys and graphics starter builds. Each browser downloads only the build it needs.

For a first custom graphics build, the compiler can reuse tool arguments recorded in `dist/emscripten/toolchain/graphics-recipes.json`. Reuse requires the same language, headers, libraries, SDK and flags. The compiler still compiles and links your own source. The regeneration script below also rebuilds these settings with the bundled configurations disabled.

To regenerate the bundles after changing a starter or toolchain, serve `dist` as in **Run locally**. With Node, Playwright and Chrome installed, run `node tools/build-starters.cjs http://127.0.0.1:8000/` from the repository root. The script opens a fresh browser context, runs the actual compiler and writes a manifest and compressed outputs into `dist/prebuilt/`. Review the manifest, remove superseded bundles and run the starter regression page before publishing. Bump the cache version for any incompatible SDK or runtime change.

## Limitations

- Emscripten is pinned to `3.1.24-git`; this is not the latest SDK.
- GL4ES/WebGL supports a subset of desktop OpenGL. One source file and one graphics window are supported.
- Input is supplied before running. In-memory program files are discarded when the run is disposed.
- Native operating-system APIs and arbitrary installed packages are unavailable. Pthread builds are outside the supported configuration.
- A synchronous infinite loop can block the browser tab. Animation must yield through GLUT callbacks or an Emscripten main loop.
- Compilation can use hundreds of MB of memory. Actual phone performance depends on the browser and device.

See the [compatibility guide](https://gl-lab.fhas.sa/compatibility) for more detail.

## Source synchronization and deployment

This repository was initialized from the Cloud Site's version-10 source commit, `6d569db69c5bfdbedd3546352b518549ce64fe84`, retaining its Git history.

GitHub pushes do **not** automatically deploy the live Site. `.openai/hosting.json` identifies the existing hosted project; it contains no credential. Contributors can serve `dist` independently and should use their own Site identity when deploying a fork.

The maintainer should synchronize the latest Sites source before making local changes, reconcile any local/GitHub changes without discarding either history, and push the reconciled source to both remotes. Use the Sites plugin's source workflow for Sites authentication; keep short-lived credentials out of Git and shell arguments. Publish only the intended tested commit. If Cloud work changes the Sites branch, repeat synchronization before pushing or deploying from this device. No scheduled or automatic synchronization is configured by this repository.

## License

Original GLab code is available under the [MIT License](LICENSE). Bundled dependencies retain their own licenses and copyright notices; see [THIRD_PARTY.md](THIRD_PARTY.md). The root license does not replace their terms.
